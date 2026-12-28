# PM step bridge — design (Track A v1: shadow authority)

**Goal:** a Rust crate that lets treapwriter-core act as a *shadow authority* behind the
existing Tiptap/ProseMirror editor: it imports a PM document, ingests the
live prosemirror-collab **step JSON stream**, and maintains an equivalent treapwriter doc
with per-author attribution and history — without changing a single editor extension
or the existing collab flow.
V2 (treapwriter as the *actual* authority emitting steps) builds on the same mappings.

**Decisions taken autonomously** (user delegated: "do this on your own entirely").

## Scope

- New crate `crates/treapwriter-pm-bridge` (Rust, depends on treapwriter-core +
  serde/serde_json). Native-first: the production home is the authority service.
  wasm exposure is a follow-up, not v1.
- Operates purely on **JSON**: PM doc JSON (`Node.toJSON()`) and step JSON
  (`Step.toJSON()`) — exactly what prosemirror-collab already sends. No
  prosemirror dependency at runtime; real prosemirror is used only in a dev-side
  fixture generator (below).
- Out of scope for v1: emitting steps back (v2), Yjs, full
  fidelity to every Tiptap extension, preserving attribution across structural resyncs.

## Schema mapping (kit subset)

Every PM node type maps to exactly one of three categories:

| Category | Flat-position cost | Types (v1) |
|---|---|---|
| **Block** — 1:1 with a treapwriter block (open/close sentinels) | +1 open, +1 close | `paragraph`→PARAGRAPH, `heading[level 1-6]`→H1..H6, `codeBlock`→CODE, `table`→TABLE, `tableRow`→ROW, `tableCell`/`tableHeader`→CELL; a `paragraph` whose ancestry crosses a list/quote container maps to BULLET/ORDERED/QUOTE instead (nearest such ancestor wins) |
| **Transparent container** — no treapwriter counterpart; instead *re-kinds* its descendant paragraphs | +1 open, +1 close in PM; **0** flat units | `doc` (open/close cost 0 — PM doesn't count them), `bulletList`, `orderedList`, `listItem`, `blockquote` (PM's blockquote wraps paragraphs; treapwriter QUOTE is per-block, so the wrapper is transparent and children become QUOTE) |
| **Inline atom** — no children, occupies 1 PM position | 1 flat unit: placeholder char U+FFFC | `image`, `math` (LaTeX attr), `hardBreak`, any unknown inline node |

- Text nodes: PM sizes text in JS string length = UTF-16 units = treapwriter units.
  **The two position models are unit-compatible by construction.**
- Marks: `bold`→BOLD, `italic`→ITALIC, `underline`→UNDERLINE, `code`→CODE. Unknown
  marks are dropped and recorded in the import report (never an error).
- Unknown block-level nodes → PARAGRAPH, recorded in the import report.
- Node attrs treapwriter can't hold (image src, math latex, heading beyond kind) are
  NOT round-tripped in v1 — the shadow tracks text + structure + attribution, and
  `verify()` compares only what the shadow claims to hold.

## Components

### 1. Importer — `import_doc(doc_json: &Value, author: u32, time_ms: u64) -> Result<(Bridge, ImportReport), BridgeError>`

Recursive walk of PM JSON building the sentinel-token document (via core's existing
insert/table/kind APIs), attributing all imported text to a caller-supplied author
id. `Bridge` bundles the shadow `editor` together with the `PosMap` and container
runs (below) it's kept in lockstep with. `ImportReport` lists dropped marks/unknown
nodes/lossy table cells. `BridgeError` covers a malformed root node
(`InvalidDoc`) and an `author` above `u16::MAX` (`AuthorOutOfRange`) — the only two
failure modes.

### 2. PosMap — `pm_to_flat(&self, pm: usize) -> usize`, `flat_to_pm(&self, flat: usize) -> usize`

Anchor table built during the walk: a sorted `Vec<(pm_pos, flat_pos)>` with one
anchor per node boundary; positions inside text runs resolve by binary search +
offset arithmetic (unit-compatible, so the offset is exact). Because transparent
containers cost PM positions but 0 flat units, the map is piecewise-offset, not a
constant shift. Invalid interior positions (e.g. PM pos between a container close
and block close where no flat equivalent exists) resolve to the nearest following
flat position (`Assoc::After` semantics) — property-tested.

v1 rebuilds the entire anchor table from scratch (`O(doc)`) after every mutating
native step (`replace`/`replaceAround`) rather than patching it incrementally in
place — correctness first, an accepted trade-off (see Containers below), not the
`O(log n)` incremental update an anchor-table-plus-binary-search shape might
suggest. `addMark`/`removeMark` steps never move a sentinel, so they rebuild
neither `PosMap` nor container runs at all. A step-supplied position beyond the
document's own PM size is rejected (`NeedsResync`), never resolved via this map's
own `Assoc::After` clamp — that clamp is for legitimate queries inside an
approximated span, not for absorbing a position that was never in the document.

### 3. Containers — list-run side structure

