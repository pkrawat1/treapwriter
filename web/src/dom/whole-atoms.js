// An image or a formula is a paragraph that holds its source and nothing else.
// Two people can each do something right and get both in one paragraph: one
// types on the empty line where the other's picture lands. An undo can do the
// same, with text it brings back to a line that has a picture now. Then the
// line would show the source. Each piece gets a paragraph of its own instead.
import { setKindAndAttrs } from '../clipboard-paste.js';
import { CODE, PARAGRAPH, atomOf } from './model.js';
import { internals } from './commands.js';
import { setBlockSugs } from './suggest.js';

const endOf = (row) => row.start + row.len;
const EDGES = /[\n\uFDD0\uFDD1]/;

export class WholeAtoms {
  constructor(view) {
    this.view = view;
    this.noted = null;
    this.seen = new Set();
  }

  // Remembers what was drawn as an atom. An undo can bring a source back in
  // one line with what was next to it, when a peer took out what was between.
  see(leaves) {
    for (const r of leaves) if (r.atom) this.seen.add(r.text);
  }

  // Called before an undo or a peer's batch goes in, and `settle` after. An
  // undo that takes the document back to a state it was in can put a source
  // inside a line only when it was text there before.
  note({ remote = false } = {}) {
    const { editor, leaves } = this.view;
    if (!remote) this.settle();
    if (this.noted || (!remote && editor.undoIsExact())) return;
    // A pull can bring several batches, and all of them count as one change.
    if (remote) setTimeout(() => this.settle());
    const drawn = leaves.filter((r) => r.atom);
    this.noted = { remote, seq: editor.changeSeq(), before: editor.text(0, editor.len()), drawn, base: null };
  }

  // The authority is about to have what this client sent, after which its
  // text no longer tells which edits were this client's.
  confirming() {
    if (this.noted) this._ours(this.noted);
  }

  _ours(noted) {
    const { view } = this;
    if (noted.base !== null) return;
    const pending = view.editor.collabPending();
    if (!pending) return;
    noted.base = view.editor.collabBaseText();
    noted.madeCode = pending.batch.changes.some((c) => c.block?.kind === CODE);
  }

  settle() {
    const { view, noted } = this;
    this.noted = null;
    if (!noted || view._destroyed) return;
    if (noted.remote) {
      // Only edits of this client that the authority had not seen make a line
      // this client's to put right.
      this._ours(noted);
      if (noted.base === null) return;
    }
    let mixed = this._mixed(noted);
    if (!mixed) return;
    view.applyUntracked((editor, ctx) => {
      // A line has few pieces; the bound is for a source that is part of
      // another.
      for (let i = 0; mixed && i < 100; i++, mixed = this._mixed(noted)) this._part(ctx, mixed, noted);
    });
  }

  // A line the changes since `noted` left with an atom's source beside text,
  // or with nothing else but as another kind of block.
  _mixed(noted) {
    const { editor, index } = this.view;
    const { seq, drawn } = noted;
    const changes = editor.changesSince(seq);
    if (!changes) return null;
    let ranges = [];
    for (const { from, delLen, insLen } of changes) {
      const at = (p) => (p <= from ? p : p >= from + delLen ? p + insLen - delLen : from);
      ranges = ranges.map(([a, b]) => [at(a), at(b)]);
      ranges.push([from, from + insLen]);
    }
    // A change of kind alone is not among them.
    const places = drawn.length ? (editor.mapPositions(drawn.map((r) => r.start), seq) ?? []) : [];
    for (const p of places) ranges.push([p, p]);
    for (const [from, to] of ranges) {
      const last = index.leafAt(to);
      for (let row = index.leafAt(from); row && row.idx <= last.idx; row = index.nextLeaf(row)) {
        // A cell of the mock is one line.
        if (!row.len || row.atom || row.loose || (index.model === 'newline' && index.cellOf(row) !== -1)) continue;
        const source = this._sourceIn(row, noted.base ?? editor.text(from, to), noted);
        if (source) return { row, source };
      }
    }
    return null;
  }

  // The source of an atom that `row` holds. A source inside a line can also be
  // text someone wrote, so it only counts when it was a whole line before the
  // change, or is one in `came`: the authority's text, or what an undo put
  // back.
  _sourceIn(row, came, { before, base, drawn, madeCode }) {
    const { atoms } = this.view.index;
    const whole = (s) => s && row.text.includes(s) && atomOf({ kind: PARAGRAPH, text: s, attrs: {} }, atoms);
    const had = before.split(EDGES).filter(whole);
    const known = base === null ? [...this.seen].filter(whole) : [];
    const sources = [...had, ...came.split(EDGES).filter(whole), ...known].sort((a, b) => b.length - a.length);
    if (!sources.length) return null;
    // When the authority's text has the two in one line, somebody wrote them
    // so, or somebody else is about to part them, and with two at it the line
    // would be cut twice.
    const apart = (s) => base === null || base.split(EDGES).every((line) => line === s || !line.includes(s));
    // In a code block a source is most likely an example of one.
    const lost = (s) =>
      drawn.some((r) => r.text === s) || (!had.includes(s) && (row.kind !== CODE || madeCode || known.includes(s)));
    return sources.find((s) => (s === row.text ? lost(s) : apart(s))) ?? null;
  }

  _part(ctx, { row, source }, { drawn }) {
    const start = row.start + row.text.indexOf(source);
    const end = start + source.length;
    const cut = (pos) => internals.replace(ctx, pos, pos, '\n', 0);
    const { ins, del, split, join } = row.attrs;
    const behind = end < endOf(row) ? cut(end) : null;
    const at = start > row.start ? cut(start) : row.start;
    if (behind !== null) setBlockSugs(ctx, behind + at - start, {});
    // Suggested or struck, it was the picture.
    const was = drawn.find((r) => r.text === source)?.attrs ?? { ins, del };
    setKindAndAttrs(ctx, at, PARAGRAPH, was);
    const own = { ins: was.ins, del: was.del };
    if (at === row.start) setBlockSugs(ctx, at, { ...own, split, join });
    else {
      setBlockSugs(ctx, at, own);
      setBlockSugs(ctx, row.start, { split, join });
    }
  }
}
