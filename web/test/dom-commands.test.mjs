import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows, runsFromSpans, SOFT_BREAK } from '../src/dom/model.js';
import {
  insertText, deleteRange, deleteBackward, deleteForward, splitBlock, softBreak, insertTableAt, pasteBlocks, rangeToIR,
  setKind, toggleMarkRange, activeMarksIn, exitCode, pendingFormat,
} from '../src/dom/commands.js';
import { SAMPLE_IMAGE_LINE } from '../src/plugins/image-widget.js';

function setup(TpwEditor, text) {
  const editor = new TpwEditor();
  editor.load(text, 0);
  const index = new ModelIndex(editor);
  const ctx = { editor, index, author: 1, now: () => 0 };
  const leaves = () => fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf);
  const shape = () => leaves().map((r) => [r.kind, r.text, r.depth]);
  const at = (n, off = 0) => leaves()[n].start + off;
  const texts = () => leaves().map((r) => r.text);
  const end = (n) => leaves()[n].start + leaves()[n].len;
  // Everything a user could see change: every entry, containers included.
  const doc = () => fetchRows(editor, 0, editor.blockCount()).map((r) => [r.kind, r.depth, r.text, r.attrs, spansOf(r)]);
  return { editor, index, ctx, leaves, shape, at, texts, end, doc };
}

// [text, author, marks, valued marks] spans of a leaf, without the '\n' the
// mock counts into the last one.
function spansOf(r) {
  const out = [];
  let pos = 0;
  for (const [len, author, marks, attrs] of r.spans) {
    if (pos >= r.text.length) break;
    out.push([r.text.slice(pos, pos + len), author, marks | 0, attrs ?? {}]);
    pos += len;
  }
  return out;
}

// [text, marks, valued marks] of each stretch of a leaf that looks the same.
const formats = (r) => runsFromSpans(r.text, r.spans).map((x) => [x.text, x.marks, x.attrs ?? {}]);

// Runs `fn`, then checks that one undo brings the exact document back.
function undoable(s, fn) {
  const before = s.doc();
  const res = fn();
  const after = s.doc();
  s.editor.undo();
  assert.deepEqual(s.doc(), before, 'one undo restores the document');
  s.editor.redo();
  assert.deepEqual(s.doc(), after, 'redo brings the edit back');
  return res;
}

const IMG = SAMPLE_IMAGE_LINE;
const MATH = '$$x^2$$';

// 'top', a 2x2 table a1 b1 / a2 b2, an empty paragraph, 'below one', 'below two'.
function withTable(TpwEditor) {
  const s = setup(TpwEditor, 'top\nbelow one\nbelow two');
  insertTableAt(s.ctx, s.end(0), 2, 2);
  ['a1', 'b1', 'a2', 'b2'].forEach((t, i) => insertText(s.ctx, s.at(1 + i), s.at(1 + i), t));
  assert.deepEqual(s.texts(), ['top', 'a1', 'b1', 'a2', 'b2', '', 'below one', 'below two']);
  return s;
}

// Types `text` one character at a time from the range on, as keys do.
function typeOver(s, from, to, text) {
  let sel = insertText(s.ctx, from, to, text[0]);
  for (const c of text.slice(1)) sel = insertText(s.ctx, sel.head, sel.head, c);
  return sel;
}

