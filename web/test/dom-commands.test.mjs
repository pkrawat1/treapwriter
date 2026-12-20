import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows, SOFT_BREAK } from '../src/dom/model.js';
import {
  insertText, deleteBackward, deleteForward, splitBlock, softBreak, insertTableAt, pasteBlocks, rangeToIR,
  setKind, toggleMarkRange, activeMarksIn,
} from '../src/dom/commands.js';
import { SAMPLE_IMAGE_LINE } from '../src/plugins/image-widget.js';

function setup(WgEditor, text) {
  const editor = new WgEditor();
  editor.load(text, 0);
  const index = new ModelIndex(editor);
  const ctx = { editor, index, author: 1, now: () => 0 };
  const leaves = () => fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf);
  const shape = () => leaves().map((r) => [r.kind, r.text, r.depth]);
  const at = (n, off = 0) => leaves()[n].start + off;
  return { editor, index, ctx, leaves, shape, at };
}

for (const { name, WgEditor } of backends) {
  test(`${name}: Enter splits and the new block keeps the kind`, () => {
    const s = setup(WgEditor, 'Title\nitem one\nbody');
    s.editor.setBlockKind(s.at(0), s.at(0), 1, 0, 0);
    s.editor.setBlockKind(s.at(1), s.at(1), 9, 0, 0);
    let sel = splitBlock(s.ctx, s.at(1, 4), s.at(1, 4));
    assert.deepEqual(s.shape().slice(1, 3), [[9, 'item', 0], [9, ' one', 0]]);
    assert.equal(sel.head, s.at(2));
    sel = splitBlock(s.ctx, s.at(0, 5), s.at(0, 5));
    assert.deepEqual(s.shape().slice(0, 2), [[1, 'Title', 0], [0, '', 0]], 'heading at its end continues as a paragraph');
    assert.equal(sel.head, s.at(1));
  });

  test(`${name}: Enter at the start of a heading keeps the heading on its text`, () => {
    const s = setup(WgEditor, 'Title\nbody');
    s.editor.setBlockKind(s.at(0), s.at(0), 2, 0, 0);
    splitBlock(s.ctx, s.at(0), s.at(0));
    assert.deepEqual(s.shape().slice(0, 2), [[2, '', 0], [2, 'Title', 0]]);
  });

  test(`${name}: Enter on an empty list item leaves the list`, () => {
    const s = setup(WgEditor, 'a\n\nb');
    s.editor.setBlockKind(s.at(0), s.at(1), 9, 0, 0);
    splitBlock(s.ctx, s.at(1), s.at(1));
    assert.deepEqual(s.shape().map((x) => x[0]), [9, 0, 0]);
  });

  test(`${name}: Enter over a selection replaces it with the split`, () => {
    const s = setup(WgEditor, 'hello world');
    const sel = splitBlock(s.ctx, s.at(0, 2), s.at(0, 8));
    assert.deepEqual(s.shape().map((x) => x[1]), ['he', 'rld']);
    assert.equal(sel.head, s.at(1));
  });

  test(`${name}: Backspace joins, lifts lists, and deletes whole graphemes`, () => {
    const s = setup(WgEditor, 'ab\ncd👍🏽\nitem');
    let sel = deleteBackward(s.ctx, s.at(1));
    assert.deepEqual(s.shape().map((x) => x[1]), ['abcd👍🏽', 'item']);
    assert.equal(sel.head, s.at(0, 2));
    sel = deleteBackward(s.ctx, s.at(0, 8));
    assert.equal(s.shape()[0][1], 'abcd', 'skin-tone emoji goes in one press');
    s.editor.setBlockKind(s.at(1), s.at(1), 10, 0, 0);
    deleteBackward(s.ctx, s.at(1));
    assert.deepEqual(s.shape(), [[0, 'abcd', 0], [0, 'item', 0]], 'list item lifts to a paragraph first');
    deleteBackward(s.ctx, s.at(1));
    assert.deepEqual(s.shape(), [[0, 'abcditem', 0]]);
    assert.equal(deleteBackward(s.ctx, s.at(0)), null, 'nothing before the first block');
  });

  test(`${name}: Backspace honours the browser's word range`, () => {
    const s = setup(WgEditor, 'one two three');
    deleteBackward(s.ctx, s.at(0, 13), [s.at(0, 8), s.at(0, 13)]);
    assert.equal(s.shape()[0][1], 'one two ');
  });

  test(`${name}: Delete joins the next block in`, () => {
    const s = setup(WgEditor, 'ab\ncd');
    s.editor.setBlockKind(s.at(1), s.at(1), 1, 0, 0);
    const sel = deleteForward(s.ctx, s.at(0, 2));
    assert.deepEqual(s.shape(), [[0, 'abcd', 0]]);
    assert.equal(sel.head, s.at(0, 2));
    assert.equal(deleteForward(s.ctx, s.at(0, 4)), null);
  });

  test(`${name}: atoms stay whole: typing beside them opens a new paragraph`, () => {
    const s = setup(WgEditor, `before\n$$x^2$$\nafter`);
    const atom = s.leaves()[1];
    assert.equal(atom.atom.type, 'math');
    let sel = insertText(s.ctx, atom.start + atom.len, atom.start + atom.len, 'X');
    assert.deepEqual(s.shape().map((x) => x[1]), ['before', '$$x^2$$', 'X', 'after']);
    assert.equal(sel.head, s.at(2, 1));
    sel = insertText(s.ctx, s.at(1), s.at(1), 'Y');
    assert.deepEqual(s.shape().map((x) => x[1]), ['before', 'Y', '$$x^2$$', 'X', 'after']);
    assert.equal(sel.head, s.at(1, 1));
    // Backspace at the start of the block after the atom selects it.
    sel = deleteBackward(s.ctx, s.at(3));
    assert.ok(sel.selectOnly);
    assert.deepEqual([sel.head, sel.anchor], [s.at(2), s.at(2, 7)]);
    // Backspace right after the atom deletes it whole.
    deleteBackward(s.ctx, s.at(2, 7));
    assert.deepEqual(s.shape().map((x) => x[1]), ['before', 'Y', '', 'X', 'after']);
  });

  test(`${name}: Enter and Shift+Enter`, () => {
    const s = setup(WgEditor, `ab\n${SAMPLE_IMAGE_LINE}`);
    let sel = softBreak(s.ctx, s.at(0, 1), s.at(0, 1));
    assert.equal(s.shape()[0][1], `a${SOFT_BREAK}b`);
    assert.equal(sel.head, s.at(0, 2));
    const img = s.leaves()[1];
    sel = splitBlock(s.ctx, img.start + img.len, img.start + img.len);
    assert.deepEqual(s.shape().map((x) => x[1].slice(0, 2)), ['a\u2028', '![', '']);
    assert.equal(sel.head, s.at(2));
  });

  test(`${name}: an inserted table is a top-level sibling with a paragraph after it`, () => {
    const s = setup(WgEditor, 'first\nlast');
    let sel = insertTableAt(s.ctx, s.at(0, 2), 2, 3);
    let rows = fetchRows(s.editor, 0, s.editor.blockCount());
    assert.deepEqual(rows.filter((r) => r.depth === 0).map((r) => [r.kind, r.text.slice(0, 5)]),
      [[0, 'first'], [11, ''], [0, ''], [0, 'last']]);
    insertText(s.ctx, sel.head, sel.head, 'cell');
    rows = fetchRows(s.editor, 0, s.editor.blockCount());
    const cellLeaf = rows.find((r) => r.leaf && r.text === 'cell');
    assert.ok(cellLeaf && cellLeaf.depth > 0, 'typing at the returned caret lands in the first cell');
    // At the end of the document too.
    sel = insertTableAt(s.ctx, s.at(s.leaves().length - 1, 4), 1, 1);
    rows = fetchRows(s.editor, 0, s.editor.blockCount());
    const top = rows.filter((r) => r.depth === 0);
    assert.deepEqual(top.slice(-2).map((r) => r.kind), [11, 0]);
  });

  test(`${name}: Backspace never merges a paragraph into a table`, () => {
    const s = setup(WgEditor, 'x\nafter');
    insertTableAt(s.ctx, s.at(0, 1), 1, 2);
    let leaves = s.leaves();
    const empty = leaves.find((r) => r.depth === 0 && r.text === '' );
    const lastCell = leaves[leaves.indexOf(empty) - 1];
    // The empty paragraph right after the table goes away...
    let sel = deleteBackward(s.ctx, empty.start);
    assert.equal(sel.head, lastCell.start + lastCell.len);
    assert.ok(!s.leaves().some((r) => r.depth === 0 && r.text === ''));
    // ...but text after the table stays where it is.
    leaves = s.leaves();
    const after = leaves.find((r) => r.text === 'after');
    const before = s.shape();
    sel = deleteBackward(s.ctx, after.start);
    assert.deepEqual(s.shape(), before);
    const prev = leaves[leaves.indexOf(after) - 1];
    assert.equal(sel.head, prev.start + prev.len);
    assert.ok(prev.depth > 0);
  });

  test(`${name}: paste puts kinds and marks on the right blocks`, () => {
    const s = setup(WgEditor, 'start end');
    const blocks = [
      { kind: 0, inlines: [{ text: 'A', marks: 0 }] },
      { kind: 1, inlines: [{ text: 'Head', marks: 0 }] },
      { kind: 9, inlines: [{ text: 'it', marks: 1 }, { text: 'em', marks: 2 }] },
    ];
    const sel = pasteBlocks(s.ctx, s.at(0, 6), s.at(0, 6), blocks);
    assert.deepEqual(s.shape().map((x) => [x[0], x[1]]), [[0, 'start A'], [1, 'Head'], [9, 'itemend']]);
    const item = s.leaves()[2];
    assert.equal(sel.head, item.start + 4);
    assert.equal(activeMarksIn(s.index, item.start, item.start + 2), 1);
    assert.equal(activeMarksIn(s.index, item.start + 2, item.start + 4), 2);
    assert.equal(activeMarksIn(s.index, item.start + 4, item.start + 7), 0);
  });

  test(`${name}: a one-block paste is inline unless the host is empty`, () => {
    const s = setup(WgEditor, 'Title\n\nbody');
    s.editor.setBlockKind(s.at(0), s.at(0), 1, 0, 0);
    pasteBlocks(s.ctx, s.at(0), s.at(0), [{ kind: 0, inlines: [{ text: 'My ', marks: 0 }] }]);
    pasteBlocks(s.ctx, s.at(2), s.at(2), [{ kind: 3, inlines: [{ text: 'big ', marks: 0 }] }]);
    pasteBlocks(s.ctx, s.at(1), s.at(1), [{ kind: 3, inlines: [{ text: 'Sub', marks: 0 }] }]);
    assert.deepEqual(s.shape().map((x) => [x[0], x[1]]), [[1, 'My Title'], [3, 'Sub'], [0, 'big body']]);
  });

  test(`${name}: copying part of one block yields an inline paragraph`, () => {
    const s = setup(WgEditor, 'item\nnext');
    s.editor.setBlockKind(s.at(0), s.at(0), 9, 0, 0);
    assert.deepEqual(rangeToIR(s.index, s.at(0, 1), s.at(0, 3)), [{ kind: 0, inlines: [{ text: 'te', marks: 0 }] }]);
    assert.equal(rangeToIR(s.index, s.at(0), s.at(0, 4))[0].kind, 9, 'a whole block keeps its kind');
  });

  test(`${name}: copy IR skips containers and clips the ends`, () => {
    const s = setup(WgEditor, 'hello\nworld');
    s.editor.toggleMark(s.at(1), s.at(1, 3), 1, true, 0, 0);
    const ir = rangeToIR(s.index, s.at(0, 2), s.at(1, 4));
    assert.deepEqual(ir, [
      { kind: 0, inlines: [{ text: 'llo', marks: 0 }] },
      { kind: 0, inlines: [{ text: 'wor', marks: 1 }, { text: 'l', marks: 0 }] },
    ]);
    assert.equal(rangeToIR(s.index, s.at(0), s.at(1)).length, 1, 'a selection ending at a block start leaves that block out');
  });

  test(`${name}: setKind and toggleMarkRange`, () => {
    const s = setup(WgEditor, `a\nb\n$$y$$`);
    setKind(s.ctx, s.at(0), s.at(2), 7);
    assert.deepEqual(s.shape().map((x) => x[0]), [7, 7, 0], 'the atom stays a paragraph');
    toggleMarkRange(s.ctx, s.at(0), s.at(1, 1), 2);
    assert.equal(activeMarksIn(s.index, s.at(0), s.at(1, 1)), 2);
    toggleMarkRange(s.ctx, s.at(0), s.at(1, 1), 2);
    assert.equal(activeMarksIn(s.index, s.at(0), s.at(1, 1)), 0);
  });
}
