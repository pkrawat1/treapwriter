// The comment anchor mark through the real WASM build: the core accepts
// thread-id lists, refuses anything else, and an anchor survives a
// concurrent edit between two clients.
//
// Build first:  ./scripts/build-wasm.sh
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { at, keyRuns } from '../../../web/test/formatting-scenarios.mjs';

const require = createRequire(import.meta.url);
const wasm = require('../pkg-node/treapwriter_wasm.js');

describe('comment mark through the wasm boundary', () => {
  test('the core validates the id list and leaves the text alone when it refuses', () => {
    const ed = new wasm.TpwEditor();
    ed.load('abcdef', 1);
    ed.setMarkAttr(at(ed, 0, 1), at(ed, 0, 3), 'comment', 'c1 c2', 1, 1);
    assert.deepEqual(keyRuns(ed, 0, 'comment'), [[1, null], [2, 'c1 c2'], [3, null]]);
    for (const bad of ['', 'a;b', 'a  b', 'x'.repeat(33), '1 2 3 4 5 6 7 8 9']) {
      ed.setMarkAttr(at(ed, 0), at(ed, 0, 6), 'comment', bad, 1, 2);
    }
    assert.deepEqual(keyRuns(ed, 0, 'comment'), [[1, null], [2, 'c1 c2'], [3, null]]);
  });

  test('an anchor follows its words through a concurrent edit before it', () => {
    const server = new wasm.TpwServer();
    const [a, b] = [1, 2].map(() => {
      const ed = new wasm.TpwEditor();
      ed.load('the quick brown fox', 0);
      return ed;
    });
    const sync = (ed) => {
      for (const batch of server.changesSince(ed.collabVersion())) ed.collabReceive(batch, false, []);
      const s = ed.collabSendable();
      if (s && server.tryReceive(s.version, s.batch) >= 0) ed.collabReceive(s.batch, true, []);
    };
    a.setMarkAttr(at(a, 0, 4), at(a, 0, 9), 'comment', 'c1', 1, 1);
    b.applyEdit(at(b, 0), at(b, 0), 'Oh, ', 2, 1);
    for (let round = 0; round < 2; round++) for (const ed of [a, b]) sync(ed);
    assert.equal(a.docHash(), b.docHash());
    assert.equal(a.blocks(0, 1)[0].text, 'Oh, the quick brown fox');
    assert.deepEqual(keyRuns(b, 0, 'comment'), [[8, null], [5, 'c1'], [10, null]]);
  });
});
