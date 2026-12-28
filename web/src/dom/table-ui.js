// Row, column, merge and header controls for the table holding the
// selection. The bar sits in the margin the stylesheet reserves above every
// table. When that is scrolled out of sight it stays at the top of what shows
// of the table, or just under the row being edited when that row is there.
// The same actions fill the right-click menu (table-menu.js); the bar also
// owns column resizing (table-resize.js).
import { saidOf, tableActions } from './table-actions.js';
import { TableMenu } from './table-menu.js';
import { ColumnResizer } from './table-resize.js';
import { addBar, NEAR } from './bars.js';
import { shownBox, keepPlaced } from './place.js';
import { Toast } from './toast.js';
import { t } from './phrases.js';
import { sideStep } from './keymap.js';

// What to say of a table change that suggest mode makes at once, and in any
// mode of one that leaves a suggestion nothing to stand on (see unmarked and
// mergeBesideSuggestions in suggest-tables.js).
const UNMARKED = {
  merge: 'table.unmarkedMerge', mergeStays: 'table.mergeStays', split: 'table.unmarkedSplit', widths: 'table.unmarkedWidths', columns: 'table.unmarkedColumns',
};
const GAP = 4;

export class TableToolbar {
  // `notify(message)`, when given, replaces the bar's own toast.
  constructor(view, page, { notify = null } = {}) {
    this.page = page;
    if (!notify) this.toast = new Toast(page, (message) => this.view?.announce(message));
    this.notify = notify ?? ((message) => this.toast.show(message));
    // Aborting it takes off the bar's, the menu's and the resizer's listeners.
    this._abort = new AbortController();
    this.signal = this._abort.signal;
    const doc = page.ownerDocument;
    this.el = doc.createElement('div');
    this.el.className = 'tpw-table-toolbar';
    this.el.setAttribute('contenteditable', 'false');
    this.el.setAttribute('role', 'toolbar');
    this.el.setAttribute('aria-label', t('table.label'));
    this.el.hidden = true;
    this.buttons = new Map();
    for (const a of tableActions.labels()) {
      const b = doc.createElement('button');
      b.type = 'button';
      b.textContent = a.short;
      b.title = a.label;
      b.dataset.action = a.id;
      // Keep focus and the selection in the document.
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => {
        if (!this.live) return;
        this.view.getSelection();
        const act = tableActions(this.view)?.find((x) => x.id === a.id);
        if (!act || act.disabled) return;
        // First, as the button can go with what it does.
        this.view.focus();
        this.perform(act);
        this.update();
      });
      this.buttons.set(a.id, b);
      this.el.appendChild(b);
    }
    // What only the right-click menu has.
    this.more = doc.createElement('button');
    this.more.type = 'button';
    this.more.textContent = t('toolbar.more');
    this.more.dataset.action = 'more';
    this.more.setAttribute('aria-haspopup', 'menu');
    this.more.addEventListener('mousedown', (e) => e.preventDefault());
    this.more.addEventListener('click', () => {
      if (this.live) this.menu.openAt(this.more);
    });
    this.el.appendChild(this.more);
    // As tall as the table and the bar over it. The bar sticks inside, which
    // the browser does without the lag of a scroll handler.
    this.track = doc.createElement('div');
    this.track.className = 'tpw-table-track';
    this.track.append(this.el);
    page.append(this.track);
    keepPlaced(this.el, () => this._place(), this.signal);
    this.el.addEventListener('scroll', () => this._showMore(), { signal: this.signal });
    // A plain mouse wheel only goes up and down, and the bar has no scrollbar.
    this.el.addEventListener('wheel', (e) => {
      if (e.ctrlKey || e.deltaX || this.el.scrollWidth <= this.el.clientWidth) return;
      e.preventDefault();
      this.el.scrollBy({ left: getComputedStyle(this.el).direction === 'rtl' ? -e.deltaY : e.deltaY });
    }, { signal: this.signal, passive: false });
    this.el.addEventListener('keydown', (e) => this._onKeyDown(e), { signal: this.signal });
    this.menu = new TableMenu(this);
    this.resizer = new ColumnResizer(this);
    this.attach(view);
  }

  // Runs one of tableActions and says what it did, as its button may be gone
  // and the cells it changed are not where the caret is.
  perform(action, value) {
    if (action.run(value)) this.view.announce(saidOf(this.view, action));
  }

  // As in the toolbar: the arrow keys move between the buttons, and Escape
  // goes back to the text.
  _onKeyDown(e) {
    const by = sideStep(e, this.el);
    if (e.key === 'Escape') this.view?.focus();
    else if (by) {
      const list = this._usable();
      list[(list.indexOf(e.target) + by + list.length) % list.length]?.focus();
    } else return;
    e.preventDefault();
  }

  _usable() {
    return [...this.buttons.values(), this.more].filter((b) => !b.hidden && !b.disabled);
  }

  // Goes to the first button; false while there is no bar.
  focus() {
    const first = this.el.hidden ? null : this._usable()[0];
    first?.focus({ preventScroll: true });
    return Boolean(first);
  }

  attach(view) {
    this.detach();
    this.view = view;
    const { root } = view;
    const unmarked = (e) => this.notify(t(UNMARKED[e.detail.what]));
    const leftOut = ({ detail: { rows, cols } }) => {
      const what = rows && cols ? 'table.bothLeftOut' : rows ? 'table.rowsLeftOut' : 'table.columnsLeftOut';
      this.notify(t(what, ...[rows, cols].filter(Boolean)));
    };
    root.addEventListener('tpw-unmarked-change', unmarked);
    root.addEventListener('tpw-cells-left-out', leftOut);
    // A tap where the caret is already moves nothing that would tell of it.
    const pressed = () => {
      if (!this.el.hidden && this.more.hidden === view.finger) this.update();
    };
    root.addEventListener('click', pressed);
    const removeBar = addBar(view, this.el, NEAR.table, () => this.focus());
    const remove = view.use({
      name: 'table-toolbar',
      readOnlyChanged: (v, on) => {
        this.menu.lock(on);
        this.resizer.cancel();
        this.update();
      },
      destroy: () => {
        root.removeEventListener('tpw-unmarked-change', unmarked);
        root.removeEventListener('tpw-cells-left-out', leftOut);
        root.removeEventListener('click', pressed);
        this._close();
        this.view = null;
        this.update();
      },
    });
    this._remove = () => {
      removeBar();
      remove();
    };
  }

  detach() {
    const remove = this._remove;
    this._remove = null;
    remove?.();
  }

  destroy() {
    this.detach();
    this._abort.abort();
    this.toast?.destroy();
    for (const el of [this.track, this.menu.el, this.resizer.handle]) el.remove();
  }

  _close() {
    this.menu.close();
    this.resizer.cancel();
  }

  // Whether there is a document to change: the menu and the column handles
  // stay away from a read-only view.
  get live() {
    return Boolean(this.view) && !this.view.readOnly;
  }

  update() {
    if (this.view) this.view.keepingFocus(() => this._update());
    else this._update();
  }

  _update() {
    const at = this.live ? this.view.tableShape() : null;
    const actions = at?.el.isConnected ? tableActions(this.view, at) : null;
    if (!actions) {
      this.el.hidden = true;
      this.resizer.offer(null);
      return;
    }
    this.more.hidden = !this.view.finger;
    for (const a of actions) {
      const b = this.buttons.get(a.id);
      // Merge shows only for a cell selection and split only on a merged
      // cell, so the bar stays one short line above the table.
      b.hidden = Boolean(a.hidden || (a.disabled && (a.id === 'merge' || a.id === 'split')));
      b.disabled = Boolean(a.disabled);
      if ('checked' in a) b.setAttribute('aria-pressed', String(a.checked));
    }
    this.table = at.el;
    this.el.hidden = false;
    this._place();
    this._showMore();
    this.resizer.offer(at);
  }

  _place() {
    if (!this.table?.isConnected) return;
    this.resizer.follow();
    const pageBox = this.page.getBoundingClientRect();
    const box = this.table.getBoundingClientRect();
    const height = this.el.offsetHeight;
    const top = box.top - height - GAP;
    const { style } = this.track;
    style.top = `${Math.round(top - pageBox.top)}px`;
    style.left = `${Math.round(box.left - pageBox.left)}px`;
    style.height = `${Math.round(box.bottom - top)}px`;
    const seen = shownBox(this.page);
    const stuck = Math.min(seen.top + GAP, box.bottom - height);
    let at = Math.max(top, stuck);
    if (at > top) at = this._clearOfText(at, height, seen.bottom);
    // Sticking needs a box of ours that scrolls. In an editor that grows with
    // its text the host's page scrolls.
    const { scroller } = this.view;
    // It sticks to the top of the box, which can be above what shows of the
    // window beside an on-screen keyboard.
    const sticks = at === stuck && scroller?.contains(this.page) && scroller.scrollHeight > scroller.clientHeight + 1
      && seen.top <= scroller.getBoundingClientRect().top + scroller.clientTop + 1;
    this.el.style.position = at === top || sticks ? '' : 'absolute';
    this.el.style.top = this.el.style.position ? `${Math.round(at - top)}px` : '';
  }

  // Where a bar `height` tall goes instead of `at`, if there it would cover
  // the row being edited: under that row, or under the caret's line in a row
  // that reaches the `bottom` of the window.
  _clearOfText(at, height, bottom) {
    const { view } = this;
    const leaf = view._leafRowAt(view.sel.head);
    const row = leaf?.el?.closest('tr')?.getBoundingClientRect();
    const covers = (r) => r && r.top < at + height && r.bottom > at;
    const under = (r) => r.bottom + GAP;
    if (!covers(row)) return at;
    if (under(row) + height <= bottom) return under(row);
    const caret = view._caretRect(leaf, view.sel.head) ?? leaf.el.getBoundingClientRect();
    return covers(caret) ? under(caret) : at;
  }

  // Names the ends that have buttons past them, which the stylesheet fades.
  _showMore() {
    const past = Math.abs(this.el.scrollLeft);
    const start = past > 1;
    const end = this.el.scrollWidth - this.el.clientWidth - past > 1;
    this.el.dataset.more = start && end ? 'both' : start ? 'start' : end ? 'end' : '';
  }
}
