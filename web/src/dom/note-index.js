// Where the notes of a document and their references are (notes.js says how
// they are kept), what numbers they have, and what keeps the two together
// through every command. No DOM access, so node tests can run it on both
// backends.
import { NOTE_KEY, REF, isEndnote, newNoteId, noteLabels, refsIn } from '../notes.js';
import { withUndoGroup } from '../undo-group.js';
import { BlockIndex } from './block-index.js';
import { insertText } from './commands.js';
import { CODE, noteOf } from './model.js';
import { drain } from './sliced.js';

const endOf = (row) => row.start + row.len;

class NoteIndex extends BlockIndex {
  constructor(editor) {
    super(editor);
    this._shape = { refs: new Map(), notes: new Set(), labels: new Map(), struck: new Set() };
    this._sigs = [];
    this._unread = false;
  }

  // `note` is the id of the note the block is part of, `refs` are its references.
  _entry(row) {
    if (!row.leaf || row.loose) return null;
    const note = noteOf(row);
    const refs = note || row.atom ? [] : refsIn(row.text, row.spans);
    if (!note && !refs.length) return null;
    const sig = `${note ?? ''}|${refs.map((r) => r.id + (r.struck ? '-' : '') + (r.mark ?? '')).join()}`;
    return { start: row.start, end: endOf(row), note, refs, sig };
  }

  _shifted(e, d) {
    return { ...e, start: e.start + d, end: e.end + d };
  }

  // Most documents have no notes, and need not be read block by block to know.
  _loaded() {
    this._unread = !this.editor.textContent(0, this.editor.len()).includes(REF);
    if (this._unread) this._pending = [];
  }

  // Every block read, as the document is now.
  readNow() {
    if (!this.update()) this._drain();
    // Undo can bring the reference of a note back that had none when the
    // document came.
    if (this._unread && this.entries.length) {
      this._unread = false;
      this._pending = [[0, this.editor.len()]];
      this._drain();
    }
    return this;
  }

  _drain() {
    this._scan?.cancel();
    this._scan = null;
    this.pacer.last = Infinity;
    drain(this._read());
    this.pacer.reset();
    for (const fn of [...this._listeners]) fn();
  }

  // What there is, whatever it says and wherever it stands: `refs` as id -> how
  // many, `notes` as a set of ids, `labels` (see noteLabels) and `struck`, the
  // ids with no reference that is to stay. The same object as long as that is
  // the same, so typing changes nothing here.
  get shape() {
    const { entries, _sigs: sigs } = this;
    if (entries.length === sigs.length && entries.every((e, i) => e.sig === sigs[i])) return this._shape;
    this._sigs = entries.map((e) => e.sig);
    const refs = new Map();
    const live = new Set();
    for (const r of entries.flatMap((e) => e.refs)) {
      refs.set(r.id, (refs.get(r.id) ?? 0) + 1);
      if (!r.struck) live.add(r.id);
    }
    this._shape = {
      refs, notes: new Set(entries.map((e) => e.note).filter(Boolean)), labels: noteLabels(entries.flatMap((e) => e.refs)),
      struck: new Set([...refs.keys()].filter((id) => !live.has(id))),
    };
    return this._shape;
  }

  // Where the references to note `id` are, or all of them.
  refs(id = null) {
    return this.entries.flatMap((e) => e.refs.filter((r) => !id || r.id === id).map((r) => ({ ...r, pos: e.start + r.at })));
  }

  // Puts an empty note in for a reference that has none. Returns its row.
  addMissing(ctx, id) {
    const [row] = insertNoteBlocks(ctx, this.readNow().refs(id)[0].pos, isEndnote(id), ['']);
    this.editor.setBlockAttr(row.start, row.start, NOTE_KEY, id, ctx.author, ctx.now());
    return row;
  }

  // Whether the note `id` stands behind one whose reference comes later in the
  // text. Footnotes among themselves, and endnotes.
  isBehind(id) {
    const [own] = this.readNow().note(id);
    const [ref] = this.refs(id);
    if (!own || !ref) return false;
    const first = new Map();
    for (const r of this.refs()) if (!first.has(r.id)) first.set(r.id, r.pos);
    return this.entries.some((e) => e.note && e.note !== id && isEndnote(e.note) === isEndnote(id) && e.start < own.start && first.get(e.note) > ref.pos);
  }

  // The blocks of note `id`, as { start, end }.
  note(id) {
    return this.entries.filter((e) => e.note === id);
  }
}

const shared = new WeakMap();

// The one index of `editor`'s notes.
export function noteIndexFor(editor) {
  let index = shared.get(editor);
  if (!index) shared.set(editor, (index = new NoteIndex(editor)));
  return index;
}

// Where the note of a reference at `at` goes, for `insertBlocks`: the notes are
// in the order of their references, and the endnotes behind the footnotes.
function placeFor(ctx, at, endnote) {
  const { index, editor } = ctx;
  const notes = noteIndexFor(editor).readNow();
  const { notes: have } = notes.shape;
  const beside = notes.refs().filter((r) => isEndnote(r.id) === endnote && have.has(r.id));
  const before = beside.findLast((r) => r.pos < at);
  if (before) return notes.note(before.id).at(-1).end;
  const next = beside.find((r) => r.pos >= at);
  const first = next ? notes.note(next.id)[0] : endnote ? null : notes.entries.find((e) => e.note && isEndnote(e.note));
  const above = first && index.prevLeaf(index.leafAt(first.start));
  return endOf(above ?? index.lastLeaf());
}

