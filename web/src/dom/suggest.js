// Suggestion mode (track changes) for the DOM view, without any DOM.
//
// A suggestion is ordinary attributes in the document, so collaboration,
// undo, snapshots and the server carry it like any other formatting. With
// V = '<id>:<author>:<time36>':
//
//   mark attr  ins=V        text suggested for insertion
//   mark attr  del=V        text suggested for deletion, still in the document
//   block attr ins=V        a suggested new block: an image, formula or table,
//                           or a paragraph that came in ahead of what was here
//   block attr del=V        an image, formula or table suggested for removal
//   block attr split=V      the break in front of this block is a suggested Enter
//   block attr join=V       this block is suggested to merge into the one before
//
//   was-<format>=V[:old]    a suggested change of format, on text or a block,
//                           which has the new format already
//                           (see format-changes.js)
//
// A row of a table has the ins and del of a block too, and so has each cell of
// a column (see suggest-tables.js).
//
// One attribute for each, as for text, so that no suggestion takes the place
// of another one, whoever made it.
//
// In suggest mode the view's command context carries `suggest: { author,
// time }` and the commands in commands.js hand over to the functions here,
// or write through format-changes.js and suggest-tables.js. A host's own
// edits (applyUntracked) change the document directly.
// Accepting and rejecting are ordinary edits in one undo group.
import { withUndoGroup } from '../undo-group.js';
import { ModelIndex, blockModelOf, fetchRows, SOFT_BREAK, PARAGRAPH, QUOTE, CODE, TABLE, ROW, CELL, isListKind, isHeading } from './model.js';
import { suggestionValid } from '../format-attrs.js';
import { addAnchors, withoutAnchors } from '../anchors.js';
import { indentOf } from './format.js';
import { setKindAndAttrs } from '../clipboard-paste.js';
import { Pacer, NEVER, runSliced, drain } from './sliced.js';
import * as commands from './commands.js';
import { blockChanges, carryRecords, resolveFormats, resolveImage, textChanges } from './format-changes.js';
import { blockDirection } from './format-commands.js';
import { columnsOf, gridOfEntry, resolveTable, struckCells } from './suggest-tables.js';

const caretAt = (pos) => ({ anchor: pos, head: pos });
const endOf = (row) => row.start + row.len;
export const BLOCK_OPS = ['ins', 'del', 'split', 'join'];

// `<id>:<author>:<time36>` as { id, author, time, value }, or null for a
// value the core would have refused. Peers' values are untrusted.
export function parseSuggestion(value) {
  if (typeof value !== 'string' || !suggestionValid(value)) return null;
  const [id, author, time] = value.split(':');
  return { id, author: Number(author), time: parseInt(time, 36), value };
}

// What a block's attributes suggest about it, as [{ op, id, author, time,
// value }].
export function blockSuggestions(attrs) {
  const out = [];
  for (const op of BLOCK_OPS) {
    const s = parseSuggestion(attrs?.[op]);
    if (s) out.push({ ...s, op });
  }
  return out;
}

export function newSuggestionId() {
  return `s${Math.random().toString(36).slice(2, 10)}`;
}

// What the view puts in a command context in suggest mode.
export function suggestContext(author, time) {
  return { author: Number(author) >>> 0, time };
}

const plainCtx = (ctx) => ({ ...ctx, suggest: null });

export function mint(ctx) {
  const { author, time, newId = newSuggestionId } = ctx.suggest;
  return `${newId()}:${author}:${Math.max(0, Math.floor(time)).toString(36)}`;
}

// `ctx` for a command that changes several places at once, all of which
// make one suggestion.
export function oneSuggestion(ctx) {
  if (!ctx.suggest) return ctx;
  const id = (ctx.suggest.newId ?? newSuggestionId)();
  return { ...ctx, suggest: { ...ctx.suggest, newId: () => id } };
}

function attrsAtOff(leaf, off) {
  if (!leaf || leaf.atom || off < 0 || off >= leaf.len) return null;
  let end = 0;
  for (const sp of leaf.spans) {
    end += sp[0];
    if (off < end) return sp[3] ?? null;
  }
  return null;
}

// The leaf right before or after `row` among its siblings, or null: a join
// only ever happens between two of those.
function siblingBefore(index, row) {
  const r = row.idx > 0 ? index.rowAt(row.idx - 1) : null;
  return r && r.leaf && r.depth === row.depth ? r : null;
}

function siblingAfter(index, row) {
  const r = index.rowAt(row.idx + 1);
  return r && r.leaf && r.depth === row.depth ? r : null;
}

// Whether `row` can merge into `prev`, the leaf before it. Text joined to
// an image or formula would turn it back into its source text, so one of
// the two has to be empty then.
const canJoin = (prev, row) => Boolean(prev) && (!prev.atom || row.len === 0) && (!row.atom || prev.len === 0);

// The suggestion a change to [from, to) joins: one of this author's that
// touches the range, so a sentence typed with a pause, or a word struck and
// then retyped, stays one suggestion. Otherwise a new one.
function valueNear(ctx, from, to, order = ['ins', 'del']) {
  const { index } = ctx;
  const me = ctx.suggest.author;
  const own = (p) => (p && p.author === me ? p.value : null);
  const ownOf = (attrs) => blockSuggestions(attrs).map(own).find(Boolean) ?? null;
  const a = index.leafAt(from);
  const b = to === from ? a : index.leafAt(to);
  const left = a && from > a.start ? attrsAtOff(a, from - a.start - 1) : null;
  const right = b && to < endOf(b) ? attrsAtOff(b, to - b.start) : null;
  for (const key of order) {
    for (const side of [left, right]) {
      const v = own(parseSuggestion(side?.[key]));
      if (v) return v;
    }
  }
  if (a && !a.loose && from === a.start) {
    const v = ownOf(a.attrs);
    if (v) return v;
  }
  if (b && !b.loose && to === endOf(b)) {
    const next = siblingAfter(index, b);
    const v = next && ownOf(next.attrs);
    if (v) return v;
  }
  // Inside a table, row or column this author suggested adding, where
  // everything is part of that suggestion.
  if (a && a.depth > 0 && typeof index.editor.tableAt === 'function') {
    const { cell, row } = cellAndRowOf(index, a);
    const v = own(parseSuggestion(cell?.ins)) ?? own(parseSuggestion(row?.ins)) ?? ownOf(index.editor.tableAt(from)?.attrs);
    if (v) return v;
  }
  return mint(ctx);
}

// The attributes of the table cell and row `leaf` is in, as { cell, row }.
function cellAndRowOf(index, leaf) {
  let { depth } = leaf;
  let cell = null;
  for (let hi = leaf.idx; hi > 0 && depth > 0;) {
    const lo = Math.max(0, hi - 64);
    const blocks = index.editor.blocks(lo, hi);
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i].depth >= depth) continue;
      if (blocks[i].kind === ROW) return { cell, row: blocks[i].attrs };
      if (blocks[i].kind === CELL) cell = blocks[i].attrs;
      ({ depth } = blocks[i]);
    }
    hi = lo;
  }
  return { cell, row: null };
}

function setBlockSug(ctx, pos, op, value) {
  ctx.editor.setBlockAttr(pos, pos, op, value, ctx.author, ctx.now());
}

// Leaves the block at `pos` with the suggestions in `want` and no others.
export function setBlockSugs(ctx, pos, want) {
  const have = ctx.index.leafAt(pos).attrs;
  for (const op of BLOCK_OPS) {
    if ((have[op] ?? null) !== (want[op] ?? null)) setBlockSug(ctx, pos, op, want[op] ?? null);
  }
}

const sugsOf = (attrs, ops = BLOCK_OPS) => Object.fromEntries(ops.map((op) => [op, attrs[op] ?? null]));

// Whether the container of `row` holds another block.
function hasSibling(index, row) {
  const [prev, next] = [row.idx > 0 ? index.rowAt(row.idx - 1) : null, index.rowAt(row.idx + 1)];
  return Boolean((prev && prev.depth >= row.depth) || (next && next.depth >= row.depth));
}

