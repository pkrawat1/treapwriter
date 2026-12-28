// Integration test: undo granularity through the real WASM build.
//
// Build first:  wasm-pack build crates/treapwriter-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/treapwriter-wasm/tests-node/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { TpwEditor } = require('../pkg-node/treapwriter_wasm.js');

function typeAt(e, pos, chars, t0, gapMs) {
  let t = t0;
  for (const ch of chars) {
    e.applyEdit(pos, pos, ch, 1, t);
    pos += ch.length;
    t += gapMs;
  }
  return pos;
}

test('without setUndoCoalesceMs every applyEdit is its own undo entry', () => {
  const e = new TpwEditor();
  e.load('', 1);
  typeAt(e, 1, 'ab', 0, 10);
  e.undo();
  assert.equal(e.textContent(0, e.len()), 'a');
});

test('setUndoLimit keeps only the newest undo presses', () => {
  const e = new TpwEditor();
  e.load('', 1);
  e.setUndoLimit(2);
  typeAt(e, 1, 'abcd', 0, 1000);
  assert.notEqual(e.undo(), -1);
  assert.notEqual(e.undo(), -1);
  assert.equal(e.undo(), -1);
  assert.equal(e.textContent(0, e.len()), 'ab');
});

test('setUndoCoalesceMs merges a typing burst; a pause starts a new entry', () => {
  const e = new TpwEditor();
  e.load('', 1);
  e.setUndoCoalesceMs(500);
  const end = typeAt(e, 1, 'hello', 0, 80);
  typeAt(e, end, ' world', 2000, 80);
  assert.equal(e.textContent(0, e.len()), 'hello world');

  e.undo();
  assert.equal(e.textContent(0, e.len()), 'hello');
  e.undo();
  assert.equal(e.textContent(0, e.len()), '');
  assert.equal(e.undo(), -1);
  e.redo();
  assert.equal(e.textContent(0, e.len()), 'hello');
});

test('a peer typing elsewhere keeps the local typing run one undo press', () => {
  const a = new TpwEditor();
  const b = new TpwEditor();
  a.load('hello', 1);
  b.load('hello', 1);
  a.setUndoCoalesceMs(500);
  b.applyEdit(1, 1, 'X', 2, 0);
  a.applyEdit(6, 6, '1', 1, 0);
  const [caret] = a.collabReceive(b.collabSendable().batch, false, [7]);
  a.applyEdit(caret, caret, '2', 1, 10);
  assert.equal(a.textContent(0, a.len()), 'Xhello12');
  a.undo();
  assert.equal(a.textContent(0, a.len()), 'Xhello');
  assert.equal(a.undo(), -1);
});

test('a peer typing over the local typing run ends it', () => {
  const a = new TpwEditor();
  const b = new TpwEditor();
  a.load('hello', 1);
  b.load('hello', 1);
  a.setUndoCoalesceMs(500);
  typeAt(a, 6, 'abc', 0, 1);
  const mine = a.collabSendable().batch;
  b.collabReceive(mine, false, []);
  a.collabReceive(mine, true, []);
  b.applyEdit(7, 8, 'X', 2, 3);
  a.collabReceive(b.collabSendable().batch, false, []);
  assert.equal(a.textContent(0, a.len()), 'helloaXc');
  a.applyEdit(9, 9, 'd', 1, 4);
  a.undo();
  assert.equal(a.textContent(0, a.len()), 'helloaXc');
});

test('startTypingRun lets typing join the undo group before it', () => {
  for (const told of [false, true]) {
    const e = new TpwEditor();
    e.load('abc', 1);
    e.setUndoCoalesceMs(500);
    e.beginUndoGroup();
    e.applyEdit(1, 4, '', 1, 0);
    e.applyEdit(1, 1, 'x', 1, 0);
    e.endUndoGroup();
    if (told) e.startTypingRun(1, 2, 1, 0);
    typeAt(e, 2, 'yz', 80, 80);
    e.undo();
    assert.equal(e.text(1, e.len() - 1), told ? 'abc' : 'x');
  }
});
