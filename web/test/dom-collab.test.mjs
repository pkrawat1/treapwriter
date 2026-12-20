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
