// Table edits the cell selection, toolbar, context menu and column resizer
// share. Each takes the view's command context ({ editor, index, author,
// now }) so node tests can run them on either backend without a DOM, and
// returns where the caret goes, or null when nothing changed.
import { cellContents, cellsInRect, cellAtSlot } from './table-grid.js';
import { deleteRange } from './commands.js';
import { nativeTableOp } from '../table-native.js';
import { withUndoGroup } from '../undo-group.js';
import { keepingPage } from './page-attr.js';
import { suggestTableChange, carryColumns, dropMixedMarks, splitBesideSuggestions, setHeaderRow, unmarked } from './suggest-tables.js';

// Whether the editor can merge cells. The mock keeps a full grid and has no
// merges (see its native table ops), so it says so and the UI hides them.
export function canMerge(editor) {
  return typeof editor.tableMergeCells === 'function' && editor.canMergeCells !== false;
}

// Runs one of table-native.js's ops in the table at `pos` on rows or columns
// from..to, as { caret, keep }: where the caret goes, and whether the
// selection stays as it was instead. Null when nothing changed.
export function changeTable(ctx, op, pos, from, to = from, cross = 0) {
  const { editor } = ctx;
  const grid = typeof editor.tableAt === 'function' ? editor.tableAt(pos) : null;
  if (!grid) return null;
  return withUndoGroup(editor, () => {
    if (ctx.suggest) return suggestTableChange(ctx, op, grid, pos, from, to, cross);
    // Last first, so the indexes still to go stay put. The table's open
    // position survives every delete but the one that takes the table.
    let caret = null;
    if (op === 'deleteRow') caret = nativeTableOp(editor, op, from === to ? pos : grid.open, from, cross, ctx.author, ctx.now(), to - from + 1);
    else for (let k = to; k >= from; k--) caret = nativeTableOp(editor, op, from === to ? pos : grid.open, k, cross, ctx.author, ctx.now());
    if (op === 'insertRow') carryColumns(ctx, grid.open, Math.min(from, grid.rows.length));
    return { caret };
  });
}

// Empties every cell in `cells` as one undo step, last cell first so the
// earlier ranges stay put. A cell keeps one empty paragraph, as after
// selecting its text and deleting it.
export function clearCells(ctx, cells) {
  const ranges = cellContents(ctx.index, cells).filter((r) => r.to > r.from);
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
  return withUndoGroup(ctx.editor, () => {
    dropMixedMarks(ctx, grid, rect);
    const at = ctx.editor.tableMergeCells(grid.cells[0].pos, rect.top, rect.left, rect.bottom, rect.right, ctx.author, ctx.now());
    if (at < 0) return null;
    unmarked(ctx, grid, 'merge');
    return at;
  });
}

export function splitCell(ctx, grid, cell) {
  if (!canMerge(ctx.editor) || (cell.rowspan === 1 && cell.colspan === 1)) return null;
  return withUndoGroup(ctx.editor, () => {
    const at = splitBesideSuggestions(ctx, grid, cell);
    if (at < 0) return null;
    unmarked(ctx, grid, 'split');
    return at;
  });
}

export function isHeaderRow(grid) {
  return grid.attrs?.headerrow === 'true';
}

export function toggleHeaderRow(ctx, grid) {
  if (typeof ctx.editor.tableSetHeaderRow !== 'function') return null;
  return setHeaderRow(ctx, grid, !isHeaderRow(grid)) ? grid.cells[0].pos : null;
}

export function setColumnWidths(ctx, grid, widths) {
  if (typeof ctx.editor.tableSetColumnWidths !== 'function') return null;
  if (!ctx.editor.tableSetColumnWidths(grid.cells[0].pos, widths, ctx.author, ctx.now())) return null;
  unmarked(ctx, grid, 'widths');
  return grid.cells[0].pos;
}

// The cell at slot (r, c) once an edit has moved things, found again from
// a position before every change (the table's first cell starts there).
export function cellAfter(editor, firstCellPos, r, c) {
  const grid = editor.tableAt(firstCellPos);
  return grid ? cellAtSlot(grid, r, c) : null;
}

// Runs `fn(ctx)` as one view-level undo step that may move the caret, like
// the view's own tableOp: `fn` returns the caret, or what changeTable does,
// or null for no change, and `keepSel` keeps the selection where it was
// (attribute-only edits).
export function runTableEdit(view, fn, keepSel = false) {
  if (view.readOnly) return false;
  const before = view._selBefore();
  const res = keepingPage(view.editor, view.authorId(), () => fn(view._ctx()));
  if (res === null || res === undefined) return false;
  const caret = res.caret ?? res;
  const after = keepSel || res.keep ? before : { anchor: caret, head: caret };
  view.history.record({ before, after });
  view._afterHistory(after, 'block');
  return true;
}
