# Rich clipboard (L5) — implementation spec

**Goal:** copy the current selection as structured HTML (+ plain-text fallback) and
paste HTML/plain-text into the editor as blocks + marks. Makes wordgard-rust usable
for real content. **Pure web/JS — no core or wasm change** (the block/mark API
composes: `applyEdit` + `setBlockKind` + `toggleMark`).

## Intermediate representation (IR)

A clipboard payload is an ordered list of blocks:

```js
// IR = Block[]
// Block  = { kind: number, inlines: Inline[] }
// Inline = { text: string, marks: number }   // marks bitset
```

`kind` uses core's block constants; `marks` uses core's mark bits:

| Block kind | value | HTML | | Mark | bit | HTML |
|---|---|---|---|---|---|---|
| PARAGRAPH | 0 | `<p>` | | BOLD | 1 | `<strong>` |
| H1..H6 | 1..6 | `<h1>..<h6>` | | ITALIC | 2 | `<em>` |
| QUOTE | 7 | `<blockquote>` | | UNDERLINE | 4 | `<u>` |
| CODE (block) | 8 | `<pre>` | | CODE (mark) | 8 | `<code>` |
| BULLET | 9 | `<ul><li>` | | | | |
| ORDERED | 10 | `<ol><li>` | | | | |

Note the block-CODE/mark-CODE value collision (both 8) lives in different domains:
`<pre>` → block code; inline `<code>` → code mark. Don't conflate them.

## `web/src/clipboard.js` (new) — pure functions

1. `selectionToIR(editor, from, to) -> Block[]` — walk the selected lines; for each,
   read its `blockKind(line)` and the mark runs within the selected span (use the
   existing spans/marks read path the view already uses for rendering). Clip the
   first/last line to the selection offsets.
2. `irToHtml(blocks) -> string` — serialize per the table. Consecutive BULLET (or
   ORDERED) blocks coalesce into one `<ul>`/`<ol>`. Escape text. Nest inline marks
   deterministically (strong>em>u>code order) so round-trips are stable.
3. `irToText(blocks) -> string` — block texts joined by `\n`; list items may prefix
   `- `/`N. ` (keep simple, lossless-enough).
4. `htmlToIR(rootNode) -> Block[]` — walk a DOM tree (the fn takes a parsed root so
   it's testable without a global DOMParser). Map elements per the table; unknown/
   block-level elements fall back to PARAGRAPH; collect inline marks by descending
   through `<strong>/<b>`, `<em>/<i>`, `<u>`, `<code>`. **Sanitize:** ignore
   `<script>/<style>/<head>` and all attributes; never execute or fetch anything.
5. `textToIR(text) -> Block[]` — split on `\n`, each line a PARAGRAPH with one
   mark-0 inline.
6. `applyIR(editor, from, to, blocks, author, timeMs)` — the paste apply:
   a. Replace `[from,to)` with the joined text (`applyEdit`), computing per-block
      line indices and per-inline `[start,end)` spans as you go.
   b. `setBlockKind` for each inserted line to its block's kind (skip PARAGRAPH
      no-ops).
   c. `toggleMark(on=true)` for each inline run whose `marks` bit is set, per bit.
   Return the resulting caret position (end of inserted content).

## `web/src/view.js` (wire copy/cut/paste)

- On `copy`/`cut`: `e.preventDefault()`, build IR from the current selection,
  `e.clipboardData.setData('text/html', irToHtml(...))` and `'text/plain',
  irToText(...)`. `cut` then deletes the selection.
- On `paste`: `e.preventDefault()`, prefer `getData('text/html')` (parse via the
  browser-native `DOMParser` → `htmlToIR`), else `getData('text/plain')` →
  `textToIR`; then `applyIR` at the current selection and move the caret.
- Integrate with the view's existing hidden-`<textarea>` input model — hook the
  events wherever the view already listens (read view.js first; don't fight the
  existing selection/caret machinery).
- Capability-detect so it works in BOTH mock and wasm mode. If the editor lacks
  `setBlockKind`/`toggleMark` (older mock), degrade to text-only paste.
- Undo: if the view has a transaction/batch grouping, wrap `applyIR` in it so a
  paste is one undo; otherwise leave it (multiple steps) and note it in a comment.

## Tests — `web/test/clipboard.test.mjs` (new, node)

DOMParser isn't in node — keep the DOM-dependent parse testable by having
`htmlToIR` take a root node, and construct a minimal fake DOM (plain objects with
`nodeType/tagName/childNodes/textContent`) OR a tiny helper; do NOT add a heavy dep
(project is zero-dep). Cover:

- `irToHtml`/`irToText` for each kind + nested marks; list coalescing.
- `htmlToIR` on fixtures: heading, paragraph, `<ul><li>`, bold/italic/underline/
  inline-code, and a `<script>`-injection fixture that must be dropped.
- `applyIR` into a fresh mock editor: multi-block paste sets kinds per line; marks
  land on the right ranges; pasting over a non-empty selection replaces it.
- Round-trip: build a mixed IR → `irToHtml` → parse back → `applyIR` → assert the
  editor's text + per-line kinds + mark spans match the original.
- `textToIR`: newlines → paragraphs.

Acceptance: `node --test web/test/*.test.mjs` all green (existing 80 + new suite);
`node --check` clean on touched files; both `index.html` and `collab.html` still
work in mock AND wasm mode (no regression to the 80 existing tests). Browser copy/
paste will be verified by the orchestrator afterward (synthetic ClipboardEvent).

## Standing rules

Green-commits-only; plain commit messages, single author `pkrawat1`, **no Claude
attribution anywhere**. Edit only `web/**`. Do not touch `crates/**`. If the view's
event model makes a clean paste hook infeasible, STOP and report what you found
rather than hacking around the selection machinery.
