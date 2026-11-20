// node --test suite for web/src/plugins/table-ops.js (Task 6) — the table
// widget's structural ops (insert/delete row/col, delete table). All 6 cases
// from the brief, asserted through public API only (blocks()/text()/
// docHash()/undo()/redo()), against the real mock editor.
//
// The probe step the brief asks for FIRST ("insert a 2x2 table into x\ny,
// delete its full islandCharRange, confirm no ghosts") was done as part of
// Task 6's mandatory mock hand-off and lives in mock.test.mjs (see its
// "tables registry: dropped (not ghosted) when fully deleted" describe
// block) — not duplicated here.
//
// Fake view: per the brief, ops take a "view-like" arg needing only
// {editor, authorId(), islandCharRange(firstIdx, span), refresh()}. Built
// the same way widget-caret.test.mjs builds its fakes: the REAL
// `computeIslandCharRange` (pure, view-free) against the mock editor,
// wrapped exactly the way `EditorView.prototype.islandCharRange` itself
// does (see view.js) — not a reimplementation of that logic.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WgEditor, BLOCK_KINDS } from '../src/mock-editor.js';
import { computeIslandCharRange } from '../src/view.js';
import { blockContentStart } from '../src/block-pos.js';
import { tableModel } from '../src/plugins/table-model.js';
import { TABLE } from '../src/canvas/layout.js';
import { insertRow, insertCol, deleteRow, deleteCol, deleteTable, emptyCellInsertPos } from '../src/plugins/table-ops.js';

function fakeView(ed, authorId) {
  const view = {
    editor: ed,
    authorId: () => authorId,
    refreshCalls: 0,
    refresh() {
      view.refreshCalls++;
    },
  };
  view.islandCharRange = (firstIdx, span) =>
    computeIslandCharRange(ed, { firstIdx }, ed.blocks(firstIdx, firstIdx + span));
  return view;
}

// `tableModel`'s entryIdx fields are relative to whatever `entries` array it
// was given (brief: "Indices are RELATIVE to entries; callers translate with
// their window/claim offset") — here that's always `ed.blocks(firstIdx, ...)`,
// so the offset back to an absolute flat entry index is always `+firstIdx`.
function modelAt(ed, firstIdx) {
  return tableModel(ed.blocks(firstIdx, ed.blockCount()), 0);
}

function gridText(model) {
  return model.grid.map((row) => row.map((cell) => (cell ? cell.text : null)));
}

// Where the caret belongs in cell (r, c) of the table at `firstIdx`, derived
// through the same portable helpers the view uses, never by arithmetic.
function cellCaret(ed, firstIdx, r, c) {
  const cell = modelAt(ed, firstIdx).grid[r][c];
  const absIdx = firstIdx + cell.entryIdx;
  return cell.text ? blockContentStart(ed, absIdx) : emptyCellInsertPos(ed, absIdx);
}

// blocks() filtered down to real, line-backed entries only (drops the
// synthesized TABLE/ROW wrappers and CELL's depth+1 PARAGRAPH duplicate) —
// used to compare "same effective document" across an undo that may not
// restore a table's own structural markup (see mock-editor.js's file header
// and this file's docHash comment below): text AND per-position authorship
// for every REAL line, independent of whether it currently renders as a
// table.
function realEntries(ed) {
  return ed
    .blocks(0, ed.blockCount())
    .filter((e) => e.kind !== BLOCK_KINDS.TABLE && e.kind !== BLOCK_KINDS.ROW && e.depth !== 3)
    .map((e) => ({ text: e.text, spans: e.spans }));
}

// Builds "x\n" + a 2x2 table (cells filled a,b,c,d by author 7, row-major)
// + "\ny" — the same canonical fixture widget-caret.test.mjs's case 4 and
// table-model.test.mjs's buildFilledTableDoc() use, so its islandCharRange
// (firstIdx:1, span:11 -> {from:1,to:5}) is already independently verified
// elsewhere. Filled by a DIFFERENT author (7) than everything else (1) here
// and in the acting op calls (3) below, so undo-equality checks can tell
// "acting author" apart from "original author" (the attribution assertion).
function buildFilledMidDocTable() {
  const ed = new WgEditor();
  ed.load('x\n', 1);
  ed.insertTable(ed.len(), 2, 2, 1, 0);
  ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
  ed.applyEdit(ed.lineStarts[1], ed.lineStarts[1], 'a', 7, 0);
  ed.applyEdit(ed.lineStarts[2], ed.lineStarts[2], 'b', 7, 0);
  ed.applyEdit(ed.lineStarts[3], ed.lineStarts[3], 'c', 7, 0);
  ed.applyEdit(ed.lineStarts[4], ed.lineStarts[4], 'd', 7, 0);
  return ed;
}