`Vec<ContainerRun { first_block, last_block, rekind: Bullet|Ordered|Quote }>`
records what the flat doc alone cannot reconstruct (one list of 3 items vs 3 lists
of 1; one blockquote of 2 paragraphs vs 2 adjacent blockquotes) — no PM-position
field of its own; `first_block`/`last_block` are `Editor::blocks()` indices. Built
from the PM JSON walk at import time; after every mutating native step, fully
rebuilt from scratch by grouping `Editor::blocks()`'s *current* kinds (not patched
incrementally in place) — exact, not approximate, for the step vocabulary v1
ingests natively (no native step can turn "one run" and "several adjacent runs of
the same kind" into each other; see `crates/treapwriter-pm-bridge/src/steps.rs`'s
module doc comment for the full argument). Rebuilt from doc JSON on resync, same as
`PosMap`.

### 4. Step ingestion — `apply_step(bridge: &mut Bridge, step_json: &Value, author: u32, time_ms: u64) -> Result<StepOutcome, BridgeError>`, `StepOutcome = Applied | NeedsResync(&'static str)`

| Step type | v1 handling |
|---|---|
| `replace` | Native: text insert/delete, block split/join (slice open/close depths → sentinel pair edits via core's normalization), multi-block paste of mapped kinds *away from the document's own edges*. `NeedsResync` for: a table anywhere in the slice; a pure-caret block-level insert landing at the absolute document start/end; a mismatched-elision interior gap; a malformed or out-of-document-range `from`/`to`/`openStart`/`openEnd` |
| `addMark` / `removeMark` | Native: `toggle_mark` over the mapped flat range (mapped marks only; unknown marks → Applied no-op, no report — step-application has no report output channel, unlike `import_doc`/`resync`; a follow-up if that's ever needed) |
| `replaceAround` | Recognized single-block `setBlockType` shape, and target not inside a container run → `set_block_kind`. Anything else (including a target that *is* inside a Bullet/Ordered/Quote run) → `NeedsResync` |
| any step at all, while `Bridge::lossy_cells` or the `needs_resync` latch (below) is set | `NeedsResync`, regardless of step type |
| anything else (`attr`, custom) | `NeedsResync` |

`NeedsResync` carries a `&'static str` reason and is a *normal* result, not an
error: the caller (authority service, which holds the current doc) calls
`resync(bridge, doc_json, author, time_ms)` — full re-import, replacing `bridge`'s
state in place. v1 resync re-attributes rearranged text to the resync author
(documented attribution loss; structural ops are rare next to typing). `PosMap`
anchors and container runs are rebuilt from scratch after every native step that
mutates the doc (never patched incrementally — see PosMap/Containers above), and
again on resync. Once any call returns `NeedsResync`, a `needs_resync` latch on
`Bridge` blocks every further `apply_step` call — even an otherwise well-formed,
in-range one — with `NeedsResync("bridge awaiting resync")`, until a `resync` call
succeeds (which clears it as a side effect of replacing the whole `Bridge`). A
caller can no longer skip a resync and keep applying steps against an increasingly
stale shadow.

### 5. Verifier — `verify(bridge: &Bridge, doc_json: &Value) -> Vec<Divergence>`

Walks PM JSON and compares, block by block: text content, block kind, mark runs.
Returns a divergence list (empty = shadow is faithful). The authority service calls
this periodically and on suspicion; a divergence triggers `resync` + telemetry.

## Fixture validation (dev-only)

`tools/pm-fixtures/` — a tiny npm package (devDependencies: prosemirror-model,
prosemirror-transform, prosemirror-schema-basic, prosemirror-schema-list,
prosemirror-tables) with a generator script that builds real PM docs, applies real
transforms, and writes `crates/treapwriter-pm-bridge/tests/fixtures/*.json`: each
fixture = `{ name, source, doc_before, steps: [{ json, author, doc_after_step }],
doc_after }`. `doc_after_step` (the doc right after that one step, not just the
fixture's final state) lets `tests/replay.rs` resync mid-sequence on a
`NeedsResync` and keep replaying, rather than only ever recovering at the very end.
Fixtures are committed; cargo tests replay steps through the bridge and `verify()`
against `doc_after`. If npm is unavailable, fixtures are hand-authored to the same
shape (marked `"source": "manual"`).

## Testing & acceptance

- Unit: schema mapping table; importer on nested lists/tables; PosMap walk on a
  hand-computed document (exact anchor values asserted).
- Property (cargo, proptest or hand-rolled like core's existing fuzz): random
  kit-subset docs → import → `pm_to_flat`/`flat_to_pm` round-trip on every valid
  position; random native-step sequences → shadow `verify()` clean against replayed
  fixtures.
- Fixture replay: every committed fixture ends with zero divergences.
- Acceptance: `cargo test --workspace` green including the new crate; existing 86+
  core tests untouched; web suite untouched (no JS changes in v1 except
  `tools/pm-fixtures`, which has its own script and is excluded from web tests).

## Milestones

1. **M1** crate + schema mapping + importer + verify (import-only fidelity).
2. **M2** PosMap + container runs + property tests.
3. **M3** `replace` + mark steps native ingestion with incremental maintenance.
4. **M4** setBlockType recognition, NeedsResync/resync flow, fixture generator +
   replay suite, docs.
