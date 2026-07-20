// Rich clipboard (L5): copy/cut the selection as structured HTML (+ text
// fallback), paste HTML/plain-text back as blocks + marks. Pure JS, no
// core/wasm change — composes the existing applyEdit/setBlockKind/toggleMark
// surface. Spec: docs/superpowers/specs/2026-07-17-clipboard.md.
//
// IR = Block[]; Block = { kind: number, inlines: Inline[] }; Inline = { text,
// marks }. One Block per editor LINE — block kind is a per-line property in
// this core model (not a multi-line container), so every function here keeps
// that 1:1 mapping: selectionToIR/htmlToIR/textToIR each produce exactly one
// Block per resulting line, and applyIR relies on the same invariant to
// compute per-block line offsets by walking inline text lengths plus one '\n'
// between consecutive blocks.

// Marks(u8) bitflags — frozen contract, spec §10.5. Duplicated (not imported)
// from mock-editor.js: like view.js, this file must stay backend-agnostic (it
// runs against the real WASM editor too), so it can't depend on the mock.
const MARK_BOLD = 1;
const MARK_ITALIC = 2;
const MARK_UNDERLINE = 4;
const MARK_CODE = 8;
const ALL_MARK_BITS = [MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE];

// Block kinds (u8) — frozen contract, mirrors crates/wordgard-core/src/block.rs.
// Duplicated for the same backend-agnostic reason as the MARK_* constants.
const BLOCK_PARAGRAPH = 0;
const BLOCK_H1 = 1;
const BLOCK_H2 = 2;
const BLOCK_H3 = 3;
const BLOCK_H4 = 4;
const BLOCK_H5 = 5;
const BLOCK_H6 = 6;
const BLOCK_QUOTE = 7;
const BLOCK_CODE = 8;
const BLOCK_BULLET = 9;
const BLOCK_ORDERED = 10;

// kind -> tag for irToHtml. PARAGRAPH (0) and any unrecognized kind fall back
// to <p> via the lookup's `?? 'p'` at the call site; BULLET/ORDERED aren't
// here because they're handled specially (grouped into <ul>/<ol><li>).
const BLOCK_KIND_TAG = {
  [BLOCK_H1]: 'h1',
  [BLOCK_H2]: 'h2',
  [BLOCK_H3]: 'h3',
  [BLOCK_H4]: 'h4',
  [BLOCK_H5]: 'h5',
  [BLOCK_H6]: 'h6',
  [BLOCK_QUOTE]: 'blockquote',
  [BLOCK_CODE]: 'pre',
};

// tag -> kind for htmlToIR's block-level dispatch (the mapping table's
// reverse direction). 'p' is listed explicitly (rather than falling through
// to the generic "unknown container" path) so sibling <p> tags each close
// out their own Block instead of merging into one running paragraph.
const TAG_BLOCK_KIND = {
  p: BLOCK_PARAGRAPH,
  h1: BLOCK_H1,
  h2: BLOCK_H2,
  h3: BLOCK_H3,
  h4: BLOCK_H4,
  h5: BLOCK_H5,
  h6: BLOCK_H6,
  blockquote: BLOCK_QUOTE,
  pre: BLOCK_CODE,
};

// tag -> mark bit for both directions: htmlToIR's inline descent (input
// tolerates the <b>/<i> aliases per the spec's parsing bullet) and irToHtml's
// nesting order below (output only ever emits the canonical strong/em/u/code).
const TAG_MARK_BIT = {
  strong: MARK_BOLD,
  b: MARK_BOLD,
  em: MARK_ITALIC,
  i: MARK_ITALIC,
  u: MARK_UNDERLINE,
  code: MARK_CODE,
};

// Elements whose entire subtree (including all descendant text) must never
// reach the IR — sanitization per the spec: <script>/<style> text is source
// code/CSS, not document content, and must not become paste-visible text;
// <head> is dropped defensively even though the browser paste path already
// hands htmlToIR `doc.body`, not the full document.
const SANITIZE_IGNORE_TAGS = new Set(['script', 'style', 'head']);

