// toJSON/fromJSON through the real WASM build, on a document with every
// thing the clipboard IR used to lose: comment anchors, a header row, a
// merged cell and who wrote what. web/test/snapshot.test.mjs covers what
// both backends share, refusals included.
//
// Build first:  ./scripts/build-wasm.sh
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { at, TABLE } from '../../../web/test/formatting-scenarios.mjs';
import { seed } from '../../../web/src/dom/demo-seed.js';

const require = createRequire(import.meta.url);
const { TpwEditor, TpwServer } = require('../pkg-node/treapwriter_wasm.js');

const all = (ed) => ed.blocks(0, ed.blockCount());

function demoDocument() {
  const ed = seed(new TpwEditor());
  ed.applyEdit(at(ed, 1, 4), at(ed, 1, 4), ' (typed by one)', 1, 1);
  ed.applyEdit(at(ed, 1, 9), at(ed, 1, 9), 'two', 2, 2);
  ed.setMarkAttr(at(ed, 1, 2), at(ed, 1, 12), 'comment', 'thread-1 thread-2', 1, 3);
  const table = all(ed).findIndex((b) => b.kind === TABLE);
  const pos = ed.blocks(table, table + 1)[0].pos;
  assert.ok(ed.tableSetHeaderRow(pos, true, 1, 4));
  assert.notEqual(ed.tableMergeCells(pos, 1, 0, 2, 1, 2, 5), -1);
  const cell = ed.tableAt(pos).cells.find((c) => c.rowspan === 2);
  ed.applyEdit(cell.pos, cell.pos, 'merged\ntwo paragraphs', 2, 6);
  return ed;
}

describe('snapshot through the wasm boundary', () => {
  test('the demo document comes back exactly, with nothing to undo or send', () => {
    const ed = demoDocument();
    const back = new TpwEditor();
    back.fromJSON(ed.toJSON());

    assert.deepEqual(all(back), all(ed));
    const authors = (e) => all(e).map((b) => b.spans.map(([len, author]) => [len, author]));
    assert.deepEqual(authors(back), authors(ed));
    assert.deepEqual(new Set(authors(back).flat().map(([, a]) => a)), new Set([0, 1, 2]));
    assert.equal(back.docHash(), ed.docHash());

    const blocks = all(back);
    assert.ok(blocks[1].spans.some((s) => s[3]?.comment === 'thread-1 thread-2'));
    assert.equal(blocks.find((b) => b.kind === TABLE).attrs.headerrow, 'true');
    assert.ok(blocks.some((b) => b.attrs.colspan === '2' && b.attrs.rowspan === '2'));

    assert.equal(back.undo(), -1);
    assert.equal(back.canUndo(), false);
    assert.equal(back.collabSendable(), null);
  });

  test('a client that joins from a snapshot converges with the one that wrote it', () => {
    const server = new TpwServer();
    const sync = (ed) => {
      for (const batch of server.changesSince(ed.collabVersion())) ed.collabReceive(batch, false, []);
      const s = ed.collabSendable();
      if (s && server.tryReceive(s.version, s.batch) >= 0) ed.collabReceive(s.batch, true, []);
    };
    const a = demoDocument();
    sync(a);
    const b = new TpwEditor();
    b.fromJSON(JSON.stringify(a.toJSON()));
    b.collabJoin(a.collabVersion());
    assert.equal(b.collabVersion(), server.version());

    a.applyEdit(at(a, 3, 2), at(a, 3, 2), 'from a\n', 1, 10);
    b.applyEdit(at(b, 0), at(b, 0), 'from b ', 2, 11);
    b.setBlockAttr(at(b, 1), at(b, 1), 'lineheight', '1.5', 2, 12);
    for (let round = 0; round < 2; round++) for (const ed of [a, b]) sync(ed);
    assert.equal(a.docHash(), b.docHash());
    assert.deepEqual(all(a), all(b));
  });
});
