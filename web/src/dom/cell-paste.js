// Paste that spreads over table cells like Google Docs and Sheets: a block
// of tab/newline separated text or an HTML table fills cells from a top-left
// cell, growing the table through the native row and column ops, and repeats
// over a larger cell selection; one value fills every selected cell. The
// whole thing is one undo step, and undo brings the cell selection back. What
// would make the table too large to type in stays out, and a
// `tpw-cells-left-out` event says how much that was.
import { cellContent, cellAtSlot, tableHere, cellHolding } from './table-grid.js';
import { canMerge, splitCell } from './table-commands.js';
import { growTable, tableParts } from './suggest-tables.js';
import { deleteRange } from './commands.js';
import { pasteIR, setKindAndAttrs } from '../clipboard-paste.js';
import { withUndoGroup } from '../undo-group.js';
import { PARAGRAPH, pushInline } from '../clipboard-ir.js';
import { MAX_COLS, maxRows } from '../table-limits.js';
import { noteId, refIds } from '../notes.js';

const hasContent = (blocks) => blocks.some((b) => b.image || (b.inlines && b.inlines.some((r) => r.text)));

// IR to rows of cells. Each cell is a list of IR blocks, or null for a slot
// a merged cell covers. `spans` lists the merged cells. `fromTable` tells an
// HTML table from tab separated text; rich text is one value however many
// blocks or tabs it has. Null when the IR is neither: a table mixed with
// other content, several tables, or an image.
export function clipMatrix(ir) {
  const blocks = ir.slice();
  const empty = (b) => !b.table && !b.image && !hasContent([b]);
  while (blocks.length > 1 && empty(blocks[blocks.length - 1])) blocks.pop();
  const tables = blocks.filter((b) => b.table);
  if (tables.length) {
    if (blocks.length !== 1 || !tables[0].table.rows.length) return null;
    const spans = [];
    const rows = tables[0].table.rows.map((row, r) => row.map((c, col) => {
      if (c.covered) return null;
      const rowspan = Math.max(1, Number(c.attrs?.rowspan ?? 1) | 0);
      const colspan = Math.max(1, Number(c.attrs?.colspan ?? 1) | 0);
      if (rowspan > 1 || colspan > 1) spans.push({ row: r, col, rowspan, colspan });
      return c.blocks.filter((b) => !b.table);
    }));
    return { rows, spans, fromTable: true };
  }
  if (blocks.some((b) => b.image || !b.inlines)) return null;
  if (blocks.some((b) => b.kind !== undefined)) return { rows: [[blocks]], spans: [], fromTable: false };
  const rows = blocks.map((b) => {
    const cells = [[]];
    for (const run of b.inlines) {
      run.text.split('\t').forEach((part, i) => {
        if (i) cells.push([]);
        if (part) pushInline(cells[cells.length - 1], part, run.marks | 0, run.attrs ?? null);
      });
    }
    return cells.map((inlines) => (inlines.length ? [{ kind: undefined, inlines }] : []));
  });
  // A spreadsheet has tabs on every line or, for one column, on none. Prose
  // has one here and there.
  if (rows.some((r) => r.length > 1) && rows.some((r) => r.length === 1)) return { rows: [[blocks]], spans: [], fromTable: false };
  return { rows, spans: [], fromTable: false };
}

const lastRow = (c) => c.row + c.rowspan - 1;
const lastCol = (c) => c.col + c.colspan - 1;

// Splits every merged cell touching `rect`. One left merged would take only
// the first of the values meant for its slots, or stick out of the paste.
function splitTouching(ctx, grid, rect) {
  if (!canMerge(ctx.editor)) return grid;
  let g = grid;
  const { table, rows, cells } = tableParts(ctx.editor, grid);
  // Without suggestions about rows or columns nothing tells the new cells
  // apart, and all go in one call. Each takes a read of the whole table.
  if (![table, ...rows, ...cells].some(({ attrs }) => attrs.ins || attrs.del) && !ctx.suggest) {
    const split = ctx.editor.tableSplitCells(grid.open, rect.top, rect.left, rect.bottom, rect.right, ctx.author, ctx.now());
    return split ? ctx.editor.tableAt(grid.open) : grid;
  }
  for (;;) {
    const c = g.cells.find((x) => (x.rowspan > 1 || x.colspan > 1)
      && x.row <= rect.bottom && lastRow(x) >= rect.top && x.col <= rect.right && lastCol(x) >= rect.left);
    if (!c || splitCell(ctx, g, c) === null) return g;
    g = ctx.editor.tableAt(grid.open);
  }
}

// Merges the clip's own merged cells in every repeat of it, cut off where a
// repeat meets the edge of `rect`. In suggest mode they stay apart, as
// rejecting the pasted text would not take a merge back.
function mergeSpans(ctx, open, rect, clip, height, width) {
  if (!canMerge(ctx.editor) || ctx.suggest || !clip.spans.length) return;
  const rects = [];
  for (let top = rect.top; top <= rect.bottom; top += height) {
    for (let left = rect.left; left <= rect.right; left += width) {
      for (const s of clip.spans) {
        const [r, c] = [top + s.row, left + s.col];
        const bottom = Math.min(r + s.rowspan, top + height, rect.bottom + 1) - 1;
        const right = Math.min(c + s.colspan, left + width, rect.right + 1) - 1;
        if (bottom < r || right < c || (bottom === r && right === c)) continue;
        rects.push(r, c, bottom, right);
      }
    }
  }
  ctx.editor.tableMergeRects(open, new Uint32Array(rects), ctx.author, ctx.now());
}

