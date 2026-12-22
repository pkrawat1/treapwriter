// Selections to restore on undo and redo. The core's undo() reports only a
// caret position, so the view keeps one {before, after} record per core undo
// entry, under the id the core gives that entry (Editor::undo_step). Only the
// core knows which edits it merged into the last entry, which changed nothing
// and which entries a peer's change left empty.
export class SelectionHistory {
  constructor(editor, { limit = 500 } = {}) {
    this.editor = editor;
    this.limit = limit;
    this.done = [];
    this.undone = [];
    // The record the last edit made or extended, null when it changed nothing.
    this.last = null;
  }

  // Called after every edit with the selections around it.
  record({ before, after }) {
    const step = this.editor.undoStep();
    const top = this.done[this.done.length - 1];
    if (step && top?.step !== step) {
      this.undone = [];
      this.last = { before, after, step };
      this.done.push(this.last);
      if (this.limit > 0 && this.done.length > this.limit) this.done.shift();
    } else if (step && (before.anchor !== after.anchor || before.head !== after.head)) {
      this.last = top;
      top.after = after;
    } else this.last = null;
  }

  // Every position the records hold, flat, in the order remap() reads them
  // back. A remote change moves them all through one collabReceive call.
  positions() {
    const out = [];
    for (const list of [this.done, this.undone]) {
      for (const r of list) out.push(r.before.anchor, r.before.head, r.after.anchor, r.after.head);
    }
    return out;
  }

  remap(mapped) {
    let i = 0;
    const next = () => mapped[i++];
    for (const list of [this.done, this.undone]) {
      for (const r of list) {
        // `cells` marks a cell selection to bring back (cell-selection.js).
        r.before = { anchor: next(), head: next(), ...(r.before.cells && { cells: true }) };
        r.after = { anchor: next(), head: next(), ...(r.after.cells && { cells: true }) };
      }
    }
  }

  // The record of the entry the core's next undo() takes, or null when an
  // edit that went past the view made it. Call before the core's undo().
  undo() {
    const step = this.editor.undoStep();
    // Later entries have greater ids: these are gone from the core.
    while (this.done.length && this.done[this.done.length - 1].step > step) this.done.pop();
    return this._move(this.done, this.undone, step);
  }

  redo() {
    const step = this.editor.redoStep();
    while (this.undone.length && this.undone[this.undone.length - 1].step < step) this.undone.pop();
    return this._move(this.undone, this.done, step);
  }

  _move(from, to, step) {
    if (!step || from[from.length - 1]?.step !== step) return null;
    to.push(from.pop());
    return to[to.length - 1];
  }
}
