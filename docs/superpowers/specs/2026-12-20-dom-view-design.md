# DOM view: contentEditable editing surface over the treapwriter core

Status: draft for sign-off, 2026-12-20.

## Why

The canvas view (web/src/view.js) repaints text itself, so every service the
browser gives an editable DOM has to be rebuilt by hand: spellcheck and
autocorrect, IME preedit, screen readers, touch selection handles, find in
page, translation, Grammarly-style extensions, printing, grapheme-aware caret
motion and bidi. Some of these cannot be rebuilt at all on mobile. The tables
also glitch because they are DOM islands floating over canvas text that
scrolls and repaints on a different schedule.

ProseMirror, Lexical and CKEditor 5 all edit real DOM text and keep their own
model as the source of truth. This view does the same, with the Rust core
(rope, ChangeSet OT, history, BlockTree, authorship) unchanged as the model.
The canvas view stays as an optional mode for very large documents.

## Shape

- One `contenteditable` root. Each block renders as a real element: `p`,
  `h1`..`h6`, `blockquote`, `pre > code`, list items grouped into `ul`/`ol`,
  and `table > tbody > tr > td` with the cell's blocks inside the `td`.
  Images and math are `contenteditable=false` atoms that reuse the existing
  renderers.
- Inline content renders as runs from `editor.blocks()` spans: `strong`,
  `em`, `u`, `code`, later `s`, `sub`, `sup`, `a`, coloured spans. Author
  highlighting is a toggleable decoration class, not part of the text.
