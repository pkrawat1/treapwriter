// IR to GitHub-flavoured Markdown. Marks Markdown has no syntax for
// (underline, sub, super) go out as the inline HTML GFM renders; colours,
// fonts and sizes are dropped, because no Markdown reader keeps them.
import { githubSlug, headingText, nested, withIds } from '../anchors.js';
import { numberBlocks } from '../list-numbering.js';
import { mapRefs, splitNotes } from '../notes.js';
import {
  MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE, MARK_STRIKE, MARK_SUB, MARK_SUP,
  QUOTE, CODE, ORDERED, TASK, TABLE, SOFT_BREAK, MAX_INDENT,
  isListKind, isHeadingKind, safeLink, safeImageUrl, safeAlt, breakOf,
} from '../clipboard-ir.js';

const SB = new RegExp(SOFT_BREAK, 'g');

// Characters that start emphasis, links, code or HTML. A '>' only matters at
// a line start and '|' only in a table cell; both are handled there.
function escapeText(text) {
  return text.replace(/[\\`*_[\]<~]/g, (c) => `\\${c}`).replace(/&(?=#?\w+;)/g, '&amp;');
}

// A block's first characters can read as a heading, list or quote marker.
function escapeLineStart(s) {
  return s
    .replace(/^(\s*)([#>+-])/, '$1\\$2')
    .replace(/^(\s*\d+)([.)])/, '$1\\$2')
    .replace(/^(\s*)={2,}\s*$/, '$1\\=');
}

// The lines of a block after its first, each of which could start a list or a
// heading. One with nothing on it would end the block.
function nextLines(md) {
  return md.split('\n').map((line, i) => (i === 0 ? line : line.trim() ? escapeLineStart(line) : '\\')).join('\n');
}

function codeSpan(text) {
  const runs = text.match(/`+/g) ?? [];
  const n = Math.max(0, ...runs.map((r) => r.length)) + 1;
  const fence = '`'.repeat(n);
  const pad = /^`|`$/.test(text) || (/^ .* $/.test(text) && text.trim()) ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

const EMPHASIS = MARK_BOLD | MARK_ITALIC;
const PUNCTUATION = /[\p{P}\p{S}]/u;

// What a reader finds at the `end` ('first' or 'last') of a run's text when
// it decides whether asterisks there are emphasis. Other marks put a tag, a
// tilde or a backtick there.
function edgeOf(run, end) {
  if (!run) return 'space';
  const chars = end === 'first' ? /^./su.exec(run.text) : /.$/su.exec(run.text);
  if (!chars || /\s/.test(chars[0])) return 'space';
  if (run.marks & ~EMPHASIS) return 'punctuation';
  return PUNCTUATION.test(chars[0]) ? 'punctuation' : 'word';
}

// Whether asterisks work around `run`. Beside a letter they only count when a
// letter is inside them as well, so `**Note:**text` would show as typed, and
// next to the asterisks of the run before (`starred`) they would make one
// longer row that readers split their own way.
function asterisksWork(run, prev, next, starred) {
  if (starred && edgeOf(prev, 'last') !== 'space' && edgeOf(run, 'first') !== 'space') return false;
  const works = (inner, outer) => inner === 'space' || inner === 'word' || outer !== 'word';
  return works(edgeOf(run, 'first'), edgeOf(prev, 'last')) && works(edgeOf(run, 'last'), edgeOf(next, 'first'));
}

// Emphasis delimiters cannot hug whitespace, so spaces stay outside them.
function wrapRun(run, inTable, tags = false) {
  const m = run.marks | 0;
  const raw = run.text.replace(SB, '\n');
  const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw);
  if (!core) return raw.replace(/\n/g, '  \n');
  let s;
  if (m & MARK_CODE) {
    s = codeSpan(core.replace(/\n/g, ' '));
    if (inTable) s = s.replace(/\|/g, '\\|');
  } else {
    s = escapeText(core);
  }
  s = s.replace(/\n/g, '  \n');
  if (m & MARK_UNDERLINE) s = `<u>${s}</u>`;
  if (m & MARK_SUB) s = `<sub>${s}</sub>`;
  if (m & MARK_SUP) s = `<sup>${s}</sup>`;
  if (m & MARK_STRIKE) s = `~~${s}~~`;
  if (tags) {
    if (m & MARK_ITALIC) s = `<em>${s}</em>`;
    if (m & MARK_BOLD) s = `<strong>${s}</strong>`;
  } else if ((m & MARK_BOLD) && (m & MARK_ITALIC)) s = `***${s}***`;
  else if (m & MARK_BOLD) s = `**${s}**`;
  else if (m & MARK_ITALIC) s = `*${s}*`;
  return lead + s + trail;
}

function linkTarget(href) {
  return href.replace(/[() <>]/g, (c) => encodeURIComponent(c));
}

// Runs as Markdown sees them: those that differ only in a colour, font or
// size are one, or the asterisks between them would pair up wrongly.
function plainRuns(inlines) {
  const out = [];
  for (const run of inlines) {
    if (!run.text) continue;
    if (run.note) {
      out.push({ text: run.note, marks: 0, link: null, note: true });
      continue;
    }
    // One to a place leads to an address of this file by now.
    const link = safeLink(run.attrs?.link, true);
    const last = out[out.length - 1];
    if (last && !last.note && last.marks === (run.marks | 0) && last.link === link) last.text += run.text;
    else out.push({ text: run.text, marks: run.marks | 0, link });
  }
  return out;
}

export function inlinesToMarkdown(rawInlines, inTable = false) {
  const inlines = plainRuns(rawInlines);
  // A link's brackets stand between its text and what is around it.
  const beside = (i, step) => {
    const other = inlines[i + step];
    return other && other.link !== inlines[i].link ? { text: '[', marks: 0 } : other;
  };
  let starred = false;
  const wrap = (i) => {
    const run = inlines[i];
    const prev = beside(i, -1);
    const works = asterisksWork(run, prev, beside(i, 1), starred && prev === inlines[i - 1]);
    starred = works && (run.marks & EMPHASIS) !== 0;
    return wrapRun(run, inTable, !works);
  };
  let out = '';
  let i = 0;
  while (i < inlines.length) {
    const href = inlines[i].link;
    if (inlines[i].note) {
      out += inlines[i++].text;
      starred = false;
      // At the start of a line it would be the note itself.
      if (inlines[i]?.text[0] === ':') inlines[i].text = inlines[i].text.slice(1), out += '\\:';
      continue;
    }
    if (!href) {
      out += wrap(i++);
      continue;
    }
    let inner = '';
    while (i < inlines.length && inlines[i].link === href) inner += wrap(i++);
    out += inner.trim() ? `[${inner}](${linkTarget(href)})` : inner;
  }
  return out;
}

function imageMarkdown(image, mode) {
  const alt = safeAlt(image.alt);
  const src = safeImageUrl(image.src);
  if (mode === 'alt' || !src) return alt ? `[image: ${escapeText(alt)}]` : '';
  const width = typeof image.width === 'number' && image.width >= 1 ? Math.round(image.width) : 0;
  const shown = width ? `<img src="${src}" alt="${alt.replace(/"/g, '&quot;')}" width="${width}">` : `![${escapeText(alt)}](${linkTarget(src)})`;
  const href = safeLink(image.link, true);
  return href ? `[${shown}](${linkTarget(href)})` : shown;
}

const indentOf = (b) => {
  const n = Number(b.attrs?.indent ?? 0);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_INDENT) : 0;
};

