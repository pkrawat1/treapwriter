# Demo Widget Plugins Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Style note (deliberate deviation):** like the pm-bridge plan, tasks here specify *contracts + exact test cases* rather than complete implementations for every step. DOM widget code is shown as contracts and key algorithms; test cases carry derived expected values. Where a value must be derived from position-model semantics, the task says **derive it and BLOCK if your derivation disagrees with the plan** — never adjust an expectation to make a test pass.

**Goal:** the demo gains table/math/image widget islands and code highlighting as plugins, per `docs/superpowers/specs/2026-07-31-demo-widget-plugins-design.md` (read it first — it defines every behavior this plan implements).

**Architecture:** one new plugin capability in the view (`widgets: {match, create}` → DOM islands positioned in scroll space, heights integrated into the HeightMap), one extension to an existing capability (decoration styles gain `color`), four plugins, toolbar contributions, demo wiring. Web-only.

**Tech Stack:** plain ES modules, `node --test` (existing `web/test/*.test.mjs` conventions, mock editor as the test backend), no new dependencies, no CDN (offline-safe).

## Global Constraints

- **No Rust changes.** `crates/` and `web/pkg/` are untouched. `cargo test --workspace` must stay green anyway (run it before each commit).
- **Green commits only:** every commit passes `cargo test --workspace` AND `node --test web/test/*.test.mjs`.
- **Commit messages:** plain, `web:` prefix, no Claude attribution of any kind.
- **Back-compat:** the existing plugin API (`inputRules`, `decorate`, `onTransaction`, `keymap`, string-valued `registerDecorationStyle`) and all three existing plugins keep working unchanged.
- **Never run dev servers via Bash.** Browser verification only through the Browser-pane launch config `treapwriter-demo` (port 8737).
- **Perf invariant:** nothing added may do O(document) work per paint or per keystroke — claims, decorations, and widgets are viewport-scoped.
- Block kinds / marks constants: import from `web/src/canvas/layout.js` (PARAGRAPH=0 … CELL=13, MARK_*), never re-declare new copies in new files.
- `blocks()` entries are `{kind, text, spans, depth}`; TABLE/ROW wrappers are textless; a CELL entry is followed by a duplicate PARAGRAPH entry one depth deeper (skip rule: `isCellDuplicate` in layout.js).

---

### Task 1: Claim resolver (`claims.js`)

**Files:**
- Create: `web/src/canvas/claims.js`
- Test: `web/test/claims.test.mjs`

**Interfaces:**
- Consumes: `editor.blocks(from, to)`, `editor.blockCount()` (mock editor in tests).
- Produces (Tasks 2, 3, 7, 9, 10 rely on these exact names):

```js
// claims.js
export function claimKey(name, docRev, firstIdx) { return `${name}:${docRev}:${firstIdx}`; }

// Resolve widget claims over (at least) the visible entry range [first, last).
// plugins: the view's plugin list — only entries with a `widgets` object participate.
// matchCtx: opaque 3rd arg passed through to match() (the view at runtime).
// Returns { windowFirst, entries, starts, covered }:
//   windowFirst: absolute entry index of entries[0] after backward extension
//   entries:     the fetched entry window (array of block entries)
//   starts:      Map<absoluteIdx, {name, span, key, firstIdx}> — claim starts
//   covered:     Set<absoluteIdx> — every entry index inside any claim
export function resolveClaims({ editor, first, last, plugins, docRev, matchCtx = null, cap = 1024 })
```

**Algorithm (implement exactly):**
1. Fetch `entries = editor.blocks(first, last)`, `windowFirst = first`.
2. **Backward extension:** while `windowFirst > 0` and `entries[0].depth > 0`, prepend `editor.blocks(max(0, windowFirst-64), windowFirst)` and lower `windowFirst`; stop after 1024 prepended entries (give up extending, proceed — a claim needing more is declined by the forward cap anyway).
3. **Forward scan:** walk `i` over `entries`. At each index not already covered, offer to each plugin **in registration order**: `p.widgets.match(entries, i, matchCtx)`. First non-null `{span}` wins.
   - `span < 1` → ignore (treat as decline).
   - While `i + span > entries.length` and `windowFirst + entries.length < editor.blockCount()`: append `editor.blocks(...)` in 64-entry chunks, **re-running match** after each append (a table's true span is only knowable from complete entries), stopping when the returned span fits or the claim's span would exceed `cap` — then **decline** (skip index `i`, no claim).
   - Accepted: record in `starts` under absolute index `windowFirst + i` with `key = claimKey(p.name, docRev, windowFirst + i)`; add all covered absolute indices; jump `i += span`.
4. Return.

**Test cases (write all as failing tests first; a fake plugin claims TABLE runs by walking depth, and a `spanOne` plugin claims any entry whose text is `WIDGET`):**
1. No plugins / no widget-bearing plugins → empty starts+covered, `windowFirst === first`.
2. Mock doc `a\nWIDGET\nb` with spanOne → claim at entry 1, span 1, covered={1}, key `spanOne:0:1`.
3. First-plugin-wins: two plugins both matching entry 1 → winner is the first registered.
4. 2×2 table via `mockEditor.insertTable` (doc `x\n` + table + `\ny`): table subtree = 11 entries (1 TABLE + 2×(1 ROW + 2×(CELL+dup PARAGRAPH))). Derive the table plugin fake's span from the entry dump — **assert span === 11** and covered has 11 consecutive indices. BLOCK if your derivation disagrees.
5. **Forward windowing:** visible range ends mid-table (`last` cuts through the CELL entries) → resolver extends and still claims span 11.
6. **Backward windowing:** `first` lands on a depth-2 CELL inside the table → `windowFirst` walks back to the TABLE entry (depth 0) and the claim covers the full table.
7. Cap: fake plugin demanding `span = cap + 1` (keeps returning a span larger than the window on every re-match) → declined; no claim; resolver terminates.
8. Claims never overlap: spanOne matching inside the table subtree is never offered indices covered by the table claim (registration order: table plugin first).

**Steps:**
- [ ] Write `web/test/claims.test.mjs` with the 8 cases; run `node --test web/test/claims.test.mjs` → all fail (module missing).
- [ ] Implement `web/src/canvas/claims.js` per the algorithm; run the suite → pass.
- [ ] Run both full suites (`cargo test --workspace`, `node --test web/test/*.test.mjs`) → green.
- [ ] Commit: `web: widget claim resolver with structure-complete windowing`

---

### Task 2: Widget host in the view

**Files:**
- Create: `web/src/canvas/widget-lifecycle.js`
- Modify: `web/src/view.js` (constructor, `_buildDom`, `_paint` measure pass, new methods), `web/style.css`
- Test: `web/test/widget-lifecycle.test.mjs`

**Interfaces:**
- Consumes: `resolveClaims`, `claimKey` from Task 1.
- Produces:
  - Plugin contract (Tasks 7/9/10 implement it): `plugin.widgets.create(view)` → `{el, update(data), destroy(), focusFirst?()}` with `data = {entries, firstIdx, key}` where `entries` is the claimed slice only and `firstIdx` is absolute. `focusFirst` is optional: move focus into the island's primary editing surface (Task 3's Enter behavior calls it; islands without one are simply not enterable by keyboard).
  - View API: `view.setWidgetHeight(firstIdx, px)` (anchored HeightMap write + `_schedulePaint`), `view.exitWidget(pos)` (set caret, focus canvas input), `view._claimCovered(entryIdx)` / `view._claimStartAt(entryIdx)` (cached-claims lookups used by Task 3).
  - Pure helper: `planWidgetSync({mounted, starts, focusedKey})` → `{mount: [claim], update: [{key, firstIdx}], destroy: [key], rebind: [{fromKey, to: claim}]}` where `mounted` is `Map<key, {firstIdx, name}>`.

