import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { SelectionHistory } from '../src/dom/history.js';

const sel = (a, h = a) => ({ anchor: a, head: h });

function pair(WgEditor, text) {
  const mine = new WgEditor();
  const peer = new WgEditor();
  mine.load(text, 0);
  peer.load(text, 0);
  mine.setUndoCoalesceMs(500);
  return { mine, peer, start: mine.blockModel === 'newline' ? 0 : 1 };
}

function undoCount(e) {
  let n = 0;
  while (e.undo() !== -1) n++;
  return n;
}

// The view's history and the core must agree on whether a typing run
// survives a remote change, or every later undo restores the wrong selection.
for (const { name, WgEditor } of backends) {
  const cases = [
    { what: 'peer types before the run', peerAt: 0, runs: 1 },
    { what: 'peer types inside the run', peerAt: 5, runs: 2, confirmFirst: true },
    { what: 'peer types after the run', peerAt: 10, runs: 1 },
  ];
  for (const c of cases) {
    test(`${name}: typing run vs remote insert: ${c.what}`, () => {
      const { mine, peer, start } = pair(WgEditor, 'hello world');
      const h = new SelectionHistory({ coalesceMs: 500 });
      let t = 1000;
      const type = (pos, text) => {
        mine.applyEdit(pos, pos, text, 1, t, -1);
        h.record({ before: sel(pos), after: sel(pos + text.length), shape: { from: pos, to: pos, insLen: text.length, structural: false }, author: 1, time: t });
        t += 50;
        return pos + text.length;
      };
      // Run "abc" at offset 4: "hellabco world".
      let caret = type(start + 4, 'a');
      caret = type(caret, 'b');
      caret = type(caret, 'c');
      if (c.confirmFirst) {
        // The run's text reaches the peer first, so the peer can type into it.
        const own = mine.collabSendable().batch;
        peer.collabReceive(own, false, []);
        mine.collabReceive(own, true, []);
      }
      peer.applyEdit(start + c.peerAt, start + c.peerAt, 'XY', 2, 0, -1);
      const batch = peer.collabSendable().batch;
      const mapped = mine.collabReceive(batch, false, [caret, ...h.positions()]);
      h.remap(Array.from(mapped).slice(1));
      type(mapped[0], 'd');
      assert.equal(h.done.length, c.runs);
      assert.equal(undoCount(mine), c.runs);
    });
  }

  test(`${name}: backspace run survives a remote insert elsewhere`, () => {
    const { mine, peer, start } = pair(WgEditor, 'hello world');
    const h = new SelectionHistory({ coalesceMs: 500 });
    let t = 1000;
    const del = (from) => {
      mine.applyEdit(from, from + 1, '', 1, t, -1);
      h.record({ before: sel(from + 1), after: sel(from), shape: { from, to: from + 1, insLen: 0, structural: false }, author: 1, time: t });
      t += 50;
      return from;
    };
    let caret = del(start + 9);
    peer.applyEdit(start, start, 'XY', 2, 0, -1);
    const mapped = mine.collabReceive(peer.collabSendable().batch, false, [caret, ...h.positions()]);
    h.remap(Array.from(mapped).slice(1));
    caret = mapped[0];
    del(caret - 1);
    assert.equal(h.done.length, 1);
    assert.equal(undoCount(mine), 1);
  });

  test(`${name}: remapped history records follow a remote insert`, () => {
    const { mine, peer, start } = pair(WgEditor, 'hello world');
    const h = new SelectionHistory({ coalesceMs: 0 });
    h.record({ before: sel(start + 6, start + 11), after: sel(start + 6), shape: null, author: 1, time: 0 });
    peer.applyEdit(start, start, 'XY', 2, 0, -1);
    const mapped = mine.collabReceive(peer.collabSendable().batch, false, h.positions());
    h.remap(Array.from(mapped));
    assert.deepEqual(h.done[0], { before: sel(start + 8, start + 13), after: sel(start + 8) });
  });
}

// --- presence: peer selections in confirmed coordinates (presence.js)

import { mapThroughChanges, unmapThroughChanges, PresenceBook } from '../src/dom/presence.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