// Takes the whole block `row` out, leaving its neighbours as they are, and
// returns how many units went. A block with nothing beside it (the only one
// in a cell) is emptied instead.
function removeBlock(ctx, row) {
  const { editor, index } = ctx;
  const { replace, dropUpTo, applyEdits } = commands.internals;
  const before = editor.len();
  const next = siblingAfter(index, row);
  const prev = next ? null : siblingBefore(index, row);
  if (next) applyEdits(ctx, [dropUpTo(index, row, next)]);
  else if (prev) replace(ctx, endOf(prev), endOf(row), '');
  // Only tables beside it. A line of the mock's cannot go from there.
  else if (index.model !== 'newline' && hasSibling(index, row)) replace(ctx, row.start - 1, endOf(row) + 1, '');
  else {
    if (row.len) replace(ctx, row.start, endOf(row), '');
    setBlockSugs(ctx, row.start, {});
  }
  return before - editor.len();
}

// Takes out a block that a suggestion added, or one it would remove. The
// break in front of it may be an Enter that is still suggested: unless that
// is `settled`, the line the Enter made has the mark then, or a line is left
// for it. An image pasted on the line an Enter of the same author's made is on
// that line, which goes along. Returns the units removed.
function takeOut(ctx, row, settled = false) {
  const { split, ins } = row.attrs;
  const pasted = row.atom && parseSuggestion(split) && parseSuggestion(split).author === parseSuggestion(ins)?.author;
  if (split == null || settled || pasted) return removeBlock(ctx, row);
  const above = siblingBefore(ctx.index, row);
  const { id } = parseSuggestion(split) ?? {};
  const made = above && !above.atom && above.attrs.ins == null
    && (!above.len || above.spans.every((sp) => parseSuggestion(sp[3]?.ins)?.id === id));
  if (row.atom && made) {
    setBlockSug(ctx, above.start, 'ins', split);
    return removeBlock(ctx, row);
  }
  if (row.len) commands.internals.replace(ctx, row.start, endOf(row), '');
  setBlockSugs(ctx, row.start, { split });
  return row.len;
}

// The caret after a table that was suggestion `id` went, which `pos` is. The
// line that was made below the table goes with it unless it is in use.
export function takeBreakAfterTable(ctx, pos, id) {
  const { index } = ctx;
  const row = index.leafAt(pos);
  if (!row || row.loose || row.len || parseSuggestion(row.attrs.split)?.id !== id || !hasSibling(index, row)) return pos;
  const prev = siblingBefore(index, row);
  removeBlock(ctx, row);
  return prev ? endOf(prev) : index.leafAt(Math.min(row.start, ctx.editor.len())).start;
}

// Merges `row` into `prev` by deleting exactly the boundary between the two,
// so two people resolving the same suggestion make one join. The upper block
// keeps its kind and attributes, unless it is a blank line above an image:
// what an image was before someone resized it is on its own block.
function mergeUp(ctx, prev, row) {
  const { replace, applyEdits, dropUpTo } = commands.internals;
  if (row.atom && !prev.len) applyEdits(ctx, [dropUpTo(ctx.index, prev, row)]);
  else replace(ctx, endOf(prev), row.start, '');
  if (row.len) {
    setBlockSugs(ctx, prev.start, joinedSugs(prev, row));
    addAnchors(ctx, prev.start, row.attrs);
  }
  return row.start - endOf(prev);
}

// What is suggested about the block that `upper` and `lower` become when the
// break between them goes. What is suggested about an image stays with the
// image. A new block brings one break with it: when one of two such breaks
// goes, the other stays a suggestion.
export function joinedSugs(upper, lower) {
  const { ins, del, split, join } = sugsOf(upper.attrs);
  const below = sugsOf(lower.attrs);
  return {
    ins: ins && below.ins ? ins : upper.len ? null : below.ins,
    del: upper.len ? del : below.del,
    split: split ?? (below.split && !below.ins ? ins : null),
    join,
  };
}

// A line went in at the start of `was`, whose content is now at `second`: the
// new break is suggestion V, the one above both is the one `was` had. Above a
// new block of the same author's the line is another such block.
function brokeBefore(ctx, was, second, V) {
  const { ins, del, split, join } = sugsOf(was.attrs);
  const own = parseSuggestion(ins)?.author === ctx.suggest.author;
  setBlockSugs(ctx, was.start, { ins, split, join });
  setBlockSugs(ctx, second, { ins, del, split: own ? null : V });
}

// Joins `row` to the block before it for real when this author suggested the
// break between them: with an Enter, or as the end of a new paragraph.
// Returns the units removed, or 0.
function takeBreakBack(ctx, row) {
  const { index } = ctx;
  const mine = (value) => parseSuggestion(value)?.author === ctx.suggest.author;
  const prev = siblingBefore(index, row);
  if (!prev) return 0;
  // An image is the suggestion itself, and the line it would go to is not.
  const loose = row.atom && row.attrs.ins && !prev.attrs.ins;
  const ours = mine(row.attrs.split) || (mine(prev.attrs.ins) && mine(row.attrs.ins));
  if (ours && !loose && canJoin(prev, row)) return mergeUp(ctx, prev, row);
  if (prev.len || !mine(prev.attrs.ins)) return 0;
  const gone = removeBlock(ctx, prev);
  const { join } = row.attrs;
  if (join == null && prev.attrs.join != null) setBlockSug(ctx, row.start - gone, 'join', prev.attrs.join);
  return gone;
}

// --- the delete rule

// Strikes [s, e) of text leaf `row`: text already struck is left, this
// author's own suggested text really goes, the rest gets del=V. Returns the
// units removed.
function strikeText(ctx, row, s, e, V, out) {
  const { editor, author } = ctx;
  const me = ctx.suggest.author;
  const acts = [];
  let off = row.start;
  for (const [len, , , attrs] of row.spans) {
    const a = Math.max(off, s);
    const b = Math.min(off + len, e, endOf(row));
    off += len;
    if (b <= a) continue;
    const ins = parseSuggestion(attrs?.ins);
    // Struck text is as good as gone already, whoever suggested adding it.
    const kind = attrs?.del ? 'skip' : ins && ins.author === me ? 'cut' : 'mark';
    const last = acts[acts.length - 1];
    if (last && last.kind === kind && last.to === a) last.to = b;
    else acts.push({ from: a, to: b, kind });
  }
  let removed = 0;
  for (let i = acts.length - 1; i >= 0; i--) {
    const { from, to, kind } = acts[i];
    if (kind === 'skip') continue;
    out.changed = true;
    if (kind === 'cut') {
      commands.internals.replace(ctx, from, to, '');
      removed += to - from;
    } else {
      editor.setMarkAttr(from, to, 'del', V, author, ctx.now());
    }
  }
  return removed;
}

// Strikes the content [from, to) of a table cell as part of the suggestion V,
// whoever made it: all of it stays, and with `joins` the block break in front
// of it goes as well.
export function strikeContent(ctx, from, to, V, joins) {
  strike({ ...ctx, suggest: { author: NaN } }, from, to, V);
  if (joins) joinToAbove(ctx, from, V);
}

// Suggests that the block at `pos` joins the one before it, unless something
// says so already.
export function joinToAbove(ctx, pos, V) {
  const row = ctx.index.leafAt(pos);
  if (row && !row.atom && !parseSuggestion(row.attrs.join)) setBlockSug(ctx, row.start, 'join', V);
}

