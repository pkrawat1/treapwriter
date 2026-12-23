// A comment's anchor is of use in this document only, so the clipboard
// leaves it out. What was cut here and pasted back takes its comments along,
// as in Word and Google Docs: the view remembers the last cut and knows it
// again by its HTML.
import { commentIds, scanAnchors, COMMENT_KEY } from './comments-core.js';

// Windows hands lines back with its own ends.
const plain = (html) => html.replace(/\r/g, '');

const hasComment = (blocks) => blocks.some((b) => (b.table
  ? b.table.rows.some((row) => row.some((cell) => hasComment(cell.blocks)))
  : b.inlines?.some((run) => run.attrs?.[COMMENT_KEY])));

const mapRuns = (blocks, fn) => blocks.map((b) => {
  if (b.table) return { ...b, table: { ...b.table, rows: b.table.rows.map((row) => row.map((cell) => ({ ...cell, blocks: mapRuns(cell.blocks, fn) }))) } };
  return b.inlines ? { ...b, inlines: b.inlines.map(fn) } : b;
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
    return mapRuns(this.last.ir, (run) => {
      if (!run.attrs?.[COMMENT_KEY]) return run;
      const { [COMMENT_KEY]: value, ...attrs } = run.attrs;
      const ids = commentIds(value).filter((id) => !placed(id));
      if (ids.length) attrs[COMMENT_KEY] = ids.join(' ');
      return { ...run, attrs };
    });
  }
}