**View integration (implement in this order):**
1. `_buildDom`: add `this.widgetLayer = div.tpw-editor-widgets` appended to `scrollEl` (before `a11yEl`). CSS: `position:absolute; inset:0 0 auto 0; pointer-events:none;` and `.tpw-editor-widgets > * { pointer-events:auto; position:absolute; }` — empty layer space must stay click-through to the canvas.
2. Constructor: `this._widgets = new Map()` (key → `{inst, firstIdx, span, name}`), `this._claims = null`, `this._widgetFocused = false`; `focusin`/`focusout` listeners on `widgetLayer` maintaining `_widgetFocused` and calling `_schedulePaint`.
3. `_paint` measure pass becomes: `this._claims = resolveClaims({editor: this.editor, first, last, plugins: this._plugins, docRev: this._docRev, matchCtx: this})`; then two passes (shipped: `view.js:579-598` — review-driven deviation from a single visible-range loop, approved by the controller during Task 2's fix wave (`4287aa4`): `resolveClaims`'s backward/forward extension means `covered` can include indices outside `[first,last)`, which a visible-only loop would leave un-anchored). One over `this._claims.covered` (the full resolver window): if not a claim start → `heightMap.setMeasured(idx, 0)` (via the anchored path); if a claim start → height = mounted instance's `el.offsetHeight` or `span * lineHeight` estimate, written anchored. A second, separate loop over the visible `data` range calls `_ensureLayout` exactly as today for anything not covered. Extract the existing anchoring arithmetic from `_ensureLayout` into `_setMeasuredAnchored(idx, h)` and reuse it (do not duplicate it).
4. Paint pass: claimed entries `continue` before any chrome/text painting (after the y-advance, like the `isCellDuplicate` skip). Caret paint condition gains `&& !this._widgetFocused`.
5. After the entry loop: sync widgets via `planWidgetSync`, then for every live island set `el.style.top = ${heightMap.yOfBlock(firstIdx)}px` and call `inst.update({entries: sliceOf(claim), firstIdx, key})`. Mount = `create(this)` + append `el` to layer. Destroy = `inst.destroy()` + `el.remove()`.
6. `_onMouseDown`/`_onDblClick`/`_onMouseMove` drag start: return early when `e.target.closest?.('.tpw-editor-widgets')`.
7. a11y: the `mirrorMarkup(data)` call filters claimed entries: `mirrorMarkup(data.filter((e, i) => !this._claims.covered.has(first + i)))` (islands are real DOM and self-describing).
8. `destroy()`: destroy all mounted widgets.

**`planWidgetSync` rules (pure, this is where the tests bite):**
- Claim key present in `mounted` → `update`.
- Claim key absent → `mount`, **unless** `focusedKey` is set, not among current claim keys, and this claim has the same plugin `name` as the focused instance, is within `REBIND_MAX_DISTANCE` (shipped: 32 entries) of the focused instance's old `firstIdx`, and is the nearest such claim → `rebind` (reuse the instance under the new key) — at most one rebind per sync; a same-name claim farther than that distance is treated as a different structure, not a candidate to rebind into.
- Mounted key not claimed this pass → `destroy`, **except** the `focusedKey` instance when it was rebound (consumed) — a focused key with no same-name claim at all IS destroyed (its structure is gone).

**Test cases (`widget-lifecycle.test.mjs` — pure, no DOM):**
1. Empty mounted + one claim → mount it.
2. Same key mounted → update, no mount/destroy.
3. Mounted key missing from claims, no focus → destroy.
4. docRev bump (all keys change), focusedKey among old keys, same-name claim exists at same firstIdx → exactly one rebind, zero destroys for that instance, other islands destroyed+mounted.
5. Rebind picks nearest: claims at firstIdx 3 and 9, focused old firstIdx 4 → rebinds to 3.
6. Focused instance whose plugin has no claims at all → destroyed.
7. Two claims same plugin, none focused → two mounts, no rebind.

