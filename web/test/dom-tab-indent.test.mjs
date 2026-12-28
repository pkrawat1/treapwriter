// Tab and Shift+Tab over a selection of several blocks (tab-indent.js), on
// every backend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows, SOFT_BREAK } from '../src/dom/model.js';
import { spansBlocks, tabIndent } from '../src/dom/tab-indent.js';

const BULLET = 9;
const CODE = 8;

function setup(TpwEditor, lines) {
  const editor = new TpwEditor();
  editor.load(lines.map(([, text]) => text).join('\n'), 0);
  const index = new ModelIndex(editor);
  const ctx = { editor, index, author: 1, now: () => 0 };
  const leaves = () => fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf);
  const at = (n, off = 0) => leaves()[n].start + off;
  lines.forEach(([kind], i) => {
    if (kind) editor.setBlockKind(at(i), at(i), kind, 1, 0);
  });
  const texts = () => leaves().map((r) => r.text);
  const indents = () => leaves().map((r) => r.attrs.indent ?? null);
  return { editor, index, ctx, leaves, at, texts, indents };
}

for (const { name, TpwEditor } of backends) {
  test(`${name}: spansBlocks is true only when the two ends sit in different blocks`, () => {
    const s = setup(TpwEditor, [[0, 'one'], [0, 'two']]);
    assert.equal(spansBlocks(s.index, s.at(0, 1), s.at(0, 1)), false);
    assert.equal(spansBlocks(s.index, s.at(0, 0), s.at(0, 3)), false);
    assert.equal(spansBlocks(s.index, s.at(0, 1), s.at(1, 0)), true);
    assert.equal(spansBlocks(s.index, s.at(1, 2), s.at(0, 1)), true);
  });

  test(`${name}: Tab indents every selected paragraph and keeps its text`, () => {
    const s = setup(TpwEditor, [[0, 'one'], [0, 'two'], [0, 'three'], [0, 'four']]);
    const sel = tabIndent(s.ctx, s.at(0, 1), s.at(2, 2), 1);
    assert.deepEqual(sel, { anchor: s.at(0, 1), head: s.at(2, 2) });
    assert.deepEqual(s.texts(), ['one', 'two', 'three', 'four']);
    assert.deepEqual(s.indents(), ['1', '1', '1', null]);
    assert.deepEqual(tabIndent(s.ctx, s.at(2, 2), s.at(0, 1), -1), { anchor: s.at(2, 2), head: s.at(0, 1) });
    assert.deepEqual(s.indents(), [null, null, null, null]);
    assert.equal(tabIndent(s.ctx, s.at(0, 1), s.at(2, 2), -1), null, 'nothing left to outdent');
  });

  test(`${name}: Tab prefixes each selected code line with a tab, Shift+Tab strips it`, () => {
    const s = setup(TpwEditor, [[CODE, 'if (x) {'], [CODE, 'run();'], [CODE, '}']]);
    const anchor = s.at(0, 2);
    const head = s.at(1, 3);
    const sel = tabIndent(s.ctx, anchor, head, 1);
    assert.deepEqual(s.texts(), ['\tif (x) {', '\trun();', '}']);
    assert.deepEqual(s.indents(), [null, null, null], 'code lines take a tab character, not an indent level');
    assert.deepEqual(sel, { anchor: s.at(0, 3), head: s.at(1, 4) }, 'the selection covers the same text');
    const back = tabIndent(s.ctx, sel.anchor, sel.head, -1);
    assert.deepEqual(s.texts(), ['if (x) {', 'run();', '}']);
    assert.deepEqual(back, { anchor: s.at(0, 2), head: s.at(1, 3) });
    assert.equal(tabIndent(s.ctx, back.anchor, back.head, -1), null, 'no leading tab left to strip');
  });

  test(`${name}: Shift+Tab strips only a leading tab and leaves other lines alone`, () => {
    const s = setup(TpwEditor, [[CODE, '\ta\tb'], [CODE, '  c'], [CODE, '\t\td']]);
    tabIndent(s.ctx, s.at(0, 0), s.at(2, 1), -1);
    assert.deepEqual(s.texts(), ['a\tb', '  c', '\td']);
  });

  test(`${name}: a block the selection only reaches the start of is left alone`, () => {
    const s = setup(TpwEditor, [[0, 'one'], [0, 'two'], [CODE, 'three']]);
    tabIndent(s.ctx, s.at(0, 0), s.at(1, 0), 1);
    assert.deepEqual(s.indents(), ['1', null, null]);
    tabIndent(s.ctx, s.at(1, 1), s.at(2, 0), 1);
    assert.deepEqual(s.indents(), ['1', '1', null]);
    assert.deepEqual(s.texts(), ['one', 'two', 'three']);
  });

  test(`${name}: a mixed selection indents paragraphs and list items and tabs code lines`, () => {
    const s = setup(TpwEditor, [[0, 'para'], [CODE, 'code'], [BULLET, 'item'], [CODE, ''], [0, 'last']]);
    const sel = tabIndent(s.ctx, s.at(0, 2), s.at(4, 2), 1);
    assert.deepEqual(s.texts(), ['para', '\tcode', 'item', '', 'last']);
    assert.deepEqual(s.indents(), ['1', null, '1', null, '1']);
    assert.deepEqual(sel, { anchor: s.at(0, 2), head: s.at(4, 2) });
  });

  test(`${name}: every selected line of a soft-broken code block gets its tab`, () => {
    const s = setup(TpwEditor, [[CODE, `a${SOFT_BREAK}b${SOFT_BREAK}c`], [CODE, 'd']]);
    // From inside "b" to inside "d": "a" is not selected.
    tabIndent(s.ctx, s.at(0, 3), s.at(1, 1), 1);
    assert.deepEqual(s.texts(), [`a${SOFT_BREAK}\tb${SOFT_BREAK}\tc`, '\td']);
    tabIndent(s.ctx, s.at(0, 0), s.at(1, 1), -1);
    assert.deepEqual(s.texts(), [`a${SOFT_BREAK}b${SOFT_BREAK}c`, 'd']);
  });

  test(`${name}: one undo takes back a Tab over mixed blocks`, () => {
    const s = setup(TpwEditor, [[0, 'para'], [CODE, 'code'], [CODE, 'more']]);
    tabIndent(s.ctx, s.at(0, 1), s.at(2, 2), 1);
    assert.deepEqual(s.texts(), ['para', '\tcode', '\tmore']);
    assert.notEqual(s.editor.undo(), -1);
    assert.deepEqual(s.texts(), ['para', 'code', 'more']);
    assert.deepEqual(s.indents(), [null, null, null]);
  });
}
