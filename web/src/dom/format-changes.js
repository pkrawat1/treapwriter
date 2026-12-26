// Changes to the format of text and blocks that are already there: every
// formatting command writes through here.
//
// In suggest mode the new format goes in at once, and `was-<format>` beside
// it names the suggestion and the format before (see format-attrs.js).
// Each format has its own, so that two people who change different ones do
// not get in each other's way, and rejecting puts back exactly what stood
// there however mixed the text was. In edit mode a change settles what was
// suggested about that format.
import { withUndoGroup } from '../undo-group.js';
import {
  MARK_BITS, WAS_ON_TEXT, WAS_ON_BLOCK, markWas, blockWas, splitWas, markAttrValid, blockAttrValid, markAttrAllowed,
  blockAttrAllowed, carriesOnSplit,
} from '../format-attrs.js';
import { parseImageText } from '../clipboard-ir.js';
import { selectedBlocks, showsLink } from './commands.js';
import { TABLE } from './model.js';
import { parseSuggestion, mint } from './suggest.js';

// Sub- and superscript, of which setting one clears the other.
const EXCLUDES = { sub: 'superscript', superscript: 'sub' };
const NAME_OF = new Map(Object.entries(MARK_BITS).map(([name, bit]) => [bit, name]));

const endOf = (row) => row.start + row.len;

// What text with these marks has as format `key`: '1' for a mark, null for
// none.
export function textFormat(key, marks, attrs) {
  if (MARK_BITS[key]) return marks & MARK_BITS[key] ? '1' : null;
  return attrs?.[key] ?? null;
}

export function blockFormat(key, row) {
  if (key === 'kind') return String(row.kind);
  if (key === 'headerrow') return row.attrs?.headerrow === 'true' ? 'true' : null;
  if (key !== 'image') return row.attrs?.[key] ?? null;
  const image = row.atom?.type === 'image' ? parseImageText(row.text) : null;
  return image && imageFormat(image);
}

const imageFormat = ({ width, alt }) => `${width ?? ''}:${alt ?? ''}`;

// The record in `attrs` that says what `key` was, as { key, was, id, author,
// time, value }, or null for none a peer could rightly have made.
function record(attrs, key, valid) {
  const value = attrs?.[`was-${key}`];
  if (typeof value !== 'string' || !valid(`was-${key}`, value)) return null;
  const [suggestion, was] = splitWas(value);
  return { ...parseSuggestion(suggestion), key, was };
}

// In the order of `keys`, as the core and the mock keep attributes in
// different ones.
function changes(attrs, keys, keyOf, valid, now) {
  const out = [];
  for (const name in attrs) {
    const key = name.startsWith('was-') ? keyOf(name) : null;
    const r = key && record(attrs, key, valid);
    // A format that is what it was, after two people changed it at once.
    if (r && now(key) !== r.was) out.push({ ...r, now: now(key) });
  }
  return out.length > 1 ? out.sort((a, b) => keys.indexOf(a.key) - keys.indexOf(b.key)) : out;
}

// The formats of a stretch of text that a suggestion changed, as [{ key,
// was, now, id, author, time, value }].
export function textChanges(marks, attrs) {
  return changes(attrs, WAS_ON_TEXT, markWas, markAttrValid, (key) => textFormat(key, marks, attrs));
}

export function blockChanges(row) {
  const found = changes(row.attrs, WAS_ON_BLOCK, blockWas, blockAttrValid, (key) => blockFormat(key, row));
  return found.filter((c) => (c.key === 'headerrow') === (row.kind === TABLE) && (c.key !== 'image' || c.now !== null));
}

// `attrs` without the records that say nothing on text with `marks`: what
// typing takes over from the text beside it, when the user chose another
// format for it.
export function withoutStale(marks, attrs) {
  const keep = new Set(textChanges(marks, attrs).map((c) => `was-${c.key}`));
  return Object.fromEntries(Object.entries(attrs).filter(([key]) => !markWas(key) || keep.has(key)));
}

