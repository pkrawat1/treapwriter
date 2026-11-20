// Mock implementation of the frozen JS API (spec §5, marks delta in §10.5) for
// `WgEditor` / `WgServer`.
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
//   - Collab rebase (`collabReceive`) does position-shift OT only: it folds a
//     remote change's (from, delLen) through this client's unconfirmed local
//     changes to find where it lands locally, then shifts stored local positions
//     over the remote change the same way. This converges correctly for
//     non-overlapping concurrent edits (the common demo case) but is not a full
//     OT/CRDT merge — truly overlapping concurrent edits may resolve differently
//     than the real Rust `ChangeSet::map` would. Real semantics land with the
//     WASM build.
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
//     WgEditor used by several authors locally (index.html's user switcher) can
//     still accumulate mixed-author `unconfirmed` entries; `collabSendable()`
//     picks the first entry's author. Not exercised by the collab demo, which
//     dedicates one WgEditor per author.
//   - `setBlockKind` (v0.2 blocks) mutates `kinds` directly and is NOT wired into
//     undo/redo/changeLog/collab — out of scope for this mock (matches the web
//     lane's brief: only the kinds-array-in-sync-with-line-splits rule needs to
//     mirror the real core exactly; the real Rust `Editor` does record block
//     changes as a full `Step::Block` for those, this mock does not).
//   - `spliceKinds` mirrors the real core's opening-token model (block kind
//     rides each line's OPENING newline char; line 0 rides a
//     position-independent scalar instead — see block.rs/authorship.rs) for the
//     SINGLE-USER case only: splitting a line keeps the kind on the head half
//     and starts the split-off half as a paragraph; merging keeps the earlier
//     line's kind. Since block-kind changes never go through collab in this
//     mock (previous bullet), there is no analogue here of the real
//     `Step::Block` rebasing through concurrent remote edits (covered instead
//     by the wasm-boundary integration test) — this mock only needs to keep
//     local splits/merges faithful.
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
//   - Undoing a deletion that removed a table (or undoing the insertTable
//     half of a Task 6 structural-op rebuild) restores the original TEXT and
//     per-author attribution exactly (plain `applyEdit`-undo, see
//     `_applyUndoEntry`) but NOT the table's structural markup: the edit's
//     undo entry restores the kinds of the lines it merged away, except
//     CELL, and `this.tables` is never repopulated by undo/redo (only
//     `insertTable()` itself pushes a registration). A restored table
//     therefore reads back as plain paragraphs, one per old line, not as a
//     re-nested TABLE/ROW/CELL tree. This is a mock-only gap now: the real
//     core records the kinds and marks a range delete destroys
//     in the delete's own undo group, so its undo restores TABLE/ROW/CELL
//     (and heading/list) kinds and `docHash()` round-trips (pinned by
//     crates/wordgard-wasm/tests-node/table-ops.test.mjs). `docHash()` itself never
//     reads `kinds`/`tables` either way (see next bullet for a SEPARATE
//     reason it can still diverge on text/authorship it DOES read).
//   - `docHash()` hashes `this.pieces` RAW, without the same "re-coalesce
//     live-adjacent-but-tombstone-separated runs" step `_rows()` performs for
//     rendering (see `_rows`'s own comment on this). A piece that was
//     originally coalesced (e.g. a line loaded as one string, one author) but
//     later gets SPLIT by an edit — any edit landing strictly inside it, not
//     just a table-related one — stays split into smaller array entries even
//     after that edit is undone, once a tombstone sits between the two
//     halves: `coalesceAround` only ever merges pieces immediately adjacent
//     in the array, and the tombstone blocks that. Net effect: `docHash()`
//     can report two documents as different even though their text AND
//     effective per-position authorship (what `blocks()`/`textContent()`
//     would show) are identical — confirmed with a minimal, table-free
//     repro (`load('ab'); insert 'X' of a different author at position 1;
//     undo()` — 'a' and 'b' never re-merge into their original one-piece
//     run). Undo-equality checks that need to be robust to this should
//     compare `text()`/`blocks()` output, not raw `docHash()`, UNLESS the
//     edit's boundary is known to land on an already-existing piece boundary
//     (e.g. a doc-start island, where there's nothing before it to split) —
//     see table-ops.test.mjs's case 1 vs 1b for both sides of this
//     distinction. Flagged as a follow-up; not fixed here (general, not
//     table-specific — out of Task 6's scope).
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

