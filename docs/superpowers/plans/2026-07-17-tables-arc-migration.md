# Tables & figures — the sentinel-token migration arc (L4)

**Why this is its own arc, not a lane.** v1 shipped a **per-line** block model (kind rides
each line's opening `\n`; `\n` is still the line separator; positions are content
positions). It is simple and collab-convergent, but a line *is* a block — it **cannot
nest**. Tables/figures are nested containers (table ▸ row ▸ cell ▸ blocks), so they
require migrating to the **sentinel-token model** the tree-design spec prescribes
(docs/superpowers/specs/2026-07-17-wordgard-rust-v1-tree-design.md §1). This is a
foundational core change that partly supersedes the opening-newline mechanism, so it
gets a dedicated, fresh-context effort with staged green checkpoints — never a
half-migrated red tree.

## The one decision to settle FIRST: public position semantics

The migration introduces in-band open/close tokens (`\u{FDD0}`/`\u{FDD1}`) that occupy
positions. Two ways to expose positions across the wasm/web boundary:

- **(A) Public = flat-with-sentinels** (the spec's choice). Positions count sentinels;
  `\n` demoted to a disallowed char; paragraph break = `close+open`. Cleaner internally
  (one coordinate system, ChangeSet/Step mapping unchanged), but **breaks the existing
  position oracle + wasm/web** (they must switch to `text_content()` vs `raw()` and
  sentinel-aware carets). Bigger up-front break, lower long-term complexity.
- **(B) Public = content positions** (sentinels internal-only). Existing API/tests/
  oracle stay valid → greener migration, BUT every position op needs a pervasive
  internal↔content translation layer (skip sentinels) — invasive and bug-prone across
  map_pos/ChangeSet/collab.

**Recommendation: (A).** The translation layer in (B) touches the same hot OT paths that
took the most care to get right; a single uniform coordinate system is safer long-term
and is what ProseMirror does. Pay the oracle/wasm/web update cost once,
up front, guarded by the validator + fuzz. Settle this before writing code.

## Reuse what's proven (don't reinvent)

- **Step::Block already maps like Step::Mark** — the same point/range-over-Replace
  rebasing that made block-kind convergence work extends to structural token edits.
- **AuthorTree treap + tombstones** — structure attribution and deletion fidelity come
  free (who made this table; a deleted row rebuilds from tombstones,
  tree-design §6.4).
- **Fuzz-as-oracle + `debug_assert` validator** — the same harness that caught the two
  convergence bugs. The validator (token balance, depth ≤ 16, every inline inside a
  block) runs after every fuzz step on every client. This is the safety net that makes
  a foundational migration tractable.

## Green-staged plan (each stage independently green + committable)

1. **Core** (one Opus-designed lane; fuzz+validator as oracle):
   - `Doc`: sentinel discipline — reject `\n`/sentinels from user text; `text_content`
     vs `raw`; enter = `close+open`, backspace-at-start = delete the pair, range-delete
     snaps to whole pairs (normalization pass BEFORE the ChangeSet, so OT stays plain
     Replace).
   - `BlockTree`: treap keyed by open-token position → `{kind, attrs}`; single source of
     truth for structure. `Step::Block` v2 sets kind/attrs over a range of open tokens.
   - Migrate the current per-line reads (`blocks`/`block_kind`) to read the BlockTree;
     retire the opening-newline scalar/attribute path.
   - Property tests vs a `Vec<u16>`+explicit-token reference; convergence fuzz gains
     enter/join/set_kind; validator every step.
2. **wasm + wire**: `blocks()` returns `{kind, attrs, depth}`; `blockAt`, `enter`,
   `joinBackward`; sentinels never cross the wire (`text`/`preview` slice them out).
3. **web**: block-nesting render + soft-wrap with a per-block height cache (prefix-sum
   treap, O(log B) scroll→block); toolbar/input rules already exist.
4. **Tables (stage 2)**: `kind ∈ {table,row,cell}` as nested frames; table editing
   property tests + deletion-fidelity tests (deleted table rebuilds from tombstones).

## Also fold in during this arc (cheap, related)

- **Transaction batching** so a structural edit (and a rich paste) is **one undo** —
  the codebase currently has none (`_fireTransaction` is only a plugin hook). Structural
  normalization emits multiple sub-steps, so batching becomes worth building here.
- Fix the change-log `len NaN` for mark/block entries while touching the log.

**Out of scope even here:** media nodes, BiDi (tree-design "out of scope for v1").
