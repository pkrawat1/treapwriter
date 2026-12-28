// A .docx to clipboard IR, the shape an HTML import hands to pasteIR. The
// file comes from outside, so every address, colour, font and attribute
// passes the same checks a pasted one does (clipboard-ir.js), and nothing
// the document points at is fetched: a linked picture is reported, not
// loaded.
//
// Word keeps a list's numbers, a paragraph's look and a link's address in
// other parts than the text; this file resolves those and leaves the rest
// of Word's formatting behind, as the HTML paste does.
//
// Tracked changes come in as suggestions (dom/suggest.js). Those to some rows
// of a table, or to a format that is left behind, have no counterpart: they
// are accepted and counted.
import { eachBlock, settlePlaces } from '../anchors.js';
import { MARK_KEY, NOTE_KEY, REF, joinNotes, markOf, newNoteId } from '../notes.js';
import {
  MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE, MARK_STRIKE, MARK_SUB, MARK_SUP,
  PARAGRAPH, H6, QUOTE, CODE, BULLET, ORDERED, TASK, TABLE, SOFT_BREAK, MAX_INDENT, FLOW_BLOCK_ATTRS,
  isListKind, isHeadingKind, safeLink, safeImageUrl, safeAlt, cleanInlineAttrs, cleanBlockAttrs, pushInline, contentsText,
  parseImageText, blockText, indentOf, breakOf, PAGE_BREAK, RULE,
} from '../clipboard-ir.js';
import { MAX_COLSPAN, mostlyHoles, spanRoom, squareRows } from '../table-limits.js';
import { suggestedBlocks } from '../table-lines.js';
import { MAX_IMAGE_BYTES } from '../clipboard-transfer.js';
import { directionOf } from '../text-direction.js';
import { newSuggestionId } from '../dom/suggest.js';
import { textFormat } from '../dom/format-changes.js';
import { WAS_ON_TEXT, WAS_ON_BLOCK, blockAttrValid, markWas } from '../format-attrs.js';
import { commentIds, MAX_IDS } from '../dom/comments-core.js';
import { importedAuthor, isImported } from '../colors.js';
import { imageInfo, ownStyleNames, AFTER_TABLE, FORMULA, INLINE_CODE } from './docx.js';
import { numberText, shownNumber, isPlainBullet } from '../list-numbering.js';
import { readPage } from './docx-page.js';
import { ZipReader, ZipError } from './unzip.js';
import { parseXml, decodeXml, child, children, descendants, valOf, XmlError } from './docx-xml.js';
import { ommlToLatex, ommlToLine } from './docx-math.js';
import { readComments, COMMENT_PARTS } from './docx-comments.js';

export const MAX_DOCX_BYTES = 100 * 1024 * 1024;
const MAX_PART_BYTES = 48 * 1024 * 1024;
// Bytes of pictures one import may put into the document as data URLs. A
// file can show one stored picture any number of times.
const MAX_INLINED_BYTES = 48 * 1024 * 1024;
// What the HTML paste keeps of a table.

const TWIPS_PER_PX = 15;
const EMU_PER_PX = 9525;
const INDENT_TWIPS = 720;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp']);

// Attributes an imported paragraph can have beyond those a paste carries.
const PARA_ATTRS = [...new Set([...FLOW_BLOCK_ATTRS, 'start', 'dir'])];
const PICTURE_ATTRS = ['align', 'indent', 'lineheight', 'spacebefore', 'spaceafter'];

const HIGHLIGHTS = {
  yellow: '#ffff00', green: '#00ff00', cyan: '#00ffff', magenta: '#ff00ff', blue: '#0000ff', red: '#ff0000',
  darkBlue: '#000080', darkCyan: '#008080', darkGreen: '#008000', darkMagenta: '#800080', darkRed: '#800000',
  darkYellow: '#808000', darkGray: '#808080', lightGray: '#c0c0c0', black: '#000000', white: '#ffffff',
};

// Symbol fonts keep their glyphs in the private use area, where another font
// has nothing to show. That of Symbol is all Greek and mathematics, which a
// text cannot do without, and starts at 20 and again at a0. Of the others these
// are the ones people type.
const GREEK = ' !\u2200#\u2203%&\u220b()\u2217+,\u2212./0123456789:;<=>?'
  + '\u2245\u0391\u0392\u03a7\u0394\u0395\u03a6\u0393\u0397\u0399\u03d1\u039a\u039b\u039c\u039d\u039f\u03a0\u0398\u03a1\u03a3\u03a4\u03a5\u03c2\u03a9\u039e\u03a8\u0396[\u2234]\u22a5_'
  + '\u203e\u03b1\u03b2\u03c7\u03b4\u03b5\u03c6\u03b3\u03b7\u03b9\u03d5\u03ba\u03bb\u03bc\u03bd\u03bf\u03c0\u03b8\u03c1\u03c3\u03c4\u03c5\u03d6\u03c9\u03be\u03c8\u03b6{|}\u223c';
const MATHS = '\u20ac\u03d2\u2032\u2264\u2044\u221e\u0192\u2663\u2666\u2665\u2660\u2194\u2190\u2191\u2192\u2193'
  + '\u00b0\u00b1\u2033\u2265\u00d7\u221d\u2202\u2022\u00f7\u2260\u2261\u2248\u2026\u23d0\u23af\u21b5'
  + '\u2135\u2111\u211c\u2118\u2297\u2295\u2205\u2229\u222a\u2283\u2287\u2284\u2282\u2286\u2208\u2209'
  + '\u2220\u2207\u00ae\u00a9\u2122\u220f\u221a\u22c5\u00ac\u2227\u2228\u21d4\u21d0\u21d1\u21d2\u21d3'
  + '\u25ca\u27e8\u00ae\u00a9\u2122\u2211\u239b\u239c\u239d\u23a1\u23a2\u23a3\u23a7\u23a8\u23a9\u23aa'
  + '?\u27e9\u222b\u2320\u23ae\u2321\u239e\u239f\u23a0\u23a4\u23a5\u23a6\u23ab\u23ac\u23ad';
const glyphs = (first, chars) => [...chars].map((c, i) => [(first + i).toString(16), c]);
const SYMBOLS = {
  symbol: Object.fromEntries([...glyphs(0x20, GREEK), ...glyphs(0xa0, MATHS)]),
  wingdings: {
    fc: '\u2713', fb: '\u2717', fe: '\u2611', fd: '\u2612', a8: '\u2610', '6f': '\u2610', e0: '\u2192', df: '\u2190', e1: '\u2191', e2: '\u2193',
    a7: '\u25aa', '6c': '\u25cf', '6e': '\u25a0', '75': '\u25c6', '76': '\u2756', ab: '\u2605', d8: '\u27a2', f0: '\u21e8', '4a': '\u263a', '4c': '\u2639',
    '28': '\u260e', '2a': '\u2709', '46': '\u261e', ...Object.fromEntries([...glyphs(0x81, '\u2460\u2461\u2462\u2463\u2464\u2465\u2466\u2467\u2468\u2469'), ...glyphs(0x8c, '\u2776\u2777\u2778\u2779\u277a\u277b\u277c\u277d\u277e\u277f')]),
  },
  'wingdings 2': { '50': '\u2713', '4f': '\u2717', '52': '\u2611', '53': '\u2612', a3: '\u2610' },
};
const symbolOf = (font, code) => SYMBOLS[(font ?? '').toLowerCase()]?.[(code & 0xff).toString(16)];

// The signs macOS offers for a list, and numbers of up to four digits,
// repeated letters or Roman numerals, with what may close them.
const TYPED_MARKER = /^\t(?:[•◦▪■□◆◇⁃–✓●○‣-]|\(?(\d{1,4}|([a-z])\2{0,2}|[ivxlc]{1,7})[.)]?)\t/i;

// A file that cannot be opened. `why` is what the File menu tells who picked
// it (see WHY in index.js).
export class FileError extends Error {
  constructor(message, { why, cause } = {}) {
    super(message, { cause });
    this.why = why;
  }
}

export class DocxError extends FileError {
  constructor(message, { why = 'badDocx', cause } = {}) {
    super(message, { why, cause });
  }
}

const isOn = (node, name) => {
  const el = child(node, name);
  return el ? !['0', 'false', 'off', 'none'].includes(el.attrs.val) : null;
};

const twips = (v) => (/^-?\d+(\.\d+)?$/.test(v ?? '') ? Number(v) : null);
// How many columns a cell takes or a row leaves out.
const columns = (v) => Math.max(0, Math.min(MAX_COLSPAN, Math.trunc(twips(v) ?? 0)));
const hexColor = (v) => (/^[0-9a-f]{6}$/i.test(v ?? '') ? `#${v.toLowerCase()}` : null);

// The run properties an element sets, and only those. false turns off what a
// style turned on.
function readRunProps(rPr) {
  const out = {};
  if (!rPr) return out;
  const bold = isOn(rPr, 'b');
  if (bold !== null) out.bold = bold;
  const italic = isOn(rPr, 'i');
  if (italic !== null) out.italic = italic;
  const strikes = [isOn(rPr, 'strike'), isOn(rPr, 'dstrike')].filter((x) => x !== null);
  if (strikes.length) out.strike = strikes.includes(true);
  const under = isOn(rPr, 'u');
  if (under !== null) out.underline = under;
  const hidden = isOn(rPr, 'vanish');
  if (hidden !== null) out.hidden = hidden;
  const caps = isOn(rPr, 'caps');
  if (caps !== null) out.caps = caps;
  const smallCaps = isOn(rPr, 'smallCaps');
  if (smallCaps !== null) out.smallCaps = smallCaps;
  const va = valOf(rPr, 'vertAlign');
  if (va) out.script = va === 'subscript' ? MARK_SUB : va === 'superscript' ? MARK_SUP : 0;
  const color = child(rPr, 'color');
  if (color) out.color = hexColor(color.attrs.val);
  const shade = child(rPr, 'shd');
  if (shade) out.shade = hexColor(shade.attrs.fill);
  const hl = valOf(rPr, 'highlight');
  if (hl) out.highlight = HIGHLIGHTS[hl] ?? null;
  // Text in a right-to-left script goes by properties of its own.
  const rtl = isOn(rPr, 'rtl') ?? isOn(rPr, 'cs');
  if (rtl !== null) out.rtl = rtl;
  const boldCs = isOn(rPr, 'bCs');
  if (boldCs !== null) out.boldCs = boldCs;
  const italicCs = isOn(rPr, 'iCs');
  if (italicCs !== null) out.italicCs = italicCs;
  const sizeCs = twips(valOf(rPr, 'szCs'));
  if (sizeCs > 0) out.sizeCs = `${sizeCs / 2}pt`;
  const fonts = child(rPr, 'rFonts');
  if (fonts?.attrs.cstheme) out.fontCs = null;
  else if (fonts?.attrs.cs) out.fontCs = fonts.attrs.cs;
  // A theme font is the document's own text or heading font.
  if (fonts?.attrs.asciiTheme) out.font = null;
  else if (fonts?.attrs.ascii ?? fonts?.attrs.hAnsi) out.font = fonts.attrs.ascii ?? fonts.attrs.hAnsi;
  const size = twips(valOf(rPr, 'sz'));
  if (size > 0) out.size = `${size / 2}pt`;
  return out;
}

const TOGGLES = ['bold', 'italic', 'boldCs', 'italicCs', 'strike', 'hidden', 'caps', 'smallCaps'];

// Between styles a toggle flips: a bold character style on a paragraph whose
// style is bold gives plain text.
function overStyle(base, props) {
  const out = { ...base, ...props };
  for (const key of TOGGLES) if (base[key] && props[key]) out[key] = false;
  return out;
}

// What is a horizontal line here: a border below a paragraph and nowhere else.
// As text that tells it from another, or null.
function ruleBelow(pBdr) {
  const drawn = pBdr.kids.filter((el) => el.attrs && !['nil', 'none'].includes(el.attrs.val ?? 'none'));
  return drawn.length === 1 && drawn[0].name === 'bottom' ? JSON.stringify(drawn[0].attrs) : null;
}

function readParaProps(pPr) {
  const out = {};
  if (!pPr) return out;
  const jc = valOf(pPr, 'jc');
  if (jc) out.jc = jc;
  const bidi = isOn(pPr, 'bidi');
  if (bidi !== null) out.bidi = bidi;
  const ind = child(pPr, 'ind');
  const left = twips(ind?.attrs.start ?? ind?.attrs.left);
  if (left !== null) out.left = left;
  // macOS spells it first-line, for a hanging indent too.
  const first = twips(ind?.attrs.firstLine ?? ind?.attrs['first-line']);
  const hanging = twips(ind?.attrs.hanging);
  if (hanging !== null) out.first = -hanging;
  else if (first !== null) out.first = first;
  const spacing = child(pPr, 'spacing')?.attrs ?? {};
  for (const side of ['before', 'after']) {
    // Automatic spacing is what a browser would give the paragraph.
    if (/^(1|true|on)$/.test(spacing[`${side}Autospacing`] ?? '')) out[side] = null;
    else if (twips(spacing[side]) !== null) out[side] = Math.round(twips(spacing[side]) / 20);
  }
  // An absolute height says nothing about the spacing someone picked.
  const line = twips(spacing.line);
  if (line !== null) out.line = (spacing.lineRule ?? 'auto') === 'auto' ? Math.round((line / 240) * 100) / 100 : null;
  const contextual = isOn(pPr, 'contextualSpacing');
  if (contextual !== null) out.contextual = contextual;
  const newPage = isOn(pPr, 'pageBreakBefore');
  if (newPage !== null) out.newPage = newPage;
  const border = child(pPr, 'pBdr');
  if (border) out.rule = ruleBelow(border);
  const num = child(pPr, 'numPr');
  if (num) {
    const id = valOf(num, 'numId');
    if (id !== null) out.numId = id;
    const level = valOf(num, 'ilvl');
    if (level !== null) out.level = Number(level) || 0;
  }
  return out;
}