// Marks(u8) bitflags — frozen contract, spec §10.5.
export const MARKS = { BOLD: 1, ITALIC: 2, UNDERLINE: 4, CODE: 8 };
const MARK_NAMES = { 1: 'bold', 2: 'italic', 4: 'underline', 8: 'code' };

// wordgard-core's history::DEFAULT_UNDO_LIMIT.
const DEFAULT_UNDO_LIMIT = 500;

// Block kinds (u8) — one per line, frozen contract mirroring
// crates/wordgard-core/src/block.rs. 0=paragraph, 1-6=h1..h6, 7=quote, 8=code,
// 9=bullet, 10=ordered.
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
// brand-new char with no prior annotation — so every resulting line after the
// first defaults to paragraph. Net effect: "a split keeps the head's kind and
// starts the split-off tail as a paragraph; a merge keeps the head's kind"
// (ProseMirror opening-token semantics). Lines outside [from, to) are
// untouched (just shifted), same as spliceLineStarts.
function spliceKinds(kinds, lineStarts, from, to, insertedText) {
  const startLine = lineIndexOf(lineStarts, from);
  const endLine = lineIndexOf(lineStarts, to);
  const headKind = kinds[startLine];
  let insertedLines = 1;
  for (let i = 0; i < insertedText.length; i++) {
    if (insertedText.charCodeAt(i) === 10) insertedLines++;
  }
  const replacement = new Array(insertedLines).fill(BLOCK_KINDS.PARAGRAPH);
  replacement[0] = headKind;
  kinds.splice(startLine, endLine - startLine + 1, ...replacement);
}

// --- authorship+marks piece list --------------------------------------------

// Mutates `pieces` so a boundary exists at live-position `pos`; returns its index.
// Convention: a new boundary is placed *after* any pre-existing tombstones already
// sitting exactly at `pos` (so typing where you just deleted text renders the
// strikethrough-style tombstone before your new text, matching track-changes UIs).
function ensureBoundary(pieces, pos) {
  let live = 0;
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    if (p.dead) continue;
    if (live === pos) return i;
    if (live + p.len > pos) {
      const offset = pos - live;
      pieces.splice(
        i,
        1,
        { author: p.author, marks: p.marks, len: offset },
        { author: p.author, marks: p.marks, len: p.len - offset },
      );
      return i + 1;
    }
    live += p.len;
  }
  return pieces.length;
}

