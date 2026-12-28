# Block-kind collab convergence — implementation spec

**Goal:** turn the documented ⚠️ (block-structure collab convergence under concurrent
line-splits) into a proven ✅ by re-enabling block ops in the convergence fuzz.

**Root cause (do not reintroduce):** today block kind is stored in a line-indexed
`Vec<u8>` (`BlockKinds`) recomputed each edit, and `Step::Block` carries a *content
range* `[from,to)` re-resolved to lines at apply time. Mapping that range with
`Assoc::After` through a concurrent newline insertion *expands* it across the new
newline, so one client sets an extra line → divergence. A line-indexed store can
never stay consistent with position-indexed steps under concurrent splits.

## The convergent model

Block kind becomes a **per-character attribute on each line's *opening* newline**
(the `\n` immediately *before* the line). Line 0 has no opening newline, so its kind
lives in a **position-independent scalar** on the `Editor`. This is exactly
ProseMirror's "opening-token" semantics, and it rides the *same* piece/treap/rebase
machinery that already makes marks converge.

- `block_kind(0)` = `self.first_line_kind` (scalar, u8).
- `block_kind(L)` for `L >= 1` = `tree.kind_at(pos_of_line(L) - 1)` (the opening `\n`).

Every line is covered: line 0 → scalar; every other line → its opening newline
(which always exists). The last line needs no special case (we anchor on *leading*
newlines, not terminating ones).

### Why it converges (worked cases — use as directed tests)

- **set line L vs. split earlier:** the Block step targets the newline *character*
  by position; a concurrent insert maps that position (point map) onto the same
  char → same line stays kinded on both peers.