function kindOfStyle(name) {
  const n = name.toLowerCase();
  const h = /^heading ?([1-9])$/.exec(n);
  if (h) return Math.min(H6, Number(h[1]));
  if (n === 'title') return 1;
  if (n === 'subtitle') return 2;
  if (/^(intense )?quote$|^block text$/.test(n)) return QUOTE;
  if (/^(code|source code|html preformatted)$/.test(n)) return CODE;
  return null;
}

class Styles {
  constructor(root) {
    this.byId = new Map();
    this.cache = new Map();
    const styles = child(root, 'styles');
    for (const s of children(styles, 'style')) {
      if (!s.attrs.styleId || this.byId.has(s.attrs.styleId)) continue;
      this.byId.set(s.attrs.styleId, s);
      if (s.attrs.type === 'paragraph' && ['1', 'true', 'on'].includes(s.attrs.default)) this.defaultId = s.attrs.styleId;
    }
    const docDefaults = child(styles, 'docDefaults');
    this.basePara = readParaProps(child(child(docDefaults, 'pPrDefault'), 'pPr'));
    this.plain = {
      ...readRunProps(child(child(docDefaults, 'rPrDefault'), 'rPr')),
      ...readRunProps(child(this.byId.get(this.defaultId), 'rPr')),
    };
  }

  // The style and those it is based on, the base first.
  chain(id) {
    const out = [];
    const seen = new Set();
    for (let s = this.byId.get(id); s && !seen.has(s) && out.length < 32; s = this.byId.get(valOf(s, 'basedOn'))) {
      seen.add(s);
      out.unshift(s);
    }
    return out;
  }

  para(id = this.defaultId) {
    const key = `p:${id}`;
    let info = this.cache.get(key);
    if (info) return info;
    info = { kind: null, para: { ...this.basePara }, run: {} };
    const chain = this.chain(id);
    if (!chain.length && id) info.kind = kindOfStyle(id);
    for (const s of chain) {
      const own = s.attrs.styleId;
      const name = valOf(s, 'name') ?? own;
      // Based on a heading, and not one of the text.
      info.kind = /^toc heading$/i.test(name) ? null : kindOfStyle(name) ?? info.kind;
      // Each level of these lists is a list of its own, at its first level.
      const inner = /^list (?:bullet|number) ([2-5])$/i.exec(name);
      if (inner) info.listLevel = Number(inner[1]) - 1;
      // As docx.js names the style of a block in a language.
      if (info.kind === CODE) info.lang = /^Code \((.+)\)$/.exec(name)?.[1] ?? info.lang;
      const props = readParaProps(child(s, 'pPr'));
      if (props.numId !== undefined) props.numStyle = own;
      Object.assign(info.para, props);
      // What the default style sets is how the whole document looks, and the
      // editor has a look of its own.
      if (own !== this.defaultId) Object.assign(info.run, readRunProps(child(s, 'rPr')));
    }
    this.cache.set(key, info);
    return info;
  }

  // Run properties of a character style. A link looks like one already.
  char(id) {
    const key = `c:${id}`;
    let props = this.cache.get(key);
    if (props) return props;
    props = {};
    for (const s of this.chain(id)) {
      const name = (valOf(s, 'name') ?? '').toLowerCase();
      if (/^(followed)?hyperlink$/.test(name)) continue;
      Object.assign(props, readRunProps(child(s, 'rPr')));
      if (/^(html code|verbatim char|inline code(?: link)?|code char)$/.test(name)) props.code = true;
    }
    this.cache.set(key, props);
    return props;
  }
}

class Numbering {
  constructor(root, styles) {
    this.styles = styles;
    const numbering = child(root, 'numbering');
    this.abstracts = new Map(children(numbering, 'abstractNum').map((n) => [n.attrs.abstractNumId, n]));
    this.nums = new Map(children(numbering, 'num').map((n) => [n.attrs.numId, n]));
    this.counters = new Map();
    this.used = new Set();
  }

  // The same lists, counted from their start.
  fresh() {
    return Object.assign(Object.create(Numbering.prototype), this, { counters: new Map(), used: new Set() });
  }

  // Where a numbering lives, following the one hop a list style adds.
  abstractOf(numId, hop = true) {
    const num = this.nums.get(numId);
    const id = valOf(num, 'abstractNumId');
    const abs = this.abstracts.get(id);
    const link = hop && valOf(abs, 'numStyleLink');
    const linked = link ? this.styles.para(link).para.numId : undefined;
    if (linked === undefined) return { num, id, abs };
    const found = this.abstractOf(linked, false);
    // Where this list starts over is said on its own w:num.
    return child(num, 'lvlOverride') ? { ...found, num } : found;
  }

  // The level a style numbers its paragraphs at, when it only names the list.
  levelOfStyle(numId, styleId) {
    const { abs } = this.abstractOf(numId);
    const lvl = children(abs, 'lvl').find((l) => valOf(l, 'pStyle') === styleId);
    return Number(lvl?.attrs.ilvl) || 0;
  }

  // Counts one paragraph and returns { kind, level, number, label }, or null when
  // the paragraph shows no marker. `label` is the marker as Word writes it, with
  // the space after it, and `kind` null where it has neither number nor bullet.
  next(numId, level) {
    const { num, id, abs } = this.abstractOf(numId);
    if (!abs) return null;
    level = Math.max(0, Math.min(MAX_INDENT, level));
    const levelEl = (n) => {
      const over = children(num, 'lvlOverride').find((o) => Number(o.attrs.ilvl) === n);
      return { over, lvl: child(over, 'lvl') ?? children(abs, 'lvl').find((l) => Number(l.attrs.ilvl) === n) };
    };
    const { over, lvl } = levelEl(level);
    let counts = this.counters.get(id);
    if (!counts) this.counters.set(id, (counts = []));
    // Lists of one definition count on from each other until one restarts.
    const key = `${numId}:${level}`;
    const restart = this.used.has(key) ? null : valOf(over, 'startOverride');
    this.used.add(key);
    // A list told where to start does so each time it starts over.
    const start = Number(valOf(over, 'startOverride') ?? valOf(lvl, 'start') ?? 1);
    if (restart !== null) counts[level] = Number(restart);
    else counts[level] = counts[level] === undefined ? start : counts[level] + 1;
    for (let n = level + 1; n < counts.length; n++) {
      // The highest level, counted from 1, that it starts over after.
      const after = valOf(levelEl(n).lvl, 'lvlRestart');
      if (after === null || level < Number(after)) counts[n] = undefined;
    }
    const format = valOf(lvl, 'numFmt') ?? 'decimal';
    const gap = valOf(lvl, 'suff') === 'nothing' ? '' : ' ';
    const glyph = valOf(lvl, 'lvlText') ?? '';
    if (format === 'bullet') return { kind: /^[\u2610-\u2612]$/.test(glyph) ? TASK : BULLET, level, checked: /[\u2611\u2612]/.test(glyph), sign: child(lvl, 'lvlPicBulletId') ? 'picture' : glyph, label: `\u2022${gap}` };
    // A legal number has figures only, whatever its levels have on their own.
    const legal = isOn(lvl, 'isLgl');
    const label = (valOf(lvl, 'lvlText') ?? `%${level + 1}.`).replace(/%([1-9])/g, (_, digit) => {
      const n = Number(digit) - 1;
      const of = n === level ? lvl : levelEl(n).lvl;
      const its = valOf(of, 'numFmt') ?? 'decimal';
      return numberText(counts[n] ?? Number(valOf(of, 'start') ?? 1), legal && its !== 'none' ? 'decimal' : its);
    });
    if (!/\S/.test(label)) return null;
    return { kind: format === 'none' ? null : ORDERED, level, number: counts[level], label: label.trim() + gap };
  }
}

// Resolves a relationship target against the folder its part is in.
function partPath(folder, target) {
  const path = target.startsWith('/') ? [] : folder.split('/').filter(Boolean);
  for (const step of target.split('/')) {
    if (step === '..') path.pop();
    else if (step && step !== '.') path.push(step);
  }
  return path.join('/');
}

function readRels(root, folder) {
  const byId = new Map();
  for (const r of children(child(root, 'Relationships'), 'Relationship')) {
    const external = r.attrs.TargetMode === 'External';
    const target = r.attrs.Target ?? '';
    byId.set(r.attrs.Id, { type: (r.attrs.Type ?? '').split('/').pop(), external, target: external ? target : partPath(folder, target) });
  }
  return byId;
}

const targetOf = (rels, type) => [...rels.values()].find((r) => r.type === type && !r.external)?.target;

const hasText = (inlines) => inlines.some((r) => /\S/.test(r.text));
const isBoxOnly = (inlines) => inlines?.length === 1 && /^[\u2610\u2611] $/.test(inlines[0].text);

// Containers whose content reads as if they were not there.
const TRANSPARENT = new Set(['smartTag', 'customXml', 'dir', 'bdo']);
// What a tracked change does to what it holds.
const CHANGES = { ins: 'ins', moveTo: 'ins', del: 'del', moveFrom: 'del' };

// Adds the marks in `node` that start a field and have an end to `out`, with
// those ends. A field without one would swallow everything after it.
function pairFields(node, out, open = []) {
  for (const el of node.kids) {
    if (el.name === 'fldChar') {
      if (el.attrs.fldCharType === 'begin') open.push(el);
      else if (el.attrs.fldCharType === 'end' && open.length) out.add(open.pop()).add(el);
    } else if (el.kids && !['Fallback', 'drawing', 'pict'].includes(el.name)) pairFields(el, out, open);
  }
  return out;
}

class Importer {
  constructor(doc, { styles, numbering, rels, notes, own, byMac, onTheClock, authorId, comments }) {
    this.styles = styles;
    this.numbering = numbering;
    // Counts the lists as they were before the changes to them.
    const changed = [doc, ...[...(notes?.values() ?? [])].map((n) => n.el)].some((el) => descendants(el, 'pPrChange').length);
    this.wasNumbering = changed ? numbering.fresh() : null;
    this.rels = rels;
    // Written by our own exporter: what it put on a run, someone chose.
    this.own = own;
    this.byMac = byMac;
    // Written by Word, whose times are those of its author's clock.
    this.onTheClock = onTheClock;
    this.skipped = new Map();
    this.pictures = [];
    // The blocks made of an equation, a page break or a line.
    this.formulas = new WeakSet();
    this.fields = [];
    this.paired = pairFields(doc, new Set());
    // The bookmarks since the last block, which are at the next one.
    this.places = [];
    this.textWidth = this._textWidth(doc);
    this.authorId = authorId;
    this.now = Date.now();
    // The names of the authors that are nobody here, by id.
    this.names = {};
    // The id of each change just read by who made it and when, while nothing
    // unchanged has followed. Two people can take turns in one word.
    this.change = new Map();
    // Whether the text just read was in capitals that are lost.
    this.capped = false;
    // The ids for the suggestions the file names.
    this.named = new Map();
    // The same for a change of format, of text and of paragraphs.
    this.formatted = { text: new Map(), block: new Map() };
    // The move whose text is being read, and each move's id by its name.
    this.move = null;
    this.moves = new Map();
    // Who added or removed the whole table being read, by op.
    this.within = {};
    // The last number of each level of a list written as text.
    this.typed = [];
    // The thread of each comment by its w:id, or null to count them only.
    this.comments = comments;
    // The comments whose range is open, those that wait for a word to be on,
    // and those that are on some text.
    this.open = new Map();
    this.waiting = new Set();
    this.placed = new Set();
    // The notes of the file by kind and id, those referred to so far, and the
    // one being read.
    this.notes = notes;
    this.noted = new Map();
    this.note = null;
    // The w:sectPr of each section but the last, and the one that starts at
    // the next block of the text.
    this.sections = [];
    this.section = 0;
  }

  skip(what, n = 1) {
    this.skipped.set(what, (this.skipped.get(what) ?? 0) + n);
  }

  _textWidth(doc) {
    const sect = descendants(doc, 'sectPr').pop();
    const size = twips(child(sect, 'pgSz')?.attrs.w);
    const margin = child(sect, 'pgMar')?.attrs;
    const width = size - (twips(margin?.left) ?? 0) - (twips(margin?.right) ?? 0);
    return width > 0 ? width : null;
  }

  // --- tracked changes

