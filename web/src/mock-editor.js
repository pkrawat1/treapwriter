// Mock implementation of the frozen JS API (spec §5, marks delta in §10.5) for
// `TpwEditor` / `TpwServer`.
//
// Backing model: a plain JS string (`doc`) plus a run-length "piece list" for
// authorship+marks (`pieces`), mirroring the shape of the real Rust `AuthorTree`
// treap closely enough that swapping in the real WASM build is a no-op for callers:
//
//   - a *live* piece `{ author, len, marks }` is `len` UTF-16 units of the current
//     doc text, in document order, attributed to `author`, styled by the `marks`
//     bitflags (1=BOLD, 2=ITALIC, 4=UNDERLINE, 8=CODE — spec §10.5).
//   - a *dead* piece (tombstone) `{ author, len: 0, dead: true, text, marks }`
//     carries text that used to live at that exact point in the sequence but has
//     since been deleted, plus the marks it had at deletion time (so undo restores
//     styling, not just text/author). It contributes zero to the live-length
//     accounting, so its "anchor position" is just the running sum of live lengths
//     before it — this is what `deletions()` reports, no transform-replay needed,
//     same idea as the real treap's in-order walk.
//
// KNOWN SIMPLIFICATIONS vs. the real Rust core (documented per the task brief):
//   - Piece-list ops are O(P) array scans/splices, not O(log P) treap ops. Fine at
//     demo edit-counts; will not scale to huge edit histories.
//   - Collab rebase (`collabReceive`) takes text edits past each other as the
//     core's `ChangeSet::map` does, but undo and redo entries only have their
//     positions shifted over a remote change. Text two people delete at once
//     comes back with each of their undos, where the core knows it is one text.
//   - Mark steps over collab use the SAME position-shift approximation as edits,
//     not the real core's split-around-insertions Mark-over-Replace mapping (spec
//     §10.5). A remote mark op is folded through local unconfirmed *edits* only
//     (mark ops never change length, so they never need to shift anything and are
//     skipped when folding). This is a documented mock-only limitation; the real
//     WASM build implements the frozen mapping rule exactly.
//   - Undo of a `toggleMark` restores the exact prior per-position bit-runs
//     and sends peers one uniform `{mark, on}` step per run, as the core does.
//     Redo of a mark op is just the original uniform toggle. The runs' lengths
//     are not remapped through remote edits that land inside them before the
//     undo (same approximation as the previous bullet).
//   - `Batch.author` is one author per batch (matches the Rust struct). A single
//     TpwEditor used by several authors locally (index.html's user switcher) can
//     still accumulate mixed-author `unconfirmed` entries; `collabSendable()`
//     picks the first entry's author. Not exercised by the collab demo, which
//     dedicates one TpwEditor per author.
//   - `setBlockKind` (v0.2 blocks) is undone and redone, but not wired into
//     changeLog or collab; the real Rust `Editor` records it there too, as a
//     `Step::Block`.
//   - `spliceKinds` mirrors the real core's opening-token model (block kind
//     rides each line's OPENING newline char; line 0 rides a
//     position-independent scalar instead — see block.rs/authorship.rs) for the
//     SINGLE-USER case only: splitting a line keeps the kind on the head half
//     and gives the split-off half the core's kind_after_break of it (a list
//     or task continues, a heading's tail is a paragraph); merging keeps the
//     earlier line's kind. Since block-kind changes never go through collab in this
//     mock (previous bullet), there is no analogue here of the real
//     `Step::Block` rebasing through concurrent remote edits (covered instead
//     by the wasm-boundary integration test) — this mock only needs to keep
//     local splits/merges faithful.
//   - Valued marks (`setMarkAttr`) fold through collab like mark bits, plus
//     one rule the bits lack: a remote value skips whatever an unconfirmed
//     local change of the same key covers, which reproduces the core's
//     last-writer-wins for non-overlapping edits. An edit's inserted text
//     carries its valued marks on the wire (`attrs`) instead of the
//     receiver inheriting them.
//   - Block attributes live per line (`lineAttrs`, parallel to `kinds`) and
//     per table container on its `this.tables` registration. Line ones
//     sync to peers by their line's start position; container ones stay
//     local, like the table registrations they sit on.
//   - Tables (`insertTable`) are grafted onto the flat one-line-one-block model
//     rather than a real nested tree: each cell is just `rows*cols` ordinary
//     consecutive lines (kind CELL) spliced in via the same line machinery
//     `applyEdit` uses, plus a `{ startLine, rows, cols }` entry in `this.tables`
//     so `blocks()`/`blockAt()` can synthesize the TABLE > ROW > CELL >
//     PARAGRAPH nesting the real core reports (see `_flatEntries`). A
//     table's OWN startLine is tracked and shifted when unrelated edits change
//     the line count before it (mirrors `spliceLineStarts`'s shift-in-place
//     trick), and the whole registration is DROPPED when an edit is an ACTUAL
//     deletion (`to > from`) whose character range fully contains the
//     table's own [start, end] (`_spliceDocAndPieces`, Task 6 review fix
//     wave) — so a deleted table can't "ghost" a TABLE/ROW/CELL wrapper back
//     onto whatever unrelated line ends up at its stale startLine. Char-range,
//     not line-index: a zero-width edit (typing) that merely LANDS on a
//     table's one-and-only line (a 1x1 table's sole cell) must never drop it
//     — an earlier version of this check was line-index-only and did exactly
//     that (Task 6 review HIGH-2). An edit that only PARTIALLY touches a
//     table's own lines (e.g. pressing Enter inside a cell to add a second
//     paragraph, or a delete that removes some but not all of a table's
//     lines) is a known, documented gap neither shift nor drop handles: the
//     table's line span silently absorbs/loses lines without re-nesting. The
//     demo only exercises inserting a table, typing plain text (no Enter)
//     inside a cell, and deleting a table's FULL span in one edit
//     (islandCharRange's own contract — see view.js).
//   - `this.blockModel = 'newline'` (set once, in the constructor — Task 6
//     review fix wave) is a capability marker: every block here is backed by
//     exactly one line, so a fresh (just-inserted, still-empty) block's
//     content-start position is wherever `blockAt()` first reaches its flat
//     entry index — no separate open/close sentinel run to skip past. The
//     real wasm editor has no such property (reads as `undefined`), which
//     `table-ops.js`'s `emptyCellInsertPos` treats as the sentinel/token
//     block model default (content starts one position AFTER that, past the
//     open token) — the same institutionalized asymmetry already covered by
//     the "+1 nudge" bullet below and by `view.js`'s empty-CELL `_posFromXY`
//     special case; `emptyCellInsertPos` is the first place that generalizes
//     it into an explicit, named, reusable capability check instead of a
//     one-off nudge.
//   - Undoing a deletion that removed a table restores the original TEXT and
//     per-author attribution exactly (plain `applyEdit`-undo, see
//     `_applyUndoEntry`) but NOT the table's structural markup: the edit's
//     undo entry restores the kinds of the lines it merged away, except
//     CELL, and `this.tables` is never repopulated by a plain edit's
//     undo/redo (only `insertTable()` and the native table ops record the
//     registration). A restored table therefore reads back as plain paragraphs, one per old line, not as a
//     re-nested TABLE/ROW/CELL tree. This is a mock-only gap now: the real
//     core records the kinds and marks a range delete destroys
//     in the delete's own undo group, so its undo restores TABLE/ROW/CELL
//     (and heading/list) kinds and `docHash()` round-trips (pinned by
//     crates/treapwriter-wasm/tests-node/table-ops.test.mjs). `docHash()` itself never
//     reads `kinds`/`tables` either way.
//   - `toJSON()`/`fromJSON()` use the core's snapshot format, but a document
//     one line per block cannot hold (merged cells, several blocks in a
//     cell, nesting outside a table) is refused, not flattened.
//   - `insertTable` makes the line at `pos` the first cell, where the core
//     puts the table between the text before `pos` and the text after it. The
//     caret undo() returns for a table op is that of the table, not of the cell.
//     backends-agree.test.mjs runs one script on both for what does agree.
//   - Because of the synthesized TABLE/ROW/PARAGRAPH-duplicate entries,
//     `blocks()`/`blockCount()`/`blockAt()` operate in the same *flat entry
//     index* space as the real wasm build (see `_flatEntries`), which no
//     longer coincides with "line index" once a table exists earlier in the
//     document. This mock recomputes `_flatEntries()` by rescanning every line
//     on each call — O(doc lines), not incremental — fine at demo line-counts,
//     matching the "will not scale to huge histories" caveat already noted
//     for the piece list above. One further known gap: plugin decorations
//     (`_collectDecorations` in view.js) are keyed by real line number, so
//     decorations on/after a table may render against the wrong line — not
//     exercised by the table demo itself.
//   - The real core's `block_at` returns the DEEPEST block containing a
//     position — for a table cell that's its child PARAGRAPH (depth 3), not
//     the CELL (depth 2) itself. This mock's `blockAt` deliberately returns
//     the CELL entry instead: view.js's renderer treats the depth-3 duplicate
//     as a non-rendered phantom slot (see its `_renderLines` comment), so
//     pointing the caret/viewport math at the CELL — the row that's actually
//     drawn — is what keeps caret positioning visually correct here. A
//     documented, deliberate divergence from the real core's index, not a bug.
//   - view.js's mouse-click handler special-cases clicking into an empty
//     CELL with a "+1" position nudge tuned to the real wasm core's sentinel
//     layout (see its `_posFromXY` comment). This mock has no per-character
//     sentinels — a line's own start position is already the correct insert
//     point — so that nudge overshoots by one character for an empty mock
//     cell specifically. Not exercised by the (wasm-backed) browser demo;
//     a known asymmetry between the two backends' fundamentally different
//     position models, not something this mock papers over.

import { ListNumbering } from './list-numbering.js';
import { markAttrAllowed, markAttrInclusive, markAttrInherited, blockAttrAllowed, carriesOnSplit, isOfDocument, OF_DOCUMENT, PAGE_SETUP_KEYS } from './format-attrs.js';
import { toSnapshot, fromSnapshot } from './mock-snapshot.js';
import { composeSplice, TouchLog } from './touch-log.js';

const told = (attrs) => Object.fromEntries(Object.entries(attrs).filter(([key]) => !isOfDocument(key)));

// What says that a document which had the attribute `key` has it no more.
const noneOf = (key) => (key === 'page' ? '{}' : '');

// Marks(u8) bitflags — frozen contract, spec §10.5.
export const MARKS = { BOLD: 1, ITALIC: 2, UNDERLINE: 4, CODE: 8, STRIKE: 16, SUB: 32, SUPERSCRIPT: 64 };
const MARK_NAMES = {
  1: 'bold',
  2: 'italic',
  4: 'underline',
  8: 'code',
  16: 'strike',
  32: 'sub',
  64: 'superscript',
};
// Setting one of these clears the other first (core: Marks::excluded_by).
const EXCLUDED_BY = { 32: 64, 64: 32 };

// treapwriter-core's history::DEFAULT_UNDO_LIMIT.
const DEFAULT_UNDO_LIMIT = 500;

// Block kinds (u8) — one per line, frozen contract mirroring
// crates/treapwriter-core/src/block.rs. 0=paragraph, 1-6=h1..h6, 7=quote, 8=code,
// 9=bullet, 10=ordered, 14=task (its state is the `checked` block attribute).
export const BLOCK_KINDS = {
  PARAGRAPH: 0,
  H1: 1,
  H2: 2,
  H3: 3,
  H4: 4,
  H5: 5,
  H6: 6,
  QUOTE: 7,
  CODE: 8,
  BULLET: 9,
  ORDERED: 10,
  TABLE: 11,
  ROW: 12,
  CELL: 13,
  TASK: 14,
};

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

