// Copy side of the clipboard: IR to the text/html and text/plain flavours.
// The HTML is plain semantic markup that Word, Google Docs, ProseMirror and
// CKEditor all read: headings, nested ul/ol, blockquote, pre>code, tables,
// strong/em/u/s/sub/sup/code, a, and spans only for colour and fonts.
import {
  MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE, MARK_STRIKE, MARK_SUB, MARK_SUP,
  QUOTE, CODE, ORDERED, TASK, TABLE, SOFT_BREAK, isListKind, isHeadingKind,
  safeLink, safeImageUrl, safeAlt, cleanInlineAttrs, MAX_INDENT,
} from './clipboard-ir.js';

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

function runHtml(run, pre) {
  let html = escapeHtml(run.text);
  html = pre ? html.replace(SOFT_BREAK_RE, '\n') : html.replace(SOFT_BREAK_RE, '<br>');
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
  return html;
}

// Consecutive runs that share a link share one <a>, so a link with a bold
// word in the middle is still one link in the other app.
export function inlinesToHtml(inlines, pre = false) {
  let out = '';
  let i = 0;
  while (i < inlines.length) {
    const href = safeLink(inlines[i].attrs?.link);
    if (!href) {
      out += runHtml(inlines[i], pre);
      i++;
      continue;
    }
    let inner = '';
    while (i < inlines.length && safeLink(inlines[i].attrs?.link) === href) inner += runHtml(inlines[i++], pre);
    out += `<a href="${escapeAttr(href)}">${inner}</a>`;
  }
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

function indentOf(block) {
  const n = Number(block.attrs?.indent ?? 0);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_INDENT) : 0;
}

function bodyHtml(block) {
  const html = inlinesToHtml(block.inlines);
  // An empty paragraph needs a <br> to survive a paste into Docs or Word,
  // which otherwise drop it.
  return html || '<br>';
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
      // A nested list lives inside the previous item; a jump of more than
      // one level opens an empty item to hold it.
      const parent = stack[stack.length - 1];
      if (parent && !parent.liOpen) {
        out += '<li>';
        parent.liOpen = true;
      }
      out += listOpen(b.kind);
      stack.push({ kind: b.kind, liOpen: false });
    }
    const top = stack[stack.length - 1];
    if (top.liOpen) out += '</li>';
    out += itemOpen(b) + inlinesToHtml(b.inlines);
    top.liOpen = true;
  }
  while (stack.length) closeTop();
  return { html: out, next: i };
}

function codeHtml(blocks, i) {
  const lang = blocks[i].attrs?.lang;
  const lines = [];
  for (; i < blocks.length && blocks[i].kind === CODE && blocks[i].attrs?.lang === lang && !blocks[i].image; i++) {
    lines.push(inlinesToHtml(blocks[i].inlines, true));
  }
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
  out += '<tbody>';
  for (const row of table.rows) {
    out += '<tr>';
    for (const cell of row) {
      if (cell.covered) continue;
      let span = '';
      const cs = Number(cell.attrs?.colspan ?? 1);
      const rs = Number(cell.attrs?.rowspan ?? 1);
      if (cs > 1) span += ` colspan="${cs}"`;
      if (rs > 1) span += ` rowspan="${rs}"`;
      const inner = cell.blocks.length ? blocksHtml(cell.blocks) : '<p><br></p>';
      out += `<td${span} style="border:1px solid #999;padding:4px 6px;vertical-align:top">${inner}</td>`;
    }
    out += '</tr>';
  }
  return `${out}</tbody></table>`;
}

function blocksHtml(blocks) {
  const parts = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    if (b.image) {
      const img = imageHtml(b.image);
      if (img) parts.push(`<p${blockStyle(b.attrs, true)}>${img}</p>`);
      i++;
    } else if (b.kind === TABLE && b.table) {
      parts.push(tableHtml(b.table));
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
        lines.push(row.filter((c) => !c.covered).map((c) => c.blocks.map(inlineText).join(' ')).join('\t'));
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