  // The author id for the name on a change.
  _author(name) {
    const numbered = this.own ? /^Author (\d{1,9})$/.exec(name) : null;
    const id = numbered ? Number(numbered[1]) : this.authorId?.(name) ?? importedAuthor(name || 'Author');
    if (isImported(id)) this.names[id] = name || 'Author';
    return id;
  }

  // Who made the tracked change `el` and when, as a suggestion ends.
  _by(el, author = this._author(el.attrs.author ?? '')) {
    const { date, dateUtc } = el.attrs;
    const when = Date.parse(dateUtc ?? (this.onTheClock ? date?.replace(/Z$/, '') : date) ?? '');
    return `${author}:${Math.max(0, Number.isNaN(when) ? this.now : when).toString(36)}`;
  }

  // The id for the suggestion our export named on `el`, or undefined. It is a
  // new one, as the file can go into a document that has that suggestion.
  _named(el, by) {
    if (!el.attrs.sug) return undefined;
    const key = `${el.attrs.sug}:${by}`;
    if (!this.named.has(key)) this.named.set(key, newSuggestionId());
    return this.named.get(key);
  }

  // The suggestion that a change of format `by` someone is, `of` being
  // 'text' or 'block'. One command can change both. `known` is its id where the
  // file names it.
  _formatSuggestion(by, of, known) {
    const { text, block } = this.formatted;
    const id = known ?? text.get(by) ?? block.get(by) ?? newSuggestionId();
    this.formatted[of].set(by, id);
    return `${id}:${by}`;
  }

  // The table, row or column that the tracked change `el` is part of because its
  // author added or removed that, or undefined.
  _whole(el, by = this._by(el)) {
    const named = this._named(el, by);
    return this.within[CHANGES[el.name]]?.findLast((x) => (named ? x.id === named : x.author === Number(by.split(':')[0])));
  }

  // The suggestion the tracked change `el` is, or null where it is part of a
  // table, row or column. Word tracks each run on its own: what one person did
  // at one time and place is one suggestion here, and so are the two ends of a
  // move.
  _suggestion(el, by = this._by(el)) {
    if (this._whole(el, by)) return null;
    const named = this._named(el, by);
    let id = named ?? this.change.get(by) ?? newSuggestionId();
    if (!named && this.move !== null && el.name.startsWith('move')) {
      id = this.moves.get(this.move) ?? id;
      this.moves.set(this.move, id);
    }
    this.change.set(by, id);
    return `${id}:${by}`;
  }

  // The change `op` in the properties of a paragraph mark or a table row.
  _changeIn(props, op) {
    return props?.kids.find((el) => CHANGES[el.name] === op);
  }

  // A mark between other content: where a move or the range of a comment
  // starts or ends.
  _mark(el) {
    if (el.name === 'bookmarkStart' && el.attrs.name) this.places.push(el.attrs.name);
    const m = /^(comment|move(?:From|To))Range(Start|End)$/.exec(el.name);
    if (!m) return;
    const starts = m[2] === 'Start';
    if (m[1] !== 'comment') this.move = starts ? el.attrs.name ?? null : null;
    else if (!starts) this.open.delete(el.attrs.id);
    else if (this.comments?.has(el.attrs.id)) this.open.set(el.attrs.id, this.comments.get(el.attrs.id));
  }

  // --- comments

  // The mark that follows a comment's range. A comment at a caret has nothing of
  // its own: it goes on the word, picture or formula before, or else on the next
  // one there is.
  _reference(id, at) {
    const thread = this.comments?.get(id);
    if (!thread) {
      this.skip('comments');
      return;
    }
    this.open.delete(id);
    if (this.placed.has(thread)) return;
    const part = at.parts.at(-1);
    const { inlines } = part;
    if (!inlines) {
      part.comment = this._commented({ comment: part.comment }, [thread]).comment;
      return;
    }
    const run = inlines.at(-1);
    const word = /\S+\s*$/.exec(run?.text ?? '');
    if (!word) {
      this.waiting.add(thread);
      return;
    }
    if (word.index) {
      inlines.push({ ...run, text: word[0] });
      run.text = run.text.slice(0, word.index);
    }
    const last = inlines.at(-1);
    last.attrs = this._commented(last.attrs, [thread]);
  }

  // The ids of the comments that a picture or a formula met now is on.
  _commentsHere() {
    const threads = [...this.open.values(), ...this.waiting];
    this.waiting.clear();
    return this._commented(undefined, threads)?.comment;
  }

  // `attrs` with the ids of `threads` added to its comments. A run has room
  // for so many.
  _commented(attrs, threads) {
    if (!threads.length) return attrs;
    const ids = [...new Set([...commentIds(attrs?.comment), ...threads])].slice(0, MAX_IDS);
    for (const id of ids) this.placed.add(id);
    return { ...attrs, comment: ids.join(' ') };
  }

  // --- blocks

  // The blocks of a body or a cell. Only the body itself is in sections.
  blocks(container, sectioned = false) {
    // `next` is what is suggested about the break before the next block.
    // `boxes` are the text boxes to go below it.
    const flow = { out: [], next: null, sectioned, boxes: [], rule: null };
    this._flow(container, flow);
    this._rule(flow);
    this._textBoxes(flow);
    const former = flow.out.some((b) => b.former) ? flow.out.map((b) => ({ ...b, ...b.former })) : null;
    this._numberLists(flow.out);
    if (former) this._blockFormats(flow.out, former);
    return flow.out;
  }

  // Says of each block which formats a suggestion changed, `former` being the
  // blocks before.
  _blockFormats(blocks, former) {
    this._numberLists(former);
    let value = null;
    blocks.forEach((b, i) => {
      const { former: change } = b;
      delete b.former;
      // An item below one that left the list only has another number.
      value = change?.value ?? (isListKind(b.kind) ? value : null);
      if (b.table || !value) return;
      let kept = false;
      for (const key of WAS_ON_BLOCK) {
        const [was, now] = [former[i], b].map((of) => (key === 'kind' ? String(of.kind) : of.attrs?.[key] ?? null));
        if (key === 'image' || was === now || !(change?.value || key === 'start')) continue;
        b.sug = { ...b.sug, [`was-${key}`]: was === null ? value : `${value}:${was}` };
        kept = true;
      }
      if (change?.tracked && !kept) this.skip('changes');
    });
  }

  // Every note that was referred to, as notes.js has them.
  noteBlocks() {
    const notes = [];
    const { rels } = this;
    for (const [el, note] of this.noted) {
      this.note = note;
      this.rels = note.rels;
      this.fields = [];
      this.paired = pairFields(el, new Set());
      this.typed = [];
      // Whoever added a note wrote it too, and that is one suggestion.
      this.change = new Map(note.change);
      this.formatted = { text: new Map(), block: new Map() };
      // What the text left open does not go on in here.
      this.open.clear();
      this.waiting.clear();
      const blocks = this.blocks(el);
      startNote(blocks[0], note.mark);
      const runs = [...eachBlock(blocks)].flatMap((b) => b.inlines ?? []);
      if (note.ins && runs.every((r) => r.attrs?.ins === note.ins)) for (const b of blocks) if (!b.table) b.sug = { ...b.sug, ins: note.ins };
      notes.push({ id: note.id, blocks, runs });
    }
    this.note = null;
    this.rels = rels;
    dropNoteSize(notes.flatMap((n) => n.runs));
    return joinNotes([], notes);
  }

  // `mark` is what the author wrote in place of the number.
  _noteReference(el, at, props, mark) {
    if (props.hidden || this._inFieldCode()) return;
    const found = this.notes?.get(`${el.name.replace('Reference', '')} ${el.attrs.id}`);
    if (!found) {
      this.skip('footnotes');
      return;
    }
    // Notes have none of their own here, so what this one says stands there.
    if (this.note) {
      const said = descendants(found.el, 't').map((t) => t.kids.join('')).join('').trim();
      if (said) this._text(`[${said}]`, at, { ...props, script: 0 });
      return;
    }
    let note = this.noted.get(found.el);
    if (!note) {
      const endnote = el.name.startsWith('end');
      if (found.restyled && !mark) this.skip('noteNumbers');
      this.noted.set(found.el, (note = { id: newNoteId(endnote), rels: found.rels, mark, ins: at.sug?.ins, change: new Map(this.change) }));
    }
    // How high up it stands is not of its format here.
    const was = at.was && { ...at.was, props: { ...at.was.props, script: 0 } };
    this._text(REF, { ...at, was, link: null, note: { [NOTE_KEY]: note.id, ...(mark && { [MARK_KEY]: mark }) } }, { ...props, script: 0 });
    if (was?.kept) at.was.kept = true;
  }

  _put(block, flow) {
    if (flow.next && !block.table) block.sug = { ...flow.next, ...block.sug };
    // What is suggested about the break above a table that comes in or would
    // go is about the paragraph below it, which is where it would close up.
    const { split, join } = (block.table && flow.next) || {};
    const { ins, del } = block.table?.sug ?? {};
    flow.next = (split && ins) || (join && del) ? { ...(split && ins && { split }), ...(join && del && { join }) } : null;
    if (flow.sectioned && this.section) {
      block.section = this.section;
      this.section = 0;
    }
    flow.out.push(block);
  }

  // The line that is due below the paragraphs so far, unless the next one has
  // the same, `rule`: Word draws one for all in a row.
  _rule(flow, rule = null) {
    if (flow.rule && flow.rule !== rule) flow.out.push(breakBlock(RULE));
    flow.rule = null;
  }

  // The text of the boxes met so far. A box is beside or over the text in Word,
  // tied to a paragraph, and here its paragraphs follow that one.
  _textBoxes(flow) {
    const { boxes, out } = flow;
    if (!boxes.length) return;
    flow.boxes = [];
    const { fields, paired } = this;
    for (const { box, sug } of boxes) {
      this.fields = [];
      this.paired = pairFields(box, new Set());
      this.typed = [];
      const from = out.length;
      const own = { out, next: null, sectioned: false, boxes: [], sug, rule: null };
      this._flow(box, own);
      this._rule(own);
      this._textBoxes(own);
      // A box that came in or would go does so with its paragraphs.
      for (const b of sug ? out.slice(from) : []) {
        const whole = { ...(sug.ins && { ins: sug.ins }), ...(sug.del && (b.table || this._isAtom(b) ? { del: sug.del } : { join: sug.del })) };
        if (b.table) b.table.sug = { ...whole, ...b.table.sug };
        else b.sug = { ...whole, ...b.sug };
      }
    }
    Object.assign(this, { fields, paired });
    this.typed = [];
    this.change.clear();
  }

  // A section ends with the paragraph that has its properties.
  _endSection(pPr, flow) {
    const sect = flow.sectioned && child(pPr, 'sectPr');
    if (sect) this.section = this.sections.push(sect);
  }

  _flow(container, flow) {
    let initial = null;
    for (const node of container.kids) {
      if (typeof node === 'string') continue;
      let el = node;
      if (initial && ['p', 'tbl', 'sdt'].includes(el.name)) {
        if (el.name === 'p') el = withInitial(initial, el);
        else this._paragraph(initial, flow);
        initial = null;
      }
      if (el.name === 'p' && isInitial(el)) initial = el;
      else if (el.name === 'p') {
        this._paragraph(el, flow);
        this._endSection(child(el, 'pPr'), flow);
      } else if (el.name === 'tbl') {
        this._rule(flow);
        this._table(el, flow);
      }
      else if (el.name === 'sdt') this._flow(child(el, 'sdtContent') ?? { kids: [] }, flow);
      else if (el.name === 'AlternateContent') this._flow(choiceOf(el), flow);
      else if (el.name === 'altChunk') this.skip('embedded');
      else if (el.name === 'oMathPara' || el.name === 'oMath') this._paragraph({ name: 'p', attrs: {}, kids: [el] }, flow);
      else if (TRANSPARENT.has(el.name) || CHANGES[el.name]) this._flow(el, flow);
      else this._mark(el);
    }
    if (initial) this._paragraph(initial, flow);
  }

  // What the properties `pPr` make of a paragraph, whose list counts in
  // `numbering`.
  _look(pPr, numbering) {
    const direct = readParaProps(pPr);
    const styleId = valOf(pPr, 'pStyle') ?? undefined;
    const style = this.styles.para(styleId);
    const para = { ...style.para, ...direct };
    let list = null;
    let label = null;
    if (para.numId !== undefined && para.numId !== '0') {
      const level = para.level ?? (direct.numId !== undefined ? 0 : numbering.levelOfStyle(para.numId, para.numStyle));
      list = numbering.next(para.numId, level);
      if (list?.level === 0 && direct.numId === undefined && style.listLevel) list.level = style.listLevel;
      label = list?.label ?? null;
      if (!list?.kind) list = null;
    }
    return { styleId, style, direct, para, list, label, isText: style.kind === null };
  }