// cyrb53-ish string hash -> 16 hex chars. Not cryptographic; just needs to change
// whenever (text, live spans) differ, for the collab demo's convergence check.
function hashString(str) {
  let h1 = 0xdeadbeef ^ 0;
  let h2 = 0x41c6ce57 ^ 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

function makePreview(primary, fallback) {
  const raw = primary.length ? primary : fallback;
  return raw.replace(/\n/g, '⏎').slice(0, 40);
}

function markPreview(mark, on) {
  return `${on ? '+' : '−'}${MARK_NAMES[mark] ?? `mark${mark}`}`;
}

// The core's change-log preview for a valued mark (`+key=value`, prefix
// '+') or block attribute (`key=value`, no prefix); `-key` for a removal.
function attrPreview(key, value, prefix) {
  return value === null ? `-${key}` : [...`${prefix}${key}=${value}`].slice(0, 32).join('');
}

function lineIndexOf(lineStarts, pos) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Rebuilds only the line-start boundaries touched by an edit: the affected
// paragraph is rescanned for '\n'; everything after it is shifted in place.
// O(edited region + lines after it), not O(doc length), so it stays fast on a
// 10 MB / 150k-line document.
function spliceLineStarts(lineStarts, newDoc, from, to, insertedLen) {
  const delta = insertedLen - (to - from);
  const startLine = lineIndexOf(lineStarts, from);
  const endLine = lineIndexOf(lineStarts, to);
  const regionStart = lineStarts[startLine];
  const hasNext = endLine + 1 < lineStarts.length;
  for (let i = endLine + 1; i < lineStarts.length; i++) lineStarts[i] += delta;
  const regionNewEnd = hasNext ? lineStarts[endLine + 1] : newDoc.length;
  const chunk = newDoc.slice(regionStart, regionNewEnd);
  const rebuilt = [regionStart];
  for (let i = 0; i < chunk.length; i++) {
    if (chunk.charCodeAt(i) === 10) rebuilt.push(regionStart + i + 1);
  }
  if (hasNext) rebuilt.pop(); // dup of the now-shifted lineStarts[endLine+1]
  lineStarts.splice(startLine, endLine + 1 - startLine, ...rebuilt);
}

// The kind Enter gives the block it splits off (core: kind_after_break): a
// heading or table part becomes a paragraph, anything else continues.
function kindAfterBreak(kind) {
  const heading = kind >= BLOCK_KINDS.H1 && kind <= BLOCK_KINDS.H6;
  const tablePart = kind === BLOCK_KINDS.TABLE || kind === BLOCK_KINDS.ROW || kind === BLOCK_KINDS.CELL;
  return heading || tablePart ? BLOCK_KINDS.PARAGRAPH : kind;
}

// Updates `kinds` (per-line block kind, parallel to `lineStarts`) for an edit
// that replaces [from, to) with `insertedText`. Must run against the PRE-edit
// `lineStarts` (i.e. before spliceLineStarts mutates it) since it uses the same
// lineIndexOf lookup to find the affected lines.
//
// Mirrors the real core's opening-token model (block kind rides each line's
// OPENING newline char; line 0 rides a position-independent scalar instead):
// the edit can never delete the char that opens `startLine` — it sits at
// `lineStarts[startLine] - 1`, strictly before `from` — so the first resulting
// line always keeps `headKind`. Every OTHER old opening newline in
// `startLine+1..=endLine` DOES fall inside the deleted range and is destroyed
// along with its kind annotation, and every newline in `insertedText` is a
// brand-new char — so every resulting line after the first takes
// kindAfterBreak of the head's kind, as the core's explicit follow-up Block
// steps set it. Net effect: "a split keeps the head's kind and continues a
// list or task in the tail (a heading's tail is a paragraph); a merge keeps
// the head's kind" (ProseMirror opening-token semantics). Lines outside
// [from, to) are untouched (just shifted), same as spliceLineStarts.
function spliceKinds(kinds, lineStarts, from, to, insertedText) {
  const startLine = lineIndexOf(lineStarts, from);
  const endLine = lineIndexOf(lineStarts, to);
  const headKind = kinds[startLine];
  const replacement = [headKind];
  for (let i = 0; i < insertedText.length; i++) {
    if (insertedText.charCodeAt(i) === 10) replacement.push(kindAfterBreak(headKind));
  }
  kinds.splice(startLine, endLine - startLine + 1, ...replacement);
}

// The same splice for `lineAttrs` (per-line block attributes, parallel to
// `kinds`): the head keeps its attributes, merged-away lines lose theirs,
// and each new line copies the head's indent, alignment and language.
function spliceLineAttrs(lineAttrs, lineStarts, from, to, insertedText) {
  const startLine = lineIndexOf(lineStarts, from);
  const endLine = lineIndexOf(lineStarts, to);
  const head = lineAttrs[startLine];
  const carried = head ? canonAttrs(Object.entries(head).filter(([k]) => carriesOnSplit(k))) : undefined;
  const replacement = [head];
  for (let i = 0; i < insertedText.length; i++) {
    if (insertedText.charCodeAt(i) === 10) replacement.push(carried);
  }
  lineAttrs.splice(startLine, endLine - startLine + 1, ...replacement);
}

// --- valued marks and block attributes --------------------------------------

// Attribute maps are frozen plain objects, and `undefined` when empty, so
// "no attributes" has one spelling and pieces compare cheaply.
function canonAttrs(entries) {
  return entries.length ? Object.freeze(Object.fromEntries(entries)) : undefined;
}

function attrsEq(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
}

function attrOf(attrs, key) {
  return attrs && Object.hasOwn(attrs, key) ? attrs[key] : null;
}

// Splices a table registration's per-row or per-cell attribute slots, when
// it has grown any, as its rows or cells are.
function spliceSlots(t, key, at, remove, add) {
  t[key]?.splice(at, remove, ...new Array(add).fill(undefined));
}

// `attrs` with `key` set to `value` (null removes it).
function withAttr(attrs, key, value) {
  if (attrOf(attrs, key) === value) return attrs;
  const rest = Object.entries(attrs || {}).filter(([k]) => k !== key);
  return canonAttrs(value === null ? rest : [...rest, [key, value]]);
}

// Stable text for hashing: key order is insertion order, which differs
// between peers that set the same keys in another order.
function attrsKey(attrs) {
  return JSON.stringify(Object.entries(attrs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// A live piece; `attrs` is only present when set, so attribute-free pieces
// keep their old shape.
function piece(author, len, marks, attrs) {
  return attrs ? { author, len, marks, attrs } : { author, len, marks };
}

function joinSpans(all) {
  const spans = [];
  for (const [len, author, marks, attrs] of all) {
    const last = spans[spans.length - 1];
    if (last && last[1] === author && last[2] === marks && attrsEq(last[3], attrs)) last[0] += len;
    else spans.push(attrs ? [len, author, marks, { ...attrs }] : [len, author, marks]);
  }
  return spans;
}

// --- authorship+marks piece list --------------------------------------------

// Where the last search in a piece list stopped, as [index of a live piece,
// its live position]. Opening a file sets marks run by run down the document,
// and searching from the top for each made that quadratic. Everything that
// changes a list before this place has to go through the functions below.
const reached = new WeakMap();

function nearestTo(pieces, pos) {
  let [i, live] = reached.get(pieces) ?? [0, 0];
  while (i > 0 && live >= pos) {
    i -= 1;
    if (!pieces[i].dead) live -= pieces[i].len;
  }
  return [i, live];
}

// Mutates `pieces` so a boundary exists at live-position `pos`; returns its index.
// Convention: a new boundary is placed *after* any pre-existing tombstones already
// sitting exactly at `pos` (so typing where you just deleted text renders the
// strikethrough-style tombstone before your new text, matching track-changes UIs).
function ensureBoundary(pieces, pos) {
  let [i, live] = nearestTo(pieces, pos);
  for (; i < pieces.length; i++) {
    const p = pieces[i];
    if (p.dead) continue;
    if (live === pos) {
      reached.set(pieces, [i, live]);
      return i;
    }
    if (live + p.len > pos) {
      reached.set(pieces, [i, live]);
      const offset = pos - live;
      pieces.splice(i, 1, piece(p.author, offset, p.marks, p.attrs), piece(p.author, p.len - offset, p.marks, p.attrs));
      return i + 1;
    }
    live += p.len;
  }
  return pieces.length;
}

// Coalescing requires equal (author, marks, attrs) — spec §10.5.
function coalesceAround(pieces, idx) {
  if (idx < 0 || idx + 1 >= pieces.length) return;
  const a = pieces[idx];
  const b = pieces[idx + 1];
  if (!a.dead && !b.dead && a.author === b.author && a.marks === b.marks && attrsEq(a.attrs, b.attrs)) {
    const at = reached.get(pieces);
    if (at?.[0] === idx + 1) reached.set(pieces, [idx, at[1] - a.len]);
    else if (at?.[0] > idx) reached.set(pieces, [at[0] - 1, at[1]]);
    a.len += b.len;
    pieces.splice(idx + 1, 1);
  }
}

// Deletes live range [from, to) (turning removed live runs into tombstones that
// keep their original author + marks + text) and inserts `insertRuns` (array of
// {author, len, marks}, already known to sum to insertedText.length) as new live
// pieces. `deletedText` is the doc substring being removed, used to fill tombstone
// text. Returns the deleted runs' {author, len, marks} — this is the
// `deletedSpans` that lets undo restore original per-author styling instead of
// attributing everything to the undoer.
function spliceRuns(pieces, from, to, deletedText, insertRuns) {
  const idxFrom = ensureBoundary(pieces, from);
  const idxTo = ensureBoundary(pieces, to);
  const removed = pieces.splice(idxFrom, idxTo - idxFrom);
  reached.delete(pieces);
  const deletedSpans = [];
  const tombstones = [];
  let consumed = 0;
  for (const p of removed) {
    if (p.dead) {
      tombstones.push(p);
      continue;
    }
    deletedSpans.push(piece(p.author, p.len, p.marks, p.attrs));
    const tomb = { author: p.author, len: 0, dead: true, text: deletedText.slice(consumed, consumed + p.len), marks: p.marks };
    if (p.attrs) tomb.attrs = p.attrs;
    tombstones.push(tomb);
    consumed += p.len;
  }
  const insertPieces = insertRuns.filter((r) => r.len > 0).map((r) => piece(r.author, r.len, r.marks | 0, r.attrs));
  pieces.splice(idxFrom, 0, ...tombstones, ...insertPieces);
  coalesceAround(pieces, idxFrom - 1);
  coalesceAround(pieces, idxFrom + tombstones.length + insertPieces.length - 1);
  return { deletedSpans };
}

// --- simplified OT position mapping ----------------------------------------

// Maps `pos` through a change that replaced [from, from+delLen) with `insLen` units.
// `bias` decides where a position exactly at the left edge lands when the change
// inserts text there: 'left' keeps it before the insertion, 'right' moves it after.
function mapPos(pos, from, delLen, insLen, bias) {
  const to = from + delLen;
  if (pos <= from) return bias === 'right' && pos === from ? from + insLen : pos;
  if (pos >= to) return pos + (insLen - delLen);
  return from; // was strictly inside the replaced range: collapse to the edit start
}

// A text edit as a list of numbers (units kept), strings (put in) and `{ gone }`
// (text deleted), up to the last unit it changes.
const opsOf = (from, ins, gone) => [from, ins, gone && { gone }].filter(Boolean);
const unitsOf = (op) => (op.gone ?? op).length ?? op;

// The edits `ops` makes, each over the text the one before it leaves.
function editsOf(ops) {
  const out = [];
  let at = 0;
  let edit = null;
  for (const op of ops) {
    if (typeof op === 'number') {
      at += op;
      edit = null;
      continue;
    }
    if (!edit) out.push(edit = { from: at, delLen: 0, ins: '', gone: '' });
    if (typeof op === 'string') {
      edit.ins += op;
      at += op.length;
    } else {
      edit.gone += op.gone;
      edit.delLen += op.gone.length;
    }
  }
  return out;
}

// Two edits of one text, each as it is after the other. Where both put text
// in at one place, that of `a` is first.
function crossOps(a, b) {
  const [a2, b2, x, y] = [[], [], a.slice(), b.slice()];
  const shorten = (ops, n) => {
    const op = ops.shift();
    if (op === undefined || unitsOf(op) === n) return;
    ops.unshift(typeof op === 'number' ? op - n : { gone: op.gone.slice(n) });
  };
  while (x.length || y.length) {
    if (typeof x[0] === 'string') {
      b2.push(x[0].length);
      a2.push(x.shift());
    } else if (typeof y[0] === 'string') {
      a2.push(y[0].length);
      b2.push(y.shift());
    } else {
      const n = Math.min(...[x[0], y[0]].filter((op) => op !== undefined).map(unitsOf));
      if (!y[0]?.gone) a2.push(x[0]?.gone ? { gone: x[0].gone.slice(0, n) } : n);
      if (!x[0]?.gone) b2.push(y[0]?.gone ? { gone: y[0].gone.slice(0, n) } : n);
      shorten(x, n);
      shorten(y, n);
    }
  }
  return [a2, b2];
}

// `outer` with what `inner` does inside an image that `outer` deletes, whose
// source is no text anyone reads: it goes with the image. Null when `inner`
// does anything else.
function swallowed(outer, inner) {
  const [edit, ...more] = editsOf(inner);
  if (!edit || more.length) return null;
  const { from, delLen, ins } = edit;
  let base = 0;
  for (const [i, op] of outer.entries()) {
    if (typeof op === 'number') base += op;
    if (!op.gone) continue;
    let start = base;
    for (const line of op.gone.split('\n')) {
      const end = start + line.length;
      const part = start <= from && from + delLen <= end && delLen < line.length;
      if (part && (delLen || (start < from && from < end)) && /^!\[[^]*\]\([^]*\)$/.test(line)) {
        const gone = op.gone.slice(0, from - base) + ins + op.gone.slice(from - base + delLen);
        return [...outer.slice(0, i), { gone }, ...outer.slice(i + 1)];
      }
      start = end + 1;
    }
    base += op.gone.length;
  }
  return null;
}

// Remaps the position(s) an undo/redo/unconfirmed entry carries. Edit entries
// only ever store `from`; mark entries also store `to` (the toggle's range end).
// A block attribute entry stores its line's start, which must stay on that
// line when text is typed right at it, so it maps with `remapStart`.
function remapEntry(e, remap, remapStart) {
  if (e.kind === 'blockAttr' || e.kind === 'blockKind' || e.kind === 'table') {
    if (e.pos !== undefined) e.pos = remapStart(e.pos);
    return;
  }
  e.from = remap(e.from);
  if (e.kind === 'mark' || e.kind === 'markAttr') e.to = remap(e.to);
}

// Every mark bit the core knows (Marks::ALL).
const ALL_MARKS = 127;

// Mirrors treapwriter-core's ChangeFeed (src/feed.rs): the last applications
// that changed the text, numbered, so a host can move positions of its own
// through them. One application is one undo group, undo, redo or remote
// batch, and is closed for good once the host has looked at it.
const KEEP_APPLICATIONS = 1024;
const KEEP_CHANGES = 1 << 16;

class ChangeFeed {
  constructor() {
    this.seq = 0;
    this.kept = [];
    this.keptChanges = 0;
    this.scopes = 0;
    this.remote = false;
    this.closed = true;
  }

  last() {
    this.closed = true;
    const a = this.kept[this.kept.length - 1];
    if (!a || a.seq !== this.seq) return { seq: this.seq, remote: false, changes: [] };
    return { seq: a.seq, remote: a.remote, changes: a.changes.map((c) => ({ ...c })) };
  }

  since(since) {
    this.closed = true;
    if (!Number.isInteger(since) || since < 0 || since > this.seq) return null;
    const missing = this.seq - since;
    if (missing > this.kept.length) return null;
    const later = this.kept.slice(this.kept.length - missing);
    if (later.length && later[0].seq !== since + 1) return null;
    return later.flatMap((a) => a.changes.map((c) => ({ ...c })));
  }

  map(positions, since, before) {
    const changes = this.since(since);
    if (!changes) return null;
    const out = Array.from(positions);
    for (const { from, delLen, insLen } of changes) {
      const end = from + delLen;
      for (let i = 0; i < out.length; i++) {
        const pos = out[i];
        if (pos < from) continue;
        if (pos > end) out[i] = pos - delLen + insLen;
        else if (pos === end && (delLen > 0 || !before)) out[i] = from + insLen;
        else out[i] = before ? from : from + insLen;
      }
    }
    return out;
  }

  begin() {
    if (this.scopes === 0) this.closed = true;
    this.scopes++;
  }

  end() {
    this.scopes = Math.max(0, this.scopes - 1);
    if (this.scopes === 0) this.closed = true;
  }

  beginRemote() {
    this.closed = true;
    this.remote = true;
    this.scopes++;
  }

  endRemote() {
    this.closed = true;
    this.remote = false;
    this.scopes = Math.max(0, this.scopes - 1);
  }

  record(from, delLen, insLen) {
    if (!delLen && !insLen) return;
    if (this.scopes === 0 || this.closed) {
      this.kept.push({ seq: ++this.seq, remote: this.remote, changes: [] });
      this.closed = this.scopes === 0;
    }
    this.kept[this.kept.length - 1].changes.push({ from, delLen, insLen });
    this.keptChanges++;
    while (this.kept.length > 1 && (this.kept.length > KEEP_APPLICATIONS || this.keptChanges > KEEP_CHANGES)) {
      this.keptChanges -= this.kept.shift().changes.length;
    }
  }

  // The document was replaced: every seq given out so far is too old.
  reset() {
    this.seq++;
    this.kept = [];
    this.keptChanges = 0;
    this.closed = true;
  }
}

export class TpwEditor {
  constructor() {
    // Capability marker (Task 6 review fix wave — see file header): this
    // mock backs every block with exactly one line, so a fresh block's
    // content-start position IS where `blockAt()` first reaches its index.
    // The real wasm editor has no such property (`undefined`), which
    // `table-ops.js`'s `emptyCellInsertPos` treats as its sentinel/token
    // block model default (content is one position AFTER that, past the
    // open token) — never read `this.blockModel` to mean "the mock", only
    // ever compare it against `'newline'` specifically.
    this.blockModel = 'newline';
    // Both survive load(), as in the core.
    this._coalesceMs = 0;
    this._nextStep = 1;
    this._undoLimit = DEFAULT_UNDO_LIMIT;
    this._untracked = 0;
    this._feed = new ChangeFeed();
    this.load('', 0);
  }

  // Mirrors Editor::set_undo_coalesce_ms: consecutive adjacent typing (or
  // deleting) by one author within `ms` of the last edit is one undo press.
  // 0, the default, keeps one press per applyEdit.
  setUndoCoalesceMs(ms) {
    this._coalesceMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
    this._typing = null;
  }

  // Mirrors Editor::set_undo_limit: keep at most `limit` undo presses, 0
  // keeps all.
  setUndoLimit(limit) {
    this._undoLimit = Math.max(0, limit | 0);
    this._trimUndo();
  }

  _trimUndo() {
    const excess = this.undoStack.length - this._undoLimit;
    if (this._undoLimit > 0 && excess > 0) this.undoStack.splice(0, excess);
  }

  // The core's TypingRun rule, run after an ungrouped applyEdit has pushed
  // its own entry: a newline ends the run, a selection
  // replace may start one but never extends one, and a continuing edit must
  // sit at the run's edge. `group` pins the entry the run lives in, so
  // anything else that pushed or popped an entry since also ends the run.
  _coalesceTyping(from, to, text, deletedText, author, timeMs) {
    const run = this._typing;
    this._typing = null;
    if (!(this._coalesceMs > 0) || text.includes('\n')) return;
    const kind = text.length ? 'insert' : to > from && !deletedText.includes('\n') ? 'delete' : null;
    if (!kind) return;
    const stack = this.undoStack;
    const adjacent =
      kind === 'insert' ? from === to && from === run?.edge : to === run?.edge || from === run?.edge;
    const continues =
      run &&
      adjacent &&
      run.author === author &&
      run.kind === kind &&
      run.group === stack[stack.length - 2] &&
      timeMs >= run.timeMs &&
      timeMs - run.timeMs <= this._coalesceMs;
    if (continues) stack[stack.length - 2].push(...stack.pop());
    const edge = kind === 'insert' ? from + text.length : from;
    const start = kind === 'insert' && continues ? run.start : from;
    this._typing = { author, kind, edge, start, timeMs, group: stack[stack.length - 1] };
  }

  // Mirrors Editor::rebase_typing_run: the run stays open across a remote
  // change that leaves its text in one piece. The start maps right and the
  // edge left of an insert on them, so remote text at either end is outside.
  _rebaseTypingRun(from, delLen, insLen) {
    const run = this._typing;
    if (!run) return;
    // A type-over of run text keeps the net length, so the length check
    // alone would miss it.
    const deletes = delLen > 0 && from < run.edge && from + delLen > run.start;
    const inserts = insLen > 0 && run.start < from && from < run.edge;
    const start = mapPos(run.start, from, delLen, insLen, 'right');
    const edge = mapPos(run.edge, from, delLen, insLen, 'left');
    if (deletes || inserts || edge - start !== run.edge - run.start) {
      this._typing = null;
      return;
    }
    run.start = start;
    run.edge = edge;
  }

  load(text, authorId) {
    this.doc = text;
    this._touched = new TouchLog();
    this.pieces = text.length ? [{ author: authorId, len: text.length, marks: 0 }] : [];
    this.lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) this.lineStarts.push(i + 1);
    }
    this.kinds = new Array(this.lineStarts.length).fill(BLOCK_KINDS.PARAGRAPH);
    this.lineAttrs = new Array(this.lineStarts.length).fill(undefined);
    // Each entry is a GROUP (array) of edit/mark records, in forward-application
    // order — one undo()/redo() press acts on a whole group at once. A plain
    // applyEdit/toggleMark call outside beginUndoGroup()/endUndoGroup() pushes a
    // singleton group, so ungrouped behavior is unchanged.
    this.undoStack = [];
    this.redoStack = [];
    this._pendingGroup = null;
    this._groupDepth = 0;
    this._typing = null;
    this._blockSplice = null;
    this.logEntries = [];
    this._collabVersion = 0;
    this._joined = false;
    this._unconfirmed = [];
    // Mirrors CollabClient: how many steps have left `_unconfirmed`, and the
    // number of the first one collabSendable() never returned.
    this._gone = 0;
    this._offered = 0;
    // Counts the changes undo skips: a peer's, and untracked ones.
    this._others = 0;
    this.tables = []; // [{ startLine, rows, cols }, ...] — see file header.
    // Each of OF_DOCUMENT (see page()) as it was said last.
    this._held = {};
    this._feed.reset();
  }

  // toJSON() -> {v: 1, blocks: [...]} and fromJSON(object or JSON text)
  // mirror Editor::snapshot and Editor::load_snapshot. fromJSON throws
  // before anything changes.
  toJSON() {
    return toSnapshot(this._walkEntries());
  }

  fromJSON(json) {
    const s = fromSnapshot(json);
    const canon = (attrs) => canonAttrs(Object.entries(attrs ?? {}));
    this.load(s.text, 0);
    this.pieces = [];
    for (const r of s.runs) {
      if (!r.len) continue;
      this.pieces.push(piece(r.author, r.len, r.marks ?? 0, canon(r.attrs)));
      coalesceAround(this.pieces, this.pieces.length - 2);
    }
    this.kinds = s.kinds;
    this.lineAttrs = s.lineAttrs.map(canon);
    this.tables = s.tables.map((t) => ({
      ...t, attrs: canon(t.attrs), rowAttrs: t.rowAttrs.map(canon), cellAttrs: t.cellAttrs.map(canon),
    }));
    const all = this._walkEntries();
    for (const key of OF_DOCUMENT) this._held[key] = all.find(({ entry }) => entry.attrs[key] !== undefined)?.entry.attrs[key] ?? null;
  }

  // copyOut() -> { next(units), free() } mirrors the core's, in one part.
  copyOut() {
    let left = JSON.stringify(this.toJSON().blocks).slice(1, -1);
    return {
      next() {
        const all = left;
        left = '';
        return all;
      },
      free() {},
    };
  }

  // putBlocks(first, end, json, author, timeMs) and putRuns(block, from, to,
  // runs, author, timeMs) mirror the core's. Peers get the text, as with all
  // that has to do with blocks here.
  putBlocks(first, end, json, author, timeMs) {
    const s = fromSnapshot(json);
    if (typeof json === 'string') json = JSON.parse(json);
    if (!json.blocks.length) s.kinds = [];
    const canon = (attrs) => canonAttrs(Object.entries(attrs ?? {}));
    const count = this.blockCount();
    const total = this.lineStarts.length;
    const lineOf = (index) => (index < count ? lineIndexOf(this.lineStarts, this._flatEntries()[index].pos) : total);
    const [from, to] = [lineOf(first), lineOf(end)];
    const n = s.kinds.length;
    const kept = this.tables.filter((t) => t.startLine < from || t.startLine >= to);
    const tables = [
      ...kept.map((t) => [t, { ...t, startLine: t.startLine + (t.startLine >= to ? n - (to - from) : 0) }]),
      ...s.tables.map((t) => [t, { ...t, startLine: t.startLine + from, attrs: canon(t.attrs), rowAttrs: t.rowAttrs.map(canon), cellAttrs: t.cellAttrs.map(canon) }]),
    ];
    const kinds = [...this.kinds.slice(0, from), ...s.kinds, ...this.kinds.slice(to)];
    const lineAttrs = [...this.lineAttrs.slice(0, from), ...s.lineAttrs.map(canon), ...this.lineAttrs.slice(to)];
    const line = { text: '\n', marks: 0, attrs: {}, author };
    // The newline that goes with the lines is the one after them, but for the
    // last ones of the document.
    const atEnd = to === total;
    let [a, b] = [from < total ? this.lineStarts[from] : this.doc.length, atEnd ? this.doc.length : this.lineStarts[to]];
    const runs = [];
    let at = 0;
    for (const r of s.runs) runs.push({ ...r, text: s.text.slice(at, (at += r.len)) });
    if (!n) {
      if (atEnd) a = Math.max(0, a - 1);
    } else if (!atEnd) runs.push(line);
    else if (from === total) runs.unshift(line);
    this._replaceRuns(a, b, runs, author, timeMs, { kinds, lineAttrs, tables });
  }

  putRuns(block, from, to, runs, author, timeMs) {
    const { pos } = this._flatEntries()[block];
    this._replaceRuns(pos + from, pos + to, runs, author, timeMs);
  }

  // `state` is what the lines are afterwards, by default what they were: an
  // edit that empties a table for a moment would take it away.
  _replaceRuns(a, b, runs, author, timeMs, state = null) {
    const now = () => ({ kinds: this.kinds.slice(), lineAttrs: this.lineAttrs.slice(), tables: this.tables.map((t) => [t, { ...t }]) });
    const was = now();
    this.beginUndoGroup();
    this._pushUndo({ kind: 'table', on: 'undo', state: was });
    if (b > a) this.applyEdit(a, b, '', author, timeMs, 0, {});
    for (const r of runs) {
      this.applyEdit(a, a, r.text, r.author, timeMs, r.marks ?? 0, r.attrs ?? {});
      a += r.text.length;
    }
    this._putState(state ?? was);
    this._pushUndo({ kind: 'table', on: 'redo', state: now() });
    this.endUndoGroup();
    this._clearRedo();
  }

  // The kinds, attributes and tables of all lines. A peer's edit since then can
  // have left another number of them, and then what is there stays.
  _putState({ kinds, lineAttrs, tables }) {
    if (kinds.length === this.lineStarts.length) {
      this.kinds = kinds.slice();
      this.lineAttrs = lineAttrs.slice();
      this.tables = tables.map(([t, shape]) => Object.assign(t, shape));
    }
    this._blockSplice = null;
    return -1;
  }

  // Mirrors Editor::clear_history: undo and redo go, unconfirmed steps stay.
  clearHistory() {
    if (this._groupDepth > 0) this._feed.end();
    this.undoStack = [];
    this.redoStack = [];
    this._pendingGroup = null;
    this._groupDepth = 0;
    this._typing = null;
  }

  undoIsExact() {
    return !this._historyShifted;
  }

  canUndo() {
    return this.undoStack.length > 0 || !!this._pendingGroup?.length;
  }

  canRedo() {
    return this.redoStack.length > 0;
  }

  undoStep() {
    if (this._pendingGroup?.length) return this._nextStep;
    return this.undoStack[this.undoStack.length - 1]?.id ?? 0;
  }

  redoStep() {
    return this.redoStack[this.redoStack.length - 1]?.id ?? 0;
  }

  // Start a transaction: records pushed by applyEdit/toggleMark until the
  // matching endUndoGroup() coalesce into one undo/redo group. Nestable.
  beginUndoGroup() {
    // The outermost group is also one application of the change feed.
    if (this._groupDepth === 0) this._feed.begin();
    this._groupDepth++;
    this._typing = null;
    if (!this._pendingGroup) this._pendingGroup = this._startsHere([]);
  }

  // Close the transaction opened by beginUndoGroup().
  endUndoGroup() {
    const open = this._groupDepth > 0;
    if (open) this._groupDepth--;
    if (this._groupDepth === 0) {
      if (this._pendingGroup && this._pendingGroup.length) {
        this._pushGroup(this._pendingGroup);
      }
      this._pendingGroup = null;
      if (open) this._feed.end();
    }
  }

  // Mirrors Editor::end_undo_group_joined: the group is part of the undo step
  // before it.
  endUndoGroupJoined() {
    const made = this._groupDepth === 1 && this._pendingGroup?.length > 0;
    this.endUndoGroup();
    const stack = this.undoStack;
    if (made && stack.length > 1) stack[stack.length - 2].push(...stack.pop());
  }

  // Mirrors Editor::start_typing_run: typing goes on from the text at
  // [from, to), which the last undo entry put in or, when empty, made room for.
  startTypingRun(from, to, author, timeMs) {
    const group = this.undoStack[this.undoStack.length - 1];
    this._typing = from <= to && this._groupDepth === 0 ? { author, kind: 'insert', edge: to, start: from, timeMs, group } : null;
  }

  // Mirrors Editor::begin_untracked: until the matching endUntracked(),
  // edits make no undo entry and clear no redo, and still reach peers, so
  // undo skips a change the user did not make. Nestable.
  beginUntracked() {
    this._untracked++;
    this._historyShifted = true;
  }

  endUntracked() {
    this._untracked = Math.max(0, this._untracked - 1);
  }

  // Mirrors Editor::last_changes: `{ seq, remote, changes: [{ from, delLen,
  // insLen }] }` for the last application that changed the text.
  lastChanges() {
    return this._feed.last();
  }

  changeSeq() {
    this._feed.closed = true;
    return this._feed.seq;
  }

  // Mirrors Editor::map_positions: `positions` as of `sinceSeq`, moved
  // through everything applied since; null when that is out of the window.
  // A negative `assoc` keeps a position before text inserted on it.
  mapPositions(positions, sinceSeq, assoc) {
    return this._feed.map(positions, sinceSeq, assoc < 0);
  }

  // Mirrors Editor::map_carets: a caret stays right behind the text of
  // `author` where a peer has put text in at it.
  mapCarets(carets, sinceSeq, author) {
    const ahead = this._feed.map(carets, sinceSeq, true);
    const behind = this._feed.map(carets, sinceSeq, false);
    if (!ahead || !behind) return null;
    const stays = (a, b) => a < b && this._authorAt(a - 1) === author && this._authorAt(a) !== author;
    return ahead.map((a, i) => (stays(a, behind[i]) ? a : behind[i]));
  }

  // Mirrors Editor::changes_since.
  changesSince(seq) {
    return this._feed.since(seq);
  }

  _clearRedo() {
    if (this._untracked === 0) this.redoStack.length = 0;
  }

  // Record one edit/mark entry onto the current group (or a fresh singleton
  // group, ungrouped).
  _pushUndo(entry, whole = null) {
    if (this._untracked > 0) {
      // Not the user's: the stacks only move over it, as over a peer's.
      this._others++;
      if (entry.kind === 'edit') this._shiftHistory(entry.from, entry.deletedText.length, entry.insertedText.length, whole);
      return;
    }
    if (this._pendingGroup) this._pendingGroup.push(entry);
    else this._pushGroup(this._startsHere([entry]));
  }

  // Notes on `group` where the steps it is about to make start.
  _startsHere(group) {
    group.start = this._gone + this._unconfirmed.length;
    group.others = this._others;
    return group;
  }

  // Runs `replay`, which undoes or redoes `group`. If the steps it takes back
  // never left for the server, they and its own are forgotten, as the core
  // forgets them.
  _replay(group, replay) {
    const { start, others } = group;
    const unsent = others === this._others && start >= Math.max(this._offered, this._gone);
    this._startsHere(group);
    replay();
    if (!unsent) return;
    this._unconfirmed.length = start - this._gone;
    group.start = -1;
  }

  // Moves every position the undo and redo entries hold over a change that
  // is not theirs. Bias to the right: the other text wins position ties,
  // matching the Rust `ChangeSet::map` tie-break. But what an entry puts back
  // right behind text of its own author goes ahead of text of `peer`.
  // `whole` is the undo entry that took the text into its own (see
  // _absorbUntracked), if any: it and the entries under it are over documents
  // without that text.
  _shiftHistory(from, delLen, insLen, whole = null, peer = null) {
    const remap = (pos) => mapPos(pos, from, delLen, insLen, 'right');
    const remapStart = (pos) => mapPos(pos, from, delLen, insLen, 'left');
    const shift = (e, takesOut) => {
      const goesOn = peer !== null && e.own && peer !== e.author && !takesOut;
      if (e.own && e.from > from && e.from <= from + delLen) e.own = false;
      remapEntry(e, goesOn ? remapStart : remap, remapStart);
    };
    for (const group of this.redoStack) for (const e of group) shift(e, e.deletedText);
    // An open group's own entries shift too.
    for (const group of [this._pendingGroup || [], ...this.undoStack.slice().reverse()]) {
      for (let i = group.length - 1; i >= 0; i--) {
        if (group[i] === whole) return;
        shift(group[i], group[i].insertedText);
      }
    }
  }

  // Text an untracked edit puts strictly inside what an undo entry put in
  // goes with it, as in the core. Called before the edit; returns the entry
  // that took it, or null. `at` is `from` as each entry's own document has it.
  _absorbUntracked(from, to, text) {
    if (!text) return null;
    let at = from;
    for (const group of [this._pendingGroup || [], ...this.undoStack.slice().reverse()]) {
      for (let i = group.length - 1; i >= 0; i--) {
        const e = group[i];
        if (e.kind !== 'edit') continue;
        const end = e.from + e.insertedText.length;
        const upTo = at + (to - from);
        if (e.from < at && upTo < end) {
          const [a, b] = [at - e.from, upTo - e.from];
          if (e.insertedText.slice(a, b) !== this.doc.slice(from, to)) return null;
          e.insertedText = e.insertedText.slice(0, a) + text + e.insertedText.slice(b);
          return e;
        }
        if (at >= end) at += e.deletedText.length - e.insertedText.length;
        else if (upTo > e.from) return null;
      }
    }
    return null;
  }

  // Ids mirror treapwriter-core's History: one per recorded group, kept through
  // undo and redo.
  _pushGroup(group) {
    group.id = this._nextStep++;
    this.undoStack.push(group);
    this._trimUndo();
  }

  // An open group's entries sit above the top of undoStack, so an undo/redo
  // inside the group must see them first: move them onto undoStack as their
  // own group and keep the group open (mirrors treapwriter-core's
  // History::seal_pending).
  _sealPendingGroup() {
    if (this._pendingGroup && this._pendingGroup.length) {
      this._pushGroup(this._pendingGroup);
      this._pendingGroup = this._startsHere([]);
    }
  }

  // As the wasm binding and Doc::snap take a position: a negative one wraps to
  // the end of the document, and one inside a surrogate pair is before it.
  _snap(pos) {
    pos = Math.min(pos >>> 0, this.doc.length);
    const inPair = /[\uD800-\uDBFF]/.test(this.doc[pos - 1] ?? '') && /[\uDC00-\uDFFF]/.test(this.doc[pos] ?? '');
    return inPair ? pos - 1 : pos;
  }

  // The core does not turn a range given backwards round: it is empty.
  _clampRange(from, to) {
    from = this._snap(from);
    return [from, Math.max(from, this._snap(to))];
  }

  // `undoesLift` puts back whole lines whose deletion moved a table up
  // (reported as `liftedTable`): without it, lines inserted at a table's
  // start become its cells.
  _spliceDocAndPieces(from, to, text, insertRuns, undoesLift = false) {
    const deletedText = this.doc.slice(from, to);
    const { deletedSpans } = spliceRuns(this.pieces, from, to, deletedText, insertRuns);
    // Must run before spliceLineStarts mutates this.lineStarts — see spliceKinds.
    const endLine = lineIndexOf(this.lineStarts, to);
    const dropsLines = to > from && text === '' && from === this.lineStarts[lineIndexOf(this.lineStarts, from)];
    let liftedTable = false;
    const linesBefore = this.lineStarts.length;
    const docLenBefore = this.doc.length;
    // Snapshot each table's own CHARACTER range — [start, end], both
    // inclusive of the table's own boundary/separator characters — against
    // the PRE-edit `this.lineStarts`/doc length, before spliceLineStarts
    // mutates the array in place below. `end` is the position of the
    // table's own trailing separator (one less than the next line's start),
    // not that next line's start itself: islandCharRange deliberately stops
    // ONE SHORT of consuming it (leaving it for whatever follows to inherit
    // as ITS OWN opening token — see view.js's doc comment), so a delete
    // that removes exactly a table's islandCharRange never reaches past
    // this `end` either — using the next line's start instead would make a
    // real full-table delete (Task 6 hand-off's own probe/case 4) fail to
    // register as "fully consumed" (see mock.test.mjs's registry tests).
    const tableRanges = this.tables.map((t) => {
      const afterLine = t.startLine + t.rows * t.cols;
      return {
        t,
        start: this.lineStarts[t.startLine],
        end: afterLine < linesBefore ? this.lineStarts[afterLine] - 1 : docLenBefore,
      };
    });
    spliceKinds(this.kinds, this.lineStarts, from, to, text);
    spliceLineAttrs(this.lineAttrs, this.lineStarts, from, to, text);
    const newDoc = this.doc.slice(0, from) + text + this.doc.slice(to);
    spliceLineStarts(this.lineStarts, newDoc, from, to, text.length);
    this.doc = newDoc;
    this._feed.record(from, to - from, text.length);
    if (to > from || text.length) this._touched.push([from, to - from, text.length]);
    // Table registrations: shift ones that live entirely after the edited
    // region by the same line-count delta the edit produced (mirrors
    // spliceLineStarts's own shift-in-place trick), and DROP ones whose
    // whole character range was consumed by an ACTUAL deletion (`to > from`
    // — a zero-width edit, e.g. typing inside a cell, never drops anything,
    // regardless of where it lands) that starts at or before the table's
    // own start and ends at or after the table's own end. Char-range based,
    // not line-index based (Task 6 review fix wave): a line-index-only
    // check can't distinguish "this edit deleted the table's own lines"
    // from "this edit is a zero-width insert that merely LANDS on the
    // table's one-and-only line" (a 1x1 table's sole cell) — the latter
    // must never drop the registration. _flatEntries() keys purely off
    // startLine, so leaving a stale entry in place after a genuine full
    // removal would "ghost" a TABLE/ROW/CELL wrapper onto whatever
    // unrelated line ends up at that startLine post-edit (Task 6 hand-off:
    // this is what made blockAt non-monotonic past a deleted table before
    // that fix). A table only PARTIALLY overlapping the edited region (some
    // but not all of its lines touched) is a separate, pre-existing gap —
    // see file header — and is deliberately left untouched here, same as
    // before this fix: only whole-table containment is handled.
    const lineDelta = this.lineStarts.length - linesBefore;
    if (this.tables.length) {
      const kept = [];
      for (const { t, start, end } of tableRanges) {
        if (to > from && from <= start && to >= end) {
          // Fully consumed by an actual deletion: drop. A delete from the
          // table's own start keeps its first line, now outside any table.
          if (from === start) this.kinds[t.startLine] = BLOCK_KINDS.PARAGRAPH;
          continue;
        }
        const lifted = to === start && (dropsLines || undoesLift);
        if (lifted) liftedTable = true;
        if (lineDelta !== 0 && (t.startLine > endLine || lifted)) t.startLine += lineDelta; // entirely after: shift
        kept.push(t);
      }
      this.tables = kept;
    }
    return { deletedSpans, deletedText, liftedTable };
  }

  _afterCommit(from, delLen, insText, author, timeMs, deletedTextForPreview, insAttrs) {
    this._blockSplice = null;
    const change = { kind: 'edit', from, delLen, ins: insText, gone: deletedTextForPreview, author, timeMs };
    change.own = this._authorAt(from - 1) === author;
    // Peers set the inserted text's valued marks from this, as the core's
    // follow-up MarkAttr steps do, rather than inheriting their own.
    if (insAttrs && insText.length) change.attrs = insAttrs;
    this._unconfirmed.push(change);
    this.logEntries.push({
      kind: 'edit',
      author,
      timeMs,
      from,
      insLen: insText.length,
      delLen,
      preview: makePreview(insText, deletedTextForPreview),
    });
  }

  _afterMarkCommit(from, to, mark, on, author, timeMs) {
    this._blockSplice = null;
    this._unconfirmed.push({ kind: 'mark', from, to, mark, on, author, timeMs });
    this.logEntries.push({ kind: 'mark', author, timeMs, from, to, mark, on, preview: markPreview(mark, on) });
  }

  // Sets/clears a single bit uniformly over [from, to); authors and other bits
  // untouched. No history/log/collab bookkeeping — callers (toggleMark, undo,
  // redo, collabReceive) each decide what to record.
  _applyMarkBit(from, to, mark, on) {
    if (to <= from) return;
    this._touched.push([from, to - from, to - from]);
    const idxFrom = ensureBoundary(this.pieces, from);
    const idxTo = ensureBoundary(this.pieces, to);
    for (let i = idxFrom; i < idxTo; i++) {
      const p = this.pieces[i];
      if (p.dead) continue;
      p.marks = on ? p.marks | mark : p.marks & ~mark;
    }
    // Right boundary first: its splice (on merge) only ever removes an element at
    // idxTo, which is always > idxFrom - 1, so it can't invalidate the left index.
    coalesceAround(this.pieces, idxTo - 1);
    coalesceAround(this.pieces, idxFrom - 1);
  }

  // Run-length-encodes ONE bit's boolean value over [from, to) (live pieces only),
  // for capturing invert data before a toggle mutates it.
  _captureMarkRuns(from, to, mark) {
    const idxFrom = ensureBoundary(this.pieces, from);
    const idxTo = ensureBoundary(this.pieces, to);
    const runs = [];
    for (let i = idxFrom; i < idxTo; i++) {
      const p = this.pieces[i];
      if (p.dead) continue;
      const bit = (p.marks & mark) !== 0;
      const last = runs[runs.length - 1];
      if (last && last[1] === bit) last[0] += p.len;
      else runs.push([p.len, bit]);
    }
    return runs;
  }

  _restoreMarkRuns(from, mark, runs) {
    let pos = from;
    for (const [len, bit] of runs) {
      this._applyMarkBit(pos, pos + len, mark, bit);
      pos += len;
    }
  }

  // Sets (or with null removes) valued mark `key` uniformly over [from, to);
  // authors, bits and other keys untouched. No bookkeeping, like
  // _applyMarkBit. Re-coalesces the whole range so pieces end up split the
  // same way whatever order peers applied their changes in (docHash reads
  // pieces raw).
  _applyAttr(from, to, key, value) {
    if (to <= from) return;
    this._touched.push([from, to - from, to - from]);
    const idxFrom = ensureBoundary(this.pieces, from);
    const idxTo = ensureBoundary(this.pieces, to);
    for (let i = idxFrom; i < idxTo; i++) {
      const p = this.pieces[i];
      if (p.dead) continue;
      const next = withAttr(p.attrs, key, value);
      if (next) p.attrs = next;
      else delete p.attrs;
    }
    for (let i = idxTo - 1; i >= idxFrom - 1; i--) coalesceAround(this.pieces, i);
  }

  // `[len, value]` runs of valued mark `key` over live [from, to): the
  // undo data for a setMarkAttr.
  _captureAttrRuns(from, to, key) {
    const runs = [];
    let [i, live] = nearestTo(this.pieces, from);
    for (; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      if (p.dead) continue;
      const s = Math.max(live, from);
      const e = Math.min(live + p.len, to);
      live += p.len;
      if (e > s) {
        const v = attrOf(p.attrs, key);
        const last = runs[runs.length - 1];
        if (last && last[1] === v) last[0] += e - s;
        else runs.push([e - s, v]);
      }
      if (live >= to) break;
    }
    return runs;
  }

  _attrsAtUnit(unit) {
    let live = 0;
    for (const p of this.pieces) {
      if (p.dead) continue;
      if (live + p.len > unit) return p.attrs;
      live += p.len;
    }
    return undefined;
  }

  // Valued marks an insert at [from, to) inherits (core: inherit_attrs):
  // the character left of `from` decides, or right of `to` at a line start;
  // a link only carries when the characters on both sides share it, and a
  // suggested deletion never does. A newline is a block boundary, not a
  // character, on either side.
  _inheritAttrs(from, to) {
    const left = from > 0 && this.doc.charCodeAt(from - 1) !== 10;
    const right = to < this.doc.length && this.doc.charCodeAt(to) !== 10;
    if (!left && !right) return undefined;
    const main = left ? this._attrsAtUnit(from - 1) : this._attrsAtUnit(to);
    const other = left && right ? this._attrsAtUnit(to) : undefined;
    const kept = Object.entries(main || {}).filter(
      ([k, v]) => markAttrInherited(k) && (markAttrInclusive(k) || attrOf(other, k) === v),
    );
    return canonAttrs(kept);
  }

  _afterMarkAttrCommit(from, to, key, value, author, timeMs) {
    this._blockSplice = null;
    this._unconfirmed.push({ kind: 'markAttr', from, to, key, value, author, timeMs });
    this.logEntries.push({ kind: 'mark', author, timeMs, from, to, preview: attrPreview(key, value, '+') });
  }

  // `attrs`: undefined/null inherits valued marks as markAttrsAt reports;
  // an object gives them exactly, minus keys and values setMarkAttr would
  // refuse.
  applyEdit(from, to, text, authorId, timeMs, marks, attrs) {
    [from, to] = this._clampRange(from, to);
    const effMarks = marks === undefined || marks === -1 ? this._inheritMarks(from, to) : marks | 0;
    if (attrs !== undefined && attrs !== null && typeof attrs !== 'object') {
      throw new TypeError('applyEdit: attrs must be an object of strings');
    }
    const effAttrs =
      attrs === undefined || attrs === null
        ? this._inheritAttrs(from, to)
        : canonAttrs(Object.entries(attrs).filter(([k, v]) => typeof v === 'string' && markAttrAllowed(k, v)));
    if (from === to && !text) return this.doc.length;
    const insertRuns = text.length ? [piece(authorId, text.length, effMarks, effAttrs)] : [];
    // Lines whose opening newline sits in [from, to): spliceKinds drops their
    // kinds, so undo needs them back (the core's deletion_restore_steps).
    const firstLine = lineIndexOf(this.lineStarts, from);
    const lastLine = lineIndexOf(this.lineStarts, to);
    const deletedKinds = this.kinds.slice(firstLine + 1, lastLine + 1);
    const deletedLineAttrs = this.lineAttrs.slice(firstLine + 1, lastLine + 1);
    const whole = this._untracked > 0 ? this._absorbUntracked(from, to, text) : null;
    if (this._untracked > 0 && to > from && !whole) this._dropDeletedFromHistory(from, to);
    const { deletedSpans, deletedText, liftedTable } = this._spliceDocAndPieces(from, to, text, insertRuns);
    this._pushUndo({
      kind: 'edit',
      from,
      insertedText: text,
      insertedMarks: effMarks,
      insertedAttrs: effAttrs,
      deletedText,
      deletedSpans,
      deletedKinds,
      deletedLineAttrs,
      liftedTable,
      author: authorId,
      timeMs,
      own: this._authorAt(from - 1) === authorId,
    }, whole);
    this._clearRedo();
    // An untracked edit recorded nothing, so there is no entry to merge; the
    // user's typing run goes on around it as around a peer's edit.
    if (this._untracked > 0) this._rebaseTypingRun(from, to - from, text.length);
    else if (this._groupDepth > 0) this._typing = null;
    else this._coalesceTyping(from, to, text, deletedText, authorId, timeMs);
    this._afterCommit(from, to - from, text, authorId, timeMs, deletedText, effAttrs);
    return this.doc.length;
  }

  // toggle_mark(from, to, mark, on, author, timeMs) — spec §10.5. Sets/clears ONE
  // bit over a non-empty range; captures the bit's prior runs for undo/invert.
  // Setting subscript clears superscript first (and the reverse), in the
  // same undo press, as the core does.
  // Returns false, changing nothing, when `mark` is 0 or has a bit that is
  // no mark; true otherwise, also when the range is empty once clamped.
  toggleMark(from, to, mark, on, author, timeMs) {
    [from, to] = this._clampRange(from, to);
    mark = mark | 0;
    on = !!on;
    if (!mark || mark & ~ALL_MARKS) return false;
    if (from >= to) return true;
    const other = EXCLUDED_BY[mark];
    this.beginUndoGroup();
    if (on && other && this._captureMarkRuns(from, to, other).some(([, bit]) => bit)) {
      this._toggleMarkBit(from, to, other, false, author, timeMs);
    }
    this._toggleMarkBit(from, to, mark, on, author, timeMs);
    this.endUndoGroup();
    return true;
  }

  _toggleMarkBit(from, to, mark, on, author, timeMs) {
    const prevRuns = this._captureMarkRuns(from, to, mark);
    this._applyMarkBit(from, to, mark, on);
    this._pushUndo({ kind: 'mark', from, to, mark, on, prevRuns, author, timeMs });
    this._clearRedo();
    this._typing = null;
    this._afterMarkCommit(from, to, mark, on, author, timeMs);
  }

  // Who wrote the unit at `pos`, or null.
  _authorAt(pos) {
    if (pos < 0) return null;
    let live = 0;
    for (const p of this.pieces) {
      if (p.dead) continue;
      if (live + p.len > pos) return p.author;
      live += p.len;
    }
    return null;
  }

  // marksAt(pos) -> number, mirrors Editor::marks_at: the marks of the
  // character left of `pos`, at the start of a line those of the one right of
  // it. The newline is a block boundary, whose own marks are no text's.
  marksAt(pos) {
    pos = this._snap(pos);
    return this._inheritMarks(pos, pos);
  }

  _inheritMarks(from, to) {
    const isText = (unit) => unit >= 0 && unit < this.doc.length && this.doc.charCodeAt(unit) !== 10;
    const probe = isText(from - 1) ? from - 1 : isText(to) ? to : -1;
    if (probe < 0) return 0;
    let live = 0;
    for (const p of this.pieces) {
      if (p.dead) continue;
      if (live + p.len > probe) return p.marks | 0;
      live += p.len;
    }
    return 0;
  }

  // setMarkAttr(from, to, key, value|null, author, timeMs) — mirrors
  // Editor::set_mark_attr: one valued mark (link, color, highlight, font,
  // size) over [from, to) as one undo press. Returns false, changing
  // nothing, for an unknown key or an invalid value; true otherwise, also
  // when the range already had the value or is empty once clamped.
  setMarkAttr(from, to, key, value, author, timeMs) {
    [from, to] = this._clampRange(from, to);
    value = value ?? null;
    if (!markAttrAllowed(key, value)) return false;
    if (from >= to) return true;
    const prevRuns = this._captureAttrRuns(from, to, key);
    if (prevRuns.every(([, v]) => v === value)) return true;
    this._applyAttr(from, to, key, value);
    this._pushUndo({ kind: 'markAttr', from, to, key, value, prevRuns, author, timeMs });
    this._clearRedo();
    this._typing = null;
    this._afterMarkAttrCommit(from, to, key, value, author, timeMs);
    return true;
  }

  // markAttrsAt(pos) -> { key: value } — the valued marks text typed at
  // `pos` takes on; a link only strictly inside it.
  markAttrsAt(pos) {
    pos = this._snap(pos);
    return { ...this._inheritAttrs(pos, pos) };
  }

  // Reverses one recorded entry (restoring its pre-edit state); returns the
  // caret position. Shared by undo()'s per-group loop.
  _applyUndoEntry(entry) {
    if (entry.kind === 'table') return entry.on === 'undo' ? this._restoreTable(entry) : -1;
    if (entry.kind === 'blockKind') return this._setKindRaw(entry.pos, entry.prev);
    if (entry.kind === 'blockAttr') {
      this._setBlockAttrRaw(entry, entry.prev);
      return this._blockAttrCaret(entry);
    }
    if (entry.kind === 'markAttr') {
      // Like a mark's undo: each prior run goes to peers as its own uniform
      // step.
      let pos = entry.from;
      const timeMs = Date.now();
      for (const [len, value] of entry.prevRuns) {
        this._applyAttr(pos, pos + len, entry.key, value);
        this._unconfirmed.push({ kind: 'markAttr', from: pos, to: pos + len, key: entry.key, value, author: entry.author, timeMs });
        pos += len;
      }
      this._blockSplice = null;
      const preview = attrPreview(entry.key, null, '+');
      this.logEntries.push({ kind: 'mark', author: entry.author, timeMs, from: entry.from, to: entry.to, preview });
      return entry.to;
    }
    if (entry.kind === 'mark') {
      this._restoreMarkRuns(entry.from, entry.mark, entry.prevRuns);
      // Mixed prior runs are not one wire {mark, on} step, so peers get one
      // uniform step per run, as the core sends them. One log entry covers
      // the whole undo.
      const timeMs = Date.now();
      let pos = entry.from;
      for (const [len, bit] of entry.prevRuns) {
        const step = { from: pos, to: pos + len, mark: entry.mark, on: bit };
        this._unconfirmed.push({ kind: 'mark', ...step, author: entry.author, timeMs });
        pos += len;
      }
      this.logEntries.push({
        kind: 'mark',
        author: entry.author,
        timeMs: Date.now(),
        from: entry.from,
        to: entry.to,
        mark: entry.mark,
        on: !entry.on,
        preview: `${MARK_NAMES[entry.mark] ?? entry.mark} undone`,
      });
      return entry.to;
    }
    const to = entry.from + entry.insertedText.length;
    this._spliceDocAndPieces(entry.from, to, entry.deletedText, entry.deletedSpans, entry.liftedTable);
    // CELL stays a paragraph: undo never re-registers the table in
    // `this.tables`, and a CELL line outside one has no ROW to sit in.
    const head = lineIndexOf(this.lineStarts, entry.from);
    (entry.deletedKinds || []).forEach((k, i) => {
      if (k !== BLOCK_KINDS.CELL) this.kinds[head + 1 + i] = k;
    });
    (entry.deletedLineAttrs || []).forEach((a, i) => {
      this.lineAttrs[head + 1 + i] = a;
    });
    this._afterCommit(entry.from, entry.insertedText.length, entry.deletedText, entry.author, Date.now(), entry.insertedText);
    return entry.from + entry.deletedText.length;
  }

  // Re-applies one recorded entry (its original forward effect); returns the
  // caret position. Shared by redo()'s per-group loop.
  _applyRedoEntry(entry) {
    if (entry.kind === 'table') return entry.on === 'redo' ? this._restoreTable(entry) : -1;
    if (entry.kind === 'blockKind') return this._setKindRaw(entry.pos, entry.value);
    if (entry.kind === 'blockAttr') {
      this._setBlockAttrRaw(entry, entry.value);
      return this._blockAttrCaret(entry);
    }
    if (entry.kind === 'markAttr') {
      this._applyAttr(entry.from, entry.to, entry.key, entry.value);
      this._afterMarkAttrCommit(entry.from, entry.to, entry.key, entry.value, entry.author, Date.now());
      return entry.to;
    }
    if (entry.kind === 'mark') {
      this._applyMarkBit(entry.from, entry.to, entry.mark, entry.on);
      this._afterMarkCommit(entry.from, entry.to, entry.mark, entry.on, entry.author, Date.now());
      return entry.to;
    }
    const to = entry.from + entry.deletedText.length;
    const insertRuns = entry.insertedText.length
      ? [piece(entry.author, entry.insertedText.length, entry.insertedMarks | 0, entry.insertedAttrs)]
      : [];
    this._spliceDocAndPieces(entry.from, to, entry.insertedText, insertRuns);
    const now = Date.now();
    this._afterCommit(entry.from, entry.deletedText.length, entry.insertedText, entry.author, now, entry.deletedText, entry.insertedAttrs);
    return entry.from + entry.insertedText.length;
  }

  // Undoes the most recent group as one unit: entries within a group replay
  // back-to-front (last-applied first), same as a plain LIFO stack one level
  // up. The same group (its entries are reusable in either direction) moves
  // to redoStack unchanged.
  undo() {
    this._typing = null;
    this._blockSplice = null;
    this._sealPendingGroup();
    const group = this.undoStack.pop();
    if (!group) return -1;
    let caret = -1;
    this._feed.begin();
    this._replay(group, () => {
      for (let i = group.length - 1; i >= 0; i--) caret = this._applyUndoEntry(group[i]);
    });
    this._putHeldBack();
    this._feed.end();
    this.redoStack.push(group);
    return caret;
  }

  // Redoes the most recently undone group: entries replay front-to-back (the
  // order they were originally applied), then the group moves back to
  // undoStack unchanged.
  redo() {
    this._typing = null;
    this._blockSplice = null;
    this._sealPendingGroup();
    const group = this.redoStack.pop();
    if (!group) return -1;
    let caret = -1;
    this._feed.begin();
    this._replay(group, () => {
      for (const entry of group) caret = this._applyRedoEntry(entry);
    });
    this._putHeldBack();
    this._feed.end();
    this.undoStack.push(group);
    this._trimUndo();
    return caret;
  }

  len() {
    return this.doc.length;
  }

  // Mirrors Editor::insert_blocks: a paragraph for each line of `text`, behind
  // the block at `pos` or the table that is in.
  insertBlocks(pos, text, author, timeMs) {
    let line = lineIndexOf(this.lineStarts, clamp(pos | 0, 0, this.doc.length));
    const table = this.tables.find((t) => line >= t.startLine && line < t.startLine + t.rows * t.cols);
    if (table) line = table.startLine + table.rows * table.cols - 1;
    const at = line + 1 < this.lineStarts.length ? this.lineStarts[line + 1] - 1 : this.doc.length;
    this.beginUndoGroup();
    this.applyEdit(at, at, `\n${text}`, author, timeMs, 0, {});
    const [from, to] = [at + 1, at + 1 + text.length];
    this.setBlockKind(from, to, BLOCK_KINDS.PARAGRAPH, author, timeMs);
    for (let l = line + 1; l <= line + text.split('\n').length; l++) {
      for (const key of Object.keys(this.lineAttrs[l] ?? {})) this.setBlockAttr(this.lineStarts[l], this.lineStarts[l], key, null, author, timeMs);
    }
    this.endUndoGroup();
    return from;
  }

  // insertTable(pos, rows, cols, author, timeMs) -> number — mirrors the wasm
  // `insertTable` signature. Splices in `rows*cols` empty lines at `pos` via
  // the ordinary edit machinery (so undo/redo/collab position-mapping all
  // keep working unmodified — table lines are just lines), marks them CELL,
  // and registers the table's span in `this.tables` for `_flatEntries()` to
  // synthesize TABLE/ROW wrapper entries around. See file header for the
  // "known simplifications" this trades away.
  insertTable(pos, rows, cols, author, timeMs) {
    rows = Math.max(1, rows | 0);
    cols = Math.max(1, cols | 0);
    pos = clamp(pos | 0, 0, this.doc.length);
    const n = rows * cols;
    const startLine = lineIndexOf(this.lineStarts, pos);
    const t = { startLine, rows, cols };
    // The line at `pos` becomes the first cell, which undoing the edit alone
    // would leave as a cell outside any table.
    this._tableOp(t, () => {
      this.applyEdit(pos, pos, '\n'.repeat(n - 1), author, timeMs);
      for (let l = startLine; l < startLine + n; l++) this.kinds[l] = BLOCK_KINDS.CELL;
      // The core builds a table's blocks without the Enter rule, so its new
      // cells carry nothing over from the paragraph it was inserted into.
      for (let l = startLine + 1; l < startLine + n; l++) this.lineAttrs[l] = undefined;
      this.tables.push(t);
    });
    return this.doc.length;
  }

  // Rebuilds the full flat block-entry sequence in document order — the same
  // shape `Editor::blocks` reports in the real core: every table contributes
  // 1 TABLE (depth 0) + per row a ROW (depth 1) + per cell a CELL (depth 2,
  // backed by a real line) immediately followed by a synthesized PARAGRAPH
  // duplicate (depth 3, same text — mirrors the real core's "container text
  // includes descendant text" behavior for a cell with exactly one child
  // paragraph). Non-table lines stay a single depth-0 entry each, exactly as
  // before tables existed. Rescans every line on each call — see file header.
  _flatEntries() {
    return this._walkEntries().map(({ entry }) => entry);
  }

  // `_flatEntries` with, beside each entry, where its block attributes live
  // (`target`): a line, or a table registration's own, row or cell slot.
  _walkEntries() {
    const out = [];
    const total = this.lineStarts.length;
    const rows = this._rows(0, total);
    const add = (kind, text, spans, depth, pos, target) => {
      const attrs = { ...this._targetAttrs(target) };
      out.push({ entry: { kind, text, spans, depth, pos, attrs }, target });
    };
    let l = 0;
    while (l < total) {
      const table = this.tables.find((t) => t.startLine === l);
      if (table) {
        const n = table.rows * table.cols;
        const cellRows = rows.slice(l, l + n);
        // A container's text is all of the text in it, as in the core.
        const inside = (from, to) => cellRows.slice(from, to).map((c) => c.text).join('');
        add(BLOCK_KINDS.TABLE, inside(0, n), [], 0, this.lineStarts[l], { table, slot: 'table' });
        let ci = 0;
        for (let r = 0; r < table.rows; r++) {
          const rowLine = Math.min(l + r * table.cols, total - 1);
          add(BLOCK_KINDS.ROW, inside(r * table.cols, (r + 1) * table.cols), [], 1, this.lineStarts[rowLine], { table, slot: 'row', idx: r });
          for (let c = 0; c < table.cols; c++) {
            const line = Math.min(l + ci, total - 1);
            const cr = cellRows[ci];
            const text = cr ? cr.text : '';
            const spans = cr ? cr.spans : [];
            add(BLOCK_KINDS.CELL, text, spans, 2, this.lineStarts[line], { table, slot: 'cell', idx: ci });
            add(this._kindIn(line), text, spans, 3, this.lineStarts[line], { line });
            ci++;
          }
        }
        l += n;
        continue;
      }
      const row = rows[l];
      const kind = l >= 0 && l < this.kinds.length ? this.kinds[l] : BLOCK_KINDS.PARAGRAPH;
      add(kind, row.text, row.spans, 0, this.lineStarts[l], { line: l });
      l += 1;
    }
    return out;
  }

  // A table registration only grows `attrs`/`rowAttrs`/`cellAttrs` once
  // one of its containers gets an attribute.
  _targetAttrs(target) {
    if (target.line !== undefined) return this.lineAttrs[target.line];
    const t = target.table;
    if (target.slot === 'table') return t.attrs;
    return (target.slot === 'row' ? t.rowAttrs : t.cellAttrs)?.[target.idx];
  }

  _setTargetAttrs(target, attrs) {
    if (target.line !== undefined) {
      this.lineAttrs[target.line] = attrs;
      return;
    }
    const t = target.table;
    if (target.slot === 'table') t.attrs = attrs;
    else if (target.slot === 'row') (t.rowAttrs ??= [])[target.idx] = attrs;
    else (t.cellAttrs ??= [])[target.idx] = attrs;
  }

  // Maps a real internal line index to its entry index in `_flatEntries()`'s
  // output — the CELL entry if the line is a table cell, otherwise the plain
  // entry (both backed by a real line; TABLE/ROW/PARAGRAPH-duplicate entries
  // never are). Reduces to the identity when there are no tables, so this is
  // backward-compatible with the pre-table "line index == block index" model.
  _entryIndexOfLine(targetLine) {
    let l = 0;
    let idx = 0;
    const total = this.lineStarts.length;
    while (l < total) {
      const table = this.tables.find((t) => t.startLine === l);
      if (table) {
        const n = table.rows * table.cols;
        if (targetLine >= l && targetLine < l + n) {
          const offset = targetLine - l;
          const r = Math.floor(offset / table.cols);
          const c = offset % table.cols;
          return idx + 1 /* TABLE */ + r * (1 + 2 * table.cols) + 1 /* ROW */ + 2 * c;
        }
        idx += 1 + table.rows + 2 * table.rows * table.cols;
        l += n;
        continue;
      }
      if (l === targetLine) return idx;
      idx += 1;
      l += 1;
    }
    return idx;
  }

  // blockCount() -> number — total flat block-entry count (§5), matching the
  // real core once tables are present: 1 line == 1 block only in the
  // no-tables case; each table adds its TABLE + ROW + child-PARAGRAPH entries
  // on top of the cell lines already counted (see `_flatEntries`).
  blockCount() {
    return this._flatEntries().length;
  }

  // blockAt(pos) -> number — index of the (innermost, real-line-backed) block
  // containing content position `pos` (clamped), in the SAME flat entry-index
  // space `blocks()`/`blockCount()` use — required so view.js's pixel/caret
  // math (which freely mixes blockAt() results with blocks() ranges) stays
  // correct once a table exists earlier in the document.
  blockAt(pos) {
    pos = clamp(pos | 0, 0, this.doc.length);
    const line = lineIndexOf(this.lineStarts, pos);
    return this._entryIndexOfLine(line);
  }

  // textContent(from, to) -> string — text of [from, to) with block-boundary
  // sentinels stripped (§5: "no newline characters at all" — line breaks are
  // purely block boundaries, not '\n' content). This mock's internal model
  // uses a real '\n' as that sole boundary marker, so stripping every '\n' in
  // the raw slice is exactly the sentinel-stripping the real core does.
  textContent(from, to) {
    [from, to] = this._clampRange(from, to);
    return this.doc.slice(from, to).replace(/\n/g, '');
  }

  // internal row helper — kept private (not part of the frozen §5 surface);
  // `blocks()` below is the only public caller.
  _rows(fromLine, toLine) {
    fromLine = Math.max(0, fromLine | 0);
    toLine = Math.min(this.lineStarts.length, toLine | 0);
    if (toLine <= fromLine) return [];
    const startPos = this.lineStarts[fromLine];
    const endPos = toLine < this.lineStarts.length ? this.lineStarts[toLine] : this.doc.length;
    const result = [];
    for (let l = fromLine; l < toLine; l++) {
      result.push({
        start: this.lineStarts[l],
        end: l + 1 < this.lineStarts.length ? this.lineStarts[l + 1] : this.doc.length,
        spans: [],
      });
    }
    let live = 0;
    let first = 0;
    for (const p of this.pieces) {
      if (p.dead) continue;
      const pStart = live;
      const pEnd = live + p.len;
      live = pEnd;
      if (pStart >= endPos) break; // pieces are position-ordered; nothing further overlaps
      if (pEnd <= startPos) continue;
      while (first < result.length && result[first].end <= pStart) first++;
      for (let l = first; l < result.length; l++) {
        const line = result[l];
        const ovStart = Math.max(pStart, line.start);
        const ovEnd = Math.min(pEnd, line.end);
        if (ovEnd > ovStart) line.spans.push([ovEnd - ovStart, p.author, p.marks | 0, p.attrs]);
        if (pEnd <= line.end) break;
      }
    }
    return result.map((line) => {
      let text = this.doc.slice(line.start, line.end);
      if (text.endsWith('\n')) text = text.slice(0, -1);
      // Two live pieces of the same (author, marks) can be adjacent in the *live*
      // sequence while separated in the underlying piece array by a tombstone
      // (which is invisible here). Coalesce those back into one run, matching the
      // real treap's `project()` contract ("coalesced same-author runs").
      // A span's fourth element, its valued marks, is only there when it has
      // any, as the wasm build reports them.
      return { text, spans: joinSpans(line.spans) };
    });
  }

  // blockKind(idx) -> number — v0.2 blocks (mirrors BlockKinds::get in the
  // real core): out-of-range reads as paragraph (0). `idx` is in the SAME
  // flat entry-index space as `blockAt()`/`blocks()` (see blockAt's doc
  // comment) — callers like view.js's `activeBlockKind()` chain
  // `blockKind(blockAt(pos))` directly, so this must not diverge from that
  // space once tables are present. Internal callers that already have a real
  // line index (see `_flatEntries`) read `this.kinds[line]` directly instead
  // of going through this method.
  blockKind(idx) {
    const [entry] = this.blocks(idx | 0, (idx | 0) + 1);
    return entry ? entry.kind : BLOCK_KINDS.PARAGRAPH;
  }

  // blocks(fromIdx, toIdx) -> [{kind, text, spans, depth, pos, attrs}, ...] —
  // `pos` is where the block's text starts, `attrs` its block attributes, but
  // for the page (see page()). A
  // line's spans run on over its newline, for toJSON(); the core has no such
  // unit in a block, so they are told without it. A
  // viewport-scoped query (§5), end-exclusive, entry-indexed (see
  // `_flatEntries`/blockAt's doc comment for why this must NOT be line-indexed
  // once tables exist).
  blocks(fromIdx, toIdx) {
    const entries = this._flatEntries();
    fromIdx = Math.max(0, fromIdx | 0);
    toIdx = Math.min(entries.length, toIdx | 0);
    fromIdx = Math.min(fromIdx, toIdx);
    return entries.slice(fromIdx, toIdx).map((entry) => {
      const over = entry.spans.reduce((sum, [len]) => sum + len, 0) - entry.text.length;
      const spans = over > 0 ? entry.spans.map((sp, i, all) => (i === all.length - 1 ? [sp[0] - 1, ...sp.slice(1)] : sp)).filter(([len]) => len) : entry.spans;
      return { ...entry, spans, attrs: told(entry.attrs) };
    });
  }

  // page(), pageSetup(), setPage(page|null, author, timeMs) and
  // keepPage(author, timeMs) mirror those of the core: what is the document's
  // is on a block, and on another one when that goes. Two people who delete the
  // blocks it is on at once are left to the core.
  page() {
    return this._heldNow('page');
  }

  pageSetup() {
    const all = PAGE_SETUP_KEYS.map((key) => [key, this._heldNow(key)]);
    return Object.fromEntries(all.filter(([, value]) => value !== undefined));
  }

  _heldNow(key) {
    const value = this._heldThere(key) ?? this._held[key];
    return value === noneOf(key) ? undefined : value ?? undefined;
  }

  _heldThere(key) {
    return this._walkEntries().find(({ entry }) => entry.attrs[key] !== undefined)?.entry.attrs[key] ?? null;
  }

  setPage(page, author, timeMs) {
    if (page != null) return this._setHeld('page', page, author, timeMs);
    this.beginUndoGroup();
    for (const key of OF_DOCUMENT) this._setHeld(key, null, author, timeMs);
    this.endUndoGroup();
  }

  _setHeld(key, value, author, timeMs) {
    const had = this._heldThere(key) ?? this._held[key];
    if (!blockAttrAllowed(key, value) || (value === null && had == null)) return;
    this.beginUndoGroup();
    this._walkEntries().forEach(({ entry, target }, i) => i && entry.attrs[key] !== undefined && this._setBlockAttr(target, key, null, author, timeMs));
    this._setBlockAttr(this._walkEntries()[0].target, key, value ?? noneOf(key), author, timeMs);
    this.endUndoGroup();
  }

  keepPage(author, timeMs) {
    const gone = Object.entries(this._held).filter(([key, value]) => value != null && this._heldThere(key) === null);
    if (!gone.length) return;
    this.beginUntracked();
    for (const [key, value] of gone) this._setBlockAttr(this._walkEntries()[0].target, key, value, author, timeMs);
    this.endUntracked();
  }

  _putHeldBack() {
    this.keepPage(this.logEntries.at(-1)?.author ?? 0, Date.now());
  }

  // setBlockKind(from, to, kind, author, timeMs) — v0.2 blocks: sets every
  // line touched by [from, to) to `kind` (whole lines, like the real core —
  // see set_block_kind in editor.rs), as one undo press. As in the core, a
  // kind past the last known one is ignored, and table, row or cell sets
  // paragraph: only insertTable builds those.
  setBlockKind(from, to, kind, author, timeMs) {
    [from, to] = this._clampRange(from, to);
    kind = kind | 0;
    if (kind < 0 || kind > BLOCK_KINDS.TASK) return;
    if (kind === BLOCK_KINDS.TABLE || kind === BLOCK_KINDS.ROW || kind === BLOCK_KINDS.CELL) kind = BLOCK_KINDS.PARAGRAPH;
    this._typing = null;
    const l0 = lineIndexOf(this.lineStarts, from);
    const l1 = lineIndexOf(this.lineStarts, to);
    if (l1 > l0) this.beginUndoGroup();
    for (let l = l0; l <= l1; l++) {
      const pos = this.lineStarts[l];
      const value = kind === BLOCK_KINDS.PARAGRAPH && this._tableAtPos(pos) ? BLOCK_KINDS.CELL : kind;
      if (this.kinds[l] === value) continue;
      this._pushUndo({ kind: 'blockKind', pos, value, prev: this.kinds[l], author, timeMs });
      this._clearRedo();
      this._setKindRaw(pos, value);
    }
    if (l1 > l0) this.endUndoGroup();
  }

  // The kind of the text on line `l`: CELL stands for a plain paragraph in a
  // cell, and a cell's heading or list item has its own.
  _kindIn(l) {
    return this.kinds[l] === BLOCK_KINDS.CELL ? BLOCK_KINDS.PARAGRAPH : this.kinds[l] ?? BLOCK_KINDS.PARAGRAPH;
  }

  // Returns where undo and redo put the caret.
  _setKindRaw(pos, kind) {
    this._blockSplice = null;
    this.kinds[lineIndexOf(this.lineStarts, pos)] = kind;
    this._touchLine(pos);
    return pos;
  }

  // setBlockAttr(from, to, key, value|null, author, timeMs) — mirrors
  // Editor::set_block_attr: every line touched by [from, to), one undo
  // press. Unknown keys and invalid values are ignored. Table containers
  // are reached with setBlockAttrAt.
  setBlockAttr(from, to, key, value, author, timeMs) {
    [from, to] = this._clampRange(from, to);
    value = value ?? null;
    if (!blockAttrAllowed(key, value)) return;
    if (isOfDocument(key)) return void this._setHeld(key, value, author, timeMs);
    const l0 = lineIndexOf(this.lineStarts, from);
    const l1 = lineIndexOf(this.lineStarts, to);
    this.beginUndoGroup();
    for (let l = l0; l <= l1; l++) this._setBlockAttr({ line: l }, key, value, author, timeMs);
    this.endUndoGroup();
  }

  // setBlockAttrAt(index, key, value|null, author, timeMs) — one block by
  // flat index, TABLE/ROW/CELL containers included. Returns false, changing
  // nothing, for an unknown key, an invalid value or no such block.
  setBlockAttrAt(index, key, value, author, timeMs) {
    value = value ?? null;
    const found = this._walkEntries()[index | 0];
    if (!found || !blockAttrAllowed(key, value)) return false;
    if (isOfDocument(key)) return this._setHeld(key, value, author, timeMs), true;
    this.beginUndoGroup();
    this._setBlockAttr(found.target, key, value, author, timeMs);
    this.endUndoGroup();
    return true;
  }

  // blockAttrs(index) -> { key: value } for the block at flat `index`.
  blockAttrs(index) {
    const found = this._walkEntries()[index | 0];
    return told((found && this._targetAttrs(found.target)) ?? {});
  }

  // Mirrors Editor::lists_before, counting from the start of the document.
  listsBefore(index, resume = 0) {
    const state = new ListNumbering();
    for (const { entry } of this._walkEntries().slice(0, Math.max(0, index | 0))) {
      if (entry.depth > 0) continue;
      if (![BLOCK_KINDS.BULLET, BLOCK_KINDS.ORDERED, BLOCK_KINDS.TASK].includes(entry.kind)) state.end();
      else state.item(entry.kind, Math.min(Number(entry.attrs.indent ?? 0), 8), entry.attrs.start);
    }
    const out = [];
    for (let level = 0; level < 9; level++) {
      const kind = state.open[level] ?? 0;
      const wanted = kind === BLOCK_KINDS.ORDERED || resume & (1 << level);
      out.push(kind, wanted ? state.last[level] ?? 0 : 0);
    }
    while (out.length && !out.at(-1) && !out.at(-2)) out.length -= 2;
    return out;
  }

  // A line target is recorded by its start position so it follows edits
  // like every other entry; a table slot by reference, as tables never
  // leave this editor (see the file header).
  _setBlockAttr(target, key, value, author, timeMs) {
    const prev = attrOf(this._targetAttrs(target), key);
    if (prev === value) return;
    const entry =
      target.line !== undefined
        ? { kind: 'blockAttr', pos: this.lineStarts[target.line], key, value, prev, author, timeMs }
        : { kind: 'blockAttr', table: target.table, slot: target.slot, idx: target.idx, key, value, prev, author, timeMs };
    this._pushUndo(entry);
    this._setBlockAttrRaw(entry, value);
    this._clearRedo();
    this._typing = null;
  }

  // Applies a blockAttr entry's `key` = `value` and records it for peers
  // (line targets only) and the change log.
  _setBlockAttrRaw(entry, value) {
    const target = entry.pos !== undefined ? { line: lineIndexOf(this.lineStarts, entry.pos) } : entry;
    this._setTargetAttrs(target, withAttr(this._targetAttrs(target), entry.key, value));
    if (isOfDocument(entry.key)) this._held[entry.key] = value;
    this._blockSplice = null;
    this._touchLine(this._blockAttrCaret(entry));
    const timeMs = Date.now();
    if (entry.pos !== undefined) {
      this._unconfirmed.push({ kind: 'blockAttr', pos: entry.pos, key: entry.key, value, author: entry.author, timeMs });
    }
    const preview = attrPreview(entry.key, value, '');
    this.logEntries.push({ kind: 'block', author: entry.author, timeMs, from: this._blockAttrCaret(entry), preview });
  }

  // As the core does for the block's open token: the newline that opens the
  // line at `start`, or the first unit of the document's first line.
  _touchLine(start) {
    const opens = Math.max(0, start - 1);
    const unit = Math.min(1, this.doc.length - opens);
    this._touched.push([opens, unit, unit]);
  }

  _blockAttrCaret(entry) {
    if (entry.pos !== undefined) return entry.pos;
    const { table, slot, idx } = entry;
    const line = slot === 'row' ? idx * table.cols : slot === 'cell' ? idx : 0;
    return this.lineStarts[table.startLine + line] ?? 0;
  }

  text(from, to) {
    [from, to] = this._clampRange(from, to);
    return this.doc.slice(from, to);
  }

  // Valued marks and block attributes only add to the hashed text when
  // present, so documents without them hash as they always did. Neighbours
  // of one style count as one run, as in the core: how edits happened to cut
  // the piece list is not part of the document.
  docHash() {
    const liveSpans = [];
    let extra = '';
    let last = null;
    for (const p of this.pieces) {
      if (p.dead) continue;
      if (last && last.author === p.author && last.marks === p.marks && attrsEq(last.attrs, p.attrs)) {
        liveSpans[liveSpans.length - 1] += p.len;
        continue;
      }
      last = p;
      if (p.attrs) extra += ` ${liveSpans.length / 3}:${attrsKey(p.attrs)}`;
      liveSpans.push(p.author, p.marks | 0, p.len);
    }
    this.lineAttrs.forEach((a, l) => {
      if (a) extra += ` L${l}:${attrsKey(a)}`;
    });
    return hashString(`${this.doc} ${liveSpans.join(',')}${extra}`);
  }

  collabVersion() {
    return this._collabVersion;
  }

  collabJoin(version) {
    this._collabVersion = version;
    this._joined = true;
    this._gone += this._unconfirmed.length;
    this._unconfirmed = [];
    this._offered = this._gone;
  }

  collabJoined() {
    return this._joined || this._collabVersion > 0;
  }

  collabSendable() {
    this._offered = this._gone + this._unconfirmed.length;
    this._joined ||= this._unconfirmed.length > 0;
    return this.collabPending();
  }

  collabPendingCount() {
    return this._unconfirmed.length;
  }

  // Mirrors Editor::collab_pending: a look at collabSendable(), which an undo
  // may still take steps off.
  collabPending() {
    if (this._unconfirmed.length === 0) return null;
    const author = this._unconfirmed[0].author;
    return {
      version: this._collabVersion,
      batch: {
        author,
        changes: this._unconfirmed.map((u) => {
          if (u.kind === 'mark') return { kind: 'mark', from: u.from, to: u.to, mark: u.mark, on: u.on, timeMs: u.timeMs };
          if (u.kind === 'markAttr') {
            return { kind: 'markAttr', from: u.from, to: u.to, key: u.key, value: u.value, timeMs: u.timeMs };
          }
          if (u.kind === 'blockAttr') return { kind: 'blockAttr', pos: u.pos, key: u.key, value: u.value, timeMs: u.timeMs };
          const edit = { kind: 'edit', from: u.from, delLen: u.delLen, ins: u.ins, timeMs: u.timeMs };
          if (u.attrs) edit.attrs = { ...u.attrs };
          return edit;
        }),
      },
    };
  }

  // The core takes an unsent answer to a suggestion back when a peer's
  // opposite one was first. This mock has no such rule: both answers apply.
  noteAnswer() {}

  // Nor that of two people who do the same at one moment only one does it:
  // here what both put in is there twice.
  noteOnce() {}

  takeGivenUp() {
    return [];
  }

  takeUnanswered() {
    return [];
  }

  // Mirrors Editor::last_block_splice: `[first, oldLen, newLen]` for the
  // blocks the last collabReceive changed, null once anything else did.
  lastBlockSplice() {
    return this._blockSplice ? this._blockSplice.slice() : null;
  }

  // Mirrors Editor::touched_since: `[seq, from, oldLen, newLen]`, or `[seq]`
  // when the caller has to read the whole document.
  touchedSince(seq) {
    return this._touched.since(seq);
  }

  collabReceive(batch, own, positions = []) {
    if (own) {
      this._gone += this._unconfirmed.splice(0, batch.changes.length).length;
      this._collabVersion += batch.changes.length;
      this._blockSplice = [0, 0, 0];
      return positions.slice();
    }
    let mapped = positions.slice();
    let splice = null;
    this._others++;
    this._feed.beginRemote();
    for (const change of batch.changes) {
      if (change.kind === 'markAttr') {
        // Folded like a mark, then trimmed to what no unconfirmed local
        // change of the same key covers: those are sequenced after this one,
        // so they win the overlap (the core's last-writer-wins rule).
        const fold = (pos, from) => this._foldThroughUnconfirmed(pos, from, 'left');
        let pieces = [[fold(change.from, 0), fold(change.to, 0)]];
        this._unconfirmed.forEach((u, i) => {
          if (u.kind !== 'markAttr' || u.key !== change.key) return;
          const [lf, lt] = [fold(u.from, i + 1), fold(u.to, i + 1)];
          pieces = pieces.flatMap(([f, t]) => [[f, Math.min(t, lf)], [Math.max(f, lt), t]].filter(([a, b]) => b > a));
        });
        for (const [f, t] of pieces) {
          this._applyAttr(f, t, change.key, change.value);
          const first = this.blockAt(f);
          const n = this.blockAt(Math.max(t, f + 1) - 1) - first + 1;
          splice = composeSplice(splice, [first, n, n]);
        }
        const preview = attrPreview(change.key, change.value, '+');
        this.logEntries.push({ kind: 'mark', author: batch.author, timeMs: change.timeMs, from: change.from, to: change.to, preview });
        continue;
      }
      if (change.kind === 'blockAttr') {
        const pos = this._foldThroughUnconfirmed(change.pos, 0, 'left');
        const line = lineIndexOf(this.lineStarts, pos);
        const shadowed = this._unconfirmed.some(
          (u, i) =>
            u.kind === 'blockAttr' &&
            u.key === change.key &&
            lineIndexOf(this.lineStarts, this._foldThroughUnconfirmed(u.pos, i + 1, 'left')) === line,
        );
        if (!shadowed) this.lineAttrs[line] = withAttr(this.lineAttrs[line], change.key, change.value);
        if (isOfDocument(change.key)) this._held[change.key] = change.value ?? null;
        const idx = this._entryIndexOfLine(line);
        splice = composeSplice(splice, [idx, 1, 1]);
        const preview = attrPreview(change.key, change.value, '');
        this.logEntries.push({ kind: 'block', author: batch.author, timeMs: change.timeMs, from: pos, preview });
        continue;
      }
      if (change.kind === 'mark') {
        // Position-shift only (documented mock limitation, see file header): fold
        // through local unconfirmed *edits* — mark ops never change length, so
        // they're skipped when folding, and never need a remap step themselves.
        let mFrom = change.from;
        let mTo = change.to;
        for (const u of this._unconfirmed) {
          if (u.kind !== 'edit') continue;
          mFrom = mapPos(mFrom, u.from, u.delLen, u.ins.length, 'left');
          mTo = mapPos(mTo, u.from, u.delLen, u.ins.length, 'left');
        }
        this._applyMarkBit(mFrom, mTo, change.mark, change.on);
        const mFirst = this.blockAt(mFrom);
        const mLen = this.blockAt(Math.max(mTo, mFrom + 1) - 1) - mFirst + 1;
        splice = composeSplice(splice, [mFirst, mLen, mLen]);
        this.logEntries.push({
          kind: 'mark',
          author: batch.author,
          timeMs: change.timeMs,
          from: mFrom,
          to: mTo,
          mark: change.mark,
          on: change.on,
          preview: markPreview(change.mark, change.on),
        });
        continue;
      }
      // 1. Take the remote change past our still-unconfirmed local edits, which
      //    the remote author's view didn't know about yet, and those past it.
      const known = this.collabBaseText().slice(change.from, change.from + change.delLen);
      let ops = opsOf(change.from, change.ins, known);
      const rebased = [];
      for (const u of this._unconfirmed) {
        if (u.kind !== 'edit') {
          for (const e of editsOf(ops)) {
            const map = (bias) => (pos) => mapPos(pos, e.from, e.delLen, e.ins.length, bias);
            remapEntry(u, map('right'), map('left'));
          }
          rebased.push(u);
          continue;
        }
        const ours = opsOf(u.from, u.ins, u.gone);
        const [taken, takes] = [swallowed(ours, ops), swallowed(ops, ours)];
        if (taken) {
          rebased.push({ ...u, ...editsOf(taken)[0] });
          ops = [];
        } else if (takes) {
          ops = takes;
        } else {
          // What `u` puts in right behind text of its own author stays there,
          // unless a peer deletes that.
          const own = u.own && batch.author !== u.author;
          const [theirs, left] = own ? crossOps(ours, ops).reverse() : crossOps(ops, ours);
          const loses = editsOf(ops).some((e) => e.from < u.from && u.from <= e.from + e.delLen);
          rebased.push(...editsOf(left).map((e) => ({ ...u, ...e, own: u.own && !loses })));
          ops = theirs;
        }
      }
      this._unconfirmed = rebased;
      for (const { from: mFrom, delLen: mDelLen, ins } of editsOf(ops)) {
        if (mDelLen) this._dropDeletedFromHistory(mFrom, mFrom + mDelLen);
        // 2. Apply it there, attributed to the batch author; inserted text inherits
        //    marks the same way a local insert would (marksAt at the mapped point).
        const effMarks = ins.length ? this.marksAt(mFrom) : 0;
        const insAttrs = change.attrs ? canonAttrs(Object.entries(change.attrs)) : undefined;
        const insertRuns = ins.length ? [piece(batch.author, ins.length, effMarks, insAttrs)] : [];
        // A line's '\n' belongs to it, so the line holding `mFrom` keeps its
        // start and anchors both sides of the splice.
        const countBefore = this.blockCount();
        const first = this.blockAt(mFrom);
        const lastOld = this.blockAt(mFrom + mDelLen);
        this._spliceDocAndPieces(mFrom, mFrom + mDelLen, ins, insertRuns);
        const lastNew = this.blockAt(mFrom + ins.length);
        if (mDelLen || ins.length) {
          const step =
            lastOld >= first && lastNew >= first
              ? [first, lastOld - first + 1, lastNew - first + 1]
              : [0, countBefore, this.blockCount()];
          splice = composeSplice(splice, step);
        }
        this.logEntries.push({
          kind: 'edit',
          author: batch.author,
          timeMs: change.timeMs,
          from: mFrom,
          insLen: ins.length,
          delLen: mDelLen,
          preview: makePreview(ins, ''),
        });
        // 3. Shift every locally-stored position over the change we just applied.
        //    Bias to the right: the remote (authority, during a rebase) text wins
        //    position ties, matching the Rust `ChangeSet::map` tie-break in §4.
        const remap = (pos) => mapPos(pos, mFrom, mDelLen, ins.length, 'right');
        // The remote change stays out of an open group, but the group's own
        // entries shift over it with the rest.
        this._shiftHistory(mFrom, mDelLen, ins.length, null, batch.author);
        this._historyShifted = true;
        this._rebaseTypingRun(mFrom, mDelLen, ins.length);
        mapped = mapped.map(remap);
      }
    }
    if (this._unconfirmed.length) this._putHeldBack();
    this._feed.endRemote();
    this._collabVersion += batch.changes.length;
    this._blockSplice = splice || [0, 0, 0];
    return mapped;
  }

  // The text the server has: the document without the edits it has not seen.
  collabBaseText() {
    return this._unconfirmed.reduceRight(
      (text, u) => (u.kind === 'edit' ? text.slice(0, u.from) + u.gone + text.slice(u.from + u.ins.length) : text),
      this.doc,
    );
  }

  // An undo entry gives up the part of its typed text a peer is deleting
  // over [from, to), as the core's does: undoing it would otherwise delete
  // whatever now sits where the text was. An entry left with nothing goes,
  // and so does a group left with no entries. Only text still where the
  // entry put it counts; an entry buried under later local edits keeps its
  // length (the mock shifts positions and does not replay states). An entry
  // about an image's source goes with the image.
  _dropDeletedFromHistory(from, to) {
    const gone = [{ gone: this.doc.slice(from, to) }];
    const trim = (group) => {
      for (let i = group.length - 1; i >= 0; i--) {
        const e = group[i];
        if (e.kind !== 'edit') continue;
        const end = e.from + e.insertedText.length;
        if (e.from > from && swallowed(gone, opsOf(e.from - from, e.deletedText, e.insertedText))) {
          group.splice(i, 1);
          continue;
        }
        if (!e.insertedText.length) continue;
        const [lo, hi] = [Math.max(from, e.from), Math.min(to, end)];
        if (lo >= hi || this.doc.slice(e.from, end) !== e.insertedText) continue;
        e.insertedText = e.insertedText.slice(0, lo - e.from) + e.insertedText.slice(hi - e.from);
        if (!e.insertedText.length && !e.deletedText.length) group.splice(i, 1);
      }
    };
    for (let g = this.undoStack.length - 1; g >= 0; g--) {
      trim(this.undoStack[g]);
      if (!this.undoStack[g].length) this.undoStack.splice(g, 1);
    }
    if (this._pendingGroup) trim(this._pendingGroup);
  }

  // Maps `pos`, taken in the doc as of unconfirmed entry `from`, through
  // that entry and every later unconfirmed edit.
  _foldThroughUnconfirmed(pos, from, bias) {
    for (let i = from; i < this._unconfirmed.length; i++) {
      const u = this._unconfirmed[i];
      if (u.kind === 'edit') pos = mapPos(pos, u.from, u.delLen, u.ins.length, bias);
    }
    return pos;
  }

  changeLog(max) {
    return this.logEntries.slice(-max).reverse();
  }

  deletions(from, to) {
    const out = [];
    let live = 0;
    for (const p of this.pieces) {
      if (p.dead) {
        if (live >= from && live <= to) out.push({ pos: live, text: p.text, author: p.author });
      } else {
        live += p.len;
      }
    }
    return out;
  }

  // --- native table ops ------------------------------------------------
  //
  // The wasm editor's table API on the flat model. A row or column is a run
  // of cell lines added or removed with ordinary edits, so the cells left
  // alone keep their text, marks and attributes. Edit undo restores neither
  // CELL kinds nor registrations (see the file header), so each op is one
  // undo group bracketed by two `table` entries: the first puts back the
  // kinds, line attributes and registration around the table on undo, the
  // last puts back the result on redo. Cells never span here, so merging
  // and splitting do nothing.

  _tableAtPos(pos) {
    const line = lineIndexOf(this.lineStarts, clamp(pos | 0, 0, this.doc.length));
    return this.tables.find((t) => line >= t.startLine && line < t.startLine + t.rows * t.cols);
  }

  _lineEnd(l) {
    return l + 1 < this.lineStarts.length ? this.lineStarts[l + 1] - 1 : this.doc.length;
  }

  _cellOf(t, pos) {
    const line = lineIndexOf(this.lineStarts, pos);
    const k = line - t.startLine;
    return { r: Math.floor(k / t.cols), c: k % t.cols, off: pos - this.lineStarts[line] };
  }

  _cellStart(t, r, c) {
    return this.lineStarts[t.startLine + r * t.cols + c];
  }

  // tableAt(pos) -> grid | undefined, shaped like the wasm editor's. With
  // no block tokens, a cell's open and content start are the same place.
  tableAt(pos) {
    const t = this._tableAtPos(pos);
    if (!t) return undefined;
    const rows = [];
    const cells = [];
    for (let r = 0; r < t.rows; r++) {
      const first = t.startLine + r * t.cols;
      const row = { open: this.lineStarts[first], close: this._lineEnd(first + t.cols - 1), cells: [] };
      for (let c = 0; c < t.cols; c++) {
        const line = first + c;
        const start = this.lineStarts[line];
        row.cells.push(cells.length);
        cells.push({ row: r, col: c, rowspan: 1, colspan: 1, open: start, close: this._lineEnd(line), pos: start, index: this._entryIndexOfLine(line) });
      }
      rows.push(row);
    }
    return {
      open: this.lineStarts[t.startLine],
      close: this._lineEnd(t.startLine + t.rows * t.cols - 1),
      index: this._entryIndexOfLine(t.startLine) - 2,
      width: t.cols,
      rows,
      cells,
      attrs: { ...t.attrs },
    };
  }

  tablesValid() {
    return this.tables.every((t) => t.rows > 0 && t.cols > 0 && t.startLine + t.rows * t.cols <= this.lineStarts.length);
  }

  tableInsertRow(pos, index, below, author, timeMs) {
    return this.tableInsertRows(pos, index, below, 1, author, timeMs);
  }

  tableInsertRows(pos, index, below, count, author, timeMs) {
    const t = this._tableAtPos(pos);
    if (!t || !(count > 0)) return -1;
    const at = this._cellOf(t, pos);
    const b = Math.min(index | 0, t.rows - 1) + (below ? 1 : 0);
    return this._tableOp(t, () => {
      this._insertCellLines(t, t.startLine + b * t.cols, count * t.cols, author, timeMs);
      spliceSlots(t, 'rowAttrs', b, 0, count);
      spliceSlots(t, 'cellAttrs', b * t.cols, 0, count * t.cols);
      t.rows += count;
      return this._cellStart(t, at.r >= b ? at.r + count : at.r, at.c) + at.off;
    });
  }

  // The last row takes the table with it, as in the core. The caret goes to
  // the start of the cell it is now in, also where that cell was left alone.
  tableDeleteRow(pos, index, author, timeMs) {
    return this.tableDeleteRows(pos, index, index, author, timeMs);
  }

  tableDeleteRows(pos, first, last, author, timeMs) {
    const t = this._tableAtPos(pos);
    if (!t) return -1;
    const end = Math.min(last | 0, t.rows - 1);
    const d = Math.min(first | 0, end);
    const n = end - d + 1;
    if (t.rows <= n) return this.tableDelete(pos, author, timeMs);
    const at = this._cellOf(t, pos);
    return this._tableOp(t, () => {
      this._deleteCellLines(t, t.startLine + d * t.cols, n * t.cols, author, timeMs);
      spliceSlots(t, 'rowAttrs', d, n, 0);
      spliceSlots(t, 'cellAttrs', d * t.cols, n * t.cols, 0);
      t.rows -= n;
      if (at.r >= d && at.r <= end) return this._cellStart(t, Math.min(d, t.rows - 1), at.c);
      return this._cellStart(t, at.r > end ? at.r - n : at.r, at.c);
    });
  }

  tableInsertColumn(pos, index, right, author, timeMs) {
    const t = this._tableAtPos(pos);
    if (!t) return -1;
    const at = this._cellOf(t, pos);
    const i = Math.min(index | 0, t.cols - 1);
    const k = i + (right ? 1 : 0);
    return this._tableOp(t, () => {
      // Bottom row first, so the lines of the rows above stay put.
      for (let r = t.rows - 1; r >= 0; r--) {
        this._insertCellLines(t, t.startLine + r * t.cols + k, 1, author, timeMs);
        spliceSlots(t, 'cellAttrs', r * t.cols + k, 0, 1);
      }
      t.cols++;
      const ws = attrOf(t.attrs, 'colwidths')?.split(',');
      if (ws && ws.length === t.cols - 1) {
        ws.splice(k, 0, ws[i]);
        t.attrs = withAttr(t.attrs, 'colwidths', ws.join(','));
      }
      return this._cellStart(t, at.r, at.c >= k ? at.c + 1 : at.c) + at.off;
    });
  }

  // The last column takes the table with it, as in the core.
  tableDeleteColumn(pos, index, author, timeMs) {
    const t = this._tableAtPos(pos);
    if (!t) return -1;
    if (t.cols <= 1) return this.tableDelete(pos, author, timeMs);
    const at = this._cellOf(t, pos);
    const k = Math.min(index | 0, t.cols - 1);
    return this._tableOp(t, () => {
      for (let r = t.rows - 1; r >= 0; r--) {
        this._deleteCellLines(t, t.startLine + r * t.cols + k, 1, author, timeMs);
        spliceSlots(t, 'cellAttrs', r * t.cols + k, 1, 0);
      }
      t.cols--;
      const ws = attrOf(t.attrs, 'colwidths')?.split(',');
      if (ws && ws.length === t.cols + 1) {
        ws.splice(k, 1);
        t.attrs = withAttr(t.attrs, 'colwidths', ws.join(','));
      }
      if (at.c === k) return this._cellStart(t, at.r, Math.min(k, t.cols - 1));
      return this._cellStart(t, at.r, at.c > k ? at.c - 1 : at.c);
    });
  }

  tableDeleteCells(pos, opens, author, timeMs) {
    const t = this._tableAtPos(pos);
    if (!t) return -1;
    const goes = new Set();
    for (let k = 0; k < t.rows * t.cols; k++) {
      if (opens.includes(this.lineStarts[t.startLine + k])) goes.add(k % t.cols);
    }
    if (!goes.size) return -1;
    if (goes.size === t.cols) return this.tableDelete(pos, author, timeMs);
    const at = this._cellOf(t, pos);
    return this._tableOp(t, () => {
      for (let k = t.rows * t.cols - 1; k >= 0; k--) {
        if (!goes.has(k % t.cols)) continue;
        this._deleteCellLines(t, t.startLine + k, 1, author, timeMs);
        spliceSlots(t, 'cellAttrs', k, 1, 0);
      }
      const ws = attrOf(t.attrs, 'colwidths')?.split(',');
      if (ws && ws.length === t.cols) {
        t.attrs = withAttr(t.attrs, 'colwidths', ws.filter((_, c) => !goes.has(c)).join(','));
      }
      t.cols -= goes.size;
      const c = [...Array(at.c).keys()].filter((k) => !goes.has(k)).length;
      return this._cellStart(t, at.r, Math.min(c, t.cols - 1));
    });
  }

  // Returns the start of what followed the table, else the end of what
  // preceded it; a table alone in the doc leaves an empty paragraph.
  tableDelete(pos, author, timeMs) {
    const t = this._tableAtPos(pos);
    if (!t) return -1;
    const first = t.startLine;
    const last = first + t.rows * t.cols - 1;
    const after = last + 1 < this.lineStarts.length;
    return this._tableOp(t, () => {
      let caret = 0;
      if (first > 0) {
        const from = this._lineEnd(first - 1);
        this.applyEdit(from, this._lineEnd(last), '', author, timeMs);
        caret = after ? from + 1 : from;
      } else {
        // Line 0 keeps the kind and attributes of whatever merges into it,
        // so the line that moves up brings its own back.
        const kind = after ? this.kinds[last + 1] : BLOCK_KINDS.PARAGRAPH;
        const attrs = after ? this.lineAttrs[last + 1] : undefined;
        this.applyEdit(0, after ? this.lineStarts[last + 1] : this.doc.length, '', author, timeMs);
        this.kinds[0] = kind;
        this.lineAttrs[0] = attrs;
      }
      this.tables = this.tables.filter((x) => x !== t);
      return caret;
    });
  }

  tableSetHeaderRow(pos, on, author, timeMs) {
    return this._setTableAttr(pos, 'headerrow', on ? 'true' : null, author, timeMs);
  }

  // An empty list removes the widths; each is clamped as the core does.
  tableSetColumnWidths(pos, widths, author, timeMs) {
    const list = Array.from(widths ?? [], (w) => Math.min(Math.max(0, Math.trunc(Number(w)) || 0), 99999));
    return this._setTableAttr(pos, 'colwidths', list.length ? list.join(',') : null, author, timeMs);
  }

  _setTableAttr(pos, key, value, author, timeMs) {
    const t = this._tableAtPos(pos);
    if (!t || attrOf(t.attrs, key) === value || !blockAttrAllowed(key, value)) return false;
    this.beginUndoGroup();
    this._setBlockAttr({ table: t, slot: 'table' }, key, value, author, timeMs);
    this.endUndoGroup();
    return true;
  }

  // Merging would take cells out of the rows x cols line grid every table
  // op here relies on, so the UI asks this and hides merge and split.
  get canMergeCells() {
    return false;
  }

  tableMergeCells() {
    return -1;
  }

  tableSplitCell() {
    return -1;
  }

  // Adds `n` empty cell lines in front of table line `line` (which may be
  // the line after the table). The newlines go after the line before when
  // that line is in the table, which keeps its kind and attributes; at
  // the table's head they go in front of the head line, whose attributes
  // would then stay on the new empty line, so they move back down.
  _insertCellLines(t, line, n, author, timeMs) {
    const text = '\n'.repeat(n);
    if (line > t.startLine) {
      const at = this._lineEnd(line - 1);
      this.applyEdit(at, at, text, author, timeMs, 0, {});
    } else {
      const [kind, attrs] = [this.kinds[line], this.lineAttrs[line]];
      this.applyEdit(this.lineStarts[line], this.lineStarts[line], text, author, timeMs, 0, {});
      this.lineAttrs[line + n] = attrs;
      this.kinds[line + n] = kind;
    }
    for (let l = line; l < line + n; l++) {
      this.kinds[l] = BLOCK_KINDS.CELL;
      this.lineAttrs[l] = undefined;
    }
  }

  // Removes `n` cell lines from table line `line`, never every one. Mirrors
  // _insertCellLines: at the table's head the newline after them goes, and
  // the line that moves up into the head brings its attributes. A delete
  // from the head that reaches an empty last cell looks to
  // _spliceDocAndPieces like it consumed the table, so the registration
  // goes back.
  _deleteCellLines(t, line, n, author, timeMs) {
    if (line > t.startLine) {
      this.applyEdit(this._lineEnd(line - 1), this._lineEnd(line + n - 1), '', author, timeMs);
      // With nothing before them in the table these lines are all the text it
      // had, which looks like the table's own deletion.
      if (!this.tables.includes(t)) {
        this.kinds[t.startLine] = BLOCK_KINDS.CELL;
        this.tables.push(t);
      }
    } else {
      const [kind, attrs] = [this.kinds[line + n], this.lineAttrs[line + n]];
      this.applyEdit(this.lineStarts[line], this.lineStarts[line + n], '', author, timeMs);
      this.kinds[line] = kind;
      this.lineAttrs[line] = attrs;
      if (!this.tables.includes(t)) this.tables.push(t);
    }
  }

  _tableOp(t, apply) {
    this._typing = null;
    this.beginUndoGroup();
    const before = this._tableSnap(t);
    this._pushUndo({ kind: 'table', on: 'undo', table: t, pos: before.pos, snap: before });
    const caret = apply();
    const after = this._tableSnap(t, before);
    this._pushUndo({ kind: 'table', on: 'redo', table: t, pos: after.pos, snap: after });
    this.endUndoGroup();
    this._clearRedo();
    this._blockSplice = null;
    return caret;
  }

  // Kinds and line attributes from the line before the table to the line
  // after it, and the registration (null once the table is gone). `before`
  // pins the same first line and widens by the lines the op added.
  _tableSnap(t, before) {
    const total = this.lineStarts.length;
    const first = before ? lineIndexOf(this.lineStarts, before.pos) : Math.max(0, t.startLine - 1);
    const end = before
      ? Math.min(total, first + before.kinds.length + total - before.total)
      : Math.min(total, t.startLine + t.rows * t.cols + 1);
    const reg = this.tables.includes(t)
      ? { offset: t.startLine - first, rows: t.rows, cols: t.cols, attrs: t.attrs, rowAttrs: t.rowAttrs?.slice(), cellAttrs: t.cellAttrs?.slice() }
      : null;
    return { pos: this.lineStarts[first], total, kinds: this.kinds.slice(first, end), lineAttrs: this.lineAttrs.slice(first, end), reg };
  }

  _restoreTable(entry) {
    if (entry.state) return this._putState(entry.state);
    const { table: t, snap } = entry;
    const first = lineIndexOf(this.lineStarts, entry.pos);
    const n = Math.min(snap.kinds.length, this.lineStarts.length - first);
    for (let i = 0; i < n; i++) {
      this.kinds[first + i] = snap.kinds[i];
      this.lineAttrs[first + i] = snap.lineAttrs[i];
    }
    this.tables = this.tables.filter((x) => x !== t);
    if (snap.reg) {
      const { offset, rowAttrs, cellAttrs, ...shape } = snap.reg;
      Object.assign(t, shape, { startLine: first + offset, rowAttrs: rowAttrs?.slice(), cellAttrs: cellAttrs?.slice() });
      this.tables.push(t);
    }
    this._blockSplice = null;
    return snap.reg ? this.lineStarts[first + snap.reg.offset] : entry.pos;
  }
}

export class TpwServer {
  constructor() {
    this._version = 0;
    this._log = []; // [{ startVersion, batch }]
  }

  tryReceive(version, batch) {
    if (version !== this._version) return -1;
    this._log.push({ startVersion: this._version, batch });
    this._version += batch.changes.length;
    return this._version;
  }

  changesSince(version) {
    return this._log.filter((e) => e.startVersion >= version).map((e) => e.batch);
  }

  version() {
    return this._version;
  }
}

// exported for tests / debugging only — not part of the frozen §5 API
export const _internal = { spliceRuns, ensureBoundary, spliceLineStarts, lineIndexOf, mapPos, hashString };
