// A comment's anchor is of use in this document only, so the clipboard
// leaves it out. What was cut here and pasted back takes its comments along,
// as in Word and Google Docs: the view remembers the last cut and knows it
// again by its HTML.
import { commentIds, scanAnchors, COMMENT_KEY } from './comments-core.js';

// Windows hands lines back with its own ends.
const plain = (html) => html.replace(/\r/g, '');

const hasComment = (blocks) => blocks.some((b) => (b.table
  ? b.table.rows.some((row) => row.some((cell) => hasComment(cell.blocks)))
  : b.image?.[COMMENT_KEY] || b.inlines?.some((run) => run.attrs?.[COMMENT_KEY])));

// `blocks` with `fn` of what the runs and the pictures in them carry.
const mapOwn = (blocks, fn) => blocks.map((b) => {
  if (b.table) return { ...b, table: { ...b.table, rows: b.table.rows.map((row) => row.map((cell) => ({ ...cell, blocks: mapOwn(cell.blocks, fn) }))) } };
  if (b.image) return { ...b, image: fn(b.image) };
  return b.inlines ? { ...b, inlines: b.inlines.map((run) => (run.attrs ? { ...run, attrs: fn(run.attrs) } : run)) } : b;
});

export class CutComments {
  constructor() {
    this.last = null;
  }

  // `ir` is what is about to go, with its comments, and `html` how the
  // clipboard has it.
  remember(ir, html) {
    this.last = hasComment(ir) ? { ir, html: plain(html) } : null;
  }

  forget() {
    this.last = null;
  }

  // The last cut as IR when `html` is it, or null. A comment that has a place
  // in the document, because the cut was undone, pasted before or took only
  // part of its text, stays there, unless the paste goes over that place,
  // which [from, to) is.
  read(html, editor, from, to) {
    // A browser can put more around what it was given.
    if (!this.last || !html || !plain(html).includes(this.last.html)) return null;
    const anchors = scanAnchors(editor);
    const placed = (id) => anchors.has(id) && !(from <= anchors.get(id).from && anchors.get(id).to <= to);
    return mapOwn(this.last.ir, (own) => {
      if (!own[COMMENT_KEY]) return own;
      const { [COMMENT_KEY]: value, ...rest } = own;
      const ids = commentIds(value).filter((id) => !placed(id));
      return ids.length ? { ...rest, [COMMENT_KEY]: ids.join(' ') } : rest;
    });
  }
}
