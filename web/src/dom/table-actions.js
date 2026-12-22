// What the table toolbar and the right-click menu offer, computed from the
// selection each time so both always act on the cells the user sees.
import { tableHere } from './table-grid.js';
import { canMerge, mergeRect, splitCell, toggleHeaderRow, isHeaderRow, runTableEdit } from './table-commands.js';
import { insertParagraphBeside } from './commands.js';
import { nativeTableOp } from '../table-native.js';
import { withUndoGroup } from '../undo-group.js';

// Deletes rows (or columns) from..to as one undo step, last first so the
// indexes still to go stay put. The table's open position survives every
// delete but the one that takes the table.
function deleteLines(view, grid, op, from, to, cross) {
  if (from === to) return view.tableOp(op, from, cross);
  return runTableEdit(view, (ctx) => withUndoGroup(ctx.editor, () => {
    let caret = null;
    for (let k = to; k >= from; k--) caret = nativeTableOp(ctx.editor, op, grid.open, k, cross, ctx.author, ctx.now());
    return caret;
  }));
}

// What the table UI offers at the selection: rows and columns go around
// the selected cells (or the caret's cell), deletes take every row or
// column they touch, as in Google Docs. Null outside a table. Reads
// view.sel as it is: the toolbar updates mid-render, when the DOM selection
// is stale, so callers acting on a click sync it first.
export function tableActions(view) {
  const st = view.cells.state();
  const here = st ? { grid: st.grid, cell: st.h } : tableHere(view.editor, view.sel.head);
  if (!here) return null;
  const { grid, cell } = here;
  const rect = st?.rect ?? { top: cell.row, left: cell.col, bottom: cell.row + cell.rowspan - 1, right: cell.col + cell.colspan - 1 };
  const merges = canMerge(view.editor);
  return [
    { id: 'row-above', short: 'Row above', label: 'Insert row above', run: () => view.tableOp('insertRow', rect.top, rect.left) },
    { id: 'row-below', short: 'Row below', label: 'Insert row below', run: () => view.tableOp('insertRow', rect.bottom + 1, rect.left) },
    { id: 'col-left', short: 'Col left', label: 'Insert column left', run: () => view.tableOp('insertCol', rect.left, rect.top) },
    { id: 'col-right', short: 'Col right', label: 'Insert column right', run: () => view.tableOp('insertCol', rect.right + 1, rect.top) },
    { id: 'delete-row', short: 'Delete row', label: rect.bottom > rect.top ? 'Delete rows' : 'Delete row', run: () => deleteLines(view, grid, 'deleteRow', rect.top, rect.bottom, rect.left) },
    { id: 'delete-col', short: 'Delete col', label: rect.right > rect.left ? 'Delete columns' : 'Delete column', run: () => deleteLines(view, grid, 'deleteCol', rect.left, rect.right, rect.top) },
    { id: 'delete-table', short: 'Delete table', label: 'Delete table', run: () => view.tableOp('deleteTable', 0) },
    {
      id: 'merge', short: 'Merge', label: 'Merge cells', hidden: !merges, disabled: !st || st.cells.length < 2,
      run: () => runTableEdit(view, (ctx) => mergeRect(ctx, grid, rect)),
    },
    {
      id: 'split', short: 'Split', label: 'Split cell', hidden: !merges, disabled: cell.rowspan === 1 && cell.colspan === 1,
      run: () => runTableEdit(view, (ctx) => splitCell(ctx, grid, cell)),
    },
    {
      id: 'header', short: 'Header', label: 'Header row', checked: isHeaderRow(grid),
      run: () => runTableEdit(view, (ctx) => toggleHeaderRow(ctx, grid), true),
    },
  ];
}

// The right-click menu's actions: the bar's, and new lines beside the table.
// Between two tables, or above one that starts the document, there may be no
// line to put the caret on and add them from.
export function tableMenuActions(view) {
  const actions = tableActions(view);
  if (!actions) return null;
  const { grid } = view.cells.state() ?? tableHere(view.editor, view.sel.head);
  const beside = (below) => () => view._run((ctx) => insertParagraphBeside(ctx, grid, below), 'block');
  const at = actions.findIndex((a) => a.id === 'delete-row');
  actions.splice(at, 0,
    // The mock keeps no line in front of a table on its first one.
    { id: 'para-above', label: 'Insert paragraph above', disabled: view.model === 'newline' && grid.index === 0, run: beside(false) },
    { id: 'para-below', label: 'Insert paragraph below', run: beside(true) });
  return actions;
}

// The action ids and labels in order, for building controls before any
// table exists.
tableActions.ids = [
  ['row-above', 'Row above', 'Insert row above'], ['row-below', 'Row below', 'Insert row below'],
  ['col-left', 'Col left', 'Insert column left'], ['col-right', 'Col right', 'Insert column right'],
  ['delete-row', 'Delete row', 'Delete row'], ['delete-col', 'Delete col', 'Delete column'],
  ['delete-table', 'Delete table', 'Delete table'], ['merge', 'Merge', 'Merge cells'],
  ['split', 'Split', 'Split cell'], ['header', 'Header', 'Header row'],
].map(([id, short, label]) => ({ id, short, label }));
