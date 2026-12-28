// toJSON/fromJSON, canUndo/canRedo and clearHistory on both backends. The
// wasm suite (crates/treapwriter-wasm/tests-node/snapshot.test.mjs) adds what
// the mock's one-line-per-block model cannot hold.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { at } from './formatting-scenarios.mjs';
import { seed } from '../src/dom/demo-seed.js';

const all = (ed) => ed.blocks(0, ed.blockCount());
const para = (text, extra = {}) => ({ kind: 0, depth: 0, attrs: {}, runs: [{ text, marks: 0, attrs: {}, author: 1 }], ...extra });
const snap = (...blocks) => ({ v: 1, blocks });
const table = (...rows) => [{ kind: 11, depth: 0 }, ...rows.flat()];
const row = (...cells) => [{ kind: 12, depth: 1 }, ...cells.flatMap((attrs) => [{ kind: 13, depth: 2, attrs }, { kind: 0, depth: 3 }])];

// Two authors, marks, a comment, open keys, block attributes and a deletion
// on top of the page's own seed.
function build(TpwEditor) {
  const ed = seed(new TpwEditor());
  const p = at(ed, 1);
  ed.applyEdit(p + 4, p + 4, ' (by two)', 2, 1);
  ed.applyEdit(p, p + 1, '', 1, 2);
  ed.setMarkAttr(p + 2, p + 8, 'comment', 'c1 c2', 1, 3);
  ed.setMarkAttr(p + 5, p + 9, 'x-ref', 'a; b', 2, 4);
  ed.setBlockAttr(p, p, 'dir', 'auto', 1, 5);
  ed.setBlockAttr(p, p, 'x-id', '', 1, 5);
  ed.applyEdit(at(ed, 3, 3), at(ed, 3, 3), '\nsplit', 2, 6, 1);
  const cells = all(ed).findIndex((b) => b.kind === 11);
  ed.tableSetHeaderRow(ed.blocks(cells, cells + 1)[0].pos, true, 1, 7);
  return ed;
}

