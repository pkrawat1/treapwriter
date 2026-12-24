// Row, column, merge and header controls for the table holding the
// selection. The bar sits in the margin the stylesheet reserves above every
// table, positioned from the table's offsetTop inside the same scrolling
// page, so it moves with the table and never covers the text being edited.
// The same actions fill the right-click menu (table-menu.js); the bar also
// owns column resizing (table-resize.js).
import { tableActions } from './table-actions.js';
import { TableMenu } from './table-menu.js';
import { ColumnResizer } from './table-resize.js';
import { t } from './phrases.js';

export class TableToolbar {
  constructor(view, page) {
    this.page = page;
    // Aborting it takes off the bar's, the menu's and the resizer's listeners.
    this._abort = new AbortController();
    this.signal = this._abort.signal;
    const doc = page.ownerDocument;
    this.el = doc.createElement('div');
    this.el.className = 'wg-table-toolbar';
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
        act.run();
        this.view.focus();
        this.update();
      });
      this.buttons.set(a.id, b);
      this.el.appendChild(b);
    }
    page.appendChild(this.el);
    this.el.addEventListener('scroll', () => this._showMore(), { signal: this.signal });
    // A plain mouse wheel only goes up and down, and the bar has no scrollbar.
    this.el.addEventListener('wheel', (e) => {
      if (e.ctrlKey || e.deltaX || this.el.scrollWidth <= this.el.clientWidth) return;
      e.preventDefault();
      this.el.scrollBy({ left: getComputedStyle(this.el).direction === 'rtl' ? -e.deltaY : e.deltaY });
    }, { signal: this.signal, passive: false });
    this.menu = new TableMenu(this);
    this.resizer = new ColumnResizer(this);
    this.attach(view);
  }

  attach(view) {
    this.detach();
    this.view = view;
    this._remove = view.use({
      name: 'table-toolbar',
      readOnlyChanged: () => {
        this._close();
        this.update();
      },
      destroy: () => {
        this._close();
        this.view = null;
        this.update();
      },
    });
  }

  detach() {
    const remove = this._remove;
    this._remove = null;
    remove?.();
  }

  destroy() {
    this.detach();
    this._abort.abort();
    for (const el of [this.el, this.menu.el, this.resizer.handle]) el.remove();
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
    const at = this.live ? this.view.tableAtSelection() : null;
    const actions = at?.table.el?.isConnected ? tableActions(this.view) : null;
    if (!actions) {
      this.el.hidden = true;
      return;
    }
    for (const a of actions) {
      const b = this.buttons.get(a.id);
      // Merge shows only for a cell selection and split only on a merged
      // cell, so the bar stays one short line above the table.
      b.hidden = Boolean(a.hidden || (a.disabled && (a.id === 'merge' || a.id === 'split')));
      b.disabled = Boolean(a.disabled);
      if ('checked' in a) b.setAttribute('aria-pressed', String(a.checked));
    }
    const table = at.table.el;
    const pageBox = this.page.getBoundingClientRect();
    const box = table.getBoundingClientRect();
    this.el.hidden = false;
    const top = box.top - pageBox.top - this.el.offsetHeight - 4;
    this.el.style.top = `${Math.round(top)}px`;
    this.el.style.left = `${Math.round(box.left - pageBox.left)}px`;
    this._showMore();
  }

  // Names the ends that have buttons past them, which the stylesheet fades.
  _showMore() {
    const past = Math.abs(this.el.scrollLeft);
    const start = past > 1;
    const end = this.el.scrollWidth - this.el.clientWidth - past > 1;
    this.el.dataset.more = start && end ? 'both' : start ? 'start' : end ? 'end' : '';
  }
}
