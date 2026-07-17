// Mock implementation of the frozen JS API (spec §5) for `WgEditor` / `WgServer`.
//
// Backing model: a plain JS string (`doc`) plus a run-length "piece list" for
// authorship (`pieces`), mirroring the shape of the real Rust `AuthorTree` treap
// closely enough that swapping in the real WASM build is a no-op for callers:
//
//   - a *live* piece `{ author, len }` is `len` UTF-16 units of the current doc
//     text, in document order, attributed to `author`.
//   - a *dead* piece (tombstone) `{ author, len: 0, dead: true, text }` carries
//     text that used to live at that exact point in the sequence but has since
//     been deleted. It contributes zero to the live-length accounting, so its
//     "anchor position" is just the running sum of live lengths before it — this
//     is what `deletions()` reports, no transform-replay needed, same idea as the
//     real treap's in-order walk.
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
//   - `Batch.author` is one author per batch (matches the Rust struct). A single
//     WgEditor used by several authors locally (index.html's user switcher) can
//     still accumulate mixed-author `unconfirmed` entries; `collabSendable()`
//     picks the first entry's author. Not exercised by the collab demo, which
//     dedicates one WgEditor per author.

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

// --- authorship piece list -------------------------------------------------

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
      pieces.splice(i, 1, { author: p.author, len: offset }, { author: p.author, len: p.len - offset });
      return i + 1;
    }
    live += p.len;
  }
  return pieces.length;
}

function coalesceAround(pieces, idx) {
  if (idx < 0 || idx + 1 >= pieces.length) return;
  const a = pieces[idx];
  const b = pieces[idx + 1];
  if (!a.dead && !b.dead && a.author === b.author) {
    a.len += b.len;
    pieces.splice(idx + 1, 1);
  }
}

// Deletes live range [from, to) (turning removed live runs into tombstones that
// keep their original author + text) and inserts `insertRuns` (array of
// {author, len}, already known to sum to insertedText.length) as new live pieces.
// `deletedText` is the doc substring being removed, used to fill tombstone text.
// Returns the deleted runs' {author, len} — this is the `deletedSpans` that lets
// undo restore original per-author authorship instead of attributing everything
// to the undoer.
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
    deletedSpans.push({ author: p.author, len: p.len });
    tombstones.push({ author: p.author, len: 0, dead: true, text: deletedText.slice(consumed, consumed + p.len) });
    consumed += p.len;
  }
  const insertPieces = insertRuns.filter((r) => r.len > 0).map((r) => ({ author: r.author, len: r.len }));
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

export class WgEditor {
  constructor() {
    this.load('', 0);
  }

