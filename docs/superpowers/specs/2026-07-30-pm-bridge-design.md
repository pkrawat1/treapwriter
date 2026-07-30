# PM step bridge — design (Track A v1: shadow authority)

**Goal:** a Rust crate that lets wordgard-core act as a *shadow authority* behind the
existing Tiptap/ProseMirror editor: it imports a PM document, ingests the
live prosemirror-collab **step JSON stream**, and maintains an equivalent wordgard doc
with per-author attribution and history — without changing a single editor extension
or the existing collab flow.
V2 (wordgard as the *actual* authority emitting steps) builds on the same mappings.

**Decisions taken autonomously** (user delegated: "do this on your own entirely").

## Scope

- New crate `crates/wordgard-pm-bridge` (Rust, depends on wordgard-core +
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
| **Block** — 1:1 with a wordgard block (open/close sentinels) | +1 open, +1 close | `paragraph`→PARAGRAPH, `heading[level 1-6]`→H1..H6, `codeBlock`→CODE, `table`→TABLE, `tableRow`→ROW, `tableCell`/`tableHeader`→CELL; a `paragraph` whose ancestry crosses a list/quote container maps to BULLET/ORDERED/QUOTE instead (nearest such ancestor wins) |
| **Transparent container** — no wordgard counterpart; instead *re-kinds* its descendant paragraphs | +1 open, +1 close in PM; **0** flat units | `doc` (open/close cost 0 — PM doesn't count them), `bulletList`, `orderedList`, `listItem`, `blockquote` (PM's blockquote wraps paragraphs; wordgard QUOTE is per-block, so the wrapper is transparent and children become QUOTE) |
| **Inline atom** — no children, occupies 1 PM position | 1 flat unit: placeholder char U+FFFC | `image`, `math` (LaTeX attr), `hardBreak`, any unknown inline node |

- Text nodes: PM sizes text in JS string length = UTF-16 units = wordgard units.
  **The two position models are unit-compatible by construction.**
- Marks: `bold`→BOLD, `italic`→ITALIC, `underline`→UNDERLINE, `code`→CODE. Unknown
  marks are dropped and recorded in the import report (never an error).
- Unknown block-level nodes → PARAGRAPH, recorded in the import report.
- Node attrs wordgard can't hold (image src, math latex, heading beyond kind) are
  NOT round-tripped in v1 — the shadow tracks text + structure + attribution, and
  `verify()` compares only what the shadow claims to hold.

## Components

### 1. Importer — `import_doc(doc_json) -> (Doc ops, PosMap, Containers, ImportReport)`

Recursive walk of PM JSON building the sentinel-token document (via core's existing
insert/table/kind APIs), attributing all imported text to a caller-supplied author
id. Also emits the PosMap and container runs (below). `ImportReport` lists dropped
marks/unknown nodes.

### 2. PosMap — `pm_to_flat(pos)`, `flat_to_pm(pos)`

Anchor table built during the walk: a sorted `Vec<(pm_pos, flat_pos)>` with one
anchor per node boundary; positions inside text runs resolve by binary search +
offset arithmetic (unit-compatible, so the offset is exact). Because transparent
containers cost PM positions but 0 flat units, the map is piecewise-offset, not a
constant shift. Invalid interior positions (e.g. PM pos between a container close
and block close where no flat equivalent exists) resolve to the nearest following
flat position (`Assoc::After` semantics) — property-tested.

### 3. Containers — list-run side structure

`Vec<ContainerRun { pm_open_anchor, first_block, last_block, kind: Bullet|Ordered|Quote }>`
records what the flat doc alone cannot reconstruct (one list of 3 items vs 3 lists
of 1; one blockquote of 2 paragraphs vs 2 adjacent blockquotes). Maintained incrementally for step shapes v1 ingests natively (a block split
inside a run extends the run); rebuilt from doc JSON on resync.

### 4. Step ingestion — `apply_step(step_json, author, time_ms) -> Applied | NeedsResync`

| Step type | v1 handling |
|---|---|
| `replace` | Native: text insert/delete, block split/join (slice open/close depths → sentinel pair edits via core's normalization), multi-block paste of mapped kinds |
| `addMark` / `removeMark` | Native: `toggle_mark` over the mapped flat range (mapped marks only; unknown marks → Applied no-op + report) |
| `replaceAround` | Recognized single-block `setBlockType` shape → `set_block_kind`. Anything else → `NeedsResync` |
| anything else (`attr`, custom) | `NeedsResync` |

`NeedsResync` is a *normal* result, not an error: the caller (authority service,
which holds the current doc) calls `resync(doc_json)` — full re-import. v1 resync
re-attributes rearranged text to the resync author (documented attribution loss;
structural ops are rare next to typing). PosMap anchors and container runs are
updated on every Applied step; rebuilt on resync.

### 5. Verifier — `verify(doc_json) -> Vec<Divergence>`

Walks PM JSON and compares, block by block: text content, block kind, mark runs.
Returns a divergence list (empty = shadow is faithful). The authority service calls
this periodically and on suspicion; a divergence triggers `resync` + telemetry.

## Fixture validation (dev-only)

`tools/pm-fixtures/` — a tiny npm package (devDependencies: prosemirror-model,
prosemirror-transform, prosemirror-schema-basic, prosemirror-schema-list,
prosemirror-tables) with a generator script that builds real PM docs, applies real
transforms, and writes `crates/wordgard-pm-bridge/tests/fixtures/*.json`: each
fixture = `{ doc_before, steps: [{step, author}], doc_after }`. Fixtures are
committed; cargo tests replay steps through the bridge and `verify()` against
`doc_after`. If npm is unavailable, fixtures are hand-authored to the same shape
(marked `"source": "manual"`).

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
