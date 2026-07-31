# wordgard-rust

A Rust + WebAssembly editor engine inspired by [Wordgard](https://wordgard.net/) (Marijn Haverbeke's 2026 successor to ProseMirror), focused on the parts that make collaborative editors hard:

- **Big documents stay fast** — rope-backed text (O(log n) edits), viewport-virtualized rendering (DOM cost is O(visible lines), not document size).
- **Per-author attribution** — every character knows who typed it; the view tints each run with that author's color. Attribution survives concurrent edits and is restored on undo. Backed by a size-augmented treap of pieces with deletion tombstones (so deleted text stays attributed too — track-changes for free).
- **Change tracking** — every step records author + timestamp; inspectable change log.
- **Collaboration** — central-authority rebasing (the ProseMirror/Wordgard model): version + unconfirmed changes, deterministic rebase on remote batches. Demo hub with per-client latency simulation.
- **Inline marks** — bold/italic/underline/code as collab-safe `Mark` steps (single-bit toggles with captured previous state): concurrent mark vs. edit converges, foreign concurrent text is never restyled, undo restores exact mark state. Toolbar + Mod-B/I/U + markdown input rules (`**b**`, `*i*`, `` `code` ``).
- **Block structure** — a per-line block layer: paragraph, H1–H6, blockquote, code block, bullet/ordered list, as collab-safe `Block` steps. Kind rides each line's *opening* newline character (line 0 is a position-independent scalar instead) — the same treap machinery that already makes marks converge — so concurrent block edits, including concurrent line-splits, converge too. Toolbar dropdown + markdown input rules (`# `, `## `, `### `, `> `, `- `, `1. `).
- **Rich clipboard** — copy/cut the selection as structured, sanitized HTML (+ plain-text fallback); paste HTML or plain text back as blocks + marks. Pure web/JS, no core/wasm change. Sanitization is structural: the parser reads only tag names and text, never attributes, so no active content survives.
- **Plugins (JS)** — `view.use({keymap, inputRules, decorate, onTransaction})`; the built-in formatting keymap is itself a plugin, and search-highlight ships as a decoration example.
- **Widget plugins** — table, math, image, and code-highlight ship as `view.use()` plugins over a `widgets: {match, create}` capability (real DOM islands over the canvas, not painted text) plus the existing `decorate()` seam: **table** is an editable grid (row/col insert-delete, column resize, Tab navigation); **math** renders `$$LaTeX$$` with click-to-edit source and a small offline LaTeX-subset renderer; **image** shows `![alt](src)` as a real `<img>` with a drag-to-resize handle; **code** blocks get keyword/string/number/comment coloring. Plugins contribute toolbar buttons (`toolbarItems: [{id, label, run(view)}]`); see `docs/superpowers/specs/2026-07-31-demo-widget-plugins-design.md`.
- **Tested** — property tests against a naive reference model (text + authorship + marks + block-kind differential testing), OT transform (TP1) checks, multi-client convergence tests (now mixing in block-kind ops too), plus Node integration tests driving the real WASM build — including block/collab coverage and a real HTTP long-poll server (`examples/collab-server.mjs`, zero dependencies, snapshot late-join via `collabJoin`).

## Layout

```
crates/wordgard-core   editor kernel: rope text, changesets, authorship treap, marks, blocks, history, collab
crates/wordgard-wasm   wasm-bindgen bindings (WgEditor / WgServer)
web/                   demo: virtualized editor view, collab playground, rich clipboard (no framework, no bundler)
docs/superpowers/      design specs (specs/) + execution plans (plans/)
```

## Build & run

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-pack               # or the installer script
./scripts/build-wasm.sh               # builds web/pkg (browser) + pkg-node (tests)

# serve the demo
python3 -m http.server 8737 --directory web
# open http://localhost:8737/          (single editor, authorship colors, blocks + rich clipboard, 10 MB stress)
# open http://localhost:8737/collab.html  (two clients + latency-simulated hub)
```

## Tests

```sh
cargo test --workspace                                        # unit + property + convergence (incl. blocks)
node --test web/test/*.test.mjs                                # JS mock backend + plugin + clipboard tests
node --test crates/wordgard-wasm/tests-node/*.test.mjs         # collab + blocks protocol over real WASM
```

The demo falls back to a JS mock backend (same API) if `web/pkg/` hasn't been built, and shows which backend is active.

## Measured (10.5 M-char / 191k-line document, M-series laptop)

| Operation | Measured | Target |
|---|---|---|
| Load | 264 ms | < 1500 ms |
| `applyEdit` (random positions) | 116 µs avg | < 1 ms |
| 60-line viewport query | 1.95 ms | < 8 ms |
| Undo | ~50 µs | — |
| DOM line divs at any moment | 45 | O(viewport) |

Reproduce with `node scripts/perf-smoke.mjs`.

**Test suite: 206 tests.** 77 Rust core (unit + proptest properties incl. TP1 transform commutation with
authorship+marks, an independent per-line block-kind oracle test, and a multi-client convergence fuzz with
randomized delivery — ~20% mark toggles, ~15% block-kind sets, and a server shadow, re-verified clean at
5000 cases after the block-convergence fix) · 12 Node integration tests driving the real WASM through the
collab protocol (concurrent same-position inserts, attribution-through-rebase, undo propagation, concurrent
mark-vs-edit, block-kind-vs-line-split convergence, a 300-op 3-client fuzz, and two end-to-end tests over the
real HTTP authority) · 117 web tests (mock backend + plugins + clipboard — HTML sanitize/parse/serialize and
paste round-trips).

## Roadmap / limitations

Honest state, not a finished document editor:

- **Blocks are a per-*line* model.** Every line carries exactly one block kind (paragraph, heading, quote,
  code, list item) on its opening newline; line 0's kind lives in a position-independent scalar instead.
  That keeps the public position space identical to the flat-text model, so every existing position/OT/
  collab test and tool stays valid — but it deliberately diverges from the in-band sentinel-token design in
  `docs/superpowers/specs/2026-07-17-wordgard-rust-v1-tree-design.md`, traded for stability. A line *is* a
  block, so blocks don't nest. (The first cut of this feature carried block kind as a content-range
  `Step::Block` re-resolved to lines on apply, which diverged under concurrent line-splits; see
  `docs/superpowers/specs/2026-07-17-block-convergence-fix.md` for the failure mode and the opening-newline
  fix that replaced it.)
- **No tables or figures.** Nested containers (table ▸ row ▸ cell ▸ blocks) need the sentinel-token document
  model — in-band open/close tokens plus a `BlockTree` — which is designed
  (`docs/superpowers/plans/2026-07-17-tables-arc-migration.md`) but not built. It's a foundational change to
  the position model, not an incremental lane on top of this one, so it's the next major arc — schema
  validation, IME/BiDi/accessibility hardening, and a final full-suite integration pass all follow after it
  (see `docs/superpowers/plans/2026-07-17-road-to-100.md` for the full lane breakdown).
- **Rich-paste undo isn't batched.** A single paste can take several undo steps to fully unwind — there's no
  transaction/grouping mechanism in the codebase yet.
- **Change-log display glitch.** The sidebar change log only special-cases `mark` entries; `block` entries
  render with the generic "edit" chip (and no length suffix) instead of a dedicated "block" one. Cosmetic
  only — the underlying log data is correct.
