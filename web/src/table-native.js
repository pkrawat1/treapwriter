// The toolbar's row, column and table ops through the editor's native table
// API, which edits the table in place: cells the op leaves alone keep their
// marks, attributes and authorship, and the op is one undo step that
// restores the table exactly. table-ops.js rebuilds the table from plain
// cell text instead, so it stays the fallback for editors without the API.
//
// `at` and `cross` mean what they mean to table-ops.js: the row or column
// to act on (insertions may name one past the end), and the caret's other
// coordinate. The caret lands where table-ops.js puts it, in the inserted
// or following row or column at `cross`, so the toolbar and Tab behave the
// same on either path. Returns the caret, or null when the editor has no
// native ops or `pos` is outside every table. 'deleteRow' takes `count` rows
// from `at` on.
export function nativeTableOp(editor, op, pos, at, cross, author, timeMs, count = 1) {
  if (typeof editor.tableAt !== 'function') return null;
  const g = editor.tableAt(pos);
  if (!g) return null;
  const rows = g.rows.length;
  const cols = g.width;
  const i = Math.max(0, at | 0);
  const x = Math.max(0, cross | 0);
  let caret;
  let focus;
  switch (op) {
    case 'insertRow':
      caret = editor.tableInsertRow(pos, Math.min(i, rows - 1), i >= rows, author, timeMs);
      focus = [Math.min(i, rows), x];
      break;
    case 'insertCol':
      caret = editor.tableInsertColumn(pos, Math.min(i, cols - 1), i >= cols, author, timeMs);
      focus = [x, Math.min(i, cols)];
      break;
    case 'deleteRow':
      caret = editor.tableDeleteRows(pos, i, i + count - 1, author, timeMs);
      focus = [Math.min(i, rows - count - 1), x];
      break;
    case 'deleteCol':
      caret = editor.tableDeleteColumn(pos, Math.min(i, cols - 1), author, timeMs);
      focus = [x, Math.min(i, cols - 2)];
      break;
    case 'deleteTable':
      caret = editor.tableDelete(pos, author, timeMs);
      return caret < 0 ? pos : caret;
    default:
      return null;
  }
  if (caret < 0) return pos;
  const after = editor.tableAt(caret);
  const cell = after?.cells.find(
    (c) => focus[0] >= c.row && focus[0] < c.row + c.rowspan && focus[1] >= c.col && focus[1] < c.col + c.colspan,
  );
  return cell ? cell.pos : caret;
}
