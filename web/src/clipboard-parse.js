// Paste side of the clipboard: a parsed HTML tree to IR, with the clean-up
// Word, Google Docs, LibreOffice and ordinary web pages need. Nothing from
// the source is copied through: the walker reads structure and a few named
// style properties, and every value it keeps passes an allowlist check in
// clipboard-ir.js. Takes a node, not a string, so node tests can feed it a
// small parser's output and the browser its native DOMParser's.
import {
  MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE, MARK_STRIKE, MARK_SUB, MARK_SUP,
  PARAGRAPH, QUOTE, CODE, BULLET, ORDERED, TASK, TABLE, SOFT_BREAK, MAX_INDENT,
  NBSP_ATTR,
  safeLink, safeImageUrl, imageUrl, cleanText, uploadAddress, UPLOAD_ATTR, safeAlt, cleanInlineAttrs, cleanBlockAttrs, openKeys, openAttrsOf, pushInline, breakOf, contentsText, PAGE_BREAK, RULE, isListKind, indentOf, blockText, lineEnd,
} from './clipboard-ir.js';
import { placeIn, settlePlaces } from './anchors.js';
import { notesInHtml } from './clipboard-notes.js';
import { MARK_KEY, REF, joinNotes, refRun } from './notes.js';
import { ListNumbering, isPlainBullet, shownNumber } from './list-numbering.js';
import { MAX_COLSPAN, mostlyHoles, spanRoom, squareRows } from './table-limits.js';
import { directionOf } from './text-direction.js';
import { blockAttrValid, blockWas, markAttrValid, markWas, suggestionValid } from './format-attrs.js';

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

// Subtrees that are never document content.
const SKIP_TAGS = new Set([
  'script', 'style', 'head', 'title', 'meta', 'link', 'noscript', 'template', 'iframe', 'object', 'embed',
  'svg', 'math', 'canvas', 'video', 'audio', 'button', 'select', 'textarea', 'map', 'area', 'xml', 'o:p',
  'datalist', 'dialog', 'frame', 'frameset', 'applet', 'base', 'param', 'source', 'track',
]);

const HEADING_TAGS = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };

// The formats a suggestion changed, as this editor exports them (see wasHtml
// in clipboard-html.js), as [key, value] pairs.
function wasAttrsOf(node, ofBlock) {
  const [isWas, valid] = ofBlock ? [blockWas, blockAttrValid] : [markWas, markAttrValid];
  return [...(node.attributes ?? [])].map(({ name, value }) => [name.startsWith('data-tpw-was-') ? name.slice(9) : '', value])
    .filter(([key, value]) => isWas(key) && valid(key, value));
}

// Elements that start and end a block of their own when met in the flow.
const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'aside', 'nav', 'main', 'figure', 'figcaption',
  'address', 'dl', 'dt', 'dd', 'center', 'form', 'fieldset', 'legend', 'details', 'summary', 'caption',
  'hgroup', 'body', 'html',
]);

// Those that can ask for a new page before or after them.
const PAGED_TAGS = new Set([...BLOCK_TAGS, ...Object.keys(HEADING_TAGS), 'ul', 'ol', 'table', 'pre', 'blockquote']);
const NEW_PAGE = /^(always|all|page|left|right|recto|verso)$/i;

const breaksPage = (node, side) => ['break', 'page-break'].some((name) => NEW_PAGE.test(styleOf(node)[`${name}-${side}`] ?? ''));

// Elements whose data-x- attributes are their block's, not their text's.
const NOT_INLINE = new Set([...BLOCK_TAGS, ...Object.keys(HEADING_TAGS), 'li', 'pre', 'blockquote', 'td', 'th', 'caption']);
// What has blocks of its own in it or is one.
const OWN_BLOCK = new Set(['ul', 'ol', 'table', 'hr', 'img']);

const TAG_MARKS = {
  strong: MARK_BOLD, b: MARK_BOLD,
  em: MARK_ITALIC, i: MARK_ITALIC,
  u: MARK_UNDERLINE, ins: MARK_UNDERLINE,
  s: MARK_STRIKE, strike: MARK_STRIKE, del: MARK_STRIKE,
  sub: MARK_SUB, sup: MARK_SUP,
  code: MARK_CODE, kbd: MARK_CODE, samp: MARK_CODE, tt: MARK_CODE,
};

const ORDERED_STYLES = /^(decimal|decimal-leading-zero|lower-alpha|upper-alpha|lower-latin|upper-latin|lower-roman|upper-roman|lower-greek|armenian|georgian|cjk-ideographic|hiragana|katakana)/;

// Default text and background colours that Docs and Word stamp on every
// run. Keeping them would pin pasted text to black, which breaks a dark
// theme and makes the text ignore the editor's own colour.
const DEFAULT_COLORS = new Set([
  'black', '#000', '#000000', 'rgb(0,0,0)', 'windowtext', 'inherit', 'initial', 'currentcolor', 'auto', 'unset',
  'rgba(0,0,0,1)',
]);
const DEFAULT_BACKGROUNDS = new Set([
  'transparent', 'white', '#fff', '#ffffff', 'rgb(255,255,255)', 'none', 'inherit', 'initial', 'auto', 'unset',
  'window', 'rgba(255,255,255,1)',
]);

export function tagOf(node) {
  const name = node.tagName ?? node.nodeName ?? '';
  return typeof name === 'string' ? name.toLowerCase() : '';
}

export function attr(node, name) {
  return typeof node.getAttribute === 'function' ? node.getAttribute(name) : null;
}

// An array, because the browser's childNodes is a NodeList without find,
// filter or map.
export function childrenOf(node) {
  return Array.from(node.childNodes ?? []);
}

// Inline style as a { property: value } map. Later declarations win, as in
// CSS; !important is dropped.
export function parseStyle(text) {
  const out = {};
  if (!text) return out;
  for (const decl of String(text).split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).replace(/!important/i, '').trim();
    if (prop) out[prop] = value;
  }
  return out;
}

function styleOf(node) {
  if (!node.tpwStyle) node.tpwStyle = parseStyle(attr(node, 'style'));
  return node.tpwStyle;
}

// What a class in the clipboard's own stylesheet may say about text. Margins
// and fonts are left out: every paragraph would bring the program's defaults.
const CLASS_PROPS = [
  'font-weight', 'font-style', 'text-decoration', 'text-decoration-line', 'color', 'background-color', 'background',
  'text-align', 'vertical-align', 'list-style-type', 'direction',
];

// What is inside the <style> elements of `html`. One search for both tags, as
// a pattern for the whole element starts over at each tag that nothing closes,
// and a hostile page can have a great many.
function styleSheets(html) {
  const out = [];
  let from = -1;
  const tag = /<(\/?)style\b/gi;
  for (let m = tag.exec(html); m; m = tag.exec(html)) {
    if (from < 0 && !m[1]) {
      from = html.indexOf('>', tag.lastIndex) + 1;
      if (!from) break;
      tag.lastIndex = from;
    } else if (from >= 0 && m[1]) {
      out.push(html.slice(from, m.index));
      from = -1;
    }
  }
  return out;
}

// { '.name' or 'tag.name': style } from the <style> elements of `html`. Excel
// and Apple's programs write a cell's or a paragraph's look only there, and
// Word that of a style the author made. Word's built-in Mso classes and bare
// tags are the look of a program, not of this text.
function classRules(html) {
  const rules = {};
  for (const css of styleSheets(html)) {
    const text = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '').replace(/<!--|-->/g, '');
    for (const rule of text.split('}').slice(0, -1)) {
      const at = rule.lastIndexOf('{');
      if (at < 1) continue;
      const style = parseStyle(rule.slice(at + 1));
      const kept = Object.fromEntries(CLASS_PROPS.filter((k) => style[k]).map((k) => [k, style[k]]));
      if (!Object.keys(kept).length) continue;
      for (const selector of rule.slice(rule.lastIndexOf('{', at - 1) + 1, at).split(',')) {
        const m = /^\s*([A-Za-z][\w-]*)?\.([\w-]+)\s*$/.exec(selector);
        if (!m || /^Mso/i.test(m[2])) continue;
        const key = `${(m[1] ?? '').toLowerCase()}.${m[2]}`;
        rules[key] = { ...rules[key], ...kept };
      }
    }
  }
  return rules;
}

