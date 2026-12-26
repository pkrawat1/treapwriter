// The one column of cards beside a page. The comment and the suggestion
// panel each build their own cards; where a card goes depends on all of
// them, so that both kinds stand beside their text in the order of the text.
import { layoutCards, columnShift } from './comments-core.js';
import { activeBy, onScroll } from './tree.js';

const columns = new WeakMap();
// How long the click of a tap can take after the finger is up.
const TAP_MS = 300;

// Where cards that lie over the page go: below their text, or above it, or
// at worst over it, but on screen while the text is.
function topOver({ y, bottom, h }, lo, hi, gap) {
  const below = bottom + gap;
  if (below + h <= hi - gap || bottom < lo || y > hi) return below;
  const above = y - gap - h;
  return above >= lo + gap ? above : Math.max(lo + gap, hi - gap - h);
}

// Puts `cards` into `panel` in this order, which is the one Tab and a screen
// reader go by. One that has the focus is not moved, as it would lose it.
export function orderCards(panel, cards) {
  const active = activeBy(panel);
  const still = active ? cards.findIndex((c) => c.contains(active)) : -1;
  let after = still < 0 ? null : cards[still];
  for (let i = (still < 0 ? cards.length : still) - 1; i >= 0; i--) {
    if (cards[i].parentNode !== panel || cards[i].nextSibling !== after) panel.insertBefore(cards[i], after);
    after = cards[i];
  }
  if (still < 0) return;
  for (let i = still + 1; i < cards.length; i++) {
    if (cards[i - 1].nextSibling !== cards[i]) panel.insertBefore(cards[i], cards[i - 1].nextSibling);
  }
}

// A panel's part of the column beside `page`. `moved(tops)` is called when
// what the other panel shows puts this one's cards elsewhere, `dropped()`
// when the user picks a card there.
export class MarginCards {
  constructor(page, { gap = 8, moved, dropped }) {
    this.page = page;
    this.gap = gap;
    this.moved = moved;
    this.dropped = dropped;
    this.released = null;
    this._watch = null;
    this._panel = null;
    this._heldAt = null;
    this.items = [];
    this.pinned = null;
    this.floating = null;
    this.tops = new Map();
    let column = columns.get(page);
    if (!column) columns.set(page, (column = { parts: [], pinnedBy: null, shown: null, floor: 0, pressed: false }));
    this.column = column;
    column.parts.push(this);
  }

  // Holds the cards still from a press on one in `panel` until its release
  // (see `pressed`), then calls `released()` of every panel of the column.
  hold(panel, released) {
    const { column } = this;
    const win = panel.ownerDocument.defaultView;
    this.released = released;
    this._panel = panel;
    this._watch = new win.AbortController();
    const opts = { signal: this._watch.signal, capture: true };
    panel.addEventListener('pointerdown', (e) => {
      win.clearTimeout(column.letGo);
      column.pressed = e.button === 0;
      this._heldAt = column.pressed ? panel.getBoundingClientRect().top : null;
    }, opts);
    // A peer's text above scrolls the page to keep the text still, and the
    // pressed button would go from under the pointer with the page.
    onScroll(panel, () => {
      const by = this._heldAt === null ? 0 : this._heldAt - panel.getBoundingClientRect().top;
      if (by) panel.style.top = `${(parseFloat(panel.style.top) || 0) + by}px`;
    }, this._watch.signal);
    // Ahead of the button's own handler, which redraws the cards.
    win.addEventListener('click', () => this._release(), opts);
    // A press let go of elsewhere has no click on the card; one that has, has
    // it right after these. That of a finger comes a while later, and nothing
    // tells of one that will not come. The second timer starts when a busy page
    // goes on, by when the click is there.
    const up = (e) => {
      if (!column.pressed) return;
      win.clearTimeout(column.letGo);
      const release = () => this._release();
      const finger = e.type === 'pointerup' && e.pointerType !== 'mouse';
      column.letGo = win.setTimeout(finger ? () => (column.letGo = win.setTimeout(release, 50)) : release, finger ? TAP_MS : 0);
    };
    // A Mac says nothing of a release while the browser's own menu is open.
    for (const type of ['pointerup', 'pointercancel', 'contextmenu']) win.addEventListener(type, up, opts);
  }

