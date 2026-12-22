// Copy side of the clipboard: IR to the text/html and text/plain flavours.
// The HTML is plain semantic markup that Word, Google Docs, ProseMirror and
// CKEditor all read: headings, nested ul/ol, blockquote, pre>code, tables,
// strong/em/u/s/sub/sup/code, a, and spans only for colour and fonts.
import {
  MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE, MARK_STRIKE, MARK_SUB, MARK_SUP,
  QUOTE, CODE, ORDERED, TASK, TABLE, SOFT_BREAK, isListKind, isHeadingKind,
  NBSP_ATTR, safeLink, safeImageUrl, safeAlt, cleanInlineAttrs, indentOf,
} from './clipboard-ir.js';
import { suggestionValid } from './format-attrs.js';

// Marks the HTML as ours, so a paste back in keeps fonts and sizes that a
// foreign page's styling would otherwise smuggle in.
export const WG_MARKER = '<meta name="generator" content="wordgard">';

const SOFT_BREAK_RE = new RegExp(SOFT_BREAK, 'g');

export function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(text) {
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

function runHtml(run, pre, shown) {
  let html = pre ? escapeHtml(run.text).replace(SOFT_BREAK_RE, '\n') : spacedHtml(run.text, shown);
  const m = run.marks | 0;
  for (let i = MARK_TAGS.length - 1; i >= 0; i--) {
    const [bit, tag] = MARK_TAGS[i];
    if (pre && bit === MARK_CODE) continue;
    if (m & bit) html = `<${tag}>${html}</${tag}>`;
  }
  // Values are re-checked here as well as on paste: the model may hold
  // whatever a peer sent.
  const style = styleFor(cleanInlineAttrs(run.attrs));
  if (style) html = `<span style="${escapeAttr(style)}">${html}</span>`;
  // Only a whole-document export has these: a copy leaves them behind.
  for (const key of ['ins', 'del']) {
    if (run.attrs?.[key]) html = suggestedHtml(key, run.attrs[key], html);
  }
  return html;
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
  const what = block ? ` data-wg-block="${block}"` : '';
  return `<${tag} data-wg-sug="${escapeAttr(value)}" data-author="${author}"${date}${what}>${html}</${tag}>`;
}

// What a block with a suggestion of its own starts with: an empty <ins> for
// a suggested new paragraph, an empty <del> for one suggested to merge into
// the paragraph before it.
function blockMark(block) {
  const [op, ...rest] = String(block.sug ?? '').split(':');
  if (op !== 'split' && op !== 'join') return '';
  return suggestedHtml(op === 'split' ? 'ins' : 'del', rest.join(':'), '', op);
}

// An image or table someone suggested adding or removing, wrapped whole.
function blockWrap(sug, html) {
  const [op, ...rest] = String(sug ?? '').split(':');
  return op === 'ins' || op === 'del' ? suggestedHtml(op, rest.join(':'), html, op) : html;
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

function blockStyle(attrs, withIndent) {
  const parts = [];
  const align = attrs?.align;
  if (align && ['left', 'center', 'right', 'justify'].includes(align)) parts.push(`text-align:${align}`);
  const indent = withIndent ? indentOf({ attrs }) : 0;
  if (indent) parts.push(`margin-left:${indent * 40}px`);
  let s = parts.length ? ` style="${parts.join(';')}"` : '';
  if (indent) s += ` data-indent="${indent}"`;
  return s;
}

function bodyHtml(block) {
  const html = inlinesToHtml(block.inlines);
  // An empty paragraph needs a <br> to survive a paste into Docs or Word,
  // which otherwise drop it.
  return blockMark(block) + (html || '<br>');
}

function imageHtml(image) {
  const src = safeImageUrl(image.src);
  if (!src) return '';
  const w = typeof image.width === 'number' && image.width >= 1 ? ` width="${Math.round(image.width)}"` : '';
  return `<img src="${escapeAttr(src)}" alt="${escapeAttr(safeAlt(image.alt))}"${w}>`;
}

function listTag(kind) {
  return kind === ORDERED ? 'ol' : 'ul';
}

function listOpen(kind) {
  return kind === TASK ? '<ul data-type="taskList">' : `<${listTag(kind)}>`;
}

function itemOpen(block) {
  const style = blockStyle(block.attrs, false);
  if (block.kind !== TASK) return `<li${style}>`;
  const checked = block.attrs?.checked === 'true';
  return `<li data-type="taskItem" data-checked="${checked}"${style}>`;
}

// A run of list blocks becomes properly nested lists: each block's indent
// is its nesting level, and its kind picks ul, ol or a task list per level.
function listHtml(blocks, i) {
  const stack = []; // { kind, liOpen }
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
    if (stack.length === level + 1 && stack[level].kind !== b.kind) closeTop();
    while (stack.length < level + 1) {
      // A nested list lives inside the previous item. With no item to
      // hold it, it goes straight into the outer list, as Google Docs
      // writes it: a wrapper item would show as an empty bullet.
      out += listOpen(b.kind);
      stack.push({ kind: b.kind, liOpen: false });
    }
    const top = stack[stack.length - 1];
    if (top.liOpen) out += '</li>';
    const after = blocks[i + 1];
    const hasChild = after && isListKind(after.kind) && !after.image && indentOf(after) > level;
    // An empty item needs a <br> before a nested list, or it reads as the
    // wrapper item other editors write around one.
    out += itemOpen(b) + blockMark(b) + (inlinesToHtml(b.inlines) || (hasChild ? '<br>' : ''));
    top.liOpen = true;
  }
  while (stack.length) closeTop();
  return { html: out, next: i };
}

function codeHtml(blocks, i) {
  const lang = blocks[i].attrs?.lang;
  const lines = [];
  for (; i < blocks.length && blocks[i].kind === CODE && blocks[i].attrs?.lang === lang && !blocks[i].image; i++) {
    lines.push(blockMark(blocks[i]) + inlinesToHtml(blocks[i].inlines, true));
  }
  // One line break at the end of a <pre> draws nothing.
  if (lines.length > 1 && !lines[lines.length - 1]) lines.push('');
  const cls = lang ? ` class="language-${escapeAttr(lang)}"` : '';
  const data = lang ? ` data-lang="${escapeAttr(lang)}"` : '';
  return { html: `<pre${data}><code${cls}>${lines.join('\n')}</code></pre>`, next: i };
}

function quoteHtml(blocks, i) {
  let inner = '';
  for (; i < blocks.length && blocks[i].kind === QUOTE && !blocks[i].image; i++) {
    inner += `<p${blockStyle(blocks[i].attrs, true)}>${bodyHtml(blocks[i])}</p>`;
  }
  return { html: `<blockquote>${inner}</blockquote>`, next: i };
}

function tableHtml(table) {
  const widths = typeof table.colwidths === 'string' ? table.colwidths.split(',').map(Number) : null;
  let out = '<table style="border-collapse:collapse">';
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
    out += '<tr>';
    for (const cell of row) {
      if (cell.covered) continue;
      let span = '';
      const cs = Number(cell.attrs?.colspan ?? 1);
      const rs = Number(cell.attrs?.rowspan ?? 1);
      if (cs > 1) span += ` colspan="${cs}"`;
      if (rs > 1) span += ` rowspan="${rs}"`;
      const inner = cell.blocks.length ? blocksHtml(cell.blocks) : '<p><br></p>';
      const tag = head ? 'th scope="col"' : 'td';
      const style = `border:1px solid #999;padding:4px 6px;vertical-align:top${head ? ';text-align:left' : ''}`;
      out += `<${tag}${span} style="${style}">${inner}</${head ? 'th' : 'td'}>`;
    }
    out += '</tr>';
    if (thead && r === 0) out += '</thead>';
  });
  return `${out}${thead && table.rows.length === 1 ? '' : '</tbody>'}</table>`;
}

