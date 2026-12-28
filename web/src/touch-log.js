// The mock's Editor::touched_since: what text changed since a caller last
// asked (crates/treapwriter-core/src/touched.rs has the reasoning).
const MAX_ENTRIES = 64;
let nextSeq = 1;

// `[from, oldLen, newLen]` splice `step`, over what `acc` left, folded into
// `acc` as one splice that covers both.
export function composeSplice(acc, step) {
  if (!acc) return step;
  const [first, oldLen, newLen] = acc;
  const [a, o, n] = step;
  const lo = Math.min(first, a);
  const hi = Math.max(first + newLen, a + o);
  const oldHi = hi - newLen + oldLen;
  return [lo, oldHi - lo, hi - lo - o + n];
}

export class TouchLog {
  constructor() {
    this.base = nextSeq++;
    this.entries = [];
    this.asked = true;
  }

  push(splice) {
    const last = this.entries[this.entries.length - 1];
    if (last && !this.asked) {
      last.splice = composeSplice(last.splice, splice);
      return;
    }
    this.asked = false;
    this.entries.push({ seq: nextSeq++, splice });
    if (this.entries.length > MAX_ENTRIES) this.base = this.entries.shift().seq;
  }

  since(seq) {
    this.asked = true;
    const now = this.entries[this.entries.length - 1]?.seq ?? this.base;
    if (seq !== this.base && !this.entries.some((e) => e.seq === seq)) return [now];
    const splice = this.entries.filter((e) => e.seq > seq).reduce((acc, e) => composeSplice(acc, e.splice), null);
    return [now, ...(splice ?? [0, 0, 0])];
  }
}