  // The kind and the attributes of the block for a paragraph with that look.
  _shape({ style, direct, para, list, isText }) {
    let kind = style.kind ?? list?.kind ?? PARAGRAPH;
    if (isHeadingKind(kind)) list = null;
    else if (list) kind = list.kind;

    const attrs = {};
    const align = alignOf(para, this.byMac);
    if (align) attrs.align = align;
    if (para.bidi) attrs.dir = 'rtl';
    if (kind === CODE && style.lang) attrs.lang = style.lang;
    if (list) attrs.indent = list.level ? String(list.level) : undefined;
    // Quotes and code are set in by their style, which ours are as well.
    else if (kind !== CODE) attrs.indent = indentLevel(isText ? para.left : direct.left);
    Object.assign(attrs, this._spacing(para, direct, style, isText && !list));
    return { kind, list, attrs };
  }

  // The block a list item, or the first part of one, is with `inlines`.
  _firstBlock({ kind, list, attrs }, inlines) {
    const block = { kind, inlines };
    const own = { ...attrs };
    if (list && kind === ORDERED) block.number = list.number;
    if (list && kind === TASK && list.checked) own.checked = 'true';
    if (kind === BULLET || (kind === PARAGRAPH && !list)) takeCheckbox(block, own);
    // The editor goes by the first letter, as macOS does, and Word by what the
    // paragraph says.
    if (kind !== CODE && !own.dir && !this.byMac && directionOf(null, blockText(block)) === 'rtl') own.dir = 'ltr';
    const clean = cleanBlockAttrs(own, PARA_ATTRS);
    if (clean) block.attrs = clean;
    return block;
  }

  // What the number that Word shows in front of a paragraph leaves behind: the
  // text to put there where the paragraph can have no number here, as a paste
  // from Word does, for the text around it may well name it.
  _typedLabel({ kind, list }, label) {
    if (!label) return '';
    if (isHeadingKind(kind)) this.skip('headingNumbers');
    if (!list) return label;
    if (kind === BULLET && !isPlainBullet(list.sign)) this.skip('bullets');
    if (kind !== ORDERED) return '';
    const { number, level } = list;
    const shown = number > 0 && number <= 99999 ? shownNumber(number, level) : null;
    if (label.trim() !== shown) this.skip('listNumbers');
    return '';
  }

  _paragraph(p, flow) {
    const pPr = child(p, 'pPr');
    const look = this._look(pPr, this.numbering);
    const { styleId, isText } = look;
    const change = child(pPr, 'pPrChange');
    const was = this.wasNumbering && this._look(change ? child(change, 'pPr') : pPr, this.wasNumbering);
    let value = change ? this._formatSuggestion(this._by(change), 'block', this._named(change, this._by(change))) : null;
    const at = {
      // The look of a heading is the editor's, but its capitals are missed.
      base: isText ? look.style.run : { caps: look.style.run.caps, smallCaps: look.style.run.smallCaps },
      parts: [{ inlines: [] }],
      boxes: flow.boxes,
      sug: flow.sug,
      // No page ends in a cell or a text box.
      paged: flow.sectioned,
      // An equation in a line of its own is a formula here, whatever Word says
      // of it, and one among words is text like them.
      display: isText && (look.para.numId ?? '0') === '0' && onlyEquations(p),
    };
    this.capped = false;
    const listed = this._inContents();
    this._inline(p, at);
    // An entry of a table of contents, which lists the headings by itself.
    if (listed && at.parts.length === 1 && !hasText(at.parts[0].inlines ?? [])) return;
    at.parts = this._changedPictures(at.parts);
    if (this.own && styleId === AFTER_TABLE && at.parts.length === 1 && !at.parts[0].inlines.length) return;
    // A paragraph that is hidden with its mark takes no line in Word either.
    if (at.parts.length === 1 && !at.parts[0].inlines.length && this._runProps(child(pPr, 'rPr'), at.base).hidden) return;

    const bare = at.parts.length === 1 && !hasText(at.parts[0].inlines) && !look.list;
    const rule = bare ? look.para.rule : look.direct.rule;
    this._rule(flow, rule);
    if (rule && bare) at.parts = [{ source: RULE, sug: this._changesOf(p, flow.sug), comment: this._commentsHere() }];
    else if (rule) flow.rule = rule;
    // One more behind a page break or a section would leave a page empty.
    const last = flow.out.at(-1);
    if (look.para.newPage && flow.sectioned && last && !this.section && breakOf(last) !== 'page-break') flow.out.push(breakBlock(PAGE_BREAK));

    if (!look.list && isText && at.parts[0].inlines) {
      look.list = this._typedList(look.para, at.parts[0].inlines);
      if (was?.isText) was.list ??= look.list;
    } else this.typed = [];
    const { kind, list, attrs } = this._shape(look);

    for (const x of at.parts) if (x.inlines) x.inlines = foldLinks(x.inlines);
    if (at.parts.length > 1) for (const x of at.parts) if (x.inlines) trimBreaks(x.inlines);
    let parts = at.parts.filter((x, i) => !x.inlines || at.parts.length === 1 || hasText(x.inlines) || (i === 0 && list));
    let first = true;
    const made = [];
    // The box of an item that became a formula stands in front of it.
    const boxed = parts.length === 2 && parts[1].formula !== undefined && isBoxOnly(parts[0].inlines);
    // A line whose box stays is not one that came in, whatever its text is.
    const [run] = parts[0]?.inlines ?? [];
    const stays = this.own && /^[\u2610\u2611] /.test(run?.text ?? '') && !run.attrs?.ins;
    const boxes = boxed || parts.length === 1 ? this._changedBox(parts[0].inlines, flow.next, child(pPr, 'rPr')) : null;
    if (boxed && boxes) parts = parts.slice(1);
    const alone = parts.length === 1 ? parts[0] : null;
    value ??= boxes && this._formatSuggestion(boxes.by, 'block', boxes.id);
    if (!value) this.formatted.block.clear();
    else if (!alone) this.skip('changes');
    for (const part of parts) {
      if (!part.inlines) {
        const block = { kind: PARAGRAPH, inlines: [] };
        const { comment } = part;
        if (part.picture) block.picture = Object.assign(part.picture, { comment });
        else {
          block.inlines.push({ text: part.source ?? `$$${part.formula}$$`, marks: 0, ...(comment && { attrs: { comment } }) });
          this.formulas.add(block);
        }
        const aligned = part.align !== undefined && { align: part.align };
        const clean = part.source ? null : cleanBlockAttrs({ ...attrs, ...aligned }, PICTURE_ATTRS);
        if (clean) block.attrs = clean;
        if (part.sug) block.sug = part.sug;
        if (value && alone && !part.source) block.former = this._formerAtom(this._shape(was ?? look), part, aligned, boxes, { value, tracked: Boolean(change) });
        this._put(block, flow);
        // The file has no break on either side of it. One goes with the block,
        // and the other is suggested with it.
        if (part.sug && made.length) {
          const { ins, del } = part.sug;
          flow.next = { ...(ins && { split: ins }), ...(del && { join: del }) };
        }
        made.push(block);
        continue;
      }
      let block;
      if (first || !list) block = this._firstBlock({ kind, list, attrs }, part.inlines);
      else {
        // The rest of an item an image has split is no item of its own.
        block = { kind: PARAGRAPH, inlines: part.inlines };
        const own = { ...attrs, indent: String(Math.min(MAX_INDENT, list.level + 1)) };
        const clean = cleanBlockAttrs(own, PARA_ATTRS);
        if (clean) block.attrs = clean;
      }
      if (value && alone) {
        const { inlines, ...before } = this._firstBlock(this._shape(was ?? look), boxes?.before ?? alone.inlines);
        block.former = { value, tracked: Boolean(change), number: undefined, attrs: undefined, ...before };
      } else if (was?.list) block.former = { number: was.list.number };
      if (first && block.inlines.length) {
        const label = this._typedLabel({ kind, list }, look.label);
        const { inlines } = block;
        const { ins, del } = inlines[0].attrs ?? {};
        if (label) {
          block.inlines = [];
          pushInline(block.inlines, label, 0, ins || del ? { ...(ins && { ins }), ...(del && { del }) } : null);
          for (const run of inlines) pushInline(block.inlines, run.text, run.marks, run.attrs ?? null);
        }
      }
      first = false;
      this._keepAsText(block);
      this._put(block, flow);
      made.push(block);
    }
    this._atPlaces(made);
    this._paragraphMark(child(pPr, 'rPr'), made, flow, stays);
    // An empty line that only a picture or an equation went into was there
    // before it. As when one is put in here, the line stays below, suggested
    // to go.
    const came = made.at(-1)?.sug?.ins;
    if (came && made.every((b) => this._isAtom(b) && b.sug?.ins) && !this._changeIn(child(pPr, 'rPr'), 'ins')) {
      const block = { kind, inlines: [], sug: { join: came } };
      const clean = cleanBlockAttrs(attrs, PARA_ATTRS);
      if (clean) block.attrs = clean;
      this._put(block, flow);
    }
    // What is suggested about the next break is about that of this paragraph.
    if (!flow.next) this._textBoxes(flow);
  }

  // The bookmarks that were just read are at the first of `blocks`, but for a page
  // break: what comes behind it is where Word goes.
  _atPlaces(blocks) {
    const block = blocks.find((b) => breakOf(b) !== 'page-break') ?? blocks[0];
    if (!block || !this.places.length) return;
    block.places = [...(block.places ?? []), ...this.places];
    this.places = [];
  }

  // `parts` with a picture that was struck for the same one with another size,
  // text or link as one picture that someone suggested changing, which is how
  // our export writes that.
  _changedPictures(parts) {
    const out = [];
    for (const part of parts) {
      const was = out.at(-1);
      const value = part.picture?.part && part.sug?.ins;
      if (value && !part.sug.del && was.picture?.part === part.picture.part && was.sug?.del === value && !was.sug.ins) {
        part.picture.was = { picture: was.picture, value };
        this.pictures.splice(this.pictures.indexOf(was.picture), 1);
        out[out.length - 1] = { ...part, comment: part.comment ?? was.comment, sug: undefined };
      } else out.push(part);
    }
    return out;
  }

  // What the block of a picture or a formula was, `shape` being that of its
  // paragraph then. A formula can have been other text, with a box in front.
  _formerAtom(shape, { picture }, aligned, boxes, change) {
    if (!picture && shape.kind !== PARAGRAPH) {
      const { inlines, ...before } = this._firstBlock(shape, boxes?.before ?? []);
      return { ...change, attrs: undefined, ...before };
    }
    return { ...change, kind: PARAGRAPH, attrs: cleanBlockAttrs({ ...shape.attrs, ...aligned }, PICTURE_ATTRS) ?? undefined };
  }

  // Our export writes a box that a suggestion ticked, added or removed as
  // tracked text. Takes the one that goes out of `inlines` and returns
  // { before, by, id }, the text before and whose suggestion it was. One that came
  // in or would go with its line says nothing of its own: `broke` is what is
  // suggested about the break above, and `rPr` has what is about the one below.
  _changedBox(inlines, broke, rPr) {
    if (!this.own || !inlines?.length) return null;
    const at = (run, op) => (run?.attrs?.[op] && /^[\u2610\u2611] /.test(run.text) ? run.attrs[op] : null);
    const gone = at(inlines[0], 'del');
    const box = gone && inlines.shift();
    const came = at(inlines[0], 'ins');
    if (!gone && !came) return null;
    const by = (value) => value.split(':').slice(1).join(':');
    const op = gone ? 'del' : 'ins';
    const value = gone ?? came;
    const mark = this._changeIn(rPr, op);
    if (!(gone && came) && [broke?.[gone ? 'join' : 'split'], mark && `:${this._by(mark)}`].some((v) => v && by(v) === by(value))) {
      const { [op]: _, ...attrs } = (box || inlines[0]).attrs;
      const run = box || inlines.shift();
      if (run.text.length > 2) inlines.unshift({ ...run, text: run.text.slice(2) });
      inlines.unshift({ text: run.text.slice(0, 2), marks: 0 });
      return null;
    }
    if (gone && box.text.length > 2) inlines.unshift({ ...box, text: box.text.slice(2) });
    const before = [{ text: gone ? box.text.slice(0, 2) : '', marks: 0 }, ...(came ? [{ ...inlines[0], text: inlines[0].text.slice(2) }, ...inlines.slice(1)] : inlines)];
    return { before, by: by(value), id: value.split(':')[0] };
  }

  // Whether nothing but its block says what is suggested about `b`.
  _isAtom(b) {
    return Boolean(b?.picture) || this.formulas.has(b);
  }

  // TextEdit, Pages and textutil write a list as text: a tab, the marker,
  // another tab, on a paragraph whose later lines hang below the item. Such
  // an item, taken out of `inlines`, or null.
  _typedList({ first, left }, inlines) {
    const m = first < 0 ? TYPED_MARKER.exec(inlines.map((r) => r.text).join('')) : null;
    if (!m) {
      this.typed = [];
      return null;
    }
    for (let n = m[0].length; n > 0;) {
      const run = inlines[0];
      const cut = Math.min(n, run.text.length);
      run.text = run.text.slice(cut);
      if (!run.text) inlines.shift();
      n -= cut;
    }
    const level = Math.max(0, Math.min(MAX_INDENT, Math.round((left ?? 0) / INDENT_TWIPS) - 1));
    this.typed.length = Math.min(this.typed.length, level + 1);
    if (!m[1]) return { kind: BULLET, level };
    // An i is the ninth letter or the first Roman number: whichever goes on
    // from the item before, or starts a list.
    const readings = readMarker(m[1].toLowerCase());
    const due = (this.typed[level] ?? 0) + 1;
    const number = readings.find((n) => n === due) ?? readings.find((n) => n === 1) ?? readings[0];
    this.typed[level] = number;
    return { kind: ORDERED, level, number };
  }

