// What is suggested about the shape of a table, in the terms of suggest.js:
//
//   ROW attr ins=V, del=V   a row suggested for insertion, one suggested to go
//   CELL attr ins=V, del=V  the same of a column, on each of its cells
//   TABLE attr ins=V, del=V the same of a whole table
//   TABLE attr was-headerrow=V[:true]  whether it had a header row before
//
// New rows and columns are there at once and struck ones stay, as with text.
// Accepting and rejecting run the editor's own table commands, so the merged
// cells a row or column went through are as they were.
//
// A column has nothing of its own in the document to mark. Its cells say
// together what is suggested about it, whatever rows come and go meanwhile.
import { nativeTableOp } from '../table-native.js';
import { ROW, blockModelOf } from './model.js';
import { withUndoGroup } from '../undo-group.js';
import { blockFormat, nextRecord } from './format-changes.js';
import { cellContent } from './table-grid.js';
import { joinToAbove, mint, parseSuggestion, strikeContent, takeBreakAfterTable } from './suggest.js';

// The blocks a grid is made of, each { index, attrs }: the table, its rows
// and its cells, in the order `grid` has them.
export function tableParts(editor, grid) {
  const last = grid.cells[grid.cells.length - 1]?.index ?? grid.index;
  const blocks = editor.blocks(grid.index, Math.max(last, editor.blockAt(grid.close)) + 1);
  const cellAt = new Map(grid.cells.map((c, i) => [c.index, i]));
  const rows = [];
  const cells = [];
  blocks.forEach((b, i) => {
    const part = { index: grid.index + i, attrs: b.attrs ?? {} };
    if (b.kind === ROW && b.depth === blocks[0].depth + 1) rows.push(part);
    else if (cellAt.has(part.index)) {
      const k = cellAt.get(part.index);
      cells[k] = { ...part, ...pick(grid.cells[k]) };
    }
  });
  return { table: { index: grid.index, attrs: grid.attrs ?? {} }, rows, cells };
}

const pick = ({ open, row, col, rowspan, colspan }) => ({ open, row, col, rowspan, colspan });
const partsAt = (editor, open) => tableParts(editor, editor.tableAt(open));

const setPart = (ctx, part, op, value) => ctx.editor.setBlockAttrAt(part.index, op, value, ctx.author, ctx.now());

// `op` of `attrs` when it is a suggestion of the author's own.
function own(ctx, attrs, op) {
  const s = parseSuggestion(attrs?.[op]);
  return s && s.author === ctx.suggest.author ? s.value : null;
}

// Tells whoever changed the table `grid` in suggest mode that `what` was done
// at once and has no card: 'merge', 'split', 'widths' or 'columns'. Word warns
// of a merge or a split too. In a table of their own suggestion it is part of that.
export function unmarked(ctx, grid, what) {
  if (ctx.suggest && !own(ctx, grid.attrs, 'ins')) ctx.suggest.unmarked?.(what);
}

// The columns of `cells` that a suggestion is about, as '<column> <value>'.
const suggestedColumns = (cells) => new Set(cells.flatMap((c) => ['ins', 'del'].filter((op) => c.attrs[op]).flatMap((op) => columnsUnder(c).map((k) => `${k} ${c.attrs[op]}`))));

// Makes one cell of those of `grid` in `rect` with `merge` and tells what
// became of the suggestions they were part of. Returns the caret, or -1.
export function mergeBesideSuggestions(ctx, grid, rect, merge) {
  const { rows, cells } = tableParts(ctx.editor, grid);
  const merged = cells.filter((c) => c.row >= rect.top && c.row <= rect.bottom && c.col >= rect.left && c.col <= rect.right);
  const had = suggestedColumns(merged);
  keepStruck(ctx, grid, rows, merged);
  dropMixedMarks(ctx, merged);
  const at = merge();
  if (at < 0) return at;
  const has = had.size ? suggestedColumns(partsAt(ctx.editor, grid.open).cells) : had;
  if ([...had].some((c) => !has.has(c))) ctx.tell?.('mergeStays');
  else unmarked(ctx, grid, 'merge');
  return at;
}