// GitHub gives an address to headings alone.
const idTag = ({ id }) => (id ? `<a id="${id}"></a>` : '');

function inlineLine(block, opts) {
  if (block.image) return imageMarkdown(block.image, opts.images);
  return idTag(block) + inlinesToMarkdown(block.inlines);
}

function contentsMarkdown({ entries }) {
  return nested(entries).map(({ text, id, depth }) => (
    `${'  '.repeat(depth)}- ${inlinesToMarkdown([{ text, marks: 0, ...(id ? { attrs: { link: `#${id}` } } : null) }])}`
  ));
}

function cellMarkdown(cell, opts) {
  const parts = [];
  const numbers = numberBlocks(cell.blocks);
  for (const [i, b] of cell.blocks.entries()) {
    if (b.image) parts.push(idTag(b) + imageMarkdown(b.image, opts.images));
    else if (breakOf(b)) {
      if (breakOf(b) === 'line') parts.push('<hr>');
      if (breakOf(b) === 'toc') parts.push(...contentsMarkdown(b).map((line) => line.trim()));
    } else if (b.table) {
      for (const r of b.table.rows) parts.push(r.filter((c) => !c.covered).map((c) => cellMarkdown(c, opts)).join(' '));
    } else {
      const t = inlinesToMarkdown(b.inlines, true).replace(/ {2}\n/g, '<br>').replace(/\n/g, '<br>');
      // A table cell holds no list, so the markers are written out.
      if (t.trim()) parts.push(`${isListKind(b.kind) ? listMarker(b, numbers[i]) : ''}${idTag(b)}${t.trim()}`);
    }
  }
  return parts.join('<br>').replace(/\|/g, (m, off, s) => (s[off - 1] === '\\' ? m : '\\|'));
}

