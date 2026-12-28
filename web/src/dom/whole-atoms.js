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
    if (this.noted || (remote ? !editor.collabPendingCount() : editor.undoIsExact())) return;
    // A pull can bring several batches, and all of them count as one change.
    if (remote) setTimeout(() => this.settle());
    const drawn = leaves.filter((r) => r.atom);
    this.noted = { remote, seq: editor.changeSeq(), had: this._lines(editor.text(0, editor.len())), drawn, base: null };
  }

  // The authority is about to have what this client sent, after which its
  // text no longer tells which edits were this client's.
  confirming() {
    if (this.noted) this._ours(this.noted);
  }

  // What of the document is this client's alone, when that is not known yet.
  _ours(noted) {
    const { editor } = this.view;
    if (noted.base || !editor.collabPendingCount()) return;
    noted.base = this._lines(editor.collabBaseText());
    // The rest is only asked about a source, and to go through all that was
    // done in a long time offline would hold up each part of the catch-up.
    if (!noted.had.atoms.length && !noted.base.atoms.length) return;
    // A line becomes code by name, or by joining one that is.
    const joins = (c) => c.replace?.sections.some((x) => EDGES.test(x.replace?.deleted ?? ''));
    noted.madeCode = editor.collabPending().batch.changes.some((c) => c.block?.kind === CODE || joins(c));
  }

  // `text` as { all, atoms }: its lines, and those drawn as an atom.
  _lines(text) {
    const { atoms } = this.view.index;
    const all = text.split(EDGES).filter(Boolean);
    return { all, atoms: all.filter((s) => atomOf({ kind: PARAGRAPH, text: s, attrs: {} }, atoms)) };
  }

  settle() {
    const { view, noted } = this;
    this.noted = null;
    if (!noted || view._destroyed) return;
    if (noted.remote) {
      // Only edits of this client that the authority had not seen make a line
      // this client's to put right.
      this._ours(noted);
      if (!noted.base) return;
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
    const known = [...noted.had.atoms, ...(noted.base ? noted.base.atoms : this.seen)];
    for (const [from, to] of ranges) {
      // What an undo put back.
      const back = noted.base ? [] : this._lines(editor.text(from, to)).atoms;
      const sources = [...new Set([...known, ...back])].sort((a, b) => b.length - a.length);
      if (!sources.length) continue;
      const last = index.leafAt(to);
      for (let row = index.leafAt(from); row && row.idx <= last.idx; row = index.nextLeaf(row)) {
        // A cell of the mock is one line.
        if (!row.len || row.atom || row.loose || (index.model === 'newline' && index.cellOf(row) !== -1)) continue;
        const source = sources.find((s) => row.text.includes(s) && this._misplaced(s, row, noted));
        if (source) return { row, source };
      }
    }
    return null;
  }

  // Whether the source `s` in `row` is an atom's. It can also be text someone
  // wrote inside a line, so `s` was a whole line before the change, or is one
  // in the authority's text or in what an undo put back.
  _misplaced(s, row, { had, base, drawn, madeCode }) {
    // When the authority's text has the two in one line, somebody wrote them
    // so, or somebody else is about to part them, and with two at it the line
    // would be cut twice.
    if (s !== row.text) return !base || base.all.every((line) => line === s || !line.includes(s));
    if (drawn.some((r) => r.text === s)) return true;
    // In a code block a source is most likely an example of one.
    return !had.all.includes(s) && (row.kind !== CODE || madeCode || (!base && this.seen.has(s)));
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
