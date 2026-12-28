// An editor of one person does not keep its changes for a server.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { TpwEditor } = require('../pkg-node/treapwriter_wasm.js');

const TEXT = 'a line of text';

// Far apart in time, so that no two are joined.
const type = (e, n) => {
  for (let i = 0; i < n; i++) e.applyEdit(1, 1, 'e', 1, i * 9000, -1);
};

test('changes nobody will ask for are let go, and asking for them says so', () => {
  const e = new TpwEditor();
  e.load(TEXT, 0);
  e.setAlone(true);
  type(e, 3000);
  assert.ok(e.collabPendingCount() <= 1024, `${e.collabPendingCount()} wait`);
  assert.throws(() => e.collabSendable(), /for one person/);
  assert.ok(e.canUndo());

  e.load(TEXT, 0);
  type(e, 3);
  assert.equal(e.collabSendable().batch.changes.length, 3);
});

test('an editor in a session keeps them all', () => {
  const e = new TpwEditor();
  e.load(TEXT, 0);
  type(e, 3000);
  assert.equal(e.collabPendingCount(), 3000);
});
