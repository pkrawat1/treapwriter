// Model-side helpers for the DOM view: where each block's text sits in the
// flat position space, which entries are leaves, and on-demand lookups that
// work outside the rendered window. No DOM access, so node tests can run
// everything here against both backends.
import {
  PARAGRAPH, H1, H6, QUOTE, CODE, BULLET, ORDERED, TABLE, ROW, CELL,
} from '../canvas/layout.js';
import { bisectBlockOpen } from '../block-pos.js';
import { MATH_RE } from '../plugins/math-widget.js';
import { parseImagePattern } from '../plugins/image-widget.js';
import { TASK, attrsKey } from './format.js';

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
export function isLeafAt(entries, i, nextDepth = -1) {
  const nd = i + 1 < entries.length ? entries[i + 1].depth : nextDepth;
  return !(nd > entries[i].depth);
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
    starts[i + 1] = starts[i] + direct + closes + 1;
  }
  return { starts, leaf };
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

// Image and math are paragraphs whose whole text is a pattern; the view
// draws them as one non-editable atom of the text's length.
export function atomOf(entry) {
  if (entry.kind !== PARAGRAPH) return null;
  const text = entry.text;
  if (text.length < 4) return null;
  if (text.startsWith('$$')) {
    const m = MATH_RE.exec(text);
    if (m) return { type: 'math', src: m[1] };
  }
  if (text.startsWith('![')) {
    const img = parseImagePattern(text);
    if (img) return { type: 'image', ...img };
  }
  return null;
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

// Rows for entries [from, to) with content starts. One entry past the slice
// is fetched to tell whether the last one is a leaf.
export function fetchRows(editor, from, to, model = blockModelOf(editor)) {
  const count = editor.blockCount();
  to = Math.min(to, count);
  if (to <= from) return [];
  const fetched = editor.blocks(from, Math.min(to + 1, count));
  const entries = fetched.slice(0, to - from);
  const nextDepth = fetched.length > entries.length ? fetched[entries.length].depth : -1;
  const prev = from > 0 && model === 'newline' ? editor.blocks(from - 1, from)[0] : null;
  const first = entryStart(editor, from, model, prev, entries[0]);
  const { starts, leaf } = layoutStarts(entries, first, model, nextDepth);
  const rows = new Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    rows[i] = {
      idx: from + i,
      kind: e.kind,
      depth: e.depth,
      text: e.text,
      spans: e.spans,
      attrs: e.attrs ?? {},
      start: starts[i],
      len: e.text.length,
      leaf: leaf[i],
      atom: leaf[i] ? atomOf(e) : null,
      sig: signatureOf(e, leaf[i]),
      el: null,
    };
  }
  return rows;
}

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

// Leaf lookups straight from the core, for commands that reach outside the
// rendered rows (a join with a block scrolled out of a virtualized window,
// paste and copy ranges). Every call is a few O(log n) core calls.
export class ModelIndex {
  constructor(editor) {
    this.editor = editor;
    this.model = blockModelOf(editor);
  }

  rowAt(idx) {
    const rows = this.rowsBetween(idx, idx + 1);
    return rows[0] ?? null;
  }

  rowsBetween(from, to) {
    return fetchRows(this.editor, Math.max(0, from), to, this.model);
  }

  // The leaf whose content holds `pos`, or the first leaf after it when
  // `pos` falls on a container's own sentinels.
  leafAt(pos) {
    const editor = this.editor;
    pos = Math.max(0, Math.min(pos, editor.len()));
    let idx = editor.blockAt(pos);
    let row = this.rowAt(idx);
    const count = editor.blockCount();
    while (row && !row.leaf && idx + 1 < count) row = this.rowAt(++idx);
    if (row && pos > row.start + row.len) {
      const next = this.nextLeaf(row);
      if (next) return next;
    }
    return row;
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
    for (let hi = row.idx; hi > 0;) {
      const lo = Math.max(0, hi - 64);
      const blocks = this.editor.blocks(lo, hi);
      for (let i = blocks.length - 1; i >= 0; i--) {
        if (blocks[i].depth < row.depth) return blocks[i].kind === CELL ? lo + i : -1;
      }
      hi = lo;
    }
    return -1;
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
    return this.rowsBetween(a.idx, b.idx + 1).filter((r) => r.leaf);
  }
}
