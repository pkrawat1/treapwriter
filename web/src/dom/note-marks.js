// How notes (notes.js) show in the document, and the ways to and fro between a
// reference and its note.
import { REF, isEndnote, noteId } from '../notes.js';
import { insertNote, noteIndexFor, putNoteInOrder } from './note-index.js';
import { noteOf } from './model.js';
import { t } from './phrases.js';
import { addHook } from './view-hooks.js';

let made = 0;

const nameOf = (id, label) => t(isEndnote(id) ? 'note.endnote' : 'note.footnote', label);

// Draws the numbers. They belong to no block's text, so when one changes no
// block is drawn again: each reference and note that shows gets its new number.
export class NoteMarks {
  constructor(view) {
    this.view = view;
    this.index = noteIndexFor(view.editor);
    this._drawn = null;
    this._seq = -1;
    this._any = false;
    this.id = `tpw-notes-${++made}`;
    // The note added here last, and the undo step that added it.
    this._added = null;
    this._unlisten = this.index.listen(() => this.drew());
    // Not in the middle of it: whoever brought the batch still has to hear
    // where it left the carets.
    this._unhook = addHook(view, 'applyRemote', (batch, own) => !own && this._added && queueMicrotask(() => this._inOrder()));
  }

  destroy() {
    this._unlisten();
    this._unhook();
  }

  added(id) {
    this._added = { id, step: this.view.editor.undoStep() };
  }

  // A peer's batch can have a note in it that was added at the same moment
  // and stands where ours would (see putNoteInOrder).
  _inOrder() {
    const { view } = this;
    const added = this._added;
    if (!added) return;
    // Something else was done since: the note is no more only what was added.
    if (view._destroyed || view.editor.undoStep() !== added.step) return void (this._added = null);
    if (view.readOnly || view.composing || !this.index.readNow().isBehind(added.id)) return;
    const inNote = noteAt(view) === added.id;
    view._run((ctx) => {
      const row = putNoteInOrder(ctx, added.id);
      return row && inNote ? { anchor: row.start, head: row.start } : null;
    }, 'block');
  }

  // The element for one reference in the text.
  reference(id) {
    const el = this.view.doc.createElement('sup');
    el.className = 'tpw-noteref';
    el.contentEditable = 'false';
    el.dataset.tpwAtom = 'note';
    el.dataset.tpwLen = '1';
    el.dataset.tpwText = REF;
    el.dataset.note = id;
    el.setAttribute('role', 'doc-noteref');
    this._number(el);
    return el;
  }

  _number(el) {
    const { labels, notes } = this.index.shape;
    const id = el.dataset.note;
    const label = labels.get(id) ?? REF;
    if (el.textContent !== label) el.textContent = label;
    const name = notes.has(id) ? nameOf(id, label) : t('note.missing', label);
    if (el.getAttribute('aria-label') !== name) el.setAttribute('aria-label', name);
    el.classList.toggle('tpw-noteref-bare', !notes.has(id));
    // In text that can be edited the caret gets to it, and Tab writes a tab.
    if (this.view.readOnly) el.tabIndex = 0;
    else el.removeAttribute('tabindex');
  }

  // After every draw. Typing comes here too and stops at the first line that
  // finds nothing new.
  drew(all = false) {
    const { view, index } = this;
    if (view._destroyed || !index.update()) return;
    const { shape } = index;
    if (!all && shape === this._drawn && view.shapeSeq === this._seq) return;
    const renumber = all || shape !== this._drawn;
    this._drawn = shape;
    this._seq = view.shapeSeq;
    if (!shape.labels.size && !shape.notes.size && !this._any) return;
    this._any = shape.labels.size > 0 || shape.notes.size > 0;
    if (renumber) for (const el of view.root.getElementsByClassName('tpw-noteref')) this._number(el);
    let above = null;
    for (const row of view.leaves) {
      const id = noteOf(row);
      if (row.el) this._block(row.el, id, id && id !== above ? shape.labels.get(id) ?? '\u2013' : null, Boolean(id) && !above, shape.struck.has(id));
      above = id;
    }
  }

