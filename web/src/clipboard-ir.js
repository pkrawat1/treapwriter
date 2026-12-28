// Shared vocabulary of the clipboard modules: the IR shape, the kind and
// mark numbers, and the allowlist checks every value from outside (another
// app's clipboard, a peer) passes before it reaches the model or the DOM.
//
// IR = Block[]
//   Block  = { kind, inlines: Inline[], attrs?, image?, table? }
//            kind undefined means "whatever the block it lands in is",
//            which is how plain text pastes into a list or code block.
//   Inline = { text, marks, attrs? }   attrs: link, color, highlight, font, size
//            A host's own attributes (`x-...`) go in either `attrs` too.
//   image  = { src, alt, width?, link? }  an image paragraph, inlines empty
//   table  = { rows: Cell[][], colwidths?, headerrow?, dir?, attrs? } on a
//            kind TABLE block; headerrow is true or absent, dir 'rtl' where
//            the first column is the rightmost, attrs the host's own
//   Cell   = { blocks: Block[], attrs?, covered? }
// A table is always a full grid: a cell under another cell's colspan or
// rowspan is present, empty and `covered`, the way Google Docs keeps its
// merged cells, so the core's balanced insertTable can build it.
import { DIFF_KEY, markAttrValid, blockAttrValid, isOfDocument, isOpenAttr, markWas } from './format-attrs.js';

// Duplicated from mock-editor.js and canvas/layout.js on purpose: this file
// must run against both backends and in node without either.
export const MARK_BOLD = 1;
export const MARK_ITALIC = 2;
export const MARK_UNDERLINE = 4;
export const MARK_CODE = 8;
export const MARK_STRIKE = 16;
export const MARK_SUB = 32;
export const MARK_SUP = 64;
export const ALL_MARK_BITS = [MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE, MARK_STRIKE, MARK_SUB, MARK_SUP];

export const PARAGRAPH = 0;
export const H1 = 1;
export const H6 = 6;
export const QUOTE = 7;
export const CODE = 8;
export const BULLET = 9;
export const ORDERED = 10;
export const TABLE = 11;
export const ROW = 12;
export const CELL = 13;
export const TASK = 14;

export const SOFT_BREAK = '\u2028';
export const MAX_INDENT = 8;

// On a span around the no-break spaces the author typed. Copy writes
// ordinary spaces that HTML would collapse as no-break ones too, and only
// this tells them apart when our own HTML is pasted back.
export const NBSP_ATTR = 'data-tpw-nbsp';

export const isListKind = (k) => k === BULLET || k === ORDERED || k === TASK;
export const isHeadingKind = (k) => k >= H1 && k <= H6;

// Block attributes a pasted block carries. Table geometry is set on the
// table's own entries, never through this list.
export const FLOW_BLOCK_ATTRS = [
  'indent', 'align', 'checked', 'lang', 'start', 'lineheight', 'spacebefore', 'spaceafter', 'dir',
];
export const INLINE_ATTRS = ['link', 'color', 'highlight', 'font', 'size'];

// A host's own attributes, in HTML as data-x-<name>. Any page's are taken:
// a host may well load HTML some other program wrote. That also means a
// value can come from whatever page the user copied from. The page setup is the
// document's and does not go with a part of it.
const isOpenHere = (key) => isOpenAttr(key) && !isOfDocument(key);
export const openKeys = (attrs) => (attrs ? Object.keys(attrs).filter(isOpenHere) : []);

export function openAttrsOf(node) {
  const out = {};
  for (const { name, value } of node.attributes ?? []) {
    const key = name.startsWith('data-x-') ? name.slice(5) : '';
    if (isOpenHere(key) && markAttrValid(key, value)) out[key] = value;
  }
  return out;
}

// Links keep only schemes a reader can follow safely. markAttrValid already
// refuses javascript:, vbscript: and data:; an allowlist also drops the
// relative and fragment hrefs Word fills its clipboard with (#_Toc12),
// which point nowhere once pasted. `own` marks a link of this editor, whose
// link box does take a fragment.
const LINK_SCHEMES = /^(https?:|mailto:|tel:|ftp:)/i;

