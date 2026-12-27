// Model side of the clipboard for the DOM view: reading a selection out as
// IR (copy) and writing IR into the document (paste). Positions come from
// the core's own blocks() after every structural edit rather than from
// arithmetic on separator widths, because the core wraps blocks in two
// sentinels where the mock has one newline.
import { withUndoGroup } from './undo-group.js';
import { findFreshTable } from './plugins/table-ops.js';
import { atomOf, noteOf, tableCells } from './dom/model.js';
import { clearRange, replacedFormat } from './dom/commands.js';
import { suggestPaste, BLOCK_OPS } from './dom/suggest.js';
import { tableParts } from './dom/suggest-tables.js';
import { isEmptyPara } from './clipboard-parse.js';
import { blockChanges, textChanges, withoutStale } from './dom/format-changes.js';
import { atomLink } from './dom/format.js';
import { blockAttrValid, blockWas, markWas } from './format-attrs.js';
import {
  ALL_MARK_BITS, PARAGRAPH, CODE, TABLE, ROW, CELL, TASK, SOFT_BREAK, FLOW_BLOCK_ATTRS, INLINE_ATTRS,
  cleanBlockAttrs, cleanInlineAttrs, openKeys, blockText, parseImageText, pushInline, safeImageUrl, uploadAddress, safeLink, safeAlt,
  isListKind, indentOf, shiftIndent, ORDERED, lineEnd, isLineEnd, breakOf,
} from './clipboard-ir.js';
import { splitTable } from './table-limits.js';
import { joinStruck, suggestedBlocks, suggestedRuns, tabBefore } from './table-lines.js';
import { ListNumbering, numberBlocks } from './list-numbering.js';
import { addAnchors, anchorKey, anchorsInUse, anchorsOf, eachBlock, freshAnchors, hasAnchors, withoutAnchors } from './anchors.js';
import { NOTE_KEY, hasNotes, mapRefs, newNoteId, noteId, plainText, refIds, refRun, splitNotes, withoutNote } from './notes.js';
import { insertNoteBlocks, noteIndexFor, suggestedWith } from './dom/note-index.js';

const endOf = (row) => row.start + row.len;
const caretAt = (pos) => ({ anchor: pos, head: pos });
// What the paragraph around an image or formula can carry.
const ATOM_ATTRS = ['align', 'indent', 'lineheight', 'spacebefore', 'spaceafter'];
const isContainer = (kind) => kind === TABLE || kind === ROW || kind === CELL;

// --- copy

// Set while a whole document is read for an export that can say what is
// suggested (see rangeToClipIR), and while a copy is, to leave out what is
// struck. A copy never carries suggestions.
let suggestions = false;
// Set while a cut is read for the document it is from (see dom/cut-comments.js).
let comments = false;

function runsOf(row, a, b) {
  const inlines = [];
  let off = 0;
  for (const span of row.spans) {
    const [len, , marks, attrs] = span;
    const s = Math.max(off, a);
    const e = Math.min(off + len, b, row.len);
    off += len;
    if (e <= s) continue;
    const clean = cleanInlineAttrs(attrs, suggestions);
    const own = clean && suggestions ? withoutStale(marks | 0, clean) : clean;
    pushInline(inlines, row.text.slice(s, e), marks | 0, comments && attrs?.comment ? { ...own, comment: attrs.comment } : own);
  }
  return inlines;
}

// Puts what is suggested about a block, `{ ins, del, split, join }` and the
// `was-<format>` of its kind and attributes, in its IR.
function withSuggestions(ir, attrs) {
  for (const op of BLOCK_OPS) {
    if (blockAttrValid(op, attrs?.[op])) ir.sug = { ...ir.sug, [op]: attrs[op] };
  }
  return ir;
}

function leafBlock(row, attrs, a = 0, b = row.len) {
  const ir = blockOf(row, attrs, a, b);
  for (const { key } of suggestions ? blockChanges(row) : []) ir.sug = { ...ir.sug, [`was-${key}`]: row.attrs[`was-${key}`] };
  return ir;
}

function blockOf(row, attrs, a, b) {
  if (row.atom?.type === 'image' && a === 0 && b === row.len) {
    const img = parseImageText(row.text);
    const src = img && (safeImageUrl(img.src) ?? uploadAddress(img.src));
    const link = safeLink(atomLink(row), true);
    const change = suggestions && textChanges(0, row.spans[0]?.[3]).find((c) => c.key === 'link');
    const comment = comments && row.spans[0]?.[3]?.comment;
    if (src) return withAttrs({ kind: PARAGRAPH, inlines: [], image: { ...img, src, ...(link && { link }), ...(change && { wasLink: change.value }), ...(comment && { comment }) } }, attrs, ATOM_ATTRS);
  }
  return withAttrs({ kind: row.kind, inlines: runsOf(row, a, b) }, attrs);
}

function withAttrs(block, attrs, keys) {
  const clean = cleanBlockAttrs(attrs, keys);
  if (clean) block.attrs = clean;
  if (suggestions) withSuggestions(block, attrs);
  return block;
}

// Entries of the table starting at flat index `tableIdx`, read in chunks so
// a table costs its own size and never the rest of the document.
function tableEntries(index, tableIdx) {
  const editor = index.editor;
  const count = editor.blockCount();
  const depth = editor.blocks(tableIdx, tableIdx + 1)[0].depth;
  let end = tableIdx + 1;
  // Most tables are small, and a document can have a great many.
  for (let step = 32; ; step *= 2) {
    const chunk = editor.blocks(end, Math.min(count, end + step));
    const stop = chunk.findIndex((e) => e.depth <= depth);
    if (stop >= 0) {
      end += stop;
      break;
    }
    end += chunk.length;
    if (!chunk.length || end >= count) break;
  }
  return { rows: index.rowsBetween(tableIdx, end), end };
}

// Lays rows of cells out as HTML does, each cell in the next free slot of
// its row, and returns the full grid with an empty `covered` placeholder in
// every slot a span covers (the IR's shape). Null when the layout is not a
// clean rectangle, which is how a full-grid table (covered cells present as
// real cells) reads.
function htmlLayout(rows) {
  const out = rows.map(() => []);
  for (let r = 0; r < rows.length; r++) {
    let c = 0;
    for (const cell of rows[r]) {
      while (out[r][c]) c++;
      const cs = Math.max(1, Number(cell.attrs?.colspan ?? 1) | 0);
      const rs = Math.max(1, Number(cell.attrs?.rowspan ?? 1) | 0);
      if (r + rs > rows.length) return null;
      for (let dr = 0; dr < rs; dr++) {
        for (let dc = 0; dc < cs; dc++) {
          if (out[r + dr][c + dc]) return null;
          out[r + dr][c + dc] = dr || dc ? { blocks: [], covered: true } : cell;
        }
      }
      c += cs;
    }
  }
  const width = out[0]?.length ?? 0;
  for (const g of out) {
    if (g.length !== width) return null;
    for (let c = 0; c < width; c++) if (!g[c]) return null;
  }
  return out;
}

