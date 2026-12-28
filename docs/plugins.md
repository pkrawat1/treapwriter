# Write a plugin

A plugin adds keys, typing rules, painted text and paste handling to an editor. Toolbar buttons and drawn objects are added beside it. This page starts with ten lines and ends with a complete example. [Using the editor in your page](usage.md) covers building and embedding it, and [web/index.d.ts](../web/index.d.ts) has the type of every name used here, `Plugin` and `AtomType` among them for objects of your own.

## A first plugin

Build the core with `./scripts/build-wasm.sh`, save this as `first.html` in the root of the repository, run `python3 web/e2e/serve.py 8737 .` there and open `http://localhost:8737/first.html`.

```html
<!doctype html>
<link rel="stylesheet" href="/web/treapwriter.css" />
<div id="editor" style="height: 400px"></div>
<script type="module">
  import { createEditor, insertText } from '/web/src/index.js';

  const today = {
    name: 'today',
    keymap: {
      'Mod-Shift-Alt-d': (view) => view.command((ctx, from, to) => insertText(ctx, from, to, new Date().toDateString())),
    },
  };
  window.ed = await createEditor({ parent: document.getElementById('editor'), doc: 'Today is ', plugins: [today] });
</script>
```

Click in the text and press Cmd+Shift+Option+D on a Mac or Ctrl+Shift+Alt+D elsewhere. That puts in the date. The date replaces what is selected, is one undo step, does nothing in a read-only document and becomes a suggestion in suggesting mode. All of that comes from `view.command` and `insertText`.

## Add it and take it out

A plugin is a plain object, and every field is optional. Give it to `createEditor` in `plugins`, or add it later:

```js
const remove = ed.view.use(today);
remove();
```

`init(view)` runs when the plugin is added, `destroy(view)` once, when it is taken out or the editor is destroyed. Later plugins are destroyed first.

`init` gets the view and not the editor object, which does not exist yet for a plugin in `plugins`. A plugin that needs the toolbar (`ed.ui.toolbar`) or the events (`ed.on`) is best written as a function that takes `ed` and is called after `createEditor`, as the example at the end is.

## Hooks

Plugins are asked in the order they were added. The editor's own parts are plugins too and were added before yours. `view.use(plugin, { priority: 'high' })` puts yours before all of them, for every hook and not only for keys. Only `view.use` takes this option, not `plugins`. You need it to replace something built in: the typography rules take a typed `->` before a rule of yours sees it, unless yours has high priority.