for (const { name, WgEditor } of backends) {
  test(`${name}: mapThroughChanges moves positions exactly like collabReceive`, () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed);
      const text = 'The quick brown fox\njumps over\nthe lazy dog';
      const mine = new WgEditor();
      const peer = new WgEditor();
      mine.load(text, 0);
      peer.load(text, 0);
      for (let k = 0; k < 1 + Math.floor(r() * 4); k++) {
        const len = peer.len();
        const from = Math.floor(r() * len);
        const to = Math.min(len, from + Math.floor(r() * 4));
        const ins = ['', 'ab', 'X', 'hello '][Math.floor(r() * 4)];
        if (from === to && !ins) continue;
        peer.applyEdit(from, to, ins, 2, 0, -1);
      }
      const s = peer.collabSendable();
      if (!s) continue;
      const all = Array.from({ length: mine.len() + 1 }, (_, i) => i);
      const mapped = Array.from(mine.collabReceive(s.batch, false, all));
      assert.deepEqual(all.map((p) => mapThroughChanges(s.batch.changes, p)), mapped, `seed ${seed}`);
      // Unmapping a position inside untouched text gives back its preimage.
      // The mock's mapping is not monotonic across several edits (inside a
      // deletion collapses to its start), so only the core's is checked.
      if (name !== 'wasm') continue;
      for (let p = 1; p < all.length - 1; p++) {
        if (mapped[p] - mapped[p - 1] !== 1 || mapped[p + 1] - mapped[p] !== 1) continue;
        assert.equal(unmapThroughChanges(s.batch.changes, mapped[p]), p, `seed ${seed} pos ${p}`);
      }
    }
  });

  test(`${name}: a peer caret waits at the seam while the peer's typing is in flight`, () => {
    const a = new WgEditor();
    const b = new WgEditor();
    a.load('hello world', 0);
    b.load('hello world', 0);
    const start = a.blockModel === 'newline' ? 0 : 1;
    const bookB = new PresenceBook();
    const bookA = new PresenceBook();
    // A types "big " at offset 6 and its caret follows.
    a.applyEdit(start + 6, start + 6, 'big ', 1, 0, -1);
    const caretA = start + 10;
    bookB.receive({ id: 'a', ...bookA.outgoing(a, caretA, caretA) });
    // B has not seen the text yet: the caret sits where the text will go.
    assert.deepEqual(bookB.local(b).map((p) => p.head), [start + 6]);
    // B types before it; the caret moves with B's own unconfirmed text.
    b.applyEdit(start, start, '>> ', 2, 0, -1);
    assert.deepEqual(bookB.local(b).map((p) => p.head), [start + 9]);
    // A's batch is confirmed and reaches B: version 0 -> 1.
    const batchA = a.collabSendable().batch;
    a.collabReceive(batchA, true, []);
    b.collabReceive(batchA, false, []);
    bookB.advance(0, batchA.changes);
    bookA.advance(0, batchA.changes);
    // The seam moved with the text, so the caret is after it now, and A has
    // nothing new to send: B already moved its last selection.
    assert.equal(b.textContent(start + 9, start + 13), 'big ');
    assert.deepEqual(bookB.local(b).map((p) => p.head), [start + 13]);
    assert.equal(bookA.outgoing(a, caretA, caretA), null);
  });

  test(`${name}: a presence from a version not reached yet waits for the batch`, () => {
    const a = new WgEditor();
    const b = new WgEditor();
    a.load('abc', 0);
    b.load('abc', 0);
    const start = a.blockModel === 'newline' ? 0 : 1;
    a.applyEdit(start, start, 'XY', 1, 0, -1);
    const batch = a.collabSendable().batch;
    a.collabReceive(batch, true, []);
    const bookA = new PresenceBook();
    bookA.advance(0, batch.changes);
    const book = new PresenceBook();
    book.receive({ id: 'a', ...bookA.outgoing(a, start + 2, start + 2) });
    assert.deepEqual(book.local(b), []);
    b.collabReceive(batch, false, []);
    book.advance(0, batch.changes);
    assert.deepEqual(book.local(b).map((p) => p.head), [start + 2]);
  });
}

// --- remote cursors: peer-supplied colors end up in style attributes

import { safeColor } from '../src/dom/remote-cursors.js';

test('safeColor keeps plain colors and refuses anything else', () => {
  for (const ok of ['#1a73e8', '#abc', '#11223344', 'hsl(137.5, 65%, 60%)', 'rgb(1, 2, 3)', 'rgba(1 2 3 / 50%)', 'hsla(10deg, 5%, 5%, 0.5)']) {
    assert.equal(safeColor(ok, 'F'), ok);
  }
  for (const bad of ['red;background:url(javascript:alert(1))', 'url(x)', 'expression(alert(1))', '#12', 'var(--x)', '', null, 42, 'rgb(1,2,3);x:y', 'hsl(1,2%,3%) url(x)']) {
    assert.equal(safeColor(bad, 'F'), 'F', String(bad));
  }
});
