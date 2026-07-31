// node --test suite for web/src/plugins/table-widget.js (Task 7) — the pure
// helpers only (match/commitCellInput/nextCell), per the brief: "DOM shell
// stays thin; every position/order computation lives in exported pure
// helpers ... those get node tests; DOM interactions are browser-verified in
// Task 12." No DOM is touched anywhere in this file.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WgEditor } from '../src/mock-editor.js';
import { TABLE, ROW, CELL } from '../src/canvas/layout.js';
import { blockContentStart } from '../src/view.js';
import { emptyCellInsertPos } from '../src/plugins/table-ops.js';
import { match, commitCellInput, nextCell } from '../src/plugins/table-widget.js';

// doc "x\n" + 2x2 table (cells filled row-major a,b,c,d) + "\ny" -- identical
// fixture to table-model.test.mjs's buildFilledTableDoc()/table-ops.test.mjs's
// buildFilledMidDocTable() (span 11 at firstIdx 1 is independently verified
// there), reused here so match()'s expected span is already ground-truthed
// elsewhere rather than re-derived from this implementation's own output.
function buildFilledTableDoc() {
  const ed = new WgEditor();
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
  const ed = new WgEditor();
  ed.load('x\n', 1);
  ed.insertTable(ed.len(), 1, 2, 1, 0);
  ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
  ed.applyEdit(ed.lineStarts[1], ed.lineStarts[1], 'ab', 1, 0);
  return ed;
}

// "Recording fake view" (brief's term): a fake view {editor, authorId(),
// refresh(), notifyChange()?} layered over the REAL mock editor so
// blockContentStart/emptyCellInsertPos resolve real bisection results, but
// `applyEdit` itself is swapped for a pure recorder (no delegation, no doc
// mutation) -- commitCellInput's own contract is "records exactly one
// applyEdit with derived args", not "the doc ends up correctly edited"
// (table-ops.test.mjs already covers real mutation through the op layer).
function recordingView(ed, authorId, { withNotifyChange = false } = {}) {
  const calls = [];
  ed.applyEdit = (...args) => {
    calls.push(args);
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
    assert.deepEqual(match(entries, 1), { span: 11 }, 'span 11 ground-truthed by table-model.test.mjs case 1');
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
  test('1. append a char to a non-empty cell: one applyEdit at the blockContentStart-derived base; falls back to refresh() when notifyChange is absent', () => {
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
    assert.equal(view.refreshCalls, 1, 'no notifyChange on this view -> refresh() called');
  });

  test('2. delete a char from a non-empty cell: one applyEdit; uses notifyChange("edit") instead of refresh() when available', () => {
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
    assert.deepEqual(view.notifyChangeCalls, ['edit'], 'notifyChange("edit") used instead of refresh()');
    assert.equal(view.refreshCalls, 0, 'refresh() not called when notifyChange is available');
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

  test('5. first char typed into an EMPTY cell: base comes from emptyCellInsertPos, not blockContentStart', () => {
    const ed = buildMixedCellDoc();
    // Sanity: the two position functions actually DISAGREE for this empty
    // cell, even on the mock backend -- proving the oldText.length branch
    // is load-bearing, not just technically different. Cell(0,1) (entry 5)
    // owns exactly one position (its own trailing '\n'); the very next
    // entry (6, the CELL's zero-width PARAGRAPH-dup) owns none at all, so
    // blockContentStart's skip-forward-over-empty-positions loop slides
    // straight past both and lands inside entry 7's ("y") real content --
    // using it here would misfile the very first keystroke into the WRONG
    // block entirely. emptyCellInsertPos (the raw bisection, no skip) stops
    // at the cell's own position instead. Ground-truthed against a direct
    // probe of the mock, not re-derived from this implementation's math.
    const viaBlockContentStart = blockContentStart(ed, 5);
    const viaEmptyCellInsertPos = emptyCellInsertPos(ed, 5);
    assert.equal(viaBlockContentStart, 6, "would overshoot into entry 7's (\"y\") content");
    assert.equal(viaEmptyCellInsertPos, 5, "stays inside the empty cell's own position");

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
