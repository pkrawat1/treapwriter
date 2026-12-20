// Editing commands for the DOM view, written against the core API and a
// ModelIndex only, so node tests run them on both backends. Each returns the
// selection to show afterwards ({anchor, head}) or null when it changed
// nothing. Behaviour follows what Word, Google Docs, ProseMirror and
// CKEditor 5 agree on; where they differ the comment says which one won.
import { withUndoGroup } from '../undo-group.js';
import {
  SOFT_BREAK, PARAGRAPH, QUOTE, CODE, isHeading, isListKind, blockModelOf,
} from './model.js';
import { findFreshTable, emptyCellInsertPos } from '../plugins/table-ops.js';
import { MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE } from '../canvas/layout.js';
import { MARK_STRIKE, MARK_SUB, MARK_SUP, indentOf } from './format.js';

const ALL_MARK_BITS = [MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE, MARK_STRIKE, MARK_SUB, MARK_SUP];
const graphemes = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

const caretAt = (pos) => ({ anchor: pos, head: pos });
const endOf = (row) => row.start + row.len;

export function prevGrapheme(text, off) {
  if (off <= 0) return 0;
  if (!graphemes) return off - 1;
  let last = 0;
  for (const { index } of graphemes.segment(text)) {
    if (index >= off) break;
    last = index;
  }
  return last;
}

export function nextGrapheme(text, off) {
  if (off >= text.length) return text.length;
  if (!graphemes) return off + 1;
  for (const { index, segment } of graphemes.segment(text)) {
    if (index + segment.length > off) return index + segment.length;
  }
  return text.length;
}

// Replace [from, to) and report where the caret lands: the core may grow a
// '\n' into two sentinels, so the inserted width comes from the length.
function replace(ctx, from, to, text, marks = -1, attrs = undefined) {
  const before = ctx.editor.len();
  if (attrs) ctx.editor.applyEdit(from, to, text, ctx.author, ctx.now(), marks, attrs);
  else ctx.editor.applyEdit(from, to, text, ctx.author, ctx.now(), marks);
  return from + (ctx.editor.len() - before) + (to - from);
}

// True when [from, to) holds block sentinels (or the mock's newlines): the
// core never merges such an edit into a typing run.
function crossesBlocks(ctx, from, to) {
  return to > from && ctx.editor.textContent(from, to).length !== to - from;
}

// A selection edge inside an atom's text moves to the atom's edge, so an
// image or formula is deleted whole or not at all.
function expandAtoms(index, from, to) {
  const a = index.leafAt(from);
  if (a?.atom && from > a.start && from < endOf(a)) from = a.start;
  const b = to === from ? a : index.leafAt(to);
  if (b?.atom && to > b.start && to < endOf(b)) to = endOf(b);
  return [from, to];
}

// The range that removes a whole top-level leaf, sentinels or newline
// included, leaving its neighbours' kinds alone.
function blockRange(index, row) {
  if (index.model === 'newline') {
    return row.start > 0 ? [row.start - 1, endOf(row)] : [row.start, endOf(row) + 1];
  }
  return [row.start - 1, endOf(row) + 1];
}

// `attrs`, when given, are the exact valued marks for the new text (a colour
// picked at a caret); otherwise the core inherits them as typing would.
export function insertText(ctx, from, to, text, marks = -1, attrs = undefined) {
  const { index } = ctx;
  if (from > to) [from, to] = [to, from];
  [from, to] = expandAtoms(index, from, to);
  if (from === to) {
    const leaf = index.leafAt(from);
    // Text typed beside an atom would stop it matching its pattern, so it
    // goes into a fresh paragraph on that side instead.
    if (leaf?.atom) {
      if (from >= endOf(leaf)) return caretAt(replace(ctx, endOf(leaf), endOf(leaf), `\n${text}`, marks));
      replace(ctx, leaf.start, leaf.start, `${text}\n`, marks);
      return caretAt(leaf.start + text.length);
    }
  }
  // `shape` tells the view's undo history this was one plain core edit
  // the core may fold into the previous typing entry.
  const structural = text.includes('\n') || crossesBlocks(ctx, from, to);
  const head = replace(ctx, from, to, text, marks, attrs);
  return { anchor: head, head, shape: { from, to, insLen: head - from, structural } };
}

export function deleteRange(ctx, from, to) {
  if (from > to) [from, to] = [to, from];
  [from, to] = expandAtoms(ctx.index, from, to);
  if (from === to) return null;
  const structural = crossesBlocks(ctx, from, to);
  replace(ctx, from, to, '');
  return { anchor: from, head: from, shape: { from, to, insLen: 0, structural } };
}

