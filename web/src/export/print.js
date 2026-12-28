// Printing a virtualized document. The browser prints the DOM it has, which
// for a long document is only the blocks near the viewport, so the whole
// document is rendered for the duration of the print and the window comes
// back afterwards. Past `maxBlocks` the browser would lay out pages for
// minutes, so a notice prints instead of a silently truncated document.

import { hasLines, pageCss, setupOf } from '../page-setup.js';
import { printsHeaders } from '../dom/page-setup-ui.js';
import { pageLocale, t } from '../dom/phrases.js';
import { activeBy, holds } from '../dom/tree.js';
import { documentIR } from './doc-io.js';
import { titleOf } from './html.js';
import { Style } from '../dom/style.js';

// Above the longest table that comes in as one (table-limits.js).
export const PRINT_MAX_BLOCKS = 50_000;

// What the editor is in often has the height of the screen and hides or
// scrolls the rest, and paper has neither. A box that is fixed would also be
// on every page, one that sits in a line is cut through between two pages, and
// one moved or scaled runs off the sheet.
const AROUND = 'data-tpw-print';
const AROUND_CSS = `@media print {
  [${AROUND}] {
    height: auto !important;
    max-height: none !important;
    overflow: visible !important;
    contain: none !important;
    content-visibility: visible !important;
    transform: none !important;
    translate: none !important;
    scale: none !important;
    rotate: none !important;
    zoom: 1 !important;
    filter: none !important;
  }
  [${AROUND}~='fixed'] {
    position: static !important;
  }
  [${AROUND}~='inline'] {
    display: block !important;
  }
}`;

// Views that a PrintPrep has in hand. The File menu and createEditor each
// make one, and a page may have both for the same view.
const busy = new WeakSet();

// The date as the fields of a header and footer have it.
export function dateNow() {
  try {
    return new Date().toLocaleDateString(pageLocale(), { dateStyle: 'long' });
  } catch {
    return new Date().toLocaleDateString();
  }
}

// `setup` as rules for paper, the title that it asks for looked up in `ir()`.
export function rulesFor(setup, ir, name) {
  const asks = JSON.stringify(setup).includes('{title}');
  return pageCss(setup, { name, title: asks ? titleOf(ir()) : '', date: dateNow() });
}

const preps = new Set();
let asked = null;

// Prints on the paper of `view`, wherever the focus is.
export function printFrom(view) {
  asked = view;
  // The browser may put the print off, as it does while the page loads, or
  // never get to it. Whatever the user does next is not about it any more.
  const over = new AbortController();
  for (const type of ['keydown', 'pointerdown']) {
    window.addEventListener(type, () => {
      asked = null;
      over.abort();
    }, { capture: true, signal: over.signal });
  }
  window.print();
}

// A page setup holds for all that is printed, so only one can have a say.
// Of several editors it is the one that was asked to print, that has the focus
// or that alone shows, and else none, for then the page itself is printed.
function whosePaper() {
  const parts = new Map();
  for (const prep of preps) {
    const view = prep.getView();
    if (view && !view._destroyed) parts.set(view, [...(parts.get(view) ?? []), ...prep.parts()]);
  }
  const views = [...parts.keys()];
  if (views.length < 2) return views[0] ?? null;
  if (parts.has(asked)) return asked;
  const focused = views.find((view) => {
    const near = [view.root, view.root.closest('.tpw-editor'), ...parts.get(view)].filter(Boolean);
    return near.some((el) => holds(el, activeBy(el)));
  });
  if (focused) return focused;
  const shown = views.filter((view) => view.root.getClientRects().length);
  return shown.length === 1 ? shown[0] : null;
}

