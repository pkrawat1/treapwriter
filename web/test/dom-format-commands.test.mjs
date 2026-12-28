import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows, runsFromSpans, signatureOf } from '../src/dom/model.js';
import { splitBlock, deleteBackward, activeMarksIn, insertText } from '../src/dom/commands.js';
import { changeImage } from '../src/dom/image-ui.js';
import {
  setBlockAttrIn, changeIndent, toggleList, toggleChecked, clearInline, setMarkAttrIn, linkAt, insertLinkedText,
  autolinkAt, formatState,
} from '../src/dom/format-commands.js';

const BULLET = 9;
const ORDERED = 10;
const TASK = 14;

function setup(TpwEditor, text) {
  const editor = new TpwEditor();
  editor.load(text, 0);
  const index = new ModelIndex(editor);
  const ctx = { editor, index, author: 1, now: () => 0 };
  const leaves = () => fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf);
  const at = (n, off = 0) => leaves()[n].start + off;
  const attrs = (n) => leaves()[n].attrs;
  return { editor, index, ctx, leaves, at, attrs };
}

for (const { name, TpwEditor } of backends) {
  test(`${name}: rows carry block attrs and runs carry valued marks`, () => {
    const s = setup(TpwEditor, 'hello world');
    s.editor.setMarkAttr(s.at(0, 0), s.at(0, 5), 'color', 'red', 1, 0);
    s.editor.setBlockAttr(s.at(0), s.at(0), 'align', 'center', 1, 0);
    const row = s.leaves()[0];
    assert.deepEqual(row.attrs, { align: 'center' });
    assert.deepEqual(runsFromSpans(row.text, row.spans), [
      { text: 'hello', marks: 0, attrs: { color: 'red' } },
      { text: ' world', marks: 0 },
    ]);
    const before = row.sig;
    s.editor.setMarkAttr(s.at(0, 0), s.at(0, 5), 'color', 'blue', 1, 0);
    assert.notEqual(s.leaves()[0].sig, before, 'a colour change re-renders the block');
    assert.notEqual(signatureOf({ kind: 0, depth: 0, text: 'a', spans: [], attrs: { indent: '1' } }, true),
      signatureOf({ kind: 0, depth: 0, text: 'a', spans: [], attrs: {} }, true));
  });

  test(`${name}: list toggles convert both ways and drop the task state`, () => {
    const s = setup(TpwEditor, 'one\ntwo\nthree');
    assert.ok(toggleList(s.ctx, s.at(0), s.at(1, 2), BULLET));
    assert.deepEqual(s.leaves().map((r) => r.kind), [BULLET, BULLET, 0]);
    assert.ok(toggleList(s.ctx, s.at(0), s.at(2, 1), TASK));
    assert.deepEqual(s.leaves().map((r) => r.kind), [TASK, TASK, TASK]);
    assert.ok(toggleChecked(s.ctx, s.at(1, 1)));
    assert.equal(s.attrs(1).checked, 'true');
    assert.ok(toggleChecked(s.ctx, s.at(1, 1)));
    assert.equal(s.attrs(1).checked, undefined);
    toggleChecked(s.ctx, s.at(1));
    assert.ok(toggleList(s.ctx, s.at(0), s.at(2, 1), TASK), 'all tasks: toggles off');
    assert.deepEqual(s.leaves().map((r) => r.kind), [0, 0, 0]);
    assert.equal(s.attrs(1).checked, undefined);
    assert.equal(toggleChecked(s.ctx, s.at(0)), false, 'not a task');
  });

  test(`${name}: indent clamps, Tab touches list items only, Enter and Backspace walk out a level`, () => {
    const s = setup(TpwEditor, 'para\nitem\n');
    toggleList(s.ctx, s.at(1), s.at(1), ORDERED);
    toggleList(s.ctx, s.at(2), s.at(2), ORDERED);
    assert.ok(changeIndent(s.ctx, s.at(0), s.at(1, 1), 1, true));
    assert.ok(changeIndent(s.ctx, s.at(2), s.at(2), 1, true));
    assert.equal(s.attrs(0).indent, undefined, 'the paragraph is not a list item');
    assert.equal(s.attrs(1).indent, '1');
    assert.equal(s.attrs(2).indent, '1');
    for (let i = 0; i < 10; i++) changeIndent(s.ctx, s.at(1), s.at(1), 1);
    assert.equal(s.attrs(1).indent, '8');
    assert.equal(changeIndent(s.ctx, s.at(1), s.at(1), 1), false, 'already at the deepest level');
    changeIndent(s.ctx, s.at(1), s.at(1), -8);
    assert.equal(s.attrs(1).indent, undefined, 'level 0 drops the attribute');
    // Empty nested item: Enter outdents it before leaving the list.
    splitBlock(s.ctx, s.at(2), s.at(2));
    assert.equal(s.leaves()[2].kind, ORDERED);
    assert.equal(s.attrs(2).indent, undefined);
    splitBlock(s.ctx, s.at(2), s.at(2));
    assert.equal(s.leaves()[2].kind, 0);
    // Backspace at the start of a nested item outdents it first.
    changeIndent(s.ctx, s.at(1), s.at(1), 2);
    deleteBackward(s.ctx, s.at(1));
    assert.equal(s.attrs(1).indent, '1');
    assert.equal(s.leaves()[1].kind, ORDERED);
    deleteBackward(s.ctx, s.at(1));
    deleteBackward(s.ctx, s.at(1));
    assert.equal(s.leaves()[1].kind, 0);
  });

  test(`${name}: Enter in an indented list item keeps the level`, () => {
    const s = setup(TpwEditor, 'item');
    toggleList(s.ctx, s.at(0), s.at(0), BULLET);
    changeIndent(s.ctx, s.at(0), s.at(0), 2);
    splitBlock(s.ctx, s.at(0, 4), s.at(0, 4));
    assert.deepEqual(s.leaves().map((r) => [r.kind, r.attrs.indent]), [[BULLET, '2'], [BULLET, '2']]);
  });

  test(`${name}: alignment and clear formatting`, () => {
    const s = setup(TpwEditor, 'abc def\nghi');
    assert.ok(setBlockAttrIn(s.ctx, s.at(0, 1), s.at(1, 1), 'align', 'right'));
    assert.deepEqual([s.attrs(0).align, s.attrs(1).align], ['right', 'right']);
    assert.equal(setBlockAttrIn(s.ctx, s.at(0), s.at(1), 'align', 'right'), false, 'unchanged');
    s.editor.toggleMark(s.at(0, 0), s.at(0, 3), 1, true, 1, 0);
    s.editor.toggleMark(s.at(0, 1), s.at(0, 5), 16, true, 1, 0);
    setMarkAttrIn(s.ctx, s.at(0, 0), s.at(0, 7), 'color', '#cc0000');
    setMarkAttrIn(s.ctx, s.at(0, 4), s.at(0, 7), 'link', 'https://x.com');
    assert.ok(clearInline(s.ctx, s.at(0, 0), s.at(0, 7)));
    const row = s.leaves()[0];
    assert.equal(activeMarksIn(s.index, s.at(0), s.at(0, 7)), 0);
    assert.deepEqual(runsFromSpans(row.text, row.spans), [
      { text: 'abc ', marks: 0 },
      { text: 'def', marks: 0, attrs: { link: 'https://x.com' } },
    ], 'the link survives clearing');
    assert.equal(clearInline(s.ctx, s.at(0, 0), s.at(0, 3)), false, 'nothing left to clear');
  });

  test(`${name}: links: extent, insert, typing at the end stays plain, autolink`, () => {
    const s = setup(TpwEditor, 'go here now');
    setMarkAttrIn(s.ctx, s.at(0, 3), s.at(0, 7), 'link', 'https://a.com');
    assert.deepEqual(linkAt(s.index, s.at(0, 5)), { from: s.at(0, 3), to: s.at(0, 7), href: 'https://a.com' });
    assert.equal(linkAt(s.index, s.at(0, 1)), null);
    s.editor.applyEdit(s.at(0, 7), s.at(0, 7), 'X', 1, 0);
    assert.equal(linkAt(s.index, s.at(0, 8)), null, 'X after the link is not linked');
    assert.equal(linkAt(s.index, s.at(0, 5)).to, s.at(0, 7));
    const end = insertLinkedText(s.ctx, s.at(0, 0), 'docs', 'https://d.org');
    assert.equal(end, s.at(0, 4));
    assert.equal(linkAt(s.index, s.at(0, 2)).href, 'https://d.org');

    const t = setup(TpwEditor, 'see https://example.com/x. ok');
    assert.ok(autolinkAt(t.ctx, t.at(0, 26)));
    assert.deepEqual(linkAt(t.index, t.at(0, 10)), { from: t.at(0, 4), to: t.at(0, 25), href: 'https://example.com/x' });
    assert.equal(autolinkAt(t.ctx, t.at(0, 26)), false, 'already linked');
    const c = setup(TpwEditor, 'www.a.com');
    c.editor.setBlockKind(c.at(0), c.at(0), 8, 0, 0);
    assert.equal(autolinkAt(c.ctx, c.at(0, 9)), false, 'not in a code block');
  });

  test(`${name}: a picture is linked whole, and keeps the link when it changes`, () => {
    const { editor: ed, ctx: c, leaves, at } = setup(TpwEditor, 'ab\n![pic](https://a.example/p.png)\n$$x$$');
    const [from, to] = [at(1), at(1, 31)];
    const leaf = () => c.index.leafAt(from);
    assert.equal(leaf().len, 31);
    assert.equal(formatState(c.index, ed, { anchor: from, head: to }).links, true);
    assert.equal(setMarkAttrIn(c, from, to, 'color', '#ff0000'), false);
    assert.equal(setMarkAttrIn(c, from, to, 'link', 'https://x.example/'), true);
    for (const pos of [from, from + 9, to]) assert.deepEqual(linkAt(c.index, pos), { from, to, href: 'https://x.example/' });
    changeImage(c, leaf(), { alt: 'another', width: 50 });
    changeImage(c, leaf(), { alt: '' });
    assert.equal(leaf().text, '![](https://a.example/p.png =50)');
    assert.deepEqual(linkAt(c.index, from), { from, to: from + leaf().len, href: 'https://x.example/' });
    // Typed beside it is a line of its own, and no link.
    insertText(c, from + leaf().len, from + leaf().len, 'after');
    insertText(c, from, from, 'before');
    const linked = leaves().map((r) => [r.text.slice(0, 6), Boolean(r.spans[0]?.[3]?.link)]);
    assert.deepEqual(linked, [['ab', false], ['before', false], ['![](ht', true], ['after', false], ['$$x$$', false]]);
    const math = leaves()[4];
    assert.equal(formatState(c.index, ed, { anchor: math.start, head: math.start + math.len }).links, false);
    assert.equal(setMarkAttrIn(c, math.start, math.start + math.len, 'link', 'https://x.example/'), false);
  });

  test(`${name}: formatState reads the focus block and uniform valued marks`, () => {
    const s = setup(TpwEditor, 'abcdef\nxyz');
    setMarkAttrIn(s.ctx, s.at(0, 0), s.at(0, 4), 'color', 'red');
    setBlockAttrIn(s.ctx, s.at(0), s.at(0), 'align', 'center');
    let st = formatState(s.index, s.editor, { anchor: s.at(0, 1), head: s.at(0, 3) });
    assert.equal(st.color, 'red');
    assert.equal(st.align, 'center');
    st = formatState(s.index, s.editor, { anchor: s.at(0, 2), head: s.at(0, 6) });
    assert.equal(st.color, null, 'mixed');
    st = formatState(s.index, s.editor, { anchor: s.at(0, 2), head: s.at(0, 2) }, { color: 'blue' });
    assert.equal(st.color, 'blue', 'a pending colour at the caret wins');
    st = formatState(s.index, s.editor, { anchor: s.at(1, 1), head: s.at(1, 1) });
    assert.deepEqual([st.kind, st.align, st.color], [0, 'left', null]);
  });
}