// Coalescing requires equal (author, marks) — spec §10.5.
function coalesceAround(pieces, idx) {
  if (idx < 0 || idx + 1 >= pieces.length) return;
  const a = pieces[idx];
  const b = pieces[idx + 1];
  if (!a.dead && !b.dead && a.author === b.author && a.marks === b.marks) {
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
  const deletedSpans = [];
  const tombstones = [];
  let consumed = 0;
  for (const p of removed) {
    if (p.dead) {
      tombstones.push(p);
      continue;
    }
    deletedSpans.push({ author: p.author, len: p.len, marks: p.marks });
    tombstones.push({ author: p.author, len: 0, dead: true, text: deletedText.slice(consumed, consumed + p.len), marks: p.marks });
    consumed += p.len;
  }
  const insertPieces = insertRuns.filter((r) => r.len > 0).map((r) => ({ author: r.author, len: r.len, marks: r.marks | 0 }));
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

// Mirrors the core's compose_splice: folds `step` (over the doc `acc` left)
// into `acc`, both `[first, oldLen, newLen]`.
function composeSplice(acc, step) {
  if (!acc) return step;
  const [first, oldLen, newLen] = acc;
  const [a, o, n] = step;
  const lo = Math.min(first, a);
  const hi = Math.max(first + newLen, a + o);
  const oldHi = hi - newLen + oldLen;
  return [lo, oldHi - lo, hi - lo - o + n];
}

// Remaps the position(s) an undo/redo/unconfirmed entry carries. Edit entries
// only ever store `from`; mark entries also store `to` (the toggle's range end).
function remapEntry(e, remap) {
  e.from = remap(e.from);
  if (e.kind === 'mark') e.to = remap(e.to);
}

export class WgEditor {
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
    this._undoLimit = DEFAULT_UNDO_LIMIT;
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
  // its own entry: a newline on either side ends the run, a selection
  // replace may start one but never extends one, and a continuing edit must
  // sit at the run's edge. `group` pins the entry the run lives in, so
  // anything else that pushed or popped an entry since also ends the run.
  _coalesceTyping(from, to, text, deletedText, author, timeMs) {
    const run = this._typing;
    this._typing = null;
    if (!(this._coalesceMs > 0) || text.includes('\n') || deletedText.includes('\n')) return;
    const kind = text.length ? 'insert' : to > from ? 'delete' : null;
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
    this.pieces = text.length ? [{ author: authorId, len: text.length, marks: 0 }] : [];
    this.lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) this.lineStarts.push(i + 1);
    }
    this.kinds = new Array(this.lineStarts.length).fill(BLOCK_KINDS.PARAGRAPH);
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
    this._unconfirmed = [];
    this.tables = []; // [{ startLine, rows, cols }, ...] — see file header.
  }

  // Start a transaction: records pushed by applyEdit/toggleMark until the
  // matching endUndoGroup() coalesce into one undo/redo group. Nestable.
  beginUndoGroup() {
    this._groupDepth++;
    this._typing = null;
    if (!this._pendingGroup) this._pendingGroup = [];
  }

  // Close the transaction opened by beginUndoGroup().
  endUndoGroup() {
    if (this._groupDepth > 0) this._groupDepth--;
    if (this._groupDepth === 0) {
      if (this._pendingGroup && this._pendingGroup.length) {
        this.undoStack.push(this._pendingGroup);
        this._trimUndo();
      }
      this._pendingGroup = null;
    }
  }

  // Record one edit/mark entry onto the current group (or a fresh singleton
  // group, ungrouped).
  _pushUndo(entry) {
    if (this._pendingGroup) this._pendingGroup.push(entry);
    else {
      this.undoStack.push([entry]);
      this._trimUndo();
    }
  }

  // An open group's entries sit above the top of undoStack, so an undo/redo
  // inside the group must see them first: move them onto undoStack as their
  // own group and keep the group open (mirrors wordgard-core's
  // History::seal_pending).
  _sealPendingGroup() {
    if (this._pendingGroup && this._pendingGroup.length) {
      this.undoStack.push(this._pendingGroup);
      this._trimUndo();
      this._pendingGroup = [];
    }
  }

  _clampRange(from, to) {
    from = clamp(from | 0, 0, this.doc.length);
    to = clamp(to | 0, 0, this.doc.length);
    if (to < from) [from, to] = [to, from];
    return [from, to];
  }

  _spliceDocAndPieces(from, to, text, insertRuns) {
    const deletedText = this.doc.slice(from, to);
    const { deletedSpans } = spliceRuns(this.pieces, from, to, deletedText, insertRuns);
    // Must run before spliceLineStarts mutates this.lineStarts — see spliceKinds.
    const endLine = lineIndexOf(this.lineStarts, to);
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
    const newDoc = this.doc.slice(0, from) + text + this.doc.slice(to);
    spliceLineStarts(this.lineStarts, newDoc, from, to, text.length);
    this.doc = newDoc;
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
        if (to > from && from <= start && to >= end) continue; // fully consumed by an actual deletion — drop
        if (lineDelta !== 0 && t.startLine > endLine) t.startLine += lineDelta; // entirely after — shift
        kept.push(t);
      }
      this.tables = kept;
    }
    return { deletedSpans, deletedText };
  }

  _afterCommit(from, delLen, insText, author, timeMs, deletedTextForPreview) {
    this._blockSplice = null;
    this._unconfirmed.push({ kind: 'edit', from, delLen, ins: insText, author, timeMs });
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

  applyEdit(from, to, text, authorId, timeMs, marks) {
    [from, to] = this._clampRange(from, to);
    // None/-1 inherits from the char left of the insertion point (pos 0: right) —
    // spec §10.5. marksAt() already implements exactly that lookup.
    const effMarks = marks === undefined || marks === -1 ? this.marksAt(from) : marks | 0;
    const insertRuns = text.length ? [{ author: authorId, len: text.length, marks: effMarks }] : [];
    // Lines whose opening newline sits in [from, to): spliceKinds drops their
    // kinds, so undo needs them back (the core's deletion_restore_steps).
    const firstLine = lineIndexOf(this.lineStarts, from);
    const deletedKinds = this.kinds.slice(firstLine + 1, lineIndexOf(this.lineStarts, to) + 1);
    const { deletedSpans, deletedText } = this._spliceDocAndPieces(from, to, text, insertRuns);
    this._pushUndo({
      kind: 'edit',
      from,
      insertedText: text,
      insertedMarks: effMarks,
      deletedText,
      deletedSpans,
      deletedKinds,
      author: authorId,
      timeMs,
    });
    this.redoStack.length = 0;
    if (this._groupDepth > 0) this._typing = null;
    else this._coalesceTyping(from, to, text, deletedText, authorId, timeMs);
    this._afterCommit(from, to - from, text, authorId, timeMs, deletedText);
    return this.doc.length;
  }

  // toggle_mark(from, to, mark, on, author, timeMs) — spec §10.5. Sets/clears ONE
  // bit over a non-empty range; captures the bit's prior runs for undo/invert.
  toggleMark(from, to, mark, on, author, timeMs) {
    [from, to] = this._clampRange(from, to);
    mark = mark | 0;
    on = !!on;
    if (from >= to) return;
    const prevRuns = this._captureMarkRuns(from, to, mark);
    this._applyMarkBit(from, to, mark, on);
    this._pushUndo({ kind: 'mark', from, to, mark, on, prevRuns, author, timeMs });
    this.redoStack.length = 0;
    this._typing = null;
    this._afterMarkCommit(from, to, mark, on, author, timeMs);
  }

  // marksAt(pos) -> number — the "effective" marks bitmask at a position: the bit
  // pattern of the character immediately to its left, or (at pos 0 / empty doc)
  // the character to its right. Also what applyEdit's inherit-marks uses.
  marksAt(pos) {
    pos = clamp(pos | 0, 0, this.doc.length);
    if (this.doc.length === 0) return 0;
    const probe = pos > 0 ? pos - 1 : 0;
    let live = 0;
    for (const p of this.pieces) {
      if (p.dead) continue;
      if (live + p.len > probe) return p.marks | 0;
      live += p.len;
    }
    return 0;
  }

  // Reverses one recorded entry (restoring its pre-edit state); returns the
  // caret position. Shared by undo()'s per-group loop.
  _applyUndoEntry(entry) {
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
    this._spliceDocAndPieces(entry.from, to, entry.deletedText, entry.deletedSpans);
    // CELL stays a paragraph: undo never re-registers the table in
    // `this.tables`, and a CELL line outside one has no ROW to sit in.
    const head = lineIndexOf(this.lineStarts, entry.from);
    (entry.deletedKinds || []).forEach((k, i) => {
      if (k !== BLOCK_KINDS.CELL) this.kinds[head + 1 + i] = k;
    });
    this._afterCommit(entry.from, entry.insertedText.length, entry.deletedText, entry.author, Date.now(), entry.insertedText);
    return entry.from + entry.deletedText.length;
  }

  // Re-applies one recorded entry (its original forward effect); returns the
  // caret position. Shared by redo()'s per-group loop.
  _applyRedoEntry(entry) {
    if (entry.kind === 'mark') {
      this._applyMarkBit(entry.from, entry.to, entry.mark, entry.on);
      this._afterMarkCommit(entry.from, entry.to, entry.mark, entry.on, entry.author, Date.now());
      return entry.to;
    }
    const to = entry.from + entry.deletedText.length;
    const insertRuns = entry.insertedText.length ? [{ author: entry.author, len: entry.insertedText.length, marks: entry.insertedMarks | 0 }] : [];
    this._spliceDocAndPieces(entry.from, to, entry.insertedText, insertRuns);
    this._afterCommit(entry.from, entry.deletedText.length, entry.insertedText, entry.author, Date.now(), entry.deletedText);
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
    for (let i = group.length - 1; i >= 0; i--) {
      caret = this._applyUndoEntry(group[i]);
    }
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
    for (let i = 0; i < group.length; i++) {
      caret = this._applyRedoEntry(group[i]);
    }
    this.undoStack.push(group);
    this._trimUndo();
    return caret;
  }

  len() {
    return this.doc.length;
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
    const text = new Array(n).fill('').join('\n');
    this.applyEdit(pos, pos, text, author, timeMs);
    this._typing = null;
    const startLine = lineIndexOf(this.lineStarts, pos);
    for (let l = startLine; l < startLine + n; l++) this.kinds[l] = BLOCK_KINDS.CELL;
    this.tables.push({ startLine, rows, cols });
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
    const entries = [];
    const total = this.lineStarts.length;
    let l = 0;
    while (l < total) {
      const table = this.tables.find((t) => t.startLine === l);
      if (table) {
        const n = table.rows * table.cols;
        const cellRows = this._rows(l, Math.min(l + n, total));
        entries.push({ kind: BLOCK_KINDS.TABLE, text: '', spans: [], depth: 0 });
        let ci = 0;
        for (let r = 0; r < table.rows; r++) {
          entries.push({ kind: BLOCK_KINDS.ROW, text: '', spans: [], depth: 1 });
          for (let c = 0; c < table.cols; c++) {
            const cr = cellRows[ci++];
            const text = cr ? cr.text : '';
            const spans = cr ? cr.spans : [];
            entries.push({ kind: BLOCK_KINDS.CELL, text, spans, depth: 2 });
            entries.push({ kind: BLOCK_KINDS.PARAGRAPH, text, spans, depth: 3 });
          }
        }
        l += n;
        continue;
      }
      const [row] = this._rows(l, l + 1);
      const kind = l >= 0 && l < this.kinds.length ? this.kinds[l] : BLOCK_KINDS.PARAGRAPH;
      entries.push({ kind, text: row.text, spans: row.spans, depth: 0 });
      l += 1;
    }
    return entries;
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
    for (const p of this.pieces) {
      if (p.dead) continue;
      const pStart = live;
      const pEnd = live + p.len;
      live = pEnd;
      if (pStart >= endPos) break; // pieces are position-ordered; nothing further overlaps
      if (pEnd <= startPos) continue;
      for (const line of result) {
        const ovStart = Math.max(pStart, line.start);
        const ovEnd = Math.min(pEnd, line.end);
        if (ovEnd > ovStart) line.spans.push([ovEnd - ovStart, p.author, p.marks | 0]);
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
      const spans = [];
      for (const [len, author, marks] of line.spans) {
        const last = spans[spans.length - 1];
        if (last && last[1] === author && last[2] === marks) last[0] += len;
        else spans.push([len, author, marks]);
      }
      return { text, spans };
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

  // blocks(fromIdx, toIdx) -> [{kind, text, spans, depth}, ...] —
  // viewport-scoped query (§5), end-exclusive, entry-indexed (see
  // `_flatEntries`/blockAt's doc comment for why this must NOT be line-indexed
  // once tables exist).
  blocks(fromIdx, toIdx) {
    const entries = this._flatEntries();
    fromIdx = Math.max(0, fromIdx | 0);
    toIdx = Math.min(entries.length, toIdx | 0);
    fromIdx = Math.min(fromIdx, toIdx);
    return entries.slice(fromIdx, toIdx);
  }

  // setBlockKind(from, to, kind, author, timeMs) — v0.2 blocks: sets every
  // line touched by [from, to) to `kind` (whole lines, like the real core —
  // see set_block_kind in editor.rs). `author`/`timeMs` are accepted to match
  // the frozen call signature but unused here (see file header: not wired
  // into undo/redo/changeLog/collab in this mock).
  setBlockKind(from, to, kind, _author, _timeMs) {
    [from, to] = this._clampRange(from, to);
    kind = kind | 0;
    this._typing = null;
    this._blockSplice = null;
    const l0 = lineIndexOf(this.lineStarts, from);
    const l1 = lineIndexOf(this.lineStarts, to);
    for (let l = l0; l <= l1; l++) this.kinds[l] = kind;
  }

  text(from, to) {
    [from, to] = this._clampRange(from, to);
    return this.doc.slice(from, to);
  }

  docHash() {
    const liveSpans = [];
    for (const p of this.pieces) {
      if (!p.dead) liveSpans.push(p.author, p.marks | 0, p.len);
    }
    return hashString(`${this.doc} ${liveSpans.join(',')}`);
  }

  collabVersion() {
    return this._collabVersion;
  }

  collabSendable() {
    if (this._unconfirmed.length === 0) return null;
    const author = this._unconfirmed[0].author;
    return {
      version: this._collabVersion,
      batch: {
        author,
        changes: this._unconfirmed.map((u) =>
          u.kind === 'mark'
            ? { kind: 'mark', from: u.from, to: u.to, mark: u.mark, on: u.on, timeMs: u.timeMs }
            : { kind: 'edit', from: u.from, delLen: u.delLen, ins: u.ins, timeMs: u.timeMs },
        ),
      },
    };
  }

  // Mirrors Editor::last_block_splice: `[first, oldLen, newLen]` for the
  // blocks the last collabReceive changed, null once anything else did.
  lastBlockSplice() {
    return this._blockSplice ? this._blockSplice.slice() : null;
  }

  collabReceive(batch, own, positions = []) {
    if (own) {
      this._unconfirmed.splice(0, batch.changes.length);
      this._collabVersion += batch.changes.length;
      this._blockSplice = [0, 0, 0];
      return positions.slice();
    }
    let mapped = positions.slice();
    let splice = null;
    for (const change of batch.changes) {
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
      // 1. Fold the remote change through our still-unconfirmed local edits (which
      //    the remote author's view didn't know about yet) to find where it lands
      //    in *our* current live doc.
      let mFrom = change.from;
      let mDelLen = change.delLen;
      for (const u of this._unconfirmed) {
        if (u.kind !== 'edit') continue;
        const newFrom = mapPos(mFrom, u.from, u.delLen, u.ins.length, 'left');
        const newEnd = mapPos(mFrom + mDelLen, u.from, u.delLen, u.ins.length, 'left');
        mFrom = newFrom;
        mDelLen = newEnd - newFrom;
      }
      // 2. Apply it there, attributed to the batch author; inserted text inherits
      //    marks the same way a local insert would (marksAt at the mapped point).
      const effMarks = change.ins.length ? this.marksAt(mFrom) : 0;
      const insertRuns = change.ins.length ? [{ author: batch.author, len: change.ins.length, marks: effMarks }] : [];
      // A line's '\n' belongs to it, so the line holding `mFrom` keeps its
      // start and anchors both sides of the splice.
      const countBefore = this.blockCount();
      const first = this.blockAt(mFrom);
      const lastOld = this.blockAt(mFrom + mDelLen);
      this._spliceDocAndPieces(mFrom, mFrom + mDelLen, change.ins, insertRuns);
      const lastNew = this.blockAt(mFrom + change.ins.length);
      if (mDelLen || change.ins.length) {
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
        insLen: change.ins.length,
        delLen: mDelLen,
        preview: makePreview(change.ins, ''),
      });
      // 3. Shift every locally-stored position over the change we just applied.
      //    Bias to the right: the remote (authority, during a rebase) text wins
      //    position ties, matching the Rust `ChangeSet::map` tie-break in §4.
      const remap = (pos) => mapPos(pos, mFrom, mDelLen, change.ins.length, 'right');
      for (const u of this._unconfirmed) remapEntry(u, remap);
      for (const group of this.undoStack) for (const e of group) remapEntry(e, remap);
      for (const group of this.redoStack) for (const e of group) remapEntry(e, remap);
      // The remote change stays out of an open group, but the group's own
      // entries must still shift over it.
      for (const e of this._pendingGroup || []) remapEntry(e, remap);
      this._rebaseTypingRun(mFrom, mDelLen, change.ins.length);
      mapped = mapped.map(remap);
    }
    this._collabVersion += batch.changes.length;
    this._blockSplice = splice || [0, 0, 0];
    return mapped;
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
}

export class WgServer {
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