// The table at `tableIdx` as IR, with the table row each leaf is in. `range`
// leaves out the text that is not in it.
function readTable(index, tableIdx, range = null) {
  const { rows, end } = tableEntries(index, tableIdx);
  const rowOf = new Map();
  const { trs } = tableCells(rows, 0);
  const grid = trs.map((tr, r) => tr.cells.map((c) => {
    for (const leaf of c.leaves) rowOf.set(leaf.idx, r);
    const leaves = range ? c.leaves.filter((leaf) => endOf(leaf) >= range.from && leaf.start <= range.to) : c.leaves;
    const cell = { blocks: leaves.map((leaf) => leafBlock(leaf, leaf.attrs, ...(range ? [Math.max(0, range.from - leaf.start), Math.min(leaf.len, range.to - leaf.start)] : []))) };
    const span = cleanBlockAttrs(c.row?.attrs, ['colspan', 'rowspan']);
    if (span) cell.attrs = span;
    if (suggestions) withSuggestions(cell, c.row?.attrs);
    return cell;
  }));
  const laid = htmlLayout(grid);
  if (laid) {
    grid.splice(0, grid.length, ...laid);
  } else {
    // An editor without native merges keeps a full grid, with the cells
    // under another cell's span still present. They are marked, so the
    // HTML writer can leave them out as HTML expects.
    const cols = Math.max(0, ...grid.map((g) => g.length));
    for (const g of grid) while (g.length < cols) g.push({ blocks: [] });
    grid.forEach((g, ri) => g.forEach((c, ci) => {
      if (c.covered) return;
      const cs = Number(c.attrs?.colspan ?? 1);
      const rs = Number(c.attrs?.rowspan ?? 1);
      for (let dr = 0; dr < rs; dr++) {
        for (let dc = 0; dc < cs; dc++) {
          const t = grid[ri + dr]?.[ci + dc];
          if ((dr || dc) && t) t.covered = true;
        }
      }
    }));
  }
  for (const g of grid) {
    for (const c of g) {
      // A new cell holds one empty paragraph; IR writes that as no blocks.
      if (c.blocks.length === 1 && isEmptyPara(c.blocks[0])) c.blocks = [];
    }
  }
  const table = { rows: grid };
  const own = cleanBlockAttrs(rows[0].attrs, ['colwidths', 'headerrow', 'dir']);
  if (own?.colwidths) table.colwidths = own.colwidths;
  if (own?.headerrow === 'true') table.headerrow = true;
  if (own?.dir === 'rtl') table.dir = 'rtl';
  const host = cleanBlockAttrs(rows[0].attrs, []);
  if (host) table.attrs = host;
  if (suggestions) {
    withSuggestions(table, rows[0].attrs);
    for (const { key } of blockChanges(rows[0])) table.sug = { ...table.sug, [`was-${key}`]: rows[0].attrs[`was-${key}`] };
    const rowSug = trs.map((tr) => withSuggestions({}, tr.row?.attrs).sug ?? null);
    if (rowSug.some(Boolean)) table.rowSug = rowSug;
  }
  return { block: { kind: TABLE, inlines: [], table }, rowOf, end };
}

// Leaves only rows top..bottom of `table`.
function sliceRows(table, top, bottom) {
  if (top > 0) {
    delete table.headerrow;
    if (table.sug) delete table.sug['was-headerrow'];
  }
  table.rows = table.rows.slice(top, bottom + 1);
  if (table.rowSug) table.rowSug = table.rowSug.slice(top, bottom + 1);
}

// A rectangle of the table at `tableIdx` as clipboard IR: one table of
// rows top..bottom and columns left..right, in grid slots as the editor's
// tableAt lays them out. The rectangle must hold every merged cell it
// touches whole (cellRect in dom/table-grid.js widens it so).
export function tableRectToClipIR(index, tableIdx, rect) {
  const { block } = readTable(index, tableIdx);
  const t = block.table;
  sliceRows(t, rect.top, rect.bottom);
  t.rows = t.rows.map((row) => row.slice(rect.left, rect.right + 1));
  if (t.colwidths) {
    const ws = t.colwidths.split(',');
    if (ws.length > rect.right) t.colwidths = ws.slice(rect.left, rect.right + 1).join(',');
    else delete t.colwidths;
  }
  return withNotes(index, [block]);
}

// Rows [top, bottom] widened until no merged cell sticks out of them. Rows a
// merged cell covers whole hold no text, so nothing else would bring them.
function wholeRows(rows, top, bottom) {
  for (;;) {
    let [t, b] = [top, bottom];
    rows.forEach((row, r) => row.forEach((cell) => {
      const last = r + Math.max(1, Number(cell.attrs?.rowspan ?? 1) | 0) - 1;
      if (cell.covered || last < top || r > bottom) return;
      t = Math.min(t, r);
      b = Math.max(b, last);
    }));
    b = Math.min(b, rows.length - 1);
    if (t === top && b === bottom) return [t, b];
    [top, bottom] = [t, b];
  }
}

// Flat index of the top-level TABLE entry holding a leaf, or -1. Walks
// back in chunks; the containers sit just before their first leaf.
function tableIdxOf(index, row) {
  const editor = index.editor;
  let hi = row.idx;
  for (let step = 8; hi > 0; step *= 4) {
    const lo = Math.max(0, hi - step);
    const entries = editor.blocks(lo, hi);
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].depth === 0) return entries[i].kind === TABLE ? lo + i : -1;
    }
    hi = lo;
  }
  return -1;
}

// Clipboard IR for [from, to). Text outside tables copies block by block,
// clipped at the ends. A selection inside one cell copies as that text; one
// that reaches across cells or out of a table copies the rows it touches,
// whole, as a table. List levels come out relative to the least nested item
// copied, so items taken from deep in a list paste as a list of their own;
// `keepIndent` is for a reader that wants the document as it is, and
// `keepSuggestions` for one that can say what is suggested: runs then keep
// their `ins` and `del`, and blocks and tables come with a `sug` of theirs.
// `clipCells` is for a move: the cells of those rows that are not in the range
// come empty, as their text stays where it is.
export function rangeToClipIR(index, from, to, opts = {}) {
  const was = suggestions;
  suggestions = opts.keepSuggestions ?? was;
  try {
    return withNotes(index, readRange(index, from, to, opts));
  } finally {
    suggestions = was;
  }
}

