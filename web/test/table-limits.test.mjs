// Tables larger than an editor keeps up with: whatever way they come in, all
// of their text does, or the person is told what did not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { parseHtml } from './html-parse.mjs';
import { htmlToIR } from '../src/clipboard-parse.js';
import { pasteIR } from '../src/clipboard-paste.js';
import { documentIR } from '../src/export/doc-io.js';
import { plainTextToIR } from '../src/clipboard-transfer.js';
import { maxRows, splitTable, MAX_COLS } from '../src/table-limits.js';
import { ModelIndex } from '../src/dom/model.js';
import { cellAtSlot, cellContent, cellContents } from '../src/dom/table-grid.js';
import { pasteIntoCells } from '../src/dom/cell-paste.js';
import { irToDocx } from '../src/export/docx.js';
import { docxToIR } from '../src/export/docx-import.js';

const read = (html) => htmlToIR(parseHtml(html));
const name = (r, c) => `r${r}c${c}`;
const htmlOf = (rows, cols, cell = (r, c) => `<td>${name(r, c)}</td>`) => `<table>${
  Array.from({ length: rows }, (_, r) => `<tr>${Array.from({ length: cols }, (_, c) => cell(r, c)).join('')}</tr>`).join('')}</table>`;
const wordsIn = (blocks) => blocks.flatMap((b) => (b.table
  ? b.table.rows.flatMap((row) => row.flatMap((cell) => wordsIn(cell.blocks)))
  : b.inlines.flatMap((run) => run.text.split(/[\s\u2028]+/)))).filter(Boolean);
const allNames = (rows, cols) => Array.from({ length: rows * cols }, (_, k) => name(Math.floor(k / cols), k % cols)).sort();

function setup(TpwEditor, rows = 0, cols = 0) {
  const ed = new TpwEditor();
  ed.load('', 1);
  if (rows) ed.insertTable(0, rows, cols, 1, 0);
  const index = new ModelIndex(ed);
  const ctx = { editor: ed, index, author: 1, now: () => 0, suggest: null };
  const root = new EventTarget();
  const told = [];
  root.addEventListener('tpw-cells-left-out', (e) => told.push(e.detail));
  const view = { editor: ed, root, sel: { anchor: 0, head: 0 }, cells: { state: () => null, select() {} }, _run: (fn) => Boolean(fn(ctx)) };
  const grid = () => ed.tableAt(ed.blockModel === 'newline' ? 0 : 1);
  const caretIn = (r, c) => {
    const { pos } = cellAtSlot(grid(), r, c);
    view.sel = { anchor: pos, head: pos };
  };
  return { ed, index, ctx, view, told, grid, caretIn };
}

test('splitTable leaves a table within the limits alone', () => {
  const table = { rows: Array.from({ length: maxRows(8) }, () => Array.from({ length: 8 }, () => ({ blocks: [] }))) };
  assert.deepEqual(splitTable(table), [table]);
});

test('splitTable gives each part what is about its own rows and columns', () => {
  const [{ table }] = read(htmlOf(maxRows(3) + 5, 3, (r, c) => `<th>${name(r, c)}</th>`));
  Object.assign(table, { colwidths: '10,20,30', dir: 'rtl', sug: { ins: 'x', 'was-headerrow': 'y' }, rowSug: table.rows.map((_, r) => ({ ins: String(r) })) });
  const [a, b, ...rest] = splitTable(table);
  assert.equal(rest.length, 0);
  assert.deepEqual([a.rows.length, b.rows.length], [maxRows(3), 5]);
  assert.deepEqual([a.headerrow, b.headerrow], [true, undefined]);
  assert.deepEqual([a.colwidths, b.colwidths, b.dir], ['10,20,30', '10,20,30', 'rtl']);
  assert.deepEqual([a.sug, b.sug], [{ ins: 'x', 'was-headerrow': 'y' }, { ins: 'x' }]);
  assert.equal(b.rowSug[0].ins, String(maxRows(3)));
});

test('splitTable cuts where no merged cell is, and cuts one that is too long', () => {
  const top = maxRows(2);
  const at = (from, span) => read(htmlOf(top + 100, 2, (r, c) => {
    if (c === 1 || r < from || r >= from + span) return `<td>${name(r, c)}</td>`;
    return r === from ? `<td rowspan="${span}">${name(r, c)}</td>` : '';
  }))[0].table;
  assert.deepEqual(splitTable(at(top - 3, 6)).map((t) => t.rows.length), [top - 3, 103]);

  const [a, b] = splitTable(at(5, top + 50));
  assert.deepEqual([a.rows.length, b.rows.length], [top, 100]);
  assert.equal(a.rows[5][0].attrs.rowspan, String(top - 5));
  assert.ok(b.rows.every((row) => !row[0].covered), 'the rest of the merged cell is empty cells');
});

test('splitTable puts columns past the limit in tables of their own', () => {
  const [{ table }] = read(`<table><tr><td colspan="70">title</td></tr>${htmlOf(3, 70).slice(7)}`);
  const [a, b, ...rest] = splitTable(table);
  assert.equal(rest.length, 0);
  assert.deepEqual([a.rows[0].length, b.rows[0].length], [MAX_COLS, 70 - MAX_COLS]);
  assert.equal(a.rows[0][0].attrs.colspan, String(MAX_COLS));
  assert.ok(b.rows[0].every((cell) => !cell.covered && !cell.blocks.length));
  assert.deepEqual(wordsIn([{ table: a }, { table: b }]).sort(), ['title', ...allNames(3, 70)].sort());
});

