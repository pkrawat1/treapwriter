// What the table toolbar and the right-click menu offer, computed from the
// selection each time so both always act on the cells the user sees.
import { tableHere, columnsFromRight, resizeColumns } from './table-grid.js';
import { canMerge, mergeRect, splitCell, toggleHeaderRow, isHeaderRow, runTableEdit, changeTable, setColumnWidths } from './table-commands.js';
import { insertParagraphBeside } from './commands.js';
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

// Deletes rows (or columns) from..to as one undo step.
function deleteLines(view, grid, op, from, to, cross) {
  if (from === to) return view.tableOp(op, from, cross);
  return runTableEdit(view, (ctx) => changeTable(ctx, op, grid.open, from, to, cross));
}

// What the table UI offers at the selection: rows and columns go around
// the selected cells (or the caret's cell), deletes take every row or
// column they touch, as in Google Docs. Null outside a table. Reads
// view.sel as it is: the toolbar updates mid-render, when the DOM selection
// is stale, so callers acting on a click sync it first. `shape` is the view's
// tableShape(), to tell only what is offered: with it none may be run.
export function tableActions(view, shape = null) {
  const st = view.cells.state();
  const here = st ? { grid: st.grid, cell: st.h } : shape ?? tableHere(view.editor, view.sel.head);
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

// Moves the border after the column of the caret, or before the last one, for
// who has no pointer to drag it with.
function stepWidth(view, grid, cell, by) {
  const cols = [...view.tableShape().el.tpwColgroup.children].map((c) => c.getBoundingClientRect().width);
  const right = cell.col + cell.colspan - 1;
  const last = right === cols.length - 1;
  const dx = by * 0.05 * cols.reduce((a, b) => a + b, 0);
  const widths = resizeColumns(cols, last ? cell.col - 1 : right, last ? -dx : dx).map((w) => Math.max(1, Math.round(w)));
  return runTableEdit(view, (ctx) => setColumnWidths(ctx, grid, widths), true);
}

// The right-click menu's actions: the bar's, new lines beside the table and the width of a column.
// Between two tables, or above one that starts the document, there may be no
// line to put the caret on and add them from.
export function tableMenuActions(view) {
  const actions = tableActions(view);
  if (!actions) return null;
  const st = view.cells.state();
  const { grid, cell = st.h } = st ?? tableHere(view.editor, view.sel.head);
  const beside = (below) => () => view._run((ctx) => insertParagraphBeside(ctx, grid, below), 'block');
  const at = actions.findIndex((a) => a.id === 'delete-row');
  actions.splice(at, 0,
    // The mock keeps no line in front of a table on its first one.
    { id: 'para-above', label: t('table.paraAbove'), disabled: view.model === 'newline' && grid.index === 0, run: beside(false) },
    { id: 'para-below', label: t('table.paraBelow'), run: beside(true) });
  if (typeof view.editor.tableSetColumnWidths === 'function' && cell.colspan < grid.width && view.tableShape()?.el.tpwRow.idx === grid.index) {
    actions.push(
      { id: 'col-wider', label: t('table.wider'), run: () => stepWidth(view, grid, cell, 1) },
      { id: 'col-narrower', label: t('table.narrower'), run: () => stepWidth(view, grid, cell, -1) },
    );
  }
  return actions;
}

// What is said when `action` was done.
export function saidOf(view, action) {
  if (view.mode === 'suggest') {
    // The notice that these are not suggested says that they were done.
    return ['merge', 'split', 'col-wider', 'col-narrower'].includes(action.id) ? '' : t('suggest.made', action.label);
  }
  if (action.id === 'header') return t(action.checked ? 'table.headerOff' : 'table.headerOn');
  return t('table.done', action.input?.label ?? action.label);
}

// The action ids and labels in order, for building controls before any
// table exists.
tableActions.labels = () => Object.keys(KEYS).map((id) => ({ id, ...labels(id) }));