// `ir`, which was read from the document, with the whole note of each reference
// in it at its end. Of a note whose reference is not in it only the text is.
function withNotes(index, ir) {
  if (!hasNotes(ir)) return ir;
  const ids = refIds(ir);
  const notes = ids.length ? noteIndexFor(index.editor).readNow() : null;
  return [
    ...ir.filter((b) => !ids.includes(noteId(b.attrs))).map(withoutNote),
    ...ids.flatMap((id) => noteIR(index, notes, id)),
  ];
}

const noteIR = (index, notes, id) => notes.note(id).map((e) => index.leafAt(e.start)).map((row) => leafBlock(row, row.attrs));

// Blocks as they are to who copies or moves them: what is struck is left out,
// and what others suggested is text like any other.
export function withoutStruck(blocks) {
  return blocks.filter((block) => !(block.sug ?? block.table?.sug)?.del).map(({ sug, ...block }) => {
    if (block.table) {
      const { sug: own, rowSug, ...table } = block.table;
      const left = withoutLines(table, (r) => rowSug?.[r]?.del, (cell) => cell.sug?.del);
      if (!left) return null;
      left.rows = left.rows.map((row) => row.map(({ sug: mark, ...cell }) => ({ ...cell, blocks: withoutStruck(cell.blocks) })));
      return { ...block, table: left };
    }
    if (!block.inlines) return block;
    const inlines = [];
    for (const run of block.inlines) {
      if (run.attrs?.del) continue;
      const attrs = Object.entries(run.attrs ?? {}).filter(([key]) => key !== 'ins' && !markWas(key));
      pushInline(inlines, run.text, run.marks, attrs.length ? Object.fromEntries(attrs) : null);
    }
    // A line with nothing left of it would be a blank one.
    return block.inlines.length && !inlines.length ? null : { ...block, inlines };
  }).filter(Boolean);
}

// `table` without the rows that `rowGoes` and the columns of the cells that
// `cellGoes`, or null when none are left. Merged cells narrow.
function withoutLines(table, rowGoes, cellGoes) {
  const width = table.rows[0].length;
  // The cell in each slot, and those that go by column.
  const owner = table.rows.map(() => Array(width).fill(null));
  const goes = new Set();
  const stays = new Set();
  const wide = [];
  table.rows.forEach((row, r) => row.forEach((cell, c) => {
    if (cell.covered) return;
    const cs = Math.max(1, Number(cell.attrs?.colspan ?? 1) | 0);
    const rs = Math.max(1, Number(cell.attrs?.rowspan ?? 1) | 0);
    for (let dr = 0; dr < rs && r + dr < table.rows.length; dr++) {
      for (let dc = 0; dc < cs && c + dc < width; dc++) owner[r + dr][c + dc] ??= cell;
    }
    if (cs === 1) (cellGoes(cell) ? goes : stays).add(c);
    else if (cellGoes(cell)) for (let dc = 0; dc < cs; dc++) wide.push(c + dc);
  }));
  for (const c of wide) if (!stays.has(c)) goes.add(c);
  const cols = [...Array(width).keys()].filter((c) => !goes.has(c));
  const rows = [...table.rows.keys()].filter((r) => !rowGoes(r));
  if (!cols.length || !rows.length) return null;
  if (cols.length === width && rows.length === table.rows.length) return { ...table };
  const slots = rows.map((r) => cols.map((c) => owner[r][c]));
  const seen = new Set();
  const out = { ...table };
  out.rows = slots.map((row, r) => row.map((cell, c) => {
    if (!cell) return { blocks: [] };
    if (seen.has(cell)) return { blocks: [], covered: true };
    seen.add(cell);
    const { rowspan, colspan, ...attrs } = cell.attrs ?? {};
    const cs = row.filter((x) => x === cell).length;
    const rs = slots.filter((x) => x[c] === cell).length;
    if (cs > 1) attrs.colspan = String(cs);
    if (rs > 1) attrs.rowspan = String(rs);
    const { attrs: was, ...rest } = cell;
    return Object.keys(attrs).length ? { ...rest, attrs } : rest;
  }));
  const widths = table.colwidths?.split(',');
  if (widths?.length === width) out.colwidths = cols.map((c) => widths[c]).join(',');
  return out;
}

const holdsText = (b) => !!(b.image || b.inlines.some((r) => r.text) || b.table?.rows.some((row) => row.some((c) => c.blocks.some(holdsText))));

// What `read` returns for a copy. Struck text in it would be back, with
// nothing to say that it is to go, so only a copy of nothing else has it.
export function readCopy(read) {
  suggestions = true;
  let ir;
  try {
    ir = withoutStruck(read());
  } finally {
    suggestions = false;
  }
  if (!ir.some(holdsText)) return read();
  const ids = refIds(ir);
  return ir.filter((b) => !noteId(b.attrs) || ids.includes(noteId(b.attrs)));
}

// What `read` returns with the anchors of comments on the runs and pictures.
export function withComments(read) {
  comments = true;
  try {
    return read();
  } finally {
    comments = false;
  }
}

function readRange(index, from, to, { keepIndent = false, clipCells = false } = {}) {
  if (from > to) [from, to] = [to, from];
  if (from === to) return [];
  const editor = index.editor;
  let leaves = index.leavesIn(from, to);
  // A selection ending exactly at a block's start does not include it, only
  // the break before it.
  const [prev, last] = leaves.slice(-2);
  let toNext = false;
  if (last && last.start === to) {
    toNext = !keepIndent && !prev.atom && prev.depth === last.depth && index.cellOf(prev) === index.cellOf(last);
    if (toNext || last.len > 0) leaves = leaves.slice(0, -1);
  }
  if (!leaves.length) return [];
  const attrsOf = new Map();
  const raw = editor.blocks(leaves[0].idx, leaves[leaves.length - 1].idx + 1);
  raw.forEach((e, k) => attrsOf.set(leaves[0].idx + k, e.attrs ?? {}));

  const cellOf = (r) => (r.depth > 0 ? index.cellOf(r) : -1);
  const firstCell = cellOf(leaves[0]);
  const oneCell = firstCell !== -1 && leaves.every((r) => cellOf(r) === firstCell);

  const out = [];
  for (let k = 0; k < leaves.length; k++) {
    const r = leaves[k];
    if (r.depth > 0 && !oneCell) {
      const tableIdx = tableIdxOf(index, r);
      if (tableIdx >= 0) {
        const { block, rowOf, end } = readTable(index, tableIdx, clipCells ? { from, to } : null);
        const first = rowOf.get(r.idx) ?? 0;
        let lastRow = first;
        while (k + 1 < leaves.length && leaves[k + 1].idx < end) {
          k++;
          lastRow = rowOf.get(leaves[k].idx) ?? lastRow;
        }
        const [top, bottom] = wholeRows(block.table.rows, first, lastRow);
        sliceRows(block.table, top, bottom);
        out.push(block);
        continue;
      }
    }
    const a = Math.max(from, r.start) - r.start;
    const b = Math.min(to, endOf(r)) - r.start;
    if (b < a) continue;
    out.push(leafBlock(r, attrsOf.get(r.idx), a, b));
  }
  // Part of one block copies as plain inline text: no list marker, and
  // pasting it never changes the target block's kind.
  if (out.length === 1 && !toNext && !out[0].table && !out[0].image) {
    const r = leaves[0];
    if (from > r.start || to < endOf(r)) {
      out[0].kind = PARAGRAPH;
      delete out[0].attrs;
    }
  }
  keepNumbers(editor, leaves[0], out);
  const levels = keepIndent ? [] : out.filter((b) => isListKind(b.kind)).map(indentOf);
  const base = levels.length ? Math.min(...levels) : 0;
  if (toNext) out.push(lineEnd());
  return base ? out.map((b) => (isListKind(b.kind) ? shiftIndent(b, -base) : b)) : out;
}

