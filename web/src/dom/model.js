// Model-side helpers for the DOM view: where each block's text sits in the
// flat position space, which entries are leaves, and on-demand lookups that
// work outside the rendered window. No DOM access, so node tests can run
// everything here against both backends.
import {
  PARAGRAPH, H1, H6, QUOTE, CODE, BULLET, ORDERED, TABLE, ROW, CELL,
} from '../canvas/layout.js';
import { bisectBlockOpen } from '../block-pos.js';
import { builtInAtoms } from './atoms.js';
import { TASK, attrsKey } from './format.js';
import { noteId } from '../notes.js';

export { PARAGRAPH, H1, H6, QUOTE, CODE, BULLET, ORDERED, TABLE, ROW, CELL, TASK };

// The core strips '\n' from block text (it is the block separator), so a
// soft break inside a block is U+2028. The DOM shows it as '\n' under
// white-space: pre-wrap, one UTF-16 unit either way, so offsets map 1:1.
export const SOFT_BREAK = '\u2028';

export const isHeading = (kind) => kind >= H1 && kind <= H6;
export const isListKind = (kind) => kind === BULLET || kind === ORDERED || kind === TASK;

// The wasm core wraps every block in open/close sentinels; the mock backs
// each block with one line ended by '\n'. Gaps between blocks and the
// first content position differ, nothing else does.
export function blockModelOf(editor) {
  return editor.blockModel === 'newline' ? 'newline' : 'sentinel';
}

// A leaf holds text; a container (TABLE, ROW, CELL) holds other entries.
// The flat list does not say which is which, the next entry's depth does.
// Except for a row whose every slot a merged cell above covers: it has no
// cells, and is no place for text or a caret either.
export function isLeafAt(entries, i, nextDepth = -1) {
  const nd = i + 1 < entries.length ? entries[i + 1].depth : nextDepth;
  if (nd > entries[i].depth) return false;
  return entries[i].kind !== ROW || entries[i].text !== '';
}

// Content start of every entry in a contiguous slice of the flat block list,
// given the first entry's start. One arithmetic pass rather than a bisection
// per block, so a 2000-block render costs no extra core calls.
//
// Sentinel model: between entry k's content and entry k+1's open sentinel sit
// one close per level climbed (none when k+1 is k's child), then k+1's open.
// Containers carry no direct text in the core's schema.
//
// Newline model (mock): TABLE and ROW own no line, a CELL and the paragraph
// the mock duplicates right after it share one line, every other entry owns
// one line ended by '\n'.
export function layoutStarts(entries, firstStart, model, nextDepth = -1) {
  const n = entries.length;
  const starts = new Array(n);
  const leaf = new Array(n);
  for (let i = 0; i < n; i++) leaf[i] = isLeafAt(entries, i, nextDepth);
  if (n === 0) return { starts, leaf };
  if (model === 'newline') {
    let line = firstStart;
    for (let i = 0; i < n; i++) {
      const e = entries[i];
      if (e.kind === TABLE || e.kind === ROW) {
        starts[i] = line;
        continue;
      }
      const prev = i > 0 ? entries[i - 1] : null;
      if (prev && prev.kind === CELL && e.depth === prev.depth + 1) {
        starts[i] = starts[i - 1];
        line = starts[i] + e.text.length + 1;
        continue;
      }
      starts[i] = line;
      if (e.kind === CELL && i + 1 < n) continue;
      line += e.text.length + 1;
    }
    return { starts, leaf };
  }
  starts[0] = firstStart;
  for (let i = 0; i + 1 < n; i++) {
    const d = entries[i].depth;
    const nd = entries[i + 1].depth;
    const direct = leaf[i] ? entries[i].text.length : 0;
    const closes = nd > d ? 0 : d - nd + 1;
    starts[i + 1] = entries[i + 1].pos ?? starts[i] + direct + closes + 1;
  }
  return { starts, leaf };
}