  // `number` is for the first block of a note, `first` for the first note.
  _block(el, id, number, first, struck) {
    const state = id && `${id} ${number} ${first} ${struck}`;
    if ((el.tpwNote ?? null) === state) return;
    el.tpwNote = state;
    el.classList.toggle('tpw-note', Boolean(id));
    el.classList.toggle('tpw-note-first', first);
    el.classList.toggle('tpw-note-struck', struck);
    if (number) el.dataset.noteNumber = number;
    else delete el.dataset.noteNumber;
    if (number && el.nodeName === 'P') {
      el.setAttribute('role', 'doc-footnote');
      el.setAttribute('aria-label', number === '\u2013' ? t('note.orphan') : nameOf(id, number));
    } else if (el.getAttribute('role') === 'doc-footnote') {
      el.removeAttribute('role');
      el.removeAttribute('aria-label');
    }
  }

  // For paper: each reference is a link to its note, and a note ends in one to
  // the first place that refers to it. Returns a function that undoes it.
  mark() {
    const { view } = this;
    const refs = [...view.root.getElementsByClassName('tpw-noteref')];
    if (!refs.length) return () => {};
    const undo = [];
    // What the links in the text lead to has an id already.
    const idOf = (el, id) => {
      if (!el.id) {
        el.id = `${this.id}-${id}`;
        undo.push(() => el.removeAttribute('id'));
      }
      return el.id;
    };
    const link = (to, text) => {
      const a = view.doc.createElement('a');
      a.className = 'tpw-note-link';
      a.href = `#${to}`;
      a.textContent = text;
      return a;
    };
    const notes = new Map();
    for (const row of view.leaves) {
      const id = row.el && noteOf(row);
      if (id) notes.set(id, [...(notes.get(id) ?? []), row]);
    }
    const seen = new Set();
    view.redrawing(() => {
      for (const el of refs) {
        const { note } = el.dataset;
        const rows = notes.get(note);
        if (!rows) continue;
        el.replaceChildren(link(idOf(rows[0].el, note), el.textContent));
        const end = seen.has(note) ? null : rows.findLast((r) => !r.atom)?.el;
        seen.add(note);
        if (!end) continue;
        const back = link(idOf(el, `ref-${note}`), '\u00a0\u21a9\ufe0e');
        if (end.lastChild?.nodeName === 'BR') end.lastChild.before(back);
        else end.append(back);
        undo.push(() => back.remove());
      }
    });
    return () => view.redrawing(() => {
      for (const el of refs) el.replaceChildren(el.textContent);
      for (const fn of undo) fn();
    });
  }

  // The rows of note `id`, for something that shows it elsewhere.
  rowsOf(id) {
    return this.index.readNow().note(id).map((e) => this.view.index.leafAt(e.start));
  }
}

// --- to and fro

// The reference beside the caret, the one before it first, or that a selection
// is exactly over.
export function referenceAt(view) {
  const { anchor, head } = view.getSelection();
  const from = Math.min(anchor, head);
  const refs = noteIndexFor(view.editor).readNow().refs();
  if (anchor !== head) return Math.abs(anchor - head) === 1 ? refs.find((r) => r.pos === from) ?? null : null;
  return refs.find((r) => r.pos + 1 === head) ?? refs.find((r) => r.pos === head) ?? null;
}

const noteAt = (view) => {
  const leaf = view.index.leafAt(view.getSelection().head);
  return leaf && noteOf(leaf);
};

// Goes to note `id`: behind what it says, where one writes on. One that is gone
// is there again then, empty, where the text can be edited.
export function goToNote(view, id) {
  const { index } = view.notes;
  if (!index.readNow().shape.notes.has(id) && !view.command((ctx) => (index.addMissing(ctx, id), { ...view.getSelection() }), 'block')) return false;
  const blocks = index.readNow().note(id);
  view.focus();
  view.setCaret(blocks.at(-1).end);
  view.announce(nameOf(id, index.shape.labels.get(id)), { key: 'note' });
  return true;
}

// Goes back from note `id` to the first place that refers to it.
export function goToReference(view, id) {
  const [ref] = view.notes.index.readNow().refs(id);
  if (!ref) return false;
  view.focus();
  view.setCaret(ref.pos + 1);
  if (view.readOnly) elementOf(view, ref)?.focus({ preventScroll: true });
  view.announce(t('note.back'), { key: 'note' });
  return true;
}