// Items copied from the middle of a list still show their numbers in what
// the copy writes, where counting from the first of them would not.
function keepNumbers(editor, first, blocks) {
  if (first.depth !== 0 || first.idx === 0 || !blocks.some((b) => b.kind === ORDERED)) return;
  const before = new ListNumbering(editor.listsBefore(first.idx, 0x1ff));
  const alone = numberBlocks(blocks);
  blocks.forEach((b, i) => {
    if (b.image || b.table || !isListKind(b.kind)) return before.end();
    const number = before.item(b.kind, indentOf(b), b.attrs?.start);
    if (number !== alone[i]) b.number = number;
  });
}

// --- paste

export function setKindAndAttrs(ctx, pos, kind, attrs) {
  const { editor } = ctx;
  const idx = editor.blockAt(pos);
  const [cur] = editor.blocks(idx, idx + 1);
  if (!cur || isContainer(cur.kind)) return;
  if (kind !== undefined && cur.kind !== kind) editor.setBlockKind(pos, pos, kind, ctx.author, ctx.now());
  if (typeof editor.setBlockAttr !== 'function') return;
  const have = cur.attrs ?? {};
  const suggested = [have, attrs ?? {}].flatMap((of) => Object.keys(of).filter(blockWas));
  for (const key of new Set([...FLOW_BLOCK_ATTRS, ...openKeys(have), ...openKeys(attrs), ...suggested])) {
    const want = attrs?.[key] ?? null;
    if ((have[key] ?? null) !== want) editor.setBlockAttr(pos, pos, key, want, ctx.author, ctx.now());
  }
}

function applyRuns(ctx, pos, inlines) {
  const { editor } = ctx;
  const canAttr = typeof editor.setMarkAttr === 'function';
  for (const run of inlines) {
    const end = pos + run.text.length;
    const m = run.marks | 0;
    if (m && end > pos) {
      for (const bit of ALL_MARK_BITS) if (m & bit) editor.toggleMark(pos, end, bit, true, ctx.author, ctx.now());
    }
    if (canAttr && run.attrs && end > pos) {
      for (const key of [...INLINE_ATTRS, ...openKeys(run.attrs)]) {
        if (run.attrs[key] != null) editor.setMarkAttr(pos, end, key, run.attrs[key], ctx.author, ctx.now());
      }
      // Only a file this editor exported and what was cut here have these.
      for (const key of ['ins', 'del', 'comment', ...Object.keys(run.attrs).filter(markWas)]) {
        if (run.attrs[key]) editor.setMarkAttr(pos, end, key, run.attrs[key], ctx.author, ctx.now());
      }
    }
    pos = end;
  }
}


// An image or formula: its paragraph can hold nothing else, or its pattern
// reads as source text.
const isAtom = (block, { atoms }) =>
  !!block.image || (block.kind === PARAGRAPH && !!atomOf({ kind: PARAGRAPH, text: blockText(block), attrs: block.attrs ?? {} }, atoms));