for (const { name, TpwEditor } of backends) {
  test(`${name}: Enter splits and the new block keeps the kind`, () => {
    const s = setup(TpwEditor, 'Title\nitem one\nbody');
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
    const s = setup(TpwEditor, 'Title\nbody');
    s.editor.setBlockKind(s.at(0), s.at(0), 2, 0, 0);
    splitBlock(s.ctx, s.at(0), s.at(0));
    assert.deepEqual(s.shape().slice(0, 2), [[2, '', 0], [2, 'Title', 0]]);
  });

  test(`${name}: Enter on an empty list item leaves the list`, () => {
    const s = setup(TpwEditor, 'a\n\nb');
    s.editor.setBlockKind(s.at(0), s.at(1), 9, 0, 0);
    splitBlock(s.ctx, s.at(1), s.at(1));
    assert.deepEqual(s.shape().map((x) => x[0]), [9, 0, 0]);
  });

  test(`${name}: Enter over a selection replaces it with the split`, () => {
    const s = setup(TpwEditor, 'hello world');
    const sel = splitBlock(s.ctx, s.at(0, 2), s.at(0, 8));
    assert.deepEqual(s.shape().map((x) => x[1]), ['he', 'rld']);
    assert.equal(sel.head, s.at(1));
  });

  test(`${name}: Backspace joins, lifts lists, and deletes whole graphemes`, () => {
    const s = setup(TpwEditor, 'ab\ncd👍🏽\nitem');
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
    const s = setup(TpwEditor, 'one two three');
    deleteBackward(s.ctx, s.at(0, 13), [s.at(0, 8), s.at(0, 13)]);
    assert.equal(s.shape()[0][1], 'one two ');
  });

  test(`${name}: Delete joins the next block in`, () => {
    const s = setup(TpwEditor, 'ab\ncd');
    s.editor.setBlockKind(s.at(1), s.at(1), 1, 0, 0);
    const sel = deleteForward(s.ctx, s.at(0, 2));
    assert.deepEqual(s.shape(), [[0, 'abcd', 0]]);
    assert.equal(sel.head, s.at(0, 2));
    assert.equal(deleteForward(s.ctx, s.at(0, 4)), null);
  });

  test(`${name}: atoms stay whole: typing beside them opens a new paragraph`, () => {
    const s = setup(TpwEditor, `before\n$$x^2$$\nafter`);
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
    const s = setup(TpwEditor, `ab\n${SAMPLE_IMAGE_LINE}`);
    let sel = softBreak(s.ctx, s.at(0, 1), s.at(0, 1));
    assert.equal(s.shape()[0][1], `a${SOFT_BREAK}b`);
    assert.equal(sel.head, s.at(0, 2));
    const img = s.leaves()[1];
    sel = splitBlock(s.ctx, img.start + img.len, img.start + img.len);
    assert.deepEqual(s.shape().map((x) => x[1].slice(0, 2)), ['a\u2028', '![', '']);
    assert.equal(sel.head, s.at(2));
  });

  test(`${name}: an inserted table is a top-level sibling with a paragraph after it`, () => {
    const s = setup(TpwEditor, 'first\nlast');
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
    const s = setup(TpwEditor, 'x\nafter');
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
    assert.ok(sel.selectOnly, 'moving the caret is not an undo step');
  });

  test(`${name}: paste puts kinds and marks on the right blocks`, () => {
    const s = setup(TpwEditor, 'start end');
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
    const s = setup(TpwEditor, 'Title\n\nbody');
    s.editor.setBlockKind(s.at(0), s.at(0), 1, 0, 0);
    pasteBlocks(s.ctx, s.at(0), s.at(0), [{ kind: 0, inlines: [{ text: 'My ', marks: 0 }] }]);
    pasteBlocks(s.ctx, s.at(2), s.at(2), [{ kind: 3, inlines: [{ text: 'big ', marks: 0 }] }]);
    pasteBlocks(s.ctx, s.at(1), s.at(1), [{ kind: 3, inlines: [{ text: 'Sub', marks: 0 }] }]);
    assert.deepEqual(s.shape().map((x) => [x[0], x[1]]), [[1, 'My Title'], [3, 'Sub'], [0, 'big body']]);
  });

  test(`${name}: copying part of one block yields an inline paragraph`, () => {
    const s = setup(TpwEditor, 'item\nnext');
    s.editor.setBlockKind(s.at(0), s.at(0), 9, 0, 0);
    assert.deepEqual(rangeToIR(s.index, s.at(0, 1), s.at(0, 3)), [{ kind: 0, inlines: [{ text: 'te', marks: 0 }] }]);
    assert.equal(rangeToIR(s.index, s.at(0), s.at(0, 4))[0].kind, 9, 'a whole block keeps its kind');
  });

  test(`${name}: copy IR skips containers and clips the ends`, () => {
    const s = setup(TpwEditor, 'hello\nworld');
    s.editor.toggleMark(s.at(1), s.at(1, 3), 1, true, 0, 0);
    const ir = rangeToIR(s.index, s.at(0, 2), s.at(1, 4));
    assert.deepEqual(ir, [
      { kind: 0, inlines: [{ text: 'llo', marks: 0 }] },
      { kind: 0, inlines: [{ text: 'wor', marks: 1 }, { text: 'l', marks: 0 }] },
    ]);
    assert.equal(rangeToIR(s.index, s.at(0), s.at(1)).length, 1, 'a selection ending at a block start leaves that block out');
  });

  test(`${name}: setKind and toggleMarkRange`, () => {
    const s = setup(TpwEditor, `a\nb\n$$y$$`);
    setKind(s.ctx, s.at(0), s.at(2), 7);
    assert.deepEqual(s.shape().map((x) => x[0]), [7, 7, 0], 'the atom stays a paragraph');
    toggleMarkRange(s.ctx, s.at(0), s.at(1, 1), 2);
    assert.equal(activeMarksIn(s.index, s.at(0), s.at(1, 1)), 2);
    toggleMarkRange(s.ctx, s.at(0), s.at(1, 1), 2);
    assert.equal(activeMarksIn(s.index, s.at(0), s.at(1, 1)), 0);
  });

  test(`${name}: a range ending at an atom's edge never pours text into its block`, () => {
    // From just right of the image into the next paragraph.
    let s = setup(TpwEditor, `p\n${IMG}\nafter\nlast`);
    s.editor.setBlockKind(s.at(2), s.at(2), 2, 0, 0);
    let sel = undoable(s, () => deleteRange(s.ctx, s.end(1), s.at(2, 2)));
    assert.deepEqual(s.shape(), [[0, 'p', 0], [0, IMG, 0], [2, 'ter', 0], [0, 'last', 0]]);
    assert.equal(sel.head, s.at(2));
    s = setup(TpwEditor, `p\n${IMG}\nafter\nlast`);
    sel = undoable(s, () => insertText(s.ctx, s.end(1), s.at(2, 2), 'X'));
    assert.deepEqual(s.texts(), ['p', IMG, 'Xter', 'last']);
    assert.equal(sel.head, s.at(2, 1));
    // Whole blocks between the image and the far end go.
    sel = undoable(s, () => deleteRange(s.ctx, s.end(1), s.at(3, 1)));
    assert.deepEqual(s.texts(), ['p', IMG, 'ast']);
    assert.equal(sel.head, s.at(2));

    // From inside a paragraph up to the atom's left edge.
    s = setup(TpwEditor, `before\nmid\n${MATH}\nz`);
    sel = undoable(s, () => insertText(s.ctx, s.at(0, 2), s.at(2), 'X'));
    assert.deepEqual(s.texts(), ['beX', MATH, 'z']);
    assert.equal(sel.head, s.at(0, 3));
    // From the start of a line: typing keeps a line for the text, deleting does not.
    sel = undoable(s, () => insertText(s.ctx, s.at(0), s.at(1), 'Y'));
    assert.deepEqual(s.texts(), ['Y', MATH, 'z']);
    assert.equal(sel.head, s.at(0, 1));

    // Atom edge to atom edge.
    s = setup(TpwEditor, `a\n${MATH}\nmid\n${IMG}\nz`);
    sel = undoable(s, () => deleteRange(s.ctx, s.end(1), s.at(3)));
    assert.deepEqual(s.texts(), ['a', MATH, IMG, 'z']);
    assert.equal(sel.head, s.end(1));
    const before = s.doc();
    sel = deleteRange(s.ctx, s.end(1), s.at(2));
    assert.deepEqual(s.doc(), before, 'nothing between the two atoms to delete');
    assert.ok(sel.selectOnly);
    sel = undoable(s, () => insertText(s.ctx, s.end(1), s.at(2), 'T'));
    assert.deepEqual(s.texts(), ['a', MATH, 'T', IMG, 'z']);
    assert.equal(sel.head, s.at(2, 1));
  });

  test(`${name}: Backspace and Delete between text and an atom keep both`, () => {
    for (const atom of [IMG, MATH]) {
      const s = setup(TpwEditor, `text\n${atom}\nmore`);
      const before = s.doc();
      let sel = deleteBackward(s.ctx, s.at(1));
      assert.deepEqual(s.doc(), before, 'Backspace in front of the atom');
      assert.equal(sel.head, s.end(0));
      sel = deleteForward(s.ctx, s.end(1));
      assert.deepEqual(s.doc(), before, 'Delete behind the atom');
      assert.equal(sel.head, s.at(2));
      // An empty line beside it goes.
      s.editor.applyEdit(s.end(0), s.end(0), '\n', 1, 0);
      deleteBackward(s.ctx, s.at(2));
      assert.deepEqual(s.texts(), ['text', atom, 'more']);
      s.editor.applyEdit(s.end(1), s.end(1), '\n', 1, 0);
      deleteForward(s.ctx, s.end(1));
      assert.deepEqual(s.texts(), ['text', atom, 'more']);
    }
  });

  test(`${name}: Enter with an atom selected opens a paragraph after it`, () => {
    for (const atom of [IMG, MATH]) {
      const s = setup(TpwEditor, `a\n${atom}\nb`);
      const sel = undoable(s, () => splitBlock(s.ctx, s.at(1), s.end(1)));
      assert.deepEqual(s.texts(), ['a', atom, '', 'b']);
      assert.equal(sel.head, s.at(2));
    }
  });

  test(`${name}: Enter in code adds blank lines and leaves only from a second one at the end`, () => {
    const code = (text, first, last) => {
      const s = setup(TpwEditor, text);
      s.editor.setBlockKind(s.at(first), s.at(last), 8, 0, 0);
      s.editor.setBlockAttr(s.at(first), s.at(last), 'lang', 'js', 0, 0);
      return s;
    };
    let s = code('a\nafter', 0, 0);
    let sel = splitBlock(s.ctx, s.end(0), s.end(0));
    sel = undoable(s, () => splitBlock(s.ctx, sel.head, sel.head));
    assert.deepEqual(s.shape(), [[8, 'a', 0], [8, '', 0], [8, '', 0], [0, 'after', 0]]);
    assert.equal(sel.head, s.at(2));
    sel = splitBlock(s.ctx, sel.head, sel.head);
    assert.deepEqual(s.shape(), [[8, 'a', 0], [0, '', 0], [0, 'after', 0]], 'the spare blank lines go');
    assert.deepEqual(s.leaves()[1].attrs, {}, 'the paragraph has no code language');
    assert.equal(sel.head, s.at(1));
    // Between two code lines, however many blanks there already are.
    s = code('a\n\n\nb', 0, 3);
    sel = undoable(s, () => splitBlock(s.ctx, s.at(2), s.at(2)));
    assert.deepEqual(s.shape(), [[8, 'a', 0], [8, '', 0], [8, '', 0], [8, '', 0], [8, 'b', 0]]);
    assert.equal(sel.head, s.at(3));
    // Enter over the last line's text replaces it and stays in the code.
    s = code('a\n\nb', 0, 2);
    undoable(s, () => splitBlock(s.ctx, s.at(2), s.end(2)));
    assert.deepEqual(s.shape(), [[8, 'a', 0], [8, '', 0], [8, '', 0], [8, '', 0]]);
  });

  test(`${name}: leaving a code block puts a paragraph after the whole run`, () => {
    const s = setup(TpwEditor, 'x\none\ntwo\nafter');
    s.editor.setBlockKind(s.at(1), s.at(2), 8, 0, 0);
    const sel = exitCode(s.ctx, s.at(1, 1));
    assert.deepEqual(s.shape(), [[0, 'x', 0], [8, 'one', 0], [8, 'two', 0], [0, '', 0], [0, 'after', 0]]);
    assert.equal(sel.head, s.at(3));
    assert.equal(exitCode(s.ctx, s.at(0)), null, 'only from inside code');
  });

  test(`${name}: removing an empty line keeps the block below as it is`, () => {
    const doc = (kind) => {
      const s = setup(TpwEditor, 'p\n\nTitle\nz');
      s.editor.setBlockKind(s.at(2), s.at(2), kind, 0, 0);
      s.editor.setBlockAttr(s.at(2), s.at(2), 'align', 'center', 0, 0);
      return s;
    };
    const kept = (s, kind) => {
      assert.deepEqual(s.shape(), [[0, 'p', 0], [kind, 'Title', 0], [0, 'z', 0]]);
      assert.deepEqual(s.leaves()[1].attrs, { align: 'center' });
    };
    let s = doc(1);
    let sel = undoable(s, () => deleteBackward(s.ctx, s.at(2)));
    kept(s, 1);
    assert.equal(sel.head, s.at(1));
    for (const kind of [1, 9, 8]) {
      s = doc(kind);
      sel = undoable(s, () => deleteForward(s.ctx, s.at(1)));
      kept(s, kind);
      assert.equal(sel.head, s.at(1));
    }
    // A whole line selected up to the start of the next, as Shift+Down does.
    s = setup(TpwEditor, 'p\none\nTitle\nz');
    s.editor.setBlockKind(s.at(2), s.at(2), 1, 0, 0);
    s.editor.setBlockAttr(s.at(2), s.at(2), 'align', 'center', 0, 0);
    sel = undoable(s, () => deleteRange(s.ctx, s.at(1), s.at(2)));
    kept(s, 1);
    assert.equal(sel.head, s.at(1));
    // From an empty line into the heading.
    s = doc(1);
    sel = undoable(s, () => deleteRange(s.ctx, s.at(1), s.at(2, 2)));
    assert.deepEqual(s.shape(), [[0, 'p', 0], [1, 'tle', 0], [0, 'z', 0]]);
    assert.equal(sel.head, s.at(1));
    // Selecting from the middle of a line still joins into that line.
    s = doc(1);
    deleteRange(s.ctx, s.at(0, 1), s.at(2));
    assert.deepEqual(s.shape(), [[0, 'pTitle', 0], [0, 'z', 0]]);
  });

  test(`${name}: the same on the document's first line`, () => {
    const s = setup(TpwEditor, '\nTitle\nz');
    s.editor.setBlockKind(s.at(1), s.at(1), 1, 0, 0);
    s.editor.setBlockAttr(s.at(1), s.at(1), 'align', 'center', 0, 0);
    const before = s.doc();
    const sel = deleteForward(s.ctx, s.at(0));
    assert.deepEqual(s.shape(), [[1, 'Title', 0], [0, 'z', 0]]);
    assert.deepEqual(s.leaves()[0].attrs, { align: 'center' });
    assert.equal(sel.head, s.at(0));
    s.editor.undo();
    // The mock keeps the first line's kind outside its undo history.
    const clear = (rows) => (name === 'mock' ? rows.map((r, i) => (i ? r : [0, ...r.slice(1)])) : rows);
    assert.deepEqual(clear(s.doc()), clear(before));
  });

  test(`${name}: an empty line above a table goes only when a line above it stays`, () => {
    const s = setup(TpwEditor, 'x\ny\nlast');
    insertTableAt(s.ctx, s.end(1), 1, 2);
    deleteRange(s.ctx, s.at(1), s.end(1));
    undoable(s, () => deleteForward(s.ctx, s.at(1)));
    assert.deepEqual(s.shape().map((x) => [x[1], x[2] > 0]), [['x', false], ['', true], ['', true], ['', false], ['last', false]]);
    const t = setup(TpwEditor, 'x\nlast');
    insertTableAt(t.ctx, t.end(0), 1, 2);
    deleteRange(t.ctx, t.at(0), t.end(0));
    const before = t.doc();
    assert.equal(deleteForward(t.ctx, t.at(0)), null, 'the only place for a caret above the table');
    assert.deepEqual(t.doc(), before);
  });

  test(`${name}: a selection across a table edge clears the cells and deletes the rest`, () => {
    let s = withTable(TpwEditor);
    // Out of cell b1 to the middle of 'below two'.
    let sel = undoable(s, () => deleteRange(s.ctx, s.at(2, 1), s.at(7, 6)));
    assert.deepEqual(s.shape(), [[0, 'top', 0], [0, 'a1', 3], [0, 'b', 3], [0, '', 3], [0, '', 3], [0, 'two', 0]]);
    assert.equal(sel.head, s.at(2, 1));
    s = withTable(TpwEditor);
    sel = typeOver(s, s.at(2, 1), s.at(7, 6), 'Xyz');
    assert.deepEqual(s.texts(), ['top', 'a1', 'bXyz', '', '', 'two']);
    assert.equal(sel.head, s.at(2, 4));
    // Into a cell from the paragraph above.
    s = withTable(TpwEditor);
    sel = undoable(s, () => insertText(s.ctx, s.at(0, 1), s.at(3, 1), 'X'));
    assert.deepEqual(s.shape(), [[0, 'tX', 0], [0, '', 3], [0, '', 3], [0, '2', 3], [0, 'b2', 3], [0, '', 0], [0, 'below one', 0], [0, 'below two', 0]]);
    assert.equal(sel.head, s.at(0, 2));
    sel = insertText(s.ctx, sel.head, sel.head, 'Y');
    assert.equal(s.texts()[0], 'tXY');
    // From one cell into another of the same table.
    s = withTable(TpwEditor);
    sel = undoable(s, () => insertText(s.ctx, s.at(1, 1), s.at(4, 1), 'X'));
    assert.deepEqual(s.texts(), ['top', 'aX', '', '', '2', '', 'below one', 'below two']);
    assert.equal(sel.head, s.at(1, 2));
    // A table wholly inside the range goes with it. The mock's undo brings
    // back such a table's text but not the table.
    s = withTable(TpwEditor);
    const run = name === 'mock' ? (_, fn) => fn() : undoable;
    sel = run(s, () => deleteRange(s.ctx, s.at(0, 1), s.at(6, 6)));
    assert.deepEqual(s.shape(), [[0, 'tone', 0], [0, 'below two', 0]]);
    assert.equal(sel.head, s.at(0, 1));
  });

  test(`${name}: a selection from one table to another empties the text between them`, () => {
    const s = setup(TpwEditor, 'one\ntwo');
    insertTableAt(s.ctx, s.end(1), 1, 1);
    insertTableAt(s.ctx, s.end(0), 1, 1);
    const cells = () => s.leaves().map((r, i) => [r, i]).filter(([r]) => r.depth > 0).map(([, i]) => i);
    const [p, q] = cells();
    insertText(s.ctx, s.at(q), s.at(q), 'second');
    insertText(s.ctx, s.at(p), s.at(p), 'first');
    const sel = undoable(s, () => insertText(s.ctx, s.at(p, 2), s.at(q, 3), 'X'));
    assert.deepEqual(s.shape(), [[0, 'one', 0], [0, 'fiX', 3], [0, '', 0], [0, 'ond', 3], [0, '', 0]]);
    assert.equal(sel.head, s.at(p, 3));
  });

  test(`${name}: line deletes stop at the block's edge when the browser's range runs past it`, () => {
    const s = setup(TpwEditor, 'one two\nthree four\nz');
    undoable(s, () => deleteForward(s.ctx, s.at(0, 3), [s.at(0, 3), s.at(1)]));
    assert.deepEqual(s.texts(), ['one', 'three four', 'z']);
    const sel = undoable(s, () => deleteBackward(s.ctx, s.at(1, 6), [s.at(0, 1), s.at(1, 6)]));
    assert.deepEqual(s.texts(), ['one', 'four', 'z']);
    assert.equal(sel.head, s.at(1));
  });

  test(`${name}: typing over text takes the format of its first character`, () => {
    const s = setup(TpwEditor, 'a bold word');
    s.editor.toggleMark(s.at(0, 2), s.at(0, 6), 1, true, 0, 0);
    s.editor.setMarkAttr(s.at(0, 2), s.at(0, 6), 'color', '#cc0000', 0, 0);
    undoable(s, () => insertText(s.ctx, s.at(0, 2), s.at(0, 6), 'B'));
    assert.deepEqual(formats(s.leaves()[0]), [['a ', 0, {}], ['B', 1, { color: '#cc0000' }], [' word', 0, {}]]);
    // Armed formatting still wins.
    insertText(s.ctx, s.at(0, 2), s.at(0, 3), 'C', 2, {});
    assert.deepEqual(formats(s.leaves()[0])[1], ['C', 2, {}]);
    // Plain text after bold text stays plain when typed over.
    insertText(s.ctx, s.at(0, 3), s.at(0, 8), 'D');
    assert.deepEqual(formats(s.leaves()[0]), [['a ', 0, {}], ['C', 2, {}], ['D', 0, {}]]);
  });

  test(`${name}: typing over text keeps a link only inside one link, and never moves a comment`, () => {
    const link = 'https://a.org';
    const fresh = (key, value) => {
      const s = setup(TpwEditor, 'see the docs now');
      s.editor.setMarkAttr(s.at(0, 4), s.at(0, 12), key, value, 0, 0);
      return s;
    };
    let s = fresh('link', link);
    let sel = insertText(s.ctx, s.at(0, 4), s.at(0, 12), 'X');
    assert.deepEqual(formats(s.leaves()[0])[1], ['X', 0, { link }]);
    assert.deepEqual(sel.format.attrs, { link }, 'the rest of the typed text joins the link');
    s = fresh('link', link);
    insertText(s.ctx, s.at(0, 8), s.at(0, 14), 'X');
    assert.deepEqual(formats(s.leaves()[0]), [['see ', 0, {}], ['the ', 0, { link }], ['Xow', 0, {}]]);
    s = fresh('comment', 'c1');
    insertText(s.ctx, s.at(0, 4), s.at(0, 12), 'X');
    assert.deepEqual(formats(s.leaves()[0]), [['see X now', 0, {}]]);
    // Strictly inside a comment the typed text stays in it, as at a caret.
    s = fresh('comment', 'c1');
    insertText(s.ctx, s.at(0, 6), s.at(0, 9), 'X');
    assert.deepEqual(formats(s.leaves()[0])[1], ['thXocs', 0, { comment: 'c1' }]);
  });

  test(`${name}: Enter, soft break and deletes hand their format to the next typed text`, () => {
    const color = '#cc0000';
    const link = 'https://a.org';
    const fresh = () => {
      const s = setup(TpwEditor, 'red\nplain');
      s.editor.toggleMark(s.at(0), s.at(0, 3), 1, true, 0, 0);
      s.editor.setMarkAttr(s.at(0), s.at(0, 3), 'color', color, 0, 0);
      s.editor.setMarkAttr(s.at(0), s.at(0, 3), 'link', link, 0, 0);
      return s;
    };
    const want = { marks: 1, attrs: { color } };
    const got = (f) => ({ marks: f.marks, attrs: f.attrs });
    let s = fresh();
    assert.deepEqual(got(splitBlock(s.ctx, s.end(0), s.end(0)).format), want, 'never the link');
    s = fresh();
    assert.deepEqual(got(softBreak(s.ctx, s.end(0), s.end(0)).format), want);
    s = fresh();
    let sel = deleteRange(s.ctx, s.at(0), s.end(0));
    assert.deepEqual(got(sel.format), want);
    assert.deepEqual(got(pendingFormat(s.editor, sel.head, sel.format)), want);
    s = fresh();
    sel = deleteBackward(s.ctx, s.end(0));
    assert.deepEqual(got(sel.format), want);
    assert.equal(pendingFormat(s.editor, sel.head, sel.format), null, 'typing there inherits it anyway');
    // What the user armed outranks the deleted text, press after press.
    s = fresh();
    s.ctx.armed = { marks: 2, attrs: null, explicit: true };
    sel = deleteBackward(s.ctx, s.at(1, 5));
    assert.equal(sel.format.marks, 2);
    assert.equal(sel.format.explicit, true);
    // A heading's own format does not follow into the paragraph after it.
    s = fresh();
    s.editor.setBlockKind(s.at(0), s.at(0), 1, 0, 0);
    s.ctx.armed = null;
    assert.deepEqual(got(splitBlock(s.ctx, s.end(0), s.end(0)).format), { marks: 0, attrs: {} });
  });
}

