# wordgard-rust — Design

**Date:** 2026-07-17 · **Status:** approved for implementation (autonomous session)
**Reference:** [Wordgard](https://wordgard.net/) by Marijn Haverbeke — ProseMirror's successor (July 2026). This project is a Rust/WASM re-imagining of its *architecture*, not a line-by-line port.

## 1. Goals

1. **Big-doc performance.** Editing a 10–50 MB document must stay interactive: O(log n) edits, O(viewport) rendering, no full-document copies on the hot path.
2. **Per-user authorship highlighting.** Every character is attributed to the author who typed it; the view tints each run with that author's (user-picked or generated) color. Authorship survives mapping through edits and is *restored* on undo.
3. **Change tracking.** Every step (transaction) records author + timestamp and is inspectable; the demo shows a live change log.
4. **Collaboration.** Wordgard-style concurrent editing: central-authority rebasing (ProseMirror `collab` model — version number + unconfirmed local changes, rebase on remote). Demonstrated with two live editors + a latency-simulating in-page hub, and exercised headlessly in tests.
5. **Tests as a first-class deliverable.** Property tests (random ops vs a naive `String` reference model), convergence tests (N simulated clients), unit tests, plus a Node integration test that drives the real WASM build.

## 2. Non-goals (v0, 4-hour budget)

- Rich-text *tree* documents (tables, figures, nested lists). Core is **text-first**; the changeset/authorship/collab architecture is the part being cloned. A schema'd node tree is the natural v1 on top.
- CRDT merging. Wordgard-lineage editors use authority-based rebasing, which is simpler, deterministic, and testable.
- Full IME/BiDi/variable-font text shaping. Demo view uses a monospace grid with per-line measurement fallback.
- Persistence, auth, real network transport (the hub is in-memory; the protocol is transport-agnostic).

## 3. Architecture

```
crates/wordgard-core   pure Rust, no wasm deps ── the editor kernel
crates/wordgard-wasm   wasm-bindgen façade, JSON-batched boundary
web/                   vanilla ES-module demo: virtualized view, collab hub, perf HUD
```

Layering (each unit independently testable):

- `text` — `ropey::Rope` wrapper (`Doc`): UTF-16 code-unit addressed reads/slices/lines. All *public* positions everywhere in this project are **UTF-16 code units** (JS-native); ropey char indices are internal. Boundary clamps positions into valid range and off surrogate halves.
- `change` — `ChangeSet`: sorted, non-overlapping sections over the old doc; each section = `Retain(n)` or `Replace{ old_len, insert, deleted, deleted_spans }`. Self-inverting (deleted text + its authorship captured at apply time). Ops: `apply`, `invert`, `compose`, `map(other, MapSide)`, `map_pos(pos, Assoc)`. This is the mathematical heart; CodeMirror 6's `ChangeSet` is the model.
- `authorship` — `SpanList`: run-length `Vec<(len, AuthorId)>` covering the doc (invariant: Σlen == doc.len). Spliced during `apply`; coalesces adjacent same-author runs. `AuthorId = u16`; id→name/color mapping lives JS-side.
- `history` — undo/redo stacks of inverted changes; entries owned by the local author, mapped through every later change (local or remote) so undo works mid-collab. Undo restores deleted text *with its original authorship* (from `deleted_spans`).
- `collab` — `CollabClient { version, unconfirmed: Vec<ChangeSet> }` and `CollabServer { version, log }`. Server accepts a batch iff `client_version == server_version` (else client catches up and rebases). Client `receive()` maps unconfirmed over remote and remote over unconfirmed — deterministic because ordering roles are fixed (authority first).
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
    pub fn map_pos(&self, pos: usize, assoc: Assoc) -> usize;
}

pub struct Transaction { pub change: ChangeSet, pub author: AuthorId, pub time_ms: f64 }

