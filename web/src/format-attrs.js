// Valued inline marks and block attributes: the keys the editor accepts and
// the value rules, mirroring treapwriter-core's marks::attr and block::attr so
// the mock editor and any UI reject exactly what the core rejects.

export const MARK_ATTR_KEYS = ['link', 'color', 'highlight', 'font', 'size', 'comment', 'ins', 'del'];

export const BLOCK_ATTR_KEYS = [
  'indent', 'align', 'checked', 'lang', 'colwidths', 'colspan', 'rowspan', 'headerrow',
  'start', 'lineheight', 'spacebefore', 'spaceafter', 'dir', 'ins', 'del', 'split', 'join',
  'page', 'section',
];

// Longest `page` value in bytes, as in treapwriter-core's block::attr.
export const MAX_PAGE = 4 << 20;

const utf8 = new TextEncoder();
const byteLen = (s) => utf8.encode(s).length;
const CONTROL = /\p{Cc}/u;

// The open namespace: a host's own attributes, on marks and blocks alike,
// which the editor keeps and syncs without giving them a meaning.
export function isOpenAttr(key) {
  return /^x-[a-z0-9-]{1,32}$/.test(key);
}

// On what is different in a comparison of two versions, a document that is
// only looked at: `<what>-<author>-<number of the change>`. What is one of ins,
// del, fmt, mov (it came here from elsewhere) and off (it was here).
export const DIFF_KEY = 'x-tpw-diff';

const openAttrValid = (value) => byteLen(value) <= 256 && !CONTROL.test(value);

// `<id>:<author>:<time36>`, naming a suggestion: the author a decimal author
// id, the time base-36 milliseconds.
export function suggestionValid(value) {
  const m = /^[a-z0-9]{1,24}:(\d{1,10}):[a-z0-9]{1,11}$/.exec(value);
  return m !== null && Number(m[1]) <= 0xffffffff;
}

// The names the core gives the mark bits, as `was-` keys use them.
export const MARK_BITS = { bold: 1, italic: 2, underline: 4, code: 8, strike: 16, sub: 32, superscript: 64 };

// `was-<what>` names the suggestion that changed a format and what it was:
// `<suggestion>` for text or a block that did not have it, else
// `<suggestion>:<old value>`, with '1' for a mark, the number of a kind and
// `<width>:<alternative text>` for an image. The text or block itself has the
// new format.
const WAS = 'was-';
export const WAS_ON_TEXT = [...Object.keys(MARK_BITS), 'link', 'color', 'highlight', 'font', 'size'];
export const WAS_ON_BLOCK = [
  'kind', 'image', 'indent', 'align', 'checked', 'lang', 'start', 'lineheight', 'spacebefore', 'spaceafter', 'dir',
  'headerrow',
];

export function markWas(key) {
  const of = key.startsWith(WAS) ? key.slice(WAS.length) : '';
  return WAS_ON_TEXT.includes(of) ? of : null;
}

export function blockWas(key) {
  const of = key.startsWith(WAS) ? key.slice(WAS.length) : '';
  return WAS_ON_BLOCK.includes(of) ? of : null;
}

// The suggestion and the old value in the value of a `was-` key. The old
// value can have colons of its own.
export function splitWas(value) {
  const m = /^([^:]*:[^:]*:[^:]*):([^]*)$/.exec(value);
  return m ? [m[1], m[2]] : [value, null];
}

function markWasValid(of, value) {
  const [suggestion, old] = splitWas(value);
  if (!suggestionValid(suggestion)) return false;
  return old === null || (MARK_BITS[of] ? old === '1' : markAttrValid(of, old));
}

function blockWasValid(of, value) {
  const [suggestion, old] = splitWas(value);
  if (!suggestionValid(suggestion)) return false;
  if (of === 'kind') return /^\d\d?$/.test(old ?? '') && Number(old) <= 14 && !['11', '12', '13'].includes(String(Number(old)));
  if (of === 'image') {
    const m = /^\d{0,5}:([^\]]*)$/.exec(old ?? '');
    return m !== null && byteLen(m[1]) <= 1024 && !CONTROL.test(m[1]);
  }
  return old === null || blockAttrValid(of, old);
}

// A link is ProseMirror's `inclusive: false`: text typed at either edge of
// it stays plain. A comment or a suggestion covers exactly the text it was
// made on, and nobody but the host knows what an open key means. Every other
// valued mark extends like bold, and what a format was goes wherever the
// format does.
export function markAttrInclusive(key) {
  key = markWas(key) ?? key;
  return !['link', 'comment', 'ins', 'del'].includes(key) && !isOpenAttr(key);
}

// Text typed strictly inside a suggested deletion is new, so accepting the
// deletion must not remove it.
export function markAttrInherited(key) {
  return key !== 'del';
}

