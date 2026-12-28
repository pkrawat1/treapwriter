// An image stays an image when two people's edits, or an undo beside a peer's
// edit, put text in its paragraph, and a source someone wrote stays text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows } from '../src/dom/model.js';
import { WholeAtoms } from '../src/dom/whole-atoms.js';
import { TpwServer as MockServer } from '../src/mock-editor.js';

const serverOf = (name) => (name === 'mock' ? MockServer
  : createRequire(import.meta.url)('../../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js').TpwServer);

const [A, B] = ['a', 'b'].map((x) => `![${x}](https://x.test/${x}.png)`);

for (const { name, TpwEditor } of backends) {
  // People with the parts of a view that WholeAtoms uses.
  function room(text, n = 2) {
    const server = new (serverOf(name))();
    let time = 0;
    const people = Array.from({ length: n }, (_, i) => {
      const editor = new TpwEditor();
      editor.load(text, 0);
      editor.setUndoCoalesceMs?.(0);
      const index = new ModelIndex(editor);
      const leaves = () => fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf);
      const view = {
        editor,
        index,
        get leaves() {
          return leaves();
        },
        applyUntracked(edit) {
          editor.beginUntracked();
          try {
            edit(editor, { editor, index, author: i + 1, now: () => (time += 5000) });
          } finally {
            editor.endUntracked();
          }
        },
      };
      const whole = new WholeAtoms(view);
      const put = (from, to, text) => editor.applyEdit(from, to, text, i + 1, (time += 5000));
      return {
        editor,
        lines: () => leaves().map((r) => (r.atom ? `<${r.text[2]}>` : r.text)),
        kinds: () => leaves().map((r) => r.kind),
        type: (line, off, text) => put(leaves()[line].start + off, leaves()[line].start + off, text),
        see: () => whole.see(leaves()),
        clear: (a, b) => put(leaves()[a].start, leaves()[b].start + leaves()[b].len, ''),
        // As an undo that brings `text` back would.
        bring(line, text) {
          whole.note();
          put(leaves()[line].start, leaves()[line].start, text);
          whole.settle();
        },
        cut: (line, from, to) => put(leaves()[line].start + from, leaves()[line].start + to, ''),
        kind: (line, kind) => editor.setBlockKind(leaves()[line].start, leaves()[line].start, kind, i + 1, (time += 5000)),
        undo() {
          whole.note();
          editor.undo();
          whole.settle();
        },
        redo() {
          whole.note();
          editor.redo();
          whole.settle();
        },
        sync() {
          for (const b of server.changesSince(editor.collabVersion())) {
            whole.note({ remote: true });
            editor.collabReceive(b, false, []);
          }
          whole.settle();
          const out = editor.collabSendable();
          if (!out) return;
          assert.ok(server.tryReceive(out.version, out.batch) >= 0);
          editor.collabReceive(out.batch, true, []);
        },
      };
    });
    // Each in turn, until all have everything.
    const settle = (...order) => {
      for (const i of [...order, ...order, ...order]) people[i].sync();
      for (const p of people) assert.deepEqual(p.lines(), people[0].lines());
      if (name !== 'mock') for (const p of people) assert.equal(p.editor.docHash(), people[0].editor.docHash());
      return people[0].lines();
    };
    return { people, settle };
  }

  test(`${name}: text typed on the line a peer puts an image on gets a line of its own`, () => {
    for (const order of [[0, 1], [1, 0]]) {
      const r = room('one\n\ntwo');
      r.people[0].type(1, 0, 'typed');
      r.people[1].type(1, 0, A);
      assert.deepEqual(r.settle(...order).sort(), ['<a>', 'one', 'two', 'typed'].sort());
      assert.deepEqual(r.people[0].lines().slice(1, 3).sort(), ['<a>', 'typed'].sort());
      r.people[0].undo();
      assert.ok(r.settle(...order).includes('<a>'));
    }
  });

  test(`${name}: two images put on one line are both images, whoever else is typing`, () => {
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
      const r = room('one\n\ntwo', 3);
      r.people[0].type(1, 0, A);
      r.people[1].type(1, 0, B);
      r.people[2].type(0, 3, '!');
      const lines = r.settle(...order);
      assert.deepEqual([lines[0], lines[3]], ['one!', 'two']);
      assert.deepEqual(lines.slice(1, 3).sort(), ['<a>', '<b>']);
    }
  });

  test(`${name}: text an undo brings back to a line that has an image now gets its own`, () => {
    const r = room('one\nword\ntwo');
    r.people[0].cut(1, 0, 4);
    r.settle(0, 1);
    r.people[1].type(1, 0, A);
    r.settle(1, 0);
    r.people[0].undo();
    const lines = r.settle(0, 1);
    assert.deepEqual([lines.length, lines[0], lines[3]], [4, 'one', 'two']);
    assert.deepEqual(lines.slice(1, 3).sort(), ['<a>', 'word']);
    r.people[0].redo();
    assert.ok(r.settle(0, 1).includes('<a>'));
  });

  test(`${name}: a source someone wrote inside a line stays text`, () => {
    // A peer writes it while this one has edits nobody has seen.
    const r = room('see  here\ntwo');
    r.people[0].type(1, 0, 'x');
    r.people[1].type(0, 4, A);
    assert.deepEqual(r.settle(1, 0), [`see ${A} here`, 'xtwo']);
    // The same source is an image elsewhere.
    r.people[1].type(1, 4, `\n${B}`);
    r.people[0].type(1, 0, 'y');
    r.settle(1, 0);
    r.people[1].type(0, 0, `${B} `);
    r.people[0].type(1, 0, 'z');
    assert.deepEqual(r.settle(1, 0), [`${B} see ${A} here`, 'zyxtwo', '<b>']);
    // An undo that is exact takes the line back to what it was.
    const s = room(`see ${A}`);
    s.people[0].cut(0, 0, 4);
    assert.deepEqual(s.people[0].lines(), ['<a>']);
    s.people[0].undo();
    assert.deepEqual(s.people[0].lines(), [`see ${A}`]);
  });

  test(`${name}: an image that comes back in one line with text gets its own when it was drawn before`, () => {
    // A peer's change to a table can take out what was between the two.
    const r = room(`one\n${A}\n\ntwo`);
    r.people[0].see();
    r.people[0].cut(1, 0, A.length);
    r.people[1].type(0, 0, 'x');
    r.settle(0, 1);
    r.people[0].bring(1, `word${A}`);
    assert.deepEqual(r.settle(0, 1), ['xone', 'word', '<a>', '', 'two']);
    r.people[0].bring(3, `word${B}`);
    assert.deepEqual(r.settle(0, 1), ['xone', 'word', '<a>', `word${B}`, 'two']);
  });

  if (name === 'mock') continue; // Its block kinds do not reach peers.

  test(`${name}: an image on a line a peer makes a heading or code is an image, an example in code is not`, () => {
    for (const kind of [1, 8, 9]) {
      const r = room('one\n\ntwo');
      r.people[0].kind(1, kind);
      r.people[1].type(1, 0, A);
      assert.deepEqual(r.settle(1, 0), ['one', '<a>', 'two']);
    }
    // The line joined one that is code already.
    const joined = room('code\nmid\n\ntwo');
    joined.people[0].kind(0, 8);
    joined.settle(0, 1);
    joined.people[0].clear(0, 2);
    joined.people[1].type(2, 0, A);
    assert.deepEqual(joined.settle(1, 0), ['<a>', 'two']);
    const r = room('one\n\ntwo');
    r.people[0].kind(1, 8);
    r.settle(0, 1);
    r.people[1].type(1, 0, A);
    r.people[0].type(0, 0, 'x');
    assert.deepEqual(r.settle(1, 0), ['xone', A, 'two']);
    assert.deepEqual(r.people[0].kinds(), [0, 8, 0]);
  });
}
