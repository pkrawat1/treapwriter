// Integration test: undo granularity through the real WASM build.
//
// Build first:  wasm-pack build crates/wordgard-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/wordgard-wasm/tests-node/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WgEditor } = require('../pkg-node/wordgard_wasm.js');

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
  const e = new WgEditor();
  e.load('', 1);
  typeAt(e, 1, 'ab', 0, 10);
  e.undo();
  assert.equal(e.textContent(0, e.len()), 'a');
});

test('setUndoLimit keeps only the newest undo presses', () => {
  const e = new WgEditor();
  e.load('', 1);
  e.setUndoLimit(2);
  typeAt(e, 1, 'abcd', 0, 1000);
  assert.notEqual(e.undo(), -1);
  assert.notEqual(e.undo(), -1);
  assert.equal(e.undo(), -1);
  assert.equal(e.textContent(0, e.len()), 'ab');
});

test('setUndoCoalesceMs merges a typing burst; a pause starts a new entry', () => {
  const e = new WgEditor();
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
