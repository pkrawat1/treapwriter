# treapwriter-pm-bridge

A shadow-authority bridge: ingests ProseMirror document/step JSON — exactly what
a Tiptap/ProseMirror editor already sends over the wire — into a `treapwriter-core`
document, giving it per-author attribution and a divergence verifier **without
changing the editor, its extensions, or the existing collab flow**. The full design is
[`docs/superpowers/specs/2026-07-30-pm-bridge-design.md`](../../docs/superpowers/specs/2026-07-30-pm-bridge-design.md)
and the task breakdown is
[`docs/superpowers/plans/2026-07-30-pm-bridge.md`](../../docs/superpowers/plans/2026-07-30-pm-bridge.md).

The bridge operates purely on JSON (`Node.toJSON()` / `Step.toJSON()`) — no
ProseMirror dependency at runtime. Real ProseMirror is used only in the dev-only
fixture generator (`tools/pm-fixtures/`, see below).

## Why a shadow authority

treapwriter-core's rope + authorship-treap + collab machinery is worth having behind an
editor even before it's the editor's *own* transport. Feeding it the same doc/step
JSON a real ProseMirror instance already produces lets it track
per-character attribution, change history, and a live divergence check against the
real document — all as a side channel an authority service can consult, with zero
changes to the Tiptap schema or its collab wiring. v2 (treapwriter as the
actual authority, emitting steps) builds on the same node/step mappings; not in scope
here.

## API

```rust
import_doc(doc_json, author, time_ms) -> Result<(Bridge, ImportReport), BridgeError>
apply_step(bridge, step_json, author, time_ms) -> Result<StepOutcome, BridgeError>
resync(bridge, doc_json, author, time_ms) -> Result<ImportReport, BridgeError>
verify(bridge, doc_json) -> Vec<Divergence>
```

- **`import_doc`** walks a full PM doc JSON tree once, building the shadow
  `Bridge` (`editor: treapwriter_core::Editor` plus the `posmap`/`containers`/
  `lossy_cells` state described below) from scratch. `ImportReport` records what
  couldn't be represented faithfully (`dropped_marks`, `unknown_nodes`, `lossy`
  table cells) — the import still succeeds, just not losslessly.
- **`apply_step`** applies one live PM step in place. `StepOutcome::Applied` means
  the shadow doc now reflects that step exactly; `NeedsResync(reason)` is a
  *normal*, expected result (never an error) for any step shape this crate doesn't
  ingest natively — the caller is expected to hold the authoritative current doc
  JSON and call `resync` with it **before applying any further step**. This is
  enforced, not just documented: once any call returns `NeedsResync`, a
  `needs_resync` latch (mirroring the import-time `lossy_cells` gate) blocks every
  subsequent `apply_step` call with `NeedsResync("bridge awaiting resync")` — even
  an otherwise well-formed, in-range one — until a `resync` call succeeds. A
  caller can no longer "skip" a resync and keep sending steps against a shadow
  that's silently fallen out of sync. `StepOutcome` is `#[must_use]` for the same
  reason, one layer earlier (at compile time).
- **`resync`** is a full re-import, replacing `Bridge`'s internal state in place —
  including clearing the `needs_resync` latch above, as a side effect of the
  wholesale replacement.
- **`verify`** walks a PM doc JSON tree and diffs it against the shadow doc's
  current `blocks()`, block by block (text, kind, marks) — an empty result means
  the shadow is faithful. Cheap enough for an authority service to call
  periodically or on suspicion, independent of whatever `apply_step` has or hasn't
  seen.
- **`Bridge`**'s `posmap`/`containers`/`lossy_cells`/`needs_resync` fields are
  `pub(crate)`, with read-only accessors (`posmap()`, `containers()`,
  `lossy_cells()`, `needs_resync()`) for anything outside this crate that needs to
  inspect them. They're load-bearing invariants this crate alone keeps in lockstep
  with `editor` — not configuration a caller should reach in and edit directly.
  `editor` itself stays `pub`: reading attribution/content off it is this crate's
  whole product.

## Schema mapping (kit subset)

Every PM node type classifies into exactly one of three shapes
(`schema_map::classify_node`): a **block** (1:1 with a treapwriter block — paragraph,
heading 1-6, code block, table/row/cell), a **transparent container** that re-kinds
its descendant paragraphs instead of costing a block of its own (`bulletList` ->
BULLET, `orderedList` -> ORDERED, `blockquote` -> QUOTE — nearest-ancestor wins for
nested cases), or an **inline atom** (image, hard break, any unrecognized childless
inline node — represented as a single `PLACEHOLDER` character). Marks map 1:1 for the
kit subset (bold/italic/underline/code); anything else is dropped and reported, never
rejected.

Node/mark type *names* here are Tiptap's camelCase spelling
(`bulletList`, `codeBlock`, `tableRow`, mark `bold`/`italic`) — not vanilla
`prosemirror-schema-basic`/`-schema-list`/`-tables`' snake_case defaults
(`bullet_list`, `code_block`, `table_row`, mark `strong`/`em`). See
`tools/pm-fixtures/generate.mjs`'s module doc comment for why the fixture generator
reuses those packages' real content models/attrs under renamed keys rather than
their out-of-the-box schemas.

## v1 limits

- **Kit subset only**: the node/mark vocabulary above. Anything else degrades
  gracefully (dropped marks/unknown nodes reported, unknown *block-level* nodes
  fall back to a plain paragraph) rather than failing the import.
