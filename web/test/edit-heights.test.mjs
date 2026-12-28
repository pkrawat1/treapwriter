// A block-count-changing edit (Enter, Backspace merge, paste of several
// lines) must keep the measured heights of blocks it did not touch. A full
// HeightMap reset made every block above the viewport fall back to the
// estimate, so the scroll offset of the caret line jumped on large documents.
// The view re-measures one extra block on each side of the edit (see
// _invalidateEditedBlocks), so assertions check blocks two or more away.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor } from '../src/mock-editor.js';
import { EditorView } from '../src/view.js';
import { HeightMap } from '../src/canvas/heightmap.js';

const LH = 20;
const LINES = ['l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7'];
const DOC = LINES.join('\n');
const startOf = (i) => LINES.slice(0, i).join('\n').length + (i ? 1 : 0);

function fakeView() {
  const editor = new TpwEditor();
  editor.applyEdit(0, 0, DOC, 0, 0, -1);
  const v = {
    editor,
    heightMap: new HeightMap(editor.blockCount(), LH),
    _layoutCache: new Map(),
    _docRev: 0,
    _editSeq: 0,
    _theme: { lineHeight: LH },
    stickyMarks: null,
    sel: { anchor: 0, head: 0 },
    authorId: () => 1,
    _scrollCaretIntoView() {},
    _restartBlink() {},
    refresh() {},
    _runInputRules() {},
    _fireTransaction() {},
    onCaret() {},
  };
  v._invalidateAll = EditorView.prototype._invalidateAll.bind(v);
  v._invalidateEditedBlocks = EditorView.prototype._invalidateEditedBlocks.bind(v);
  v._pastBlockAt = EditorView.prototype._pastBlockAt.bind(v);
  v._lineDataFor = () => null;
  // Distinct measured heights so a shift or a reset is visible.
  for (let i = 0; i < v.heightMap.count; i++) v.heightMap.setMeasured(i, 100 + i);
  return v;
}

const at = (v, i) => [v.heightMap.heightOf(i), v.heightMap.isMeasured(i)];

test('Enter keeps measured heights away from the edit and shifts the ones after', () => {
  const v = fakeView();
  const pos = startOf(4) + 1; // inside block 4
  EditorView.prototype._commitEdit.call(v, pos, pos, '\n');
  assert.equal(v.editor.blockCount(), 9);
  assert.equal(v.heightMap.count, 9);
  for (let i = 0; i <= 2; i++) assert.deepEqual(at(v, i), [100 + i, true]);
  for (let i = 3; i <= 6; i++) assert.equal(at(v, i)[1], false, `block ${i} re-measures`);
  assert.deepEqual(at(v, 7), [106, true]);
  assert.deepEqual(at(v, 8), [107, true]);
});

test('Backspace merge keeps measured heights away from the edit', () => {
  const v = fakeView();
  const pos = startOf(4) - 1; // the separator between blocks 3 and 4
  EditorView.prototype._commitEdit.call(v, pos, pos + 1, '');
  assert.equal(v.heightMap.count, 7);
  for (let i = 0; i <= 1; i++) assert.deepEqual(at(v, i), [100 + i, true]);
  for (let i = 2; i <= 4; i++) assert.equal(at(v, i)[1], false);
  assert.deepEqual(at(v, 5), [106, true]);
  assert.deepEqual(at(v, 6), [107, true]);
});

test('multi-line paste over a range keeps outside heights', () => {
  const v = fakeView();
  const from = startOf(3) + 1;
  const to = startOf(4) + 1;
  EditorView.prototype._commitEdit.call(v, from, to, 'X\nY\nZ\nW');
  assert.equal(v.heightMap.count, 10);
  for (let i = 0; i <= 1; i++) assert.deepEqual(at(v, i), [100 + i, true]);
  for (let i = 2; i <= 7; i++) assert.equal(at(v, i)[1], false);
  assert.deepEqual(at(v, 8), [106, true]);
  assert.deepEqual(at(v, 9), [107, true]);
});

test('edit at document start and end stays in bounds', () => {
  const v = fakeView();
  EditorView.prototype._commitEdit.call(v, 0, 0, '\n');
  assert.equal(v.heightMap.count, 9);
  assert.deepEqual(at(v, 8), [107, true]);
  const end = v.editor.len();
  EditorView.prototype._commitEdit.call(v, end, end, '\n');
  assert.equal(v.heightMap.count, 10);
  assert.deepEqual(at(v, 3), [102, true]);
});
