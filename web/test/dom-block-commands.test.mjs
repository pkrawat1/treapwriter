// Block commands of the DOM view beside tables, over selections that only
// touch a block, and on nested list items, on every backend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows, BULLET, ORDERED, TASK, CODE } from '../src/dom/model.js';
import {
  deleteBackward, deleteForward, splitBlock, insertTableAt, insertText, setKind, insertParagraphBeside, overRanges, graphemeStops,
} from '../src/dom/commands.js';
import { setBlockAttrIn, changeIndent, toggleList, allOfKind, formatState } from '../src/dom/format-commands.js';
import { tabIndent } from '../src/dom/tab-indent.js';

const EMOJI = '\u{1F600}';

// `lines` are [kind, text, attrs].
function setup(TpwEditor, lines) {
  const editor = new TpwEditor();
  editor.load(lines.map((l) => l[1]).join('\n'), 0);
  const index = new ModelIndex(editor);
  const ctx = { editor, index, author: 1, now: () => 0 };
  const rows = () => fetchRows(editor, 0, editor.blockCount());
  const leaves = () => rows().filter((r) => r.leaf);
  const s = {
    editor, index, ctx, leaves,
    at: (n, off = 0) => leaves()[n].start + off,
    end: (n) => leaves()[n].start + leaves()[n].len,
    texts: () => leaves().map((r) => (r.depth > 0 ? `|${r.text}` : r.text)),
    blocks: () => leaves().map((r) => [r.kind, r.text, r.attrs]),
    levels: () => leaves().map((r) => Number(r.attrs.indent ?? 0)),
    doc: () => rows().map((r) => [r.kind, r.depth, r.text, r.attrs]),
  };
  lines.forEach(([kind, , attrs], i) => {
    if (kind) editor.setBlockKind(s.at(i), s.at(i), kind, 0, 0);
    for (const [k, v] of Object.entries(attrs ?? {})) editor.setBlockAttr(s.at(i), s.at(i), k, v, 0, 0);
  });
  editor.clearHistory();
  return s;
}

// A 1x2 table with `texts` after leaf `n`, without the empty line below it.
function addTable(s, n, texts) {
  insertTableAt(s.ctx, s.end(n), 1, 2);
  texts.forEach((t, i) => insertText(s.ctx, s.at(n + 1 + i), s.at(n + 1 + i), t));
  dropLine(s, n + 3);
}

function dropLine(s, n) {
  const newline = s.index.model === 'newline';
  const first = newline && s.at(n) === 0;
  s.editor.applyEdit(s.at(n) - (first ? 0 : 1), s.end(n) + (newline && !first ? 0 : 1), '', 1, 0);
}

// Runs `fn` and checks that one undo restores the document. The mock's
// history has no kinds in it, so there they are left out and `fn` runs again
// in place of a redo.
function undoable(s, fn) {
  const kinds = s.index.model === 'sentinel';
  const doc = () => s.doc().map((r) => (kinds ? r : r.slice(1, 3)));
  const before = doc();
  const res = fn();
  const after = doc();
  s.editor.undo();
  assert.deepEqual(doc(), before);
  if (!kinds) return fn();
  s.editor.redo();
  assert.deepEqual(doc(), after);
  return res;
}