export function safeLink(href, own = false) {
  if (typeof href !== 'string') return null;
  const v = href.trim();
  if (!LINK_SCHEMES.test(v) && !(own && /^#\S+$/.test(v))) return null;
  return markAttrValid('link', v) ? v : null;
}

// Images load from the network or from an inline data URL; anything else
// (file:, blob: that dies with the page, javascript:) is dropped.
export function safeImageUrl(src) {
  if (typeof src !== 'string') return null;
  const v = src.trim();
  if (/^https?:\/\/[^\s)]+$/i.test(v)) return v;
  if (/^data:image\/(png|jpeg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/=]+$/i.test(v)) return v;
  return null;
}

// An image address with what a browser reads past, and the document does not,
// put right: what would end the `![alt](src)` pattern early in a link, and in
// a data URL line breaks and the name "jpg".
export function imageUrl(src) {
  const v = String(src ?? '').trim();
  if (/^data:/i.test(v)) return v.replace(/\s+/g, '').replace(/^data:image\/(jpg|pjpeg);/i, 'data:image/jpeg;');
  return v.replace(/\s/g, encodeURIComponent).replace(/\(/g, '%28').replace(/\)/g, '%29');
}

// `text` without the characters that no text has: the core leaves its two
// markers out itself, which would put the formats behind them on the wrong
// letters, and Word does not open a file with a control character in it. Word
// and PowerPoint write a line break within a paragraph as \v.
export function cleanText(text) {
  return text.replace(/[\v\f]/g, '\n').replace(/[\u0000-\u0008\u000e-\u001f\ufdd0\ufdd1\ufffe\uffff]/g, '');
}

// The address of an image that is on its way to the host's storage (see
// dom/image-upload.js), which means something in a document only.
export const UPLOAD_SCHEME = 'tpw-upload:';
export const UPLOAD_ATTR = 'data-tpw-upload';

export function uploadAddress(src) {
  return typeof src === 'string' && /^tpw-upload:[a-z0-9]+(_\d+)?$/.test(src) ? src : null;
}

// Alt text sits inside the `![alt](src)` pattern, which ends at the first
// ']' and is one line.
export function safeAlt(alt) {
  const clean = String(alt ?? '').replace(/[\]\n\r\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  // Not between the halves of a surrogate pair.
  return clean.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
}

// What a copy ends with when the selection took in the break after its last
// line: a block of no kind, as plain text has after its last line break. A
// paste puts the rest of the line it lands on there.
export const lineEnd = () => ({ kind: undefined, inlines: [] });
export const isLineEnd = (b) => b.kind === undefined && !b.image && !b.table && !b.inlines?.length;

// `suggestions` also keeps what says that text is suggested, or its format,
// which only a whole-document export and its re-import carry: a copy leaves
// it behind.
export function cleanInlineAttrs(attrs, suggestions = false) {
  if (!attrs) return null;
  const out = {};
  let any = false;
  const suggested = suggestions ? ['ins', 'del', ...Object.keys(attrs).filter(markWas)] : [];
  for (const key of [...INLINE_ATTRS, ...suggested, ...openKeys(attrs)]) {
    const v = attrs[key];
    if (v == null || key === DIFF_KEY) continue;
    const ok = key === 'link' ? safeLink(v, true) : markAttrValid(key, v) ? v : null;
    if (ok !== null) {
      out[key] = ok;
      any = true;
    }
  }
  return any ? out : null;
}

export function cleanBlockAttrs(attrs, keys = FLOW_BLOCK_ATTRS) {
  if (!attrs) return null;
  const out = {};
  let any = false;
  for (const key of [...keys, ...openKeys(attrs)]) {
    const v = attrs[key];
    if (v == null || key === DIFF_KEY) continue;
    if (blockAttrValid(key, String(v))) {
      out[key] = String(v);
      any = true;
    }
  }
  return any ? out : null;
}

export function indentOf(block) {
  const n = Number(block.attrs?.indent ?? 0);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_INDENT) : 0;
}

// `block` moved `by` indent steps; level 0 has no attribute.
export function shiftIndent(block, by) {
  const level = Math.max(0, Math.min(MAX_INDENT, indentOf(block) + by));
  const { indent, ...attrs } = block.attrs ?? {};
  if (level) attrs.indent = String(level);
  const out = { ...block };
  if (Object.keys(attrs).length) out.attrs = attrs;
  else delete out.attrs;
  return out;
}

export function sameAttrs(a, b) {
  const ka = a ? Object.keys(a) : [];
  const kb = b ? Object.keys(b) : [];
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (a[k] !== b[k]) return false;
  return true;
}

export function blockText(block) {
  if (block.image) return imagePattern(block.image);
  return block.inlines.map((i) => i.text).join('');
}

// Same pattern image-widget.js parses (IMAGE_RE); kept here so the
// clipboard does not pull the canvas view in through that module.
export function imagePattern({ src, alt, width }) {
  const w = typeof width === 'number' && Number.isFinite(width) && width >= 1 ? ` =${Math.round(width)}` : '';
  return `![${safeAlt(alt)}](${src}${w})`;
}

const IMAGE_RE = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+=(\d+))*\)$/;

export function parseImageText(text) {
  const m = IMAGE_RE.exec(text);
  if (!m) return null;
  const out = { src: m[2], alt: m[1] };
  if (m[3] !== undefined) out.width = Number(m[3]);
  return out;
}

// A page break, a horizontal line and a table of contents are kept as images
// whose address says what they are. An editor from before them shows such a
// paragraph as a box with that name, which it moves, copies and deletes whole,
// so a peer or a saved document that meets one loses nothing. In the IR it is a
// paragraph with that text. The contents themselves are not kept anywhere: who
// shows them reads them off the headings. `tpw:toc-3` is of the first three
// levels, as a Word file can ask for.
export const PAGE_BREAK = '![Page break](tpw:page-break)';
export const RULE = '![Horizontal line](tpw:line)';
export const contentsText = (levels = 6) => `![Table of contents](tpw:toc${levels < 6 ? `-${levels}` : ''})`;
const BREAK_RE = /^!\[[^\]]*\]\(tpw:(page-break|line|toc(?:-([1-5]))?)(?:\s+=\d+)*\)$/;

// 'page-break', 'line', 'toc' or null.
export const breakIn = (text) => (text.startsWith('![') && BREAK_RE.exec(text)?.[1].replace(/-\d$/, '')) || null;
export const breakOf = (block) => (block.kind === PARAGRAPH && !block.image && !block.table && block.inlines[0]?.text.startsWith('!') ? breakIn(blockText(block)) : null);

// How many levels of headings the table of contents `text` lists.
export const contentsLevels = (text) => Number(BREAK_RE.exec(text)?.[2] ?? 6);

// Appends a run, merging it into the previous one when marks and attrs agree.
export function pushInline(inlines, text, marks, attrs) {
  if (!text) return;
  const last = inlines[inlines.length - 1];
  if (last && last.marks === marks && sameAttrs(last.attrs, attrs)) {
    last.text += text;
    return;
  }
  const run = { text, marks };
  if (attrs) run.attrs = attrs;
  inlines.push(run);
}
