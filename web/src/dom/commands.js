// Editing commands for the DOM view, written against the core API and a
// ModelIndex only, so node tests run them on both backends. Each returns the
// selection to show afterwards ({anchor, head}) or null when it changed
// nothing. Behaviour follows what Word, Google Docs, ProseMirror and
// CKEditor 5 agree on; where they differ the comment says which one won.
import { withUndoGroup } from '../undo-group.js';
import {
  SOFT_BREAK, PARAGRAPH, QUOTE, CODE, CELL, TASK, isHeading, isListKind, blockModelOf, ORDERED, TABLE, noteOf,
} from './model.js';
import { keepNumbering } from './list-numbers.js';
import { findFreshTable, emptyCellInsertPos } from '../plugins/table-ops.js';
import { MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE } from '../canvas/layout.js';
import { MARK_STRIKE, MARK_SUB, MARK_SUP, MAX_INDENT, indentOf, attrsKey, uniformAttr } from './format.js';
import {
  suggestInsertText, suggestMakeWay, suggestDeleteRange, suggestDeleteBackward, suggestDeleteForward, suggestSplitBlock, suggestSoftBreak,
  suggestPasteBlocks, suggestInsertTable, suggestParagraphBeside, blockSuggestions, joinedSugs, setBlockSugs, mint,
} from './suggest.js';
import { carryRecords, formatting, setBlockFormat, setMark, withoutStale } from './format-changes.js';
import { markWas } from '../format-attrs.js';
import { addAnchors, anchorKey, anchorsOf } from '../anchors.js';
import { NOTE_KEY, refsIn } from '../notes.js';

const ALL_MARK_BITS = [MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE, MARK_STRIKE, MARK_SUB, MARK_SUP];
const graphemes = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

// U+20E3 is the box of a keycap, as in 1 in a box.
const EMOJI = /\p{Extended_Pictographic}|\u20e3/u;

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

// Where Backspace at `pos` deletes from. The browser's range for one press can
// be part of a character: a vowel sign or an accent goes before its letter,
// as people who write with them expect. Firefox also takes an emoji made of
// several apart, which leaves another emoji behind, so those go whole.
export function backspaceFrom(leaf, pos, hint) {
  const whole = leaf.start + prevGrapheme(leaf.text, pos - leaf.start);
  if (!hint || hint[1] !== pos || hint[0] >= pos) return whole;
  const from = Math.max(hint[0], leaf.start);
  return from > whole && EMOJI.test(leaf.text.slice(whole - leaf.start, pos - leaf.start)) ? whole : from;
}

export function nextGrapheme(text, off) {
  if (off >= text.length) return text.length;
  if (!graphemes) return off + 1;
  for (const { index, segment } of graphemes.segment(text)) {
    if (index + segment.length > off) return index + segment.length;
  }
  return text.length;
}

// Offsets in `text` a caret can stop at, both ends included.
export function graphemeStops(text) {
  if (!graphemes) return Array.from({ length: text.length + 1 }, (_, i) => i);
  return [0, ...Array.from(graphemes.segment(text), ({ index, segment }) => index + segment.length)];
}

// Replace [from, to) and report where the caret lands: the core may grow a
// '\n' into two sentinels, so the inserted width comes from the length. Only
// right for a range the core deletes whole; planDelete splits up the others.
function replace(ctx, from, to, text, marks = -1, attrs = undefined) {
  const before = ctx.editor.len();
  if (text && (marks !== -1 || attrs)) attrs = settled(ctx.editor, from, marks, attrs);
  if (attrs) ctx.editor.applyEdit(from, to, text, ctx.author, ctx.now(), marks, attrs);
  else ctx.editor.applyEdit(from, to, text, ctx.author, ctx.now(), marks);
  return from + (ctx.editor.len() - before) + (to - from);
}

// The first letter typed over a selection may take an undo group. The letters
// after it belong to the same undo step, or undo would leave the first one.
function typingGoesOn(ctx, end, text) {
  if (!text.includes('\n')) ctx.editor.startTypingRun?.(end - text.length, end, ctx.author, ctx.now());
}

const typedAt = (end, text) => (text.includes('\n') ? undefined : [end - text.length, end]);