// Text outside every leaf, as runs {owner, before, start, text}: directly in a
// block that also holds blocks (`owner` is that entry), or between top-level
// blocks (`owner` is -1). A run goes ahead of entry `before`. No command
// makes such text, but concurrent edits can (a table put where a peer joined
// two paragraphs, letters typed into a row a peer deleted), and only the
// client that rebased them repairs it. Until that repair arrives the text
// has to show. An entry's `text` includes that of the blocks in it, and each
// of those adds two sentinels, so a position its blocks' `pos` cannot
// account for is such text. `after` is the entry that follows the slice.
function looseText(editor, entries, from, after) {
  const runs = [];
  const open = [];
  let topEnd = from === 0 ? 0 : -1;
  const take = (block, n, before) => {
    if (n <= 0) return;
    runs.push({ owner: block.i, before, start: block.at, text: entries[block.i].text.slice(block.off, block.off + n) });
    block.at += n;
    block.off += n;
  };
  for (let k = 0; k <= entries.length; k++) {
    const next = k < entries.length ? entries[k] : after;
    const depth = next ? next.depth : -1;
    while (open.length && entries[open[open.length - 1].i].depth >= depth) {
      const block = open.pop();
      const { text } = entries[block.i];
      if (k > block.i + 1) take(block, text.length - block.off, k);
      else block.at += text.length;
      const parent = open[open.length - 1];
      if (parent) {
        parent.at = block.at + 1;
        parent.off += text.length;
      } else if (entries[block.i].depth === 0) topEnd = block.at + 1;
    }
    if (open.length) {
      if (k < entries.length) take(open[open.length - 1], next.pos - 1 - open[open.length - 1].at, k);
    } else if (topEnd >= 0 && depth <= 0) {
      const end = next ? next.pos - 1 : editor.len();
      if (end > topEnd) runs.push(...topLevelText(editor, topEnd, end, k));
    }
    if (k < entries.length) open.push({ i: k, at: next.pos, off: 0 });
  }
  return runs;
}

// The text in [from, to), a stretch between top-level blocks. It can hold
// lone sentinels too, which split it into runs.
function topLevelText(editor, from, to, before) {
  const runs = [];
  let at = from;
  for (const ch of editor.textContent(from, to)) {
    while (at < to && editor.textContent(at, at + ch.length) !== ch) at++;
    const last = runs[runs.length - 1];
    if (last && last.start + last.text.length === at) last.text += ch;
    else runs.push({ owner: -1, before, start: at, text: ch });
    at += ch.length;
  }
  return runs;
}

function sliceSpans(spans, from, to) {
  const out = [];
  let off = 0;
  for (const [len, ...rest] of spans) {
    const n = Math.min(off + len, to) - Math.max(off, from);
    if (n > 0) out.push([n, ...rest]);
    off += len;
  }
  return out;
}

// Content start of entry `idx` found from the core alone. In the mock a
// cell's duplicate paragraph owns no position, so it borrows its CELL's.
export function entryStart(editor, idx, model, prevEntry, entry) {
  if (model === 'newline') {
    const dup = prevEntry && entry && prevEntry.kind === CELL && entry.depth === prevEntry.depth + 1;
    return bisectBlockOpen(editor, dup ? idx - 1 : idx);
  }
  return bisectBlockOpen(editor, idx) + 1;
}

// The atom a block entry is drawn as, or null for text (see atoms.js).
export function atomOf(entry, atoms = builtInAtoms) {
  return atoms.match(entry);
}

// Mark runs over a leaf's text. Spans may run past the text (the mock counts
// the line's '\n'), so they are clipped; author is dropped because it is
// not drawn, which lets same-format runs of different authors merge. A run
// with valued marks (link, colour, ...) carries them as `attrs`.
export function runsFromSpans(text, spans) {
  const runs = [];
  let pos = 0;
  for (const [len, , marks, attrs] of spans) {
    if (pos >= text.length) break;
    const end = Math.min(text.length, pos + len);
    if (end > pos) {
      const m = marks | 0;
      const key = attrsKey(attrs);
      const last = runs[runs.length - 1];
      if (last && last.marks === m && attrsKey(last.attrs) === key) last.text += text.slice(pos, end);
      else if (key) runs.push({ text: text.slice(pos, end), marks: m, attrs });
      else runs.push({ text: text.slice(pos, end), marks: m });
    }
    pos += len;
  }
  if (pos < text.length) {
    const last = runs[runs.length - 1];
    if (last && last.marks === 0 && !last.attrs) last.text += text.slice(pos);
    else runs.push({ text: text.slice(pos), marks: 0 });
  }
  return runs;
}

// What a leaf renders from. Positions are left out on purpose: an edit
// earlier in the document shifts every later start without changing how
// those blocks look.
export function signatureOf(entry, leaf) {
  if (!leaf) return `${entry.kind}|${entry.depth}|${attrsKey(entry.attrs)}`;
  let s = `${entry.kind}|${entry.depth}|${attrsKey(entry.attrs)}|${entry.text}|`;
  for (const sp of entry.spans) s += sp[3] ? `${sp[0]},${sp[2] | 0},${attrsKey(sp[3])};` : `${sp[0]},${sp[2] | 0};`;
  return s;
}

// The last long run of blocks read from each editor. One command over a long
// selection has the document read by the command, the view, the toolbar and
// the suggestions, and most of the time of each read goes into copying it out
// of the core. A short read costs less than keeping it, and a very long one
// would hold the memory of a whole big document.
const lastRead = new WeakMap();
const KEPT = [32, 8192];

