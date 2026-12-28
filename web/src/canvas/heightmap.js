// web/src/canvas/heightmap.js
// Block index <-> y-offset map for the canvas renderer. Chunked prefix sums:
// heights live in one flat array; per-chunk totals make yOfBlock/blockAtY
// O(count/CHUNK + CHUNK) — microseconds at 1M blocks — while splice stays a
// plain array splice plus a partial chunk-sum rebuild. Blocks the layout
// engine hasn't touched yet carry the default (estimated) height; the painter
// corrects them lazily as they become visible (spec §2).

const CHUNK = 512;

export class HeightMap {
  constructor(count, defaultHeight) {
    this.defaultHeight = defaultHeight;
    this.reset(count);
  }

  get count() {
    return this._heights.length;
  }

  reset(count) {
    this._heights = new Array(count).fill(this.defaultHeight);
    this._measured = new Array(count).fill(false);
    this._rebuildSums(0);
  }

  _rebuildSums(fromChunk) {
    const nChunks = Math.ceil(this._heights.length / CHUNK);
    if (!this._sums || this._sums.length !== nChunks) {
      const old = this._sums;
      this._sums = new Array(nChunks);
      if (old) for (let c = 0; c < fromChunk && c < nChunks; c++) this._sums[c] = old[c];
    }
    for (let c = fromChunk; c < nChunks; c++) {
      let s = 0;
      const end = Math.min((c + 1) * CHUNK, this._heights.length);
      for (let i = c * CHUNK; i < end; i++) s += this._heights[i];
      this._sums[c] = s;
    }
  }

  totalHeight() {
    let t = 0;
    for (const s of this._sums) t += s;
    return t;
  }

  yOfBlock(i) {
    let y = 0;
    const chunk = Math.floor(i / CHUNK);
    for (let c = 0; c < chunk; c++) y += this._sums[c];
    for (let j = chunk * CHUNK; j < i; j++) y += this._heights[j];
    return y;
  }

  blockAtY(y) {
    if (this._heights.length === 0) return 0;
    if (y <= 0) return 0;
    let acc = 0;
    let c = 0;
    while (c < this._sums.length - 1 && acc + this._sums[c] <= y) {
      acc += this._sums[c];
      c++;
    }
    let i = c * CHUNK;
    while (i < this._heights.length - 1 && acc + this._heights[i] <= y) {
      acc += this._heights[i];
      i++;
    }
    return i;
  }

  heightOf(i) {
    return this._heights[i];
  }

  isMeasured(i) {
    return this._measured[i] === true;
  }

  setMeasured(i, h) {
    const chunk = Math.floor(i / CHUNK);
    this._sums[chunk] += h - this._heights[i];
    this._heights[i] = h;
    this._measured[i] = true;
  }

  // After an edit that touched blocks [first, last] (pre-edit indexes) and
  // left `newCount` blocks in all: those blocks become fresh estimates and
  // every other block keeps its measured height, which a reset would throw
  // away (shifting everything above the caret back to estimates). Returns
  // false, leaving the map alone, when the range cannot account for the
  // count change; the caller then resets.
  replaceRange(first, last, newCount) {
    const removed = last - first + 1;
    const inserted = removed + newCount - this.count;
    if (first < 0 || removed < 1 || last >= this.count || inserted < 0) return false;
    this.splice(first, removed, inserted);
    return true;
  }

  splice(index, removeCount, insertCount) {
    // concat, not splice(...spread): a spread passes every element as an
    // argument and overflows the stack past ~125k, which an undo of a
    // select-all delete on a large doc reaches.
    const tail = index + removeCount;
    this._heights = this._heights.slice(0, index)
      .concat(new Array(insertCount).fill(this.defaultHeight), this._heights.slice(tail));
    this._measured = this._measured.slice(0, index)
      .concat(new Array(insertCount).fill(false), this._measured.slice(tail));
    this._rebuildSums(Math.floor(index / CHUNK));
  }
}