// Cells that go with a struck row or column take their text along into a cell
// that stays, where it would read as if nobody had suggested taking it out. It
// stays struck there, as text.
function keepStruck(ctx, grid, rows, merged) {
  const whole = (parts) => parts.every((p) => p.attrs.del && p.attrs.del === parts[0].attrs.del);
  const spanned = (c) => rows.slice(c.row, c.row + c.rowspan);
  if (whole(merged) || whole([...new Set(merged.flatMap(spanned))])) return;
  let above = null;
  for (const c of merged) {
    const { from, to } = cellContent(ctx.index, grid.cells.find((x) => x.open === c.open));
    // An empty cell brings nothing into the merged one.
    if (from === to) continue;
    const V = c.attrs.del || (whole(spanned(c)) && rows[c.row].attrs.del) || null;
    const joins = above && !above.image;
    if (V) strikeContent(ctx, from, to, V, joins);
    else if (joins && above.V) joinToAbove(ctx, from, above.V);
    above = { V, image: Boolean(ctx.index.leafAt(to)?.atom) };
  }
}

// Before the cells `merged` become one: that cell is in columns with and
// without a suggestion, and keeps a mark only if all of them had it. Otherwise
// it would look and be copied as if all of its text came or went.
function dropMixedMarks(ctx, merged) {
  const first = merged[0];
  for (const op of ['ins', 'del']) {
    if (first?.attrs[op] && merged.some((c) => c.attrs[op] !== first.attrs[op])) setPart(ctx, first, op, null);
  }
}

// Splits the merged `cell` of `grid` and marks what it becomes as the columns
// it is in are marked. Its content goes into a line that nobody suggested
// adding or removing, where there is one: it would go with the others though
// that is not what was suggested. Returns the caret, or -1.
export function splitBesideSuggestions(ctx, grid, cell) {
  const { editor, author } = ctx;
  const { rows, cells } = tableParts(editor, grid);
  const doubt = (attrs) => (attrs.ins ? 2 : attrs.del ? 1 : 0);
  const column = (c) => Math.max(0, ...cells.filter((x) => x.col === c && x.colspan === 1).map((x) => doubt(x.attrs)));
  const quietest = (count, of) => {
    const all = Array.from({ length: count }, (_, k) => of(k));
    return all.indexOf(Math.min(...all));
  };
  const down = quietest(cell.rowspan, (k) => doubt(rows[cell.row + k].attrs));
  const right = quietest(cell.colspan, (k) => column(cell.col + k));
  const { attrs } = cells.find((x) => x.open === cell.open);
  const at = editor.tableSplitCellTo(cell.pos, cell.row, cell.col, down, right, author, ctx.now());
  if (at < 0) return at;
  const last = cell.row + cell.rowspan - 1;
  const made = partsAt(editor, grid.open).cells.filter((x) => x.row >= cell.row && x.row <= last && x.col >= cell.col && x.col < cell.col + cell.colspan);
  for (const op of ['ins', 'del']) {
    if (attrs[op]) for (const x of made) if (!x.attrs[op]) setPart(ctx, x, op, attrs[op]);
  }
  carryColumns(ctx, grid.open, cell.row, last);
  return at;
}

// The suggestion a change to lines from..to of a table joins: the author's
// own of the same sort that is there or right beside, as for text. `valueOf`
// has a line's.
function valueBeside(ctx, valueOf, from, to) {
  for (let k = from - 1; k <= to + 1; k++) {
    const value = valueOf(k);
    if (value) return value;
  }
  return mint(ctx);
}

const within = (cell, from, to) => cell.col >= from && cell.col + cell.colspan - 1 <= to;

// The author's own `op` on column `c`, or null.
function ownColumn(ctx, cells, op, c) {
  for (const cell of cells) {
    const value = cell.colspan === 1 && cell.col === c ? own(ctx, cell.attrs, op) : null;
    if (value) return value;
  }
  return null;
}

