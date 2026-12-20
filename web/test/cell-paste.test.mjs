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
import { htmlToIR } from '../src/clipboard-parse.js';
import { parseHtml } from './html-parse.mjs';

const parseClipboardHtml = (html) => htmlToIR(parseHtml(html));

const text = (m) => m.rows.map((r) => r.map((c) => (c === null ? null : c.map((b) => b.inlines.map((i) => i.text).join('')).join('|'))));

test('clipMatrix splits tab and newline separated text', () => {
  const m = clipMatrix(plainTextToIR('a\tb\nc\t\td\n'));
  assert.equal(m.fromTable, false);
  assert.deepEqual(text(m), [['a', 'b'], ['c', '', 'd']]);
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

function setup(WgEditor) {
  const ed = new WgEditor();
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
      const r = fn({ editor: ed, index, author: 1, now: () => 0 });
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

for (const { name, WgEditor } of backends) {
  test(`[${name}] a grid pasted at a caret fills from that cell and grows the table`, () => {
    const { ed, view, texts } = setup(WgEditor);
    const g = ed.tableAt(tablePos(ed));
    view.sel = { anchor: cellAtSlot(g, 1, 2).pos, head: cellAtSlot(g, 1, 2).pos };
    assert.equal(pasteIntoCells(view, plainTextToIR('1\t2\n3\t4')), true);
    assert.deepEqual(texts(), [['A1', 'A2', 'A3', ''], ['B1', 'B2', '1', '2'], ['C1', 'C2', '3', '4']]);
    assert.ok(ed.tablesValid());
    ed.undo();
    assert.deepEqual(texts(), [['A1', 'A2', 'A3'], ['B1', 'B2', 'B3'], ['C1', 'C2', 'C3']], 'one undo step');
  });

  test(`[${name}] text without tabs at a caret is left to the inline paste`, () => {
    const { ed, view } = setup(WgEditor);
    const g = ed.tableAt(tablePos(ed));
    view.sel = { anchor: cellAtSlot(g, 0, 0).pos, head: cellAtSlot(g, 0, 0).pos };
    assert.equal(pasteIntoCells(view, plainTextToIR('one\ntwo')), false);
    assert.equal(pasteIntoCells(view, plainTextToIR('one')), false);
  });

  test(`[${name}] one value over a cell selection fills every selected cell`, () => {
    const { ed, view, texts, index } = setup(WgEditor);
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

test('a remote change keeps the cell-selection flag on history records', () => {
  const h = new SelectionHistory();
  h.record({ before: { anchor: 1, head: 9, cells: true }, after: { anchor: 2, head: 2 } });
  h.done[0].after = { anchor: 1, head: 9, cells: true };
  h.remap(h.positions().map((p) => p + 3));
  assert.deepEqual(h.done[0].before, { anchor: 4, head: 12, cells: true });
  assert.deepEqual(h.done[0].after, { anchor: 4, head: 12, cells: true });
});