// Pastes flow blocks (no tables) at `pos` in one text edit, then sets kinds,
// block attributes and marks on top. Returns the end position.
//
// The first block joins the block the caret is in and the host's tail joins
// the last block, as in every editor. Kinds: a block with kind undefined
// (plain text) takes the host's kind, so lines pasted into a list stay list
// items (Word, Docs), and so does a paragraph that comes first. Any other kind
// of the first block wins only at the start of the host, when the host is
// empty or more blocks follow. After a pasted table the first block joins nothing (`afterTable`),
// so unless it is also the last, its kind always wins.
function pasteFlow(ctx, pos, blocks, afterTable = false) {
  const { editor, index } = ctx;
  const host = index.leafAt(pos);
  if (!host || !blocks.length) return pos;
  blocks = blocks.slice();
  // An empty first or last block splits the line, so no text joins an atom,
  // and no line of a listing leaves the others for a sentence.
  const inProse = !host.atom && editor.blocks(host.idx, host.idx + 1)[0].kind !== CODE;
  const listing = (a, b) => inProse && blocks[a]?.kind === CODE && blocks[b]?.kind === CODE;
  const last = blocks.length - 1;
  const headSplit = pos > host.start && (host.atom ? pos >= endOf(host) : isAtom(blocks[0], index) || listing(0, 1));
  const tailSplit = host.atom ? pos <= host.start && !isLineEnd(blocks[last]) : pos < endOf(host) && (isAtom(blocks[last], index) || listing(last - 1, last));
  if (headSplit) blocks.unshift(lineEnd());
  if (tailSplit) blocks.push(lineEnd());

  const [hostEntry] = editor.blocks(host.idx, host.idx + 1);
  const hostKind = host.atom ? PARAGRAPH : hostEntry.kind;
  // A line that takes the host's shape takes neither its tick nor its number.
  const { start: hostStart, ...hostAttrs } = hostEntry.attrs ?? {};
  if (hostKind === TASK) hostAttrs.checked = 'false';
  // Like Enter, a new line beside the host does not take these on: they can
  // say which one block this is.
  for (const key of [...openKeys(hostAttrs), 'was-start', 'was-checked']) delete hostAttrs[key];
  const hostEmpty = host.len === 0;
  // Pasted into a list, items nest from the level of the item they land in.
  const firstItem = isListKind(hostKind) ? blocks.find((b) => isListKind(b.kind)) : null;
  const shift = firstItem ? indentOf(hostEntry) - indentOf(firstItem) : 0;
  if (shift) blocks = blocks.map((b) => (isListKind(b.kind) ? shiftIndent(b, shift) : b));
  const n = blocks.length;
  // Whole lines in front of the host, which stays as it is.
  const ahead = n > 1 && !hostEmpty && pos === host.start && isLineEnd(blocks[n - 1]);
  const texts = blocks.map(blockText);
  editor.applyEdit(pos, pos, texts.join('\n'), ctx.author, ctx.now(), 0, {});

  const startIdx = editor.blockAt(pos);
  const rows = editor.blocks(startIdx, startIdx + n);
  const starts = [];
  const wants = [];
  for (let i = 0; i < n && rows[i]; i++) {
    const b = blocks[i];
    starts.push(i === 0 ? pos : rows[i].pos);
    if (isAtom(b, index)) wants.push({ kind: PARAGRAPH, attrs: cleanBlockAttrs(b.attrs, ATOM_ATTRS) });
    else if (ahead && i === n - 1) wants.push({ kind: hostKind, attrs: hostEntry.attrs });
    else if (ahead && i === 0) wants.push(b.kind === undefined ? { kind: hostKind, attrs: hostAttrs } : { kind: b.kind, attrs: b.attrs });
    else if (i > 0) wants.push(b.kind === undefined ? { kind: hostKind, attrs: hostAttrs } : { kind: b.kind, attrs: b.attrs });
    // Most programs wrap what is copied in paragraphs, which say nothing
    // about the bullet or heading the first of them is to fill.
    else if (hostEmpty && (n === 1 || hostKind !== PARAGRAPH) && !afterTable && b.kind === PARAGRAPH && !host.atom) {
      wants.push({ kind: hostKind, attrs: hostKind === PARAGRAPH ? { ...hostEntry.attrs, ...b.attrs } : hostEntry.attrs });
    } else if (pos === host.start && b.kind !== undefined && (hostEmpty || (n > 1 && (afterTable || b.kind !== PARAGRAPH)))) {
      // The number the empty item was given stays, unless the paste brings one.
      wants.push({ kind: b.kind, attrs: hostEmpty && hostStart && b.kind === hostKind ? { start: hostStart, ...b.attrs } : b.attrs });
    } else wants.push(null);
  }
  // What goes into a note is part of it, and nothing else is.
  const note = noteOf(host);
  wants.forEach((want, i) => {
    if (want) wants[i] = { ...want, attrs: { ...withoutNote(want).attrs, ...(note && { [NOTE_KEY]: note }) } };
  });
  applyBlockShapes(ctx, rows, starts, texts, wants);
  // A place that a link leads to is where the words are that it had: the host's
  // at the end of what went in front of them, and those of a first block that
  // merged into the host in the host.
  const words = pos === host.start && !hostEmpty ? starts.length - 1 : 0;
  if (words && !wants[0]) {
    for (const name of anchorsOf(hostEntry.attrs)) editor.setBlockAttr(starts[0], starts[0], anchorKey(name), null, ctx.author, ctx.now());
  }
  if (words || wants[0]) addAnchors(ctx, starts[words], hostEntry.attrs);
  addAnchors(ctx, starts[0], blocks[0].attrs);
  // The break in front of the host is in front of the new lines now, and the
  // rest of what is suggested about it is its own.
  for (const op of ahead ? ['ins', 'del'] : []) {
    if (!hostEntry.attrs?.[op]) continue;
    editor.setBlockAttr(starts[0], starts[0], op, null, ctx.author, ctx.now());
    editor.setBlockAttr(starts[n - 1], starts[n - 1], op, hostEntry.attrs[op], ctx.author, ctx.now());
  }
  // A block the file said was suggested, unless it merged into the line
  // the paste landed on.
  for (let i = 0; i < starts.length; i++) {
    const { sug } = blocks[i];
    if (!sug || (i === 0 && !wants[0])) continue;
    for (const op of [...BLOCK_OPS, ...Object.keys(sug).filter(blockWas)]) if (sug[op]) editor.setBlockAttr(starts[i], starts[i], op, sug[op], ctx.author, ctx.now());
  }
  let end = pos;
  for (let i = 0; i < starts.length; i++) {
    const { image, inlines } = blocks[i];
    if (image || isAtom(blocks[i], index)) {
      const { link, wasLink, comment } = image ?? { comment: inlines[0]?.attrs?.comment };
      const attrs = { ...(link && { link }), ...(wasLink && { 'was-link': wasLink }), ...(comment && { comment }) };
      if (Object.keys(attrs).length) applyRuns(ctx, starts[i], [{ text: texts[i], attrs }]);
    } else applyRuns(ctx, starts[i], inlines);
    end = starts[i] + texts[i].length;
  }
  return end;
}

// Sets kinds and block attributes on freshly pasted sibling blocks. Runs
// of neighbours that need the same change share one range call: each call
// costs the core a pass over its block tree, so a 2000-line paste would
// otherwise spend seconds here.
function applyBlockShapes(ctx, rows, starts, texts, wants) {
  const { editor } = ctx;
  const canAttr = typeof editor.setBlockAttr === 'function';
  const batch = (needs, value, apply) => {
    let i = 0;
    while (i < wants.length) {
      if (!needs(i)) {
        i++;
        continue;
      }
      const v = value(i);
      let j = i;
      while (j + 1 < wants.length && needs(j + 1) && value(j + 1) === v) j++;
      apply(starts[i], starts[j] + texts[j].length, v);
      i = j + 1;
    }
  };
  batch(
    (i) => wants[i] && wants[i].kind !== undefined && !isContainer(rows[i].kind) && rows[i].kind !== wants[i].kind,
    (i) => wants[i].kind,
    (a, b, kind) => editor.setBlockKind(a, b, kind, ctx.author, ctx.now()),
  );
  if (!canAttr) return;
  const isName = (key) => anchorsOf({ [key]: '' }).length > 0;
  const ownKeys = (attrs) => [...openKeys(attrs).filter((key) => !isName(key)), ...Object.keys(attrs ?? {}).filter(blockWas)];
  const own = wants.flatMap((w, i) => (w ? [...ownKeys(w.attrs), ...ownKeys(rows[i].attrs)] : []));
  for (const key of new Set([...FLOW_BLOCK_ATTRS, ...own])) {
    const want = (i) => wants[i].attrs?.[key] ?? null;
    batch(
      (i) => wants[i] && !isContainer(rows[i].kind) && (rows[i].attrs?.[key] ?? null) !== want(i),
      want,
      (a, b, v) => editor.setBlockAttr(a, b, key, v, ctx.author, ctx.now()),
    );
  }
  // Each block has names of its own, so there is no range to set one on.
  wants.forEach((want, i) => {
    if (!want || isContainer(rows[i].kind)) return;
    for (const name of anchorsOf(rows[i].attrs)) {
      if (want.attrs?.[anchorKey(name)] == null) editor.setBlockAttr(starts[i], starts[i], anchorKey(name), null, ctx.author, ctx.now());
    }
    addAnchors(ctx, starts[i], want.attrs, rows[i].attrs ?? {});
  });
}

