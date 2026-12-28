# treapwriter v1 — Block tree design (draft contract)

**Status:** design-complete draft for the v1 implementation session. v0.2 (marks + plugins) is the
baseline. Reference model: decomposing a document into a sequence of tokens, adapted from *reading* PM docs to *being*
the document model.

## 0. Goal

Real Treapwriter-style block structure — paragraphs, headings (1-6), blockquotes, code blocks,
bullet/ordered list items, and (stage 2) tables — while keeping everything that is already true:
UTF-16 flat addressing, O(log n) edits, treap attribution, Step-based OT collab, O(viewport) render.

## 1. Model: flat token sequence, not a pointer tree

The document REMAINS a flat sequence of UTF-16 units. Block structure is encoded in-band, exactly
like ProseMirror positions:

- Every block carries an **open token** and a **close token**, each occupying **1 position** in the
  flat space. Tokens are stored in the rope as sentinel chars (`\u{FDD0}` open, `\u{FDD1}` close —
  noncharacters, never valid text; asserted rejected from user input at every entry point).
- Inline text lives between its block's tokens. `\n` is DEMOTED from separator to ordinary
  disallowed char (rejected like sentinels); paragraph breaks are `close+open` pairs.
- A parallel **BlockTree** (same treap machinery as `AuthorTree` — pieces keyed by flat position,
  size-augmented) stores, per open-token position: `{ kind: u8, attrs: SmallMap }` (heading level,
  list ordinal/indent, codeblock lang, …). Close tokens carry no payload. The BlockTree is the
  single source of truth for structure; the sentinels in the rope only reserve positions so that
  EVERY existing position/mapping/OT rule keeps working unchanged.

Why in-band tokens (vs. line-attribute maps or a pointer tree):
- ChangeSet/Step mapping is UNCHANGED — block open/close move through concurrent edits as ordinary
  units; no second coordinate system, no tree-path OT (the hardest part of PM-style trees).
- Attribution of structure comes free: the AuthorTree already covers those positions, so "who made
  this heading" works today; tombstones of deleted structure likewise.
- The decomposition has to round-trip real PM docs (incl. openStart/openEnd trimming).

Invariants (enforced by a `debug_assert` validator + property tests):
1. Tokens balance: prefix-count(open) ≥ prefix-count(close); total equal; never nested deeper than
   `MAX_DEPTH=16`.
2. Every inline unit lies inside ≥1 block; doc = sequence of top-level blocks.
3. A `Replace` never leaves half a token pair dangling: `Editor` normalizes edits (below).

## 2. Editing rules (normalization layer)

`Editor::apply_edit` grows a normalization pass BEFORE building the ChangeSet (all pure position
math; the ChangeSet stays a plain Replace, so OT/collab/history are untouched):

- **Enter** = insert `close+open` (same kind as current block, or paragraph after a heading).
- **Backspace at block start** = delete the `close+open` pair (block join), never a lone token.
- **Range deletions** snap to include/exclude whole token pairs (open tokens are not trimmed). A deletion that would unbalance instead deletes content + joins blocks.
- **`set_block_kind(from, to, kind, attrs, author, time)`** = new `Step::Block` (mirrors
  `Step::Mark`: single structural bit-change over a range of open tokens, `prev` captured for
  invert; maps over Replace by position like Mark does — the Step enum design was chosen for this).
- Paste of multi-paragraph text splits into blocks at `\n`.

## 3. Wire & API deltas (freeze at v1 implementation time)

- `lines()` is REPLACED by `blocks(from_block, to_block)` → `[{ kind, attrs, text, spans }]`;
  the view maps blocks→visual lines (a paragraph can wrap: view gains soft-wrap in v1, measured
  per block, cached; virtualization keys on block index + wrap-line offset — heights per block are
  cached in a prefix-sum treap for O(log B) scroll→block).
- `applyEdit` unchanged (positions still flat). New: `setBlockKind`, `blockAt(pos)`,
  `enter(pos)`, `joinBackward(pos)` convenience endpoints (thin over apply_edit normalization).
- Sentinels never cross the wire in `text`/`preview`; slicing skips them (Doc gains
  `text_content(from,to)` vs `raw(from,to)`).

## 4. Renderer

Block-typed DOM: `<div class="tpw-block tpw-h2">` etc.; code blocks keep monospace + chip background;
list items render marker from attrs. Authorship/marks spans unchanged inside blocks. Caret/hit-test
math gains block y-offset lookup (prefix-sum treap above). Toolbar: block-type dropdown + `#`
`##` input rules via the existing plugin layer.

## 5. Collab/undo

No new theory: `Step::Block` maps like `Step::Mark`; Replace normalization means concurrent
structural edits reduce to already-tested cases. Convergence fuzz gains block ops (enter/join/
set_kind at random positions) — the doc validator runs after every fuzz step on every client.

## 6. Staging for the implementation session

1. Core: sentinels + BlockTree + normalization + Step::Block + validator + property tests
   (reference model: Vec<u16> with explicit token bytes + Vec<kind>). ~ one opus lane.
2. WASM+wire: blocks()/setBlockKind/blockAt + text_content discipline. ~ main context.
3. Web: block rendering + soft wrap + heights cache + toolbar/input rules. ~ one sonnet lane.
4. Stage 2 (separate): tables as nested frames (kind=table/row/cell), as
   reconstructable containers for deletion fidelity.

Out of scope for v1: media nodes, rich clipboard HTML parse/serialize (v1.1), BiDi.