for (const { name, TpwEditor } of backends) {
  const wasm = name === 'wasm';

  test(`${name}: Enter at the start of a table between two tables makes a line there`, () => {
    const s = setup(TpwEditor, [[2, 'top', { align: 'center' }], [0, 'end']]);
    addTable(s, 0, ['c', 'd']);
    addTable(s, 0, [`a${EMOJI}`, 'b']);
    assert.deepEqual(s.texts(), ['top', `|a${EMOJI}`, '|b', '|c', '|d', 'end']);
    const sel = undoable(s, () => splitBlock(s.ctx, s.at(3), s.at(3)));
    assert.deepEqual(s.texts(), ['top', `|a${EMOJI}`, '|b', '', '|c', '|d', 'end']);
    assert.deepEqual(sel, { anchor: s.at(3), head: s.at(3) });
    assert.deepEqual(s.blocks()[3], [0, '', {}]);
    // Neither key takes the only line between the two tables away.
    const doc = s.doc();
    assert.equal(deleteForward(s.ctx, s.at(3)), null);
    assert.deepEqual(deleteBackward(s.ctx, s.at(3)), { anchor: s.end(2), head: s.end(2), selectOnly: true });
    assert.deepEqual(s.doc(), doc);
    // With a line above the table, or away from its start, Enter splits.
    for (const pos of [s.at(1), s.at(1, 1), s.at(2)]) {
      const t = s.texts().length;
      splitBlock(s.ctx, pos, pos);
      assert.equal(s.texts().filter((x) => x === '').length, 1, 'no line outside the tables');
      assert.equal(s.texts().length, wasm ? t + 1 : t);
      s.editor.undo();
    }
  });

  test(`${name}: a paragraph beside a table is plain, whatever is next to it`, () => {
    const s = setup(TpwEditor, [[TASK, 'top', { checked: 'true', indent: '2' }], [CODE, 'end']]);
    addTable(s, 0, ['a', 'b']);
    let sel = undoable(s, () => insertParagraphBeside(s.ctx, s.editor.tableAt(s.at(1)), false));
    assert.deepEqual(sel, { anchor: s.at(1), head: s.at(1) });
    sel = undoable(s, () => insertParagraphBeside(s.ctx, s.editor.tableAt(s.at(3)), true));
    assert.deepEqual(sel, { anchor: s.at(4), head: s.at(4) });
    assert.deepEqual(s.texts(), ['top', '', '|a', '|b', '', 'end']);
    assert.deepEqual([s.blocks()[1], s.blocks()[4]], [[0, '', {}], [0, '', {}]]);
    assert.deepEqual(s.blocks()[0], [TASK, 'top', { checked: 'true', indent: '2' }]);
  });

  test(`${name}: a paragraph below a table that ends the document`, () => {
    const s = setup(TpwEditor, [[0, 'top'], [0, 'end']]);
    addTable(s, 0, ['a', EMOJI]);
    dropLine(s, 3);
    assert.deepEqual(s.texts(), ['top', '|a', `|${EMOJI}`]);
    const sel = undoable(s, () => insertParagraphBeside(s.ctx, s.editor.tableAt(s.at(1)), true));
    assert.deepEqual(s.texts(), ['top', '|a', `|${EMOJI}`, '']);
    assert.deepEqual(sel, { anchor: s.at(3), head: s.at(3) });
  });

  test(`${name}: a block the selection only touches is left alone`, () => {
    const make = () => setup(TpwEditor, [[TASK, `one${EMOJI}`, { checked: 'true' }], [TASK, 'two', { checked: 'true' }]]);
    const two = [TASK, 'two', { checked: 'true' }];
    let s = make();
    setKind(s.ctx, s.at(0), s.at(1), 1);
    assert.deepEqual(s.blocks(), [[1, `one${EMOJI}`, {}], two], 'the task state goes with the task');
    s = make();
    toggleList(s.ctx, s.at(0), s.at(1), BULLET);
    assert.deepEqual(s.blocks(), [[BULLET, `one${EMOJI}`, {}], two]);
    setBlockAttrIn(s.ctx, s.at(0), s.at(1), 'align', 'center');
    changeIndent(s.ctx, s.at(0), s.at(1), 1);
    assert.deepEqual(s.blocks(), [[BULLET, `one${EMOJI}`, { align: 'center', indent: '1' }], two]);
    const st = formatState(s.index, s.editor, { anchor: s.at(0), head: s.at(1) });
    assert.deepEqual([st.kind, st.align, st.indent], [BULLET, 'center', 1], 'the toolbar shows the block they change');
    setKind(s.ctx, s.at(0), s.at(1, 1), 0);
    assert.deepEqual(s.blocks().map((b) => b[0]), [0, 0], 'one character of it is enough');
    assert.deepEqual(s.blocks()[1][2], {});
  });

  test(`${name}: every block of a whole range counts, its empty last one too`, () => {
    const s = setup(TpwEditor, [[0, 'one'], [0, ''], [CODE, 'x']]);
    setBlockAttrIn({ ...s.ctx, whole: true }, s.at(0), s.at(1), 'align', 'right');
    assert.deepEqual(s.blocks().map((b) => b[2].align), ['right', 'right', undefined]);
    tabIndent(s.ctx, s.at(0), s.at(2, 1), 1);
    assert.deepEqual(s.levels(), [1, 1, 0]);
  });

  test(`${name}: several ranges toggle one way, as one undo step`, () => {
    const s = setup(TpwEditor, [[BULLET, 'a'], [0, 'between'], [0, 'c']]);
    const ranges = [0, 2].map((n) => ({ from: s.at(n), to: s.end(n), whole: true }));
    assert.deepEqual(ranges.map((r) => allOfKind(s.ctx, r.from, r.to, BULLET)), [true, false]);
    undoable(s, () => overRanges(s.ctx, ranges, (ctx, from, to) => setBlockAttrIn(ctx, from, to, 'align', 'center')));
    assert.deepEqual(s.blocks().map((b) => b[2].align), ['center', undefined, 'center']);
  });

  test(`${name}: a list item moves with the items nested under it`, () => {
    const items = (...levels) => levels.map((n, i) => [i % 2 ? ORDERED : BULLET, `i${i}`, n ? { indent: String(n) } : {}]);
    let s = setup(TpwEditor, [...items(0, 0, 1, 2, 0, 1), [0, 'p']]);
    undoable(s, () => changeIndent(s.ctx, s.at(1), s.at(1), 1, true));
    assert.deepEqual(s.levels(), [0, 1, 2, 3, 0, 1, 0]);
    changeIndent(s.ctx, s.at(1), s.at(1), -1, true);
    assert.deepEqual(s.levels(), [0, 0, 1, 2, 0, 1, 0]);
    assert.equal(changeIndent(s.ctx, s.at(1), s.at(1), -1, true), false, 'nothing flattens at the first level');
    changeIndent(s.ctx, s.at(1), s.at(2, 1), 1, true);
    assert.deepEqual(s.levels(), [0, 1, 2, 3, 0, 1, 0], 'also what is nested under the first of two');
    // The deepest item stops the whole group.
    s = setup(TpwEditor, items(6, 7));
    changeIndent(s.ctx, s.at(0), s.at(0), 1);
    changeIndent(s.ctx, s.at(0), s.at(0), 1);
    assert.deepEqual(s.levels(), [7, 8]);
    // Backspace and Enter lift an item the same way.
    s = setup(TpwEditor, items(0, 1, 2, 3));
    undoable(s, () => deleteBackward(s.ctx, s.at(1)));
    assert.deepEqual(s.levels(), [0, 0, 1, 2]);
    s = setup(TpwEditor, [[BULLET, 'a'], [BULLET, '', { indent: '1' }], [BULLET, 'c', { indent: '2' }], [0, 'p', { indent: '3' }]]);
    splitBlock(s.ctx, s.at(1), s.at(1));
    assert.deepEqual(s.levels(), [0, 0, 1, 3], 'a paragraph is not nested under an item');
  });

  test(`${name}: Backspace takes the indent off before joining`, () => {
    const s = setup(TpwEditor, [[0, 'top'], [0, `p${EMOJI}`, { indent: '2' }]]);
    undoable(s, () => deleteBackward(s.ctx, s.at(1)));
    assert.deepEqual(s.levels(), [0, 1]);
    deleteBackward(s.ctx, s.at(1));
    assert.deepEqual(s.blocks(), [[0, 'top', {}], [0, `p${EMOJI}`, {}]]);
    deleteBackward(s.ctx, s.at(1));
    assert.deepEqual(s.texts(), [`topp${EMOJI}`]);
  });

  test(`${name}: leaving a checked item with Backspace drops its state`, () => {
    const s = setup(TpwEditor, [[TASK, 'done', { checked: 'true' }]]);
    if (wasm) undoable(s, () => deleteBackward(s.ctx, s.at(0)));
    else deleteBackward(s.ctx, s.at(0));
    assert.deepEqual(s.blocks(), [[0, 'done', {}]]);
  });
}

