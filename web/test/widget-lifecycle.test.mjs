// node --test suite for web/src/canvas/widget-lifecycle.js — the pure
// mount/update/destroy/rebind planner view.js's `_syncWidgets` drives off of.
// No DOM, no editor: `mounted`/`starts`/`focusedKey` are plain data (the same
// shapes `_syncWidgets` builds from `this._widgets` and `resolveClaims`'s
// `starts` map — see claims.js's header), so every case constructs its own
// minimal fixtures. Key strings below are literals chosen to *look like*
// real `claimKey()` output (`name:docRev:firstIdx`) for readability; the
// planner itself treats keys as opaque strings, so nothing here depends on
// the real format.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { planWidgetSync } from '../src/canvas/widget-lifecycle.js';

describe('widget-lifecycle: planWidgetSync', () => {
  test('1. empty mounted + one claim -> mount it', () => {
    const claim = { name: 'table', span: 3, key: 'table:0:2', firstIdx: 2 };
    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted: new Map(),
      starts: new Map([[2, claim]]),
      focusedKey: null,
    });
    assert.deepEqual(mount, [claim]);
    assert.deepEqual(update, []);
    assert.deepEqual(destroy, []);
    assert.deepEqual(rebind, []);
  });

  test('2. claim key already mounted -> update only, no mount/destroy', () => {
    const claim = { name: 'table', span: 3, key: 'table:0:2', firstIdx: 2 };
    const mounted = new Map([['table:0:2', { firstIdx: 2, name: 'table' }]]);
    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted,
      starts: new Map([[2, claim]]),
      focusedKey: null,
    });
    assert.deepEqual(update, [{ key: 'table:0:2', firstIdx: 2 }]);
    assert.deepEqual(mount, []);
    assert.deepEqual(destroy, []);
    assert.deepEqual(rebind, []);
  });

  test('3. mounted key missing from claims, nothing focused -> destroy', () => {
    const mounted = new Map([['table:0:2', { firstIdx: 2, name: 'table' }]]);
    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted,
      starts: new Map(),
      focusedKey: null,
    });
    assert.deepEqual(destroy, ['table:0:2']);
    assert.deepEqual(mount, []);
    assert.deepEqual(update, []);
    assert.deepEqual(rebind, []);
  });

  test('4. docRev bump: focused instance rebinds, unrelated island destroyed+remounted', () => {
    // Every key changes (docRev 0 -> 1 baked into the key strings), same as
    // a real structural edit — see claims.js's claimKey doc comment.
    const mounted = new Map([
      ['table:0:2', { firstIdx: 2, name: 'table' }],
      ['math:0:9', { firstIdx: 9, name: 'math' }],
    ]);
    const tableClaim = { name: 'table', span: 3, key: 'table:1:2', firstIdx: 2 };
    const mathClaim = { name: 'math', span: 1, key: 'math:1:9', firstIdx: 9 };
    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted,
      starts: new Map([
        [2, tableClaim],
        [9, mathClaim],
      ]),
      focusedKey: 'table:0:2',
    });
    assert.deepEqual(rebind, [{ fromKey: 'table:0:2', to: tableClaim }]);
    assert.deepEqual(destroy, ['math:0:9']);
    assert.deepEqual(mount, [mathClaim]);
    assert.deepEqual(update, []);
  });

  test('5. rebind picks the nearest same-name claim (firstIdx 3 over 9, from old firstIdx 4)', () => {
    const mounted = new Map([['shape:0:4', { firstIdx: 4, name: 'shape' }]]);
    const near = { name: 'shape', span: 1, key: 'shape:1:3', firstIdx: 3 };
    const far = { name: 'shape', span: 1, key: 'shape:1:9', firstIdx: 9 };
    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted,
      starts: new Map([
        [3, near],
        [9, far],
      ]),
      focusedKey: 'shape:0:4',
    });
    assert.deepEqual(rebind, [{ fromKey: 'shape:0:4', to: near }]);
    assert.deepEqual(mount, [far]);
    assert.deepEqual(destroy, []);
    assert.deepEqual(update, []);
  });

  test('6. focused instance whose plugin has no claims at all -> destroyed', () => {
    const mounted = new Map([['table:0:2', { firstIdx: 2, name: 'table' }]]);
    const otherClaim = { name: 'math', span: 1, key: 'math:1:9', firstIdx: 9 };
    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted,
      starts: new Map([[9, otherClaim]]),
      focusedKey: 'table:0:2',
    });
    assert.deepEqual(destroy, ['table:0:2']);
    assert.deepEqual(rebind, []);
    assert.deepEqual(mount, [otherClaim]);
    assert.deepEqual(update, []);
  });

  test('7. two claims from the same plugin, nothing focused -> two mounts, no rebind', () => {
    const c1 = { name: 'table', span: 1, key: 'table:0:1', firstIdx: 1 };
    const c2 = { name: 'table', span: 1, key: 'table:0:7', firstIdx: 7 };
    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted: new Map(),
      starts: new Map([
        [1, c1],
        [7, c2],
      ]),
      focusedKey: null,
    });
    assert.deepEqual(mount, [c1, c2]);
    assert.deepEqual(rebind, []);
    assert.deepEqual(destroy, []);
    assert.deepEqual(update, []);
  });

  test('8. rebind distance cap: same-name claim more than 32 away -> destroy, not rebind', () => {
    const mounted = new Map([['shape:0:10', { firstIdx: 10, name: 'shape' }]]);
    const far = { name: 'shape', span: 1, key: 'shape:1:43', firstIdx: 43 }; // dist 33 > 32
    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted,
      starts: new Map([[43, far]]),
      focusedKey: 'shape:0:10',
    });
    assert.deepEqual(destroy, ['shape:0:10']);
    assert.deepEqual(rebind, []);
    assert.deepEqual(mount, [far]);
    assert.deepEqual(update, []);
  });

  test('9. rebind distance cap boundary: exactly 32 away still rebinds', () => {
    const mounted = new Map([['shape:0:10', { firstIdx: 10, name: 'shape' }]]);
    const claim = { name: 'shape', span: 1, key: 'shape:1:42', firstIdx: 42 }; // dist 32, at the cap
    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted,
      starts: new Map([[42, claim]]),
      focusedKey: 'shape:0:10',
    });
    assert.deepEqual(rebind, [{ fromKey: 'shape:0:10', to: claim }]);
    assert.deepEqual(destroy, []);
    assert.deepEqual(mount, []);
    assert.deepEqual(update, []);
  });

  test('10. equidistant rebind candidates: earlier firstIdx wins regardless of Map iteration order', () => {
    const mounted = new Map([['shape:0:10', { firstIdx: 10, name: 'shape' }]]);
    const later = { name: 'shape', span: 1, key: 'shape:1:14', firstIdx: 14 }; // dist 4
    const earlier = { name: 'shape', span: 1, key: 'shape:1:6', firstIdx: 6 }; // dist 4, same distance
    // `later` is inserted first so a naive "first strictly-smaller distance
    // wins" scan would wrongly keep `later` — the tie-break must be
    // explicit, not an accident of insertion order.
    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted,
      starts: new Map([
        [14, later],
        [6, earlier],
      ]),
      focusedKey: 'shape:0:10',
    });
    assert.deepEqual(rebind, [{ fromKey: 'shape:0:10', to: earlier }]);
    assert.deepEqual(mount, [later]);
    assert.deepEqual(destroy, []);
    assert.deepEqual(update, []);
  });

  test('11. rebind never steals a claim already mounted under its own key', () => {
    const mounted = new Map([
      ['shapeA:0:10', { firstIdx: 10, name: 'shape' }], // orphaned: its key won't appear in starts
      ['shapeB:0:11', { firstIdx: 11, name: 'shape' }], // already mounted under its OWN (still valid) key
    ]);
    const stillValid = { name: 'shape', span: 1, key: 'shapeB:0:11', firstIdx: 11 };
    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted,
      starts: new Map([[11, stillValid]]),
      focusedKey: 'shapeA:0:10',
    });
    // The only same-name claim (`stillValid`, and the nearest possible one)
    // is already mounted under its own key — it must stay a plain update
    // for shapeB, never get hijacked as a rebind target for the orphaned
    // shapeA, which has nothing left to attach to and is destroyed instead.
    assert.deepEqual(update, [{ key: 'shapeB:0:11', firstIdx: 11 }]);
    assert.deepEqual(rebind, []);
    assert.deepEqual(destroy, ['shapeA:0:10']);
    assert.deepEqual(mount, []);
  });

  test('12. focusedKey whose own key is still a valid claim -> plain update, no rebind attempted', () => {
    const mounted = new Map([['shape:5:10', { firstIdx: 10, name: 'shape' }]]);
    const claim = { name: 'shape', span: 1, key: 'shape:5:10', firstIdx: 10 }; // same key: nothing moved
    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted,
      starts: new Map([[10, claim]]),
      focusedKey: 'shape:5:10',
    });
    assert.deepEqual(update, [{ key: 'shape:5:10', firstIdx: 10 }]);
    assert.deepEqual(rebind, []);
    assert.deepEqual(mount, []);
    assert.deepEqual(destroy, []);
  });
});
