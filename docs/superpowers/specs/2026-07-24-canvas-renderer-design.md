# Canvas renderer — design

**Goal:** replace the DOM-per-block paint layer with an HTML5 canvas renderer so keystroke
latency and scroll performance are independent of document size (target: 10M-char docs),
while keeping the existing wasm core, hidden-textarea input/IME layer, and the a11y work
from L7.

**Status:** approved 2026-07-24. Supersedes the reverted first attempt (`ab1122e`,
reverted in `fdca5f6`), which proved the DOM-ceiling removal (constant ~106 nodes on a
10.6M-char doc) but was built without a layout-incrementality design.

## Decisions (locked with user)

| Fork | Decision | Rationale |
|---|---|---|
| Layout model | **Continuous scroll** | Matches current editor; pagination is not a goal. |
| Layout engine home | **JS view layer** | Layout needs `measureText`/fonts/canvas; wasm boundary chatter would eat the gains. Rust core stays the structure/OT authority. |
| Migration | **Full replacement** | Canvas replaces the DOM paint layer outright; no dual-renderer seam to maintain. |
| Canvas topology | **Single viewport canvas** | Monaco-style: one HiDPI canvas sized to the viewport + spacer div for scroll height; repaint visible rows per scroll frame. O(viewport) memory, no tile seams. |

## Reference research: Hufe921/canvas-editor

Studied as the closest open implementation of a canvas rich-text editor.

**Borrow:**
- Hidden-textarea input agent with `compositionstart/end` IME forwarding
  (`CursorAgent.ts`) — identical to our existing `composition.js` pattern; our input
  layer is kept unchanged.
- Clean pipeline separation: model mutation → layout → derived position list → paint.
  Hit-testing scans derived layout data; selection/caret paint into the same canvas as
  text.
- Recursive table layout: cell content re-runs the same layout function at cell wrap
  width; row height = max cell height.

**Explicitly do NOT copy:**
- **O(document) layout per keystroke.** `computeRowList()` re-lays-out the entire
  element list on every edit, with no dirty-range mechanism and no persistent
  `measureText` cache. Confirmed consequence: typing lag past ~30 pages
  (canvas-editor issue #1129). Its virtualization is paint-only (IntersectionObserver
  over per-page canvases); layout is never virtualized. Language or canvas alone does
  not fix this — incremental layout does.
- Bolt-on accessibility (a single `aria-live` announcer). We keep a semantic DOM
  mirror instead (see §A11y).

## Architecture

```
wasm core (structure/OT authority)
   │  blocks(from,to), blockAt, changed ranges per op
   ▼
Invalidation ──► LayoutEngine (per-block, lazy) ──► HeightMap (index ↔ y)
                       │                                 │
                       └────────────► Painter ◄──────────┘
                                        │
                     viewport <canvas> + spacer div (scroll height)

hidden <textarea> + CompositionTracker  ── unchanged input/IME path
off-screen DOM a11y mirror (visible ± overscan blocks, ARIA roles)
```

### 1. TextMeasurer + LayoutEngine (`web/src/canvas/layout.js`)

- Lays out **one block at a time**. Input: block text, marks, kind, wrap width, font
  theme. Output: `BlockLayout { rows: [{ runs, xOffsets, width, baseline }], height }`.
- `TextMeasurer` memoizes `ctx.measureText` at word granularity, keyed by
  `(text, font)`. Flushed on font-load events (with full layout invalidation).