// What [from, to) covers, as the things the delete rule acts on, last first:
// text of a leaf (with `join` when the block boundary before it is inside
// the range and the leaf before it is text too), a whole image or formula,
// a whole table. A table goes whole only between two blocks of the range
// that are its siblings; otherwise its cells are emptied and it stays, as
// when the range is deleted in edit mode.
function coverage(index, from, to) {
  const a = index.leafAt(from);
  const b = index.leafAt(to);
  if (!a || !b) return [];
  const rows = index.rowsBetween(a.idx, b.idx + 1).filter((r) => !r.loose);
  const groups = [];
  const open = new Map();
  rows.forEach((r, i) => {
    for (const d of [...open.keys()]) if (d > r.depth) open.delete(d);
    if (!r.leaf && r.kind !== TABLE) return;
    let g = open.get(r.depth);
    if (!g) {
      g = [];
      open.set(r.depth, g);
      groups.push(g);
    }
    if (r.leaf) {
      g.push({ row: r });
      return;
    }
    let end = i + 1;
    while (end < rows.length && rows[end].depth > r.depth) end++;
    g.push({ row: r, inner: rows.slice(i + 1, end) });
  });
  const acts = [];
  const skip = new Set();
  for (const g of groups) {
    if (skip.has(g[0].row)) continue;
    const firstLeaf = g.findIndex((x) => x.row.leaf);
    let lastLeaf = g.length - 1;
    while (lastLeaf >= 0 && !g[lastLeaf].row.leaf) lastLeaf--;
    let anchor = false;
    g.forEach(({ row, inner }, k) => {
      if (!row.leaf) {
        if (firstLeaf !== -1 && firstLeaf < k && k < lastLeaf) {
          acts.push({ row, type: 'table' });
          for (const r of inner) skip.add(r);
        } else anchor = false;
        return;
      }
      const s = Math.max(from, row.start);
      const e = Math.min(to, endOf(row));
      if (row.atom) {
        if (e > s && s <= row.start && e >= endOf(row)) acts.push({ row, type: 'atom' });
        else anchor = false;
        return;
      }
      acts.push({ row, type: 'text', s, e, join: anchor });
      anchor = true;
    });
  }
  return acts.sort((x, y) => y.row.idx - x.row.idx);
}

// Marks [from, to) as suggested for deletion under V. Returns whether the
// document changed and how many units really went (this author's own
// suggested text and blocks), all of them inside the range.
function strike(ctx, from, to, V) {
  const { editor, index, author } = ctx;
  const me = ctx.suggest.author;
  const out = { changed: false, removed: 0 };
  const joins = [];
  for (const act of coverage(index, from, to)) {
    const { row } = act;
    if (act.type === 'text') {
      if (act.e > act.s) out.removed += strikeText(ctx, row, act.s, act.e, V, out);
      if (act.join) joins.push({ pos: row.start, at: out.removed });
      continue;
    }
    if (parseSuggestion(row.attrs.del)) continue;
    out.changed = true;
    if (parseSuggestion(row.attrs.ins)?.author === me) {
      // A block this author suggested adding is simply taken back.
      if (act.type === 'atom') out.removed += takeOut(ctx, row);
      else {
        const inside = index.nextLeaf(row);
        const before = editor.len();
        if (inside) editor.tableDelete(inside.start, author, ctx.now());
        out.removed += before - editor.len();
      }
    } else if (act.type === 'atom') setBlockSug(ctx, row.start, 'del', V);
    else editor.setBlockAttrAt(row.idx, 'del', V, author, ctx.now());
  }
  // The joins come second: a block this author split off really joins, and
  // only once the tables and images between the two blocks are dealt with.
  const total = out.removed;
  for (const j of joins) {
    const pos = j.pos - (total - j.at);
    const row = index.leafAt(pos);
    if (!row || row.start !== pos) continue;
    const back = takeBreakBack(ctx, row);
    out.removed += back;
    if (back) out.changed = true;
    else if (!parseSuggestion(row.attrs.join)) {
      setBlockSug(ctx, pos, 'join', V);
      out.changed = true;
    }
  }
  return out;
}

export function suggestDeleteRange(ctx, from, to, forward = false) {
  const { index, editor } = ctx;
  if (from > to) [from, to] = [to, from];
  [from, to] = commands.internals.expandAtoms(index, from, to);
  if (from === to) return null;
  return withUndoGroup(editor, () => {
    const res = strike(ctx, from, to, valueNear(ctx, from, to, ['del', 'ins']));
    // Struck text stays, so the caret steps over it: a second Backspace
    // goes on to the left of it, a second Delete to the right.
    const caret = forward ? to - res.removed : from;
    return res.changed ? caretAt(caret) : { ...caretAt(caret), selectOnly: true };
  });
}

// Suggests merging `leaf` into the block before it and puts the caret at
// `caret`. A block this author split off is joined back for real, which
// takes the suggested Enter back.
function suggestJoin(ctx, leaf, caret) {
  const { index, editor } = ctx;
  const own = (value) => parseSuggestion(value)?.author === ctx.suggest.author;
  if (parseSuggestion(leaf.attrs.join)) return { ...caretAt(caret), selectOnly: true };
  return withUndoGroup(editor, () => {
    const back = takeBreakBack(ctx, leaf);
    if (back) return caretAt(Math.min(caret, leaf.start - back));
    if (own(leaf.attrs.ins) && leaf.len === 0 && hasSibling(index, leaf)) {
      takeOut(ctx, leaf);
      return caretAt(Math.min(caret, leaf.start));
    }
    const alone = leaf.len === 0 && hasSibling(index, leaf);
    if (own(leaf.attrs.split) && alone) {
      removeBlock(ctx, leaf);
      return caretAt(Math.min(caret, leaf.start));
    }
    if (!alone && !canJoin(siblingBefore(index, leaf), leaf)) return { ...caretAt(caret), selectOnly: true };
    setBlockSug(ctx, leaf.start, 'join', valueNear(ctx, leaf.start, leaf.start, ['del', 'ins']));
    return caretAt(caret);
  });
}

export function suggestDeleteBackward(ctx, pos, hint = null) {
  const { index } = ctx;
  const leaf = index.leafAt(pos);
  if (!leaf) return null;
  pos = Math.min(Math.max(pos, leaf.start), endOf(leaf));
  if (pos > leaf.start) {
    if (leaf.atom) return suggestDeleteRange(ctx, leaf.start, endOf(leaf));
    const a = commands.backspaceFrom(leaf, pos, hint);
    return suggestDeleteRange(ctx, a, pos);
  }
  if (leaf.loose) return null;
  const prev = index.prevLeaf(leaf);
  const cell = index.cellOf(leaf);
  const sameContainer = prev && index.cellOf(prev) === cell;
  // Outdenting and lifting out of a list, quote or code are changes of
  // format.
  const joins = sameContainer && (prev.kind === leaf.kind || (leaf.kind === CODE && prev.len === 0));
  if (indentOf(leaf.attrs) || isListKind(leaf.kind) || ((leaf.kind === QUOTE || leaf.kind === CODE) && !joins)) {
    return commands.deleteBackward({ ...plainCtx(ctx), tracked: ctx }, pos, hint);
  }
  if (!prev) return null;
  if (!sameContainer) {
    // The empty paragraph after a table is suggested away, as edit mode
    // deletes it, when something follows that can take a caret.
    const next = cell === -1 && leaf.len === 0 ? index.nextLeaf(leaf) : null;
    if (next && index.cellOf(next) === -1) return suggestJoin(ctx, leaf, endOf(prev));
    return cell === -1 ? { ...caretAt(endOf(prev)), selectOnly: true } : null;
  }
  if (prev.atom && leaf.len > 0) return { anchor: endOf(prev), head: prev.start, selectOnly: true };
  return suggestJoin(ctx, leaf, endOf(prev));
}

export function suggestDeleteForward(ctx, pos, hint = null) {
  const { index } = ctx;
  const leaf = index.leafAt(pos);
  if (!leaf) return null;
  pos = Math.min(Math.max(pos, leaf.start), endOf(leaf));
  if (pos < endOf(leaf)) {
    if (leaf.atom) return suggestDeleteRange(ctx, leaf.start, endOf(leaf), true);
    const b = hint && hint[0] === pos && hint[1] > pos
      ? Math.min(hint[1], endOf(leaf))
      : leaf.start + commands.nextGrapheme(leaf.text, pos - leaf.start);
    return suggestDeleteRange(ctx, pos, b, true);
  }
  if (leaf.loose) return null;
  const next = index.nextLeaf(leaf);
  if (!next) return null;
  const cell = index.cellOf(leaf);
  if (index.cellOf(next) !== cell) {
    if (cell !== -1 || leaf.len > 0) return null;
    const prev = index.prevLeaf(leaf);
    if (!prev || index.cellOf(prev) !== -1) return null;
    // The empty line before a table, with a line above to take its place.
    return suggestJoin(ctx, leaf, next.start);
  }
  if (next.atom) {
    if (leaf.len > 0) return { anchor: next.start, head: endOf(next), selectOnly: true };
    return suggestJoin(ctx, leaf, next.start);
  }
  return suggestJoin(ctx, next, next.start);
}

