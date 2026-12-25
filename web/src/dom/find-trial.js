// A pattern somebody types into the find bar can take longer than anybody
// waits: "(\w+\s?)+$" on one paragraph of thirty words that ends in a full
// stop tries more ways to split it than there are seconds in a year. A
// pattern cannot be stopped once it runs, and on the page's own thread
// nothing else runs meanwhile: no typing, no saving, and no way out but to
// close the tab with whatever it had not sent.
//
// So a pattern that could be one of those runs in a worker first, over the
// same text. If it gets through in time, the page runs it as before. If it
// does not, the worker is ended, which a worker can be, and the bar says the
// pattern takes too long.
import { SEP_SOURCE, MAX_MATCHES } from './find-core.js';

export class Trial {
  constructor(win, { budgetMs = 5000 } = {}) {
    this.win = win;
    this.budgetMs = budgetMs;
    this._worker = null;
    this._pending = null;
    this._id = 0;
    // No workers here, or the page's policy keeps this one from loading.
    this._none = typeof win?.Worker !== 'function';
  }

  // Calls `go()` once `re` got through `raw`, or `slow()` when the time ran
  // out first. Returns what `go` returns when there is no worker to ask,
  // and else a run of the same shape: { finished, cancel() }.
  run(raw, re, go, slow) {
    this._end();
    const worker = this._spawn();
    if (!worker) return go();
    const id = ++this._id;
    let inner = null;
    const pending = {
      id,
      go: () => {
        inner = go();
      },
      timer: this.win.setTimeout(() => {
        this._end();
        slow();
      }, this.budgetMs),
    };
    this._pending = pending;
    worker.postMessage({ id, raw, source: re.source, flags: re.flags, sep: SEP_SOURCE, limit: MAX_MATCHES });
    return {
      finished: false,
      cancel: () => {
        if (this._pending === pending) this._end();
        inner?.cancel();
      },
    };
  }

  _spawn() {
    if (this._none) return null;
    if (this._worker) return this._worker;
    try {
      const worker = new this.win.Worker(new URL('./find-worker.js', import.meta.url));
      worker.onmessage = ({ data }) => {
        const pending = this._pending;
        if (!pending || data.id !== pending.id) return;
        this.win.clearTimeout(pending.timer);
        this._pending = null;
        pending.go();
      };
      // It did not load. The search goes on as it did before there was one.
      worker.onerror = () => {
        const pending = this._pending;
        this._none = true;
        this._end();
        pending?.go();
      };
      this._worker = worker;
    } catch {
      this._none = true;
    }
    return this._worker;
  }

  // Ends the trial under way, and with it the worker: it may never come back.
  _end() {
    if (!this._pending) return;
    this.win.clearTimeout(this._pending.timer);
    this._pending = null;
    this._worker?.terminate();
    this._worker = null;
  }

  dispose() {
    this._end();
    this._worker?.terminate();
    this._worker = null;
  }
}
