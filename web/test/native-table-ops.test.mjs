// The mock's native table ops, on the scenarios the wasm suite runs in
// crates/treapwriter-wasm/tests-node/native-table-ops.test.mjs, and
// nativeTableOp, which the DOM view's toolbar goes through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor, MARKS, BLOCK_KINDS } from '../src/mock-editor.js';
import { nativeTableOp } from '../src/table-native.js';

// "x", a 2x2 table holding A1 B1 / A2 B2, then "y".
function tableDoc() {
  const ed = new TpwEditor();
  ed.load('x\n', 1);
  ed.insertTable(ed.len(), 2, 2, 1, 0);
  ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
  const cells = ed.tableAt(2).cells;
  // Back to front, so the positions still ahead hold.
  const texts = ['A1', 'B1', 'A2', 'B2'];
  for (let i = 3; i >= 0; i--) ed.applyEdit(cells[i].pos, cells[i].pos, texts[i], 1, 0);
  return ed;
}

function grid(ed) {
  const g = ed.tableAt(2);
  return g.rows.map((r) => r.cells.map((i) => ed.text(g.cells[i].open, g.cells[i].close)));
}

const cell = (ed, r, c) => ed.tableAt(2).cells.find((x) => x.row === r && x.col === c);
const shape = (ed) => JSON.stringify([ed.text(0, ed.len()), ed.blocks(0, ed.blockCount())]);

// Undo puts back exactly what was there before, and redo what the op made.
function assertOneStep(ed, before) {
  const after = shape(ed);
  ed.undo();
  assert.equal(shape(ed), before, 'undo restores the table');
  ed.redo();
  assert.equal(shape(ed), after, 'redo restores the result');
}

test('inserting a row keeps marks in the other cells and is one exact undo step', () => {
  const ed = tableDoc();
  const a1 = cell(ed, 0, 0).pos;
  ed.toggleMark(a1, a1 + 2, MARKS.BOLD, true, 1, 0);
  const before = shape(ed);
  const caret = ed.tableInsertRow(cell(ed, 0, 1).pos + 1, 0, true, 2, 0);
  assert.deepEqual(grid(ed), [['A1', 'B1'], ['', ''], ['A2', 'B2']]);
  assert.equal(caret, cell(ed, 0, 1).pos + 1, 'the caret stays where it was');
  assert.ok(ed.marksAt(cell(ed, 0, 0).pos + 1) & MARKS.BOLD, 'A1 stays bold');
  assert.ok(ed.tablesValid());
  assertOneStep(ed, before);
  ed.undo();
  ed.tableInsertRow(a1, 0, false, 2, 0);
  assert.deepEqual(grid(ed), [['', ''], ['A1', 'B1'], ['A2', 'B2']], 'a row above the first');
  assert.ok(ed.marksAt(cell(ed, 1, 0).pos + 1) & MARKS.BOLD);
  assertOneStep(ed, before);
});

test('deleting rows and columns keeps the other cells and undoes exactly', () => {
  const ed = tableDoc();
  const before = shape(ed);
  ed.tableDeleteRow(cell(ed, 0, 0).pos, 0, 2, 0);
  assert.deepEqual(grid(ed), [['A2', 'B2']]);
  assertOneStep(ed, before);
  ed.undo();
  ed.tableDeleteColumn(cell(ed, 1, 1).pos, 0, 2, 0);
  assert.deepEqual(grid(ed), [['B1'], ['B2']]);
  assertOneStep(ed, before);
  ed.undo();
  ed.tableDeleteRow(cell(ed, 1, 0).pos, 1, 2, 0);
  assert.deepEqual(grid(ed), [['A1', 'B1']]);
  ed.tableDeleteRow(cell(ed, 0, 0).pos, 0, 2, 0);
  assert.equal(ed.tableAt(2), undefined, 'the last row takes the table');
  assert.equal(ed.text(0, ed.len()), 'x\ny');
});