// --- the insert rule

// Puts `text` in at `at` as suggested text under V and returns the caret
// after it. Its valued marks are what typing there would get, never a
// suggested deletion, and always this suggestion.
function typeAt(ctx, at, text, marks, attrs, V) {
  const { editor, index } = ctx;
  const { replace } = commands.internals;
  const leaf = index.leafAt(at);
  const given = (pos) => {
    const { del, ...rest } = attrs ?? editor.markAttrsAt(pos);
    return { ...rest, ins: V };
  };
  // Text typed beside an image or formula goes into a paragraph of its own
  // on that side, which is a suggested new paragraph too.
  if (leaf?.atom) {
    const after = at >= endOf(leaf);
    const edge = after ? endOf(leaf) : leaf.start;
    const second = replace(ctx, edge, edge, '\n', 0);
    carryRecords(ctx, leaf, index.leafAt(second));
    if (after) setBlockSug(ctx, second, 'split', V);
    else brokeBefore(ctx, leaf, second, V);
    return replace(ctx, after ? second : leaf.start, after ? second : leaf.start, text, marks, given(after ? second : leaf.start));
  }
  const count = editor.blockCount();
  const head = replace(ctx, at, at, text, marks, given(at));
  // A caller's '\n' made blocks, which are suggested like the text.
  if (leaf && editor.blockCount() > count) markInserted(ctx, leaf, editor.blockCount() - count, at, head, V);
  return head;
}

// Where text typed over [from, to) goes: behind the text it strikes, and not
// into a line of its own beside an image the range ends at. Edit mode has it
// in the first block then.
function typedOverAt(index, from, to) {
  const [first, last] = [index.leafAt(from), index.leafAt(to)];
  if (!last?.atom || first === last) return to;
  let r = null;
  for (let up = siblingBefore(index, last); up && up.idx >= first.idx; up = siblingBefore(index, up)) if (!up.atom) r = up;
  return r ? endOf(r) : to;
}

// Strikes [from, to) for text that is to replace it. Returns where that goes:
// behind the struck text.
function strikeForText(ctx, from, to, V) {
  const { index } = ctx;
  const picked = index.leafAt(from);
  if (picked?.atom && from === picked.start && to === endOf(picked) && !picked.attrs.del
    && parseSuggestion(picked.attrs.ins)?.author === ctx.suggest.author) {
    // The line of the author's own image is a new one still.
    commands.internals.replace(ctx, from, to, '');
    return from;
  }
  const end = typedOverAt(index, from, to);
  if (end < to) strike(ctx, end, to, V);
  return end - strike(ctx, from, end, V).removed;
}

// The same for text the browser is about to compose, with the caret there.
export function suggestMakeWay(ctx, from, to) {
  const { index, editor } = ctx;
  const { expandAtoms, replacedFormat, nextFormat } = commands.internals;
  if (from > to) [from, to] = [to, from];
  [from, to] = expandAtoms(index, from, to);
  const format = nextFormat(ctx, replacedFormat(index, from, to));
  return withUndoGroup(editor, () => ({ ...caretAt(strikeForText(ctx, from, to, valueNear(ctx, from, to))), format }));
}

export function suggestInsertText(ctx, from, to, text, marks = -1, attrs = undefined) {
  if (!text) return suggestDeleteRange(ctx, from, to);
  const { index, editor } = ctx;
  if (from > to) [from, to] = [to, from];
  [from, to] = commands.internals.expandAtoms(index, from, to);
  const run = () => {
    let at = from;
    const V = valueNear(ctx, from, to);
    if (from < to) {
      // The new text looks like the start of what it replaces.
      const replaced = commands.internals.replacedFormat(index, from, to);
      if (replaced && marks === -1) marks = replaced.marks;
      if (replaced && attrs === undefined) attrs = replaced.attrs;
      at = strikeForText(ctx, from, to, V);
    }
    const head = typeAt(ctx, at, text, marks, attrs, V);
    // As in insertText: the core drops a link at its end.
    const format = attrs?.link ? { marks: marks === -1 ? null : marks, attrs } : undefined;
    return { ...caretAt(head), format };
  };
  // Plain typing is one core edit and no undo group, so the core joins the
  // letters of a word into one undo step as it does in edit mode.
  const typing = from === to && !text.includes('\n') && !index.leafAt(from)?.atom;
  if (typing) return run();
  const typed = withUndoGroup(editor, run);
  commands.internals.typingGoesOn(ctx, typed.head, text);
  return typed;
}

export function suggestSoftBreak(ctx, from, to) {
  if (from > to) [from, to] = [to, from];
  const { index } = ctx;
  const { replacedFormat, caretFormat, nextFormat } = commands.internals;
  const leaf = index.leafAt(from);
  if (leaf?.atom && to <= endOf(leaf)) return suggestSplitBlock(ctx, from, to);
  const base = from < to ? replacedFormat(index, from, to) : leaf && caretFormat(leaf, from);
  return { ...suggestInsertText(ctx, from, to, SOFT_BREAK), format: nextFormat(ctx, base, true) };
}

// Enter: the split is real, and the block it makes carries the suggestion.
// What Enter does instead of splitting (an empty list item becomes a
// paragraph, a nested one moves out) is a suggested change of format.
export function suggestSplitBlock(ctx, from, to) {
  const { editor, index } = ctx;
  if (from > to) [from, to] = [to, from];
  [from, to] = commands.internals.expandAtoms(index, from, to);
  return withUndoGroup(editor, () => {
    let pos = from;
    const picked = index.leafAt(from);
    const V = valueNear(ctx, from, to, from < to ? ['del', 'ins'] : ['ins', 'del']);
    // Over several blocks the new one is what edit mode would split it off.
    const below = from < to ? index.leafAt(to) : null;
    const over = picked && below && picked.idx !== below.idx && !picked.atom && !below.atom && index.cellOf(picked) === index.cellOf(below);
    const like = over && (commands.internals.keepsLower(picked, below, from, to) ? below : picked);
    const atEnd = to === (below && endOf(below));
    let struck = false;
    if (from < to && picked?.atom && from === picked.start && to === endOf(picked)) pos = to;
    else if (from < to) {
      const res = strike(ctx, from, to, V);
      struck = res.changed;
      pos = to - res.removed;
    }
    const leaf = index.leafAt(pos);
    if (!leaf) return null;
    // A mock table cell is one line, so Enter is a line break there.
    if (index.model === 'newline' && index.cellOf(leaf) !== -1 && !leaf.atom) {
      return caretAt(typeAt(ctx, pos, SOFT_BREAK, -1, undefined, V));
    }
    const count = editor.blockCount();
    // An empty line is not left alone here: what is above it was struck.
    const res = over && !leaf.len
      ? caretAt(commands.internals.replace(ctx, pos, pos, '\n', 0))
      : commands.splitBlock({ ...plainCtx(ctx), tracked: ctx }, pos, pos);
    if (!res) return struck ? caretAt(pos) : null;
    if (editor.blockCount() > count) {
      const made = index.leafAt(res.head);
      if (made && !made.loose && res.head === made.start) {
        if (over) setKindAndAttrs(ctx, made.start, atEnd && isHeading(like.kind) ? PARAGRAPH : like.kind, withoutAnchors(like.attrs));
        if (leaf.len && pos <= leaf.start && made.idx === leaf.idx + 1) brokeBefore(ctx, leaf, made.start, V);
        else setBlockSug(ctx, made.start, 'split', V);
      }
    }
    return struck ? { ...res, selectOnly: false } : res;
  });
}

// --- paste and other inserts of whole content