**Steps:**
- [ ] Write `web/test/widget-lifecycle.test.mjs` (7 cases) → fails.
- [ ] Implement `widget-lifecycle.js` → suite passes.
- [ ] Integrate into `view.js` (points 1–8) + `style.css` layer rules. Existing suites stay green (no behavior change without widget plugins registered — verify: full `node --test web/test/*.test.mjs`).
- [ ] Run both full suites → green.
- [ ] Commit: `web: widget island host — layer, heights, lifecycle with focused rebind`

---

### Task 3: Caret and deletion interplay with islands

**Files:**
- Modify: `web/src/view.js` (`_moveByLines`, `_onKeyDown` Backspace/Delete, paint selection pass), `web/style.css`
- Test: `web/test/widget-caret.test.mjs`

**Interfaces:**
- Consumes: `view._claimCovered(entryIdx)`, `view._claimStartAt(entryIdx)` (Task 2), `bisectBlockOpen(editor, idx)` (shipped: a standalone exported function, not a view method — `blockContentStart`'s bisection half, pulled out for callers that need the raw sentinel boundary), `blockContentStart` (shipped: its skip-forward is ownership-guarded, stopping on the last position an empty block still owns rather than sliding into a neighbor's content).
- Produces: `view.islandCharRange(firstIdx, span)` → `{from, to}` — also used by Task 6's delete-table op.

