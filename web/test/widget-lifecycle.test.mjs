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
});