// Turns the header row of `grid` on or off, as setBlockFormat does the formats
// of a paragraph. Returns whether that changed anything.
export function setHeaderRow(ctx, grid, on) {
  const { editor } = ctx;
  const { table } = tableParts(editor, grid);
  const now = blockFormat('headerrow', table);
  return withUndoGroup(editor, () => {
    if (!editor.tableSetHeaderRow(grid.cells[0].pos, on, ctx.author, ctx.now())) return false;
    const tracked = ctx.suggest && !own(ctx, table.attrs, 'ins');
    const want = tracked ? nextRecord(table.attrs, 'headerrow', mint(ctx), now, on ? 'true' : null) : null;
    if (want !== null || table.attrs['was-headerrow'] != null) setPart(ctx, table, 'was-headerrow', want);
    return true;
  });
}

// A row or table command in suggest mode, as { caret, keep }: where the caret
// goes, and whether the selection stays instead because nothing moved. Null
// when there was nothing to change.
export function suggestTableChange(ctx, op, grid, pos, from, to, cross) {
  const { editor } = ctx;
  const parts = tableParts(editor, grid);
  const plain = (what, at, n = 1) => nativeTableOp(editor, what, grid.open, at, cross, ctx.author, ctx.now(), n);
  // Everything in a table the author suggested adding is part of that.
  const inOwn = own(ctx, parts.table.attrs, 'ins');
  const count = op.endsWith('Col') ? grid.width : grid.rows.length;
  if (op === 'deleteTable' || (op.startsWith('delete') && from <= 0 && to >= count - 1)) {
    if (inOwn) return { caret: takeBreakAfterTable(ctx, plain('deleteTable', 0), parseSuggestion(inOwn).id) };
    if (parseSuggestion(parts.table.attrs.del)) return null;
    setPart(ctx, parts.table, 'del', mint(ctx));
    return { caret: pos, keep: true };
  }
  if (op === 'insertRow') {
    const caret = plain(op, from);
    const at = Math.min(from, grid.rows.length);
    carryColumns(ctx, grid.open, at);
    if (!inOwn) {
      const V = valueBeside(ctx, (r) => own(ctx, parts.rows[r]?.attrs, 'ins'), at, at - 1);
      setPart(ctx, partsAt(editor, grid.open).rows[at], 'ins', V);
    }
    return { caret };
  }
  if (op === 'insertCol') {
    const caret = plain(op, from);
    if (inOwn) return { caret };
    const at = Math.min(from, grid.width);
    // A merged cell on both sides of the new column grew instead.
    const through = new Set();
    for (const c of grid.cells) {
      if (c.col < at && at < c.col + c.colspan) for (let r = c.row; r < c.row + c.rowspan; r++) through.add(r);
    }
    const fresh = partsAt(editor, grid.open).cells.filter((c) => c.col === at && !through.has(c.row));
    if (!fresh.length) unmarked(ctx, grid, 'columns');
    else {
      const V = valueBeside(ctx, (c) => ownColumn(ctx, parts.cells, 'ins', c), at, at - 1);
      for (const cell of fresh) setPart(ctx, cell, 'ins', V);
    }
    return { caret };
  }
  if (op === 'deleteRow') {
    const V = valueBeside(ctx, (r) => own(ctx, parts.rows[r]?.attrs, 'del'), from, to);
    return strikeLines(ctx, from, to, pos, {
      mine: (r) => inOwn || own(ctx, parts.rows[r].attrs, 'ins'),
      strike: (r) => !parseSuggestion(parts.rows[r].attrs.del) && setPart(ctx, parts.rows[r], 'del', V),
      remove: (r, last) => {
        // Only a row with a suggested column's cell can be the last to have one.
        const marked = parts.cells.some((c) => c.attrs.ins);
        for (; marked && last > r; last--) {
          dropOnlyThere(ctx, grid.open, last);
          plain(op, last);
        }
        if (marked) dropOnlyThere(ctx, grid.open, r);
        return plain(op, r, last - r + 1);
      },
    });
  }
  if (op !== 'deleteCol') return null;
  const V = valueBeside(ctx, (c) => ownColumn(ctx, parts.cells, 'del', c), from, to);
  const res = strikeLines(ctx, from, to, pos, {
    // Rows of the author's own say nothing about whose the column is, and a
    // merged cell that grew over it only narrows.
    mine: (c) => inOwn || (ownColumn(ctx, parts.cells, 'ins', c) && parts.cells.every((cell) => cell.colspan > 1 || cell.col !== c
      || own(ctx, cell.attrs, 'ins') || own(ctx, parts.rows[cell.row].attrs, 'ins'))),
    strike: (c) => parts.cells.filter((cell) => cell.col === c && within(cell, from, to) && !parseSuggestion(cell.attrs.del))
      .map((cell) => setPart(ctx, cell, 'del', V)).some(Boolean),
    remove: (first, last) => {
      let caret = null;
      for (let c = last; c >= first; c--) caret = plain(op, c);
      return caret;
    },
  });
  if (res) return res;
  // A column that merged cells go through all the way has no cell to strike.
  if (!parts.cells.every((cell) => !within(cell, from, to))) return null;
  unmarked(ctx, grid, 'columns');
  let caret = null;
  for (let c = to; c >= from; c--) caret = plain(op, c);
  return { caret };
}

