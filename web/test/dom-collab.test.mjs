import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { SelectionHistory } from '../src/dom/history.js';

const sel = (a, h = a) => ({ anchor: a, head: h });

function pair(TpwEditor, text) {
  const mine = new TpwEditor();
  const peer = new TpwEditor();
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
for (const { name, TpwEditor } of backends) {
  const cases = [
    { what: 'peer types before the run', peerAt: 0, runs: 1 },
    { what: 'peer types inside the run', peerAt: 5, runs: 2, confirmFirst: true },
    { what: 'peer types after the run', peerAt: 10, runs: 1 },
  ];
  for (const c of cases) {
    test(`${name}: typing run vs remote insert: ${c.what}`, () => {
      const { mine, peer, start } = pair(TpwEditor, 'hello world');
      const h = new SelectionHistory(mine);
      let t = 1000;
      const type = (pos, text) => {
        mine.applyEdit(pos, pos, text, 1, t, -1);
        h.record({ before: sel(pos), after: sel(pos + text.length) });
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
    const { mine, peer, start } = pair(TpwEditor, 'hello world');
    const h = new SelectionHistory(mine);
    let t = 1000;
    const del = (from) => {
      mine.applyEdit(from, from + 1, '', 1, t, -1);
      h.record({ before: sel(from + 1), after: sel(from) });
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
    const { mine, peer, start } = pair(TpwEditor, 'hello world');
    const h = new SelectionHistory(mine);
    mine.toggleMark(start + 6, start + 11, 1, true, 1, 0);
    h.record({ before: sel(start + 6, start + 11), after: sel(start + 6) });
    peer.applyEdit(start, start, 'XY', 2, 0, -1);
    const mapped = mine.collabReceive(peer.collabSendable().batch, false, h.positions());
    h.remap(Array.from(mapped));
    const { before, after } = h.done[0];
    assert.deepEqual({ before, after }, { before: sel(start + 8, start + 13), after: sel(start + 8) });
  });
}

// --- presence: peer selections in confirmed coordinates (presence.js)

import { mapThroughChanges, unmapThroughChanges, PresenceBook } from '../src/dom/presence.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

for (const { name, TpwEditor } of backends) {
  test(`${name}: mapThroughChanges moves positions exactly like collabReceive`, () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed);
      const text = 'The quick brown fox\njumps over\nthe lazy dog';
      const mine = new TpwEditor();
      const peer = new TpwEditor();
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
    const a = new TpwEditor();
    const b = new TpwEditor();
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

  test(`${name}: a peer's caret inside text of theirs is there as soon as the text is`, () => {
    const make = () => {
      const e = new TpwEditor();
      e.load('hello world', 0);
      return e;
    };
    const [a, b, c] = [make(), make(), make()];
    const start = a.blockModel === 'newline' ? 0 : 1;
    const [bookA, bookB] = [new PresenceBook(), new PresenceBook()];
    // A pastes at offset 6 and puts the caret after the first word of it.
    a.applyEdit(start + 6, start + 6, 'big and blue ', 1, 0, -1);
    const caret = start + 9;
    const sent = { id: 'a', author: 1, ...bookA.outgoing(a, caret, caret) };
    bookB.receive({ ...sent });
    assert.deepEqual(bookB.local(b).map((p) => p.head), [start + 6]);
    // Somebody else's text at the same place comes first.
    c.applyEdit(start + 6, start + 6, 'some other text ', 3, 0, -1);
    const theirs = c.collabSendable().batch;
    for (const [e, book] of [[a, bookA], [b, bookB]]) {
      e.collabReceive(theirs, false, []);
      book.advance(0, theirs.changes, 3, false);
    }
    const { batch, version } = a.collabSendable();
    a.collabReceive(batch, true, []);
    b.collabReceive(batch, false, []);
    bookA.advance(version, batch.changes, 1, true);
    bookB.advance(version, batch.changes, 1, false);
    const [{ head }] = bookB.local(b);
    assert.equal(b.textContent(head - 3, head), 'big');
    assert.equal(bookA.outgoing(a, head, head), null, 'peers have it already');
    // The same message, had it come after the text.
    const late = new PresenceBook();
    late.advance(0, theirs.changes, 3, false);
    late.advance(version, batch.changes, 1, false);
    late.receive({ ...sent });
    assert.deepEqual(late.local(b).map((p) => p.head), [head]);
  });

  test(`${name}: a presence from a version not reached yet waits for the batch`, () => {
    const a = new TpwEditor();
    const b = new TpwEditor();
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

// --- Hub: the in-page network the demo pages use

import { Hub } from '../src/hub.js';

for (const { name, TpwEditor } of backends) {
  test(`${name}: hub deliveries stay in order when a latency drops mid-flight`, async () => {
    const { TpwServer } = name === 'wasm' ? await import('./dom-backends.mjs').then(() => wasmServer()) : await import('../src/mock-editor.js');
    const hub = new Hub(TpwServer);
    const a = new TpwEditor();
    const b = new TpwEditor();
    a.load('abc', 0);
    b.load('abc', 0);
    const seen = [];
    const spy = new Proxy(b, {
      get(t, k) {
        if (k === 'collabReceive') return (batch, own, pos) => (seen.push(t.collabVersion()), t.collabReceive(batch, own, pos));
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    hub.registerClient('a', { editor: a, latency: 0 });
    hub.registerClient('b', { editor: spy, latency: 120 });
    const start = a.blockModel === 'newline' ? 0 : 1;
    a.applyEdit(start, start, 'X', 1, 0, -1);
    hub.submit('a');
    // The hub ignores a submit while the client's last one is unconfirmed,
    // and nothing here would send Y again.
    while (a.collabSendable()) await new Promise((r) => setTimeout(r, 1));
    assert.deepEqual(seen, [], "b's delivery is still on its way");
    hub.setLatency('b', 0);
    a.applyEdit(start + 1, start + 1, 'Y', 1, 0, -1);
    hub.submit('a');
    // Wait for both deliveries rather than a fixed time: the 120 ms one can
    // run late when the whole suite loads the machine.
    for (let t = 0; t < 300 && seen.length < 2; t++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(seen, [0, 1]);
    assert.equal(b.textContent(0, b.len()), a.textContent(0, a.len()));
  });
}

function wasmServer() {
  return import('node:module').then(({ createRequire }) => {
    const require = createRequire(import.meta.url);
    return require('../../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js');
  });
}

// Three clients editing at random through the hub, with latencies changing
// under in-flight batches, end on the same document.
for (const { name, TpwEditor } of backends.filter((b) => b.name === 'wasm')) {
  test(`${name}: hub fuzz with changing latencies converges`, async () => {
    const { TpwServer } = await wasmServer();
    for (let seed = 1; seed <= 4; seed++) {
      const r = rng(seed);
      const text = 'One line\nTwo line\nThree line';
      const shadow = new TpwEditor();
      shadow.load(text, 0);
      const hub = new Hub(TpwServer, { shadow });
      const eds = [0, 1, 2].map((i) => {
        const e = new TpwEditor();
        e.load(text, 0);
        hub.registerClient(`c${i}`, { editor: e, latency: 30 });
        hub.startAutoSubmit(`c${i}`, 20);
        return e;
      });
      for (let k = 0; k < 40; k++) {
        const i = Math.floor(r() * 3);
        const e = eds[i];
        if (r() < 0.25) hub.setLatency(`c${i}`, Math.floor(r() * 60));
        const len = e.len();
        const from = Math.floor(r() * (len + 1));
        const to = Math.min(len, from + (r() < 0.3 ? Math.floor(r() * 4) : 0));
        const ins = ['a', 'bc', '\n', ''][Math.floor(r() * 4)];
        if (from !== to || ins) e.applyEdit(from, to, ins, i + 1, 0, -1);
        await new Promise((res) => setTimeout(res, r() * 8));
      }
      for (let t = 0; t < 200 && !hub.isQuiescent(); t++) await new Promise((res) => setTimeout(res, 10));
      for (let i = 0; i < 3; i++) hub.stopAutoSubmit(`c${i}`);
      assert.ok(hub.isQuiescent(), `seed ${seed} settles`);
      assert.equal(hub.converged(), true, `seed ${seed} converges`);
    }
  });
}
