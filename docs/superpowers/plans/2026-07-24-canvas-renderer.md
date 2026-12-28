# Canvas Renderer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace EditorView's DOM-per-block paint layer with a single viewport HTML5 canvas driven by incremental per-block layout, so keystroke and scroll cost are independent of document size.

**Architecture:** Per `docs/superpowers/specs/2026-07-24-canvas-renderer-design.md`. New pure modules under `web/src/canvas/` (TextMeasurer, HeightMap, layout engine, a11y mirror) are built TDD-first with node tests; `web/src/view.js` then swaps its paint layer to consume them, keeping the hidden-textarea input/IME path, selection model, keyboard/clipboard/plugin logic intact. Rust/wasm core is untouched — the existing `blocks()/blockAt()/blockCount()/textContent()/len()` API is sufficient.

**Tech Stack:** Plain ES modules, `node --test` (`.test.mjs` files, `node:assert/strict`), Canvas 2D API. No new dependencies.

## Global Constraints

- Green-commits-only: every commit passes `node --test web/test/*.test.mjs` (and nothing else is touched, so cargo suites stay green by construction).
- Single author (pkrawat1). No Claude co-author trailers or generated-with footers, anywhere.
- Plain, lower-case-prefix commit messages matching repo history (`web: …`).
- All public positions are UTF-16 code units. Surrogate splitting is a bug — use `snapOffSurrogate` from `web/src/utf16.js` wherever a column is derived from pixel math.
- `web/src/view.js` and everything under `web/src/canvas/` stay backend-agnostic: never import from `mock-editor.js`; duplicate needed constants (existing convention, see view.js's MARK_*/BLOCK_* comments).
- Do NOT modify anything under `crates/` and do not touch `web/src/mock-editor.js`, `web/src/composition.js`, `web/src/clipboard.js`, `web/src/utf16.js`, or `web/src/bidi.js`.
- The editor entry object shape (from `editor.blocks(first, last)`) is `{ kind: number, depth: number, text: string, spans: Array<[len, author, marks]> }`. Kinds: PARAGRAPH=0, H1..H6=1..6, QUOTE=7, CODE=8, BULLET=9, ORDERED=10, TABLE=11, ROW=12, CELL=13.
- TABLE/ROW entries are structural wrappers with no text; a CELL's own child PARAGRAPH entry (kind 0 at `depth === cellDepth + 1`, immediately after the CELL) is a duplicate and must not paint — same rule the DOM renderer used.
- Run the demo only via the Browser pane launch config `treapwriter-demo` (port 8737); never a Bash-run server.

---

### Task 1: TextMeasurer

Memoized text-width measurement — the cache canvas-editor lacked. Also becomes the new home of `expandTabsForMeasure` (currently a private helper in view.js) so layout code can share it.

**Files:**
- Create: `web/src/canvas/measure.js`
- Test: `web/test/measure.test.mjs`

**Interfaces:**
- Consumes: nothing (leaf module).
- Produces:
  - `class TextMeasurer { constructor(measureFn, cap = 20000); width(text, font): number; flush(): void; get size(): number }` where `measureFn(text, font) => number` is the raw (uncached) measurer.
  - `expandTabsForMeasure(text, tabSize = 4): string` — moved verbatim from view.js.

- [ ] **Step 1: Write the failing test**

```js
// web/test/measure.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TextMeasurer, expandTabsForMeasure } from '../src/canvas/measure.js';

function countingMeasurer() {
  const calls = [];
  const fn = (text, font) => {
    calls.push([text, font]);
    return text.length * 10;
  };
  return { fn, calls };
}

test('width: measures via the raw fn and returns its result', () => {
  const { fn } = countingMeasurer();
  const m = new TextMeasurer(fn);
  assert.equal(m.width('hello', '13px monospace'), 50);
});

test('width: repeated (text, font) pairs hit the cache — raw fn called once', () => {
  const { fn, calls } = countingMeasurer();
  const m = new TextMeasurer(fn);
  m.width('hello', '13px monospace');
  m.width('hello', '13px monospace');
  m.width('hello', '13px monospace');
  assert.equal(calls.length, 1);
});

test('width: same text under a different font is a separate cache entry', () => {
  const { fn, calls } = countingMeasurer();
  const m = new TextMeasurer(fn);
  m.width('hello', '13px monospace');
  m.width('hello', '700 20px monospace');
  assert.equal(calls.length, 2);
});

test('flush clears the cache', () => {
  const { fn, calls } = countingMeasurer();
  const m = new TextMeasurer(fn);
  m.width('hello', '13px monospace');
  m.flush();
  m.width('hello', '13px monospace');
  assert.equal(calls.length, 2);
});

test('cache is capped: exceeding cap evicts, size never exceeds cap', () => {
  const { fn } = countingMeasurer();
  const m = new TextMeasurer(fn, 10);
  for (let i = 0; i < 25; i++) m.width(`word${i}`, 'f');
  assert.ok(m.size <= 10, `size ${m.size} exceeds cap`);
  // still functional after eviction
  assert.equal(m.width('again', 'f'), 50);
});

test('expandTabsForMeasure pads tabs to 4-column stops', () => {
  assert.equal(expandTabsForMeasure('a\tb'), 'a   b');
  assert.equal(expandTabsForMeasure('abcd\tb'), 'abcd    b');
  assert.equal(expandTabsForMeasure('no tabs'), 'no tabs');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test web/test/measure.test.mjs`
Expected: FAIL — `Cannot find module '../src/canvas/measure.js'`

- [ ] **Step 3: Write the implementation**

```js
// web/src/canvas/measure.js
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
    const key = `${font}\u0000${text}`;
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test web/test/measure.test.mjs`
Expected: PASS (7 tests)

- [ ] **Step 5: Full suite + commit**

Run: `node --test web/test/*.test.mjs` — expected: all pass (139 existing + 7 new).

```bash
git add web/src/canvas/measure.js web/test/measure.test.mjs
git commit -m "web: add memoized TextMeasurer for canvas layout"
```

---

### Task 2: HeightMap

Block index ↔ y-offset mapping with estimated heights, so scroll geometry never requires whole-document layout. Chunked prefix sums (not a full Fenwick tree): splice-friendly, and O(chunks + CHUNK) queries are microseconds even at 1M blocks.

**Files:**
- Create: `web/src/canvas/heightmap.js`
- Test: `web/test/heightmap.test.mjs`

**Interfaces:**
- Consumes: nothing (leaf module).
- Produces: `class HeightMap`:
  - `constructor(count, defaultHeight)`
  - `get count(): number`
  - `totalHeight(): number`
  - `yOfBlock(i): number` — sum of heights of blocks `[0, i)`
  - `blockAtY(y): number` — index of the block containing document-space `y` (clamped to `[0, count-1]`; returns 0 for empty maps)
  - `heightOf(i): number`
  - `isMeasured(i): boolean`
  - `setMeasured(i, h): void`
  - `splice(index, removeCount, insertCount): void` — inserted blocks get `defaultHeight`, unmeasured
  - `reset(count): void` — back to all-estimates

- [ ] **Step 1: Write the failing test**

```js
// web/test/heightmap.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HeightMap } from '../src/canvas/heightmap.js';

test('fresh map: every block gets the default height', () => {
  const hm = new HeightMap(100, 22);
  assert.equal(hm.count, 100);
  assert.equal(hm.totalHeight(), 2200);
  assert.equal(hm.yOfBlock(0), 0);
  assert.equal(hm.yOfBlock(10), 220);
  assert.equal(hm.heightOf(5), 22);
  assert.equal(hm.isMeasured(5), false);
});

test('setMeasured changes one height and downstream offsets', () => {
  const hm = new HeightMap(10, 22);
  hm.setMeasured(3, 44);
  assert.equal(hm.isMeasured(3), true);
  assert.equal(hm.heightOf(3), 44);
  assert.equal(hm.yOfBlock(3), 66);
  assert.equal(hm.yOfBlock(4), 110); // 66 + 44
  assert.equal(hm.totalHeight(), 9 * 22 + 44);
});

test('blockAtY: boundaries land on the containing block', () => {
  const hm = new HeightMap(10, 22);
  assert.equal(hm.blockAtY(0), 0);
  assert.equal(hm.blockAtY(21.9), 0);
  assert.equal(hm.blockAtY(22), 1);
  assert.equal(hm.blockAtY(219), 9);
  assert.equal(hm.blockAtY(10_000), 9); // clamps past the end
  assert.equal(hm.blockAtY(-5), 0); // clamps before the start
});

test('splice: removal + insertion shifts heights and measured flags', () => {
  const hm = new HeightMap(5, 22);
  hm.setMeasured(4, 99);
  hm.splice(1, 2, 3); // remove blocks 1,2; insert 3 fresh ones
  assert.equal(hm.count, 6);
  assert.equal(hm.heightOf(1), 22);
  assert.equal(hm.isMeasured(1), false);
  assert.equal(hm.heightOf(5), 99); // old block 4 moved to index 5
  assert.equal(hm.isMeasured(5), true);
  assert.equal(hm.totalHeight(), 5 * 22 + 99);
});

test('reset returns to all-default estimates at the new count', () => {
  const hm = new HeightMap(5, 22);
  hm.setMeasured(2, 50);
  hm.reset(3);
  assert.equal(hm.count, 3);
  assert.equal(hm.totalHeight(), 66);
  assert.equal(hm.isMeasured(2), false);
});

test('empty map is safe', () => {
  const hm = new HeightMap(0, 22);
  assert.equal(hm.totalHeight(), 0);
  assert.equal(hm.blockAtY(0), 0);
});

// Property test: random ops vs a naive array model.
test('property: HeightMap matches a naive model under random ops', () => {
  let seed = 42;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const hm = new HeightMap(50, 22);
  const model = new Array(50).fill(22);
  for (let op = 0; op < 500; op++) {
    const pick = rnd(3);
    if (pick === 0 && model.length > 0) {
      const i = rnd(model.length);
      const h = 10 + rnd(90);
      hm.setMeasured(i, h);
      model[i] = h;
    } else if (pick === 1) {
      const i = rnd(model.length + 1);
      const del = rnd(Math.max(1, model.length - i + 1));
      const ins = rnd(4);
      hm.splice(i, del, ins);
      model.splice(i, del, ...new Array(ins).fill(22));
    } else if (model.length > 0) {
      const i = rnd(model.length);
      let y = 0;
      for (let j = 0; j < i; j++) y += model[j];
      assert.equal(hm.yOfBlock(i), y, `yOfBlock(${i}) at op ${op}`);
      assert.equal(hm.blockAtY(y + model[i] / 2), i, `blockAtY mid-block ${i} at op ${op}`);
    }
    let total = 0;
    for (const h of model) total += h;
    assert.equal(hm.totalHeight(), total, `total at op ${op}`);
    assert.equal(hm.count, model.length, `count at op ${op}`);
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test web/test/heightmap.test.mjs`
Expected: FAIL — `Cannot find module '../src/canvas/heightmap.js'`

- [ ] **Step 3: Write the implementation**

```js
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

  splice(index, removeCount, insertCount) {
    const inserted = new Array(insertCount).fill(this.defaultHeight);
    this._heights.splice(index, removeCount, ...inserted);
    this._measured.splice(index, removeCount, ...new Array(insertCount).fill(false));
    this._rebuildSums(Math.floor(index / CHUNK));
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test web/test/heightmap.test.mjs`
Expected: PASS (7 tests, including the 500-op property test)

- [ ] **Step 5: Full suite + commit**

Run: `node --test web/test/*.test.mjs` — expected: all pass.

```bash
git add web/src/canvas/heightmap.js web/test/heightmap.test.mjs
git commit -m "web: add chunked prefix-sum HeightMap for canvas geometry"
```

---

### Task 3: Layout engine — block styles, word wrap, rows

Pure per-block layout: kind → style resolution and text → wrapped rows, both DOM-free and driven by an injected measurer.

**Files:**
- Create: `web/src/canvas/layout.js`
- Test: `web/test/layout.test.mjs`

**Interfaces:**
- Consumes: `expandTabsForMeasure` from `./measure.js` (Task 1), `snapOffSurrogate` from `../utf16.js`.
- Produces:
  - Kind constants (exported for tests/painter): `PARAGRAPH=0 … CELL=13` (full list in Global Constraints).
  - `DEFAULT_THEME` — plain object `{ family, size, lineHeight, textPad, markerIndent, textColor, dimColor, accent, accentDim, selection, codeChip, codeBg, tombstone }` (view.js overrides colors from CSS vars at runtime; tests use the defaults).
  - `blockStyle(kind, theme) => { size, weight, italic, color, indent, lineHeight, quoteBar, codeBg, cellBorder, wrapper, marker }` — `marker` is `'•'` for BULLET, `'n.'` placeholder resolution is the painter's job (ORDERED gets `marker: 'ordered'`).
  - `fontFor(style, marks, theme) => string` — canvas font string, folding bold/italic mark bits into the block's own weight/italic.
  - `layoutBlock(entry, wrapWidth, measurer, theme) => { style, rows: [{ from, to, width }], height }` — rows index into `entry.text` in UTF-16 units; always ≥ 1 row (empty text = one empty row); wrapper kinds get exactly one empty row.

- [ ] **Step 1: Write the failing test**

```js
// web/test/layout.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TextMeasurer } from '../src/canvas/measure.js';
import {
  DEFAULT_THEME,
  blockStyle,
  fontFor,
  layoutBlock,
  PARAGRAPH,
  H1,
  QUOTE,
  CODE,
  BULLET,
  ORDERED,
  TABLE,
  ROW,
  CELL,
} from '../src/canvas/layout.js';

// 10px per char, any font — deterministic monospace world.
const measurer = new TextMeasurer((text) => text.length * 10);
const T = DEFAULT_THEME;
const entry = (text, kind = PARAGRAPH, spans = []) => ({ kind, depth: 1, text, spans });

test('blockStyle: paragraph uses base size/lineHeight, no chrome', () => {
  const s = blockStyle(PARAGRAPH, T);
  assert.equal(s.size, T.size);
  assert.equal(s.lineHeight, T.lineHeight);
  assert.equal(s.indent, 0);
  assert.ok(!s.quoteBar && !s.codeBg && !s.cellBorder && !s.wrapper && !s.marker);
});

test('blockStyle: h1 is 20px/700 with a taller line', () => {
  const s = blockStyle(H1, T);
  assert.equal(s.size, 20);
  assert.equal(s.weight, 700);
  assert.ok(s.lineHeight > T.lineHeight, 'heading rows grow with their font');
});

test('blockStyle: quote is italic + dim with a bar; code has a background', () => {
  const q = blockStyle(QUOTE, T);
  assert.equal(q.italic, true);
  assert.equal(q.quoteBar, true);
  const c = blockStyle(CODE, T);
  assert.equal(c.codeBg, true);
});

test('blockStyle: lists indent by markerIndent; bullet carries the glyph', () => {
  const b = blockStyle(BULLET, T);
  assert.equal(b.indent, T.markerIndent);
  assert.equal(b.marker, '•');
  const o = blockStyle(ORDERED, T);
  assert.equal(o.indent, T.markerIndent);
  assert.equal(o.marker, 'ordered');
});

test('blockStyle: TABLE/ROW are wrappers; CELL has a border', () => {
  assert.equal(blockStyle(TABLE, T).wrapper, true);
  assert.equal(blockStyle(ROW, T).wrapper, true);
  assert.equal(blockStyle(CELL, T).cellBorder, true);
});

test('fontFor: folds bold/italic mark bits into the block font', () => {
  const s = blockStyle(PARAGRAPH, T);
  assert.equal(fontFor(s, 0, T), `${T.size}px ${T.family}`);
  assert.equal(fontFor(s, 1, T), `600 ${T.size}px ${T.family}`); // MARK_BOLD
  assert.equal(fontFor(s, 2, T), `italic ${T.size}px ${T.family}`); // MARK_ITALIC
  const h = blockStyle(H1, T);
  assert.equal(fontFor(h, 0, T), `700 20px ${T.family}`);
  assert.equal(fontFor(h, 1, T), `700 20px ${T.family}`); // bold can't outrank 700
});

test('layoutBlock: text fitting on one row yields one row', () => {
  const l = layoutBlock(entry('hello world'), 500, measurer, T);
  assert.equal(l.rows.length, 1);
  assert.deepEqual(l.rows[0], { from: 0, to: 11, width: 110 });
  assert.equal(l.height, T.lineHeight);
});

test('layoutBlock: wraps at word boundaries', () => {
  // 200px avail = 20 chars; "aaaa bbbb cccc dddd " repeats
  const l = layoutBlock(entry('aaaa bbbb cccc dddd eeee'), 200, measurer, T);
  assert.ok(l.rows.length >= 2);
  for (const r of l.rows) {
    assert.ok(r.width <= 200 + 10, `row wider than avail: ${r.width}`);
  }
  // rows tile the text exactly: no gaps, no overlaps
  assert.equal(l.rows[0].from, 0);
  for (let i = 1; i < l.rows.length; i++) assert.equal(l.rows[i].from, l.rows[i - 1].to);
  assert.equal(l.rows[l.rows.length - 1].to, 24);
  // word-boundary break: each non-final row ends just after a space
  for (let i = 0; i < l.rows.length - 1; i++) {
    assert.equal('aaaa bbbb cccc dddd eeee'[l.rows[i].to - 1], ' ', `row ${i} breaks mid-word`);
  }
  assert.equal(l.height, l.rows.length * T.lineHeight);
});

test('layoutBlock: an unbreakable long word falls back to character wrap', () => {
  const word = 'x'.repeat(50);
  const l = layoutBlock(entry(word), 200, measurer, T);
  assert.ok(l.rows.length >= 3, `expected char wrap, got ${l.rows.length} rows`);
  assert.equal(l.rows[l.rows.length - 1].to, 50);
});

test('layoutBlock: character wrap never splits a surrogate pair', () => {
  const emoji = '😀'.repeat(30); // 60 UTF-16 units
  const l = layoutBlock(entry(emoji), 205, measurer, T); // odd budget tempts a mid-pair split
  for (const r of l.rows.slice(0, -1)) {
    assert.equal(r.to % 2, 0, `row break at ${r.to} splits a surrogate pair`);
  }
});

test('layoutBlock: empty text still yields one (empty) row', () => {
  const l = layoutBlock(entry(''), 500, measurer, T);
  assert.deepEqual(l.rows, [{ from: 0, to: 0, width: 0 }]);
  assert.equal(l.height, T.lineHeight);
});

test('layoutBlock: list indent narrows the wrap budget', () => {
  const text = 'aaaa bbbb cccc';
  const plain = layoutBlock(entry(text), 150, measurer, T);
  const listed = layoutBlock(entry(text, BULLET), 150, measurer, T);
  assert.ok(listed.rows.length >= plain.rows.length, 'indent must not widen rows');
  const wide = layoutBlock(entry(text, BULLET), 150 + T.markerIndent, measurer, T);
  assert.equal(wide.rows.length, plain.rows.length);
});

test('layoutBlock: TABLE/ROW wrappers get one empty row at base height', () => {
  for (const kind of [TABLE, ROW]) {
    const l = layoutBlock(entry('', kind), 500, measurer, T);
    assert.deepEqual(l.rows, [{ from: 0, to: 0, width: 0 }]);
    assert.equal(l.height, T.lineHeight);
  }
});

test('layoutBlock: heading rows use the heading lineHeight', () => {
  const l = layoutBlock(entry('aaaa bbbb cccc dddd eeee', H1), 200, measurer, T);
  const s = blockStyle(H1, T);
  assert.equal(l.height, l.rows.length * s.lineHeight);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test web/test/layout.test.mjs`
Expected: FAIL — `Cannot find module '../src/canvas/layout.js'`

- [ ] **Step 3: Write the implementation**

```js
// web/src/canvas/layout.js
// Pure per-block layout for the canvas renderer: kind -> style, text ->
// wrapped rows. DOM-free (injected measurer) so it's node-testable; view.js
// binds it to the real canvas measurer and CSS-derived theme. Laying out ONE
// block at a time (never the document) is the spec's core answer to
// canvas-editor's O(document)-per-keystroke relayout.
import { expandTabsForMeasure } from './measure.js';
import { snapOffSurrogate } from '../utf16.js';

// Block kinds (u8) — frozen contract, mirrors crates/treapwriter-core/src/block.rs.
// Duplicated (not imported) so the canvas modules stay backend-agnostic, same
// convention as view.js's own copies.
export const PARAGRAPH = 0;
export const H1 = 1;
export const H2 = 2;
export const H3 = 3;
export const H4 = 4;
export const H5 = 5;
export const H6 = 6;
export const QUOTE = 7;
export const CODE = 8;
export const BULLET = 9;
export const ORDERED = 10;
export const TABLE = 11;
export const ROW = 12;
export const CELL = 13;

// Marks(u8) bitflags — frozen contract, spec §10.5.
export const MARK_BOLD = 1;
export const MARK_ITALIC = 2;
export const MARK_UNDERLINE = 4;
export const MARK_CODE = 8;

// Colors are placeholders overridden from CSS custom properties at runtime
// (view.js _syncTheme); tests only rely on the metric fields.
export const DEFAULT_THEME = {
  family: 'monospace',
  size: 13,
  lineHeight: 22,
  textPad: 10,
  markerIndent: 18,
  textColor: '#e6e6e6',
  dimColor: '#9aa4b2',
  accent: '#5b9dd9',
  accentDim: 'rgba(91, 157, 217, 0.45)',
  selection: 'rgba(91, 157, 217, 0.28)',
  codeChip: 'rgba(120, 130, 150, 0.22)',
  codeBg: 'rgba(120, 130, 150, 0.14)',
};

// Same sizes/weights the DOM renderer's .tpw-blk-h1..h6 CSS used, but rows now
// grow with their font instead of being capped at 22px (the DOM renderer's
// fixed-slot limitation the HeightMap removes).
const HEADING_SIZES = [20, 18, 17, 16, 15, 14];
const HEADING_WEIGHTS = [700, 700, 700, 600, 600, 600];

export function blockStyle(kind, theme) {
  const s = {
    size: theme.size,
    weight: 0,
    italic: false,
    color: theme.textColor,
    indent: 0,
    lineHeight: theme.lineHeight,
    quoteBar: false,
    codeBg: false,
    cellBorder: false,
    wrapper: false,
    marker: null,
  };
  if (kind >= H1 && kind <= H6) {
    s.size = HEADING_SIZES[kind - H1];
    s.weight = HEADING_WEIGHTS[kind - H1];
    s.lineHeight = Math.max(theme.lineHeight, Math.round(s.size * 1.4));
    if (kind === H6) s.color = theme.dimColor;
  } else if (kind === QUOTE) {
    s.italic = true;
    s.color = theme.dimColor;
    s.quoteBar = true;
  } else if (kind === CODE) {
    s.codeBg = true;
  } else if (kind === BULLET) {
    s.indent = theme.markerIndent;
    s.marker = '•';
  } else if (kind === ORDERED) {
    s.indent = theme.markerIndent;
    s.marker = 'ordered';
  } else if (kind === TABLE || kind === ROW) {
    s.wrapper = true;
  } else if (kind === CELL) {
    s.cellBorder = true;
  }
  return s;
}

// Canvas font string for one styled segment. Bold mark = weight 600 (same as
// the DOM's .tpw-b) but never downgrades an already-heavier block weight.
export function fontFor(style, marks, theme) {
  let f = '';
  if (style.italic || marks & MARK_ITALIC) f += 'italic ';
  const weight = Math.max(style.weight, marks & MARK_BOLD ? 600 : 0);
  if (weight) f += `${weight} `;
  return `${f}${style.size}px ${theme.family}`;
}

// Longest prefix of text[from..] fitting `avail` px, preferring to break just
// after the last space; falls back to a character break (surrogate-snapped)
// for unbreakable runs. Bisection over measured slice widths: O(log n)
// measurements per row, each amortized by the TextMeasurer cache.
function breakRow(text, from, avail, font, measurer) {
  const measure = (to) => measurer.width(expandTabsForMeasure(text.slice(from, to)), font);
  if (measure(text.length) <= avail) return text.length;
  let lo = from + 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measure(mid) <= avail) lo = mid;
    else hi = mid - 1;
  }
  const sp = text.lastIndexOf(' ', lo - 1);
  if (sp >= from) return sp + 1; // break after the space; it absorbs any slack
  return Math.max(from + 1, snapOffSurrogate(text, lo));
}

export function layoutBlock(entry, wrapWidth, measurer, theme = DEFAULT_THEME) {
  const style = blockStyle(entry.kind, theme);
  if (style.wrapper || entry.text.length === 0) {
    return { style, rows: [{ from: 0, to: 0, width: 0 }], height: style.lineHeight };
  }
  const font = fontFor(style, 0, theme);
  const avail = Math.max(20, wrapWidth - style.indent);
  const rows = [];
  let from = 0;
  while (from < entry.text.length) {
    const to = breakRow(entry.text, from, avail, font, measurer);
    rows.push({
      from,
      to,
      width: measurer.width(expandTabsForMeasure(entry.text.slice(from, to)), font),
    });
    from = to;
  }
  return { style, rows, height: rows.length * style.lineHeight };
}
```

**Note on `breakRow`'s surrogate test:** with 10px-per-unit fake measurement, a 205px budget fits 20 units — an even count, so the surrogate test needs the break search itself to land mid-pair before snapping. If the test's arithmetic makes the pre-snap break land on an even boundary anyway, adjust the budget (e.g. 215) until the unsnapped break would be odd — the assertion is on the *output* being even, which must hold for any budget.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test web/test/layout.test.mjs`
Expected: PASS (14 tests)

- [ ] **Step 5: Full suite + commit**

Run: `node --test web/test/*.test.mjs` — expected: all pass.

```bash
git add web/src/canvas/layout.js web/test/layout.test.mjs
git commit -m "web: add per-block canvas layout engine (styles + word wrap)"
```

---

### Task 4: Segment merging, cell-duplicate rule, ordered-list numbering

The rendering-correctness core the user explicitly asked to have tested: authorship/mark/decoration segment merging (extracted from the DOM renderer's `_renderLineContent`), the table cell-duplicate skip rule (extracted from `_renderLines`), and real ordered-list numbering (an upgrade — the DOM renderer painted a static "1." via CSS).

**Files:**
- Modify: `web/src/canvas/layout.js` (append the three functions)
- Test: `web/test/layout.test.mjs` (append suites)

**Interfaces:**
- Consumes: kind constants from Task 3; the editor object's `blocks(first, last)` method (duck-typed — tests use a stub).
- Produces:
  - `styledSegments(entry, decos) => [{ from, to, author, marks, decoCls: string[] }]` — non-empty contiguous segments covering `[0, entry.text.length)`; `decos` is the plugin decoration list `[{ from, to, cls }]` (line-local columns).
  - `isCellDuplicate(prevEntry, entry) => boolean` — the DOM renderer's structural rule verbatim: PARAGRAPH immediately after a CELL, exactly one depth deeper.
  - `orderedStart(editor, entryIdx, cap = 1024) => number` — 1-based number for the ORDERED entry at `entryIdx`, counting the run of consecutive ORDERED entries immediately before it (bounded backward scan in chunks; a run longer than `cap` restarts at 1 — documented, not silent).

- [ ] **Step 1: Write the failing tests (append to web/test/layout.test.mjs)**

```js
import { styledSegments, isCellDuplicate, orderedStart } from '../src/canvas/layout.js';

// --- styledSegments -----------------------------------------------------------

test('styledSegments: no spans, no decos -> one plain segment', () => {
  const segs = styledSegments(entry('hello'), []);
  assert.deepEqual(segs, [{ from: 0, to: 5, author: undefined, marks: 0, decoCls: [] }]);
});

test('styledSegments: authorship spans split into runs', () => {
  const e = entry('aabbb');
  e.spans = [
    [2, 7, 0],
    [3, 9, 1],
  ];
  const segs = styledSegments(e, []);
  assert.equal(segs.length, 2);
  assert.deepEqual(segs[0], { from: 0, to: 2, author: 7, marks: 0, decoCls: [] });
  assert.deepEqual(segs[1], { from: 2, to: 5, author: 9, marks: 1, decoCls: [] });
});

test('styledSegments: decorations cut across span boundaries additively', () => {
  const e = entry('abcdef');
  e.spans = [[6, 1, 0]];
  const segs = styledSegments(e, [{ from: 2, to: 4, cls: 'tpw-search-match' }]);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs[1], { from: 2, to: 4, author: 1, marks: 0, decoCls: ['tpw-search-match'] });
  assert.deepEqual(segs[2].decoCls, []);
});

test('styledSegments: out-of-range decorations are clamped', () => {
  const segs = styledSegments(entry('abc'), [{ from: -5, to: 99, cls: 'x' }]);
  assert.equal(segs.length, 1);
  assert.deepEqual(segs[0].decoCls, ['x']);
});

test('styledSegments: empty text -> no segments', () => {
  assert.deepEqual(styledSegments(entry(''), []), []);
});

// --- isCellDuplicate ------------------------------------------------------------

test('isCellDuplicate: PARAGRAPH one deeper right after a CELL is the duplicate', () => {
  const cell = { kind: CELL, depth: 3, text: 'x', spans: [] };
  const dup = { kind: PARAGRAPH, depth: 4, text: 'x', spans: [] };
  assert.equal(isCellDuplicate(cell, dup), true);
});

test('isCellDuplicate: depth is relative — a nested table one level deeper still matches', () => {
  const cell = { kind: CELL, depth: 5, text: 'x', spans: [] };
  const dup = { kind: PARAGRAPH, depth: 6, text: 'x', spans: [] };
  assert.equal(isCellDuplicate(cell, dup), true);
});

test('isCellDuplicate: non-duplicates do not match', () => {
  const cell = { kind: CELL, depth: 3, text: 'x', spans: [] };
  assert.equal(isCellDuplicate(cell, { kind: PARAGRAPH, depth: 3, text: '', spans: [] }), false);
  assert.equal(isCellDuplicate(cell, { kind: BULLET, depth: 4, text: '', spans: [] }), false);
  assert.equal(isCellDuplicate({ kind: PARAGRAPH, depth: 3 }, { kind: PARAGRAPH, depth: 4 }), false);
  assert.equal(isCellDuplicate(null, { kind: PARAGRAPH, depth: 4 }), false);
});

// --- orderedStart ----------------------------------------------------------------

function stubEditor(kinds) {
  return {
    blocks(first, last) {
      return kinds.slice(first, last).map((kind) => ({ kind, depth: 1, text: '', spans: [] }));
    },
  };
}

test('orderedStart: first item of a run is 1', () => {
  const ed = stubEditor([PARAGRAPH, ORDERED, ORDERED, ORDERED]);
  assert.equal(orderedStart(ed, 1), 1);
});

test('orderedStart: counts the consecutive ORDERED run before the entry', () => {
  const ed = stubEditor([PARAGRAPH, ORDERED, ORDERED, ORDERED, PARAGRAPH, ORDERED]);
  assert.equal(orderedStart(ed, 2), 2);
  assert.equal(orderedStart(ed, 3), 3);
  assert.equal(orderedStart(ed, 5), 1, 'a paragraph breaks the run');
});

test('orderedStart: run starting at document top', () => {
  const ed = stubEditor([ORDERED, ORDERED]);
  assert.equal(orderedStart(ed, 0), 1);
  assert.equal(orderedStart(ed, 1), 2);
});

test('orderedStart: lookback is capped', () => {
  const kinds = new Array(2000).fill(ORDERED);
  const ed = stubEditor(kinds);
  assert.equal(orderedStart(ed, 1999, 100), 101, 'cap bounds the scan, numbering restarts');
});
```

- [ ] **Step 2: Run tests to verify the new ones fail**

Run: `node --test web/test/layout.test.mjs`
Expected: FAIL — `styledSegments` etc. not exported (Task 3 tests still pass).

- [ ] **Step 3: Write the implementation (append to web/src/canvas/layout.js)**

```js
function clampCol(n, len) {
  return Math.max(0, Math.min(len, n));
}

// Merges authorship spans (triples [len, author, marks]) with plugin
// decorations into flat styled segments — the canvas twin of the DOM
// renderer's _renderLineContent merge, minus the DOM. Decorations are always
// additive (extra classes), never replacing authorship (spec §10.5).
export function styledSegments(entry, decos) {
  const len = entry.text.length;
  if (len === 0) return [];
  const runs = [];
  if (entry.spans.length) {
    let pos = 0;
    for (const [n, author, marks] of entry.spans) {
      runs.push({ from: pos, to: pos + n, author, marks: marks | 0 });
      pos += n;
    }
  } else {
    runs.push({ from: 0, to: len, author: undefined, marks: 0 });
  }

  const cuts = new Set([0, len]);
  for (const r of runs) {
    cuts.add(r.from);
    cuts.add(r.to);
  }
  for (const d of decos) {
    cuts.add(clampCol(d.from, len));
    cuts.add(clampCol(d.to, len));
  }
  const points = [...cuts].sort((a, b) => a - b);

  const segs = [];
  let runIdx = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const from = points[i];
    const to = points[i + 1];
    if (to <= from) continue;
    while (runIdx < runs.length - 1 && runs[runIdx].to <= from) runIdx++;
    const run = runs[runIdx];
    const decoCls = [];
    for (const d of decos) if (d.from < to && d.to > from) decoCls.push(d.cls);
    segs.push({ from, to, author: run.author, marks: run.marks, decoCls });
  }
  return segs;
}

// A CELL's own child paragraph is reported as a separate entry one depth
// deeper immediately after it; painting both would double-render the cell
// text. Structural (relative-depth) detection, NOT an absolute depth check —
// a table nested inside an open block reports every depth one deeper.
export function isCellDuplicate(prevEntry, entry) {
  return (
    !!prevEntry &&
    prevEntry.kind === CELL &&
    entry.kind === PARAGRAPH &&
    entry.depth === prevEntry.depth + 1
  );
}

// 1-based list number for the ORDERED entry at entryIdx: 1 + the length of
// the consecutive ORDERED run immediately before it. Backward chunked scan,
// capped: a run longer than `cap` visibly restarts at 1 rather than paying an
// unbounded scan — the painter numbers forward within the viewport from this
// seed, so the cap is paid once per paint, not per entry.
export function orderedStart(editor, entryIdx, cap = 1024) {
  let n = 1;
  let i = entryIdx;
  const CHUNK_BACK = 64;
  while (i > 0 && entryIdx - i < cap) {
    const lo = Math.max(0, Math.max(i - CHUNK_BACK, entryIdx - cap));
    const data = editor.blocks(lo, i);
    for (let j = data.length - 1; j >= 0; j--) {
      if (data[j].kind !== ORDERED) return n;
      n++;
      if (entryIdx - (lo + j) >= cap) return n;
    }
    i = lo;
  }
  return n;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test web/test/layout.test.mjs`
Expected: PASS (all Task 3 + Task 4 tests). Check the cap test carefully — off-by-one in `orderedStart`'s cap accounting is the likely failure; the contract is: with `cap = 100`, at most 100 predecessors are counted, so the answer is 101.

- [ ] **Step 5: Full suite + commit**

Run: `node --test web/test/*.test.mjs` — expected: all pass.

```bash
git add web/src/canvas/layout.js web/test/layout.test.mjs
git commit -m "web: add segment merge, cell-duplicate rule and ordered numbering"
```

---

### Task 5: A11y mirror markup

Pure HTML-string builder for the off-screen semantic mirror (spec §6): headings/quotes/code/lists as real elements, consecutive list items grouped, everything escaped. Built before the painter so the view swap (Task 6) integrates it in one go.

**Files:**
- Create: `web/src/canvas/a11y.js`
- Test: `web/test/a11y.test.mjs`

**Interfaces:**
- Consumes: kind constants + `isCellDuplicate` from `./layout.js`.
- Produces: `mirrorMarkup(entries) => string` — semantic HTML for a window of entries.

- [ ] **Step 1: Write the failing test**

```js
// web/test/a11y.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mirrorMarkup } from '../src/canvas/a11y.js';
import { PARAGRAPH, H1, H2, QUOTE, CODE, BULLET, ORDERED, TABLE, ROW, CELL } from '../src/canvas/layout.js';

const e = (text, kind = PARAGRAPH, depth = 1) => ({ kind, depth, text, spans: [] });

test('paragraphs render as <p>', () => {
  assert.equal(mirrorMarkup([e('hello')]), '<p>hello</p>');
});

test('headings map to their levels', () => {
  assert.equal(mirrorMarkup([e('title', H1), e('sub', H2)]), '<h1>title</h1><h2>sub</h2>');
});

test('quote and code use blockquote/pre', () => {
  assert.equal(mirrorMarkup([e('q', QUOTE), e('c', CODE)]), '<blockquote>q</blockquote><pre>c</pre>');
});

test('consecutive bullets group into one <ul>; ordered into <ol>', () => {
  assert.equal(mirrorMarkup([e('a', BULLET), e('b', BULLET)]), '<ul><li>a</li><li>b</li></ul>');
  assert.equal(mirrorMarkup([e('a', ORDERED), e('b', ORDERED)]), '<ol><li>a</li><li>b</li></ol>');
});

test('a paragraph closes an open list group', () => {
  assert.equal(mirrorMarkup([e('a', BULLET), e('p'), e('b', BULLET)]), '<ul><li>a</li></ul><p>p</p><ul><li>b</li></ul>');
});

test('table entries: wrappers announce structure, cells carry text, duplicates skipped', () => {
  const entries = [
    e('', TABLE, 1),
    e('', ROW, 2),
    e('x', CELL, 3),
    e('x', PARAGRAPH, 4), // cell-duplicate — must not appear
    e('y', CELL, 3),
    e('y', PARAGRAPH, 4),
  ];
  assert.equal(
    mirrorMarkup(entries),
    '<p aria-label="table">table</p><p aria-label="table row">row</p><p aria-label="table cell">x</p><p aria-label="table cell">y</p>',
  );
});

test('text is HTML-escaped', () => {
  assert.equal(mirrorMarkup([e('<b>&"x"</b>')]), '<p>&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;</p>');
});

test('empty window renders empty string', () => {
  assert.equal(mirrorMarkup([]), '');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test web/test/a11y.test.mjs`
Expected: FAIL — `Cannot find module '../src/canvas/a11y.js'`

- [ ] **Step 3: Write the implementation**

```js
// web/src/canvas/a11y.js
// Semantic HTML for the off-screen screen-reader mirror (spec §6): canvas
// pixels are invisible to AT, so the visible window is mirrored as real
// elements. This replaces canvas-editor's announcer-only approach with actual
// structure. Table entries are linearized (label-annotated <p>s) rather than
// rebuilt as a real <table> — matching the stacked-parity rendering; a proper
// table mirror rides the future 2D-grid lane.
import { H1, H6, QUOTE, CODE, BULLET, ORDERED, TABLE, ROW, CELL, isCellDuplicate } from './layout.js';

function esc(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function mirrorMarkup(entries) {
  let out = '';
  let openList = null; // 'ul' | 'ol' | null
  let prev = null;
  for (const entry of entries) {
    const skip = isCellDuplicate(prev, entry);
    prev = entry;
    if (skip) continue;
    const wantList = entry.kind === BULLET ? 'ul' : entry.kind === ORDERED ? 'ol' : null;
    if (openList && openList !== wantList) {
      out += `</${openList}>`;
      openList = null;
    }
    if (wantList) {
      if (!openList) {
        out += `<${wantList}>`;
        openList = wantList;
      }
      out += `<li>${esc(entry.text)}</li>`;
    } else if (entry.kind >= H1 && entry.kind <= H6) {
      out += `<h${entry.kind}>${esc(entry.text)}</h${entry.kind}>`;
    } else if (entry.kind === QUOTE) {
      out += `<blockquote>${esc(entry.text)}</blockquote>`;
    } else if (entry.kind === CODE) {
      out += `<pre>${esc(entry.text)}</pre>`;
    } else if (entry.kind === TABLE) {
      out += '<p aria-label="table">table</p>';
    } else if (entry.kind === ROW) {
      out += '<p aria-label="table row">row</p>';
    } else if (entry.kind === CELL) {
      out += `<p aria-label="table cell">${esc(entry.text)}</p>`;
    } else {
      out += `<p>${esc(entry.text)}</p>`;
    }
  }
  if (openList) out += `</${openList}>`;
  return out;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test web/test/a11y.test.mjs`
Expected: PASS (8 tests)

- [ ] **Step 5: Full suite + commit**

Run: `node --test web/test/*.test.mjs` — expected: all pass.

```bash
git add web/src/canvas/a11y.js web/test/a11y.test.mjs
git commit -m "web: add semantic a11y mirror markup for the canvas renderer"
```

---

### Task 6: Swap view.js's paint layer to canvas

The integration task: replace DOM line/selection/caret rendering with the canvas painter, geometry via HeightMap, hit-testing via layout rows. Input/IME/clipboard/plugin/keyboard logic is preserved. This lands as ONE commit after browser verification (mid-swap states don't render, so there is no smaller green step).

**Files:**
- Modify: `web/src/view.js`
- Modify: `web/style.css`

**Interfaces:**
- Consumes (exact, from Tasks 1–5): `TextMeasurer`, `expandTabsForMeasure` (measure.js); `HeightMap` (heightmap.js); `DEFAULT_THEME`, `layoutBlock`, `blockStyle`, `fontFor`, `styledSegments`, `isCellDuplicate`, `orderedStart`, kind + mark constants (layout.js); `mirrorMarkup` (a11y.js).
- Produces: `EditorView` with its existing public surface unchanged — constructor signature, `refresh()`, `use()`, `toggleMark()`, `setBlockKind()`, `insertTable()`, `activeBlockKind()`, `activeMarks()`, `notifyChange()`, `getSelection()`, `getVisibleLines()`, `getVisibleRange()`, `setCaret()`, `applyRemote()`, `undo()`, `redo()`, `focus()`, `destroy()`, and the exported `blockContentStart`. Callers (`main.js`, `collab-main.js`, `bigdoc.js`, `changelog.js`, plugins) must not need changes.

**6.1 — Imports and constants.** Replace view.js's local `expandTabsForMeasure`, `MARK_*`, `BLOCK_*` definitions with imports (they are now canonical in `canvas/measure.js`/`canvas/layout.js`; view.js importing them keeps the single-definition rule without touching the backend-agnostic constraint — the canvas modules are themselves backend-agnostic). Keep `MARK_CLASSES` deleted (no CSS classes on canvas); keep `ALL_MARK_BITS` (use imported mark constants). Delete `LINE_HEIGHT` (comes from theme) but keep `OVERSCAN = 8`.

- [ ] **Step 1: Rewrite the DOM scaffold** — replace `_buildDom` and `_syncFont`:

```js
_buildDom() {
  this.container.classList.add('tpw-editor-root');
  this.container.innerHTML = '';

  // Paint surface behind, transparent scroller in front: native scrollbar +
  // wheel handling stay the browser's, the canvas just repaints per frame
  // from heightMap geometry (spec §3, viewport-canvas topology).
  this.canvasEl = document.createElement('canvas');
  this.canvasEl.className = 'tpw-editor-canvas';

  this.scrollEl = document.createElement('div');
  this.scrollEl.className = 'tpw-editor-scroll';

  this.sizerEl = document.createElement('div');
  this.sizerEl.className = 'tpw-editor-sizer';

  // Off-screen semantic mirror of the visible window (spec §6) — real
  // elements for AT, visually clipped to 1px.
  this.a11yEl = document.createElement('div');
  this.a11yEl.className = 'tpw-editor-a11y';

  this.inputEl = document.createElement('textarea');
  this.inputEl.className = 'tpw-editor-hidden-input';
  this.inputEl.setAttribute('autocomplete', 'off');
  this.inputEl.setAttribute('autocapitalize', 'off');
  this.inputEl.setAttribute('autocorrect', 'off');
  this.inputEl.setAttribute('spellcheck', 'false');
  this.inputEl.setAttribute('wrap', 'off');
  this.inputEl.setAttribute('aria-label', 'editor input');

  this.scrollEl.append(this.sizerEl, this.a11yEl, this.inputEl);
  this.container.append(this.canvasEl, this.scrollEl);

  this._ctx = this.canvasEl.getContext('2d');
  this._measureCanvas = document.createElement('canvas');
  this._measureCtx = this._measureCanvas.getContext('2d');
  this._measureFontSet = '';
  this.measurer = new TextMeasurer((text, font) => {
    if (font !== this._measureFontSet) {
      this._measureCtx.font = font;
      this._measureFontSet = font;
    }
    return this._measureCtx.measureText(text).width;
  });

  this._resizeObserver = new ResizeObserver(() => {
    if (this._resizeRaf) return;
    this._resizeRaf = requestAnimationFrame(() => {
      this._resizeRaf = null;
      this._onResize();
    });
  });
  this._resizeObserver.observe(this.container);
}

// Theme = metrics + colors the canvas needs, sourced from the same CSS custom
// properties the DOM renderer used so both demo pages keep their look.
_syncTheme() {
  const cs = getComputedStyle(this.container);
  const cssVar = (name, fallback) => (cs.getPropertyValue(name) || '').trim() || fallback;
  this._theme = {
    ...DEFAULT_THEME,
    textPad: parseFloat(cssVar('--tpw-text-pad', '10')) || 10,
    textColor: cssVar('--text', DEFAULT_THEME.textColor),
    dimColor: cssVar('--text-dim', DEFAULT_THEME.dimColor),
    accent: cssVar('--accent', DEFAULT_THEME.accent),
    accentDim: cssVar('--accent-dim', DEFAULT_THEME.accentDim),
  };
  this.lineHeight = this._theme.lineHeight; // kept: callers/tests read view.lineHeight
  this.textPad = this._theme.textPad;
}

_onResize() {
  const dpr = window.devicePixelRatio || 1;
  const w = this.container.clientWidth || 1;
  const h = this.container.clientHeight || 1;
  this.canvasEl.width = Math.max(1, Math.round(w * dpr));
  this.canvasEl.height = Math.max(1, Math.round(h * dpr));
  this.canvasEl.style.width = `${w}px`;
  this.canvasEl.style.height = `${h}px`;
  this._ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const wrapWidth = Math.max(40, w - 2 * this._theme.textPad);
  if (wrapWidth !== this._wrapWidth) {
    this._wrapWidth = wrapWidth; // width change invalidates every layout (cache keys include wrapWidth)
  }
  this.refresh();
}
```

Constructor changes: after `_buildDom()`, call `_syncTheme()` (replaces `_syncFont()` and the old `this.textPad` read); initialize `this._docRev = 0`, `this._layoutCache = new Map()`, `this._wrapWidth = 0`, `this._caretDim = false`, `this._a11yKey = ''`, `this.heightMap = new HeightMap(this.editor.blockCount(), this._theme.lineHeight)`; then `_onResize()` (which calls `refresh()`) instead of the bare `refresh()`; keep `_bindEvents()` and `_startBlink()`. Delete `this.lineHeight = LINE_HEIGHT` (now set in `_syncTheme`).

Also: `document.fonts?.addEventListener?.('loadingdone', () => { this.measurer.flush(); this._invalidateAll(); this.refresh(); })` in the constructor (spec's font-load contract); store the handler and remove it in `destroy()`.

- [ ] **Step 2: Geometry + invalidation.** Replace `_computeVisibleRange`; add `_ensureLayout`, `_invalidateAll`:

```js
_computeVisibleRange() {
  const top = this.scrollEl.scrollTop;
  const bottom = top + (this.scrollEl.clientHeight || 1);
  const count = this.editor.blockCount();
  if (count === 0) return [0, 0];
  const first = Math.max(0, this.heightMap.blockAtY(top) - this.overscan);
  const last = Math.min(count, this.heightMap.blockAtY(bottom) + 1 + this.overscan);
  return [first, Math.max(first, last)];
}

// Layout for one entry, cached by (docRev, wrapWidth). First layout of a
// block corrects its HeightMap estimate; corrections fully above the viewport
// shift scrollTop by the same delta so content doesn't visibly jump
// (spec §2 scroll anchoring).
_ensureLayout(entryIdx, entry) {
  const cached = this._layoutCache.get(entryIdx);
  if (cached && cached.rev === this._docRev && cached.wrapWidth === this._wrapWidth) {
    return cached.layout;
  }
  const e = entry ?? this.editor.blocks(entryIdx, entryIdx + 1)[0];
  const layout = layoutBlock(e, this._wrapWidth, this.measurer, this._theme);
  if (this._layoutCache.size > 4096) {
    let n = this._layoutCache.size >> 1;
    for (const k of this._layoutCache.keys()) {
      this._layoutCache.delete(k);
      if (--n <= 0) break;
    }
  }
  this._layoutCache.set(entryIdx, { rev: this._docRev, wrapWidth: this._wrapWidth, layout });
  const oldH = this.heightMap.heightOf(entryIdx);
  if (oldH !== layout.height) {
    const yBottom = this.heightMap.yOfBlock(entryIdx) + oldH;
    this.heightMap.setMeasured(entryIdx, layout.height);
    if (yBottom <= this.scrollEl.scrollTop) {
      this.scrollEl.scrollTop += layout.height - oldH;
    }
  } else if (!this.heightMap.isMeasured(entryIdx)) {
    this.heightMap.setMeasured(entryIdx, layout.height);
  }
  return layout;
}

// Coarse invalidation: anything that changed structure or styling beyond a
// same-block-count text edit. Cache rebuilds lazily for the ~viewport blocks
// only, so this stays O(viewport) work, never O(document).
_invalidateAll() {
  this._docRev++;
  this._layoutCache.clear();
  const count = this.editor.blockCount();
  if (count !== this.heightMap.count) {
    this.heightMap = new HeightMap(count, this._theme.lineHeight);
  }
}
```

`refresh()` becomes:

```js
refresh() {
  const blockCount = this.editor.blockCount();
  if (blockCount !== this.heightMap.count) this._invalidateAll();
  this._paint();
  this.onChange(
    {
      len: this.editor.len(),
      blockCount,
      lastApplyMicros: this._lastApplyMicros,
      lastRenderMs: this._lastRenderMs,
    },
    this,
  );
}
```

Invalidation call sites (each right after the editor mutation, before `refresh()`):
- `_commitEdit`: capture `const oldCount = this.editor.blockCount()` before `applyEdit`; after it, if `this.editor.blockCount() !== oldCount` → `this._invalidateAll()`; else delete the layout-cache entries for `this.editor.blockAt(from)` through `this.editor.blockAt(from + text.length)` inclusive (targeted: the keystroke hot path relayouts one block).
- `undo()`, `redo()`, `applyRemote()`, `toggleMark()` (range branch), `setBlockKind()`, `insertTable()`, `_applyPastedIR()`: `this._invalidateAll()`.

- [ ] **Step 3: The painter.** Delete `_renderLines`, `_renderLineContent`, `_renderCaretAndSelection`, `_measureWidth`; add `_paint`, `_schedulePaint`, `_measureRow`, `_locate`, `_xyFromPos`:

```js
_schedulePaint() {
  if (this._paintRaf) return;
  this._paintRaf = requestAnimationFrame(() => {
    this._paintRaf = null;
    this._paint();
  });
}

_measureRow(text, font) {
  return this.measurer.width(expandTabsForMeasure(text), font);
}

_paint() {
  const t0 = performance.now();
  const ctx = this._ctx;
  const w = this.container.clientWidth || 1;
  const h = this.container.clientHeight || 1;
  ctx.clearRect(0, 0, w, h);

  const [first, last] = this._computeVisibleRange();
  const data = this.editor.blocks(first, last);

  // Measure pass first: it can correct heights (and scrollTop, via
  // anchoring), so all y math below reads a settled heightMap.
  for (let i = 0; i < data.length; i++) this._ensureLayout(first + i, data[i]);

  const scrollTop = this.scrollEl.scrollTop;
  const { anchor, head } = this.sel;
  const selFrom = Math.min(anchor, head);
  const selTo = Math.max(anchor, head);
  const pad = this._theme.textPad;

  let orderedN = data.length && data[0].kind === ORDERED ? orderedStart(this.editor, first) : 1;
  let prevEntry = null;
  let y = this.heightMap.yOfBlock(first) - scrollTop;

  for (let i = 0; i < data.length; i++) {
    const entryIdx = first + i;
    const entry = data[i];
    const layout = this._ensureLayout(entryIdx, entry);
    const { style } = layout;
    const skip = isCellDuplicate(prevEntry, entry);
    prevEntry = entry;
    const entryTop = y;
    y += layout.height;
    if (entry.kind !== ORDERED) orderedN = 1;
    if (skip || entryTop > h || y < 0) {
      if (entry.kind === ORDERED) orderedN++;
      continue;
    }

    // --- block chrome (parity with the DOM renderer's .tpw-blk-* CSS) ---
    if (entry.kind === TABLE || entry.kind === ROW) {
      ctx.globalAlpha = entry.kind === TABLE ? 0.6 : 0.4;
      ctx.fillStyle = entry.kind === TABLE ? this._theme.accent : this._theme.accentDim;
      ctx.fillRect(0, entryTop, w, entry.kind === TABLE ? 2 : 1);
      ctx.globalAlpha = 1;
      continue;
    }
    if (style.codeBg) {
      ctx.fillStyle = this._theme.codeBg;
      ctx.fillRect(0, entryTop, w, layout.height);
    }
    if (style.quoteBar) {
      ctx.fillStyle = this._theme.accentDim;
      ctx.fillRect(0, entryTop, 3, layout.height);
    }
    if (style.cellBorder) {
      ctx.strokeStyle = this._theme.accentDim;
      ctx.lineWidth = 1;
      ctx.strokeRect(0.5, entryTop + 0.5, w - 1, layout.height - 1);
    }
    // --- list marker ---
    if (style.marker) {
      const label = style.marker === 'ordered' ? `${orderedN}.` : style.marker;
      if (entry.kind === ORDERED) orderedN++;
      ctx.fillStyle = this._theme.dimColor;
      ctx.font = fontFor(style, 0, this._theme);
      ctx.textBaseline = 'middle';
      ctx.fillText(label, pad, entryTop + style.lineHeight / 2);
    }

    // --- selection rects (behind glyphs) ---
    if (selFrom !== selTo) {
      const lineStart = blockContentStart(this.editor, entryIdx);
      const lineEnd = lineStart + entry.text.length;
      if (selFrom <= lineEnd && selTo >= lineStart) {
        const rtl = isRTLText(entry.text);
        const font = fontFor(style, 0, this._theme);
        const fromCol = Math.max(0, selFrom - lineStart);
        const toCol = Math.min(entry.text.length, selTo - lineStart);
        ctx.fillStyle = this._theme.selection;
        for (let r = 0; r < layout.rows.length; r++) {
          const row = layout.rows[r];
          const a = Math.max(fromCol, row.from);
          const b = Math.min(toCol, row.to);
          if (b < a) continue;
          const rowText = entry.text.slice(row.from, row.to);
          const mfn = (t) => this._measureRow(t, font);
          const x1 = xFromColumn(rowText, a - row.from, mfn, rtl);
          const x2 = xFromColumn(rowText, b - row.from, mfn, rtl);
          const x0 = pad + style.indent + Math.min(x1, x2);
          const trailing = selTo > lineStart + row.to ? 8 : 0;
          ctx.fillRect(
            x0,
            entryTop + r * style.lineHeight,
            Math.max(2, Math.abs(x2 - x1)) + trailing,
            style.lineHeight,
          );
        }
      }
    }

    // --- text rows: authorship bg, mark styling, decorations, glyphs ---
    const decos = this._collectDecorations(entryIdx, entry);
    const segs = styledSegments(entry, decos);
    ctx.textBaseline = 'middle';
    for (let r = 0; r < layout.rows.length; r++) {
      const row = layout.rows[r];
      const rowMidY = entryTop + r * style.lineHeight + style.lineHeight / 2;
      let x = pad + style.indent;
      for (const seg of segs) {
        const a = Math.max(seg.from, row.from);
        const b = Math.min(seg.to, row.to);
        if (b <= a) continue;
        const piece = entry.text.slice(a, b);
        const font = fontFor(style, seg.marks, this._theme);
        const width = this._measureRow(piece, font);
        const color = authorColor(seg.author);
        if (color) {
          ctx.fillStyle = colorWithAlpha(color, 0.26);
          ctx.fillRect(x, rowMidY - style.lineHeight / 2, width, style.lineHeight);
        }
        if (seg.marks & MARK_CODE) {
          ctx.fillStyle = this._theme.codeChip;
          ctx.fillRect(x, rowMidY - style.lineHeight / 2 + 2, width, style.lineHeight - 4);
        }
        for (const cls of seg.decoCls) {
          const fill = this._decorationFills[cls];
          if (fill) {
            ctx.fillStyle = fill;
            ctx.fillRect(x, rowMidY - style.lineHeight / 2 + 2, width, style.lineHeight - 4);
          }
        }
        ctx.font = font;
        ctx.fillStyle = style.color;
        ctx.fillText(expandTabsForMeasure(piece), x, rowMidY);
        if (seg.marks & MARK_UNDERLINE) {
          ctx.fillStyle = style.color;
          ctx.fillRect(x, rowMidY + style.size / 2 + 1, width, 1);
        }
        x += width;
      }
    }
  }

  // --- caret + hidden input positioning ---
  const headXY = this._xyFromPos(head);
  if (headXY && headXY.y - scrollTop > -headXY.lineHeight && headXY.y - scrollTop < h) {
    if (!this._caretDim || !this._focused()) {
      const alpha = this._focused() ? 1 : 0.35;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = this._theme.accent;
      ctx.fillRect(headXY.x, headXY.y - scrollTop, 2, headXY.lineHeight);
      ctx.globalAlpha = 1;
    }
    this.inputEl.style.top = `${headXY.y}px`;
    this.inputEl.style.left = `${headXY.x}px`;
  }

  // --- a11y mirror (only when the window or doc actually changed) ---
  const a11yKey = `${first}:${last}:${this._docRev}:${this._wrapWidth}`;
  if (a11yKey !== this._a11yKey) {
    this._a11yKey = a11yKey;
    this.a11yEl.innerHTML = mirrorMarkup(data);
  }

  this.sizerEl.style.height = `${Math.ceil(this.heightMap.totalHeight())}px`;
  this._visibleFirst = first;
  this._visibleLineData = data;
  this._lastRenderMs = performance.now() - t0;
}

_focused() {
  return this.container.classList.contains('focused');
}
```

Add `this._decorationFills = { 'tpw-search-match': 'rgba(255, 214, 51, 0.38)' }` in the constructor plus a public `registerDecorationStyle(cls, fill) { this._decorationFills[cls] = fill; }` — canvas can't resolve plugin CSS classes, so decoration classes map to fills through this registry (the search plugin's class is pre-registered; document in the commit message).

- [ ] **Step 4: Position ↔ pixel mapping.** Add `_locate`/`_xyFromPos`; rewrite `_posFromXY`, `_scrollCaretIntoView`, `_moveByLines`:

```js
// (entryIdx, rowIdx, col-in-row) for a document position. Row choice: a
// position exactly on a wrap boundary belongs to the row it starts (caret
// after the wrap point paints at the next row's left edge).
_locate(pos) {
  const entryIdx = this.editor.blockAt(pos);
  const layout = this._ensureLayout(entryIdx);
  const entry = this._lineDataFor(entryIdx) ?? this.editor.blocks(entryIdx, entryIdx + 1)[0];
  const lineStart = blockContentStart(this.editor, entryIdx);
  const col = clamp(pos - lineStart, 0, entry.text.length);
  let rowIdx = layout.rows.length - 1;
  for (let r = 0; r < layout.rows.length; r++) {
    if (col < layout.rows[r].to || (col === layout.rows[r].to && r === layout.rows.length - 1)) {
      rowIdx = r;
      break;
    }
  }
  return { entryIdx, entry, layout, lineStart, col, rowIdx };
}

// Container-space x + document-space y of a position (top of its row).
_xyFromPos(pos) {
  const { entryIdx, entry, layout, lineStart, col, rowIdx } = this._locate(pos);
  const { style } = layout;
  const row = layout.rows[rowIdx];
  const rowText = entry.text.slice(row.from, row.to);
  const font = fontFor(style, 0, this._theme);
  const mfn = (t) => this._measureRow(t, font);
  const x = this._theme.textPad + style.indent + xFromColumn(rowText, col - row.from, mfn, isRTLText(entry.text));
  const y = this.heightMap.yOfBlock(entryIdx) + rowIdx * style.lineHeight;
  return { x, y, lineHeight: style.lineHeight };
}

_posFromXY(clientX, clientY) {
  const rect = this.scrollEl.getBoundingClientRect();
  const xIn = clientX - rect.left;
  const y = clientY - rect.top + this.scrollEl.scrollTop;
  const count = this.editor.blockCount();
  if (count === 0) return 0;
  const entryIdx = clamp(this.heightMap.blockAtY(y), 0, count - 1);
  const [entry] = this.editor.blocks(entryIdx, entryIdx + 1);
  // Empty-CELL special case: preserved verbatim from the DOM renderer (see
  // the long comment there for why blockContentStart can't be used here).
  if (entry && entry.kind === CELL && entry.text === '') {
    return this._bisectBlockOpen(entryIdx) + 1;
  }
  const layout = this._ensureLayout(entryIdx, entry);
  const { style } = layout;
  const rowIdx = clamp(
    Math.floor((y - this.heightMap.yOfBlock(entryIdx)) / style.lineHeight),
    0,
    layout.rows.length - 1,
  );
  const row = layout.rows[rowIdx];
  const rowText = entry ? entry.text.slice(row.from, row.to) : '';
  const font = fontFor(style, 0, this._theme);
  const mfn = (t) => this._measureRow(t, font);
  const x = xIn - this._theme.textPad - style.indent;
  const col = row.from + columnFromX(rowText, x, mfn, isRTLText(entry?.text ?? ''));
  return blockContentStart(this.editor, entryIdx) + col;
}

_scrollCaretIntoView() {
  const { y, lineHeight } = this._xyFromPos(this.sel.head);
  const bottom = y + lineHeight;
  const viewTop = this.scrollEl.scrollTop;
  const viewBottom = viewTop + this.scrollEl.clientHeight;
  if (y < viewTop) {
    this.scrollEl.scrollTop = y;
    return true;
  }
  if (bottom > viewBottom) {
    this.scrollEl.scrollTop = bottom - this.scrollEl.clientHeight;
    return true;
  }
  return false;
}

// Up/Down now move by VISUAL rows (wrapped lines), not blocks: goalColumn is
// a visual x (incl. pad+indent) preserved across moves, matching every
// wrapping editor's behavior.
_moveByLines(dir, count, extend) {
  const { anchor, head } = this.sel;
  if (this.goalColumn === null) this.goalColumn = this._xyFromPos(head).x;
  let { entryIdx, entry, layout, rowIdx } = this._locate(head);
  let remaining = count;
  while (remaining > 0) {
    if (dir < 0) {
      if (rowIdx > 0) rowIdx--;
      else if (entryIdx > 0) {
        entryIdx--;
        entry = this.editor.blocks(entryIdx, entryIdx + 1)[0];
        layout = this._ensureLayout(entryIdx, entry);
        rowIdx = layout.rows.length - 1;
      } else break;
    } else {
      if (rowIdx < layout.rows.length - 1) rowIdx++;
      else if (entryIdx < this.editor.blockCount() - 1) {
        entryIdx++;
        entry = this.editor.blocks(entryIdx, entryIdx + 1)[0];
        layout = this._ensureLayout(entryIdx, entry);
        rowIdx = 0;
      } else break;
    }
    remaining--;
  }
  const { style } = layout;
  const row = layout.rows[rowIdx];
  const rowText = entry.text.slice(row.from, row.to);
  const font = fontFor(style, 0, this._theme);
  const mfn = (t) => this._measureRow(t, font);
  const x = this.goalColumn - this._theme.textPad - style.indent;
  const col = row.from + columnFromX(rowText, x, mfn, isRTLText(entry.text));
  const targetPos = blockContentStart(this.editor, entryIdx) + clamp(col, 0, entry.text.length);
  this.sel = { anchor: extend ? anchor : targetPos, head: targetPos };
  this._afterSelectionChange(true);
}
```

`_afterSelectionChange` calls the deleted DOM render methods; replace it with:

```js
_afterSelectionChange(keepGoalColumn = false) {
  if (!keepGoalColumn) this.goalColumn = null;
  this.stickyMarks = null; // sticky only applies to an armed empty caret; any nav/selection clears it
  this._scrollCaretIntoView();
  this._paint();
  this._restartBlink();
  this.onCaret({ ...this.sel });
}
```

Callers of `_moveByLines` (arrow up/down, PageUp/PageDown) keep their signatures — `_moveByLines(-1, 1, shift)` etc. — but drop the manual `scrollEl.scrollTop +=` line in the PageUp/PageDown branch (`_scrollCaretIntoView` inside `_afterSelectionChange` now handles variable heights correctly). `_columnFromX`/`_xFromColumn` wrapper methods and their old call sites are deleted (superseded by `_locate`/`_xyFromPos`/`_posFromXY`). `_lineDataFor`, `_lineTextAt`, `_prevBoundaryPos`, `_nextBoundaryPos`, Home/End, dblclick, `_marksAllOn`, `_runInputRules`, clipboard, `blockContentStart`, `_bisectBlockOpen` — all unchanged (they are logical-position code).

Scroll handler becomes `this._schedulePaint()`; blink becomes:

```js
_startBlink() {
  this._blinkInterval = setInterval(() => {
    this._caretDim = !this._caretDim;
    this._schedulePaint();
  }, 530);
}

_restartBlink() {
  this._caretDim = false;
  clearInterval(this._blinkInterval);
  this._startBlink();
}
```

Focus/blur handlers additionally call `this._schedulePaint()` (caret alpha depends on focus). `destroy()` additionally does `cancelAnimationFrame(this._paintRaf)` and removes the font-loadingdone listener.

- [ ] **Step 5: CSS.** In `web/style.css`:

Add:

```css
.tpw-editor-canvas {
  position: absolute;
  inset: 0;
}

.tpw-editor-scroll {
  position: absolute;
  inset: 0;
  background: transparent;
}

.tpw-editor-a11y {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
```

(`.tpw-editor-scroll` keeps its existing `overflow: auto; font-family/size/line-height` declarations — merge, don't duplicate the selector.)

Change `.tpw-editor-hidden-input`: replace `margin: 0 0 0 var(--tpw-text-pad);` with `margin: 0;` (JS now sets `left` to the full x including pad/indent).

Then verify orphaned selectors before deleting:

Run: `grep -rn 'tpw-editor-line\|tpw-editor-lines\|tpw-editor-selection\|tpw-editor-caret\|tpw-blk-\|tpw-b\b\|tpw-i\b\|tpw-u\b\|tpw-code\b' web/src web/*.html`
Expected: after the view.js rewrite, no JS/HTML references remain (the toolbar/changelog use their own classes). Delete the now-dead rules: `.tpw-editor-lines`, `.tpw-editor-line`, `.tpw-editor-selection`, `.tpw-editor-selection-rect`, `.tpw-editor-caret`, `.tpw-editor-caret.dim`, `.tpw-editor-root:not(.focused) .tpw-editor-caret`, `.tpw-b`, `.tpw-i`, `.tpw-u`, `.tpw-code`, `.tpw-search-match`, and every `.tpw-blk-*` rule. If the grep shows a live reference (e.g. changelog.js styling), keep that specific rule and note it in the commit message.

- [ ] **Step 6: Node suite must stay green**

Run: `node --test web/test/*.test.mjs`
Expected: PASS — all suites (view.js has no node tests; its consumers' tests must not break).

- [ ] **Step 7: Browser verification (the acceptance gate for this task)**

Start the demo (Browser pane, launch config `treapwriter-demo`, port 8737) and verify each; fix and re-verify on failure:

1. Page loads, text visible on canvas, `document.querySelectorAll('#editor *').length` is small (< 10) and CONSTANT while scrolling.
2. Click positions caret; typing inserts at caret; caret blinks; Backspace/Delete/Enter work across block boundaries.
3. Long paragraph wraps; caret Up/Down moves through wrapped rows; click into a wrapped row lands on the right column.
4. Mod-b/i/u apply marks — bold weight, italic slant, underline visible on canvas; authorship background colors render behind text.
5. Toolbar block kinds: H1–H3 render larger AND taller (row grows); quote shows left bar + italic dim; code block shows background.
6. **Markers:** bullet list shows `•`; ordered list shows REAL numbering `1.` `2.` `3.` that continues across items and restarts after a paragraph break (type three ordered items, a paragraph, then two more — expect 1,2,3 then 1,2).
7. **Tables:** insert a table from the toolbar — TABLE/ROW marker bars visible, cells bordered, cell text editable, clicking an empty cell lands the caret inside it, no double-rendered cell text.
8. Selection: mouse drag renders rects incl. across wrapped rows and RTL lines (paste `שלום עולם` and drag); double-click selects a word.
9. Copy/paste round-trip preserves marks/blocks (existing L5 behavior).
10. RTL: caret in a Hebrew line sits at the right edge at column 0; arrows traverse logically.
11. Resize the window: text re-wraps, no stale layout.
12. Both demo pages work: `index.html` (wasm + mock mode) and `collab.html`.
13. Screenshot proof of: a doc with headings/quote/code/bullets/ordered/table visible, and a selection active.

- [ ] **Step 8: Commit**

```bash
git add web/src/view.js web/style.css
git commit -m "web: replace DOM paint layer with incremental canvas renderer"
```

---

### Task 7: Perf verification against spec targets

**Files:**
- Modify: `docs/superpowers/specs/2026-07-24-canvas-renderer-design.md` (append a "Measured results" section)
- (No code changes expected; fix regressions if targets miss.)

**Interfaces:** Consumes the demo's existing perf HUD (`lastApplyMicros`, `lastRenderMs` via `onChange`) and `web/src/bigdoc.js`'s big-document generator.

- [ ] **Step 1: Big-doc load + first paint.** In the running demo, trigger the big-doc mode (see `web/src/bigdoc.js` / the demo toolbar). Measure from load click to first paint (performance.now() around the load call in console, or the HUD's render stat). Target: < 1s first paint on the 10M-char doc.

- [ ] **Step 2: Keystroke latency independent of size.** With the big doc loaded, click mid-document and type 20 chars. Read the HUD: `lastApplyMicros` (core) and `lastRenderMs` (paint). Target: apply+paint < 16ms per keystroke. Compare against a small doc — the two must be within noise of each other.

- [ ] **Step 3: Scroll.** Drag-scroll and wheel-scroll through the big doc. In DevTools performance panel, record 5s of continuous scrolling. Target: no frame > 32ms (allowing one-off layout-correction frames), typical frame < 16ms.

- [ ] **Step 4: Memory boundedness.** After scrolling through the whole big doc, check `view._layoutCache.size <= 4096` and DOM node count unchanged, in the console.

- [ ] **Step 5: Record + commit.** Append measured numbers (doc size, machine, each target vs actual) to the spec's new "Measured results" section. If a target misses, diagnose (likely suspects: measurer cache thrash from too-long rows → measure by word chunks; heightMap splice cost → verify `_invalidateAll` isn't running per keystroke) and fix before recording.

```bash
git add docs/superpowers/specs/2026-07-24-canvas-renderer-design.md
git commit -m "docs: record canvas renderer perf results against spec targets"
```

---

## Self-review notes (already applied)

- Spec §1 table sentence was amended (stacked-parity now, 2D grid deferred) before this plan was written; Task 6 step 7.7 tests the parity behavior.
- Ordered-marker numbering is an intentional upgrade over the DOM renderer's static `1.` CSS marker (spec M2 wording updated to match).
- `styledSegments`/`isCellDuplicate` are behavior-preserving extractions of `_renderLineContent`/`_renderLines` logic; their tests encode the old DOM behavior as the contract.
- Decoration classes → canvas fills go through `registerDecorationStyle` (new, documented in Task 6 step 3); the only built-in decoration (`tpw-search-match`) is pre-registered.
