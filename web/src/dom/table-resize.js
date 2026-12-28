// Column resizing by dragging the border between two columns, as in Google
// Docs. A handle follows the pointer onto a border; dragging it previews
// the widths on the <col>s and the drop stores them in the table's
// colwidths attribute: one core call, so one undo step, and a block
// attribute, so it reaches peers like any other edit. The outer borders do
// not drag: the table always fills the text column.
//
// A finger has no hovering to find a border with, so it gets a grip at the foot
// of the table for the border beside the cell the caret is in.
import { resizeColumns, columnPercents, follow } from './table-grid.js';
import { setColumnWidths, runTableEdit } from './table-commands.js';
import { shownBox } from './place.js';
import { treeOf } from './tree.js';
import { createPointerDrag } from '../plugins/pointer-drag.js';

const EDGE_PX = 5;

export class ColumnResizer {
  constructor(host) {
    this.host = host;
    const { page, signal } = host;
    const doc = page.ownerDocument;
    this.doc = doc;
    this.handle = doc.createElement('div');
    this.handle.className = 'tpw-col-handle';
    this.handle.setAttribute('contenteditable', 'false');
    this.handle.setAttribute('aria-hidden', 'true');
    this.handle.hidden = true;
    page.appendChild(this.handle);
    this.hit = null;
    this.drag = null;
    page.addEventListener('mousemove', (e) => this._hover(e), { signal });
    // A table that scrolls sideways takes its borders from under the handle.
    page.addEventListener('scroll', () => {
      if (this.drag) this._place(this.drag.table, this._borderX(this.drag.table, this.drag.i));
      else if (this.grip) this.follow();
      else this._hide();
    }, { signal, capture: true, passive: true });
    page.addEventListener('mouseleave', () => {
      if (!this.drag) this._hide();
    }, { signal });
    this.handle.addEventListener('mousedown', (e) => this._start(e));
    this.finger = createPointerDrag({
      onMove: (dx, e) => this._move(e),
      onEnd: (e) => this._endGrip(e),
      onCancel: () => this.cancel(),
    });
    this.handle.addEventListener('pointerdown', (e) => {
      if (this.grip && !this.drag && this._start(e, true)) this.finger.start(e, this.handle);
    });
  }

  get grip() {
    return this.handle.classList.contains('tpw-col-grip');
  }

  // Shows the grip for the caret's cell in `at`, the view's tableShape().
  offer(at) {
    if (this.drag) return;
    if (!at || !this.host.view.finger) {
      if (this.grip) this._hide();
      return;
    }
    const { col, colspan } = at.cell;
    const right = col + colspan - 1;
    const i = right + 1 < at.el.tpwColgroup.children.length ? right : col - 1;
    this._hide();
    if (i < 0) return;
    this.hit = { table: at.el, i };
    this.handle.classList.add('tpw-col-grip');
    this.follow();
  }

  // Keeps the grip on its border, or at the foot of what shows of the table.
  follow() {
    if (!this.grip || this.drag) return;
    const { table, i } = this.hit;
    if (table.isConnected) this._place(table, this._borderX(table, i));
  }

  // A tap was meant for the text under the grip.
  _endGrip(e) {
    const { view } = this.host;
    const moved = this.drag.next !== this.drag.widths;
    if (moved) {
      this._end(e);
      return;
    }
    this.cancel();
    const pos = view._posNear(e.clientX, e.clientY);
    if (pos !== null) view.setSelection(pos);
  }

  // The border under the pointer: { table, i } for the border between
  // column i and the next, or null.
  _borderAt(e) {
    const view = this.host.view;
    const table = e.target.closest?.('table.tpw-table');
    if (!table || !view.root.contains(table)) return this.hit && e.target === this.handle ? this.hit : null;
    for (let i = 0; i + 1 < table.tpwColgroup.children.length; i++) {
      if (Math.abs(e.clientX - this._borderX(table, i)) <= EDGE_PX) return { table, i };
    }
    return null;
  }

  // A merged cell has no border where the columns it spans meet. The handle
  // is as tall as the table and would take the clicks meant for its text.
  _insideCell(table, x, e) {
    const cell = treeOf(this.host.page).elementsFromPoint(e.clientX, e.clientY).find((el) => el.nodeName === 'TD' && table.contains(el));
    const box = cell?.getBoundingClientRect();
    return Boolean(box) && x > box.left + EDGE_PX && x < box.right - EDGE_PX;
  }

  _borderX(table, i) {
    const box = table.tpwColgroup.children[i].getBoundingClientRect();
    return table.dir === 'rtl' ? box.left : box.right;
  }

  _hover(e) {
    if (this.drag || !this.host.live || this.host.view.finger) return;
    this.handle.classList.remove('tpw-col-grip');
    if (e.buttons) {
      this._hide();
      return;
    }
    const hit = this._borderAt(e);
    const x = hit && this._borderX(hit.table, hit.i);
    if (!hit || this._insideCell(hit.table, x, e)) {
      this._hide();
      return;
    }
    this.hit = hit;
    this._place(hit.table, x);
  }

