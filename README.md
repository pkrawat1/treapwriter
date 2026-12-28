# treapwriter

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

## Embed the editor

Build the core once with `./scripts/build-wasm.sh`. `web/` is then a package with no dependencies and no build step, and `web/src/index.js` is its entry point.

```html
<link rel="stylesheet" href="/web/treapwriter.css" />
<div id="here" style="height: 600px"></div>
<script type="module">
  import { createEditor } from '/web/src/index.js';

  const ed = await createEditor({
    parent: document.getElementById('here'),
    doc: '<h1>Title</h1><p>Hello <b>world</b></p>',
    onChange: () => save(ed.getJSON()),
  });
</script>
```

The editor fills the height of `parent` and scrolls inside it. In a parent without a height it grows with the text.

| Option | Meaning |
|---|---|
| `doc` | A snapshot from `getJSON()`, an HTML string or plain text. A string counts as HTML when it holds markup. `{ html }` and `{ text }` say which it is. |
| `editor` | A `TpwEditor` you made yourself, in place of `doc`. A collaboration session starts this way. An editor made from `doc` is for one person: it does not keep its changes for a server, and `collabSendable()` throws once some are gone. For an editor of your own that no session will ever use, `editor.setAlone(true)` saves that memory too. |
| `author` | The number edits are attributed to, or a function that returns it. Default 1. |
| `readOnly`, `mode`, `label` | Start read-only. `mode` is `'edit'`, `'suggest'` (edits become suggestions to accept or reject) or `'view'`. The accessible name of the text. |
| `plugins`, `atoms`, `keymap` | See below. `keymap: false` or a list of names leaves built-in shortcuts out. |
| `toolbar` | `true` by default. An element puts the row there, `{ host, undo, redo }` uses your own buttons, `false` leaves it out. |
| `find`, `inputRules`, `outline`, `print` | On by default. The outline lists the headings beside the page once the toolbar's insert menu or `ui.outline.open()` opens it. |
| `comments`, `suggestions`, `wordCount` | Off by default. `true`, or options as in `index.d.ts`. |
| `versions` | Off by default. `{ store }` keeps earlier versions of the document where your `list`, `load`, `save` and `rename` put them (`VersionStore` in `index.d.ts`). The reader can compare them and go back to one. `true` keeps them in memory. |
| `phrases` | UI strings by the keys in `src/dom/phrases.js`. They hold for the whole page. |
| `onChange`, `onTransaction`, `onSelectionChange`, `onFocus`, `onBlur` | The events below. |

It returns `{ view, editor, ui, getJSON, setJSON, getHTML, setHTML, setReadOnly, on, off, focus, destroy }`. Undo never goes back past a load, neither the first one nor a `setJSON` or `setHTML`. Once the editor has exchanged edits in a collaboration session those two throw, because peers would go on editing the old document. Use `importIR(view, htmlToIR(html), { replace: true })` there, which is an edit. `destroy()` removes the view, every part around it and their listeners.

The colours follow the `color-scheme` of the page around the editor. `data-theme="light"` or `"dark"` on the root element picks one.

In a shadow root the page's styles do not reach the editor, so link `treapwriter.css` in there. Set colours of your own on the element that holds the root: the sheet sets them anew for what is inside, over what the page around it gives.

With `print` on, the whole document is on paper and not only the part in the window. For as long as that takes, the elements around the editor lose their height, clipping, transforms and fixed position in print, and nothing else of the page changes. The paper size and margins are the page's own until the document has a page setup, whose header and footer Firefox does not print. Above 50,000 blocks a notice says that only the part on screen is printed.

`web/index.d.ts` has the types of all of this.

### Screen readers

Each editor has one polite live region beside its text. It tells of what the user did and could not hear of otherwise, such as an undo in another paragraph or an accepted suggestion, and of a lost connection or a lock. It says nothing of typing or of peers' edits. `ed.view.announce('Saved')` puts a message of yours there. A `notify` of your own takes the place of the editor's notices, so it has to announce them too.

Alt+F10 goes to the toolbars and popovers, Alt+F12 to the comment or suggestion at the caret, Shift+F10 opens the menu of a table or a numbered item, and Escape goes back. The text of a document longer than 2000 blocks is only in the page around what shows, so a screen reader's own list of headings holds no others.

### Changes

`transaction` fires once for each local edit and once for each batch from peers. `change` is the same event under its older name.