// Takes lines from..to of a table that are `mine` out and strikes the others,
// which moves nothing and so comes first. `remove` gets lines that are next to
// each other in one call.
function strikeLines(ctx, from, to, pos, { mine, strike, remove }) {
  const out = [];
  let struck = false;
  for (let k = from; k <= to; k++) {
    if (!mine(k)) struck = strike(k) || struck;
    else if (out.at(-1)?.[1] === k - 1) out.at(-1)[1] = k;
    else out.push([k, k]);
  }
  let caret = null;
  for (const [first, last] of out.reverse()) caret = remove(first, last);
  if (caret !== null) return { caret };
  return struck ? { caret: pos, keep: true } : null;
}

// Adds rows and columns at the end of `grid` until it has `rows` and `cols`,
// suggested in suggest mode. Marking them after the last is in and not one by
// one spares a read of the whole table for each. Returns the grid as it is then.
export function growTable(ctx, grid, rows, cols) {
  const { editor, author } = ctx;
  const [height, { width, open }, [{ pos }]] = [grid.rows.length, grid, grid.cells];
  if (rows <= height && cols <= width) return grid;
  const old = tableParts(editor, grid);
  // A column takes a change in each row, so they go in while the rows are few.
  for (let c = width; c < cols; c++) editor.tableInsertColumn(pos, c - 1, true, author, ctx.now());
  if (rows > height) {
    editor.tableInsertRows(pos, height - 1, true, rows - height, author, ctx.now());
    carryColumns(ctx, open, height, rows - 1);
  }
  const now = editor.tableAt(open);
  if (ctx.suggest && !own(ctx, old.table.attrs, 'ins')) {
    const made = tableParts(editor, now);
    if (rows > height) {
      const V = valueBeside(ctx, (r) => own(ctx, old.rows[r]?.attrs, 'ins'), height, height - 1);
      for (const row of made.rows.slice(height)) setPart(ctx, row, 'ins', V);
    }
    if (cols > width) {
      const V = valueBeside(ctx, (c) => ownColumn(ctx, old.cells, 'ins', c), width, width - 1);
      for (const cell of made.cells) if (cell.col >= width) setPart(ctx, cell, 'ins', V);
    }
  }
  return now;
}

