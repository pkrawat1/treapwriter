// Several people at notes at once, against the real core and its server.
// TPW_NOTES_SEEDS chooses more runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows, noteOf } from '../src/dom/model.js';
import { deleteBackward, deleteForward, deleteRange, insertText, splitBlock } from '../src/dom/commands.js';
import { acceptAll, rejectAll, suggestContext } from '../src/dom/suggest.js';
import { insertNote, keepingNotes, noteIndexFor, putNoteInOrder } from '../src/dom/note-index.js';
import { pasteIR, rangeToClipIR, readCopy } from '../src/clipboard-paste.js';
import { NOTE_KEY, refsIn } from '../src/notes.js';

const real = backends.find((b) => b.name === 'wasm');
const skip = real ? false : 'needs the wasm node build';
const lib = real && createRequire(import.meta.url)('../../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js');

function room(text, n) {
  const server = new lib.TpwServer();
  let time = 1e6;
  const people = Array.from({ length: n }, (_, i) => {
    const editor = new lib.TpwEditor();
    editor.load('', 0);
    const p = { editor, index: new ModelIndex(editor), author: i + 1, suggest: false };
    p.do = (fn, ...args) => {
      const t = (time += 5000);
      const ctx = { editor, index: p.index, author: p.author, now: () => t, suggest: p.suggest ? suggestContext(p.author, t) : null };
      return keepingNotes(ctx, () => fn(ctx, ...args));
    };
    p.rows = () => fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf);
    p.at = (needle) => {
      const r = p.rows().find((x) => x.text.includes(needle));
      return r.start + r.text.indexOf(needle) + needle.length;
    };
    p.note = (needle, says) => {
      const at = p.at(needle);
      const { head } = p.do(insertNote, at, at);
      if (says) p.do(insertText, head, head, says);
    };
    p.pull = () => {
      for (const b of server.changesSince(editor.collabVersion())) editor.collabReceive(b, false, []);
    };
    p.push = () => {
      p.pull();
      for (let out; (out = editor.collabSendable());) {
        assert.ok(server.tryReceive(out.version, out.batch) >= 0, 'the server takes it');
        editor.collabReceive(out.batch, true, []);
      }
    };
    return p;
  });
  const sync = () => {
    for (const p of [...people, ...people]) p.push();
    const seen = people.map((p) => show(p));
    for (const s of seen) assert.equal(s, seen[0]);
    return seen[0];
  };
  const at = people[0].rows()[0].start;
  people[0].do(insertText, at, at, text);
  sync();
  return { people, sync };
}

function show(p) {
  const { labels, notes } = noteIndexFor(p.editor).readNow().shape;
  return p.rows().map((r) => {
    const id = noteOf(r);
    let out = r.text;
    for (const ref of refsIn(r.text, r.spans).reverse()) out = `${out.slice(0, ref.at)}[${labels.get(ref.id)}${notes.has(ref.id) ? '' : '!'}]${out.slice(ref.at + 1)}`;
    return id ? `${labels.get(id) ?? '?'}> ${out}` : out;
  }).join('\n');
}

test('two add notes at once', { skip }, () => {
  const { people: [a, b], sync } = room('one two', 2);
  a.note('one', 'A');
  b.note('two', 'B');
  const both = sync();
  assert.match(both, /^one\[1\] two\[2\]\n/);
  assert.deepEqual(both.split('\n').slice(1).sort(), ['1> A', '2> B']);
  assert.equal(a.editor.undo() !== null, true);
  a.editor.undo();
  assert.equal(sync(), 'one two[1]\n1> B');
});

test('one deletes a note another writes in', { skip }, () => {
  const { people: [a, b], sync } = room('one two', 2);
  a.note('one', 'said');
  sync();
  const at = b.at('said');
  b.do(insertText, at, at, ' more');
  const [{ pos }] = noteIndexFor(a.editor).readNow().refs();
  a.do(deleteRange, pos, pos + 1);
  assert.equal(sync(), 'one two\n?>  more');
  a.editor.undo();
  assert.match(sync(), /^one\[1\] two\n1> /);
});

