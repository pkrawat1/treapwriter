// What the table toolbar and the right-click menu offer, computed from the
// selection each time so both always act on the cells the user sees.
import { tableHere, columnsFromRight } from './table-grid.js';
import { canMerge, mergeRect, splitCell, toggleHeaderRow, isHeaderRow, runTableEdit } from './table-commands.js';
import { insertParagraphBeside } from './commands.js';
import { nativeTableOp } from '../table-native.js';
import { withUndoGroup } from '../undo-group.js';
import { t } from './phrases.js';

// Action id to phrase keys: the bar's short label, the menu's long one, and
// the long one for several rows or columns.
const KEYS = {
  'row-above': ['table.rowAboveShort', 'table.rowAbove'],
  'row-below': ['table.rowBelowShort', 'table.rowBelow'],
  'col-left': ['table.colLeftShort', 'table.colLeft'],
  'col-right': ['table.colRightShort', 'table.colRight'],
  'delete-row': ['table.deleteRowShort', 'table.deleteRow', 'table.deleteRows'],
  'delete-col': ['table.deleteColShort', 'table.deleteCol', 'table.deleteCols'],
  'delete-table': ['table.deleteTableShort', 'table.deleteTable'],
  merge: ['table.mergeShort', 'table.merge'],
  split: ['table.splitShort', 'table.split'],
  header: ['table.headerShort', 'table.header'],
};

const labels = (id, several = false) => ({ short: t(KEYS[id][0]), label: t(KEYS[id][several ? 2 : 1]) });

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
  // Left and right are as on screen.
  const [left, right] = columnsFromRight(grid) ? [rect.right + 1, rect.left] : [rect.left, rect.right + 1];
  return [
    { id: 'row-above', ...labels('row-above'), run: () => view.tableOp('insertRow', rect.top, rect.left) },
    { id: 'row-below', ...labels('row-below'), run: () => view.tableOp('insertRow', rect.bottom + 1, rect.left) },
    { id: 'col-left', ...labels('col-left'), run: () => view.tableOp('insertCol', left, rect.top) },
    { id: 'col-right', ...labels('col-right'), run: () => view.tableOp('insertCol', right, rect.top) },
    { id: 'delete-row', ...labels('delete-row', rect.bottom > rect.top), run: () => deleteLines(view, grid, 'deleteRow', rect.top, rect.bottom, rect.left) },
    { id: 'delete-col', ...labels('delete-col', rect.right > rect.left), run: () => deleteLines(view, grid, 'deleteCol', rect.left, rect.right, rect.top) },
    { id: 'delete-table', ...labels('delete-table'), run: () => view.tableOp('deleteTable', 0) },
    {
      id: 'merge', ...labels('merge'), hidden: !merges, disabled: !st || st.cells.length < 2,
      run: () => runTableEdit(view, (ctx) => mergeRect(ctx, grid, rect)),
    },
    {
      id: 'split', ...labels('split'), hidden: !merges, disabled: cell.rowspan === 1 && cell.colspan === 1,
      run: () => runTableEdit(view, (ctx) => splitCell(ctx, grid, cell)),
    },
    {
      id: 'header', ...labels('header'), checked: isHeaderRow(grid),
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
    { id: 'para-above', label: t('table.paraAbove'), disabled: view.model === 'newline' && grid.index === 0, run: beside(false) },
    { id: 'para-below', label: t('table.paraBelow'), run: beside(true) });
  return actions;
}

// The action ids and labels in order, for building controls before any
// table exists.
tableActions.labels = () => Object.keys(KEYS).map((id) => ({ id, ...labels(id) }));