describe('table-ops: insertRow', () => {
  test('1. insertRow(at=1) on a filled 2x2 -> 3x2, original texts preserved in rows 0/2, new row empty; one undo() restores the exact prior doc', () => {
    const ed = buildFilledMidDocTable();
    const preDoc = ed.text(0, ed.len());
    const preReal = realEntries(ed);
    const model = modelAt(ed, 1);
    assert.deepEqual(model.grid.map((r) => r.map((c) => c.text)), [
      ['a', 'b'],
      ['c', 'd'],
    ]);

    const v = fakeView(ed, 3); // acting author 3, DIFFERENT from the original author 7
    const { caretPos, cell } = insertRow(v, model, 1, 1, 1);

    const m2 = modelAt(ed, 1);
    assert.deepEqual(gridText(m2), [
      ['a', 'b'],
      ['', ''],
      ['c', 'd'],
    ]);
    assert.equal(m2.rows, 3);
    assert.equal(m2.cols, 2);
    assert.equal(ed.text(0, ed.len()), 'x\na\nb\n\n\nc\nd\ny');
    assert.deepEqual(cell, { r: 1, c: 1 }, 'the inserted row, in the column the caret was in');
    assert.equal(caretPos, cellCaret(ed, 1, 1, 1));
    assert.equal(v.refreshCalls, 1);

    // One undo() call reverses the WHOLE rebuild group (delete + insertTable
    // + 4 refills = 6 edits, pushed as a single group).
    ed.undo();
    assert.equal(ed.text(0, ed.len()), preDoc, 'undo restores the exact prior text');
    assert.deepEqual(realEntries(ed), preReal, 'undo restores per-position authorship too, not just text');
  });

  // docHash() equality specifically: verified NOT to hold in general after
  // undoing an edit that splits a previously-coalesced piece (a general,
  // table-independent mock quirk — reproduces with a single plain
  // load('ab')+insert-of-a-different-author+undo(), no tables involved: the
  // kept remainder and its later neighbor end up as two separate array
  // entries instead of one, once a tombstone sits between them, so
  // docHash()'s raw pieces-walk sees more/smaller live runs than the
  // original even though blocks()'s own live-adjacent-recoalescing makes
  // them read identically — see mock-editor.js's file header). It DOES hold
  // whenever the delete's leading edge lands on an ALREADY-existing piece
  // boundary rather than splitting one mid-piece — trivially true for a
  // doc-start table (firstIdx===0), since islandCharRange's `from` is 0
  // there: nothing precedes it to split. Demonstrated here with the same
  // op/shape as case 1 above, just doc-start instead of mid-doc.
  test('1b. insertRow at doc start: docHash() DOES match after one undo() (no preceding content to fragment)', () => {
    const ed = new WgEditor();
    ed.insertTable(0, 2, 2, 1, 0);
    ed.applyEdit(ed.lineStarts[0], ed.lineStarts[0], 'a', 7, 0);
    ed.applyEdit(ed.lineStarts[1], ed.lineStarts[1], 'b', 7, 0);
    ed.applyEdit(ed.lineStarts[2], ed.lineStarts[2], 'c', 7, 0);
    ed.applyEdit(ed.lineStarts[3], ed.lineStarts[3], 'd', 7, 0);
    const preHash = ed.docHash();

    const model = modelAt(ed, 0);
    const v = fakeView(ed, 3);
    insertRow(v, model, 0, 1);
    ed.undo();

    assert.equal(ed.docHash(), preHash);
  });

  // Attribution assertion (spec §2's documented v1 trade-off): tableModel's
  // grid carries text only, no per-cell authorship, so a rebuild cannot
  // preserve original authorship even for cells whose TEXT is unchanged —
  // every refilled cell (new AND merely-relocated) ends up attributed to
  // whoever performed the structural op.
  test('attribution: every preserved cell is re-attributed to the ACTING author, not the original author', () => {
    const ed = buildFilledMidDocTable(); // cells authored by 7
    const model = modelAt(ed, 1);
    const v = fakeView(ed, 3); // acting author 3
    insertRow(v, model, 1, 1);

    const m2 = modelAt(ed, 1);
    const flat = ed.blocks(0, ed.blockCount());
    for (const row of m2.grid) {
      for (const cell of row) {
        if (!cell || !cell.text) continue;
        const spans = flat[cell.entryIdx + 1].spans; // +1: entryIdx is relative to blocks(1, ...)
        assert.ok(
          spans.some(([, author]) => author === 3),
          `cell "${cell.text}" must show the acting author (3), not the original (7): ${JSON.stringify(spans)}`,
        );
        assert.ok(
          !spans.some(([, author]) => author === 7),
          `cell "${cell.text}" must NOT retain the original author (7): ${JSON.stringify(spans)}`,
        );
      }
    }
  });
});