test('one moves a reference another deletes', { skip }, () => {
  const { people: [a, b], sync } = room('one two', 2);
  a.note('one', 'said');
  sync();
  const [{ pos }] = noteIndexFor(a.editor).readNow().refs();
  a.do((ctx) => {
    const ir = readCopy(() => rangeToClipIR(a.index, pos, pos + 1));
    deleteRange(ctx, pos, pos + 1);
    const end = a.at('two');
    return pasteIR(ctx, end, end, ir);
  });
  b.do(deleteRange, pos, pos + 1);
  // The one who moved it still means it. Its note went with the other's edit.
  assert.equal(sync(), 'one two[1!]');
});

test('both press Enter in a note', { skip }, () => {
  const { people: [a, b], sync } = room('one', 2);
  a.note('one', 'xyz');
  sync();
  a.do(splitBlock, a.at('x'), a.at('x'));
  b.do(splitBlock, b.at('xy'), b.at('xy'));
  assert.equal(sync(), 'one[1]\n1> x\n1> y\n1> z');
});

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

test('anything at once', { skip }, () => {
  for (let seed = 1; seed <= Number(process.env.TPW_NOTES_SEEDS ?? 12); seed++) {
    const rand = mulberry(seed);
    const int = (n) => Math.floor(rand() * n);
    const { people, sync } = room('one two three', 3);
    const spot = (p) => {
      const rows = p.rows();
      const r = rows[int(rows.length)];
      return r.start + int(r.len + 1);
    };
    const acts = [
      (p, a) => p.do(insertNote, a, a, { endnote: rand() < 0.2 }), (p, a) => p.do(insertNote, a, a),
      (p, a) => p.do(insertText, a, a, 'abc '[int(4)]), (p, a) => p.do(splitBlock, a, a),
      (p, a) => p.do(deleteBackward, a), (p, a) => p.do(deleteForward, a),
      (p, a) => p.do(deleteRange, a, spot(p)),
      (p, a) => p.do(pasteIR, a, a, readCopy(() => rangeToClipIR(p.index, spot(p), spot(p)))),
      (p) => p.editor.undo(), (p) => p.editor.redo(),
      (p) => (p.suggest = !p.suggest),
      (p) => p.do((ctx) => (rand() < 0.5 ? acceptAll : rejectAll)({ ...ctx, suggest: null })),
    ];
    for (let step = 0; step < 60; step++) {
      const p = people[int(people.length)];
      acts[int(acts.length)](p, spot(p));
      if (rand() < 0.2) p.push();
      if (step % 15 === 14) sync();
      for (const r of p.rows()) {
        assert.ok(!r.loose, `seed ${seed}, step ${step}`);
        if (r.depth) assert.equal(r.attrs[NOTE_KEY], undefined);
      }
    }
    sync();
  }
});

test('two add notes at once in the same place, and the one whose reference is first puts its note first', { skip }, () => {
  for (const first of ['a', 'b']) {
    const { people: [a, b], sync } = room('one two three', 2);
    a.note('three', 'C');
    sync();
    const ids = new Map();
    for (const [p, word] of [[a, 'one'], [b, 'two']]) {
      p.note(word);
      ids.set(p, noteOf(p.rows().find((r) => noteOf(r) && !r.text)));
    }
    // The one heard second has its note behind the other's.
    const [early, late] = first === 'a' ? [a, b] : [b, a];
    early.push();
    late.push();
    early.pull();
    const out = a.rows().filter(noteOf).map((r) => noteIndexFor(a.editor).readNow().shape.labels.get(noteOf(r)));
    assert.deepEqual(out, first === 'a' ? ['1', '2', '3'] : ['2', '1', '3'], 'as the server took them');
    // Each looks after its own, as the view does when it hears of a peer's.
    for (const p of [a, b]) {
      assert.equal(noteIndexFor(p.editor).readNow().isBehind(ids.get(p)), p === a && first === 'b');
      p.do((ctx) => putNoteInOrder(ctx, ids.get(p)));
    }
    assert.equal(sync(), 'one[1] two[2] three[3]\n1> \n2> \n3> C', `${first} first`);
    // It is part of adding it.
    a.editor.undo();
    assert.equal(sync(), 'one two[1] three[2]\n1> \n2> C', `${first} first, undone`);
    a.editor.redo();
    assert.equal(sync(), 'one[1] two[2] three[3]\n1> \n2> \n3> C', `${first} first, redone`);
    // One that somebody has written in stays where it is.
    const at = b.rows().find((r) => noteOf(r) === ids.get(a)).start;
    b.do(insertText, at, at, 'said');
    sync();
    assert.equal(a.do((ctx) => putNoteInOrder(ctx, ids.get(a))), null);
  }
});