// A column is aligned where all its cells that hold something agree.
function columnMark(table, c) {
  const found = new Set();
  for (const row of table.rows.slice(1)) {
    const cell = row[c];
    if (cell && !cell.covered && !(cell.attrs?.colspan > 1)) for (const b of cell.blocks) found.add(b.attrs?.align ?? 'left');
  }
  const [align] = found;
  return found.size === 1 ? { center: ':---:', right: '---:' }[align] ?? '---' : '---';
}

function tableMarkdown(table, opts) {
  const rows = table.rows.map((row) => row.map((c) => (c.covered ? '' : cellMarkdown(c, opts))));
  const cols = Math.max(1, ...rows.map((r) => r.length));
  for (const r of rows) while (r.length < cols) r.push('');
  const line = (cells) => `| ${cells.join(' | ')} |`;
  const out = [line(rows[0]), line(rows[0].map((_, c) => columnMark(table, c)))];
  for (const r of rows.slice(1)) out.push(line(r));
  return out.join('\n');
}

function listMarker(block, number) {
  if (block.kind === ORDERED) return `${number}. `;
  return block.kind === TASK ? `- [${block.attrs?.checked === 'true' ? 'x' : ' '}] ` : '- ';
}

function listMarkdown(blocks, start, numbers) {
  const lines = [];
  const widths = []; // marker width per level, for the child indent
  const next = []; // the number that would follow, per level
  let lastFamily = null;
  let i = start;
  for (; i < blocks.length && isListKind(blocks[i].kind) && !blocks[i].image; i++) {
    const b = blocks[i];
    const level = indentOf(b);
    next.length = level + 1;
    // A new list family at the top level needs a blank line, or a reader
    // could take it for a continuation of the list above.
    const family = b.kind === ORDERED ? 'ol' : 'ul';
    if (level === 0 && lines.length && family !== lastFamily) lines.push('');
    if (level === 0) lastFamily = family;
    const number = numbers[i];
    // A reader numbers a list from its first marker alone, so one that starts
    // over is a new list, which only a comment can set apart.
    const restarts = number !== null && next[level] !== undefined && next[level] !== number;
    next[level] = number === null ? undefined : number + 1;
    const marker = listMarker(b, number);
    widths[level] = b.kind === TASK ? 2 : marker.length;
    let pad = '';
    for (let l = 0; l < level; l++) pad += ' '.repeat(widths[l] ?? 2);
    const text = nextLines((idTag(b) + inlinesToMarkdown(b.inlines)).trimEnd()).replace(/\n/g, `\n${pad}${' '.repeat(widths[level])}`);
    if (restarts) lines.push(`${pad}<!-- -->`);
    lines.push(`${pad}${marker}${text}`);
  }
  return { md: lines.join('\n'), next: i };
}

