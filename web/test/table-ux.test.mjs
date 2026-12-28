// The DOM view's table UX pieces that need no DOM: cell-rectangle geometry
// over merged cells, column resizing arithmetic, span rendering's tiling
// check, and the table commands (clear cells, sub-table copy, merge and
// split, header row, column widths) on every backend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex } from '../src/dom/model.js';
import {
  cellHolding, cellAtSlot, cellRect, cellsInRect, stepCell, cellContent, resizeColumns, columnPercents, spanWidth,
} from '../src/dom/table-grid.js';
import {
  canMerge, clearCells, mergeRect, splitCell, toggleHeaderRow, isHeaderRow, setColumnWidths, cellAfter,
} from '../src/dom/table-commands.js';
import { columnPixels } from '../src/dom/wide-table.js';
import { tableRectToClipIR } from '../src/clipboard-paste.js';
import { irToText } from '../src/clipboard-html.js';

// A grid shaped like editor.tableAt's: 3x3 with (0,0) spanning 2x2.
//   A A B
//   A A C
//   D E F
function mergedGrid() {
  let open = 0;
  const cell = (row, col, rowspan = 1, colspan = 1) => {
    const c = { row, col, rowspan, colspan, open, close: open + 3, pos: open + 2, index: open };
    open += 4;
    return c;
  };
  const cells = [cell(0, 0, 2, 2), cell(0, 2), cell(1, 2), cell(2, 0), cell(2, 1), cell(2, 2)];
  return { open: 0, close: open, width: 3, cells, attrs: {} };
}

test('cellRect widens over a merged cell it touches', () => {
  const g = mergedGrid();
  const [A, B, C, D, E] = g.cells;
  assert.deepEqual(cellRect(g, E, E), { top: 2, left: 1, bottom: 2, right: 1 });
  // E up to B's row passes through A, which drags the left edge to 0.
  assert.deepEqual(cellRect(g, E, B), { top: 0, left: 0, bottom: 2, right: 2 });
  assert.deepEqual(cellRect(g, D, E), { top: 2, left: 0, bottom: 2, right: 1 });
  assert.deepEqual(cellRect(g, C, B), { top: 0, left: 2, bottom: 1, right: 2 });
  assert.deepEqual(cellRect(g, A, A), { top: 0, left: 0, bottom: 1, right: 1 });
  assert.deepEqual(cellsInRect(g, cellRect(g, D, A)).map((c) => [c.row, c.col]), [[0, 0], [2, 0], [2, 1]]);
});

test('stepCell and cellAtSlot follow spans', () => {
  const g = mergedGrid();
  const [A, B, C, D, E] = g.cells;
  assert.equal(stepCell(g, A, 'right'), B);
  assert.equal(stepCell(g, A, 'down'), D);
  assert.equal(stepCell(g, C, 'left'), A);
  assert.equal(stepCell(g, E, 'up'), A);
  assert.equal(stepCell(g, B, 'up'), null);
  assert.equal(cellAtSlot(g, 1, 1), A);
  assert.equal(cellHolding(g, E.pos), E);
});

test('resizeColumns moves one border and keeps the table width', () => {
  assert.deepEqual(resizeColumns([100, 100, 100], 0, 30), [130, 70, 100]);
  assert.deepEqual(resizeColumns([100, 100, 100], 1, -500), [100, 24, 176]);
  assert.deepEqual(resizeColumns([100, 100, 100], 1, 500), [100, 176, 24]);
  assert.deepEqual(resizeColumns([100, 100], 1, 10), [100, 100], 'no border right of the last column');
});

test('columnPixels leaves a table that fits to its shares', () => {
  assert.equal(columnPixels(undefined, 6, 350), null);
  assert.equal(columnPixels(undefined, 14, 672), null);
  assert.equal(columnPixels('30,214,214,214', 4, 672), null, 'a column somebody made narrow');
});

test('columnPixels gives the columns of a table that does not fit a readable width', () => {
  assert.deepEqual(columnPixels(undefined, 8, 350), Array(8).fill(80));
  const wide = columnPixels('168,72,72,72,72,72,72,72', 8, 350);
  assert.equal(Math.round(wide.reduce((a, b) => a + b, 0)), 640);
  assert.ok(Math.min(...wide) >= 48);
});