describe('table-ops: insertCol', () => {
  test('2. insertCol(at=0) -> 2x3 with texts shifted right', () => {
    const ed = buildFilledMidDocTable();
    const model = modelAt(ed, 1);
    const v = fakeView(ed, 3);
    const { caretPos, cell } = insertCol(v, model, 1, 0, 1);

    const m2 = modelAt(ed, 1);
    assert.deepEqual(gridText(m2), [
      ['', 'a', 'b'],
      ['', 'c', 'd'],
    ]);
    assert.equal(m2.rows, 2);
    assert.equal(m2.cols, 3);
    assert.deepEqual(cell, { r: 1, c: 0 }, 'the inserted column, in the row the caret was in');
    assert.equal(caretPos, cellCaret(ed, 1, 1, 0));
  });
});

describe('table-ops: deleteRow', () => {
  test("3. deleteRow(at=0) on a filled 2x2 -> 1x2 with the second row's texts", () => {
    const ed = buildFilledMidDocTable();
    const model = modelAt(ed, 1);
    const v = fakeView(ed, 3);
    const { caretPos, cell } = deleteRow(v, model, 1, 0, 1);

    const m2 = modelAt(ed, 1);
    assert.deepEqual(gridText(m2), [['c', 'd']]);
    assert.equal(m2.rows, 1);
    assert.equal(m2.cols, 2);
    assert.deepEqual(cell, { r: 0, c: 1 }, 'the row that moved up into the deleted slot, same column');
    assert.equal(caretPos, cellCaret(ed, 1, 0, 1));
  });

  test('3c. deleteRow of the LAST row lands on the new last row, same column', () => {
    const ed = buildFilledMidDocTable();
    const v = fakeView(ed, 3);
    const { caretPos, cell } = deleteRow(v, modelAt(ed, 1), 1, 1, 1);
    assert.deepEqual(gridText(modelAt(ed, 1)), [['a', 'b']]);
    assert.deepEqual(cell, { r: 0, c: 1 });
    assert.equal(caretPos, cellCaret(ed, 1, 0, 1));
  });

  test('3b. deleteRow on a 1xN table is a no-op (doc unchanged) — use deleteTable instead', () => {
    const ed = new WgEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 1, 3, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    const preDoc = ed.text(0, ed.len());
    const preHash = ed.docHash();
    const model = modelAt(ed, 1);
    assert.equal(model.rows, 1);

    const v = fakeView(ed, 3);
    const { caretPos } = deleteRow(v, model, 1, 0);

    assert.equal(ed.text(0, ed.len()), preDoc, 'doc unchanged');
    assert.equal(ed.docHash(), preHash, 'a true no-op changes nothing at all, not even authorship');
    assert.equal(v.refreshCalls, 0, 'a true no-op does not even trigger a repaint');
    // Public API only: the table's own first cell's entryIdx (relative to
    // blocks(1, ...), same +firstIdx convention as modelAt/gridText above)
    // through the same portable emptyCellInsertPos the implementation uses —
    // not `ed.lineStarts[ed.tables[0].startLine]`, which reaches into the
    // mock's private fields.
    const expected = emptyCellInsertPos(ed, 1 + model.grid[0][0].entryIdx);
    assert.equal(caretPos, expected, "reports the table's (unchanged) first cell position");
  });
});

