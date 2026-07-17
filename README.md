# wordgard-rust

A Rust + WebAssembly editor engine inspired by [Wordgard](https://wordgard.net/) (Marijn Haverbeke's 2026 successor to ProseMirror), focused on the parts that make collaborative editors hard:

- **Big documents stay fast** — rope-backed text (O(log n) edits), viewport-virtualized rendering (DOM cost is O(visible lines), not document size).
- **Per-author attribution** — every character knows who typed it; the view tints each run with that author's color. Attribution survives concurrent edits and is restored on undo. Backed by a size-augmented treap of pieces with deletion tombstones (so deleted text stays attributed too — track-changes for free).
- **Change tracking** — every step records author + timestamp; inspectable change log.
- **Collaboration** — central-authority rebasing (the ProseMirror/Wordgard model): version + unconfirmed changes, deterministic rebase on remote batches. Demo hub with per-client latency simulation.
- **Tested** — property tests against a naive reference model (text + authorship differential testing), OT transform (TP1) checks, multi-client convergence tests, plus a Node integration test driving the real WASM build.

## Layout

```
crates/wordgard-core   editor kernel: rope text, changesets, authorship treap, history, collab
crates/wordgard-wasm   wasm-bindgen bindings (WgEditor / WgServer)
web/                   demo: virtualized editor view, collab playground (no framework, no bundler)
docs/superpowers/specs/  design spec
```

## Build & run

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-pack               # or the installer script
./scripts/build-wasm.sh               # builds web/pkg (browser) + pkg-node (tests)

# serve the demo
python3 -m http.server 8737 --directory web
# open http://localhost:8737/          (single editor, authorship colors, 10 MB stress)
# open http://localhost:8737/collab.html  (two clients + latency-simulated hub)
```

## Tests

```sh
cargo test --workspace                                            # unit + property + convergence
node --test web/test/*.test.mjs                                   # JS mock backend tests
node --test crates/wordgard-wasm/tests-node/collab.test.mjs       # collab protocol over real WASM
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

**Test suite: 84 tests.** 48 Rust (unit + 6 proptest properties incl. TP1 transform commutation and a
multi-client convergence fuzz with randomized delivery + server shadow) · 32 JS mock tests ·
4 Node integration tests driving the real WASM through the collab protocol (concurrent same-position
inserts, attribution-through-rebase, undo propagation, 300-op 3-client fuzz).
