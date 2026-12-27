// The headings of a document and the places that links lead to, kept up to date
// through every edit without reading the document again (see SuggestionIndex).
// Nothing makes one before something wants to show or follow a heading, so a
// document without any of that pays nothing.
import { anchorsOf } from '../anchors.js';
import { wordsOf } from '../notes.js';
import { SuggestionIndex, entryOf, struckRanges } from './suggest.js';
import { isHeading } from './model.js';
import { drain } from './sliced.js';
import { addHook } from './view-hooks.js';

// The words of `row` without what is suggested to go.
function keptOf({ text, spans }) {
  let off = 0;
  let out = '';
  for (const [len, , , attrs] of spans) {
    if (!attrs?.del) out += wordsOf(text.slice(off, off + len), attrs);
    off += len;
  }
  return out;
}

export class OutlineIndex extends SuggestionIndex {
  // { start, end, level, text, names, gone } for a heading or another block with
  // a name, `level` 0 for that, and what the other index has for a table, row or
  // column that is suggested to go.
  _entry(row) {
    if (row.loose) return null;
    if (!row.leaf) return row.attrs.del ? { ...entryOf(row), runs: [], formats: [], container: true } : null;
    const level = isHeading(row.kind) ? row.kind : 0;
    const names = anchorsOf(row.attrs);
    if (!level && !names.length) return null;
    const kept = keptOf(row);
    const text = row.atom ? '' : kept.replace(/\s+/g, ' ').trim();
    // A heading without words is a line somebody left there.
    const gone = row.attrs.del != null || (level ? !text : row.len > 0 && !kept);
    return { start: row.start, end: row.start + row.len, level, text, names, gone };
  }

  _shifted(e, d) {
    return e.container ? super._shifted(e, d) : { ...e, start: e.start + d, end: e.end + d };
  }

  // Whether anything was edited since the last look, formatting included.
  get stale() {
    return this.editor.touchedSince(this._seq)[0] !== this._seq;
  }

  // All of it, as the document is now.
  readNow() {
    this.track();
    if (!this.ready) {
      this._scan?.cancel();
      this._scan = null;
      this.pacer.last = Infinity;
      drain(this._read());
      this.pacer.reset();
      for (const fn of [...this._listeners]) fn();
    }
    return this;
  }

  // The blocks that are there, without those in what is suggested to go.
  get _blocks() {
    if (this._summary) return this._summary;
    const struck = this.entries.some((e) => e.container) ? struckRanges(this.editor, this.entries.filter((e) => e.container)) : [];
    this._summary = this.entries.filter((e) => !e.container && !e.gone && !struck.some(([a, b]) => e.start >= a && e.start < b));
    return this._summary;
  }

  // The headings in order: { start, end, level, text, names }.
  get headings() {
    if (this._of !== this._blocks) {
      this._of = this._blocks;
      this._headings = this._of.filter((e) => e.level);
    }
    return this._headings;
  }

  // The block a link to `#name` leads to, or null when it is gone. An editor
  // from before links had places copies a heading with its name, and then the
  // first has it.
  place(name) {
    return this._blocks.find((e) => e.names.includes(name)) ?? null;
  }

  // Which of the headings the text at `pos` is under, or -1.
  headingAt(pos) {
    const { headings } = this;
    let lo = 0;
    let hi = headings.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (headings[mid].start <= pos) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }
}

const shared = new WeakMap();

// The one index of `editor`'s headings.
export function outlineIndexFor(editor) {
  let index = shared.get(editor);
  if (!index) shared.set(editor, (index = new OutlineIndex(editor)));
  return index;
}

// How long after a change the lists of headings follow it: often enough to seem
// live, and never within the time a letter takes.
const FOLLOW_MS = 150;
const watches = new WeakMap();

class Watch {
  constructor(view) {
    this.view = view;
    this.index = outlineIndexFor(view.editor);
    this.fns = new Set();
    this.list = [];
    this.timer = 0;
    this.waited = false;
    const look = () => this._soon();
    this._undo = [addHook(view, 'onChange', look), addHook(view, 'onRender', look), this.index.listen(() => this._tell())];
    this._look();
  }

  _soon() {
    if (this.timer || !this.index.stale) return;
    this.timer = setTimeout(() => {
      this.timer = 0;
      if (this.view._destroyed) this.stop();
      else this._look();
    }, FOLLOW_MS);
  }

  _look() {
    if (this.index.update()) this._tell();
    // Those drawn meanwhile say that they are waiting.
    else this.waited = true;
  }

  _tell() {
    if (!this.index.ready) return;
    const now = this.index.headings;
    const same = now.length === this.list.length && now.every((h, i) => h.level === this.list[i].level && h.text === this.list[i].text);
    this.list = now;
    if (same && !this.waited) return;
    this.waited = false;
    for (const fn of [...this.fns]) fn(now);
  }

  stop() {
    clearTimeout(this.timer);
    for (const undo of this._undo) undo();
    watches.delete(this.view);
  }
}

// Calls `fn(headings)` a moment after the words, the levels or the order of
// `view`'s headings changed. Returns a function that ends it.
export function watchHeadings(view, fn) {
  let watch = watches.get(view);
  if (!watch) watches.set(view, (watch = new Watch(view)));
  watch.fns.add(fn);
  return () => {
    watch.fns.delete(fn);
    if (!watch.fns.size && watches.get(view) === watch) watch.stop();
  };
}