// Position of the first content character of block `idx` — the frozen §5 API
// has no direct "start of block N" query (blockAt only maps the other
// direction, content-position -> block index), so this derives it: bisect for
// the leftmost position whose blockAt() is `idx` (this may land ON a
// sentinel/boundary char rather than the first content char — the real core
// wraps each block in open+close sentinels, the mock uses a single '\n'
// boundary with no separate sentinel, so the two backends disagree by 0-or-1
// positions here), then skip forward over any non-content position(s)
// (`textContent(p, p+1)` is empty exactly when `p` is itself a sentinel).
// O(log doc length) bisection + a tiny constant skip, never a doc-length scan.
function blockContentStart(editor, idx) {
  const len = editor.len();
  let lo = 0;
  let hi = len;
  if (idx > 0) {
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (editor.blockAt(mid) < idx) lo = mid + 1;
      else hi = mid;
    }
  }
  let p = lo;
  while (p < len && editor.textContent(p, p + 1).length === 0) p++;
  return p;
}

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Nests strong>em>u>code (outermost to innermost, code closest to the text) —
// a fixed order regardless of which bits are actually set, so the same
// marks value always serializes to the same HTML (spec: "so round-trips are
// stable").
function inlineToHtml({ text, marks }) {
  let html = escapeHtml(text);
  const m = marks | 0;
  if (m & MARK_CODE) html = `<code>${html}</code>`;
  if (m & MARK_UNDERLINE) html = `<u>${html}</u>`;
  if (m & MARK_ITALIC) html = `<em>${html}</em>`;
  if (m & MARK_BOLD) html = `<strong>${html}</strong>`;
  return html;
}

function inlinesToHtml(inlines) {
  return inlines.map(inlineToHtml).join('');
}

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
    const clipTo = Math.min(runTo, endCol);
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

// --- 2. irToHtml --------------------------------------------------------------

// Consecutive BULLET (or ORDERED) blocks coalesce into one <ul>/<ol> — a run
// of same-kind list blocks is exactly what selectionToIR/htmlToIR produce for
// an actual <ul>/<ol>, so grouping them back up is what makes that round-trip
// stable rather than emitting a fresh single-item list per line.
export function irToHtml(blocks) {
  const parts = [];
  let i = 0;
  while (i < blocks.length) {
    const kind = blocks[i].kind;
    if (kind === BLOCK_BULLET || kind === BLOCK_ORDERED) {
      const tag = kind === BLOCK_BULLET ? 'ul' : 'ol';
      const items = [];
      while (i < blocks.length && blocks[i].kind === kind) {
        items.push(`<li>${inlinesToHtml(blocks[i].inlines)}</li>`);
        i++;
      }
      parts.push(`<${tag}>${items.join('')}</${tag}>`);
    } else {
      const tag = BLOCK_KIND_TAG[kind] ?? 'p';
      parts.push(`<${tag}>${inlinesToHtml(blocks[i].inlines)}</${tag}>`);
      i++;
    }
  }
  return parts.join('');
}

// --- 3. irToText --------------------------------------------------------------

// Block texts joined by '\n'; list items get a plain-text '- '/'N. ' prefix.
// Numbering restarts whenever a non-ORDERED block breaks the run, matching
// how a fresh <ol> would number from 1 (kept simple, lossless-enough per spec
// — plain text can't distinguish "explicitly start=3" from "starts at 1").
export function irToText(blocks) {
  const lines = [];
  let orderedIdx = 0;
  for (const block of blocks) {
    const text = block.inlines.map((inline) => inline.text).join('');
    if (block.kind === BLOCK_BULLET) {
      lines.push(`- ${text}`);
      orderedIdx = 0;
    } else if (block.kind === BLOCK_ORDERED) {
      orderedIdx += 1;
      lines.push(`${orderedIdx}. ${text}`);
    } else {
      orderedIdx = 0;
      lines.push(text);
    }
  }
  return lines.join('\n');
}

// --- 4. htmlToIR --------------------------------------------------------------

function tagNameOf(node) {
  const name = node.tagName ?? node.nodeName ?? '';
  return typeof name === 'string' ? name.toLowerCase() : '';
}

// Real DOM nodeType constants. Fixtures/fakes built for tests only need to set
// these two (per the spec: "construct a minimal fake DOM (plain objects with
// nodeType/tagName/childNodes/textContent)" — node has no global DOMParser).
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