test('columnPixels keeps a narrow column readable at the cost of the others', () => {
  const px = columnPixels('100,300,300,300', 4, 335);
  assert.equal(px[0], 48);
  assert.equal(Math.round(px.reduce((a, b) => a + b, 0)), 335);
});

test('columnPixels gives a column what its longest word needs', () => {
  assert.equal(columnPixels(undefined, 4, 400, [90, 100, 20, 60]), null, 'an equal share is enough');
  assert.deepEqual(columnPixels(undefined, 4, 400, [130, 20, 20, 20]), [130, 90, 90, 90]);
  assert.deepEqual(columnPixels(undefined, 4, 350, [40, 100, 130, 110]), [48, 100, 130, 110], 'the table scrolls');
});

test('columnPixels makes a column no wider for its words than it was set', () => {
  assert.equal(columnPixels('72,300,300', 3, 672, [120, 20, 20]), null);
  assert.deepEqual(columnPixels('72,300,300', 3, 350, [120, 20, 20]).map(Math.round), [72, 139, 139]);
  assert.deepEqual(columnPixels('172,250,250', 3, 350, [120, 160, 160]).map(Math.round), [172, 250, 250], 'as it was set');
  assert.deepEqual(columnPixels('1000,1000,1000', 3, 350, [120, 160, 160]).map(Math.round), [224, 224, 224], 'a full page');
});

test('a drag in a table that scrolls stores what is drawn after it', () => {
  const drawn = columnPixels(undefined, 8, 350);
  for (const dx of [60, -60, 20]) {
    const next = resizeColumns(drawn, 2, dx);
    assert.deepEqual(columnPixels(next.join(','), 8, 350).map(Math.round), next);
  }
  const words = [100, 180, 150, 90];
  const wide = columnPixels(undefined, 4, 350, words);
  for (const dx of [40, -40, 20]) {
    const next = resizeColumns(wide, 1, dx);
    assert.deepEqual(columnPixels(next.join(','), 4, 350, words).map(Math.round), next);
  }
});

test('columnPercents uses colwidths only with one width per column', () => {
  assert.deepEqual(columnPercents('100,300', 2), [25, 75]);
  assert.deepEqual(columnPercents('100,300', 3), [100 / 3, 100 / 3, 100 / 3]);
  assert.deepEqual(columnPercents(undefined, 2), [50, 50]);
  assert.deepEqual(columnPercents('0,0', 2), [50, 50]);
});

test('spanWidth accepts HTML span layouts and refuses a full grid with spans', () => {
  const one = {};
  assert.equal(spanWidth([[one, one], [one, one]]), 2);
  assert.equal(spanWidth([[{ colspan: '2', rowspan: '2' }, one], [one]]), 3);
  // The mock keeps covered cells: the same table read as HTML runs long.
  assert.equal(spanWidth([[{ colspan: '2', rowspan: '2' }, one, one], [one, one, one]]), null);
  assert.equal(spanWidth([[{ rowspan: '3' }], [one]]), null);
});

// "x", then a 3x3 table holding A1..C3 (row letter, column number).
function tableDoc(TpwEditor) {
  const ed = new TpwEditor();
  ed.load(ed.blockModel === 'newline' ? 'x\n' : 'x', 1);
  ed.insertTable(ed.len(), 3, 3, 1, 0);
  const tpos = tablePos(ed);
  const cells = ed.tableAt(tpos).cells;
  for (let i = cells.length - 1; i >= 0; i--) {
    const c = cells[i];
    ed.applyEdit(c.pos, c.pos, `${'ABC'[c.row]}${c.col + 1}`, 1, 0);
  }
  return ed;
}

function tablePos(ed) {
  for (let p = 0; p <= ed.len(); p++) if (ed.tableAt(p)) return p;
  throw new Error('no table');
}

const ctxOf = (ed) => ({ editor: ed, index: new ModelIndex(ed), author: 1, now: () => 0 });

function texts(ed) {
  const ctx = ctxOf(ed);
  const g = ed.tableAt(tablePos(ed));
  return g.rows.map((r) => r.cells.map((i) => {
    const c = cellContent(ctx.index, g.cells[i]);
    return ed.text(c.from, c.to);
  }));
}