// The core only: the mock keeps the cells a merge covers.
for (const { name, TpwEditor } of backends.filter((b) => b.name === 'wasm')) {
  // 'top', a table of one column whose first two rows are merged into a cell
  // of two paragraphs, 'below'. The second row is left without cells.
  const mergedTable = (rows) => {
    const s = setup(TpwEditor, 'top\nbelow');
    insertTableAt(s.ctx, s.end(0), rows, 1);
    insertText(s.ctx, s.at(1), s.at(1), 'one');
    insertText(s.ctx, s.at(2), s.at(2), 'two');
    const table = s.editor.blocks(1, 2)[0].pos;
    assert.ok(s.editor.tableMergeCells(table, 0, 0, 1, 0, 1, 0) >= 0);
    return s;
  };

  test(`${name}: typing over a merged cell's later paragraph and below the table leaves its first one`, () => {
    for (const [rows, uncovered] of [[2, []], [3, ['']]]) {
      const s = mergedTable(rows);
      assert.deepEqual(s.texts(), ['top', 'one', 'two', ...uncovered, '', 'below']);
      const sel = undoable(s, () => insertText(s.ctx, s.at(2), s.at(s.texts().length - 1, 1), 'A'));
      assert.deepEqual(s.texts(), ['top', 'one', 'A', ...uncovered, 'elow'], `${rows} rows`);
      assert.equal(sel.head, s.at(2, 1));
      assert.ok(s.editor.tablesValid());
    }
  });

  test(`${name}: Backspace below a table that ends in a covered row leaves the table alone`, () => {
    const s = mergedTable(2);
    // The empty paragraph a new table brings goes first.
    deleteBackward(s.ctx, s.at(3));
    assert.deepEqual(s.texts(), ['top', 'one', 'two', 'below']);
    const before = s.doc();
    assert.equal(before.filter((r) => r[0] === 12).length, 2, 'the covered row stays when the empty paragraph goes');
    const sel = deleteBackward(s.ctx, s.at(3));
    assert.deepEqual(sel, { anchor: s.end(2), head: s.end(2), selectOnly: true });
    assert.deepEqual(s.doc(), before);
  });
}