// A run of clipboard IR as it was before any suggestion changed its format.
export function formerText({ text, marks = 0, attrs }) {
  const was = { ...attrs };
  for (const c of textChanges(marks, attrs)) {
    delete was[`was-${c.key}`];
    if (MARK_BITS[c.key]) marks = c.was === null ? marks & ~MARK_BITS[c.key] : marks | MARK_BITS[c.key];
    else if (c.was === null) delete was[c.key];
    else was[c.key] = c.was;
  }
  return { text, marks, attrs: was };
}

// A block of clipboard IR as it was before `changes` (see blockChanges).
export function formerBlock(block, changes) {
  const out = { ...block, attrs: { ...block.attrs } };
  for (const { key, was } of changes) {
    if (key === 'kind') out.kind = Number(was);
    else if (was === null) delete out.attrs[key];
    else out.attrs[key] = was;
  }
  return out;
}

// --- which suggestion a change belongs to

const mine = (ctx, value) => parseSuggestion(value)?.author === ctx.suggest.author;

// Whether this author suggested adding the block, which then has no earlier
// format anybody could want back.
function ownBlock(ctx, row) {
  if (mine(ctx, row.attrs.ins)) return true;
  if (mine(ctx, row.attrs.split) && textOf(row).every((r) => mine(ctx, r.attrs?.ins))) return true;
  if (!row.depth || typeof ctx.editor.tableAt !== 'function') return false;
  // Every cell of a large table asks, and reading the grid is not free.
  const { format } = ctx.suggest;
  let { table } = format;
  if (!table || row.start < table.from || row.start > table.to) {
    const grid = ctx.editor.tableAt(row.start);
    const at = grid ? grid.cells.map((c) => c.pos) : [row.start];
    table = { from: Math.min(...at), to: Math.max(...at), own: mine(ctx, grid?.attrs?.ins) };
    format.table = table;
  }
  return table.own;
}

// The stretches of a leaf that look the same, as { from, to, marks, attrs }.
function textOf(row) {
  const out = [];
  let off = row.start;
  for (const [len, , marks, attrs] of row.spans) {
    const to = Math.min(off + len, endOf(row));
    if (to > off) out.push({ from: off, to, marks: marks | 0, attrs });
    off += len;
  }
  return out;
}

// `ctx` for a command that changes formats over `ranges` ({ from, to, whole }
// as in overRanges). Everything it writes is one suggestion.
export function formatting(ctx, ranges) {
  if (!ctx.suggest || ctx.suggest.format) return ctx;
  return { ...ctx, suggest: { ...ctx.suggest, format: { ranges, value: null } } };
}

// More of an author's suggestions in one selection than this and none of
// them is about all of it.
const MAX_CANDIDATES = 8;

// This author's suggestion that already is about exactly the ranges of the
// command, so bold, then italic, then red over one selection make one card.
// A stretch the suggestion left alone because it had that format before
// counts as covered.
function joined(ctx, ofText) {
  const { index } = ctx;
  const inside = [];
  const blocks = [];
  const beyond = new Set();
  const found = new Map();
  let allText = true;
  const note = (change, side) => {
    if (change.author !== ctx.suggest.author) return;
    const s = found.get(change.value) ?? { text: new Map(), block: new Map() };
    found.set(change.value, s);
    const values = s[side].get(change.key) ?? new Set();
    s[side].set(change.key, values.add(change.now));
  };
  const outside = (row, runs) => {
    for (const r of runs) for (const c of textChanges(r.marks, r.attrs)) beyond.add(c.value);
    // A list goes on counting below the item that left it.
    for (const c of row ? blockChanges(row) : []) if (c.key !== 'start') beyond.add(c.value);
  };
  const ranges = ctx.suggest.format.ranges.map(({ from, to, whole }) => ({ from: Math.min(from, to), to: Math.max(from, to), whole }));
  const inRanges = (row) => ranges.some((r) => row.start <= r.to && endOf(row) >= r.from);
  for (const { from, to, whole } of ranges) {
    const picked = selectedBlocks({ index, whole }, from, to);
    for (const row of picked) {
      const list = blockChanges(row);
      if (!ownBlock(ctx, row)) blocks.push({ row, list });
      for (const c of list) if (c.key !== 'start') note(c, 'block');
      for (const r of row.atom ? [] : textOf(row)) {
        const [a, b] = [Math.max(r.from, from), Math.min(r.to, to)];
        if (a > r.from || b < r.to) {
          allText = false;
          outside(null, [r]);
        }
        if (b <= a || mine(ctx, r.attrs?.ins)) continue;
        const of = textChanges(r.marks, r.attrs);
        inside.push({ ...r, list: of });
        for (const c of of) note(c, 'text');
      }
    }
    if (!picked.length) continue;
    const above = index.prevLeaf(picked[0]);
    const below = index.nextLeaf(picked[picked.length - 1]);
    if (above && !inRanges(above)) outside(above, textOf(above).slice(-1));
    if (below && !inRanges(below)) outside(below, textOf(below).slice(0, 1));
  }
  if (found.size > MAX_CANDIDATES) return null;
  const inText = (key, r) => textFormat(key, r.marks, r.attrs);
  const inBlock = (key, b) => blockFormat(key, b.row);
  for (const [value, { text, block }] of found) {
    if (beyond.has(value)) continue;
    const covers = (formats, items, now) => [...formats].every(([key, set]) => (
      items.every((item) => item.list.some((c) => c.value === value && c.key === key) || set.has(now(key, item)))
    ));
    if (text.size ? !covers(text, inside, inText) : ofText && !allText) continue;
    if (covers(block, blocks, inBlock)) return value;
  }
  return null;
}

