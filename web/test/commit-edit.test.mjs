// web/test/commit-edit.test.mjs
// `_commitEdit` on a block-count change (Enter, a block join): the HeightMap
// is spliced at the touched blocks rather than rebuilt, so every other
// block keeps its measured height and content above the caret does not jump
// back to estimates (canvas-renderer spec section 7).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WgEditor } from '../src/mock-editor.js';
import { EditorView } from '../src/view.js';
import { HeightMap } from '../src/canvas/heightmap.js';

// Real `_commitEdit`/`_invalidateAll` on a fake `this`: view.js builds DOM in
// its constructor, and paint/scroll/blink are irrelevant here.
function fakeViewFor(ed) {
  return {
    editor: ed,
    stickyMarks: null,
    authorId: () => 1,
    _editSeq: 0,
    _docRev: 0,
    _layoutCache: new Map([[0, {}]]),
    _theme: { lineHeight: 22 },
    heightMap: new HeightMap(ed.blockCount(), 22),
    sel: { anchor: 0, head: 0 },
    _scrollCaretIntoView() {},
    _restartBlink() {},
    refresh() {},
    _runInputRules() {},
    _fireTransaction() {},
    onCaret() {},
    goalColumn: null,
    _invalidateAll: EditorView.prototype._invalidateAll,
    _commitEdit: EditorView.prototype._commitEdit,
    _spliceHeightsAround: EditorView.prototype._spliceHeightsAround,
    undo: EditorView.prototype.undo,
    redo: EditorView.prototype.redo,
  };
}

function measureAll(view) {
  for (let i = 0; i < view.editor.blockCount(); i++) view.heightMap.setMeasured(i, 40 + i);
}

function measuredView(text) {
  const ed = new WgEditor();
  ed.load(text, 1);
  const view = fakeViewFor(ed);
  for (let i = 0; i < ed.blockCount(); i++) view.heightMap.setMeasured(i, 40 + i);
  return view;
}

test('Enter re-estimates only the split block; the others keep measured heights', () => {
  const view = measuredView('aaa\nbbb\nccc\nddd');
  const map = view.heightMap;
  view._commitEdit(5, 5, '\n'); // inside "bbb"
  assert.equal(view.editor.blockCount(), 5);
  assert.equal(view.heightMap, map, 'spliced in place, not rebuilt');
  assert.equal(map.count, 5);
  assert.equal(map.heightOf(0), 40);
  assert.equal(map.isMeasured(1), false);
  assert.equal(map.isMeasured(2), false);
  assert.deepEqual([3, 4].map((i) => map.heightOf(i)), [42, 43]);
  assert.equal(view._layoutCache.size, 0, 'layout cache keyed by index still clears');
});

test('undo and redo of Enter splice near the caret; distant blocks stay measured', () => {
  const view = measuredView('aaa\nbbb\nccc\nddd\neee\nfff');
  const map = view.heightMap;
  view._commitEdit(5, 5, '\n'); // split "bbb"
  measureAll(view);
  view.undo();
  assert.equal(view.editor.blockCount(), 6);
  assert.equal(view.heightMap, map, 'undo splices in place');
  assert.equal(map.count, 6);
  assert.equal(map.heightOf(0), 40);
  assert.deepEqual([4, 5].map((i) => [map.heightOf(i), map.isMeasured(i)]), [[45, true], [46, true]]);
  measureAll(view);
  view.redo();
  assert.equal(view.editor.blockCount(), 7);
  assert.equal(view.heightMap, map, 'redo splices in place');
  assert.equal(map.heightOf(0), 40);
  assert.deepEqual([5, 6].map((i) => [map.heightOf(i), map.isMeasured(i)]), [[44, true], [45, true]]);
});

test('a block join drops one height and keeps the blocks after it measured', () => {
  const view = measuredView('aaa\nbbb\nccc\nddd');
  const map = view.heightMap;
  view._commitEdit(3, 4, ''); // the boundary between "aaa" and "bbb"
  assert.equal(view.editor.blockCount(), 3);
  assert.equal(view.heightMap, map);
  assert.equal(map.count, 3);
  assert.equal(map.isMeasured(0), false);
  assert.deepEqual([1, 2].map((i) => map.heightOf(i)), [42, 43]);
});
