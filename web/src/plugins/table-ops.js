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
import { bisectBlockOpen } from '../view.js';
import { tableModel } from './table-model.js';

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function gridTexts(model) {
  return model.grid.map((row) => row.map((cell) => (cell ? cell.text : '')));
}

// Capability-detected undo grouping (mirrors clipboard.js's `applyIR`, which
// guards `beginUndoGroup`/`endUndoGroup` the same way for the identical
// reason): an older backend without grouping still gets correct results
// here, just at its old per-call undo granularity, degrading gracefully
// instead of throwing on a missing method.
function withUndoGroup(editor, fn) {
  const canGroup = typeof editor.beginUndoGroup === 'function' && typeof editor.endUndoGroup === 'function';
  if (canGroup) editor.beginUndoGroup();
  try {
    return fn();
  } finally {
    if (canGroup) editor.endUndoGroup();
  }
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

// Portable "where does an EMPTY cell's content start" position (Task 6
// review fix wave — HIGH-1). This is NOT the same on every backend:
// mock-editor.js backs every block with exactly one line, so the leftmost
// position whose blockAt() reaches a block's index (`bisectBlockOpen`) IS
// that block's content start. The real wasm core instead wraps each block
// in open/close sentinel tokens (see wordgard-core's editor.rs test
// `typing_enter_inside_a_cell_splits_within_the_cell`), so that SAME
// bisection lands on the OPEN token, one position before the actual
// content — the identical institutionalized asymmetry view.js's `_posFromXY`
// already special-cases for a click into an empty CELL (see its comment)
// and mock-editor.js's file header documents as the "+1 nudge" bullet.
// `editor.blockModel === 'newline'` is the mock's own capability marker for
// "I'm the one-line-per-block backend"; its absence (real wasm editor has no
// such property) is the token-model default. Reuses `bisectBlockOpen`
// (exported from view.js for exactly this) rather than duplicating the
// bisection.
export function emptyCellInsertPos(editor, absIdx) {
  return bisectBlockOpen(editor, absIdx) + (editor.blockModel === 'newline' ? 0 : 1);
}

// Re-derives a just-inserted table's TABLE entry index and a fresh
// `tableModel` over it, from nothing but the character position it was
// inserted at. Needed because a fresh table's cells are NOT at
// `entryIdx = fixed arithmetic offset from insertAt` in general — that
// arithmetic only ever held for the mock's single-newline block layout (see
// `emptyCellInsertPos`) — so cell positions must be located the same
// backend-agnostic way any other caret math in this codebase does: via
// `blockAt` + `blocks()`, never invented from the edit's own byte offsets.
//
// `blockAt(insertAt)` can land on the TABLE entry itself, a ROW, the first
// CELL, or — on the real core, whose `blockAt` returns the DEEPEST block
// containing a position (mock-editor.js's file header documents the mock's
// own deliberate divergence from this) — the first CELL's PARAGRAPH
// duplicate, one level deeper still. Derived directly against the mock:
// inserting at a table's own start resolves `blockAt` to the first CELL,
// exactly 2 entries after the TABLE entry (TABLE, ROW, CELL) — walking back
// up to 3 covers that AND the real core's one-deeper PARAGRAPH-duplicate
// case (3 back: TABLE, ROW, CELL, PARAGRAPH-dup).
//
// `opName` is purely diagnostic: if the walk-back finds no TABLE (a
// programming-error / mis-derived `insertAt`, not a data condition callers
// should ever hit in normal operation), throwing here with the op name,
// `insertAt`, `idx0`, and the kinds actually seen gives whoever debugs it a
// starting point — the alternative is a bare `TypeError: Cannot read
// properties of null (reading 'grid')` several lines later, once `tableModel`
// on a bogus window returns null and `rebuild` tries to read `grid[0][0]`.
//
// Exported (Task 7 review fix wave) so table-widget.js's structural-op
// re-focus can reuse this exact O(table) primitive instead of an
// O(document) `blocks(firstIdx, blockCount())` fetch: any position known to
// land inside the fresh table (e.g. an op's own returned `caretPos`) seeds
// it just as well as the `insertAt` this file calls it with internally.
export function findFreshTable(editor, insertAt, rows, cols, opName) {
  const idx0 = editor.blockAt(insertAt);
  let tableIdx = null;
  const kindsSeen = [];
  for (let i = idx0; i >= 0 && i >= idx0 - 3; i--) {
    const [entry] = editor.blocks(i, i + 1);
    kindsSeen.push(entry ? entry.kind : undefined);
    if (entry && entry.kind === TABLE) {
      tableIdx = i;
      break;
    }
  }
  if (tableIdx === null) {
    throw new Error(
      `table-ops.${opName}: could not locate the freshly-inserted table ` +
        `(insertAt=${insertAt}, idx0=${idx0}, kinds seen walking back=${JSON.stringify(kindsSeen)})`,
    );
  }
  // Exact window, not "fetch to end": the flat-entry shape a table produces
  // (1 TABLE + per row [1 ROW + per cell [1 CELL + 1 duplicate]]) is the
  // same shared, backend-agnostic contract `tableModel`/Task 1's span
  // derivation already rely on, so this is knowable in advance from
  // rows/cols alone — keeps this O(table size), never O(document).
  const span = 1 + rows * (1 + 2 * cols);
  const entries = editor.blocks(tableIdx, tableIdx + span);
  return { tableIdx, model: tableModel(entries, 0) };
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
// glues onto — or, worse, on the real core's sentinel/token model, actually
// NESTS INSIDE — whatever precedes the island: verified directly against
// both backends. On the mock, a literal `insertTable(from, ...)` (the
// brief's stated "insert point is `from` clamped to the new doc length",
// taken without qualification) merges the preceding block's text into the
// new first cell (e.g. 'x' + table becomes one "xa" cell instead of 'x'
// staying its own block — deviation-A). On the real wasm core, inserting
// AT `from` (still strictly inside the preceding paragraph's own sentinel
// scope, since its CLOSE token hasn't been reached yet) nests the entire
// TABLE/ROW/CELL/PARAGRAPH subtree one depth level INSIDE that paragraph —
// confirmed by direct execution (`load('x\ny')` then `insertTable` at the
// position right after 'x\n': the TABLE block's own depth comes back 1, not
// 0, a child of 'x' rather than 'x''s sibling).
//
// The fix is a POSITION nudge, not a bridge CHARACTER — the two backends
// need different treatment here, which is why this doesn't just reuse
// `emptyCellInsertPos`'s formula directly (that one nudges an ALREADY-
// insertTable'd position; this nudges the point insertTable itself is
// CALLED at):
//   - mock (`blockModel === 'newline'`): a literal '\n' character must be
//     RE-INSERTED as part of the same delete edit (replacing '' with '\n')
//     — the mock's one-line-per-block model has no notion of a sentinel
//     boundary independent of an actual newline CHARACTER, so the missing
//     separator has to be a real character or the merge/nest recurs.
//   - real core (anything else, `blockModel` is `undefined`): inserting
//     that same '\n' as a real character LEAKS — each rebuild leaves one
//     permanent, visible empty paragraph directly under where the table
//     used to be (confirmed: 3 consecutive insertRows on the real backend
//     left 3 stray empty top-level paragraphs; see the wasm-lane smoke
//     test). The core's own sentinel/token model already gives the
//     preceding paragraph a real close token at `from` once the delete
//     lands — nothing needs inserting there — but `insertTable` still has
//     to be called ONE PAST that boundary (`from + 1`, never just `from`)
//     to land as a SIBLING rather than nesting inside it. Do NOT drop the
//     nudge along with the bridge: `insertAt = from` (no bridge, no nudge)
//     reproduces deviation-A's re-nesting on this backend just as surely as
//     dropping the mock's '\n' would.
// firstIdx===0 needs neither bridge nor nudge: computeIslandCharRange's own
// doc-start case already has no leading separator/paragraph to fold into or
// nest inside, so `from` is already the correct insert point there, on
// either backend.
function rebuild(v, model, firstIdx, newRows, opName) {
  const editor = v.editor;
  const author = v.authorId();
  const now = Date.now();
  const rows = newRows.length;
  const cols = rows ? newRows[0].length : 0;

  const caretPos = withUndoGroup(editor, () => {
    const { from, to } = v.islandCharRange(firstIdx, model.span);
    const bridge = firstIdx === 0 ? '' : editor.blockModel === 'newline' ? '\n' : '';
    editor.applyEdit(from, to, bridge, author, now);
    const insertAt = firstIdx === 0 ? from : Math.min(from + 1, editor.len());
    editor.insertTable(insertAt, rows, cols, author, now);

    // Re-locate the fresh table's real cell entry indices (portable across
    // backends — see findFreshTable's doc comment) rather than assuming any
    // fixed arithmetic relationship to insertAt.
    const { tableIdx, model: freshModel } = findFreshTable(editor, insertAt, rows, cols, opName);
    const caret = emptyCellInsertPos(editor, tableIdx + freshModel.grid[0][0].entryIdx);

    // Fresh cells are all empty at this point, so `emptyCellInsertPos` gives
    // a valid insert position for every one of them regardless of fill
    // order — but filling back-to-front (last cell first) means a fill's
    // insertion point is never itself shifted by a LATER (already-
    // processed, higher-k) fill, so no re-derivation is needed mid-loop.
    for (let k = rows * cols - 1; k >= 0; k--) {
      const r = Math.floor(k / cols);
      const c = k % cols;
      const text = newRows[r][c];
      if (!text) continue;
      const pos = emptyCellInsertPos(editor, tableIdx + freshModel.grid[r][c].entryIdx);
      editor.applyEdit(pos, pos, text, author, now);
    }
    return caret;
  });

  v.refresh();
  return { caretPos };
}

export function insertRow(v, model, firstIdx, at) {
  const texts = gridTexts(model);
  const row = clamp(at | 0, 0, model.rows);
  texts.splice(row, 0, new Array(model.cols).fill(''));
  return rebuild(v, model, firstIdx, texts, 'insertRow');
}

export function insertCol(v, model, firstIdx, at) {
  const texts = gridTexts(model);
  const col = clamp(at | 0, 0, model.cols);
  for (const row of texts) row.splice(col, 0, '');
  return rebuild(v, model, firstIdx, texts, 'insertCol');
}

// no-op when rows === 1 (use deleteTable): removing the table's last row
// would leave a 0-row table, which isn't a table at all.
export function deleteRow(v, model, firstIdx, at) {
  if (model.rows <= 1) return { caretPos: firstCellStart(v, firstIdx, model.span) };
  const texts = gridTexts(model);
  const row = clamp(at | 0, 0, model.rows - 1);
  texts.splice(row, 1);
  return rebuild(v, model, firstIdx, texts, 'deleteRow');
}

// Symmetric guard, same reasoning as deleteRow's rows===1 no-op: the brief
// only calls this out for rows, but a 0-col table is equally degenerate —
// deleteTable is the correct op for removing the whole thing either way.
export function deleteCol(v, model, firstIdx, at) {
  if (model.cols <= 1) return { caretPos: firstCellStart(v, firstIdx, model.span) };
  const texts = gridTexts(model);
  const col = clamp(at | 0, 0, model.cols - 1);
  for (const row of texts) row.splice(col, 1);
  return rebuild(v, model, firstIdx, texts, 'deleteCol');
}

// Not a rebuild — one plain delete IS one undo step already, so grouping is
// not needed for that alone; it's still used here (capability-detected, same
// as `rebuild`) so the (non-undo-reversible) kind repair below stays
// visually grouped with its edit. Doc-start tables have no preceding
// separator for `from` to fold in (islandCharRange's doc comment), so the
// surviving head block keeps the DELETED table's own kind (CELL/ROW/TABLE)
// unless repaired — same gap view.js's _deleteRange documents/fixes for
// canvas-driven deletes; table-ops.js doesn't route through that method (its
// view-like arg has no _deleteRange), so it repeats the repair here.
export function deleteTable(v, model, firstIdx) {
  const editor = v.editor;
  const author = v.authorId();
  const now = Date.now();

  const caretPos = withUndoGroup(editor, () => {
    const { from, to } = v.islandCharRange(firstIdx, model.span);
    editor.applyEdit(from, to, '', author, now);
    if (
      from === 0 &&
      typeof editor.blockKind === 'function' &&
      typeof editor.setBlockKind === 'function' &&
      [TABLE, ROW, CELL].includes(editor.blockKind(0))
    ) {
      // Not undo-reversible in this mock (setBlockKind isn't wired into
      // undo/redo — documented mock limitation, mock-editor.js's file
      // header); acceptable for v1, same limitation view.js's own
      // _deleteRange already lives with.
      editor.setBlockKind(0, 0, PARAGRAPH, author, now);
    }
    return from; // the merge point, captured BEFORE the edit changes the doc
  });

  v.refresh();
  return { caretPos };
}
