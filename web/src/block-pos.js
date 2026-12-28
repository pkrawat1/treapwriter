// Position math shared by the view, the clipboard and the widget plugins.
// Kept free of DOM and canvas imports so clipboard.js can use it without
// an import cycle through view.js (which itself imports clipboard.js).

// Position of the first content character of block `idx`. The frozen §5 API
// only exposes the position -> block-index direction (`blockAt`); this
// derives the reverse by bisecting for the leftmost position whose blockAt()
// is `idx`, then skipping forward over any leading sentinel/boundary
// position(s) (`textContent(p, p+1)` is empty exactly when `p` is itself a
// sentinel — the real core wraps each block in open/close sentinels, this
// mock uses a single '\n' boundary with no separate sentinel, so the two
// backends' bisection result differs by 0-or-1 positions here, and this skip
// step is what makes the query correct against either one). O(log doc
// length) + a tiny constant skip — never a doc-length scan, keeping caret
// math viewport-cheap regardless of document size (spec §9).
//
// The skip is ownership-guarded (`blockAt(p + 1) === idx`) because an EMPTY
// block's positions are ALL sentinels: an unguarded skip runs clean out of the
// block and returns a position owned by some LATER block, so the caret
// silently teleports out of every empty paragraph/cell it is asked to land in.
// When the block it teleports INTO sits inside a claimed widget island, the
// caret ends up parked in exactly the range vertical motion is supposed to
// step over — the demo's "ArrowDown from the paragraph above lands inside the
// table" defect. The guard stops on the last position the block still owns
// (an empty block's sole addressable position); on a block that owns no
// position at all — the mock's zero-width CELL paragraph-duplicates — it
// degrades to the raw bisection, since no correct answer exists there.
export function blockContentStart(editor, idx) {
  const len = editor.len();
  let p = bisectBlockOpen(editor, idx);
  while (p < len && editor.blockAt(p + 1) === idx && editor.textContent(p, p + 1).length === 0) p++;
  return p;
}

// The bisection half of `blockContentStart` (see its comment), without the
// trailing sentinel-skip loop — the leftmost position whose `blockAt()`
// first reaches (or exceeds) `idx`. Pulled out as its own pure, editor-
// taking function because `computeIslandCharRange` below needs the bisection
// WITHOUT the skip step at all: `blockContentStart`'s ownership guard keeps
// the caret inside its block, but char-range math wants the block's OPENING
// boundary (the sentinel itself), not its first addressable position.
// Exported (Task 6 review fix wave) so table-ops.js's `emptyCellInsertPos`
// can reuse this exact bisection instead of duplicating it — see that
// function's doc comment for why a fresh cell's content-start position
// can't just be computed by fixed arithmetic in general.
export function bisectBlockOpen(editor, idx) {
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
  return lo;
}