  // What is suggested about the break a paragraph ends with. It counts with
  // the next block, except where the whole paragraph came in with it. A
  // block that came in brings one break, so where the break above it is new
  // as well, this one is the next block's after all.
  _paragraphMark(rPr, made, flow, stays) {
    const [ins, del] = ['ins', 'del'].map((op) => {
      const el = this._changeIn(rPr, op);
      return el ? this._suggestion(el) : null;
    });
    if (!ins && !del) this.change.clear();
    flow.next = null;
    const all = (op) => !(stays && op === 'ins') && made.every((b) => (this._isAtom(b) ? b.sug?.[op] : b.inlines.every((r) => r.attrs?.[op])));
    if (ins) {
      // One that came in with the breaks on both sides of it has one of them
      // as its own.
      const [first] = made;
      const below = first?.sug?.split;
      if (this._isAtom(first) && first.sug?.ins && first.sug.split === first.sug.ins) delete first.sug.split;
      if (all('ins') && !below) for (const b of made) b.sug = { ins, ...b.sug };
      else {
        flow.next = { split: ins };
        if (all('ins')) for (const b of made.slice(1)) b.sug = { split: ins, ...b.sug };
      }
    }
    if (!del) return;
    const last = made.at(-1);
    if (this._isAtom(last)) {
      // As above, where the breaks on both sides of it would go.
      const { join, ...rest } = last.sug ?? {};
      if (join && join === rest.del) last.sug = rest;
      if (join || !rest.del) flow.next = { ...flow.next, join: del };
      return;
    }
    if (last && all('del') && FORMULA.test(blockText(last))) last.sug = { ...last.sug, del };
    else flow.next = { ...flow.next, join: del };
  }

  // What is suggested about the horizontal line that `p` is. Word knows of its
  // mark only, and our export has a run of its own for it.
  _changesOf(p, sug) {
    const runs = p.kids.filter((el) => CHANGES[el.name]);
    const mark = child(child(p, 'pPr'), 'rPr')?.kids.filter((el) => CHANGES[el.name]) ?? [];
    for (const el of runs.length || this.own ? runs : mark) {
      const value = this._suggestion(el);
      if (value) sug = { ...sug, [CHANGES[el.name]]: value };
    }
    return sug;
  }

  // The spacing someone gave a paragraph, rather than what Word gives any:
  // where it is not that of the document's plain paragraphs, or for a heading,
  // quote or list item not that of its style, which has a look of its own
  // here. A whole document set further apart than Word's own is a choice too.
  _spacing(para, direct, style, isText) {
    const usual = { before: 0, after: 0, line: 1 };
    // The style of notes is how they look there, and here they have a look.
    const base = isText && !this.note ? this.styles.para().para : style.para;
    const out = {};
    for (const [key, name, max] of [['before', 'spacebefore', 96], ['after', 'spaceafter', 96], ['line', 'lineheight', 3]]) {
      const value = this.own ? direct[key] : para[key];
      if (value == null) continue;
      const chosen = this.own || value !== (base[key] ?? usual[key]) || (key === 'line' && value >= 1.3);
      // Between items of one list Word leaves this space out.
      if (!chosen || (para.contextual && !isText && key !== 'line')) continue;
      out[name] = String(Math.max(usual[key], Math.min(max, value)));
    }
    return out;
  }

  // Text that reads as our image pattern would load its address.
  _keepAsText(block) {
    const img = block.kind === PARAGRAPH ? parseImageText(blockText(block)) : null;
    if (!img || !/^https?:/i.test(img.src)) return;
    this.skip('linked');
    block.inlines = img.alt ? [{ text: img.alt, marks: 0 }] : [];
  }

  // Says on each numbered item whose number the editor would not count to by
  // itself where its counting starts. The editor counts per level over
  // neighbouring items and starts at 1 after anything else (render.js).
  _numberLists(blocks) {
    let open = [];
    const last = [];
    for (const b of blocks) {
      if (!isListKind(b.kind)) {
        open = [];
        continue;
      }
      const level = indentOf(b);
      const was = open[level];
      open.length = level;
      last.length = level + (b.kind === ORDERED ? 1 : 0);
      let count = was?.[0] === b.kind ? was[1] + 1 : 1;
      if (b.kind === ORDERED) {
        const n = b.number;
        delete b.number;
        if (n > 0 && n <= 99999 && n !== count) {
          b.attrs = { ...b.attrs, start: count === 1 && last[level] === n - 1 ? 'continue' : String(n) };
          count = n;
        }
        last[level] = count;
      }
      open[level] = [b.kind, count];
    }
  }

  _table(tbl, flow) {
    const rows = [];
    const gather = (node) => {
      for (const el of node.kids) {
        if (el.name === 'tr') rows.push(el);
        else if (el.name === 'sdt') gather(child(el, 'sdtContent') ?? { kids: [] });
        else if (TRANSPARENT.has(el.name) || CHANGES[el.name]) gather(el);
        else this._mark(el);
      }
    };
    gather(tbl);
    if (!rows.length) return;
    const fits = spanRoom();
    const outer = this.within;
    const { sug, rowSug } = this._rowChanges(rows, flow.next);
    this._inside(sug);
    const ofTable = this.within;
    const cellSug = this._columnChanges(rows);

    const grid = rows.map(() => []);
    // By column, the merged cell that still reaches down: { cell, c, cs, rs }.
    let above = [];
    rows.forEach((tr, r) => {
      const now = [];
      let c = columns(valOf(child(tr, 'trPr'), 'gridBefore'));
      this.within = ofTable;
      this._inside(rowSug[r]);
      const ofRow = this.within;
      for (const tc of cellsOf(tr)) {
        this.within = ofRow;
        this._inside(cellSug.get(tc));
        const tcPr = child(tc, 'tcPr');
        let cs = Math.max(1, columns(valOf(tcPr, 'gridSpan')));
        if (cs > 1 && !fits(cs)) cs = 1;
        const merge = child(tcPr, 'vMerge');
        const over = merge && merge.attrs.val !== 'restart' ? above[c] : null;
        if (over && over.cs === cs) {
          over.rs++;
          for (let k = 0; k < cs; k++) grid[r][c + k] = { blocks: [], covered: true };
          now[c] = over;
        } else {
          const cell = { blocks: this._cell(tc) };
          if (cellSug.has(tc)) cell.sug = cellSug.get(tc);
          grid[r][c] = cell;
          for (let k = 1; k < cs; k++) grid[r][c + k] = { blocks: [], covered: true };
          const span = { cell, cs, rs: 1 };
          if (merge) now[c] = span;
          if (cs > 1) cell.attrs = { colspan: String(cs) };
        }
        c += cs;
      }
      for (const span of above) if (span && !now.includes(span)) closeSpan(span);
      above = now;
    });
    for (const span of above) if (span) closeSpan(span);
    this.within = outer;
    this.change.clear();

    if (mostlyHoles(grid)) {
      this.skip('holedTables');
      grid.forEach((row, r) => {
        const ofRow = { ...sug, ...rowSug[r] };
        row.forEach((cell) => suggestedBlocks(suggestedBlocks(cell.blocks, cell.sug), ofRow).forEach((b) => {
          this._put(b, flow);
          const del = ofRow.del ?? cell.sug?.del;
          if (del && !b.image) flow.next = { ...flow.next, join: del };
        }));
      });
      return;
    }
    const table = { rows: squareRows(grid) };
    const cols = table.rows[0].length;
    if (!cols) return;
    const trPr = child(rows[0], 'trPr');
    if (isOn(trPr, 'tblHeader')) table.headerrow = true;
    if (isOn(child(tbl, 'tblPr'), 'bidiVisual')) table.dir = 'rtl';
    const widths = this._colWidths(tbl, cols);
    if (widths) table.colwidths = widths;
    if (sug) table.sug = sug;
    const change = child(trPr, 'trPrChange');
    const had = isOn(child(change, 'trPr'), 'tblHeader');
    const by = change ? this._by(change) : '';
    const ofOwn = sug?.ins?.split(':')[1] === by.split(':')[0];
    if (change && !ofOwn && had !== (table.headerrow === true)) {
      const value = this._formatSuggestion(by, 'block', this._named(change, by));
      table.sug = { ...table.sug, 'was-headerrow': had ? `${value}:true` : value };
    }
    if (rowSug.some(Boolean)) table.rowSug = rowSug;
    this._put({ kind: TABLE, inlines: [], table }, flow);
  }

  // From here on in the document is inside what `sug` adds or removes.
  _inside(sug) {
    const within = { ...this.within };
    for (const [op, value] of Object.entries(sug ?? {})) within[op] = [...(within[op] ?? []), { value, id: value.split(':')[0], author: Number(value.split(':')[1]) }];
    this.within = within;
  }

  // Word tracks a table row by row: { sug, rowSug }, the suggestions about
  // the table, which are those that one person made about every row, and those
  // about each row. `broke` is what is suggested about the break above.
  _rowChanges(rows, broke) {
    let sug = null;
    const rowSug = rows.map(() => null);
    for (const op of ['ins', 'del']) {
      const changed = rows.map((tr) => this._changeIn(child(tr, 'trPr'), op));
      if (!broke?.[op === 'ins' ? 'split' : 'join']) this.change.clear();
      if (changed.every(Boolean) && new Set(changed.map((el) => el.attrs.author)).size === 1) {
        const value = this._suggestion(changed[0]);
        if (value) sug = { ...sug, [op]: value };
        continue;
      }
      changed.forEach((el, r) => {
        const value = el ? this._suggestion(el) : null;
        // Rows apart from each other are suggestions apart.
        if (!el) this.change.clear();
        if (value) rowSug[r] = { ...rowSug[r], [op]: value };
      });
    }
    this.change.clear();
    return { sug, rowSug };
  }

  // Word tracks a column cell by cell: the suggestions about each w:tc of a
  // column that came in or would go whole. Cells of their own, which moved the
  // rest of their row, are no change this editor has: they are as if accepted,
  // but for the text of those that would go, which is struck.
  _columnChanges(rows) {
    const cells = [];
    for (const tr of rows) {
      let c = columns(valOf(child(tr, 'trPr'), 'gridBefore'));
      for (const tc of cellsOf(tr)) {
        const tcPr = child(tc, 'tcPr');
        const cs = Math.max(1, columns(valOf(tcPr, 'gridSpan')));
        cells.push({ tc, tr, c, cs, ins: child(tcPr, 'cellIns'), del: child(tcPr, 'cellDel') });
        c += cs;
      }
    }
    const out = new Map();
    for (const op of ['ins', 'del']) {
      const marked = cells.filter((x) => x[op]);
      if (!marked.length) continue;
      const whole = new Map();
      // By column: the first marked cell in it, and whether one stays. A row
      // that came in later says nothing of the column.
      const firsts = [];
      for (const x of marked) for (let k = 0; k < x.cs; k++) firsts[x.c + k] ??= x;
      const stays = new Set(cells.filter((x) => x.cs === 1 && !x[op] && !this._changeIn(child(x.tr, 'trPr'), 'ins')).map((x) => x.c));
      this.change.clear();
      for (let c = 0; c < firsts.length; c++) {
        const first = firsts[c];
        const value = first && !stays.has(c) ? this._suggestion({ name: op, attrs: first[op].attrs }) : null;
        if (value) whole.set(c, value);
        else this.change.clear();
      }
      let left = 0;
      for (const x of marked) {
        const own = Array.from({ length: x.cs }, (_, k) => whole.get(x.c + k));
        if (own.every(Boolean)) out.set(x.tc, { ...out.get(x.tc), [op]: own[0] });
        else if (!this.within[op]?.length) left++;
      }
      if (left) this.skip('changes', left);
    }
    this.change.clear();
    return out;
  }

  _cell(tc) {
    const blocks = this.blocks(tc);
    // Word ends a cell with a paragraph even after a nested table.
    if (blocks.length > 1 && blocks.at(-2).table && isBlank(blocks.at(-1))) blocks.pop();
    if (blocks.some((b) => b.table)) this.skip('nestedTables', blocks.filter((b) => b.table).length);
    return blocks.length === 1 && isBlank(blocks[0]) ? [] : blocks;
  }

  // Null for equal columns across the page, which is how a table without
  // widths of its own is drawn.
  _colWidths(tbl, cols) {
    const widths = children(child(tbl, 'tblGrid'), 'gridCol').map((g) => twips(g.attrs.w));
    if (widths.length !== cols || widths.some((w) => !(w >= TWIPS_PER_PX))) return null;
    const total = widths.reduce((a, b) => a + b, 0);
    const equal = Math.max(...widths) - Math.min(...widths) <= TWIPS_PER_PX;
    if (equal && this.textWidth && Math.abs(total - this.textWidth) <= this.textWidth * 0.03) return null;
    return widths.map((w) => Math.min(99999, Math.round(w / TWIPS_PER_PX))).join(',');
  }

