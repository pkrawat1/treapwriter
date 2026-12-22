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
    const h = new SelectionHistory(e);
    const start = e.blockModel === 'newline' ? 0 : 1;
    let t = 1000;
    const type = (pos, text, author = 1) => {
      e.applyEdit(pos, pos, text, author, t, -1);
      h.record({ before: sel(pos), after: sel(pos + text.length) });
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
    h.record({ before: sel(start + 1, start + 3), after: sel(start + 2) });
    t += 100;
    // Backspace twice.
    e.applyEdit(start + 2, start + 3, '', 1, t, -1);
    h.record({ before: sel(start + 3), after: sel(start + 2) });
    t += 100;
    e.applyEdit(start + 1, start + 2, '', 1, t, -1);
    h.record({ before: sel(start + 2), after: sel(start + 1) });
    assert.equal(e.textContent(0, e.len()), 'a');

    const restored = [];
    for (;;) {
      const r = h.undo();
      const pos = e.undo();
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

for (const { name, WgEditor } of backends) {
  const setup = () => {
    const e = new WgEditor();
    e.load('hello', 0);
    e.setUndoCoalesceMs(500);
    const h = new SelectionHistory(e);
    const start = e.blockModel === 'newline' ? 0 : 1;
    const type = (off, text, t) => {
      const p = start + off;
      e.applyEdit(p, p, text, 1, t, -1);
      h.record({ before: sel(p), after: sel(p + text.length) });
    };
    return { e, h, start, type };
  };

  test(`${name}: a new record clears redo and a mark ends the typing run`, () => {
    const { e, h, start, type } = setup();
    type(0, 'a', 0);
    e.toggleMark(start, start + 1, 1, true, 1, 1);
    h.record({ before: sel(start, start + 1), after: sel(start, start + 1) });
    type(1, 'b', 2);
    assert.equal(h.done.length, 3);
    h.undo();
    e.undo();
    assert.equal(h.undone.length, 1);
    type(1, 'c', 3);
    assert.equal(h.undone.length, 0);
    assert.equal(h.done.length, 3);
  });

  test(`${name}: what changed nothing makes no record, and what the view did not see costs none of the others`, () => {
    const { e, h, start, type } = setup();
    type(0, 'a', 0);
    const all = { before: sel(start, start + 3), after: sel(start, start + 3) };
    for (let i = 0; i < 2; i++) {
      e.setMarkAttr(start, start + 3, 'color', '#00aa00', 1, 1);
      h.record(all);
      assert.equal(h.last !== null, i === 0);
    }
    assert.equal(e.redo(), -1);
    assert.equal(h.done.length, 2);
    e.applyEdit(e.len(), e.len(), 'z', 1, 9000, -1); // past the view
    assert.equal(h.undo(), null);
    e.undo();
    assert.deepEqual([h.undo().before, e.undo() !== -1], [all.before, true]);
    assert.deepEqual([h.undo().before, e.undo() !== -1], [sel(start), true]);
    assert.deepEqual([h.redo().after, e.redo() !== -1], [sel(start + 1), true]);
  });
}
