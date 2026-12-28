# treapwriter — Design

**Date:** 2026-07-17 · **Status:** approved for implementation (autonomous session)
**Reference:** [Wordgard](https://wordgard.net/) by Marijn Haverbeke — ProseMirror's successor (July 2026). This project is a Rust/WASM re-imagining of its *architecture*, not a line-by-line port.

## 1. Goals

1. **Big-doc performance.** Editing a 10–50 MB document must stay interactive: O(log n) edits, O(viewport) rendering, no full-document copies on the hot path.
2. **Per-user authorship highlighting.** Every character is attributed to the author who typed it; the view tints each run with that author's (user-picked or generated) color. Authorship survives mapping through edits and is *restored* on undo.
3. **Change tracking.** Every step (transaction) records author + timestamp and is inspectable; the demo shows a live change log.
4. **Collaboration.** Treapwriter-style concurrent editing: central-authority rebasing (ProseMirror `collab` model — version number + unconfirmed local changes, rebase on remote). Demonstrated with two live editors + a latency-simulating in-page hub, and exercised headlessly in tests.
5. **Tests as a first-class deliverable.** Property tests (random ops vs a naive `String` reference model), convergence tests (N simulated clients), unit tests, plus a Node integration test that drives the real WASM build.

## 2. Non-goals (v0, 4-hour budget)

- Rich-text *tree* documents (tables, figures, nested lists). Core is **text-first**; the changeset/authorship/collab architecture is the part being cloned. A schema'd node tree is the natural v1 on top.
- CRDT merging. Treapwriter-lineage editors use authority-based rebasing, which is simpler, deterministic, and testable.
- Full IME/BiDi/variable-font text shaping. Demo view uses a monospace grid with per-line measurement fallback.
- Persistence, auth, real network transport (the hub is in-memory; the protocol is transport-agnostic).

## 3. Architecture

```
crates/treapwriter-core   pure Rust, no wasm deps ── the editor kernel
crates/treapwriter-wasm   wasm-bindgen façade, JSON-batched boundary
web/                   vanilla ES-module demo: virtualized view, collab hub, perf HUD
```

Layering (each unit independently testable):

- `text` — `ropey::Rope` wrapper (`Doc`): UTF-16 code-unit addressed reads/slices/lines. All *public* positions everywhere in this project are **UTF-16 code units** (JS-native); ropey char indices are internal. Boundary clamps positions into valid range and off surrogate halves.
- `change` — `ChangeSet`: sorted, non-overlapping sections over the old doc; each section = `Retain(n)` or `Replace{ old_len, insert, deleted, deleted_spans }`. Self-inverting (deleted text + its authorship captured at apply time). Ops: `apply`, `invert`, `compose`, `map(other, MapSide)`, `map_pos(pos, Assoc)`. This is the mathematical heart; CodeMirror 6's `ChangeSet` is the model.
- `authorship` — `AuthorTree`: an implicit-key, **size-augmented treap of pieces** (live and deleted). Live pieces carry `(len, author)`; deletions stay in the tree as **length-0 tombstone pieces** carrying the removed text + its author, so deleted-text attribution needs no transform-replay and anchors fall out of the in-order walk naturally. Ops: `seed_initial(len, author)` (one piece for a loaded doc); per-edit splice via split/merge in O(log P + k) where P = piece count (~edit count, not chars); `project(from, to)` → coalesced same-author runs for the viewport window; `deletions(from, to)` → tombstones for a track-changes view; `delete_range` returns the removed runs (this is what fills `Section.deleted_spans` for undo authorship restore). Priorities from a per-editor seeded xorshift PRNG — fully deterministic tests. Invariant: Σ live len == doc.len. `AuthorId = u16`; id→name/color mapping lives JS-side. (Fallback if treap misbehaves under property tests: run-length `Vec` behind the same API — swap is contained.)
- `history` — undo/redo stacks of inverted changes; entries owned by the local author, mapped through every later change (local or remote) so undo works mid-collab. Undo restores deleted text *with its original authorship* (from `deleted_spans`).
- `collab` — `CollabClient { version, unconfirmed: Vec<ChangeSet> }` and `CollabServer { version, log }`. Server accepts a batch iff `client_version == server_version` (else client catches up and rebases). Client `receive()` maps unconfirmed over remote and remote over unconfirmed — deterministic because ordering roles are fixed (authority first). The exception is text a client puts in right behind its author's own, which goes ahead of remote text at the same place: see Collaboration in `2026-12-20-dom-view-design.md`.
- `editor` — `Editor` façade tying the above together: `apply(from, to, text, author)`, viewport line queries `{text, spans}` per line, undo/redo, collab endpoints, change log ring buffer.

### Data flow

Local keystroke → JS builds `(from, to, text)` → `Editor.apply` (Rust): build `ChangeSet` → splice rope → splice `SpanList` → push history entry → push to `collab.unconfirmed` → return `{changeJson, dirtyLines}` → JS re-renders dirty viewport lines only.

Remote batch → `CollabClient.receive` → rebased remote applied to doc/spans (attributed to remote authors), unconfirmed rewritten, history entries mapped → dirty lines → render.

## 4. Rust API contract (frozen for parallel lanes)

```rust
pub type AuthorId = u16;

pub struct Doc(ropey::Rope);              // len(), len_lines(), slice, line, u16<->char conv
pub enum Assoc { Before, After }

pub struct ChangeSet { sections: Vec<Section> }  // over old doc, sorted, non-overlapping
enum Section { Retain(usize), Replace { insert: String, deleted: String,
                                        deleted_spans: Vec<(usize, AuthorId)> } }
impl ChangeSet {
    pub fn replace(doc_len: usize, from: usize, to: usize, insert: &str) -> Self; // deleted filled at apply
    pub fn len_before(&self) -> usize;  pub fn len_after(&self) -> usize;
    pub fn invert(&self) -> ChangeSet;
    pub fn compose(&self, other: &ChangeSet) -> ChangeSet;      // self then other
    pub fn map(&self, over: &ChangeSet, before: bool) -> ChangeSet; // OT transform; before=false
        // Tie-break: insertions at the same position — the authority's ("over" during a
        // rebase) text lands first; the mapped change's insertion goes after it.
        // The rebase itself goes through `meet`, which keeps text right behind its
        // author's own.
    pub fn map_pos(&self, pos: usize, assoc: Assoc) -> usize;
}

// (Implementation note: a separate `Transaction` carrier proved unnecessary —
// `Editor::apply_edit` takes author/time directly and the change log records them.)

pub struct Editor { /* doc, spans, history, collab, log */ }
impl Editor {
    pub fn new() -> Self;
    pub fn load(&mut self, text: &str, author: AuthorId);            // resets state
    pub fn apply_edit(&mut self, from: usize, to: usize, text: &str,
                      author: AuthorId, time_ms: f64) -> usize;      // new doc len
    pub fn undo(&mut self) -> Option<usize>;                         // caret pos after undo
    pub fn redo(&mut self) -> Option<usize>;
    pub fn len(&self) -> usize;  pub fn line_count(&self) -> usize;
    pub fn lines(&self, from_line: usize, to_line: usize) -> Vec<LineData>;
    pub fn line_of_pos(&self, pos: usize) -> usize;  pub fn pos_of_line(&self, l: usize) -> usize;
    pub fn text(&self, from: usize, to: usize) -> String;
    // collab — batch-oriented: the server linearizes whole batches, so a client
    // always receives one contiguous batch (entirely its own, or entirely remote).
    pub fn collab_version(&self) -> u64;                             // changes confirmed so far
    pub fn collab_sendable(&self) -> Option<Sendable>;               // (version, unconfirmed changes)
    pub fn collab_receive(&mut self, batch: Batch, own: bool, positions: &[usize]) -> Vec<usize>;
        // own=true  => confirm: drop batch.changes.len() leading unconfirmed, bump version
        // own=false => rebase: remap unconfirmed + history over batch, apply rebased batch
        // Caller-supplied positions (selection anchor/head) come back mapped.
    pub fn change_log(&self, max: usize) -> Vec<LogEntry>;           // recent steps: author, time, summary
    pub fn deletions(&self, from: usize, to: usize) -> Vec<Deletion>; // tombstones in window:
                                                                      // { pos, text, author } (track changes)
}

pub struct Batch { pub author: AuthorId, pub changes: Vec<ChangeSet> }

pub struct LineData { pub text: String, pub spans: Vec<(u32, AuthorId)> } // span lens in UTF-16 units
// Rendering is viewport-virtualized, so the renderer re-queries visible lines after every
// operation — no dirty-line bookkeeping needed. ALL ChangeSet/SpanList lengths are UTF-16
// code units; only `Doc` converts to ropey char indices (O(log n) per boundary).

pub struct CollabServer { version: u64, log: Vec<Batch> }   // version = total accepted changes
impl CollabServer {
    pub fn new() -> Self;
    pub fn try_receive(&mut self, client_version: u64, batch: Batch)
        -> Result<u64, u64>;             // Ok(new_version) | Err(current) => client must catch up first
    pub fn changes_since(&self, version: u64) -> Vec<Batch>;  // whole batches, oldest first
}
```

`ChangeSet` (de)serializes with serde as `{"sections":[{"retain":n}|{"replace":{"insert":s,"deleted":s,"deletedSpans":[[n,a],…]}}]}`.

## 5. WASM / JS API (frozen — mock and bindings implement this verbatim)

```js
class TpwEditor {
  constructor()
  load(text, authorId)                          // resets doc/spans/history/collab
  applyEdit(from, to, text, authorId, timeMs) -> number      // new doc len (utf-16 units)
  undo() -> number   // caret pos after undo, or -1 if nothing to undo
  redo() -> number
  len() -> number
  lineCount() -> number
  lines(fromLine, toLine) -> [{ text, spans: [[len, author], …] }, …]  // toLine exclusive
  lineOfPos(pos) -> number ;  posOfLine(line) -> number
  text(from, to) -> string
  docHash() -> string                            // hash of text+spans (convergence checks)
  collabVersion() -> number
  collabSendable() -> { version, batch } | null  // batch: opaque JSON {author, changes}
  collabReceive(batch, own, positions: number[]) -> number[]  // returns mapped positions
  changeLog(max) -> [{ author, timeMs, from, insLen, delLen, preview }, …]  // newest first
  deletions(from, to) -> [{ pos, text, author }, …]   // deleted-text tombstones in window
}
class TpwServer {
  constructor()
  tryReceive(version, batch) -> number           // new version, or -1 if client is stale
  changesSince(version) -> [batch, …]            // whole batches, oldest first
  version() -> number
}
```

All positions/lengths are UTF-16 code units. Composite payloads cross the boundary as one `serde_wasm_bindgen` value per call (no per-span calls). `console_error_panic_hook` enabled. `web/src/backend.js` exports `loadBackend()` → tries `web/pkg/` WASM, falls back to `mock-editor.js` (same API) and logs which one is active.

## 6. Collab protocol (demo + tests)

1. Client edits locally, immediately applied; changes accumulate in `unconfirmed`.
2. Hub (in-page `class Hub` in JS wrapping `TpwServer`, with per-client artificial latency): client submits `(version, changes)`. If stale, hub replies "behind"; client pulls `changesSince(version)`, `collab_receive`s (rebasing unconfirmed), retries.
3. Hub broadcasts each accepted batch to every client; a client receiving its own batch back (`own=true`) confirms those changes, others rebase (`own=false`).
4. Convergence invariant (tested): after quiescence all clients' `(text, spans)` are byte-identical, incl. the server's shadow doc.

## 7. Web demo (`web/`)

- **No framework, no bundler**: `wasm-pack --target web` → `web/pkg/`; static server for dev.
- **Virtualized view**: scroll container + full-height spacer; only visible lines (+8 overscan) rendered as absolutely-positioned monospace divs; spans → `<span style="background: <authorColor @ 28% alpha>">`. Re-render = only dirty/visible lines.
- **Input**: hidden textarea tracking caret (keydown for nav/delete/enter, `input` for text, paste event, basic compositionend). Custom caret div + selection rects. Mouse click/drag → position via per-char `canvas.measureText` of that line only.
- **Pages**: `index.html` — single editor + user switcher (name + color picker, "random color"), authorship legend, change-log panel, perf HUD (last op µs, render ms, doc size), "Generate 10 MB doc" button. `collab.html` — two editors, latency sliders, typing bots, convergence indicator.
- Author colors: JS `Map<authorId,{name,color}>`; deterministic HSL from id by default, overridable via picker.

## 8. Testing

- **Property tests (proptest)** in core: random edit scripts (≤200 steps) checked against a naive `String`+`Vec<AuthorId>` reference model — text equality, span-sum invariant, authorship equality; `invert` round-trips; `compose` ≡ sequential apply; `map` commutes (authority order); undo/redo restores text + authorship.
- **Collab convergence**: 2–4 simulated clients, random interleaved edits + delayed delivery through `CollabServer`, assert identical `(text, spans)` at quiescence. Run as proptest.
- **Unit tests** per module (UTF-16 boundary cases: emoji, surrogate clamp; line queries; history edge cases).
- **Node integration test** (`web/test/collab.test.mjs`, `wasm-pack --target nodejs` build): drives the real WASM API through the collab protocol, doubles as the collaboration usage example.
- **Browser verification**: drive the demo in a real browser (typing, colors, undo, collab, 10 MB doc timings) before calling it done.

## 9. Performance targets (10 MB / ~150k-line doc, M-series laptop)

load < 1.5 s · keystroke apply < 1 ms · viewport query+render < 8 ms · memory < 4× text size. HUD displays measured numbers. Authorship: O(log P) splice per edit, O(log P + w) windowed viewport projection (treap).

## 10. Alternatives considered

- **Own rope vs `ropey`**: chose ropey (battle-tested, UTF-16 metrics built in). The novel work is changesets/authorship/collab, not re-deriving a rope. Own rope = the whole budget on one module.
- **CRDT (yrs/diamond-types or custom) vs rebasing**: rebasing chosen — matches treapwriter lineage, far less code, deterministic tests, central authority is how real deployments of PM/treapwriter collab work anyway.
- **contenteditable vs virtualized custom view**: contenteditable cannot do 10 MB docs (DOM = document size) and fights authorship spans; custom view renders O(viewport) and makes coloring trivial. Trade-off: we own caret/selection/IME, kept basic.
- **Rich tree model now vs text-first**: text-first; tree is additive later and would consume the budget in schema plumbing rather than the requested features (perf, authorship, collab, tests).

## 10.5 v0.2 delta — marks + plugin layer (FROZEN contract)

Adds inline marks and a JS plugin surface. The block tree remains v1.

**Marks**: `Marks(u8)` bitflags — 1=BOLD, 2=ITALIC, 4=UNDERLINE, 8=CODE.
- `AuthorTree` pieces carry `(len, author, marks)`; coalescing requires equal `(author, marks)`; tombstones keep their marks. `project` returns `(len, author, marks)` runs.
- Inserted text: `marks: Option<Marks>` on `apply_edit` — `None` inherits from the char left of the insertion point (pos 0: right), `Some(m)` is exact (view supplies sticky-caret marks).

**Step** (replaces bare ChangeSet as the unit of change everywhere — history entries, collab batches, wire):
```rust
pub enum Step {
  Replace(ChangeSet),                       // existing semantics, unchanged
  Mark { from: usize, to: usize, mark: u8 /*single bit*/, on: bool,
         prev: Vec<(usize, bool)> },        // prev = that bit's runs over [from,to) at
}                                           //        apply time (captured), for invert
```
- `Mark` apply: set/clear ONE bit over the range; authors and other bits untouched (concurrent different-bit ops commute; same-bit overlap = deterministic server order).
- `Mark` invert: restore `prev` bit-runs (a `Mark`-shaped step applying stored runs).
- Mapping: `Mark` over `Replace` remaps the range — shrinks around deletions, SPLITS around insertions (foreign concurrent text is never restyled); a split emits multiple `Mark` steps with `prev` sliced by segment; annihilated range ⇒ step dropped. `Replace` over `Mark` and `Mark` over `Mark`: positions unchanged.
- `Editor::toggle_mark(from, to, mark, on, author, time_ms)`; history + collab + change log (entry kind `"mark"`, preview like `+bold`/`−bold`) treat it as a normal step. Batches/versions count steps.

**JS wire (v0.2)** — `lines()` spans become **triples** `[len, author, marks]`; new: `toggleMark(from, to, mark, on, author, timeMs)`, `marksAt(pos) -> number`; `applyEdit(..., marks)` optional last arg (`-1`/omitted = inherit). `changeLog` entries gain `kind: "edit"|"mark"`. Everything else unchanged.

**View**: toolbar B/I/U/code buttons + Mod-B/I/U keybindings; sticky caret marks (toggling with empty selection arms marks for the next insertion); span rendering adds classes `tpw-b`/`tpw-i`/`tpw-u`/`tpw-code`.

**Plugins (JS-side, view-level)** — `view.use(plugin)` where plugin is
`{ name, keymap?: {"Mod-b": (view)=>bool, ...}, inputRules?: [{regex /*tested against text before caret on insert*/, apply(view, match, from, to)}], decorate?: (lineIndex, lineData) => [{from, to, cls}] /*line-local utf16 offsets*/, onTransaction?: (view, info)=>void }`.
Plugin keymaps run before built-ins (first true wins); decorations overlay authorship spans (extra CSS classes, never replace them). Example plugins shipped: `markdownInputRules` (`**b**`→bold, `*i*`→italic, `` `x` ``→code) and `searchHighlight` (toolbar box, decorates viewport matches).

**Tests**: property — mark runs vs reference `Vec<u8>` bitsets under random edit+mark scripts; Mark invert round-trip; Mark-over-Replace mapping vs reference; convergence fuzz extended with mark ops. Node integration: concurrent bold vs overlapping edit converges incl. marks (docHash covers marks). Mock mirrors all of it.

## 11. Lanes & milestones

- **Lane A (core, critical path)**: change.rs + text.rs + authorship.rs + property tests → then history.rs + collab.rs + editor.rs + convergence tests.
- **Lane B (wasm)**: bindings per §5 against the frozen contract; nodejs + web builds.
- **Lane C (web)**: view + demo against §5 with a temporary JS mock of `TpwEditor`; swap to real pkg at integration.
- Integration → browser verification → `/code-review` → fixes → final report.
