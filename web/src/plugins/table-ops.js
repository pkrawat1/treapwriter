// Table structural ops (insert/delete row/col, delete table) for the table
// widget plugin (Task 7). Spec §2's documented v1 trade-off: the core has no
// native row/col ops, so every op except deleteTable REBUILDS the whole
// table inside one undo group (delete the old span, insertTable the new
// shape, refill preserved cell text) — one undo() reverses the whole
// structural op, but preserved cell TEXT is re-attributed to the ACTING
// author: `tableModel`'s grid carries text only (no per-cell authorship), so
// there is nothing to preserve even if we wanted to. Core-native row/col ops
// are the documented follow-up that removes this trade-off.
import { TABLE, ROW, CELL, PARAGRAPH } from '../canvas/layout.js';

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function gridTexts(model) {
  return model.grid.map((row) => row.map((cell) => (cell ? cell.text : '')));
}

// The table's first cell's CURRENT content-start position, derived from
// islandCharRange without touching the doc — used by the delete ops' no-op
// paths (rows===1 / cols===1), where nothing is rebuilt so there is no fresh
// insert position to report instead. Mirrors computeIslandCharRange's own
// doc-start asymmetry (view.js): firstIdx===0 has no leading separator to
// skip past (the table's first cell starts exactly at `from`); every other
// position does — that separator IS `from` itself under the opening-token
// model (mock-editor.js's spliceKinds doc comment), so the first cell's
// content starts one past it.
function firstCellStart(v, firstIdx, span) {
  const { from } = v.islandCharRange(firstIdx, span);
  return firstIdx === 0 ? from : from + 1;
}

// Shared rebuild-in-undo-group algorithm (spec §2, "Structural ops (v1):
// rebuild-in-undo-group"): delete the table's whole char range, insertTable
// the new shape, refill preserved cell text — all inside one undo group, so
// a single undo() reverses everything.
//
// islandCharRange's `from` deliberately folds the island's LEADING separator
// into the deleted range ("the separator BEFORE the island, folding it into
// the deletion" — view.js's doc comment), so that separator must be
// reinstated before the fresh table goes in, or the fresh table's first cell
// glues onto whatever precedes the island — verified directly: a literal
// `insertTable(from, ...)` (the brief's stated "insert point is `from`
// clamped to the new doc length", taken without qualification) merges the
// preceding block's text into the new first cell (e.g. 'x' + table becomes
// one "xa" cell instead of 'x' staying its own block). Folding the missing
// separator into the SAME edit as the delete — replacing [from,to) with
// '\n' instead of '' whenever firstIdx!==0 — costs one fewer undo entry than
// a separate follow-up insert and recreates exactly the missing boundary,
// attributed to the acting author (a brand-new character, same as
// everything else this rebuild creates). firstIdx===0 needs no bridge:
// computeIslandCharRange's own doc-start case already has no leading
// separator to restore, so `from` is already the correct insert point there.
function rebuild(v, model, firstIdx, newRows) {
  const editor = v.editor;
  const author = v.authorId();
  const now = Date.now();
  const rows = newRows.length;
  const cols = rows ? newRows[0].length : 0;

  editor.beginUndoGroup();
  const { from, to } = v.islandCharRange(firstIdx, model.span);
  const bridge = firstIdx === 0 ? '' : '\n';
  editor.applyEdit(from, to, bridge, author, now);
  const insertAt = Math.min(from + bridge.length, editor.len());
  editor.insertTable(insertAt, rows, cols, author, now);

  // Fresh cells from insertTable are always empty single-line entries
  // starting contiguously at insertAt, row-major (cell k's content-start is
  // insertAt+k while it stays empty — insertTable's own inserted text is
  // exactly (n-1) newlines joined between n empty cells, verified against
  // mock-editor.js's insertTable). Filling back-to-front (last cell first)
  // means each fill's insert point is never shifted by a LATER
  // (already-processed, higher-k) fill — positions for lower k are only
  // ever affected by inserts at or after them — so no re-derivation of cell
  // positions via tableModel/blocks() is needed after the insert.
  for (let k = rows * cols - 1; k >= 0; k--) {
    const text = newRows[Math.floor(k / cols)][k % cols];
    if (!text) continue;
    const pos = insertAt + k;
    editor.applyEdit(pos, pos, text, author, now);
  }
  editor.endUndoGroup();
  v.refresh();
  return { caretPos: insertAt };
}

export function insertRow(v, model, firstIdx, at) {
  const texts = gridTexts(model);
  const row = clamp(at | 0, 0, model.rows);
  texts.splice(row, 0, new Array(model.cols).fill(''));
  return rebuild(v, model, firstIdx, texts);
}

export function insertCol(v, model, firstIdx, at) {
  const texts = gridTexts(model);
  const col = clamp(at | 0, 0, model.cols);
  for (const row of texts) row.splice(col, 0, '');
  return rebuild(v, model, firstIdx, texts);
}

// no-op when rows === 1 (use deleteTable): removing the table's last row
// would leave a 0-row table, which isn't a table at all.
export function deleteRow(v, model, firstIdx, at) {
  if (model.rows <= 1) return { caretPos: firstCellStart(v, firstIdx, model.span) };
  const texts = gridTexts(model);
  const row = clamp(at | 0, 0, model.rows - 1);
  texts.splice(row, 1);
  return rebuild(v, model, firstIdx, texts);
}

// Symmetric guard, same reasoning as deleteRow's rows===1 no-op: the brief
// only calls this out for rows, but a 0-col table is equally degenerate —
// deleteTable is the correct op for removing the whole thing either way.
export function deleteCol(v, model, firstIdx, at) {
  if (model.cols <= 1) return { caretPos: firstCellStart(v, firstIdx, model.span) };
  const texts = gridTexts(model);
  const col = clamp(at | 0, 0, model.cols - 1);
  for (const row of texts) row.splice(col, 1);
  return rebuild(v, model, firstIdx, texts);
}

// Not a rebuild — one plain delete IS one undo step already, so no
// beginUndoGroup/endUndoGroup is needed for that alone; it's still used here
// so the (non-undo-reversible) kind repair below stays visually grouped with
// its edit. Doc-start tables have no preceding separator for `from` to fold
// in (islandCharRange's doc comment), so the surviving head block keeps the
// DELETED table's own kind (CELL/ROW/TABLE) unless repaired — same gap
// view.js's _deleteRange documents/fixes for canvas-driven deletes;
// table-ops.js doesn't route through that method (its view-like arg has no
// _deleteRange), so it repeats the repair here.
export function deleteTable(v, model, firstIdx) {
  const editor = v.editor;
  const author = v.authorId();
  const now = Date.now();
  const { from, to } = v.islandCharRange(firstIdx, model.span);

  editor.beginUndoGroup();
  editor.applyEdit(from, to, '', author, now);
  if (
    from === 0 &&
    typeof editor.blockKind === 'function' &&
    typeof editor.setBlockKind === 'function' &&
    [TABLE, ROW, CELL].includes(editor.blockKind(0))
  ) {
    // Not undo-reversible in this mock (setBlockKind isn't wired into
    // undo/redo — documented mock limitation, mock-editor.js's file header);
    // acceptable for v1, same limitation view.js's own _deleteRange already
    // lives with.
    editor.setBlockKind(0, 0, PARAGRAPH, author, now);
  }
  editor.endUndoGroup();
  v.refresh();
  return { caretPos: from };
}