// `editor.blocks(from, to)`, which nobody may write to.
function readBlocks(editor, from, to) {
  if (to - from < KEPT[0] || typeof editor.contentSeq !== 'function') return editor.blocks(from, to);
  const seq = editor.contentSeq();
  const last = lastRead.get(editor);
  if (last?.seq === seq && last.from <= from && to <= last.to) return last.blocks.slice(from - last.from, to - last.from);
  const blocks = editor.blocks(from, to);
  if (to - from <= KEPT[1]) lastRead.set(editor, { seq, from, to, blocks });
  return blocks;
}

// Rows for entries [from, to) with content starts. One entry past the slice
// is fetched to tell whether the last one is a leaf. Text outside every leaf
// comes as `loose` leaf rows with the `idx` of the block it is in or, at top
// level, comes after.
export function fetchRows(editor, from, to, model = blockModelOf(editor), atoms = builtInAtoms) {
  const count = editor.blockCount();
  to = Math.min(to, count);
  if (to <= from) return [];
  const fetched = readBlocks(editor, from, Math.min(to + 1, count));
  const entries = fetched.slice(0, to - from);
  const after = fetched[entries.length] ?? null;
  const nextDepth = after ? after.depth : -1;
  const prev = from > 0 && model === 'newline' ? editor.blocks(from - 1, from)[0] : null;
  const first = model === 'sentinel' ? entries[0].pos : entryStart(editor, from, model, prev, entries[0]);
  const { starts, leaf } = layoutStarts(entries, first, model, nextDepth);
  const loose = model === 'sentinel' ? looseText(editor, entries, from, after) : [];
  const rows = [];
  let next = 0;
  for (let i = 0; i <= entries.length; i++) {
    for (; next < loose.length && loose[next].before === i; next++) rows.push(looseRow(editor, entries, from, loose[next]));
    if (i === entries.length) break;
    const e = entries[i];
    rows.push({
      idx: from + i,
      kind: e.kind,
      depth: e.depth,
      text: e.text,
      spans: e.spans,
      attrs: e.attrs ?? {},
      start: starts[i],
      len: e.text.length,
      leaf: leaf[i],
      atom: leaf[i] ? atomOf(e, atoms) : null,
      sig: signatureOf(e, leaf[i]),
      el: null,
    });
  }
  return rows;
}

function looseRow(editor, entries, from, run) {
  const owner = entries[run.owner];
  const inFlow = owner && owner.kind !== TABLE && owner.kind !== ROW && owner.kind !== CELL;
  const end = run.start + run.text.length;
  const e = {
    kind: inFlow ? owner.kind : PARAGRAPH,
    depth: owner ? owner.depth + 1 : 0,
    text: run.text,
    spans: owner ? sliceSpans(owner.spans, run.start - owner.pos, end - owner.pos) : [],
    attrs: (inFlow && owner.attrs) || {},
  };
  const idx = from + (owner ? run.owner : Math.max(0, run.before - 1));
  return { ...e, idx, start: run.start, len: run.text.length, leaf: true, loose: true, atom: null, sig: signatureOf(e, true), el: null };
}

// The table at rows[i] as table rows of cells, and where it ends. A cell's
// `row` is its CELL entry and `leaves` the text rows in it, those of a table
// nested in it included. A table row under a merged cell can have no cells.
// Content outside every cell gets one of its own with `row` null, which is
// also what the core's repair does with it.
export function tableCells(rows, i) {
  const { depth } = rows[i];
  const trs = [];
  let tr = null;
  let cell = null;
  let end = i + 1;
  for (; end < rows.length && !rows[end].spacer && rows[end].depth > depth; end++) {
    const r = rows[end];
    const level = r.depth - depth;
    if (level === 1 && r.kind === ROW && !r.leaf) {
      trs.push((tr = { row: r, cells: [] }));
      cell = null;
      continue;
    }
    if (level === 1 && tr?.row) tr = cell = null;
    if (level === 2 && tr?.row) {
      if (r.kind === CELL) tr.cells.push((cell = { row: r, leaves: [] }));
      else if (cell?.row) cell = null;
    }
    if (!r.leaf) continue;
    if (!tr) trs.push((tr = { row: null, cells: [] }));
    if (!cell) tr.cells.push((cell = { row: null, leaves: [] }));
    cell.leaves.push(r);
  }
  return { trs, end };
}

// The id of the note that top-level leaf `row` is part of, or null.
export const noteOf = (row) => (row.leaf && row.depth === 0 && !row.loose ? noteId(row.attrs) : null);