- RTL reuses the existing measureText-based `bidi.js` (`isRTLText`, `xFromColumn`,
  `columnFromX`) unchanged. Mixed-bidi (UAX#9 run reordering) stays out of scope, as
  in the DOM renderer.
- Tables render at parity with the DOM renderer: TABLE/ROW entries paint as thin
  structural marker rows and CELL entries as bordered text rows in the same flat
  entry-index space (`blocks()`/`blockAt()`), including the cell-duplicate-paragraph
  skip rule. A true 2D grid (cells side by side, canvas-editor's recursive
  cell-width layout) changes the "entries are strictly vertical" invariant the
  HeightMap and hit-testing rely on, and is deferred to its own follow-up lane.
- Layout cache: `Map<blockIndex, { revision, wrapWidth, layout }>`, LRU-capped so
  memory is O(viewport + cap), never O(document).

### 2. HeightMap (`web/src/canvas/heightmap.js`)

The piece that makes massive docs work without ever laying out the whole document.

- Block index ↔ y-offset mapping backed by a Fenwick (prefix-sum) tree:
  `blockAtY(y)`, `yOfBlock(i)`, `totalHeight()` in O(log n);
  `updateMeasured(i, h)`, `applyEdit(dirtyRange)` in O(log n) per touched block.
- Blocks never yet laid out carry **estimated** heights
  (lineHeight × wrap-count estimate from char length). First real layout corrects the
  entry with **scroll anchoring**: the correction delta is applied to `scrollTop` when
  the corrected block is above the viewport anchor, so content never visibly jumps.

### 3. Painter (paint layer of `web/src/view.js`)

- One viewport-sized canvas, `ctx.scale(devicePixelRatio)`, backing store resized on
  container resize/dpr change. A spacer div inside the scroll container provides
  scrollbar height = `heightMap.totalHeight()`.
- Paints on a rAF-scheduled pass (coalesces scroll/edit/selection triggers):
  1. visible block range from HeightMap (± small overscan),
  2. ensure layout for those blocks (lazy — first visibility triggers layout +
     height correction),
  3. draw per block: chrome (quote bar, code background, heading sizing, list
     markers, table borders/cell backgrounds), text runs with mark styles
     (B/I/U/code), authorship colors, selection rects, caret.
- Caret blink: a 530ms interval flips visibility and schedules a paint through the
  same rAF coalescer, so no frame ever paints stale state.

### 4. Hit testing

`(x, y)` → block via `heightMap.blockAtY` → row within `BlockLayout` → column via
`bidi.js columnFromX`. Inverse path (`pos → x,y`) positions the caret and the hidden
textarea (so the IME candidate window appears at the caret). Round-trip is
property-tested (§Testing).

### 5. Input & IME — unchanged

Hidden `<textarea>` + `CompositionTracker` stay exactly as shipped in L7. The textarea
is repositioned to the caret on selection change. No contenteditable anywhere.

### 6. Accessibility

Off-screen DOM mirror (`web/src/canvas/a11y.js`): renders the visible ± overscan
blocks as semantic DOM carrying the same ARIA roles the DOM renderer used (L7 work),
synced from the same visible-range computation the painter uses. The existing live
region for announcements is kept. This replaces canvas-editor's announcer-only
approach with real structure for screen readers.

### 7. Invalidation contract

After each local or remote op:
1. Core reports the changed range (positions).
2. View maps positions → dirty block indices (bisect on `blockAt`).
3. Those layout-cache entries are dropped; the HeightMap keeps each dirty block's
   last measured height as its estimate (closer than a fresh char-count estimate)
   until the block is next laid out.
4. A paint is scheduled; visible dirty blocks re-lay-out during that paint.

Structural ops (block insert/delete, table insert) currently rebuild the HeightMap
at the new count (all heights back to estimates, corrected lazily for visible
blocks) rather than splicing the index space — a deliberate v1 simplification: the
O(count) rebuild is dominated by the core's own O(count) `rebase_replace` (see
Measured results), so splicing buys nothing until that core lane lands. The tested
`HeightMap.splice()` exists and should be wired in as part of that same follow-up.
Font-load flushes TextMeasurer and invalidates all layout. Resize (wrap-width
change) invalidates all layout but keeps measured text widths.

## Error handling

- Layout cache miss during paint → compute on demand (lazy layout is the normal path,
  not an error).
- Fonts loading late → `document.fonts.ready`/`loadingdone` flushes measurer +
  invalidates; one extra full repaint, no stale metrics.
- HeightMap estimate drift → corrected on first layout with scroll anchoring; property
  test asserts no cumulative drift after random edit sequences.

## Testing & acceptance

- **Node unit tests** (deterministic mock `measureText` with fixed char widths):
  word wrap, mark runs, RTL rows, table layout (cell wrap, row max-height),
  TextMeasurer memoization.
