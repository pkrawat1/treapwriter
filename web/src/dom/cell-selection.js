// Rectangular cell selection for the DOM view, after ProseMirror's
// CellSelection: dragging across cells, Shift+arrow out of a cell or
// Shift+click selects a block of whole cells. The selected cells get the
// `tpw-cell-selected` class and the root `tpw-cellsel`, which hides the
// browser's own selection (it can only be a run of text in document order).
//
// The selection is two positions, one inside the anchor cell and one inside
// the head cell; the rectangle is derived from the editor's grid on every
// read, so a peer's edit that adds a row inside it, or merges cells, shows
// up at once. applyRemote maps the two positions with the view's own.
//
// view.sel mirrors the selection as the text from the anchor cell to the
// head cell, so code that only knows text ranges still sees the cells. When
// view.sel moves away from that mirror (a click, an edit, undo), the cell
// selection is over.
import { blockDirection } from './format-commands.js';
import { cellHolding, cellAtSlot, cellRect, cellsInRect, stepCell, cellContent, cellContents, follow } from './table-grid.js';
import { insertText, marksAllOn, onlyAtoms, insertParagraphBeside, graphemeStops, overRanges } from './commands.js';
import { setMark } from './format-changes.js';
import { clearCells, cellAfter } from './table-commands.js';
import { tableRectToClipIR, withComments, readCopy } from '../clipboard-paste.js';
import { irToClipboardHtml, irToText } from '../clipboard-html.js';
import { isMac } from './keymap.js';
import { CELL, SOFT_BREAK } from './model.js';
import { t } from './phrases.js';
import { targetBy, treeOf } from './tree.js';
import { withContents } from './contents.js';

const ARROWS = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
// How close to a scrolling table's edge a drag scrolls it.
const CREEP_PX = 24;
const DELETES = /^delete/;
const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
// The most characters looked at for a letter and the marks on it.
const LETTER_CHARS = 32;
// Whether the text's end (or start) is where the line's is. Words of the other
// direction there end inside the line, and so does a number in Hebrew text,
// which is where the browser alone knows what an arrow leads to.
function reachesEdge(text, atEnd, rtl) {
  const ch = (atEnd ? text.slice(-LETTER_CHARS).match(/\P{M}\p{M}*$/u) : text.match(/^\P{M}/u))?.[0] ?? '';
  if (RTL.test(ch)) return rtl;
  if (/\p{L}/u.test(ch)) return !rtl;
  return !/\p{N}/u.test(ch) || (!rtl && !RTL.test(text));
}
// Characters of a block looked at for the caret spot at some x on its first
// or last line; no visual line is longer.
const LINE_CHARS = 1000;
const SOFT_BREAK_RE = new RegExp(SOFT_BREAK, 'g');

// Whether two caret boxes sit on one visual line. Text sizes differ within a
// line, so neither their tops nor their bottoms need to agree.
function sameLine(a, b) {
  const overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return overlap > 0.5 * Math.min(a.height, b.height);
}

export class CellSelection {
  constructor(view) {
    this.view = view;
    this.anchor = null;
    this.head = null;
    this._mirrored = null;
    this._cells = null;
    this._painted = new Set();
    this._drag = null;
    // The x Up and Down aim for, which a run of presses keeps past short
    // lines: {x from the root's left, len of the document it was taken in,
    // at: where the last press put the caret, null if the browser moved it}.
    this._goal = null;
  }

  get active() {
    return this.anchor !== null;
  }

  // --- state

  // Positions applyRemote carries through a peer's batch.
  positions() {
    return this.active ? [this.anchor, this.head] : [];
  }

  remap(mapped) {
    if (!this.active || mapped.length !== 2) return;
    [this.anchor, this.head] = mapped;
    const { where, a, h } = this._cells;
    const opens = where();
    if (opens[a] === null || opens[h] === null) {
      // A peer took out a row or column at the edge. What is left stays
      // selected and nothing else: both ends were moved to the cells after it.
      const left = opens.filter((open) => open !== null);
      if (!left.length) {
        const { head } = this.view.sel;
        this.view.sel = { anchor: head, head };
        this._clear();
        return;
      }
      [this.anchor, this.head] = [left[0] + 1, left[left.length - 1] + 1];
    }
    this._remapped = true;
  }

