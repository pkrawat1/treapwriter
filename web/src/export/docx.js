// IR to a .docx, written as a minimal OOXML package with no library. Only
// the parts Word needs to open the file and show structure are emitted:
// document, styles, numbering, settings, comments, notes, relationships and media,
// and the headers and footers of the file the document came from. Element
// order inside w:pPr, w:rPr, w:tblPr and w:tcPr follows the schema, because
// Word rejects a file whose children are out of sequence even when every
// element is valid.
import { blockAttrValid, splitWas, suggestionValid } from '../format-attrs.js';
import { numberBlocks, LIST_FORMATS } from '../list-numbering.js';
import { directionOf } from '../text-direction.js';
import {
  MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE, MARK_STRIKE, MARK_SUB, MARK_SUP,
  PARAGRAPH, QUOTE, CODE, ORDERED, TASK, TABLE, SOFT_BREAK, MAX_INDENT,
  isListKind, isHeadingKind, safeLink, safeImageUrl, safeAlt, blockText, breakIn, breakOf, contentsLevels,
} from '../clipboard-ir.js';
import { placeIn } from '../anchors.js';
import { t } from '../dom/phrases.js';
import { zipStore } from './zip.js';
import { latexToOmml } from './docx-math.js';
import { blockChanges, formerBlock, formerText, textChanges } from '../dom/format-changes.js';
import { commentIds } from '../dom/comments-core.js';
import { findMoves } from './docx-moves.js';
import { CommentWriter, COMMENT_PARTS, COMMENT_STYLES, onTheClock, utc } from './docx-comments.js';
import { directedRuns } from './docx-rtl.js';
import { Places, tocControl } from './docx-places.js';
import { PAGE_RELS, pageWriter } from './docx-page.js';
import { CARRIED, PACKAGES } from './docx-carry.js';
import { documentTitle } from './html.js';
import { NOTE_RELS, NOTE_STYLES, noteParts, noteSettings, noteStyle, numberNotes, referenceXml } from './docx-notes.js';

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
  + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
  + 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" '
  + 'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" '
  + 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
  + 'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
// For what is Word's own only in later versions and what is ours in a tracked
// change (see revision). A Word that does not know them is told to pass over.
const CHANGE_NS = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
  + 'xmlns:w16du="http://schemas.microsoft.com/office/word/2023/wordml/word16du" xmlns:tpw="urn:treapwriter:docx" mc:Ignorable="w16du tpw"';
const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

// A4 with 1 inch margins: 9026 twips of text width.
const TEXT_TWIPS = 9026;
const PX_TO_TWIPS = 15;
const PX_TO_EMU = 9525;
const INDENT_TWIPS = 720;

export const AFTER_TABLE = 'AfterTable';

