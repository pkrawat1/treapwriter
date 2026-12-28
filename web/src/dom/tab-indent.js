// Tab and Shift+Tab over a selection that spans several blocks. Replacing
// such a selection with one tab character, which is what a caret gets,
// would delete the text, so here Tab is a block command as in Word, Docs
// and every code editor: paragraphs, headings, quotes and list items move
// one indent level, and code lines gain or lose one leading tab each. Like
// commands.js it takes a ctx and model positions only.
import { withUndoGroup } from '../undo-group.js';
import { CODE, SOFT_BREAK } from './model.js';
import { insertText, deleteRange } from './commands.js';
import { changeIndent } from './format-commands.js';
import { oneSuggestion } from './suggest.js';

const endOf = (row) => row.start + row.len;

// True when the two ends of the range sit in different leaf blocks.
export function spansBlocks(index, from, to) {
  if (from === to) return false;
  const a = index.leafAt(from);
  const b = index.leafAt(to);
  return Boolean(a && b && a.idx !== b.idx);
}

// Starts of the lines of code leaf `row` that [from, to) selects, each with
// the line's text. A soft break starts a new line inside the leaf. A line
// the range only reaches the start of is not selected, as for whole blocks
// below. What is suggested for deletion at the start of a line is no longer
// part of it, so a second Shift+Tab takes the next tab.
function selectedLineStarts(row, from, to) {
  const struck = [];
  let end = 0;
  for (const [len, , , attrs] of row.spans) {
    if (attrs?.del) struck.push([end, end + len]);
    end += len;
  }
  const out = [];
  let ls = 0;
  for (;;) {
    const br = row.text.indexOf(SOFT_BREAK, ls);
    const le = br < 0 ? row.len : br;
    if (row.start + le >= from && row.start + ls < to) {
      let at = ls;
      for (const [a, b] of struck) if (a <= at && b > at) at = Math.min(b, le);
      out.push([row.start + at, row.text.slice(at, le)]);
    }
    if (br < 0) return out;
    ls = br + 1;
  }
}

// Tab (delta 1) or Shift+Tab (delta -1) over the blocks between `anchor`
// and `head`, as one undo step. Returns the selection moved with the text,
// or null when nothing changed.
export function tabIndent(ctx, anchor, head, delta) {
  const from = Math.min(anchor, head);
  const to = Math.max(anchor, head);
  const leaves = ctx.index.blocksIn(from, to);
  const runs = [];
  const tabs = [];
  let run = null;
  for (const r of leaves) {
    if (r.kind !== CODE) {
      if (run) run[1] = endOf(r);
      else runs.push((run = [r.start, endOf(r)]));
      continue;
    }
    run = null;
    for (const [at, line] of selectedLineStarts(r, from, to)) {
      // An empty line stays empty rather than collect trailing whitespace.
      if (delta > 0 ? line.length > 0 : line.startsWith('\t')) tabs.push(at);
    }
  }
  let changed = tabs.length > 0;
  const { editor } = ctx;
  const grew = [];
  const one = oneSuggestion(ctx);
  withUndoGroup(ctx.editor, () => {
    // Indent levels first: they move no text, so every position above
    // still holds. Then the tabs from the last line up, for the same reason.
    for (const [a, b] of runs) changed = changeIndent({ ...ctx, whole: true }, a, b, delta) || changed;
    for (let i = tabs.length - 1; i >= 0; i--) {
      const len = editor.len();
      if (delta > 0) insertText(one, tabs[i], tabs[i], '\t');
      else deleteRange(one, tabs[i], tabs[i] + 1);
      grew[i] = editor.len() - len;
    }
  });
  if (!changed) return null;
  // A selection end at a line's start stays there, so the selection still
  // covers the whole line after an indent.
  const moved = (pos) => tabs.reduce((p, at, i) => (at < pos ? p + grew[i] : p), pos);
  return { anchor: moved(anchor), head: moved(head) };
}