  // { grid, a, h, rect, cells } for the live selection, or null (and the
  // selection dropped) when it no longer spans two cells of one table or
  // view.sel has moved off it.
  state() {
    if (!this.active) return null;
    const v = this.view;
    const m = this._mirrored;
    if (m && !this._drag && !this._remapped && (v.sel.anchor !== m.anchor || v.sel.head !== m.head)) return this._clear();
    const grid = typeof v.editor.tableAt === 'function' ? v.editor.tableAt(this.anchor) : null;
    const a = grid && cellHolding(grid, this.anchor);
    const h = grid && cellHolding(grid, this.head);
    if (!a || !h) return this._clear();
    const rect = cellRect(grid, a, h);
    return { grid, a, h, rect, cells: cellsInRect(grid, rect) };
  }

  // Ends the selection. The tint goes at once: a selection set by code
  // (Mod+A, setSelection) may cause no render and no selectionchange.
  _clear() {
    this.anchor = this.head = null;
    this._mirrored = null;
    this._remapped = false;
    if (this._painted.size) this.paint(null);
    return null;
  }

  // Whether `el` (a <td>) is one of the selected cells.
  covers(el) {
    return this._painted.has(el);
  }

  // Selects the cells from the one holding `anchor` to the one holding
  // `head` (positions inside them).
  select(anchor, head, remember = false) {
    this.anchor = anchor;
    this.head = head;
    this._mirrored = null;
    this.view.stickyMarks = null;
    const st = this.state();
    if (!st) return this.paint();
    this._mirror(st, true);
    this.paint(st);
    if (remember) this.rememberAfter();
    this.view.onSelectionChange(this.view.getSelection());
    return st;
  }

  // The text range of each selected cell, or null without a cell selection.
  ranges() {
    const st = this.state();
    return st && cellContents(this.view.index, st.cells).map((r) => ({ ...r, whole: true }));
  }

  // Marks the history entry just recorded as ending in this cell selection,
  // so redo restores the cells and not the caret the command left.
  rememberAfter() {
    const { last } = this.view.history;
    if (last && this.state()) last.after = { ...this.view.sel, cells: true };
  }

  // Undo and redo hand back the text range a cell selection mirrors,
  // flagged; this puts the cells back. A flag whose cells no longer exist
  // (a peer deleted the table) leaves the text range.
  restore(sel) {
    const v = this.view;
    const grid = typeof v.editor.tableAt === 'function' ? v.editor.tableAt(sel.anchor) : null;
    const a = grid && cellHolding(grid, sel.anchor);
    const h = grid && cellHolding(grid, sel.head);
    if (a && h && a !== h) this.select(a.pos, h.pos);
  }

  // The column Up and Down keep to is a place on the page, where a table that
  // scrolled sideways has another one now.
  scrolledAcross() {
    this._goal = null;
  }

  drop() {
    this._goal = null;
    if (this.active) this._clear();
  }

  // Puts a text range in view.sel and the DOM, ending the cell selection.
  collapse(anchor, head = anchor) {
    const v = this.view;
    this._clear();
    v.sel = { anchor, head };
    v.stickyMarks = null;
    v._restoreSelection(true);
    v.onSelectionChange(v.getSelection());
  }

  _mirror(st, force) {
    const v = this.view;
    const a = cellContent(v.index, st.a);
    const h = cellContent(v.index, st.h);
    v.sel = st.h.open >= st.a.open ? { anchor: a.from, head: h.to } : { anchor: a.to, head: h.from };
    v._restoreSelection(force);
    this._mirrored = { ...v.sel };
    this._cells = { where: follow(v.editor, st.cells.map((c) => c.open)), a: st.cells.indexOf(st.a), h: st.cells.indexOf(st.h) };
    this._remapped = false;
  }

  // Marks the selected cells' elements. Runs after every render, since a
  // render can replace them; after a peer's batch it also re-mirrors, as
  // the cells' text has moved.
  paint(st = this.active ? this.state() : null) {
    const v = this.view;
    if (st && this._remapped) this._mirror(st, false);
    if (!st && !this._painted.size) return;
    const want = new Set();
    if (st) {
      const wanted = new Set(st.cells.map((c) => c.index));
      for (const r of v.rows) if (!r.leaf && !r.spacer && r.kind === CELL && r.el && wanted.has(r.idx)) want.add(r.el);
    }
    for (const el of this._painted) if (!want.has(el)) el.classList.remove('tpw-cell-selected');
    for (const el of want) el.classList.add('tpw-cell-selected');
    this._painted = want;
    v.root.classList.toggle('tpw-cellsel', Boolean(st));
  }

