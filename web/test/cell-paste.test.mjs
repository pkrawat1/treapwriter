// Paste that spreads over table cells, on every backend: the clipboard to
// grid conversion, growing the table, filling a selection with one value,
// and the one-undo-step rule. The view is a stub with just what
// pasteIntoCells reads, so no DOM is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex } from '../src/dom/model.js';
import { cellContent, cellRect, cellsInRect, cellAtSlot } from '../src/dom/table-grid.js';
import { clipMatrix, pasteIntoCells } from '../src/dom/cell-paste.js';
import { plainTextToIR } from '../src/clipboard-transfer.js';
import { SelectionHistory } from '../src/dom/history.js';
import { rejectAll, scanSuggestions, summarize } from '../src/dom/suggest.js';
import { describeSuggestion } from '../src/dom/suggest-ui.js';
import { htmlToIR } from '../src/clipboard-parse.js';
import { parseHtml } from './html-parse.mjs';

const parseClipboardHtml = (html) => htmlToIR(parseHtml(html));

const text = (m) => m.rows.map((r) => r.map((c) => (c === null ? null : c.map((b) => b.inlines.map((i) => i.text).join('')).join('|'))));

test('clipMatrix splits tab and newline separated text', () => {
  const m = clipMatrix(plainTextToIR('a\tb\nc\t\td\n'));
  assert.equal(m.fromTable, false);
  assert.deepEqual(text(m), [['a', 'b'], ['c', '', 'd']]);
});

test('clipMatrix takes lines with a tab only here and there as one value', () => {
  assert.equal(clipMatrix(plainTextToIR('says\none\ttwo\nend')).rows.flat().length, 1);
  assert.deepEqual(text(clipMatrix(plainTextToIR('a\nb'))), [['a'], ['b']]);
});

test('clipMatrix takes a tab in rich text as text', () => {
  const m = clipMatrix([{ kind: 0, inlines: [{ text: 'a\tb', marks: 0 }] }]);
  assert.deepEqual(text(m), [['a\tb']]);
});

test('clipMatrix reads an HTML table and rejects mixed content', () => {
  const t = clipMatrix(parseClipboardHtml('<table><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table>'));
  assert.equal(t.fromTable, true);
  assert.deepEqual(text(t), [['1', '2'], ['3', '4']]);
  assert.equal(clipMatrix(parseClipboardHtml('<p>hi</p><table><tr><td>1</td><td>2</td></tr></table>')), null);
});

function tablePos(ed) {
  for (let p = 0; p <= ed.len(); p++) if (ed.tableAt(p)) return p;
  throw new Error('no table');
}

function setup(TpwEditor, suggest = null) {
  const ed = new TpwEditor();
  ed.load(ed.blockModel === 'newline' ? 'x\n' : 'x', 1);
  ed.insertTable(ed.len(), 3, 3, 1, 0);
  const g = ed.tableAt(tablePos(ed));
  for (let i = g.cells.length - 1; i >= 0; i--) {
    const c = g.cells[i];
    ed.applyEdit(c.pos, c.pos, `${'ABC'[c.row]}${c.col + 1}`, 1, 0);
  }
  const index = new ModelIndex(ed);
  const view = {
    editor: ed,
    sel: { anchor: 0, head: 0 },
    cells: { state: () => null, select() {} },
    _run(fn) {
      const r = fn({ editor: ed, index, author: 1, now: () => 0, suggest });
      return Boolean(r);
    },
  };
  const texts = () => {
    const t = ed.tableAt(tablePos(ed));
    return t.rows.map((r) => r.cells.map((i) => {
      const c = cellContent(index, t.cells[i]);
      return ed.text(c.from, c.to);
    }));
  };
  return { ed, view, texts, index };
}

