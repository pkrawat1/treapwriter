// node --test suite for web/src/plugins/table-widget.js (Task 7) — the pure
// helpers only (match/commitCellInput/nextCell), per the brief: "DOM shell
// stays thin; every position/order computation lives in exported pure
// helpers ... those get node tests; DOM interactions are browser-verified in
// Task 12." No DOM is touched anywhere in this file.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor } from '../src/mock-editor.js';
import { TABLE, ROW, CELL } from '../src/canvas/layout.js';
import { blockContentStart } from '../src/view.js';
import { emptyCellInsertPos } from '../src/plugins/table-ops.js';
import { tableModel } from '../src/plugins/table-model.js';
import { match, commitCellInput, nextCell } from '../src/plugins/table-widget.js';

// doc "x\n" + 2x2 table (cells filled row-major a,b,c,d) + "\ny" -- identical
// fixture to table-model.test.mjs's buildFilledTableDoc()/table-ops.test.mjs's
// buildFilledMidDocTable() (span 11 at firstIdx 1 is independently verified
// there), reused here so match()'s expected span is already ground-truthed
// elsewhere rather than re-derived from this implementation's own output.
function buildFilledTableDoc() {
  const ed = new TpwEditor();
  ed.load('x\n', 1);
  ed.insertTable(ed.len(), 2, 2, 1, 0);
  ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
  ed.applyEdit(ed.lineStarts[1], ed.lineStarts[1], 'a', 1, 0);
  ed.applyEdit(ed.lineStarts[2], ed.lineStarts[2], 'b', 1, 0);
  ed.applyEdit(ed.lineStarts[3], ed.lineStarts[3], 'c', 1, 0);
  ed.applyEdit(ed.lineStarts[4], ed.lineStarts[4], 'd', 1, 0);
  return ed;
}

// doc "x\n" + 1x2 table, only the first cell filled ("ab"), second left
// empty + "\ny" -- gives commitCellInput both a non-empty cell (entryIdx 3,
// exercises the blockContentStart base) and an empty cell (entryIdx 5,
// exercises the emptyCellInsertPos base) from a single fixture. Entry dump:
//   0 PARAGRAPH/0 "x"
//   1 TABLE/0 ""          <- table start
//   2 ROW/1 ""
//   3 CELL/2 "ab"         <- cell(0,0), non-empty
//   4 PARAGRAPH-dup/3 "ab"
//   5 CELL/2 ""           <- cell(0,1), empty
//   6 PARAGRAPH-dup/3 ""
//   7 PARAGRAPH/0 "y"
function buildMixedCellDoc() {
  const ed = new TpwEditor();
  ed.load('x\n', 1);
  ed.insertTable(ed.len(), 1, 2, 1, 0);
  ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
  ed.applyEdit(ed.lineStarts[1], ed.lineStarts[1], 'ab', 1, 0);
  return ed;
}

// "Recording fake view" (brief's term): a fake view {editor, authorId(),
// refresh(), notifyChange()?} layered over the REAL mock editor so
// blockContentStart/emptyCellInsertPos resolve real bisection results.
// `applyEdit` itself is always recorded; by default (delegate: false) it's a
// pure recorder with no doc mutation, since most of these tests' contract is
// just "records exactly one applyEdit with derived args", not "the doc ends
// up correctly edited" (table-ops.test.mjs already covers real mutation
// through the op layer). `delegate: true` additionally applies each call for
// real against the same `ed` -- used by the chained-commit test below, which
// needs the SECOND call's oldText.length branch (and its blockContentStart
// base) to see the doc state the FIRST call actually produced.
function recordingView(ed, authorId, { withNotifyChange = false, delegate = false } = {}) {
  const calls = [];
  const realApplyEdit = ed.applyEdit.bind(ed);
  ed.applyEdit = (...args) => {
    calls.push(args);
    if (delegate) return realApplyEdit(...args);
  };
  const view = {
    editor: ed,
    authorId: () => authorId,
    refreshCalls: 0,
    refresh() {
      view.refreshCalls++;
    },
  };
  if (withNotifyChange) {
    view.notifyChangeCalls = [];
    view.notifyChange = (kind) => view.notifyChangeCalls.push(kind);
  }
  return { view, calls };
}

describe('table-widget: match', () => {
  test('1. entries[i].kind === TABLE -> {span: tableModel(entries, i).span}', () => {
    const ed = buildFilledTableDoc();
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(entries[1].kind, TABLE, 'sanity: entry 1 is the TABLE start');
    assert.deepEqual(
      match(entries, 1),
      { span: 11, incomplete: false },
      'span 11 ground-truthed by table-model.test.mjs case 1',
    );
  });

  test('2. a non-TABLE entry (the leading paragraph) -> null', () => {
    const ed = buildFilledTableDoc();
    const entries = ed.blocks(0, ed.blockCount());
    assert.notEqual(entries[0].kind, TABLE);
    assert.equal(match(entries, 0), null);
  });

  test('3. [supplementary] a mid-table entry (ROW/CELL, not the TABLE start itself) -> null', () => {
    const ed = buildFilledTableDoc();
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(entries[2].kind, ROW);
    assert.equal(entries[3].kind, CELL);
    assert.equal(match(entries, 2), null, 'a ROW entry never matches on its own');
    assert.equal(match(entries, 3), null, 'a CELL entry never matches on its own');
  });
});