// Walks a DOM tree and rebuilds it as Block[], per the mapping table. `rootNode`
// is a parsed root, not an HTML string (the browser paste path runs the native
// DOMParser itself and passes its `.body` in) — see view.js's _onPaste.
export function htmlToIR(rootNode) {
  const blocks = [];
  let current = null;

  function flush() {
    if (current) blocks.push(current);
    current = null;
  }
  function open(kind) {
    flush();
    current = { kind, inlines: [] };
  }
  function pushText(text, marks) {
    if (!text) return;
    if (!current) current = { kind: BLOCK_PARAGRAPH, inlines: [] };
    current.inlines.push({ text, marks: marks | 0 });
  }

  // Inline content (already inside some Block): text becomes an Inline run
  // carrying the marks accumulated from ancestor strong/em/u/code (and their
  // b/i aliases); any other element (e.g. a bare <span>) is a transparent
  // wrapper — descend without adding a bit. Never reads an attribute off
  // `node`, only tagName/nodeType/childNodes/textContent (sanitization is
  // structural, not a filter step).
  function walkInline(node, marks) {
    if (node.nodeType === TEXT_NODE) {
      pushText(node.textContent ?? node.nodeValue ?? '', marks);
      return;
    }
    if (node.nodeType !== undefined && node.nodeType !== ELEMENT_NODE) return;
    const tag = tagNameOf(node);
    if (SANITIZE_IGNORE_TAGS.has(tag)) return;
    const bit = TAG_MARK_BIT[tag] ?? 0;
    for (const child of node.childNodes ?? []) walkInline(child, marks | bit);
  }

  // Block-level content: a recognized block tag opens a fresh Block; <ul>/<ol>
  // expand their <li> children into one Block per item; a bare mark element
  // (<strong> with no wrapping <p>) or bare text starts/continues an implicit
  // paragraph (the "unknown/block-level elements fall back to PARAGRAPH"
  // rule); anything else (a wrapper like <div>/<body>, or the fixture root
  // itself) is transparent — descend into its children at the same level.
  function walkBlock(node) {
    if (node.nodeType === TEXT_NODE) {
      const text = node.textContent ?? node.nodeValue ?? '';
      if (!/\S/.test(text)) return; // whitespace-only text between block tags carries no content
      pushText(text, 0);
      return;
    }
    if (node.nodeType !== undefined && node.nodeType !== ELEMENT_NODE) return;
    const tag = tagNameOf(node);
    if (SANITIZE_IGNORE_TAGS.has(tag)) return;

    if (tag === 'ul' || tag === 'ol') {
      flush();
      const kind = tag === 'ul' ? BLOCK_BULLET : BLOCK_ORDERED;
      for (const child of node.childNodes ?? []) {
        if (tagNameOf(child) !== 'li') continue;
        open(kind);
        for (const grand of child.childNodes ?? []) walkInline(grand, 0);
      }
      flush();
      return;
    }
    if (tag in TAG_BLOCK_KIND) {
      open(TAG_BLOCK_KIND[tag]);
      for (const child of node.childNodes ?? []) walkInline(child, 0);
      flush();
      return;
    }
    const bit = TAG_MARK_BIT[tag];
    if (bit) {
      for (const child of node.childNodes ?? []) walkInline(child, bit);
      return;
    }
    for (const child of node.childNodes ?? []) walkBlock(child);
  }

  walkBlock(rootNode);
  flush();
  return blocks;
}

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
// applyEdit, then layer block kinds and marks on top of the freshly-inserted
// range. Capability-detected independently per feature (mirrors how view.js's
// own setBlockKind()/blockKind() already guard `typeof editor.X ===
// 'function'` at their call sites) rather than an all-or-nothing switch:
// an editor with marks but not blocks (or vice versa) still gets whichever it
// supports, degrading all the way to plain text only when NEITHER exists.
//
// Undo: the applyEdit + every setBlockKind/toggleMark call below are wrapped
// in one beginUndoGroup()/endUndoGroup() transaction (capability-detected
// like every other feature here), so a rich multi-block/multi-mark paste is
// a single undo() press on a backend that supports grouping. A backend
// without it (e.g. an older mock) falls back to its old per-call undo
// granularity — degrading gracefully, same as the setBlockKind/toggleMark
// detection above.
export function applyIR(editor, from, to, blocks, author, timeMs) {
  if (from > to) [from, to] = [to, from];
  const joinedText = blocks.map((block) => block.inlines.map((inline) => inline.text).join('')).join('\n');

  const canGroup = typeof editor.beginUndoGroup === 'function' && typeof editor.endUndoGroup === 'function';
  if (canGroup) editor.beginUndoGroup();
  try {
    // Baseline marks=0 for the whole insertion (the explicit sentinel value, not
    // the -1/omitted "inherit" one _commitEdit uses for typed input): per-run
    // marks are layered on afterward via toggleMark(on=true) only (step c below
    // never turns a bit off), so starting from a clean slate is what makes
    // "only emit on=true calls" correct — inheriting whatever marks sat at the
    // paste point would otherwise leak onto runs whose IR marks don't include it.
    editor.applyEdit(from, to, joinedText, author, timeMs, 0);

    const canSetBlockKind = typeof editor.setBlockKind === 'function';
    const canToggleMark = typeof editor.toggleMark === 'function';

    let pos = from;
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      const lineStart = pos;
      if (canSetBlockKind && block.kind !== BLOCK_PARAGRAPH) {
        editor.setBlockKind(lineStart, lineStart, block.kind, author, timeMs);
      }
      for (const inline of block.inlines) {
        const runFrom = pos;
        const runTo = pos + inline.text.length;
        pos = runTo;
        const marks = inline.marks | 0;
        if (canToggleMark && marks && runTo > runFrom) {
          for (const bit of ALL_MARK_BITS) {
            if (marks & bit) editor.toggleMark(runFrom, runTo, bit, true, author, timeMs);
          }
        }
      }
      if (i < blocks.length - 1) pos += 1; // the '\n' joining this block to the next
    }

    return pos; // end of inserted content
  } finally {
    if (canGroup) editor.endUndoGroup();
  }
}
