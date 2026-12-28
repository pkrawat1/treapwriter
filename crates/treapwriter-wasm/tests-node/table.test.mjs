// Integration test: drives the real WASM build (wasm-pack --target nodejs)
// through insertTable() and the nested block shape it produces via blocks().
//
// Build first:  wasm-pack build crates/treapwriter-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/treapwriter-wasm/tests-node/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { TpwEditor } = require('../pkg-node/treapwriter_wasm.js');

const now = (() => { let t = 3_000_000; return () => (t += 16); })(); // deterministic clock

// Block kind constants (see treapwriter-core::block) — not re-exported to JS,
// so mirrored here as plain numbers.
const TABLE = 11;
const ROW = 12;
const CELL = 13;

test('insertTable builds a balanced nested TABLE > ROW > CELL > PARAGRAPH tree', () => {
  const e = new TpwEditor();
  e.load('', 1);
  e.insertTable(0, 2, 3, 1, now());

  const blocks = e.blocks(0, e.blockCount());

  const tables = blocks.filter((b) => b.kind === TABLE);
  const rows = blocks.filter((b) => b.kind === ROW);
  const cells = blocks.filter((b) => b.kind === CELL);

  assert.equal(tables.length, 1, 'exactly one TABLE block');
  assert.equal(tables[0].depth, 0, 'TABLE sits at depth 0');

  assert.equal(rows.length, 2, 'exactly 2*1 = 2 ROW blocks for a 2x3 table');
  for (const row of rows) assert.equal(row.depth, 1, 'ROW sits at depth 1');

  assert.equal(cells.length, 6, 'exactly 2*3 = 6 CELL blocks for a 2x3 table');
  for (const cell of cells) assert.equal(cell.depth, 2, 'CELL sits at depth 2');

  // Container text includes all descendant text (sentinels stripped): a
  // freshly-inserted table has empty cells, so TABLE/ROW/CELL text is all "".
  assert.equal(tables[0].text, '');
  for (const cell of cells) assert.equal(cell.text, '');
});

test('typing into one cell updates only that cell (and the table/row containers), not sibling cells', () => {
  const e = new TpwEditor();
  e.load('', 1);
  e.insertTable(0, 2, 2, 1, now());

  const blocksBefore = e.blocks(0, e.blockCount());
  const cellsBefore = blocksBefore.filter((b) => b.kind === CELL);
  assert.equal(cellsBefore.length, 4);

  // Raw sentinel layout for a 2x2 table starting at pos 0 (see
  // Editor::insert_table): TABLE_OPEN(0) ROW_OPEN(1) CELL_OPEN(2)
  // PARA_OPEN(3) ... — position 3 is inside cell (0,0)'s inner paragraph,
  // the first content-bearing slot in the whole table.
  e.applyEdit(3, 3, 'hi', 1, now());

  const blocksAfter = e.blocks(0, e.blockCount());
  const cellsAfter = blocksAfter.filter((b) => b.kind === CELL);
  assert.equal(cellsAfter.length, 4);

  assert.equal(cellsAfter[0].text, 'hi', 'first cell got the typed text');
  for (let i = 1; i < cellsAfter.length; i++) {
    assert.equal(cellsAfter[i].text, '', `sibling cell ${i} stays empty`);
  }
});
