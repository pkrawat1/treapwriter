// Making and keeping versions (src/versions.js), without a page. The panel and
// the view of one are in e2e/test_versions.py.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { seed } from '../src/dom/demo-seed.js';
import { MemoryVersions, VersionError, VersionKeeper, cleanList, openVersion, readVersion, writeVersion } from '../src/versions.js';

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const start = (editor) => editor.blocks(0, 1)[0].pos;
const until = async (done) => {
  for (let i = 0; i < 500 && !done(); i++) await wait(10);
  assert.ok(done(), String(done));
};
const TIMES = { pause: 100, stretch: 100000, breath: 5, turn: 60, first: 5, limit: 200 };

// What the keeper asks of a view.
function page(TpwEditor, store, { text = 'one\ntwo', times = {}, author = 1, locked = false, editor = new TpwEditor() } = {}) {
  if (text !== null) editor.load(text, 0);
  const view = { editor, locked, composing: null, _destroyed: false };
  const keeper = new VersionKeeper(store, { nameOf: (id) => ({ 1: 'Ann', 2: 'Bob' })[id] ?? null, times: { ...TIMES, ...times } });
  keeper.attach(view, () => [{ id: 'c1' }]);
  const type = (word) => {
    editor.applyEdit(start(editor), start(editor), word, author, Date.now());
    keeper.changed(author, true);
  };
  return { editor, view, keeper, type };
}

const texts = async (store) => (await store.list()).sort((a, b) => a.id - b.id).map((v) => store._all.find((x) => x.id === v.id)).map((v) => JSON.parse(v.content).doc.blocks.map((b) => b.runs.map((r) => r.text).join('')).join('|'));