- **set line 0 vs. prepend at 0:** scalar is position-independent; both peers apply
  the same server-ordered scalar set → converge (opening-token semantics: the new
  first line takes line-0's kind; this is convergent, which is what matters).
- **set line L vs. delete its opening newline (merge):** the point map lands in a
  deletion → the Block step drops (no-op) on both peers → converge.
- **split a kinded line:** the inserted newline is a fresh char (kind 0 =
  paragraph); the original opening newline keeps its kind → first half keeps kind,
  second half is paragraph (matches ProseMirror). Convergent (ordinary inserted
  char on both peers).

## Governing implementation rule

**`kind: u8` is a second attribute on `Node` that travels EVERYWHERE `marks: u8`
travels.** Wherever the code reads/writes/coalesces/tombstones/drains `marks`, do
the identical thing for `kind`. This guarantees kind inherits marks' proven
convergence and undo/tombstone behavior.

### `crates/treapwriter-core/src/authorship.rs`

1. `Node`: add `kind: u8` beside `marks`.
2. `Node::live` / `Node::tomb`: **inserted/loaded text is always `kind: 0`.** Keep
   `live()`'s signature (set `kind: 0` in the literal). `tomb()` gains a `kind`
   param (tombstones must carry kind so a restore reproduces it — mirror marks).
3. **Coalescing key** gains kind: `leftmost_live_key` / `rightmost_live_key` return
   `(AuthorId, u8, u8)` = `(author, marks, kind)`; `pop_leftmost_live` matches on
   all three. This is what stops a kinded newline (kind≠0) from being absorbed into
   an adjacent same-(author,marks) piece — essential for `"\n\n"` and
   newline-adjacent-to-text. (When kind is reset to 0, the piece re-coalesces
   normally — no permanent fragmentation.)
4. `drain`: live runs and tombstones both carry kind. Coalesce live runs by
   `(author, marks, kind)` — add a `push_span4` helper (or extend the tuple).
   `deleted_spans` return stays author-only (drop marks *and* kind via `push_span`).
5. `splice`: `existing_tombs` and `removed` carry kind; the new-tombstone-per-
   removed-run loop passes each run's kind to `Node::tomb`. Insert chain stays
   `kind: 0` (inserts are paragraphs). **Bisect in `split` only ever hits kind-0
   pieces** (kinded newlines are len-1, never straddle k) — set `kind: 0` on both
   halves (defensive: copying the source kind is also fine since it's always 0).
6. New methods (mirror `set_bit`/`bit_runs`/`apply_bit_runs`):
   - `pub fn set_kind(&mut self, from: usize, to: usize, kind: u8)` — split/merge +
     a `set_kind_all` that assigns `n.kind = kind` on live pieces in range. Used
     with `to = from + 1` (single newline). After it, `merge_coalesce` the seams.
   - `pub fn kind_at(&self, pos: usize) -> u8` — kind of the live piece containing
     `pos` (0 if none / out of range).
   - `pub fn kind_runs(&self, from: usize, to: usize) -> Vec<(usize, u8)>` —
     coalesced `(len, kind)` runs over live `[from,to)`, one O(P) walk (for
     `doc_hash`).
7. `project` is UNCHANGED (still returns `(len, author, marks)`) — kind has its own
   read path, so no consumer churn.
8. Unit test: set kind on a single unit, insert text before/after it, assert
   `kind_at` still finds it on the same char; delete it → gone; set back to 0 →
   piece re-coalesces (`piece_count` drops).

### `crates/treapwriter-core/src/step.rs`

Reshape `Step::Block` from a content range to a single-boundary op:

```rust
Block {
    at: BlockAt,          // Line0 | Newline(pos_utf16)
    kind: BlockKind,
    prev: BlockKind,      // single prior kind, for local invert
}
```
with `pub enum BlockAt { Line0, Newline(usize) }` (Serialize/Deserialize).

- `is_empty`: `false`.
- `invert`: `Block { at, kind: prev, prev: kind }`.
- `map(over)`:
  - `Block{Line0,..}` over `Replace` → clone (position-independent).
  - `Block{Newline(p),..}` over `Replace` → map `p` as a POINT: add
    `fn map_char_over_replace(p, over) -> Option<usize>` walking `over.sections`
    (Retain: if `p` in `[old,old+n)` → `Some(new+(p-old))`; Replace: if `p` in the
    deleted run → `None`; advance by `del_len_u16`/`ins_len_u16`). `Some(np)` →
    `vec![Block{Newline(np),..}]`; `None` (newline deleted) → `vec![]` (drops).
  - `Block{..}` over `Mark`/`Block` → clone (no text moved).
- `StepWire::Block` updated to the new shape; keep serde round-trip tests.

Delete `map_block_over_replace` (the range mapper) and the old `from/to/prev-vec`
Block arms.

### `crates/treapwriter-core/src/block.rs`

Remove `BlockKinds` and all its methods (`from_len`, `set_range`, `runs`,
`apply_runs`, `set_all`, `get`, `iter`, its unit tests). Keep the kind constants
(`PARAGRAPH`…`ORDERED`, `MAX_KIND`), `BlockKind` alias, and `block_name`. Update the
module doc. (Kind ≤ 15 fits; note the 15-kind ceiling for future container kinds.)

### `crates/treapwriter-core/src/editor.rs`

Keep the PUBLIC API signatures identical (`set_block_kind(from,to,kind,author,
time_ms)`, `block_kind(line)->u8`, `blocks(from_line,to_line)->Vec<BlockData>`) so
wasm/web don't break. Internally:

1. Remove the `block_kinds: BlockKinds` field and `recompute_kinds`. Add
   `first_line_kind: u8` (init 0 in `new()`/`load()`).
2. `set_block_kind(from,to,kind,author,time_ms)`: snap; resolve line range
   `l0..=l1` (reuse existing `block_lines`/`line_of`/`pos_of_line`). For each line
   `L` in `l0..=l1` emit ONE `Step::Block`:
   - `L == 0` → `Block{ at: Line0, kind, prev: first_line_kind }`.
   - else → `Block{ at: Newline(pos_of_line(L)-1), kind, prev: kind_at(that pos) }`.
   No-op guard: skip a step whose prev == kind. Set `self.collab.author = author;`
   (as `apply_edit`/`toggle_mark` do). Apply each step locally (scalar or
   `tree.set_kind(p,p+1,kind)`), push the batch to history + unconfirmed, and keep
   the `push_log_block` change-log entry.
3. Applying a `Step::Block` (shared local/undo/redo/remote helper):
   - `Line0` → `self.first_line_kind = kind`.
   - `Newline(p)` → `self.tree.set_kind(p, p+1, kind)` (if `p < len`).
4. `block_kind(line)` / `blocks(..)`: read via scalar + `kind_at(pos_of_line(L)-1)`.
5. `undo`/`redo`/`apply_step_remote`: Block arms call the shared apply helper on the
   (already history-mapped / rebased) step. Remote apply ignores `prev`.
6. `doc_hash`: fold `first_line_kind` then `tree.kind_runs(0, len)`.
7. `check_invariants`: drop any old block-kinds-length assertion.
8. Update the four block unit tests to the opening-newline model (semantics: split a
   kinded line → first half keeps kind, second half paragraph; merge → earlier
   line's kind wins).

### Tests — the acceptance oracle

- `crates/treapwriter-core/tests/property.rs`: keep `block_kinds_match_reference` but
  update its independent oracle to opening-newline semantics (line L's kind = kind
  assigned to its opening newline; line 0 = scalar; split inserts a paragraph
  break; merge drops the opening newline).
- `crates/treapwriter-core/tests/collab_convergence.rs`: **RE-ENABLE block ops in the
  random `clients_converge` fuzz** — replace the "text+authorship+marks only"
  restriction with an action that also does `set_block_kind` on a random line range
  (a fraction of events, e.g. another ~15%). Keep the existing directed tests. This
  passing IS the deliverable. Update the fuzz comment (remove the v1.1-limitation
  note). Also keep/extend the directed `concurrent_block_set_and_insert_converge`
  and add one where a client SPLITS a kinded line concurrently with another setting
  it.

## Standing rules

Green-commits-only (never commit red). Plain commit messages, single author
`pkrawat1`, **no Claude attribution anywhere**. Run `cargo test --workspace` and
`cargo clippy --workspace --all-targets` (0 warnings) before committing. Do NOT
touch `crates/treapwriter-wasm/**` or `web/**` (a separate lane owns web; wasm is
rebuilt after). If the fuzz will not converge after a genuine effort, STOP and
report the failing seed + your analysis rather than weakening the test.