// Index of the last leaf row whose start is <= pos (rows sorted by start),
// or -1. Callers decide how to treat positions in the gaps between leaves.
export function bisectLeaf(leaves, pos) {
  let lo = 0;
  let hi = leaves.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (leaves[mid].start <= pos) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

// Entries read at a time when walking away from a block.
const SCAN = 64;

// Leaf lookups straight from the core, for commands that reach outside the
// rendered rows (a join with a block scrolled out of a virtualized window,
// paste and copy ranges). Every call is a few O(log n) core calls.
export class ModelIndex {
  constructor(editor, atoms = builtInAtoms) {
    this.editor = editor;
    this.atoms = atoms;
    this.model = blockModelOf(editor);
  }

  rowAt(idx) {
    return this.rowsBetween(idx, idx + 1).find((r) => !r.loose) ?? null;
  }

  rowsBetween(from, to) {
    return fetchRows(this.editor, Math.max(0, from), to, this.model, this.atoms);
  }

  // The leaf whose content holds `pos`, or the first leaf after it when
  // `pos` falls on a container's own sentinels. At the end of a document
  // that ends in such sentinels, the last leaf.
  leafAt(pos) {
    const editor = this.editor;
    pos = Math.max(0, Math.min(pos, editor.len()));
    const row = this.rowAt(editor.blockAt(pos));
    const before = row?.leaf && pos <= row.start + row.len;
    if (!row || (before && pos >= row.start)) return row;
    // Between leaves there are only sentinels, unless this is loose text.
    const left = Math.max(0, pos - 1);
    if (this.model === 'sentinel' && editor.textContent(left, pos + 1)) {
      const loose = this.rowsBetween(...this.topBlockSpan(editor.blockAt(left)))
        .find((r) => r.loose && r.start <= pos && pos <= r.start + r.len);
      if (loose) return loose;
    }
    if (before) return row;
    return this.nextLeaf(row) ?? (row.leaf ? row : this.prevLeaf(row));
  }

  // Flat entries [lo, hi) of the top-level block holding entry `idx`.
  topBlockSpan(idx) {
    const { editor } = this;
    const count = editor.blockCount();
    let lo = idx;
    for (let found = false; !found && lo >= 0; ) {
      const from = Math.max(0, lo + 1 - SCAN);
      const rows = editor.blocks(from, lo + 1);
      let i = rows.length - 1;
      while (i >= 0 && rows[i].depth > 0) i--;
      found = i >= 0 || from === 0;
      lo = from + Math.max(i, found ? 0 : -1);
    }
    let hi = idx + 1;
    for (let found = false; !found && hi < count; ) {
      const rows = editor.blocks(hi, Math.min(count, hi + SCAN));
      const i = rows.findIndex((r) => r.depth === 0);
      found = i >= 0;
      hi += found ? i : rows.length;
    }
    return [lo, hi];
  }

  prevLeaf(row) {
    for (let i = row.idx - 1; i >= 0; i--) {
      const r = this.rowAt(i);
      if (r.leaf) return r;
    }
    return null;
  }

  nextLeaf(row) {
    const count = this.editor.blockCount();
    for (let i = row.idx + 1; i < count; i++) {
      const r = this.rowAt(i);
      if (r.leaf) return r;
    }
    return null;
  }

  // Index of the CELL entry holding `row`, or -1 at top level.
  cellOf(row) {
    if (row.depth === 0) return -1;
    // The cell is most often the block right before, and a paste asks this for
    // each cell it fills.
    let step = 2;
    for (let hi = row.loose ? row.idx + 1 : row.idx; hi > 0; step = SCAN) {
      const lo = Math.max(0, hi - step);
      const blocks = this.editor.blocks(lo, hi);
      for (let i = blocks.length - 1; i >= 0; i--) {
        if (blocks[i].depth < row.depth) return blocks[i].kind === CELL ? lo + i : -1;
      }
      hi = lo;
    }
    return -1;
  }

  // Whether the break between two leaves may go: both are in the same cell, the
  // same note or neither. A note that ran into the text above it, or into
  // another one, would be lost to its reference.
  together(a, b) {
    return this.cellOf(a) === this.cellOf(b) && noteOf(a) === noteOf(b);
  }

  firstLeaf() {
    return this.leafAt(0);
  }

  lastLeaf() {
    const count = this.editor.blockCount();
    for (let i = count - 1; i >= 0; i--) {
      const r = this.rowAt(i);
      if (r.leaf) return r;
    }
    return null;
  }

  // Leaves overlapping [from, to], in order. Bounded by the block range the
  // two ends fall in, never a whole-document scan.
  leavesIn(from, to) {
    const a = this.leafAt(from);
    const b = this.leafAt(to);
    if (!a || !b) return [];
    return this.rowsBetween(a.idx, b.idx + 1)
      .filter((r) => r.leaf && (!r.loose || (r.start <= to && r.start + r.len >= from)));
  }

  // The leaves a block command acts on for a selection of [from, to].
  // Shift+Down from the start of a line ends the selection at the start of
  // the next one, where nothing of that block looks selected.
  blocksIn(from, to, leaves = this.leavesIn(from, to)) {
    if (leaves.length > 1 && to === leaves[leaves.length - 1].start) leaves.pop();
    return leaves;
  }
}