// Backspace with a collapsed caret. `hint` is the browser's own target
// range in model positions, when it gave one, which already knows grapheme
// clusters, words and visual lines.
export function deleteBackward(ctx, pos, hint = null) {
  const { index, editor } = ctx;
  const leaf = index.leafAt(pos);
  if (!leaf) return null;
  pos = Math.min(Math.max(pos, leaf.start), endOf(leaf));
  if (pos > leaf.start) {
    if (leaf.atom) return deleteRange(ctx, leaf.start, endOf(leaf));
    let a = hint && hint[1] === pos && hint[0] >= leaf.start && hint[0] < pos ? hint[0] : -1;
    if (a < 0) a = leaf.start + prevGrapheme(leaf.text, pos - leaf.start);
    return deleteRange(ctx, a, pos);
  }
  const prev = index.prevLeaf(leaf);
  const cell = index.cellOf(leaf);
  const sameContainer = prev && index.cellOf(prev) === cell;
  // Lists lift out first (Docs, CKEditor, ProseMirror), a nested item one
  // level at a time; quote and code lines join a line of their own kind
  // and lift out otherwise.
  if (isListKind(leaf.kind) && indentOf(leaf.attrs)) {
    outdentLeaf(ctx, leaf);
    return caretAt(pos);
  }
  if (isListKind(leaf.kind) || ((leaf.kind === QUOTE || leaf.kind === CODE) && !(sameContainer && prev.kind === leaf.kind))) {
    editor.setBlockKind(leaf.start, leaf.start, PARAGRAPH, ctx.author, ctx.now());
    return caretAt(pos);
  }
  if (!prev) return null;
  if (!sameContainer) {
    // Never merge across a table edge. An empty paragraph after a table
    // goes away; anything else stays put, as in Docs.
    if (cell === -1 && leaf.len === 0 && index.nextLeaf(leaf)) {
      const [a, b] = blockRange(index, leaf);
      replace(ctx, a, b, '');
      return caretAt(endOf(prev));
    }
    return cell === -1 ? caretAt(endOf(prev)) : null;
  }
  if (prev.atom) {
    if (leaf.len === 0) {
      const [a, b] = blockRange(index, leaf);
      replace(ctx, a, b, '');
      return caretAt(endOf(prev));
    }
    // Select the atom first, so a second Backspace deletes something the
    // user can see is selected (ProseMirror's node selection).
    return { anchor: endOf(prev), head: prev.start, selectOnly: true };
  }
  replace(ctx, endOf(prev), leaf.start, '');
  return caretAt(endOf(prev));
}

export function deleteForward(ctx, pos, hint = null) {
  const { index } = ctx;
  const leaf = index.leafAt(pos);
  if (!leaf) return null;
  pos = Math.min(Math.max(pos, leaf.start), endOf(leaf));
  if (pos < endOf(leaf)) {
    if (leaf.atom) return deleteRange(ctx, leaf.start, endOf(leaf));
    let b = hint && hint[0] === pos && hint[1] <= endOf(leaf) && hint[1] > pos ? hint[1] : -1;
    if (b < 0) b = leaf.start + nextGrapheme(leaf.text, pos - leaf.start);
    return deleteRange(ctx, pos, b);
  }
  const next = index.nextLeaf(leaf);
  if (!next) return null;
  const cell = index.cellOf(leaf);
  const sameContainer = index.cellOf(next) === cell;
  if (!sameContainer || next.atom) {
    if (cell === -1 && leaf.len === 0) {
      const [a, b] = blockRange(index, leaf);
      replace(ctx, a, b, '');
      return caretAt(next.start - (b - a));
    }
    if (next.atom && sameContainer) return { anchor: next.start, head: endOf(next), selectOnly: true };
    return null;
  }
  replace(ctx, endOf(leaf), next.start, '');
  return caretAt(endOf(leaf));
}