// The valued marks for text that goes in at `pos` with a format of its own:
// what a suggestion changed about the text around it is not about that.
function settled(editor, pos, marks, attrs) {
  const given = attrs ?? editor.markAttrsAt(pos);
  if (!Object.keys(given).some(markWas)) return attrs;
  return withoutStale(marks === -1 ? editor.marksAt(pos) : marks, given);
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

// The edit that removes leaf `a` and everything up to its sibling `b`, which
// keeps its kind and attributes.
function dropUpTo(index, a, b) {
  if (index.model !== 'newline' || a.start > 0) return { from: a.start - 1, to: b.start - 1 };
  // The mock's first line has no newline to carry its kind, so deleting it
  // leaves `a`'s style on what was `b`.
  return { from: 0, to: b.start, restyle: { was: a, as: b } };
}

function applyEdits(ctx, edits) {
  const { editor, author } = ctx;
  for (let i = edits.length - 1; i >= 0; i--) {
    const { from, to, restyle, left } = edits[i];
    replace(ctx, from, to, '');
    if (restyle) {
      const { was, as } = restyle;
      if (was.kind !== as.kind) editor.setBlockKind(from, from, as.kind, author, ctx.now());
      for (const key of new Set([...Object.keys(was.attrs), ...Object.keys(as.attrs)])) {
        editor.setBlockAttr(from, from, key, as.attrs[key] ?? null, author, ctx.now());
      }
    }
    if (left?.sugs) setBlockSugs(ctx, left.at, left.sugs);
    if (left?.names) addAnchors(ctx, left.at, left.names);
  }
}

// `edit`, which deletes [from, to) between leaf `a` and leaf `b`, with what
// is still suggested about the block that is left: a suggestion about a
// break or an image that goes must not end up on another. What is left of `b`
// keeps the names that links know it by.
function settling(edit, a, b, from = edit.from, to = edit.to) {
  const names = a.idx !== b.idx && to < endOf(b) && anchorsOf(b.attrs).length ? b.attrs : null;
  if (!blockSuggestions(a.attrs).length && !blockSuggestions(b.attrs).length) return names ? { ...edit, left: { at: a.start, names } } : edit;
  const rest = (row, len) => ({ len, attrs: row.atom && !len ? { ...row.attrs, ins: null, del: null } : row.attrs });
  const upper = rest(a, from - a.start);
  const sugs = a.idx === b.idx ? upper.attrs : joinedSugs(upper, rest(b, endOf(b) - to));
  return { ...edit, left: { at: a.start, sugs, names } };
}

// Deletes the break between two leaves.
function joinLeaves(ctx, upper, lower) {
  const edit = settling({ from: endOf(upper), to: lower.start }, upper, lower);
  if (edit.left) withUndoGroup(ctx.editor, () => applyEdits(ctx, [edit]));
  else replace(ctx, edit.from, edit.to, '');
}

const SCAN = 64;

// The first top-level leaf in entries [lo, hi), or with `last` the last one.
function topLeaf(index, lo, hi, last = false) {
  while (lo < hi) {
    const from = last ? Math.max(lo, hi - SCAN) : lo;
    const to = last ? hi : Math.min(hi, lo + SCAN);
    const leaves = index.rowsBetween(from, to).filter((r) => r.leaf && r.depth === 0);
    if (leaves.length) return leaves[last ? leaves.length - 1 : 0];
    if (last) hi = from;
    else lo = to;
  }
  return null;
}

// [first leaf, last leaf] of each cell with leaves in entries [lo, hi). A
// cell's text either side of a table nested in it counts as two runs.
function cellRuns(index, lo, hi) {
  const runs = [];
  const open = [];
  let runCell;
  for (const r of index.rowsBetween(lo, hi)) {
    while (open.length && open[open.length - 1].depth >= r.depth) open.pop();
    if (!r.leaf) {
      if (r.kind === CELL) open.push(r);
      continue;
    }
    // Loose text outside every cell is a run of its own.
    const cell = open.length ? open[open.length - 1].idx : r.loose ? NaN : -1;
    if (runs.length && cell === runCell) runs[runs.length - 1][1] = r;
    else runs.push([r, r]);
    runCell = cell;
  }
  return runs;
}

// Whether leaf `b` keeps its kind and attributes when [from, to) between it
// and leaf `a` goes, and not `a`: when nothing of `a` is left
// (ProseMirror's joinMaybeClear, and Word's paragraph marks). An image has
// no kind of its own to leave.
function keepsLower(a, b, from, to) {
  return from === a.start && (to === b.start || a.atom || (a.len === 0 && to < endOf(b)));
}

// Deleting from leaf `a` to leaf `b` of one container. `typing` says text
// goes in at the caret afterwards.
function planBlocks(index, a, b, from, to, typing) {
  if (a.idx === b.idx) return { edits: [a.atom ? settling({ from, to }, a, b) : { from, to }], caret: from };
  // Whole blocks between the two, without the boundaries of either.
  const gap = index.model === 'newline'
    ? { from: endOf(a), to: b.start - 1 }
    : { from: endOf(a) + 1, to: b.start - 1 };
  // Joining a block with an atom turns the atom back into its source text,
  // so the atom's own boundary stays and only the other side's text goes.
  if (a.atom && from === endOf(a)) {
    const caret = b.atom && to === b.start ? from : b.start - (gap.to - gap.from);
    return { edits: [gap, { from: b.start, to }], caret };
  }
  if (b.atom && to === b.start && (typing || from !== a.start)) {
    return { edits: [{ from, to: endOf(a) }, gap], caret: from };
  }
  if (keepsLower(a, b, from, to)) {
    return { edits: [settling(dropUpTo(index, a, b), a, b, from, to), { from: b.start, to }], caret: from };
  }
  return { edits: [settling({ from, to }, a, b)], caret: from };
}

// A range with its ends in different containers empties the cells it
// reaches and keeps the table around them, and deletes what lies outside as
// usual (Word, Docs).
function planCells(index, a, b, from, to, typing) {
  const plans = [];
  const blocks = (first, last) => plans.push(
    planBlocks(index, first, last, Math.max(from, first.start), Math.min(to, endOf(last)), typing),
  );
  const cells = (lo, hi) => cellRuns(index, lo, hi).forEach(([first, last]) => blocks(first, last));
  const above = a.depth > 0 ? index.topBlockSpan(a.idx) : null;
  const below = b.depth > 0 ? index.topBlockSpan(b.idx) : null;
  if (above && below && above[0] === below[0]) {
    cells(a.idx, b.idx + 1);
  } else {
    const lo = above ? above[1] : a.idx;
    const hi = below ? below[0] : b.idx + 1;
    if (above) cells(a.idx, lo);
    const first = above ? topLeaf(index, lo, hi) : a;
    const last = below ? topLeaf(index, lo, hi, true) : b;
    if (first && last) {
      cells(lo, first.idx);
      blocks(first, last);
      cells(last.idx + 1, hi);
    } else {
      cells(lo, hi);
    }
    if (below) cells(hi, b.idx + 1);
  }
  return { edits: plans.flatMap((p) => p.edits), caret: plans[0].caret };
}

// Where the text and each note in [from, to) begin and end, as the parts of the
// range, when its ends are not in the same one.
export function partsByNote(index, a, b, from, to) {
  const parts = [];
  let note;
  for (const r of index.rowsBetween(a.depth ? index.topBlockSpan(a.idx)[0] : a.idx, b.idx + 1)) {
    if (r.loose || (r.depth === 0 && !r.leaf && r.kind !== TABLE)) continue;
    if (r.depth === 0 && (!parts.length || noteOf(r) !== note)) {
      note = noteOf(r);
      parts.push([]);
    }
    if (r.leaf && r.idx >= a.idx) parts[parts.length - 1].push(r);
  }
  return parts.filter((p) => p.length).map((p) => {
    const [first, last] = [p[0], p[p.length - 1]];
    return { first, last, from: Math.max(from, first.start), to: Math.min(to, endOf(last)) };
  });
}

// The core edits that delete [from, to), in document order, and where the
// caret goes; null when the plain edit does it.
function planDelete(index, from, to, typing = false) {
  const a = index.leafAt(from);
  const b = index.leafAt(to);
  if (!a || !b || (a.idx === b.idx && !a.atom) || a.loose || b.loose) return null;
  const planOf = (x, y, s, e) => (index.cellOf(x) === index.cellOf(y) ? planBlocks : planCells)(index, x, y, s, e, typing);
  let plan;
  if (noteOf(a) === noteOf(b)) plan = planOf(a, b, from, to);
  else {
    const plans = partsByNote(index, a, b, from, to).map((p) => planOf(p.first, p.last, p.from, p.to));
    plan = { edits: plans.flatMap((p) => p.edits), caret: plans[0].caret };
  }
  const edits = plan.edits.filter((e) => e.to > e.from);
  const [only] = edits;
  if (edits.length === 1 && only.from === from && only.to === to && !only.restyle && !only.left) return null;
  return { edits, caret: plan.caret };
}

// Deletes [from, to) the way typing over it does. Returns where what
// replaces it goes in.
export function clearRange(ctx, from, to) {
  [from, to] = expandAtoms(ctx.index, from, to);
  const plan = planDelete(ctx.index, from, to, true);
  if (plan) applyEdits(ctx, plan.edits);
  else replace(ctx, from, to, '');
  return plan ? plan.caret : from;
}

// --- formatting of the next typed text

// A link, a comment, a suggested deletion or the reference of a note marks
// particular text; colours, fonts and marks carry on.
function lasting(attrs) {
  const { link, 'was-link': was, comment, del, [NOTE_KEY]: note, ...rest } = attrs ?? {};
  return rest;
}

function charFormat(leaf, off) {
  let end = 0;
  for (const [len, , marks, attrs] of leaf.spans) {
    end += len;
    if (off < end) return { marks: marks | 0, attrs: attrs ?? {} };
  }
  return { marks: 0, attrs: {} };
}

// The format of the text a caret continues. Read from the block rather than
// marksAt, which in the mock sees the previous line's '\n'.
function caretFormat(leaf, pos) {
  return leaf.len === 0 ? { marks: 0, attrs: {} } : charFormat(leaf, Math.max(0, pos - leaf.start - 1));
}

// The format of the first character of [from, to), for text typed over it.
// Null where the text should inherit as at a caret. The link stays when the
// whole range is inside one. A comment stays only strictly inside its text,
// as for text typed at a caret there, so replacing commented text whole
// never moves the comment to the new text.
export function replacedFormat(index, from, to) {
  let leaf = index.leafAt(from);
  if (leaf && !leaf.atom && leaf.len && from >= endOf(leaf)) return null;
  while (leaf && leaf.start < to && (leaf.len === 0 || endOf(leaf) <= from)) leaf = index.nextLeaf(leaf);
  if (!leaf || leaf.atom || leaf.start >= to) return null;
  const { text, spans } = leaf;
  const a = Math.max(from, leaf.start) - leaf.start;
  const b = to - leaf.start;
  const { marks, attrs: first } = charFormat(leaf, a);
  const attrs = lasting(first);
  if (first.link && b <= leaf.len && uniformAttr(text, spans, a, b, 'link')) attrs.link = first.link;
  if (first.comment && a > 0 && b < leaf.len && uniformAttr(text, spans, a - 1, b + 1, 'comment')) attrs.comment = first.comment;
  return { marks, attrs };
}

// What a command that takes away the text the next typing would have copied
// hands to it: what the user armed, else `base`. `ctx.armed` that a previous
// command handed over (not `explicit`) only counts with `handedOn`, for
// commands that stay in the same run of text.
function nextFormat(ctx, base, handedOn = false) {
  const armed = ctx.armed && (ctx.armed.explicit || handedOn) ? ctx.armed : null;
  const marks = armed?.marks ?? base?.marks ?? null;
  const attrs = armed?.attrs ?? base?.attrs ?? null;
  if (marks === null && !attrs) return undefined;
  return { marks, attrs: attrs && lasting(attrs), explicit: Boolean(armed?.explicit) };
}

// `format` as marks and attrs to arm at `pos`, or null when typing there
// inherits the same anyway. A link or comment around `pos` is kept, since
// armed attrs replace the inherited ones.
export function pendingFormat(editor, pos, format) {
  const marks = editor.marksAt(pos);
  const attrs = { ...editor.markAttrsAt(pos) };
  const want = { marks: format.marks ?? marks, attrs: format.attrs ? { ...format.attrs } : attrs };
  for (const key of ['link', 'comment']) if (!(key in want.attrs) && attrs[key]) want.attrs[key] = attrs[key];
  if (!format.explicit && want.marks === marks && attrsKey(want.attrs) === attrsKey(attrs)) return null;
  return want;
}

// --- typing and deleting

// `attrs`, when given, are the exact valued marks for the new text (a colour
// picked at a caret). Without them, or without `marks`, text typed over a
// range looks like the start of what it replaces, and at a caret the core
// inherits as typing would.
export function insertText(ctx, from, to, text, marks = -1, attrs = undefined) {
  if (ctx.suggest) return suggestInsertText(ctx, from, to, text, marks, attrs);
  const { index } = ctx;
  if (!text) return deleteRange(ctx, from, to);
  if (from > to) [from, to] = [to, from];
  [from, to] = expandAtoms(index, from, to);
  if (from === to) {
    const leaf = index.leafAt(from);
    // Text typed beside an atom would stop it matching its pattern, so it
    // goes into a fresh paragraph on that side instead.
    if (leaf?.atom) {
      if (from >= endOf(leaf)) return caretAt(replace(ctx, endOf(leaf), endOf(leaf), `\n${text}`, marks, attrs));
      replace(ctx, leaf.start, leaf.start, `${text}\n`, marks, attrs);
      return caretAt(leaf.start + text.length);
    }
  } else {
    const replaced = replacedFormat(index, from, to);
    if (replaced && marks === -1) marks = replaced.marks;
    if (replaced && attrs === undefined) attrs = replaced.attrs;
  }
  // The core drops a link at its end, so text typed over a whole link would
  // keep it on the first letter only unless the rest is handed it.
  const format = attrs?.link ? { marks: marks === -1 ? null : marks, attrs } : undefined;
  const plan = from < to ? planDelete(index, from, to, true) : null;
  if (plan) {
    const typed = withUndoGroup(ctx.editor, () => {
      applyEdits(ctx, plan.edits);
      return insertText(ctx, plan.caret, plan.caret, text, marks, attrs);
    });
    typingGoesOn(ctx, typed.head, text);
    return { ...caretAt(typed.head), format, typed: typedAt(typed.head, text) };
  }
  const head = replace(ctx, from, to, text, marks, attrs);
  return { ...caretAt(head), format, typed: from < to ? typedAt(head, text) : undefined };
}

// Puts in what the browser's spell check makes of the word at [from, to). It is
// still the word that was commented on, so unlike text typed over all of a
// comment's it keeps that.
export function correctText(ctx, from, to, text) {
  const leaf = ctx.index.leafAt(from);
  const format = leaf && text && to <= endOf(leaf) ? replacedFormat(ctx.index, from, to) : null;
  if (!format) return insertText(ctx, from, to, text);
  const [a, b] = [from - leaf.start, to - leaf.start];
  const { comment } = charFormat(leaf, a).attrs;
  if (comment && uniformAttr(leaf.text, leaf.spans, a, b, 'comment')) format.attrs.comment = comment;
  return insertText(ctx, from, to, text, format.marks, format.attrs);
}

// Takes [from, to) away for text the browser is about to compose at the caret.
export function makeWay(ctx, from, to) {
  return ctx.suggest ? suggestMakeWay(ctx, from, to) : deleteRange(ctx, from, to);
}

export function deleteRange(ctx, from, to) {
  if (ctx.suggest) return suggestDeleteRange(ctx, from, to);
  const { index } = ctx;
  if (from > to) [from, to] = [to, from];
  [from, to] = expandAtoms(index, from, to);
  if (from === to) return null;
  const format = nextFormat(ctx, replacedFormat(index, from, to));
  const plan = planDelete(index, from, to);
  if (plan) {
    // Nothing but a boundary that has to stay, such as the one between two
    // images.
    if (!plan.edits.length) return { ...caretAt(plan.caret), selectOnly: true };
    withUndoGroup(ctx.editor, () => applyEdits(ctx, plan.edits));
    return { ...caretAt(plan.caret), format };
  }
  replace(ctx, from, to, '');
  return { ...caretAt(from), format };
}

// Backspace or Delete within `leaf`, with the caret at `pos` before it.
function deleteText(ctx, leaf, from, to, pos) {
  replace(ctx, from, to, '');
  return { ...caretAt(from), format: nextFormat(ctx, caretFormat(leaf, pos)) };
}

// Backspace with a collapsed caret. `hint` is the browser's own target
// range in model positions, when it gave one, which already knows grapheme
// clusters, words and visual lines. A line's range can run into the next
// block, so it is cut to this one.
export function deleteBackward(ctx, pos, hint = null) {
  if (ctx.suggest) return suggestDeleteBackward(ctx, pos, hint);
  const { index, editor } = ctx;
  const leaf = index.leafAt(pos);
  if (!leaf) return null;
  pos = Math.min(Math.max(pos, leaf.start), endOf(leaf));
  if (pos > leaf.start) {
    if (leaf.atom) return deleteRange(ctx, leaf.start, endOf(leaf));
    const a = backspaceFrom(leaf, pos, hint);
    return deleteText(ctx, leaf, a, pos, pos);
  }
  // Loose text has no boundary to join over.
  if (leaf.loose) return null;
  const prev = index.prevLeaf(leaf);
  const cell = index.cellOf(leaf);
  const sameContainer = prev && index.together(prev, leaf);
  // The caret stays at the same text, so whatever was armed there still is.
  const format = nextFormat(ctx, null, true);
  // An indent goes first, one level at a time, on list items and paragraphs
  // alike. Then lists lift out (Docs, CKEditor, ProseMirror); quote
  // and code lines join a line of their own kind and lift out otherwise.
  // Code below an empty line stays code and the line goes (ProseMirror,
  // CKEditor).
  if (indentOf(leaf.attrs)) {
    outdentLeaf(ctx.tracked ?? ctx, leaf);
    return { ...caretAt(pos), format };
  }
  const joins = sameContainer && (prev.kind === leaf.kind || (leaf.kind === CODE && prev.len === 0));
  if (isListKind(leaf.kind) || ((leaf.kind === QUOTE || leaf.kind === CODE) && !joins)) {
    setLeafKind(ctx.tracked ?? ctx, leaf, PARAGRAPH);
    return { ...caretAt(pos), format };
  }
  if (noteOf(leaf) && !sameContainer) return backOutOfNote(ctx, leaf);
  if (!prev) return null;
  if (!sameContainer) {
    // Never merge across a table edge. An empty paragraph after a table
    // goes away; anything else stays put, as in Docs. So does an empty one
    // that is the only place for a caret between this table and another, or
    // the end of the document.
    const next = cell === -1 && leaf.len === 0 ? index.nextLeaf(leaf) : null;
    if (noteOf(prev) ? leaf.len === 0 : next && index.cellOf(next) === -1) {
      const [a, b] = blockRange(index, leaf);
      replace(ctx, a, b, '');
      return caretAt(endOf(prev));
    }
    return cell === -1 ? { ...caretAt(endOf(prev)), selectOnly: true } : null;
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
  // Text in front of an image or formula would turn it into its source.
  if (leaf.atom && prev.len) return { ...caretAt(endOf(prev)), selectOnly: true };
  if (prev.len === 0) {
    withUndoGroup(editor, () => applyEdits(ctx, [settling(dropUpTo(index, prev, leaf), prev, leaf, prev.start, leaf.start)]));
    return { ...caretAt(prev.start), format };
  }
  joinLeaves(ctx, prev, leaf);
  return { ...caretAt(endOf(prev)), format: nextFormat(ctx, null) };
}

// Backspace at the start of a note. An empty one goes with its reference, and
// the caret goes back to where that was, as in Google Docs.
export function backOutOfNote(ctx, leaf) {
  const { index, editor } = ctx;
  const id = noteOf(leaf);
  const next = index.nextLeaf(leaf);
  const stay = { ...caretAt(leaf.start), selectOnly: true };
  if (leaf.len || (next && noteOf(next) === id)) return stay;
  const refs = [];
  for (const r of index.rowsBetween(0, editor.blockCount())) {
    if (!r.leaf || r.atom || noteOf(r)) continue;
    for (const ref of refsIn(r.text, r.spans)) if (ref.id === id) refs.push(r.start + ref.at);
  }
  if (refs.length) {
    return withUndoGroup(editor, () => {
      for (const at of refs.slice(1).reverse()) deleteRange(ctx, at, at + 1);
      return deleteRange(ctx, refs[0], refs[0] + 1);
    });
  }
  const prev = index.prevLeaf(leaf);
  if (!prev) return stay;
  const [a, b] = blockRange(index, leaf);
  replace(ctx, a, b, '');
  return caretAt(endOf(prev));
}

export function deleteForward(ctx, pos, hint = null) {
  if (ctx.suggest) return suggestDeleteForward(ctx, pos, hint);
  const { index } = ctx;
  const leaf = index.leafAt(pos);
  if (!leaf) return null;
  pos = Math.min(Math.max(pos, leaf.start), endOf(leaf));
  if (pos < endOf(leaf)) {
    if (leaf.atom) return deleteRange(ctx, leaf.start, endOf(leaf));
    const b = hint && hint[0] === pos && hint[1] > pos
      ? Math.min(hint[1], endOf(leaf))
      : leaf.start + nextGrapheme(leaf.text, pos - leaf.start);
    return deleteText(ctx, leaf, pos, b, pos);
  }
  if (leaf.loose) return null;
  const next = index.nextLeaf(leaf);
  if (!next) return null;
  const cell = index.cellOf(leaf);
  const sameContainer = index.together(leaf, next);
  if (noteOf(leaf) !== noteOf(next)) return null;
  if (sameContainer && leaf.len === 0) {
    withUndoGroup(ctx.editor, () => applyEdits(ctx, [settling(dropUpTo(index, leaf, next), leaf, next, leaf.start, next.start)]));
    return { ...caretAt(leaf.start), format: nextFormat(ctx, null, true) };
  }
  if (!sameContainer) {
    if (cell !== -1 || leaf.len > 0) return null;
    // As in deleteBackward: without a line above, this is the only place
    // for a caret before the table.
    const prev = index.prevLeaf(leaf);
    if (!prev || index.cellOf(prev) !== -1) return null;
    const [a, b] = blockRange(index, leaf);
    replace(ctx, a, b, '');
    return caretAt(next.start - (b - a));
  }
  if (next.atom) return { anchor: next.start, head: endOf(next), selectOnly: true };
  if (leaf.atom && next.len) return { ...caretAt(next.start), selectOnly: true };
  joinLeaves(ctx, leaf, next);
  return { ...caretAt(endOf(leaf)), format: nextFormat(ctx, null, true) };
}

// Enter. The new block keeps the caret block's kind, except that a heading
// split at its end continues as a paragraph and an empty list or quote line
// turns into a paragraph instead of splitting (all four editors). Code only
// ends at a second blank line, since listings have blank lines of their own.
// At the very start of a table with no line above it, Enter makes that line,
// as in Word: nothing else can put a caret there.
export function splitBlock(ctx, from, to) {
  if (ctx.suggest) return suggestSplitBlock(ctx, from, to);
  const { editor, index } = ctx;
  if (from > to) [from, to] = [to, from];
  [from, to] = expandAtoms(index, from, to);
  return withUndoGroup(editor, () => {
    const above = from === to ? lineAboveTable(ctx, from) : null;
    if (above) return above;
    let pos = from;
    let format;
    const picked = index.leafAt(from);
    // A selected image or formula stays, and the paragraph goes after it
    // (ProseMirror's createParagraphNear).
    if (from < to && picked?.atom && from === picked.start && to === endOf(picked)) pos = to;
    else if (from < to) ({ head: pos, format } = deleteRange(ctx, from, to));
    const leaf = index.leafAt(pos);
    if (!leaf) return null;
    format ??= nextFormat(ctx, caretFormat(leaf, pos), true);
    // The mock models a table as one line per cell, so a second paragraph
    // in a cell would break it; a soft break keeps the caret in the cell.
    if (index.model === 'newline' && index.cellOf(leaf) !== -1) {
      if (leaf.atom) return { ...caretAt(pos), selectOnly: true };
      return { ...caretAt(insertText(ctx, pos, pos, SOFT_BREAK).head), format };
    }
    if (leaf.atom) {
      const at = pos >= endOf(leaf) ? endOf(leaf) : leaf.start;
      const head = replace(ctx, at, at, '\n');
      carryRecords(ctx, leaf, index.leafAt(head));
      return { ...caretAt(head), format };
    }
    // Enter over selected text is a new line in its place, whatever is left.
    const alone = from === to && leaf.len === 0;
    if (alone && isListKind(leaf.kind) && indentOf(leaf.attrs)) {
      outdentLeaf(ctx.tracked ?? ctx, leaf);
      return { ...caretAt(pos), format };
    }
    if (alone && (isListKind(leaf.kind) || leaf.kind === QUOTE)) {
      setLeafKind(ctx.tracked ?? ctx, leaf, PARAGRAPH);
      return { ...caretAt(pos), format };
    }
    if (alone && leaf.kind === CODE) {
      const spare = spareCodeLine(index, leaf);
      if (spare && ctx.tracked) {
        // Blank lines above that were there before stay. What this suggestion
        // itself added goes, or accepting it would leave them.
        const own = ownBlankLines(ctx, spare, leaf);
        if (own) applyEdits(ctx, [dropUpTo(index, own, leaf)]);
        const at = own ? own.start : pos;
        toParagraph(ctx.tracked, at);
        return { ...caretAt(at), format };
      }
      if (spare) {
        applyEdits(ctx, [dropUpTo(index, spare, leaf)]);
        toParagraph(ctx, spare.start);
        return caretAt(spare.start);
      }
    }
    const demote = isHeading(leaf.kind) && pos === endOf(leaf);
    const newStart = replace(ctx, pos, pos, '\n');
    const desired = demote ? PARAGRAPH : leaf.kind;
    if (editor.blockKind(editor.blockAt(newStart)) !== desired) {
      editor.setBlockKind(newStart, newStart, desired, ctx.author, ctx.now());
    }
    carryRecords(ctx, leaf, index.leafAt(newStart));
    // All the words went down.
    if (pos === leaf.start && leaf.len) moveAnchors(ctx, leaf, newStart);
    // A heading's own formatting is not the body text's, as in Docs.
    if (demote) format = nextFormat(ctx, { marks: 0, attrs: {} });
    return { ...caretAt(newStart), format };
  });
}

// Gives the names of `leaf`, a line that is empty now, to the block at `pos`.
function moveAnchors(ctx, { start, attrs }, pos) {
  addAnchors(ctx, pos, attrs);
  for (const name of anchorsOf(attrs)) ctx.editor.setBlockAttr(start, start, anchorKey(name), null, ctx.author, ctx.now());
}

// The topmost of the blank code lines right above the empty code line
// `leaf`, when no code follows it; null when Enter should stay in the code.
function spareCodeLine(index, leaf) {
  const cell = index.cellOf(leaf);
  const inRun = (r) => r && r.kind === CODE && index.cellOf(r) === cell;
  if (inRun(index.nextLeaf(leaf))) return null;
  let top = null;
  for (let r = index.prevLeaf(leaf); inRun(r) && r.len === 0; r = index.prevLeaf(r)) top = r;
  return top;
}

// The topmost of the blank lines from `spare` down to `leaf` that, with all
// below it, are new lines this author suggested; null for none.
function ownBlankLines({ index, tracked }, spare, leaf) {
  const { author } = tracked.suggest;
  let top = null;
  for (let r = index.prevLeaf(leaf); r && r.start >= spare.start; r = index.prevLeaf(r)) {
    const sugs = blockSuggestions(r.attrs);
    if (!sugs.length || !sugs.every((s) => s.author === author && (s.op === 'split' || s.op === 'ins'))) break;
    top = r;
  }
  return top;
}

// An empty code line as plain text. Its language goes too, or it would come
// back if the paragraph became code again.
function toParagraph(ctx, pos) {
  ctx = formatting(ctx, [{ from: pos, to: pos }]);
  setLeafKind(ctx, ctx.index.leafAt(pos), PARAGRAPH);
  setBlockFormat(ctx, [ctx.index.leafAt(pos)], 'lang', () => null);
}

// Mod-Enter in code: a paragraph after the whole listing, wherever in it the
// caret is (ProseMirror's exitCode).
export function exitCode(ctx, pos) {
  const { editor, index } = ctx;
  let last = index.leafAt(pos);
  if (last?.kind !== CODE) return null;
  const cell = index.cellOf(last);
  if (index.model === 'newline' && cell !== -1) return null;
  const count = editor.blockCount();
  const { depth } = last;
  for (let more = true; more && last.idx + 1 < count; ) {
    const rows = index.rowsBetween(last.idx + 1, Math.min(count, last.idx + 1 + SCAN));
    const end = rows.findIndex((r) => !r.leaf || r.kind !== CODE || r.depth !== depth);
    more = end === -1;
    last = rows[more ? rows.length - 1 : end - 1] ?? last;
  }
  return withUndoGroup(editor, () => {
    const at = replace(ctx, endOf(last), endOf(last), '\n', 0);
    if (ctx.suggest) setBlockSugs(ctx, at, { split: mint(ctx) });
    toParagraph(ctx, at);
    return caretAt(at);
  });
}

// The list items after `leaf` nested under an item at `level`: every deeper
// one up to the first that is not, in the same container.
function subItems(index, leaf, level) {
  const out = [];
  const count = index.editor.blockCount();
  for (let at = leaf.idx + 1; at < count; at += SCAN) {
    for (const r of index.rowsBetween(at, Math.min(count, at + SCAN))) {
      if (!r.leaf || r.loose || r.depth !== leaf.depth || !isListKind(r.kind) || indentOf(r.attrs) <= level) return out;
      out.push(r);
    }
  }
  return out;
}

// Moves `leaves` (in document order) `delta` indent levels. A run of list
// items takes along the items nested under it and moves as one, by as much
// as all of them can, so the nesting inside it never changes. Anything else
// moves on its own.
export function shiftIndent(ctx, leaves, delta) {
  const groups = [];
  let prev = null;
  for (const r of leaves) {
    const list = isListKind(r.kind);
    if (list && prev && prev.idx + 1 === r.idx && prev.depth === r.depth) groups[groups.length - 1].push(r);
    else groups.push([r]);
    prev = list ? r : null;
  }
  const changes = [];
  for (const group of groups) {
    const last = group[group.length - 1];
    const min = group.reduce((m, r) => Math.min(m, indentOf(r.attrs)), MAX_INDENT);
    const all = isListKind(last.kind) ? group.concat(subItems(ctx.index, last, min)) : group;
    const max = all.reduce((m, r) => Math.max(m, indentOf(r.attrs)), 0);
    const by = delta > 0 ? Math.min(delta, MAX_INDENT - max) : Math.max(delta, -min);
    if (by) for (const r of all) changes.push([r, indentOf(r.attrs) + by]);
  }
  if (!changes.length) return false;
  const to = new Map(changes);
  return setBlockFormat(ctx, [...to.keys()], 'indent', (r) => (to.get(r) ? String(to.get(r)) : null));
}

const outdentLeaf = (ctx, leaf) => shiftIndent(ctx, [leaf], -1);

// Retags one leaf. A task's state means nothing on another kind and would
// come back stale if the block became a task again.
export function setLeafKind(ctx, leaf, kind) {
  ctx = formatting(ctx, [{ from: leaf.start, to: leaf.start }]);
  withUndoGroup(ctx.editor, () => {
    if (leaf.kind === ORDERED && kind !== ORDERED) keepNumbering(ctx, leaf);
    setBlockFormat(ctx, [leaf], 'kind', () => String(kind));
    if (kind !== TASK) setBlockFormat(ctx, [leaf], 'checked', () => null);
  });
}

// The blocks a block command changes for [from, to]. `ctx.whole` says the
// range is exactly the blocks in it, such as a selected cell's content, and
// not a text selection whose last block may only be touched.
export function selectedBlocks(ctx, from, to) {
  const { index } = ctx;
  if (from > to) [from, to] = [to, from];
  return ctx.whole ? index.leavesIn(from, to) : index.blocksIn(from, to);
}

export function softBreak(ctx, from, to) {
  if (ctx.suggest) return suggestSoftBreak(ctx, from, to);
  if (from > to) [from, to] = [to, from];
  const { index } = ctx;
  const leaf = index.leafAt(from);
  if (leaf?.atom && to <= endOf(leaf)) return splitBlock(ctx, from, to);
  const base = from < to ? replacedFormat(index, from, to) : leaf && caretFormat(leaf, from);
  return { ...insertText(ctx, from, to, SOFT_BREAK), format: nextFormat(ctx, base, true) };
}

// Runs `fn(ctx, from, to)`, which returns whether it changed anything, over
// each of a view's selectionRanges() as one undo step. No `fn` may move
// text: the later ranges would be off.
export function overRanges(ctx, ranges, fn) {
  let changed = false;
  ctx = formatting(ctx, ranges);
  withUndoGroup(ctx.editor, () => {
    for (const { from, to, whole } of ranges) changed = Boolean(fn({ ...ctx, whole }, from, to)) || changed;
  });
  return changed;
}

// Every selected leaf gets `kind`, one by one since each may have a task
// state to drop. Atoms stay paragraphs, or they would stop being atoms.
export function setKind(ctx, from, to, kind) {
  const leaves = selectedBlocks(ctx, from, to).filter((r) => !r.atom && r.kind !== kind);
  if (!leaves.length) return null;
  ctx = formatting(ctx, [{ from, to, whole: ctx.whole }]);
  withUndoGroup(ctx.editor, () => {
    for (const r of leaves) setLeafKind(ctx, r, kind);
  });
  return { anchor: from, head: to };
}

// Whether [from, to) has no text but that of images and formulas, which shows
// no format. A command that gave it one would leave an undo step in which
// nothing is seen to change.
export const onlyAtoms = (index, from, to) => Boolean(index.leafAt(from)?.atom) && index.leavesIn(from, to).every((r) => r.atom);

// Whether [from, to) has something that shows a link: text or a picture.
export const linkable = (index, from, to) => index.leavesIn(from, to).some(showsLink);
export const showsLink = (row) => !row.atom || row.atom.type === 'image';

// Images and formulas show no format of text, so they have no say here.
export function marksAllOn(index, from, to, bit) {
  if (from >= to) return false;
  let any = false;
  for (const r of index.leavesIn(from, to)) {
    if (r.atom) continue;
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

// The marks every character in [from, to) carries.
export function activeMarksIn(index, from, to) {
  return marksInRanges(index, [{ from, to }]);
}

// The marks every character in `ranges` ({from, to}) carries. One pass over
// their leaves, since a select-all can span the whole document.
export function marksInRanges(index, ranges) {
  let mask = ALL_MARK_BITS.reduce((m, b) => m | b, 0);
  let any = false;
  for (const { from, to } of ranges) {
    for (const r of from < to ? index.leavesIn(from, to) : []) {
      if (r.atom) continue;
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
  }
  return any ? mask : 0;
}

export function toggleMarkRange(ctx, from, to, bit) {
  if (from > to) [from, to] = [to, from];
  if (from === to || onlyAtoms(ctx.index, from, to)) return null;
  setMark(ctx, from, to, bit, !marksAllOn(ctx.index, from, to, bit));
  return { anchor: from, head: to };
}

// A table goes in as a sibling after the caret's top-level block, never
// nested inside it (the core nests a table inserted mid-paragraph), with an
// empty paragraph after it so there is always somewhere to type below.
export function insertTableAt(ctx, pos, rows, cols) {
  const { editor, index } = ctx;
  if (noteOf(index.leafAt(pos))) return ctx.refuse?.('note.noTable') ?? null;
  if (ctx.suggest) return suggestInsertTable(ctx, pos, rows, cols);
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

// Whether an empty line above `grid` would be the first block of its
// container.
function opensContainer(index, grid) {
  if (grid.index === 0) return true;
  const [before, table] = index.editor.blocks(grid.index - 1, grid.index + 1);
  return before.depth < table.depth;
}

// An empty paragraph right above or below the table `grid` describes, with
// the caret in it, or null when the editor cannot make one there.
export function insertParagraphBeside(ctx, grid, below) {
  if (ctx.suggest) return suggestParagraphBeside(ctx, grid, below);
  const { editor, index, author } = ctx;
  return withUndoGroup(editor, () => {
    if (!below && opensContainer(index, grid)) {
      // The mock keeps a table where its first line is, so no line fits in
      // front of one that starts the document.
      if (index.model === 'newline') return null;
      // Text put in front of a table goes into its first cell: the core only
      // makes a block of its own right behind a table. So a second table
      // stands in front of this one while the paragraph goes in.
      const { open } = grid;
      const len = editor.len();
      editor.insertTable(open, 1, 1, author, ctx.now());
      if (editor.len() === len) return null;
      const { close } = editor.tableAt(open);
      replace(ctx, close, close, '\n', 0);
      editor.tableDelete(open, author, ctx.now());
      return caretAt(open + 1);
    }
    // Right before a table is the end of the block above it. At a table's
    // own end the core starts a new block behind it.
    const at = below ? grid.close : grid.open - 1;
    const pos = replace(ctx, at, at, '\n', 0);
    const { kind, attrs } = index.leafAt(pos);
    if (kind !== PARAGRAPH) editor.setBlockKind(pos, pos, PARAGRAPH, author, ctx.now());
    for (const key of Object.keys(attrs)) editor.setBlockAttr(pos, pos, key, null, author, ctx.now());
    return caretAt(pos);
  });
}

// Enter at `pos`, the first position in a table that starts its container or
// follows another table: the paragraph it makes above, else null.
function lineAboveTable(ctx, pos) {
  const { editor, index } = ctx;
  const leaf = index.leafAt(pos);
  if (!leaf || leaf.depth === 0 || pos !== leaf.start || typeof editor.tableAt !== 'function') return null;
  const grid = editor.tableAt(pos);
  // The first cell's first block comes right after TABLE, ROW and CELL.
  if (!grid || leaf.idx !== grid.index + 3) return null;
  if (!opensContainer(index, grid)) {
    const [before, table] = editor.blocks(grid.index - 1, grid.index + 1);
    // Of the blocks beside a table, only another table holds deeper ones.
    if (before.depth === table.depth) return null;
  }
  return insertParagraphBeside(ctx, grid, false);
}

// Paste of clipboard IR blocks: one edit for the text, then kinds and marks
// on top, all one undo step. clipboard.js's applyIR assumes a one-unit
// block separator, which is the mock's; the core's is two, so this walks
// with the separator width the edit actually produced.
export function pasteBlocks(ctx, from, to, blocks) {
  if (ctx.suggest) return suggestPasteBlocks(ctx, from, to, blocks);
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

// What suggest.js builds the suggested forms of the commands above from.
export const internals = { replace, typingGoesOn, keepsLower, expandAtoms, dropUpTo, applyEdits, replacedFormat, caretFormat, nextFormat, typedAt };

export { blockModelOf };
