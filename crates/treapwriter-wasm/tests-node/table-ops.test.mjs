// Integration smoke test (Task 6 review fix wave): drives the real WASM
// build (wasm-pack --target nodejs) through web/src/plugins/table-ops.js's
// structural ops (insertRow, deleteTable) — the wasm-lane counterpart to
// web/test/table-ops.test.mjs, which only ever exercises the JS mock. Exists
// because the mock alone could not catch two real bugs the review found by
// driving pkg-node directly: HIGH-1 (refill positions encoded the mock's
// one-newline-per-block layout, corrupting real documents) and the
// follow-up MEDIUM (a naive '\n' bridge character, correct on the mock,
// leaks a permanent stray empty paragraph per rebuild on the real core's
// sentinel/token block layout). This file pins both fixes stay fixed.
//
// CI runs this file too (a `*.test.mjs` glob over this whole directory —
// see .github/workflows/ci.yml's "WASM integration tests" step), same as
// this directory's other integration tests (table.test.mjs, blocks.test.mjs,
// block-collab.test.mjs, remote.test.mjs, caret-islands.test.mjs,
// toolbar-items.test.mjs).
//
// Build first:  wasm-pack build crates/treapwriter-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/treapwriter-wasm/tests-node/table-ops.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { computeIslandCharRange, bisectBlockOpen } from '../../../web/src/view.js';
import { tableModel } from '../../../web/src/plugins/table-model.js';
import { insertRow, insertCol, deleteRow, deleteCol, deleteTable, emptyCellInsertPos } from '../../../web/src/plugins/table-ops.js';

const require = createRequire(import.meta.url);
const { TpwEditor } = require('../pkg-node/treapwriter_wasm.js');

const now = (() => {
  let t = 3_000_000;
  return () => (t += 16);
})(); // deterministic clock

// Block kind constant (see treapwriter-core::block) — not re-exported to JS,
// mirrored here as a plain number, same convention table.test.mjs already
// uses.
const TABLE = 11;

function fakeView(editor, authorId) {
  const view = { editor, authorId: () => authorId, refresh() {} };
  view.islandCharRange = (firstIdx, span) =>
    computeIslandCharRange(editor, { firstIdx }, editor.blocks(firstIdx, firstIdx + span));
  return view;
}

function modelAt(editor, firstIdx) {
  return tableModel(editor.blocks(firstIdx, editor.blockCount()), 0);
}

function topLevel(editor) {
  return editor.blocks(0, editor.blockCount()).filter((b) => b.depth === 0);
}

function gridText(model) {
  return model.grid.map((row) => row.map((cell) => (cell ? cell.text : null)));
}

// Builds "x" / a fresh rows*cols table / "y" as three clean top-level
// siblings, returning the table's flat entry index. Two pitfalls this
// sidesteps, both confirmed by direct execution against the real backend
// (not assumed by analogy with the mock):
//   - `load('x\n', ...)` then `insertTable(len(), ...)` — the mock's own
//     canonical fixture pattern (see web/test/table-ops.test.mjs) — does
//     NOT behave the same way here: the mock's insertTable absorbs 'x\n''s
//     own trailing empty line into the table's first cell, but the real
//     core's insertTable does not — it leaves that empty line as an extra,
//     separate top-level paragraph sitting between 'x' and the table.
//     Loading 'x' (no trailing newline) and appending '\ny' as a SEPARATE
//     edit avoids ever creating that line in the first place.
//   - Once 'x' and 'y' exist as two blocks, the correct position to insert
//     brand-new sibling content between them is not a naive offset/midpoint:
//     most candidate positions there NEST the new content one depth level
//     INSIDE 'x' instead of placing it as a sibling. The real core wraps
//     every block in open/close sentinel tokens that occupy real character
//     positions (see treapwriter-core's editor.rs test
//     `typing_enter_inside_a_cell_splits_within_the_cell`), so any position
//     still inside 'x''s own open/close scope nests into it — confirmed by
//     trying every candidate position from 0 to len() directly against the
//     real build. The one position that lands as a clean sibling is
//     `bisectBlockOpen(editor, 1)` — the leftmost position whose `blockAt()`
//     already reaches block 1 ('y'), i.e. 'y''s own open boundary.
function buildSandwich(editor, rows, cols) {
  editor.load('x', 1);
  editor.applyEdit(editor.len(), editor.len(), '\ny', 1, now());
  const insertAt = bisectBlockOpen(editor, 1);
  editor.insertTable(insertAt, rows, cols, 1, now());
  return editor.blocks(0, editor.blockCount()).findIndex((b) => b.kind === TABLE);
}

// Fills a freshly-inserted (all-empty) grid back-to-front, mirroring
// table-ops.js's own `rebuild()` fill order exactly — a later (lower-`k`)
// fill's position is never shifted by an earlier (higher-`k`, already
// applied) one, so `emptyCellInsertPos` computed fresh each iteration stays
// valid throughout.
function fillGridBackToFront(editor, tableIdx, model, texts) {
  const rows = texts.length;
  const cols = texts[0].length;
  for (let k = rows * cols - 1; k >= 0; k--) {
    const r = Math.floor(k / cols);
    const c = k % cols;
    const text = texts[r][c];
    if (!text) continue;
    const absIdx = tableIdx + model.grid[r][c].entryIdx;
    const pos = emptyCellInsertPos(editor, absIdx);
    editor.applyEdit(pos, pos, text, 1, now());
  }
}

