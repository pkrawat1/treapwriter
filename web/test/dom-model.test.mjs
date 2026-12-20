import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends, buildRichDoc } from './dom-backends.mjs';
import {
  fetchRows, layoutStarts, runsFromSpans, atomOf, ModelIndex, bisectLeaf, blockModelOf, TABLE, CELL,
} from '../src/dom/model.js';
import { findFreshTable, emptyCellInsertPos } from '../src/plugins/table-ops.js';
import { SAMPLE_IMAGE_LINE } from '../src/plugins/image-widget.js';

// Every leaf's computed [start, start + len) must hold exactly its text.
function assertLeavesLineUp(editor, rows) {
  for (const r of rows) {
    if (!r.leaf) continue;
    assert.equal(editor.textContent(r.start, r.start + r.len), r.text, `leaf ${r.idx} text at its start`);
    if (blockModelOf(editor) === 'sentinel') assert.equal(editor.blockAt(r.start), r.idx, `leaf ${r.idx} owns its start`);
  }
}

function withTable(WgEditor) {
  const e = buildRichDoc(WgEditor);
  const at = e.len();
  // A separating empty paragraph first, so the mock's table does not glue
  // onto the code line (see seed.js).
  e.applyEdit(at, at, '\n', 0, 0);
  const tablePos = e.len();
  e.insertTable(tablePos, 2, 2, 0, 0);
  const { tableIdx, model } = findFreshTable(e, tablePos, 2, 2, 'test');
  for (let c = 1; c >= 0; c--) {
    const p = emptyCellInsertPos(e, tableIdx + model.grid[0][c].entryIdx);
    e.applyEdit(p, p, c ? 'B1' : 'A1', 0, 0);
  }
  const end = e.len();
  e.applyEdit(end, end, `\n$$x^2$$\n${SAMPLE_IMAGE_LINE}\nafter`, 0, 0);
  return e;
}

for (const { name, WgEditor } of backends) {
  test(`${name}: fetchRows starts line up with every leaf's text`, () => {
    const e = withTable(WgEditor);
    const rows = fetchRows(e, 0, e.blockCount());
    assert.ok(rows.some((r) => r.kind === TABLE));
    assertLeavesLineUp(e, rows);
    const texts = rows.filter((r) => r.leaf).map((r) => r.text);
    assert.ok(texts.includes('A1') && texts.includes('B1') && texts.includes('after'));
  });

  test(`${name}: a window starting mid-document lines up too`, () => {
    const e = withTable(WgEditor);
    const all = fetchRows(e, 0, e.blockCount());
    for (let from = 0; from < all.length; from++) {
      if (all[from].depth !== 0) continue;
      const part = fetchRows(e, from, e.blockCount());
      assert.deepEqual(part.map((r) => r.start), all.slice(from).map((r) => r.start), `window from ${from}`);
    }
  });

  test(`${name}: atoms are detected on math and image paragraphs only`, () => {
    const e = withTable(WgEditor);
    const rows = fetchRows(e, 0, e.blockCount()).filter((r) => r.leaf);
    const atoms = rows.filter((r) => r.atom).map((r) => r.atom.type);
    assert.deepEqual(atoms, ['math', 'image']);
  });

  test(`${name}: ModelIndex.leafAt resolves every content position`, () => {
    const e = withTable(WgEditor);
    const index = new ModelIndex(e);
    const rows = fetchRows(e, 0, e.blockCount()).filter((r) => r.leaf);
    for (const r of rows) {
      for (let p = r.start; p <= r.start + r.len; p++) {
        const got = index.leafAt(p);
        assert.equal(got.start, r.start, `pos ${p} in leaf ${r.idx}`);
      }
    }
    const cellLeaf = rows.find((r) => r.text === 'B1');
    assert.notEqual(index.cellOf(cellLeaf), -1);
    assert.equal(e.blocks(index.cellOf(cellLeaf), index.cellOf(cellLeaf) + 1)[0].kind, CELL);
    assert.equal(index.cellOf(rows[0]), -1);
    assert.equal(index.prevLeaf(cellLeaf).text, 'A1');
    assert.equal(index.nextLeaf(rows[0]).text, rows[1].text);
    assert.equal(index.lastLeaf().text, 'after');
  });
}

test('layoutStarts: sentinel arithmetic across a nested table', () => {
  const entries = [
    { kind: 0, depth: 0, text: 'ab' },
    { kind: 11, depth: 0, text: '' },
    { kind: 12, depth: 1, text: '' },
    { kind: 13, depth: 2, text: '' },
    { kind: 0, depth: 3, text: 'x' },
    { kind: 13, depth: 2, text: '' },
    { kind: 0, depth: 3, text: '' },
    { kind: 0, depth: 0, text: 'z' },
  ];
  const { starts, leaf } = layoutStarts(entries, 1, 'sentinel');
  // <ab><<<<x>><<>>>><z>
  assert.deepEqual(starts, [1, 5, 6, 7, 8, 12, 13, 18]);
  assert.deepEqual(leaf, [true, false, false, false, true, false, true, true]);
});

test('runsFromSpans clips past the text and merges same marks', () => {
  assert.deepEqual(runsFromSpans('abcd', [[2, 1, 0], [1, 2, 0], [5, 1, 1]]), [
    { text: 'abc', marks: 0 },
    { text: 'd', marks: 1 },
  ]);
  assert.deepEqual(runsFromSpans('ab', []), [{ text: 'ab', marks: 0 }]);
  assert.deepEqual(runsFromSpans('', [[1, 0, 0]]), []);
});

test('atomOf ignores non-paragraphs and partial patterns', () => {
  assert.equal(atomOf({ kind: 8, text: '$$x$$' }), null);
  assert.equal(atomOf({ kind: 0, text: 'a $$x$$' }), null);
  assert.equal(atomOf({ kind: 0, text: '$$x$$' }).src, 'x');
});

test('bisectLeaf finds the last leaf starting at or before pos', () => {
  const leaves = [{ start: 1 }, { start: 5 }, { start: 9 }];
  assert.equal(bisectLeaf(leaves, 0), -1);
  assert.equal(bisectLeaf(leaves, 1), 0);
  assert.equal(bisectLeaf(leaves, 7), 1);
  assert.equal(bisectLeaf(leaves, 99), 2);
});