  _place(table, x) {
    const pageBox = this.host.page.getBoundingClientRect();
    const box = table.getBoundingClientRect();
    this.handle.hidden = x < box.left - EDGE_PX || x > box.right + EDGE_PX;
    this.handle.style.left = `${Math.round(x - pageBox.left - this.handle.offsetWidth / 2)}px`;
    if (this.grip) {
      const seen = shownBox(this.host.page);
      const height = this.handle.offsetHeight;
      this.handle.hidden ||= box.top > seen.bottom || box.bottom < seen.top;
      this.handle.style.top = `${Math.round(Math.min(box.bottom, seen.bottom - height) - pageBox.top)}px`;
      this.handle.style.height = '';
      return;
    }
    this.handle.style.top = `${Math.round(box.top - pageBox.top)}px`;
    this.handle.style.height = `${Math.round(box.height)}px`;
  }

  _hide() {
    this.hit = null;
    this.handle.hidden = true;
    this.handle.classList.remove('tpw-col-grip');
  }

  // The editor's grid for a rendered table: the innermost table at its
  // first leaf, walked out to the one this element draws.
  _gridOf(table) {
    const view = this.host.view;
    const leaf = view._edgeLeafIn(table, false);
    let grid = leaf ? view.editor.tableAt(leaf.start) : null;
    for (let k = 0; grid && grid.index !== table.tpwRow.idx && k < 8; k++) grid = grid.open > 0 ? view.editor.tableAt(grid.open - 1) : null;
    return grid && grid.index === table.tpwRow.idx ? grid : null;
  }

  // With `finger` the caller hears of the moves. True when a drag began.
  _start(e, finger = false) {
    if (e.button !== 0 || !this.hit || (this.grip && !finger)) return false;
    e.preventDefault();
    e.stopPropagation();
    const { table, i } = this.hit;
    const grid = this._gridOf(table);
    if (!grid) return false;
    const cols = [...table.tpwColgroup.children];
    const widths = cols.map((c) => c.getBoundingClientRect().width);
    const move = (ev) => this._move(ev);
    const up = (ev) => this._end(ev);
    const where = follow(this.host.view.editor, [grid.open]);
    const key = (ev) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      this.cancel();
    };
    this.drag = { table, i, where, cols, widths, x: e.clientX, next: widths, move, up, key };
    if (!finger) {
      this.doc.addEventListener('mousemove', move, true);
      this.doc.addEventListener('mouseup', up, true);
    }
    this.doc.addEventListener('keydown', key, true);
    this.handle.classList.add('tpw-dragging');
    return true;
  }

  _move(e) {
    const d = this.drag;
    e.preventDefault();
    if (!d.cols[0].isConnected) this._redrawn(d);
    d.next = resizeColumns(d.widths, d.i, d.table.dir === 'rtl' ? d.x - e.clientX : e.clientX - d.x);
    const pct = columnPercents(d.next.join(','), d.next.length);
    d.cols.forEach((c, k) => {
      c.style.width = `${pct[k]}%`;
      if (d.table.classList.contains('tpw-table-wide')) c.style.setProperty('--tpw-col', `${d.next[k]}px`);
    });
    this._place(d.table, this._borderX(d.table, d.i));
  }

  // Goes on in the element a peer's edit had the table drawn in anew.
  _redrawn(d) {
    const grid = this._dragged(d);
    const table = grid && [...this.host.view.root.querySelectorAll('table')].find((el) => el.tpwRow?.idx === grid.index);
    if (!table) return;
    d.table = table;
    d.cols = [...table.tpwColgroup.children];
  }

  _stopDrag() {
    const d = this.drag;
    this.drag = null;
    this.finger.abort();
    this.doc.removeEventListener('mousemove', d.move, true);
    this.doc.removeEventListener('mouseup', d.up, true);
    this.doc.removeEventListener('keydown', d.key, true);
    this.handle.classList.remove('tpw-dragging');
    return d;
  }

  // Drops a drag in progress without storing it and puts the widths back.
  cancel() {
    if (this.drag) {
      const d = this._stopDrag();
      d.table.tpwColKey = null;
      this.host.view._sync();
    }
    this._hide();
  }

  // The grid of the dragged table wherever a peer's edits have moved it, or
  // null when it is gone or has other columns now.
  _dragged(d) {
    const [open] = d.where();
    if (open === null) return null;
    const { editor } = this.host.view;
    const grid = [open, open + 1].map((p) => editor.tableAt(p)).find((g) => g?.open === open);
    return grid?.width === d.widths.length ? grid : null;
  }

  _end(e) {
    const d = this._stopDrag();
    e.preventDefault();
    const view = this.host.view;
    const grid = this._dragged(d);
    const widths = d.next.map((w) => Math.max(1, Math.round(w)));
    const same = widths.every((w, k) => Math.abs(w - d.widths[k]) < 1);
    // The render keyed the <col>s on the stored attribute, so a drop that
    // stores nothing has to undo the preview itself.
    if (same || !grid || !runTableEdit(view, (ctx) => setColumnWidths(ctx, grid, widths), true)) d.table.tpwColKey = null;
    view._sync();
    view.focus();
    this._hide();
    this.host.update();
  }
}
