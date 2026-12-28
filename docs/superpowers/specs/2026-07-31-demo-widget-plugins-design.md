# Demo widget plugins — design (Track B v1: DOM islands over canvas)

**Goal:** the demo gains real rich-content UX — an editable table grid with
draggable column resize and row/column operations, math blocks, images, and
syntax-highlighted code blocks — delivered as **plugins** against the view's
existing plugin API, which grows one new capability: **DOM widget islands**
positioned over the canvas.
It supersedes the canvas spec's
deferred 2D-grid table lane.

**Decisions taken autonomously** (user delegated: fully autonomous session).

## What exists today (the seams this builds on)

- `EditorView.use(plugin)` with hooks: `inputRules`, `decorate(lineIndex,
  lineData) -> [{from,to,cls}]`, `onTransaction(view, {kind})`, keymaps.
  Three plugins ship already (markdown input rules, block input rules,
  search highlight). Decoration classes map to canvas fills via
  `registerDecorationStyle(cls, fill)`.
- `blocks(from,to)` entries are `{kind, text, spans, depth}`; TABLE/ROW are
  textless wrapper entries; stacked CELL entries follow (with the known
  duplicate-cell anomaly that `isCellDuplicate` already skips).
- The paint loop is per-entry over the visible range with per-block layout
  cache + HeightMap (variable heights, scroll anchoring) — a widget island is
  just a block range whose height comes from DOM measurement instead of
  `layoutBlock`.
- wasm API: `applyEdit`, `toggleMark`, `insertTable(pos,rows,cols)`,
  `setBlockKind`, undo groups. **No row/col table ops, no MATH/IMAGE kinds.**
- Toolbar exists in `index.html` (block select, mark buttons, search, insert
  2×2 table); wired by hand in `main.js`.

## Approaches considered

1. **Extend the existing plugin API with a widget-island capability**
   (chosen). Islands are real DOM inside the scroller — tables become a real
   `<table>`, math/images real elements; canvas keeps painting flowing text.
   Zero core/wasm changes; everything lands in `web/`.
2. Core-native first: add MATH/IMAGE kinds and row/col ops to treapwriter-core,
   then render them. Cleaner document model, but doubles scope, forces OT +
   undo + collab work in the table code that currently has a known proptest
   flake, and none of it is needed to prove the plugin surface. Deferred as a
   follow-up lane; the plugin API designed here doesn't preclude it.
3. Paint widgets on canvas (2D grid). Already rejected by the Track B
   research: enormous interaction surface (hit testing, per-cell caret, drag
   affordances) rebuilt from scratch for zero UX gain over DOM.

## Architecture

### 1. Widget islands (view.js — the one new plugin capability)

A plugin may declare `widgets: { match, create }`:

```js
widgets: {
  // Called during the measure pass, only for visible entries, in plugin
  // registration order (first claim wins). Return null to decline, {span}
  // to claim entries [i, i+span), or {span, incomplete: true} when span is
  // only a lower bound — the window was cut mid-structure and the resolver
  // keeps extending before deciding (required for a table a window-
  // truncated fetch can't yet see the end of).
  match(entries, i, view) -> { span: number, incomplete?: true } | null,
  // Called once per mounted island. Returns the instance contract.
  create(view) -> {
    el,                       // root element, position:absolute, view owns top/left
    update(data),             // {entries, firstIdx, claimKey} — refresh contents
    destroy(),                // remove listeners; view removes el
  },
}
```

View-side mechanics:

- **New DOM layer** `tpw-editor-widgets`, a child of the scroller, so islands
  scroll natively with content. Islands are positioned at
  `top: heightMap.yOfBlock(firstIdx)` in scroll coordinates, `left: 0`,
  `width: 100%` minus text padding.
- **Measure pass integration:** while walking visible entries, the view asks
  plugins for claims. Claimed ranges skip `layoutBlock` entirely; the island's
  DOM height (`el.offsetHeight`, re-checked after `update`) is written into
  the HeightMap as the height of the range's *first* block, with the remaining
  `span-1` blocks set to 0 — sums, `blockAtY`, and scroll anchoring all keep
  working unchanged.