describe('table-widget: commitCellInput', () => {
  test('1. append a char to a non-empty cell: one applyEdit at the blockContentStart-derived base; refresh() always runs, notifyChange absent here', () => {
    const ed = buildMixedCellDoc();
    const base = blockContentStart(ed, 3); // pre-edit: cell(0,0)'s content start
    const { view, calls } = recordingView(ed, 7);

    const newCaret = commitCellInput(view, 3, 'ab', 'abc');

    assert.equal(calls.length, 1, 'exactly one applyEdit call');
    const [from, to, insert, authorId, timeMs, marks] = calls[0];
    assert.equal(from, base + 2, 'from = base + delta.from (2, the shared prefix length)');
    assert.equal(to, base + 2, 'to = base + delta.to (append: nothing deleted)');
    assert.equal(insert, 'c');
    assert.equal(authorId, 7, 'view.authorId() passed through');
    assert.equal(typeof timeMs, 'number');
    assert.equal(marks, -1, 'marks sentinel: inherit from the position left of the insertion');
    assert.equal(newCaret, base + 2 + 1, 'newCaret lands right after the inserted char');
    assert.equal(view.refreshCalls, 1, 'refresh() always runs (drives paint + onChange)');
  });

  test('2. delete a char from a non-empty cell: one applyEdit; refresh() AND notifyChange("edit") both run when notifyChange is available', () => {
    const ed = buildMixedCellDoc();
    const base = blockContentStart(ed, 3);
    const { view, calls } = recordingView(ed, 7, { withNotifyChange: true });

    const newCaret = commitCellInput(view, 3, 'ab', 'a');

    assert.equal(calls.length, 1);
    const [from, to, insert, authorId, , marks] = calls[0];
    assert.equal(from, base + 1, 'from = base + delta.from (1, the shared prefix "a")');
    assert.equal(to, base + 2, 'to = base + delta.to (the deleted "b")');
    assert.equal(insert, '');
    assert.equal(authorId, 7);
    assert.equal(marks, -1);
    assert.equal(newCaret, base + 1, 'newCaret lands where the deletion happened');
    // Review fix wave: an earlier version of this branched EITHER
    // notifyChange OR refresh, so a view exposing notifyChange never
    // actually repainted -- refresh() must fire regardless, since it (not
    // notifyChange) drives HUD counts/changelog/collab onChange; notifyChange
    // is the SEPARATE contract plugin onTransaction hooks rely on, additive.
    assert.equal(view.refreshCalls, 1, 'refresh() still runs even though notifyChange is also available');
    assert.deepEqual(view.notifyChangeCalls, ['edit'], 'notifyChange("edit") ALSO fires, additively');
  });

  test('3. IME-style whole-word replace in a non-empty cell: one applyEdit spanning the whole old text', () => {
    const ed = buildMixedCellDoc();
    const base = blockContentStart(ed, 3);
    const { view, calls } = recordingView(ed, 7);

    const newCaret = commitCellInput(view, 3, 'ab', 'xy');

    assert.equal(calls.length, 1);
    const [from, to, insert, , , marks] = calls[0];
    assert.equal(from, base, 'no shared prefix: from = base + 0');
    assert.equal(to, base + 2, 'no shared suffix: to = base + oldText.length');
    assert.equal(insert, 'xy');
    assert.equal(marks, -1);
    assert.equal(newCaret, base + 2, 'newCaret lands right after the whole replacement');
  });

  test('4. no-op (identical oldText/newText): returns null, no applyEdit, no refresh/notifyChange', () => {
    const ed = buildMixedCellDoc();
    const { view, calls } = recordingView(ed, 7, { withNotifyChange: true });

    const result = commitCellInput(view, 3, 'ab', 'ab');

    assert.equal(result, null);
    assert.equal(calls.length, 0, 'a true no-op never touches the editor');
    assert.equal(view.refreshCalls, 0);
    assert.deepEqual(view.notifyChangeCalls, []);
  });

  test('5. first char typed into an EMPTY cell: emptyCellInsertPos, and blockContentStart, both stay inside the cell', () => {
    const ed = buildMixedCellDoc();
    // Cell(0,1) (entry 5) owns exactly one position (its own trailing '\n');
    // the very next entry (6, the CELL's zero-width PARAGRAPH-dup) owns none
    // at all. blockContentStart's sentinel-skip used to slide straight past
    // both and land inside entry 7's ("y") real content, misfiling the very
    // first keystroke into the WRONG block -- which is why commitCellInput
    // routes empty cells through emptyCellInsertPos. Its ownership guard now
    // stops it at the cell's own position, so the two agree here; the branch
    // is kept because emptyCellInsertPos is the direct, backend-explicit
    // statement of that position and table-ops.js shares it. Ground-truthed
    // against a direct probe of the mock, not re-derived from this
    // implementation's math.
    const viaBlockContentStart = blockContentStart(ed, 5);
    const viaEmptyCellInsertPos = emptyCellInsertPos(ed, 5);
    assert.equal(viaEmptyCellInsertPos, 5, "stays inside the empty cell's own position");
    assert.equal(viaBlockContentStart, 5, 'no longer overshoots into entry 7\'s ("y") content');
    assert.equal(ed.blockAt(viaBlockContentStart), 5, 'and the position really is the cell\'s');

    const base = viaEmptyCellInsertPos;
    const { view, calls } = recordingView(ed, 9);

    const newCaret = commitCellInput(view, 5, '', 'z');

    assert.equal(calls.length, 1);
    const [from, to, insert, authorId, , marks] = calls[0];
    assert.equal(from, base, 'base = emptyCellInsertPos for an empty oldText');
    assert.equal(to, base);
    assert.equal(insert, 'z');
    assert.equal(authorId, 9);
    assert.equal(marks, -1);
    assert.equal(newCaret, base + 1);
  });

  test('6. chained commits into an empty cell: emptyCellInsertPos base first, blockContentStart base once non-empty -- editor text correct end-to-end', () => {
    const ed = buildMixedCellDoc();
    const { view, calls } = recordingView(ed, 3, { delegate: true });

    // First keystroke: cell(0,1) is still empty, so the base comes from
    // emptyCellInsertPos -- computed pre-edit, same ground-truth style as
    // test 5.
    const base1 = emptyCellInsertPos(ed, 5);
    const caret1 = commitCellInput(view, 5, '', 'a');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(0, 3), [base1, base1, 'a'], 'first commit: insert "a" at the empty cell\'s own position');
    assert.equal(caret1, base1 + 1);

    // Second keystroke: cell(0,1) is now "a" (real content), re-derived
    // AFTER the first edit actually landed (delegate: true) -- this is the
    // divergence test 5 already pins in isolation, exercised here as the
    // natural two-keystroke sequence a DOM shell drives (oldText updates to
    // 'a' after the first commit, so the second commit's own branch flips).
    const base2 = blockContentStart(ed, 5);
    const caret2 = commitCellInput(view, 5, 'a', 'ab');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].slice(0, 3), [base2 + 1, base2 + 1, 'b'], 'second commit: append "b" at blockContentStart + 1');
    assert.equal(caret2, base2 + 2);

    // Both commits actually landed for real (delegate: true) -- read back
    // through the same tableModel/blocks() path a DOM shell would use, not
    // raw character offsets re-deriving this test's own position math.
    const entries = ed.blocks(0, ed.blockCount());
    const model = tableModel(entries, 1);
    assert.equal(model.grid[0][0].text, 'ab', 'cell(0,0) unaffected by edits to the other cell');
    assert.equal(model.grid[0][1].text, 'ab', 'cell(0,1): "" -> "a" -> "ab", end to end');
  });
});