// Puts what is suggested about the rows and columns of `table` on the one at
// `tableIdx` that was built from it.
function markLines(ctx, tableIdx, table) {
  if (!table.rowSug && !table.rows.some((row) => row.some((cell) => cell.sug))) return;
  const { editor } = ctx;
  const set = (part, sug) => {
    for (const op of ['ins', 'del']) if (sug?.[op]) editor.setBlockAttrAt(part.index, op, sug[op], ctx.author, ctx.now());
  };
  const [{ pos }] = editor.blocks(tableIdx, tableIdx + 1);
  const { rows, cells } = tableParts(editor, editor.tableAt(pos));
  rows.forEach((row, r) => set(row, table.rowSug?.[r]));
  for (const cell of cells) set(cell, table.rows[cell.row]?.[cell.col]?.sug);
}

// Inserts a table built from IR right before the top-level leaf `before`,
// fills its cells and returns `before`'s new content start.
function insertTableBefore(ctx, before, table) {
  const { editor, index } = ctx;
  const [entry] = editor.blocks(before.idx, before.idx + 1);
  const keepKind = entry.kind;
  const keepAttrs = entry.attrs ?? {};
  const rows = table.rows.length;
  const cols = table.rows[0].length;
  let at;
  if (index.model === 'newline') {
    // The mock turns the line holding `at` into the first cell, so the
    // table gets a fresh line of its own.
    editor.applyEdit(before.start, before.start, '\n', ctx.author, ctx.now(), 0);
    at = before.start;
  } else {
    at = before.start - 1;
  }
  const spanOf = (cell, key) => Math.max(1, parseInt(cell.attrs?.[key], 10) || 1);
  // A core with native merges builds them with the table. They are attributes
  // where the editor cannot merge (the mock keeps the full grid).
  const merges = [];
  table.rows.forEach((row, r) => row.forEach((src, c) => {
    const [rs, cs] = [spanOf(src, 'rowspan'), spanOf(src, 'colspan')];
    if (!src.covered && (rs > 1 || cs > 1)) merges.push(r, c, rs, cs);
  }));
  editor.insertTable(at, rows, cols, ctx.author, ctx.now(), new Uint32Array(merges));
  const native = index.model !== 'newline' && typeof editor.tableAt === 'function' ? editor.tableAt(at) : null;
  let tableIdx;
  // The flat index of the cell at a slot of the pasted table.
  let cellIdx;
  if (native) {
    tableIdx = native.index;
    const idxAt = new Map(native.cells.map((cell) => [cell.row * cols + cell.col, cell.index]));
    cellIdx = (r, c) => idxAt.get(r * cols + c);
  } else {
    const fresh = findFreshTable(editor, at, rows, cols, 'paste');
    ({ tableIdx } = fresh);
    cellIdx = (r, c) => fresh.model.grid[r][c] && tableIdx + fresh.model.grid[r][c].entryIdx;
  }
  const canAttrAt = typeof editor.setBlockAttrAt === 'function';
  if (canAttrAt && table.headerrow) editor.setBlockAttrAt(tableIdx, 'headerrow', 'true', ctx.author, ctx.now());
  if (canAttrAt && table.dir) editor.setBlockAttrAt(tableIdx, 'dir', table.dir, ctx.author, ctx.now());
  if (canAttrAt && table.colwidths) editor.setBlockAttrAt(tableIdx, 'colwidths', table.colwidths, ctx.author, ctx.now());
  const setOwn = (idx, attrs) => {
    if (canAttrAt) for (const key of openKeys(attrs)) editor.setBlockAttrAt(idx, key, attrs[key], ctx.author, ctx.now());
  };
  setOwn(tableIdx, table.attrs);
  for (const op of ['ins', 'del', 'was-headerrow']) {
    if (canAttrAt && table.sug?.[op]) editor.setBlockAttrAt(tableIdx, op, table.sug[op], ctx.author, ctx.now());
  }
  const cells = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const abs = cellIdx(r, c);
      const src = table.rows[r][c];
      if (abs === undefined || src.covered) continue;
      setOwn(abs, src.attrs);
      if (src.blocks.length) cells.push({ abs, blocks: src.blocks });
      if (native || !canAttrAt) continue;
      for (const key of ['rowspan', 'colspan']) {
        if (spanOf(src, key) > 1) editor.setBlockAttrAt(abs, key, String(spanOf(src, key)), ctx.author, ctx.now());
      }
    }
  }
  // Last cell first, so filling one never moves the cells still to fill.
  for (let k = cells.length - 1; k >= 0; k--) {
    const { abs, blocks } = cells[k];
    const [leaf] = editor.blocks(abs + 1, abs + 2);
    pasteFlow(ctx, leaf.pos, blocksForCell(index, blocks, true));
  }
  if (canAttrAt && typeof editor.tableAt === 'function') markLines(ctx, tableIdx, table);
  // `before` is the first top-level entry after the table.
  const count = editor.blockCount();
  let idx = tableIdx + 1;
  while (idx < count) {
    const chunk = editor.blocks(idx, Math.min(count, idx + 256));
    const k = chunk.findIndex((e) => e.depth === 0);
    if (k >= 0) {
      idx += k;
      break;
    }
    idx += chunk.length;
  }
  const after = index.rowAt(idx);
  if (!after) return editor.len();
  setKindAndAttrs(ctx, after.start, keepKind, keepAttrs);
  return after.start;
}

// A table needs a top-level leaf to go in front of. In the middle of a
// line, the line splits and the table goes between the halves (Docs); at
// a line's end, an empty paragraph after the table gives somewhere to type.
function pasteTable(ctx, pos, table) {
  const { editor, index } = ctx;
  const leaf = index.leafAt(pos);
  if (!leaf) return pos;
  const [entry] = editor.blocks(leaf.idx, leaf.idx + 1);
  let before = leaf;
  if (leaf.len === 0 && !leaf.atom) {
    setKindAndAttrs(ctx, leaf.start, PARAGRAPH, null);
  } else if (pos > leaf.start) {
    const atEnd = pos >= endOf(leaf) || leaf.atom;
    const at = atEnd ? endOf(leaf) : pos;
    const len = editor.len();
    editor.applyEdit(at, at, '\n', ctx.author, ctx.now(), 0);
    const next = at + (editor.len() - len);
    if (atEnd) setKindAndAttrs(ctx, next, PARAGRAPH, null);
    else setKindAndAttrs(ctx, next, entry.kind, withoutAnchors(entry.attrs));
    before = index.leafAt(next);
  }
  return insertTableBefore(ctx, before, table);
}