for (const { name, TpwEditor } of backends) {
  test(`[${name}] a grid pasted at a caret fills from that cell and grows the table`, () => {
    const { ed, view, texts } = setup(TpwEditor);
    const g = ed.tableAt(tablePos(ed));
    view.sel = { anchor: cellAtSlot(g, 1, 2).pos, head: cellAtSlot(g, 1, 2).pos };
    assert.equal(pasteIntoCells(view, plainTextToIR('1\t2\n3\t4')), true);
    assert.deepEqual(texts(), [['A1', 'A2', 'A3', ''], ['B1', 'B2', '1', '2'], ['C1', 'C2', '3', '4']]);
    assert.ok(ed.tablesValid());
    ed.undo();
    assert.deepEqual(texts(), [['A1', 'A2', 'A3'], ['B1', 'B2', 'B3'], ['C1', 'C2', 'C3']], 'one undo step');
  });

  test(`[${name}] text without tabs at a caret is left to the inline paste`, () => {
    const { ed, view } = setup(TpwEditor);
    const g = ed.tableAt(tablePos(ed));
    view.sel = { anchor: cellAtSlot(g, 0, 0).pos, head: cellAtSlot(g, 0, 0).pos };
    assert.equal(pasteIntoCells(view, plainTextToIR('one\ntwo')), false);
    assert.equal(pasteIntoCells(view, plainTextToIR('one')), false);
  });

  test(`[${name}] one value over a cell selection fills every selected cell`, () => {
    const { ed, view, texts, index } = setup(TpwEditor);
    const g = ed.tableAt(tablePos(ed));
    const rect = cellRect(g, cellAtSlot(g, 0, 0), cellAtSlot(g, 1, 1));
    view.cells.state = () => ({ grid: g, rect, cells: cellsInRect(g, rect), a: cellAtSlot(g, 0, 0), h: cellAtSlot(g, 1, 1) });
    assert.equal(pasteIntoCells(view, plainTextToIR('z')), true);
    assert.deepEqual(texts(), [['z', 'z', 'A3'], ['z', 'z', 'B3'], ['C1', 'C2', 'C3']]);
    assert.ok(index);
    ed.undo();
    assert.deepEqual(texts()[0], ['A1', 'A2', 'A3']);
  });
}

const T = (rows) => parseClipboardHtml(`<table>${rows.map((r) => `<tr>${r.map((c) => (c.startsWith('<') ? c : `<td>${c}</td>`)).join('')}</tr>`).join('')}</table>`);

function selectRect(ed, view, top, left, bottom, right) {
  const g = ed.tableAt(tablePos(ed));
  const [a, h] = [cellAtSlot(g, top, left), cellAtSlot(g, bottom, right)];
  const rect = cellRect(g, a, h);
  view.cells.state = () => ({ grid: g, rect, cells: cellsInRect(g, rect), a, h });
}

function caretIn(ed, view, r, c) {
  const p = cellAtSlot(ed.tableAt(tablePos(ed)), r, c).pos;
  view.sel = { anchor: p, head: p };
}

// Text and spans of every cell, by row.
function layout({ ed, index }) {
  const t = ed.tableAt(tablePos(ed));
  return t.rows.map((r, ri) => t.cells.filter((c) => c.row === ri).map((c) => {
    const { from, to } = cellContent(index, c);
    const s = ed.text(from, to);
    return c.rowspan > 1 || c.colspan > 1 ? `${s}:${c.rowspan}x${c.colspan}` : s;
  }));
}

for (const { name, TpwEditor } of backends) {
  test(`[${name}] a clip repeats over a larger selection`, () => {
    const s = setup(TpwEditor);
    selectRect(s.ed, s.view, 0, 0, 2, 2);
    pasteIntoCells(s.view, plainTextToIR('1\t2\n3\t4'));
    assert.deepEqual(s.texts(), [['1', '2', '1'], ['3', '4', '3'], ['1', '2', '1']]);
    s.ed.undo();
    assert.deepEqual(s.texts()[0], ['A1', 'A2', 'A3'], 'one undo step');
  });

  test(`[${name}] a clip larger than the selection one way repeats the other way`, () => {
    const s = setup(TpwEditor);
    selectRect(s.ed, s.view, 0, 0, 1, 0);
    pasteIntoCells(s.view, plainTextToIR('1\t2'));
    assert.deepEqual(s.texts(), [['1', '2', 'A3'], ['1', '2', 'B3'], ['C1', 'C2', 'C3']]);
  });

  test(`[${name}] in suggest mode the rows and columns a paste adds are suggested with its text`, () => {
    const s = setup(TpwEditor, { author: 1, time: 5 });
    const before = [s.texts(), s.ed.blockCount(), s.ed.len()];
    caretIn(s.ed, s.view, 2, 2);
    pasteIntoCells(s.view, T([['1', '2'], ['3', '4'], ['5', '6']]));
    assert.deepEqual(s.texts()[4], ['', '', '5', '6']);
    const said = () => [...summarize(scanSuggestions(s.ed), s.ed).values()].map(describeSuggestion).join('; ');
    assert.match(said(), /Add 2 rows/);
    assert.match(said(), /Add column/);
    rejectAll({ editor: s.ed, index: s.index, author: 2, now: () => 9 });
    assert.deepEqual([s.texts(), s.ed.blockCount(), s.ed.len()], before);
  });

  test(`[${name}] rich text over a cell selection fills each cell with all of it`, () => {
    const s = setup(TpwEditor);
    selectRect(s.ed, s.view, 0, 0, 0, 1);
    pasteIntoCells(s.view, parseClipboardHtml('<h2>h</h2><p>p</p>'));
    const g = s.ed.tableAt(tablePos(s.ed));
    for (const c of [0, 1]) {
      const { from, to } = cellContent(s.index, cellAtSlot(g, 0, c));
      const got = s.index.leavesIn(from, to).map((r) => [r.kind, r.text]);
      assert.deepEqual(got, name === 'wasm' ? [[2, 'h'], [0, 'p']] : [[0, 'h\u2028p']]);
    }
    assert.equal(s.texts()[0][2], 'A3');
  });
}

