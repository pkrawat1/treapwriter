// Dragging the selected text, or an image or formula, to another place, as in
// Word and Google Docs: a drop moves it, or copies it with Alt (macOS) or Ctrl
// held, in one undo step. A line shows where it will go, also for what is
// dragged in from outside. Mount with view.use(dragMove()); without it
// nothing can be dragged out of the view.
import { deleteRange, deleteForward, deleteBackward } from './commands.js';
import { isMac } from './keymap.js';
import { PARAGRAPH } from './model.js';
import { targetBy } from './tree.js';
import { withUndoGroup } from '../undo-group.js';
import { markWas } from '../format-attrs.js';
import { rangeToClipIR, pasteIR, pastesAsPlain, withoutStruck, setKindAndAttrs } from '../clipboard-paste.js';
import { plainTextToIR } from '../clipboard-transfer.js';
import { irToText } from '../clipboard-html.js';
import { breakFits } from './breaks.js';
import { INLINE_ATTRS, blockText, breakOf } from '../clipboard-ir.js';

const TAKEN = ['text/plain', 'text/html', 'Files'];
const endOf = (row) => row.start + row.len;
const copies = (e) => (isMac() ? e.altKey : e.ctrlKey);

export function dragMove() {
  let drag = null;
  return {
    name: 'drag-move',
    init(view) {
      drag = new DragMove(view);
    },
    destroy() {
      drag?.destroy();
      drag = null;
    },
    handleAtomPress: (view, e) => drag.press(e),
    handleDragStart: (view, e) => drag.start(e),
    handleDrop: (view, e) => drag.drop(e),
  };
}

// Deletes the image or formula at [from, to) with its paragraph, which it was
// all of. Where that is the only place for a caret, it stays, empty.
export function deleteAtom(ctx, from, to) {
  deleteRange(ctx, from, to);
  const leaf = ctx.index.leafAt(from);
  if (!leaf || leaf.len || leaf.start !== from) return;
  setKindAndAttrs(ctx, from, PARAGRAPH, null);
  if (!deleteForward(ctx, from)) deleteBackward(ctx, from);
}

const clipped = (leaf, from, to) => leaf.text.slice(Math.max(0, from - leaf.start), Math.max(0, Math.min(leaf.len, to - leaf.start)));

// The marks of [from, to) that a clipboard leaves out, being of use in this
// document only: the anchor of a comment, attributes of the host's. While
// `suggesting`, not who suggested the text or its format, since the copy is
// the user's own suggestion.
function ownMarks(index, from, to, suggesting) {
  const runs = [];
  let text = '';
  for (const leaf of index.leavesIn(from, to)) {
    let at = leaf.start;
    for (const [len, , , attrs] of leaf.spans) {
      const [a, b] = [Math.max(from, at), Math.min(to, at + len, endOf(leaf))];
      at += len;
      if (b <= a || (suggesting && attrs?.del)) continue;
      const own = Object.entries(attrs ?? {}).filter(([key]) => !INLINE_ATTRS.includes(key) && !(suggesting && (key === 'ins' || markWas(key))));
      if (own.length) runs.push({ at: text.length, len: b - a, own });
      text += leaf.text.slice(a - leaf.start, b - leaf.start);
    }
  }
  return { runs, text };
}

function putMarks(ctx, from, to, { runs, text }) {
  if (!runs.length) return;
  const leaves = ctx.index.leavesIn(from, to);
  // Rows of a table come whole, so the text may not be the same.
  if (leaves.map((leaf) => clipped(leaf, from, to)).join('') !== text) return;
  let off = 0;
  for (const leaf of leaves) {
    const start = Math.max(from, leaf.start);
    const n = clipped(leaf, from, to).length;
    for (const run of runs) {
      const [a, b] = [Math.max(run.at, off), Math.min(run.at + run.len, off + n)];
      if (b <= a) continue;
      for (const [key, value] of run.own) ctx.editor.setMarkAttr(start + a - off, start + b - off, key, value, ctx.author, ctx.now());
    }
    off += n;
  }
}