  // --- input

  // Keydown, before the view's own keymap. True when handled.
  keyDown(e) {
    const v = this.view;
    if (e.keyCode === 229) {
      // An IME composition replaces the anchor cell's text, like typing.
      const st = this.state();
      if (st) {
        const a = cellContent(v.index, st.a);
        this.collapse(a.from, a.to);
      }
      return false;
    }
    const mod = e.metaKey || e.ctrlKey;
    const dir = ARROWS[e.key];
    const st = this.state();
    const plain = dir && !e.shiftKey && !mod && !e.altKey;
    if (st || !plain || dir === 'left' || dir === 'right') this._goal = null;
    if (!st) {
      if (plain) return dir === 'up' || dir === 'down' ? this._moveVertically(dir === 'up') : this._moveSideways(dir === 'right');
      const byWord = isMac() ? e.altKey && !mod : e.ctrlKey && !e.altKey && !e.metaKey;
      if (byWord && (dir === 'left' || dir === 'right')) return this._moveByWord(dir === 'right', e.shiftKey);
      if (dir && e.shiftKey && !mod && !e.altKey) return this._extendOutOfCell(dir) || ((dir === 'left' || dir === 'right') && this._moveSideways(dir === 'right', true));
      return false;
    }
    if (dir && !mod && !e.altKey) {
      if (e.shiftKey) {
        const next = stepCell(st.grid, st.h, dir);
        if (next) this._selectAndShow(this.anchor, next.pos);
      } else {
        const h = cellContent(v.index, st.h);
        const pos = dir === 'left' || dir === 'up' ? h.from : h.to;
        this.collapse(pos);
        v._scrollSelectionIntoView();
      }
      return true;
    }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      this.clear(st);
      return true;
    }
    if (e.key === 'Escape') {
      this.collapse(cellContent(v.index, st.h).from);
      return true;
    }
    if (e.key === 'Tab' || e.key === 'Enter') {
      // Tab moves on from the head cell; Enter starts editing the anchor.
      const cell = e.key === 'Tab' ? st.h : st.a;
      const c = cellContent(v.index, cell);
      this.collapse(e.key === 'Tab' ? c.from : c.to);
      return e.key === 'Enter';
    }
    return false;
  }

  // Shift+arrow at the edge of a cell's text selects that cell and the
  // next one, as ProseMirror and Google Docs do.
  _extendOutOfCell(dir) {
    const v = this.view;
    v._syncSelFromDom();
    const { anchor, head } = v.sel;
    const grid = typeof v.editor.tableAt === 'function' ? v.editor.tableAt(head) : null;
    if (!grid) return false;
    const a = cellHolding(grid, anchor);
    const h = cellHolding(grid, head);
    if (!a || !h || a !== h) return false;
    const c = cellContent(v.index, h);
    const leaf = v.index.leafAt(head);
    const ends = leaf && blockDirection(leaf, v.index) === 'rtl' ? 'left' : 'right';
    const atEdge = dir === 'up' || dir === 'down' ? this._onEdgeLine(head, c, dir === 'up')
      : dir === ends ? head >= c.to : head <= c.from;
    if (!atEdge) return false;
    const next = stepCell(grid, h, dir);
    if (!next) return false;
    this._selectAndShow(h.pos, next.pos);
    return true;
  }

  // The keyboard's select: the cell it reached may be out of sight.
  _selectAndShow(anchor, head) {
    const st = this.select(anchor, head);
    this.view._scrollSelectionIntoView();
    if (!st) return;
    // The browser's own selection is not of these cells.
    const { from, to } = cellContent(this.view.index, st.h);
    const text = this.view.editor.textContent(from, Math.min(to, from + 80)).trim();
    this.view.announce([text, t('table.cells', st.cells.length)].filter(Boolean).join('. '), { key: 'cells' });
  }

  // Whether `pos` sits on the first (or last) visual line of its cell, so
  // Up (or Down) would leave it.
  _onEdgeLine(pos, content, up) {
    const v = this.view;
    if (up ? pos === content.from : pos === content.to) return true;
    const leaf = v._leafRowAt(pos);
    if (!leaf?.el) return false;
    if (up ? leaf.start > content.from : leaf.start + leaf.len < content.to) return false;
    const caret = this._caretBox(pos);
    const edge = this._caretBox(up ? leaf.start : leaf.start + leaf.len);
    return Boolean(caret && edge) && sameLine(caret, edge);
  }

  // Where a caret at `pos` is drawn, or null when it is not rendered.
  _caretBox(pos) {
    const v = this.view;
    const leaf = v._leafRowAt(pos);
    if (!leaf?.el || !v.posToDom(pos)) return null;
    return (leaf.atom ? null : v._caretRect(leaf, pos)) ?? (leaf.el.querySelector('br') ?? leaf.el).getBoundingClientRect();
  }

  // --- arrows out of a cell and past an image. The browser moves the caret
  // through a table in document order, so Up and Down would go sideways, and
  // it stops twice at a table's edge.

  // Left or Right at the end of a block beside an image or formula, or in or
  // beside a table. `extend` keeps the anchor (Shift). True when handled.
  _moveSideways(right, extend = false) {
    const v = this.view;
    v._syncSelFromDom();
    const { anchor, head } = v.sel;
    const leaf = anchor === head || extend ? v._leafRowAt(head) : null;
    if (!leaf) return false;
    const go = (pos) => {
      if (extend) v.setSelection(anchor, pos);
      else v.setCaret(pos);
      return true;
    };
    const forward = this._goesOn(leaf, head, right, extend);
    if (forward === null) return !extend && this._stopAtAtom(leaf, right, go);
    const edge = forward ? leaf.start + leaf.len : leaf.start;
    if (head !== edge) return Boolean(leaf.atom) && go(edge);
    const next = forward ? v.index.nextLeaf(leaf) : v.index.prevLeaf(leaf);
    if (leaf.atom && !next) return true;
    // Chrome stops on both sides of an image. Firefox passes over it.
    const byAtom = Boolean(next) && (leaf.atom || next.atom) && v.index.cellOf(next) === v.index.cellOf(leaf);
    if (!byAtom && leaf.depth === 0 && !(next?.depth > 0)) return false;
    if (next) go(forward ? next.start : next.start + next.len);
    return true;
  }

  // Where Hebrew and Latin meet in a line, only the browser knows from which
  // letter an arrow leaves it, and Firefox then goes past an image or formula
  // next to it. So the browser moves first, and the caret comes back to what it
  // went past. True when handled.
  _stopAtAtom(leaf, right, go) {
    const v = this.view;
    const { index, doc } = v;
    const [prev, next] = [index.prevLeaf(leaf), index.nextLeaf(leaf)];
    const cell = index.cellOf(leaf);
    const stops = (r) => Boolean(r?.atom) && index.cellOf(r) === cell;
    if (!('mozInnerScreenX' in doc.defaultView) || !RTL.test(leaf.text) || !(stops(prev) || stops(next))) return false;
    doc.getSelection().modify('move', right ? 'right' : 'left', 'character');
    v._syncSelFromDom();
    const { head } = v.sel;
    if (stops(next) && head > next.start) go(next.start);
    else if (stops(prev) && head < prev.start + prev.len) go(prev.start + prev.len);
    return true;
  }

  // Whether an arrow goes on in the text from an end of `leaf`, as Right does
  // unless the line is drawn from the right. An image or a formula has no
  // direction of its own, so the arrow that led to it from the line before it
  // leads on past it. Null when that is for the browser to tell.
  _goesOn(leaf, head, right, extend) {
    const { index, doc } = this.view;
    if (!leaf.atom && head !== leaf.start && head !== leaf.start + leaf.len) return null;
    // Firefox extends a selection in the order of the text, whichever way that
    // is drawn.
    if (extend && 'mozInnerScreenX' in doc.defaultView) return right;
    let line = leaf;
    if (leaf.atom && !leaf.attrs.dir) {
      const cell = index.cellOf(leaf);
      const beside = (step) => {
        let at = leaf;
        while (at?.atom) at = step(at);
        return at && index.cellOf(at) === cell ? at : null;
      };
      line = beside((r) => index.prevLeaf(r)) ?? beside((r) => index.nextLeaf(r));
    }
    const rtl = Boolean(line) && blockDirection(line, index) === 'rtl';
    const forward = right !== rtl;
    return leaf.atom || reachesEdge(leaf.text, forward, rtl) ? forward : null;
  }

  // Left or Right by a word, at an image, a formula or the end of a line with an
  // empty one next to it. Firefox looks for the next word past all of them.
  _moveByWord(right, extend) {
    const v = this.view;
    v._syncSelFromDom();
    const { head } = v.sel;
    const leaf = v._leafRowAt(head);
    if (!leaf) return false;
    if (leaf.atom) return this._moveSideways(right, extend);
    const forward = this._goesOn(leaf, head, right, extend);
    if (forward === null || head !== (forward ? leaf.start + leaf.len : leaf.start)) return false;
    const next = forward ? v.index.nextLeaf(leaf) : v.index.prevLeaf(leaf);
    if (!next || (next.len && !next.atom)) return false;
    const cell = v.index.cellOf(next);
    if (extend && cell !== -1 && cell !== v.index.cellOf(leaf)) return false;
    const pos = forward ? next.start : next.start + next.len;
    if (extend) v.setSelection(v.sel.anchor, pos);
    else v.setCaret(pos);
    return true;
  }

  // Up or Down from the first or last line of a block in or beside a table:
  // to the cell above or below at the same x, or into or out of the table.
  // True when handled.
  _moveVertically(up) {
    const v = this.view;
    const { index, editor } = v;
    v._syncSelFromDom();
    const pos = up ? Math.min(v.sel.anchor, v.sel.head) : Math.max(v.sel.anchor, v.sel.head);
    const len = editor.len();
    if (this._goal?.len !== len) {
      const box = this._caretBox(pos);
      this._goal = box && { x: box.left - v.root.getBoundingClientRect().left, len, at: null };
    }
    const goal = this._goal;
    const leaf = v._leafRowAt(pos);
    if (!goal || !leaf || typeof editor.tableAt !== 'function') return false;
    const grid = leaf.depth > 0 ? editor.tableAt(pos) : null;
    const cell = grid && cellHolding(grid, pos);
    const block = cell ? cellContent(index, cell) : { from: leaf.start, to: leaf.start + leaf.len };
    const beside = up ? index.prevLeaf(leaf) : index.nextLeaf(leaf);
    // Browsers pass over an image or a formula, each its own way.
    const byAtom = Boolean(beside) && (leaf.atom || beside.atom) && index.cellOf(beside) === index.cellOf(leaf);
    if (!this._onEdgeLine(pos, byAtom ? { from: leaf.start, to: leaf.start + leaf.len } : block, up)) return false;
    let target = beside;
    if (!byAtom) {
      target = cell ? this._leafBeyondCell(grid, cell, up, goal.x) : this._leafAtX(beside, up, goal.x);
      // The browser moves between plain blocks, unless this one was reached
      // from a table: it would aim for the caret's own x and not the goal's.
      if (!cell && (!target || (target.depth === 0 && goal.at !== pos))) return false;
    }
    if (target) this._caretAtX(target, goal.x, up);
    // A table that ends the document leaves no place to go on typing.
    else if (!up) {
      let top = grid;
      while (index.rowAt(top.index).depth > 0) top = editor.tableAt(top.open - 1);
      v._run((ctx) => insertParagraphBeside(ctx, top, true), 'block');
    }
    this._goal = goal.len === editor.len() ? { ...goal, at: v.sel.head } : null;
    return true;
  }

  // The leaf Up or Down goes to from the edge of `cell`: in the cell above
  // or below, else outside the table. Null at the document's edge.
  _leafBeyondCell(grid, cell, up, x) {
    const { editor, index } = this.view;
    const next = this._cellAtX(grid, up ? cell.row - 1 : cell.row + cell.rowspan, up, cell.col, cell.col + cell.colspan - 1, x);
    if (next) return this._edgeLeaf(next, up);
    const edge = this._edgeLeaf(up ? grid.cells[0] : grid.cells[grid.cells.length - 1], !up);
    const target = up ? index.prevLeaf(edge) : index.nextLeaf(edge);
    // A nested table at the edge of its cell: on from the outer cell.
    const outer = index.rowAt(grid.index).depth > 0 ? editor.tableAt(grid.open - 1) : null;
    const around = outer && cellHolding(outer, grid.open);
    if (around && (!target || target.start < around.open || target.start > around.close)) {
      return this._leafBeyondCell(outer, around, up, x);
    }
    return around ? target : this._leafAtX(target, up, x);
  }

  // `leaf`, reached from outside its table, or the one at `x` in the same
  // row of that table.
  _leafAtX(leaf, up, x) {
    const grid = leaf?.depth > 0 ? this.view.editor.tableAt(leaf.start) : null;
    const cell = grid && this._cellAtX(grid, up ? grid.rows.length - 1 : 0, up, 0, grid.width - 1, x);
    return cell ? this._edgeLeaf(cell, up) : leaf;
  }

  // The first or, with `last`, the last leaf in `cell`.
  _edgeLeaf(cell, last) {
    const { index } = this.view;
    const c = cellContent(index, cell);
    return index.leafAt(last ? c.to : c.from);
  }

  // The cell at `x` among columns [left, right] of `row`, or of the nearest
  // row beyond it that has one there.
  _cellAtX(grid, row, up, left, right, x) {
    const v = this.view;
    const at = v.root.getBoundingClientRect().left + x;
    for (let r = row; r >= 0 && r < grid.rows.length; r += up ? -1 : 1) {
      const cells = new Set();
      for (let c = left; c <= right; c++) cells.add(cellAtSlot(grid, r, c));
      cells.delete(null);
      let best = null;
      let off = Infinity;
      for (const cell of cells) {
        const box = cells.size > 1 && v.rows.find((e) => !e.leaf && !e.spacer && e.idx === cell.index)?.el?.getBoundingClientRect();
        const d = box ? Math.max(0, box.left - at, at - box.right) : 0;
        if (d < off) [best, off] = [cell, d];
      }
      if (best) return best;
    }
    return null;
  }

  // Puts the caret at `x` on the first line of `leaf`, or with `last` on its
  // last line.
  _caretAtX(leaf, x, last) {
    const v = this.view;
    // An atom's text is its source, often a long one, and it has no caret
    // spot but before and after it.
    const from = last && !leaf.atom ? Math.max(0, leaf.len - LINE_CHARS) : 0;
    // Nothing to measure before the blocks around it are in the DOM.
    v.sel = { anchor: leaf.start, head: leaf.start };
    v._ensureRendered();
    const at = v.root.getBoundingClientRect().left + x;
    const stops = leaf.atom ? [0] : graphemeStops(leaf.text.slice(from, from + LINE_CHARS));
    if (last) stops.reverse();
    let line = null;
    let best = stops[0];
    let off = Infinity;
    for (const stop of stops) {
      const box = this._caretBox(leaf.start + from + stop);
      if (!box) break;
      line ??= box;
      if (!sameLine(line, box)) break;
      const d = Math.abs(box.left - at);
      if (d < off) [best, off] = [stop, d];
    }
    v.setCaret(leaf.start + from + best);
  }

  // beforeinput, before the view's handling. True when handled; otherwise
  // the input goes on with view.sel narrowed to the anchor cell's text.
  beforeInput(e) {
    const st = this.state();
    if (!st) return false;
    const v = this.view;
    const type = e.inputType;
    // Undo, redo and formatting keep the cells (toggleMark handles them).
    if (/^(history|format)/.test(type)) return false;
    const a = cellContent(v.index, st.a);
    if (type === 'insertText' || type === 'insertReplacementText') {
      // Typing replaces the anchor cell's text and leaves the rest, as in
      // a spreadsheet's active cell.
      const text = (e.data ?? e.dataTransfer?.getData('text/plain') ?? '').replace(/\r\n?|\n/g, SOFT_BREAK);
      this.collapse(a.from, a.to);
      v._run((ctx) => insertText(ctx, a.from, a.to, text, v._marksArg(), v._attrsArg()));
      return true;
    }
    if (DELETES.test(type)) {
      this.clear(st);
      return true;
    }
    this.collapse(a.from, a.to);
    return false;
  }

  // Paste that does not spread over cells (cell-paste.js) goes into the
  // anchor cell, replacing its text.
  beforePaste() {
    const st = this.state();
    if (!st) return false;
    const a = cellContent(this.view.index, st.a);
    this.collapse(a.from, a.to);
    return true;
  }

  // Empties the selected cells as one undo step and keeps them selected.
  clear(st = this.state()) {
    if (!st) return false;
    const v = this.view;
    const first = st.grid.cells[0].pos;
    const slots = [st.a.row, st.a.col, st.h.row, st.h.col];
    const cleared = v._run((ctx) => {
      const at = clearCells(ctx, st.cells);
      return at === null ? null : { anchor: at, head: at };
    });
    const a = cellAfter(v.editor, first, slots[0], slots[1]);
    const h = cellAfter(v.editor, first, slots[2], slots[3]);
    if (a && h) this.select(a.pos, h.pos, cleared);
    return true;
  }

  // Bold, italic and the rest over every selected cell, on in all of them
  // unless all of them already have it, as in Google Docs.
  toggleMark(bit) {
    const st = this.state();
    if (!st) return false;
    const v = this.view;
    const ranges = cellContents(v.index, st.cells).filter((r) => r.to > r.from && !onlyAtoms(v.index, r.from, r.to));
    if (!ranges.length) return true;
    const on = !ranges.every((r) => marksAllOn(v.index, r.from, r.to, bit));
    const sel = { ...v.sel };
    const done = v._run((ctx) => {
      overRanges(ctx, ranges, (c, from, to) => setMark(c, from, to, bit, on));
      return sel;
    }, 'mark');
    if (done) this.rememberAfter();
    return true;
  }

  // copy and cut. True when the cell selection wrote the clipboard.
  clipboard(e, cut) {
    const st = this.state();
    if (!st || !e.clipboardData) return false;
    const read = () => readCopy(() => tableRectToClipIR(this.view.index, st.grid.index, st.rect));
    const ir = withContents(this.view, read());
    const html = irToClipboardHtml(ir);
    if (cut) this.view.cutComments.remember(withComments(read), html);
    e.clipboardData.setData('text/html', html);
    e.clipboardData.setData('text/plain', irToText(ir).replace(SOFT_BREAK_RE, '\n'));
    e.preventDefault();
    if (cut) this.clear(st);
    return true;
  }

  // --- mouse

  _cellEl(node) {
    const root = this.view.root;
    for (let n = node; n && n !== root; n = n.parentNode) {
      if (n.tpwRow && !n.tpwRow.leaf && n.tpwRow.kind === CELL) return n;
    }
    return null;
  }

  // The editor's cell for a <td>, with the grid it belongs to.
  _cellOfEl(td) {
    const v = this.view;
    const leaf = v._edgeLeafIn(td, false);
    if (!leaf || typeof v.editor.tableAt !== 'function') return null;
    const grid = v.editor.tableAt(leaf.start);
    const cell = grid?.cells.find((c) => c.index === td.tpwRow.idx);
    return cell ? { grid, cell } : null;
  }

  _takeStretched() {
    const v = this.view;
    const { anchor, head } = v.sel;
    if (this.state() || anchor === head || typeof v.editor.tableAt !== 'function') return;
    const grid = v.editor.tableAt(anchor);
    const a = grid && cellHolding(grid, anchor);
    const h = grid && cellHolding(grid, head);
    if (a && h && a !== h) this.select(a.pos, h.pos);
  }

  // Mousedown, before the view's own handling. True when handled.
  mouseDown(e) {
    const v = this.view;
    const td = this._cellEl(e.target);
    if (e.button === 2) {
      // A right click inside the selection keeps it for the context menu.
      const keep = Boolean(this.active && td && this.covers(td));
      if (keep) e.preventDefault();
      return keep;
    }
    if (e.button !== 0) return false;
    if (e.shiftKey && td) {
      v._syncSelFromDom();
      const at = this._cellOfEl(td);
      const from = this.active ? this.anchor : v.sel.anchor;
      const start = at && cellHolding(at.grid, from);
      if (start && start !== at.cell) {
        e.preventDefault();
        this.select(start.pos, at.cell.pos);
        return true;
      }
    }
    const cleared = this.active;
    this.drop();
    // The table bar offers what the cells allowed until it hears of this.
    if (cleared) v.onSelectionChange(v.getSelection());
    // A tap inside what is selected leaves the browser's selection, which would
    // now be a run of text through the cells.
    const pos = cleared && v.finger ? v._posNear(e.clientX, e.clientY) : null;
    if (pos !== null) v.setSelection(pos);
    if (!td || e.detail > 1) return false;
    this._startDrag(td);
    return false;
  }

  _startDrag(td) {
    const doc = this.view.doc;
    const move = (e) => this._dragMove(e);
    const up = () => this._endDrag();
    const at = this._cellOfEl(td)?.cell;
    this._drag = { td, move, up, where: at && follow(this.view.editor, [at.open]), pos: at && at.pos - at.open };
    doc.addEventListener('mousemove', move);
    doc.addEventListener('mouseup', up);
  }

  _dragMove(e) {
    const d = this._drag;
    if (!d) return;
    if (!(e.buttons & 1)) {
      this._endDrag();
      return;
    }
    if (this._dragTo(this._cellEl(targetBy(e, this.view.root)))) e.preventDefault();
    d.x = e.clientX;
    d.y = e.clientY;
    this._creep();
  }

  // Selects from the cell the drag started in to `td`. True when that is a
  // cell the drag can end in.
  _dragTo(td) {
    const d = this._drag;
    // A peer's edit can have had the cell drawn anew.
    const open = d.td.isConnected || !d.where ? null : d.where()[0];
    if (open !== null) d.td = this._cellEl(this.view.posToDom(open + d.pos)?.node) ?? d.td;
    if (!td || !d.td.isConnected || (td === d.td && !this.active)) return false;
    const start = this._cellOfEl(d.td);
    const cur = start && start.grid.cells.find((c) => c.index === td.tpwRow.idx);
    if (!cur) return false;
    const st = this.active ? this.state() : null;
    if (st?.h.index !== cur.index) this.select(start.cell.pos, cur.pos);
    return true;
  }

  // While the pointer is held at the edge of a table that scrolls sideways,
  // or past it, the columns beyond come into view and into the selection.
  _creep() {
    const d = this._drag;
    const { doc } = this.view;
    cancelAnimationFrame(d.frame);
    const table = d.td.closest('table.tpw-table-wide');
    if (!table) return;
    const { left, right, top, bottom } = table.getBoundingClientRect();
    if (!this.active && d.x > left && d.x < right) return;
    const past = d.x < left + CREEP_PX ? d.x - left - CREEP_PX : Math.max(0, d.x - right + CREEP_PX);
    const before = table.scrollLeft;
    if (past) table.scrollBy({ left: Math.max(-CREEP_PX, Math.min(CREEP_PX, past)) / 2, behavior: 'instant' });
    if (table.scrollLeft === before) return;
    const x = Math.max(left + 1, Math.min(right - 1, d.x));
    const y = Math.max(top + 1, Math.min(bottom - 1, d.y));
    this._dragTo(this._cellEl(treeOf(this.view.root).elementFromPoint(x, y)));
    d.frame = requestAnimationFrame(() => this._creep());
  }

  _endDrag() {
    const d = this._drag;
    if (!d) return;
    // The browser kept extending its own selection under ours while the
    // button was down. Read ours before the drag is over, when view.sel
    // moving away from it would end it, and put it back.
    const wasActive = this.active;
    const st = this.state();
    this._drag = null;
    cancelAnimationFrame(d.frame);
    const doc = this.view.doc;
    doc.removeEventListener('mousemove', d.move);
    doc.removeEventListener('mouseup', d.up);
    if (st) {
      this._mirror(st, true);
      this.paint(st);
    }
    if (wasActive) this.view.onSelectionChange(this.view.getSelection());
  }

  // selectionchange moved view.sel: a click or a native caret move, or a finger
  // that pulled an end of the selection into another cell. The browser tells of
  // each step of that pull and not of its end, and goes on from what is selected
  // here.
  selectionMoved() {
    if (this.view.finger && !this._drag) this._takeStretched();
    if (this.active && !this._drag) this.paint();
  }
}