  load(text, authorId) {
    this.doc = text;
    this.pieces = text.length ? [{ author: authorId, len: text.length }] : [];
    this.lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) this.lineStarts.push(i + 1);
    }
    this.undoStack = [];
    this.redoStack = [];
    this.logEntries = [];
    this._collabVersion = 0;
    this._unconfirmed = [];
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
    const newDoc = this.doc.slice(0, from) + text + this.doc.slice(to);
    spliceLineStarts(this.lineStarts, newDoc, from, to, text.length);
    this.doc = newDoc;
    return { deletedSpans, deletedText };
  }

  _afterCommit(from, delLen, insText, author, timeMs, deletedTextForPreview) {
    this._unconfirmed.push({ from, delLen, ins: insText, author, timeMs });
    this.logEntries.push({
      author,
      timeMs,
      from,
      insLen: insText.length,
      delLen,
      preview: makePreview(insText, deletedTextForPreview),
    });
  }

  applyEdit(from, to, text, authorId, timeMs) {
    [from, to] = this._clampRange(from, to);
    const insertRuns = text.length ? [{ author: authorId, len: text.length }] : [];
    const { deletedSpans, deletedText } = this._spliceDocAndPieces(from, to, text, insertRuns);
    this.undoStack.push({ from, insertedText: text, deletedText, deletedSpans, author: authorId, timeMs });
    this.redoStack.length = 0;
    this._afterCommit(from, to - from, text, authorId, timeMs, deletedText);
    return this.doc.length;
  }

  undo() {
    const entry = this.undoStack.pop();
    if (!entry) return -1;
    const to = entry.from + entry.insertedText.length;
    this._spliceDocAndPieces(entry.from, to, entry.deletedText, entry.deletedSpans);
    this._afterCommit(entry.from, entry.insertedText.length, entry.deletedText, entry.author, Date.now(), entry.insertedText);
    this.redoStack.push(entry);
    return entry.from + entry.deletedText.length;
  }

  redo() {
    const entry = this.redoStack.pop();
    if (!entry) return -1;
    const to = entry.from + entry.deletedText.length;
    const insertRuns = entry.insertedText.length ? [{ author: entry.author, len: entry.insertedText.length }] : [];
    this._spliceDocAndPieces(entry.from, to, entry.insertedText, insertRuns);
    this._afterCommit(entry.from, entry.deletedText.length, entry.insertedText, entry.author, Date.now(), entry.deletedText);
    this.undoStack.push(entry);
    return entry.from + entry.insertedText.length;
  }

  len() {
    return this.doc.length;
  }

  lineCount() {
    return this.lineStarts.length;
  }

  lines(fromLine, toLine) {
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
        if (ovEnd > ovStart) line.spans.push([ovEnd - ovStart, p.author]);
        if (pEnd <= line.end) break;
      }
    }
    return result.map((line) => {
      let text = this.doc.slice(line.start, line.end);
      if (text.endsWith('\n')) text = text.slice(0, -1);
      // Two live pieces of the same author can be adjacent in the *live* sequence
      // while separated in the underlying piece array by a tombstone (which is
      // invisible here). Coalesce those back into one run, matching the real
      // treap's `project()` contract ("coalesced same-author runs").
      const spans = [];
      for (const [len, author] of line.spans) {
        const last = spans[spans.length - 1];
        if (last && last[1] === author) last[0] += len;
        else spans.push([len, author]);
      }
      return { text, spans };
    });
  }

  lineOfPos(pos) {
    pos = clamp(pos | 0, 0, this.doc.length);
    return lineIndexOf(this.lineStarts, pos);
  }

  posOfLine(line) {
    line = clamp(line | 0, 0, this.lineStarts.length - 1);
    return this.lineStarts[line];
  }

  text(from, to) {
    [from, to] = this._clampRange(from, to);
    return this.doc.slice(from, to);
  }

  docHash() {
    const liveSpans = [];
    for (const p of this.pieces) {
      if (!p.dead) liveSpans.push(p.author, p.len);
    }
    return hashString(`${this.doc} ${liveSpans.join(',')}`);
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
        changes: this._unconfirmed.map((u) => ({ from: u.from, delLen: u.delLen, ins: u.ins, timeMs: u.timeMs })),
      },
    };
  }

  collabReceive(batch, own, positions = []) {
    if (own) {
      this._unconfirmed.splice(0, batch.changes.length);
      this._collabVersion += batch.changes.length;
      return positions.slice();
    }
    let mapped = positions.slice();
    for (const change of batch.changes) {
      // 1. Fold the remote change through our still-unconfirmed local edits (which
      //    the remote author's view didn't know about yet) to find where it lands
      //    in *our* current live doc.
      let mFrom = change.from;
      let mDelLen = change.delLen;
      for (const u of this._unconfirmed) {
        const newFrom = mapPos(mFrom, u.from, u.delLen, u.ins.length, 'left');
        const newEnd = mapPos(mFrom + mDelLen, u.from, u.delLen, u.ins.length, 'left');
        mFrom = newFrom;
        mDelLen = newEnd - newFrom;
      }
      // 2. Apply it there, attributed to the batch author.
      const insertRuns = change.ins.length ? [{ author: batch.author, len: change.ins.length }] : [];
      this._spliceDocAndPieces(mFrom, mFrom + mDelLen, change.ins, insertRuns);
      this.logEntries.push({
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
      for (const u of this._unconfirmed) u.from = remap(u.from);
      for (const e of this.undoStack) e.from = remap(e.from);
      for (const e of this.redoStack) e.from = remap(e.from);
      mapped = mapped.map(remap);
    }
    this._collabVersion += batch.changes.length;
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
