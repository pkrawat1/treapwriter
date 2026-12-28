// Copy side of the clipboard: IR to the text/html and text/plain flavours.
// The HTML is plain semantic markup that Word, Google Docs, ProseMirror and
// CKEditor all read: headings, nested ul/ol, blockquote, pre>code, tables,
// strong/em/u/s/sub/sup/code, a, and spans only for colour and fonts.
import {
  blockText, breakOf, contentsLevels,
  MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE, MARK_STRIKE, MARK_SUB, MARK_SUP,
  QUOTE, CODE, ORDERED, TASK, TABLE, SOFT_BREAK, isListKind, isHeadingKind,
  NBSP_ATTR, safeLink, safeImageUrl, uploadAddress, UPLOAD_ATTR, safeAlt, cleanInlineAttrs, cleanBlockAttrs, openKeys, indentOf, isLineEnd,
} from './clipboard-ir.js';
import { blockAttrValid, blockWas, markAttrValid, markWas, suggestionValid } from './format-attrs.js';
import { contentsOf, headingsIn, nested, withIds } from './anchors.js';
import { NOTE_ATTR, NOTE_MARK_ATTR } from './clipboard-notes.js';
import { mapRefs, markOf, splitNotes, withoutNote } from './notes.js';
import { t } from './dom/phrases.js';
import { numberBlocks } from './list-numbering.js';
import { directionOf } from './text-direction.js';

// Marks the HTML as ours, so a paste back in keeps fonts and sizes that a
// foreign page's styling would otherwise smuggle in.
export const TPW_MARKER = '<meta name="generator" content="treapwriter">';

const SOFT_BREAK_RE = new RegExp(SOFT_BREAK, 'g');

