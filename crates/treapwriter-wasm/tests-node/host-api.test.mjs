// Integration test: what a host builds on, through the real WASM build. The
// change feed (lastChanges, mapPositions), untracked edits and the setters
// that say whether they applied run the scenarios the mock suite runs
// (web/test/host-api-scenarios.mjs), so the two backends cannot drift.
//
// Build first:  wasm-pack build crates/treapwriter-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/treapwriter-wasm/tests-node/

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as mock from '../../../web/src/mock-editor.js';
import { scenarios } from '../../../web/test/host-api-scenarios.mjs';

const require = createRequire(import.meta.url);
const wasm = require('../pkg-node/treapwriter_wasm.js');

test('an author above 16 bits is refused and nothing changes', () => {
  const e = new wasm.TpwEditor();
  e.load('ab', 1);
  const before = e.docHash();
  for (const author of [65536, 70000, -1]) {
    for (const call of [
      () => e.applyEdit(1, 1, 'Z', author, 0),
      () => e.toggleMark(1, 2, 1, true, author, 0),
      () => e.setBlockKind(1, 1, 1, author, 0),
      () => e.insertTable(1, 2, 2, author, 0),
      () => e.load('other', author),
    ]) assert.throws(call, /65535/);
  }
  assert.equal(e.docHash(), before);
  e.applyEdit(1, 1, 'Z', 65535, 0);
  assert.equal(e.textContent(0, e.len()).trim(), 'Zab');
});

describe('host API scenarios, wasm and mock alike', () => {
  for (const s of scenarios) {
    test(s.name, () => {
      const real = s.run(wasm);
      assert.deepEqual(real, s.expected);
      assert.deepEqual(s.run(mock), real);
    });
  }
});

describe('the host API through the wasm boundary', () => {
  test('lastChanges is a plain object of numbers and mapPositions a typed array or null', () => {
    const e = new wasm.TpwEditor();
    e.load('hello', 0);
    const seq = e.changeSeq();
    e.applyEdit(1, 1, 'ab', 1, 0);
    const last = e.lastChanges();
    assert.equal(Object.getPrototypeOf(last), Object.prototype);
    assert.deepEqual(last, { seq: seq + 1, remote: false, changes: [{ from: 1, delLen: 0, insLen: 2 }] });
    assert.equal(typeof last.seq, 'number');
    assert.deepEqual(Array.from(e.mapPositions([3, 4], seq)), [5, 6]);
    assert.deepEqual(Array.from(e.mapPositions(new Uint32Array([1]), seq, -1)), [1]);
    assert.equal(e.mapPositions([3], seq + 2), null);
    assert.equal(e.mapPositions([3], NaN), null);
    assert.deepEqual(Array.from(e.mapPositions([], seq)), []);
  });

  test('a table op and a remote batch with its repair are one application each', () => {
    const a = new wasm.TpwEditor();
    a.load('one\ntwo\nthree', 0);
    const b = new wasm.TpwEditor();
    b.load('one\ntwo\nthree', 0);
    // A types into the paragraph B deletes: A's text is left outside every
    // block, and A's repair wraps it inside the same receive.
    const two = a.text(0, a.len()).indexOf('two');
    a.applyEdit(two + 1, two + 1, 'X', 1, 0);
    b.applyEdit(two - 1, two + 4, '', 2, 0);
    let seq = a.changeSeq();
    const anchor = a.text(0, a.len()).indexOf('ree');
    a.collabReceive(b.collabSendable().batch, false, []);
    const last = a.lastChanges();
    assert.deepEqual([last.seq, last.remote], [seq + 1, true]);
    assert.ok(last.changes.length >= 2, JSON.stringify(last.changes));
    assert.deepEqual(a.blocks(0, a.blockCount()).map((x) => x.text), ['one', 'X', 'three']);
    assert.equal(a.mapPositions([anchor], seq)[0], a.text(0, a.len()).indexOf('ree'));

    a.insertTable(1, 2, 2, 1, 1);
    const table = a.blocks(0, a.blockCount()).find((x) => x.kind === 11).pos;
    seq = a.changeSeq();
    a.tableInsertColumn(table, 0, true, 1, 2);
    assert.equal(a.changeSeq(), seq + 1);
    assert.ok(a.lastChanges().changes.length >= 2);
    assert.equal(a.lastChanges().remote, false);
  });

  test('an untracked table and split are skipped by undo inside an open group', () => {
    const e = new wasm.TpwEditor();
    e.load('abcdef', 0);
    e.beginUndoGroup();
    e.applyEdit(3, 3, 'X', 1, 0);
    e.beginUntracked();
    e.applyEdit(2, 2, '__', 1, 1);
    e.insertTable(e.len() - 1, 1, 1, 1, 2);
    e.endUntracked();
    const p = e.text(0, e.len()).indexOf('X') + 1;
    e.applyEdit(p, p, '\u{1F600}', 1, 3);
    e.endUndoGroup();
    assert.equal(e.blocks(0, 1)[0].text.startsWith('a__bX\u{1F600}c'), true);
    e.undo();
    assert.equal(e.blocks(0, 1)[0].text.startsWith('a__bcdef'), true);
    assert.equal(e.blocks(0, e.blockCount()).filter((x) => x.kind === 11).length, 1);
    assert.equal(e.canUndo(), false);
    assert.ok(e.tablesValid());
  });
});
