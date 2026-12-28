# Rich clipboard for the DOM view

Status: implemented 2026-12-20. Extends 2026-07-17-clipboard.md, whose
`applyIR` assumed a one-unit block separator and so put kinds and marks on
the wrong blocks with the real core (which writes two sentinels per break).

## Modules

- `web/src/clipboard-ir.js`: the IR, kind and mark numbers, allowlist checks.
- `web/src/clipboard-html.js`: IR to `text/html` and `text/plain` (copy).
- `web/src/clipboard-parse.js`: parsed HTML to IR, with source clean-up (paste).
- `web/src/clipboard-paste.js`: model to IR (copy) and IR into the model (paste).
- `web/src/clipboard-transfer.js`: DataTransfer flavours, plain text, image files.
- `web/src/clipboard.js`: the older API the canvas view uses, now with
  positions read from `blocks()` after the edit.

## IR

A block may carry `attrs` (indent, align, checked, lang), an `image`
(`{src, alt, width, link}`) or a `table` (`{rows, colwidths, headerrow}`); a run may carry
`attrs` (link, color, highlight, font, size). A block with `kind`
undefined takes the kind of the block it lands in: that is how plain text
pasted into a list stays a list and into code stays code.

Tables are full grids. A cell under another cell's colspan or rowspan is
present, empty and `covered`, the way Google Docs keeps merged cells, so
the core's balanced `insertTable` builds it and the HTML writer leaves the
covered cells out.

## Copy

Semantic HTML that Word, Docs, ProseMirror and CKEditor read: headings,
nested `ul`/`ol` from the indent attribute, task lists in Tiptap's
`data-type="taskItem"` form, `blockquote` holding one `p` per line,
`pre > code` with `language-*`, tables with colspan and rowspan, `strong`,
`em`, `u`, `s`, `sub`, `sup`, `code`, `a`, and spans only for colour,
highlight, font and size. A `<meta name="generator" content="treapwriter">`
marks it as ours. The plain text reads like Markdown.

HTML collapses spaces, so runs of them and spaces at a line's edge go out as
alternating no-break spaces, and tabs in a `white-space:pre` span. Our own
paste turns no-break spaces back into spaces; the ones the author typed sit
in a `data-tpw-nbsp` span, which is how it tells them apart. A header row is
`<thead>` with `<th scope="col">`, or `<th>` cells in the one `<tbody>` when a
header cell spans into the body, because a span cannot leave its row group.

List levels are relative to the least nested item copied. A list that starts
deeper than its first level nests `ul` directly in `ul`, as Google Docs does,
because a wrapper `li` pastes elsewhere as an empty bullet.

A selection inside one table cell copies as text. One that crosses cells
or leaves the table copies the rows it touches as a table. A cut or a drag
takes those rows with only the selected text in them, because the rest stays
where it is and would be there twice.

## Paste

- HTML wins over image files, because Word and web pages put a picture of
  the selection next to the real markup. Then image files, then text.
- Mod-Shift-V and any paste into a code block read only the plain text.
- Plain text takes the format that text typed there would have, as in Word and
  Google Docs. Anything pasted strictly inside a commented text belongs to the
  comment, or the comment would be about two separate pieces.
- A paste over a selection first deletes what typing over it would, so
  tables the selection only reaches into keep their cells.
- An image or formula lands in a paragraph of its own, since text beside it
  would show its source. Paragraphs between two pasted tables join neither
  half of the split line and keep their own kind.
- A paste into a table cell keeps its blocks. Only a table in it is
  flattened, each row to a line of its cells joined by tabs. The mock's cells
  hold one line, so there the blocks join with line breaks.
- A table, or tab separated text, pasted with the caret in a cell or over
  selected cells fills the cells from the top-left one. The table grows to
  fit, merged cells it touches split, its own merged cells are merged again
  after the write, and it repeats over a larger selection.
- A URL pasted over selected text of one block links that text. It replaces
  the text when that is itself a URL, and with Mod-Shift-V.