// The suggestion the change that is about to be made belongs to. Found
// before the first write, when the document still shows what covers what.
function valueFor(ctx, ofText) {
  const { format } = ctx.suggest;
  format.value ??= joined(ctx, ofText) ?? mint(ctx);
  return format.value;
}

// The record for a format that goes from `was` to `to`: none when that is
// what it was to begin with. The latest change to a format is the one its
// suggestion is about.
//
// A record is written with every change, also where it stays the same (see
// says_again in the core's editor.rs).
const recordFor = (V, was, to) => (was === to ? null : wasValue(V, was));
const wasValue = (V, was) => (was === null ? V : `${V}:${was}`);

// --- text

function writeText(ctx, from, to, key, value) {
  const { editor, author } = ctx;
  if (MARK_BITS[key]) editor.toggleMark(from, to, MARK_BITS[key], value !== null, author, ctx.now());
  else editor.setMarkAttr(from, to, key, value, author, ctx.now());
}

// Joins stretches that get the same `to`, over the ends of blocks too, as
// each is a step of its own.
function runsOf(items, value) {
  const out = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (last && last.next === item.at && last.value === value(item)) Object.assign(last, { to: item.to, next: item.next });
    else out.push({ from: item.from, to: item.to, next: item.next, value: value(item) });
  }
  return out;
}

function trackText(ctx, from, to, key, value) {
  const name = `was-${key}`;
  const items = [];
  // Numbers the stretches without a gap from one block to the next, so an
  // unchanged one between two changed ones shows.
  let n = 0;
  for (const row of ctx.index.leavesIn(from, to)) {
    // An image or a formula would look no different, but for a link.
    const plain = row.atom && !(key === 'link' && showsLink(row));
    if (plain) n++;
    for (const r of plain ? [] : textOf(row)) {
      const [a, b] = [Math.max(r.from, from), Math.min(r.to, to)];
      if (b <= a) continue;
      n++;
      const now = textFormat(key, r.marks, r.attrs);
      if (now === value) continue;
      const known = record(r.attrs, key, markAttrValid);
      const own = mine(ctx, r.attrs?.ins);
      const was = known && known.was !== now ? known.was : now;
      const want = own ? null : recordFor(valueFor(ctx, true), was, value);
      items.push({ from: a, to: b, at: n - 1, next: n, have: r.attrs?.[name] ?? null, want });
    }
  }
  for (const r of runsOf(items, () => value)) writeText(ctx, r.from, r.to, key, value);
  const records = items.map((item) => ({ ...item, set: item.want !== null || item.have !== null }));
  for (const r of runsOf(records, (item) => (item.set ? item.want : undefined))) {
    if (r.value !== undefined) ctx.editor.setMarkAttr(r.from, r.to, name, r.value, ctx.author, ctx.now());
  }
  return items.length > 0;
}

