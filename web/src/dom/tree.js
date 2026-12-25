// The document or shadow root an element is in. Once the host keeps the editor
// in a shadow root the document is the wrong one to ask: the element with the
// focus, the element at a point and the target of an event are then all the
// element that holds the shadow root, whatever goes on in it.

// The document as well for an element that is not in the page yet.
export function treeOf(el) {
  const top = el.getRootNode();
  return top.host ? top : el.ownerDocument;
}

// Whether `at` is in `outer`, in a shadow root in there or not.
export function holds(outer, at) {
  for (let up = at; up; up = up.getRootNode().host) if (outer.contains(up)) return true;
  return false;
}

// The element that has the focus, as seen from beside whichever of `near` is
// nearest to it. A toolbar can be in another tree than its text.
export function activeBy(...near) {
  let at = near[0].ownerDocument.activeElement;
  for (const el of near) {
    const own = el && treeOf(el).activeElement;
    if (own && holds(at, own)) at = own;
  }
  return at;
}

// The page's selection as seen from beside `el`. Of one inside a shadow root
// the document may only say that it is at the element that holds the root. To
// be read, not to be set.
export function selectionBy(el) {
  const sel = el.ownerDocument.getSelection();
  const tree = treeOf(el);
  if (!sel || !tree.host) return sel;
  // Chrome's own, in no standard. Firefox lets the document tell.
  if (tree.getSelection) return tree.getSelection();
  if (!sel.getComposedRanges || tree.contains(sel.focusNode)) return sel;
  let [range] = sel.getComposedRanges({ shadowRoots: [tree] });
  // Safari 17 took the roots themselves.
  if (range && !tree.contains(range.endContainer)) [range] = sel.getComposedRanges(tree);
  if (!range) return sel;
  const ends = [[range.startContainer, range.startOffset], [range.endContainer, range.endOffset]];
  if (sel.direction === 'backward') ends.reverse();
  const [[anchorNode, anchorOffset], [focusNode, focusOffset]] = ends;
  return {
    anchorNode,
    anchorOffset,
    focusNode,
    focusOffset,
    rangeCount: 1,
    isCollapsed: range.collapsed,
  };
}

// What `e`, heard at the document, was for, as seen from beside `el`. A closed
// shadow root keeps its elements out of the event's path too, so there it is
// what has the focus or lies under the pointer.
export function targetBy(e, el) {
  const at = e.composedPath()[0] ?? e.target;
  const tree = treeOf(el);
  if (!tree.host || !holds(at, tree.host)) return at;
  return ('clientX' in e ? tree.elementFromPoint(e.clientX, e.clientY) : tree.activeElement) ?? at;
}

// The element around `el`, out of a shadow root as well.
export function parentOf(el) {
  return el.assignedSlot ?? el.parentElement ?? el.getRootNode().host ?? null;
}

// The document and every shadow root around `el`. Something that scrolls is
// heard at the top of the tree it is in, as no shadow root lets that out.
export function treesAround(el) {
  const doc = el.ownerDocument;
  const trees = [doc];
  for (let top = el.getRootNode(); top && top !== doc; top = top.host?.getRootNode()) trees.push(top);
  return trees;
}

// Calls `fn` when anything around `el` or beside it scrolls, until `signal`
// aborts. An element made before it is in the page, or moved to another
// place, has other trees around it from then on, and it gets its size there.
export function onScroll(el, fn, signal) {
  const opts = { capture: true, passive: true, signal };
  let trees = [];
  const listen = () => {
    if (signal.aborted) return;
    const now = treesAround(el);
    for (const tree of trees) if (!now.includes(tree)) tree.removeEventListener('scroll', fn, opts);
    for (const tree of now) if (!trees.includes(tree)) tree.addEventListener('scroll', fn, opts);
    trees = now;
  };
  listen();
  if (typeof ResizeObserver === 'undefined') return;
  const sizes = new ResizeObserver(listen);
  sizes.observe(el);
  signal.addEventListener('abort', () => sizes.disconnect(), { once: true });
}
