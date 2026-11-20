// A peer's edit must keep the measured heights of blocks it did not touch,
// as a local edit does. Resetting the HeightMap on every remote batch threw
// away every measurement, so the local user's scroll offset jumped whenever
// a peer typed on a large document.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WgEditor } from '../src/mock-editor.js';
import { EditorView } from '../src/view.js';
import { HeightMap } from '../src/canvas/heightmap.js';

const LH = 20;
const LINES = ['l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7'];
const DOC = LINES.join('\n');
const startOf = (i) => LINES.slice(0, i).join('\n').length + (i ? 1 : 0);

function editor() {
  const e = new WgEditor();
  e.load(DOC, 0);
  return e;
}

function fakeView(ed = editor()) {
  const v = {
    editor: ed,
    heightMap: new HeightMap(ed.blockCount(), LH),
    _layoutCache: new Map(),
    _docRev: 0,
    _editSeq: 0,
    _theme: { lineHeight: LH },
    sel: { anchor: 0, head: 0 },
    refresh() {},
    _fireTransaction() {},
    onCaret() {},
  };
  for (const m of ['_invalidateAll', '_invalidateEditedBlocks', '_invalidateRemoteEdit', 'applyRemote']) {
    v[m] = EditorView.prototype[m].bind(v);
  }
  // Distinct measured heights so a shift or a reset is visible.
  for (let i = 0; i < v.heightMap.count; i++) {
    v.heightMap.setMeasured(i, 100 + i);
    v._layoutCache.set(i, { rev: 0 });
  }
  return v;
}

// Run `edit` on a peer and deliver its batch to the view's editor.
function remote(v, edit) {
  const peer = editor();
  edit(peer);
  const mapped = v.editor.collabReceive(peer.collabSendable().batch, false, [0, 0]);
  v.applyRemote(mapped);
}

const at = (v, i) => [v.heightMap.heightOf(i), v.heightMap.isMeasured(i)];

test('a remote keystroke relayouts only its block and keeps every height', () => {
  const v = fakeView();
  remote(v, (p) => p.applyEdit(startOf(4) + 1, startOf(4) + 1, 'x', 2, 0, -1));
  assert.equal(v.heightMap.count, 8);
  for (let i = 0; i < 8; i++) assert.deepEqual(at(v, i), [100 + i, true]);
  assert.deepEqual([...v._layoutCache.keys()].sort(), [0, 1, 2, 3, 5, 6, 7]);
  assert.equal(v._docRev, 0);
});

test('a remote Enter keeps measured heights away from the edit and shifts the ones after', () => {
  const v = fakeView();
  remote(v, (p) => p.applyEdit(startOf(4) + 1, startOf(4) + 1, '\n', 2, 0, -1));
  assert.equal(v.heightMap.count, 9);
  for (let i = 0; i <= 2; i++) assert.deepEqual(at(v, i), [100 + i, true]);
  assert.deepEqual(at(v, 7), [106, true]);
  assert.deepEqual(at(v, 8), [107, true]);
});

test('a remote batch of several steps splices over their union', () => {
  const v = fakeView();
  remote(v, (p) => {
    p.applyEdit(startOf(2) + 1, startOf(2) + 1, 'x', 2, 0, -1);
    p.applyEdit(startOf(5) + 2, startOf(5) + 2, '\n', 2, 1, -1); // shifted by the 'x'
  });
  assert.equal(v.heightMap.count, 9);
  assert.deepEqual(at(v, 0), [100, true]);
  assert.deepEqual(at(v, 8), [107, true]);
});

test('a receive that changed nothing invalidates nothing', () => {
  const v = fakeView();
  v.editor.applyEdit(1, 1, 'x', 1, 0, -1);
  v._layoutCache.set(0, { rev: 0 });
  v.editor.collabReceive(v.editor.collabSendable().batch, true, [0, 0]);
  v.applyRemote([0, 0]);
  assert.equal(v._layoutCache.size, 8);
  assert.deepEqual(at(v, 0), [100, true]);
});

test('without a splice the view falls back to the full reset', () => {
  // The demo bot edits locally and then calls applyRemote.
  const v = fakeView();
  v.editor.applyEdit(startOf(4), startOf(4), '\n', 1, 0, -1);
  v.applyRemote([0, 0]);
  assert.equal(v.heightMap.count, 9);
  for (let i = 0; i < 9; i++) assert.equal(v.heightMap.isMeasured(i), false);

  const w = fakeView();
  w.editor.lastBlockSplice = undefined;
  remote(w, (p) => p.applyEdit(startOf(4), startOf(4), '\n', 2, 0, -1));
  assert.equal(w.heightMap.isMeasured(0), false);
});

test('mock lastBlockSplice matches the core on keystrokes, Enter, joins and own receives', () => {
  const splice = (edit) => {
    const e = editor();
    const p = editor();
    edit(p);
    e.collabReceive(p.collabSendable().batch, false, []);
    return e.lastBlockSplice();
  };
  assert.deepEqual(splice((p) => p.applyEdit(startOf(2) + 1, startOf(2) + 1, 'X', 2, 0, -1)), [2, 1, 1]);
  assert.deepEqual(splice((p) => p.applyEdit(startOf(2) + 1, startOf(2) + 1, '\n', 2, 0, -1)), [2, 1, 2]);
  assert.deepEqual(splice((p) => p.applyEdit(startOf(3) - 1, startOf(3), '', 2, 0, -1)), [2, 2, 1]);
  assert.deepEqual(splice((p) => p.toggleMark(startOf(5), startOf(5) + 2, 1, true, 2, 0)), [5, 1, 1]);

  const e = editor();
  assert.equal(e.lastBlockSplice(), null);
  e.applyEdit(1, 1, 'x', 1, 0, -1);
  e.collabReceive(e.collabSendable().batch, true, []);
  assert.deepEqual(e.lastBlockSplice(), [0, 0, 0]);
  e.applyEdit(1, 1, 'y', 1, 0, -1);
  assert.equal(e.lastBlockSplice(), null);
});
