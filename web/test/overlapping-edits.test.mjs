// Two people who edit the same text before they hear of each other, in the
// mock and in the core: what a web test sees here has to be what a page does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { backends } from './dom-backends.mjs';
import { TpwServer as MockServer } from '../src/mock-editor.js';

const serverOf = (name) => (name === 'mock' ? MockServer
  : createRequire(import.meta.url)('../../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js').TpwServer);

const IMAGE = '![shot](tpw-upload:1abc =10x20)';

for (const { name, TpwEditor } of backends) {
  function pair(text) {
    const people = [new TpwEditor(), new TpwEditor()];
    for (const e of people) e.load(text, 0);
    const server = new (serverOf(name))();
    let time = 0;
    const sync = (e) => {
      for (;;) {
        for (const b of server.changesSince(e.collabVersion())) e.collabReceive(b, false, []);
        const out = e.collabSendable();
        if (!out) return;
        assert.ok(server.tryReceive(out.version, out.batch) >= 0);
        e.collabReceive(out.batch, true, []);
      }
    };
    const lines = (e) => e.blocks(0, e.blockCount()).map((b) => b.text).join('|');
    return {
      people,
      // Whoever's edits `first` says reach the server first; the text then.
      settle(first) {
        for (const i of [first, 1 - first, first, 1 - first]) sync(people[i]);
        assert.equal(lines(people[0]), lines(people[1]));
        // The mock's peers do not hear who wrote what an undo brings back.
        if (name !== 'mock') assert.equal(people[0].docHash(), people[1].docHash());
        return lines(people[0]);
      },
      swap(i, from, to) {
        const e = people[i];
        const block = e.blocks(0, e.blockCount()).find((b) => b.text.includes(from));
        const at = block.pos + block.text.indexOf(from);
        e.applyEdit(at, at + from.length, to, i + 1, (time += 10_000));
      },
    };
  }

  test(`${name}: what someone puts into an image goes with the image a peer deletes`, () => {
    const edits = [['tpw-upload:1abc', 'https://x.y/a.png'], ['shot', 'My cat'], ['=10x20', '=5x10'], ['20)', '200)']];
    for (const [from, to] of edits) {
      for (const first of [0, 1]) {
        const n = pair(`one\n${IMAGE}\ntwo`);
        n.swap(0, from, to);
        n.swap(1, IMAGE, '');
        assert.equal(n.settle(first), 'one||two', `${to}, ${first} first`);
        // Nothing of theirs is left to take back.
        n.people[0].undo();
        assert.equal(n.settle(first), 'one||two', `${to}, ${first} first, undone`);
        n.people[1].undo();
        assert.equal(n.settle(first), `one|${IMAGE}|two`, 'as whoever deleted it saw it');
      }
    }
  });

  test(`${name}: text typed inside a sentence a peer deletes is kept`, () => {
    for (const first of [0, 1]) {
      const n = pair('one ![two] and (three)');
      n.swap(0, 'two', 'TWO');
      n.swap(1, 'e ![two] and (th', '');
      assert.equal(n.settle(first), 'onTWOree)', `${first} first`);
      n.people[0].undo();
      assert.equal(n.settle(first), 'ontworee)', `${first} first, undone`);
    }
  });

  test(`${name}: overlapping deletes take each letter once`, () => {
    for (const first of [0, 1]) {
      const n = pair('abcdefgh\nij');
      n.swap(0, 'cde', 'X');
      n.swap(1, 'ef', 'Y');
      n.swap(1, 'Yg', '');
      const both = n.settle(first);
      assert.equal(both, 'abXh|ij', `${first} first`);
    }
  });
}