  // --- inline content

  // `at` is where text goes: { base, link, parts }, parts being the runs of
  // the paragraph and the pictures between them.
  _inline(node, at) {
    for (const el of node.kids) {
      if (typeof el === 'string') continue;
      if (el.name === 'r') this._run(el, at);
      else if (el.name === 'hyperlink') this._inline(el, { ...at, link: this._linkOf(el) ?? at.link });
      else if (el.name === 'fldSimple') {
        const levels = contentsField(el.attrs.instr ?? '');
        if (levels) {
          this._contents(levels, at);
          continue;
        }
        const link = fieldLink(el.attrs.instr ?? '');
        if (!link) this.skip('fields');
        this._inline(el, { ...at, link: safeLink(link, true) ?? at.link });
      } else if (el.name === 'sdt') this._inline(child(el, 'sdtContent') ?? { kids: [] }, at);
      else if (el.name === 'AlternateContent') this._inline(choiceOf(el), at);
      else if (el.name === 'oMath') this._equation(el, at);
      else if (el.name === 'oMathPara') this._equations(el, at);
      else if (CHANGES[el.name]) {
        // Typing in one's own new row makes the words part of its suggestion,
        // which is how its card can name them. Those of a struck row are not
        // marked, here or in the editor.
        const by = this._by(el);
        const whole = this._whole(el, by);
        const value = whole ? CHANGES[el.name] === 'ins' && whole.value : this._suggestion(el, by);
        this._inline(el, value ? { ...at, sug: { ...at.sug, [CHANGES[el.name]]: value } } : at);
      } else if (TRANSPARENT.has(el.name)) this._inline(el, at);
      else this._mark(el);
    }
  }

  _linkOf(el) {
    const rel = this.rels.get(el.attrs.id);
    if (!rel) return el.attrs.anchor ? safeLink(`#${el.attrs.anchor}`, true) : null;
    if (!rel.external) return rel.type === 'hyperlink' ? safeLink(/#.*$/.exec(rel.target)?.[0], true) : null;
    // A fragment beside a relationship is the place on that page.
    const anchor = el.attrs.anchor && !rel.target.includes('#') ? `#${el.attrs.anchor}` : '';
    return safeLink(rel.target + anchor);
  }

  _run(r, at) {
    const rPr = child(r, 'rPr');
    const change = child(rPr, 'rPrChange');
    const was = change && { by: this._by(change), id: this._named(change, this._by(change)), props: this._runProps(child(change, 'rPr'), at.base), kept: false };
    this._runContent(r, { ...at, was }, this._runProps(rPr, at.base));
    if (was && !was.kept) this.skip('changes');
  }

  _runProps(rPr, base) {
    const style = valOf(rPr, 'rStyle');
    const styled = style ? overStyle(base, this.styles.char(style)) : base;
    return { ...styled, ...readRunProps(rPr) };
  }

  // The text that `kids`, the rest of a run, is, where it can stand for the
  // number of a note.
  _ownMark(kids) {
    let text = '';
    for (const el of kids) {
      if (el.name === 't') text += el.kids.join('');
      else if (el.name === 'sym') this._symbol(el, (s) => (text += s));
      else return null;
    }
    return markOf({ [MARK_KEY]: text.trim() });
  }

  _runContent(r, at, props) {
    const say = (text) => this._text(text, at, props);
    for (const el of r.kids) {
      switch (el.name) {
        case 't':
        case 'delText': {
          const text = el.kids.filter((k) => typeof k === 'string').join('').replace(/[\r\n]+/g, ' ');
          this._typed(el.attrs.space === 'preserve' ? text : text.replace(/^[ \t]+|[ \t]+$/g, ''), at, props);
          break;
        }
        case 'tab':
        case 'ptab':
          say('\t');
          break;
        case 'br':
          if (!el.attrs.type || el.attrs.type === 'textWrapping') say(SOFT_BREAK);
          else if (props.hidden || this._inFieldCode()) break;
          else if (el.attrs.type === 'page' && at.paged) {
            at.parts.push({ source: PAGE_BREAK, sug: at.sug, comment: this._commentsHere() });
            if (!at.sug) this.change.clear();
          // A column break has no counterpart here, but the words on either side
          // of it are not one.
          } else at.parts.at(-1).broken = true;
          break;
        case 'cr':
          say(SOFT_BREAK);
          break;
        case 'noBreakHyphen':
          say('\u2011');
          break;
        case 'softHyphen':
          say('\u00ad');
          break;
        case 'sym':
          this._symbol(el, say);
          break;
        case 'instrText':
        case 'delInstrText': {
          const field = this.fields.at(-1);
          if (field && !field.shown) field.code += el.kids.join('');
          break;
        }
        case 'fldChar':
          this._field(el, say, at);
          break;
        case 'footnoteReference':
        case 'endnoteReference':
          if (['1', 'true', 'on'].includes(el.attrs.customMarkFollows)) {
            const mark = this._ownMark(r.kids.slice(r.kids.indexOf(el) + 1));
            this._noteReference(el, at, props, mark);
            if (mark) return;
          } else this._noteReference(el, at, props, null);
          break;
        case 'commentReference':
          this._reference(el.attrs.id, at);
          break;
        case 'drawing':
        case 'pict':
          if (!props.hidden && !this._inFieldCode()) this._drawing(el, at);
          break;
        case 'object':
          this.skip('embedded');
          break;
        case 'AlternateContent':
          this._runContent(choiceOf(el), at, props);
          break;
        case 'ruby':
          this._inline(child(el, 'rubyBase') ?? { kids: [] }, at);
          break;
        default:
      }
    }
  }

  // An equation in a line of text, or the only thing in it.
  _equation(oMath, at) {
    if (at.display) {
      this._formula(oMath, at);
      return;
    }
    const props = this._runProps(null, at.base);
    for (const [text, script] of ommlToLine(oMath)) this._text(text, at, script ? { ...props, script } : props);
    if (reformatted(oMath)) this.skip('changes');
    this.skip('equations');
  }

  // Equations that Word sets apart from the text around them.
  _equations(para, at) {
    // Word centres them unless told otherwise.
    const jc = valOf(child(para, 'oMathParaPr'), 'jc') ?? 'center';
    // Ours has the paragraph say it, which can say more.
    const align = this.own ? undefined : jc === 'left' ? null : jc === 'right' ? 'right' : 'center';
    const read = (node, sug) => {
      for (const el of node.kids) {
        if (el.name === 'oMath') this._formula(el, { ...at, sug }, align);
        else if (CHANGES[el.name]) {
          const value = this._suggestion(el);
          read(el, value ? { ...sug, [CHANGES[el.name]]: value } : sug);
        }
      }
    };
    read(para, at.sug);
  }

  _formula(oMath, at, align) {
    // Word tracks a change to an equation on each run in it.
    const changes = runChanges(oMath);
    const op = changes[0] && CHANGES[changes[0].name];
    const whole = op && changes.every((el) => el && CHANGES[el.name] === op);
    const value = whole ? this._suggestion(changes[0]) : null;
    const sug = value ? { ...at.sug, [op]: value } : at.sug;
    if ((!whole && changes.some(Boolean)) || reformatted(oMath)) this.skip('changes');
    const { formulas, simplified } = ommlToLatex(oMath, { deleted: whole });
    if (simplified) this.skip('equations');
    for (const formula of formulas) at.parts.push({ formula, align, sug, comment: this._commentsHere() });
    if (!sug) this.change.clear();
  }

  // Text as it was typed. In a symbol font that can be glyphs of its own.
  _typed(text, at, props) {
    if (!/[\uf020-\uf0ff]/.test(text)) {
      this._text(text, at, props);
      return;
    }
    for (const c of text) {
      const known = c >= '\uf020' && c <= '\uf0ff' ? symbolOf(props.font, c.charCodeAt(0)) : null;
      this._text(known ?? c, at, known ? { ...props, font: null } : props);
    }
  }

  _symbol(el, say) {
    const code = /^[0-9a-f]{1,4}$/i.test(el.attrs.char ?? '') ? parseInt(el.attrs.char, 16) : 0;
    if (code >= 0x20 && (code < 0xd800 || code > 0xf8ff)) {
      say(String.fromCharCode(code));
      return;
    }
    const known = symbolOf(el.attrs.font, code);
    if (known) say(known);
    else this.skip('symbols');
  }

  // A complex field is a begin mark, its code, a separator, the text it last
  // showed and an end mark. The text stays, as it is what the reader saw.
  _field(el, say, at) {
    const type = el.attrs.fldCharType;
    if (type !== 'separate' && !this.paired.has(el)) return;
    if (type === 'begin') this.fields.push({ code: '', shown: false, link: null, answer: formAnswer(child(el, 'ffData')) });
    const field = this.fields.at(-1);
    if (!field) return;
    if (type === 'separate') {
      field.shown = true;
      field.contents = contentsField(field.code);
      if (field.contents) this._contents(field.contents, at);
      else field.link = safeLink(fieldLink(field.code) ?? crossReference(field.code), true);
    } else if (type === 'end') {
      this.fields.pop();
      if (field.answer) say(field.answer);
      // Index and contents entries are marks that show nothing.
      if (!field.contents && !this._inContents() && !fieldLink(field.code) && !/^\s*(XE|TC|TA|RD)\b/i.test(field.code)) this.skip('fields');
    }
  }

  _inFieldCode() {
    return this.fields.some((f) => !f.shown || f.contents);
  }

  _inContents() {
    return this.fields.some((f) => f.contents);
  }

  _contents(levels, at) {
    if (this._inFieldCode() && !this.fields.at(-1).contents) return;
    at.parts.push({ source: contentsText(levels), sug: at.sug, comment: this._commentsHere() });
    if (!at.sug) this.change.clear();
  }

  _text(text, at, props) {
    if (!text || props.hidden || this._inFieldCode()) return;
    const link = at.note ? null : at.link ?? this.fields.findLast((f) => f.link)?.link ?? null;
    const { marks, attrs } = this._format(props, link);
    const records = at.was ? this._textFormats(marks, attrs, at, link) : null;
    const all = cleanInlineAttrs({ ...attrs, ...at.sug, ...records, ...at.note }, true);
    if (!at.sug) this.change.clear();
    if (!records) this.formatted.text.clear();
    // Capitals that were typed are capitals here too.
    const capped = Boolean(props.caps || props.smallCaps) && text !== text.toUpperCase();
    if (capped && !this.capped) this.skip('caps');
    this.capped = capped;
    let last = at.parts.at(-1);
    if (!last.inlines) at.parts.push((last = { inlines: [] }));
    if (last.broken && /\S/.test(text)) {
      last.broken = false;
      if (last.inlines.length && !text.startsWith(SOFT_BREAK) && !last.inlines.at(-1).text.endsWith(SOFT_BREAK)) text = SOFT_BREAK + text;
    }
    const push = (s, threads) => pushInline(last.inlines, s, marks, this._commented(all, threads));
    const open = [...this.open.values()];
    const word = this.waiting.size ? /^\s*\S+/.exec(text)?.[0].length ?? 0 : 0;
    if (word) {
      push(text.slice(0, word), [...open, ...this.waiting]);
      this.waiting.clear();
    }
    push(text.slice(word), open);
  }

  // What the tracked change of format at `at` changed on text that has
  // `marks` and `attrs` now, as `was-<format>` attributes, or null.
  _textFormats(marks, attrs, { was, sug }, link) {
    // Text that someone suggests in a format of their own is one suggestion.
    if (sug?.ins && sug.ins.split(':')[1] === was.by.split(':')[0]) {
      was.kept = true;
      return null;
    }
    const former = this._format(was.props, link);
    const changed = WAS_ON_TEXT.map((key) => [key, textFormat(key, former.marks, former.attrs), textFormat(key, marks, attrs)]).filter(([, a, b]) => a !== b);
    if (!changed.length) return null;
    was.kept = true;
    const value = this._formatSuggestion(was.by, 'text', was.id);
    return Object.fromEntries(changed.map(([key, a]) => [`was-${key}`, a === null ? value : `${value}:${a}`]));
  }

  // The marks and attributes that text with these run properties has here.
  _format(props, link) {
    const { plain } = this.styles;
    // Other programs than Word leave out those of a right-to-left script.
    const of = (key) => (props.rtl ? props[`${key}Cs`] ?? props[key] : props[key]);
    const usual = (key) => (props.rtl ? plain[`${key}Cs`] ?? plain[key] : plain[key]);
    let { color, underline } = props;
    let font = props.rtl && props.fontCs !== undefined ? props.fontCs : props.font;
    let highlight = props.highlight ?? props.shade;
    let code = props.code;
    if (this.own) {
      // In a file from before the exporter had a style for inline code, only
      // the look says what is some.
      if (!this.styles.byId.has(INLINE_CODE)) code = font === 'Courier New' && Boolean(highlight);
      if (code) {
        if (font === 'Courier New') font = null;
        if (highlight === '#f2f2f2') highlight = null;
      }
    } else {
      if (color === '#000000' || color === plain.color) color = null;
      if (highlight === '#ffffff') highlight = null;
      if (link) {
        color = null;
        underline = false;
      }
    }
    // Text that repeats the document's own font and size sets nothing apart.
    const keep = (key, value) => (this.own || value !== usual(key) ? value : null);
    let marks = props.script ?? 0;
    if (of('bold')) marks |= MARK_BOLD;
    if (of('italic')) marks |= MARK_ITALIC;
    if (props.strike) marks |= MARK_STRIKE;
    if (underline) marks |= MARK_UNDERLINE;
    if (code) marks |= MARK_CODE;
    return { marks, attrs: cleanInlineAttrs({ link, color, highlight, font: keep('font', font), size: keep('size', of('size')) }) };
  }

  // --- pictures

  _drawing(el, at) {
    // The line that HTML has an element for, as Word and Google Docs write it.
    if (descendants(el, 'rect').some((x) => /^(t|true|1)$/.test(x.attrs.hr ?? ''))) {
      at.parts.push({ source: RULE, sug: at.sug, comment: this._commentsHere() });
      if (!at.sug) this.change.clear();
      return;
    }
    const inBoxes = new Set();
    const boxes = descendants(el, 'txbxContent').filter((box) => !inBoxes.has(box));
    for (const box of boxes) {
      for (const name of ['txbxContent', 'blip', 'imagedata']) for (const x of descendants(box, name)) inBoxes.add(x);
    }
    for (const box of boxes) {
      if (inBoxes.has(box)) continue;
      this.skip('textBoxes');
      at.boxes.push({ box, sug: at.sug });
    }
    const pics = [...descendants(el, 'blip'), ...descendants(el, 'imagedata')].filter((x) => !inBoxes.has(x));
    if (boxes.length && !pics.length) return;
    if (!pics.length) {
      this.skip('drawings');
      return;
    }
    const doc = descendants(el, 'docPr')[0] ?? descendants(el, 'cNvPr')[0];
    const click = descendants(el, 'hlinkClick').find((x) => !boxes.some((box) => descendants(box, 'hlinkClick').includes(x)));
    const link = (click && this._linkOf(click)) ?? at.link;
    const shape = descendants(el, 'shape')[0];
    const alt = doc?.attrs.descr ?? shape?.attrs.alt ?? '';
    const extent = pics.length === 1 ? descendants(el, 'extent')[0] : null;
    let width = twips(extent?.attrs.cx) / EMU_PER_PX;
    const styled = /(?:^|;)\s*width\s*:\s*([\d.]+)pt/i.exec(shape?.attrs.style ?? '');
    if (!width && styled) width = Number(styled[1]) / 0.75;
    for (const pic of pics) {
      const rel = this.rels.get(pic.attrs.embed ?? pic.attrs.id);
      const linked = !rel || rel.external;
      if (linked) this.skip('linked');
      const picture = { part: linked ? null : rel.target, alt: safeAlt(alt), width: Math.min(4000, Math.round(width)), link };
      this.pictures.push(picture);
      at.parts.push({ picture, sug: at.sug, comment: this._commentsHere() });
      if (!at.sug) this.change.clear();
    }
  }
}

// Whether the paragraph `p` is only the large first letter of the next one,
// which Word keeps in a frame of its own.
function isInitial(p) {
  const pPr = child(p, 'pPr');
  return ['drop', 'margin'].includes(child(pPr, 'framePr')?.attrs.dropCap) && !child(pPr, 'sectPr')
    && !child(pPr, 'rPr')?.kids.some((el) => CHANGES[el.name]);
}

// `p` with the letter back at its start, as large as the rest.
function withInitial(initial, p) {
  const large = new Set(['sz', 'szCs', 'position', 'spacing']);
  const small = (el) => (typeof el === 'string' ? el : { ...el, kids: el.kids.filter((k) => el.name !== 'rPr' || !large.has(k.name)).map(small) });
  const isProps = (el) => el.name === 'pPr';
  return { ...p, kids: [...p.kids.filter(isProps), ...initial.kids.filter((el) => !isProps(el)).map(small), ...p.kids.filter((el) => !isProps(el))] };
}

// What a list marker can count as, the likelier first.
function readMarker(text) {
  if (/^\d/.test(text)) return [Number(text)];
  const out = [];
  if (/^[ivxlc]+$/.test(text)) {
    const n = [...text].map((c) => ({ i: 1, v: 5, x: 10, l: 50, c: 100 })[c]);
    out.push(n.reduce((sum, v, i) => sum + (v < n[i + 1] ? -v : v), 0));
  }
  if (/^([a-z])\1*$/.test(text)) out.push(text.charCodeAt(0) - 96 + 26 * (text.length - 1));
  return text.length > 1 ? out : out.reverse();
}

function choiceOf(el) {
  const [choice, fallback] = [child(el, 'Choice'), child(el, 'Fallback')];
  // For handwriting and newer charts it is the other that has a picture.
  const shows = (node) => ['t', 'blip', 'imagedata', 'txbxContent', 'oMath'].some((name) => descendants(node, name).length);
  if (descendants(choice, 'drawing').length && fallback && !shows(choice) && shows(fallback)) return fallback;
  return choice ?? fallback ?? { kids: [] };
}

function* cellsOf(node) {
  for (const el of node.kids) {
    if (el.name === 'tc') yield el;
    else if (el.name === 'sdt') yield* cellsOf(child(el, 'sdtContent') ?? { kids: [] });
    else if (TRANSPARENT.has(el.name) || CHANGES[el.name]) yield* cellsOf(el);
  }
}

// Line breaks next to a picture, which gets a line of its own anyway.
function trimBreaks(inlines) {
  while (inlines.length && /^[\s]*\u2028/.test(inlines[0].text)) {
    inlines[0].text = inlines[0].text.replace(/^\s+/, '');
    if (!inlines[0].text) inlines.shift();
  }
  while (inlines.length && /\u2028\s*$/.test(inlines.at(-1).text)) {
    inlines.at(-1).text = inlines.at(-1).text.replace(/\s+$/, '');
    if (!inlines.at(-1).text) inlines.pop();
  }
}

function closeSpan({ cell, rs }) {
  if (rs > 1) cell.attrs = { ...cell.attrs, rowspan: String(rs) };
}

// For each run of an equation the change it is part of, if any.
function runChanges(node, within = null, out = []) {
  for (const el of node.kids) {
    if (!el.kids) continue;
    if (el.name === 'r') out.push(el.kids.find((k) => CHANGES[k.name]) ?? within);
    else runChanges(el, CHANGES[el.name] ? el : within, out);
  }
  return out;
}

// An equation keeps no format here, so a change of one has nothing to go on.
const reformatted = (oMath) => descendants(oMath, 'rPrChange').length > 0;

// Whether a paragraph has equations in it and nothing else to see.
function onlyEquations(p) {
  let found = false;
  const plain = (node) => node.kids.every((el) => {
    if (el.name === 'oMath' || el.name === 'oMathPara') return (found = true);
    if (el.name === 't') return !/\S/.test(el.kids.join(''));
    return !['drawing', 'pict', 'object', 'sym', 'footnoteReference', 'endnoteReference'].includes(el.name) && (!el.kids || plain(el));
  });
  return plain(p) && found;
}

const breakBlock = (text) => ({ kind: PARAGRAPH, inlines: [{ text, marks: 0 }] });
const isBlank = (b) => b.kind === PARAGRAPH && !b.table && !b.picture && !b.image && !b.inlines.length && !b.attrs && !b.sug;

// Word's left and right are the start and end of the line, so they swap in a
// right-to-left paragraph. macOS writes the side it means.
function alignOf({ jc, bidi }, sides) {
  switch (jc) {
    case 'center':
      return 'center';
    case 'both':
    case 'distribute':
      return 'justify';
    case 'right':
    case 'end':
      return bidi && !(sides && jc === 'right') ? 'left' : 'right';
    default:
      return null;
  }
}

function indentLevel(left) {
  if (!(left >= INDENT_TWIPS / 2)) return undefined;
  return String(Math.min(MAX_INDENT, Math.max(1, Math.round(left / INDENT_TWIPS))));
}

// A line that starts with a ballot box is a checklist item: our export
// writes one so, and so does Word's checkbox control. A line with more boxes
// is a form's choice of answers.
function takeCheckbox(block, attrs) {
  const text = blockText(block);
  const m = /^([\u2610-\u2612])(?:[ \u00a0]|$)/.exec(text);
  if (!m || (block.kind === PARAGRAPH && /[\u2610-\u2612]/.test(text.slice(1)))) return;
  let drop = m[0].length;
  const inlines = [];
  for (const run of block.inlines) {
    const cut = Math.min(drop, run.text.length);
    drop -= cut;
    if (cut < run.text.length) inlines.push({ ...run, text: run.text.slice(cut) });
  }
  block.kind = TASK;
  block.inlines = inlines;
  if (m[1] !== '\u2610') attrs.checked = 'true';
}

// What the box or the list of an old form shows, which is in no text of it.
function formAnswer(form) {
  const box = child(form, 'checkBox');
  if (box) return isOn(box, 'checked') ?? isOn(box, 'default') ? '\u2612' : '\u2610';
  const list = child(form, 'ddList');
  return children(list, 'listEntry')[Number(valOf(list, 'result') ?? valOf(list, 'default') ?? 0)]?.attrs.val ?? '';
}

// How many levels the table of contents with this code lists, or 0 for another
// field and for one that lists something else than the headings of the whole
// document, whose entries stay as text.
function contentsField(code) {
  if (!/^\s*TOC\b/i.test(code) || /\\[abcfl](?![a-z])/i.test(code)) return 0;
  const levels = /\\o\s*(?:"\s*(\d)\s*-\s*(\d)\s*")?/i.exec(code);
  if (levels) return !levels[2] ? 6 : levels[1] === '1' ? Math.min(H6, Number(levels[2])) : 0;
  // What Google Docs writes: the styles by name.
  const named = [...code.matchAll(/heading (\d)[,;](\d)/gi)].map((m) => Number(m[2]));
  if (named.length) return Math.min(H6, Math.max(...named));
  return /\\u(?![a-z])/i.test(code) && !/\\t(?![a-z])/i.test(code) ? 6 : 0;
}

// The place that a cross-reference leads to on a click, or null.
function crossReference(code) {
  const ref = /^\s*(?:PAGE|NOTE)?REF\s+"?([^\s"\\]+)/i.exec(code);
  return ref && /\\h(?![a-z])/i.test(code) ? `#${ref[1]}` : null;
}