// Everything as one run of inline content: blocks joined by line breaks,
// table cells by tabs. An image leaves its name, linked where it can be.
export function flattenToBlock(ir) {
  if (ir.length > 1 && isLineEnd(ir[ir.length - 1])) ir = ir.slice(0, -1);
  const inlines = [];
  const lineBreak = () => {
    if (inlines.length) pushInline(inlines, SOFT_BREAK, 0, null);
  };
  for (const b of ir) {
    if (breakOf(b)) continue;
    if (b.image) {
      const link = safeLink(b.image.src);
      const name = safeAlt(b.image.alt);
      if (name) lineBreak();
      pushInline(inlines, name, 0, link ? { link } : null);
      continue;
    }
    if (b.table) {
      const { rows, sug, rowSug } = b.table;
      rows.forEach((row, r) => {
        lineBreak();
        const line = [];
        const cells = row.filter((c) => !c.covered);
        cells.forEach((c, i) => {
          if (i) line.push({ text: '\t', marks: 0, attrs: tabBefore(cells, i) });
          line.push(...suggestedRuns(flattenToBlock(c.blocks).inlines, c.sug));
        });
        for (const run of suggestedRuns(line, { ...sug, ...rowSug?.[r] })) pushInline(inlines, run.text, run.marks, run.attrs ?? null);
      });
      continue;
    }
    lineBreak();
    for (const run of b.inlines) pushInline(inlines, run.text, run.marks | 0, run.attrs ?? null);
  }
  return { kind: undefined, inlines };
}

// `ir` as blocks a table cell can hold. The core's cells hold any flow
// block, so only a nested table changes: each row becomes a line of its
// cells joined by tabs, and a row of one cell that cell's own blocks. A mock
// cell is one line: `whole` says the paste is all it will hold, the one case
// where that line can be an image.
function blocksForCell(index, ir, whole, oneLine = index.model === 'newline') {
  if (oneLine) return whole && ir.length === 1 && ir[0].image ? ir : [flattenToBlock(ir)];
  // Nor is there a new page inside a table.
  ir = ir.filter((b) => breakOf(b) !== 'page-break');
  const out = [];
  const struck = [];
  for (const b of ir) {
    if (!b.table) {
      out.push(b);
      struck.push(null);
      continue;
    }
    b.table.rows.forEach((row, r) => {
      const sug = { ...b.table.sug, ...b.table.rowSug?.[r] };
      const cells = row.filter((c) => !c.covered);
      let lines;
      let del = sug.del ?? null;
      if (cells.length === 1) {
        lines = suggestedBlocks(blocksForCell(index, suggestedBlocks(cells[0].blocks, cells[0].sug), whole, oneLine), sug);
        del ??= cells[0].sug?.del ?? null;
      } else {
        const isText = (x) => !x.image;
        const line = { ...b, table: { rows: [cells.map((c) => ({ ...c, blocks: c.blocks.filter(isText) }))] } };
        lines = suggestedBlocks([
          { kind: PARAGRAPH, inlines: flattenToBlock([line]).inlines },
          ...cells.flatMap((c) => suggestedBlocks(c.blocks.filter((x) => x.image), c.sug)),
        ], sug);
      }
      out.push(...lines);
      for (const x of lines) struck.push(x.image ? null : del);
    });
  }
  return struck.some(Boolean) ? joinStruck(out, struck) : out;
}

// The URL a paste over selected text should link that text to, or null when
// the paste should replace it: the clipboard holds more than one URL, or the
// selection is itself a URL, code, an image, or more than one block.
export function urlToLink(index, from, to, ir) {
  if (from > to) [from, to] = [to, from];
  if (from === to || ir.length !== 1 || !ir[0].inlines || ir[0].image || ir[0].table) return null;
  if (typeof index.editor.setMarkAttr !== 'function') return null;
  const url = safeLink(blockText(ir[0]));
  if (!url || /\s/.test(url)) return null;
  const leaf = index.leafAt(from);
  if (!leaf || leaf.atom || leaf.kind === CODE || from < leaf.start || to > endOf(leaf)) return null;
  const selected = leaf.text.slice(from - leaf.start, to - leaf.start);
  return !selected.trim() || safeLink(selected) ? null : url;
}

// `ir` with what it takes from the text around it, `format` ({ marks, attrs }).
// Plain text looks as if it was typed there, as in Word and Google Docs. All of
// it stays within a comment that goes on around it, which would be about two
// pieces of text otherwise.
function inPlace(ir, { marks, attrs }) {
  const { comment } = attrs;
  const look = Object.fromEntries(Object.entries(attrs).filter(([key]) => INLINE_ATTRS.includes(key) || openKeys(attrs).includes(key)));
  if (!marks && !comment && !Object.keys(look).length) return ir;
  return ir.map((b) => {
    if (!b.inlines?.length || b.kind === CODE) return b;
    return { ...b, inlines: b.inlines.map((run) => {
      const plain = b.kind === undefined && !run.marks && !run.attrs;
      const own = plain ? look : run.attrs;
      return { ...run, marks: plain ? marks : run.marks, attrs: comment ? { comment, ...own } : own };
    }) };
  });
}

// The format that text typed over [from, to) would have: `replaced`, or that of
// the text at `pos` where the range has none to give.
function formatAt({ editor, armed }, host, pos, replaced) {
  const none = host.atom || host.kind === CODE || typeof editor.markAttrsAt !== 'function';
  if (none) return { marks: 0, attrs: {} };
  const here = replaced ?? (host.len ? { marks: editor.marksAt(pos), attrs: editor.markAttrsAt(pos) } : { marks: 0, attrs: {} });
  const { link, comment } = here.attrs;
  return {
    marks: armed?.marks ?? here.marks,
    attrs: armed?.attrs ? { ...(link && { link }), ...(comment && { comment }), ...armed.attrs } : here.attrs,
  };
}