class DragMove {
  constructor(view) {
    this.view = view;
    const { doc, root } = view;
    this.line = doc.createElement('div');
    this.line.className = 'tpw-drop-cursor';
    this.line.hidden = true;
    // Beside the text, never in it.
    (root.parentElement ?? doc.body).appendChild(this.line);
    this._abort = new AbortController();
    const { signal } = this._abort;
    root.addEventListener('dragover', (e) => this._over(e), { signal });
    root.addEventListener('dragleave', (e) => {
      if (!root.contains(e.relatedTarget)) this._hide();
    }, { signal });
    // After the view's own, which may not have come to this plugin.
    root.addEventListener('drop', () => this._hide(), { signal });
  }

  destroy() {
    this._end();
    this._abort.abort();
    this.line.remove();
  }

  // The view has selected the atom under the press. Letting the browser have
  // the press too makes a drag of it possible; when none comes, the browser
  // would put a caret there on release.
  press(e) {
    const { view } = this;
    e.target.closest('[data-tpw-atom]').draggable = true;
    const done = new AbortController();
    const opts = { capture: true, signal: done.signal };
    view.doc.addEventListener('mouseup', (up) => {
      done.abort();
      if (up.button === 0 && view.root.contains(targetBy(up, view.root))) up.preventDefault();
    }, opts);
    view.doc.addEventListener('dragend', () => done.abort(), opts);
    return true;
  }

  start(e) {
    const { view } = this;
    const dt = e.dataTransfer;
    if (!dt || view.composing) return false;
    view._syncSelFromDom();
    // A drag of selected text starts at its text node, and the placeholder of
    // an image has one.
    const el = e.target.nodeType === 1 ? e.target : e.target.parentElement;
    const row = el?.closest('[data-tpw-atom]') ? view._leafElFor(el)?.tpwRow : null;
    const atom = Boolean(row?.atom);
    let { from, to } = view._range();
    if (atom) {
      [from, to] = [row.start, endOf(row)];
    } else {
      // Selected cells are not text in a row.
      if (view.cells.active || from === to) return false;
      // A link outside the selection drags on its own.
      const at = view._posNear(e.clientX, e.clientY);
      if (at === null || at < from || at > to) return false;
    }
    dt.clearData();
    const ir = view._fillTransfer(dt, from, to);
    if (!ir.length) return false;
    dt.effectAllowed = view.readOnly ? 'copy' : 'copyMove';
    view.dragging = { ir, from, to, atom, seq: view.editor.changeSeq() };
    // A scroll or a peer's edit can take the dragged element out of the page,
    // which then never hears of the end. No mouse moves during a drag, except
    // that Firefox sends the move that began it, its button still down.
    this._until = new AbortController();
    for (const type of ['dragend', 'mousemove', 'mousedown']) {
      view.doc.addEventListener(type, (e) => e.type === 'mousemove' && e.buttons || this._end(), { capture: true, signal: this._until.signal });
    }
    return true;
  }

  _end() {
    this._until?.abort();
    this._until = null;
    this.view.dragging = null;
    this._hide();
  }

  // The dragged range as the document is now, or null when it is gone.
  _source() {
    const { dragging: d, editor } = this.view;
    const at = editor.mapPositions([d.from], d.seq);
    const end = editor.mapPositions([d.to], d.seq, -1);
    return at && end && end[0] > at[0] ? { from: at[0], to: end[0] } : null;
  }

  // Where a drop at this event goes: {pos, leaf, edge}, with `edge` 'top' or
  // 'bottom' when it goes beside `leaf` as a block. Null when it would change
  // nothing.
  _target(e) {
    const { view } = this;
    const pos = view._dropPos(e);
    const leaf = pos === null ? null : view._leafRowAt(pos);
    if (!leaf) return null;
    const own = view.dragging;
    if (!own) return { pos, leaf, edge: leaf.atom ? 'bottom' : null };
    const src = this._source();
    if (!src) return null;
    if (!own.atom) {
      const still = copies(e) ? pos > src.from && pos < src.to : pos >= src.from && pos <= src.to;
      return still ? null : { pos, leaf, edge: leaf.atom ? 'bottom' : null };
    }
    // An image has a paragraph to itself, so it goes between two blocks and
    // splits none (ProseMirror's dropPoint).
    if (leaf.start === src.from || !breakFits(view.index, leaf, own.ir[0])) return null;
    const r = leaf.el.getBoundingClientRect();
    const edge = e.clientY < (r.top + r.bottom) / 2 ? 'top' : 'bottom';
    if (!copies(e) && this._besideSource(src, leaf, edge)) return null;
    return { pos: edge === 'top' ? leaf.start : endOf(leaf), leaf, edge };
  }

