// Generic plugin-toolbar renderer + block-line insertion helper (Task 12).
import { blockContentStart } from './view.js';

// renderToolbarItems builds one <button> per toolbarItems entry declared by
// each plugin (table-widget.js/math-widget.js/image-widget.js's own
// toolbarItems arrays -- Task 2's declarative metadata, previously
// unconsumed by anything but hand-written page wiring in main.js). Plugin
// order in, button order out -- no sorting/grouping beyond that.
//
// DOM access goes through `container.ownerDocument`, never the bare global
// `document` -- callable against a real DOM element (browser: ownerDocument
// IS `document`) or a plain fake object in node tests (no jsdom anywhere in
// this repo's test suite -- see test/toolbar-items.test.mjs).
export function renderToolbarItems(container, view, plugins) {
  const doc = container.ownerDocument;
  for (const plugin of plugins) {
    for (const item of plugin.toolbarItems ?? []) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.id = item.id;
      btn.title = item.title;
      btn.textContent = item.label;
      btn.addEventListener('click', () => item.run(view));
      container.appendChild(btn);
    }
  }
}

// insertBlockLine(view, text) -- replaces math-widget.js's and
// image-widget.js's former `'\n' + text + '\n'` toolbar-insert shape, which
// left a stray empty block whenever the caret sat exactly at an existing
// block boundary (Task 9's review finding).
//
// Rule: add a boundary character (leading and/or trailing) ONLY on the side
// where the caret is still strictly inside its OWNING block's own content --
// never derived from adjacent character content. `head`'s owning block is
// `blockAt(head)`; that block's content range is
// [blockContentStart(editor, idx), blockContentStart(editor, idx) +
// entry.text.length). `head` past the start of that range means real
// content of the OWNING block precedes it (leading needed, splitting it
// off); `head` short of the end means real content follows (trailing
// needed). Both false (head sits at exactly that block's start AND end --
// only possible when the block is empty, e.g. a genuinely empty doc) means
// there is nothing of this block on either side of head to separate from.
//
// A first version of this derived leading/trailing from adjacent CHARACTER
// content instead (`textContent(p, p+1).length === 0` as "is p a
// boundary"), reasoning that the frozen §5 contract strips boundary
// markers from textContent uniformly on both backends. That reasoning is
// correct for INTER-block boundaries but not for the two ends of the
// document itself: on the real core (unlike this mock, which has no
// sentinels at all) position 0 is block 0's own OPEN sentinel and
// len-1 is the last block's own CLOSE sentinel -- both read as empty
// content too, exactly like a real inter-block separator, so that version
// wrongly treated doc start/end as "already separated" and dropped the
// needed boundary character there: the ∑/image toolbar buttons glued their
// insert onto the neighboring paragraph instead of starting a new block, on
// the real backend only (verified directly against pkg-node; the mock's own
// tests stayed green throughout because it has no sentinels to expose the
// gap). `blockAt`/`blockContentStart` are the frozen, already
// ownership-guarded primitives the rest of this codebase resolves position
// vs. block-content questions through for exactly this reason -- reusing
// them here, rather than re-deriving boundary-ness from raw characters, is
// what makes this correct on both backends uniformly.
//
// Four non-degenerate placements all fall out of that one rule with no
// special-casing (pinned in test/toolbar-items.test.mjs against the mock,
// and in crates/treapwriter-wasm/tests-node/toolbar-items.test.mjs against the
// real wasm build):
//   - doc start: head === the first block's own content start -- leading
//     omitted (nothing precedes); trailing added unless that block is
//     itself empty.
//   - doc end: head === the last block's own content end -- trailing
//     omitted (nothing follows, and adding one would leave a stray empty
//     final block); leading added unless that block is itself empty.
//   - mid-block interior (real content on both sides): both added -- splits
//     the block in two around the new one, same as pressing Enter twice.
//   - sitting exactly at an existing boundary on one side only (owning
//     block's own start, or its own end mid-doc): that side is omitted, the
//     other added -- adding it anyway would double the separator into a
//     stray empty block.
// The fully-empty-doc case hits BOTH short-circuits (an empty owning block
// has zero-length content, so head is simultaneously at its start AND its
// end): the insert is `text` alone, landing inside the document's own sole
// (until now empty) paragraph rather than creating a second, still-empty
// one alongside it. Unavoidable: an empty doc has no neighbor to separate
// the new text FROM, so there is no rendering of this insert that produces
// two blocks without one of them being empty.
//
// NOT a general "am I inside a table" check: `head`'s owning block could
// just as well be a table's own CELL entry (e.g. its last, still-empty
// cell) as an ordinary paragraph -- this function has no notion of "exit
// the table first". Fine for its actual callers here (math/image toolbar
// buttons act on whatever ordinary paragraph flow the caret is in) -- see
// web/src/seed.js's own doc comment for why the seed builder does NOT route
// its post-table appends through this function.
export function insertBlockLine(view, text) {
  const editor = view.editor;
  const head = view.sel.head;
  const idx = editor.blockAt(head);
  const entry = editor.blocks(idx, idx + 1)[0];
  const cs = blockContentStart(editor, idx);
  const leading = head > cs ? '\n' : '';
  const trailing = head < cs + (entry?.text.length ?? 0) ? '\n' : '';
  const insert = leading + text + trailing;

  editor.applyEdit(head, head, insert, view.authorId(), Date.now(), -1);
  view.setCaret?.(head + insert.length);
  view.refresh();
  view.notifyChange?.('block');

  return head + insert.length;
}
