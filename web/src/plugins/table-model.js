// Pure table-shape parser + minimal text diff for the table widget (Task 7)
// and structural ops (Task 6). Both functions take plain data (an `entries`
// slice, or two strings) and return plain data — no editor/view access, so
// they're independently unit-testable and O(input), never O(document).
import { TABLE, ROW, CELL, isCellDuplicate } from '../canvas/layout.js';
import { snapOffSurrogate, isLowSurrogate } from '../utf16.js';

// Parses the table subtree starting at entries[i] (must be a TABLE entry) —
// see canvas/layout.js's TABLE/ROW/CELL doc comments for the shape this
// walks: TABLE(d) + per row [ROW(d+1) + per cell [CELL(d+2) + a duplicate
// PARAGRAPH(d+3) immediately after, detected via isCellDuplicate rather than
// re-deriving that relative-depth rule here]. The table ends at the first
// entry at depth <= d (a sibling/ancestor) or when `entries` runs out —
// starting the walk at i+1 means that boundary is never entries[i] itself.
// Ragged rows (a short final row from a capped fetch, or genuinely uneven
// input) pad with `null` up to the widest row rather than throwing.
//
// `incomplete` reports WHY the walk stopped: true when it ran off the end of
// `entries` (the window was cut mid-table) rather than reaching a boundary
// entry. Without it a truncated window yields `span === entries.length - i`,
// which claims.js reads as an exact, complete span — its forward extension
// only triggers on `i + span > entries.length` — so the resolver accepts a
// claim covering only the visible prefix of the table and leaves every entry
// past the window edge unclaimed: phantom caret stops inside the island, and
// stray rows in the a11y mirror. Callers holding a known-complete slice (a
// mounted island's own claim) can ignore it.
export function tableModel(entries, i) {
  const start = entries[i];
  if (!start || start.kind !== TABLE) return null;
  const d = start.depth;

  const grid = [];
  let currentRow = null;
  let span = 1; // the TABLE entry itself
  let prev = start;
  let j = i + 1;

  while (j < entries.length && entries[j].depth > d) {
    const entry = entries[j];
    if (isCellDuplicate(prev, entry)) {
      // consumed silently: counts toward span, contributes nothing to grid.
    } else if (entry.kind === ROW && entry.depth === d + 1) {
      currentRow = [];
      grid.push(currentRow);
    } else if (entry.kind === CELL && entry.depth === d + 2 && currentRow) {
      currentRow.push({ entryIdx: j, text: entry.text });
    }
    span++;
    prev = entry;
    j++;
  }

  const cols = grid.reduce((max, row) => Math.max(max, row.length), 0);
  for (const row of grid) {
    while (row.length < cols) row.push(null);
  }

  return { rows: grid.length, cols, span, grid, incomplete: j >= entries.length };
}

// Minimal prefix/suffix diff: returns null if the strings are identical,
// otherwise {from, to, insert} (offsets in oldText) such that
// oldText.slice(0,from) + insert + oldText.slice(to) === newText.
//
// Trims the common prefix, then the common suffix of what remains (capped so
// the two never overlap on a shared repeated run). Either trim can land its
// boundary inside an old surrogate pair; the fix is the same principle both
// times — shrink the matched region by one character rather than accept a
// split, since a subset of an already-verified match is trivially still a
// valid match, whereas growing it would rely on a newText character the
// matching loop never actually checked. But the two boundaries move in
// OPPOSITE absolute directions to achieve that shrink, because of how
// they're derived from the match length: `from` *is* the matched prefix's
// length, so shrinking it means decrementing `from` (exactly what
// snapOffSurrogate does). `to` is `oldLen - <matched suffix length>`, so
// shrinking the suffix match means INCREMENTING `to`. Using snapOffSurrogate
// (backward-only) on `to` too would silently accept a *different, wrong*
// slice of newText — see task-5-report.md's Derivation section for the
// concrete fuzz-caught case this was wrong on, and the fuzz suite that now
// guards it. `newFrom`/`newTo` always move with `from`/`to` by the same
// delta, since they index the identical matched characters in newText.
export function textDelta(oldText, newText) {
  if (oldText === newText) return null;

  const oldLen = oldText.length;
  const newLen = newText.length;
  const maxCommon = Math.min(oldLen, newLen);

  let prefix = 0;
  while (prefix < maxCommon && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) prefix++;

  let suffix = 0;
  const maxSuffix = maxCommon - prefix;
  while (
    suffix < maxSuffix &&
    oldText.charCodeAt(oldLen - 1 - suffix) === newText.charCodeAt(newLen - 1 - suffix)
  ) {
    suffix++;
  }

  let from = prefix;
  let to = oldLen - suffix;
  let newFrom = prefix;
  let newTo = newLen - suffix;

  const snappedFrom = snapOffSurrogate(oldText, from);
  if (snappedFrom !== from) {
    newFrom -= from - snappedFrom;
    from = snappedFrom;
  }

  if (to > 0 && to < oldLen && isLowSurrogate(oldText.charCodeAt(to))) {
    to += 1;
    newTo += 1;
  }

  return { from, to, insert: newText.slice(newFrom, newTo) };
}