test('graphemeStops never splits a character', () => {
  assert.deepEqual(graphemeStops(''), [0]);
  assert.deepEqual(graphemeStops(`a${EMOJI}e\u0301b`), [0, 1, 3, 5, 6]);
});

const wasm = backends.find((b) => b.name === 'wasm');
// The mock keeps a table on its first line where it is, and has no merges.
test('wasm: Enter at the start of a table that opens the document makes a line above', { skip: !wasm }, () => {
  const s = setup(wasm.TpwEditor, [[0, 'top'], [0, 'end']]);
  addTable(s, 0, [`a${EMOJI}`, 'b']);
  dropLine(s, 0);
  s.editor.tableMergeCells(s.at(0), 0, 0, 0, 1, 1, 0);
  assert.equal(s.editor.tableAt(s.at(0)).cells.length, 1);
  const before = s.texts();
  const sel = undoable(s, () => splitBlock(s.ctx, s.at(0), s.at(0)));
  assert.deepEqual(s.texts(), ['', ...before]);
  assert.deepEqual(sel, { anchor: s.at(0), head: s.at(0) });
  assert.deepEqual(s.blocks()[0], [0, '', {}]);
  assert.equal(s.editor.tableAt(s.at(1)).cells[0].colspan, 2);
  assert.ok(s.editor.tablesValid());
  assert.equal(deleteForward(s.ctx, s.at(0)), null);
  assert.equal(deleteBackward(s.ctx, s.at(0)), null);
});