// Marks what a plain insert put in around `host`, the leaf the caret was in
// at `at` before it: `added` blocks are new, and so is the text up to `head`.
// Rejected, all of it goes and `host` is as it was, so a plain insert that
// gave the line it landed on another kind has that line put back.
//
// New blocks behind the host's text are suggested Enters. Those ahead of it
// are suggested blocks, each with the break at its end: the host's own break
// is not new, only further down. Unless that is a suggested one itself: then
// the first of the new blocks has it, and each break has one mark.
function markInserted(ctx, host, added, at, head, V) {
  const { editor, index, author } = ctx;
  const me = ctx.suggest.author;
  const rows = [];
  for (const r of index.rowsBetween(host.idx, host.idx + added + 1)) {
    if (!r.loose && r.depth === host.depth && (r.leaf || r.kind === TABLE)) rows.push(r);
  }
  const last = rows[rows.length - 1];
  const own = ['ins', 'split'].some((op) => parseSuggestion(host.attrs[op])?.author === me);
  let keep = at > host.start ? rows[0] : last;
  let spare = false;
  if (!host.len) {
    // A line this author suggested can become anything: it goes as it came.
    if (rows[0].leaf && (own || sameShape(rows[0], host))) [keep] = rows;
    else if (!own && (last === rows[0] || !last.leaf || last.len)) spare = true;
  }
  const mark = (r, from) => {
    const to = Math.min(head, endOf(r));
    if (r.leaf && !r.atom && to > from) editor.setMarkAttr(from, to, 'ins', V, author, ctx.now());
  };
  for (const r of rows) mark(r, r === rows[0] && at > host.start ? at : r.start);
  if (spare) {
    // The line was empty and what went in took it over. It stays, suggested
    // to go, below that.
    const pos = commands.internals.replace(ctx, endOf(last), endOf(last), '\n', 0);
    keep = index.leafAt(pos);
  }
  const { split, join, ...content } = sugsOf(host.attrs);
  const ahead = keep === last && keep !== rows[0] && rows[0].leaf;
  const taken = ahead && own && split;
  let behind = taken;
  for (const r of rows) {
    if (r === keep) behind = true;
    else if (!r.leaf) editor.setBlockAttrAt(r.idx, 'ins', V, author, ctx.now());
    else {
      const first = ahead && r === rows[0];
      setBlockSugs(ctx, r.start, {
        ins: r.atom || !behind ? V : null,
        split: first && taken ? split : behind && !r.atom ? V : null,
        // Struck, a break stays with what is above it.
        join: first ? join : null,
      });
    }
  }
  if (keep === rows[0]) {
    // The empty line became an image. One that was here before is no part of
    // what came in behind it.
    if (keep.atom && !host.atom) setBlockSug(ctx, keep.start, 'ins', V);
    return;
  }
  if (host.len || !own) setKindAndAttrs(ctx, keep.start, host.atom ? PARAGRAPH : host.kind, host.attrs);
  // An image that took over a line of this author's is as new as the rest.
  const ins = keep.atom && !host.atom ? content.ins ?? V : content.ins;
  setBlockSugs(ctx, keep.start, { ...content, ins, split: taken ? V : split, join: spare ? V : ahead ? null : join });
}

// Whether `row` is still the kind of line `host` was.
function sameShape(row, host) {
  if (!row.leaf || row.atom || row.kind !== host.kind) return false;
  const shape = ({ attrs }) => JSON.stringify(Object.entries(attrs).filter(([key]) => !BLOCK_OPS.includes(key)).sort());
  return shape(row) === shape(host);
}

// Runs `paste(ctx, at)`, a plain paste at a caret that returns the caret
// after it, as a suggestion: what the selection held is struck, and what
// went in is marked.
export function suggestPaste(ctx, from, to, paste) {
  const { editor, index } = ctx;
  if (from > to) [from, to] = [to, from];
  return withUndoGroup(editor, () => {
    [from, to] = commands.internals.expandAtoms(index, from, to);
    const V = valueNear(ctx, from, to);
    let at = from;
    let struck = false;
    if (from < to) {
      const res = strike(ctx, from, to, V);
      struck = res.changed;
      at = to - res.removed;
    }
    const host = index.leafAt(at);
    if (!host) return null;
    const count = editor.blockCount();
    const res = paste(plainCtx(ctx), at);
    if (!res) return struck ? caretAt(at) : null;
    markInserted(ctx, host, editor.blockCount() - count, at, res.head, V);
    return res;
  });
}

export function suggestPasteBlocks(ctx, from, to, blocks) {
  if (!blocks.length) return null;
  return suggestPaste(ctx, from, to, (plain, at) => commands.pasteBlocks(plain, at, at, blocks));
}

export function suggestInsertTable(ctx, pos, rows, cols) {
  const { editor, index, author } = ctx;
  return withUndoGroup(editor, () => {
    // As insertTableAt: a line of its own goes in after the table unless
    // the caret is already on an empty one.
    let leaf = index.leafAt(pos);
    while (leaf && leaf.depth > 0) {
      const next = index.nextLeaf(leaf);
      if (!next) break;
      leaf = next;
    }
    const lineMade = !(leaf.depth === 0 && leaf.len === 0 && leaf.kind === PARAGRAPH && !leaf.atom);
    const V = valueNear(ctx, pos, pos);
    const res = commands.insertTableAt(plainCtx(ctx), pos, rows, cols);
    const grid = res && editor.tableAt(res.head);
    if (!grid) return res;
    editor.setBlockAttrAt(grid.index, 'ins', V, author, ctx.now());
    const last = index.leafAt(grid.cells[grid.cells.length - 1].pos);
    const after = lineMade && last ? index.nextLeaf(lastLeafOfCell(index, last)) : null;
    if (after && after.depth === 0 && after.len === 0) setBlockSug(ctx, after.start, 'split', V);
    return res;
  });
}

// The last leaf of the cell `leaf` is the first leaf of.
function lastLeafOfCell(index, leaf) {
  const cell = index.cellOf(leaf);
  for (let next = index.nextLeaf(leaf); next && index.cellOf(next) === cell && cell !== -1; next = index.nextLeaf(next)) leaf = next;
  return leaf;
}

// The table menu's paragraph above or below a table is a suggested new
// paragraph, since that is what the user sees appear.
export function suggestParagraphBeside(ctx, grid, below) {
  const { editor, index } = ctx;
  return withUndoGroup(editor, () => {
    const V = mint(ctx);
    const res = commands.insertParagraphBeside(plainCtx(ctx), grid, below);
    const made = res && index.leafAt(res.head);
    if (made && res.head === made.start && made.len === 0) setBlockSug(ctx, made.start, 'split', V);
    return res;
  });
}

// --- accepting and rejecting

// Clears or cuts the suggested runs of text leaf `row` that `hit` names.
// Returns the units removed.
function resolveText(ctx, row, hit, accept) {
  const { editor, author } = ctx;
  if (row.atom || !row.len) return 0;
  const acts = [];
  let off = row.start;
  for (const [len, , , attrs] of row.spans) {
    const a = off;
    const b = Math.min(off + len, endOf(row));
    off += len;
    if (b <= a) continue;
    const ins = hit(parseSuggestion(attrs?.ins));
    const del = hit(parseSuggestion(attrs?.del));
    // Text both added and struck goes either way: kept, it would be text
    // one of the two suggestions said should not be there.
    const kind = (accept ? del : ins) ? 'cut' : ins ? 'ins' : del ? 'del' : null;
    const last = acts[acts.length - 1];
    if (last && last.kind === kind && last.to === a) last.to = b;
    else acts.push({ from: a, to: b, kind });
  }
  let removed = 0;
  for (let i = acts.length - 1; i >= 0; i--) {
    const { from, to, kind } = acts[i];
    if (kind === 'cut') {
      commands.internals.replace(ctx, from, to, '');
      removed += to - from;
    } else if (kind) {
      editor.setMarkAttr(from, to, kind, null, author, ctx.now());
    }
  }
  return removed;
}

function tableRowAt(index, start) {
  const i = index.editor.blockAt(start);
  const rows = index.rowsBetween(Math.max(0, i - 4), i + 1);
  for (let k = rows.length - 1; k >= 0; k--) {
    if (!rows[k].leaf && rows[k].kind === TABLE && rows[k].start === start) return rows[k];
  }
  return null;
}

// Whether an entry of `type` is part of a table.
const inGrid = (type) => type === 'row' || type === 'cell';