describe('table-widget: nextCell', () => {
  const model = { rows: 2, cols: 3 };

  test('1. Tab within a row moves to the next column', () => {
    assert.deepEqual(nextCell(model, 0, 0, 1), { r: 0, c: 1 });
    assert.deepEqual(nextCell(model, 0, 1, 1), { r: 0, c: 2 });
  });

  test('2. Tab at the last column of a row wraps to column 0 of the next row', () => {
    assert.deepEqual(nextCell(model, 0, 2, 1), { r: 1, c: 0 });
  });

  test('3. Tab from the very last cell stops (returns null, inserts nothing)', () => {
    assert.equal(nextCell(model, 1, 2, 1), null);
  });

  test('4. Shift-Tab within a row moves to the previous column', () => {
    assert.deepEqual(nextCell(model, 1, 2, -1), { r: 1, c: 1 });
  });

  test('5. Shift-Tab at column 0 wraps to the last column of the previous row', () => {
    assert.deepEqual(nextCell(model, 1, 0, -1), { r: 0, c: 2 });
  });

  test('6. Shift-Tab from the very first cell stops (returns null)', () => {
    assert.equal(nextCell(model, 0, 0, -1), null);
  });
});

describe('historyShortcut', async () => {
  const { historyShortcut } = await import('../src/plugins/table-widget.js');
  const k = (key, mods = {}) => ({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods });
  test('Cmd on mac, Ctrl elsewhere', () => {
    assert.equal(historyShortcut(k('z', { metaKey: true }), true), 'undo');
    assert.equal(historyShortcut(k('z', { ctrlKey: true }), true), null);
    assert.equal(historyShortcut(k('z', { ctrlKey: true }), false), 'undo');
  });
  test('Shift+Z and Y redo; Alt and plain keys do nothing', () => {
    assert.equal(historyShortcut(k('Z', { metaKey: true, shiftKey: true }), true), 'redo');
    assert.equal(historyShortcut(k('y', { ctrlKey: true }), false), 'redo');
    assert.equal(historyShortcut(k('z', { metaKey: true, altKey: true }), true), null);
    assert.equal(historyShortcut(k('z'), true), null);
  });
});