test('a colspan for all of the columns makes no columns', () => {
  const [{ table }] = read('<table><tr><td colspan="1000">title</td></tr><tr><td>a</td><td>b</td></tr></table>');
  assert.equal(table.rows[0].length, MAX_COLS);
});

test('spans that add up to more than memory holds take no text with them', () => {
  const [{ table }] = read(htmlOf(3000, 1, (r) => `<td rowspan="65534" colspan="1000">${name(r, 0)}</td>`));
  assert.deepEqual(wordsIn([{ table }]).sort(), allNames(3000, 1));
});

test('a table of 600 rows in a cell keeps them', () => {
  const [{ table }] = read(`<table><tr><td>${htmlOf(600, 2)}</td><td>x</td></tr></table>`);
  assert.deepEqual(wordsIn(table.rows[0][0].blocks).sort(), allNames(600, 2));
});

for (const [rows, cols] of [[2100, 2], [20, 70]]) {
  test(`a .docx with a table of ${rows} rows and ${cols} columns loses nothing`, async () => {
    const { ir, skipped } = await docxToIR(await irToDocx(read(htmlOf(rows, cols))));
    assert.deepEqual(wordsIn(ir).sort(), allNames(rows, cols));
    assert.ok(!Object.keys(skipped ?? {}).length);
  });
}

for (const { name: core, TpwEditor } of backends) {
  // The mock takes minutes to build a table of that many rows.
  for (const [rows, cols] of core === 'mock' ? [[4, 70]] : [[2100, 1], [4, 70]]) {
    test(`[${core}] a pasted table of ${rows} rows and ${cols} columns loses nothing`, () => {
      const { ed, index, ctx } = setup(TpwEditor);
      const end = index.leafAt(ed.len())?.start ?? 0;
      pasteIR(ctx, end, end, read(htmlOf(rows, cols)));
      assert.ok(ed.tablesValid());
      const ir = documentIR(index);
      assert.equal(ir.filter((b) => b.table).length, 2);
      assert.deepEqual(wordsIn(ir).sort(), allNames(rows, cols));
      ed.undo();
      assert.equal(documentIR(index).filter((b) => b.table).length, 0, 'one undo step');
    });
  }

  test(`[${core}] a paste into cells tells which columns did not fit`, () => {
    const { view, told, grid, caretIn } = setup(TpwEditor, 3, 60);
    caretIn(1, 58);
    const row = (n) => Array(n).fill('v').join('\t');
    pasteIntoCells(view, plainTextToIR(`${row(5)}\n${row(5)}`));
    assert.deepEqual(told, []);
    caretIn(1, 58);
    pasteIntoCells(view, plainTextToIR(`${row(8)}\n${row(8)}`));
    assert.deepEqual([grid().rows.length, grid().width], [3, MAX_COLS]);
    assert.deepEqual(told, [{ rows: 0, cols: 3 }]);
  });

  if (core !== 'mock') {
    test(`[${core}] a paste into cells tells which rows did not fit`, () => {
      const { view, told, grid, caretIn } = setup(TpwEditor, maxRows(2) - 1, 1);
      caretIn(maxRows(2) - 2, 0);
      pasteIntoCells(view, plainTextToIR('a\tb\nc\td\ne\tf\ng\th'));
      assert.deepEqual([grid().rows.length, grid().width], [maxRows(2), 2]);
      assert.deepEqual(told, [{ rows: 2, cols: 0 }]);
    });

    test(`[${core}] a table that is over the limit already keeps its rows when a paste ends in it`, () => {
      const { view, told, grid, caretIn } = setup(TpwEditor, maxRows(1) + 10, 1);
      caretIn(maxRows(1), 0);
      pasteIntoCells(view, plainTextToIR('a\tb\nc\td'));
      assert.deepEqual([grid().rows.length, grid().width, told.length], [maxRows(1) + 10, 2, 0]);
    });
  }

  test(`[${core}] cells read together are what each is alone`, () => {
    const { ed, index, grid } = setup(TpwEditor, 12, 5);
    grid().cells.reverse().forEach((c, i) => ed.applyEdit(c.pos, c.pos, i % 3 && core !== 'mock' ? 'a\nbc'.slice(0, i % 5) : 'x'.repeat(i % 3), 1, 0));
    const { cells } = grid();
    for (const some of [cells, cells.filter((c) => c.col > 2), cells.slice(7, 9), cells.slice(-1), []]) {
      assert.deepEqual(cellContents(index, some), some.map((c) => cellContent(index, c)));
    }
  });

  test(`[${core}] rows put in and taken out together are those done one by one`, () => {
    for (const [at, below] of [[0, false], [2, true], [1, false]]) {
      const [many, single] = [setup(TpwEditor, 4, 3), setup(TpwEditor, 4, 3)];
      const p = many.grid().cells[4].pos;
      const caret = many.ed.tableInsertRows(p, at, below, 3, 1, 0);
      for (let k = 0; k < 3; k++) single.ed.tableInsertRow(p, at + (below ? k : 0), below, 1, 0);
      assert.equal(many.ed.docHash(), single.ed.docHash());
      assert.equal(caret, cellAtSlot(many.grid(), at + Number(below) <= 1 ? 4 : 1, 1).pos, 'the caret stays in its cell');
      many.ed.tableDeleteRows(many.grid().cells[0].pos, 1, 4, 1, 0);
      for (let k = 4; k >= 1; k--) single.ed.tableDeleteRow(single.grid().cells[0].pos, k, 1, 0);
      assert.equal(many.ed.docHash(), single.ed.docHash());
      assert.equal(many.grid().rows.length, 3);
    }
  });
}