// Merges `row` into the leaf before it. With `lowerWins` and nothing left of
// the upper block, that block goes instead and the lower one keeps its kind,
// as when the range is deleted in edit mode. A block with no text leaf
// before it goes if it is empty and something can take its place; otherwise
// only the mark `op` goes.
function joinUp(ctx, row, lowerWins, op) {
  const { index } = ctx;
  const { dropUpTo, applyEdits } = commands.internals;
  const prev = siblingBefore(index, row);
  if (canJoin(prev, row)) {
    // An image that took over the line above would be text of that kind.
    if ((lowerWins || row.atom) && prev.len === 0) {
      applyEdits(ctx, [dropUpTo(index, prev, row)]);
      // The break in front of the block that goes may be waiting to merge
      // upwards itself, which the one that stays then has to do for it.
      setBlockSugs(ctx, prev.start, { ...sugsOf(row.attrs, ['ins', 'del']), split: joinedSugs(prev, row).split, join: prev.attrs.join ?? null });
    } else mergeUp(ctx, prev, row);
  } else if (row.len === 0 && hasSibling(index, row)) removeBlock(ctx, row);
  else leaveTo(ctx, prev, row, op);
}

// The suggestion that takes `row` or all of its text out if it is answered
// that way (`key` is 'ins' or 'del'), or null when something of it would stay.
function goesWith(row, key) {
  if (!row || row.atom) return parseSuggestion(row?.attrs[key])?.value ?? null;
  if (!row.len) return null;
  let off = 0;
  let first = null;
  for (const [len, , , attrs] of row.spans) {
    if (off >= row.len) break;
    off += len;
    const s = parseSuggestion(attrs?.[key]);
    if (!s) return null;
    first ??= s.value;
  }
  return first;
}

// `row` cannot merge upwards, because of an image, a table or text that is a
// suggestion itself and still to be answered. The merge becomes part of that
// one: else answering the two one by one would leave an empty line that
// answering them together does not, and no card to take it away with.
function leaveTo(ctx, prev, row, op) {
  const { index, editor } = ctx;
  const key = op === 'join' ? 'del' : 'ins';
  const above = prev ?? tableAbove(index, row);
  setBlockSug(ctx, row.start, op, (row.atom ? null : goesWith(row, key)) ?? goesWith(above, key));
  // The line was to go, and what was typed in it since may not stay.
  if (op === 'join' && !row.atom && row.attrs.ins == null && hasSibling(index, row)) {
    const typed = goesWith(row, 'ins');
    if (typed) setBlockSug(ctx, row.start, 'ins', typed);
  }
}

// The table right before `row` as something goesWith() can read, or null.
function tableAbove(index, row) {
  const last = index.prevLeaf(row);
  if (!last || last.depth <= row.depth || typeof index.editor.tableAt !== 'function') return null;
  const grid = index.editor.tableAt(last.start);
  return grid && { atom: true, attrs: grid.attrs ?? {} };
}

// The starts of the blocks in `todo` that keep their kind when they are
// accepted to merge with the ones above, by the rule of the edit that struck
// them (see keepsLower in commands.js). A selection over several blocks left
// a run of them, each but the first and the last struck whole, and the rule
// is about those two.
function lowerKept(index, todo, hit) {
  const kept = new Set();
  const struck = (r) => r.len > 0 && Boolean(hit(parseSuggestion(attrsAtOff(r, 0)?.del)));
  const all = (r, ops) => {
    let off = 0;
    // The mock's last span of a line has the '\n' behind it.
    return r.spans.every(([len, , , attrs]) => (off += len) - len >= r.len || ops.some((op) => hit(parseSuggestion(attrs?.[op]))));
  };
  const hitOp = (r, op) => Boolean(hit(parseSuggestion(r.attrs[op])));
  const above = (row) => {
    let r = siblingBefore(index, row);
    while (r?.atom && hitOp(r, 'del')) r = siblingBefore(index, r);
    return r;
  };
  let run = null;
  const end = () => {
    if (!run) return;
    const { top, rows } = run;
    const last = rows[rows.length - 1];
    // Text typed over the selection is behind what it struck, and an Enter
    // over it has the rest of the last block in the next one.
    const next = siblingAfter(index, last);
    const rest = Boolean(next?.len && hitOp(next, 'split'));
    const [before, behind] = [siblingBefore(index, top), next].map((r) => Boolean(r?.atom && hitOp(r, 'del')));
    if (behind && !before) return;
    const empty = !top.len && (rest || !last.len || !all(last, ['del', 'ins']));
    if (before || empty || !struck(last)) for (const r of rows) kept.add(r.start);
  };
  for (const { start, type, sugs } of todo) {
    if (inGrid(type) || type === 'table' || !sugs.some((p) => p.op === 'join' && hit(p))) continue;
    const row = index.leafAt(start);
    const prev = row && !row.loose && row.start === start ? above(row) : null;
    if (!prev || prev.atom) continue;
    const last = run?.rows[run.rows.length - 1];
    if (last?.start === prev.start && (!prev.len || all(prev, ['del']))) run.rows.push(row);
    else {
      end();
      run = { top: prev, rows: [row] };
    }
  }
  end();
  return kept;
}

// Accepts or rejects the suggestions with `ids` (all of them when null) as
// one undo step. `entries` is where they are (see SuggestionIndex), read now
// when not given. Returns the selection to show, or null when there was
// nothing to resolve.
//
// Accept: suggested text stays and loses its mark, struck text goes, a
// suggested Enter stays, a suggested merge happens, a suggested block stays
// and a struck one goes. Reject is the reverse. Blocks are handled last
// first so positions ahead stay valid, and the joins after everything else,
// when the text that decides how two blocks merge is settled.
export function resolveSuggestions(ctx, ids, accept, entries = scanSuggestions(ctx.editor)) {
  const { editor, index, author } = ctx;
  const want = ids ? new Set(ids) : null;
  const hit = (p) => (p && (!want || want.has(p.id)) ? p : null);
  const partsOf = (e) => [
    ...e.sugs.map((p) => [e.start, p]), ...e.runs.flatMap((r) => [[r.from, r.ins], [r.from, r.del]]),
    ...e.formats.map((f) => [f.from, f]),
  ].filter(([, p]) => hit(p));
  const todo = entries.filter((e) => e.sugs.some(hit) || e.formats.some(hit) || e.runs.some((r) => hit(r.ins) || hit(r.del)));
  if (!todo.length) return null;
  // Where the first of them starts, for the caret.
  const first = Math.min(...partsOf(todo[0]).map(([at]) => at));
  return withUndoGroup(editor, () => {
    const answered = new Set(todo.flatMap((e) => partsOf(e).map(([, p]) => p.id)));
    for (const id of answered) editor.noteAnswer(id, accept);
    // No text moves for these, so they go first. Those of images wait.
    resolveFormats(ctx, todo, hit, accept);
    const [goes, stays] = accept ? ['del', 'ins'] : ['ins', 'del'];
    const [merges, parts] = accept ? ['join', 'split'] : ['split', 'join'];
    const hitOp = (row, op) => Boolean(hit(parseSuggestion(row.attrs?.[op])));
    const lower = accept ? lowerKept(index, todo, hit) : new Set();
    let removed = 0;
    let joins = [];
    // Tables with rows to answer about, last first. They wait for everything
    // in them, and get their turn among the joins.
    let grids = [];
    for (let k = todo.length - 1, grid = null; k >= 0; k--) {
      if (!inGrid(todo[k].type)) continue;
      grid = gridOfEntry(editor, todo[k], grid);
      if (grid && !grids.includes(grid.open)) grids.push(grid.open);
    }
    grids.sort((a, b) => b - a);
    const passed = (start) => {
      while (grids.length && grids[0] > start) joins.push({ pos: grids.shift(), at: removed, grid: true });
    };
    for (let k = todo.length - 1; k >= 0; k--) {
      const { start, type, formats } = todo[k];
      if (inGrid(type)) continue;
      passed(start);
      if (type === 'table') {
        const row = tableRowAt(index, start);
        if (!row) continue;
        const inside = index.nextLeaf(row);
        if (hitOp(row, goes) && inside) {
          const { open } = editor.tableAt(inside.start);
          grids = grids.filter((at) => at !== open);
          const before = editor.len();
          editor.tableDelete(inside.start, author, ctx.now());
          const gone = before - editor.len();
          // What was to merge inside it went with it.
          const now = (j) => j.pos - (removed - j.at);
          joins = joins.filter((j) => now(j) < start || now(j) >= start + gone);
          removed += gone;
        } else {
          // A merge or a split means nothing on a table, but a peer's delete
          // can leave one there, and no answer would ever take it off.
          for (const op of BLOCK_OPS) if (hitOp(row, op)) editor.setBlockAttrAt(row.idx, op, null, author, ctx.now());
          for (const { key, was } of formats.filter(hit)) {
            if (!accept) editor.setBlockAttrAt(row.idx, key, was, author, ctx.now());
            editor.setBlockAttrAt(row.idx, `was-${key}`, null, author, ctx.now());
          }
        }
        continue;
      }
      let row = index.leafAt(start);
      if (!row || row.loose || row.start !== start) continue;
      const image = row.atom && formats.find((f) => f.key === 'image' && hit(f));
      if (image) {
        removed -= resolveImage(ctx, row, image.was, accept);
        row = index.leafAt(start);
      }
      const cut = resolveText(ctx, row, hit, accept);
      removed += cut;
      if (cut) row = index.leafAt(start);
      if (hitOp(row, goes)) {
        // Text that is left in it is nobody's suggestion to take away.
        if (row.atom || !row.len) {
          const count = editor.blockCount();
          const { join } = row.attrs;
          removed += takeOut(ctx, row, hitOp(row, 'split'));
          if (editor.blockCount() < count) {
            // Whoever struck the break above it still means that break.
            const below = join != null && !hitOp(row, 'join') ? index.leafAt(start) : null;
            if (below?.start === start && below.depth === row.depth && below.attrs.join == null) setBlockSug(ctx, start, 'join', join);
            continue;
          }
          row = index.leafAt(start);
        } else setBlockSug(ctx, start, goes, goesWith(row, goes));
      }
      for (const op of [stays, parts]) if (hitOp(row, op)) setBlockSug(ctx, start, op, null);
      if (hitOp(row, merges)) joins.push({ pos: start, at: removed, lowerWins: lower.has(start) });
    }
    passed(-1);
    const total = removed;
    for (const j of joins) {
      const pos = j.pos - (total - j.at);
      if (j.grid) {
        resolveTable(ctx, pos, hit, accept);
        continue;
      }
      const row = index.leafAt(pos);
      if (row && !row.loose && row.start === pos && hitOp(row, merges)) joinUp(ctx, row, j.lowerWins, merges);
    }
    return caretAt(Math.min(first, editor.len()));
  });
}

