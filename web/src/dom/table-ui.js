// Row, column, merge and header controls for the table holding the
// selection. The bar sits in the margin the stylesheet reserves above every
// table, positioned from the table's offsetTop inside the same scrolling
// page, so it moves with the table and never covers the text being edited.
// The same actions fill the right-click menu (table-menu.js); the bar also
// owns column resizing (table-resize.js).
import { tableActions } from './table-actions.js';
import { TableMenu } from './table-menu.js';
import { ColumnResizer } from './table-resize.js';

export class TableToolbar {
  constructor(view, page) {
    this.view = view;
    this.page = page;
    const doc = page.ownerDocument;
    this.el = doc.createElement('div');
    this.el.className = 'wg-table-toolbar';
    this.el.setAttribute('contenteditable', 'false');
    this.el.setAttribute('role', 'toolbar');
    this.el.setAttribute('aria-label', 'Table');
    this.el.hidden = true;
    this.buttons = new Map();
    for (const a of tableActions.ids) {
      const b = doc.createElement('button');
      b.type = 'button';
      b.textContent = a.short;
      b.title = a.label;
      b.dataset.action = a.id;
      // Keep focus and the selection in the document.
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => {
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
    this.menu = new TableMenu(this);
    this.resizer = new ColumnResizer(this);
  }

  update() {
    const t = this.view.tableAtSelection();
    const actions = t?.table.el?.isConnected ? tableActions(this.view) : null;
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
    const table = t.table.el;
    const pageBox = this.page.getBoundingClientRect();
    const box = table.getBoundingClientRect();
    this.el.hidden = false;
    const top = box.top - pageBox.top - this.el.offsetHeight - 4;
    this.el.style.top = `${Math.round(top)}px`;
    this.el.style.left = `${Math.round(box.left - pageBox.left)}px`;
  }
}
