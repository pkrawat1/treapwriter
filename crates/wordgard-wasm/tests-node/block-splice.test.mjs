// lastBlockSplice over the wasm boundary: the block range a collabReceive
// changed, which the view splices into its HeightMap instead of resetting it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WgEditor } = require('../pkg-node/wordgard_wasm.js');

const DOC = 'p0\np1\np2\np3\np4';
// Each block is an open token, two chars and a close token.
const content = (i) => 4 * i + 1;

function editor() {
  const e = new WgEditor();
  e.load(DOC, 1);
  return e;
}

function receive(local, edit) {
  const peer = editor();
  edit(peer);
  local.collabReceive(peer.collabSendable().batch, false, []);
  return local.lastBlockSplice();
}

test('a remote keystroke reports only its block', () => {
  const e = editor();
  assert.deepEqual(receive(e, (p) => p.applyEdit(content(2) + 1, content(2) + 1, 'X', 2, 0, -1)), [2, 1, 1]);
});

test('a remote Enter and join report their block count change', () => {
  const e = editor();
  assert.deepEqual(receive(e, (p) => p.applyEdit(content(2) + 1, content(2) + 1, '\n', 2, 0, -1)), [2, 1, 2]);
  const f = editor();
  assert.deepEqual(receive(f, (p) => p.applyEdit(content(3) - 2, content(3), '', 2, 0, -1)), [2, 2, 1]);
  assert.equal(f.blockCount(), 4);
});

test('own receives report nothing changed; a local edit retires the splice', () => {
  const e = editor();
  assert.equal(e.lastBlockSplice(), null);
  e.applyEdit(content(1), content(1), 'X', 1, 0, -1);
  e.collabReceive(e.collabSendable().batch, true, []);
  assert.deepEqual(e.lastBlockSplice(), [0, 0, 0]);
  e.applyEdit(content(1), content(1), 'Y', 1, 0, -1);
  assert.equal(e.lastBlockSplice(), null);
});