test('column ops carry the column widths along', () => {
  const ed = tableDoc();
  assert.equal(ed.tableSetColumnWidths(2, [100, 200], 1, 0), true);
  ed.tableInsertColumn(cell(ed, 0, 0).pos, 0, false, 1, 0);
  assert.deepEqual(grid(ed), [['', 'A1', 'B1'], ['', 'A2', 'B2']]);
  assert.equal(ed.tableAt(2).attrs.colwidths, '100,100,200');
  ed.tableDeleteColumn(cell(ed, 0, 1).pos, 1, 1, 0);
  assert.equal(ed.tableAt(2).attrs.colwidths, '100,200');
  assert.deepEqual(grid(ed), [['', 'B1'], ['', 'B2']]);
  assert.equal(ed.tableSetColumnWidths(2, [], 1, 0), true);
  assert.equal(ed.tableAt(2).attrs.colwidths, undefined);
});

test('the header row is a table attribute that undoes', () => {
  const ed = tableDoc();
  assert.equal(ed.tableSetHeaderRow(2, true, 1, 0), true);
  assert.equal(ed.tableAt(2).attrs.headerrow, 'true');
  assert.equal(ed.tableSetHeaderRow(2, true, 1, 0), false, 'nothing to change');
  ed.undo();
  assert.equal(ed.tableAt(2).attrs.headerrow, undefined);
});

test('deleting a table keeps its neighbours and undo brings it back', () => {
  const ed = tableDoc();
  const before = shape(ed);
  const caret = ed.tableDelete(cell(ed, 1, 1).pos, 1, 0);
  assert.equal(ed.text(0, ed.len()), 'x\ny');
  assert.equal(caret, 2, 'the caret goes to what followed');
  assert.deepEqual(ed.blocks(0, ed.blockCount()).map((b) => b.kind), [BLOCK_KINDS.PARAGRAPH, BLOCK_KINDS.PARAGRAPH]);
  assertOneStep(ed, before);

  const alone = new TpwEditor();
  alone.load('', 1);
  alone.insertTable(0, 1, 2, 1, 0);
  const was = shape(alone);
  assert.equal(alone.tableDelete(0, 1, 0), 0);
  assert.deepEqual(alone.blocks(0, alone.blockCount()).map((b) => b.kind), [BLOCK_KINDS.PARAGRAPH]);
  assertOneStep(alone, was);
});

test('merging and splitting do nothing on the flat model', () => {
  const ed = tableDoc();
  assert.equal(ed.tableMergeCells(2, 0, 0, 1, 1, 1, 0), -1);
  assert.equal(ed.tableSplitCell(2, 0, 0, 1, 0), -1);
});

test('nativeTableOp places the caret as the rebuild does', () => {
  const ed = tableDoc();
  const head = cell(ed, 1, 1).pos;
  // Tab in the last cell appends a row and starts typing in its first cell.
  let caret = nativeTableOp(ed, 'insertRow', head, 2, 0, 1, 0);
  assert.equal(caret, cell(ed, 2, 0).pos);
  caret = nativeTableOp(ed, 'insertCol', caret, 1, 2, 1, 0);
  assert.equal(caret, cell(ed, 2, 1).pos, 'in the new column, on the same row');
  caret = nativeTableOp(ed, 'deleteRow', caret, 2, 1, 1, 0);
  assert.equal(caret, cell(ed, 1, 1).pos, 'on the row that took its place');
  assert.deepEqual(grid(ed), [['A1', '', 'B1'], ['A2', '', 'B2']]);
  assert.equal(nativeTableOp(ed, 'deleteTable', caret, 0, 0, 1, 0), 2);
  assert.equal(nativeTableOp(ed, 'insertRow', 0, 0, 0, 1, 0), null, 'outside every table');
  assert.equal(nativeTableOp({}, 'insertRow', 0, 0, 0, 1, 0), null, 'no native API');
});