- List items pasted into a list item nest from that item's level.
- A table goes in front of a top-level block: mid-line, the line splits
  around it; at the end of a line or in an empty paragraph, an empty
  paragraph stays after it.
- If the HTML reader throws, the plain text is pasted.
- The first pasted block joins the block at the caret and keeps that
  block's kind unless it starts at the block's start and the block is empty
  or more blocks follow. The block's tail joins the last pasted block.
- The whole paste is one undo group.

### Sources

- Word: `mso-list` paragraphs become lists, level N is indent N-1, the
  marker in `mso-list:Ignore` decides bullet or numbered and is dropped,
  and a notice counts those that show as another number or sign here;
  `o:p`, conditional comments and `file:` images are dropped; `MsoTitle`,
  `MsoSubtitle` and `MsoQuote` map to H1, H2 and quote; cell widths become
  column widths. A numbered heading stays a heading with its number as text,
  since a block here is a heading or a list item and other text may refer to the
  number. The `<tr height=0>` that ends a table of uneven columns is dropped.
- Google Docs: the `docs-internal-guid` `<b>` wrapper's `font-weight:normal`
  cancels its bold; span `font-weight`, `font-style`, `text-decoration` and
  `vertical-align` become marks; `aria-level` sets list indent; a `<br>`
  between blocks is an empty paragraph; the trailing
  `Apple-interchange-newline` is dropped.
- LibreOffice and web pages: `<font color>`, margins in cm, pt, px or em
  become indent steps of 36pt; classes, ids, event handlers and unknown
  styles are never read.
- Table rows and cells that the source hides stay out, as in Excel.
- What follows code, a picture, a table or a nested list within a list item
  becomes an indented paragraph, because another item would add a number that
  the source does not show.
- A picture whose alternative text is an emoji becomes that emoji: mail and
  chat programs draw them so, and a picture here is a paragraph of its own.
  Foreign pictures one pixel wide or high are dropped, because they tell a
  sender who opened a mail, and every reader of the document would load them.

Foreign fonts and sizes are dropped, as are the default black text and
white or transparent backgrounds that Docs and Word stamp on every run:
they would pin pasted text to the source's look. Inside links from Word or
Docs, the underline and blue that style the link are dropped too.

### Sanitising

Structural and allowlist-based. Script, style, iframe, object, svg, form
controls and hidden elements are skipped whole. Links keep only http,
https, mailto, tel and ftp. A copy from this editor also keeps `#section`
links and the default text and background colours, which any other source
puts on ordinary text. Images keep only http(s) and base64
`data:image/(png|jpeg|gif|webp|bmp|avif)`; SVG is excluded. Colours, fonts
and sizes pass `format-attrs.js`'s checks, the same ones the core applies,
and the HTML writer checks again on copy, since the model may hold values
a peer sent.

## Large tables

A table is drawn whole, and the browser lays all of it out again after each
letter typed in it. `web/src/table-limits.js` therefore holds a table that
comes in to 16,000 cells, 2000 rows and 63 columns. 16,000 cells are where a
letter takes about a frame. Word has no more than 63 columns. Pasted HTML whose
grid would have over a million slots, nine in ten of them empty, comes in as
paragraphs.

Nothing is dropped. `pasteIR` turns the rest into further tables, down first and
then across, and it serves the clipboard as well as the files that are opened.
It ends a table a little earlier where that keeps a merged cell whole.

A paste into the cells of a table cannot go on in another table. It fills what
fits, and a `tpw-cells-left-out` event with the number of `rows` and `cols` left
out lets the page say so. The table toolbar shows it as a message.

Tabs and line breaks pasted outside a table stay text, however many there are.

## Images

Pasted or dropped image files become image paragraphs holding a data URL,
so every peer gets the bytes through the collab channel. Files over 5 MB
(`MAX_IMAGE_BYTES`) or of another type are refused, and the view fires a
`tpw-paste-rejected` event with the files and the cap for the page to show.
The transport splits a large batch over several frames, but one paste is one
step, and a step past the collab server's 16 MB frame limit is not handled
yet.
