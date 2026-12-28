# treapwriter

[Live examples and the guides](https://pkrawat1.github.io/treapwriter/)

A Rust + WebAssembly editor engine inspired by [Wordgard](https://wordgard.net/) (Marijn Haverbeke's 2026 successor to ProseMirror), focused on the parts that make collaborative editors hard:

- **Big documents stay fast**: rope-backed text (O(log n) edits), viewport-virtualized rendering (DOM cost is O(visible lines), not document size).
- **Per-author attribution**: the core knows who typed every character. Attribution survives concurrent edits and is restored on undo. Backed by a size-augmented treap of pieces.
- **Change tracking**: every step records author + timestamp; inspectable change log.
- **Collaboration**: central-authority rebasing (the ProseMirror/Wordgard model): version + unconfirmed changes, deterministic rebase on remote batches. Demo hub with per-client latency simulation.
- **Inline marks**: bold/italic/underline/code as collab-safe `Mark` steps (single-bit toggles with captured previous state): concurrent mark vs. edit converges, foreign concurrent text is never restyled, undo restores exact mark state. Toolbar + Mod-B/I/U + markdown input rules (`**b**`, `*i*`, `` `code` ``).
- **Block structure**: headings, quotes, code blocks, bullet, ordered and task lists, and tables whose cells hold blocks of their own, with merged cells. Block edges are tokens in the text, so concurrent block edits rebase like text does.
- **The usual formatting**: valued marks (link, colour, highlight, font, size), alignment, indent, images and formulas, comments, find and replace, word count, and opening and saving Markdown, HTML and Word files.
- **Rich clipboard**: copies HTML and plain text, and pastes what Word, Google Docs and web pages put on the clipboard. Only allowlisted attributes get in, so no active content survives.

The editor is a `contentEditable` view (`web/src/dom/`). The older canvas renderer in `web/src/canvas/` stays as a performance reference.

## Quick start

You need Rust, and Python for the small server that serves the pages.

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-pack               # or the installer script
./scripts/build-wasm.sh               # builds web/pkg (browser) + pkg-node (tests)
python3 web/e2e/serve.py 8737 .
```

Save this as `editor.html` in the root of the repository and open http://localhost:8737/editor.html:

```html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Editor</title>
<link rel="stylesheet" href="/web/treapwriter.css">
<div id="here" style="height: 600px"></div>
<script type="module">
  import { createEditor } from '/web/src/index.js';

  const ed = await createEditor({
    parent: document.getElementById('here'),
    doc: '<h1>Title</h1><p>Hello <b>world</b></p>',
    onChange: () => console.log(ed.getJSON()), // what to save
  });
</script>
</html>
```

`web/` is a package with no dependencies and no build step of its own, and `web/src/index.js` is its entry point.

The demo pages are at http://localhost:8737/web/dom.html (`?backend=mock` runs it without WebAssembly) and http://localhost:8737/web/dom-collab.html (several editors on one document).

## Guides

- [docs/usage.md](docs/usage.md): putting the editor in your page. Options, saving, files, collaboration, theming, security, limits and keyboard shortcuts.
- [docs/plugins.md](docs/plugins.md): extending it with plugins, atoms and attributes of your own.
- [docs/internals.md](docs/internals.md): how the core, the view and the server work, [why the core is in Rust](docs/internals.md#why-the-core-is-in-rust) and what that costs.

`treapwriter-server` has no accounts: whoever can reach it and knows a document's id reads and writes that document. Read [Sign-in is yours](docs/usage.md#sign-in-is-yours) before you put it on a network.

## Layout

```
crates/treapwriter-core       editor kernel: rope text, changesets, authorship treap, marks, blocks, history, collab
crates/treapwriter-wasm       wasm-bindgen bindings (TpwEditor / TpwServer)
crates/treapwriter-server     WebSocket authority for collaboration
crates/treapwriter-pm-bridge  reads ProseMirror steps into the core
web/                          the editor and its demo pages (no framework, no bundler)
docs/                         the guides
site/                         the website: live examples, and the guides as pages
docs/superpowers/             old design specs (specs/) and plans (plans/), partly replaced since
```

## Website

`node scripts/build-site.mjs` builds it into `dist-site/`, and `python3 web/e2e/serve.py 8737 dist-site` shows it at http://localhost:8737/. `scripts/publish-site.sh` builds it from a clean working tree, which has to be what `main` on GitHub has, and pushes it to the branch `gh-pages`, which GitHub Pages serves.

## Tests

```sh
cargo test --workspace
node --test web/test/*.test.mjs                          # set TSC to a TypeScript compiler to check index.d.ts too
node --test crates/treapwriter-wasm/tests-node/*.test.mjs   # the core through its bindings
bash web/e2e/run.sh                                      # Chrome through Playwright for Python
TPW_BROWSER=firefox bash web/e2e/run.sh                   # the same tests in an installed Firefox, over WebDriver BiDi
python3 scripts/e2e-collab-ws.py                         # editors on the WebSocket server
python3 scripts/long-session.py solo                     # a working day of one person, measured as it goes
python3 scripts/long-session.py people                   # and of three, on the release server
```

The browser tests run each case on the compiled core and on a JS mock with the same API.

## Measured (10.5 M-char / 191k-line document, M-series laptop)

| Operation | Measured | Target |
|---|---|---|
| Load | 264 ms | < 1500 ms |
| `applyEdit` (random positions) | 116 µs avg | < 1 ms |
| 60-line viewport query | 1.95 ms | < 8 ms |
| Undo | ~50 µs | none |
| DOM line divs at any moment | 45 | O(viewport) |

Reproduce with `node scripts/perf-smoke.mjs`.
