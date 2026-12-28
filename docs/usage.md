# Using the editor in your page

This guide is for a developer who puts the editor in a web page. [plugins.md](plugins.md) says how to extend it and [internals.md](internals.md) how it works. The types are in [web/index.d.ts](../web/index.d.ts), except those of the modules for [collaboration](#collaboration), which have none.

- [Build and serve](#build-and-serve)
- [The smallest page](#the-smallest-page)
- [Options](#options)
- [The document](#the-document)
- [Changes and saving](#changes-and-saving)
- [Read only](#read-only)
- [Collaboration](#collaboration)
- [Comments and suggestions](#comments-and-suggestions)
- [Notes, breaks and paper](#notes-breaks-and-paper)
- [Version history](#version-history)
- [Images](#images)
- [Colours, words and direction](#colours-words-and-direction)
- [Screen readers](#screen-readers)
- [Security](#security)
- [Several editors, and taking one away](#several-editors-and-taking-one-away)
- [Browsers](#browsers)
- [Limits](#limits)
- [Keyboard shortcuts](#keyboard-shortcuts)

## Build and serve

You need Rust, `wasm-pack` and, for the server below, Python.

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-pack
./scripts/build-wasm.sh
```

The script writes the compiled core to `web/pkg`, which is not in git. Nothing else is built: the browser loads the modules in `web/src` as they are. Serve these from `web/`, in the same places relative to each other:

- `src/` and `pkg/`
- `treapwriter.css` and the sheets it imports: `dom.css`, `comments.css`, `suggest.css`, `versions.css` and `src/export/export.css`
- for collaboration also `dom-collab.css` (peers' carets) and `ws-recovery.css` (the bar with a kept copy)

Any static server will do that sends `.js` as JavaScript. Without `application/wasm` for `.wasm` the core still loads, but later and with a warning in the console. The page has to come over HTTP, since browsers load no modules from `file:`. To try the examples here, save each in the root of the repository and run

```sh
python3 web/e2e/serve.py 8737 .
```

`web/package.json` makes `web/` a package with the entry `src/index.js`. Use it from a copy of this repository. It has not been tested with a bundler.

## The smallest page

Save this as `editor.html` and open `http://localhost:8737/editor.html`.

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
  });
  ed.focus();
</script>
</html>
```

The editor fills the height of `parent` and scrolls inside it. In a parent without a height it grows with the text. The shorter examples below go on from this page and its `ed`. One that makes an `ed` of its own goes in the place of the script.

`createEditor` rejects when the core does not load. It never falls back to the mock in `web/src/mock-editor.js`, which is for tests.

It returns `view` (the text and its commands), `editor` (the core), `ui` (the parts around the text, null for those left out) and the functions this guide describes.

## Options

Only `parent` is required.

**The document and its author**

| Option | Default | |
|---|---|---|
| `doc` | empty | What to open, see [The document](#the-document). |
| `editor` | none | A `TpwEditor` you made, in place of `doc`, for [collaboration](#collaboration). |
| `author` | `1` | The number that edits are attributed to, or a function that returns it. From 1 to 65535, anything else throws. |
| `label` | `'Document'` | The accessible name of the text. |
| `mode` | `'edit'` | `'suggest'` turns edits into suggestions, `'view'` is read-only. |
| `readOnly` | `false` | Starts read-only. |

**The parts around the text**

| Option | Default | |
|---|---|---|
| `toolbar` | `true` | An element puts the row there. `{ host, undo, redo }` puts the format buttons in `host` and turns your own two buttons on and off; you call `view.undo()` and `view.redo()` when they are pressed, and add a table or comment button if you want one. Neither these nor the control for the mode is there then. `false` leaves the row out. |
| `find` | `true` | The find bar. `{ container, scope }` say where it goes and where its keys are heard: by default in the editor, or when the focus is nowhere, and with `scope: document` on the whole page. |
| `outline` | `true` | The list of headings. It is closed until the insert menu or `ed.ui.outline.open()` opens it. |
| `comments` | `false` | `true` or `{ store, user }`. |
| `suggestions` | `false` | Cards to accept or reject suggestions, and a control for the mode. `true` or `{ authors, modeHost }`. The control is in the editor's own toolbar row. With `toolbar: false`, or a `{ host }` of yours, there is none unless you give an element as `modeHost`. |
| `versions` | `false` | `{ store, authors, times }`. `true` keeps versions in memory until the page closes. |
| `wordCount` | `false` | `true` adds a line below the text, an element gets the count. |
| `print` | `true` | Puts the whole document on paper, and not only the part in the window. |
| `notify` | own notices | A function that shows a message to the user. It takes the place of the editor's notices, so it has to announce them to screen readers too. |

**Typing and keys**

| Option | Default | |
|---|---|---|
| `inputRules` | `true` | Markdown shortcuts (`# `, `- `, `1. `, `[] `, `> `, ` ``` `, `---` and Enter, `**bold**`), links from addresses, and curly quotes, dashes and the like. |
| `keymap` | all | An object adds keys of yours, which run first. `false` leaves the built-in ones out, and a list leaves out the sets it names: `base-keymap`, `formatting-keymap`, `format-keymap`, `note-keymap`, `paragraph-keys`. Either way the keys for links, find, comments, suggestions, versions, Alt+F10 and plain paste stay. |
| `plugins`, `atoms` | none | See [plugins.md](plugins.md). `codeHighlight()` from `src/index.js` is a plugin that colours code blocks in JavaScript, TypeScript and JSON that say so, as `<pre data-lang="js">` does. |
| `phrases` | English | See [Colours, words and direction](#colours-words-and-direction). |

**Events**: `onChange`, `onTransaction`, `onSelectionChange`, `onFocus`, `onBlur`, see [Changes and saving](#changes-and-saving). `backend: 'mock'` is for tests.

## The document

| Format | Read | Set |
|---|---|---|
| Snapshot | `ed.getJSON()` | `doc`, `ed.setJSON(snapshot)` |
| HTML | `ed.getHTML()` | `doc`, `ed.setHTML(html)` |
| Plain text | `ed.view.textBlocks(0, ed.editor.len()).map((b) => b.text).join('\n')` | `doc: { text }` |
| Markdown, Word, a whole HTML page | `attachExport`, below | `attachExport`, below |

**Save the snapshot.** It is JSON, and the only form that opens again as the same document. The others are for exchange with other programs. A plain string in `doc` counts as HTML when it holds markup; `{ html }` and `{ text }` say which it is. `ed.editor.textContent(from, to)` gives text too, but with nothing between one block and the next.

```js
const snapshot = ed.getJSON();
ed.setHTML('<p>Another document</p>');
ed.setJSON(snapshot);
```

Undo never goes back past a load. `setJSON` throws for something that is no snapshot, and the document stays as it was.

Do not use the two setters in a collaboration session, since peers would go on editing the old document. They throw there. Replace the text with an edit instead:

```js
import { htmlToIR, importIR } from '/web/src/index.js';

importIR(ed.view, htmlToIR('<h1>New text</h1>'), { replace: true });
```

For a snapshot, use `restoreJSON` as [the page below](#collaboration) does.

What each form leaves out:

- **Snapshot**: the comment threads (it has only the marks that say where they are), the undo history and versions. Save the threads beside it, as [below](#changes-and-saving).
- **HTML**: also who wrote what, the page setup, the marks of comments, headers and footers from a Word file, and `x-` attributes on table rows. Suggestions stay, as `<ins>` and `<del>`. Suggestions, fonts and sizes are read back only from HTML that the editor wrote, which starts with a `generator` tag. From any other, fonts and sizes are dropped, `<ins>` becomes underlined text and `<del>` struck out.
- **Markdown**: also colours, fonts, sizes, alignment, spacing, merged cells and lists in cells. Suggestions are left out as if rejected.
- **Word**: see [Word files](#word-files) under the limits.

### Files

`attachExport` turns a button into a File menu that saves, opens, inserts and prints, and returns functions for the same. Use `print: false` in `createEditor` with it, since it brings the print support itself.

```js
import { attachExport } from '/web/src/index.js';

const button = Object.assign(document.createElement('button'), { textContent: 'File' });
const input = Object.assign(document.createElement('input'), { type: 'file', hidden: true });
document.body.prepend(button, input);
const files = attachExport(() => ed.view, button, input);

const markdown = files.toMarkdown();
const page = files.toHtml(); // a whole HTML page, with paper, header and footer
const word = await files.toDocx(); // a Uint8Array
```

To open Markdown, HTML, text or Word from a program, call `files.importFile(new File([markdown], 'notes.md'))`, which goes by the ending of the name. It replaces the document as one step to undo, or with `{ replace: false }` as a second argument goes in at the caret. It is what the menu calls.

## Changes and saving

```js
import { createEditor, CommentStore } from '/web/src/index.js';

const saved = await (await fetch('/api/doc')).json(); // { doc, comments }, both null for a new one
const comments = new CommentStore();
comments.load(saved.comments);

let changed = false;
let waiting = false; // from the first change until it is saved
const later = () => {
  changed = true;
  if (!waiting) setTimeout(save, 1000);
  waiting = true;
};
async function save() {
  changed = false;
  try {
    const body = JSON.stringify({ doc: ed.getJSON(), comments: comments.snapshot() });
    const answer = await fetch('/api/doc', { method: 'PUT', body });
    if (!answer.ok) throw new Error(`not saved: ${answer.status}`);
  } catch (err) {
    console.error(err);
    changed = true;
  }
  waiting = false;
  if (changed) later();
}

const ed = await createEditor({
  parent: document.getElementById('here'),
  doc: saved.doc,
  comments: { store: comments, user: { id: 'u7', name: 'Ana' } },
  onChange: later,
});
comments.onChange(later); // a reply changes no text
addEventListener('beforeunload', (e) => {
  if (waiting || ed.view.uploading) e.preventDefault();
});
```

`ed.on(type, handler)` hears the same events later and returns a function that stops it. The types are `transaction`, `selectionChange`, `focus`, `blur`, and `change`, the older name of `transaction`.

`transaction` fires once for each local edit and once for each batch from peers, with `{ kind, remote, seq, changes, selection }`. `changes` lists `{ from, delLen, insLen }`, each over the text the one before it left. It is empty when only formatting changed, and `null` when another document was loaded or too much has changed to say. `kind` is `edit`, `mark`, `format`, `block`, `comment`, `paste`, `undo`, `redo`, `dom` (the browser changed the text itself, as an input method does), `remote` or `load`, or the name of another command, such as `cut`, `move`, `image`, `replace`, `suggest`, `page` or `restore`. A handler may edit; its edit is reported after the event being handled.

Positions count UTF-16 units, and each edge of a block takes one, so an index into the document's text is not a position. `ed.view.textBlocks(from, to)` gives the text of each block and the `pos` where it starts. To keep a position while the document changes, store it with the `seq` of that moment and map it when you need it:

```js
const seq = ed.editor.changeSeq();
const range = [7, 12];
// later, after local and remote edits
const now = ed.view.mapPositions(range, seq); // null when it cannot tell
```

It cannot tell when another document was loaded since, or after more than 1,024 edits, which is a few minutes of typing. So map what you keep in `onTransaction`, and store it with the new `seq`.

## Read only

```js
ed.setReadOnly(true);
ed.setReadOnly(false);
```

The user can still select, copy, find, follow links and open notes, and peers' edits still come in. `ed.view.setMode('view')` is the same lock, and `ed.view.readOnly` tells of it. Unlocked, the editor is back in the mode it was in, `edit` or `suggest`.

The lock is for the user, not for security. Your code can still change the document through `ed.editor`, and so can anyone with the browser's console. In a collaboration session the server takes edits from everyone who joined.

## Collaboration

`treapwriter-server` keeps the documents, puts everyone's edits in one order and sends them on.

```sh
cargo run --release -p treapwriter-server -- --port 8738 --web . --data ../treapwriter-documents
```

It serves the files under `--web` and the socket at `/ws`. Everyone who can reach it can fetch every file under `--web`, hidden ones too. `--web .` is for trying the examples: it gives out the whole repository with its `.git`. For anything else name a folder with [the files a page needs](#build-and-serve), or use `--no-web`, and keep the folder of `--data` outside it. Without `--data` the documents are gone when it stops. `--fsync` has each batch on the disk before it is sent on, so that a power cut loses none. `--help` lists the rest.

Save this as `together.html`, open `http://localhost:8738/together.html?me=7` and, in a second window, `?me=8`.

```html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Together</title>
<link rel="stylesheet" href="/web/treapwriter.css">
<link rel="stylesheet" href="/web/dom-collab.css">
<link rel="stylesheet" href="/web/ws-recovery.css">
<p id="status" role="status"></p>
<main id="main"><div id="here" style="height: 600px"></div></main>
<script type="module">
  import { createEditor, loadCore, CommentStore } from '/web/src/index.js';
  import { WsTransport } from '/web/src/ws-transport.js';
  import { routeRemote } from '/web/src/dom/collab.js';
  import { RemoteCursors } from '/web/src/dom/remote-cursors.js';
  import { KeptCopies, guardUnload, restoreComments } from '/web/src/dom/ws-recovery.js';

  // Yours to supply: who may open the document, and which number each one has.
  const people = {
    7: { name: 'Ana', color: '#c2410c' },
    8: { name: 'Ben', color: '#1d4ed8' },
  };
  const me = Number(new URLSearchParams(location.search).get('me')) || 7;
  const docId = 'plan';
  const here = document.getElementById('here');

  const { TpwEditor } = await loadCore();
  const editor = new TpwEditor();
  const comments = new CommentStore();
  let ed = null;
  let carets = null;

  // A peer who moves gets a new object. Names fade and carets go when idle.
  const movedAt = new WeakMap();
  function draw() {
    for (const p of transport.peers.values()) if (!movedAt.has(p)) movedAt.set(p, Date.now());
    const active = (p) => movedAt.get(transport.peers.get(p.client));
    carets?.set(transport.remotePresence().map((p) => ({ ...p, id: p.client, active: active(p) })));
  }

  // Builds the view after the first join, and again when the server sent the
  // document anew.
  async function show() {
    carets?.destroy();
    ed?.destroy();
    ed = carets = null;
    ed = await createEditor({
      parent: here,
      editor,
      author: me,
      comments: { store: comments, user: { id: String(me), name: people[me].name } },
      suggestions: { authors: { name: (id) => people[id]?.name ?? 'Someone', color: (id) => people[id]?.color ?? '#57606a' } },
      onChange({ remote }) {
        if (!remote) transport.submit();
        draw();
      },
      onSelectionChange: ({ anchor, head }) => transport.setPresence(anchor, head),
    });
    ed.view.refresh(); // an edit may have come in before `ed` was set
    carets = new RemoteCursors(ed.view);
    draw();
  }

  const transport = new WsTransport({
    url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`,
    doc: docId,
    editor: routeRemote(editor, () => ed?.view),
    author: me,
    name: people[me].name,
    color: people[me].color,
    onReset: show,
    onRemote: draw,
    onPresence: draw,
    onComments(ops, reset) {
      if (reset) comments.load(null);
      for (const op of ops) comments.apply(op);
    },
  });
  comments.subscribe((op) => transport.sendComment(op));

  // What the user had when the server could not take it, in a bar over the text.
  const putCommentsBack = (copy) => restoreComments(copy, comments, (op) => transport.sendComment(op));
  const copies = new KeptCopies({
    host: document.getElementById('main'),
    before: here,
    fileName: `${docId}-copy.json`,
    restore(copy) {
      ed.view.command((ctx) => {
        ctx.editor.restoreJSON(copy.snapshot, ctx.author, ctx.now());
        return { anchor: 1, head: 1 };
      });
      putCommentsBack(copy);
    },
    restoreComments: putCommentsBack,
  });

  transport.onEvent = (ev) => {
    if (ev.type === 'status') document.getElementById('status').textContent = ev.status;
    if (ev.type === 'error') console.error(ev.message);
    if (ev.type === 'reset') copies.add({ ...ev, comments: comments.snapshot() });
  };
  // Drops a copy that the document has caught up with.
  setInterval(() => transport.isQuiescent() && copies.settle(editor), 1000);
  guardUnload(() => transport.hasUnsent() || ed?.view.uploading > 0 || copies.hasUnsaved());
  transport.connect();
</script>
</html>
```

`createEditor` gets the transport's `editor`, and the transport gets `routeRemote(editor, ...)`, so that peers' edits go through the view and leave the caret, undo and a word being composed in place. The transport, `routeRemote`, `RemoteCursors` and `KeptCopies` are imported by the address of their files: neither `src/index.js` nor `web/package.json` exports them, and they have no types yet.

**Authors.** `author` is a number from 1 to 65535, the same for one person every time and different for each person in a document. `createEditor`, `WsTransport` and the core's own methods throw for a larger one. The document stores numbers only, so keep the names on your side and give them through `suggestions.authors`. `name` and `color` are for the caret that others see. The color has to be a hex, `rgb()` or `hsl()` value.

**A new document.** The server makes a document when somebody first joins its id: 1 to 64 letters, digits, `-` or `_`. On a disk that does not tell capitals from small letters, as on most Macs, `Plan` and `plan` are one document. Each starts with the same short English text, and no flag changes that. Have one person's page replace it with `importIR`, as [above](#the-document), and not everyone who finds the document new, or the text goes in twice. A Rust program can use the crate as a library and give a start text in `Config::seed`.

**The document on your server.** `GET /api/docs/<id>` answers with `{ version, hash, text, snapshot, epoch, peers }`, for an export or a search index, and with 404 for an id nobody has joined. `text` has nothing between one block and the next, so take words from `snapshot`. There is no call to change or delete one. In `--data`, `<id>.jsonl` is the document with its whole history, and `<id>.checkpoint.json`, which a longer one gets, only makes opening it faster.

**Offline.** The user goes on typing. The transport tries again after about a quarter of a second, then ever longer up to about five, gets what it missed and sends what waited. Unsent edits are in the page's memory only, so closing the page loses them; `guardUnload` has the browser ask first. `status` is `connecting`, `online`, `offline` (after `setOffline(true)`) or `closed`.

**When the server refuses.** It refuses an edit that does not fit the document or is over a [limit](#limits). It also cannot go on with a page when it lost the history, for instance after a restart without `--data`. In both cases the transport loads the server's document and sends a `reset` event with `snapshot` (what the user had, or null when that is what the server has, or on the first join), `lostChanges` (how many edits had not arrived), `lostComments` and `reason`. `KeptCopies` offers that copy to restore or download. What the server says of an edit it refused is in English.

When you are done with the page, call `ed.destroy()`, `carets.destroy()` and `transport.close()`.

### Sign-in is yours

The server has no accounts. Whoever can reach it and knows a document's id can read it, write it and see its comments. Nothing checks that a person is who `author` and `name` say.

- It listens on `127.0.0.1` unless `--host` gives another address, in numbers and not as a name, and speaks plain HTTP. Put a proxy in front of it that does TLS and checks your session on `/ws` and on `/api/docs/`.
- The address of the socket does not say which document it is for. The id, the author and the name are in the first message, `{"type":"join","doc":...,"author":...}`. A proxy that only looks at the request can let people in or keep them out, but not per document. For that it has to read the first message, or you run one server for each group that may see the same documents.
- It cannot give somebody read access alone. `readOnly` in the page is no protection.
- A browser's socket is taken only from a page the server served itself, or from an origin named with `--allow-origin https://docs.example`. If your proxy changes the `Host` header, name the public origin there. This stops other sites in the visitor's browser and nothing else: programs that are no browsers send no origin and are let in, and `/api/docs/` does not look at it.
- Nothing limits how many documents there are or how long their logs get.

## Comments and suggestions

Comments are on with `comments: { store, user }`. The user selects text and presses the button in the toolbar or Mod+Alt+M. The place of a thread is a mark in the document and its words are in the `CommentStore`, which you save, as in [Changes and saving](#changes-and-saving), or sync, as in the page above. `comments.list({ resolved: true })` reads them.

With `suggestions: { authors }`, everyone can switch between editing and suggesting. Without `authors` a card says "You" or "Another author".

```js
ed.view.setMode('suggest'); // from now on edits are suggestions
ed.view.setMode('edit');
ed.ui.suggestions?.acceptAll(); // or rejectAll(), accept(id), reject(id), next(), previous()
```

Merging and splitting cells, column widths and `view.applyUntracked` are applied at once also while suggesting. All but the last send a `tpw-unmarked-change` event to the text's element.

## Notes, breaks and paper

These do what the toolbar's insert menu does, for a page without it:

```js
import {
  insertFootnote, insertPageBreak, insertLine, insertContents, setPageSetup, getPageSetup, openPageSetup,
} from '/web/src/index.js';

insertFootnote(ed.view); // the caret goes to the note; the same call leads back
insertFootnote(ed.view);
insertPageBreak(ed.view);
insertLine(ed.view);
insertContents(ed.view); // a table of contents, which follows the headings
setPageSetup(ed.view, {
  paper: 'A4',
  margins: { top: 25, bottom: 25 }, // millimetres
  footer: { center: 'Page {page} of {pages}' },
});
getPageSetup(ed.view).paper; // 'A4'
openPageSetup(ed.view); // the dialog
```

The editor shows no pages. The page setup shows on paper, in print and in Word files. Until a document has one, the paper and margins are your page's own. A browser has one paper for all it prints, so of several editors on a page the one whose File menu was used, that has the focus or that alone shows gives its page setup. If none does, as when your page is printed with the focus elsewhere, the paper stays your page's own. While the browser prints, the elements around the editor lose their height, clipping, transforms and fixed position, and nothing else of your page changes. Firefox does not print headers and footers. Above 50,000 blocks a notice says that only the part on screen is printed.

`copyFormat`, `applyFormat` and `changeCase` do what the toolbar's other buttons do, and `typeText` types as the keyboard does.

## Version history

You keep the versions. A store is an object with four functions, each of which may be slow or fail. One that has not answered after a minute counts as failed.

```js
const call = async (path, method = 'GET', body = undefined) => {
  const answer = await fetch(`/api/versions${path}`, { method, body: body && JSON.stringify(body) });
  if (!answer.ok) throw new Error(`versions: ${answer.status}`);
  return answer.json();
};
const store = {
  list: () => call(''), // all of them in any order, without `content`
  load: async (id) => (await call(`/${id}`)).content,
  save: async (version) => (await call('', 'POST', version)).id,
  rename: (id, name) => call(`/${id}`, 'PATCH', { name }),
};

const ed = await createEditor({
  parent: document.getElementById('here'),
  doc: '<p>First draft</p>',
  versions: { store },
});
await ed.ui.versions.save('Sent to print');
ed.ui.versions.open();
```

Keep every field that `save` gets: `time`, `name`, `kind`, `people`, `hash` and `content`. `content` is text with the whole document and its comment threads, so any version can be deleted without harm to the others.

The editor makes a version when it opens a document that has text, after a minute without an edit, about every ten minutes of steady typing, before another document or an earlier version takes the place of the text, and when `destroy()` finds edits that are in no version yet. One that is the same as the newest is not saved again. In a session whoever edited last makes it. `times: { pause, stretch }` changes the two times, in milliseconds.

The panel compares versions and goes back to one, which is an edit that undo reverts. To open a document with a history of its own, call `ed.setJSON(snapshot)` and `ed.ui.versions.setStore(store)`, in either order. If something has to be fetched between the two, set the store first: a new store gets nothing until a document is opened or edited. After `setJSON` alone, the versions of the new document go to the old store.

## Images

Without your help an image goes into the document as a `data:` address, up to 5 MB each, and into every snapshot. Give a plugin with `uploadImage` to store them yourself:

```js
const uploads = {
  name: 'uploads',
  async uploadImage(file) {
    const answer = await fetch('/api/images', { method: 'POST', body: file });
    if (!answer.ok) throw new Error(`upload: ${answer.status}`);
    return (await answer.json()).url; // absolute, or relative to this page
  },
};
const ed = await createEditor({ parent: document.getElementById('here'), plugins: [uploads] });
```

It is called for pasted, dropped and chosen images, for pictures inside pasted HTML and for those in a Word file. There is no limit on the size then, so check it on your server, and the type as well. Until the promise settles the document holds a placeholder. If it fails, the placeholder goes and the text's element sends `tpw-upload-failed`. `ed.view.uploading` counts those under way, which a closed page loses.

## Colours, words and direction

The colours follow the `color-scheme` of the page around the editor, which is light unless the page says otherwise. `data-theme` on the root element picks one for the page:

```js
document.documentElement.dataset.theme = 'dark'; // or 'light'
```

Every colour is a custom property, listed at the top of [web/dom.css](../web/dom.css). Set your own on the parent:

```css
#here {
  --tpw-accent: light-dark(#0a7d4f, #4ade80);
  --tpw-page-bg: light-dark(#fffdf7, #1c1917);
}
```

In a shadow root the page's styles do not reach the editor, so link `treapwriter.css` in there. Set colours of your own on the element that holds the root: the sheet sets them anew for what is inside, over what the page around it gives.

`phrases` replaces words of the interface, by the keys in [web/src/dom/phrases.js](../web/src/dom/phrases.js). `{0}` and `{1}` stand for values, and a phrase can be a function of them, for plurals.

```js
const ed = await createEditor({
  parent: document.getElementById('here'),
  phrases: { 'toolbar.bold': 'Fett', 'find.count': '{0} von {1}' },
});
```

Phrases hold for the whole page and replace the ones given before, so give all of them each time. Controls read them when they are built. Dates and numbers follow the `lang` of the `<html>` element. Set `lang` also for the spelling check and for exported HTML.

A paragraph runs from right to left when its first letter does, or when the user says so in the toolbar's direction menu. `dir="rtl"` on your page turns the toolbar and the panels around, and leaves the document as it is.

## Screen readers

Each editor has one polite live region beside its text. It tells of what the user did and could not hear of otherwise, such as an undo in another paragraph or an accepted suggestion, and of a lost connection or a lock. It says nothing of typing or of peers' edits. `ed.view.announce('Saved')` puts a message of yours there.

Tab types a tab, so the keyboard leaves the text by Escape and then Tab or Shift+Tab. While the text can be edited its `aria-description` says so, unless your element has one of its own.

The text of a document longer than 2000 blocks is only in the page around what shows, so a screen reader's own list of headings holds no others.

## Security

A pasted page, an opened file, `doc` and a peer's edit are all text somebody else wrote. None of it becomes markup: the document holds text, marks and attributes. Each attribute is checked where it enters (`marks.rs` and `block.rs` in [crates/treapwriter-core/src](../crates/treapwriter-core/src)) and again where it is drawn or exported. A link opens only as `http`, `https`, `mailto` or `tel`. So you can give untrusted HTML to `doc` and `setHTML`. If you show the HTML from `getHTML()` that another client saved, clean it as you would any other, since that client may not have used this editor to write it.

The values of `x-` attributes, which are for your own use, can come from a peer or from any page the user copied from. Do not trust them.

One thing reaches the network without a click: a picture whose address is `http` or `https` is fetched when it is shown, whoever put it there. A page that wants none of that says so with `img-src`.

The editor runs under a content security policy with no inline script or style and no `eval`:

```
script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'
```

`'wasm-unsafe-eval'` is for the compiled core, `data:` and `blob:` for pasted and uploaded pictures, and `connect-src` for your own server. [web/e2e/test_csp.py](../web/e2e/test_csp.py) holds it to this. Your own scripts and styles then have to be files too, unlike in the examples here.

A pattern typed into the find bar that could take very long, one that repeats or chooses inside a repeat such as `(a+)+$`, is tried in a worker first (`web/src/dom/find-worker.js`, loaded from beside `find-trial.js`) and given up after 5 seconds. Where a page allows no worker, the pattern runs on the page as it is. Replace all runs a pattern on the page without the trial.

## Several editors, and taking one away

Editors on one page share the compiled core and the phrases. When the focus is in none of them, Mod+F opens the find bar of the one the user was in last, or else of the first that shows.

```js
const second = await createEditor({ parent: document.body, doc: '<p>Another one</p>' });
second.destroy();
```

`destroy()` removes the view, every part around it and their listeners. It does not free the memory of the compiled editor; the browser does when nothing refers to `ed` any more. It closes no transport and removes no `attachExport` menu, which have `close()` and `destroy()` of their own.

An editor made from `doc` is for one person: it does not keep its changes for a server, and `collabSendable()` throws once some are gone. For an editor of your own that no session will ever use, `editor.setAlone(true)` saves that memory too.

## Browsers

The browser tests run in Chrome and in Firefox on a Mac, with a touch screen only imitated. Safari, phones and tablets, and screen readers have not been tested. The styles need a browser that knows `light-dark()` and `:has()`. Where the CSS Custom Highlight API is missing, the find bar marks its hits another way and plugins' `decorate` paints nothing.

## Limits

- A table whose columns would be narrower than their longest word scrolls sideways on the screen, instead of breaking the word. Words of more than 24 letters may still break, and so do those in a column that somebody made narrower than they are. On paper all columns share the width of the page.
- Find searches the source text of a formula or picture, not what it shows.
- A comment has at most 4,000 characters, and the same words, picture or formula at most eight comments. Whoever makes a ninth is told so, and what they wrote waits for other words.
- The server takes at most 256 MB in one submit, with ten minutes to arrive while others wait for it, and 64 MB in one edit. A document keeps at most 32 MB of comment operations. A batch is refused if it could leave one block or one run of text with more than 64 attributes that are not the editor's own (`x-` keys, and keys this version does not know).

### Word files

Opening a `.docx`:

- What the editor has no place for, such as charts, is left out, and a message names it.
- The number of a heading becomes part of its text, since a heading cannot count here. Lists are numbered 1., a. and i. by their level, whatever the file had, and text set in all caps comes in as it was typed. The message says so.
- The text of a text box follows the paragraph the box is tied to.
- Page sizes, margins, sections, headers and footers are not shown, but stay in the document and are in the Word files saved from it. The page setup and print have the text of its headers and footers, and the paper and margins of its first section. Lists, charts, diagrams and embedded Word, Excel and PowerPoint files in a header stay too. Of an embedded object of any other kind there is only the picture, as it could be a program.
- Footnotes and endnotes stay notes, numbered 1, 2, 3 and i, ii, iii whatever the file had. A reference inside a note becomes the words of the note it led to.
- Comments come in where the page has `comments` on.
- An equation is a formula where it has a line of its own, and plain text among words. What the editor cannot show of it, such as a matrix, is written out in a line.

Saving one:

- Comments are saved in Word files only, not in Markdown or HTML. Word has one range for a comment, so one on several pieces of text also covers what is between them there.
- Suggestions are tracked changes. Word keeps one change of format for a piece of text and one for a paragraph, under one name. Where several people suggested some, the file names the last of them, and a message after saving says so. Text that was dragged elsewhere while suggesting, or a phrase of three words or more that was cut and pasted, is marked as moved.
- TextEdit shows no equations, so a formula is missing from a file opened there, and it shows moved text in both places.

## Keyboard shortcuts

Mod is Cmd on a Mac and Ctrl elsewhere, and Alt is Option on a Mac.

| Keys | |
|---|---|
| Mod+Z | Undo |
| Mod+Shift+Z, Mod+Y | Redo |
| Mod+A | Select all |
| Mod+Shift+V, Mod+Shift+Alt+V | Paste as plain text |
| Mod+B, Mod+I, Mod+U | Bold, italic, underline |
| Mod+Shift+X, or Alt+Shift+5 except on a Mac | Strikethrough |
| Mod+. and Mod+, | Superscript and subscript |
| Mod+Shift+. and Mod+Shift+, | Larger and smaller text |
| Mod+\ | Clear formatting |
| Mod+Alt+C, Mod+Alt+V | Copy and apply the format |
| Shift+F3 | Change case |
| Mod+K | Link |
| Mod+Alt+0 | Normal text |
| Mod+Alt+1 to 6 | Heading 1 to 6 |
| Mod+Shift+7, 8, 9 | Numbered list, bulleted list, checklist |
| Mod+L, E, R, J, with or without Shift | Align left, centre, right, justify |
| Mod+1, Mod+2, Mod+5 | Line spacing 1, 2 and 1.5 |
| Mod+] and Mod+[ | More and less indent |
| Tab, Shift+Tab | Indent in a list or over several paragraphs, move between table cells, else Tab types a tab |
| Escape, then Tab or Shift+Tab | Out of the text, to what comes after or before it on the page |
| Shift+Enter | New line in the same paragraph |
| Mod+Enter | Tick a task, leave a code block, else a page break |
| Mod+Alt+F | Footnote, or back to its reference |
| Alt+Enter | Open the link, go to the note or back, or into the links of a selected table of contents |
| Mod+F | Find |
| Mod+H, Mod+Shift+H | Find and replace. macOS itself takes Cmd+H, so use the second there |
| Mod+G, F3, with Shift for the one before | Next hit, while the find bar is open |
| Alt+C, Alt+W, Alt+R in the find bar, except on a Mac | Match case, whole words, pattern |
| Mod+Alt+M | Comment on the selection |
| Mod+Enter in a comment | Send it |
| Mod+Shift+Alt+X | Switch between editing and suggesting |
| Mod+Shift+Alt+Z, Mod+Shift+Alt+C | Edit, view only |
| Alt+F12 | To the comment or suggestion at the caret |
| Mod+Shift+Alt+H | Version history |
| Alt+F10 | To the toolbars and popovers, one after the other |
| Shift+F10, or the menu key | The menu of a table or a numbered item |
| Escape | Back to the text |

The keys for comments, suggestions, versions and the find bar are there when those parts are.