  _besideSource(src, leaf, edge) {
    const { index } = this.view;
    const row = index.leafAt(src.from);
    const next = edge === 'top' ? index.nextLeaf(row) : index.prevLeaf(row);
    return Boolean(next) && next.start === leaf.start && index.cellOf(next) === index.cellOf(row) && leaf.len > 0;
  }

  _over(e) {
    const { view } = this;
    const dt = e.dataTransfer;
    if (!view._canEdit() || !dt || !TAKEN.some((type) => dt.types.includes(type))) {
      this._hide();
      return;
    }
    e.preventDefault();
    if (view.dragging) dt.dropEffect = copies(e) ? 'copy' : 'move';
    const at = this._target(e);
    if (at) this._show(at);
    else this._hide();
  }

  _show({ pos, leaf, edge }) {
    const { line, view } = this;
    const r = (edge ? null : view._caretRect(leaf, pos)) ?? leaf.el.getBoundingClientRect();
    line.classList.toggle('tpw-drop-block', Boolean(edge));
    line.hidden = false;
    // A page the host zooms scales the line's place and size with the text,
    // and one it shows scaled also moves what is fixed in it. A hundred
    // pixels at the corner show how much, so the line goes where `r` is.
    Object.assign(line.style, { left: '0px', top: '0px', width: '100px', height: '100px' });
    const unit = line.getBoundingClientRect();
    const margins = view.doc.defaultView.getComputedStyle(line);
    const sx = unit.width / 100 || 1;
    const sy = unit.height / 100 || 1;
    const top = edge === 'bottom' ? r.bottom : r.top;
    line.style.left = `${(r.left - unit.left) / sx + (parseFloat(margins.marginLeft) || 0)}px`;
    line.style.top = `${(top - unit.top) / sy + (parseFloat(margins.marginTop) || 0)}px`;
    line.style.width = edge ? `${r.width / sx}px` : '';
    line.style.height = edge ? '' : `${(r.bottom - r.top) / sy}px`;
  }

  _hide() {
    this.line.hidden = true;
  }

  // True when what is dropped was dragged from this view.
  drop(e) {
    if (!this.view.dragging) return false;
    const at = this._target(e);
    const src = at && this._source();
    const { atom } = this.view.dragging;
    this._end();
    if (at) this._move(src, at, atom, copies(e));
    return true;
  }

  _move({ from, to }, at, atom, copy) {
    const { view } = this;
    const { index, editor } = view;
    // Read now, since a peer may have edited it since the drag began.
    const suggesting = view._suggesting;
    let ir = rangeToClipIR(index, from, to, { keepSuggestions: suggesting, clipCells: !copy });
    if (suggesting) ir = withoutStruck(ir);
    if (pastesAsPlain(index, at.pos)) ir = plainTextToIR(irToText(ir));
    if (!ir.length) return;
    const marks = ownMarks(index, from, to, suggesting);
    view.root.focus({ preventScroll: true });
    view.cells.drop();
    // The selection undo brings back.
    view.sel = { anchor: from, head: to };
    view._run((ctx) => withUndoGroup(editor, () => {
      let { pos } = at;
      if (!copy) {
        const seq = editor.changeSeq();
        if (atom) deleteAtom(ctx, from, to);
        else deleteRange(ctx, from, to);
        [pos] = editor.mapPositions([pos], seq);
      }
      const end = pasteIR(ctx, pos, pos, ir)?.head ?? pos;
      const start = startOf(index, ir, pos, end);
      putMarks(ctx, start, end, marks);
      return { anchor: start, head: end };
    }), 'move');
  }
}

// Where what was pasted at `pos` begins, given where it ends.
function startOf(index, ir, pos, end) {
  const [first] = ir;
  if (ir.length === 1 && !first.table) {
    const start = end - blockText(first).length;
    if (index.leafAt(end)?.start <= start) return start;
  }
  const leaf = index.leafAt(pos);
  const next = leaf && leaf.len && pos >= endOf(leaf) && (first.table || first.image || breakOf(first)) ? index.nextLeaf(leaf) : null;
  return next ? next.start : Math.min(pos, end);
}