function applyClassRules(node, rules) {
  const classes = (attr(node, 'class') ?? '').split(/\s+/).filter(Boolean);
  if (classes.length) {
    const found = [...classes.map((c) => rules[`.${c}`]), ...classes.map((c) => rules[`${tagOf(node)}.${c}`])].filter(Boolean);
    if (found.length) node.tpwStyle = Object.assign({}, ...found, styleOf(node));
  }
  for (const c of childrenOf(node)) if (c.nodeType === ELEMENT_NODE) applyClassRules(c, rules);
}

// A colour written as a function, as documents hold it. With spaces between
// its parts they stay, except in rgb(), whose alpha after a slash then has the
// place it has with commas; another alpha is left out.
function colorCall(c) {
  const m = /^(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(([^()]*)\)/.exec(c);
  if (!m) return null;
  if (m[2].includes(',')) return `${m[1]}(${m[2].replace(/\s/g, '')})`;
  const [parts, alpha] = m[2].split('/').map((x) => x.trim());
  if (!m[1].startsWith('rgb')) return `${m[1]}(${parts})`;
  const all = [...parts.split(' '), ...(alpha ? [alpha] : [])];
  return `rgb${alpha ? 'a' : ''}(${all.join(',')})`;
}

function cleanColor(v, defaults) {
  if (!v) return null;
  let c = v.trim().toLowerCase().replace(/\s+/g, ' ');
  // Background shorthands can carry an image or position after the colour.
  c = /^[a-z-]+\(/.test(c) ? colorCall(c) : c.split(' ')[0];
  if (!c) return null;
  if (defaults.has(c)) return null;
  if (/^rgba\(.*,0(\.0+)?\)$/.test(c)) return null;
  return c;
}

// Black, white and the greys between, slightly tinted ones too: what pages set
// their text and background in, and a dark page the other way round.
function isNeutral(c) {
  // How far from grey, in the units of each of these.
  const lab = /^(ok)?(lab|lch)\(\S+ (-?[\d.]+) (-?[\d.]+)/.exec(c);
  if (lab) return Math.max(Math.abs(lab[3]), lab[2] === 'lab' ? Math.abs(lab[4]) : 0) <= (lab[1] ? 0.05 : 15);
  let rgb = /^rgba?\((\d+),(\d+),(\d+)/.exec(c)?.slice(1).map(Number);
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c)?.[1];
  if (hex) rgb = (hex.length === 3 ? [...hex].map((h) => h + h) : hex.match(/../g)).map((h) => Number.parseInt(h, 16));
  return !!rgb && Math.max(...rgb) - Math.min(...rgb) <= 40;
}

// Length in points, for indents. Docs and Word indent in steps of 36pt
// (half an inch); web editors use 40px, close enough to round the same way.
function toPt(v) {
  const m = /^(-?\d*\.?\d+)(pt|px|cm|mm|in|em|rem)?$/.exec(String(v ?? '').trim());
  if (!m) return 0;
  const n = Number(m[1]);
  switch (m[2]) {
    case 'px': return n * 0.75;
    case 'cm': return n * 28.35;
    case 'mm': return n * 2.835;
    case 'in': return n * 72;
    case 'em':
    case 'rem': return n * 12;
    default: return n;
  }
}

function indentFromMargin(style) {
  const pt = toPt(style['margin-left'] ?? style['padding-left'] ?? style['margin-inline-start'] ?? '');
  if (pt < 18) return 0;
  return Math.min(MAX_INDENT, Math.round(pt / 36) || 1);
}

// Left says nothing where text starts there, which is known once the text is
// (see flush).
function alignOf(node, dir) {
  const style = styleOf(node);
  const a = (style['text-align'] ?? attr(node, 'align') ?? '').toLowerCase().trim();
  if (a !== 'end') return ['left', 'center', 'right', 'justify'].includes(a) ? a : null;
  return dir === 'rtl' || (dir === 'auto' && directionOf(null, textOf(node)) === 'rtl') ? 'left' : 'right';
}

// The direction an element sets for itself: 'ltr', 'rtl', 'auto' or null.
function dirOf(node) {
  const d = String(attr(node, 'dir') ?? styleOf(node).direction ?? '').toLowerCase().trim();
  return d === 'ltr' || d === 'rtl' || d === 'auto' ? d : null;
}

// What a word processor writes on a paragraph nobody gave any spacing: the
// multiples of the font size that mean its own default.
const DEFAULT_LINES = { gdocs: ['1.38'], word: ['1.07', '1.08'], libreoffice: ['1'] };

// A multiple of the font size. 'normal' and absolute heights say nothing
// about the spacing the author picked.
function lineHeightOf(node, source) {
  const m = /^(\d*\.?\d+)(%?)$/.exec((styleOf(node)['line-height'] ?? '').trim());
  if (!m) return null;
  const css = String(Math.round(Number(m[1]) * (m[2] ? 1 : 100)) / 100);
  if (DEFAULT_LINES[source]?.includes(css)) return null;
  // Docs writes its spacing times 1.2.
  const n = source === 'gdocs' ? Math.round((Number(css) / 1.2) * 100) / 100 : Number(css);
  return n >= 1 && n <= 3 ? String(n) : null;
}

// A top or bottom margin in whole points. A foreign zero is a reset style
// far more often than a choice.
function marginOf(node, side, own) {
  const v = (styleOf(node)[`margin-${side}`] ?? '').trim();
  if (!/^(\d*\.?\d+(pt|px|cm|mm|in|em|rem)|0)$/.test(v)) return null;
  const pt = Math.min(96, Math.round(toPt(v)));
  return pt || own ? String(pt) : null;
}

// Adds what `node` itself says about its spacing to `attrs`.
function addSpacing(node, attrs, source) {
  // Docs gives its headings margins as part of the style.
  const margins = !(source === 'gdocs' && tagOf(node) in HEADING_TAGS);
  const before = margins ? marginOf(node, 'top', source === 'treapwriter') : null;
  const after = margins ? marginOf(node, 'bottom', source === 'treapwriter') : null;
  const line = lineHeightOf(node, source);
  if (before !== null) attrs.spacebefore = before;
  if (after !== null) attrs.spaceafter = after;
  if (line !== null) attrs.lineheight = line;
  return attrs;
}

// "html.docx", "gdocs" etc. from the raw clipboard string. 'browser' is a web
// page whose computed styles Chrome or Safari wrote into the copy. The walker uses
// it to decide which source quirks to expect.
export function detectSource(html) {
  const s = String(html ?? '');
  if (/<meta[^<>]+content="treapwriter"/i.test(s)) return 'treapwriter';
  if (/id="docs-internal-guid-/i.test(s)) return 'gdocs';
  if (/urn:schemas-microsoft-com:office|class="?Mso|mso-list|<o:p>/i.test(s)) return 'word';
  if (/content="LibreOffice|content="OpenOffice/i.test(s)) return 'libreoffice';
  if (/-webkit-text-stroke-width/i.test(s)) return 'browser';
  return 'web';
}

// The text of Word's list marker: the element styled mso-list:Ignore holds
// "1." or a bullet glyph that the real list numbering replaces.
function msoMarker(node) {
  for (const child of childrenOf(node)) {
    if (child.nodeType !== ELEMENT_NODE) continue;
    if (/mso-list\s*:\s*ignore/i.test(attr(child, 'style') ?? '')) return textOf(child).trim();
    const inner = msoMarker(child);
    if (inner !== null) return inner;
  }
  return null;
}

export function textOf(node) {
  if (node.nodeType === TEXT_NODE) return node.textContent ?? node.nodeValue ?? '';
  let s = '';
  for (const c of childrenOf(node)) s += textOf(c);
  return s;
}

// Text of our own copy (clipboard-html.js), which wrote every collapsible
// space as a no-break one and marked the real no-break spaces. It never
// writes a line break in text, so one here is a tool's formatting.
function ownText(text, realNbsp) {
  if (/[\n\r\f]/.test(text)) {
    if (!/[^ \t\n\r\f]/.test(text)) return '';
    text = text.replace(/[ \t]*[\n\r\f][ \t\n\r\f]*/g, ' ');
  }
  return realNbsp ? text : text.replace(/\u00a0/g, ' ');
}

// Word's bullets are letters too, in a font of symbols, but have no full stop
// or bracket after them.
function isOrderedMarker(marker) {
  return /^\(?(\p{Nd}|[a-zA-Z]{1,12}[.)]|\p{L}+ (\p{Nd}|[IVXLC]+\b)|[一二三四五六七八九十]+[、.)])/u.test(marker);
}

const ROMAN = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };

// The numbers a list marker can stand for, the likelier first: an "i." is the
// ninth letter as well.
function markerNumbers(marker) {
  const text = /([0-9]{1,5}|[a-z]+)[.)]?$/i.exec(marker)?.[1].toLowerCase();
  if (!text) return [];
  if (/^\d/.test(text)) return [Number(text)];
  const out = [];
  if (/^[ivxlcdm]+$/.test(text)) {
    const n = [...text].map((c) => ROMAN[c]);
    out.push(n.reduce((sum, v, i) => sum + (v < n[i + 1] ? -v : v), 0));
  }
  if (/^([a-z])\1*$/.test(text)) out.push(text.charCodeAt(0) - 96 + 26 * (text.length - 1));
  return /^[ivx]/.test(text) ? out : out.reverse();
}

function intAttr(v, lo, hi) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return null;
  return Math.max(lo, Math.min(hi, n));
}

// The width or height of an image in pixels, or null: a percentage is a share
// of a page this one is not.
function sideOf(node, side) {
  const own = attr(node, side) ?? '';
  const css = styleOf(node)[side] ?? '';
  return intAttr(own && !/%/.test(own) ? own : /px$/.test(css) ? css : '', 0, 4000);
}

const EMOJI = /^(?=.*[\p{Extended_Pictographic}\p{RI}\u20e3])[\p{Extended_Pictographic}\p{RI}\p{Emoji_Modifier}\u200d\ufe0f\u20e3\u{e0020}-\u{e007f}0-9#*]+$/u;

class Walker {
  // `linked` are the ids that a link in the page leads to, and `places` those
  // seen that wait for the block they are at.
  // `found` are the notes in the page (see notesInHtml).
  constructor(source, lang = null, onLostPicture = null, onListChange = null, linked = new Set(), places = [], found = null) {
    this.source = source;
    this.found = found;
    this.linked = linked;
    this.places = places;
    this.onLostPicture = onLostPicture;
    this.onListChange = onListChange;
    // The language of code whose HTML does not name it.
    this.lang = lang;
    this.foreign = source !== 'treapwriter';
    this.out = [];
    this.cur = null;
    this.codeBreak = false;
    // Set behind an element that has a line, or a part of a list item, to
    // itself: what follows starts another.
    this.ended = false;
    // The list item `cur` is the first block of, see listItem.
    this.item = null;
    // The block of the last paragraph that had nothing at all in it. A browser
    // reads <p><hr></p>, as Google Docs writes a line, as an <hr> between two.
    this.hollow = null;
    // Whether the text last added had its whitespace collapsed, which leaves
    // a space at the block's end that no one typed.
    this.collapsed = true;
    // Counts the list items written so far, so a list that starts elsewhere
    // than it would on its own can say so.
    this.numbering = new ListNumbering();
  }

  // --- block bookkeeping

  open(kind, attrs) {
    this.flush();
    this.ended = false;
    this.cur = { kind, inlines: [] };
    const clean = cleanBlockAttrs(attrs);
    if (clean) this.cur.attrs = clean;
    this.mark(this.cur);
    return this.cur;
  }

  // What waits for a block is at `b`.
  mark(b) {
    if (!b || !this.places.length) return;
    b.places = [...(b.places ?? []), ...this.places];
    this.places = [];
  }

  // The id of an element is the place of the block that its text is in.
  note(node, tag) {
    for (const id of [attr(node, 'id'), tag === 'a' ? attr(node, 'name') : null]) {
      if (id && this.linked.has(id)) this.places.push(id);
    }
    if (!NOT_INLINE.has(tag) && !OWN_BLOCK.has(tag)) this.mark(this.cur);
  }

  ensure(ctx) {
    if (!this.cur) this.begin(ctx);
    this.mark(this.cur);
    return this.cur;
  }

  // Opens the block that text in `ctx` goes into. What a list item has after a
  // picture, a table, code or a nested list is a paragraph set in as far as the
  // item's text, since another item would be one bullet or number too many.
  begin(ctx) {
    const { item } = ctx;
    if (!item || !isListKind(ctx.kind)) return this.open(ctx.kind, ctx.blockAttrs);
    if (item.written) {
      const { align, dir } = ctx.blockAttrs ?? {};
      return this.open(PARAGRAPH, { align, dir, indent: String(Math.min(item.level + 1, MAX_INDENT)) });
    }
    // A picture before the item's text has ended the list since.
    const start = item.number === null ? ctx.blockAttrs?.start : this.numbering.startFor(item.level, item.number);
    this.open(ctx.kind, { ...ctx.blockAttrs, start });
    this.item = item;
    return this.cur;
  }

  // Between two parts of a list item or two lines of code, each in an element
  // of its own.
  endPart() {
    if (this.cur?.inlines.length) this.ended = true;
  }

  flush() {
    const b = this.cur;
    if (!b) return;
    this.cur = null;
    if (this.item) this.item.written = true;
    this.item = null;
    // A trailing <br> only gives an empty line its height.
    const last = b.inlines[b.inlines.length - 1];
    if (last) {
      if (this.collapsed) last.text = last.text.replace(/[ \t]+$/, '');
      if (last.text.endsWith(SOFT_BREAK)) last.text = last.text.slice(0, -1);
      if (!last.text) b.inlines.pop();
    }
    // Word writes an empty paragraph as a lone &nbsp;.
    if (this.foreign && b.inlines.length === 1 && b.inlines[0].text === '\u00a0') b.inlines = [];
    if (this.foreign && b.attrs) {
      if (b.attrs.align === 'left' && directionOf(b.attrs, blockText(b)) === 'ltr') delete b.attrs.align;
      // Google Docs marks every paragraph left to right.
      if (b.attrs.dir === 'ltr' && directionOf(null, blockText(b)) === 'ltr') delete b.attrs.dir;
      if (!Object.keys(b.attrs).length) delete b.attrs;
    }
    this.add(b);
  }

  add(b) {
    if (isListKind(b.kind) && !b.image) this.numbering.item(b.kind, indentOf(b), b.attrs?.start);
    else this.numbering.end();
    this.out.push(b);
  }

  // Ends the block that something with a paragraph to itself is in, and returns
  // what is suggested about it. One with nothing in it yet makes way.
  makeRoom(sug) {
    if (this.cur && !this.cur.inlines.length) {
      if (this.cur.sug) sug = { ...this.cur.sug, ...sug };
      if (this.cur.places) this.places = [...this.cur.places, ...this.places];
      this.cur = null;
      this.item = null;
    }
    this.flush();
    return sug;
  }

  // A page break or a horizontal line, `node` being its element if it has one
  // to itself.
  pushBreak(text, node, blockSug) {
    const sug = { ...this.makeRoom(blockSug), ...(node && this.lineSug(node, ['split', 'join'])) };
    if (this.hollow && node && tagOf(node) === 'hr' && this.out[this.out.length - 1] === this.hollow) this.out.pop();
    const block = { kind: PARAGRAPH, inlines: [{ text, marks: 0 }] };
    const own = node ? openAttrsOf(node) : {};
    if (Object.keys(own).length) block.attrs = own;
    if (Object.keys(sug).length) block.sug = sug;
    this.mark(block);
    this.add(block);
  }

  pushImage(src, alt, width, link, attrs, sug) {
    sug = this.makeRoom(sug);
    const image = { src, alt: safeAlt(alt) };
    if (width) image.width = width;
    if (link) image.link = link;
    const block = { kind: PARAGRAPH, inlines: [], image };
    // A foreign page's indent is its layout, not the author's.
    if (this.foreign && attrs?.align === 'left') attrs = { ...attrs, align: undefined };
    const clean = cleanBlockAttrs(attrs, this.foreign ? ['align'] : ['align', 'indent', 'spacebefore', 'spaceafter', 'lineheight']);
    if (clean) block.attrs = clean;
    if (sug) block.sug = sug;
    this.mark(block);
    this.add(block);
  }

  // Colours a word processor writes on ordinary text are dropped, but in a
  // copy from this editor someone picked them.
  color(value, defaults) {
    if (!this.foreign) return value?.trim() || null;
    const c = cleanColor(value, defaults);
    // A copy from a browser has the page's own colours on every piece of it,
    // and they cannot be told from an author's grey.
    return c && this.source === 'browser' && isNeutral(c) ? null : c;
  }

  // --- text

  text(raw, ctx) {
    let text = cleanText(raw);
    this.collapsed = this.foreign && !ctx.pre && !ctx.code;
    if (ctx.code) {
      if (this.ended && text) {
        this.codeBreak = true;
        this.ended = false;
      }
      // Inside <pre> every newline ends a code line; the next block opens
      // only when more text follows, so a trailing newline adds nothing.
      const parts = text.replace(/\r\n?/g, '\n').split('\n');
      parts.forEach((part, i) => {
        if (i > 0) {
          if (this.codeBreak) this.open(CODE, ctx.blockAttrs);
          this.codeBreak = true;
        }
        if (part) {
          if (this.codeBreak) {
            this.open(CODE, ctx.blockAttrs);
            this.codeBreak = false;
          }
          pushInline(this.ensure(ctx).inlines, part, ctx.marks, ctx.attrs);
        }
      });
      return;
    }
    if (ctx.pre) {
      text = text.replace(/\r\n?|\n/g, SOFT_BREAK);
    } else if (!this.foreign) {
      text = ownText(text, ctx.nbsp);
    } else {
      text = text.replace(/[ \t\n\r\f]+/g, ' ');
      const b = this.cur;
      const lastText = b?.inlines[b.inlines.length - 1]?.text ?? '';
      if (!b || !lastText || lastText.endsWith(' ') || lastText.endsWith(SOFT_BREAK)) text = text.replace(/^ /, '');
    }
    if (!text || (this.ended && this.collapsed && text === ' ')) return;
    this.nextPart(ctx);
    pushInline(this.ensure(ctx).inlines, text, ctx.marks, ctx.attrs);
  }

  reference({ id, mark }, ctx) {
    const { link, ...attrs } = ctx.attrs ?? {};
    if (mark) attrs[MARK_KEY] = mark;
    this.text(REF, { ...ctx, marks: ctx.marks & ~MARK_SUP, attrs: refRun(id, attrs).attrs });
  }

  // Starts the next part of a list item, if one has ended: a line of the item,
  // or behind its end a paragraph.
  nextPart(ctx) {
    if (!this.ended) return;
    this.ended = false;
    if (!ctx.item || !this.cur) return;
    if (this.item === ctx.item) pushInline(this.cur.inlines, SOFT_BREAK, 0, null);
    else this.begin(ctx);
  }

  lineBreak(ctx) {
    if (ctx.code) {
      this.text('\n', ctx);
      return;
    }
    // A <br> between blocks is how Docs writes an empty paragraph.
    if (!this.cur) {
      this.begin(ctx);
      this.flush();
      return;
    }
    this.nextPart(ctx);
    pushInline(this.cur.inlines, SOFT_BREAK, ctx.marks, ctx.attrs);
  }

  // --- context

  // Marks and valued marks an element adds or removes for its subtree.
  inlineCtx(node, tag, ctx) {
    let marks = ctx.marks;
    let attrs = ctx.attrs;
    let link = ctx.link;
    // A suggestion this editor exported (see suggestedHtml in
    // clipboard-html.js) is no underline or strike-through. One that names a
    // block is about the image or table inside it, or if it is empty about
    // the block it starts.
    const sug = !this.foreign && (tag === 'ins' || tag === 'del') ? attr(node, 'data-tpw-sug') : null;
    const suggested = sug && suggestionValid(sug);
    const bit = suggested ? 0 : TAG_MARKS[tag];
    if (bit && !(bit === MARK_CODE && ctx.code)) marks |= bit;
    if (bit === MARK_SUB) marks &= ~MARK_SUP;
    if (bit === MARK_SUP) marks &= ~MARK_SUB;
    const set = (key, value) => {
      attrs = { ...(attrs ?? {}), [key]: value };
    };
    if (tag === 'a') {
      const raw = attr(node, 'href');
      const place = placeOfHref(raw, this.linked);
      const href = safeLink(place ? `#${place}` : raw, !this.foreign || Boolean(place));
      if (href) {
        set('link', href);
        link = true;
      }
    }
    let { blockSug } = ctx;
    if (suggested) {
      const op = attr(node, 'data-tpw-block');
      if (!op) set(tag, sug);
      else if (op === tag && childrenOf(node).length) blockSug = { ...blockSug, [op]: sug };
      else if (['ins', 'del', 'split', 'join'].includes(op) && this.cur) this.cur.sug = { ...this.cur.sug, [op]: sug };
    }
    if (!this.foreign && tag === 'span') {
      const ofBlock = attr(node, 'data-tpw-block') === 'format';
      for (const [key, value] of wasAttrsOf(node, ofBlock)) {
        if (!ofBlock) set(key, value);
        else if (this.cur) this.cur.sug = { ...this.cur.sug, [key]: value };
      }
    }
    if (tag === 'mark') set('highlight', 'yellow');
    if (tag === 'font') {
      const c = this.color(attr(node, 'color'), DEFAULT_COLORS);
      if (c) set('color', c);
    }
    if (!NOT_INLINE.has(tag)) for (const [key, value] of Object.entries(openAttrsOf(node))) set(key, value);
    const st = styleOf(node);
    const weight = st['font-weight'];
    if (weight) {
      const n = Number(weight);
      if (weight === 'bold' || weight === 'bolder' || n >= 600) marks |= MARK_BOLD;
      else if (weight === 'normal' || weight === 'lighter' || (n > 0 && n < 600)) marks &= ~MARK_BOLD;
    }
    const fstyle = st['font-style'];
    if (fstyle === 'italic' || fstyle === 'oblique') marks |= MARK_ITALIC;
    else if (fstyle === 'normal') marks &= ~MARK_ITALIC;
    const deco = st['text-decoration-line'] ?? st['text-decoration'];
    if (deco) {
      // Docs and Word underline the text of every link through a style;
      // the link itself already looks like one.
      if (/underline/.test(deco) && !(ctx.link && this.foreign)) marks |= MARK_UNDERLINE;
      if (/line-through/.test(deco)) marks |= MARK_STRIKE;
      if (/^none/.test(deco)) marks &= ~(MARK_UNDERLINE | MARK_STRIKE);
    }
    const va = st['vertical-align'];
    if (va === 'super') marks = (marks | MARK_SUP) & ~MARK_SUB;
    else if (va === 'sub') marks = (marks | MARK_SUB) & ~MARK_SUP;
    else if (va === 'baseline') marks &= ~(MARK_SUB | MARK_SUP);
    // Links and code have a look here, and what another program gave them is
    // only its own.
    const themed = this.foreign && (link || ctx.code || tag === 'pre' || bit === MARK_CODE);
    if (st.color && !themed) {
      const c = this.color(st.color, DEFAULT_COLORS);
      if (c) set('color', c);
    }
    const bg = st['mso-highlight'] ?? st['background-color'] ?? st.background;
    // A cell's fill is not a highlight behind its text, and cells have no
    // fill attribute to keep it in.
    if (bg && tag !== 'td' && tag !== 'th' && !(themed && !link)) {
      const c = this.color(bg, DEFAULT_BACKGROUNDS);
      if (c) set('highlight', c);
    }
    // Fonts and sizes only survive a copy from this editor: a web page or
    // a Docs export puts its own on every run.
    if (!this.foreign) {
      if (st['font-family']) set('font', st['font-family']);
      if (st['font-size']) set('size', st['font-size']);
    }
    const ws = st['white-space'];
    const pre = ctx.pre || (ws ? /^pre|break-spaces/.test(ws) : false);
    if (attrs !== ctx.attrs) attrs = cleanInlineAttrs(attrs, !this.foreign);
    const nbsp = ctx.nbsp || (attr(node, NBSP_ATTR) ?? null) !== null;
    return { ...ctx, marks, attrs, link, pre, nbsp, blockSug };
  }

  // Context for a cell's content. Sheets sets marks, colour and alignment on
  // the <td> itself; a <th>'s default bold and centring are only its look.
  cellCtx(td, ctx) {
    // A block of ours names its own direction.
    const dir = this.foreign ? dirOf(td) ?? ctx.dir : null;
    const attrs = {};
    const align = alignOf(td, dir);
    // On a header cell of ours left is only its look too.
    if (align && (this.foreign || align !== 'left')) attrs.align = align;
    if (dir === 'rtl') attrs.dir = dir;
    return { ...this.inlineCtx(td, tagOf(td), ctx), kind: PARAGRAPH, blockAttrs: Object.keys(attrs).length ? attrs : null, dir };
  }

  hidden(node, tag) {
    const st = styleOf(node);
    if (st.display === 'none' || /^(hidden|collapse)$/.test(st.visibility ?? '') || /^all/.test(st['mso-hide'] ?? '')) return true;
    if (/mso-list\s*:\s*ignore/i.test(attr(node, 'style') ?? '')) return true;
    // Word's comments: the mark in the text and the list of them at the end.
    const cls = attr(node, 'class') ?? '';
    if (/^comment/i.test(st['mso-element'] ?? '') || /\b(msocomanchor|msocomoff|MsoCommentReference)\b/.test(cls)) return true;
    // Word for the web ends every paragraph with a no-break space.
    if (/(^|\s)EOP(\s|$)/.test(cls) && !textOf(node).trim()) return true;
    if (tag === 'input') return true;
    return attr(node, 'hidden') !== null && attr(node, 'hidden') !== undefined && tag !== 'html';
  }

  // --- walking

  walk(node, ctx) {
    if (node.nodeType === TEXT_NODE) {
      this.text(node.textContent ?? node.nodeValue ?? '', ctx);
      return;
    }
    if (node.nodeType === 9 || node.nodeType === 11) {
      for (const c of childrenOf(node)) this.walk(c, ctx);
      return;
    }
    if (node.nodeType !== undefined && node.nodeType !== ELEMENT_NODE) return;
    const tag = tagOf(node);
    if (this.found?.skip.has(node)) return tag === 'a' ? undefined : this.flush();
    if (this.found?.refs.has(node) && !ctx.code) return this.reference(this.found.refs.get(node), ctx);
    // Google Docs hides the <hr> it writes for a page break.
    if ((tag === 'hr' || tag === 'br') && (breaksPage(node, 'before') || breaksPage(node, 'after'))) {
      if (ctx.inCell || ctx.code) return this.flush();
      return this.pushBreak(PAGE_BREAK, node, ctx.blockSug);
    }
    if (SKIP_TAGS.has(tag) || this.hidden(node, tag)) return;
    if (this.linked.size) this.note(node, tag);
    if (attr(node, 'data-tpw-toc') != null && !ctx.code) return this.pushBreak(contentsText(intAttr(attr(node, 'data-tpw-toc'), 1, 6) ?? 6), node, ctx.blockSug);
    if (!ctx.item && !ctx.inCell && !ctx.code && !ctx.paged && PAGED_TAGS.has(tag)) {
      const [before, after] = [breaksPage(node, 'before'), breaksPage(node, 'after')];
      if ((before || after) && tag === 'div' && !textOf(node).trim() && !findTag(node, 'img') && !findTag(node, 'table')) {
        return this.pushBreak(PAGE_BREAK, node, ctx.blockSug);
      }
      // One at the very start has nothing to part from.
      const last = this.out[this.out.length - 1];
      if (before && (this.cur || (last && breakOf(last) !== 'page-break'))) this.pushBreak(PAGE_BREAK, null, null);
      if (after) {
        this.walk(node, { ...ctx, paged: true });
        return this.pushBreak(PAGE_BREAK, null, null);
      }
    }
    if (ctx.paged) ctx = { ...ctx, paged: false };
    // Direction is inherited. Our own copy says it on each block, and on
    // a list only for the side its markers are on.
    const ownList = !this.foreign && (tag === 'ul' || tag === 'ol');
    const dir = ownList ? null : dirOf(node);
    if (dir || ownList) ctx = { ...ctx, dir };

    if (tag === 'br') {
      // Chrome and Safari end a copied range with this marker, also where
      // the selection did not take the line break in. Ours means it.
      if (/Apple-interchange-newline/.test(attr(node, 'class') ?? '')) {
        if (this.source === 'treapwriter') {
          this.flush();
          this.out.push(lineEnd());
        }
        return;
      }
      return this.lineBreak(ctx);
    }
    if (tag === 'img') return this.image(node, ctx);
    if (tag === 'ul' || tag === 'ol') return this.list(node, tag, ctx);
    if (tag === 'li') return this.listItem(node, ctx.listKind ?? BULLET, ctx);
    if (tag === 'table') return this.table(node, ctx);
    if (tag === 'pre') return this.pre(node, ctx);
    if (tag === 'blockquote') {
      // One that is all a list item has so far is the item's text.
      const bare = ctx.item && this.item === ctx.item && !this.cur.inlines.length;
      if (!bare) this.flush();
      const inner = this.inlineCtx(node, tag, ctx);
      if (!bare) {
        const indent = ctx.item ? { indent: String(Math.min(ctx.item.level + 1, MAX_INDENT)) } : null;
        Object.assign(inner, { kind: QUOTE, blockAttrs: indent, item: null });
      }
      for (const c of childrenOf(node)) this.walk(c, inner);
      this.flush();
      return;
    }
    if (tag === 'hr') return ctx.code ? this.flush() : this.pushBreak(RULE, node, ctx.blockSug);
    if (tag in HEADING_TAGS || tag === 'p' || BLOCK_TAGS.has(tag)) return this.block(node, tag, ctx);

    const inner = this.inlineCtx(node, tag, ctx);
    if (this.foreign) {
      const tabs = Number.parseInt(styleOf(node)['mso-tab-count'], 10);
      if (tabs > 0) return this.text('\t'.repeat(Math.min(tabs, 20)), { ...inner, pre: true });
      const cls = attr(node, 'class') ?? '';
      if (/Apple-tab-span/.test(cls)) return this.text(textOf(node), { ...inner, pre: true });
      // Word and Safari write the spaces of a run as no-break ones, which
      // nobody typed.
      if (/^yes/.test(styleOf(node)['mso-spacerun'] ?? '') || /Apple-converted-space/.test(cls)) {
        return this.text(textOf(node).replace(/[\s\u00a0]/g, ' '), { ...inner, pre: true });
      }
    }
    for (const c of childrenOf(node)) this.walk(c, inner);
  }

  blockAttrsOf(node, ctx, withIndent) {
    const attrs = { ...(ctx.blockAttrs ?? {}) };
    // The host's attributes are this element's own, never an outer one's.
    for (const key of openKeys(attrs)) delete attrs[key];
    Object.assign(attrs, openAttrsOf(node));
    const align = alignOf(node, ctx.dir);
    if (align) attrs.align = align;
    if (ctx.dir === 'rtl' || ctx.dir === 'ltr') attrs.dir = ctx.dir;
    // A container's line height is inherited, its margins are its own.
    const tag = tagOf(node);
    if (tag === 'p' || tag === 'li' || tag in HEADING_TAGS) addSpacing(node, attrs, this.source);
    else {
      const line = lineHeightOf(node, this.source);
      if (line !== null) attrs.lineheight = line;
    }
    if (withIndent) {
      const own = attr(node, 'data-indent');
      const indent = own !== null && own !== undefined ? intAttr(own, 0, MAX_INDENT) : indentFromMargin(styleOf(node));
      if (indent) attrs.indent = String(indent);
    }
    return attrs;
  }

  // Lines copied from VS Code, a <div> each, in the colours of its theme:
  // several are a code block, one is words for the sentence it goes into.
  codeLines(node, ctx) {
    const lines = childrenOf(node).filter((c) => c.nodeType === ELEMENT_NODE).map((c) => cleanText(textOf(c)));
    if (lines.length < 2) return this.text(lines[0] ?? textOf(node), { ...ctx, pre: true });
    const attrs = this.lang ? { lang: this.lang } : null;
    for (const line of lines) {
      this.open(CODE, attrs);
      if (line) pushInline(this.cur.inlines, line, 0, null);
      this.flush();
    }
  }

  block(node, tag, ctx) {
    if (this.foreign && tag === 'div' && !ctx.item && isEditorCode(node)) return this.codeLines(node, ctx);
    const cls = attr(node, 'class') ?? '';
    // Word lists are flat paragraphs whose style names the list and level.
    const msoList = /mso-list\s*:\s*l\d+\s+level(\d+)/i.exec(attr(node, 'style') ?? '');
    const marker = msoList && !ctx.item ? msoMarker(node) ?? '' : null;
    if (marker !== null && !(tag in HEADING_TAGS)) {
      const kind = isOrderedMarker(marker) ? ORDERED : BULLET;
      const level = Math.min(MAX_INDENT, Math.max(0, Number(msoList[1]) - 1));
      const attrs = { ...this.blockAttrsOf(node, ctx, false), indent: level ? String(level) : undefined };
      this.flush();
      // Word writes the number it showed as the marker.
      const shown = kind === ORDERED ? markerNumbers(marker) : [];
      if (shown.length && !shown.includes(this.numbering.next(level, null))) attrs.start = this.numbering.startFor(level, shown[0]);
      if (kind === ORDERED ? !shown.some((n) => shownNumber(n, level) === marker) : !isPlainBullet(marker)) {
        this.onListChange?.(kind === ORDERED ? 'listNumbers' : 'bullets');
      }
      this.open(kind, attrs);
      const inner = this.inlineCtx(node, tag, { ...ctx, kind, blockAttrs: null });
      for (const c of childrenOf(node)) this.walk(c, inner);
      this.flush();
      return;
    }
    const isPara = tag === 'p' || tag in HEADING_TAGS;
    if (ctx.code) {
      // A line of code in an element of its own, in some pages every one.
      this.endPart();
      const inner = this.inlineCtx(node, tag, ctx);
      for (const c of childrenOf(node)) this.walk(c, inner);
      this.endPart();
      return;
    }
    if (ctx.item) {
      // Paragraphs inside one list item stay one item, joined by line
      // breaks, so the item count matches what the user copied.
      if (isPara || tag === 'div') {
        // Google Docs puts an item's spacing on the paragraph inside it.
        if (this.item === ctx.item && !this.cur.inlines.length) {
          const own = cleanBlockAttrs({ ...this.blockAttrsOf(node, ctx, false), ...this.cur.attrs });
          if (own) this.cur.attrs = own;
        }
        this.endPart();
        if (!this.cur) this.begin(ctx);
        const inner = this.inlineCtx(node, tag, ctx);
        for (const c of childrenOf(node)) this.walk(c, inner);
        this.endPart();
        return;
      }
    }
    let kind = ctx.kind;
    if (tag in HEADING_TAGS) kind = HEADING_TAGS[tag];
    else if (tag === 'p' && attr(node, 'role') === 'heading') kind = intAttr(attr(node, 'aria-level'), 1, 6) ?? kind;
    else if (this.source === 'word' && /\bMsoTitle\b/.test(cls)) kind = 1;
    else if (this.source === 'word' && /\bMsoSubtitle\b/.test(cls)) kind = 2;
    else if (this.source === 'word' && /\bMso(Intense)?Quote\b/.test(cls)) kind = QUOTE;
    // A numbered heading hangs by the room its number takes.
    const blockAttrs = this.blockAttrsOf(node, ctx, marker === null);
    if (isPara) {
      const hollow = this.foreign && isHollow(node);
      if (hollow && !this.cur && this.out.length && breakOf(this.out[this.out.length - 1])) return;
      this.open(kind, blockAttrs);
      const inner = this.inlineCtx(node, tag, { ...ctx, kind, blockAttrs });
      // A heading cannot be a list item here, and the text around it may well
      // name its number.
      if (marker && isOrderedMarker(marker)) this.text(`${marker} `, inner);
      for (const c of childrenOf(node)) this.walk(c, inner);
      this.flush();
      if (hollow) this.hollow = this.out[this.out.length - 1];
      return;
    }
    // A generic container: its loose inline content forms paragraphs, its
    // block children form their own.
    this.flush();
    const inner = this.inlineCtx(node, tag, { ...ctx, blockAttrs: Object.keys(blockAttrs).length ? blockAttrs : null });
    const ruled = isRuled(node);
    if (!ruled || textOf(node).trim()) for (const c of childrenOf(node)) this.walk(c, inner);
    this.flush();
    if (ruled) this.pushBreak(RULE, null, null);
  }

  image(node, ctx) {
    // Google Docs draws the box of a checklist item as a picture.
    if (attr(node, 'aria-roledescription') === 'checkbox') return;
    const alt = attr(node, 'alt') ?? '';
    const [w, h] = ['width', 'height'].map((side) => sideOf(node, side));
    if (this.foreign) {
      // Mail and chat programs draw their emoji as pictures.
      if (EMOJI.test(alt) && !(w > 72)) return this.text(alt, ctx);
      // The dot that tells the sender of a mail who opened it.
      if ((w !== null && w <= 1) || (h !== null && h <= 1)) return;
    }
    const src = safeImageUrl(imageUrl(attr(node, 'src'))) ?? uploadAddress(attr(node, UPLOAD_ATTR));
    if (ctx.noImages) return;
    if (!src) {
      // Word names a file on the disk of the one who copied, and mail a part of
      // itself. Pages have data: addresses only to stand in for a picture.
      if (this.foreign && /^\s*(?!data:)\S/i.test(attr(node, 'src') ?? '')) this.onLostPicture?.();
      return;
    }
    // Text after the image opens a new block of the paragraph's kind
    // through ctx, so the image always ends up a paragraph of its own.
    this.pushImage(src, alt, w, ctx.attrs?.link, ctx.blockAttrs, ctx.blockSug);
  }

  list(node, tag, ctx) {
    this.flush();
    const depth = ctx.listDepth === undefined ? 0 : ctx.listDepth + 1;
    let kind = tag === 'ol' ? ORDERED : BULLET;
    const lst = (styleOf(node)['list-style-type'] ?? '').toLowerCase();
    if (ORDERED_STYLES.test(lst)) kind = ORDERED;
    else if (/^(disc|circle|square)/.test(lst)) kind = BULLET;
    const type = attr(node, 'data-type');
    if (type === 'taskList' || /contains-task-list/.test(attr(node, 'class') ?? '')) kind = TASK;
    // The number the next item of this list shows.
    const count = { next: intAttr(attr(node, 'start'), 1, 99999) ?? 1 };
    const inner = { ...ctx, listDepth: depth, listKind: kind, item: null, count };
    for (const c of childrenOf(node)) {
      if (c.nodeType === TEXT_NODE && !/\S/.test(c.textContent ?? '')) continue;
      this.walk(c, inner);
    }
    this.flush();
  }

  listItem(node, listKind, ctx) {
    this.flush();
    // Editors that cannot nest a list directly in a list wrap it in an item
    // of its own, which shows as an empty bullet no one wrote.
    if (holdsOnlyLists(node)) {
      const inner = this.inlineCtx(node, 'li', ctx);
      for (const c of childrenOf(node)) if (c.nodeType !== TEXT_NODE) this.walk(c, inner);
      return;
    }
    let kind = listKind;
    const st = styleOf(node);
    const lst = (st['list-style-type'] ?? '').toLowerCase();
    if (ORDERED_STYLES.test(lst)) kind = ORDERED;
    else if (/^(disc|circle|square)/.test(lst) && kind !== TASK) kind = BULLET;
    let checked = null;
    const dataChecked = attr(node, 'data-checked');
    const ariaChecked = this.foreign && attr(node, 'role') === 'checkbox' ? attr(node, 'aria-checked') : null;
    if (attr(node, 'data-type') === 'taskItem' || dataChecked !== null || ariaChecked !== null) {
      kind = TASK;
      // An item that does not say whether it is ticked stays one that does not.
      const state = dataChecked ?? ariaChecked;
      if (state !== null) checked = state === 'true';
    } else {
      const box = findCheckbox(node);
      if (box) {
        kind = TASK;
        checked = attr(box, 'checked') !== null;
      }
    }
    let level = ctx.listDepth ?? 0;
    // Word for the web and Slack write every level as a list of its own.
    const aria = intAttr(attr(node, 'aria-level') ?? attr(node, 'data-aria-level'), 1, MAX_INDENT + 1);
    if (aria) level = aria - 1;
    else level = intAttr(attr(node, 'data-stringify-indent'), 0, MAX_INDENT) ?? level;
    const own = attr(node, 'data-indent');
    if (own !== null && own !== undefined) level = intAttr(own, 0, MAX_INDENT) ?? level;
    level = Math.min(MAX_INDENT, level);
    const attrs = { ...this.blockAttrsOf(node, { blockAttrs: null, dir: ctx.dir }, false) };
    if (level) attrs.indent = String(level);
    if (checked !== null) attrs.checked = String(checked);
    let number = null;
    if (kind === ORDERED && ctx.count) {
      number = intAttr(attr(node, 'value'), 1, 99999) ?? ctx.count.next;
      ctx.count.next = number + 1;
      // Our own copy says which items were given a number. The rest count on
      // wherever they are pasted.
      if (this.foreign) attrs.start = this.numbering.startFor(level, number);
      else {
        attrs.start = attr(node, 'data-tpw-start');
        number = null;
      }
    }
    const item = { level, number, written: false };
    this.open(kind, attrs);
    this.item = item;
    const inner = this.inlineCtx(node, 'li', { ...ctx, kind, blockAttrs: attrs, item });
    for (const c of childrenOf(node)) this.walk(c, inner);
    this.flush();
  }

  pre(node, ctx) {
    this.flush();
    const code = ctx.code ? null : findTag(node, 'code');
    const cls = `${attr(node, 'class') ?? ''} ${code ? attr(code, 'class') ?? '' : ''}`;
    const m = /(?:^|\s)(?:language|lang)-([A-Za-z0-9+\-#._]+)/.exec(cls);
    const lang = attr(node, 'data-lang') ?? attr(node, 'data-language') ?? (m ? m[1] : null);
    const dir = this.foreign ? ctx.dir === 'rtl' && 'rtl' : dirOf(node);
    const blockAttrs = { ...(lang && { lang }), ...(dir && { dir }), ...openAttrsOf(node) };
    this.open(CODE, blockAttrs);
    this.codeBreak = false;
    this.ended = false;
    const inner = { ...this.inlineCtx(node, 'pre', ctx), kind: CODE, blockAttrs, code: true, pre: true };
    for (const c of childrenOf(node)) this.walk(c, inner);
    this.codeBreak = false;
    this.flush();
  }

  // What this editor wrote of the suggestions about a row or a cell (see
  // lineMarks in clipboard-html.js), or null.
  lineSug(node, ops = ['ins', 'del']) {
    if (this.foreign) return null;
    const found = ops.map((op) => [op, attr(node, `data-tpw-${op}`)]).filter(([, value]) => value && suggestionValid(value));
    return found.length ? Object.fromEntries(found) : null;
  }

  // Rows in order; those of a <thead> also go into `heads`. A row nobody saw
  // stays out: one hidden in Excel, or the empty one with which Word ends a
  // table whose columns do not line up.
  collectRows(node, out, heads) {
    for (const c of childrenOf(node)) {
      const t = tagOf(c);
      if (!['tr', 'thead', 'tbody', 'tfoot'].includes(t) || this.hidden(c, t)) continue;
      if (t !== 'tr') this.collectRows(c, out, heads);
      else if (this.source !== 'word' || attr(c, 'height') !== '0' || textOf(c).trim()) {
        out.push(c);
        if (tagOf(node) === 'thead') heads.add(c);
      }
    }
  }

  cellsOf(tr) {
    return childrenOf(tr).filter((c) => ['td', 'th'].includes(tagOf(c)) && !this.hidden(c, tagOf(c)));
  }

  table(node, ctx) {
    this.flush();
    for (const c of childrenOf(node)) {
      if (tagOf(c) !== 'caption' || this.hidden(c, 'caption')) continue;
      this.block(c, 'caption', { ...ctx, kind: PARAGRAPH, blockAttrs: null, item: null });
    }
    const trs = [];
    const heads = new Set();
    this.collectRows(node, trs, heads);
    if (!trs.length) return;
    if (ctx.inCell) {
      // A table inside a table cell flattens to its cells' paragraphs.
      for (const tr of trs) {
        for (const td of this.cellsOf(tr)) {
          this.flush();
          const inner = this.cellCtx(td, ctx);
          for (const c of childrenOf(td)) this.walk(c, inner);
          this.flush();
        }
      }
      return;
    }
    const grid = [];
    const rowCount = trs.length;
    const fits = spanRoom();
    for (let r = 0; r < rowCount; r++) {
      grid[r] = grid[r] ?? [];
      let c = 0;
      for (const td of this.cellsOf(trs[r])) {
        while (grid[r][c]) c++;
        let cs = intAttr(attr(td, 'colspan'), 1, MAX_COLSPAN) ?? 1;
        let rs = intAttr(attr(td, 'rowspan'), 1, rowCount - r) ?? 1;
        if (cs * rs > 1 && !fits(cs * rs)) cs = rs = 1;
        const cell = { blocks: cellBlocks(td, this, ctx.dir) };
        const attrs = {};
        if (cs > 1) attrs.colspan = String(cs);
        if (rs > 1) attrs.rowspan = String(rs);
        Object.assign(attrs, openAttrsOf(td));
        if (Object.keys(attrs).length) cell.attrs = attrs;
        const sug = this.lineSug(td);
        if (sug) cell.sug = sug;
        for (let dr = 0; dr < rs; dr++) {
          grid[r + dr] = grid[r + dr] ?? [];
          for (let dc = 0; dc < cs; dc++) grid[r + dr][c + dc] = dr || dc ? { blocks: [], covered: true } : cell;
        }
        c += cs;
      }
    }
    if (mostlyHoles(grid)) {
      for (const cell of grid.flat()) for (const b of cell?.blocks ?? []) this.add(b);
      return;
    }
    const rows = squareRows(grid);
    const cols = rows[0].length;
    if (!cols) return;
    const table = { rows };
    const own = openAttrsOf(node);
    if (Object.keys(own).length) table.attrs = own;
    if (heads.has(trs[0]) || isHeaderRow(trs[0])) table.headerrow = true;
    if (ctx.dir === 'rtl' || (ctx.dir === 'auto' && directionOf(null, textOf(node)) === 'rtl')) table.dir = 'rtl';
    const widths = colWidths(node, cols) ?? firstRowWidths(this.cellsOf(trs[0]), cols);
    if (widths) table.colwidths = widths;
    const was = this.foreign ? [] : wasAttrsOf(node, true).filter(([key]) => key === 'was-headerrow');
    if (ctx.blockSug || was.length) table.sug = { ...ctx.blockSug, ...Object.fromEntries(was) };
    const rowSug = rows.map((_, r) => this.lineSug(trs[r]));
    if (rowSug.some(Boolean)) table.rowSug = rowSug;
    this.add({ kind: TABLE, inlines: [], table });
  }
}

// Whether nothing at all is in `node`, not even the line break or space of an
// empty line someone left.
function isHollow(node) {
  return childrenOf(node).every((c) => {
    if (c.nodeType === TEXT_NODE) return !/[^ \t\n\r\f]/.test(textOf(c));
    return c.nodeType !== ELEMENT_NODE || ((tagOf(c) === 'span' || tagOf(c) in TAG_MARKS) && isHollow(c));
  });
}

// Whether Word has a line below what is in `node`, which is how it keeps the
// line that three hyphens and Enter make.
function isRuled(node) {
  const st = styleOf(node);
  const drawn = (side) => /\b(solid|double|dotted|dashed|groove|ridge|inset|outset)\b/i.test(st[side] ?? '');
  return st['mso-element'] === 'para-border-div' && drawn('border-bottom') && !['border', 'border-top', 'border-left', 'border-right'].some(drawn);
}

// VS Code's copy: one element with its theme's colours, a fixed width font
// and its spaces kept, and in it a <div> of plain runs or a <br> for each line.
// A web page's code can have the same look, but its lines or parts of a line
// in any other elements.
function isEditorCode(node) {
  const st = styleOf(node);
  if (st['white-space'] !== 'pre' || !st['background-color'] || !/mono|menlo|consolas|courier/i.test(st['font-family'] ?? '')) return false;
  const isRun = (n) => n.nodeType !== ELEMENT_NODE || (tagOf(n) === 'span' && childrenOf(n).every((c) => c.nodeType !== ELEMENT_NODE));
  const isLine = (n) => tagOf(n) === 'br' || (tagOf(n) === 'div' && childrenOf(n).every(isRun));
  return childrenOf(node).every(isLine);
}

function findTag(node, tag) {
  for (const c of childrenOf(node)) {
    const found = tagOf(c) === tag ? c : findTag(c, tag);
    if (found) return found;
  }
  return null;
}

function findCheckbox(li) {
  for (const c of childrenOf(li)) {
    if (c.nodeType !== ELEMENT_NODE) continue;
    const t = tagOf(c);
    if (t === 'ul' || t === 'ol') return null;
    if (t === 'input' && (attr(c, 'type') ?? '').toLowerCase() === 'checkbox') return c;
    const inner = findCheckbox(c);
    if (inner) return inner;
  }
  return null;
}

// Whether an <li> has a nested list and nothing else.
function holdsOnlyLists(li) {
  let list = false;
  for (const c of childrenOf(li)) {
    if (c.nodeType === TEXT_NODE) {
      if (/[^ \t\n\r\f]/.test(textOf(c))) return false;
    } else if (c.nodeType === ELEMENT_NODE || c.nodeType === undefined) {
      const t = tagOf(c);
      if (t !== 'ul' && t !== 'ol') return false;
      list = true;
    }
  }
  return list;
}

function isHeaderRow(tr) {
  const cells = childrenOf(tr).map(tagOf).filter((t) => t === 'td' || t === 'th');
  return cells.length > 0 && cells.every((t) => t === 'th');
}

function cellBlocks(td, { source, linked, places, found }, dir) {
  // An id on the table is the place of its first cell.
  const w = new Walker(source, null, null, null, linked, places.splice(0), found);
  w.note(td, 'td');
  const ctx = w.cellCtx(td, { marks: 0, attrs: null, kind: PARAGRAPH, blockAttrs: null, inCell: true, dir });
  for (const c of childrenOf(td)) w.walk(c, ctx);
  w.flush();
  const out = w.out.filter((b) => b.kind !== TABLE);
  // A lone empty paragraph is how an empty cell is written. Alignment only
  // counts on one of our own; elsewhere it came from the cell.
  if (out.length) w.mark(out[out.length - 1]);
  const bare = out.length === 1 && !out[0].places && (isEmptyPara(out[0]) || (w.foreign && isEmptyPara({ ...out[0], attrs: undefined })));
  return bare ? [] : out;
}

export function isEmptyPara(b) {
  return b.kind === PARAGRAPH && !b.inlines.length && !b.image && !b.attrs;
}

function colWidths(table, cols) {
  const widths = [];
  for (const c of childrenOf(table)) {
    if (tagOf(c) !== 'colgroup') continue;
    for (const col of childrenOf(c)) {
      if (tagOf(col) !== 'col' || styleOf(col).display === 'none') continue;
      const span = intAttr(attr(col, 'span'), 1, MAX_COLSPAN) ?? 1;
      const st = styleOf(col);
      let px = null;
      const w = attr(col, 'width') ?? st.width ?? '';
      if (/^\d+(\.\d+)?(px)?$/.test(w)) px = Math.round(Number.parseFloat(w));
      else if (/pt$/.test(w)) px = Math.round(Number.parseFloat(w) / 0.75);
      for (let k = 0; k < span; k++) widths.push(px);
    }
  }
  if (widths.length !== cols || widths.some((w) => !w || w < 1 || w > 99999)) return null;
  return widths.join(',');
}

// Word gives widths on the cells instead of a colgroup.
function firstRowWidths(tds, cols) {
  const widths = [];
  for (const td of tds) {
    if ((intAttr(attr(td, 'colspan'), 1, MAX_COLSPAN) ?? 1) !== 1) return null;
    // A percentage is a share of a page this one is not.
    const own = attr(td, 'width') ?? '';
    const w = /%/.test(own) ? null : intAttr(own, 1, 99999);
    if (!w) return null;
    widths.push(w);
  }
  return widths.length === cols ? widths.join(',') : null;
}

// The place in this page that `href` leads to, given those there are.
function placeOfHref(href, ids) {
  const place = placeIn(href?.trim());
  if (!place) return null;
  if (ids.has(place)) return place;
  try {
    return ids.has(decodeURIComponent(place)) ? decodeURIComponent(place) : null;
  } catch {
    return null;
  }
}

// The ids in the page that a link in it leads to.
function linkedIds(root) {
  const hrefs = new Set();
  const ids = new Set();
  const todo = [root];
  while (todo.length) {
    const node = todo.pop();
    if (node.nodeType === TEXT_NODE) continue;
    const link = tagOf(node) === 'a';
    if (link && placeIn(attr(node, 'href')?.trim())) hrefs.add(attr(node, 'href').trim());
    for (const id of [attr(node, 'id'), link ? attr(node, 'name') : null]) if (id && !/\s/.test(id)) ids.add(id);
    for (const c of childrenOf(node)) todo.push(c);
  }
  return new Set([...hrefs].map((href) => placeOfHref(href, ids)).filter(Boolean));
}

// What stood beside the number and the link back.
function trimNote(blocks) {
  const [first] = blocks;
  const last = blocks[blocks.length - 1];
  const trim = (block, i, edge) => {
    const run = block?.inlines?.at(i);
    if (!run) return;
    run.text = run.text.replace(edge, '');
    if (!run.text) block.inlines.splice(i, 1);
  };
  trim(first, 0, /^[\s\u00a0]+/);
  trim(last, -1, /[\s\u00a0]+$/);
}

// The size that a page sets its notes in is how they look there, and here they
// have a look of their own.
function dropNoteSize(notes) {
  const runs = notes.flatMap((n) => n.blocks.flatMap((b) => b.inlines ?? []));
  if (new Set(runs.map((run) => run.attrs?.size)).size > 1) return;
  for (const run of runs) {
    if (!run.attrs) continue;
    delete run.attrs.size;
    if (!Object.keys(run.attrs).length) delete run.attrs;
  }
}

// rootNode: a parsed body (or any node). opts.source: what detectSource
// returned for the raw string; defaults to a generic web page.
export function htmlToIR(rootNode, opts = {}) {
  const linked = linkedIds(rootNode);
  const found = linked.size ? notesInHtml(rootNode) : null;
  const walker = () => new Walker(opts.source ?? 'web', opts.lang, opts.onLostPicture, opts.onListChange, linked, [], found);
  const start = { marks: 0, attrs: null, kind: PARAGRAPH, blockAttrs: null };
  const w = walker();
  w.walk(rootNode, start);
  w.flush();
  w.mark(w.out.findLast((b) => !b.table));
  // Google Docs ends a copied table with two line breaks no one typed.
  if (w.source === 'gdocs') {
    let n = w.out.length;
    while (n && isEmptyPara(w.out[n - 1])) n--;
    if (w.out[n - 1]?.table) w.out.length = n;
  }
  const notes = (found?.notes ?? []).map(({ id, node }) => {
    const n = walker();
    // The element itself is skipped as part of the text.
    if (tagOf(node) === 'p') n.block(node, 'p', start);
    else for (const c of childrenOf(node)) n.walk(c, start);
    n.flush();
    return { id, blocks: n.out };
  });
  if (w.foreign) for (const n of notes) trimNote(n.blocks);
  if (w.foreign) dropNoteSize(notes);
  return settlePlaces(joinNotes(w.out, notes), { own: !w.foreign });
}

// Browser entry: raw clipboard HTML to IR with the native parser. `parse`
// is injectable so node tests can pass their own. `onLostPicture()` is called
// for each picture whose address is of no use here, and `onListChange(what)` for
// each item of a Word list that shows another number ('listNumbers') or bullet
// ('bullets') here.
export function parseClipboardHtml(html, parse, { lang = null, onLostPicture = null, onListChange = null } = {}) {
  const source = detectSource(html);
  const doParse = parse ?? ((s) => new DOMParser().parseFromString(s, 'text/html').body);
  const root = doParse(String(html));
  if (!root) return [];
  if (source !== 'treapwriter') {
    const rules = classRules(String(html));
    if (Object.keys(rules).length) applyClassRules(root, rules);
  }
  return htmlToIR(root, { source, lang, onLostPicture, onListChange });
}