// Values reach CSS and hrefs, so anything that could escape them is refused.
// A renderer must still treat a peer's values as untrusted.
export function markAttrValid(key, value) {
  if (typeof value !== 'string') return false;
  if (isOpenAttr(key)) return openAttrValid(value);
  if (value === '') return false;
  const was = markWas(key);
  if (was) return markWasValid(was, value);
  switch (key) {
    case 'link': {
      // Browsers ignore whitespace and control characters inside a scheme.
      const scheme = [...value]
        .filter((c) => !/[\t\n\f\r \x00-\x1f\x7f]/.test(c))
        .slice(0, 16)
        .join('')
        .replace(/[A-Z]/g, (c) => c.toLowerCase());
      return (
        byteLen(value) <= 2048 &&
        !CONTROL.test(value) &&
        !['javascript:', 'vbscript:', 'data:'].some((s) => scheme.startsWith(s))
      );
    }
    case 'color':
    case 'highlight':
      return value.length <= 64 && /^[A-Za-z0-9#(),.% -]+$/.test(value);
    case 'font':
      return byteLen(value) <= 128 && !CONTROL.test(value) && !/[\\;{}<>]/.test(value);
    case 'size': {
      const m = /^(\d+\.?\d*|\.\d+)(pt|px)$/.exec(value);
      if (!m || m[1].length > 6) return false;
      const n = Number(m[1]);
      return n > 0 && n <= 400;
    }
    // A space-separated list of thread ids, so overlapping comments share a run.
    case 'comment': {
      const ids = value.split(' ');
      return ids.length <= 8 && ids.every((id) => /^[A-Za-z0-9_-]{1,32}$/.test(id));
    }
    case 'ins':
    case 'del':
      return suggestionValid(value);
    default:
      return false;
  }
}

// What the editor's own setters accept: a known key, and a removal (null)
// or a well-formed value.
export function markAttrKnown(key) {
  return MARK_ATTR_KEYS.includes(key) || isOpenAttr(key) || markWas(key) !== null;
}

export function markAttrAllowed(key, value) {
  return markAttrKnown(key) && (value === null || markAttrValid(key, value));
}

// A paragraph's formatting and code language carry to the block Enter splits
// off; a new task item starts unchecked and a new ordered item counts on;
// table geometry stays on its container. A note of several paragraphs is one
// note (see notes.js).
const CARRIED = ['x-tpw-note', 'indent', 'align', 'lang', 'lineheight', 'spacebefore', 'spaceafter', 'dir'];

export function carriesOnSplit(key) {
  return CARRIED.includes(key);
}

// The document's own attributes, on whichever block is first: mirrors
// OF_DOCUMENT in block.rs. What the keys of the setup mean is in page-setup.js.
export const PAGE_SETUP_KEYS = [
  'size', 'turn', 'margins', 'first', 'start',
  'hl', 'hm', 'hr', 'fl', 'fm', 'fr',
  'hl1', 'hm1', 'hr1', 'fl1', 'fm1', 'fr1',
].map((name) => `x-tpw-page-${name}`);
export const OF_DOCUMENT = ['page', ...PAGE_SETUP_KEYS];

export const isOfDocument = (key) => key === 'page' || (key.startsWith('x-tpw-page-') && PAGE_SETUP_KEYS.includes(key));

export function blockAttrValid(key, value) {
  if (typeof value !== 'string') return false;
  if (isOpenAttr(key)) return openAttrValid(value);
  const was = blockWas(key);
  if (was) return blockWasValid(was, value);
  const intIn = (lo, hi) => /^\d{1,4}$/.test(value) && Number(value) >= lo && Number(value) <= hi;
  switch (key) {
    case 'indent':
      return intIn(0, 8);
    case 'align':
      return ['left', 'center', 'right', 'justify'].includes(value);
    case 'checked':
    case 'headerrow':
      return value === 'true' || value === 'false';
    case 'lang':
      return value.length <= 64 && /^[A-Za-z0-9+\-#._]+$/.test(value);
    case 'colwidths': {
      const parts = value.split(',');
      return parts.length <= 64 && parts.every((w) => /^\d{1,5}$/.test(w));
    }
    case 'colspan':
    case 'rowspan':
      return intIn(1, 1000);
    case 'start':
      return value === 'continue' || (/^\d{1,5}$/.test(value) && Number(value) > 0);
    case 'lineheight':
      return /^([12](\.\d{1,2})?|3(\.0{1,2})?)$/.test(value);
    case 'spacebefore':
    case 'spaceafter':
      return intIn(0, 96);
    case 'dir':
      return ['ltr', 'rtl', 'auto'].includes(value);
    // Suggested changes to the block itself and to the break in front of it.
    case 'ins':
    case 'del':
    case 'split':
    case 'join':
      return suggestionValid(value);
    // What a Word file has around its text (export/docx-page.js).
    case 'page':
      return value.length <= MAX_PAGE && /^\{[^]*\}$/.test(value) && !CONTROL.test(value) && byteLen(value) <= MAX_PAGE;
    case 'section':
      return intIn(1, 9999);
    default:
      return false;
  }
}

export function blockAttrKnown(key) {
  return BLOCK_ATTR_KEYS.includes(key) || isOpenAttr(key) || blockWas(key) !== null;
}

export function blockAttrAllowed(key, value) {
  return blockAttrKnown(key) && (value === null || blockAttrValid(key, value));
}
