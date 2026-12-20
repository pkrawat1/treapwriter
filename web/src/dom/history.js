// Selections to restore on undo and redo. The core's undo() reports only a
// caret position, so the view keeps one {before, after} record per core undo
// entry. To stay aligned it has to merge typing exactly where the core does
// (Editor::coalesce_typing, mirrored by the mock's _coalesceTyping): same
// author, same kind of plain insert or delete, at the run's edge, within
// the coalescing window, and nothing structural.
export class SelectionHistory {
  constructor({ coalesceMs = 500, limit = 500 } = {}) {
    this.coalesceMs = coalesceMs;
    this.limit = limit;
    this.done = [];
    this.undone = [];
    this.run = null;
  }

  // `shape` describes a lone applyEdit ({from, to, insLen, structural});
  // anything else (marks, kinds, a grouped command) passes null and ends
  // any typing run, as it does in the core.
  record({ before, after, shape = null, author = 0, time = 0 }) {
    this.undone = [];
    let kind = null;
    if (shape && !shape.structural && shape.insLen > 0) kind = 'insert';
    else if (shape && !shape.structural && shape.to > shape.from) kind = 'delete';
    const run = this.run;
    const top = this.done[this.done.length - 1];
    const continues =
      kind &&
      top &&
      this.coalesceMs > 0 &&
      run &&
      run.author === author &&
      run.kind === kind &&
      time >= run.time &&
      time - run.time <= this.coalesceMs &&
      (kind === 'insert'
        ? shape.from === shape.to && shape.from === run.edge
        : shape.to === run.edge || shape.from === run.edge);
    if (continues) top.after = after;
    else {
      this.done.push({ before, after });
      if (this.limit > 0 && this.done.length > this.limit) this.done.shift();
    }
    this.run = kind ? { author, kind, time, edge: kind === 'insert' ? shape.from + shape.insLen : shape.from } : null;
  }

  breakRun() {
    this.run = null;
  }

  undo() {
    this.run = null;
    const r = this.done.pop() ?? null;
    if (r) this.undone.push(r);
    return r;
  }

  redo() {
    this.run = null;
    const r = this.undone.pop() ?? null;
    if (r) this.done.push(r);
    return r;
  }
}