export function xmlEscape(text) {
  return String(text)
    // Control characters are not allowed in XML 1.0 at all.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// --- colours and sizes

const NAMED = {
  black: '000000', white: 'FFFFFF', red: 'FF0000', green: '008000', blue: '0000FF', yellow: 'FFFF00',
  orange: 'FFA500', purple: '800080', gray: '808080', grey: '808080', cyan: '00FFFF', magenta: 'FF00FF',
  pink: 'FFC0CB', brown: 'A52A2A', lime: '00FF00', navy: '000080', teal: '008080', silver: 'C0C0C0',
};

// OOXML wants bare RRGGBB; the model holds any CSS colour its validator lets in.
export function cssColorToHex(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  let m = /^#([0-9a-f]{3})$/.exec(v);
  if (m) return [...m[1]].map((c) => c + c).join('').toUpperCase();
  m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(v);
  if (m) return m[1].toUpperCase();
  m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/.exec(v);
  if (m) return [m[1], m[2], m[3]].map((n) => Math.min(255, Number(n)).toString(16).padStart(2, '0')).join('').toUpperCase();
  return NAMED[v] ?? null;
}

function halfPoints(size) {
  const m = /^([\d.]+)(pt|px)$/.exec(size ?? '');
  if (!m) return null;
  const pt = m[2] === 'px' ? Number(m[1]) * 0.75 : Number(m[1]);
  const hp = Math.round(pt * 2);
  return hp >= 2 && hp <= 3200 ? hp : null;
}

// --- images

// Reads the pixel size and container type from the file header. Types the
// reader does not know get no size and the block's own width (or a default).
export function imageInfo(bytes) {
  const b = bytes;
  const u32be = (o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { ext: 'png', type: 'image/png', w: u32be(16), h: u32be(20) };
  }
  if (b.length > 10 && b[0] === 0xff && b[1] === 0xd8) {
    let p = 2;
    while (p + 9 < b.length) {
      if (b[p] !== 0xff) {
        p++;
        continue;
      }
      const marker = b[p + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { ext: 'jpeg', type: 'image/jpeg', h: (b[p + 5] << 8) | b[p + 6], w: (b[p + 7] << 8) | b[p + 8] };
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) p += 2;
      else p += 2 + ((b[p + 2] << 8) | b[p + 3]);
    }
    return { ext: 'jpeg', type: 'image/jpeg', w: 0, h: 0 };
  }
  if (b.length > 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
    return { ext: 'gif', type: 'image/gif', w: b[6] | (b[7] << 8), h: b[8] | (b[9] << 8) };
  }
  if (b.length > 26 && b[0] === 0x42 && b[1] === 0x4d) {
    const le = (o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) | 0;
    return { ext: 'bmp', type: 'image/bmp', w: Math.abs(le(18)), h: Math.abs(le(22)) };
  }
  if (b.length > 16 && b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45) {
    return { ext: 'webp', type: 'image/webp', w: 0, h: 0 };
  }
  return null;
}

// Decodes an inline data: URL; the default image source. Remote images have
// to be fetched by the caller and passed through opts.resolveImage.
export function dataUrlImage(src) {
  const m = /^data:image\/[a-z+.-]+;base64,([A-Za-z0-9+/=]+)$/i.exec(src ?? '');
  if (!m) return null;
  let bin;
  try {
    bin = atob(m[1]);
  } catch {
    // The right letters in no order that decodes: an address cut short in a
    // paste, or a peer's. The file is written without the picture.
    return null;
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// --- writer state

class Package {
  constructor(opts) {
    this.resolveImage = opts.resolveImage ?? ((src) => dataUrlImage(src));
    this.rels = []; // { id, type, target, external }
    this.media = []; // { name, bytes }
    this.mediaBySrc = new Map();
    this.orderedStarts = [];
    this.codeLangs = [];
    this.revisions = 1;
    // docx-import.js reads "Author 7" back as author 7.
    this.authorName = (id) => opts.authorName?.(id) ?? `Author ${id}`;
    this.drawingId = 0;
    // What the file cannot say of the suggestions, by its `docx.` phrase.
    this.skip = opts.onLost ?? (() => {});
    this.page = pageWriter(opts.page, opts.setup);
    this.lists = this.page?.lists?.count ?? 0;
    this.moves = new Map();
    this.places = null;
    // The style of a plain paragraph, which has none in the text itself.
    this.textStyle = null;
    this.comments = new CommentWriter(opts.comments ?? (() => null), { escape: xmlEscape, decl: XML_DECL });
  }

  rel(type, target, external = false) {
    const id = `rId${this.rels.length + 10}`;
    this.rels.push({ id, type, target, external });
    return id;
  }

  // What `fn` returns, and the relationships it made: those of a part of its
  // own, which has to name the pictures in it again.
  part(fn) {
    const { rels, mediaBySrc, moves } = this;
    this.rels = [];
    // What moved has both its places in one part, or it is taken out and added.
    this.moves = new Map();
    this.mediaBySrc = new Map();
    this.comments.nextPart();
    const out = [fn(), this.rels];
    Object.assign(this, { rels, mediaBySrc, moves });
    return out;
  }

  // The style of a code block. One named for its language is the only place
  // in the file that Word keeps it in.
  codeStyle(lang) {
    if (!lang) return 'Code';
    if (!this.codeLangs.includes(lang)) this.codeLangs.push(lang);
    return `Code${this.codeLangs.indexOf(lang) + 1}`;
  }

  // Where a link in the text goes, `#<bookmark>` for a place in this file, or
  // null for none.
  hrefOf(link) {
    const place = placeIn(link);
    const bookmark = place && this.places.bookmark(place);
    return place ? bookmark && `#${bookmark}` : safeLink(link);
  }

  link(href) {
    return this.rel('hyperlink', href, !href.startsWith('#'));
  }

  image(src) {
    if (this.mediaBySrc.has(src)) return this.mediaBySrc.get(src);
    let result = null;
    const bytes = this.resolveImage(src);
    const info = bytes && imageInfo(bytes);
    // avif and unknown containers are not something Word shows.
    if (info) {
      const name = `image${this.media.length + 1}.${info.ext}`;
      this.media.push({ name, bytes, type: info.type });
      result = { rid: this.rel('image', `media/${name}`), info };
    }
    this.mediaBySrc.set(src, result);
    return result;
  }
}

// --- runs

// Code has a style of its own, so that the importer can tell it from other text
// in Courier New. A run has one style, hence another for code that is a link.
export const INLINE_CODE = 'InlineCode';

function runProps(run, link) {
  const m = run.marks | 0;
  const a = run.attrs ?? {};
  const style = run.note ? noteStyle(run.note) : (m & MARK_CODE) ? `${INLINE_CODE}${link ? 'Link' : ''}` : link ? 'Hyperlink' : null;
  let x = style ? `<w:rStyle w:val="${style}"/>` : '';
  // Word takes the whole of a CSS list for the name of one font.
  const font = (m & MARK_CODE) ? 'Courier New' : a.font?.split(',')[0].replace(/["']/g, '').trim();
  if (font) x += `<w:rFonts w:ascii="${xmlEscape(font)}" w:hAnsi="${xmlEscape(font)}" w:cs="${xmlEscape(font)}"/>`;
  // Word goes by the second of each for letters of a right-to-left script.
  if (m & MARK_BOLD) x += '<w:b/><w:bCs/>';
  if (m & MARK_ITALIC) x += '<w:i/><w:iCs/>';
  if (m & MARK_STRIKE) x += '<w:strike/>';
  const color = cssColorToHex(a.color);
  if (color) x += `<w:color w:val="${color}"/>`;
  const sz = halfPoints(a.size);
  if (sz) x += `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`;
  if (m & MARK_UNDERLINE) x += '<w:u w:val="single"/>';
  // w:highlight only takes sixteen named colours, shading takes any.
  const fill = cssColorToHex(a.highlight) ?? ((m & MARK_CODE) ? 'F2F2F2' : null);
  if (fill) x += `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>`;
  if (m & MARK_SUB) x += '<w:vertAlign w:val="subscript"/>';
  else if (m & MARK_SUP) x += '<w:vertAlign w:val="superscript"/>';
  if (run.rtl) x += '<w:rtl/>';
  return x;
}

function textRuns(text, rPr, deleted = false) {
  const props = rPr ? `<w:rPr>${rPr}</w:rPr>` : '';
  // Word keeps text that is tracked as deleted in an element of its own.
  const t = deleted ? 'w:delText' : 'w:t';
  let out = '';
  for (const piece of text.split(/(\t|\n|\u2028)/)) {
    if (piece === '') continue;
    if (piece === '\t') out += `<w:r>${props}<w:tab/></w:r>`;
    else if (piece === '\n' || piece === SOFT_BREAK) out += `<w:r>${props}<w:br/></w:r>`;
    else out += `<w:r>${props}<${t} xml:space="preserve">${xmlEscape(piece)}</${t}></w:r>`;
  }
  return out;
}

// --- tracked changes
//
// A suggestion (dom/suggest.js) is written as Word's own track changes, so
// Word shows it in its review pane and can accept or reject it: w:ins and
// w:del around runs, in a paragraph's mark properties for a suggested Enter
// or merge, in the properties of the rows and cells of a table, and in w:rPrChange and
// w:pPrChange with the properties before for a format.
//
// Text that was moved is w:moveFrom and w:moveTo (docx-moves.js).
//
// Word keeps one such change to a run or paragraph, so where several people
// changed the format of the same text, the last of them gets all of it.

// The attributes of one tracked change, or null for a value no editor wrote.
// Word reads w:date as the time on the clock of whoever opens the file,
// whatever its Z says, and only later versions know of the other. Word has no
// name for what belongs together in several places, so the suggestion is named
// for our import, until Word saves the file.
function revision(pkg, value) {
  if (!suggestionValid(value)) return null;
  const [id, author, time] = value.split(':');
  const when = new Date(parseInt(time, 36));
  const date = Number.isNaN(when.getTime()) ? '' : ` w:date="${onTheClock(when.getTime())}" w16du:dateUtc="${utc(when.getTime())}"`;
  return `w:id="${pkg.revisions++}" w:author="${xmlEscape(pkg.authorName(Number(author)))}"${date} tpw:sug="${id}"`;
}

// The attributes of the tracked change for the last of `changes` (see
// textChanges in dom/format-changes.js).
function lastRevision(pkg, changes) {
  return revision(pkg, changes.reduce((a, b) => (b.time > a.time ? b : a)).value);
}

// Counts the places where a change by one person is under the name of another.
function mergedFormats(pkg, changes) {
  if (new Set(changes.map((c) => c.author)).size > 1) pkg.skip('mergedFormats');
}

// The properties of a run, which is in a link or not, and what they were.
function trackedProps(run, link, pkg) {
  const now = runProps(run, link);
  const changes = textChanges(run.marks | 0, run.attrs);
  const was = changes.length ? runProps({ ...formerText(run), rtl: run.rtl }, link) : now;
  if (was === now) return now;
  mergedFormats(pkg, changes);
  return `${now}<w:rPrChange ${lastRevision(pkg, changes)}><w:rPr>${was}</w:rPr></w:rPrChange>`;
}

// `inlines` with text whose link someone suggested changing twice: struck
// with the old link and added with the new one. An address is no property
// of a run in Word.
function linksAsText(inlines, pkg) {
  const out = [];
  let struck = [];
  let added = [];
  let last = null;
  const flush = () => {
    // A comment on some of the words would reach from the ones struck over all
    // of the new ones.
    if (new Set(struck.map((r) => r.attrs.comment)).size > 1) struck = struck.map(({ attrs: { comment, ...attrs }, ...r }) => ({ ...r, attrs }));
    out.push(...struck, ...added);
    struck = [];
    added = [];
  };
  for (const run of inlines) {
    let change = textChanges(run.marks | 0, run.attrs).find((c) => c.key === 'link');
    // Text that came in or would go is there once: with the new link, or with
    // the one it goes back to when it stays.
    if (change && (run.attrs.ins || run.attrs.del)) {
      const { link, 'was-link': record, ...attrs } = run.attrs;
      const kept = attrs.ins ? link : change.was;
      pkg.skip('mergedFormats');
      flush();
      last = change = undefined;
      out.push({ ...run, attrs: { ...attrs, ...(kept && { link: kept }) } });
      continue;
    }
    if (change?.value !== last) flush();
    last = change?.value;
    if (!change) out.push(run);
    else {
      const { link, 'was-link': record, ...attrs } = run.attrs;
      struck.push({ ...run, attrs: { ...attrs, ...(change.was && { link: change.was }), del: change.value } });
      added.push({ ...run, attrs: { ...attrs, ...(link && { link }), ins: change.value } });
    }
  }
  flush();
  return out;
}

// Where the range of a move could end: after each piece of it there is a mark,
// and closeMoves() keeps the last, as CommentWriter does. Not the same mark, for
// a comment can end there too.
const moveEnd = (key) => `\x01${key}\x01`;

// `xml` as text that the suggestion `value` moved from here, or to here, which
// `move` is about.
function movedXml(xml, op, value, move, pkg) {
  const tag = MOVE_TAGS[op];
  let start = '';
  if (!move.id) {
    const [id, ...rest] = revision(pkg, value).replace(/ (?:w16du:|tpw:sug=).*$/, '').split(' ');
    move.id = id;
    start = `<${tag}RangeStart ${id} w:name="${move.name}" ${rest.join(' ')}/>`;
  }
  return `${start}<${tag} ${revision(pkg, value)}>${xml}</${tag}>${moveEnd(`${op} ${value}`)}`;
}

function closeMoves(body, pkg) {
  if (!pkg.moves.size) return body;
  const last = new Map();
  for (const m of body.matchAll(/\x01([^\x01]+)\x01/g)) last.set(m[1], m.index);
  return body.replace(/\x01([^\x01]+)\x01/g, (_, key, at) => (last.get(key) === at ? `<${MOVE_TAGS[key.slice(0, 3)]}RangeEnd ${pkg.moves.get(key).id}/>` : ''));
}

const MOVE_TAGS = { del: 'w:moveFrom', ins: 'w:moveTo' };

function runsXml(run, rPr, pkg) {
  const { del: struck, ins: added } = run.attrs ?? {};
  const [from, to] = [pkg.moves.get(`del ${struck}`), pkg.moves.get(`ins ${added}`)];
  const del = struck && !from ? revision(pkg, struck) : null;
  const ins = added && !to ? revision(pkg, added) : null;
  let xml = run.note ? referenceXml(run.note, rPr, xmlEscape) : textRuns(run.text, rPr, Boolean(del));
  if (del) xml = `<w:del ${del}>${xml}</w:del>`;
  if (ins) xml = `<w:ins ${ins}>${xml}</w:ins>`;
  if (from) xml = movedXml(xml, 'del', struck, from, pkg);
  if (to) xml = movedXml(xml, 'ins', added, to, pkg);
  return pkg.comments.around(commentIds(run.attrs?.comment), xml);
}

// A formula's line (plugins/math-widget.js), which is one thing to add or
// remove, as an image is.
export const FORMULA = /^\$\$[\s\S]*\$\$$/;

// A formula as an equation of Word's, or as its text where Word would not show
// what the editor does. What was suggested about it goes with either.
function formulaXml({ inlines, attrs, sug }, text, pkg) {
  const own = { ...(sug?.ins && { ins: sug.ins }), ...(sug?.del && { del: sug.del }) };
  const all = inlines.map((r) => ({ ...r, attrs: { ...r.attrs, ...own } }));
  const math = latexToOmml(text.slice(2, -2), xmlEscape);
  const [first] = all;
  // Someone is still at work on a formula that is suggested in parts.
  if (!math || all.some((r) => r.attrs.ins !== first.attrs.ins || r.attrs.del !== first.attrs.del)) return inlinesXml(all, directionOf(attrs, text) === 'rtl', pkg);
  const jc = ['center', 'right'].includes(attrs?.align) ? attrs.align : 'left';
  return wholeXml(all, `<m:oMathPara><m:oMathParaPr><m:jc m:val="${jc}"/></m:oMathParaPr>${math}</m:oMathPara>`, pkg);
}

// `xml`, which stands for all of `runs`, with the change and the comments that
// they are part of.
function wholeXml(runs, xml, pkg) {
  for (const op of ['del', 'ins']) {
    const value = runs[0].attrs?.[op];
    const rev = value ? revision(pkg, value) : null;
    if (rev) xml = `<w:${op} ${rev}>${xml}</w:${op}>`;
  }
  return pkg.comments.around(runs.flatMap((r) => commentIds(r.attrs?.comment)), xml);
}

// A page break is a run of Word's, and a horizontal line the border of an empty
// paragraph (see `border` in paraProps), whose empty run says what is suggested.
function breakXml({ inlines, sug }, pkg) {
  const own = { ...(sug?.ins && { ins: sug.ins }), ...(sug?.del && { del: sug.del }) };
  const runs = inlines.map((r) => ({ ...r, attrs: { ...r.attrs, ...own } }));
  if (breakIn(inlines.map((r) => r.text).join('')) === 'page-break') return wholeXml(runs, '<w:r><w:br w:type="page"/></w:r>', pkg);
  const marked = wholeXml(runs, '<w:r/>', pkg);
  return marked === '<w:r/>' ? '' : marked;
}

// A table of contents as the field that Word updates it by, with what it lists
// now: an array of paragraphs. The page numbers come when Word updates it,
// since nothing here knows them. \u takes in paragraphs that have a level
// without being headings.
function contentsXml(b, pkg) {
  pkg.usesContents = true;
  const { ins, del } = b.sug ?? {};
  const own = { ...(ins && { ins }), ...(del && { del }) };
  const tracked = (xml) => wholeXml([{ attrs: own }], xml, pkg);
  const field = (type) => tracked(`<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`);
  const instr = del ? 'w:delInstrText' : 'w:instrText';
  const code = ` TOC \\o "1-${contentsLevels(blockText(b))}" \\h \\z \\u `;
  const words = (text, link) => directedRuns([{ text, marks: 0, attrs: own }], directionOf(null, text) === 'rtl')
    .map((run) => runsXml(run, runProps(run, link), pkg)).join('');
  const entries = pkg.places.entries(b);
  const lines = entries.length
    ? entries.map(({ level, text, id }) => [level, text, `<w:hyperlink w:anchor="${id}" w:history="1">${words(text, true)}</w:hyperlink>`])
    : [[1, '', words(t('toc.empty'), false)]];
  return lines.map(([level, text, xml], i) => paraXml({ style: `TOC${level}`, attrs: null, text }, [
    i === 0 ? `${field('begin')}${tracked(`<w:r><${instr} xml:space="preserve">${code}</${instr}></w:r>`)}${field('separate')}` : '',
    xml,
    i === lines.length - 1 ? field('end') : '',
  ].join('')));
}

// The tracked change `tag` for the suggestion `value`, or ''.
function change(pkg, tag, value) {
  const rev = value ? revision(pkg, value) : null;
  return rev ? `<w:${tag} ${rev}/>` : '';
}

// The paragraph in `xml` with `mark` in the properties of its paragraph
// mark, which come last in w:pPr.
function withParaMark(xml, mark) {
  // From a function, as a dollar sign in a name would mean something.
  if (xml.startsWith('<w:p><w:pPr>')) return xml.replace('</w:pPr>', () => `<w:rPr>${mark}</w:rPr></w:pPr>`);
  return xml.replace('<w:p>', () => `<w:p><w:pPr><w:rPr>${mark}</w:rPr></w:pPr>`);
}

// The paragraph in `xml` with the properties it had before the tracked
// change `rev`. Word wants them last of all in w:pPr.
function withParaChange(xml, was, rev) {
  const change = `<w:pPrChange ${rev}><w:pPr>${was}</w:pPr></w:pPrChange>`;
  if (xml.startsWith('<w:p><w:pPr>')) return xml.replace('</w:pPr>', () => `${change}</w:pPr>`);
  return xml.replace('<w:p>', () => `<w:p><w:pPr>${change}</w:pPr>`);
}

// The paragraph in `xml` with the section `sect` ending at it. That comes
// after all in w:pPr but a tracked change.
function withSection(xml, sect) {
  if (!xml.startsWith('<w:p><w:pPr>')) return xml.replace('<w:p>', () => `<w:p><w:pPr>${sect}</w:pPr>`);
  const end = xml.indexOf('</w:pPr>');
  const change = xml.indexOf('<w:pPrChange ');
  const at = change >= 0 && change < end ? change : end;
  return xml.slice(0, at) + sect + xml.slice(at);
}

// The paragraph in `xml` with its runs inside `tag`.
function withRunsIn(xml, tag, rev) {
  const at = xml.startsWith('<w:p><w:pPr>') ? xml.indexOf('</w:pPr>') + 8 : 5;
  return `${xml.slice(0, at)}<${tag} ${rev}>${xml.slice(at, -6)}</${tag}></w:p>`;
}

// `rtl` is the direction of the paragraph.
function inlinesXml(blockInlines, rtl, pkg) {
  const inlines = linksAsText(directedRuns(blockInlines, rtl), pkg);
  let out = '';
  let i = 0;
  while (i < inlines.length) {
    const href = pkg.hrefOf(inlines[i].attrs?.link);
    if (!href) {
      out += runsXml(inlines[i], trackedProps(inlines[i], false, pkg), pkg);
      i++;
      continue;
    }
    let inner = '';
    while (i < inlines.length && pkg.hrefOf(inlines[i].attrs?.link) === href) {
      const run = inlines[i++];
      inner += runsXml(run, trackedProps(run, true, pkg), pkg);
    }
    const to = href.startsWith('#') ? `w:anchor="${href.slice(1)}"` : `r:id="${pkg.link(href)}"`;
    out += `<w:hyperlink ${to} w:history="1">${inner}</w:hyperlink>`;
  }
  return out;
}

// --- blocks

const indentOf = (b) => {
  const n = Number(b.attrs?.indent ?? 0);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_INDENT) : 0;
};

const JC = { left: 'left', center: 'center', right: 'right', justify: 'both' };

// Line and paragraph spacing: a line is 240 units, a point 20.
function spacingXml(attrs) {
  const value = (key) => (attrs?.[key] !== undefined && blockAttrValid(key, attrs[key]) ? Number(attrs[key]) : null);
  const before = value('spacebefore');
  const after = value('spaceafter');
  const line = value('lineheight');
  let x = '';
  if (before !== null) x += ` w:before="${before * 20}"`;
  if (after !== null) x += ` w:after="${after * 20}"`;
  if (line !== null) x += ` w:line="${Math.round(line * 240)}" w:lineRule="auto"`;
  return x && `<w:spacing${x}/>`;
}

// `text` decides the direction of a block that names none.
function paraProps({ style, num, indent, attrs, text, border }) {
  const rtl = directionOf(attrs, text) === 'rtl';
  let align = attrs?.align;
  // In a right-to-left paragraph Word reads left as the start of the line.
  if (rtl) align = { left: 'right', right: 'left' }[align] ?? align;
  let ppr = '';
  if (style) ppr += `<w:pStyle w:val="${style}"/>`;
  if (num) ppr += `<w:numPr><w:ilvl w:val="${num.level}"/><w:numId w:val="${num.id}"/></w:numPr>`;
  if (border) ppr += `<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="${border}" w:color="auto"/></w:pBdr>`;
  if (rtl) ppr += '<w:bidi/>';
  ppr += spacingXml(attrs);
  if (indent) ppr += `<w:ind w:left="${indent * INDENT_TWIPS}"/>`;
  if (align && JC[align] && align !== 'left') ppr += `<w:jc w:val="${JC[align]}"/>`;
  return ppr;
}

function paraXml(look, content) {
  const ppr = paraProps(look);
  return `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${content}</w:p>`;
}

// What the paragraph for `b` looks like, `numId` being the list of a
// numbered one.
function paraLook(b, numId, pkg) {
  const level = indentOf(b);
  if (b.image) return { attrs: b.attrs, indent: level };
  const text = blockText(b);
  if (isListKind(b.kind)) return { style: 'ListParagraph', num: { id: b.kind === ORDERED ? numId : pkg.lists + 1, level }, attrs: b.attrs, text };
  if (b.kind === CODE) return { style: pkg.codeStyle(b.attrs?.lang), indent: 0, attrs: { dir: 'ltr', ...b.attrs }, text };
  const style = isHeadingKind(b.kind) ? `Heading${b.kind}` : b.kind === QUOTE ? 'Quote' : pkg.textStyle;
  return { style, indent: level, attrs: b.attrs, text };
}

// The box in front of a checklist item, which is text in Word.
const boxOf = (b) => (b.kind !== TASK || b.image ? '' : b.attrs?.checked === 'true' ? '\u2611 ' : '\u2610 ');

function boxXml(b, former, changes, pkg) {
  const rtl = directionOf(b.attrs, blockText(b)) === 'rtl' ? '<w:rtl/>' : '';
  const runs = (box, deleted) => box && textRuns(box, `<w:rFonts w:ascii="Segoe UI Symbol" w:hAnsi="Segoe UI Symbol" w:cs="Segoe UI Symbol"/>${rtl}`, deleted);
  const [now, was] = [boxOf(b), boxOf(former)];
  if (now === was) {
    // A box goes or comes with its line, which in Word would leave it behind.
    const { ins, split, del, join } = b.sug ?? {};
    let xml = runs(now, Boolean(del ?? join));
    for (const [op, value] of [['del', del ?? join], ['ins', ins ?? split]]) {
      const rev = xml && value ? revision(pkg, value) : null;
      if (rev) xml = `<w:${op} ${rev}>${xml}</w:${op}>`;
    }
    return xml;
  }
  return (was && `<w:del ${lastRevision(pkg, changes)}>${runs(was, true)}</w:del>`)
    + (now && `<w:ins ${lastRevision(pkg, changes)}>${runs(now, false)}</w:ins>`);
}

function drawingXml(pkg, image, maxPx) {
  const src = safeImageUrl(image.src);
  const found = src && pkg.image(src);
  if (!found) return null;
  const { info } = found;
  let w = info.w || 0;
  let h = info.h || 0;
  const want = typeof image.width === 'number' && image.width >= 1 ? image.width : 0;
  if (want) {
    if (w && h) h = Math.round((h * want) / w);
    else h = Math.round(want * 0.75);
    w = want;
  } else if (!w || !h) {
    w = 320;
    h = 240;
  }
  if (w > maxPx) {
    h = Math.round((h * maxPx) / w);
    w = maxPx;
  }
  const cx = Math.max(1, Math.round(w)) * PX_TO_EMU;
  const cy = Math.max(1, Math.round(h)) * PX_TO_EMU;
  const id = ++pkg.drawingId;
  const alt = xmlEscape(safeAlt(image.alt));
  const href = pkg.hrefOf(image.link);
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/>`
    + `<wp:docPr id="${id}" name="Picture ${id}" descr="${alt}">${href ? `<a:hlinkClick r:id="${pkg.link(href)}"/>` : ''}</wp:docPr>`
    + '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'
    + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>'
    + `<pic:nvPicPr><pic:cNvPr id="${id}" name="${xmlEscape(`image${id}`)}" descr="${alt}"/><pic:cNvPicPr/></pic:nvPicPr>`
    + `<pic:blipFill><a:blip r:embed="${found.rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
    + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>`
    + '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
}

// The image of `b` as it was before someone suggested another size, text or
// link for it, as { image, value }, or null. `value` is the last such change.
function formerImage({ image, sug }) {
  const image0 = { ...image };
  const values = [];
  if (sug?.['was-image'] && blockAttrValid('was-image', sug['was-image'])) {
    const [value, was] = splitWas(sug['was-image']);
    const colon = was.indexOf(':');
    image0.width = Number(was.slice(0, colon)) || null;
    image0.alt = was.slice(colon + 1);
    values.push(value);
  }
  if (image.wasLink) {
    const [value, was] = splitWas(image.wasLink);
    image0.link = was;
    values.push(value);
  }
  const time = (value) => parseInt(value.split(':')[2], 36);
  return values.length ? { image: image0, value: values.reduce((a, b) => (time(b) > time(a) ? b : a)), by: new Set(values.map((v) => v.split(':')[1])).size } : null;
}

// The image of `b`. A new look for one is no tracked change in Word, but a
// picture struck and another put in is.
function imageXml(b, pkg, maxPx) {
  const drawing = drawingXml(pkg, b.image, maxPx);
  if (!drawing) return textRuns(b.image.alt ? `[image: ${safeAlt(b.image.alt)}]` : '[image]', '<w:i/>');
  const former = formerImage(b);
  if (!former) return drawing;
  // Within a picture that is itself suggested Word has no place for another.
  if (b.sug?.ins || b.sug?.del) {
    pkg.skip('pictureChanges');
    return drawing;
  }
  if (former.by > 1) pkg.skip('mergedFormats');
  return `<w:del ${revision(pkg, former.value)}>${drawingXml(pkg, former.image, maxPx)}</w:del><w:ins ${revision(pkg, former.value)}>${drawing}</w:ins>`;
}

// The blocks of a cell with what is suggested about the whole of it said of
// each block and run as well. To Word a tracked row says nothing of what is in
// its cells, and would leave that standing.
function contentWith(blocks, { ins, del }) {
  if (!ins && !del) return blocks;
  const whole = { ...(ins && { ins }), ...(del && { del }) };
  const all = blocks.length ? blocks : [{ kind: PARAGRAPH, inlines: [] }];
  return all.map((b) => ({ ...b, sug: { ...whole, ...b.sug }, inlines: b.inlines.map((r) => ({ ...r, attrs: { ...whole, ...r.attrs } })) }));
}

function tableXml(table, pkg, availTwips) {
  const rows = table.rows;
  const cols = Math.max(1, ...rows.map((r) => r.length));
  let widths = typeof table.colwidths === 'string' ? table.colwidths.split(',').map((w) => Number(w) * PX_TO_TWIPS) : [];
  if (widths.length !== cols || widths.some((w) => !(w > 0))) widths = Array(cols).fill(Math.floor(availTwips / cols));
  const sum = widths.reduce((a, b) => a + b, 0);
  // A table wider than the text area would run off the page.
  if (sum > availTwips) widths = widths.map((w) => Math.max(200, Math.floor((w * availTwips) / sum)));
  const total = widths.reduce((a, b) => a + b, 0);

  // owner[r][c] = [originRow, originCol] of the cell covering the slot.
  const owner = rows.map(() => Array(cols).fill(null));
  rows.forEach((row, r) => row.forEach((cell, c) => {
    if (cell.covered || owner[r][c]) return;
    const cs = Math.max(1, Number(cell.attrs?.colspan ?? 1) | 0);
    const rs = Math.max(1, Number(cell.attrs?.rowspan ?? 1) | 0);
    for (let dr = 0; dr < rs && r + dr < rows.length; dr++) {
      for (let dc = 0; dc < cs && c + dc < cols; dc++) owner[r + dr][c + dc] = [r, c];
    }
  }));

  const spanOf = (r, c) => {
    let n = 1;
    while (c + n < cols && owner[r][c + n] && owner[r][c + n][0] === r && owner[r][c + n][1] === c) n++;
    return n;
  };
  const widthOf = (c, n) => widths.slice(c, c + n).reduce((a, b) => a + b, 0);

  // Word shows a header row by the table's style and repeats it on each page
  // by the row's own property, and tracks the two apart.
  const [header] = blockChanges({ kind: TABLE, attrs: { ...(table.headerrow && { headerrow: 'true' }), ...table.sug } });
  const formerly = (tag, xml) => (header ? `<w:${tag}Change ${revision(pkg, header.value)}><w:${tag}>${xml}</w:${tag}></w:${tag}Change>` : '');
  const tblPr = (head) => `<w:tblStyle w:val="${head ? 'HeaderGrid' : 'TableGrid'}"/>${table.dir === 'rtl' ? '<w:bidiVisual/>' : ''}<w:tblW w:w="${total}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblLook w:val="${head ? '0620' : '0600'}" w:firstRow="${head ? 1 : 0}" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/>`;
  let out = `<w:tbl><w:tblPr>${tblPr(table.headerrow)}${formerly('tblPr', tblPr(header?.was))}</w:tblPr>`;
  out += `<w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>`;
  // A table someone suggested adding or removing is tracked row by row, and a
  // column cell by cell.
  for (let r = 0; r < rows.length; r++) {
    const props = r === 0 && table.headerrow ? ['<w:tblHeader/>'] : [];
    for (const op of ['ins', 'del']) {
      const value = table.sug?.[op] ?? table.rowSug?.[r]?.[op];
      if (value) props.push(change(pkg, op, value));
      if (table.sug?.[op] && table.rowSug?.[r]?.[op]) pkg.skip('mergedCells');
    }
    if (r === 0 && header) props.push(formerly('trPr', header?.was ? '<w:tblHeader/>' : ''));
    out += props.length ? `<w:tr><w:trPr>${props.join('')}</w:trPr>` : '<w:tr>';
    for (let c = 0; c < cols; c++) {
      const o = owner[r][c];
      if (!o) {
        out += `<w:tc><w:tcPr><w:tcW w:w="${widths[c]}" w:type="dxa"/></w:tcPr><w:p/></w:tc>`;
        continue;
      }
      const [or, oc] = o;
      if (oc !== c) continue; // inside a gridSpan
      const origin = rows[or][oc];
      const span = spanOf(or, oc);
      const rs = Math.max(1, Number(origin.attrs?.rowspan ?? 1) | 0);
      let tcPr = `<w:tcW w:w="${widthOf(c, span)}" w:type="dxa"/>`;
      if (span > 1) tcPr += `<w:gridSpan w:val="${span}"/>`;
      // Word lets a cell be added or deleted, not both. A column that would go
      // whoever wins is better struck than kept.
      const { ins, del } = origin.sug ?? {};
      if (ins && del && r === 0) pkg.skip('mergedCells');
      const tracked = del ? change(pkg, 'cellDel', del) : ins ? change(pkg, 'cellIns', ins) : '';
      if (or !== r) {
        out += `<w:tc><w:tcPr>${tcPr}<w:vMerge/>${tracked}</w:tcPr><w:p/></w:tc>`;
        continue;
      }
      if (rs > 1) tcPr += '<w:vMerge w:val="restart"/>';
      const whole = {};
      for (const op of ['ins', 'del']) whole[op] = table.sug?.[op] ?? table.rowSug?.[r]?.[op] ?? (op === 'ins' && del ? null : origin.sug?.[op]);
      let body = blocksXml(contentWith(origin.blocks, whole), pkg, Math.max(300, widthOf(c, span) - 216));
      // A cell has to end in a paragraph.
      if (!body || body.endsWith('</w:tbl>')) body += '<w:p/>';
      out += `<w:tc><w:tcPr>${tcPr}${tracked}</w:tcPr>${body}</w:tc>`;
    }
    out += '</w:tr>';
  }
  return `${out}</w:tbl>`;
}

// Gives each numbered paragraph the w:num that makes Word show `number`.
// A w:num counts on per level and starts the deeper ones over, so a number it
// would not reach on its own takes a new one.
function orderedNumbering(pkg) {
  let id = null;
  let starts = [];
  let shown = [];
  let used = new Set();
  return {
    end() {
      id = null;
    },
    // Goes on from an item that is in the list `other`.
    follow(other, level, number) {
      if (id !== other) {
        id = other;
        starts = pkg.orderedStarts[id - 2 - pkg.lists];
        shown = [];
        used = new Set();
      }
      shown.length = level + 1;
      shown[level] = number;
      used.add(level);
    },
    idFor(level, number) {
      // A level this w:num has not numbered yet can still be told its start.
      if (id !== null && !used.has(level)) starts[level] ??= number;
      if (id === null || (shown[level] === undefined ? starts[level] ?? 1 : shown[level] + 1) !== number) {
        // The levels above go on from where they are.
        starts = shown.slice(0, id === null ? 0 : level).map((n) => (n === undefined ? undefined : n + 1));
        starts[level] = number;
        shown = [];
        used = new Set();
        id = pkg.lists + 2 + pkg.orderedStarts.length;
        pkg.orderedStarts.push(starts);
      }
      shown.length = level + 1;
      shown[level] = number;
      used.add(level);
      return id;
    },
  };
}

// The sections of `blocks` as [the block one starts at, its number], or none
// where the document did not come with any. The first starts with the text,
// whatever is left of it.
function sectionStarts(blocks, page) {
  if (!page) return [];
  const known = (n) => n > 0 && n < page.sections.length;
  const later = blocks.flatMap(({ section }, i) => (i > 0 && known(section) ? [[i, section]] : []));
  return [[0, known(blocks[0]?.section) ? blocks[0].section : 0], ...later];
}

// Whether `op` is suggested about the whole of the table `b`, at once or row
// by row.
const wholeTable = ({ table }, op) => Boolean(table && (table.sug?.[op] || (table.rows.length && table.rows.every((_, r) => table.rowSug?.[r]?.[op]))));

const isStruck = (b) => !b.image && b.inlines.every((r) => r.attrs?.del);

// For each of `blocks` the suggestions { ins, del } on the mark of its
// paragraph. Word tracks a break on the mark before it. A block that came in,
// or would go, whole has that on its own mark, or where the break below it is
// suggested too, on the one above. A table that does so has no mark: the break
// below it is on the paragraph above. An empty line below a table that stays has
// nothing to merge into and goes with its own. A struck picture whose line would
// join the one above takes that break with it, not a second one.
function breakMarks(blocks) {
  const marks = blocks.map(() => ({}));
  for (const [op, broke] of [['ins', 'split'], ['del', 'join']]) {
    const put = (i, value) => {
      while (blocks[i]?.table && wholeTable(blocks[i], op)) i--;
      if (!blocks[i] || blocks[i].table || marks[i][op]) return false;
      marks[i][op] = value;
      return true;
    };
    for (let i = blocks.length - 1; i >= 0; i--) {
      const { table, sug } = blocks[i];
      if (table) continue;
      const oneBreak = op === 'del' && sug?.[broke];
      if (sug?.[op] && !oneBreak && !put(i, sug[op])) put(i - 1, sug[op]);
      if (sug?.[broke] && !put(i - 1, sug[broke]) && op === 'del' && blocks[i - 1]?.table && isStruck(blocks[i])) put(i, sug[broke]);
    }
  }
  return marks;
}

const pageRel = (pkg) => (kind, part) => pkg.rel(kind, `${kind}${part + 1}.xml`);

function blocksXml(blocks, pkg, availTwips, sections = []) {
  // Joined at the end: cutting the last block out of one long string to change
  // it copies the whole of it.
  const done = [];
  const starts = new Map(sections);
  let section = 0;
  let border = 0;
  const ordered = orderedNumbering(pkg);
  const numbers = numberBlocks(blocks);
  const marks = breakMarks(blocks);
  const changesOf = blocks.map((b) => blockChanges({ kind: b.kind, attrs: { ...b.attrs, ...b.sug } }));
  const former = blocks.map((b, i) => (changesOf[i].length ? formerBlock(b, changesOf[i]) : b));
  // The lists as they were number their items on their own, so that a
  // rejected change puts an item back in the list it was in.
  const wasNumbers = changesOf.some((c) => c.length) ? numberBlocks(former) : null;
  const wasOrdered = orderedNumbering(pkg);
  // `xml` of the last block before another section, with the end of its own.
  const ended = (i, xml) => (starts.has(i + 1) ? withSection(xml, pkg.page.xml(section, pageRel(pkg))) : xml);
  for (const [i, b] of blocks.entries()) {
    if (starts.has(i)) {
      section = starts.get(i);
      availTwips = pkg.page.width(section) ?? TEXT_TWIPS;
    }
    let out = '';
    const text = b.inlines?.map((r) => r.text).join('') ?? '';
    if (!b.table && breakOf(b) === 'toc') {
      border = 0;
      ordered.end();
      wasOrdered.end();
      const mark = ['ins', 'del'].map((op) => change(pkg, op, marks[i][op])).join('');
      const paras = contentsXml(b, pkg);
      paras[0] = pkg.places.mark(b, paras[0], () => pkg.revisions++);
      const xml = paras.map((p) => (mark ? withParaMark(p, mark) : p));
      xml.push(ended(i, xml.pop()));
      // Word wants a paragraph behind it.
      const next = blocks[i + 1];
      done.push(next && !next.table && !starts.has(i + 1) ? tocControl(xml.join('')) : xml.join(''));
      continue;
    }
    const changes = changesOf[i];
    const ofList = isListKind(b.kind) && !b.image;
    const numId = ofList && b.kind === ORDERED ? ordered.idFor(indentOf(b), numbers[i]) : null;
    const look = b.table ? null : paraLook(b, numId, pkg);
    const isBreak = !b.table && breakOf(b);
    // Word draws one line for paragraphs in a row with the same border.
    border = isBreak === 'line' ? (border === 1 ? 2 : 1) : 0;
    if (border) look.border = border;
    if (b.image) {
      out += paraXml(look, pkg.comments.around(commentIds(b.image.comment), imageXml(b, pkg, Math.floor(availTwips / PX_TO_TWIPS))));
    } else if (b.kind === TABLE && b.table) {
      if (b.table.rows.length && b.table.rows[0].length) {
        out += tableXml(b.table, pkg, availTwips);
        // Two tables in a row would merge into one without a paragraph between,
        // and Word wants one to end the document or the cell. Its style is how
        // the importer tells it from an empty line someone left there.
        // A section ends in a paragraph as well.
        if (i === blocks.length - 1 || blocks[i + 1].table || starts.has(i + 1)) out += ended(i, paraXml({ style: AFTER_TABLE }, ''));
      }
    } else if (isBreak) {
      out += paraXml(look, breakXml(b, pkg));
    } else {
      out += paraXml(look, boxXml(b, former[i], changes, pkg) + (b.kind === PARAGRAPH && FORMULA.test(text) ? formulaXml(b, text, pkg) : inlinesXml(b.inlines, directionOf(look.attrs, text) === 'rtl', pkg)));
    }
    if (!ofList) ordered.end();
    let wasId = numId;
    if (wasNumbers) {
      const was = former[i];
      if (!isListKind(was.kind) || was.image) wasOrdered.end();
      else if (was.kind === ORDERED && was !== b) wasId = wasOrdered.idFor(indentOf(was), wasNumbers[i]);
      else if (numId !== null) wasOrdered.follow(numId, indentOf(was), wasNumbers[i]);
    }
    if (b.table) {
      done.push(out);
      continue;
    }
    const { ins, del } = b.sug ?? {};
    let para = pkg.places.mark(b, out, () => pkg.revisions++);
    if (b.image) {
      for (const [op, value] of [['del', del], ['ins', ins]]) {
        const rev = value ? revision(pkg, value) : null;
        if (rev) para = withRunsIn(para, `w:${op}`, rev);
      }
    }
    // The break after a paragraph that was moved goes with it. The last one of
    // a cell or the document has nothing below it for the range to end in.
    const moved = ['del', 'ins'].filter((op) => i < blocks.length - 1 && marks[i][op] && pkg.moves.get(`${op} ${marks[i][op]}`)?.blocks.has(b));
    const mark = ['ins', 'del'].map((op) => (moved.includes(op) ? '' : change(pkg, op, marks[i][op]))).join('')
      + moved.map((op) => change(pkg, MOVE_TAGS[op].slice(2), marks[i][op])).join('');
    if (mark) para = withParaMark(para, mark);
    if (changes.length) {
      const was = paraProps({ ...paraLook(former[i], wasId, pkg), border });
      const boxed = boxOf(b) !== boxOf(former[i]);
      if (boxed || was !== paraProps(look)) mergedFormats(pkg, changes);
      if (was !== paraProps(look)) para = withParaChange(para, was, lastRevision(pkg, changes));
    }
    done.push(ended(i, para) + moved.map((op) => moveEnd(`${op} ${marks[i][op]}`)).join(''));
  }
  return done.join('');
}

// --- parts

// The lists of the headers have the first numbers, which the text of those has.
function numberingXml({ orderedStarts, lists, page }) {
  const BULLETS = ['\u2022', '\u25e6', '\u25aa'];
  const levels = (kind) => {
    let x = '';
    for (let i = 0; i < 9; i++) {
      const left = (i + 1) * INDENT_TWIPS;
      const body = kind === 'bullet'
        ? `<w:numFmt w:val="bullet"/><w:lvlText w:val="${BULLETS[i % 3]}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${left}" w:hanging="360"/></w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial" w:hint="default"/></w:rPr>`
        : `<w:numFmt w:val="${LIST_FORMATS[i % LIST_FORMATS.length]}"/><w:lvlText w:val="%${i + 1}."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${left}" w:hanging="360"/></w:pPr>`;
      x += `<w:lvl w:ilvl="${i}"><w:start w:val="1"/>${body}</w:lvl>`;
    }
    return x;
  };
  let x = `${XML_DECL}<w:numbering ${NS}>`;
  x += `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${levels('bullet')}</w:abstractNum>`;
  x += `<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${levels('number')}</w:abstractNum>`;
  x += `${page?.lists?.defs ?? ''}${page?.lists?.nums ?? ''}<w:num w:numId="${lists + 1}"><w:abstractNumId w:val="0"/></w:num>`;
  // Each separate numbered list starts over, which needs its own w:num.
  for (let n = 0; n < orderedStarts.length; n++) {
    let over = '';
    for (let i = 0; i < 9; i++) over += `<w:lvlOverride w:ilvl="${i}"><w:startOverride w:val="${orderedStarts[n][i] ?? 1}"/></w:lvlOverride>`;
    x += `<w:num w:numId="${lists + 2 + n}"><w:abstractNumId w:val="1"/>${over}</w:num>`;
  }
  return `${x}</w:numbering>`;
}

// With a `page`, the document's defaults are those its headers and footers were
// written for, and Normal has ours, so the text looks the same.
function stylesXml(codeLangs, page = null, contents = false, notes = false) {
  const para = (id, name, ppr, rpr, extra = '') => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${id === 'Normal' ? '' : '<w:basedOn w:val="Normal"/><w:next w:val="Normal"/>'}${extra}<w:qFormat/>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${rpr ? `<w:rPr>${rpr}</w:rPr>` : ''}</w:style>`;
  const SIZES = [40, 32, 28, 24, 22, 22];
  let x = `${XML_DECL}<w:styles ${NS}>`;
  const ourRun = '<w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>';
  const ourPara = (before) => `<w:pPr><w:spacing ${before}w:after="120" w:line="276" w:lineRule="auto"/></w:pPr>`;
  x += page?.defaults || `<w:docDefaults><w:rPrDefault>${ourRun}</w:rPrDefault><w:pPrDefault>${ourPara('')}</w:pPrDefault></w:docDefaults>`;
  x += `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/>${page?.defaults ? ourPara('w:before="0" ') + ourRun : ''}</w:style>`;
  x += '<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style>';
  x += '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>';
  x += para('Title', 'Title', '<w:spacing w:after="240"/>', '<w:b/><w:bCs/><w:sz w:val="56"/><w:szCs w:val="56"/>');
  for (let n = 1; n <= 6; n++) {
    const sz = SIZES[n - 1];
    x += para(`Heading${n}`, `heading ${n}`, `<w:keepNext/><w:keepLines/><w:spacing w:before="${n < 3 ? 240 : 160}" w:after="80"/><w:outlineLvl w:val="${n - 1}"/>`, `<w:b/><w:bCs/><w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`);
  }
  x += para('Quote', 'Quote', '<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="BFBFBF"/></w:pBdr><w:ind w:left="720" w:right="720"/>', '<w:i/><w:iCs/><w:color w:val="404040"/>');
  x += para('Code', 'Code', '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/>', '<w:rFonts w:ascii="Courier New" w:hAnsi="Courier New" w:cs="Courier New"/><w:sz w:val="20"/><w:szCs w:val="20"/>');
  codeLangs.forEach((lang, i) => {
    x += `<w:style w:type="paragraph" w:customStyle="1" w:styleId="Code${i + 1}"><w:name w:val="Code (${xmlEscape(lang)})"/><w:basedOn w:val="Code"/><w:qFormat/></w:style>`;
  });
  x += para(AFTER_TABLE, 'After Table', '', '');
  for (let n = 1; contents && n <= 6; n++) x += para(`TOC${n}`, `toc ${n}`, `<w:spacing w:after="60"/>${n > 1 ? `<w:ind w:left="${(n - 1) * 220}"/>` : ''}`, '', '<w:uiPriority w:val="39"/>');
  x += para('ListParagraph', 'List Paragraph', '<w:spacing w:after="40"/><w:ind w:left="720"/>', '');
  x += '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:basedOn w:val="DefaultParagraphFont"/><w:uiPriority w:val="99"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>';
  x += `<w:style w:type="character" w:customStyle="1" w:styleId="${INLINE_CODE}"><w:name w:val="Inline Code"/><w:basedOn w:val="DefaultParagraphFont"/><w:qFormat/></w:style>`;
  x += `<w:style w:type="character" w:customStyle="1" w:styleId="${INLINE_CODE}Link"><w:name w:val="Inline Code Link"/><w:basedOn w:val="Hyperlink"/></w:style>`;
  x += COMMENT_STYLES;
  if (notes) x += NOTE_STYLES;
  const border = (side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`;
  x += `<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:uiPriority w:val="39"/><w:tblPr><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('')}</w:tblBorders></w:tblPr></w:style>`;
  // The bold and the shade of a header row are its look, so they are in a style
  // and not on its text.
  x += '<w:style w:type="table" w:customStyle="1" w:styleId="HeaderGrid"><w:name w:val="Grid With Header"/><w:basedOn w:val="TableGrid"/><w:uiPriority w:val="39"/><w:tblStylePr w:type="firstRow"><w:rPr><w:b/><w:bCs/></w:rPr><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="F1F3F4"/></w:tcPr></w:tblStylePr></w:style>';
  return `${x}${page?.styles ?? ''}</w:styles>`;
}

// The ids and names of the styles above in lower case, for the import to keep
// those of a header apart from them.
export const ownStyleNames = () => new Set([...stylesXml([], null, false, true).matchAll(/(?:w:styleId|<w:name w:val)="([^"]*)"/g)].map((m) => m[1].toLowerCase()));

function documentXml(body, section) {
  const sect = section ?? '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>';
  return `${XML_DECL}<w:document ${NS} ${CHANGE_NS}><w:body>${body}${sect}</w:body></w:document>`;
}

const REL_TYPES = {
  hyperlink: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
  image: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
  styles: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles',
  numbering: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering',
  settings: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings',
  ...PAGE_RELS,
  ...NOTE_RELS,
  ...Object.fromEntries(COMMENT_PARTS),
};

const RELATIONSHIPS = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
const relXml = ({ id, type, target, external }) => `<Relationship Id="${id}" Type="${REL_TYPES[type]}" Target="${xmlEscape(target)}"${external ? ' TargetMode="External"' : ''}/>`;

function documentRels(pkg) {
  let x = `${XML_DECL}${RELATIONSHIPS}`;
  x += `<Relationship Id="rId1" Type="${REL_TYPES.styles}" Target="styles.xml"/>`;
  x += `<Relationship Id="rId2" Type="${REL_TYPES.numbering}" Target="numbering.xml"/>`;
  x += `<Relationship Id="rId3" Type="${REL_TYPES.settings}" Target="settings.xml"/>`;
  return `${x}${pkg.rels.map(relXml).join('')}</Relationships>`;
}

const WORDML = 'application/vnd.openxmlformats-officedocument.wordprocessingml';

// The headers and footers that sections refer to, what those have in other
// parts and the theme, as entries of the archive.
function pageEntries({ page }) {
  if (!page) return [];
  const pictures = new Set();
  const carried = new Set();
  const entries = [];
  // `up` is the way from the folder of the part to that of the document.
  const add = (name, type, xml, rels, up = '') => {
    entries.push({ name: `word/${name}`, data: XML_DECL + xml, type });
    if (!rels.length) return;
    const own = rels.map(([id, kind, to]) => {
      if (kind === 'hyperlink') return { id, type: kind, target: to, external: true };
      if (CARRIED[kind]) {
        carried.add(page.carried[to]);
        return { id, type: kind, target: up + page.carried[to].name };
      }
      pictures.add(to);
      return { id, type: kind, target: `${up}media/page${to + 1}.${page.media[to].ext}` };
    });
    const data = `${XML_DECL}${RELATIONSHIPS}${own.map(relXml).join('')}</Relationships>`;
    entries.push({ name: `word/${name.replace(/[^/]*$/, (last) => `_rels/${last}.rels`)}`, data });
  };
  for (const at of page.ids.keys()) {
    const { kind, xml, rels } = page.parts[at];
    add(`${kind}${at + 1}.xml`, `${WORDML}.${kind}+xml`, xml, rels);
  }
  // Grows as the parts name others.
  for (const part of carried) {
    if (part.bytes) entries.push({ name: `word/${part.name}`, data: part.bytes, type: PACKAGES[part.name.split('.').pop()] });
    else add(part.name, part.contentType, part.xml, part.rels, '../');
  }
  if (page.theme) entries.push({ name: 'word/theme/theme1.xml', data: XML_DECL + page.theme, type: 'application/vnd.openxmlformats-officedocument.theme+xml' });
  for (const n of pictures) entries.push({ name: `word/media/page${n + 1}.${page.media[n].ext}`, data: page.media[n].bytes });
  return entries;
}

function contentTypes(pkg, commentParts, pageParts) {
  const exts = new Map();
  for (const m of pkg.media) exts.set(m.name.split('.').pop(), m.type);
  for (const m of pkg.page?.media ?? []) exts.set(m.ext, m.type);
  let x = `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`;
  x += '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>';
  for (const [ext, type] of exts) x += `<Default Extension="${ext}" ContentType="${type}"/>`;
  const W = WORDML;
  x += `<Override PartName="/word/document.xml" ContentType="${W}.document.main+xml"/>`;
  x += `<Override PartName="/word/styles.xml" ContentType="${W}.styles+xml"/>`;
  x += `<Override PartName="/word/numbering.xml" ContentType="${W}.numbering+xml"/>`;
  x += `<Override PartName="/word/settings.xml" ContentType="${W}.settings+xml"/>`;
  for (const [name] of commentParts) x += `<Override PartName="/word/${name}.xml" ContentType="${W}.${name}+xml"/>`;
  for (const { name, type } of pageParts) {
    if (type) x += `<Override PartName="/${name}" ContentType="${type}"/>`;
  }
  x += '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>';
  return `${x}</Types>`;
}

// opts: title; page, the `page` attribute of the document (docx-page.js), whose
// sections start at the blocks that have a `section`; setup, what `withSetup`
// (docx-setup.js) puts over that;
// resolveImage(src) => Uint8Array | null (data URLs by default);
// onLost(what), told of each suggestion the file cannot say in full, by its `docx.` phrase;
// comments(id) => the thread of that id (dom/comments-core.js), or null, for
// runs that have a `comment`; now: Date for the core properties, so tests get
// stable bytes.
export function irToDocx(ir, opts = {}) {
  const pkg = new Package(opts);
  const title = opts.title ?? documentTitle(ir);
  const { text: blocks, notes } = numberNotes(ir);
  const sections = sectionStarts(blocks, pkg.page);
  pkg.moves = findMoves(blocks);
  pkg.places = new Places([...blocks, ...notes.flatMap((n) => n.blocks)]);
  const body = closeMoves(pkg.comments.close(blocksXml(blocks, pkg, TEXT_TWIPS, sections) || '<w:p/>'), pkg);
  const section = pkg.page?.xml(sections.at(-1)[1], pageRel(pkg));
  if (pkg.page?.theme) pkg.rel('theme', 'theme/theme1.xml');
  const pageParts = pageEntries(pkg);
  const write = (own, style) => {
    pkg.textStyle = style;
    return blocksXml(own, pkg, TEXT_TWIPS) || paraXml({ style }, '');
  };
  const noted = noteParts(notes, {
    write, part: (fn) => pkg.part(() => closeMoves(pkg.comments.close(fn()), pkg)), escape: xmlEscape, open: (name) => `${XML_DECL}<w:${name} ${NS} ${CHANGE_NS}>`,
  });
  for (const [name] of noted) pkg.rel(name, `${name}.xml`);
  const commentParts = pkg.comments.parts(NS);
  for (const [name] of commentParts) pkg.rel(name, `${name}.xml`);
  const stamp = (opts.now ?? new Date()).toISOString().replace(/\.\d+Z$/, 'Z');
  const core = `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlEscape(title)}</dc:title><dc:creator>Treapwriter</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created></cp:coreProperties>`;
  const entries = [
    { name: '[Content_Types].xml', data: contentTypes(pkg, [...commentParts, ...noted], pageParts) },
    { name: '_rels/.rels', data: `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>` },
    { name: 'word/document.xml', data: documentXml(body, section) },
    { name: 'word/_rels/document.xml.rels', data: documentRels(pkg) },
    { name: 'word/styles.xml', data: stylesXml(pkg.codeLangs, pkg.page, pkg.usesContents, noted.length > 0) },
    { name: 'word/numbering.xml', data: numberingXml(pkg) },
    // Without the mode of Word 2013 and later, Word opens the file in one that
    // is for older versions, where a comment cannot be resolved.
    { name: 'word/settings.xml', data: `${XML_DECL}<w:settings ${NS}><w:defaultTabStop w:val="720"/>${pkg.page?.evenAndOdd ? '<w:evenAndOddHeaders/>' : ''}${noteSettings(noted)}<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>` },
    { name: 'docProps/core.xml', data: core },
  ];
  for (const [name, data] of commentParts) entries.push({ name: `word/${name}.xml`, data });
  for (const [name, data, rels] of noted) {
    entries.push({ name: `word/${name}.xml`, data });
    if (rels.length) entries.push({ name: `word/_rels/${name}.xml.rels`, data: `${XML_DECL}${RELATIONSHIPS}${rels.map(relXml).join('')}</Relationships>` });
  }
  entries.push(...pageParts);
  for (const m of pkg.media) entries.push({ name: `word/media/${m.name}`, data: m.bytes });
  return zipStore(entries);
}
