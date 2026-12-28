# Internals

For a developer who will change the engine. To embed the editor read [usage.md](usage.md), and to extend it from outside read [plugins.md](plugins.md). Much of the detail behind this guide is in the header comment of each file it links to.

## Set up

The [README](../README.md#quick-start) says what to install first.

```sh
./scripts/build-wasm.sh          # web/pkg for browsers, pkg-node for the node tests
python3 web/e2e/serve.py 8737 web
```

Neither package is in git, so build again after each change to Rust. `http://localhost:8737/dom.html` is one editor, `dom-collab.html` several on one document. On both pages `?backend=mock` runs without WebAssembly.

`dom-collab.html` joins its editors in the page, without a server. To work on the server, let it serve the pages itself, as it takes no socket from another origin, and open the address below in two windows:

```sh
cargo run -p treapwriter-server
# http://127.0.0.1:8738/dom-collab.html?clients=1&ws=ws://127.0.0.1:8738/ws
```

## The map

```mermaid
flowchart TD
  wasm[treapwriter-wasm] --> core[treapwriter-core]
  server[treapwriter-server] --> core
  bridge[treapwriter-pm-bridge] --> core
  web[web/src] -->|web/pkg| wasm
  web -->|WebSocket, JSON| server
```

| Place | What it is |
|---|---|
| [treapwriter-core](../crates/treapwriter-core/src/lib.rs) | The document, steps, undo and rebasing. It knows nothing of browsers, sockets or WebAssembly. Keep it so: the server runs the same code. |
| [treapwriter-wasm](../crates/treapwriter-wasm/src/lib.rs) | `TpwEditor` and `TpwServer`, a thin layer that converts values. No rules of its own. |
| [treapwriter-server](../crates/treapwriter-server/src/server.rs) | One log per document, over WebSocket. |
| [treapwriter-pm-bridge](../crates/treapwriter-pm-bridge/README.md) | Reads ProseMirror documents and steps into a core document. Nothing else depends on it. |
| [web/src/dom](../web/src/dom/dom-view.js) | The editor on the page. `DomView` draws and reads the DOM, `commands.js` and its neighbours hold the edits. |
| [web/src/export](../web/src/export/doc-io.js) | Markdown, HTML and Word files, both ways, and print. |
| [web/src](../web/src/index.js) | The entry point, clipboard, notes, page setup, versions, the transports, the mock core. |
| [web/src/plugins](../web/src/plugins/table-ops.js) | Input rules, table model, formulas, code colours. |
| [web/src/canvas](../web/src/canvas/heightmap.js), [view.js](../web/src/view.js) | An older view that draws on a canvas. `DomView` still takes `HeightMap` and some constants from it, so do not delete the folder. |

The folders of `web/src` import each other freely. The rule that does hold is by file: those whose header says they use no DOM must stay that way, as the node tests load them without a browser. The web layer has no dependencies.

## Why the core is in Rust

The rules of the document, and only those, are in Rust: steps, rebasing, undo, authorship. Drawing, input, menus and files are JavaScript, since they are mostly calls to the browser.

- **One set of rules on both sides.** The server applies every batch to a document of its own before it accepts it, with the same code as the page. Two implementations of rebasing that differ in one rare case give two people different documents. A core in JavaScript could be shared too, with a server that runs on Node; this one also runs as a native program.
- **Predictable work on long documents.** The text is a rope and authorship a treap, both outside the JavaScript heap, so a long document leaves no objects for the garbage collector to follow. The [README](../README.md) has the figures.
- **The compiler finds the places to change.** `Step` is an enum, so where a `match` names every kind of step, a new one does not compile until it is handled there. Nothing in the core is `unsafe`.
- **Random tests are cheap.** Rare faults in rebasing take thousands of random sessions to find, and those run natively in seconds or minutes.

We have not measured the same core written in JavaScript, so none of this says that one would be too slow. ProseMirror shows that JavaScript does for most documents. If you only want an editor to extend, what matters is that plugins never touch Rust.

What it costs:

- **Two languages.** A new method of the core goes through three places, `editor.rs`, the binding and the mock core (see [Recipes](#recipes)), and whoever changes a rule has to know Rust. Most work is in `web/src` and needs none.
- **A build step.** Pages need `web/pkg`, which is not in git, and a page with an old build fails in confusing ways. Build again after each change to Rust.
- **A border with a price.** Each call converts its values, so the view asks for what it draws and not for the document. Avoid calls in loops over blocks.
- **More to load.** The WebAssembly is about 1.5 MB, 0.6 MB compressed, before the first letter shows. The page's security policy has to allow `'wasm-unsafe-eval'`.
- **Harder faults.** A panic reaches JavaScript as a `RuntimeError` with a Rust message in the console, and the editor it happened in may be left half changed. That is why whatever comes from outside is checked first and refused with an `Err`. Stepping through the core in a browser is poor, so turn a fault into a Rust test and work there.
- **Memory by hand, in part.** Objects from the binding live outside the garbage collector. Browsers free them late, so what is large and short-lived calls `free()`, as [versions.js](../web/src/versions.js) does with its copies.
- **Large files.** `editor.rs` has over 7,000 lines, because most of it needs the editor's private fields. It is the first thing to split if the core grows.

## The path of one key press

```text
beforeinput
  DomView._onBeforeInput     prevents the browser's own edit, reads the selection
  DomView._run               builds ctx {editor, index, author, time, ...}
  insertText(ctx, ...)       commands.js: which text, marks and range
  editor.applyEdit(...)      into WebAssembly
    Editor::apply_edit_inner   keeps the blocks whole, makes a ChangeSet
    Editor::apply_change       rope, authors, blocks, structure index, change feed
    history                    keeps the inverse step
    collab.unconfirmed         keeps the step for the server
  DomView._show              redraws the changed block, puts the caret back
    onChange                   the page calls transport.submit()

submit {version, steps}  ->  server: DocCore::submit  ->  log  ->  batch to everybody

the sender:  collabReceive(batch, own = true)    its steps are confirmed
a peer:      DomView.applyRemote
               collabReceive(batch, own = false)   rebase, apply, map the caret
             redraw what changed
```

- The view never edits the DOM itself. It edits the core and draws what the core then says.
- `apply_change` is the one door to the text: typing, undo, redo and peers' batches all go through it. Whatever has to follow the text belongs there.
- A transport calls `collabReceive` on the editor it was given. Give it `routeRemote(editor, getView)` from [collab.js](../web/src/dom/collab.js) in place of the editor, or the view never hears of the batch.
- A transport sends one submit at a time. What is typed meanwhile waits in `unconfirmed`, and the core joins long runs of single letters ([typed.rs](../crates/treapwriter-core/src/typed.rs)).
- Undo joins keys typed within 500 ms (`UNDO_COALESCE_MS` in `dom-view.js`). The core's own default is not to join.

## How the document is held

The text is one rope ([text.rs](../crates/treapwriter-core/src/text.rs)). A block opens with U+FDD0 and closes with U+FDD1, and blocks nest. With `<` and `>` for the two, `One\nTwo` is `<One><Two>`, and a table of one row and two cells is:

```text
<<<<>><<>>>>
 table, row, cell, paragraph; cell, paragraph
```

A position is a count of UTF-16 units, sentinels included, as JavaScript counts. The caret after `One` is 4 and the one before `Two` is 6. `Doc::sanitize` takes sentinels out of any text that comes in, and a newline in inserted text becomes a close and an open.

Beside the rope:

- **Blocks** ([block_tree.rs](../crates/treapwriter-core/src/block_tree.rs)): a treap from the position of each open sentinel to its kind and attributes. The kinds are numbers in [block.rs](../crates/treapwriter-core/src/block.rs).
- **Runs** ([authorship.rs](../crates/treapwriter-core/src/authorship.rs)): a treap of pieces, each with an author, mark bits (bold, italic and so on) and valued marks (link, colour, comment). It also keeps the latest deleted text, which is how the page shows deletions.
- **Structure** ([structure.rs](../crates/treapwriter-core/src/structure.rs)): an index of which sentinel closes which, and how deep. It can be rebuilt from the rope and is patched after each edit, since a rebuild reads the whole document.

[schema.rs](../crates/treapwriter-core/src/schema.rs) has the only rules on nesting: a row stands in a table and a cell in a row. Blocks nest at most 16 deep (`MAX_DEPTH`).

An atom is a paragraph whose whole text is its source, such as `![alt](address)` for an image. The core knows one kind, the image (`is_image` in `change.rs`): when somebody deletes it, what a peer changes inside its source goes too. For every other atom it sees only text. [atoms.js](../web/src/dom/atoms.js) draws the text as a picture, and [whole-atoms.js](../web/src/dom/whole-atoms.js) moves out what a peer types into it.

## Steps

A change is a list of steps ([step.rs](../crates/treapwriter-core/src/step.rs)):

| Step | Changes |
|---|---|
| `Replace` | text and sentinels, as a [ChangeSet](../crates/treapwriter-core/src/change.rs) of kept and replaced sections |
| `Mark` | one mark bit over a range |
| `MarkAttr` | one valued mark over a range |
| `Block` | the kind of a block |
| `BlockAttr` | one attribute of a block |

Each step records what it replaced when it is applied (`deleted`, `prev`), so its inverse needs no document.

`Step::map(over, before)` rewrites a step to apply after another one:

- A range shrinks where text was deleted and splits around text put in, so a peer's new words never take your bold.
- A step on a block follows the open sentinel, and goes when the block does.
- When two steps set the same thing, `before` says which came first. The later one in the server's order stands.
- Two inserts at one place stand in the server's order too. [names.rs](../crates/treapwriter-core/src/names.rs) and [moves.rs](../crates/treapwriter-core/src/moves.rs) handle the harder cases: text that several people deleted, and text that a step moved.

## Collaboration

The server decides the order. A version is the number of confirmed steps, not batches. The server takes a batch only if it was made at the server's version. Otherwise the client fetches what it missed, rebases and sends again.

This script does that by hand. Save it in the root of the repository as `look.mjs` and run `node look.mjs`:

```js
import { createRequire } from 'node:module';
const { TpwEditor, TpwServer } = createRequire(import.meta.url)('./crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js');
const show = (x) => console.log(JSON.stringify(x).replace(/\ufdd0/g, '<').replace(/\ufdd1/g, '>'));

const server = new TpwServer();
const [ann, ben] = [0, 1].map(() => { const e = new TpwEditor(); e.load('One\nTwo', 0); return e; });
show(ann.text(0, ann.len()));

ann.applyEdit(4, 4, '!', 1, 1000, null);        // from, to, text, author, time, marks
ann.toggleMark(1, 4, 1, true, 1, 2000);         // bold
ben.applyEdit(1, 1, '\n', 2, 1000, null);       // Enter before "One"

let s = ben.collabSendable();
show(server.tryReceive(s.version, s.batch));
ben.collabReceive(s.batch, true, []);           // own: confirmed

s = ann.collabSendable();
show(server.tryReceive(s.version, s.batch));    // made at version 0
for (const batch of server.changesSince(ann.collabVersion())) show([...ann.collabReceive(batch, false, [5])]);
s = ann.collabSendable();                       // rebased
show(s);
show(server.tryReceive(s.version, s.batch));
ann.collabReceive(s.batch, true, []);
ben.collabReceive(s.batch, false, []);
show(ben.text(0, ben.len()));
show(ann.docHash() === ben.docHash());
```

It prints the text, version 1 for Ben, -1 for Ann's stale batch, her position 5 moved to 7, the rebased batch, version 3, the text on Ben's side and `true`:

```text
"<One><Two>"
1
-1
[7]
{"version":1,"batch":{"author":1,"changes":[{"replace":{"sections":[{"retain":6},{"replace":{"insert":"!","deleted":"","deletedSpans":[]}},{"retain":6}],"act":{"does":"edit","before":0,"after":1,"knew":0}}},{"mark":{"from":3,"to":6,"mark":1,"on":true,"prev":[[3,false]]}}]}}
3
"<><One!><Two>"
true
```

`Editor::try_collab_receive` takes a peer's batch in this order:

1. It checks the batch against the document the server had, without the steps still waiting here. A bad batch is refused whole and changes nothing.
2. [rebase.rs](../crates/treapwriter-core/src/rebase.rs) maps the peer's steps over the waiting ones and the waiting ones over the peer's.
3. The peer's steps are applied, and both undo stacks are mapped over them.
4. If steps were waiting here, it repairs what the two sides broke together.

Repair is needed because two edits can each be fine and not fit together, as when one person joins two paragraphs and another deletes one of them. `repair_structure` balances the sentinels and squares the tables. Other repairs put back what an undo should have kept, and the page setup.

**A client with nothing waiting repairs nothing.** The one whose steps met the peer's does, and sends the repair as ordinary steps in its next batch. If both did it, the repair would be there twice. Until it arrives, a client may hold a document that is out of shape. Then `Editor::waits_for_repair` is true and there is no snapshot of it.

`docHash()` covers the text, authors, marks, blocks and attributes. It leaves out deleted text and undo history. Clients at the same version with nothing waiting must have the same hash, and most of the random tests check just that.

An editor with no server would keep its steps for ever. `setAlone(true)` lets it drop them, after which `collabSendable` throws until the next load or `collabJoin`. `collabJoined` says whether a server has the document too. A transport of your own calls `collabJoin(version)` after each load, also at version 0, or `setHTML` and `setJSON` cannot tell that peers would be left behind.

## Undo and redo

[history.rs](../crates/treapwriter-core/src/history.rs) keeps two stacks of groups of inverse steps, 500 groups by default. Each batch from a peer is mapped into every group, so an undo takes back your edit and leaves theirs. An undo is sent as an ordinary change. If the edit was never sent, its steps leave the waiting list instead.

Mapping alone gets several cases wrong, and the header of `history.rs` lists them. The common one: two people delete the same word and both undo. The word must come back once. So deleted text has names that all clients share, and a `Replace` carries an `act` that tells peers what an undo takes back. [past.rs](../crates/treapwriter-core/src/past.rs) remembers how the text looked the last time the same edits stood, and `restore.rs` puts right what differs.

This memory has limits: 4,096 changes and about a million UTF-16 units of text. Beyond them an undo still works, by mapping only.

- `beginUntracked()` and `endUntracked()` leave a program's edits out of undo.
- `noteOnce()` marks an edit that several clients may make at the same moment, such as going back to a version. If a peer's batch starts with the same steps, the core takes ours as done.
- The selection to restore is the view's business: [dom/history.js](../web/src/dom/history.js) keeps it by the id of the core's undo step.

## Features kept in the document

Most of these are attributes and ordinary text, so they sync and undo like the rest, and a build that does not know them passes them on.

| Feature | Kept as | Code |
|---|---|---|
| Suggestions | valued marks and block attributes `ins`, `del`, `split`, `join`, and `was-<format>` for a format. The value is `<id>:<author>:<time>`, and for a format `:<old value>` after it, if there was one. | [suggest.js](../web/src/dom/suggest.js) |
| Comments | the valued mark `comment` with thread ids. The threads are **not** in the document: `CommentStore` has them and sends its own operations. | [comments-core.js](../web/src/dom/comments-core.js) |
| Notes | a reference mark in the text and a block at the end, both with `x-tpw-note`. Numbers are counted when drawn. | [notes.js](../web/src/notes.js) |
| Page setup | attributes `x-tpw-page-*` of the first block. They move to the next block when that one goes. | [page-setup.js](../web/src/page-setup.js), [page.rs](../crates/treapwriter-core/src/page.rs) |
| Versions | not in the document. The host stores each as a whole copy, and going back changes only what differs. | [versions.js](../web/src/versions.js) |

The core has rules of its own for the page setup and for suggestions. When two people answer one suggestion in opposite ways, the answer that reached the server first stands.

## Drawing only what changed

The core tells what changed in three ways. Take the one that covers what you read:

| Call | Covers |
|---|---|
| `changesSince(seq)`, `mapPositions` | text only, one entry for each edit, undo or batch ([feed.rs](../crates/treapwriter-core/src/feed.rs)) |
| `touchedSince(seq)` | text, marks and attributes, as one range `[seq, from, oldLen, newLen]` ([touched.rs](../crates/treapwriter-core/src/touched.rs)) |
| `contentSeq()` | a number that differs when anything `blocks()` returns may differ |

Both logs are short. An answer without a range means they no longer reach back that far: read everything again. [block-index.js](../web/src/dom/block-index.js) does this for the outline, comments and suggestions, and is the thing to extend for a new panel that lists places in the document.

`DomView._sync` draws. If the change is inside one drawn block, `_syncText` redraws that block. Otherwise it compares the blocks before and after by a signature, keeps the equal ones at both ends and builds the rest.

Above 2,000 blocks (`virtualizeAbove`) only the blocks near the screen and those of the selection are in the DOM. `HeightMap` estimates the height of the others, and spacers take their place. So never look for a block in the DOM: ask `view.index` or the core. A table is always drawn whole, and the longest words in it decide how narrow its columns may get ([long-words.js](../web/src/dom/long-words.js)).

Highlights use the CSS Custom Highlight API and add no elements.

## Reading the DOM

Most input can be prevented and never touches the DOM. Two things cannot:

- **Composition** (IMEs, dead keys). The browser writes into the block, which the view leaves alone until the end. `_flushComposition` then compares the text of the block with the core's and makes one edit of the difference. If a peer edited meanwhile, `_commitRebasedComposition` does it from positions the core has mapped.
- **Changes the view did not make**, as from spell checking or an extension. A `MutationObserver` sees them, reads the text back and draws the block again.

So any node that something else adds inside the editor's root is read as typing or removed, except inside an atom. [dom-map.js](../web/src/dom/dom-map.js) maps between DOM points and positions. An element whose length is not that of its text needs `data-tpw-atom`, and its length in `data-tpw-len`.

## Clipboard and files

Everything goes through one intermediate form, a list of plain blocks described in [clipboard-ir.js](../web/src/clipboard-ir.js):

```text
paste, .html   -> htmlToIR ----------+
.md            -> HTML -> htmlToIR --+--> IR --> pasteIR --> commands --> core
.docx          -> docx-import.js ----+

core --> documentIR / rangeToClipIR --> IR --> clipboard-html, markdown, html, docx
```

Text from outside is not trusted. `cleanBlockAttrs`, `cleanInlineAttrs`, `safeLink` and `safeImageUrl` let through what is on a list and drop the rest. A new reader must use them.

## Snapshots, wire format and server

`toJSON()` gives `{v: 1, blocks: [...]}` ([snapshot.rs](../crates/treapwriter-core/src/snapshot.rs)). A reader refuses any other `v`. Undo history and deleted text are not in it. The server's log and the store of versions have format numbers of their own ([store.rs](../crates/treapwriter-server/src/store.rs), `FORMAT` in `versions.js`).

The messages are described in [protocol.rs](../crates/treapwriter-server/src/protocol.rs), the client's side in [ws-transport.js](../web/src/ws-transport.js). What to know before changing either:

- Old logs must still load, and a browser may have an older build than the server. New fields must be optional.
- A reader drops fields it does not know. The server reads steps and writes them again, so **an old server strips a new field**.
- A new block kind or mark bit is refused by older builds (`check_shape` in [validate.rs](../crates/treapwriter-core/src/validate.rs)). An unknown attribute is kept. So prefer an attribute.

`DocCore::submit` in [doc.rs](../crates/treapwriter-server/src/doc.rs) applies each batch to an editor of its own before it accepts it. It refuses one that the core refuses, that panics, that adds too many attributes, or that leaves a sound document without a snapshot. The client then keeps a copy of its text, loads the server's document and tells the page with a `reset` event.

With `--data` each document is a file `<id>.jsonl`: a header, then one line for each batch or comment. A checkpoint beside it saves reading the whole log. A torn last line is cut off, and damage elsewhere makes the server refuse the file. Without `--data` documents are in memory only. The server has no accounts.

## The mock core

[mock-editor.js](../web/src/mock-editor.js) has the interface of `TpwEditor` in plain JavaScript. It lets the page and the tests run without a build, and since it holds blocks another way (one newline between them, no sentinels) it catches view code that does arithmetic on positions. Use what `blocks()` returns.

It is not a second engine. Its undo is simpler with peers, it does not sync block kinds, it has no merged cells and its hashes are not the core's. Its header has the list. Never use it to judge collaboration or speed.

## What must hold

| Invariant | Guarded by |
|---|---|
| Clients with the same batches and nothing waiting have the same hash. | `clients_converge_with_undo_redo_and_open_groups` in [collab_convergence.rs](../crates/treapwriter-core/tests/collab_convergence.rs), [mixed-collab.test.mjs](../web/test/mixed-collab.test.mjs) |
| Sentinels balance, each open one has a block, rows and cells are in place (`Editor::validate`). | `table_ops_preserve_balance_and_depth_invariants` in [property.rs](../crates/treapwriter-core/tests/property.rs) |
| Two changes of the text rebased over each other give one text, with the same authors, in either order. | `tp1_convergence` in `property.rs` |
| Undo and redo go through the very documents there were. | `undo_and_redo_step_through_every_prior_doc_hash` in `property.rs` |
| Text that several people deleted comes back once. | [undo_same_text.rs](../crates/treapwriter-core/tests/undo_same_text.rs), [undo_everything.rs](../crates/treapwriter-core/tests/undo_everything.rs) |
| A bad batch never panics and changes nothing. | [remote_garbage.rs](../crates/treapwriter-core/tests/remote_garbage.rs), [robustness.rs](../crates/treapwriter-server/tests/robustness.rs) |
| The patched structure index equals a rebuilt one. | `patched_index_matches_full_rebuild_across_collab` in [editor_structure_tests.rs](../crates/treapwriter-core/src/editor_structure_tests.rs) |
| Nothing outside the range of `touchedSince` changed. | [touched_since.rs](../crates/treapwriter-core/tests/touched_since.rs) |
| The change feed accounts for every unit. | `the_feed_accounts_for_every_unit` in [host_api.rs](../crates/treapwriter-core/tests/host_api.rs) |
| A snapshot loads as the same document. | `any_edited_document_comes_back_exactly` in [snapshot_tests.rs](../crates/treapwriter-core/src/snapshot_tests.rs) |
| After each accepted batch the server's document has a snapshot. | `every_batch_taken_leaves_a_snapshot` in `robustness.rs` |
| A checkpoint and the log after it are the document. | [durability.rs](../crates/treapwriter-server/tests/durability.rs) |
| A block drawn alone looks as if all had been drawn. | `a_line_drawn_by_itself_is_what_drawing_all_makes_of_it` in [test_long_tables.py](../web/e2e/test_long_tables.py) |
| One key redraws one block. | `only_changed_block_rerenders` in [test_perf.py](../web/e2e/test_perf.py) |
| The mock and the core draw the same. | [backends-agree.test.mjs](../web/test/backends-agree.test.mjs) |
| `index.d.ts` names what the module exports. | [types.test.mjs](../web/test/types.test.mjs) |

## Tests

The [README](../README.md#tests) lists the commands. To run less:

```sh
cargo test -p treapwriter-core --test undo_same_text
node --test web/test/suggest.test.mjs
TPW_JOBS=3 bash web/e2e/run.sh test_render.py
```

Where to add one: a rule of the document in `crates/treapwriter-core/tests`, a call of the binding in `crates/treapwriter-wasm/tests-node`, a command in `web/test` (which [dom-backends.mjs](../web/test/dom-backends.mjs) runs on both cores), and what needs a real browser in `web/e2e`, as a function with `@test` from [harness.py](../web/e2e/harness.py). Without `pkg-node` the node tests run on the mock only, so check that you built it.

Random tests come in two sorts.

**Rust, with proptest.** A failure prints the smallest case and writes its seed to a `.proptest-regressions` file beside the test. The next run starts with it. Tests inside `src` write theirs to `proptest-regressions/` in their crate. Commit that file with the fix. Most tests run a share of `PROPTEST_CASES`, 256 by default. This one takes some minutes:

```sh
PROPTEST_CASES=2000 cargo test -p treapwriter-core --test by_window
```

**JavaScript, with a seed in the message.** Give the seed back to run that case:

```sh
TPW_MIX_FROM=5 TPW_MIX_SEEDS=1 node --test web/test/mixed-collab.test.mjs
TPW_SEED=7 node --test web/test/suggest.test.mjs
```

`TPW_MIX_SEEDS`, `TPW_NOTES_SEEDS` (`notes-collab.test.mjs`) and `TPW_FUZZ_SCALE` ([undo-collab.test.mjs](../crates/treapwriter-wasm/tests-node/undo-collab.test.mjs)) make longer runs. Do one after any change to rebasing, repair or undo. When a seed fails, lower `TPW_MIX_STEPS` until it passes: the last step you took away is the one to look at. Then write the case as a small test of its own.

## Speed

`pkg-node` is a debug build, 4 to 40 times slower than what users get, depending on the call. Measure a release build:

```sh
wasm-pack build crates/treapwriter-wasm --target nodejs --release --out-dir pkg-release
TPW_PKG=crates/treapwriter-wasm/pkg-release node scripts/perf-smoke.mjs
TPW_PKG=crates/treapwriter-wasm/pkg-release node scripts/keystroke-bench.mjs
TPW_PKG=crates/treapwriter-wasm/pkg-release node scripts/collab-bench.mjs
```

They use documents of about 10 million characters. In the browser, `view.stats` has `inputMs`, `lastRenderMs` and `rebuiltLeaves` of the last edit, and `test_perf.py` and `test_bigdoc.py` hold limits. Check the load of the machine before you believe a slow number.

The usual cause of a slow key is work that grows with the document: `editor.text(0, len)`, `blocks()` over everything, or a structure index that is rebuilt instead of patched.

## The website

[scripts/build-site.mjs](../scripts/build-site.mjs) makes the website in `dist-site`: the examples of [site/](../site), and these guides, which it reads with the editor's own Markdown import. It copies only the files that a page loads, and stops at a link in a guide that leads nowhere.

The code in [plugins.md](plugins.md) runs on the website, in an editor right below it. The build takes it from the guide and writes it into a module of [site/live/](../site/live), which has what the code needs around it, such as `ed` and a text. [site/live.mjs](../site/live.mjs) says which module belongs to which heading, what the reader should try, and which names the module and the code share. The build stops when a heading, a block of code or one of those names is gone, and when a new block of code has no example. It does not run anything, so after a change to the code run the test below.

[scripts/publish-site.sh](../scripts/publish-site.sh) pushes the result to the branch `gh-pages`. It wants a clean tree, the commit that the remote's `main` has, and a `web/pkg` that is no older than the Rust sources. [test_site.py](../web/e2e/test_site.py) opens every page and types in every example, and does in each one of the guide what the text above it says.

## Recipes

**A command.** Write `(ctx, ...) => selection` in [commands.js](../web/src/dom/commands.js) or a neighbour, with edits through `ctx.editor`. Wrap several in `withUndoGroup` ([undo-group.js](../web/src/undo-group.js)) and decide what it does when `ctx.suggest` is set. Give it a method on `DomView` or an exported function in `index.js` and `index.d.ts`, a key in [formatting.js](../web/src/dom/formatting.js), a button in [toolbar.js](../web/src/dom/toolbar.js) and words in [phrases.js](../web/src/dom/phrases.js). If only one host needs it, it is a plugin and not a change here.

**A method of the core.** Add it to `editor.rs`, to `treapwriter-wasm/src/lib.rs` with a `js_name`, and to the mock, or have the caller check that it exists.

**A block attribute.** In [block.rs](../crates/treapwriter-core/src/block.rs): the constant, `KEYS`, `valid`, and `carries_on_split` if Enter copies it. The same in [format-attrs.js](../web/src/format-attrs.js), which must agree. Then `render.js` to draw it, `FLOW_BLOCK_ATTRS` in `clipboard-ir.js`, the readers and writers (`clipboard-parse.js`, `clipboard-html.js`, `docx.js`, `docx-import.js`), and `format-words.js` and `version-diff.js` to name it in suggestions and versions. Suggesting mode records a change only of the keys in `was` (`block.rs`) and `WAS_ON_BLOCK` (`format-attrs.js`). Any other it makes at once, with nothing to accept or reject. For one that only a host needs, an `x-` attribute takes no change at all.

**A mark.** A valued mark goes in [marks.rs](../crates/treapwriter-core/src/marks.rs) (`KEYS`, `valid`, `inclusive`, `inherited`) and the same places as above, with `INLINE_ATTRS` for `FLOW_BLOCK_ATTRS` and `WAS_ON_TEXT` for `WAS_ON_BLOCK`. A bit costs more: marks are a `u8` with seven bits taken, so there is room for one. It also needs `Marks::BITS`, `ALL` and `mark_name`, `MARK_BITS` in `format-attrs.js`, the lists of bits in `clipboard-ir.js` and `commands.js`, `markdown.js` and `md-import.js`. Older builds refuse the bit, so update the server and all clients together.

**A field of a step.** Add it to the wire structs in `change.rs` or `step.rs` with `#[serde(default, skip_serializing_if = ...)]`. Then go through `invert`, `map`, `compose` and `over_swap`, and check it in `validate.rs`, since a peer can send anything. A client must still come to the same document when the field is missing. Update the server first. `by_window.rs` compares each batch with its JSON.

**A feature of a file format.** Decide how the IR says it. If it can already, change only the reader and the writer in `web/src/export`. If not, extend `clipboard-ir.js` and its cleaning first, then `htmlToIR`, `irToHtml` and `pasteIR`, then each format. Test a round trip, and for Word call `checkDocx(bytes)` from [check-docx.mjs](../web/test/check-docx.mjs) in the test, which checks that the file is well formed. It is no substitute for opening the file in Word.