| Field | When it runs | What it returns |
|---|---|---|
| `keymap` | A key is pressed in the text | `true` when it took the key. Otherwise the next plugin is asked, and then the browser |
| `inputRules` | A character was typed and the text before the caret ends in a match of `regex`. With `enter: true`, when Enter is pressed instead, which then starts no paragraph if the rule changed something | Nothing. Only the first rule that matches runs |
| `decorate(view, { from, to })` | Before the next paint after a change, and when other text scrolls near | The ranges to paint, see [Decorations](#decorations) |
| `transformPasted(ir)` | Content is pasted or dropped | The content to use. Each plugin gets what the one before it returned |
| `handlePaste(view, event, ir)` | After `transformPasted` | `true` when it did the paste itself. The rest are then not asked |
| `handleDrop(view, event, ir, pos)` | The same for a drop | The same |
| `uploadImage(file)` | An image comes in as a file | A promise of its address, so that the document never holds the bytes. Only the first plugin that has it is used |
| `readOnlyChanged(view, on)` | The document was locked or unlocked | Nothing |
| `modeChanged(view, mode)` | The mode is now `'edit'`, `'suggest'` or `'view'`. After `readOnlyChanged` when both changed | Nothing |

`ir` is the form that HTML, Word files and the clipboard go through, `IRBlock[]` in the types. It is empty for files, which are in the event, and `transformPasted` is not called for them. The `event` of `handlePaste` can also be an `InputEvent`, or for Cmd+Shift+V on a Mac the key press, both without `clipboardData`, so take text from `ir`. What the user drags from one place in the document to another is moved by the editor, and reaches only a `handleDrop` of high priority.

While `uploadImage` runs, the document has a placeholder. It goes away when the promise fails, which the user is told, or when the page closes. `view.uploading` counts the uploads under way, for a page that wants to ask before it closes.

In `apply(view, match, from, to)` the matched text is at `from` to `to`. An input rule never runs in code, and in suggesting mode only when it has `suggests: true`. Set that when the rule changes text through `insertText` alone. Backspace right after a rule ran brings back what was typed.

```js
ed.view.use({
  name: 'arrows',
  inputRules: [{
    regex: /=>$/,
    suggests: true,
    apply: (view, match, from, to) => view.command((ctx) => insertText(ctx, from, to, '⇒')),
  }],
});
```

An error in `decorate`, `destroy`, `uploadImage`, `modeChanged`, `readOnlyChanged` or a paste or drop hook goes to the console and the others go on. An error anywhere else is yours to catch. If `init` throws for a plugin in `plugins`, `createEditor` fails and leaves nothing behind. If it throws in `view.use`, so does `use`, and the plugin is taken out again. Either way its `destroy` runs, so let that cope with an `init` that got halfway.

## Change the document

Make every change of the user's inside `view.command(fn, kind)`. It calls `fn(ctx, from, to, selection)`, where `from` and `to` are the ends of the selection, and then draws the result, reports it and records it as one undo step, however many edits `fn` made. `fn` may return `{ anchor, head }`, the selection to show. Without it the selection stays on its text. `command` returns false when it did nothing, as in a read-only document. With a selection and no edit it selects and returns true, and no `transaction` or `change` event is sent. `kind` is what the `transaction` event says happened, `'format'` if you leave it out.

`insertText(ctx, from, to, text)` replaces a range, and deletes it when `text` is empty. The new text looks like what it replaces, unless you add mark bits and attributes: `insertText(ctx, from, to, 'here', 1, { link: 'https://example.com/' })` is a bold link. A `\n` starts a new paragraph. In suggesting mode it leaves a suggestion. It returns the caret after the new text, or null when it did nothing.

`ctx.editor` is the core, for what `insertText` cannot do. Its calls take the author and the time last, `ctx.author` and `ctx.now()`:

```js
ed.view.command((ctx, from, to) => {
  ctx.editor.toggleMark(from, to, 1, true, ctx.author, ctx.now()); // 1 is bold, see IRInline
}, 'mark');
```

These calls change the document at once in every mode, suggesting included. When that would be wrong, look at `view.mode` first. Pass `ctx.author` and no number of your own, or the edit is attributed to somebody else.

Positions count UTF-16 units, as JavaScript strings do, and each edge of a block takes one more. `view.textBlocks(from, to)` lists blocks with their `text` and the `pos` where it starts, so `pos + text.indexOf('word')` is where a word is. Every edit moves what is behind it, so make several edits from the last to the first. To keep a position for longer, keep `view.editor.changeSeq()` with it and ask `view.mapPositions`, see [Changes and saving](usage.md#changes-and-saving).

For a change that is not the user's, such as a title you looked up for a link, use `view.applyUntracked((editor, ctx) => { ... })`. Undo passes over it, and peers get it. It also runs in a read-only document.

To show an element of your own beside a word, take its place on the screen from a `Range` at `view.posToDom(pos)`, which is null while that text is not drawn, and put the element outside the text, for instance in `ed.ui.box`.

What not to do:

- Do not edit in `decorate`, `transformPasted`, or an atom's `match` and `toDOM`. An edit in `decorate` causes a draw, which runs `decorate` again, without end.
- Do not change the text's elements yourself. The editor reads a change in them as typing.
- Do not call `ctx.editor` or `ed.editor` to edit outside `command` and `applyUntracked`. Nothing is drawn or reported then.

An event handler (`ed.on('transaction', ...)`) may edit. That edit fires the event again, so it needs a condition that ends it, and `remote` tells it a peer's edit, which every peer's copy of your plugin would otherwise answer.

## Keys

Names are written like `'Mod-Shift-x'` or `'Alt-Enter'`. `Mod` is Cmd on a Mac and Ctrl elsewhere. The last part is the `key` of the browser's event, such as `ArrowUp`, or `Space`. Letters and digits are also found by their place on the keyboard, so `Mod-Shift-x` works on a Cyrillic layout. On Windows Ctrl+Alt is also AltGr, so a key with `Mod-Alt` is not found where the layout types a character with it.

A key goes first to plugins with high priority, then to selected table cells, then to the built-in keymaps, and then to yours. So a key the editor uses, such as `Mod-b`, or Tab over several paragraphs, needs high priority. `createEditor`'s own `keymap` option has it. Your keys run in a read-only document too. No key reaches a keymap while an input method composes a word, nor does the Tab or Shift+Tab right after Escape, which leaves the text.

## Toolbar buttons and menus

`ed.ui.toolbar` is null when the host left the toolbar out.

```js
const removeButton = ed.ui.toolbar?.addItem({
  id: 'today',
  group: 'insert',
  label: 'Date',
  run: (view) => view.command((ctx, from, to) => insertText(ctx, from, to, new Date().toDateString())),
});
```

The `id` must be new, or `addItem` throws. `group` is one of `style`, `font`, `marks`, `script`, `insert`, `align`, `lists` and `clear`, or a name of your own, which gets a place at the end. The groups that do not fit go into the "more" menu, and yours goes first: in an editor 1200 pixels wide it is there already. `title` is the tooltip. `icon` is put in as HTML, so never build it from text of the document or a user.

`isActive(view)` makes the button a toggle and `isEnabled(view)` turns it off. Both run at every change and every move of the caret, so keep them cheap. Call `ed.ui.toolbar.update()` when their answer changes for another reason. A read-only document turns the button off unless the item has `whenLocked`. After `run` the text gets the focus back, unless `run` moved it, for instance into a dialog.

With `menu` in place of `run` the button opens a list of `{ id, label, run }`. `menu` may be a function of the view, called each time it opens. There is no way to add an entry to a menu that is already there.

## Decorations

A decoration is colour or underline over text, which the document knows nothing of. It is not saved, not copied and not sent to peers.

```js
ed.view.use({
  name: 'todo',
  highlights: { todo: 'background-color: #fff3a3; color: #3d3000' },
  decorate: (view, { from, to }) => view.textBlocks(from, to).flatMap(({ text, pos }) =>
    [...text.matchAll(/TODO/g)].map((m) => ({ from: pos + m.index, to: pos + m.index + 4, name: 'todo' }))),
});
```

`decorate` runs after every keystroke, for the text near the window only, and for all of it when the page prints. Look at that range and not at the whole document. The editor paints at most 10,000 ranges. When your answer changes and the document does not, a word list that has loaded for instance, call `view.redecorate()`.

The colours go through the CSS Custom Highlight API, which takes colours, `text-decoration` and `text-shadow` and nothing that changes the layout. A browser without it shows the text plain. A decoration takes no clicks and says nothing to a screen reader. Atoms are not painted. A name starts with a letter and goes on in letters, digits and dashes, and any other throws in `view.use`. After that every later `view.use` with `highlights` throws too, so correct the name and do not catch the error.

All plugins of an editor share the names, and nothing tells you of one used twice, so choose one that says whose it is. The editor has `find`, `find-current`, `comment-pending`, `link-pending` and `symbol-pending`. `codeHighlight()`, a plugin you can import from `web/src/index.js`, colours code blocks in JavaScript and languages like it, and has names that start with `code-`.

## Your own attributes

To keep something in the document, put an attribute on a stretch of text or on a block:

```js
ed.view.command((ctx, from, to) => {
  ctx.editor.setMarkAttr(from, to, 'x-term', 't1', ctx.author, ctx.now());
}, 'mark');
ed.view.command((ctx, from, to) => {
  ctx.editor.setBlockAttr(from, to, 'x-id', '7', ctx.author, ctx.now());
}, 'block');
```

The name is `x-` and 1 to 32 lowercase letters, digits or hyphens. Names that start with `x-tpw-` are the editor's. The value is a string of at most 256 bytes without control characters, and `null` takes the attribute off. `setMarkAttr` returns false for a name or value it refuses, and `setBlockAttr` says nothing. `setBlockAttrAt(idx, name, value, author, time)` does, for the one block with the `idx` that `textBlocks` gives. All can be undone.

The editor shows the attribute as `data-x-term` on the element of the text or block, where your stylesheet can find it. `getJSON` and `getHTML` keep it, except that HTML loses one on a table row. Peers get it, and it goes along in a copy. Word and Markdown files do not have it. When two people set the same one at the same time, the one that reaches the server last holds.

Text typed inside a stretch that has the attribute gets it, and text typed at its end does not. A paragraph split by Enter keeps the block's attribute on its first half. The toolbar's "clear formatting" leaves both kinds alone. Setting one is never a suggestion.

A value may come from a peer or from a page somebody copied from. Check it as you would any input, before it reaches an address or HTML.

## Atoms

An atom is a paragraph drawn as one object, such as an embed. Its text is what is stored, so it is saved, sent, undone and exported like any other paragraph. Atoms are not part of a plugin object: they go into `createEditor`'s `atoms`, and cannot be added later.

```js
const poll = {
  match({ text, attrs }) {
    const found = /^poll: (.+\?)$/.exec(text);
    return found && { question: found[1], votes: Number(attrs['x-votes'] ?? 0) };
  },
  toDOM({ question, votes }, view) {
    const el = view.doc.createElement('span');
    const button = view.doc.createElement('button');
    button.type = 'button';
    button.textContent = `${question} (${votes})`;
    button.addEventListener('click', () => {
      const from = view.domToPos(el.parentNode, 0);
      view.command((ctx) => {
        ctx.editor.setBlockAttr(from, from, 'x-votes', String(votes + 1), ctx.author, ctx.now());
      }, 'block');
    });
    el.append(button);
    return el;
  },
};
const ed = await createEditor({ parent, doc: '<p>poll: Tea?</p>', atoms: { poll } });
```

`match` is asked for every paragraph that has text, and for no heading or list item. What it returns goes to `toDOM`. Your types are asked before the built-in ones, and one named `image` or `math` replaces that one.

- Return an element of any kind. The caret needs a place beside it in the line, so the editor puts one that is laid out as a block, as a `div` is, in a `span` as wide as the text. Style your element by a class of its own and not by the paragraph it is in.
- Ask for the position when you need it, as the click does, because edits elsewhere move it. `domToPos(el, 0)` is the end of the atom, and `domToPos(el.parentNode, 0)` its start.
- Controls inside keep their own keys and clicks. `toDOM` runs again when the text or attributes of the paragraph change, and not when the document is locked. `command` does nothing then, so a button is safe but does not look disabled.
- Keep what changes in an attribute and what names the object in the text. When two people replace the text at the same time both texts stay, one after the other. With an attribute the last one holds, so two votes at the same time count as one: a real poll needs a server that counts.
- To put one in, give it lines of its own: `insertText(ctx, from, to, '\npoll: Tea?\n')`. Typing the text makes one too, as soon as it matches, and what is typed after that goes into the next paragraph. So let `match` wait for an end, here the question mark: with `text.startsWith('poll: ')` the question could not be typed.
- A copy, a Word file, Markdown and a page without your type show the text, `poll: Tea?`, so choose one that a person can read.
- `view.textBlocks` leaves atoms out. `ed.editor.blocks(0, ed.editor.blockCount())` has them.

An earlier version of the document that the `versions` option shows is drawn with your atoms and without your plugins.

## What happens in each mode

| | `insertText` in `command` | `ctx.editor` calls in `command` | `applyUntracked` |
|---|---|---|---|
| Editing | One undo step | One undo step | Not undone |
| Suggesting | A suggestion | Applied at once | `insertText` leaves a suggestion, the rest is applied at once |
| Read only | Nothing | Nothing | Applied |
| Peers | Get it | Get it | Get it |

Undo takes back the user's own edits and never a peer's. Text that a suggestion deletes is still in the document, and in `textBlocks`, until somebody accepts it. Its spans in `ed.editor.blocks` have the attribute `del`. Plugins themselves are not shared: each page adds its own.

## Clean up

Whatever `init` adds outside the text, `destroy` has to take away: listeners, timers, elements, requests under way. The editor removes keys, rules, colours and, when it is destroyed, its toolbar.

```js
const warn = () => {
  const stop = new AbortController();
  return {
    name: 'warn',
    init(view) {
      window.addEventListener('beforeunload', (e) => view.canUndo() && e.preventDefault(), { signal: stop.signal });
    },
    destroy: () => stop.abort(),
  };
};
ed.view.use(warn());
```

A function that returns a new object each time gives every editor state of its own. One object used in two editors would share it.

## Words the user sees

`phrases` and `setPhrases` replace the editor's own words, by the keys in [web/src/dom/phrases.js](../web/src/dom/phrases.js). The function that looks them up is not exported, so take the words of your plugin as options, as the example does with `label`. For something a screen reader should say, call `view.announce(message)`.

## A complete example

[examples/plugin/blanks.js](../examples/plugin/blanks.js) paints blanks such as `[[guest]]` in a letter, puts them in with a key and a button and fills in all of them at once. Serve the repository as above and open `http://localhost:8737/examples/plugin/index.html`.

- `addBlanks(ed)` adds the plugin and the button and returns one function that takes out both.
- `insertBlank` is the command for the key and the button. It returns the selection, so that the name can be typed over.
- `fillBlanks` makes many edits in one `command`, from the last to the first, so one undo takes all of them back. In suggesting mode each is a suggestion.
- `blanksIn` finds the blanks for the painting and the filling. It skips those a suggestion has deleted, or a second press would fill them in again.

[web/e2e/test_plugin_example.py](../web/e2e/test_plugin_example.py) presses the key and the buttons in a browser. `bash web/e2e/run.sh test_plugin_example.py` runs it, and is a start for a test of your own.

## What may change

What [web/index.d.ts](../web/index.d.ts) names is public. The rest may change without notice, although JavaScript lets you reach it:

- names that start with `_`, and `view` members that the types do not have, such as `rows` and `sel`
- what is inside `view.index`, and the `state` that `isActive` and `isEnabled` get, which is `any` in the types
- hooks and arguments you find in the source and not in the types, such as `handleDragStart` or the event a key handler also gets
- anything imported from a file other than `web/src/index.js`

The editor's own features use some of these, so copy the pattern of a file in `web/src/dom` only after checking its names against the types.