// Marks the cells of the new rows `r` to `last` as the columns they are in are
// marked.
export function carryColumns(ctx, open, r, last = r) {
  const all = partsAt(ctx.editor, open).cells;
  const ragged = raggedRows(all);
  const cells = all.filter((c) => c.colspan === 1);
  for (const op of ['ins', 'del']) {
    const value = new Map(cells.filter((c) => c.attrs[op] && !ragged.has(c.row)).map((c) => [c.col, c.attrs[op]]));
    for (const cell of cells) if (cell.row >= r && cell.row <= last && value.has(cell.col) && !cell.attrs[op]) setPart(ctx, cell, op, value.get(cell.col));
  }
}

const openOf = (editor, entry) => (blockModelOf(editor) === 'sentinel' ? entry.start - 1 : entry.start);

// The slots [top, bottom, left, right] of each part of a grid, by where it
// opens. In the mock a table, its first row and that row's first cell open at
// one place, so each sort has its own.
const slots = new WeakMap();
function slotsIn(grid) {
  let of = slots.get(grid);
  if (!of) {
    const all = [0, grid.rows.length - 1, 0, grid.width - 1];
    of = {
      table: new Map([[grid.open, all]]),
      row: new Map(grid.rows.map((row, r) => [row.open, [r, r, 0, grid.width - 1]])),
      cell: new Map(grid.cells.map((c) => [c.open, [c.row, c.row + c.rowspan - 1, c.col, c.col + c.colspan - 1]])),
    };
    slots.set(grid, of);
  }
  return of;
}

// The table a 'table', 'row' or 'cell' entry of a SuggestionIndex is of, as
// its grid.
// The entries of one table come one after the other, so `was`, the one found
// for another of them, mostly has it.
export function gridOfEntry(editor, entry, was = null) {
  const open = openOf(editor, entry);
  if (was && slotsIn(was)[entry.type].has(open)) return was;
  // Right before a table is outside it.
  const grid = editor.tableAt(entry.type === 'table' ? entry.start : open);
  return grid && slotsIn(grid)[entry.type].has(open) ? grid : null;
}

// The text of the cells that go with what `entries` strike, as [from, to]
// pairs. A cell that goes on past the struck rows stays.
export function struckCells(editor, entries) {
  const out = [];
  const tables = new Map();
  // The last line of a cell has an end of its own before the cell's.
  const past = blockModelOf(editor) === 'sentinel' ? 1 : 0;
  let grid = null;
  for (const e of entries) {
    if (!inTable.has(e.type) || !e.sugs.some((s) => s.op === 'del')) continue;
    grid = gridOfEntry(editor, e, grid);
    if (!grid) continue;
    if (!tables.has(grid.open)) tables.set(grid.open, { grid, rows: new Set(), cells: new Set() });
    const { rows, cells } = tables.get(grid.open);
    const [top, bottom, left] = slotsOf(editor, grid, e);
    if (e.type === 'cell') cells.add(`${top},${left}`);
    else for (let r = top; r <= bottom; r++) rows.add(r);
  }
  for (const { grid: g, rows, cells } of tables.values()) {
    for (const c of g.cells) {
      const goes = Array.from({ length: c.rowspan }, (_, k) => rows.has(c.row + k)).every(Boolean);
      if (goes || cells.has(`${c.row},${c.col}`)) out.push([c.pos, c.close - past]);
    }
  }
  return out;
}

const inTable = new Set(['table', 'row', 'cell']);

// The slots [top, bottom, left, right] of `grid` that such an entry takes up.
export const slotsOf = (editor, grid, entry) => slotsIn(grid)[entry.type].get(openOf(editor, entry));

// How many columns the cells `entries` make up.
export function columnsOf(editor, entries) {
  const rows = new Map();
  let grid = null;
  for (const e of entries) {
    grid = gridOfEntry(editor, e, grid);
    if (!grid) return 1;
    const [top, , left, right] = slotsOf(editor, grid, e);
    rows.set(top, (rows.get(top) ?? 0) + right - left + 1);
  }
  return Math.max(...rows.values());
}

