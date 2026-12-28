// Rich formatting on the JS mock: valued inline marks, block attributes and
// the strike/sub/superscript bits. The scenarios are shared with the wasm
// suite (crates/treapwriter-wasm/tests-node/formatting.test.mjs), which holds
// the real core to the same expectations.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor, TpwServer, MARKS, BLOCK_KINDS } from '../src/mock-editor.js';
import { scenarios, at, keyRuns } from './formatting-scenarios.mjs';
import { markAttrValid, blockAttrValid } from '../src/format-attrs.js';

describe('formatting scenarios (mock)', () => {
  for (const s of scenarios) {
    test(s.name, () => {
      assert.deepEqual(s.run({ TpwEditor, TpwServer }), s.expected);
    });
  }
});

describe('formatting constants and validation (mock)', () => {
  test('the new mark bits and the task kind match the core', () => {
    assert.equal(MARKS.STRIKE, 16);
    assert.equal(MARKS.SUB, 32);
    assert.equal(MARKS.SUPERSCRIPT, 64);
    assert.equal(BLOCK_KINDS.TASK, 14);
  });

  test('value rules mirror the core', () => {
    assert.ok(markAttrValid('link', 'https://x.example/a?b=c'));
    assert.ok(!markAttrValid('link', 'java\tscript:alert(1)'));
    assert.ok(!markAttrValid('link', 'DATA:text/html,x'));
    assert.ok(!markAttrValid('link', 'a\u0007b'));
    assert.ok(markAttrValid('color', 'rgb(1, 2, 3)') && !markAttrValid('color', 'red;x'));
    assert.ok(markAttrValid('font', '"Times New Roman", serif') && !markAttrValid('font', 'a{b}'));
    assert.ok(markAttrValid('size', '12pt') && markAttrValid('size', '.5px'));
    assert.ok(!markAttrValid('size', '0pt') && !markAttrValid('size', '401px') && !markAttrValid('size', '12em'));
    assert.ok(blockAttrValid('indent', '8') && !blockAttrValid('indent', '9'));
    assert.ok(blockAttrValid('colwidths', '120,80') && !blockAttrValid('colwidths', '120,,80'));
    assert.ok(blockAttrValid('lang', 'c++') && !blockAttrValid('lang', 'a b'));
  });

  test('a peer that set the same key later wins the overlap in both orders of arrival', () => {
    const server = new TpwServer();
    const [a, b] = [0, 1].map(() => {
      const ed = new TpwEditor();
      ed.load('abcdef', 0);
      return ed;
    });
    const sync = (ed) => {
      for (const batch of server.changesSince(ed.collabVersion())) ed.collabReceive(batch, false, []);
      const s = ed.collabSendable();
      if (s && server.tryReceive(s.version, s.batch) >= 0) ed.collabReceive(s.batch, true, []);
    };
    b.setMarkAttr(0, 4, 'color', 'red', 2, 1);
    a.setMarkAttr(2, 6, 'color', 'blue', 1, 1);
    sync(b);
    sync(a);
    sync(b);
    assert.deepEqual(keyRuns(a, 0, 'color'), [[2, 'red'], [4, 'blue']]);
    assert.deepEqual(keyRuns(b, 0, 'color'), [[2, 'red'], [4, 'blue']]);
    assert.equal(a.docHash(), b.docHash());
  });

  test('a peer typing inside a link gets the link only from the sender', () => {
    const server = new TpwServer();
    const [a, b] = [0, 1].map(() => {
      const ed = new TpwEditor();
      ed.load('abcdef', 0);
      return ed;
    });
    a.setMarkAttr(1, 5, 'link', 'https://a.example', 1, 1);
    let s = a.collabSendable();
    server.tryReceive(s.version, s.batch);
    a.collabReceive(s.batch, true, []);
    for (const batch of server.changesSince(b.collabVersion())) b.collabReceive(batch, false, []);
    a.applyEdit(3, 3, 'XY', 1, 2);
    s = a.collabSendable();
    assert.deepEqual(s.batch.changes[0].attrs, { link: 'https://a.example' });
    server.tryReceive(s.version, s.batch);
    a.collabReceive(s.batch, true, []);
    for (const batch of server.changesSince(b.collabVersion())) b.collabReceive(batch, false, []);
    assert.deepEqual(keyRuns(b, 0, 'link'), [[1, null], [6, 'https://a.example'], [1, null]]);
    assert.equal(a.docHash(), b.docHash());
  });

  test('a plain document hashes as it did before valued marks existed', () => {
    const ed = new TpwEditor();
    ed.load('abc\ndef', 3);
    const before = ed.docHash();
    ed.setMarkAttr(at(ed, 0), at(ed, 0, 2), 'color', 'red', 3, 1);
    ed.setBlockAttr(0, 0, 'align', 'right', 3, 2);
    assert.notEqual(ed.docHash(), before);
    ed.undo();
    ed.undo();
    assert.equal(ed.docHash(), before);
  });
});