// Gives the text in [from, to) format `key`: a value, '1' for a mark, or null
// to take it off.
export function setTextFormat(ctx, from, to, key, value) {
  if (from >= to || !(MARK_BITS[key] || markAttrAllowed(key, value))) return;
  const other = value === null ? null : EXCLUDES[key];
  withUndoGroup(ctx.editor, () => {
    if (ctx.suggest) {
      ctx = formatting(ctx, [{ from, to }]);
      if (other) trackText(ctx, from, to, other, null);
      trackText(ctx, from, to, key, value);
      return;
    }
    writeText(ctx, from, to, key, value);
    for (const of of other ? [key, other] : [key]) ctx.editor.setMarkAttr(from, to, `was-${of}`, null, ctx.author, ctx.now());
  });
}

export const setMark = (ctx, from, to, bit, on) => setTextFormat(ctx, from, to, NAME_OF.get(bit), on ? '1' : null);

// --- blocks

function writeBlocks(ctx, key, items) {
  const { editor, author } = ctx;
  const runs = [];
  for (const { row, value } of items) {
    const run = runs[runs.length - 1];
    if (run && run.value === value && run.last.idx + 1 === row.idx && run.last.depth === row.depth) run.last = row;
    else runs.push({ first: row, last: row, value });
  }
  for (const { first, last, value } of runs) {
    if (key === 'kind') editor.setBlockKind(first.start, endOf(last), Number(value), author, ctx.now());
    else editor.setBlockAttr(first.start, endOf(last), key, value, author, ctx.now());
  }
}

// The record for the block `row` whose format `key` goes from `now` to `value`.
function blockRecord(ctx, row, key, now, value) {
  if (!ctx.suggest || ownBlock(ctx, row)) return null;
  return nextRecord(row.attrs, key, valueFor(ctx, false), now, value);
}

// The record as suggestion `V` for a block with `attrs` whose format `key`
// goes from `now` to `value`, or null where that takes it back to what it was.
export function nextRecord(attrs, key, V, now, value) {
  const known = record(attrs, key, blockAttrValid);
  return recordFor(V, known && known.was !== now ? known.was : now, value);
}

// Gives each of the leaves `rows` what `valueOf` says of it as format `key`,
// undefined leaving it as it is. Neighbours that get the same share one call,
// as each costs the core a pass over its block tree. Returns whether anything
// changed.
export function setBlockFormat(ctx, rows, key, valueOf) {
  const items = [];
  for (const row of rows) {
    const value = valueOf(row);
    const now = blockFormat(key, row);
    const allowed = value !== undefined && (key === 'kind' || blockAttrAllowed(key, value));
    if (allowed && value !== now) items.push({ row, value, now });
  }
  if (!items.length) return false;
  const name = `was-${key}`;
  withUndoGroup(ctx.editor, () => {
    if (ctx.suggest) ctx = formatting(ctx, items.map(({ row }) => ({ from: row.start, to: row.start })));
    const records = [];
    for (const { row, value, now } of items) {
      const want = blockRecord(ctx, row, key, now, value);
      if (want !== null || row.attrs[name] != null) records.push({ row, value: want });
    }
    writeBlocks(ctx, key, items);
    writeBlocks(ctx, name, records);
  });
  return true;
}

// Records that `write`, which rewrites the text of the image `row`, leaves it
// with the alternative text and width of `image`. Text that two people change
// at once is what both made of it, so where an image goes back to what it
// was, its record stays and says that nothing changed, for a peer's change
// to have one.
export function setImageFormat(ctx, row, image, write) {
  withUndoGroup(ctx.editor, () => {
    const [at, now] = [row.start, blockFormat('image', row)];
    let want = null;
    if (ctx.suggest && !ownBlock(ctx, row)) {
      ctx = formatting(ctx, [{ from: at, to: at }]);
      want = wasValue(valueFor(ctx, false), record(row.attrs, 'image', blockAttrValid)?.was ?? now);
    }
    write();
    if ((want !== null || row.attrs['was-image'] != null) && (want === null || blockAttrAllowed('was-image', want))) {
      ctx.editor.setBlockAttr(at, at, 'was-image', want, ctx.author, ctx.now());
    }
  });
}