function codeMarkdown(blocks, start) {
  const lang = blocks[start].attrs?.lang;
  const lines = [];
  let i = start;
  for (; i < blocks.length && blocks[i].kind === CODE && blocks[i].attrs?.lang === lang && !blocks[i].image; i++) {
    lines.push(blocks[i].inlines.map((r) => r.text).join('').replace(SB, '\n'));
  }
  const body = lines.join('\n');
  const n = Math.max(2, ...(body.match(/`+/g) ?? []).map((r) => r.length)) + 1;
  const fence = '`'.repeat(n);
  return { md: `${fence}${lang ?? ''}\n${body}\n${fence}`, next: i };
}

function quoteMarkdown(blocks, start, opts) {
  const paras = [];
  let i = start;
  for (; i < blocks.length && blocks[i].kind === QUOTE && !blocks[i].image; i++) {
    paras.push(nextLines(inlineLine(blocks[i], opts).trimEnd()).replace(/\n/g, '\n> '));
  }
  return { md: paras.map((p) => `> ${p}`).join('\n>\n'), next: i };
}

// Markdown has none. This is what CKEditor writes and what converters to PDF
// go by.
const PAGE_BREAK_HTML = '<div style="page-break-after: always;"></div>';

// opts.images: 'embed' (default) writes the image as a link to its data URL
// or address; 'alt' writes only its alt text.
export function irToMarkdown(blocks, opts = {}) {
  const seen = new Map();
  const slugs = new Map();
  for (const b of blocks) {
    const text = !b.image && isHeadingKind(b.kind) && headingText(b);
    if (text) slugs.set(b, githubSlug(text, seen));
  }
  const { body, notes } = splitNotes(withIds(blocks, slugs));
  const o = { images: opts.images ?? 'embed' };
  let ends = 0;
  let feet = 0;
  const labels = new Map(notes.map((n) => [n.id, n.endnote ? `end-${++ends}` : `${++feet}`]));
  const text = blocksMarkdown(mapRefs(body, (run, id) => [{ ...run, note: `[^${labels.get(id)}]` }]), o);
  // What belongs to a note is set in by four spaces.
  const said = notes.map((n) => `[^${labels.get(n.id)}]: ${blocksMarkdown(n.blocks, o).trim().replace(/\n(?=[^\n])/g, '\n    ')}`.trimEnd());
  const all = [text, ...said].filter(Boolean).join('\n\n');
  return all ? `${all}\n` : '';
}

function blocksMarkdown(blocks, o) {
  const parts = [];
  const numbers = numberBlocks(blocks);
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    let r = null;
    if (b.image) {
      const s = imageMarkdown(b.image, o.images);
      if (s) parts.push(idTag(b) + s);
      i++;
    } else if (breakOf(b) === 'toc') {
      if (b.entries.length) parts.push(contentsMarkdown(b).join('\n'));
      i++;
    } else if (breakOf(b)) {
      parts.push(breakOf(b) === 'line' ? '---' : PAGE_BREAK_HTML);
      i++;
    } else if (b.kind === TABLE && b.table) {
      if (b.table.rows.length) parts.push(tableMarkdown(b.table, o));
      i++;
    } else if (isListKind(b.kind)) {
      r = listMarkdown(blocks, i, numbers);
    } else if (b.kind === CODE) {
      r = codeMarkdown(blocks, i);
    } else if (b.kind === QUOTE) {
      r = quoteMarkdown(blocks, i, o);
    } else {
      const text = inlinesToMarkdown(b.inlines).trim();
      if (isHeadingKind(b.kind)) parts.push(`${'#'.repeat(b.kind)} ${text.replace(/\s*\n/g, ' ')}`.trimEnd());
      else if (text || b.id) parts.push(b.id ? idTag(b) + nextLines(text) : escapeLineStart(nextLines(text)));
      i++;
    }
    if (r) {
      parts.push(r.md);
      i = r.next;
    }
  }
  return parts.join('\n\n');
}
