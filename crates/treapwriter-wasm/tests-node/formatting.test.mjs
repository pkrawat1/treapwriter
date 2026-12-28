// Rich formatting through the real WASM build: valued inline marks, block
// attributes and the strike/sub/superscript bits. Runs the scenarios the
// mock suite runs (web/test/formatting-scenarios.mjs) against both backends,
// so a renderer sees the same answer whichever one it drives.
//
// Build first:  ./scripts/build-wasm.sh
// Run:          node --test crates/treapwriter-wasm/tests-node/formatting.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as mock from '../../../web/src/mock-editor.js';
import { scenarios, at, keyRuns, LINK } from '../../../web/test/formatting-scenarios.mjs';

const require = createRequire(import.meta.url);
const wasm = require('../pkg-node/treapwriter_wasm.js');

describe('formatting scenarios, wasm and mock alike', () => {
  for (const s of scenarios) {
    test(s.name, () => {
      const real = s.run(wasm);
      assert.deepEqual(real, s.expected);
      assert.deepEqual(s.run(mock), real);
    });
  }
});

describe('formatting through the wasm boundary', () => {
  test('attribute maps cross as plain objects, not Maps', () => {
    const ed = new wasm.TpwEditor();
    ed.load('ab', 1);
    ed.setMarkAttr(at(ed, 0), at(ed, 0, 2), 'color', 'red', 1, 1);
    ed.setBlockAttr(at(ed, 0), at(ed, 0), 'align', 'center', 1, 2);
    const [block] = ed.blocks(0, 1);
    for (const value of [block.attrs, block.spans[0][3], ed.markAttrsAt(at(ed, 0, 1)), ed.blockAttrs(0)]) {
      assert.equal(Object.getPrototypeOf(value), Object.prototype);
    }
  });

  test('applyEdit keeps its old six-argument form and rejects non-string attr values', () => {
    const ed = new wasm.TpwEditor();
    ed.load('ab', 1);
    ed.setMarkAttr(at(ed, 0), at(ed, 0, 2), 'link', LINK, 1, 1);
    ed.applyEdit(at(ed, 0, 1), at(ed, 0, 1), 'X', 1, 2);
    ed.applyEdit(at(ed, 0, 1), at(ed, 0, 1), 'Y', 1, 3, undefined, null);
    assert.deepEqual(keyRuns(ed, 0, 'link'), [[4, LINK]]);
    assert.throws(() => ed.applyEdit(at(ed, 0), at(ed, 0), 'Z', 1, 4, -1, { color: 5 }));
  });

  test('a removal passed as null clears a valued mark and a block attribute', () => {
    const ed = new wasm.TpwEditor();
    ed.load('ab', 1);
    ed.setMarkAttr(at(ed, 0), at(ed, 0, 2), 'highlight', 'yellow', 1, 1);
    ed.setBlockAttr(at(ed, 0), at(ed, 0), 'lang', 'rust', 1, 2);
    ed.setMarkAttr(at(ed, 0), at(ed, 0, 1), 'highlight', null, 1, 3);
    ed.setBlockAttrAt(0, 'lang', null, 1, 4);
    assert.deepEqual(keyRuns(ed, 0, 'highlight'), [[1, null], [1, 'yellow']]);
    assert.deepEqual(ed.blockAttrs(0), {});
  });

  test('valued marks converge across clients over the wire format', () => {
    const server = new wasm.TpwServer();
    const clients = [1, 2, 3].map(() => {
      const ed = new wasm.TpwEditor();
      ed.load('the quick brown fox', 0);
      return ed;
    });
    const sync = (ed) => {
      for (const batch of server.changesSince(ed.collabVersion())) ed.collabReceive(batch, false, []);
      const s = ed.collabSendable();
      if (s && server.tryReceive(s.version, s.batch) >= 0) ed.collabReceive(s.batch, true, []);
    };
    const [a, b, c] = clients;
    a.setMarkAttr(at(a, 0, 4), at(a, 0, 9), 'link', LINK, 1, 1);
    b.applyEdit(at(b, 0, 6), at(b, 0, 6), '-', 2, 1);
    c.setMarkAttr(at(c, 0), at(c, 0, 19), 'color', 'red', 3, 1);
    b.setMarkAttr(at(b, 0, 2), at(b, 0, 12), 'color', 'blue', 2, 2);
    for (let round = 0; round < 2; round++) for (const ed of clients) sync(ed);
    const hashes = new Set(clients.map((ed) => ed.docHash()));
    assert.equal(hashes.size, 1);
    assert.equal(a.blocks(0, 1)[0].text, 'the qu-ick brown fox');
    // The inserted '-' is foreign text inside the link when it landed.
    assert.deepEqual(keyRuns(a, 0, 'link'), [[4, null], [2, LINK], [1, null], [3, LINK], [10, null]]);
  });
});