```js
ed.on('transaction', ({ kind, remote, seq, changes, selection }) => {});
```

`changes` lists `{ from, delLen, insLen }`, each over the text the one before it left. It is empty when only formatting changed and `null` when another document was loaded. `kind` says what happened: `edit`, `mark`, `format`, `block`, `comment`, `paste`, `undo`, `redo`, `dom` (the browser changed the text itself, as an IME does), `remote` or `load`. A handler may edit. Its edit is reported after the event being handled.

To keep a position while the document changes, store it with the `seq` of that moment and map it when you need it:

```js
const seq = ed.editor.changeSeq();
const range = [7, 12];
// later, after any number of local and remote edits
const now = ed.view.mapPositions(range, seq); // null when another document was loaded since
```

Positions count UTF-16 units, and each edge of a block takes one.

### Plugins

`view.use(plugin, { priority })` adds a plugin and returns a function that takes it out. Every field is optional.

```js
import { insertText } from '/web/src/index.js';

const words = {
  name: 'words',
  keymap: { 'Mod-Shift-Alt-w': (view) => view.command((ctx, from, to) => insertText(ctx, from, to, 'word')) },
  inputRules: [{ regex: /->$/, suggests: true, apply: (view, match, from, to) => view.command((ctx) => insertText(ctx, from, to, '→')) }],
  highlights: { todo: 'background-color: #fff3a3' },
  decorate: (view, { from, to }) => view.textBlocks(from, to).flatMap(({ text, pos }) =>
    [...text.matchAll(/TODO/g)].map((m) => ({ from: pos + m.index, to: pos + m.index + 4, name: 'todo' }))),
  init(view) {},
  destroy(view) {},
  readOnlyChanged(view, on) {},
};
```

`command(fn)` runs an edit over the selection as one undo step and does nothing in a read-only view. `fn` may return the selection to show, `{ anchor, head }`; without one the selection stays on its text. `applyUntracked(fn)` is for a change the user did not make, which undo passes over.

Pasted and dropped content has four hooks. `transformPasted(ir)` returns the content to use instead, `handlePaste(view, event, ir)` and `handleDrop(view, event, ir, pos)` return true when they did the work themselves, and `uploadImage(file)` returns a promise of an address, so that images are stored on your server and not in the document. Until then the document has a placeholder, which goes if the upload fails or its page closes; `view.uploading` counts those under way, for a page that wants to ask before it closes.

`decorate` returns ranges to paint in the text near the window. They go through the CSS Custom Highlight API, so they add no nodes to the text and can only change colours, underlines and shadows. A browser without the API shows the text plain. The names `find`, `find-current` and `comment-pending` are taken. `codeHighlight()` is a plugin of this kind that colours code blocks in JavaScript and languages like it. Call `view.redecorate()` when the answer changes and the document has not.

### Atoms

An atom is a paragraph drawn as one object. Its text is what is stored, so it copies, syncs and undoes like any paragraph. Images, formulas, page breaks, horizontal lines and tables of contents are atoms. `insertPageBreak(view)`, `insertLine(view)` and `insertContents(view)` put in the last three, and `insertFootnote(view)` a footnote, for a page without the toolbar. `openPageSetup(view)` opens the dialog for paper, margins, header and footer, and `getPageSetup(view)` and `setPageSetup(view, changes)` do without it. `copyFormat`, `applyFormat` and `changeCase` do what the toolbar's other buttons do.

```js
atoms: {
  embed: {
    match: ({ text }) => (text.startsWith('embed:') ? { id: text.slice(6) } : null),
    toDOM: (atom, view) => Object.assign(view.doc.createElement('div'), { textContent: `Embed ${atom.id}` }),
  },
}
```

### Your own attributes

A mark or block attribute whose name starts with `x-` is yours, except for `x-tpw-`, where the editor keeps the names that links to headings use, which text is a footnote and the page setup: `x-`, then 1 to 32 lowercase letters, digits or hyphens, with a value of at most 256 bytes and no control characters. Set one inside `view.command` with `ctx.editor.setMarkAttr(from, to, 'x-mention', 'u1', ctx.author, ctx.now())`, or `setBlockAttr` for the blocks from `from` to `to`. It shows as `data-x-...` on the element of its run or block, syncs to peers, and goes through copy, paste and HTML both ways. HTML does not keep one set on a table row.

Do not trust the value. It can come from a peer or from any page the user copied from.

## Text from outside

