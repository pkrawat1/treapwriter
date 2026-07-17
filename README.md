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