for (const { name, TpwEditor } of backends) {
  test(`[${name}] cellContent spans exactly a cell's text`, () => {
    const ed = tableDoc(TpwEditor);
    assert.deepEqual(texts(ed), [['A1', 'A2', 'A3'], ['B1', 'B2', 'B3'], ['C1', 'C2', 'C3']]);
  });

  test(`[${name}] clearCells empties a rectangle as one undo step`, () => {
    const ed = tableDoc(TpwEditor);
    const ctx = ctxOf(ed);
    const g = ed.tableAt(tablePos(ed));
    const rect = cellRect(g, cellAtSlot(g, 0, 1), cellAtSlot(g, 1, 2));
    const at = clearCells(ctx, cellsInRect(g, rect));
    assert.equal(typeof at, 'number');
    assert.deepEqual(texts(ed), [['A1', '', ''], ['B1', '', ''], ['C1', 'C2', 'C3']]);
    assert.ok(ed.tablesValid());
    // The cells are found again by slot once their text has gone.
    assert.equal(ed.text(cellAfter(ed, g.cells[0].pos, 2, 2).pos, cellAfter(ed, g.cells[0].pos, 2, 2).pos + 2), 'C3');
    ed.undo();
    assert.deepEqual(texts(ed), [['A1', 'A2', 'A3'], ['B1', 'B2', 'B3'], ['C1', 'C2', 'C3']]);
    assert.equal(clearCells(ctx, []), null);
  });

  test(`[${name}] tableRectToClipIR copies just the sub-table`, () => {
    const ed = tableDoc(TpwEditor);
    const ctx = ctxOf(ed);
    const g = ed.tableAt(tablePos(ed));
    const ir = tableRectToClipIR(ctx.index, g.index, { top: 1, left: 1, bottom: 2, right: 2 });
    assert.equal(ir.length, 1);
    assert.deepEqual(ir[0].table.rows.map((r) => r.map((c) => c.blocks.map((b) => b.inlines.map((i) => i.text).join('')).join('|'))), [['B2', 'B3'], ['C2', 'C3']]);
    assert.equal(irToText(ir), 'B2\tB3\nC2\tC3');
  });

  test(`[${name}] header row and column widths are table attributes`, () => {
    const ed = tableDoc(TpwEditor);
    const ctx = ctxOf(ed);
    let g = ed.tableAt(tablePos(ed));
    assert.equal(isHeaderRow(g), false);
    assert.notEqual(toggleHeaderRow(ctx, g), null);
    g = ed.tableAt(tablePos(ed));
    assert.equal(isHeaderRow(g), true);
    assert.notEqual(setColumnWidths(ctx, g, [100, 200, 300]), null);
    assert.equal(ed.tableAt(tablePos(ed)).attrs.colwidths, '100,200,300');
    assert.equal(setColumnWidths(ctx, g, [100, 200, 300]), null, 'no change, no step');
    ed.undo();
    assert.equal(ed.tableAt(tablePos(ed)).attrs.colwidths, undefined, 'one undo step per resize');
    assert.equal(isHeaderRow(ed.tableAt(tablePos(ed))), true);
  });

  test(`[${name}] merge and split go through the core, or are off`, () => {
    const ed = tableDoc(TpwEditor);
    const ctx = ctxOf(ed);
    const g = ed.tableAt(tablePos(ed));
    const rect = { top: 0, left: 0, bottom: 1, right: 1 };
    if (!canMerge(ed)) {
      assert.equal(name, 'mock');
      assert.equal(mergeRect(ctx, g, rect), null);
      assert.equal(splitCell(ctx, g, g.cells[0]), null);
      return;
    }
    const at = mergeRect(ctx, g, rect);
    assert.equal(typeof at, 'number');
    const m = ed.tableAt(tablePos(ed));
    const a = cellAtSlot(m, 1, 1);
    assert.deepEqual([a.row, a.col, a.rowspan, a.colspan], [0, 0, 2, 2]);
    assert.equal(m.cells.length, 6);
    assert.ok(ed.tablesValid());
    assert.notEqual(splitCell(ctx, m, a), null);
    const s = ed.tableAt(tablePos(ed));
    assert.equal(s.cells.length, 9);
    assert.ok(s.cells.every((c) => c.rowspan === 1 && c.colspan === 1));
    ed.undo();
    ed.undo();
    assert.deepEqual(texts(ed), [['A1', 'A2', 'A3'], ['B1', 'B2', 'B3'], ['C1', 'C2', 'C3']]);
  });
}
