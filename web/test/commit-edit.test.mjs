// web/test/commit-edit.test.mjs
// `_commitEdit`, undo and redo on a block-count change (Enter, a block join):
// the HeightMap is spliced at the touched blocks rather than rebuilt, so every
// other block keeps its measured height and content above the caret does not
// jump back to estimates (canvas-renderer spec section 7). The splice window
// is widened by one block each side (see `_invalidateEditedBlocks`), so the
// blocks right next to the edit re-estimate too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor } from '../src/mock-editor.js';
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
    _invalidateEditedBlocks: EditorView.prototype._invalidateEditedBlocks,
    _commitEdit: EditorView.prototype._commitEdit,
    _pastBlockAt: EditorView.prototype._pastBlockAt,
    _lineDataFor: () => null,
    _spliceHeightsAround: EditorView.prototype._spliceHeightsAround,
    undo: EditorView.prototype.undo,
    redo: EditorView.prototype.redo,
  };
}

function measureAll(view) {
  for (let i = 0; i < view.editor.blockCount(); i++) view.heightMap.setMeasured(i, 40 + i);
}

function measuredView(text) {
  const ed = new TpwEditor();
  ed.load(text, 1);
  const view = fakeViewFor(ed);
  for (let i = 0; i < ed.blockCount(); i++) view.heightMap.setMeasured(i, 40 + i);
  return view;
}

const at = (map, i) => [map.heightOf(i), map.isMeasured(i)];

test('Enter re-estimates the split block and its neighbours; the others keep measured heights', () => {
  const view = measuredView('aaa\nbbb\nccc\nddd\neee\nfff');
  const map = view.heightMap;
  view._commitEdit(9, 9, '\n'); // inside "ccc", block 2
  assert.equal(view.editor.blockCount(), 7);
  assert.equal(view.heightMap, map, 'spliced in place, not rebuilt');
  assert.equal(map.count, 7);
  assert.deepEqual(at(map, 0), [40, true]);
  for (let i = 1; i <= 4; i++) assert.equal(map.isMeasured(i), false, `block ${i}`);
  assert.deepEqual([5, 6].map((i) => map.heightOf(i)), [44, 45]);
  assert.equal(view._layoutCache.size, 0, 'layout cache keyed by index still clears');
});

test('undo and redo of Enter splice near the caret; distant blocks stay measured', () => {
  const view = measuredView('aaa\nbbb\nccc\nddd\neee\nfff\nggg\nhhh');
  const map = view.heightMap;
  view._commitEdit(9, 9, '\n'); // split "ccc", block 2
  measureAll(view);
  view.undo(); // 9 -> 8 blocks, caret at the rejoined block 2
  assert.equal(view.editor.blockCount(), 8);
  assert.equal(view.heightMap, map, 'undo splices in place');
  assert.equal(map.count, 8);
  assert.deepEqual(at(map, 0), [40, true]);
  for (let i = 1; i <= 3; i++) assert.equal(map.isMeasured(i), false, `block ${i}`);
  assert.deepEqual([4, 5, 6, 7].map((i) => at(map, i)), [[45, true], [46, true], [47, true], [48, true]]);
  measureAll(view);
  view.redo(); // 8 -> 9 blocks, caret at the start of the new block 3
  assert.equal(view.editor.blockCount(), 9);
  assert.equal(view.heightMap, map, 'redo splices in place');
  assert.deepEqual(at(map, 0), [40, true]);
  for (let i = 1; i <= 4; i++) assert.equal(map.isMeasured(i), false, `block ${i}`);
  assert.deepEqual([5, 6, 7, 8].map((i) => at(map, i)), [[44, true], [45, true], [46, true], [47, true]]);
});

// Core undo returns the END of the change. An undo that restores several
// blocks puts the caret in the last of them, so a window starting at the
// caret's block would land `grown` blocks late: the restored blocks would
// keep the heights of the blocks after them and those would re-estimate.
test('undo restoring several blocks splices the window that ends at the caret', () => {
  const view = measuredView('b0\nb1\nb2\nb3\nb4\nb5\nb6\nb7\nb8\nb9');
  const map = view.heightMap;
  view._commitEdit(7, 19, ''); // inside b2 .. inside b6: 10 -> 6 blocks
  assert.equal(view.editor.blockCount(), 6);
  measureAll(view);
  view.undo(); // 6 -> 10, caret inside b6
  assert.equal(view.editor.blockAt(view.sel.head), 6);
  assert.equal(view.heightMap, map);
  assert.equal(map.count, 10);
  assert.deepEqual(at(map, 0), [40, true]);
  for (let i = 1; i <= 7; i++) assert.equal(map.isMeasured(i), false, `block ${i} re-estimates`);
  assert.deepEqual([8, 9].map((i) => at(map, i)), [[44, true], [45, true]], 'b7..b9 keep their heights');
  measureAll(view);
  view.redo(); // 10 -> 6, caret in the merged block 2
  assert.equal(map.count, 6);
  assert.deepEqual(at(map, 0), [40, true]);
  for (let i = 1; i <= 3; i++) assert.equal(map.isMeasured(i), false, `block ${i}`);
  assert.deepEqual([4, 5].map((i) => at(map, i)), [[48, true], [49, true]]);
});

test('a block join drops one height and keeps the blocks away from it measured', () => {
  const view = measuredView('aaa\nbbb\nccc\nddd\neee\nfff');
  const map = view.heightMap;
  view._commitEdit(11, 12, ''); // the boundary between "ccc" and "ddd"
  assert.equal(view.editor.blockCount(), 5);
  assert.equal(view.heightMap, map);
  assert.equal(map.count, 5);
  assert.deepEqual(at(map, 0), [40, true]);
  for (let i = 1; i <= 3; i++) assert.equal(map.isMeasured(i), false, `block ${i}`);
  assert.deepEqual(at(map, 4), [45, true]);
});
