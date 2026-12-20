import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { SelectionHistory } from '../src/dom/history.js';

const sel = (a, h = a) => ({ anchor: a, head: h });

// Drives a real backend and the history side by side with the same edits,
// then checks every undo lands where the history says it should: if the
// history's merging drifted from the core's, the undo counts would differ.
for (const { name, WgEditor } of backends) {
  test(`${name}: history merges typing exactly where the core does`, () => {
    const e = new WgEditor();
    e.load('', 0);
    e.setUndoCoalesceMs(500);
    const h = new SelectionHistory({ coalesceMs: 500 });
    const start = e.blockModel === 'newline' ? 0 : 1;
    let t = 1000;
    const type = (pos, text, author = 1) => {
      e.applyEdit(pos, pos, text, author, t, -1);
      h.record({ before: sel(pos), after: sel(pos + text.length), shape: { from: pos, to: pos, insLen: text.length, structural: false }, author, time: t });
    };
    type(start, 'a');
    t += 100;
    type(start + 1, 'b');
    t += 100;
    type(start + 2, 'c');
    t += 2000; // pause: new entry
    type(start + 3, 'd');
    t += 100;
    // Select "bc" and type over it: starts a run, never extends one.
    e.applyEdit(start + 1, start + 3, 'X', 1, t, -1);
    h.record({ before: sel(start + 1, start + 3), after: sel(start + 2), shape: { from: start + 1, to: start + 3, insLen: 1, structural: false }, author: 1, time: t });
    t += 100;
    // Backspace twice.
    e.applyEdit(start + 2, start + 3, '', 1, t, -1);
    h.record({ before: sel(start + 3), after: sel(start + 2), shape: { from: start + 2, to: start + 3, insLen: 0, structural: false }, author: 1, time: t });
    t += 100;
    e.applyEdit(start + 1, start + 2, '', 1, t, -1);
    h.record({ before: sel(start + 2), after: sel(start + 1), shape: { from: start + 1, to: start + 2, insLen: 0, structural: false }, author: 1, time: t });
    assert.equal(e.textContent(0, e.len()), 'a');

    const restored = [];
    for (;;) {
      const pos = e.undo();
      const r = h.undo();
      if (pos === -1) {
        assert.equal(r, null, 'history ran out with the core');
        break;
      }
      assert.ok(r, 'history has a record for every core undo');
      restored.push([e.textContent(0, e.len()), r.before]);
    }
    assert.deepEqual(restored, [
      ['aXd', sel(start + 3)],
      ['abcd', sel(start + 1, start + 3)],
      ['abc', sel(start + 3)],
      ['', sel(start)],
    ]);
    const r = h.redo();
    e.redo();
    assert.deepEqual(r.after, sel(start + 3));
    assert.equal(e.textContent(0, e.len()), 'abc');
  });
}

test('a new record clears redo and a null shape ends the run', () => {
  const h = new SelectionHistory();
  h.record({ before: sel(0), after: sel(1), shape: { from: 0, to: 0, insLen: 1 }, author: 1, time: 0 });
  h.record({ before: sel(1), after: sel(1, 0), author: 1, time: 1 });
  h.record({ before: sel(1), after: sel(2), shape: { from: 1, to: 1, insLen: 1 }, author: 1, time: 2 });
  assert.equal(h.done.length, 3);
  h.undo();
  h.record({ before: sel(1), after: sel(2), shape: null });
  assert.equal(h.undone.length, 0);
});