- The model is the only source of truth. The DOM is a projection, and any DOM
  change the view did not make is read back, diffed against the model, turned
  into an edit, and re-rendered (ProseMirror's DOMObserver idea).

## Input

1. `beforeinput` is the main path. Cancellable input types (insertText,
   insertReplacementText, insertParagraph, insertLineBreak, the delete
   family, insertFromPaste, insertFromDrop, historyUndo/Redo, format*) are
   prevented and applied to the model, then the touched blocks re-render and
   the selection is restored from the model.
2. Composition (IME, Android keyboards, dictation) is not prevented. The
   browser mutates the DOM while composing, and the view re-renders nothing
   the composition touched until it ends. Then it reads every block the DOM
   changed in, diffs each against the model text, applies the minimal edits
   as one undo step and re-renders. Outside a composition, any
   MutationObserver record outside a view render is read back the same way
   at once.
   - A selection that spans blocks, or is an image or formula, is deleted
     through the model when the composition starts, and a caret between two
     blocks moves to where typed text would go, so the browser only ever
     composes inside one block of text. Nothing is edited on the keyCode
     229 keydown, which may start no composition at all.
   - The browser can drop a composition without `compositionend`. The view
     ends its tracking on a keydown or `beforeinput` that is not part of the
     composition, on a paragraph break, and when the composing block leaves
     the document.
   - Composed text goes into the model the way typed text does: beside an
     image or formula it gets a paragraph of its own, and over a word it
     takes that word's format.
3. Keyboard shortcuts go through the existing keymap plugin layer. Tab over
   a selection that spans several blocks runs before it and indents each
   block (code lines take a leading tab); it never replaces the selection.
4. Because the view prevents the browser's own edits, it owes the writer what
   those edits would have done besides changing the text:
   - Text typed at a caret goes over the range the event names
     (`getTargetRanges`) when that is not the caret. Ctrl+T on a Mac arrives
     as the two letters swapped, to go over the two at the caret, and the full
     stop that Apple systems make of two spaces arrives as ". " over the first
     space. After a composition was committed in the same event the ranges are
     stale and the selection is used. Text typed over a selected range always
     replaces that range and no more: for a selection that ends where a line
     ends, Firefox names a range that runs on to the gap before the next line,
     and going by it would join the two lines.
   - Ctrl+K and the other word and line deletes on a Mac fill the browser's
     kill ring only when the browser deletes, so the view keeps the text they
     took (two in a row add up) and Ctrl+Y, which arrives as an empty
     `insertFromYank`, puts it back as plain text.
   - Every click after the third selects the paragraph's text, like the third:
     the browser would take in the start of the next block, and typing would
     join the two.

## Positions

The view keeps a render table: for each rendered block, its element, its
content start position in the model, and its text length. `domToPos(node,
offset)` finds the block element and counts UTF-16 units across the block's
text nodes. `posToDom(pos)` is the inverse. `selectionchange` maps the DOM
selection to a model selection, and model updates map back through
`posToDom`. Atoms count as their model length and map to the positions on
either side.

The view also keeps the selections before and after each undo step. The core
decides what a step is (typing merges, a format the text already has makes
none, a peer's delete can empty one), so each pair is stored under the id
`undoStep()` returns.

A host that keeps positions of its own (a comment anchor, a lint mark) reads
`changeSeq()` when it takes them and calls `mapPositions(positions, seq)`
later: the core numbers every application that changed the text (one undo
group, undo, redo or remote batch) and maps through all of them, or returns
null when `seq` is older than the roughly thousand applications it keeps.
`lastChanges()` lists what the newest one replaced.

## Host edits

`view.applyUntracked(edit)` runs a change the user did not ask for, such as
an autocorrect. The core records no undo entry for it and carries the
existing entries over it, so undo takes the user's own last edit and leaves
the host's text. The view moves its selection and its undo selections
through the change feed, and a typing run the edit did not touch stays one
undo step. What the host puts inside text of the user's goes with that text when
the user undoes it. An empty paragraph that a redo had to make, because the
document cannot be without one, is not the user's, and text in it stays.

## Rendering

Blocks re-render only when their render signature (kind, depth, attributes,
text, spans) changes. A block that is composing is never replaced mid-
composition. A change that lies inside the text of one drawn block, as typing
does, draws that block without reading the others (`_syncText`), because the
window holds whole tables and reading a long one takes longer than a letter
may. Large documents (more than about 2000 blocks) render a window of
blocks around the viewport, with spacers sized from the existing HeightMap.
While spacers exist the view turns the browser's scroll anchoring off and
keeps the first visible block in place itself: with both correcting for the
same measured heights, each correction set off the other. That block also
decides which blocks the window holds, since the heights above it are mostly
estimates. It stays put when an edit takes the document past the limit in
either direction, and when the editor is hidden and shown again.

An edit scrolls to the caret at once, and what comes later can still push the
caret out of sight: a picture or a font that loads, a bar of the page that
grows, a smaller window, a peer's text, a smooth scroll the edit came into. The
view keeps where the caret was (`_caretSeen`) and brings it back when it was in
sight and something other than the reader's scrolling took it out
(`_followCaret`). A caret still in sight moves nothing.
A line with no letter of its own (a new line, a number, a dash) is drawn in
the direction of the line before it in the same container, pictures passed
over, where `dir="auto"` alone would start every new line of an Arabic or
Hebrew text at the left. The rule is in `followDirections` (render.js); the
alignment buttons and commands go by the same rule through
`blockDirection(row, index)`. Nothing is stored for it, so the first letter
typed decides again. Where the view moves the caret itself (beside a table, an
image or a formula) Right is back on such a line, as it is in Arabic or Hebrew
text, and past an image or a formula the arrows go by the line before it.
Firefox extends a selection in the order of the text whichever way that is
drawn, and so does the view there. A line that ends in words of the other
direction is left to the browser, which alone knows where the caret is drawn.

A host may zoom or scale what the view is in. Rectangles the browser reports
are in window pixels, while a box scrolls and counts its own size in its own,
so the view scales by `_boxScale` when it scrolls to the caret or tells a
press on a scrollbar from one beside the text, and the drop line measures a
hundred of its own pixels before it is placed. The height map of a long
document is kept in the text's own pixels (`_textScale`), because the spacers
for blocks that are not drawn are sized from it; kept in window pixels, it
sent a pull of the scrollbar to another part of the text. A host may also
keep the view in a shadow root: the view asks the root's own tree for the
active element and tells `caretPositionFromPoint` to look into that root. The
add-ons (toolbar, comments, find, table handles) still ask the document for
the active element or the element at a point and have not been taken through
a shadow root.

The block holding the selection is always rendered. A window that starts
inside a list asks the core which lists are open there (`listsBefore`), so
its numbers count the items above it. The element of a word being composed
does not move while the window does, because moving it ends the composition.

## Collaboration

Remote steps apply to the model, the view re-renders the touched blocks and
restores the local selection mapped through the change. Remote carets and
selections are an overlay positioned from `Range.getClientRects()`.

Text put in at one place stands in the order the server took it, with one
exception. A word leaves its writer in several batches, and by the server's order
alone a peer's text came between any two of them: "One", "Two" and "Three" typed
at once gave "TOnewoThree". So text that goes right behind its author's own stays
there, and a peer's text at that place comes after it. This holds for what is not
sent yet, for what undo and redo put back, for a composition, and for the caret,
which stays behind the word when a peer types at it. Only the writer's client
decides it. What it sends has its place in numbers, so everybody else applies the
same text without a rule for ties, clients on older code too. Those send their
own words as they always did, and a peer can still split them.

Between two windows of one person the server's order stands, as both texts go
right behind text of their author. It also stands for blocks put in whole, since
the cells of a new column need the same place in every row. Where people type,
delete, undo and redo at one spot while out of touch, about one random run in
300,000 ends with a word in two pieces, the same for everybody.

Text two peers both deleted comes back with the first undo of either, all of
what that person deleted, in its place and once. A later undo of the other
leaves out what is back already, and goes on to the next step when nothing is
left. ProseMirror gives the text to whoever's delete reached the server first,
so the other person's undo does nothing they can see, and the text is lost when
the first one has gone. To know what is back, each deleted unit has a name, the
delete that took it and its place in that delete, and steps that bring text
back carry the names. A delete that was undone before the peer's arrived came
to nothing, so the text stays deleted until the peer undoes theirs. A redo is
a new delete of whoever redid it. Texts from one place go back in the order
they had, whichever comes first. For that a client remembers the last 1,024
deleted texts, and longest its own and those right beside them, as they are what
its undo puts in order.

What the page holds follows from which edits stand, not from the order they were
undone in: with every edit undone it is the page people started from, and with
every one redone the page it was. Names alone do not give that, because two table
merges or two deletes across line ends share cells and lines, and the halves left
to each side need not add up. So every undo and redo says which edits it is about,
and a client keeps its last 4,096 changes with what each took away. After an undo
or redo it looks for the last time the same edits stood there and puts back what
differs, as part of that undo or redo. Letters only change places then, as moves
that a peer's delete follows. It never adds one, as whoever deleted it still has
an entry that does: the rest is put back without it. Only a redo may take one away,
as nothing would bring back what an undo took once every edit is undone. An edit that others' undos left with
nothing to do stays on the stack, and a press passes it by unless there is
something to put back. Beside a client on older code, which does not say what its
undo is about, only the names apply.

Two merges that share cells take the same text to two places. Once one of the two
people undoes theirs, the page is to be what the other merge alone makes of the
table, and only whoever made that one has seen that page. So their client puts it
back when it hears of the undo, and sends it as a redo of their merge, which every
client knows how to take. While they are offline the others have what the undo
alone left: all the text, but some of it in another cell, or an empty cell or line
too many. Two people who merged the same cells get them apart with the first undo.

In 150,000 random runs in which two people make up to three merges each and undo
and redo them, every run ended on the page it started from and on the one it had.
On the way there 1.8% of the pages have an empty line too many in a cell. With
deletes among the merges 4 runs in 150,000 end with a letter too many. Both had
deleted it, and between the undo of the one delete and its redo a peer's undo of a
merge moved the letter to another cell. The redo no longer covers it there, and
the other's own delete has nothing left to do, so no press takes it away. A
letter deleted in a merged cell stays deleted when a peer merges that cell at the
same time, wherever the letter ends up.
When three people delete across lines while out of touch, about one run in 200 ends
with a line break too many or too few, or with letters in another order. Every
letter is there, and once.

An image on its way to the host's storage is a placeholder in the document,
and only the view that uploads it can swap it. That view takes it out when it
is destroyed or its page closes. For a page that crashes there is a lease: the
view counts the placeholder's address up once a minute, and every view that has
seen one address for five minutes takes the image out. A view counts only while
it is connected, which a host with a transport of its own says with
`setConnected`. Whoever takes an image out that way marks its address first, so
a view that was only offline for longer than the lease can tell it from an image
a peer deleted, and puts it back when it hears of it. Undoing the paste no
longer takes that image out. Firefox closes a page's sockets before it says that
the page goes, so there the placeholder goes when the page is asked to close. If
the page stays, it is back at the next key or click, or after five seconds.

An image is a paragraph whose whole text is its source, so text a peer types on
the same line, or an undo brings back to it, would show the source. The view
then gives each its own paragraph (`whole-atoms.js`), as an edit undo skips.
Only the view whose edits the server had not seen yet does it, or the line
would be cut twice. A source somebody wrote inside a line stays text: what
counts is a source that was a whole line, here or in the server's text.

Text an op moves (the cells of a merge, a tall cell whose first row is deleted)
is one insert and one delete to the core, which remembers that they belong
together. When a peer has moved or deleted the same text first, the later move
takes that over instead of putting in a second copy. What others did to the text
goes where it goes: an undo, an edit that is not sent yet and a caret. An undo of
the move keeps what was set on the text since, such as a comment or bold. Past
some 180 cells in one merge that would take too long, and undos, unsent edits and
carets stay where the text was. An entry that itself moves text, as the undo of a
merge, does not go along with a peer's move of the same text. Two people who
restore the same copy of a lost document at once end up with it once; different
copies come one after the other.

A client that comes back to treapwriter-server says how much of the log it has,
and the digest of that much. A server whose log lost its end in a crash soon
has the same version numbers again for other text; the digest tells the two
apart, and the client reloads and offers its copy.

Text typed without a connection was a step for each key, which its writer had to
rebase over every batch of the others and everybody else had to take one by one.
10,500 keys took 7 seconds to land and held up both pages. So once 64 steps wait,
the core joins those that one insertion could have made: the text goes on where
it was, looks the same, and no undo or redo still to come tells its parts from
each other. What the server may have already keeps its steps, since an answer
confirms them by number. Joined steps are ordinary ones, so clients and servers
on older code take them. The core also keeps the server's document between the
batches of a peer, where it used to take back all that waits for each of them.
The 10,500 keys now land in 0.03 seconds, and in one second when a peer has typed
5,000 keys meanwhile (optimized build, both clients in Node).

A client that was away while others wrote gets all of it at once. `WsTransport`
applies it for 10 ms at a time and then lets the page take keys and draw. What
the server sends in between waits, and nothing is submitted before the end.
The view draws once for each such turn, and once more after a batch that moves
blocks, where the caret has to find its new place before the next one. The core
still takes one batch at a time, as where a caret lands and what an undo covers
depend on where a batch ends. A batch that touches nothing of what waits here goes
past all of it in one pass. Someone who made 5,000 edits all over 2,000 paragraphs
offline, while another typed 5,000 keys, has caught up in 3.4 seconds where it took
14 to 15, and in half a second if they wrote in one place (Chrome, release build).

## Shortcuts, read-only and teardown

A keymap names keys as `Mod-Shift-x`. The view tries what the key types and
then, for digits and for layouts that type no Latin letters, what the key is
on a US keyboard, as Treapwriter does. Treapwriter takes that second name from
`keyCode`; the DOM view takes it from `code` and skips it when the layout
types a Latin letter, so Mod+C on Dvorak is never read as Mod+I.
The keys of the brackets, the comma, the full stop and the backslash have a
second name only where they type a letter of another script. A German types
letters with some of them too, and has the brackets elsewhere.

Word has subscript on Ctrl+= and superscript on Ctrl+Shift+=. Those enlarge
the page in every browser, which readers with weak eyes need, so the editor
leaves them alone as Google Docs does and has Docs' Mod+, and Mod+. instead. A
host that wants Word's can bind `Mod-=` and `Mod-Shift-+` in its `keymap`.

Alt+F10 goes from the text to a toolbar, as in CKEditor 5. Google Docs has no
bar over a table, and in Word F10 leads to the ribbon with the table's tabs
among the rest, so neither has a key to copy for one. The first press goes to
what is closest to the caret: the bar of a picture, then of a link, then of a
table, and only where there is none to the toolbar above the document. Each
further press goes on to the next. The arrow keys walk the buttons and Escape
returns to the same caret or the same cells. A bar tells a screen reader its
key through `aria-keyshortcuts`.

A linked picture has its link as a mark on all of its text, as linked words do.
Peers that do not draw such a link yet keep it.

Escape in the text puts away the chip of the link at the caret, and Alt+Enter
opens that link. The find bar has its Alt+C, Alt+W and Alt+R everywhere but on
a Mac, where Option types letters that people search for.

`view.use(plugin, { priority: 'high' })` puts a plugin before the built-in
keys, which is what a popup needs to take Enter, Tab and the arrows while it is
open. `use` returns a function that removes the plugin, and an add-on binds to
a view through one, so destroying either side first leaves no listeners.

A read-only view still renders peers' edits. Its root keeps a tabindex, since
an element that is not editable otherwise takes no focus and gets no Mod+A or
Mod+C. Commands refuse in the view as well as in the UI: `command()` and the
other mutating methods return without running, so an add-on that forgets to
disable a button changes nothing. Edits made on the editor object directly are
not covered.

A lock can last a second, so a form somebody is typing in stays open with the
keyboard in it and only its submit button is off. What cannot be used at all,
such as a menu or a palette, closes. An add-on that hides or disables controls
for a reason other than the user's own action does it inside
`view.keepingFocus(fn)`: if the control with the focus goes, the text gets the
focus, and the keys still meant for that control are dropped until the first
pause.

`toolbar.addItem` is how a feature adds a button, and `phrases.js` holds the
text. `setPhrases` has to run before the UI is built, because labels are read
once.

## Testing

- Pure mapping and diff logic: `node --test web/test/*.test.mjs` with the mock
  backend.
- Everything at once: `web/test/mixed-collab.test.mjs` runs three clients of
  the wasm core through random edits; `TPW_MIX_SEEDS` asks for a longer run.
- Real browser behaviour: Python Playwright driving the installed Chrome
  (`channel="chrome"`, headless) against the demo server, under `web/e2e/`.

## Out of scope for the first slice

Mobile-specific toolbars.

## Comments

A thread's anchor is the `comment` valued mark: a space-separated list of up to eight thread ids (`[A-Za-z0-9_-]{1,32}` each), so overlapping comments share a run. The mark is not inclusive, so typing at either edge stays outside the comment. Two peers commenting the same run at once resolve last-writer-wins, and the editor of the one that lost adds its id again when it sees the other's. An undo writes the value from before the user's own comment, so that editor also puts back the ids others added since. A ninth comment on a run takes the oldest id off it, and that thread stays in the store without a card. Images carry no comments, so the button is off when only an image is selected.

Thread content (author, text, replies, resolved, deleted) lives in a `CommentStore` outside the document and travels as its own op stream. The relay (the hub of the in-page demo, or treapwriter-server) hands every op to every store in one order, its sender's included, so the last one to set a field wins everywhere and replies read in the same order for all. Delete removes the anchor in one undo step and flags the thread; a local undo that brings the anchor back clears the flag. Every store keeps a deleted thread out of sight, because replies may still be on their way when that undo comes. Snapshots leave it out, so the op that restores it carries the thread for a store loaded since, with the replies of a long one in ops of their own. The clipboard never carries the mark, because its inline attribute allow-list (`INLINE_ATTRS`) does not name it. The view remembers its last cut instead (cut-comments.js), and pasting that cut back puts the comments on it again, except those that have a place in the document at that moment.

The margin panel places a card from the anchor's rendered position, or from the view's height estimate when its block is outside the virtualized window, and builds only cards near the viewport. When the scroller is narrower than 900 px the panel lies over the page and shows only the card of the comment in use, so the text keeps its width.

The card in use is the one the caret is in, and it goes out of use when the caret leaves, so a card over a narrow page never stays on text its reader has left. Typing there opens none, and neither does a peer's edit. Alt+F12 goes from the text to the card at the caret and Escape goes back. After a button on a card the keyboard is in the text again, because Mod+Z is a key of the text. A half-written comment stays on its words while its writer goes back to the text, until the writer deletes the words or presses Cancel. When a peer deletes them, the comment waits for other words. The field for a reply is kept when its card is drawn again, so a peer's answer does not interrupt one being written, and a card stays while its reader writes in it, even if a peer resolves the thread. What is written there outlasts the card, which is taken down when it is far from the screen. Sending a reply opens a resolved thread again, or nobody would see it.

`AnchorIndex` (comments-core.js) keeps where every run of one valued mark sits. After an edit it asks the core for the text that changed (`touchedSince`), moves the runs outside it and reads only the blocks inside it; the whole document is read once after a load, in time slices.

## Suggestion mode

`view.setMode('edit' | 'suggest' | 'view')`. In suggest mode the view's command context carries `suggest: { author, time }` and the commands in `commands.js` hand over to `suggest.js`. `'view'` is `setReadOnly(true)`, and a view unlocked again is back in the mode it was in.

A suggestion is ordinary attributes, so collaboration, undo, snapshots and the server need nothing of their own. With `V = <id>:<author>:<time36>`: text suggested for insertion carries the mark `ins=V`, text suggested for deletion stays in the document with `del=V`, and a block carries up to four attributes, each with a V of its own. `split` says the break in front of it is a suggested Enter, and `join` that the break is suggested to go. `ins` says the block is suggested whole with the break behind it: an image, formula or table, or a paragraph that went in ahead of the one it was put at. `del` is an image, formula or table suggested for removal. Neither mark is inclusive, and `del` is never inherited, so text typed inside struck text is not struck.

What the keys do in suggest mode:

- Typing inserts with `ins=V`. A change beside one of the same author's suggestions takes its id, so a sentence typed with a pause, or a word struck and then retyped, is one suggestion.
- Deleting gives text `del=V` and leaves it. The author's own suggested text really goes, and text already struck is skipped, so the caret steps over it: Backspace ends left of the struck text and Delete right of it. Every block boundary in the range puts `join=V` on the later block. An image, formula or table whole inside the range gets `del=V`; a table the range only reaches into has its cells struck and stays, as in edit mode.
- Typing or pasting over a selection strikes it and puts the new text behind it under one id.
- Enter splits for real and marks the new block `split=V`. Backspace at the start of a block the same author split off joins it back, which leaves no suggestion.
- Paste, Insert table and the table menu's paragraph above or below a table mark what they add. The paragraph it went in at stays as it was, with its kind and formatting: what lands ahead of its text gets `ins`, what lands behind gets `split`. An empty line that a paste would take over is kept below what was pasted with `join`, so accepting leaves no spare line and rejecting gives the line back.
- Replace and Replace all strike each match and suggest its replacement, new text for a link is suggested, and Tab over lines of code is one suggestion. Find leaves struck text out, as the word count does, so a replaced word is not found again.

A changed format is there at once, and `was-<format>` beside it records the suggestion and what stood before: `V` for text or a block that did not have it, `V:<old value>` for one that did. On text that is `was-bold` and the other marks, `was-link`, `-color`, `-highlight`, `-font` and `-size`; on a block `was-kind`, `-align`, `-indent`, `-checked`, `-start`, the spacing keys, `-dir`, `-lang`, and `was-image` with `<width>:<alternative text>`. A client from before these keys shows the new format and passes the record on. Each format has a record of its own, so two people who change different ones do not get in each other's way, and rejecting gives mixed text back as it was.

- The latest change to a format takes over its record with the old value in it, and a change back to that value removes the record. An image keeps one that says nothing changed, because its size and alternative text are in its text, where the changes of two people merge. For the same reason the core puts a record back on its image where an undo or a new line of someone else's parted the two (`put_back_image_records`).
- What an author does to exactly the range one of their suggestions covers joins it, so bold, italic and red over one selection make one card. One command is one suggestion.
- Text and blocks the author suggested adding take a format without a record. So do words dragged elsewhere, which are new where they land.
- Text typed inside a changed format has the format and its record. Enter gives the new block the records of what it takes along.
- List buttons, Tab, and Backspace or Enter that leave a list change formats like any other. Formatting in edit mode settles what was suggested about that format.
- Rejecting puts the old format back right before it takes the record off, which is how the core tells a no from a yes when two people answer at once.
- An answer gives way to a change of the same format that reached the server first, since whoever answered had not seen it. Where that change is a suggestion of its own, the view answers the rest of the old one again.
- Images and formulas show no format of text but a picture's link, so they take none of its other records and have no say in what the toolbar shows for a selection.

A host's `applyUntracked` edits, which are not the user's, and opening a file apply directly. Markdown shortcuts wait for edit mode, since they change the paragraph they are typed in. Quotes, dashes and the other typographic corrections go on, as in Word: a rule that says it `suggests` runs, and what it replaces is the author's own typing or is struck. A word being composed belongs to the mode it is committed in: one begun before suggest mode was turned on becomes a suggestion, and one begun in suggest mode is committed before the mode ends.

Accepting and rejecting are ordinary edits in one undo group. Accept keeps suggested text and blocks and takes struck ones out; reject is the reverse. A join deletes exactly the boundary between the two blocks, so two people resolving the same suggestion make one join. Which of the blocks a selection covered keeps its kind is worked out from what is struck in the first and the last of them, by the rule edit mode has for the same selection. Blocks are handled last first, and the joins after everything else, when the text that decides how two blocks merge is settled.

Of two people who answer one suggestion in opposite ways at the same moment, the one whose answer reaches the server first is right. `noteAnswer` ties an undo group to the suggestions it answers, and a client whose answer met an opposite one takes its own back; an accept all or reject all is then given again for the suggestions nobody else answered. Two people who strike the same text keep one `del`, the later one.

`SuggestionIndex` (suggest.js) keeps which blocks hold suggestions the way `AnchorIndex` keeps comment anchors. For that the core's `touchedSince` also names a block whose attribute changed, by its open token, because a suggested merge changes no text. The cards (suggest-ui.js) and the word count share one index per editor. The cards share the comment margin: `MarginCards` lays both kinds out as one column in the order of their text, with the active card beside its own. Where the cards need more room than their text the column would end up pages behind it, so `columnShift` moves it as the page scrolls and the cards of the lines in view come by with them. Over a narrow page the comment and the suggestion in use share the room and do not cover each other.

HTML and Word exports say what is suggested: `<ins>` and `<del>` with `data-tpw-sug`, and `w:ins` and `w:del` with author and date, on runs, paragraph marks and table rows. HTML allows neither element around a row or cell, so there the attributes `data-tpw-ins` and `data-tpw-del` say it, and Word has `w:cellIns` and `w:cellDel` for the cells of a column. A changed format is `data-tpw-was-<format>` in HTML, and `w:rPrChange` or `w:pPrChange` with the properties before in Word (`w:trPrChange` and `w:tblPrChange` for a header row). Opening either brings them back as suggestions. So do the tracked changes of a file Word wrote, except those to cells that make up no whole column or to a format that has no counterpart here, as of the text in an equation, which are accepted and counted in the message. Word keeps one change of format per run and paragraph, so where several people changed the same one the last of them gets it all, and a message after the export counts such places. It tracks neither the address of a link nor the size, alternative text and link of an image. Those are written as the old one struck and the new one added, and are one suggestion again here. What is in a table, row or column that came or would go is marked too, since a tracked row says nothing about the text in its cells. Word shows a time as the author's clock had it, so the export writes that and the exact time beside it (`w16du:dateUtc`). Word tracks each run on its own and has no name for a suggestion. The export adds one (`tpw:sug`), which a Word that saves the file drops. Then what one person did at one time and place is one suggestion here. Text moved in Word is struck in one place and added in the other, here and in the file saved from here. An author Word names gets an id made from the name, and the document keeps the name for everyone who opens it, beside the headers and footers in its `page` value (`file-authors.js`). Markdown has no way to say "suggested", so it exports a copy of the document with every suggestion rejected. A copy keeps all the text and none of the marks, and the word count leaves struck text out.

The mode select is a control of its own that the page gives a place to (`modeHost`), not an item of the formatting toolbar: that toolbar is off as a whole in a read-only view, where the select is the way out, and its row has no room left at 1200 px. Next, previous, accept all and reject all are in a menu beside the select, since the cards scroll away with the text. They are not choices of the select, because a letter typed in a focused select picks the first choice that starts with it. The keys are the ones Docs uses, Mod-Shift-Alt-X for suggesting, -Z for editing and -C for viewing, because Word's Ctrl+Shift+E already centres a paragraph here.

### Tables

Rows and columns are suggested with the same two keys (suggest-tables.js): `ins` and `del` on a ROW, and for a column on each of its CELLs, all with one V, because a column has nothing of its own in the document. A client from before this shows the table with its new and struck lines and passes the marks on.

- An added row or column is there at once, a struck one stays. Deleting one the author suggested takes it out, as does deleting any line of a table the author suggested, and deleting every row or column strikes the table. Lines beside one of the author's own suggestions of that sort join it.
- A new row takes the marks of the columns it crosses, in edit mode too, so a column stays whole whatever rows come in meanwhile.
- A header row turned on or off is `was-headerrow` on the TABLE, a changed format like any other.
- Answering takes lines out with the core's own commands, so merged cells that went through them are as they were: rows by `tableDeleteRow`, columns by `tableDeleteCells`, which is told the cells and not a number. After two people change a table at once the cells of one column can be one off in some row. Where rows differ about a column most of them say what it is, and a row that misses one gives up an empty cell before one with text.
- Columns are answered before rows, and both after the text in them.
- A row or column that its author takes back while someone types in it stays for that text. If the text is a suggestion, the row or cell the core keeps for it belongs to the same one, so rejecting the text takes both out.
- Merging and splitting cells and column widths apply at once, and the table toolbar says so in a message (`tpw-unmarked-change`), as Word warns before a merge or a split. Word files have no way to track a merge across columns, and a merge moves text between cells, which rejecting could only undo as long as nobody typed there. The same goes for a column that only merged cells are in, which has no cell to mark. In a table the author suggested it is all part of that, without a message.
- Splitting a merged cell puts its text in a slot that no suggested row or column crosses, if there is one, and marks the new cells that such a line does cross. The text would otherwise go with an answer about that line.
- Text of a struck row or column that is merged into a cell which stays is struck there as text, in the same suggestion: it would otherwise read as if nobody had suggested taking it out. A merge that takes in the last cell of a suggested column leaves nothing to mark the column with, so the column stays, and whoever merged is told so in any mode (`mergeStays`).
- A paste over cells adds the rows and columns it needs as suggestions. It keeps cells apart that were merged where they were copied, and splits merged ones it lands on, with the message.