function writeCell(ctx, cell, blocks, fromTable) {
  const r = cellContent(ctx.index, cell);
  if (hasContent(blocks)) {
    pasteIR(ctx, r.from, r.to, blocks);
    return;
  }
  if (r.to > r.from) deleteRange(ctx, r.from, r.to);
  // An empty cell of a table is a plain one. A bullet left behind would also
  // count as content when the cell is merged into its neighbour.
  if (fromTable) setKindAndAttrs(ctx, r.from, PARAGRAPH, null);
}

// Handles a paste of `ir` when it should spread over cells; true when it
// did. The view's own paste takes everything else.
export function pasteIntoCells(view, clip) {
  const ir = clip.filter((b) => !noteId(b.attrs));
  const notes = new Map();
  for (const b of clip) if (noteId(b.attrs)) notes.set(noteId(b.attrs), [...(notes.get(noteId(b.attrs)) ?? []), b]);
  const v = view;
  const editor = v.editor;
  if (typeof editor.tableAt !== 'function' || typeof editor.tableInsertRow !== 'function') return false;
  const m = clipMatrix(ir);
  if (!m) return false;
  const st = v.cells.state();
  let grid;
  let rect;
  if (st) {
    ({ grid, rect } = st);
  } else {
    const here = tableHere(editor, v.sel.head);
    if (!here) return false;
    const other = cellHolding(here.grid, v.sel.anchor);
    if (other !== here.cell) return false;
    grid = here.grid;
    const c = here.cell;
    rect = { top: c.row, left: c.col, bottom: c.row + c.rowspan - 1, right: c.col + c.colspan - 1 };
  }
  const nRows = m.rows.length;
  const nCols = m.rows.reduce((n, r) => Math.max(n, r.length), 0);
  const single = nRows === 1 && nCols === 1;
  // At a caret only a grid spreads: a single value, or lines with no tabs,
  // go into the cell itself.
  if (!st && (single || (!m.fromTable && nCols === 1))) return false;
  const fill = st && single;
  const height = Math.max(nRows, st ? rect.bottom - rect.top + 1 : 0);
  const width = Math.max(nCols, st ? rect.right - rect.left + 1 : 0);
  const target = fill ? rect : { top: rect.top, left: rect.left, bottom: rect.top + height - 1, right: rect.left + width - 1 };

  // A table that is over a limit already keeps its size.
  const maxWidth = Math.max(grid.width, Math.min(target.right + 1, MAX_COLS));
  const maxHeight = Math.max(grid.rows.length, Math.min(target.bottom + 1, maxRows(maxWidth)));
  const leftOut = { rows: Math.max(0, rect.top + nRows - maxHeight), cols: Math.max(0, rect.left + nCols - maxWidth) };

  const selected = fill ? st.cells : null;
  const done = v._run((ctx) => withUndoGroup(editor, () => {
    const writes = [];
    if (fill) {
      for (const c of selected) writes.push({ cell: c, blocks: m.rows[0][0] ?? [] });
    } else {
      const g = splitTouching(ctx, growTable(ctx, grid, Math.min(target.bottom + 1, maxHeight), Math.min(target.right + 1, maxWidth)), target);
      target.bottom = Math.min(target.bottom, g.rows.length - 1);
      target.right = Math.min(target.right, g.width - 1);
      for (const cell of g.cells) {
        if (cell.row < target.top || cell.row > target.bottom || cell.col < target.left || cell.col > target.right) continue;
        const blocks = m.rows[(cell.row - target.top) % nRows][(cell.col - target.left) % nCols];
        // A line of text shorter than the others leaves its last cells alone.
        if (blocks !== undefined) writes.push({ cell, blocks: blocks ?? [] });
      }
    }
    // Last cell first, so a write never moves the cells still to fill.
    for (const w of writes.sort((a, b) => b.cell.open - a.cell.open)) writeCell(ctx, w.cell, [...w.blocks, ...refIds(w.blocks).flatMap((id) => notes.get(id) ?? [])], m.fromTable);
    if (!fill) mergeSpans(ctx, grid.open, target, m, nRows, nCols);
    const first = cellAtSlot(editor.tableAt(grid.open), target.top, target.left);
    return first ? { anchor: first.pos, head: first.pos } : null;
  }), 'paste');
  if (!done) return true;
  if (leftOut.rows || leftOut.cols) v.root.dispatchEvent(new CustomEvent('tpw-cells-left-out', { bubbles: true, detail: leftOut }));
  const g2 = editor.tableAt(grid.open);
  const a = g2 && cellAtSlot(g2, target.top, target.left);
  const h = g2 && cellAtSlot(g2, target.bottom, target.right);
  if (a && h && a !== h) v.cells.select(a.pos, h.pos, true);
  return true;
}