// Enter. The new block keeps the caret block's kind, except that a heading
// split at its end continues as a paragraph and an empty list, quote or
// code line turns into a paragraph instead of splitting (all four editors).
export function splitBlock(ctx, from, to) {
  const { editor, index } = ctx;
  return withUndoGroup(editor, () => {
    if (from > to) [from, to] = [to, from];
    let pos = from;
    if (from !== to) pos = deleteRange(ctx, from, to)?.head ?? from;
    const leaf = index.leafAt(pos);
    if (!leaf) return null;
    // The mock models a table as one line per cell, so a second paragraph
    // in a cell would break it; a soft break keeps the caret in the cell.
    if (index.model === 'newline' && index.cellOf(leaf) !== -1) return insertText(ctx, pos, pos, SOFT_BREAK);
    if (leaf.atom) {
      if (pos >= endOf(leaf)) return caretAt(replace(ctx, endOf(leaf), endOf(leaf), '\n'));
      return caretAt(replace(ctx, leaf.start, leaf.start, '\n'));
    }
    if (leaf.len === 0 && isListKind(leaf.kind) && indentOf(leaf.attrs)) {
      outdentLeaf(ctx, leaf);
      return caretAt(pos);
    }
    if (leaf.len === 0 && (isListKind(leaf.kind) || leaf.kind === QUOTE || leaf.kind === CODE)) {
      editor.setBlockKind(leaf.start, leaf.start, PARAGRAPH, ctx.author, ctx.now());
      return caretAt(pos);
    }
    const atEnd = pos === endOf(leaf);
    const newStart = replace(ctx, pos, pos, '\n');
    const desired = isHeading(leaf.kind) && atEnd ? PARAGRAPH : leaf.kind;
    if (editor.blockKind(editor.blockAt(newStart)) !== desired) {
      editor.setBlockKind(newStart, newStart, desired, ctx.author, ctx.now());
    }
    return caretAt(newStart);
  });
}

// One indent level up; level 0 drops the attribute rather than storing "0".
function outdentLeaf(ctx, leaf) {
  const next = indentOf(leaf.attrs) - 1;
  ctx.editor.setBlockAttr(leaf.start, leaf.start, 'indent', next > 0 ? String(next) : null, ctx.author, ctx.now());
}

export function softBreak(ctx, from, to) {
  const leaf = ctx.index.leafAt(Math.min(from, to));
  if (leaf?.atom) return splitBlock(ctx, from, to);
  return insertText(ctx, from, to, SOFT_BREAK);
}

// Every leaf the range touches gets `kind`; containers keep theirs, since
// the core's range form would retag a table's own blocks too. Atoms stay
// paragraphs, or they would stop being atoms.
export function setKind(ctx, from, to, kind) {
  const leaves = ctx.index.leavesIn(Math.min(from, to), Math.max(from, to)).filter((r) => !r.atom && r.kind !== kind);
  if (!leaves.length) return null;
  withUndoGroup(ctx.editor, () => {
    for (const r of leaves) ctx.editor.setBlockKind(r.start, r.start, kind, ctx.author, ctx.now());
  });
  return { anchor: from, head: to };
}

export function marksAllOn(index, from, to, bit) {
  if (from >= to) return false;
  let any = false;
  for (const r of index.leavesIn(from, to)) {
    let off = r.start;
    for (const [len, , marks] of r.spans) {
      const a = Math.max(off, from);
      const b = Math.min(off + len, to, endOf(r));
      off += len;
      if (b <= a) continue;
      any = true;
      if ((marks & bit) === 0) return false;
    }
  }
  return any;
}

// The marks every character in [from, to) carries. One pass over the
// range's leaves, since a select-all can span the whole document.
export function activeMarksIn(index, from, to) {
  if (from >= to) return 0;
  let mask = ALL_MARK_BITS.reduce((m, b) => m | b, 0);
  let any = false;
  for (const r of index.leavesIn(from, to)) {
    let off = r.start;
    for (const [len, , marks] of r.spans) {
      const a = Math.max(off, from);
      const b = Math.min(off + len, to, endOf(r));
      off += len;
      if (b <= a) continue;
      any = true;
      mask &= marks;
      if (!mask) return 0;
    }
  }
  return any ? mask : 0;
}

export function toggleMarkRange(ctx, from, to, bit) {
  if (from > to) [from, to] = [to, from];
  if (from === to) return null;
  const on = !marksAllOn(ctx.index, from, to, bit);
  ctx.editor.toggleMark(from, to, bit, on, ctx.author, ctx.now());
  return { anchor: from, head: to };
}