export function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeAttr(text) {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

// Outermost to innermost, fixed so one marks value always serializes the
// same way and a round trip is stable.
const MARK_TAGS = [
  [MARK_BOLD, 'strong'],
  [MARK_ITALIC, 'em'],
  [MARK_UNDERLINE, 'u'],
  [MARK_STRIKE, 's'],
  [MARK_SUB, 'sub'],
  [MARK_SUP, 'sup'],
  [MARK_CODE, 'code'],
];

function styleFor(attrs) {
  if (!attrs) return '';
  const parts = [];
  if (attrs.color) parts.push(`color:${attrs.color}`);
  if (attrs.highlight) parts.push(`background-color:${attrs.highlight}`);
  if (attrs.font) parts.push(`font-family:${attrs.font}`);
  if (attrs.size) parts.push(`font-size:${attrs.size}`);
  return parts.join(';');
}

// A block's text with every space HTML would collapse or trim (runs, and
// spaces beside a line's edge) turned into a no-break one, alternating so
// long runs can still wrap. One character stays one character.
function protectSpaces(text) {
  return text.replace(/ +/g, (run, at) => {
    const end = at + run.length;
    const lineStart = at === 0 || text[at - 1] === SOFT_BREAK;
    const lineEnd = end === text.length || text[end] === SOFT_BREAK;
    let out = '';
    for (let k = 0; k < run.length; k++) {
      const nbsp = (k % 2 === 0) === lineStart || (lineEnd && k === run.length - 1);
      out += nbsp ? '\u00a0' : ' ';
    }
    return out;
  });
}

// `shown` is `text` after protectSpaces. A tab has no character that HTML
// leaves alone, so it gets the wrapper Google Docs uses.
function spacedHtml(text, shown) {
  let html = '';
  for (const m of text.matchAll(/\t+|\u00a0+|[^\t\u00a0]+/g)) {
    const part = shown.slice(m.index, m.index + m[0].length);
    if (m[0][0] === '\t') html += `<span style="white-space:pre">${part}</span>`;
    else if (m[0][0] === '\u00a0') html += `<span ${NBSP_ATTR}="">${part}</span>`;
    else html += escapeHtml(part);
  }
  return html.replace(SOFT_BREAK_RE, '<br>');
}

// ` data-x-name="value"` for each of the host's attributes in `clean`,
// which has been through cleanInlineAttrs or cleanBlockAttrs.
function openHtml(clean) {
  return openKeys(clean).sort().map((key) => ` data-${key}="${escapeAttr(clean[key])}"`).join('');
}

const blockOpenHtml = (attrs) => openHtml(cleanBlockAttrs(attrs, []));

// See withIds in anchors.js.
const idHtml = ({ id }) => (id ? ` id="${escapeAttr(id)}"` : '');

// The id says at a paste which note it was, for text that is cut and moves.
const referenceHtml = ({ id, name, label, first, mark }) => (
  `<sup><a${first ? ` id="ref-${name}"` : ''} href="#${name}" role="doc-noteref" ${NOTE_ATTR}="${id}"${mark ? ` ${NOTE_MARK_ATTR}="${escapeAttr(mark)}"` : ''}>${escapeHtml(label)}</a></sup>`
);

function runHtml(run, pre, shown) {
  let html = run.note ? referenceHtml(run.note) : pre ? escapeHtml(run.text).replace(SOFT_BREAK_RE, '\n') : spacedHtml(run.text, shown);
  const m = run.marks | 0;
  for (let i = MARK_TAGS.length - 1; i >= 0; i--) {
    const [bit, tag] = MARK_TAGS[i];
    if (pre && bit === MARK_CODE) continue;
    if (m & bit) html = `<${tag}>${html}</${tag}>`;
  }
  // Values are re-checked here as well as on paste: the model may hold
  // whatever a peer sent.
  const clean = cleanInlineAttrs(run.attrs);
  const style = styleFor(clean);
  const own = openHtml(clean);
  if (style || own) html = `<span${style ? ` style="${escapeAttr(style)}"` : ''}${own}>${html}</span>`;
  // Only a whole-document export has these: a copy leaves them behind.
  for (const key of ['ins', 'del']) {
    if (run.attrs?.[key]) html = suggestedHtml(key, run.attrs[key], html);
  }
  const was = wasHtml(run.attrs, markWas, markAttrValid);
  return was ? `<span${was}>${html}</span>` : html;
}

// ` data-tpw-was-<format>="value"` for each format in `attrs` that a
// suggestion changed (see dom/format-changes.js). HTML has no element for it.
function wasHtml(attrs, isWas, valid) {
  const keys = Object.keys(attrs ?? {}).filter((key) => isWas(key) && valid(key, attrs[key]));
  return keys.sort().map((key) => ` data-tpw-${key}="${escapeAttr(attrs[key])}"`).join('');
}

// <ins> or <del> around `html` for the suggestion `value` (see
// dom/suggest.js): the value itself for a re-import, and its author and
// time for anything else that reads the file. `block` names what a
// suggestion does to the block it is in or around.
function suggestedHtml(tag, value, html, block = '') {
  if (!suggestionValid(value)) return html;
  const [, author, time] = value.split(':');
  const when = new Date(parseInt(time, 36));
  const date = Number.isNaN(when.getTime()) ? '' : ` datetime="${when.toISOString()}"`;
  const what = block ? ` data-tpw-block="${block}"` : '';
  return `<${tag} data-tpw-sug="${escapeAttr(value)}" data-author="${author}"${date}${what}>${html}</${tag}>`;
}

// What a block with suggestions of its own starts with: an empty <ins> for a
// suggested new paragraph, an empty <del> for one suggested to go or to merge
// into the paragraph before it, an empty <span> for one whose format is
// suggested.
function blockMark({ sug, image }) {
  let html = '';
  if (sug?.ins && !image) html += suggestedHtml('ins', sug.ins, '', 'ins');
  if (sug?.del && !image) html += suggestedHtml('del', sug.del, '', 'del');
  if (sug?.split) html += suggestedHtml('ins', sug.split, '', 'split');
  if (sug?.join) html += suggestedHtml('del', sug.join, '', 'join');
  const was = wasHtml(sug, blockWas, blockAttrValid);
  if (was) html += `<span data-tpw-block="format"${was}></span>`;
  return html;
}

// An image or table someone suggested adding or removing, wrapped whole.
function blockWrap(sug, html) {
  for (const op of ['ins', 'del']) if (sug?.[op]) html = suggestedHtml(op, sug[op], html, op);
  return html;
}

// Consecutive runs that share a link share one <a>, so a link with a bold
// word in the middle is still one link in the other app.
export function inlinesToHtml(inlines, pre = false) {
  let out = '';
  let i = 0;
  const text = inlines.map((r) => r.text).join('');
  const shown = pre ? text : protectSpaces(text);
  let at = 0;
  const next = () => {
    const run = inlines[i++];
    at += run.text.length;
    return runHtml(run, pre, shown.slice(at - run.text.length, at));
  };
  while (i < inlines.length) {
    const href = safeLink(inlines[i].attrs?.link, true);
    if (!href) {
      out += next();
      continue;
    }
    let inner = '';
    while (i < inlines.length && safeLink(inlines[i].attrs?.link, true) === href) inner += next();
    out += `<a href="${escapeAttr(href)}">${inner}</a>`;
  }
  // The last <br> of a block draws nothing, in a browser and in our parser.
  if (!pre && text.endsWith(SOFT_BREAK)) out += '<br>';
  return out;
}

// `text` is the block's, for a direction its letters decide: what a reader
// of this HTML has no other way to know.
function blockStyle(attrs, withIndent, text = '') {
  const parts = [];
  const align = attrs?.align;
  if (align && ['left', 'center', 'right', 'justify'].includes(align)) parts.push(`text-align:${align}`);
  const indent = withIndent ? indentOf({ attrs }) : 0;
  const rtl = directionOf(attrs, text) === 'rtl';
  if (indent) parts.push(`margin-${rtl ? 'right' : 'left'}:${indent * 40}px`);
  const value = (key) => (attrs?.[key] && blockAttrValid(key, attrs[key]) ? attrs[key] : null);
  if (value('lineheight')) parts.push(`line-height:${value('lineheight')}`);
  if (value('spacebefore')) parts.push(`margin-top:${value('spacebefore')}pt`);
  if (value('spaceafter')) parts.push(`margin-bottom:${value('spaceafter')}pt`);
  let s = parts.length ? ` style="${parts.join(';')}"` : '';
  if (indent) s += ` data-indent="${indent}"`;
  if (attrs?.dir === 'ltr' || attrs?.dir === 'rtl') s += ` dir="${attrs.dir}"`;
  else if (rtl) s += ' dir="auto"';
  return s + blockOpenHtml(attrs);
}

function bodyHtml(block) {
  const html = inlinesToHtml(block.inlines);
  // An empty paragraph needs a <br> to survive a paste into Docs or Word,
  // which otherwise drop it.
  return blockMark(block) + (html || '<br>');
}

function imageHtml(image) {
  const src = safeImageUrl(image.src);
  // Not an address of the page's: another program shows the alternative text.
  const upload = src ? null : uploadAddress(image.src);
  if (!src && !upload) return '';
  const w = typeof image.width === 'number' && image.width >= 1 ? ` width="${Math.round(image.width)}"` : '';
  const img = `<img ${src ? 'src' : UPLOAD_ATTR}="${escapeAttr(src ?? upload)}" alt="${escapeAttr(safeAlt(image.alt))}"${w}>`;
  const href = safeLink(image.link, true);
  return href ? `<a href="${escapeAttr(href)}">${img}</a>` : img;
}

function listTag(kind) {
  return kind === ORDERED ? 'ol' : 'ul';
}

// The list takes the direction of its first item, for the side its markers
// are on.
const NESTED = ['decimal', 'lower-alpha', 'lower-roman'];

function listOpen(block, number, level) {
  const dir = directionOf(block.attrs, inlineText(block)) === 'rtl' ? ' dir="rtl"' : '';
  if (block.kind === TASK) return `<ul data-type="taskList"${dir}>`;
  const start = number !== null && number !== 1 ? ` start="${number}"` : '';
  // Browsers and mail count every level in figures, the editor does not.
  const style = block.kind === ORDERED && level % 3 ? ` style="list-style-type:${NESTED[level % 3]}"` : '';
  return `<${listTag(block.kind)}${start}${dir}${style}>`;
}

// `inRtl` when the list, or an item around it, goes from right to left. An item
// that does not say which way it goes would take that on.
function itemOpen(block, inRtl) {
  let style = blockStyle(block.attrs, false, inlineText(block));
  if (inRtl && !/ dir="/.test(style)) style += ' dir="auto"';
  const start = block.attrs?.start;
  if (block.kind === ORDERED && start && blockAttrValid('start', start)) style += ` data-tpw-start="${start}"`;
  style = idHtml(block) + style;
  if (block.kind !== TASK) return `<li${style}>`;
  // An item nobody has ticked has no `checked`, and one unticked again has
  // it false. The paste keeps the two apart.
  const { checked } = block.attrs ?? {};
  const state = checked === undefined ? '' : ` data-checked="${checked === 'true'}"`;
  // The role is how Google Docs knows a checklist.
  return `<li data-type="taskItem"${state} role="checkbox" aria-checked="${checked === 'true'}"${style}>`;
}

// A run of list blocks becomes properly nested lists: each block's indent
// is its nesting level, and its kind picks ul, ol or a task list per level.
// An ordered item that does not follow on from the one above opens a new
// list, which more readers honour than a value on the item.
function listHtml(blocks, i, numbers) {
  const stack = []; // { kind, liOpen, next, rtl }
  let out = '';
  const closeTop = () => {
    const top = stack.pop();
    if (top.liOpen) out += '</li>';
    out += top.kind === ORDERED ? '</ol>' : '</ul>';
  };
  for (; i < blocks.length && isListKind(blocks[i].kind) && !blocks[i].image; i++) {
    const b = blocks[i];
    const level = indentOf(b);
    while (stack.length > level + 1) closeTop();
    const number = numbers[i];
    if (stack.length === level + 1 && (stack[level].kind !== b.kind || (number !== null && stack[level].next !== number))) closeTop();
    while (stack.length < level + 1) {
      // A nested list lives inside the previous item. With no item to
      // hold it, it goes straight into the outer list, as Google Docs
      // writes it: a wrapper item would show as an empty bullet.
      out += listOpen(b, stack.length === level ? number : null, stack.length);
      stack.push({ kind: b.kind, liOpen: false, next: 1, rtl: false });
    }
    const inRtl = stack.some((list) => list.rtl);
    if (directionOf(b.attrs, inlineText(b)) === 'rtl') stack[level].rtl = true;
    const top = stack[stack.length - 1];
    if (top.liOpen) out += '</li>';
    if (number !== null) top.next = number + 1;
    const after = blocks[i + 1];
    const hasChild = after && isListKind(after.kind) && !after.image && indentOf(after) > level;
    // An empty item needs a <br> before a nested list, or it reads as the
    // wrapper item other editors write around one.
    out += itemOpen(b, inRtl) + blockMark(b) + (inlinesToHtml(b.inlines) || (hasChild ? '<br>' : ''));
    top.liOpen = true;
  }
  while (stack.length) closeTop();
  return { html: out, next: i };
}

function codeHtml(blocks, i) {
  const lang = blocks[i].attrs?.lang;
  const ownOf = ({ id, attrs }) => idHtml({ id }) + (/^(ltr|rtl)$/.test(attrs?.dir) ? ` dir="${attrs.dir}"` : '') + blockOpenHtml(attrs);
  const own = ownOf(blocks[i]);
  const lines = [];
  for (; i < blocks.length && blocks[i].kind === CODE && blocks[i].attrs?.lang === lang && !blocks[i].image && ownOf(blocks[i]) === own; i++) {
    lines.push(blockMark(blocks[i]) + inlinesToHtml(blocks[i].inlines, true));
  }
  // One line break at the end of a <pre> draws nothing.
  if (lines.length > 1 && !lines[lines.length - 1]) lines.push('');
  const cls = lang ? ` class="language-${escapeAttr(lang)}"` : '';
  const data = lang ? ` data-lang="${escapeAttr(lang)}"` : '';
  return { html: `<pre${data}${own}><code${cls}>${lines.join('\n')}</code></pre>`, next: i };
}

function quoteHtml(blocks, i) {
  let inner = '';
  for (; i < blocks.length && blocks[i].kind === QUOTE && !blocks[i].image; i++) {
    inner += `<p${idHtml(blocks[i])}${blockStyle(blocks[i].attrs, true, inlineText(blocks[i]))}>${bodyHtml(blocks[i])}</p>`;
  }
  return { html: `<blockquote>${inner}</blockquote>`, next: i };
}

// What is suggested about a row, or about a column on each of its cells, for
// a re-import: HTML lets no <ins> or <del> around either.
const lineMarks = (sug) => sugAttrs(sug, ['ins', 'del']);

function sugAttrs(sug, ops) {
  return ops.map((op) => (suggestionValid(sug?.[op]) ? ` data-tpw-${op}="${escapeAttr(sug[op])}"` : '')).join('');
}

function tableHtml(table) {
  const widths = typeof table.colwidths === 'string' ? table.colwidths.split(',').map(Number) : null;
  const rtl = table.dir === 'rtl';
  let out = `<table${rtl ? ' dir="rtl"' : ''} style="border-collapse:collapse"${blockOpenHtml(table.attrs)}${wasHtml(table.sug, blockWas, blockAttrValid)}>`;
  if (widths && widths.every((w) => w > 0)) {
    out += `<colgroup>${widths.map((w) => `<col style="width:${w}px" width="${w}">`).join('')}</colgroup>`;
  }
  // A span cannot leave its row group, so a header cell that reaches into
  // the body keeps the whole table in one.
  const thead = table.headerrow === true && table.rows[0].every((c) => c.covered || !(Number(c.attrs?.rowspan ?? 1) > 1));
  out += thead ? '<thead>' : '<tbody>';
  table.rows.forEach((row, r) => {
    const head = table.headerrow === true && r === 0;
    if (thead && r === 1) out += '<tbody>';
    out += `<tr${lineMarks(table.rowSug?.[r])}>`;
    for (const cell of row) {
      if (cell.covered) continue;
      // Only the columns go from right to left; a block that does says so.
      let span = rtl ? ' dir="ltr"' : '';
      const cs = Number(cell.attrs?.colspan ?? 1);
      const rs = Number(cell.attrs?.rowspan ?? 1);
      if (cs > 1) span += ` colspan="${cs}"`;
      if (rs > 1) span += ` rowspan="${rs}"`;
      const inner = cell.blocks.length ? blocksHtml(cell.blocks) : '<p><br></p>';
      const tag = head ? 'th scope="col"' : 'td';
      const style = `border:1px solid #999;padding:4px 6px;vertical-align:top${head ? ';text-align:left' : ''}`;
      out += `<${tag}${span} style="${style}"${blockOpenHtml(cell.attrs)}${lineMarks(cell.sug)}>${inner}</${head ? 'th' : 'td'}>`;
    }
    out += '</tr>';
    if (thead && r === 0) out += '</thead>';
  });
  return `${out}${thead && table.rows.length === 1 ? '' : '</tbody>'}</table>`;
}

// Browsers and LibreOffice go by the style, and Word by the <br>, which no
// browser reads: on paper it would be a line of its own.
const WORD_BREAK = '<!--[if gte mso 9]><br clear="all" style="mso-special-character:line-break;page-break-before:always"><![endif]-->';

function breakHtml(b) {
  const own = idHtml(b) + blockOpenHtml(b.attrs) + sugAttrs(b.sug, ['split', 'join']);
  if (breakOf(b) === 'toc') return blockWrap(b.sug, contentsHtml(b, own));
  return blockWrap(b.sug, breakOf(b) === 'line' ? `<hr${own}>` : `<div style="break-after:page;page-break-after:always"${own}>${WORD_BREAK}</div>`);
}

// Nested lists of links. The attribute has it read back as what it is.
function contentsHtml(b, own) {
  let list = '';
  let open = 0;
  for (const { text, id, depth } of nested(b.entries ?? [])) {
    if (depth >= open) list += '<ul>';
    else list += '</li></ul>'.repeat(open - depth - 1) + '</li>';
    open = depth + 1;
    list += `<li>${id ? `<a href="#${escapeAttr(id)}">${escapeHtml(text)}</a>` : escapeHtml(text)}`;
  }
  return `<nav data-tpw-toc="${contentsLevels(blockText(b))}" aria-label="${escapeAttr(t('toc.label'))}"${own}>${list}${'</li></ul>'.repeat(open)}</nav>`;
}

function blocksHtml(blocks) {
  const parts = [];
  const numbers = numberBlocks(blocks);
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    if (isLineEnd(b)) {
      // What Chrome and Safari write for it.
      parts.push('<br class="Apple-interchange-newline">');
      i++;
    } else if (breakOf(b)) {
      parts.push(breakHtml(b));
      i++;
    } else if (b.image) {
      const img = imageHtml(b.image);
      if (img) parts.push(`<p${idHtml(b)}${blockStyle(b.attrs, true)}>${blockMark(b)}${blockWrap(b.sug, img)}</p>`);
      i++;
    } else if (b.kind === TABLE && b.table) {
      parts.push(blockWrap(b.table.sug, tableHtml(b.table)));
      i++;
    } else if (isListKind(b.kind)) {
      const r = listHtml(blocks, i, numbers);
      parts.push(r.html);
      i = r.next;
    } else if (b.kind === CODE) {
      const r = codeHtml(blocks, i);
      parts.push(r.html);
      i = r.next;
    } else if (b.kind === QUOTE) {
      const r = quoteHtml(blocks, i);
      parts.push(r.html);
      i = r.next;
    } else {
      const tag = isHeadingKind(b.kind) ? `h${b.kind}` : 'p';
      parts.push(`<${tag}${idHtml(b)}${blockStyle(b.attrs, true, inlineText(b))}>${bodyHtml(b)}</${tag}>`);
      i++;
    }
  }
  return parts.join('');
}

// The document with its notes after it. `back` has a link at the end of each
// that leads back to the reference.
function withNotesHtml(blocks, back) {
  const { body, notes } = splitNotes(withIds(blocks));
  if (!notes.length) return blocksHtml(body);
  let ends = 0;
  let feet = 0;
  const names = new Map(notes.map((n) => [n.id, n.endnote ? `en${++ends}` : `fn${++feet}`]));
  const labels = new Map(notes.map((n) => [n.id, n.label]));
  const seen = new Set();
  const text = blocksHtml(mapRefs(body, (run, id) => {
    const { link, ...attrs } = withoutNote(run).attrs ?? {};
    const note = { id, name: names.get(id), label: labels.get(id), first: !seen.has(id), mark: markOf(run.attrs) };
    seen.add(id);
    return [{ ...run, marks: run.marks & ~MARK_SUP, attrs, note }];
  }));
  const item = (n) => {
    const html = blocksHtml(n.blocks) || '<p><br></p>';
    const link = back ? `<a href="#ref-${names.get(n.id)}" role="doc-backlink" aria-label="${escapeAttr(t('note.toReference', n.label))}">\u00a0\u21a9\ufe0e</a>` : '';
    return `<li id="${names.get(n.id)}">${html.endsWith('</p>') ? `${html.slice(0, -4)}${link}</p>` : html + link}</li>`;
  };
  const list = (some, open) => (some.length ? `${open}${some.map(item).join('')}</ol>` : '');
  return `${text}<section role="doc-endnotes"><hr>${list(notes.filter((n) => !n.endnote), '<ol>')}${
    list(notes.filter((n) => n.endnote), '<ol style="list-style-type:lower-roman">')}</section>`;
}

export function irToHtml(blocks) {
  return withNotesHtml(blocks, true);
}

// What copy puts on the clipboard: the HTML plus the marker that says it
// came from this editor.
export function irToClipboardHtml(blocks) {
  return TPW_MARKER + withNotesHtml(blocks, false);
}

// --- plain text

function inlineText(block) {
  return block.inlines.map((i) => i.text).join('').replace(SOFT_BREAK_RE, '\n');
}

// A cell on the one line it has in tab separated text, where a line break
// or a tab of its own would start a new row or column.
function cellText(cell) {
  return cell.blocks.filter((b) => !breakOf(b)).map((b) => (b.image ? safeAlt(b.image.alt) : inlineText(b))).join(' ').replace(/[\n\t]/g, ' ');
}

// Lists read like Markdown, which is what a plain-text editor, an email or
// a chat box shows best: two spaces per level, "- ", "1. ", "[x] ".
//
// Notes read as in the plain text that Word copies.
export function irToText(ir) {
  const { body, notes } = splitNotes(ir);
  if (!notes.length) return linesOf(body);
  const labels = new Map(notes.map((n) => [n.id, n.label]));
  const text = linesOf(mapRefs(body, (run, id) => [{ text: `[${labels.get(id)}]`, marks: 0 }]));
  return `${text}\n\n${notes.map((n) => `[${n.label}] ${linesOf(n.blocks)}`.trimEnd()).join('\n')}`;
}

function linesOf(blocks) {
  const lines = [];
  const numbers = numberBlocks(blocks);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.image) {
      lines.push(block.image.alt ? safeAlt(block.image.alt) : '');
      continue;
    }
    if (breakOf(block) === 'toc') {
      for (const { text, depth } of nested(contentsOf(block, headingsIn(blocks)))) lines.push(`${'  '.repeat(depth)}- ${text}`);
      continue;
    }
    if (breakOf(block)) {
      lines.push(breakOf(block) === 'line' ? '---' : '');
      continue;
    }
    if (block.kind === TABLE && block.table) {
      for (const row of block.table.rows) {
        // A cell under a merged one stays, empty, or those after it would move
        // a column to the left.
        lines.push(row.map((c) => (c.covered ? '' : cellText(c))).join('\t'));
      }
      continue;
    }
    const text = inlineText(block);
    if (isListKind(block.kind)) {
      const pad = '  '.repeat(indentOf(block));
      if (block.kind === ORDERED) {
        lines.push(`${pad}${numbers[i]}. ${text}`);
      } else {
        const box = block.kind === TASK ? (block.attrs?.checked === 'true' ? '[x] ' : '[ ] ') : '';
        lines.push(`${pad}- ${box}${text}`);
      }
      continue;
    }
    lines.push(block.kind === QUOTE ? `> ${text}` : text);
  }
  return lines.join('\n');
}