// The address in the code of a link, '#' and its name for a place in the
// document itself and null for another field.
function fieldLink(code) {
  const own = /^\s*HYPERLINK\b/i.exec(code);
  if (!own) return null;
  let address = '';
  let place = '';
  let flag = '';
  for (const [, quoted, word] of code.slice(own[0].length).matchAll(/"([^"]*)"|([^\s"]+)/g)) {
    const value = quoted ?? word;
    if (quoted === undefined && value.startsWith('\\')) flag = value.toLowerCase();
    else {
      if (flag === '\\l') place ||= value;
      // The words to show over it, and the window to open it in.
      else if (flag !== '\\o' && flag !== '\\t') address ||= value;
      flag = '';
    }
  }
  return address ? address + (place && !address.includes('#') ? `#${place}` : '') : `#${place}`;
}

// --- the package

async function readText(zip, name) {
  if (!name || !zip.has(name)) return null;
  const bytes = await zip.read(name, MAX_PART_BYTES);
  if (!bytes) throw new DocxError(`${name} is too large`, { why: 'tooLarge' });
  return decodeXml(bytes);
}

async function readPart(zip, name) {
  const src = await readText(zip, name);
  return src === null ? null : parseXml(src);
}

const base64 = (bytes) => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

// Reads a part that the text can be opened without, and says in `damaged` when
// it cannot be read.
async function readSparePart(zip, name, damaged) {
  try {
    return await readPart(zip, name);
  } catch (err) {
    if (!(err instanceof ZipError || err instanceof XmlError || err instanceof DocxError)) throw err;
    damaged.push(name);
    return null;
  }
}

// Reads the stored pictures and gives each block that shows one its address.
// Returns how many could not be had. The parts are read one by one, so the
// archive's limits hold; uploads run side by side.
async function loadPictures(zip, pictures, uploadImage) {
  const loaded = new Map();
  let room = MAX_INLINED_BYTES;
  const load = async (part) => {
    const bytes = await zip.read(part, MAX_IMAGE_BYTES);
    const info = bytes && imageInfo(bytes);
    if (!info || !IMAGE_TYPES.has(info.type)) return null;
    if (uploadImage) {
      const file = new File([bytes], part.split('/').pop(), { type: info.type });
      return { info, cost: 0, src: Promise.resolve(uploadImage(file)).catch(() => null) };
    }
    if (bytes.length > room) return null;
    return { info, cost: bytes.length, src: `data:${info.type};base64,${base64(bytes)}` };
  };
  const shown = [];
  let failed = 0;
  for (const picture of pictures) {
    if (!picture.part) continue;
    if (!loaded.has(picture.part)) loaded.set(picture.part, await load(picture.part).catch(() => null));
    const got = loaded.get(picture.part);
    if (got && got.cost <= room) {
      room -= got.cost;
      shown.push([picture, got]);
    } else failed++;
  }
  for (const [picture, got] of shown) {
    const src = safeImageUrl(await got.src);
    if (!src) {
      failed++;
      continue;
    }
    const imageOf = ({ alt, width, link }) => ({
      src,
      alt,
      // A width only where the author resized the picture.
      ...(width >= 1 && Math.abs(width - got.info.w) > 1 && { width }),
      ...(link && { link }),
    });
    picture.image = imageOf(picture);
    if (picture.was) picture.was.image = imageOf(picture.was.picture);
  }
  return failed;
}

