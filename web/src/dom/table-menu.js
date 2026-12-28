// The right-click menu inside a table and on a numbered item: the table
// toolbar's actions with their long labels and the numbering ones, at the
// pointer. A right click outside the selection first puts the caret where it
// was made, so the menu acts on what is under the pointer, as in Google Docs
// and Word.
import { tableMenuActions } from './table-actions.js';
import { listMenuActions } from './list-numbers.js';
import { ORDERED } from './model.js';
import { follow, tableHere } from './table-grid.js';
import { placeBy, putOver } from './place.js';
import { t } from './phrases.js';
import { activeBy, onScroll, targetBy } from './tree.js';

// How far left of its text a finger finds the number of an item.
const NUMBER_PX = 40;

export class TableMenu {
  constructor(host) {
    this.host = host;
    const { page, signal } = host;
    const doc = page.ownerDocument;
    this.el = doc.createElement('div');
    this.el.className = 'tpw-table-menu';
    this.el.setAttribute('role', 'menu');
    this.el.setAttribute('contenteditable', 'false');
    this.el.hidden = true;
    putOver(this.el, page);
    page.addEventListener('contextmenu', (e) => this._open(e), { signal });
    // Capture, so the editor never sees a click that only closes the menu
    // as a caret move, and Escape closes the menu before anything else.
    doc.addEventListener('mousedown', (e) => {
      if (!this.el.hidden && !this.el.contains(targetBy(e, this.el))) this.close();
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
    onScroll(page, (e) => {
      if (!this.el.hidden && e.target !== this.el && this._moved()) this.close(this.el.contains(activeBy(this.el)));
    }, signal);
  }

  // Whether the user scrolled what the menu was opened on away. The view scrolls
  // too, to keep the text still when something above it grows, and a peer's text
  // or a font can move it within the page. Neither may take the menu.
  _moved() {
    const now = this._place();
    if (!now || !this.at) return true;
    if (Math.abs(now.top - this.at.top) <= 2 && Math.abs(now.left - this.at.left) <= 2) return false;
    if (Math.abs(now.within - this.at.within) <= 1) return true;
    this.at = now;
    return false;
  }

  _place() {
    const { td, item } = this._selectionParts();
    if (!td && !item) return null;
    const { top, left } = (item ?? td).getBoundingClientRect();
    return { top, left, within: top - this.host.page.getBoundingClientRect().top };
  }

  close(refocus = false) {
    const wasOpen = !this.el.hidden;
    this.el.hidden = true;
    // Focus moved into the menu on open; hand it back to the cell.
    if (wasOpen && refocus) this.host.view.focus();
  }

  // Nothing in it can be used in a locked view. A number half typed waits.
  lock(on) {
    const ok = this.el.querySelector('[type=submit]');
    if (ok) ok.disabled = on;
    else this.close();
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
    // A number being typed keeps the arrows, Enter and Space to itself, and so
    // does the button after it. Tab goes between the two.
    const form = this.el.querySelector('form');
    if (form?.contains(targetBy(e, this.el))) {
      if (e.key !== 'Tab') return;
      e.preventDefault();
      const [input, ok] = form.elements;
      (activeBy(this.el) === input && !ok.disabled ? ok : input).focus();
      return;
    }
    const items = this._items();
    const at = items.indexOf(activeBy(this.el));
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
    } else {
      // Whoever types on in the text is done with a menu the mouse opened, and
      // it would cover what they write.
      if (at < 0 && (e.key.length === 1 || e.key === 'Enter' || e.key === 'Backspace')) this.close();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    to?.focus();
  }

  // The <td> and the numbered <li> a node is in, each null outside one.
  _parts(node) {
    const view = this.host.view;
    const li = (node?.nodeType === 1 ? node : node?.parentNode)?.closest?.('li');
    return { td: view.cells._cellEl(node), item: li?.tpwRow?.kind === ORDERED ? li : null };
  }

  // The same for the caret or the cell selection's head.
  _selectionParts() {
    const view = this.host.view;
    view.getSelection();
    return this._parts(view.posToDom(view.sel.head)?.node ?? null);
  }

  // Opens it at a button of the table bar, for whoever has no second mouse button.
  openAt(button) {
    const { left, bottom } = button.getBoundingClientRect();
    this._show(this._selectionParts(), left, bottom, true);
  }

  // The item whose number is under a finger.
  _numberAt({ clientX: x, clientY: y }) {
    const leaf = this.host.view.leaves.find(({ kind, el }) => {
      if (kind !== ORDERED) return false;
      const { left, right, top, bottom } = el.getBoundingClientRect();
      const off = getComputedStyle(el).direction === 'rtl' ? x - right : left - x;
      return y >= top && y < bottom && off >= 0 && off < NUMBER_PX;
    });
    return { td: null, item: leaf?.el ?? null };
  }

  _open(e) {
    const view = this.host.view;
    if (!this.host.live || !view.root.contains(e.target)) return;
    // Held on the text, a finger selects a word, and to copy or paste there it
    // has only the browser's own menu.
    const at = view.finger ? this._numberAt(e) : this._parts(e.target);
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
    if (item) opens.push(view.editor.blocks(item.tpwRow.idx, item.tpwRow.idx + 1)[0].pos);
    const where = follow(view.editor, opens);
    // A peer may have edited since, so the action is made again for where
    // the selection is now, unless what the menu was opened on went and it is
    // elsewhere.
    const run = (id, value) => {
      this.close();
      view.getSelection();
      const now = where().includes(null) ? null : actionsNow().find((x) => x.id === id);
      if (now && !now.disabled) this.host.perform(now, value);
      view.focus();
      this.host.update();
    };
    const doc = this.el.ownerDocument;
    this.el.textContent = '';
    this.el.setAttribute('role', 'menu');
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
    // Not in the page, where the box that scrolls the text would clip it.
    putOver(this.el, this.host.page);
    this.el.hidden = false;
    this.at = this._place();
    placeBy(this.el, { left: x0, right: x0, top: y0, bottom: y0 }, {
      gap: 0,
      end: x0 + this.el.offsetWidth > doc.documentElement.clientWidth,
    });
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
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-label', label);
    this.el.appendChild(form);
    input.focus({ preventScroll: true });
    input.select();
  }

  _caretInto(view, el, e) {
    let pos = view._posNear(e.clientX, e.clientY);
    if (!el.contains(view.posToDom(pos)?.node ?? null)) pos = (el.tpwRow?.leaf ? el.tpwRow : view._edgeLeafIn(el, false))?.start ?? null;
    if (pos === null) return;
    const head = view.posToDom(view.getSelection().head)?.node ?? null;
    if (!el.contains(head)) view.setSelection(pos);
    else view.cells.drop();
  }
}