// Puts `texts`, lines of the notes whose references are at `at`, in where those
// belong. Returns the rows they are now.
export function insertNoteBlocks(ctx, at, endnote, texts) {
  const { editor, index } = ctx;
  const start = editor.insertBlocks(placeFor(ctx, at, endnote), texts.join('\n'), ctx.author, ctx.now());
  const { idx } = index.leafAt(start);
  return index.rowsBetween(idx, idx + texts.length);
}

// The suggestion that the reference to `id` came with, or null.
export function suggestedWith(ctx, id) {
  return noteIndexFor(ctx.editor).readNow().refs(id)[0]?.ins ?? null;
}

// Puts a reference in at the end of [from, to), as Word does, and an empty note
// for it, where the caret goes. A reference in a note would have nowhere to
// lead to, and code has none.
export function insertNote(ctx, from, to, { endnote = false } = {}) {
  const { editor, index } = ctx;
  const at = Math.max(from, to);
  const leaf = index.leafAt(at);
  if (!leaf || leaf.loose || leaf.atom || leaf.kind === CODE || noteOf(leaf)) return ctx.refuse?.(leaf && noteOf(leaf) ? 'note.inNote' : 'note.notHere') ?? null;
  return withUndoGroup(editor, () => {
    const id = newNoteId(endnote);
    const { link, 'was-link': was, comment, del, ...look } = at > leaf.start ? editor.markAttrsAt(at) : {};
    insertText(ctx, at, at, REF, -1, { ...look, [NOTE_KEY]: id });
    const row = addNew(ctx, id);
    return { anchor: row.start, head: row.start };
  });
}

// The empty note of the reference to `id` that has just been put in.
function addNew(ctx, id) {
  const { editor } = ctx;
  const row = noteIndexFor(editor).addMissing(ctx, id);
  // Without it an editor from before notes would leave an empty line behind
  // where the reference is rejected.
  const ins = suggestedWith(ctx, id);
  if (ins) editor.setBlockAttr(row.start, row.start, 'ins', ins, ctx.author, ctx.now());
  return row;
}

// Two who add notes at the same moment each put theirs where it belongs, and
// where that is the same place, the server has them in the order they came.
// The one whose note `id` then stands behind the other's, though its reference
// comes first, puts it where it belongs, as part of the undo step before:
// that of adding it. Only while nothing is written in it, as a note that is
// taken out and put in again is another one to those who write in it. Returns
// its row, or null if it stays.
export function putNoteInOrder(ctx, id) {
  const { editor } = ctx;
  const notes = noteIndexFor(editor).readNow();
  const own = notes.note(id);
  if (own.length !== 1 || own[0].end > own[0].start || !notes.isBehind(id)) return null;
  editor.beginUndoGroup();
  try {
    takeNotes(ctx, new Set([id]));
    return addNew(ctx, id);
  } finally {
    editor.endUndoGroupJoined();
  }
}

// Runs `edit`, a command, and has the notes follow the references: a note goes
// when the last reference to it went, and one that went while its reference
// stayed is there again, empty. Part of the undo step of the command. Only what
// this command did counts: a peer may have deleted a reference while someone
// wrote in its note, and what they wrote stays then.
//
// `gone(n)` is told of `n` notes that went with text in them.
export function keepingNotes(ctx, edit, gone = null) {
  const { editor } = ctx;
  const notes = noteIndexFor(editor);
  const before = notes.readNow().shape;
  const result = edit();
  if (!before.refs.size) return result;
  const after = notes.readNow().shape;
  if (after === before) return result;
  const lost = [...before.refs.keys()].filter((id) => !after.refs.has(id) && after.notes.has(id));
  const bare = [...before.refs.keys()].filter((id) => before.notes.has(id) && after.refs.has(id) && !after.notes.has(id));
  if (!lost.length && !bare.length) return result;
  const seq = editor.changeSeq();
  let full = 0;
  editor.beginUndoGroup();
  try {
    full = takeNotes(ctx, new Set(lost));
    for (const id of bare) notes.addMissing(ctx, id);
  } finally {
    editor.endUndoGroupJoined();
  }
  if (full) gone?.(full);
  if (Number.isInteger(result?.caret)) return { ...result, caret: editor.mapPositions([result.caret], seq, -1)[0] };
  if (!Number.isInteger(result?.anchor)) return result;
  // A note may go in right behind the place.
  const map = (list) => editor.mapPositions(list, seq, -1);
  const [anchor, head] = map([result.anchor, result.head ?? result.anchor]);
  // The letters after the first one typed over a selection are part of its step.
  if (result.typed) editor.startTypingRun?.(...map(result.typed), ctx.author, ctx.now());
  return { ...result, anchor, head, selectOnly: false };
}

// Deletes the blocks of the notes `ids` and returns how many had text.
function takeNotes(ctx, ids) {
  const { editor, author } = ctx;
  const full = new Set();
  const runs = [];
  const gap = editor.blockModel === 'newline' ? 1 : 2;
  for (const e of noteIndexFor(editor).entries) {
    if (!ids.has(e.note)) continue;
    if (e.end > e.start) full.add(e.note);
    const last = runs[runs.length - 1];
    if (last && e.start - last.end === gap) last.end = e.end;
    else runs.push({ start: e.start, end: e.end });
  }
  for (const { start, end } of runs.reverse()) {
    if (editor.blockModel !== 'newline') editor.applyEdit(start - 1, end + 1, '', author, ctx.now());
    else editor.applyEdit(start ? start - 1 : 0, start ? end : end + 1, '', author, ctx.now());
  }
  return full.size;
}