function blocksHtml(blocks) {
  const parts = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    if (b.image) {
      const img = imageHtml(b.image);
      if (img) parts.push(`<p${blockStyle(b.attrs, true)}>${blockWrap(b.sug, img)}</p>`);
      i++;
    } else if (b.kind === TABLE && b.table) {
      parts.push(blockWrap(b.table.sug, tableHtml(b.table)));
      i++;
    } else if (isListKind(b.kind)) {
      const r = listHtml(blocks, i);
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
      parts.push(`<${tag}${blockStyle(b.attrs, true)}>${bodyHtml(b)}</${tag}>`);
      i++;
    }
  }
  return parts.join('');
}

export function irToHtml(blocks) {
  return blocksHtml(blocks);
}

// What copy puts on the clipboard: the HTML plus the marker that says it
// came from this editor.
export function irToClipboardHtml(blocks) {
  return WG_MARKER + blocksHtml(blocks);
}

// --- plain text

function inlineText(block) {
  return block.inlines.map((i) => i.text).join('').replace(SOFT_BREAK_RE, '\n');
}

// A cell on the one line it has in tab separated text, where a line break
// or a tab of its own would start a new row or column.
function cellText(cell) {
  return cell.blocks.map((b) => (b.image ? safeAlt(b.image.alt) : inlineText(b))).join(' ').replace(/[\n\t]/g, ' ');
}

// Lists read like Markdown, which is what a plain-text editor, an email or
// a chat box shows best: two spaces per level, "- ", "1. ", "[x] ".
export function irToText(blocks) {
  const lines = [];
  const counters = [];
  for (const block of blocks) {
    if (block.image) {
      lines.push(block.image.alt ? safeAlt(block.image.alt) : '');
      counters.length = 0;
      continue;
    }
    if (block.kind === TABLE && block.table) {
      for (const row of block.table.rows) {
        lines.push(row.filter((c) => !c.covered).map(cellText).join('\t'));
      }
      counters.length = 0;
      continue;
    }
    const text = inlineText(block);
    if (isListKind(block.kind)) {
      const level = indentOf(block);
      counters.length = level + 1;
      const pad = '  '.repeat(level);
      if (block.kind === ORDERED) {
        counters[level] = (counters[level] ?? 0) + 1;
        lines.push(`${pad}${counters[level]}. ${text}`);
      } else {
        counters[level] = 0;
        const box = block.kind === TASK ? (block.attrs?.checked === 'true' ? '[x] ' : '[ ] ') : '';
        lines.push(`${pad}- ${box}${text}`);
      }
      continue;
    }
    counters.length = 0;
    lines.push(block.kind === QUOTE ? `> ${text}` : text);
  }
  return lines.join('\n');
}