  // Whether the mouse button or a finger is down on a card. Pressing a button
  // makes its thread the active one, which moves the cards. They wait for the
  // release, or it would miss the button and the click would do nothing.
  get pressed() {
    return this.column.pressed;
  }

  _release() {
    const { column } = this;
    if (!column.pressed) return;
    column.pressed = false;
    for (const part of column.parts) {
      if (part._heldAt !== null) part._panel.style.top = '';
      part._heldAt = null;
    }
    for (const part of column.parts) part.released?.();
  }

  // The tops of `items` ({ id, y, h, at }) by id, see layoutCards. Of two pinned
  // cards the one pinned last is the one that stays beside its text, or at
  // most half a screen below it. `shown` is the part of the page on screen,
  // { lo, hi } from its top.
  layout(items, pinned = null, shown = this.column.shown) {
    const { column } = this;
    this.floating = null;
    column.shown = shown;
    if (pinned !== null && pinned !== this.pinned) column.pinnedBy = this;
    this.items = items;
    this.pinned = pinned;
    this._place();
    return this.tops;
  }

  // The user picked a card of this panel: no other panel has one in use.
  pick() {
    for (const part of this.column.parts) if (part !== this) part.dropped?.();
  }

  // As layout(), where there is no room for a column: `item` ({ id, y, bottom,
  // h }) is this panel's card in use, if any, and `lo` to `hi` the part of the
  // page on screen. Text can have a comment and a suggestion, so the cards of
  // two panels go one below the other.
  float(item, lo, hi) {
    this.clear();
    this.floating = item ?? null;
    if (!item) this.tops = new Map();
    const on = this.column.parts.filter((p) => p.floating);
    const { gap } = this;
    const all = {
      y: Math.min(...on.map((p) => p.floating.y)),
      bottom: Math.max(...on.map((p) => p.floating.bottom)),
      h: on.reduce((sum, p) => sum + p.floating.h + gap, -gap),
    };
    let top = topOver(all, lo, hi, gap);
    for (const part of on) {
      const { id, h } = part.floating;
      const same = part.tops.get(id) === top;
      part.tops = new Map([[id, top]]);
      if (part !== this && !same) part.moved(part.tops);
      top += h + gap;
    }
    return this.tops;
  }

  // Keeps the top `px` of the column free of cards.
  setFloor(px) {
    if (px === this.column.floor) return;
    this.column.floor = px;
    this._place();
  }

  // This panel's cards are not in the column.
  clear() {
    this.floating = null;
    if (this.items.length || this.pinned !== null) this.layout([]);
  }

  remove() {
    this._watch?.abort();
    this._release();
    this.column.floor = 0;
    this.clear();
    this.column.parts = this.column.parts.filter((p) => p !== this);
  }

  _place() {
    const { parts, pinnedBy, shown, floor } = this.column;
    const by = pinnedBy && pinnedBy.pinned !== null ? pinnedBy : parts.find((p) => p.pinned !== null);
    const key = (part, id) => `${parts.indexOf(part)}:${id}`;
    const all = parts.flatMap((p) => p.items.map((it) => ({ id: key(p, it.id), y: it.y, h: it.h, at: it.at })));
    const pinned = by ? key(by, by.pinned) : null;
    const tops = layoutCards(all, { gap: this.gap, pinned, reach: shown ? (shown.hi - shown.lo) / 2 : Infinity, floor });
    const shift = shown ? columnShift(all, tops, { ...shown, height: this.page.offsetHeight, pinned }) : 0;
    if (shift) for (const [id, top] of tops) tops.set(id, top - shift);
    for (const part of parts) {
      if (part.floating) continue;
      const next = new Map(part.items.map((it) => [it.id, tops.get(key(part, it.id))]));
      const same = next.size === part.tops.size && [...next].every(([id, top]) => part.tops.get(id) === top);
      part.tops = next;
      if (part !== this && !same) part.moved(next);
    }
  }
}
