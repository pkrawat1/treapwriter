// The right-click menu inside a table: the table toolbar's actions with
// their long labels, at the pointer. A right click outside the cell
// selection first puts the caret in the clicked cell, so the menu acts on
// the cell under the pointer, as in Google Docs and Word.
import { tableActions } from './table-actions.js';

export class TableMenu {
  constructor(host) {
    this.host = host;
    const page = host.page;
    const doc = page.ownerDocument;
    this.el = doc.createElement('div');
    this.el.className = 'wg-table-menu';
    this.el.setAttribute('role', 'menu');
    this.el.setAttribute('aria-label', 'Table');
    this.el.setAttribute('contenteditable', 'false');
    this.el.hidden = true;
    page.appendChild(this.el);
    page.addEventListener('contextmenu', (e) => this._open(e));
    // Capture, so the editor never sees a click that only closes the menu
    // as a caret move, and Escape closes the menu before anything else.
    doc.addEventListener('mousedown', (e) => {
      if (!this.el.hidden && !this.el.contains(e.target)) this.close();
    }, true);
    doc.addEventListener('keydown', (e) => {
      if (this.el.hidden) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      }
    }, true);
    doc.addEventListener('scroll', () => this.close(), true);
  }

  close() {
    this.el.hidden = true;
  }

  _open(e) {
    const view = this.host.view;
    if (!view.root.contains(e.target)) return;
    const td = view.cells._cellEl(e.target);
    if (!td) return;
    e.preventDefault();
    view.getSelection();
    if (!(view.cells.active && view.cells.covers(td))) this._caretInto(view, td, e);
    const actions = tableActions(view);
    if (!actions) return;
    const doc = this.el.ownerDocument;
    this.el.textContent = '';
    for (const a of actions) {
      if (a.hidden) continue;
      const b = doc.createElement('button');
      b.type = 'button';
      b.textContent = a.label;
      b.dataset.action = a.id;
      b.disabled = Boolean(a.disabled);
      if ('checked' in a) {
        b.setAttribute('role', 'menuitemcheckbox');
        b.setAttribute('aria-checked', String(a.checked));
      } else {
        b.setAttribute('role', 'menuitem');
      }
      b.addEventListener('mousedown', (ev) => ev.preventDefault());
      b.addEventListener('click', () => {
        this.close();
        a.run();
        view.focus();
        this.host.update();
      });
      this.el.appendChild(b);
    }
    this.el.hidden = false;
    // Inside the window: flip left or up when the pointer is near an edge.
    const pageBox = this.host.page.getBoundingClientRect();
    const w = this.el.offsetWidth;
    const h = this.el.offsetHeight;
    const win = doc.defaultView;
    const x = e.clientX + w > win.innerWidth ? Math.max(0, e.clientX - w) : e.clientX;
    const y = e.clientY + h > win.innerHeight ? Math.max(0, e.clientY - h) : e.clientY;
    this.el.style.left = `${Math.round(x - pageBox.left)}px`;
    this.el.style.top = `${Math.round(y - pageBox.top)}px`;
  }

  _caretInto(view, td, e) {
    const doc = view.doc;
    let pos = null;
    const r = doc.caretRangeFromPoint?.(e.clientX, e.clientY);
    if (r && td.contains(r.startContainer)) pos = view.domToPos(r.startContainer, r.startOffset);
    if (pos === null) pos = view._edgeLeafIn(td, false)?.start ?? null;
    if (pos === null) return;
    const cur = view.cells._cellEl(view.posToDom(view.getSelection().head)?.node ?? null);
    if (cur !== td) view.setSelection(pos);
    else view.cells.drop();
  }
}