for (const { name, TpwEditor } of backends) {
  describe(`snapshot (${name})`, () => {
    test('a document comes back exactly, as an object and as text', () => {
      const ed = build(TpwEditor);
      const json = ed.toJSON();
      assert.equal(json.v, 1);
      for (const given of [json, JSON.stringify(json), JSON.stringify(ed)]) {
        const back = new TpwEditor();
        back.load('something else', 7);
        back.applyEdit(at(back, 0), at(back, 0), 'x', 7, 1);
        back.fromJSON(given);
        assert.deepEqual(all(back), all(ed));
        assert.equal(back.text(0, back.len()), ed.text(0, ed.len()));
        assert.equal(back.docHash(), ed.docHash());
        assert.deepEqual(back.toJSON(), json);
      }
    });

    test('loading leaves nothing to undo, to log or to send', () => {
      const ed = new TpwEditor();
      ed.fromJSON(build(TpwEditor).toJSON());
      assert.equal(ed.canUndo(), false);
      assert.equal(ed.canRedo(), false);
      assert.equal(ed.undo(), -1);
      assert.equal(ed.collabSendable() ?? null, null);
      assert.equal(ed.collabVersion(), 0);
      assert.deepEqual(ed.changeLog(5), []);
      assert.deepEqual(ed.deletions(0, ed.len()), []);

      const before = all(ed);
      ed.applyEdit(at(ed, 0), at(ed, 0), 'new', 3, 1);
      assert.notEqual(ed.undo(), -1);
      assert.deepEqual(all(ed), before);
    });

    test('keys this build does not know survive', () => {
      const ed = new TpwEditor();
      ed.fromJSON(snap(para('', { attrs: { future: 'a' }, runs: [{ text: 't', author: 1, attrs: { 'future-key': 'b' } }] })));
      assert.deepEqual(ed.blockAttrs(0), { future: 'a' });
      const [b] = ed.toJSON().blocks;
      assert.deepEqual([b.attrs, b.runs[0].attrs], [{ future: 'a' }, { 'future-key': 'b' }]);
    });

    test('an empty snapshot loads one empty paragraph', () => {
      const ed = new TpwEditor();
      ed.load('text', 1);
      ed.fromJSON(snap());
      assert.deepEqual(all(ed).map((b) => [b.kind, b.text]), [[0, '']]);
    });

    test('a bad snapshot throws and leaves the editor unchanged', () => {
      const ed = build(TpwEditor);
      ed.undo();
      const before = [all(ed), ed.docHash(), ed.canUndo(), ed.canRedo(), ed.collabSendable().batch.changes?.length];
      const good = { colspan: '1' };
      for (const [bad, message] of [
        [snap(para('a', { kind: 42 })), /block 0: kind 42 unknown/],
        [snap(para('a'), para('b', { depth: 2 })), /block 1: depth 2 skips/],
        [snap(para('a', { depth: 1 })), /block 0: depth 1 skips/],
        [snap(...table()), /block 0: a table without rows/],
        [snap(para('a'), ...table(), para('b')), /block 1: a table without rows/],
        [snap(...table(row(good, good), row(good))), /do not line up/],
        [snap(...table(row(good), row({ colspan: '2' }))), /do not line up/],
        [snap({ kind: 12, depth: 0 }), /block 0: kind 12 does not go there/],
        [snap(para('a', { attrs: { align: 'up' } })), /not allowed for align/],
        [snap(para('a', { attrs: { 'a b': 'c' } })), /malformed/],
        [snap(para('a\nb')), /line break/],
        [snap(para('', { runs: [{ text: 'a', author: 1, marks: 128 }] })), /unknown bit/],
        [snap(para('', { runs: [{ text: 'a', author: 1, attrs: { link: 'javascript:x' } }] })), /not allowed for link/],
        [snap(para('a', { tail: para('b').runs })), /outside every block/],
        [{ v: 2, blocks: [] }, /version 2/],
        [{ blocks: [] }, /./],
        [snap(para('', { runs: [{ text: 'a', author: -1 }] })), /./],
        ['{"v":1,', /./],
        [undefined, /./],
        [null, /./],
      ]) {
        assert.throws(() => ed.fromJSON(bad), (e) => message.test(e.message), JSON.stringify(bad));
      }
      assert.deepEqual([all(ed), ed.docHash(), ed.canUndo(), ed.canRedo(), ed.collabSendable().batch.changes?.length], before);
    });
  });

  describe(`undo availability (${name})`, () => {
    test('canUndo and canRedo follow undo and redo', () => {
      const ed = new TpwEditor();
      ed.load('abc', 1);
      const state = () => [ed.canUndo(), ed.canRedo()];
      assert.deepEqual(state(), [false, false]);
      ed.applyEdit(at(ed, 0), at(ed, 0), 'x', 1, 1);
      assert.deepEqual(state(), [true, false]);
      ed.undo();
      assert.deepEqual(state(), [false, true]);
      ed.redo();
      assert.deepEqual(state(), [true, false]);
      ed.undo();
      ed.applyEdit(at(ed, 0), at(ed, 0), 'y', 1, 1);
      assert.deepEqual(state(), [true, false]);
      ed.load('abc', 1);
      ed.beginUndoGroup();
      assert.deepEqual(state(), [false, false]);
      ed.applyEdit(at(ed, 0), at(ed, 0), 'z', 1, 1);
      assert.deepEqual(state(), [true, false], 'an open group counts');
      ed.endUndoGroup();
    });

    test('clearHistory forgets undo and redo but not the steps to sync', () => {
      const ed = new TpwEditor();
      ed.load('abc', 1);
      ed.setUndoCoalesceMs(1000);
      ed.applyEdit(at(ed, 0), at(ed, 0), 'x', 1, 1);
      ed.setMarkAttr(at(ed, 0), at(ed, 0, 2), 'color', 'red', 1, 2);
      ed.undo();
      ed.clearHistory();
      assert.deepEqual([ed.canUndo(), ed.canRedo(), ed.undo(), ed.redo()], [false, false, -1, -1]);
      assert.equal(all(ed)[0].text, 'xabc');
      assert.notEqual(ed.collabSendable() ?? null, null);
      // Typing that continues the forgotten run starts an entry of its own.
      ed.applyEdit(at(ed, 0, 1), at(ed, 0, 1), 'y', 1, 3);
      ed.undo();
      assert.equal(all(ed)[0].text, 'xabc');
      assert.equal(ed.canUndo(), false);
    });

    test('a copy is of its moment, and written in parts it is the snapshot', () => {
      const ed = build(TpwEditor);
      const json = JSON.stringify(ed.toJSON());
      const copy = ed.copyOut();
      ed.applyEdit(at(ed, 1), at(ed, 1) + 3, 'later', 3, 9);
      const parts = [];
      for (let part = copy.next(10); part; part = copy.next(10)) parts.push(part);
      copy.free();
      assert.equal(`{"v":1,"blocks":[${parts.join()}]}`, json);
    });

    test('blocks of a snapshot are put in the place of others, in one step', () => {
      const ed = build(TpwEditor);
      // Without who ended each line, which the mock does not keep apart.
      const blocks = (doc) => doc.toJSON().blocks.map(({ open, close, ...block }) => block);
      const was = blocks(ed);
      const other = snap(para('one', { kind: 1, attrs: { align: 'center' } }), ...table(row({}, {})), para('two'));
      // The first two blocks, then the last one, then more at the end.
      const last = all(ed).findLastIndex((b) => b.depth === 0);
      for (const [first, end] of [[0, 2], [last, last + 1], [ed.blockCount(), ed.blockCount()], [1, 1]]) {
        const before = blocks(ed);
        ed.putBlocks(first, end, other, 9, 5);
        const now = blocks(ed);
        const n = now.length - before.length + end - first;
        const put = new TpwEditor();
        put.fromJSON(other);
        assert.deepEqual(now.slice(first, first + n), blocks(put), `${first} to ${end}`);
        assert.deepEqual([...now.slice(0, first), ...now.slice(first + n)], [...before.slice(0, first), ...before.slice(end)]);
        ed.undo();
        assert.deepEqual(blocks(ed), before, `${first} to ${end} undone`);
        ed.redo();
        assert.deepEqual(blocks(ed), now, `${first} to ${end} again`);
        ed.undo();
      }
      assert.deepEqual(blocks(ed), was);
    });

    test('blocks go, and what is no snapshot changes nothing', () => {
      const ed = build(TpwEditor);
      const was = ed.toJSON();
      ed.putBlocks(1, 2, snap(), 9, 5);
      assert.deepEqual(ed.toJSON().blocks, was.blocks.toSpliced(1, 1));
      ed.undo();
      assert.deepEqual(ed.toJSON(), was);
      for (const bad of [{ v: 2, blocks: [] }, { v: 1 }, 'no JSON', snap(...table(row({}, {}), row({})))]) assert.throws(() => ed.putBlocks(1, 2, bad, 9, 5));
      assert.deepEqual(ed.toJSON(), was);
    });

    test('text of a block is put back with its authors', () => {
      const ed = build(TpwEditor);
      const was = ed.toJSON();
      const text = all(ed)[1].text;
      ed.putRuns(1, 2, 6, [{ text: 'AB', marks: 1, attrs: {}, author: 4 }, { text: 'c', marks: 0, attrs: { color: 'red' }, author: 5 }], 9, 5);
      assert.equal(all(ed)[1].text, `${text.slice(0, 2)}ABc${text.slice(6)}`);
      const runs = ed.toJSON().blocks[1].runs;
      assert.ok(runs.some((r) => r.text === 'AB' && r.author === 4 && r.marks === 1), JSON.stringify(runs));
      assert.ok(runs.some((r) => r.text === 'c' && r.author === 5 && r.attrs.color === 'red'));
      ed.undo();
      assert.deepEqual(ed.toJSON(), was);
      ed.putRuns(1, 0, text.length, [], 9, 5);
      assert.equal(all(ed)[1].text, '');
    });

    test('the demo seed cannot be undone', () => {
      const ed = seed(new TpwEditor());
      const before = all(ed);
      assert.equal(ed.canUndo(), false);
      assert.equal(ed.undo(), -1);
      assert.deepEqual(all(ed), before);
    });
  });
}

if (backends.length === 2) {
  test('a snapshot from either backend loads in the other', () => {
    const shape = (ed) =>
      all(ed)
        // A container repeats its content's text in the mock, and spans
        // there reach over the newline, so compare leaf runs by snapshot.
        .map((b) => [b.kind, b.depth, b.attrs])
        .concat(ed.toJSON().blocks.map((b) => b.runs));
    for (const [from, to] of [backends, [...backends].reverse()]) {
      const a = build(from.TpwEditor);
      const b = new to.TpwEditor();
      b.fromJSON(a.toJSON());
      assert.deepEqual(shape(b), shape(a), `${from.name} to ${to.name}`);
    }
  });
}
