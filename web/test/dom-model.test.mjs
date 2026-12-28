import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends, buildRichDoc } from './dom-backends.mjs';
import {
  fetchRows, layoutStarts, runsFromSpans, atomOf, tableCells, ModelIndex, bisectLeaf, blockModelOf, TABLE, ROW, CELL,
} from '../src/dom/model.js';
import { insertTableAt, insertText, deleteBackward, deleteForward } from '../src/dom/commands.js';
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

function withTable(TpwEditor) {
  const e = buildRichDoc(TpwEditor);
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

for (const { name, TpwEditor } of backends) {
  test(`${name}: fetchRows starts line up with every leaf's text`, () => {
    const e = withTable(TpwEditor);
    const rows = fetchRows(e, 0, e.blockCount());
    assert.ok(rows.some((r) => r.kind === TABLE));
    assertLeavesLineUp(e, rows);
    const texts = rows.filter((r) => r.leaf).map((r) => r.text);
    assert.ok(texts.includes('A1') && texts.includes('B1') && texts.includes('after'));
  });

  test(`${name}: a window starting mid-document lines up too`, () => {
    const e = withTable(TpwEditor);
    const all = fetchRows(e, 0, e.blockCount());
    for (let from = 0; from < all.length; from++) {
      if (all[from].depth !== 0) continue;
      const part = fetchRows(e, from, e.blockCount());
      assert.deepEqual(part.map((r) => r.start), all.slice(from).map((r) => r.start), `window from ${from}`);
    }
  });

  test(`${name}: atoms are detected on math and image paragraphs only`, () => {
    const e = withTable(TpwEditor);
    const rows = fetchRows(e, 0, e.blockCount()).filter((r) => r.leaf);
    const atoms = rows.filter((r) => r.atom).map((r) => r.atom.type);
    assert.deepEqual(atoms, ['math', 'image']);
  });

  test(`${name}: ModelIndex.leafAt resolves every content position`, () => {
    const e = withTable(TpwEditor);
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

const wasm = backends.find((b) => b.name === 'wasm')?.TpwEditor;
const onCore = { skip: !wasm && 'needs the node wasm build' };

test('a row a merged cell covers whole is neither text nor a place for the caret', onCore, () => {
  const e = new wasm();
  e.load('top\nbelow', 0);
  const index = new ModelIndex(e);
  insertTableAt({ editor: e, index, author: 1, now: () => 0 }, 4, 2, 2);
  const at = e.blocks(1, 2)[0].pos;
  assert.ok(e.tableMergeCells(at, 0, 0, 1, 1, 1, 0) >= 0);
  const rows = fetchRows(e, 0, e.blockCount());
  const covered = rows.filter((r) => r.kind === ROW)[1];
  assert.deepEqual([covered.text, covered.leaf], ['', false]);
  assert.deepEqual(tableCells(rows, 1).trs.map((tr) => tr.cells.length), [1, 0]);
  assertLeavesLineUp(e, rows);
  assert.equal(index.leafAt(covered.start).start, covered.start + 3, 'the paragraph after the table');
  const last = new wasm();
  last.load('top', 0);
  last.insertTable(4, 2, 1, 1, 0);
  assert.ok(last.tableMergeCells(last.blocks(1, 2)[0].pos, 0, 0, 1, 0, 1, 0) >= 0);
  const li = new ModelIndex(last);
  const end = li.leafAt(last.len());
  assert.ok(end.leaf);
  assert.equal(end.idx, li.lastLeaf().idx);
});

// Text, a paragraph or a table put by a peer at every position of a document
// with a table, before any client has repaired it.
test('every character of a document that breaks the schema gets a row', onCore, () => {
  const build = new wasm();
  build.load('top\nbelow', 0);
  const index = new ModelIndex(build);
  const ctx = { editor: build, index, author: 1, now: () => 0 };
  insertTableAt(ctx, 4, 2, 2);
  ['a1', 'b1', 'a2', 'b2'].forEach((text, i) => {
    const pos = fetchRows(build, 0, build.blockCount()).filter((r) => r.leaf)[i + 1].start;
    insertText(ctx, pos, pos, text);
  });
  const table = build.collabSendable().batch;
  const open = '\uFDD0';
  const close = '\uFDD1';
  const inserts = [
    ['Zq', []],
    [`${open}Zq${close}`, []],
    [`${open.repeat(4)}Zq${close.repeat(4)}`, [TABLE, ROW, CELL]],
  ];
  for (const [insert, kinds] of inserts) {
    for (let p = 0; p <= build.len(); p++) {
      const e = new wasm();
      e.load('top\nbelow', 0);
      e.collabReceive(table, false, []);
      const sections = [{ retain: p }, { replace: { insert, deleted: '', deletedSpans: [] } }, { retain: e.len() - p }];
      const changes = [
        { replace: { sections: sections.filter((s) => s.retain !== 0) } },
        ...kinds.map((kind, k) => ({ block: { openPos: p + k, kind, prev: 0 } })),
      ];
      e.collabReceive({ author: 9, changes }, false, []);
      const where = `${JSON.stringify(insert)} at ${p}`;
      const rows = fetchRows(e, 0, e.blockCount());
      const leaves = rows.filter((r) => r.leaf);
      assert.equal(leaves.map((r) => r.text).join(''), e.textContent(0, e.len()), where);
      const idx = new ModelIndex(e);
      for (const r of leaves) {
        assert.equal(e.textContent(r.start, r.start + r.len), r.text, `${where}: ${r.text}`);
        if (r.text) assert.equal(idx.leafAt(r.start + 1).start, r.start, `${where}: leafAt in ${r.text}`);
      }
      rows.forEach((r, i) => {
        if (r.kind !== TABLE || r.leaf) return;
        const { trs, end } = tableCells(rows, i);
        assert.deepEqual(trs.flatMap((tr) => tr.cells.flatMap((c) => c.leaves)), rows.slice(i, end).filter((x) => x.leaf), where);
      });
      // Backspace and Delete at its edges leave everything else alone.
      const loose = leaves.find((r) => r.loose);
      if (!loose) continue;
      const doc = e.docHash();
      const c = { editor: e, index: idx, author: 1, now: () => 0 };
      deleteBackward(c, loose.start);
      deleteForward(c, loose.start + loose.len);
      assert.equal(e.docHash(), doc, where);
    }
  }
});
