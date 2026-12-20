// Paste that spreads over table cells like Google Docs and Sheets: a block
// of tab/newline separated text or an HTML table fills cells from a top-left
// cell, growing the table through the native row and column ops, and one
// value pasted over a multi-cell selection fills every selected cell. The
// whole thing is one undo step, and undo brings the cell selection back.
import { cellContent, cellAtSlot, tableHere, cellHolding } from './table-grid.js';
import { deleteRange } from './commands.js';
import { nativeTableOp } from '../table-native.js';
import { pasteIR } from '../clipboard-paste.js';
import { withUndoGroup } from '../undo-group.js';
import { pushInline } from '../clipboard-ir.js';

// Pasting a million-row sheet would spend minutes in table ops; the rest
// is dropped, as the clipboard already holds far more than a table can show.
const MAX_ROWS = 500;
const MAX_COLS = 50;

const hasContent = (blocks) => blocks.some((b) => b.image || (b.inlines && b.inlines.some((r) => r.text)));

// IR to rows of cells. Each cell is a list of IR blocks, or null for a slot
// a merged cell covers (left alone). `fromTable` tells an HTML table from
// text that happens to contain tabs. Null when the IR is not a grid: a table
// mixed with other content, or several tables.
export function clipMatrix(ir) {
  const blocks = ir.slice();
  const empty = (b) => !b.table && !b.image && !hasContent([b]);
  while (blocks.length > 1 && empty(blocks[blocks.length - 1])) blocks.pop();
  const tables = blocks.filter((b) => b.table);
  if (tables.length) {
    if (blocks.length !== 1 || !tables[0].table.rows.length) return null;
    const rows = tables[0].table.rows.map((row) => row.map((c) => (c.covered ? null : c.blocks.filter((b) => !b.table))));
    return { rows, fromTable: true };
  }
  if (blocks.some((b) => b.image || !b.inlines)) return null;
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
  return { rows, fromTable: false };
}

function growTable(ctx, grid, needRows, needCols) {
  let g = grid;
  while (g.rows.length < Math.min(needRows, MAX_ROWS)) {
    nativeTableOp(ctx.editor, 'insertRow', g.open, g.rows.length, 0, ctx.author, ctx.now());
    g = ctx.editor.tableAt(grid.open);
  }
  while (g.width < Math.min(needCols, MAX_COLS)) {
    nativeTableOp(ctx.editor, 'insertCol', g.open, g.width, 0, ctx.author, ctx.now());
    g = ctx.editor.tableAt(grid.open);
  }
  return g;
}

function writeCell(ctx, cell, blocks) {
  const r = cellContent(ctx.index, cell);
  if (hasContent(blocks)) pasteIR(ctx, r.from, r.to, blocks);
  else if (r.to > r.from) deleteRange(ctx, r.from, r.to);
}

// Handles a paste of `ir` when it should spread over cells; true when it
// did. The view's own paste takes everything else.
export function pasteIntoCells(view, ir) {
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
  const nRows = Math.min(m.rows.length, MAX_ROWS);
  const nCols = Math.min(Math.max(...m.rows.map((r) => r.length)), MAX_COLS);
  const single = nRows === 1 && nCols === 1;
  // At a caret only a grid spreads: a single value, or lines with no tabs,
  // go into the cell as inline text, as before.
  if (!st && (single || (!m.fromTable && nCols === 1))) return false;
  const fill = st && single;
  const target = fill ? rect : { top: rect.top, left: rect.left, bottom: rect.top + nRows - 1, right: rect.left + nCols - 1 };

  const selected = fill ? st.cells : null;
  const done = v._run((ctx) => withUndoGroup(editor, () => {
    const g = fill ? grid : growTable(ctx, grid, target.bottom + 1, target.right + 1);
    const writes = new Map();
    if (fill) {
      for (const c of selected) writes.set(c.index, { cell: c, blocks: m.rows[0][0] ?? [] });
    } else {
      for (let i = 0; i < nRows; i++) {
        for (let j = 0; j < nCols; j++) {
          const blocks = m.rows[i][j];
          if (blocks == null) continue;
          const cell = cellAtSlot(g, rect.top + i, rect.left + j);
          if (cell && !writes.has(cell.index)) writes.set(cell.index, { cell, blocks });
        }
      }
    }
    // Last cell first, so a write never moves the cells still to fill.
    for (const w of [...writes.values()].sort((a, b) => b.cell.open - a.cell.open)) writeCell(ctx, w.cell, w.blocks);
    const first = cellAtSlot(editor.tableAt(grid.open), target.top, target.left);
    return first ? { anchor: first.pos, head: first.pos } : null;
  }), 'paste');
  if (!done) return true;
  const g2 = editor.tableAt(grid.open);
  const a = g2 && cellAtSlot(g2, target.top, target.left);
  const h = g2 && cellAtSlot(g2, target.bottom, target.right);
  if (a && h && a !== h) v.cells.select(a.pos, h.pos, true);
  return true;
}
