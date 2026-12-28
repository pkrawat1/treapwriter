// Rich clipboard: copy the selection as structured HTML plus text, paste
// HTML or plain text back as blocks and marks. This file keeps the API the
// canvas view (view.js) uses; the DOM view uses clipboard-paste.js, which
// also handles tables, block attributes and images. Serializing and parsing
// are shared: clipboard-html.js and clipboard-parse.js.
//
// IR: see clipboard-ir.js. selectionToIR/textToIR here produce one Block per
// editor block, and applyIR writes one Block per block it creates.

import { blockContentStart } from './block-pos.js';

// Marks(u8) bitflags — frozen contract, spec §10.5. Duplicated (not imported)
// from mock-editor.js: like view.js, this file must stay backend-agnostic (it
// runs against the real WASM editor too), so it can't depend on the mock.
const ALL_MARK_BITS = [1, 2, 4, 8, 16, 32, 64];
const BLOCK_PARAGRAPH = 0;

// --- 1. selectionToIR --------------------------------------------------------

// Clips a line's coalesced spans ([len, author, marks] triples covering the
// WHOLE line, per the lines()/blocks() contract) to [startCol, endCol) and
// drops author — the IR has no author field, so two adjacent runs that only
// differed by author (and agree on marks) are re-coalesced here into one
// Inline, keeping output canonical the same way lines() coalesces spans.
function inlinesFromSpans(line, startCol, endCol) {
  const inlines = [];
  let pos = 0;
  for (const [len, , marks] of line.spans) {
    const runFrom = pos;
    const runTo = pos + len;
    pos = runTo;
    const clipFrom = Math.max(runFrom, startCol);
    // Capped at the text length: a span may also cover the block's boundary
    // character, which has no text of its own and would clip to an empty run.
    const clipTo = Math.min(runTo, endCol, line.text.length);
    if (clipTo <= clipFrom) continue;
    const text = line.text.slice(clipFrom, clipTo);
    const m = marks | 0;
    const last = inlines[inlines.length - 1];
    if (last && last.marks === m) last.text += text;
    else inlines.push({ text, marks: m });
  }
  return inlines;
}

// Walks the selected blocks, reading each one's block kind and clipping its
// mark spans to the selected span; the first/last block are clipped to the
// selection's column offsets, interior blocks are taken whole.
export function selectionToIR(editor, from, to) {
  if (from > to) [from, to] = [to, from];
  if (from === to) return [];
  const fromBlock = editor.blockAt(from);
  // Probe the last actually-selected character (to - 1), not the exclusive
  // boundary `to` itself: a selection ending exactly at the next block's
  // start (col 0) would otherwise pull in an extra, wholly-unselected
  // trailing Block for that block (blockAt(to) resolves to it even though
  // nothing of it is selected — same edge case _marksAllOn's toBlock+1 window
  // tolerates silently because an empty overlap there is inert for a boolean
  // check, but would show up here as a spurious empty block on paste).
  const toBlock = editor.blockAt(to - 1);
  const blocksData = editor.blocks(fromBlock, toBlock + 1);
  const blocks = [];
  for (let i = 0; i < blocksData.length; i++) {
    const blockIdx = fromBlock + i;
    const block = blocksData[i];
    const blockStart = blockContentStart(editor, blockIdx);
    const startCol = blockIdx === fromBlock ? from - blockStart : 0;
    const endCol = blockIdx === toBlock ? to - blockStart : block.text.length;
    blocks.push({
      kind: block.kind,
      inlines: inlinesFromSpans(block, startCol, endCol),
    });
  }
  return blocks;
}

// --- 2-4. serialize and parse live in clipboard-html.js / clipboard-parse.js

export { irToHtml, irToText, irToClipboardHtml } from './clipboard-html.js';
export { htmlToIR, parseClipboardHtml, detectSource } from './clipboard-parse.js';

// --- 5. textToIR --------------------------------------------------------------

// Each line becomes one PARAGRAPH Block with exactly one mark-0 Inline (even
// when the line is empty) — the literal reading of "each line a PARAGRAPH
// with one mark-0 inline"; applyIR/irToHtml/irToText all treat a zero-length
// inline as a no-op, so this stays equivalent to an empty-inlines Block.
export function textToIR(text) {
  return text.split('\n').map((line) => ({
    kind: BLOCK_PARAGRAPH,
    inlines: [{ text: line, marks: 0 }],
  }));
}

// --- 6. applyIR ----------------------------------------------------------------

// The paste apply: replace [from, to) with the IR's joined text in one
// applyEdit, then layer block kinds and marks on top. Each block's start
// comes from blocks() after the edit, never from counting separators: the
// core turns each '\n' into a close and an open sentinel, the mock keeps
// one newline, and arithmetic on either breaks on the other. A backend
// without blocks() falls back to the one-unit separator. Every feature is
// capability-detected, and the whole paste is one undo group where the
// backend has grouping.
export function applyIR(editor, from, to, blocks, author, timeMs) {
  if (from > to) [from, to] = [to, from];
  const texts = blocks.map((block) => block.inlines.map((inline) => inline.text).join(''));
  const canGroup = typeof editor.beginUndoGroup === 'function' && typeof editor.endUndoGroup === 'function';
  if (canGroup) editor.beginUndoGroup();
  try {
    // Exact marks 0 for the whole insertion: per-run marks are only ever
    // turned on below, so inheriting the paste point's marks would leak
    // them onto runs that do not have them.
    editor.applyEdit(from, to, texts.join('\n'), author, timeMs, 0);

    const canSetBlockKind = typeof editor.setBlockKind === 'function';
    const canToggleMark = typeof editor.toggleMark === 'function';
    const starts = blockStarts(editor, from, texts);

    let end = from;
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      const lineStart = starts[i];
      if (canSetBlockKind && block.kind !== BLOCK_PARAGRAPH && block.kind !== undefined) {
        editor.setBlockKind(lineStart, lineStart, block.kind, author, timeMs);
      }
      let pos = lineStart;
      for (const inline of block.inlines) {
        const runTo = pos + inline.text.length;
        const marks = inline.marks | 0;
        if (canToggleMark && marks && runTo > pos) {
          for (const bit of ALL_MARK_BITS) {
            if (marks & bit) editor.toggleMark(pos, runTo, bit, true, author, timeMs);
          }
        }
        pos = runTo;
      }
      end = pos;
    }
    return end; // end of inserted content
  } finally {
    if (canGroup) editor.endUndoGroup();
  }
}

function blockStarts(editor, from, texts) {
  const n = texts.length;
  if (typeof editor.blocks === 'function' && typeof editor.blockAt === 'function') {
    const idx = editor.blockAt(from);
    const rows = editor.blocks(idx, idx + n);
    if (rows.length === n && rows.every((r) => typeof r.pos === 'number')) {
      return rows.map((r, i) => (i === 0 ? from : r.pos));
    }
  }
  const starts = [];
  let pos = from;
  for (let i = 0; i < n; i++) {
    starts.push(pos);
    pos += texts[i].length + 1;
  }
  return starts;
}
