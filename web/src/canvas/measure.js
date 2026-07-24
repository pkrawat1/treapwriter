// Memoized text measurement for the canvas renderer. canvas-editor's layout
// re-measures every string on every pass (its confirmed >30-page lag cause);
// this cache is what makes per-keystroke relayout of only-dirty blocks cheap.

const TAB_SIZE = 4;

// Canvas measureText doesn't implement CSS tab-size tab-stops; expand to the
// same 4-column stops before measuring. Logical positions elsewhere stay raw
// UTF-16 (a tab is one unit) — only pixel measurement needs this.
export function expandTabsForMeasure(text, tabSize = TAB_SIZE) {
  if (!text.includes('\t')) return text;
  let out = '';
  let col = 0;
  for (const ch of text) {
    if (ch === '\t') {
      const spaces = tabSize - (col % tabSize);
      out += ' '.repeat(spaces);
      col += spaces;
    } else {
      out += ch;
      col += 1;
    }
  }
  return out;
}

export class TextMeasurer {
  constructor(measureFn, cap = 20000) {
    this._measure = measureFn;
    this._cap = cap;
    this._cache = new Map();
  }

  get size() {
    return this._cache.size;
  }

  width(text, font) {
    // Length-prefixed so the font/text boundary is unambiguous even if the
    // theme family ever becomes a multi-word font stack.
    const key = `${font.length}:${font}${text}`;
    let w = this._cache.get(key);
    if (w === undefined) {
      w = this._measure(text, font);
      if (this._cache.size >= this._cap) {
        // Map iterates in insertion order: dropping the first half evicts the
        // oldest entries without per-hit LRU bookkeeping on the fast path.
        let n = this._cache.size >> 1;
        for (const k of this._cache.keys()) {
          this._cache.delete(k);
          if (--n <= 0) break;
        }
      }
      this._cache.set(key, w);
    }
    return w;
  }

  flush() {
    this._cache.clear();
  }
}