- **Complete-structure windowing:** claims must see whole structures, but the
  visible range can cut one in half in either direction (scrolled into the
  middle of a tall table). The claim pass therefore extends its entry window:
  backward until the window starts at a structure boundary (an entry at depth
  0 that no plugin's claim from an earlier start would cover), and forward
  while a claim would run past the window's end — both in chunks, capped at
  1024 entries per claim. A claim that would exceed the cap is declined and
  the range paints as it does today (stacked text parity), so a pathological
  document degrades to the current behavior rather than a broken island.
- **Paint pass:** claimed entries are not painted (no text, no chrome); the
  canvas shows through as background behind the island.
- **Lifecycle & identity:** claim key = `${plugin.name}:${docRev}:${firstIdx}`
  — valid only within one doc revision, since indices shift under structural
  edits. After each paint, islands whose key was not claimed this pass are
  destroyed. Two exceptions keep the UX sane: (a) scrolling an island out of
  view destroys it only once fully outside the overscan band; (b) an island
  containing `document.activeElement` is never blindly destroyed — on a
  docRev bump it is *rebound*: if the same plugin claims a range at (or
  nearest to) its previous position, the existing instance is reused via
  `update()` under the new key, preserving DOM focus; if no such claim
  exists (the structure it showed is gone), it is destroyed even while
  focused. Same-block-count text edits (the keystroke hot path) keep indices
  and docRev stable — typing inside a cell never remounts its table. Plugins
  running their own structural ops (row/col rebuild) re-focus explicitly.
- **Events:** the view's `mousedown`/`dblclick` handlers on the scroller
  ignore events whose target is inside `tpw-editor-widgets` (islands own their
  interactions). While focus is inside an island, the canvas caret is not
  painted and the hidden textarea does not reclaim focus; `Escape` inside an
  island returns focus to the editor with the caret placed after the island.
- **Caret interplay (v1, conservative):** vertical caret motion and
  Home/End skip over claimed ranges the same way TABLE/ROW wrapper entries
  are skipped today; the caret rests before or after an island, never inside.
  Entering an island is by mouse (click a cell / the island) or Enter when
  the caret sits immediately before it. Backspace/Delete adjacent to an
  island first selects its whole range (painted as a selection ring on the
  island), a second press deletes the range through the normal selection
  deletion path.
- **A11y:** islands are real DOM (real `<table>`, `<img alt>`, math elements
  with `aria-label`), so they're inherently accessible; the offscreen a11y
  mirror skips claimed ranges to avoid double announcement.
- **Perf:** claims are computed over the extended entry window described
  above (backward to a structure boundary, forward to each claim's true
  span), not just the visible range — O(window) = O(viewport + cap) per
  paint, bounded regardless of document size since the window never grows
  past the 1024-entry cap in either direction; island count is
  viewport-bounded. The 10 MB doc path is unaffected — no islands, no cost.

### 2. Table plugin (`plugins/table-widget.js`) — the headline

- **Claim:** a TABLE wrapper entry claims the whole contiguous table subtree
  (ROW/CELL entries, duplicate-cell anomaly rows skipped), computed by a pure
  `tableModel(entries, i)` → `{rows, cols, cells:[{entryIdx,text}], span}`.
- **Render:** a real `<table>` — one contenteditable cell per CELL block,
  `<colgroup>` widths, hover affordances: column-resize grips between
  columns (drag to resize), `+` insert handles at row/column edges, and a
  small floating menu (delete row / delete column / delete table) for the
  focused cell.
- **Cell editing:** cells commit **per input event** via a pure
  prefix/suffix text diff (`old text` vs `cell.textContent`) mapped to one
  `applyEdit(from,to,insert)` at the cell's content range. Live attribution
  coloring, undo granularity, and the change log behave exactly like canvas
  typing. Tab/Shift-Tab move between cells; Escape exits to the canvas caret.
- **Structural ops (v1): rebuild-in-undo-group.** Core has no row/col ops, so
  insert/delete row/column reads the current grid, deletes the table's char
  range, `insertTable`s the new shape, refills cells — all inside one
  `beginUndoGroup`/`endUndoGroup` (one undo step). Trade-off, documented in
  the plugin: the rebuilt table's text is re-attributed to the acting user
  (same spirit as the PM bridge's resync policy). Core-native row/col ops
  are the follow-up that removes this.
- **Column widths** live in plugin state for the session (no document slot
  for them in v1 — noted limitation).
- The existing "Insert 2×2 table" toolbar button is replaced by the plugin's
  toolbar item (3×3 insert).

### 3. Math plugin (`plugins/math-widget.js`)

- **Claim:** a PARAGRAPH whose entire text matches `$$…$$` (span 1).
- **Render:** the LaTeX source is rendered by a small self-contained
  renderer (`plugins/math-render.js`): a pure tokenizer/parser for a LaTeX
  subset — fractions, roots, super/subscripts, greek letters and common
  operators/symbols — returning a node tree the widget builds into DOM (no
  innerHTML with user text; everything constructed and escaped). MathLive
  was considered and rejected for v1: ~0.7 MB vendored or a CDN dependency,
  and the demo must work offline; the plugin boundary is exactly where a
  MathLive-backed widget could later be swapped in.
- **Edit:** click the formula → source textarea + live preview in the
  island; commits per input by replacing the source range between the `$$`
  fences; Escape/blur closes edit mode. Toolbar item inserts `$$E = mc^2$$`.

### 4. Image plugin (`plugins/image-widget.js`)

- **Claim:** a PARAGRAPH matching `![alt](src)` or `![alt](src =W)` (span 1).
- **Render:** `<img>` (alt shown as a placeholder box when the src doesn't
  load) with a corner drag handle; releasing the drag writes the new width
  back into the text as `![alt](src =W)` — width persists in the document,
  undoes, and travels over collab like any text edit. Toolbar item inserts a
  sample image as an inline SVG data URI (offline-safe).

### 5. Code highlight plugin (`plugins/code-highlight.js`)

- CODE blocks stay canvas-painted (they're text; islands would cost the
  canvas editing path for no UX gain). Instead this plugin uses the
  *existing* `decorate()` seam, extended one notch: decoration styles may
  now be `{fill?, color?}` (a bare string stays a fill, back-compat), and
  the painter splits text runs at decoration boundaries to apply foreground
  colors. A small pure tokenizer (keywords / strings / comments / numbers,
  js-flavored) decorates visible CODE lines only. This deliberately
  exercises the second plugin axis — paint decorations — alongside islands.

### 6. Toolbar contributions (`index.html` + `main.js`)

Plugins may declare `toolbarItems: [{id, label, title, run(view)}]`;
`main.js` renders them into a new toolbar cluster and calls `run(view)` on
click. Table/math/image register their inserters there. Existing hardcoded
controls stay as they are (they already work; migrating them is churn) with
one exception: the hardcoded "Insert 2×2 table" button is removed in favor
of the table plugin's toolbar item, as noted in §2.

## Testing

Same discipline as the canvas work — logic in pure DOM-free modules,
node-tested; DOM shells thin:

- `tableModel` from entries (incl. duplicate-cell anomaly, ragged guards).
- Cell text diff (prefix/suffix delta; unicode-safe via existing utf16
  helpers; property-style fuzz against random edits).
- Math renderer: token/parse/tree snapshots for the supported subset;
  malformed input degrades to plain source text, never throws.
- Image pattern parse + width serialize round-trip.
- Code tokenizer output runs.
- View-side claim resolution: first-plugin-wins, span clamping at the
  visible-range edge, heights (first block carries, rest 0), key/docRev
  remount policy — tested against the mock editor like existing view logic.
- Existing suites stay green (`node --test web/test/*.test.mjs`,
  `cargo test --workspace` untouched by design — no Rust changes).
- Browser verification on the demo (launch config `treapwriter-demo`): insert
  each widget, edit cells, resize a column, structural ops + single undo,
  math/image editing, code highlighting, 10 MB doc + monkey unaffected
  (verified controller-run, post-plan: 10,678,298-char doc, monkey clean,
  steady-state paint 0.8–4.7 ms with plugins active — progress.md).

## Out of scope (v1)

Core MATH/IMAGE kinds and row/col ops (follow-up lane); column-width
persistence in the document; MathLive; keymap contributions from widget
plugins; collab-demo (`collab.html`) wiring of widget plugins — index.html
demo only first.

## Milestones

1. **M1** view.js widget-island capability (claims, layer, heights,
   lifecycle, focus/caret interplay) + decoration color extension.
2. **M2** table plugin (model, grid UX, cell editing, structural ops).
3. **M3** math + image plugins (renderer, patterns, edit/resize UX).
4. **M4** code highlight plugin, toolbar contributions, demo wiring, docs,
   browser verification.