export const acceptSuggestion = (ctx, id, entries) => resolveSuggestions(ctx, [id], true, entries);
export const rejectSuggestion = (ctx, id, entries) => resolveSuggestions(ctx, [id], false, entries);
export const acceptAll = (ctx, entries) => resolveSuggestions(ctx, null, true, entries);
export const rejectAll = (ctx, entries) => resolveSuggestions(ctx, null, false, entries);

// --- where the suggestions are

const TEXT_MAX = 80;
const CONTAINERS = { [TABLE]: 'table', [ROW]: 'row', [CELL]: 'cell' };
// One more than a summary shows, which says that there was more.
const TEXT_READ = TEXT_MAX + 1;
const SCAN_BLOCKS = 256;

// What one block holds of suggestions, or null: { start, end, type, sugs,
// runs, formats }. `type` is 'text', 'image', 'math', 'table', 'row' or 'cell'; `sugs` are
// those about the block (see blockSuggestions), `runs` the stretches of
// suggested text as { from, to, ins, del, text }, `formats` the changes of
// format as { from, to, block, key, was, now, id, ... } (see textChanges),
// with `block` true for one of the block itself.
export function entryOf(row) {
  const type = row.leaf ? row.atom?.type ?? 'text' : CONTAINERS[row.kind];
  if (row.loose || !type) return null;
  const sugs = blockSuggestions(row.attrs);
  const runs = [];
  const end = row.leaf ? endOf(row) : row.start;
  const formats = (row.leaf || type === 'table' ? blockChanges(row) : []).map((c) => ({ ...c, from: row.start, to: end, block: true }));
  for (const f of formats) {
    // No alignment is the side the text starts on.
    if (f.key === 'align') f.side = blockDirection(row) === 'rtl' ? 'right' : 'left';
  }
  if (row.leaf && row.len) {
    let pos = 0;
    for (const sp of row.spans) {
      if (pos >= row.len) break;
      const end = Math.min(row.len, pos + sp[0]);
      for (const c of textChanges(sp[2], sp[3])) {
        const last = formats.findLast((f) => f.key === c.key);
        if (last && !last.block && last.to === row.start + pos && last.value === c.value && last.was === c.was && last.now === c.now) {
          last.to = row.start + end;
        } else formats.push({ ...c, from: row.start + pos, to: row.start + end, block: false });
      }
      if (row.atom) {
        pos += sp[0];
        continue;
      }
      const ins = parseSuggestion(sp[3]?.ins);
      const del = parseSuggestion(sp[3]?.del);
      if (ins || del) {
        const last = runs[runs.length - 1];
        const text = row.text.slice(pos, Math.min(end, pos + TEXT_READ));
        if (last && last.to === row.start + pos && last.ins?.value === ins?.value && last.del?.value === del?.value) {
          last.to = row.start + end;
          if (last.text.length < TEXT_READ) last.text += text;
        } else runs.push({ from: row.start + pos, to: row.start + end, ins, del, text });
      }
      pos += sp[0];
    }
  }
  if (!sugs.length && !runs.length && !formats.length) return null;
  return { start: row.start, end, type, sugs, runs, formats };
}

// The blocks that hold suggestions, kept up to date through every edit
// without rereading the document, the way comments-core.js's AnchorIndex
// follows comment anchors: `update()` asks the core what changed since the
// last call (editor.touchedSince, which names text, valued marks and block
// attributes), moves the entries outside it and reads only the blocks
// inside it. The whole document is read once, after a load, in time slices.
//
//   const index = new SuggestionIndex(editor, { onReady });
//   index.update();        // after any change; true when nothing is left to read
//   index.entries;         // see entryOf, in document order
//   index.suggestions;     // id -> summary, see summarize
export class SuggestionIndex {
  constructor(editor, { onReady = null, pacer = new Pacer(4) } = {}) {
    this.editor = editor;
    this._listeners = new Set(onReady ? [onReady] : []);
    this.pacer = pacer;
    this.entries = [];
    this._pending = [];
    this._seq = 0;
    this._scan = null;
    this._summary = null;
  }

  get ready() {
    return this._pending.length === 0;
  }