describe('table-ops: deleteCol', () => {
  test('4. deleteCol(at=1) on a filled 2x2 -> 2x1', () => {
    const ed = buildFilledMidDocTable();
    const model = modelAt(ed, 1);
    const v = fakeView(ed, 3);
    const { caretPos, cell } = deleteCol(v, model, 1, 1, 1);

    const m2 = modelAt(ed, 1);
    assert.deepEqual(gridText(m2), [['a'], ['c']]);
    assert.equal(m2.rows, 2);
    assert.equal(m2.cols, 1);
    assert.deepEqual(cell, { r: 1, c: 0 }, 'nearest surviving column, same row');
    assert.equal(caretPos, cellCaret(ed, 1, 1, 0));
  });

  // Symmetric to deleteRow's rows===1 no-op (table-ops.js's own deliberate
  // extension beyond the brief's literal wording, documented in its source:
  // a 0-col table is equally degenerate).
  test('4b. deleteCol on an Nx1 table is a no-op (doc unchanged)', () => {
    const ed = new WgEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 3, 1, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    const preDoc = ed.text(0, ed.len());
    const preHash = ed.docHash();
    const model = modelAt(ed, 1);
    assert.equal(model.cols, 1);

    const v = fakeView(ed, 3);
    deleteCol(v, model, 1, 0);

    assert.equal(ed.text(0, ed.len()), preDoc);
    assert.equal(ed.docHash(), preHash, 'a true no-op changes nothing at all, not even authorship');
    assert.equal(v.refreshCalls, 0);
  });
});

describe('table-ops: deleteTable', () => {
  test('5. deleteTable on x/<table>/y -> doc is exactly x + y blocks again; undo restores the table text with ORIGINAL attribution', () => {
    const ed = buildFilledMidDocTable();
    const preDoc = ed.text(0, ed.len());
    const model = modelAt(ed, 1);
    const v = fakeView(ed, 3);
    const { caretPos } = deleteTable(v, model, 1);

    assert.equal(ed.text(0, ed.len()), 'x\ny');
    assert.equal(ed.blockCount(), 2);
    assert.deepEqual(
      ed.blocks(0, 2).map((b) => b.text),
      ['x', 'y'],
    );
    assert.deepEqual(
      ed.blocks(0, 2).map((b) => b.kind),
      [BLOCK_KINDS.PARAGRAPH, BLOCK_KINDS.PARAGRAPH],
    );
    assert.equal(caretPos, 1, 'the merge point (islandCharRange.from)');
    assert.equal(v.refreshCalls, 1);

    // deleteTable is NOT a rebuild (no insertTable involved) — undoing it is
    // a plain reversal of the one delete, so (unlike the rebuild ops above)
    // it restores the ORIGINAL per-author spans exactly, same as any other
    // undo of a replace (mock.test.mjs's "undo of a replace restores the
    // ORIGINAL per-author spans" behavior) — no attribution trade-off here.
    ed.undo();
    assert.equal(ed.text(0, ed.len()), preDoc, "undo restores the table's text");
    const restored = ed.blocks(0, ed.blockCount());
    const cellA = restored.find((b) => b.text === 'a');
    assert.ok(cellA, "cell 'a' is back");
    assert.ok(
      cellA.spans.some(([, author]) => author === 7),
      `cell 'a' keeps its ORIGINAL author (7), not the deleter's (3): ${JSON.stringify(cellA.spans)}`,
    );
  });
});

