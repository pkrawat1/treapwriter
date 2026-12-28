// Puts a bar or a menu beside what it belongs to, where all of it shows.

import { onScroll, parentOf, treeOf } from './tree.js';

const EDGE = 4;

// The rows of the window the user sees: an on-screen keyboard covers some, and
// a pinch shows fewer.
export function shownOfWindow(win) {
  const vv = win.visualViewport;
  return vv ? { top: vv.offsetTop, bottom: vv.offsetTop + vv.height } : { top: 0, bottom: win.innerHeight };
}

// Keeps `el`, which its stylesheet has fixed near the foot of the window, out from
// behind an on-screen keyboard.
export function liftOverKeyboard(el) {
  const win = el.ownerDocument.defaultView;
  const covered = Math.round(win.innerHeight - shownOfWindow(win).bottom);
  el.style.marginBottom = covered > 0 ? `${covered}px` : '';
}

// Whether two elements lie on each other.
export function meet(a, b) {
  const [x, y] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
  return x.left < y.right && y.left < x.right && x.top < y.bottom && y.top < x.bottom;
}

// For a panel that can lie over the text (outline.js, versions-ui.js): whether
// the cards in `column` have to wait until it is closed, as they would lie under
// it. One that the user asked for is `wanted`, and closes it instead.
export function holdsCards(panel, column, wanted) {
  if (!panel.isOpen || !panel._covers()) return false;
  // Not meet(): the panel is as tall as what shows of the text, and the column
  // has no height.
  const [a, b] = [panel.el.getBoundingClientRect(), column.getBoundingClientRect()];
  if (a.left >= b.right || b.left >= a.right) return false;
  if (wanted) panel.close();
  return !wanted;
}

// The part of the window in which something in `el`'s place can be seen:
// what every scrolling or clipping box around it leaves.
export function shownBox(el) {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  const box = { left: 0, right: doc.documentElement.clientWidth, ...shownOfWindow(win) };
  for (let at = el; at && at !== doc.body && at !== doc.documentElement; at = parentOf(at)) {
    const style = win.getComputedStyle(at);
    if (at !== el && (style.overflowX !== 'visible' || style.overflowY !== 'visible')) {
      const r = at.getBoundingClientRect();
      const left = r.left + at.clientLeft;
      const top = r.top + at.clientTop;
      box.left = Math.max(box.left, left);
      box.top = Math.max(box.top, top);
      box.right = Math.min(box.right, left + at.clientWidth);
      box.bottom = Math.min(box.bottom, top + at.clientHeight);
    }
    // Only the window clips what is fixed to it.
    if (style.position === 'fixed') break;
  }
  return box;
}

// Puts a menu or a notice for something at `near` where it shows over the
// page: in its body, or in the modal dialog, popover or full screen element
// that holds the editor, as the browser draws all else behind those. The
// styles of an editor in a shadow root do not reach out of it.
export function putOver(el, near) {
  const tree = treeOf(near);
  const home = near.closest(':modal, :fullscreen, :popover-open') ?? (tree.host ? tree : tree.body);
  if (el.parentNode !== home) home.append(el);
}

// Puts `el`, which is shown and positioned, under `anchor` (a box in window
// coordinates), or over it when there is no room below, or as near as it can
// be when there is room on neither side. One too tall for the window scrolls.
// `end` lines up the right edges instead of the left, and `within` is an
// element whose sides it stays inside.
export function placeBy(el, anchor, { gap = 6, end = false, within = null } = {}) {
  const { style } = el;
  style.maxHeight = '';
  style.overflowY = '';
  style.right = 'auto';
  style.bottom = 'auto';
  style.left ||= '0px';
  style.top ||= '0px';
  const seen = shownBox(el);
  const sides = within?.getBoundingClientRect() ?? seen;
  const now = el.getBoundingClientRect();
  let { height } = now;
  let top = anchor.bottom + gap;
  // What is scrolled out of sight takes its bar with it.
  if (anchor.bottom >= seen.top && anchor.top <= seen.bottom) {
    const room = seen.bottom - seen.top - 2 * EDGE;
    if (height > room) {
      style.maxHeight = `${Math.floor(room)}px`;
      style.overflowY = 'auto';
      height = room;
    }
    if (top + height > seen.bottom - EDGE) {
      const over = anchor.top - gap - height;
      top = over >= seen.top + EDGE ? over : Math.max(seen.top + EDGE, seen.bottom - EDGE - height);
    }
  }
  const from = Math.max(seen.left, sides.left) + EDGE;
  const to = Math.min(seen.right, sides.right) - EDGE - now.width;
  const left = Math.max(from, Math.min(end ? anchor.right - now.width : anchor.left, to));
  style.left = `${Math.round(parseFloat(style.left) + left - now.left)}px`;
  style.top = `${Math.round(parseFloat(style.top) + top - now.top)}px`;
}

// What the text from `from` to `to` takes up in the window: from its first line
// to its last. Null when it is not drawn.
export function boxOf(view, from, to) {
  const a = view.posToDom(from);
  const b = view.posToDom(to);
  if (!a || !b) return null;
  const range = view.doc.createRange();
  try {
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
  } catch {
    return null;
  }
  const rects = range.getClientRects();
  const last = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
  const first = rects.length ? rects[0] : last;
  return { left: first.left, right: last.right, top: first.top, bottom: last.bottom };
}

// Calls `place` whenever something around `el` scrolls or the window changes
// size, while `el` shows.
export function keepPlaced(el, place, signal) {
  const win = el.ownerDocument.defaultView;
  const again = (e) => {
    if (!el.hidden && !(e.target.nodeType === 1 && el.contains(e.target))) place();
  };
  onScroll(el, again, signal);
  win.addEventListener('resize', again, { signal });
  for (const type of ['resize', 'scroll']) win.visualViewport?.addEventListener(type, again, { signal });
}
