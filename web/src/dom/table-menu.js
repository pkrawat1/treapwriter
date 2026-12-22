// The right-click menu inside a table and on a numbered item: the table
// toolbar's actions with their long labels and the numbering ones, at the
// pointer. A right click outside the selection first puts the caret where it
// was made, so the menu acts on what is under the pointer, as in Google Docs
// and Word.
import { tableMenuActions } from './table-actions.js';
import { listMenuActions } from './list-numbers.js';
import { ORDERED } from './model.js';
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
    // The Menu key and Shift+F10 open it at the caret.
    page.addEventListener('keydown', (e) => {
      if (!this.host.live) return;
      if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return;
      const at = this._selectionParts();
      const el = at.item ?? at.td;
      if (!el) return;
      e.preventDefault();
      const box = el.getBoundingClientRect();
      this._show(at, box.left + 8, box.top + 8, true);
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
    // A number being typed keeps the arrows, Enter and Space to itself.
    if (e.target.nodeName === 'INPUT') return;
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

  // The <td> and the numbered <li> a node is in, each null outside one.
  _parts(node) {
    const view = this.host.view;
    const li = (node?.nodeType === 1 ? node : node?.parentNode)?.closest?.('li');
    return { td: view.cells._cellEl(node), item: li?.wgRow?.kind === ORDERED ? li : null };
  }

  // The same for the caret or the cell selection's head.
  _selectionParts() {
    const view = this.host.view;
    view.getSelection();
    return this._parts(view.posToDom(view.sel.head)?.node ?? null);
  }

  _open(e) {
    const view = this.host.view;
    if (!this.host.live || !view.root.contains(e.target)) return;
    const at = this._parts(e.target);
    if (!at.td && !at.item) return;
    // A keyboard-raised contextmenu event has no pointer; the page's own
    // keydown handler opens it from the caret.
    if (e.clientX === 0 && e.clientY === 0) return;
    e.preventDefault();
    this._show(at, e.clientX, e.clientY, false, e);
  }

  _show({ td, item }, x0, y0, keyboard, e = null) {
    const view = this.host.view;
    view.getSelection();
    if (!keyboard && !(td && view.cells.active && view.cells.covers(td))) this._caretInto(view, item ?? td, e);
    const actionsNow = () => [...((td && tableMenuActions(view)) || []), ...listMenuActions(view)];
    const actions = actionsNow();
    if (!actions.length) return;
    const opens = [];
    if (td) {
      const st = view.cells.state();
      const cells = st ? [st.a, st.h] : [tableHere(view.editor, view.sel.head).cell];
      opens.push(...cells.map((c) => c.open));
    }
    if (item) opens.push(view.editor.blocks(item.wgRow.idx, item.wgRow.idx + 1)[0].pos);
    const where = follow(view.editor, opens);
    // A peer may have edited since, so the action is made again for where
    // the selection is now, unless what the menu was opened on went and it is
    // elsewhere.
    const run = (id, value) => {
      this.close();
      view.getSelection();
      const now = where().includes(null) ? null : actionsNow().find((x) => x.id === id);
      if (now && !now.disabled) now.run(value);
      view.focus();
      this.host.update();
    };
    const doc = this.el.ownerDocument;
    this.el.textContent = '';
    this.el.setAttribute('aria-label', t(td ? 'table.label' : 'list.menu'));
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
      b.addEventListener('click', (ev) => {
        if (b.getAttribute('aria-disabled') === 'true') return;
        // The press that asks for a number must not read as one outside.
        ev.stopPropagation();
        if (a.input) this._ask(a.input, (value) => run(a.id, value));
        else run(a.id);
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

  // Swaps the menu's entries for a number field.
  _ask({ label, value, min, max }, done) {
    const doc = this.el.ownerDocument;
    const form = doc.createElement('form');
    const field = doc.createElement('label');
    const input = doc.createElement('input');
    Object.assign(input, { type: 'number', min, max, step: 1, required: true, value });
    field.append(label, input);
    const ok = doc.createElement('button');
    ok.type = 'submit';
    ok.textContent = t('list.apply');
    form.append(field, ok);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      done(Number(input.value));
    });
    this.el.textContent = '';
    this.el.appendChild(form);
    input.focus({ preventScroll: true });
    input.select();
  }

  _caretInto(view, el, e) {
    const doc = view.doc;
    let pos = null;
    const r = doc.caretRangeFromPoint?.(e.clientX, e.clientY);
    if (r && el.contains(r.startContainer)) pos = view.domToPos(r.startContainer, r.startOffset);
    if (pos === null) pos = (el.wgRow?.leaf ? el.wgRow : view._edgeLeafIn(el, false))?.start ?? null;
    if (pos === null) return;
    const head = view.posToDom(view.getSelection().head)?.node ?? null;
    if (!el.contains(head)) view.setSelection(pos);
    else view.cells.drop();
  }
}