// Says of the block `b` that the suggestion `value` changed its image, which
// was `image`.
function suggestImage(b, { image, value }) {
  const was = `${value}:${image.width ?? ''}:${image.alt}`;
  if ((image.width !== b.image.width || image.alt !== b.image.alt) && blockAttrValid('was-image', was)) b.sug = { ...b.sug, 'was-image': was };
  if (image.link !== b.image.link) b.image.wasLink = image.link ? `${value}:${image.link}` : value;
}

// Whether two runs look the same but for their link. The new words say nothing
// of another format the same person suggested for the old ones.
const sameButLink = (a, b) => {
  const rest = ({ marks, attrs: { link, ins, del, comment, ...attrs } }) => [marks, ...Object.entries(attrs).filter(([key]) => !markWas(key)).sort(([x], [y]) => (x < y ? -1 : 1)).flat()].join('\0');
  return rest(a) === rest(b);
};

// `inlines` with words that were struck for the same ones with another link as
// one suggestion about their link. Our export writes that as a word twice, for
// Word tracks no address.
function foldLinks(inlines) {
  const only = (run, op) => (run?.attrs?.[op] && !run.attrs[op === 'ins' ? 'del' : 'ins'] ? run.attrs[op] : null);
  const out = [];
  for (let i = 0; i < inlines.length;) {
    const value = only(inlines[i], 'del');
    let mid = i;
    while (value && only(inlines[mid], 'del') === value) mid++;
    let end = mid;
    while (value && only(inlines[end], 'ins') === value) end++;
    const folded = end > mid ? relinked(inlines.slice(i, mid), inlines.slice(mid, end), value) : null;
    if (folded) for (const run of folded) pushInline(out, run.text, run.marks, run.attrs);
    else out.push(...inlines.slice(i, (end = Math.max(end, i + 1))));
    i = end;
  }
  return out;
}

// The runs `added` with the links they had as `struck`, or null where more
// than links is not the same.
function relinked(struck, added, value) {
  const textOf = (runs) => runs.map((r) => r.text).join('');
  if (textOf(struck) !== textOf(added)) return null;
  const out = [];
  let [a, b] = [0, 0];
  let [from, to] = [0, 0];
  let changed = false;
  while (a < struck.length) {
    const [was, now] = [struck[a], added[b]];
    if (!sameButLink(was, now)) return null;
    const n = Math.min(was.text.length - from, now.text.length - to);
    const { del, link: old, comment: _, ...attrs } = was.attrs;
    for (const key of ['link', 'comment']) if (now.attrs[key]) attrs[key] = now.attrs[key];
    if (old !== attrs.link) {
      attrs['was-link'] = old ? `${value}:${old}` : value;
      changed = true;
    }
    out.push({ text: now.text.slice(to, to + n), marks: now.marks, attrs });
    from += n;
    to += n;
    if (from === was.text.length) [a, from] = [a + 1, 0];
    if (to === now.text.length) [b, to] = [b + 1, 0];
  }
  return changed ? out : null;
}

// Puts the loaded pictures in place, or their alt text where there is none.
function placePictures(blocks) {
  for (const b of blocks) {
    if (b.table) for (const row of b.table.rows) for (const cell of row) placePictures(cell.blocks);
    const { picture } = b;
    if (!picture) continue;
    delete b.picture;
    if (picture.image) {
      b.image = { ...picture.image, ...(picture.comment && { comment: picture.comment }) };
      if (picture.was) suggestImage(b, picture.was);
    }
    // A comment needs something to be on, a picture without a text too.
    else if (picture.alt || picture.comment) b.inlines = [{ text: picture.alt ? `[image: ${picture.alt}]` : '[image]', marks: MARK_ITALIC, ...(picture.comment && { attrs: { comment: picture.comment } }) }];
  }
}

const SECTIONS = new Set(['sectPr']);

const relsPartOf = (part) => part.replace(/[^/]*$/, (name) => `_rels/${name}.rels`);

// The pages with their headers and footers, as readPage gives them. `src` is
// the document that `sections` are elements of, and `damaged` has the names of
// the parts that cannot be read.
async function loadPage(zip, src, sections, rels, damaged) {
  return readPage({
    sections: sections.map(({ at }) => src.slice(at[0], at[3])),
    rels,
    text: async (part) => await readText(zip, part) ?? '',
    bytes: (part, max) => zip.read(part, max),
    relsOf: async (part) => readRels(await readPart(zip, relsPartOf(part)).catch(() => null), part.slice(0, part.lastIndexOf('/') + 1)),
    styles: damaged.includes(targetOf(rels, 'styles')) ? null : await readText(zip, targetOf(rels, 'styles')).catch(() => null),
    own: ownStyleNames(),
  });
}

// Takes what a note starts with off its first block: the mark that is on its
// reference too, and the space behind that or the number.
function startNote(block, mark) {
  const [first] = block?.inlines ?? [];
  if (!first) return;
  if (mark && first.text.startsWith(mark)) first.text = first.text.slice(mark.length);
  if (!first.text) block.inlines.shift();
  const [next] = block.inlines;
  if (!next) return;
  next.text = next.text.replace(/^[ \t\u00a0]+/, '');
  if (!next.text) block.inlines.shift();
}

// The size that most of the text of the notes is in is that of notes.
function dropNoteSize(runs) {
  const count = new Map();
  for (const { text, attrs } of runs) count.set(attrs?.size, (count.get(attrs?.size) ?? 0) + text.length);
  const [usual] = [...count].reduce((a, b) => (b[1] > a[1] ? b : a), [undefined, 0]);
  for (const run of runs) {
    if (!usual || run.attrs?.size !== usual) continue;
    delete run.attrs.size;
    if (!Object.keys(run.attrs).length) delete run.attrs;
  }
}

// Whether a file numbers its notes of `kind` in another way than the editor
// does. `props` are the w:footnotePr or w:endnotePr of its sections and settings.
function numbersOwnWay(kind, props) {
  const usual = { numFmt: kind === 'footnote' ? 'decimal' : 'lowerRoman', numStart: '1', numRestart: 'continuous' };
  return props.some((pr) => Object.entries(usual).some(([name, value]) => (valOf(pr, name) ?? value) !== value));
}

const isEmpty = (blocks) => blocks.every((b) => !b.table && !b.image && !b.inlines.length);

// The program that wrote the file, as it names itself.
const writtenBy = async (zip) => descendants(await readPart(zip, 'docProps/app.xml').catch(() => null), 'Application')[0]?.kids.join('') ?? '';

// The footnotes and endnotes of the file under "footnote 2", each with the
// relationships of the part it is in and whether its numbers are lost.
async function loadNotes(zip, rels, body) {
  const notes = new Map();
  const settings = await readPart(zip, targetOf(rels, 'settings')).catch(() => null);
  for (const kind of ['footnote', 'endnote']) {
    const part = targetOf(rels, `${kind}s`);
    const root = await readPart(zip, part).catch(() => null);
    if (!root) continue;
    const folder = part.slice(0, part.lastIndexOf('/') + 1);
    const own = readRels(await readPart(zip, `${folder}_rels/${part.slice(folder.length)}.rels`).catch(() => null), folder);
    const restyled = numbersOwnWay(kind, [body, settings].flatMap((part) => (part ? descendants(part, `${kind}Pr`) : [])));
    for (const el of children(child(root, `${kind}s`), kind)) notes.set(`${kind} ${el.attrs.id}`, { el, rels: own, restyled });
  }
  return notes;
}

async function loadComments(zip, rels, onTheClock) {
  const parts = {};
  // Without the first there are none, and the others only add to it.
  for (const [name] of COMMENT_PARTS) parts[name] = await readPart(zip, targetOf(rels, name)).catch(() => null);
  return readComments(parts, { onTheClock });
}

async function readDocx(bytes, { uploadImage, authorId, comments: wanted }) {
  const zip = new ZipReader(bytes);
  const damaged = [];
  const packageRels = readRels(await readSparePart(zip, '_rels/.rels', damaged), '');
  const main = targetOf(packageRels, 'officeDocument') ?? 'word/document.xml';
  const src = await readText(zip, main) ?? '';
  const body = child(child(parseXml(src, SECTIONS), 'document'), 'body');
  if (!body) throw new DocxError('no document in the file', { why: 'notWord' });
  const folder = main.slice(0, main.lastIndexOf('/') + 1);
  const rels = readRels(await readSparePart(zip, `${folder}_rels/${main.slice(folder.length)}.rels`, damaged), folder);
  const styles = new Styles(await readSparePart(zip, targetOf(rels, 'styles') ?? `${folder}styles.xml`, damaged));
  const numbering = new Numbering(await readSparePart(zip, targetOf(rels, 'numbering') ?? `${folder}numbering.xml`, damaged), styles);
  const core = await readPart(zip, targetOf(packageRels, 'core-properties') ?? 'docProps/core.xml').catch(() => null);
  const own = descendants(core, 'creator')[0]?.kids.join('') === 'Treapwriter';

  const meta = await readPart(zip, 'docProps/meta.xml').catch(() => null);
  const byMac = /^CocoaOOXMLWriter/.test(descendants(meta, 'generator')[0]?.kids.join('') ?? '');

  const onTheClock = /^Microsoft\b.*\bWord\b/.test(await writtenBy(zip));
  const comments = wanted ? await loadComments(zip, rels, onTheClock) : null;
  const importer = new Importer(body, {
    styles, numbering, rels, notes: await loadNotes(zip, rels, body), own, byMac, onTheClock, authorId, comments: comments?.byId,
  });
  if (damaged.length) importer.skip('damaged', damaged.length);
  let blocks = importer.blocks(body, true);
  // Our exporter once put a plain empty paragraph after every table.
  if (own && !styles.byId.has(AFTER_TABLE)) blocks = blocks.filter((b, i) => !(blocks[i - 1]?.table && isBlank(b)));
  blocks = blocks.concat(importer.noteBlocks());
  const failed = await loadPictures(zip, importer.pictures, uploadImage);
  if (failed) importer.skip('images', failed);
  placePictures(blocks);
  if (importer.places.length) importer._atPlaces([[...eachBlock(blocks)].at(-1)]);
  blocks = settlePlaces(blocks);
  const last = child(body, 'sectPr');
  const page = await loadPage(zip, src, last ? [...importer.sections, last] : importer.sections, rels, damaged);
  if (page.lost) importer.skip('margins', page.lost);
  const threads = comments?.threads.filter((c) => importer.placed.has(c.id)) ?? [];
  if (comments && threads.length < comments.threads.length) importer.skip('comments', comments.threads.length - threads.length);
  // A letterhead has nothing but its header.
  if (page.kept && !blocks.length) blocks.push({ kind: PARAGRAPH, inlines: [] });
  return { ir: isEmpty(blocks) && !page.kept ? [] : blocks, skipped: importer.skipped, comments: threads, page: page.value, kept: page.kept, names: importer.names };
}

// The bytes of a .docx to { ir, skipped, comments, page, kept, names }, `skipped` being
// a Map from what was left out (a `docx.` phrase) to how often. `page` is what
// to keep of the pages (docx-page.js), `kept` how many headers and footers
// there are in it, and blocks that start a section have its number in it.
// `names` are those of the authors made up here, by id.
// `uploadImage(file)` returns a
// promise of the address to show a picture from; without one, pictures go
// into the document as data URLs. `authorId(name)` says whose id a tracked
// change gets, or null for one made up for that name. With `comments` set, runs
// have the ids of the threads that come back under that name, as readComments
// (docx-comments.js) gives them; without, comments are left out and counted.
// Throws a DocxError for a file it cannot read.
export async function docxToIR(bytes, { uploadImage = null, authorId = null, comments = false } = {}) {
  if (bytes.length > MAX_DOCX_BYTES) throw new DocxError('the file is too large', { why: 'tooLarge' });
  // Word keeps a document with a password in the container of its old .doc, so
  // from here the two are the same.
  if ([0xd0, 0xcf, 0x11, 0xe0].every((b, i) => bytes[i] === b)) throw new DocxError('an OLE container', { why: 'oldWord' });
  if (!bytes.length) throw new DocxError('an empty file', { why: 'empty' });
  if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) throw new DocxError('not a ZIP file', { why: 'notWord' });
  try {
    return await readDocx(bytes, { uploadImage, authorId, comments });
  } catch (err) {
    if (err instanceof ZipError || err instanceof XmlError) throw new DocxError(err.message, { cause: err });
    throw err;
  }
}