- **HeightMap property tests:** estimate→measured convergence; `blockAtY`/`yOfBlock`
  inverse consistency; no drift after random edit/splice sequences.
- **Hit-test round-trip property:** `posFromPoint(pointFromPos(p)) === p` for random
  positions incl. RTL and table cells.
- **Regression:** existing 139 web tests stay green (mock-editor suites untouched;
  view suites adapted to the canvas API).
- **Browser-verified perf targets** (the acceptance bar):
  - 10M-char doc: first paint < 1s;
  - keystroke-to-paint < 16ms **independent of doc size**;
  - 60fps sustained scroll;
  - DOM node count constant regardless of doc size/scroll;
  - memory bounded by viewport + LRU caps.

## Milestones

1. **M1** — TextMeasurer, LayoutEngine (text + marks), HeightMap, painter with
   selection/caret, hit testing. Plain paragraphs fully working on canvas.
2. **M2** — block chrome + tables (TABLE/ROW/CELL parity paint per §1), list
   markers (bullet glyph + real ordered numbering — an upgrade over the DOM
   renderer's static "1." marker), headings, quotes, code blocks, authorship
   colors.
3. **M3** — a11y mirror, IME browser verification, textarea caret-positioning.
4. **M4** — perf benchmarks vs the targets above; LRU tuning; final review.

Green-commits-only applies per milestone; each lands with its tests.

## Rust/WASM boundary (assessed, unchanged)

The core stays the right home for structure/OT/authorship (compact treap arenas, no GC
pauses on the typing path, one OT implementation shared client/server, cargo-speed
fuzzing). Layout stays JS because it is inseparable from browser font/canvas APIs.
The massive-doc win comes from the incremental design above, not from moving layout
across the boundary.

## Measured results (2026-07-24)

Doc: synthetic 10.68M-char / 191,814-block doc (demo's "Load 10 MB doc", `bigdoc.js`),
WASM backend. Env: macOS 26.5.2 (Darwin 25.5.0), Chromium-based automated browser
(CDP), demo served via `python3 -m http.server` (spec §7 single-editor demo).

| Target | Bar | Measured | Result |
|---|---|---|---|
| First paint, 10M-char doc | < 1s | `editor.load()`+`view.refresh()`: 439–713ms (3 runs); full click-to-paint incl. synthetic text generation: 1.1–1.5s (generation alone ~630–670ms, demo-harness-only) | PASS |
| Keystroke apply+paint, size-independent | < 16ms | small doc (~700 chars): 1.5–2.5ms; 10.68M-char doc: apply 54–58ms + render 2.2–4.1ms ≈ 57–62ms | **MISS** |
| Scroll, typical frame | < 16ms | 6.6–14.8ms across live paint frames (median ~8.3ms, n=51) | PASS |
| Scroll, no frame > 32ms | < 32ms | max observed 14.8ms | PASS |
| Layout cache size | ≤ 4096 | 2386–2989 after broad + random scroll sweeps over all 191,814 blocks | PASS |
| DOM node count | constant | 30–45 nodes under `#editor`, stable before/after full-doc scrolling | PASS |

**Keystroke MISS is core-side, not the canvas renderer**: `lastApplyMicros` wraps only
`editor.applyEdit()` (`view.js:761`); `lastRenderMs` (the paint) stays 1–4ms regardless
of doc size, so the renderer meets its half of the budget on its own. Root cause:
`BlockTree::rebase_replace` (`crates/treapwriter-core/src/block_tree.rs:128`) rebuilds its
entire `BTreeMap` on every edit — O(block count) — a documented stage-1 tradeoff
("flagged as the obvious next perf lane," block_tree.rs:12-14) predating this plan. Not
a surgical fix; tracked as a future core block-tree redesign, not this task's scope.

Caveat: the automated browser pane runs with `document.visibilityState === "hidden"`,
throttling `requestAnimationFrame` into ~2s-spaced bursts (confirmed via
`document.hidden`); inter-burst gaps were excluded and the reported frame times are the
real per-paint costs measured within bursts. Zero console errors across all runs.