// The rows with a cell that a repair put in at the end, for want of one in a
// column that came in as they did. Their cells after the gap are not in the
// columns they were made in, so these rows say nothing about a column. The
// core's table_delete_cells knows them too.
const raggedRows = (cells) => new Set(cells.filter((c) => c.attrs.filler).map((c) => c.row));

// Of the cells `marked`, those that make up columns. A cell that was marked
// and has been merged with one beside it since is wider than its column, and
// taking it out would take the other column too. A row that came in as one
// column did and another went can have its cells one off without a gap, so
// where rows differ about a column most of them say what it is, and new rows
// only where there are no others.
function wholeColumns(cells, marked, rows) {
  const ragged = raggedRows(cells);
  const yes = new Set(marked);
  const [old, fresh] = [new Map(), new Map()];
  for (const cell of cells) {
    if (cell.colspan > 1 || ragged.has(cell.row)) continue;
    const votes = rows[cell.row].attrs.ins ? fresh : old;
    votes.set(cell.col, (votes.get(cell.col) ?? 0) + (yes.has(cell) ? 1 : -1));
  }
  const goes = (c) => (old.get(c) ?? fresh.get(c) ?? 0) >= 0;
  return marked.filter((cell) => (ragged.has(cell.row) ? cell.colspan === 1 : columnsUnder(cell).every(goes)));
}

const columnsUnder = (cell) => Array.from({ length: cell.colspan }, (_, k) => cell.col + k);

// Before row `r` goes, takes out the suggested columns that merged cells go
// through in every other row. They would be left with nothing to see or to
// answer.
function dropOnlyThere(ctx, open, r) {
  const { cells } = partsAt(ctx.editor, open);
  const alone = cells.filter((cell) => cell.colspan === 1);
  const only = alone.filter((cell) => cell.row === r && cell.rowspan === 1 && cell.attrs.ins && !alone.some((x) => x.col === cell.col && x !== cell));
  const width = Math.max(...cells.map((cell) => cell.col + cell.colspan));
  if (!only.length || only.length === width) return;
  ctx.editor.tableDeleteCells(open, only.map((cell) => cell.open), ctx.author, ctx.now());
}

// Answers what is suggested about the rows and columns of the table that
// opens at `open` where `hit` says so (see resolveSuggestions).
export function resolveTable(ctx, open, hit, accept) {
  const { editor, author } = ctx;
  const [goes, stays] = accept ? ['del', 'ins'] : ['ins', 'del'];
  const hitOp = (part, op) => Boolean(hit(parseSuggestion(part.attrs[op])));
  const grid = editor.tableAt(open);
  if (!grid) return;
  const { rows, cells } = tableParts(editor, grid);
  // Columns first: the only cell that says something of one can be in a row
  // that goes.
  const out = wholeColumns(cells, cells.filter((cell) => hitOp(cell, goes)), rows);
  for (const cell of cells) {
    if (out.includes(cell)) continue;
    for (const op of [goes, stays]) if (hitOp(cell, op)) setPart(ctx, cell, op, null);
  }
  if (out.length) editor.tableDeleteCells(open, out.map((cell) => cell.open), author, ctx.now());
  // Without columns the table is gone too.
  if (new Set(out.flatMap(columnsUnder)).size === grid.width) return;
  if (!rows.some((row) => hitOp(row, goes) || hitOp(row, stays))) return;
  const left = partsAt(editor, open);
  const marked = new Set(left.cells.filter((cell) => cell.attrs.ins).map((cell) => cell.row));
  // Last first, so what was read of the rows before stays true.
  for (let r = rows.length - 1; r >= 0; r--) {
    if (hitOp(rows[r], goes)) {
      const last = r;
      if (marked.has(r)) dropOnlyThere(ctx, open, r);
      else while (r > 0 && !marked.has(r - 1) && hitOp(rows[r - 1], goes)) r--;
      editor.tableDeleteRows(open, r, last, author, ctx.now());
    } else if (hitOp(rows[r], stays)) setPart(ctx, left.rows[r], stays, null);
  }
}