// Gives the block at `made`, which Enter split off `from`, the records of the
// formats it took along, so that it goes back with the block it came from.
export function carryRecords(ctx, from, made) {
  for (const c of blockChanges(from)) {
    if (!['kind', 'image'].includes(c.key) && !carriesOnSplit(c.key)) continue;
    if (blockFormat(c.key, made) !== c.now || made.attrs[`was-${c.key}`] != null) continue;
    ctx.editor.setBlockAttr(made.start, made.start, `was-${c.key}`, from.attrs[`was-${c.key}`], ctx.author, ctx.now());
  }
}

// --- accepting and rejecting

// Joins neighbours that get the same value, over the break between two blocks
// too, so that an answer to a whole document is a few steps.
function answerRuns(ctx, items, value) {
  const gap = ctx.index.model === 'newline' ? 1 : 2;
  const out = [];
  for (const item of items) {
    const v = value(item);
    const last = out[out.length - 1];
    const next = last && last.value === v
      && (item.from === last.to || (item.from - last.to === gap && item.from === item.start && last.to === last.end));
    if (next) Object.assign(last, { to: item.to, end: item.end });
    else out.push({ from: item.from, to: item.to, end: item.end, value: v });
  }
  return out;
}

// Settles the changes of format in `entries` (see entryOf in suggest.js) that
// `hit` names: accepted, only the record goes; rejected, what stood there
// comes back first. The core takes a record that goes without that for a yes.
export function resolveFormats(ctx, entries, hit, accept) {
  const { editor, author } = ctx;
  const byKey = new Map();
  for (const { start, end, formats } of entries) {
    for (const f of formats) {
      if (!hit(f) || f.key === 'image' || f.key === 'headerrow') continue;
      const name = `${f.block ? 'block' : 'text'} ${f.key}`;
      if (!byKey.has(name)) byKey.set(name, []);
      byKey.get(name).push({ ...f, start, end });
    }
  }
  const lists = [...byKey.values()];
  if (!accept) {
    const back = lists.flatMap((list) => answerRuns(ctx, list, (f) => f.was).map((r) => ({ ...r, key: list[0].key, block: list[0].block })));
    // Off before on: subscript that comes back takes superscript off.
    for (const r of [...back.filter((x) => x.value === null), ...back.filter((x) => x.value !== null)]) {
      if (!r.block) writeText(ctx, r.from, r.to, r.key, r.value);
      else if (r.key === 'kind') editor.setBlockKind(r.from, r.to, Number(r.value), author, ctx.now());
      else editor.setBlockAttr(r.from, r.to, r.key, r.value, author, ctx.now());
    }
  }
  for (const list of lists) {
    const [{ key, block }] = list;
    for (const r of answerRuns(ctx, list, () => null)) {
      if (block) editor.setBlockAttr(r.from, r.to, `was-${key}`, null, author, ctx.now());
      else editor.setMarkAttr(r.from, r.to, `was-${key}`, null, author, ctx.now());
    }
  }
}

// The same for the size and the alternative text of the image `row`, which
// are in its text. Returns how much longer that got.
export function resolveImage(ctx, row, was, accept) {
  const { editor, author } = ctx;
  let grown = 0;
  if (!accept) {
    const [, width, alt] = /^(\d*):([^]*)$/.exec(was);
    const [, before, middle, size] = /^!\[([^\]]*)(\]\([^)\s]+)((?:\s+=\d+)*)\)$/.exec(row.text);
    const edits = [
      [2 + before.length + middle.length, size, width && ` =${width}`],
      [2, before, alt],
    ];
    for (const [at, old, text] of edits) {
      if (text === old) continue;
      editor.applyEdit(row.start + at, row.start + at + old.length, text, author, ctx.now(), -1);
      grown += text.length - old.length;
    }
  }
  editor.setBlockAttr(row.start, row.start, 'was-image', null, author, ctx.now());
  return grown;
}
