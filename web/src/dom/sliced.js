// Time slicing for work over the whole document (search, word count). The
// generators call `pacer.due()` now and then and yield when their slice is
// spent; runSliced resumes them from a timer so a 10 MB scan never holds the
// main thread longer than one slice. Node tests drain them synchronously.
export class Pacer {
  constructor(sliceMs = 8) {
    this.sliceMs = sliceMs;
    this.last = performance.now();
  }

  reset() {
    this.last = performance.now();
  }

  due() {
    const t = performance.now();
    if (t - this.last < this.sliceMs) return false;
    this.last = t;
    return true;
  }
}

export const NEVER = { due: () => false, reset() {} };

// Runs the generator to completion in slices. The first slice runs
// synchronously, so small documents finish before this returns and callers
// need no async path for them: they check `finished` on the handle, because
// `onDone` has already run by the time the caller can store it. `cancel()`
// drops the run without calling `onDone`.
export function runSliced(gen, pacer, onDone) {
  const handle = {
    finished: false,
    cancelled: false,
    cancel() {
      this.cancelled = true;
    },
  };
  const step = () => {
    if (handle.cancelled) return;
    pacer.reset();
    const r = gen.next();
    if (r.done) {
      handle.finished = true;
      onDone(r.value);
    } else setTimeout(step, 0);
  };
  step();
  return handle;
}

export function drain(gen) {
  let r = gen.next();
  while (!r.done) r = gen.next();
  return r.value;
}