describe('table-ops: doc-start / doc-end edges (case 6)', () => {
  test('6a. deleteTable at doc start: surviving head block is repaired to PARAGRAPH, not left as a stale CELL/ROW/TABLE kind', () => {
    const ed = new WgEditor();
    ed.insertTable(0, 2, 2, 1, 0); // table is entry 0 (doc-start island)
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    const model = modelAt(ed, 0);
    const v = fakeView(ed, 3);

    const { caretPos } = deleteTable(v, model, 0);

    assert.equal(ed.text(0, ed.len()), '\ny');
    assert.equal(ed.blockCount(), 2);
    assert.deepEqual(
      ed.blocks(0, 2).map((b) => b.kind),
      [BLOCK_KINDS.PARAGRAPH, BLOCK_KINDS.PARAGRAPH],
      'the repaired head block no longer reports the deleted table kind',
    );
    assert.equal(caretPos, 0);
  });

  test('6b. insertRow at doc end (table is the last structure, no trailing content) has the same invariants as case 1', () => {
    const ed = new WgEditor();
    ed.load('a\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.lineStarts[1], ed.lineStarts[1], 'p', 7, 0);
    ed.applyEdit(ed.lineStarts[2], ed.lineStarts[2], 'q', 7, 0);
    ed.applyEdit(ed.lineStarts[3], ed.lineStarts[3], 'r', 7, 0);
    ed.applyEdit(ed.lineStarts[4], ed.lineStarts[4], 's', 7, 0);
    const preDoc = ed.text(0, ed.len());
    const preReal = realEntries(ed);
    const model = modelAt(ed, 1);

    const v = fakeView(ed, 3);
    const { caretPos } = insertRow(v, model, 1, 2); // append a new row at the end

    const m2 = modelAt(ed, 1);
    assert.deepEqual(gridText(m2), [
      ['p', 'q'],
      ['r', 's'],
      ['', ''],
    ]);
    assert.equal(ed.text(0, ed.len()), 'a\np\nq\nr\ns\n\n');
    assert.equal(caretPos, cellCaret(ed, 1, 2, 0), 'the appended row, first column (the default)');

    ed.undo();
    assert.equal(ed.text(0, ed.len()), preDoc);
    assert.deepEqual(realEntries(ed), preReal);
  });

  test('6c. deleteTable at doc end (table is the entire tail of the doc) merges back to just the preceding content', () => {
    const ed = new WgEditor();
    ed.load('a\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0); // nothing after the table at all
    const model = modelAt(ed, 1);
    const v = fakeView(ed, 3);

    const { caretPos } = deleteTable(v, model, 1);

    assert.equal(ed.text(0, ed.len()), 'a');
    assert.equal(ed.blockCount(), 1);
    assert.equal(caretPos, 1);
  });
});

// --- Task 6 review fix wave (HIGH-1): refill positions must come from a
// portable, re-derived mechanism (blockAt + tableModel + emptyCellInsertPos),
// never fixed arithmetic on insertAt — the mock's one-newline-per-block
// layout made `insertAt + k` numerically coincide with the correct answer,
// which is exactly why it went undetected against the mock and corrupted
// documents on the real wasm backend (sentinel/token block layout) instead.
describe('table-ops: mechanism (Task 6 review fix wave, HIGH-1)', () => {
  test('mechanism: every refill position is derived from a freshly recomputed cell index at the moment of that fill, not fixed insertAt+k arithmetic', () => {
    const ed = buildFilledMidDocTable(); // x/[[a,b],[c,d]] (author 7)/y
    const model = modelAt(ed, 1);
    const v = fakeView(ed, 3);
    // Mirrors insertRow(at=1)'s own grid transform exactly, so this test
    // knows which text belongs at which (r,c) independent of table-ops.js's
    // internals.
    const newRows = [
      ['a', 'b'],
      ['', ''],
      ['c', 'd'],
    ];

    // Captured the moment insertTable returns (before any refill) — the
    // SAME re-derivation findFreshTable performs, done independently here
    // rather than importing that (unexported) helper.
    let fresh = null;
    const realInsertTable = ed.insertTable.bind(ed);
    ed.insertTable = (pos, rows, cols, author, timeMs) => {
      const result = realInsertTable(pos, rows, cols, author, timeMs);
      const idx0 = ed.blockAt(pos);
      let tableIdx = idx0;
      for (let i = idx0; i >= 0 && i >= idx0 - 3; i--) {
        const [entry] = ed.blocks(i, i + 1);
        if (entry && entry.kind === TABLE) {
          tableIdx = i;
          break;
        }
      }
      const span = 1 + rows * (1 + 2 * cols);
      fresh = { tableIdx, grid: tableModel(ed.blocks(tableIdx, tableIdx + span), 0).grid };
      return result;
    };

    // For each refill call, checked LIVE (before it lands) against
    // emptyCellInsertPos of its cell's stable entryIdx: this is the only
    // valid way to check it, since a LATER (lower-k) fill shifts the
    // positions of cells filled EARLIER (higher-k) — recomputing once at
    // the very end and comparing against the whole call history would be
    // comparing positions from different points in time.
    const checked = [];
    const realApplyEdit = ed.applyEdit.bind(ed);
    ed.applyEdit = (from, to, text, author, timeMs, marks) => {
      if (fresh && from === to && text) {
        outer: for (let r = 0; r < newRows.length; r++) {
          for (let c = 0; c < newRows[r].length; c++) {
            if (newRows[r][c] === text) {
              const absIdx = fresh.tableIdx + fresh.grid[r][c].entryIdx;
              checked.push({ text, from, expected: emptyCellInsertPos(ed, absIdx) });
              break outer;
            }
          }
        }
      }
      return realApplyEdit(from, to, text, author, timeMs, marks);
    };

    insertRow(v, model, 1, 1);
    ed.insertTable = realInsertTable;
    ed.applyEdit = realApplyEdit;

    assert.equal(checked.length, 4, 'all 4 non-empty refills (a, b, c, d) were observed');
    for (const { text, from, expected } of checked) {
      assert.equal(from, expected, `fill of "${text}" at ${from} must equal emptyCellInsertPos of its recomputed cell (${expected})`);
    }
  });

  test('multi-length refill: cells with differing text lengths survive insertRow, back-to-front, in the right places', () => {
    const ed = new WgEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    ed.applyEdit(ed.lineStarts[1], ed.lineStarts[1], 'a', 7, 0);
    ed.applyEdit(ed.lineStarts[2], ed.lineStarts[2], 'bb', 7, 0);
    ed.applyEdit(ed.lineStarts[3], ed.lineStarts[3], 'ccc', 7, 0);
    ed.applyEdit(ed.lineStarts[4], ed.lineStarts[4], 'dddddd', 7, 0);
    const model = modelAt(ed, 1);
    assert.deepEqual(gridText(model), [
      ['a', 'bb'],
      ['ccc', 'dddddd'],
    ]);

    const v = fakeView(ed, 3);
    insertRow(v, model, 1, 1);

    const m2 = modelAt(ed, 1);
    assert.deepEqual(gridText(m2), [
      ['a', 'bb'],
      ['', ''],
      ['ccc', 'dddddd'],
    ]);
  });

  test('multi-length refill: cells with differing text lengths survive deleteCol, back-to-front, in the right places', () => {
    const ed = new WgEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    ed.applyEdit(ed.lineStarts[1], ed.lineStarts[1], 'p', 7, 0);
    ed.applyEdit(ed.lineStarts[2], ed.lineStarts[2], 'r', 7, 0);
    ed.applyEdit(ed.lineStarts[3], ed.lineStarts[3], 'qqqq', 7, 0);
    ed.applyEdit(ed.lineStarts[4], ed.lineStarts[4], 'ssssss', 7, 0);
    const model = modelAt(ed, 1);
    assert.deepEqual(gridText(model), [
      ['p', 'r'],
      ['qqqq', 'ssssss'],
    ]);

    const v = fakeView(ed, 3);
    deleteCol(v, model, 1, 1); // remove col 1 ("r", "ssssss")

    const m2 = modelAt(ed, 1);
    assert.deepEqual(gridText(m2), [['p'], ['qqqq']]);
  });
});

// End to end: whatever caretPos an op reports, typing there must land in the
// cell it named. This is the property the widget's refocus relies on.
describe('table-ops: the reported caret is where typing lands', () => {
  const cases = [
    ['insertRow above', (v, m) => insertRow(v, m, 1, 1, 1), [['a', 'b'], ['', 'Z'], ['c', 'd']]],
    ['insertRow below', (v, m) => insertRow(v, m, 1, 2, 0), [['a', 'b'], ['c', 'd'], ['Z', '']]],
    ['insertCol', (v, m) => insertCol(v, m, 1, 1, 1), [['a', '', 'b'], ['c', 'Z', 'd']]],
    ['deleteRow', (v, m) => deleteRow(v, m, 1, 0, 1), [['c', 'Zd']]],
    ['deleteCol', (v, m) => deleteCol(v, m, 1, 0, 1), [['b'], ['Zd']]],
  ];
  for (const [name, op, expected] of cases) {
    test(name, () => {
      const ed = buildFilledMidDocTable();
      const { caretPos } = op(fakeView(ed, 3), modelAt(ed, 1));
      ed.applyEdit(caretPos, caretPos, 'Z', 3, 0);
      assert.deepEqual(gridText(modelAt(ed, 1)), expected);
    });
  }
});