pub struct Editor { /* doc, spans, history, collab, log */ }
impl Editor {
    pub fn new() -> Self;
    pub fn load(&mut self, text: &str, author: AuthorId);            // resets state
    pub fn apply_edit(&mut self, from: usize, to: usize, text: &str,
                      author: AuthorId, time_ms: f64) -> AppliedChange;
    pub fn undo(&mut self) -> Option<AppliedChange>;                 // local author's steps
    pub fn redo(&mut self) -> Option<AppliedChange>;
    pub fn len(&self) -> usize;  pub fn line_count(&self) -> usize;
    pub fn lines(&self, from_line: usize, to_line: usize) -> Vec<LineData>;
    pub fn line_of_pos(&self, pos: usize) -> usize;  pub fn pos_of_line(&self, l: usize) -> usize;
    pub fn text(&self, from: usize, to: usize) -> String;
    // collab — batch-oriented: the server linearizes whole batches, so a client
    // always receives one contiguous batch (entirely its own, or entirely remote).
    pub fn collab_version(&self) -> u64;                             // changes confirmed so far
    pub fn collab_sendable(&self) -> Option<Sendable>;               // (version, unconfirmed changes)
    pub fn collab_receive(&mut self, batch: Batch, own: bool) -> ReceiveResult;
        // own=true  => confirm: drop batch.changes.len() leading unconfirmed, bump version
        // own=false => rebase: remap unconfirmed + history over batch, apply rebased batch
    pub fn change_log(&self, max: usize) -> Vec<LogEntry>;           // recent steps: author, time, summary
}

pub struct Batch { pub author: AuthorId, pub changes: Vec<ChangeSet> }

pub struct LineData { pub text: String, pub spans: Vec<(u32, AuthorId)> } // span lens in UTF-16 units
pub struct AppliedChange { pub change: ChangeSet, pub dirty_from_line: usize,
                           pub dirty_to_line_old: usize, pub dirty_to_line_new: usize,
                           pub new_len: usize }

pub struct CollabServer { version: u64, log: Vec<Batch> }   // version = total accepted changes
impl CollabServer {
    pub fn new() -> Self;
    pub fn try_receive(&mut self, client_version: u64, batch: Batch)
        -> Result<u64, u64>;             // Ok(new_version) | Err(current) => client must catch up first
    pub fn changes_since(&self, version: u64) -> Vec<Batch>;  // whole batches, oldest first
}
```

`ChangeSet` (de)serializes with serde as `{"sections":[{"retain":n}|{"replace":{"insert":s,"deleted":s,"deletedSpans":[[n,a],…]}}]}`.

## 5. WASM / JS API (wasm-bindgen, camelCase)

`WgEditor`: `new`, `load(text, author)`, `applyEdit(from,to,text,author) -> JsValue(AppliedChange+changeJson)`, `undo()/redo()`, `len()`, `lineCount()`, `lines(from,to) -> JsValue([{text, spans:[[len,author],…]},…])`, `lineOfPos/posOfLine`, `text(from,to)`, `collabVersion()`, `collabSendable()`, `collabReceive(fromVersion, changesJson, ownCount)`, `changeLog(max)`.
`WgServer`: `new`, `tryReceive(version, changesJson) -> number|-1`, `changesSince(version) -> JsValue`, `version()`.
All composite payloads cross the boundary as one `serde_wasm_bindgen` value per call (no per-span calls). `console_error_panic_hook` in debug builds.

## 6. Collab protocol (demo + tests)

1. Client edits locally, immediately applied; changes accumulate in `unconfirmed`.
2. Hub (in-page `class Hub` in JS wrapping `WgServer`, with per-client artificial latency): client submits `(version, changes)`. If stale, hub replies "behind"; client pulls `changesSince(version)`, `collab_receive`s (rebasing unconfirmed), retries.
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

load < 1.5 s · keystroke apply < 1 ms · viewport query+render < 8 ms · memory < 4× text size. HUD displays measured numbers; `SpanList` splice is O(runs) — acceptable at demo scale (runs ≪ chars); noted as future sum-tree.

## 10. Alternatives considered

- **Own rope vs `ropey`**: chose ropey (battle-tested, UTF-16 metrics built in). The novel work is changesets/authorship/collab, not re-deriving a rope. Own rope = the whole budget on one module.
- **CRDT (yrs/diamond-types or custom) vs rebasing**: rebasing chosen — matches wordgard lineage, far less code, deterministic tests, central authority is how real deployments of PM/wordgard collab work anyway.
- **contenteditable vs virtualized custom view**: contenteditable cannot do 10 MB docs (DOM = document size) and fights authorship spans; custom view renders O(viewport) and makes coloring trivial. Trade-off: we own caret/selection/IME, kept basic.
- **Rich tree model now vs text-first**: text-first; tree is additive later and would consume the budget in schema plumbing rather than the requested features (perf, authorship, collab, tests).

## 11. Lanes & milestones

- **Lane A (core, critical path)**: change.rs + text.rs + authorship.rs + property tests → then history.rs + collab.rs + editor.rs + convergence tests.
- **Lane B (wasm)**: bindings per §5 against the frozen contract; nodejs + web builds.
- **Lane C (web)**: view + demo against §5 with a temporary JS mock of `WgEditor`; swap to real pkg at integration.
- Integration → browser verification → `/code-review` → fixes → final report.
