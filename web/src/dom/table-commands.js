// Table edits the cell selection, toolbar, context menu and column resizer
// share. Each takes the view's command context ({ editor, index, author,
// now }) so node tests can run them on either backend without a DOM, and
// returns where the caret goes, or null when nothing changed.
import { cellContent, cellsInRect, cellAtSlot } from './table-grid.js';
import { deleteRange } from './commands.js';
import { withUndoGroup } from '../undo-group.js';

// Whether the editor can merge cells. The mock keeps a full grid and has no
// merges (see its native table ops), so it says so and the UI hides them.
export function canMerge(editor) {
  return typeof editor.tableMergeCells === 'function' && editor.canMergeCells !== false;
}

// Empties every cell in `cells` as one undo step, last cell first so the
// earlier ranges stay put. A cell keeps one empty paragraph, as after
// selecting its text and deleting it.
export function clearCells(ctx, cells) {
  const ranges = cells.map((c) => cellContent(ctx.index, c)).filter((r) => r.to > r.from);
  if (!ranges.length) return null;
  ranges.sort((a, b) => b.from - a.from);
  withUndoGroup(ctx.editor, () => {
    for (const r of ranges) deleteRange(ctx, r.from, r.to);
  });
  return ranges[ranges.length - 1].from;
}

// Merges the rectangle into its top-left cell, which takes the others'
// content. Returns the end of the merged content.
export function mergeRect(ctx, grid, rect) {
  if (!canMerge(ctx.editor) || cellsInRect(grid, rect).length < 2) return null;
  const at = ctx.editor.tableMergeCells(grid.cells[0].pos, rect.top, rect.left, rect.bottom, rect.right, ctx.author, ctx.now());
  return at < 0 ? null : at;
}

export function splitCell(ctx, grid, cell) {
  if (!canMerge(ctx.editor) || (cell.rowspan === 1 && cell.colspan === 1)) return null;
  const at = ctx.editor.tableSplitCell(cell.pos, cell.row, cell.col, ctx.author, ctx.now());
  return at < 0 ? null : at;
}

export function isHeaderRow(grid) {
  return grid.attrs?.headerrow === 'true';
}

export function toggleHeaderRow(ctx, grid) {
  if (typeof ctx.editor.tableSetHeaderRow !== 'function') return null;
  return ctx.editor.tableSetHeaderRow(grid.cells[0].pos, !isHeaderRow(grid), ctx.author, ctx.now()) ? grid.cells[0].pos : null;
}

export function setColumnWidths(ctx, grid, widths) {
  if (typeof ctx.editor.tableSetColumnWidths !== 'function') return null;
  return ctx.editor.tableSetColumnWidths(grid.cells[0].pos, widths, ctx.author, ctx.now()) ? grid.cells[0].pos : null;
}

// The cell at slot (r, c) once an edit has moved things, found again from
// a position before every change (the table's first cell starts there).
export function cellAfter(editor, firstCellPos, r, c) {
  const grid = editor.tableAt(firstCellPos);
  return grid ? cellAtSlot(grid, r, c) : null;
}

// Runs `fn(ctx)` as one view-level undo step that may move the caret, like
// the view's own tableOp: `fn` returns the caret, or null for no change,
// and `keepSel` keeps the selection where it was (attribute-only edits).
export function runTableEdit(view, fn, keepSel = false) {
  if (view.readOnly) return false;
  const before = view._selBefore();
  const caret = fn(view._ctx());
  if (caret === null || caret === undefined) return false;
  const after = keepSel ? before : { anchor: caret, head: caret };
  view.history.record({ before, after });
  view._afterHistory(after, 'block');
  return true;
}