describe('table-ops (real wasm build): structural ops smoke test', () => {
  test('insertRow on a filled 2x2 preserves all texts in the right cells', () => {
    const e = new TpwEditor();
    const tableIdx = buildSandwich(e, 2, 2);
    let model = modelAt(e, tableIdx);
    fillGridBackToFront(e, tableIdx, model, [
      ['a', 'b'],
      ['c', 'd'],
    ]);
    model = modelAt(e, tableIdx);
    assert.deepEqual(gridText(model), [
      ['a', 'b'],
      ['c', 'd'],
    ]);

    const v = fakeView(e, 3);
    insertRow(v, model, tableIdx, 1);

    const m2 = modelAt(e, tableIdx);
    assert.deepEqual(gridText(m2), [
      ['a', 'b'],
      ['', ''],
      ['c', 'd'],
    ]);
  });

  // Pins the review's MEDIUM fix (the blockModel-aware bridge/nudge in
  // table-ops.js's `rebuild()`): before that fix, each rebuild replaced the
  // deleted separator with a literal '\n' character unconditionally, which
  // the real core's sentinel/token model turns into a permanent, visible
  // empty paragraph rather than a transient line-boundary marker — three
  // rebuilds in a row left three stray blanks under the table. Confirmed by
  // direct execution against the real build both before this fix (leak
  // reproduced) and after (this test, green).
  test('three consecutive insertRows leave ZERO stray empty top-level paragraphs', () => {
    const e = new TpwEditor();
    const tableIdx = buildSandwich(e, 2, 2);
    const v = fakeView(e, 3);

    for (let i = 0; i < 3; i++) {
      const model = modelAt(e, tableIdx);
      insertRow(v, model, tableIdx, 1);
    }

    const top = topLevel(e);
    assert.equal(top.length, 3, 'exactly x, TABLE, y — no leaked empty paragraphs in between');
    assert.deepEqual(
      top.map((b) => b.kind),
      [0, TABLE, 0],
    );
    assert.equal(top[0].text, 'x');
    assert.equal(top[2].text, 'y');
  });

  // A rebuild deletes the old table's whole char range. Undo re-inserts its
  // tokens, and before the core recorded the kinds a range delete destroys,
  // every one of them came back as a plain paragraph.
  test('undo of insertRow restores the original table exactly', () => {
    const e = new TpwEditor();
    const tableIdx = buildSandwich(e, 2, 2);
    fillGridBackToFront(e, tableIdx, modelAt(e, tableIdx), [
      ['a', 'b'],
      ['c', 'd'],
    ]);
    const kindsOf = () => e.blocks(0, e.blockCount()).map((b) => b.kind);
    const hash = e.docHash();
    const kinds = kindsOf();

    insertRow(fakeView(e, 3), modelAt(e, tableIdx), tableIdx, 1);
    const grown = e.docHash();
    assert.equal(modelAt(e, tableIdx).rows, 3);

    assert.notEqual(e.undo(), -1);
    assert.deepEqual(kindsOf(), kinds);
    assert.deepEqual(gridText(modelAt(e, tableIdx)), [
      ['a', 'b'],
      ['c', 'd'],
    ]);
    assert.equal(e.docHash(), hash);

    assert.notEqual(e.redo(), -1);
    assert.equal(e.docHash(), grown);
    assert.notEqual(e.undo(), -1);
    assert.equal(e.docHash(), hash);
  });

  // The sentinel token model puts an empty cell's insert position one past
  // its bisected open token, unlike the mock, so this pins that the caret
  // each op reports really is inside the acted-on cell here too: typing at
  // it must land in that cell and nowhere else.
  const caretCases = [
    ['insertRow', (v, m, t) => insertRow(v, m, t, 1, 1), { r: 1, c: 1 }, [['a', 'b'], ['', 'Z'], ['c', 'd']]],
    ['insertCol', (v, m, t) => insertCol(v, m, t, 2, 0), { r: 0, c: 2 }, [['a', 'b', 'Z'], ['c', 'd', '']]],
    ['deleteRow', (v, m, t) => deleteRow(v, m, t, 1, 1), { r: 0, c: 1 }, [['a', 'Zb']]],
    ['deleteCol', (v, m, t) => deleteCol(v, m, t, 0, 1), { r: 1, c: 0 }, [['b'], ['Zd']]],
  ];
  for (const [name, op, expectedCell, expectedGrid] of caretCases) {
    test(`${name} reports a caret inside the acted-on cell`, () => {
      const e = new TpwEditor();
      const tableIdx = buildSandwich(e, 2, 2);
      fillGridBackToFront(e, tableIdx, modelAt(e, tableIdx), [
        ['a', 'b'],
        ['c', 'd'],
      ]);
      const { caretPos, cell } = op(fakeView(e, 3), modelAt(e, tableIdx), tableIdx);
      assert.deepEqual(cell, expectedCell);
      e.applyEdit(caretPos, caretPos, 'Z', 3, now());
      assert.deepEqual(gridText(modelAt(e, tableIdx)), expectedGrid);
    });
  }

  test('deleteTable mid-doc leaves exactly the two neighbor paragraphs', () => {
    const e = new TpwEditor();
    const tableIdx = buildSandwich(e, 2, 2);
    const model = modelAt(e, tableIdx);
    const v = fakeView(e, 3);

    deleteTable(v, model, tableIdx);

    const top = topLevel(e);
    assert.equal(top.length, 2);
    assert.deepEqual(
      top.map((b) => b.text),
      ['x', 'y'],
    );
  });
});