export class PrintPrep {
  // `notify(message)` tells the user what the browser leaves out. `parts()`
  // are the elements of the editor that are not around its text.
  constructor(getView, { maxBlocks = PRINT_MAX_BLOCKS, notify = null, parts = () => [] } = {}) {
    this.getView = getView;
    this.parts = parts;
    this.notify = notify;
    this.maxBlocks = maxBlocks;
    this.saved = null;
    this.onBefore = () => this.prepare();
    // Firefox says afterprint with the page still laid out as on paper, where
    // what the reader was looking at cannot be found. It is asked at every
    // frame, since it reports no change that came and went between two.
    this.onAfter = () => {
      this.leaving = true;
      const look = () => {
        if (!this.leaving) return;
        if (this.mql?.matches) requestAnimationFrame(look);
        else this.restore();
      };
      look();
    };
    preps.add(this);
    window.addEventListener('beforeprint', this.onBefore);
    window.addEventListener('afterprint', this.onAfter);
    // A browser that has those events must not be heard here: between
    // beforeprint and laying out the pages Chrome says that the medium is the
    // screen, which would undo what was prepared.
    const told = 'onbeforeprint' in window;
    this.leaving = false;
    this.mql = window.matchMedia?.('print');
    this.onMedia = (e) => {
      if (e.matches) this.prepare();
      else this.restore();
    };
    if (!told) this.mql?.addEventListener?.('change', this.onMedia);
  }

  // Idempotent, should a browser say twice that it prints.
  prepare() {
    this.leaving = false;
    if (this.saved) return;
    const view = this.getView();
    if (!view || view._destroyed || busy.has(view)) return;
    busy.add(view);
    this.saved = { view, virtualizeAbove: view.virtualizeAbove, notice: null, undo: freeFromBoxes(view.root) };
    if (view === whosePaper()) this._setUp(view);
    const count = view.editor.blockCount();
    if (view._heights && count > this.maxBlocks) {
      const el = document.createElement('div');
      el.className = 'tpw-print-notice';
      el.setAttribute('data-active', '');
      el.textContent = t('export.tooLongToPrint', count);
      view.root.parentNode.insertBefore(el, view.root);
      this.saved.notice = el;
      return;
    }
    view.virtualizeAbove = Infinity;
    if (view._heights) view._sync();
    const marks = [view.contents?.mark(), view.notes?.mark()];
    this.saved.unmark = () => marks.forEach((undo) => undo?.());
  }

  // The paper of the document. Those rules hold in the document only, not in a
  // shadow root, and for the page of an app that fills it by its name
  // (export.css), which the browser does not tell before it lays pages out.
  _setUp(view) {
    const setup = setupOf(view.editor);
    if (!setup) return;
    this.saved.sheet = new Style(view.doc);
    this.saved.sheet.set(['', 'tpw-app'].map((name) => rulesFor(setup, () => documentIR(view.index, { suggestions: 'keep' }), name)).join(''));
    this.saved.untold = hasLines(setup) && !printsHeaders(view.doc.defaultView);
  }

  restore() {
    this.leaving = false;
    const s = this.saved;
    if (!s) return;
    this.saved = null;
    asked = null;
    busy.delete(s.view);
    s.unmark?.();
    s.undo();
    s.notice?.remove();
    s.sheet?.remove();
    s.view.virtualizeAbove = s.virtualizeAbove;
    if (!s.view._destroyed && s.view.editor.blockCount() > s.virtualizeAbove) s.view._sync();
    if (s.untold) this.notify?.(t('page.noBoxes'));
  }

  destroy() {
    preps.delete(this);
    window.removeEventListener('beforeprint', this.onBefore);
    window.removeEventListener('afterprint', this.onAfter);
    this.mql?.removeEventListener?.('change', this.onMedia);
    this.restore();
  }
}

// Marks what `root` is in, out of shadow trees and through slots, and brings
// the rules for it along: a sheet does not reach from one tree into another.
// Returns a function that undoes it.
function freeFromBoxes(root) {
  const marked = [];
  const up = (el) => el.assignedSlot ?? el.parentElement ?? el.getRootNode().host;
  for (let el = up(root); el; el = up(el)) {
    // Another editor on the page may have marked it.
    if (el.hasAttribute(AROUND)) continue;
    const { position, display } = getComputedStyle(el);
    marked.push([el, `${position === 'fixed' ? 'fixed' : ''} ${display.startsWith('inline-') ? 'inline' : ''}`.trim()]);
  }
  for (const [el, how] of marked) el.setAttribute(AROUND, how);
  const styles = [...new Set(marked.map(([el]) => el.getRootNode()))].map((home) => new Style(home));
  for (const style of styles) style.set(AROUND_CSS);
  return () => {
    for (const [el] of marked) el.removeAttribute(AROUND);
    for (const style of styles) style.remove();
  };
}
