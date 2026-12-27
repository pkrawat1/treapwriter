// An index of what some blocks of a document hold, kept up to date through
// every edit without rereading the document: `update()` asks the core what
// changed since the last call (editor.touchedSince, which names text, valued
// marks and block attributes), moves the entries outside it and reads only the
// blocks inside it. The whole document is read once, after a load, in time
// slices. A class of its own says what is kept of a block:
//
//   _entry(row)      { start, end, ... } or null
//   _shifted(e, d)   an entry again, when its block moved by `d`
//
// `entries` has them in document order. `_summary` is for what is made of
// them, and is null again after a change.
import { blockModelOf, fetchRows } from './model.js';
import { Pacer, runSliced } from './sliced.js';

const SCAN_BLOCKS = 256;

export class BlockIndex {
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
      this._loaded();
    } else if (oldLen || newLen) this._splice(from, oldLen, newLen);
    else return;
    this._summary = null;
  }

  // A document came in, all of which is to be read.
  _loaded() {}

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