for (const { name, TpwEditor } of backends) {
  describe(`versions (${name})`, () => {
    test('a version holds all of the document, of the moment it was asked for', async () => {
      const ed = seed(new TpwEditor());
      const was = ed.toJSON();
      const hash = ed.docHash();
      const threads = [{ id: 'c1', text: 'a "quote"' }];
      const writing = writeVersion(ed.copyOut(), threads);
      ed.applyEdit(1, 4, 'later', 2, 1);
      const { content } = await writing;
      const data = readVersion(content);
      assert.deepEqual(data, { doc: was, threads });
      assert.equal(openVersion(TpwEditor, data).docHash(), hash);
      assert.deepEqual(readVersion(JSON.parse(content)), data, 'a store may hand out the object');
    });

    test('the same document hashes the same, another one does not', async () => {
      const [a, b] = [new TpwEditor(), new TpwEditor()];
      for (const ed of [a, b]) seed(ed);
      const hash = async (ed) => (await writeVersion(ed.copyOut(), [])).hash;
      const first = await hash(a);
      assert.equal(await hash(b), first);
      b.putRuns(0, 0, 1, [{ text: 'W', marks: 1, attrs: {}, author: 0 }], 0, 1);
      assert.notEqual(await hash(b), first);
    });

    test('what is damaged or newer is refused', () => {
      const good = { v: 1, doc: { v: 1, blocks: [{ kind: 0, depth: 0, attrs: {}, runs: [] }] }, threads: [] };
      const why = (content) => {
        try {
          openVersion(TpwEditor, readVersion(content));
        } catch (err) {
          assert.ok(err instanceof VersionError, String(err));
          return err.why;
        }
        return null;
      };
      assert.equal(why(good), null);
      assert.equal(why({ ...good, threads: 'x' }), null);
      for (const bad of ['', '{"v":1', 'null', '[]', undefined, 7, {}, { v: 1 }, { ...good, doc: { v: 1 } }, { ...good, doc: { v: 1, blocks: [] } }, { ...good, doc: { v: 1, blocks: [{ kind: 99, depth: 0 }] } }, { ...good, doc: { v: 1, blocks: [{ kind: 0, depth: 0, attrs: { 'a b': '1' }, runs: [] }] } }]) {
        assert.equal(why(bad), 'damaged', JSON.stringify(bad));
      }
      assert.equal(why({ ...good, v: 2 }), 'newer');
      assert.equal(why({ ...good, doc: { ...good.doc, v: 2 } }), 'newer');
    });

    test('one is made of what was opened, and after a pause', async () => {
      const store = new MemoryVersions();
      const { type, keeper } = page(TpwEditor, store);
      await until(() => store._all.length === 1);
      assert.deepEqual(await texts(store), ['one|two']);
      for (const word of 'a b c d e f'.split(' ')) {
        type(word);
        await wait(15);
      }
      assert.equal((await store.list()).length, 1, 'not while somebody writes');
      await until(() => store._all.length === 2 && keeper.list.length === 2);
      assert.deepEqual(await texts(store), ['one|two', 'fedcbaone|two']);
      const last = keeper.list[0];
      assert.deepEqual([last.kind, last.name, last.people], ['auto', '', [{ id: 1, name: 'Ann' }]]);
      await wait(300);
      assert.equal((await store.list()).length, 2, 'and none without a change');
      keeper.detach();
    });

    test('a long stretch without a pause ends in one as well', async () => {
      const store = new MemoryVersions();
      const { type, keeper } = page(TpwEditor, store, { times: { pause: 60000, stretch: 60, breath: 25 } });
      await until(() => store._all.length === 1);
      for (let i = 0; i < 12; i++) {
        type('x');
        await wait(10);
      }
      await until(() => store._all.length === 2);
      keeper.detach();
    });

    test('an empty document makes none, a locked one neither', async () => {
      const store = new MemoryVersions();
      const a = page(TpwEditor, store, { text: '' });
      const b = page(TpwEditor, store, { locked: true });
      b.keeper.changed(2, false);
      await wait(200);
      assert.deepEqual(await store.list(), []);
      a.keeper.detach();
      b.keeper.detach();
    });

    test('a name goes to the version that is there, or makes one', async () => {
      const store = new MemoryVersions();
      const { type, keeper } = page(TpwEditor, store);
      const id = await keeper.keep();
      assert.equal(await keeper.keep({ kind: 'named', name: ' Draft\n1 ' }), id);
      assert.deepEqual(keeper.list.map((v) => v.name), ['Draft 1']);
      assert.notEqual(await keeper.keep({ kind: 'named', name: 'Sent' }), id, 'both names stay');
      type('x');
      await keeper.keep({ kind: 'named', name: 'Draft 2' });
      assert.deepEqual(keeper.list.map((v) => v.name).sort(), ['Draft 1', 'Draft 2', 'Sent']);
      keeper.detach();
    });

    test('several people do not keep the same version again', async () => {
      const store = new MemoryVersions();
      const people = [1, 2, 3, 4].map((author) => page(TpwEditor, store, { author }));
      await wait(300);
      assert.equal((await store.list()).length, 1, 'opened by all at once');
      // Two of them believe that they were last.
      for (const p of people) p.editor.applyEdit(start(p.editor), start(p.editor), 'new ', 2, 1);
      people[0].keeper.changed(2, false);
      people[1].keeper.changed(2, true);
      people[2].keeper.changed(2, true);
      people[3].keeper.changed(2, false);
      await until(() => store._all.length === 2);
      await wait(400);
      assert.deepEqual(await texts(store), ['one|two', 'new one|two']);
      for (const p of people) p.keeper.detach();
    });

    test('when the one who wrote last has left, another keeps it', async () => {
      const store = new MemoryVersions();
      const { editor, keeper } = page(TpwEditor, store);
      await until(() => store._all.length === 1);
      editor.applyEdit(start(editor), start(editor), 'new ', 2, 1);
      keeper.changed(2, false);
      await until(() => store._all.length === 2);
      assert.deepEqual((await store.list()).at(-1).people, [{ id: 2, name: 'Bob' }]);
      assert.equal((await store.list()).length, 2);
      keeper.detach();
    });

    test('a store that fails or does not answer is asked again', async () => {
      const store = new MemoryVersions();
      const warn = console.warn;
      console.warn = () => {};
      try {
        const { type, keeper } = page(TpwEditor, store);
        await until(() => store._all.length === 1);
        const save = store.save;
        let calls = 0;
        store.save = async function (v) {
          calls++;
          if (calls === 1) throw new Error('offline');
          if (calls === 2) return new Promise(() => {});
          return save.call(this, v);
        };
        type('x');
        await until(() => keeper.failed);
        assert.equal(keeper.failed, 'save');
        assert.deepEqual(await texts(store), ['one|two']);
        await until(() => calls === 3 && !keeper.failed && keeper.list.length === 2);
        assert.deepEqual(await texts(store), ['one|two', 'xone|two']);
        assert.deepEqual(keeper.list[0].people, [{ id: 1, name: 'Ann' }], 'still with who wrote it');
        store.save = () => {
          throw new Error('not even a promise');
        };
        type('y');
        await assert.rejects(keeper.keep({ kind: 'named', name: 'Mine' }));
        store.save = save;
        await keeper.keep({ kind: 'named', name: 'Mine' });
        assert.equal(keeper.list[0].name, 'Mine');
        keeper.detach();
      } finally {
        console.warn = warn;
      }
    });

    test('closing the editor keeps what was just written, though the store is slow', async () => {
      const store = new MemoryVersions();
      const { editor, view, type, keeper } = page(TpwEditor, store);
      await until(() => store._all.length === 1);
      const list = store.list;
      store.list = async function () {
        await wait(50);
        return list.call(this);
      };
      type('x');
      keeper.detach({ keep: true });
      view._destroyed = true;
      editor.free?.();
      await until(() => store._all.length === 2);
      assert.deepEqual(await texts(store), ['one|two', 'xone|two']);
    });
  });
}

test('a list from a host is not taken as it comes', () => {
  const list = cleanList([
    null, 'x', { id: {} }, { id: 1, time: 'never' },
    { id: 1, time: 5, name: `a\n${'b'.repeat(500)}`, kind: 'odd', people: [{ id: 'x' }, { id: 2, name: 7 }], hash: 3 },
    { id: 'b', time: '2026-01-02T03:04:05Z' },
  ]);
  assert.deepEqual(list.map((v) => v.id), ['b', 1]);
  assert.deepEqual([list[1].kind, list[1].people, list[1].hash, list[1].name.length], ['auto', [{ id: 2, name: '' }], '', 200]);
  assert.deepEqual(cleanList({ length: 3 }), []);
});

test('memory holds so many, and those with a name longest', async () => {
  const store = new MemoryVersions({ max: 3 });
  for (let i = 0; i < 6; i++) await store.save({ time: i, name: i === 1 ? 'Kept' : '', hash: `h${i}`, content: 'x'.repeat(10) });
  assert.deepEqual((await store.list()).map((v) => v.time), [1, 4, 5]);
  const small = new MemoryVersions({ units: 25 });
  for (let i = 0; i < 4; i++) await small.save({ time: i, name: '', hash: `h${i}`, content: 'x'.repeat(10) });
  assert.deepEqual((await small.list()).map((v) => v.time), [2, 3]);
  await assert.rejects(small.load('1'));
});