- **`NeedsResync` gates, never guesses**: a `replace` slice containing a `table`
  node; a pure-caret block-level insert landing at the absolute document start/end
  (no second sentinel to widen across); any `replaceAround` shape other than the
  single-block `setBlockType` pattern (`wrapIn`/`lift` included); `setBlockType`
  targeting a block that's part of a Bullet/Ordered/Quote container run (the
  fast path can't re-derive that run's PM position cost from a bare kind change);
  any step on a `Bridge` imported with a lossy table cell (a cell whose true PM
  cost the flat model can no longer recover). Every one of these is a normal,
  expected outcome — the caller resyncs and moves on.
  `crates/treapwriter-pm-bridge/src/steps.rs`'s module doc comment has the full
  derivation for each.
- **Attribution resets on resync**: `resync` re-imports wholesale and attributes
  *every* resulting unit to the resync caller's own author id — whatever
  per-author history the previous native steps had built up is discarded, not
  merged forward. There's no general way to attribute rearranged content back to
  whoever's text it used to be; the structural step that forced the resync is
  exactly the kind of change a flat before/after diff can't safely attribute
  per-span. Structural ops are rare next to typing, so this is an accepted v1
  trade-off, not an oversight.
- **No step emission yet**: this crate only *ingests* PM steps; treapwriter never
  originates a step of its own (v2 scope, not started).
- **PosMap/containers rebuild is O(doc) per native step**: correctness first,
  documented as a perf follow-up rather than an incremental-maintenance scheme.
- **Step/doc JSON must arrive via `serde_json` parsing**: every recursive walk in
  this crate (importer, verifier, slice flattening) assumes whatever
  `serde_json::Value` tree it's handed is already depth-bounded by `serde_json`'s
  own ~128-level recursion limit at parse time (`from_str`/`from_slice`/etc.) —
  this crate performs no independent recursion-depth check of its own. A `Value`
  tree assembled programmatically (bypassing `serde_json`'s parser) without that
  bound could still overflow these walkers' own call stacks.

## Fixture validation (`tools/pm-fixtures/`)

A small, dev-only npm package (not part of any Rust or web build) drives *real*
`prosemirror-model`/`prosemirror-transform` (schema content models/attrs sourced from
`prosemirror-schema-basic`/`-schema-list`/`-tables`) through realistic edits — typing,
Enter/backspace, marks, list edits, `setBlockType`, a table cell edit, a multi-block
paste, a `wrapIn` — and writes each as a fixture:

```json
{
  "name": "...",
  "source": "prosemirror",
  "doc_before": { "...": "PM Node.toJSON()" },
  "steps": [
    { "json": { "...": "PM Step.toJSON()" }, "author": 1, "doc_after_step": { "...": "doc right after this step" } }
  ],
  "doc_after": { "...": "final PM Node.toJSON()" }
}
```

`doc_after_step` (the doc *right after that one step*, not just the fixture's final
state) is what lets `tests/replay.rs` resync mid-sequence on a `NeedsResync` and keep
replaying, rather than only ever being able to recover at the very end. Fixtures are
committed JSON under `crates/treapwriter-pm-bridge/tests/fixtures/*.json` — `cargo test`
reads them directly and never invokes node. Regenerate after a schema/behavior change:

```sh
cd tools/pm-fixtures && npm install && node generate.mjs
```

If npm is unavailable, hand-author a fixture to the same shape with
`"source": "manual"` and derive `doc_after_step` by hand (state this prominently if
you ever need to — none of the committed fixtures currently do).

`tests/replay.rs` asserts every fixture ends `verify`-clean, and — across the whole
suite — that at least one fixture replays entirely through the native `apply_step`
path (zero resyncs) and at least one triggers a real resync, so both paths stay
provably exercised as fixtures evolve.

### Settled by a real fixture: Enter at the end of a heading

Task 4's review flagged a question the design left open: does splitting a block at
its own *end* keep the original kind on the new trailing block, or does real
ProseMirror's `defaultBlockAt`-driven `typesAfter` (a real `splitBlock` behavior —
see `tools/pm-fixtures/generate.mjs`'s `splitTypesAfter`) give it a different one?
`tests/fixtures/09_enter_at_end_of_heading.json` settles it empirically: real PM's
step for Enter at a heading's end carries a slice whose *last* piece is a
`paragraph`, not a second `heading` — confirmed by generating it against real
`prosemirror-transform` and observing the emitted `Step.toJSON()`/`doc_after`
directly, not by inspecting `prosemirror-commands`' source. `steps.rs`'s
`handle_block_replace` now trusts that declared kind exactly when the split block
isn't part of a container run (a bare heading/paragraph/code block); for a block
*inside* a Bullet/Ordered/Quote run, the slice's own (ancestry-blind) classification
is unreliable instead — this is not the same case, and the fix keeps both handled
correctly (see `steps.rs`'s module doc comment, and the paired unit tests
`enter_at_end_of_heading_yields_trailing_paragraph_not_heading` /
`enter_mid_blockquote_paragraph_preserves_quote_kind_on_both_sides`).

## Testing

```sh
cargo test -p treapwriter-pm-bridge   # unit + property tests + fixture replay (no node needed)
cargo test --workspace             # this crate + treapwriter-core + treapwriter-wasm
```