// A table goes in as a sibling after the caret's top-level block, never
// nested inside it (the core nests a table inserted mid-paragraph), with an
// empty paragraph after it so there is always somewhere to type below.
export function insertTableAt(ctx, pos, rows, cols) {
  const { editor, index } = ctx;
  return withUndoGroup(editor, () => {
    let leaf = index.leafAt(pos);
    // Inside a table: go after that table's last leaf.
    while (leaf && leaf.depth > 0) {
      const next = index.nextLeaf(leaf);
      if (!next) break;
      leaf = next;
    }
    let empty = leaf;
    if (!(leaf.depth === 0 && leaf.len === 0 && leaf.kind === PARAGRAPH && !leaf.atom)) {
      const s = replace(ctx, endOf(leaf), endOf(leaf), '\n', 0);
      if (editor.blockKind(editor.blockAt(s)) !== PARAGRAPH) editor.setBlockKind(s, s, PARAGRAPH, ctx.author, ctx.now());
      empty = index.leafAt(s);
    }
    let at;
    if (index.model === 'newline') {
      // The mock turns the line holding `at` into the first cell, so give
      // it a line of its own and keep `empty` below the table.
      replace(ctx, empty.start, empty.start, '\n', 0);
      at = empty.start;
    } else {
      at = empty.start - 1;
    }
    editor.insertTable(at, rows, cols, ctx.author, ctx.now());
    const { tableIdx, model } = findFreshTable(editor, at, rows, cols, 'insertTableAt');
    return caretAt(emptyCellInsertPos(editor, tableIdx + model.grid[0][0].entryIdx));
  });
}

// Paste of clipboard IR blocks: one edit for the text, then kinds and marks
// on top, all one undo step. clipboard.js's applyIR assumes a one-unit
// block separator, which is the mock's; the core's is two, so this walks
// with the separator width the edit actually produced.
export function pasteBlocks(ctx, from, to, blocks) {
  const { editor, index } = ctx;
  if (from > to) [from, to] = [to, from];
  if (!blocks.length) return null;
  return withUndoGroup(editor, () => {
    [from, to] = expandAtoms(index, from, to);
    const host = index.leafAt(from);
    // A mock table cell holds one line, so a multi-block paste flattens.
    if (index.model === 'newline' && host && index.cellOf(host) !== -1 && blocks.length > 1) {
      const text = blocks.map((b) => b.inlines.map((i) => i.text).join('')).join(SOFT_BREAK);
      return insertText(ctx, from, to, text);
    }
    const texts = blocks.map((b) => b.inlines.map((i) => i.text).join(''));
    const joined = texts.join('\n');
    // The first block lands in the host block. Its kind replaces the host's
    // only when it starts the host and is more than plain text, and either
    // the host is empty or more blocks follow; a pasted fragment is inline.
    const hostEmpty = host && from === host.start && to >= host.start + host.len;
    const atHostStart = host && from === host.start && (hostEmpty || blocks.length > 1);
    const before = editor.len();
    editor.applyEdit(from, to, joined, ctx.author, ctx.now(), 0);
    const inserted = editor.len() - before + (to - from);
    const textLen = texts.reduce((n, t) => n + t.length, 0);
    const sep = blocks.length > 1 ? (inserted - textLen) / (blocks.length - 1) : 0;
    let pos = from;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if ((i > 0 || (atHostStart && b.kind !== PARAGRAPH)) && b.kind !== undefined) {
        const cur = editor.blockKind(editor.blockAt(pos));
        if (cur !== b.kind && cur <= 10) editor.setBlockKind(pos, pos, b.kind, ctx.author, ctx.now());
      }
      for (const inline of b.inlines) {
        const end = pos + inline.text.length;
        const m = inline.marks | 0;
        if (m && end > pos) {
          for (const bit of ALL_MARK_BITS) if (m & bit) editor.toggleMark(pos, end, bit, true, ctx.author, ctx.now());
        }
        pos = end;
      }
      if (i < blocks.length - 1) pos += sep;
    }
    return caretAt(pos);
  });
}

// Clipboard IR for [from, to): one block per leaf, containers skipped, so a
// table copies as its cells' paragraphs.
export function rangeToIR(index, from, to) {
  if (from > to) [from, to] = [to, from];
  if (from === to) return [];
  const out = [];
  for (const r of index.leavesIn(from, to)) {
    const a = Math.max(from, r.start) - r.start;
    const b = Math.min(to, endOf(r)) - r.start;
    if (b < a) continue;
    // A selection ending exactly at a block's start does not include it.
    if (out.length && to === r.start && r.len > 0) continue;
    const inlines = [];
    let off = 0;
    for (const [len, , marks] of r.spans) {
      const s = Math.max(off, a);
      const e = Math.min(off + len, b, r.len);
      off += len;
      if (e <= s) continue;
      const text = r.text.slice(s, e);
      const last = inlines[inlines.length - 1];
      if (last && last.marks === (marks | 0)) last.text += text;
      else inlines.push({ text, marks: marks | 0 });
    }
    out.push({ kind: r.kind, inlines });
  }
  // Part of one block copies as plain inline text: no list marker in the
  // plain text, and pasting it never changes the target block's kind.
  if (out.length === 1) {
    const r = index.leafAt(from);
    if (r && (from > r.start || to < endOf(r))) out[0].kind = PARAGRAPH;
  }
  return out;
}

export { blockModelOf };