// The same for text with references. Each gets an id of its own, or two places
// would share a note, and its note goes where the order of the references has
// it. In a note itself a reference has nowhere to lead to: what its note says
// stands there in brackets.
function pasteWithNotes(ctx, from, to, ir) {
  const { editor, index } = ctx;
  const { body, notes } = splitNotes(ir);
  const have = noteIndexFor(editor).readNow();
  for (const n of notes) if (!n.blocks.length) n.blocks = noteIR(index, have, n.id).map(withoutNote);
  const text = new Map(notes.map((n) => [n.id, plainText(n.blocks)]));
  const host = index.leafAt(Math.min(from, to));
  if (host && noteOf(host)) {
    const said = (id) => text.get(id).replace(/\s+/g, ' ').trim();
    const flat = mapRefs(body, (run, id) => (said(id) ? [withoutNote({ ...run, text: `[${said(id)}]` })] : []));
    return pasteBody(ctx, from, to, flat);
  }
  return withUndoGroup(editor, () => {
    const { refs } = have.shape;
    // What is moved goes away first, and its note waits for it.
    const waits = (n) => !refs.has(n.id) && have.shape.notes.has(n.id) && plainText(noteIR(index, have, n.id)) === text.get(n.id);
    const ids = new Map(notes.map((n) => [n.id, waits(n) ? n.id : newNoteId(n.endnote)]));
    const fresh = notes.filter((n) => ids.get(n.id) !== n.id);
    const res = pasteBody(ctx, from, to, mapRefs(body, (run, id) => [{ ...run, attrs: refRun(ids.get(id), run.attrs).attrs }]));
    if (!res) return res;
    const seq = editor.changeSeq();
    for (const endnote of [false, true]) {
      const some = fresh.filter((n) => n.endnote === endnote).map((n) => ({ id: ids.get(n.id), blocks: blocksForCell(index, n.blocks, false, false) }));
      if (some.length) pasteNotes(ctx, some, endnote);
    }
    const [anchor, head] = editor.mapPositions([res.anchor, res.head], seq, -1);
    return { ...res, anchor, head };
  });
}

function pasteNotes(ctx, notes, endnote) {
  const { editor, author } = ctx;
  const refs = noteIndexFor(editor).readNow().refs();
  const at = refs.find((r) => r.id === notes[0].id)?.pos;
  // A table cell of the mock can have dropped them.
  if (at === undefined) return;
  const blocks = notes.flatMap(({ id, blocks: own }) => (own.length ? own : [{ kind: PARAGRAPH, inlines: [] }]).map((b) => ({ ...b, id })));
  const texts = blocks.map(blockText);
  const rows = insertNoteBlocks(ctx, at, endnote, texts);
  const starts = rows.map((r) => r.start);
  applyBlockShapes(ctx, rows, starts, texts, blocks.map((b) => ({
    kind: b.kind ?? PARAGRAPH, attrs: { ...withoutAnchors(isAtom(b, ctx.index) ? cleanBlockAttrs(b.attrs, ATOM_ATTRS) : b.attrs), [NOTE_KEY]: b.id },
  })));
  const ins = ctx.suggest ? suggestedWith(ctx, notes[0].id) : null;
  blocks.forEach((b, i) => {
    const sug = ins ? { ins } : b.sug ?? {};
    for (const [op, value] of Object.entries(sug)) if (value) editor.setBlockAttr(starts[i], starts[i], op, value, author, ctx.now());
    if (b.image?.link) applyRuns(ctx, starts[i], [{ text: texts[i], attrs: { link: b.image.link } }]);
    else if (!b.image) applyRuns(ctx, starts[i], b.inlines);
    if (ins && !b.image && texts[i]) editor.setMarkAttr(starts[i], starts[i] + texts[i].length, 'ins', ins, author, ctx.now());
  });
}

// Pastes IR over [from, to) as one undo step and returns the caret after
// it, for DomView._run. `ctx` is the view's command context. What the range
// loses is what typing over it would delete: cells empty, tables stay.
export function pasteIR(ctx, from, to, ir) {
  return (hasNotes(ir) ? pasteWithNotes : pasteBody)(ctx, from, to, ir);
}

function pasteBody(ctx, from, to, ir) {
  if (ctx.suggest) return ir.length ? suggestPaste(ctx, from, to, (plain, at) => pasteBody(plain, at, at, ir)) : null;
  const { editor, index } = ctx;
  if (from > to) [from, to] = [to, from];
  if (!ir.length) return null;
  return withUndoGroup(editor, () => {
    const over = from < to;
    const replaced = over ? replacedFormat(index, from, to) : null;
    let pos = over ? clearRange(ctx, from, to) : from;
    const host = index.leafAt(pos);
    if (!host) return null;
    // Text put between two blocks' sentinels would be in no block.
    pos = Math.max(host.start, Math.min(pos, endOf(host)));
    if (hasAnchors(ir)) {
      const { live, empty } = anchorsInUse(editor);
      ir = freshAnchors(ir, live);
      // What was cut from a line and is put in elsewhere takes its name along.
      for (const b of eachBlock(ir)) {
        for (const name of anchorsOf(b.attrs)) {
          for (const at of empty.get(name) ?? []) editor.setBlockAttr(at, at, anchorKey(name), null, ctx.author, ctx.now());
        }
      }
    }
    ir = inPlace(ir, formatAt(ctx, host, pos, replaced));
    const note = noteOf(host);
    if (note || (host.depth > 0 && index.cellOf(host) !== -1)) {
      const blocks = note ? blocksForCell(index, ir, false, false) : blocksForCell(index, ir, host.len === 0);
      if (!over && (!blocks.length || (blocks.length === 1 && !blockText(blocks[0])))) return null;
      return caretAt(pasteFlow(ctx, pos, blocks));
    }
    let flow = [];
    let afterTable = false;
    const flushFlow = (beforeTable) => {
      // Between the last of these blocks and what is left of the line comes
      // the table, so they do not join. A lone first block does join the
      // line's start, and pasteTable splits the line behind it; a blank one
      // would be the empty paragraph a table takes the place of.
      const last = flow[flow.length - 1];
      if (beforeTable && last && (afterTable || flow.length > 1 || !blockText(last))) flow.push(lineEnd());
      if (flow.length) pos = pasteFlow(ctx, pos, flow, afterTable);
      flow = [];
    };
    for (const b of ir) {
      if (b.table && b.table.rows.length && b.table.rows[0].length) {
        flushFlow(true);
        for (const table of splitTable(b.table)) pos = pasteTable(ctx, pos, table);
        afterTable = true;
      } else if (!b.table && (b.inlines || b.image)) {
        flow.push(b);
      }
    }
    flushFlow(false);
    return caretAt(pos);
  });
}

// Paste into a code block reads only the plain text, as in every editor
// with code blocks: formatting has no meaning there.
export function pastesAsPlain(index, pos) {
  const leaf = index.leafAt(pos);
  return !!leaf && leaf.kind === CODE && !leaf.atom;
}
