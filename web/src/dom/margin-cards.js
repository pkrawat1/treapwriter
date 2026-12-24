// The one column of cards beside a page. The comment and the suggestion
// panel each build their own cards; where a card goes depends on all of
// them, so that both kinds stand beside their text in the order of the text.
import { layoutCards } from './comments-core.js';

const columns = new WeakMap();

// A panel's part of the column beside `page`. `moved(tops)` is called when
// what the other panel shows puts this one's cards elsewhere, and
// `released()` when the cards may move again after a press on one of either
// panel's (see `pressed`).
export class MarginCards {
  constructor(page, { gap = 8, moved, panel, released }) {
    this.gap = gap;
    this.moved = moved;
    this.released = released;
    this.items = [];
    this.pinned = null;
    this.tops = new Map();
    let column = columns.get(page);
    if (!column) columns.set(page, (column = { parts: [], pinnedBy: null, reach: Infinity, pressed: false }));
    this.column = column;
    column.parts.push(this);
    this._abort = new AbortController();
    const { signal } = this._abort;
    panel.addEventListener('pointerdown', () => { column.pressed = true; }, { signal });
    const up = () => {
      // The click comes right after this.
      if (column.pressed) setTimeout(() => this._release());
    };
    for (const type of ['pointerup', 'pointercancel']) page.ownerDocument.defaultView.addEventListener(type, up, { signal, capture: true });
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
    for (const part of column.parts) part.released();
  }

  // The tops of `items` ({ id, y, h }) by id, see layoutCards. Of two pinned
  // cards the one pinned last is the one that stays beside its text, or at
  // most half a `screen` below it.
  layout(items, pinned = null, screen = Infinity) {
    const { column } = this;
    column.reach = screen / 2;
    if (pinned !== null && pinned !== this.pinned) column.pinnedBy = this;
    this.items = items;
    this.pinned = pinned;
    this._place();
    return this.tops;
  }

  // This panel's cards are not in the column.
  clear() {
    if (this.items.length || this.pinned !== null) this.layout([]);
  }

  remove() {
    this._abort.abort();
    this._release();
    this.clear();
    this.column.parts = this.column.parts.filter((p) => p !== this);
  }

  _place() {
    const { parts, pinnedBy, reach } = this.column;
    const by = pinnedBy && pinnedBy.pinned !== null ? pinnedBy : parts.find((p) => p.pinned !== null);
    const key = (part, id) => `${parts.indexOf(part)}:${id}`;
    const all = parts.flatMap((p) => p.items.map((it) => ({ id: key(p, it.id), y: it.y, h: it.h })));
    const tops = layoutCards(all, { gap: this.gap, pinned: by ? key(by, by.pinned) : null, reach });
    for (const part of parts) {
      const next = new Map(part.items.map((it) => [it.id, tops.get(key(part, it.id))]));
      const same = next.size === part.tops.size && [...next].every(([id, top]) => part.tops.get(id) === top);
      part.tops = next;
      if (part !== this && !same) part.moved(next);
    }
  }
}