// The drawn element of a reference of `refs()`, or null.
export function elementOf(view, { id, pos }) {
  const leaf = view.leaves.find((r) => pos >= r.start && pos < r.start + r.len);
  if (!leaf?.el) return null;
  const same = view.notes.index.refs(id).filter((r) => r.pos >= leaf.start && r.pos < pos).length;
  return [...leaf.el.getElementsByClassName('tpw-noteref')].filter((el) => el.dataset.note === id)[same] ?? null;
}

// Adds a footnote at the caret, or behind what is selected. In a note it goes
// back to the reference, so the same keys lead there and back.
export function insertFootnote(view) {
  const id = noteAt(view);
  if (id) return goToReference(view, id);
  if (!view.command((ctx, from, to) => insertNote(ctx, from, to), 'block')) return false;
  view.notes.added(noteAt(view));
  view.announce(t('note.added', view.notes.index.shape.labels.get(noteAt(view))), { key: 'note' });
  return true;
}

export function canInsertFootnote(view) {
  return !view.readOnly && !view.cells.active;
}

// From a reference to its note, or from a note back.
export function followNote(view) {
  const ref = referenceAt(view);
  if (ref) return goToNote(view, ref.id);
  const id = noteAt(view);
  return Boolean(id) && goToReference(view, id);
}

// A click on a reference leads to the note, and one on the number of a note
// back. True when it was one.
export function noteClick(view, e) {
  if (e.button !== 0 || e.shiftKey) return false;
  const ref = e.target?.closest?.('.tpw-noteref');
  // The click that ends a drag over the number selects it.
  const { anchor, head } = view.getSelection();
  if (ref && view.root.contains(ref)) return Math.abs(anchor - head) <= 1 && goToNote(view, ref.dataset.note);
  const el = e.target?.closest?.('.tpw-note[data-note-number]');
  if (!el || !view.root.contains(el) || anchor !== head) return false;
  const box = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  // That of a list item is outside of it, and its own room is for its box.
  const room = el.nodeName === 'LI' ? 0 : parseFloat(style.paddingInlineStart) || 0;
  const inNumber = style.direction === 'rtl' ? e.clientX > box.right - room : e.clientX < box.left + room;
  return inNumber && goToReference(view, noteId(el.tpwRow?.attrs));
}

// An arrow key over a number, or back to one that ends the line before: Firefox
// steps over the place behind a number at the end of a line.
function stepOver(view, by, extend) {
  const { anchor, head } = view.getSelection();
  if (anchor !== head && !extend) return false;
  const leaf = view.index.leafAt(head);
  if (!leaf || leaf.atom || leaf.loose || !view.notes.index.shape.labels.size) return false;
  const el = view.leaves.find((r) => r.idx === leaf.idx)?.el;
  const right = Boolean(el) && getComputedStyle(el).direction === 'rtl';
  const next = head + (right ? -by : by);
  const refs = view.notes.index.readNow().refs();
  const over = refs.some((r) => r.pos === Math.min(head, next));
  const above = !over && next < leaf.start ? view.index.prevLeaf(leaf) : null;
  const end = above && refs.some((r) => r.pos === above.start + above.len - 1) ? above.start + above.len : null;
  if (!over && end === null) return false;
  view.setSelection(extend ? anchor : end ?? next, end ?? next);
  return true;
}

export const noteKeymap = {
  name: 'note-keymap',
  keymap: {
    'Mod-Alt-f': (view) => !view.readOnly && insertFootnote(view),
    'Alt-Enter': followNote,
    ArrowLeft: (view) => stepOver(view, -1, false),
    ArrowRight: (view) => stepOver(view, 1, false),
    'Shift-ArrowLeft': (view) => stepOver(view, -1, true),
    'Shift-ArrowRight': (view) => stepOver(view, 1, true),
    // Tab leads to the references of a text that cannot be edited.
    Enter: (view, e) => {
      const ref = view.readOnly && e?.target?.closest?.('.tpw-noteref');
      return Boolean(ref) && goToNote(view, ref.dataset.note);
    },
  },
};
