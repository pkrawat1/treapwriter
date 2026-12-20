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
    if (!kind) {
      this.run = null;
      return;
    }
    const edge = kind === 'insert' ? shape.from + shape.insLen : shape.from;
    const start = continues && kind === 'insert' ? run.start : shape.from;
    this.run = { author, kind, time, edge, start };
  }

  // Every position the records hold, flat, in the order remap() reads them
  // back. A remote change moves them all through one collabReceive call.
  positions() {
    const out = [];
    for (const list of [this.done, this.undone]) {
      for (const r of list) out.push(r.before.anchor, r.before.head, r.after.anchor, r.after.head);
    }
    const run = this.run;
    if (run) out.push(run.start, Math.max(0, run.edge - 1), run.edge);
    return out;
  }

  // Takes positions() mapped through a remote change. The typing run has to
  // survive or end exactly where Editor::rebase_typing_run decides, or the
  // next keystroke merges in one history and not the other. The core checks
  // the steps themselves; three mapped probes see the same thing except a
  // peer's type-over inside the run, which keeps the run's length.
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
    const run = this.run;
    if (!run) return;
    const [start, beforeEdge, edge] = [next(), next(), next()];
    if (run.kind === 'insert') {
      const len = run.edge - run.start;
      const intact = beforeEdge - start === len - 1 && edge > beforeEdge;
      this.run = intact ? { ...run, start, edge: beforeEdge + 1 } : null;
    } else {
      // A delete run is a point: a peer's insert there or a delete across
      // it ends the run in the core.
      const intact = run.edge === 0 || edge - beforeEdge === 1;
      this.run = intact ? { ...run, start: edge, edge } : null;
    }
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
