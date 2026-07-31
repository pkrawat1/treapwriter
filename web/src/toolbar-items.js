// Generic plugin-toolbar renderer + block-line insertion helper (Task 12).
//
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
// Rule: add a boundary character (leading and/or trailing) ONLY on a side
// that doesn't already have one immediately adjacent to the caret -- doc
// start/end count as an implicit boundary on their own side (nothing needs
// separating from "nothing", and adding one anyway would leave a stray
// trailing/leading empty block). `editor.textContent(p, p + 1).length === 0`
// is the existing, backend-agnostic "is p a block boundary/sentinel"
// predicate this codebase already relies on (view.js's `blockContentStart`
// doc comment: the frozen §5 contract strips boundary markers from
// textContent, so a boundary position always reads back as empty content --
// a literal '\n' for this mock, a zero-width open/close sentinel for the
// real core; the check is the same either way).
//
// Four non-degenerate placements all fall out of that one rule with no
// special-casing (pinned in test/toolbar-items.test.mjs):
//   - doc start (head===0): no leading (nothing precedes to separate from);
//     trailing unless the doc's own first character is already a boundary.
//   - doc end (head===len): trailing omitted (nothing follows, and adding
//     one would leave a stray empty final block); leading unless already at
//     one.
//   - mid-block interior (real content on both sides): both added -- splits
//     the block in two around the new one, same as pressing Enter twice.
//   - sitting exactly at an existing boundary on one side only (block start,
//     or block end mid-doc): that side is omitted, the other added --
//     adding it anyway would double the separator into a stray empty block.
// The fully-empty-doc case (head===len===0) hits BOTH short-circuits: no
// leading, no trailing -- the insert is `text` alone, landing inside the
// document's own sole (until now empty) paragraph rather than creating a
// second, still-empty one alongside it. Unavoidable: an empty doc has no
// neighbor to separate the new text FROM, so there is no rendering of this
// insert that produces two blocks without one of them being empty.
//
// NOT a general "am I inside a table" check: it reads adjacent CHARACTER
// content only, so it cannot tell "already past a real top-level boundary"
// apart from "sitting inside a table's own internal cell separator" (the two
// are the same character, a literal '\n' on this mock). Fine for its actual
// callers here (math/image toolbar buttons act on whatever ordinary
// paragraph flow the caret is in) -- see web/src/seed.js's own doc comment
// for why the seed builder does NOT route its post-table appends through
// this function.
export function insertBlockLine(view, text) {
  const editor = view.editor;
  const head = view.sel.head;
  const len = editor.len();
  const atBoundary = (p) => editor.textContent(p, p + 1).length === 0;
  const leading = head === 0 || atBoundary(head - 1) ? '' : '\n';
  const trailing = head === len || atBoundary(head) ? '' : '\n';
  const insert = leading + text + trailing;

  editor.applyEdit(head, head, insert, view.authorId(), Date.now(), -1);
  view.setCaret?.(head + insert.length);
  view.refresh();
  view.notifyChange?.('block');

  return head + insert.length;
}
