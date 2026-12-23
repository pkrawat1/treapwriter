// Valued inline marks and block attributes: the keys the editor accepts and
// the value rules, mirroring wordgard-core's marks::attr and block::attr so
// the mock editor and any UI reject exactly what the core rejects.

export const MARK_ATTR_KEYS = ['link', 'color', 'highlight', 'font', 'size', 'comment', 'ins', 'del'];

export const BLOCK_ATTR_KEYS = [
  'indent', 'align', 'checked', 'lang', 'colwidths', 'colspan', 'rowspan', 'headerrow',
  'start', 'lineheight', 'spacebefore', 'spaceafter', 'dir', 'ins', 'del', 'split', 'join',
];

const utf8 = new TextEncoder();
const byteLen = (s) => utf8.encode(s).length;
const CONTROL = /\p{Cc}/u;

// The open namespace: a host's own attributes, on marks and blocks alike,
// which the editor keeps and syncs without giving them a meaning.
export function isOpenAttr(key) {
  return /^x-[a-z0-9-]{1,32}$/.test(key);
}

const openAttrValid = (value) => byteLen(value) <= 256 && !CONTROL.test(value);

// `<id>:<author>:<time36>`, naming a suggestion: the author a decimal author
// id, the time base-36 milliseconds.
export function suggestionValid(value) {
  const m = /^[a-z0-9]{1,24}:(\d{1,10}):[a-z0-9]{1,11}$/.exec(value);
  return m !== null && Number(m[1]) <= 0xffffffff;
}

// A link is ProseMirror's `inclusive: false`: text typed at either edge of
// it stays plain. A comment or a suggestion covers exactly the text it was
// made on, and nobody but the host knows what an open key means. Every other
// valued mark extends like bold.
export function markAttrInclusive(key) {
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
export function markAttrAllowed(key, value) {
  return (MARK_ATTR_KEYS.includes(key) || isOpenAttr(key)) && (value === null || markAttrValid(key, value));
}

// A paragraph's formatting and code language carry to the block Enter splits
// off; a new task item starts unchecked and a new ordered item counts on;
// table geometry stays on its container.
const CARRIED = ['indent', 'align', 'lang', 'lineheight', 'spacebefore', 'spaceafter', 'dir'];

export function carriesOnSplit(key) {
  return CARRIED.includes(key);
}

export function blockAttrValid(key, value) {
  if (typeof value !== 'string') return false;
  if (isOpenAttr(key)) return openAttrValid(value);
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
    default:
      return false;
  }
}

export function blockAttrAllowed(key, value) {
  return (BLOCK_ATTR_KEYS.includes(key) || isOpenAttr(key)) && (value === null || blockAttrValid(key, value));
}