  // `fn` runs when a scan that outlasted update() finishes. Returns a
  // function that takes it off again.
  listen(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  track() {
    const [seq, from, oldLen, newLen] = this.editor.touchedSince(this._seq);
    this._seq = seq;
    if (from === undefined) {
      this.entries = [];
      this._pending = [[0, this.editor.len()]];
    } else if (oldLen || newLen) this._splice(from, oldLen, newLen);
    else return;
    this._summary = null;
  }

  // A scan under way goes on by itself and takes what was just edited
  // first, so a keystroke never pays for a slice of a long scan.
  update() {
    this.track();
    if (this.ready || this._scan) return this.ready;
    const scan = runSliced(this._read(), this.pacer, () => {
      const late = this._scan !== null;
      this._scan = null;
      if (late) for (const fn of [...this._listeners]) fn();
    });
    if (!scan.finished) this._scan = scan;
    return this.ready;
  }

  dispose() {
    this._scan?.cancel();
    this._scan = null;
  }

  // Text [from, from + oldLen) became [from, from + newLen). A block the
  // change touches, or ends at, is read again.
  _splice(from, oldLen, newLen) {
    const end = from + oldLen;
    const d = newLen - oldLen;
    let lo = from;
    let hi = from + newLen;
    const kept = [];
    for (const e of this.entries) {
      if (e.end < from) kept.push(e);
      else if (e.start > end) kept.push(d ? this._shifted(e, d) : e);
      else {
        lo = Math.min(lo, e.start);
        hi = Math.max(hi, e.end > end ? e.end + d : hi);
      }
    }
    this.entries = kept;
    for (const p of this._pending) {
      if (p[0] > from) p[0] = p[0] >= end ? p[0] + d : from;
      if (p[1] > from) p[1] = p[1] >= end ? p[1] + d : from + newLen;
    }
    this._pending.unshift([lo, hi]);
  }

  *_read() {
    const { editor } = this;
    while (this._pending.length) {
      // The document may have changed since the last slice.
      this.track();
      const region = this._pending[0];
      const count = editor.blockCount();
      const len = editor.len();
      // One block more on each side: a change at a block's edge can be
      // named by either neighbour.
      const first = withContainers(editor, Math.max(0, editor.blockAt(Math.max(0, Math.min(region[0], len) - 1)) - 1));
      const end = Math.min(count, editor.blockAt(Math.min(region[1], len)) + 2);
      const want = Math.min(SCAN_BLOCKS, Math.max(1, end - first));
      const rows = fetchRows(editor, first, Math.min(count, first + want + 4)).filter((r) => !r.loose);
      // Never between a table and its first cell, which the mock starts at
      // the same position.
      let cut = Math.min(want, rows.length);
      while (cut > 0 && cut < rows.length && rows[cut].start === rows[cut - 1].start) cut++;
      const read = rows.slice(0, cut);
      if (read.length) {
        const from = first === 0 ? 0 : read[0].start;
        const to = first + cut >= count ? Infinity : rows[cut]?.start ?? fetchRows(editor, first + cut, first + cut + 1)[0]?.start ?? Infinity;
        this._replace(from, to, read.map((row) => this._entry(row)).filter(Boolean));
      }
      if (!read.length || first + cut >= end) this._pending.shift();
      else region[0] = read[cut - 1].start;
      if (this._pending.length && this.pacer.due()) yield;
    }
  }

  // The entries that start in [from, to) become `fresh`.
  _replace(from, to, fresh) {
    const { entries } = this;
    let lo = 0;
    while (lo < entries.length && entries[lo].start < from) lo++;
    let hi = lo;
    while (hi < entries.length && entries[hi].start < to) hi++;
    if (lo === hi && !fresh.length) return;
    this.entries = [...entries.slice(0, lo), ...fresh, ...entries.slice(hi)];
    this._summary = null;
  }

  // What is kept of a block, or null, and that again when it moved by `d`: for
  // an index of something else (outline-index.js).
  _entry(row) {
    return entryOf(row);
  }

  _shifted(e, d) {
    return shifted(e, d);
  }

  get suggestions() {
    this._summary ??= summarize(this.entries, this.editor);
    return this._summary;
  }
}

// `idx`, or the table, row or cell it is the first block of when they start
// where it does, as in the mock: what starts at one place is read as one.
function withContainers(editor, idx) {
  if (blockModelOf(editor) !== 'newline') return idx;
  const rows = fetchRows(editor, Math.max(0, idx - 3), idx + 1);
  let k = rows.length - 1;
  while (k > 0 && !rows[k - 1].leaf && rows[k - 1].start === rows[k].start) k--;
  return rows[k]?.idx ?? idx;
}

const shared = new WeakMap();

// The one index of `editor` that everything showing its suggestions shares
// (the cards, the word count), so the document is read once.
export function suggestionIndexFor(editor) {
  let index = shared.get(editor);
  if (!index) shared.set(editor, (index = new SuggestionIndex(editor)));
  return index;
}

// The stretches of [from, to) of `editor`'s text that are suggested for
// deletion, in order, as [from, to] pairs: struck text, and all that is in a
// struck table, row or column.
export function struckRanges(editor, entries, from = 0, to = Infinity) {
  const struck = struckCells(editor, entries);
  for (const e of entries) {
    if (e.end <= from) continue;
    if (e.start >= to) break;
    for (const r of e.runs) if (r.del) struck.push([r.from, r.to]);
  }
  const out = [];
  for (const range of struck.sort((x, y) => x[0] - y[0] || y[1] - x[1])) {
    const last = out[out.length - 1];
    const a = Math.max(from, range[0], last ? last[1] : 0);
    const b = Math.min(to, range[1]);
    if (b <= a) continue;
    if (last && last[1] === a) last[1] = b;
    else out.push([a, b]);
  }
  return out;
}

// A copy of `editor`'s document with every suggestion rejected, or `editor`
// itself when it holds none: what a format with no way to say "suggested"
// exports. `entries` is where the suggestions are, read now when not given.
export function rejectedCopy(editor, entries = scanSuggestions(editor)) {
  if (!entries.length) return editor;
  const copy = new editor.constructor();
  copy.fromJSON(editor.toJSON());
  const index = new ModelIndex(copy);
  resolveSuggestions({ editor: copy, index, author: 0, now: () => 0 }, null, false, scanSuggestions(copy));
  return copy;
}

function shifted(e, d) {
  const move = (r) => ({ ...r, from: r.from + d, to: r.to + d });
  return { ...e, start: e.start + d, end: e.end + d, runs: e.runs.map(move), formats: e.formats.map(move) };
}

// Every block of the document that holds a suggestion, read now.
export function scanSuggestions(editor) {
  const index = new SuggestionIndex(editor, { pacer: NEVER });
  index.track();
  drain(index._read());
  return index.entries;
}

// id -> { id, author, time, from, to, ins, del, splits, joins, added,
// removed, formats }, in document order. `from` and `to` span everything the
// suggestion touches; `ins` and `del` are its added and struck text,
// shortened; `added` and `removed` name the blocks it adds or removes
// ('image', 'math', 'table', 'row', 'column'); `formats` are its changes of
// format, each different one once.
export function summarize(entries, editor) {
  const out = new Map();
  // The cells of each suggestion that adds or removes columns.
  const cells = new Map();
  const of = (p, pos, end) => {
    let s = out.get(p.id);
    if (!s) {
      s = { id: p.id, author: p.author, time: p.time, from: pos, to: end, ins: '', del: '', splits: 0, joins: 0, added: [], removed: [], formats: [] };
      out.set(p.id, s);
    }
    s.to = Math.max(s.to, end);
    return s;
  };
  const add = (s, key, text) => {
    if (s[key].length < TEXT_READ) s[key] += text;
  };
  // Those with a new paragraph since their last added text: a line break in
  // the summary, if more text comes.
  const broken = new Set();
  for (const e of entries) {
    for (const p of e.sugs) {
      const s = of(p, e.start, e.end);
      if (p.op === 'split' || (p.op === 'ins' && e.type === 'text')) {
        s.splits++;
        if (s.ins) broken.add(s);
      } else if (p.op === 'join') {
        s.joins++;
        if (/\S$/.test(s.del)) add(s, 'del', ' ');
      } else if (e.type === 'cell') {
        const list = p.op === 'ins' ? s.added : s.removed;
        if (cells.has(list)) cells.get(list).push(e);
        else cells.set(list, [e]);
      } else (p.op === 'ins' ? s.added : s.removed).push(e.type);
    }
    for (const r of e.runs) {
      if (r.ins) {
        const s = of(r.ins, r.from, r.to);
        add(s, 'ins', broken.delete(s) ? ` ${r.text}` : r.text);
      }
      if (r.del) add(of(r.del, r.from, r.to), 'del', r.text);
    }
    for (const f of e.formats) {
      const { formats } = of(f, f.from, f.to);
      if (!formats.some((x) => x.key === f.key && x.now === f.now)) formats.push(f);
    }
  }
  for (const [list, own] of cells) list.push(...Array(columnsOf(editor, own)).fill('column'));
  for (const s of out.values()) {
    s.ins = shorten(s.ins);
    s.del = shorten(s.del);
  }
  return out;
}

function shorten(text) {
  if (text.length <= TEXT_MAX) return text;
  // Not between the halves of a character outside the basic plane.
  const cut = text.slice(0, TEXT_MAX - 1).replace(/[\ud800-\udbff]$/, '');
  return `${cut.trimEnd()}\u2026`;
}
