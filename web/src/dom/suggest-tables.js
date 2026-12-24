// What is suggested about the shape of a table, in the terms of suggest.js:
//
//   ROW attr ins=V, del=V   a row suggested for insertion, one suggested to go
//   TABLE attr ins=V, del=V the same of a whole table
//
// A new row is there at once and a struck one stays, as with text. Accepting
// and rejecting run the editor's own table commands, so merged cells a row
// went through are as they were.
import { nativeTableOp } from '../table-native.js';
import { ROW, blockModelOf } from './model.js';
import { mint, parseSuggestion, takeBreakAfterTable } from './suggest.js';

const PART_OPS = ['ins', 'del'];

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
    else if (cellAt.has(part.index)) cells[cellAt.get(part.index)] = part;
  });
  return { table: { index: grid.index, attrs: grid.attrs ?? {} }, rows, cells };
}

const setPart = (ctx, part, op, value) => ctx.editor.setBlockAttrAt(part.index, op, value, ctx.author, ctx.now());

// `op` of `attrs` when it is a suggestion of the author's own.
function own(ctx, attrs, op) {
  const s = parseSuggestion(attrs?.[op]);
  return s && s.author === ctx.suggest.author ? s.value : null;
}

// The suggestion a change to lines from..to of `parts` joins: the author's own
// of the same sort that is there or right beside, as for text.
function valueBeside(ctx, parts, op, from, to) {
  for (const part of parts.slice(Math.max(0, from - 1), to + 2)) {
    const value = own(ctx, part.attrs, op);
    if (value) return value;
  }
  return mint(ctx);
}

// A row or table command in suggest mode, as { caret, keep }: where the caret
// goes, and whether the selection stays instead because nothing moved. Null
// when there was nothing to change.
export function suggestTableChange(ctx, op, grid, pos, from, to, cross) {
  const { editor } = ctx;
  const parts = tableParts(editor, grid);
  const plain = (what, at) => nativeTableOp(editor, what, grid.open, at, cross, ctx.author, ctx.now());
  // Everything in a table the author suggested adding is part of that.
  const inOwn = own(ctx, parts.table.attrs, 'ins');
  if (op === 'insertRow') {
    const caret = plain(op, from);
    if (inOwn) return { caret };
    const at = Math.min(from, grid.rows.length);
    const V = valueBeside(ctx, parts.rows, 'ins', at, at - 1);
    setPart(ctx, tableParts(editor, editor.tableAt(grid.open)).rows[at], 'ins', V);
    return { caret };
  }
  if (op === 'deleteTable' || (op === 'deleteRow' && from <= 0 && to >= grid.rows.length - 1)) {
    if (inOwn) return { caret: takeBreakAfterTable(ctx, plain('deleteTable', 0), parseSuggestion(inOwn).id) };
    if (parseSuggestion(parts.table.attrs.del)) return null;
    setPart(ctx, parts.table, 'del', mint(ctx));
    return { caret: pos, keep: true };
  }
  if (op !== 'deleteRow') return null;
  const V = valueBeside(ctx, parts.rows, 'del', from, to);
  let caret = null;
  let changed = false;
  for (let r = to; r >= from; r--) {
    const row = parts.rows[r];
    if (inOwn || own(ctx, row.attrs, 'ins')) caret = plain(op, r);
    else if (!parseSuggestion(row.attrs.del)) changed = setPart(ctx, row, 'del', V) || changed;
  }
  if (caret !== null) return { caret };
  return changed ? { caret: pos, keep: true } : null;
}

const openOf = (editor, entry) => (blockModelOf(editor) === 'sentinel' ? entry.start - 1 : entry.start);

// The table a ROW or CELL entry of a SuggestionIndex is in, as its grid. The
// entries of one table come one after the other, so `was`, the one found for
// the last of them, mostly has it.
export function gridOfEntry(editor, entry, was = null) {
  const open = openOf(editor, entry);
  const has = (grid) => [...grid.rows, ...grid.cells].some((part) => part.open === open);
  if (was && open > was.open - 1 && open < was.close && has(was)) return was;
  const grid = editor.tableAt(open);
  return grid && has(grid) ? grid : null;
}

// Which row of `grid` a ROW entry is.
export const gridRow = (editor, grid, entry) => grid.rows.findIndex((row) => row.open === openOf(editor, entry));

// Answers what is suggested about the rows of the table that opens at `open`
// where `hit` says so (see resolveSuggestions).
export function resolveTable(ctx, open, hit, accept) {
  const { editor, author } = ctx;
  const [goes, stays] = accept ? ['del', 'ins'] : ['ins', 'del'];
  const hitOp = (part, op) => Boolean(hit(parseSuggestion(part.attrs[op])));
  const grid = editor.tableAt(open);
  if (!grid) return;
  const { rows } = tableParts(editor, grid);
  for (let r = rows.length - 1; r >= 0; r--) {
    if (hitOp(rows[r], goes)) editor.tableDeleteRow(grid.open, r, author, ctx.now());
    else if (hitOp(rows[r], stays)) setPart(ctx, rows[r], stays, null);
  }
}

export { PART_OPS };
