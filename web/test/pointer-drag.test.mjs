// node --test suite for web/src/plugins/pointer-drag.js, the drag state
// machine behind the image resize handle and the table column grips. Driven
// with fake event targets: only addEventListener/removeEventListener and
// setPointerCapture are needed, so no DOM shim is involved.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createPointerDrag } from '../src/plugins/pointer-drag.js';

function fakeTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, evt) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn({ type, ...evt });
    },
    count() {
      let n = 0;
      for (const set of listeners.values()) n += set.size;
      return n;
    },
  };
}

function fakeHandle(doc) {
  return {
    ownerDocument: doc,
    captured: [],
    setPointerCapture(id) {
      this.captured.push(id);
    },
  };
}

function down(over = {}) {
  return { pointerId: 1, button: 0, clientX: 100, clientY: 0, preventDefault() {}, ...over };
}

function recorder() {
  const log = [];
  return {
    log,
    onMove: (dx) => log.push(['move', dx]),
    onEnd: () => log.push(['end']),
    onCancel: () => log.push(['cancel']),
  };
}

describe('pointer-drag: createPointerDrag', () => {
  test('down, move, up: reports deltas, ends once, detaches every listener', () => {
    const doc = fakeTarget();
    const handle = fakeHandle(doc);
    const rec = recorder();
    const drag = createPointerDrag(rec);

    assert.equal(drag.start(down(), handle), true);
    assert.equal(drag.active, true);
    assert.deepEqual(handle.captured, [1], 'captures the pointer so moves keep arriving off the handle');
    doc.dispatch('pointermove', { pointerId: 1, clientX: 130 });
    doc.dispatch('pointerup', { pointerId: 1, clientX: 130 });
    doc.dispatch('pointermove', { pointerId: 1, clientX: 400 }); // after release: ignored

    assert.deepEqual(rec.log, [['move', 30], ['end']]);
    assert.equal(drag.active, false);
    assert.equal(doc.count(), 0);
  });

  test('pointercancel ends the drag through onCancel, never onEnd', () => {
    const doc = fakeTarget();
    const rec = recorder();
    const drag = createPointerDrag(rec);

    drag.start(down(), fakeHandle(doc));
    doc.dispatch('pointermove', { pointerId: 1, clientX: 90 });
    doc.dispatch('pointercancel', { pointerId: 1 });

    assert.deepEqual(rec.log, [['move', -10], ['cancel']]);
    assert.equal(drag.active, false, 'a cancelled touch gesture must not leave the drag stuck on');
    assert.equal(doc.count(), 0);
  });

  test('a second pointerdown mid-drag is refused and adds no listeners', () => {
    const doc = fakeTarget();
    const rec = recorder();
    const drag = createPointerDrag(rec);
    const handle = fakeHandle(doc);

    drag.start(down(), handle);
    const attached = doc.count();
    assert.equal(drag.start(down({ pointerId: 2, clientX: 500 }), handle), false);
    assert.equal(doc.count(), attached);

    doc.dispatch('pointermove', { pointerId: 1, clientX: 110 });
    doc.dispatch('pointerup', { pointerId: 1 });
    assert.deepEqual(rec.log, [['move', 10], ['end']], 'the first drag keeps its own origin and finishes normally');
    assert.equal(doc.count(), 0);
  });

  test('a down from the same pointer cancels the stale session and starts fresh', () => {
    const doc = fakeTarget();
    const rec = recorder();
    const drag = createPointerDrag(rec);
    const handle = fakeHandle(doc);

    drag.start(down(), handle);
    const attached = doc.count();
    assert.equal(drag.start(down({ clientX: 300 }), handle), true);
    assert.equal(doc.count(), attached, 'the stale listener pair is removed, not leaked');
    doc.dispatch('pointermove', { pointerId: 1, clientX: 320 });
    doc.dispatch('pointerup', { pointerId: 1 });
    assert.deepEqual(rec.log, [['cancel'], ['move', 20], ['end']]);
    assert.equal(doc.count(), 0);
  });

  test('events from another pointer are ignored', () => {
    const doc = fakeTarget();
    const rec = recorder();
    const drag = createPointerDrag(rec);

    drag.start(down(), fakeHandle(doc));
    doc.dispatch('pointermove', { pointerId: 7, clientX: 999 });
    doc.dispatch('pointerup', { pointerId: 7 });
    assert.equal(drag.active, true);
    doc.dispatch('pointerup', { pointerId: 1 });
    assert.deepEqual(rec.log, [['end']]);
  });

  test('abort() detaches without calling onEnd or onCancel', () => {
    const doc = fakeTarget();
    const rec = recorder();
    const drag = createPointerDrag(rec);

    drag.start(down(), fakeHandle(doc));
    drag.abort();
    doc.dispatch('pointerup', { pointerId: 1 });
    assert.deepEqual(rec.log, []);
    assert.equal(drag.active, false);
    assert.equal(doc.count(), 0);
    drag.abort(); // idempotent
  });

  test('a non-primary button never starts a drag', () => {
    const doc = fakeTarget();
    const drag = createPointerDrag(recorder());
    assert.equal(drag.start(down({ button: 2 }), fakeHandle(doc)), false);
    assert.equal(drag.active, false);
    assert.equal(doc.count(), 0);
  });

  test('a throwing setPointerCapture still starts the drag', () => {
    const doc = fakeTarget();
    const rec = recorder();
    const drag = createPointerDrag(rec);
    const handle = {
      ownerDocument: doc,
      setPointerCapture() {
        throw new Error('InvalidPointerId');
      },
    };
    assert.equal(drag.start(down(), handle), true);
    doc.dispatch('pointerup', { pointerId: 1 });
    assert.deepEqual(rec.log, [['end']]);
  });
});