A pasted page, an opened file and a peer's edit are all text somebody else wrote. None of it becomes markup: the document holds text, marks and attributes, each attribute is checked where it enters (`crates/treapwriter-core/src/marks.rs`, `block.rs`) and again where it is drawn or exported, and a link opens only as `http`, `https`, `mailto` or `tel`.

One thing does reach the network without a click: a picture whose address is `http` or `https` is fetched when it is shown, whoever put it there, as in any page. A host that wants none of that says so with `img-src`.

The editor runs under a content security policy that allows no inline script or style and no `eval`:

```
script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'
```

`'wasm-unsafe-eval'` is for the compiled core, `data:` and `blob:` for pasted and uploaded pictures, and `connect-src` for your own server. `web/e2e/test_csp.py` holds it to this.

A pattern typed into the find bar that could take very long (`(a+)+$`) is tried in a worker first (`web/src/dom/find-worker.js`, loaded from beside `find-trial.js`) and given up after 5 seconds. Where a page allows no worker, the pattern runs on the page as it is. Replace all runs a pattern on the page without the trial.

`treapwriter-server` has no accounts: whoever can reach it and knows a document's id reads and writes that document. It takes a socket only from a page it served itself, or from an origin named with `--allow-origin`. Behind a proxy that changes the `Host` header, name the public origin there. One submit is at most 256 MB and has ten minutes to arrive while others wait for it, a document keeps at most 32 MB of comment operations, and nothing limits how many documents there are or how long their logs get. A batch is refused if it could leave one block or one run of text with more than 64 attributes that are not the editor's own (`x-` keys, and keys this version does not know).

## Layout

```
crates/treapwriter-core       editor kernel: rope text, changesets, authorship treap, marks, blocks, history, collab
crates/treapwriter-wasm       wasm-bindgen bindings (TpwEditor / TpwServer)
crates/treapwriter-server     WebSocket authority for collaboration
crates/treapwriter-pm-bridge  reads ProseMirror steps into the core
web/                       the editor and its demo pages (no framework, no bundler)
docs/superpowers/          design specs (specs/) + execution plans (plans/)
```

## Build & run

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-pack               # or the installer script
./scripts/build-wasm.sh               # builds web/pkg (browser) + pkg-node (tests)

# serve the demos
python3 web/e2e/serve.py 8737 web
# http://localhost:8737/dom.html         the editor (?backend=mock runs it without WebAssembly)
# http://localhost:8737/dom-collab.html  several editors on one document
```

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

## Limits

- HTML drops the `x-` attributes of table rows.
- Find searches an atom's source text, not what it shows.
- A pattern in the find bar that repeats or chooses inside a repeat is searched a moment later than others, since it is tried in a worker first.
- The compiled editor's memory is not freed by `destroy()`. The browser frees it when nothing refers to the editor any more.
- Opening a `.docx` leaves out what the editor has no place for, such as charts, and names what it left out in a message. The number of a heading becomes part of its text, since a heading cannot count here. Lists are numbered 1., a. and i. by their level, whatever the file had, and text set in all caps comes in as it was typed. Both are in the message. The text of a text box follows the paragraph the box is tied to. Its page sizes, margins, sections, headers and footers are not shown, but stay in the document and are in the Word files saved from it. The page setup and print have the text of its headers and footers, and the paper and margins of its first section. Lists, charts, diagrams and embedded Word, Excel and PowerPoint files in a header stay too. Of an embedded object of any other kind there is only the picture, as it could be a program. Footnotes and endnotes stay notes, numbered 1, 2, 3 and i, ii, iii whatever the file had, and a reference inside a note becomes the words of the note it led to. Its comments come in where the page has `comments` on.
- An equation in a `.docx` is a formula where it has a line of its own, and plain text among words. What the editor cannot show of it, such as a matrix, is written out in a line. TextEdit shows no equations, so a formula is missing from a Word file opened there.
- Comments are saved in Word files only, not in Markdown or HTML. Word has one range for a comment, so one on several pieces of text also covers what is between them there. The same words, picture or formula can have eight comments. Whoever makes a ninth is told so, and what they wrote waits for other words.
- Suggestions are tracked changes in a Word file. Word keeps one change of format for a piece of text and one for a paragraph, under one name. Where several people suggested some, the file names the last of them, and a message after saving says so. Text that was dragged elsewhere while suggesting, or a phrase of three words or more that was cut and pasted, is marked as moved. TextEdit does not know that mark and shows such text in both places.