**Behaviors:**
1. `_moveByLines`: the wrapper-skip `continue` and the post-loop bail extend to claimed entries via a shared `passing(idx, e) = isWrapperEntry(e) || this._claimCovered(idx)` predicate. (Post-plan fix `6e71882`: the ROW-STEP branches — `rowIdx > 0`/`rowIdx < layout.rows.length - 1` — must be gated on `!passing(...)` too, not just the entry-step skips, or a multi-row island is a caret wall: stepping into it parks `rowIdx` at 0/last, the next iteration takes the row-step branch INSIDE the island instead of the entry-step `continue`, and `remaining` hits 0 there with no movement. Gated, crossing an island costs zero of the move's budget however many rows its text would otherwise lay out over.)
2. `islandCharRange(firstIdx, span)`: the sentinel-inclusive char range that removes the island *and* its block separators, merging cleanly per opening-token semantics (shipped: `from = firstIdx === 0 ? 0 : bisectBlockOpen(editor, firstIdx) - 1` and `to = afterIdx >= editor.blockCount() ? editor.len() : bisectBlockOpen(editor, afterIdx) - 1`, where `afterIdx = firstIdx + span`, both clamped so `from`/`to` never go negative or invert — review-driven deviation from this plan's original `contentEnd`/`lastTextBlockOf` formula, which slid forward past an empty trailing entry into a neighbor's content on at least one derived case; the raw `bisectBlockOpen` bisection needs no wrapper/duplicate-skipping step at all, since `afterIdx` is a plain index one past the claim's span, empty or not — correct even when the island's own last entry is empty). Doc-start island (`firstIdx === 0`): after deleting `{from:0, to}`, the head block survives with the island's first kind — repair with `setBlockKind(0, 0, PARAGRAPH, author, Date.now())` when the remaining head block's kind is a table kind.
3. Backspace with empty selection: if the position the deletion would consume falls in a covered block, select the island instead: `this.sel = {anchor: range.from, head: range.to}` + `_afterSelectionChange()`; a second Backspace goes down the existing non-empty-selection path and deletes it. Delete (forward) mirrors this.
4. Selection ring: during widget sync (Task 2's step 5), toggle class `tpw-widget-selected` on an island's `el` when `selFrom <= range.from && range.to <= selTo`. CSS: 2px accent outline.
5. Enter with an empty selection whose forward boundary crosses into a covered block (mirror of behavior 3's detection): instead of splitting, find the mounted island whose claim covers that block and call `inst.focusFirst?.()`; if the island isn't mounted or has no `focusFirst`, fall through to the default Enter. (Spec §1: "Enter when the caret sits immediately before it".)
6. `Escape` handling stays widget-side (widgets call `view.exitWidget(pos)`); nothing to do in view.js beyond Task 2's API.

**Test cases (mock editor + a fake span-1 widget plugin on text `WIDGET`; drive `view`-free where possible — the char-range math is `view`-independent given editor + claim):**
1. `islandCharRange` on `a\nWIDGET\nb` (claim at entry 1): from = bisectBlockOpen(editor,1)-1 = 1, to = bisectBlockOpen(editor,2)-1 = 8 (shipped formula — see Behaviors above; same numbers the plan's original `contentEnd`-based derivation also gave for this non-empty-entries case). Deleting `[1, 8)` leaves doc `a\nb` → 2 blocks. **Assert the exact numbers; BLOCK on mismatch.**
2. Doc-start island `WIDGET\nb`: range = {from: 0, to: 6}; after delete, blocks = `['', 'b']` (shipped: TWO blocks — an empty head plus `b` — not a literal merge into one; the formula never consumes the separator AFTER the island, only the one before it, so trailing content keeps its own opening token; disclosed deviation from this plan's original "head merges" framing, see task-3-report.md LOW-6), kind repaired to PARAGRAPH when the head block's kind is a table kind.
3. Doc-end island `a\nWIDGET`: to = editor.len().
4. Table island (insertTable 2×2): deleting `islandCharRange` drops block count by the table's full entry span and `blocks()` shows no TABLE/ROW/CELL entries. (If the mock's `tables` registry ghosts here, fix it in Task 6 — for THIS task restrict the assertion to the span-1 fake widget and add the table case as `todo`, referencing Task 6.)

**Steps:**
- [ ] Write `web/test/widget-caret.test.mjs` → fails.
- [ ] Implement `islandCharRange` + Backspace/Delete select-first + `_moveByLines` extension + ring class + CSS → tests pass.
- [ ] Run both full suites → green.
- [ ] Commit: `web: caret skips islands; backspace selects then deletes them`

---

### Task 4: Decoration text colors

**Files:**
- Modify: `web/src/canvas/layout.js` (new helper), `web/src/view.js` (`registerDecorationStyle`, painter text color)
- Test: `web/test/layout.test.mjs` (extend)

**Interfaces:**
- Produces: `registerDecorationStyle(cls, style)` accepting a string (fill, unchanged) **or** `{fill?, color?}`; `decoTextColor(decoCls, styles)` exported from layout.js — Task 11 relies on both.

**Implementation:** `styledSegments` already cuts segments at decoration boundaries, so no run-splitting is needed. Normalize registry values on registration (`typeof style === 'string' ? {fill: style} : style`). Painter: fills loop reads `.fill`; before `fillText`, `ctx.fillStyle = decoTextColor(seg.decoCls, this._decorationFills) || style.color`. `decoTextColor` returns the **last** registered class with a `color` (later plugins win), else null. Keep the constructor's pre-registered search-match entry working (normalize it too).

**Test cases:** `decoTextColor([], …) === null`; string-registered class → null color but fill preserved via normalization (`{fill}` shape); `{color}` class → color; two color classes → last wins; `styledSegments` boundary cutting already covered by existing tests — add one asserting a deco `{from,to}` produces a segment whose `decoCls` contains the class over exactly that range.

**Steps:**
- [ ] Extend `layout.test.mjs` (failing) → implement helper + normalization + painter change → pass.
- [ ] Full suites → green. Commit: `web: decoration styles gain foreground color`

---

### Task 5: Table model + cell text delta (pure)

**Files:**
- Create: `web/src/plugins/table-model.js`
- Test: `web/test/table-model.test.mjs`

**Interfaces (Tasks 6/7 consume exactly these):**

```js
// tableModel(entries, i): parse a table claim starting at entries[i] (a TABLE
// entry) — returns null if entries[i] isn't TABLE. Indices are RELATIVE to
// `entries`; callers translate with their window/claim offset.
// -> { rows, cols, span, incomplete, grid: cellRefs[rows][cols] } with
//    cellRef = { entryIdx, text }   // entryIdx points at the CELL entry
//    (not its dup). `incomplete` (shipped): true when the walk ran off the
//    end of `entries` before reaching a structure boundary — a lower
//    bound, not an answer; feeds Task 1's cap/windowing contract.
export function tableModel(entries, i)

// textDelta(oldText, newText) -> null | {from, to, insert}  (offsets in oldText)
// Minimal prefix/suffix diff; boundaries never split a surrogate pair.
export function textDelta(oldText, newText)
```

**tableModel rules:** walk from the TABLE entry (depth d): ROW at depth d+1 starts a row; CELL at d+2 appends a cell; the PARAGRAPH duplicate at d+3 following a CELL is consumed silently (`isCellDuplicate`); the table ends at the first entry with depth ≤ d that isn't its own TABLE start (or entries end). `span` counts every consumed entry including duplicates. Ragged rows: `cols` = max row length; missing cells are `null` in the grid (render as empty, Task 7). Tolerate a truncated final row (entries array may legitimately end mid-structure only if the resolver capped — model what's there).

**textDelta:** trim common prefix, then common suffix of the remainders; `snapOffSurrogate` (from `web/src/utf16.js`) both boundaries; equal strings → null. Insert-only, delete-only, and replace all reduce to one `{from,to,insert}`.

**Test cases:**
1. 2×2 mock table (via insertTable, cells filled `a,b,c,d` by `applyEdit` at each cell's content start): `tableModel` → rows 2, cols 2, span 11, grid texts `[[a,b],[c,d]]`, each `entryIdx` a CELL entry. Derive span; **BLOCK on mismatch with Task 1's case 4.**
2. Non-TABLE start → null.
3. textDelta: `('abc','abXc')` → `{from:2,to:2,insert:'X'}`; `('abXc','abc')` → `{from:2,to:3,insert:''}`; `('aXb','aYb')` → `{from:1,to:2,insert:'Y'}`; equal → null; `('','x')` → `{from:0,to:0,insert:'x'}`.
4. Surrogate safety: old `'a𝕏b'` new `'a𝕐b'` → boundaries at 1 and 3 (never 2). Fuzz: 500 random (old,new) pairs incl. astral chars — applying the delta to old always reproduces new.

**Steps:**
- [ ] Failing tests → implement → pass → full suites green.
- [ ] Commit: `web: table model and surrogate-safe cell text delta`

---

### Task 6: Table structural ops (+ mock table-registry consistency)

**Files:**
- Create: `web/src/plugins/table-ops.js`
- Modify: `web/src/mock-editor.js` (only if the probe shows registry ghosts — see below)
- Test: `web/test/table-ops.test.mjs`, extend `web/test/mock.test.mjs` for any mock fix

**Interfaces (Task 7 consumes):**

```js
// Each op: rebuild-in-undo-group per the spec (§2 structural ops).
// view-like arg needs: editor, authorId(), islandCharRange(firstIdx, span), refresh().
export function insertRow(v, model, firstIdx, at)     // at: 0..=rows (row index to insert before)
export function insertCol(v, model, firstIdx, at)
export function deleteRow(v, model, firstIdx, at)     // no-op when rows === 1 (use deleteTable)
export function deleteCol(v, model, firstIdx, at)
export function deleteTable(v, model, firstIdx)
// All return {caretPos} — where the widget should restore focus/caret afterward
// (first cell of the rebuilt table; for deleteTable, the merge point).
```

**Rebuild algorithm (all ops except deleteTable):** inside `beginUndoGroup()`/`endUndoGroup()`: (1) capture grid texts from `model`; (2) compute new grid (splice row/col of empty strings, or drop one); (3) `const {from, to} = v.islandCharRange(firstIdx, model.span)`; delete `[from, to)`; (4) `insertTable` the new shape — shipped (table-ops.js:181-193): a backend-aware bridge + nudge, not this plan's original plain "insert point is `from` clamped to the new doc length": `editor.applyEdit(from, to, bridge, …)` where `bridge = firstIdx === 0 ? '' : editor.blockModel === 'newline' ? '\n' : ''`, then `insertTable(insertAt, rows, cols, …)` at `insertAt = firstIdx === 0 ? from : Math.min(from + 1, editor.len())`. The plain formula re-nests the fresh table one depth inside the preceding paragraph on the real core (confirmed by direct execution) and merges it into the preceding block's own text on the mock; the mock needs a literal `'\n'` re-inserted as the delete's own replacement text, while the real core instead just needs `insertTable` called one position past the boundary its own sentinel model already closed at — two different fixes for the same symptom, so the bridge and the nudge are both required and neither substitutes for the other; (5) refill non-empty cells in document order via `applyEdit` at each new cell's content start, located via `findFreshTable` (`blockAt` + `tableModel`, never fixed arithmetic on `insertAt` — a fresh table's cells aren't at a fixed offset from it in general), filling back-to-front so an earlier fill's position is never shifted by a later one; (6) group closes → **one undo step**.

**Probe step (do FIRST, as a test file you keep):** on the mock, insert a 2×2 table into `x\ny`, then `applyEdit` its full `islandCharRange` away. Assert `blocks()` has no TABLE/ROW/CELL entries and `this.tables` (via behavior, not reaching into privates: re-`blocks()` after a subsequent unrelated edit) stays consistent. If ghost registrations surface: fix `_spliceDocAndPieces`'s existing table-shift loop to **drop** tables whose `startLine` lines were fully deleted and shift the rest, and make undo/redo of a grouped rebuild restore/reapply consistently (assert via public API only). Add these as `mock.test.mjs` cases. The wasm core is authoritative; the mock only needs to be consistent enough for these tests — document any remaining asymmetry in the mock's file-header "known simplifications" list.

**Test cases (mock, all asserting through public API — `blocks()`, `textContent`, undo/redo):**
1. insertRow(at=1) on filled 2×2 → 3×2, original texts preserved in rows 0 and 2, new row empty; **one** `undo()` returns to the exact prior doc (`docHash()` equal).
2. insertCol(at=0) → 2×3 with texts shifted right.
3. deleteRow(at=0) on 2×2 → 1×2 with the second row's texts; deleteRow on 1×N → no-op (doc unchanged).
4. deleteCol(at=1) on 2×2 → 2×1.
5. deleteTable on `x\n<table>\ny` → doc is exactly `x` + `y` blocks again; undo restores the table with all texts AND attribution asymmetries documented (rebuilt text attributed to acting author — assert the author id on refilled spans is the acting author, per spec).
6. Ops at doc start and doc end (table is the first / last structure) — same invariants.

**Steps:**
- [ ] Probe test → pin/fix mock registry behavior (+ `mock.test.mjs` cases if touched) → commit separately if the mock changed: `web: mock editor keeps table registry consistent under deletes`
- [ ] Failing op tests → implement `table-ops.js` → pass → full suites green.
- [ ] Commit: `web: table structural ops rebuild in one undo group`

---

### Task 7: Table widget plugin

**Files:**
- Create: `web/src/plugins/table-widget.js`
- Modify: `web/style.css`
- Test: `web/test/table-widget.test.mjs`

**Interfaces:**
- Consumes: Tasks 1/2 plugin contract, `tableModel`/`textDelta` (Task 5), ops (Task 6), `blockContentStart` (exported by view.js).
- Produces: `export function tableWidget()` → plugin `{name: 'table-widget', widgets: {match, create}, toolbarItems: [{id: 'insert-table', label: '⊞ Table', title: 'Insert a 3×3 table at the caret', run(view)}]}`.

**Behavior contracts:**
- `match(entries, i)`: `entries[i].kind === TABLE` → `{span: tableModel(entries, i).span, incomplete: tableModel(entries, i).incomplete}` (shipped: forwards `incomplete` too, per Task 5's return shape and Task 1's cap/windowing contract); else null.
- `create(view)` island: `<table class="tpw-table-island">` + `<colgroup>`; one `<td contenteditable="plaintext-only">` per cell (fallback `contenteditable="true"` when plaintext-only unsupported). `update(data)`: recompute `tableModel(data.entries, 0)`; rebuild DOM **only** when shape changed — wrapped in `_captureFocus()`/`_restoreFocus()` (shipped, added in `c76a4e3` after a HIGH review finding: the page's Undo button, or any other caller of `view.refresh()`, can trigger a shape-changing rebuild while a cell is focused, and an unguarded rebuild silently drops focus out of the table) — then refresh cell text only for cells whose text differs AND aren't `document.activeElement` (never clobber a focused cell mid-IME).
- **Cell commit (the pure part — unit-test it):**

```js
// commitCellInput(view, cellEntryIdxAbs, oldText, newText) -> newCaret | null
// delta = textDelta(oldText, newText); null -> no-op.
// base = blockContentStart(view.editor, cellEntryIdxAbs)
// view.editor.applyEdit(base + delta.from, base + delta.to, delta.insert, view.authorId(), Date.now(), -1)
// then view._editSeq++ side effects go through view.refresh() — call view.notifyChange('edit') if available, else refresh().
export function commitCellInput(view, cellEntryIdxAbs, oldText, newText)
```

  Wired to each cell's `input` event with the cell's last-known model text as `oldText` (update it after each commit). **Empty-cell caveat:** `blockContentStart` overshoots an entirely-empty cell (documented mock/wasm asymmetry in mock-editor.js's header + view.js `_posFromXY`). For an empty `oldText`, the insert base is `emptyCellInsertPos(editor, cellEntryIdxAbs)` (shipped: exported from table-ops.js, portable across backends — `bisectBlockOpen(editor, absIdx) + (editor.blockModel === 'newline' ? 0 : 1)` — reused from the structural ops' own fresh-cell fills, one definition of "where an empty cell's text goes" shared by both paths); node tests exercise the empty-cell path directly against the mock (not deferred to Task 12's browser verification).
- Keyboard inside cells: Tab/Shift-Tab move cell focus (wrap rows; Tab from the last cell inserts nothing — stops); Escape → `view.exitWidget(posAfterIsland)` where `posAfterIsland = view.islandCharRange(firstIdx, span).to` clamped to `editor.len()`. Instance implements `focusFirst()` = focus the first cell (Task 3's Enter-to-enter).
- Column resize: grip divs on column boundaries; drag updates `<colgroup>` widths. Widths live as a plain field on the island instance (`this.colWidths = []`): they survive rebinds automatically (the instance is reused) and are lost on remount — spec's session-only, best-effort contract.
- Affordances: a floating control strip when a cell is focused: `+row above`, `+row below`, `+col left`, `+col right`, `del row`, `del col`, `del table` — each calls the Task 6 op then re-focuses via the returned `{caretPos}` and the rebuilt grid's matching cell, **except** `del table` (shipped): there is no rebuilt grid to re-focus into, so it calls `view.exitWidget(caretPos)` instead, placing the canvas caret at the op's returned merge point.
- Toolbar `run(view)`: `editor.insertTable(view.getSelection().head, 3, 3, view.authorId(), Date.now())` then `view._invalidateAll(); view.refresh()` (via existing `view.insertTable(3,3)` if its semantics already match — check `view.insertTable` first and reuse it).

**Test cases (node, DOM-free):** `match` on table/non-table entries; `commitCellInput` records exactly one applyEdit with derived args for cases: append char, delete char, IME-style whole-word replace, no-op; Tab-order helper `nextCell(model, r, c, dir)` (export it) walks row-major and stops at ends.

**Steps:**
- [ ] Failing tests (match/commit/nextCell) → implement plugin module → pass.
- [ ] DOM shell (island render, grips, strip, css) — no node tests; keep every branch that computes positions inside the tested pure helpers.
- [ ] Full suites green. Commit: `web: table widget plugin — editable grid, resize grips, structural affordances`

---

### Task 8: Math renderer (pure)

**Files:**
- Create: `web/src/plugins/math-render.js`
- Test: `web/test/math-render.test.mjs`

**Interfaces (Task 9 consumes):**

```js
// parseMath(src) -> {ok: boolean, nodes: Node[]}   — NEVER throws; ok:false
// keeps nodes = [{t:'text', s: src}] so the widget degrades to plain source.
// Node = {t:'text',s} | {t:'sym',s} | {t:'frac',num:Node[],den:Node[]}
//      | {t:'sqrt',arg:Node[]} | {t:'sup',base:Node,arg:Node[]} | {t:'sub',base:Node,arg:Node[]}
export function parseMath(src)
export const SYMBOLS // {alpha:'α', beta:'β', …, pi:'π', sum:'∑', int:'∫', infty:'∞', cdot:'·', times:'×', pm:'±', leq:'≤', geq:'≥', neq:'≠', rightarrow:'→', sqrt-only-via-node}
```

Grammar (recursive descent over `src`): `\frac{A}{B}`, `\sqrt{A}`, `X^{A}`/`X^c`, `X_{A}`/`X_c`, `\name` → SYMBOLS lookup (unknown `\name` → literal text `\name`), `{...}` grouping, everything else contiguous text runs. Base of `^`/`_` is the immediately preceding node (or empty text node at start).

**Test cases:** `x^2` → sup(base text x, arg [text 2]); `\frac{a+b}{2}` exact tree; `\alpha\beta` → two sym nodes; `E = mc^2` mixed; unbalanced `\frac{a}{` → `{ok:false, nodes:[text '\frac{a}{']}`; `\unknown` → text `\unknown`; nested `\frac{\sqrt{x}}{2}`; `a_{ij}^{2}` (sub then sup chains); empty string → `{ok:true, nodes:[]}`; 10k-char pathological nesting terminates (recursion depth cap 32 → ok:false fallback).

**Steps:**
- [ ] Failing tests → implement → pass → full suites green.
- [ ] Commit: `web: LaTeX-subset math parser`

---

### Task 9: Math widget plugin

**Files:**
- Create: `web/src/plugins/math-widget.js`
- Modify: `web/style.css`
- Test: `web/test/math-widget.test.mjs`

**Interfaces:**
- Consumes: `parseMath` (Task 8), plugin contract (Task 2), `blockContentStart`.
- Produces: `export function mathWidget()` → `{name: 'math-widget', widgets, toolbarItems: [{id: 'insert-math', label: '∑ Math', …, run}]}`; also exports the pure pieces below.

```js
export const MATH_RE = /^\$\$([\s\S]*)\$\$$/;          // entire paragraph text
export function matchMath(entries, i)                   // PARAGRAPH + regex -> {span:1} | null
// Source committed per input from the edit textarea:
// replaces [base+2, base+2+oldInner.length) with newInner   (base = blockContentStart of the block; the two leading '$$' chars are inside the block text)
export function commitMathSource(view, entryIdxAbs, oldInner, newInner)
```

- Rendering: build DOM from `parseMath(inner).nodes` with `document.createElement` — text via `textContent` only (no innerHTML anywhere near user text). frac = inline-flex column with a border-top rule between num/den; sqrt = `√` glyph + overlined arg span; sup/sub via `<sup>/<sub>`. Root gets `aria-label` = the raw LaTeX source. `ok:false` renders the source in a `<code>` with a `.tpw-math-error` tint.
- Edit mode: click island → island swaps to `<textarea>` (value = inner source) + live preview div; every `input` → `commitMathSource` with the previous value + re-render preview; Escape or blur → static mode (`Escape` also `view.exitWidget(range.to)`). Instance implements `focusFirst()` = enter edit mode and focus the textarea (Task 3's Enter-to-enter). If an edit makes the paragraph no longer match `MATH_RE` (user deletes a `$`), the claim vanishes next paint and the block becomes plain text — acceptable, spec'd.
- Toolbar `run(view)`: insert a new paragraph `$$E = mc^2$$` at the caret (shipped: `insertBlockLine(view, '$$E = mc^2$$')`, a shared helper in `web/src/toolbar-items.js` also used by the image plugin's toolbar item — post-`1f6ff3e` fix: derives leading/trailing `\n` separators from whether the caret sits strictly inside its owning block's own content range (`blockContentStart`), rather than this plan's original unconditional `'\n' + text + '\n'`, which left a stray empty block whenever the caret sat exactly at an existing block boundary, and — on the real wasm core's sentinel model only — wrongly treated doc start/end as already separated; portable across both backends) — assert exact doc text in the test with a recording fake.

**Test cases:** `matchMath` accepts `$$x$$` PARAGRAPH, rejects CODE kind, rejects `a $$x$$` (regex is anchored; block text never contains `\n`, so `[\s\S]*` is safe as written); `commitMathSource` with old inner `x^2`, new inner `x^3`: `delta = textDelta('x^2','x^3') = {from:2,to:3,insert:'3'}`, inner starts at `base+2`, so exactly one applyEdit `(base+4, base+5, '3', …)` — derive `base` from the recording fake's blockContentStart; **BLOCK on mismatch**; empty inner allowed (`$$$$`).

**Steps:**
- [ ] Failing tests → implement pure parts → pass → DOM shell + css → full suites green.
- [ ] Commit: `web: math widget plugin — $$…$$ islands with live-edit`

---

### Task 10: Image widget plugin

**Files:**
- Create: `web/src/plugins/image-widget.js`
- Modify: `web/style.css`
- Test: `web/test/image-widget.test.mjs`

**Interfaces:**

```js
export const IMAGE_RE = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+=(\d+))?\)$/;
export function parseImagePattern(text)   // -> {alt, src, width?} | null
export function serializeImagePattern({alt, src, width})  // width omitted when null/undefined
export function matchImage(entries, i)    // PARAGRAPH + parse -> {span:1} | null
export function commitImageWidth(view, entryIdxAbs, oldText, width)  // rewrites whole block text via textDelta(oldText, serialize(...))
export function imageWidget()             // plugin {name:'image-widget', widgets, toolbarItems:[{id:'insert-image', label:'🖼 Image', …}]}
```

- Island: `<figure>` with `<img src alt draggable=false>`; `error` event swaps in a placeholder div showing `alt` + src. Width from pattern (`style.width = px`), else natural. Corner handle: pointer drag adjusts a live width; on pointerup, `commitImageWidth` writes it back (min 40, rounded). `alt` text as `figcaption` when non-empty.
- Toolbar sample (offline-safe): `![sample](data:image/svg+xml,...)` — an inline `<svg>` data URI ~2 lines (e.g. a 320×180 gradient rect with a circle). URL-encode it; keep the whole inserted line under 500 chars.
- **Security:** `src` goes only into `img.src` via property assignment. Reject (render placeholder, never load) any src whose protocol isn't `http:`, `https:`, or `data:image/` (parse with `new URL(src, location.href)`, catch → placeholder). No `javascript:` loads, ever. Test this.

**Test cases:** parse/serialize round-trips (`![a](b)`, `![a](b =300)`, alt empty); width rule: serialize requires width ≥ 1 (omit otherwise); parse of `=0` yields width 0, which `commitImageWidth` clamps to the 40 minimum; reject `![a](b c)` (space in src) and text with prefix/suffix; `matchImage` kind gating; `commitImageWidth` exact applyEdit args via recording fake; src protocol gate: `javascript:alert(1)` → rejected, `data:image/svg+xml,…` → allowed, `data:text/html,…` → rejected.

**Steps:**
- [ ] Failing tests → pure parts → pass → DOM shell + css → full suites green.
- [ ] Commit: `web: image widget plugin — markdown-pattern islands with persisted resize`

---

### Task 11: Code highlight plugin

**Files:**
- Create: `web/src/plugins/code-highlight.js`
- Test: `web/test/code-highlight.test.mjs`

**Interfaces:**

```js
export function tokenizeCode(text) // -> [{from, to, cls}] cls ∈ 'tpw-code-kw'|'tpw-code-str'|'tpw-code-num'|'tpw-code-com'
export function codeHighlight()    // plugin {name:'code-highlight', decorate(lineIndex, lineData), register(view)}
```

- `decorate` returns `tokenizeCode(lineData.text)` only when `lineData.kind === CODE`, else `[]`. Tokenizer (single pass, js-flavored): line comments `//…`, block-comment fragments `/*…*/` (unterminated runs to end of line — per-line tokenizer, no cross-line state, documented), strings `'…' "…" ` + backtick with escape handling, numbers (int/float/hex), keywords from a fixed set (`const let var function return if else for while class new import export from async await try catch throw typeof instanceof null undefined true false`). Identifier boundaries: keywords match only whole words.
- `register(view)` calls `view.registerDecorationStyle` for the four classes with **colors** (Task 4): kw `#c678dd`, str `#98c379`, num `#d19a66`, com `#7f848e` (com also gets no fill; none of the four sets a fill).
- Registration in main.js happens in Task 12 (plugin exposes `register` so the demo wires styles + `use()` in one call).

**Test cases:** `const x = 'a// not comment';` → kw at 0-5, str covers `'a// not comment'`, no com token; `// tail` full-line com; `let n = 0x1F + 2.5;` numbers; keyword substrings (`classic`, `newton`) NOT tokenized; empty line → []; non-CODE kind via `decorate` → [].

**Steps:**
- [ ] Failing tests → implement → pass → full suites green.
- [ ] Commit: `web: code-highlight plugin over the decoration seam`

---

### Task 12: Demo wiring, seed content, browser verification, docs

**Files:**
- Modify: `web/index.html` (plugin toolbar cluster; **remove** the `insert-table-btn` button), `web/src/main.js` (register plugins, render toolbar items, seed content), `web/style.css` (final polish only), `README.md` (demo features paragraph)
- Test: `web/test/plugins.test.mjs` (extend: toolbar-item rendering helper)

**Wiring:**
1. `main.js`: after view construction — `const widgets = [tableWidget(), mathWidget(), imageWidget()]; for (const p of widgets) view.use(p); const ch = codeHighlight(); ch.register(view); view.use(ch);`
2. Toolbar: `index.html` gains `<span class="plugin-toolbar" id="plugin-toolbar"></span>` where the old table button sat. `main.js` helper (exported for test from a new tiny module `web/src/toolbar-items.js`): `renderToolbarItems(container, view, plugins)` creates one `<button type="button" id=… title=…>` per `toolbarItems` entry in plugin order and wires `click → run(view)`. Remove `insertTableBtn` from the `els` map and its listener.
3. Seed content: after the existing `appendAs` calls, programmatically add — one 3×3 table (first row filled `Name/Role/Notes` via cell content-start applyEdits), a paragraph `$$\frac{a+b}{2} \cdot x^2 = \alpha$$`, an image line using the same inline-SVG sample, and a CODE block `const greet = (name) => \`hi ${name}\`; // demo` (set kind via `setBlockKind`). Keep author 0 so it renders unhighlighted like the rest of the seed.
4. `collab.html`/`collab-main.js`: untouched (spec: out of scope).

**Browser verification (launch config `treapwriter-demo`, never Bash) — full pass, fix-and-rerun until clean:**
- [ ] Page loads clean (no console errors); seed shows a real table grid, rendered math, image, highlighted code.
- [ ] Type in a table cell → text commits (change log updates, attribution color appears live); Tab/Shift-Tab cell nav; column drag-resize works.
- [ ] Row/col insert + delete via affordances; **single** Ctrl/Cmd+Z undoes each op; delete table works; backspace-after-island selects (ring) then deletes.
- [ ] Math: click → edit LaTeX live; break the pattern (delete a `$`) → degrades to text; re-add → island returns. Toolbar ∑ inserts.
- [ ] Image: resize handle persists width in text (visible in doc via caret nav); broken-src placeholder shows.
- [ ] Caret arrows skip over islands both directions; Escape from cell/math exits to canvas caret.
- [ ] Code block shows kw/str/num/com colors; search highlight still works (back-compat), markdown input rules still fire.
- [ ] "Load 10 MB doc" still instant-ish; typing monkey runs clean with islands on screen. (Verified controller-run, post-plan: 10,678,298-char doc, monkey clean, steady-state `_paint` 0.8–4.7 ms with plugins active — see `.superpowers/sdd/progress.md`.)
- [ ] Screenshot proof of the full demo for the final report.

**Docs:** README demo section gains a short "Widget plugins" paragraph (what the four plugins are, one line each, plugin API pointer to the spec). Update the spec's status only if behavior diverged (true-up rule).

**Steps:**
- [ ] Toolbar-items module + failing test → implement → pass.
- [ ] Wire index.html/main.js/seed; full suites green.
- [ ] Browser verification loop until all boxes check. (Shipped: this pass ended up run separately by the controller after Task 12's own work landed, rather than closed out entirely within Task 12's worker scope — it produced three further fix commits plus a final-review blocker commit; see "Post-plan fixes" at the end of this plan.)
- [ ] Commit: `web: demo wires widget plugins — toolbar, seed content` (plus a separate `docs:` commit if README/spec change).

---

## Self-review notes (applied)

- Spec coverage: §1 host → Tasks 1–3; deco colors → 4; §2 table → 5–7; §3 math → 8–9; §4 image → 10; §5 code → 11; §6 toolbar + verification → 12. A11y filter (spec §1) → Task 2 point 7. Windowing/cap → Task 1. Focused rebind → Task 2. Select-then-delete → Task 3.
- Cross-task names checked: `resolveClaims/claimKey/planWidgetSync/setWidgetHeight/exitWidget/islandCharRange/tableModel/textDelta/commitCellInput/parseMath/matchMath/commitMathSource/parseImagePattern/serializeImagePattern/commitImageWidth/tokenizeCode/renderToolbarItems` — each defined once, consumed by the tasks named at its definition.
- Known traps called out where they bite: empty-cell position asymmetry (Tasks 7, 12), mock table-registry ghosts (Tasks 3→6), duplicate-cell entries (Tasks 1, 5), surrogate boundaries (Task 5), src protocol gating (Task 10).

---

## Post-plan fixes

Browser verification (Task 12) surfaced issues only reachable by actually driving the demo, fixed after the plan's own tasks had landed:

- `2562895` — caret handling inside empty blocks, and claim resolution for tables cut by the visible window (a truncated claim was being accepted as complete).
- `6e71882` — multi-row islands no longer wall off vertical caret motion (row-step branches gated on claim coverage, not just entry-step ones).
- `4e68072` — the selection ring's island-boundary detection switched from character-offset attribution to entry adjacency.
- `1f6ff3e` — final-review blocker: `insertBlockLine`'s cross-backend sentinel bug, the claims cap/`incomplete` gap, and wiring the wasm test lane into CI.