const core = backends.find((b) => b.name === 'wasm');
const merged = { skip: !core && 'wasm build missing' };

test('[wasm] merged cells under a pasted grid split, so no value is lost', merged, () => {
  const s = setup(core.TpwEditor);
  s.ed.tableMergeCells(tablePos(s.ed), 0, 0, 0, 1, 1, 0);
  caretIn(s.ed, s.view, 0, 0);
  pasteIntoCells(s.view, T([['p', 'q', 'r'], ['s', 't', 'u']]));
  assert.deepEqual(layout(s), [['p', 'q', 'r'], ['s', 't', 'u'], ['C1', 'C2', 'C3']]);
  assert.ok(s.ed.tablesValid());
  s.ed.undo();
  assert.match(layout(s)[0][0], /:1x2$/, 'undo brings the merge back');
});

test('[wasm] a merged cell crossing the edge of the paste splits and keeps its text', merged, () => {
  const s = setup(core.TpwEditor);
  s.ed.tableMergeCells(tablePos(s.ed), 0, 1, 2, 1, 1, 0);
  caretIn(s.ed, s.view, 1, 0);
  pasteIntoCells(s.view, T([['p', 'q']]));
  const got = layout(s);
  assert.deepEqual(got[1], ['p', 'q', 'B3']);
  assert.match(got[0][1], /^A2/);
  assert.deepEqual(got[2], ['C1', '', 'C3']);
});

test('[wasm] source spans are kept, clipped at the edge of the selection', merged, () => {
  const s = setup(core.TpwEditor);
  caretIn(s.ed, s.view, 0, 0);
  const clip = T([['<td colspan="2">wide</td>'], ['a', '<td rowspan="2">tall</td>'], ['b']]);
  pasteIntoCells(s.view, clip);
  assert.deepEqual(layout(s), [['wide:1x2', 'A3'], ['a', 'tall:2x1', 'B3'], ['b', 'C3']]);
  assert.ok(s.ed.tablesValid());

  const r = setup(core.TpwEditor);
  selectRect(r.ed, r.view, 0, 0, 1, 2);
  pasteIntoCells(r.view, T([['<td colspan="2">w</td>']]));
  assert.deepEqual(layout(r), [['w:1x2', 'w'], ['w:1x2', 'w'], ['C1', 'C2', 'C3']]);
});

test('[wasm] an empty source cell empties a formatted target cell', merged, () => {
  const s = setup(core.TpwEditor);
  const c = cellAtSlot(s.ed.tableAt(tablePos(s.ed)), 0, 1);
  s.ed.setBlockKind(c.pos, c.pos, 9, 1, 0);
  caretIn(s.ed, s.view, 0, 0);
  pasteIntoCells(s.view, T([['<td colspan="2">w</td>'], ['x', '']]));
  assert.deepEqual(layout(s).slice(0, 2), [['w:1x2', 'A3'], ['x', '', 'B3']], 'no stray bullet joined the merge');
});

test('a remote change keeps the cell-selection flag on history records', () => {
  const h = new SelectionHistory({ undoStep: () => 1 });
  h.record({ before: { anchor: 1, head: 9, cells: true }, after: { anchor: 2, head: 2 } });
  h.done[0].after = { anchor: 1, head: 9, cells: true };
  h.remap(h.positions().map((p) => p + 3));
  assert.deepEqual(h.done[0].before, { anchor: 4, head: 12, cells: true });
  assert.deepEqual(h.done[0].after, { anchor: 4, head: 12, cells: true });
});

test('[wasm] in suggest mode a paste says when it splits cells, and leaves its own apart', merged, () => {
  const said = [];
  const s = setup(core.TpwEditor, { author: 1, time: 5, unmarked: (what) => said.push(what) });
  caretIn(s.ed, s.view, 1, 0);
  pasteIntoCells(s.view, T([['<td colspan="2">x</td>'], ['1', '2']]));
  assert.deepEqual([layout(s)[1].length, said], [3, []]);
  s.ed.tableMergeCells(tablePos(s.ed), 0, 0, 0, 1, 1, 0);
  caretIn(s.ed, s.view, 0, 0);
  pasteIntoCells(s.view, T([['1', '2']]));
  assert.deepEqual([layout(s)[0].length, said], [3, ['split']]);
});
