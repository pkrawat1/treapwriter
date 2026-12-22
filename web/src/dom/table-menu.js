// The right-click menu inside a table: the table toolbar's actions with
// their long labels, at the pointer. A right click outside the cell
// selection first puts the caret in the clicked cell, so the menu acts on
// the cell under the pointer, as in Google Docs and Word.
import { tableMenuActions } from './table-actions.js';
import { follow, tableHere } from './table-grid.js';
import { t } from './phrases.js';

export class TableMenu {
  constructor(host) {
    this.host = host;
    const { page, signal } = host;
    const doc = page.ownerDocument;
    this.el = doc.createElement('div');
    this.el.className = 'wg-table-menu';
    this.el.setAttribute('role', 'menu');
    this.el.setAttribute('aria-label', t('table.label'));
    this.el.setAttribute('contenteditable', 'false');
    this.el.hidden = true;
    page.appendChild(this.el);
    page.addEventListener('contextmenu', (e) => this._open(e), { signal });
    // Capture, so the editor never sees a click that only closes the menu
    // as a caret move, and Escape closes the menu before anything else.
    doc.addEventListener('mousedown', (e) => {
      if (!this.el.hidden && !this.el.contains(e.target)) this.close();
    }, { capture: true, signal });
    doc.addEventListener('keydown', (e) => this._key(e), { capture: true, signal });
    // The Menu key and Shift+F10 open it at the caret's cell.
    page.addEventListener('keydown', (e) => {
      if (!this.host.live) return;
      if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return;
      const td = this._selectionCell();
      if (!td) return;
      e.preventDefault();
      const box = td.getBoundingClientRect();
      this._show(td, box.left + 8, box.top + 8, true);
    }, { signal });
    doc.addEventListener('scroll', () => this.close(), { capture: true, signal });
  }

  close(refocus = false) {
    const wasOpen = !this.el.hidden;
    this.el.hidden = true;
    // Focus moved into the menu on open; hand it back to the cell.
    if (wasOpen && refocus) this.host.view.focus();
  }

  _items() {
    return [...this.el.querySelectorAll('[role^="menuitem"]')].filter((b) => b.getAttribute('aria-disabled') !== 'true');
  }

  // Arrows, Home/End and Tab move through the enabled items, Enter and Space
  // run one, Escape closes and returns to the cell (APG menu pattern).
  _key(e) {
    if (this.el.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.close(true);
      return;
    }
    const items = this._items();
    const at = items.indexOf(this.el.ownerDocument.activeElement);
    let to = null;
    if (e.key === 'ArrowDown') to = items[(at + 1) % items.length];
    else if (e.key === 'ArrowUp') to = items[(at <= 0 ? items.length : at) - 1];
    else if (e.key === 'Home') to = items[0];
    else if (e.key === 'End') to = items[items.length - 1];
    else if (e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      this.close(true);
      return;
    } else if ((e.key === 'Enter' || e.key === ' ') && at >= 0) {
      e.preventDefault();
      e.stopPropagation();
      items[at].click();
      return;
    } else return;
    e.preventDefault();
    e.stopPropagation();
    to?.focus();
  }

  // The <td> holding the caret or the cell selection's head, or null.
  _selectionCell() {
    const view = this.host.view;
    view.getSelection();
    const p = view.posToDom(view.sel.head);
    return p ? view.cells._cellEl(p.node) : null;
  }

  _open(e) {
    const view = this.host.view;
    if (!this.host.live || !view.root.contains(e.target)) return;
    const td = view.cells._cellEl(e.target);
    if (!td) return;
    // A keyboard-raised contextmenu event has no pointer; the page's own
    // keydown handler opens it from the caret.
    if (e.clientX === 0 && e.clientY === 0) return;
    e.preventDefault();
    this._show(td, e.clientX, e.clientY, false, e);
  }

  _show(td, x0, y0, keyboard, e = null) {
    const view = this.host.view;
    view.getSelection();
    if (!keyboard && !(view.cells.active && view.cells.covers(td))) this._caretInto(view, td, e);
    const actions = tableMenuActions(view);
    if (!actions) return;
    const st = view.cells.state();
    const cells = st ? [st.a, st.h] : [tableHere(view.editor, view.sel.head).cell];
    const where = follow(view.editor, cells.map((c) => c.open));
    const doc = this.el.ownerDocument;
    this.el.textContent = '';
    for (const a of actions) {
      if (a.hidden) continue;
      const b = doc.createElement('button');
      b.type = 'button';
      b.textContent = a.label;
      b.dataset.action = a.id;
      if (a.disabled) b.setAttribute('aria-disabled', 'true');
      b.tabIndex = -1;
      if ('checked' in a) {
        b.setAttribute('role', 'menuitemcheckbox');
        b.setAttribute('aria-checked', String(a.checked));
      } else {
        b.setAttribute('role', 'menuitem');
      }
      b.addEventListener('mousedown', (ev) => ev.preventDefault());
      b.addEventListener('click', () => {
        if (b.getAttribute('aria-disabled') === 'true') return;
        this.close();
        // A peer may have edited since, so the action is made again for where
        // the selection is now, unless its cells went and it is elsewhere.
        view.getSelection();
        const now = where().includes(null) ? null : tableMenuActions(view)?.find((x) => x.id === a.id);
        if (now && !now.disabled) now.run();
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
    const x = x0 + w > win.innerWidth ? Math.max(0, x0 - w) : x0;
    const y = y0 + h > win.innerHeight ? Math.max(0, y0 - h) : y0;
    this.el.style.left = `${Math.round(x - pageBox.left)}px`;
    this.el.style.top = `${Math.round(y - pageBox.top)}px`;
    // A pointer-opened menu leaves focus in the editor, and the first arrow
    // key moves in; a keyboard-opened one takes focus at once.
    if (keyboard) this._items()[0]?.focus();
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
