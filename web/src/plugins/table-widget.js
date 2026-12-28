// Table widget plugin (Task 7): claims a TABLE entry as an island and renders
// a real, editable <table> DOM element over it instead of canvas text (Task
// 2's widgets contract). Structural edits (row/col insert/delete) delegate
// to table-ops.js's rebuild-in-undo-group ops (Task 6); cell text edits go
// through this file's own commitCellInput.
//
// Every position/order computation a test can pin down lives in the three
// exported pure functions below (match/commitCellInput/nextCell) -- no
// DOM/document access anywhere in them, so they're node-testable directly
// (test/table-widget.test.mjs) against the real mock editor. The DOM shell
// below (TableIsland/tableWidget) is deliberately thin around them and is
// browser-verified in Task 12, same split table-ops.js/table-model.js use
// between pure ops and (absent) DOM concerns.
import { tableModel, textDelta } from './table-model.js';
import {
  insertRow,
  insertCol,
  deleteRow,
  deleteCol,
  deleteTable,
  emptyCellInsertPos,
  tableModelAt,
} from './table-ops.js';
import { blockContentStart, isMac } from '../view.js';
import { createPointerDrag } from './pointer-drag.js';

// Task 2's claims.js contract: entries/i is the resolver's current fetch
// window/cursor, not necessarily this table's own firstIdx. tableModel()
// already returns null for a non-TABLE start, so this just forwards its
// span -- no separate kind check needed (and none added, to avoid the two
// ever disagreeing about what counts as a valid table start).
//
// `incomplete` is forwarded verbatim: a span measured against a window that
// stopped mid-table is a lower bound, not an answer, and the resolver needs
// to be told that explicitly (see tableModel's own comment, and claims.js's
// forward-extension loop).
export function match(entries, i) {
  const model = tableModel(entries, i);
  return model ? { span: model.span, incomplete: model.incomplete } : null;
}

// Commits one cell's DOM text back into the document. Pure given its
// arguments -- `view` is only ever called through (editor reads, applyEdit,
// refresh/notifyChange), never inspected -- so it's testable with a fake
// view over the real mock editor (see test/table-widget.test.mjs).
//
// Base position: an entirely-empty cell has no content of its own, so its
// only addressable position is the block's own sentinel. blockContentStart
// resolves that correctly now (its skip is ownership-guarded), but this stays
// routed through emptyCellInsertPos, which states the same position directly
// per backend and is what table-ops.js's structural ops already build fresh
// cells with -- one definition of "where a fresh cell's text goes", shared by
// the ops and the typing path. `oldText` -- the cell's last-known text,
// tracked by the DOM shell across commits -- is what's authoritative for
// "is this cell empty right now", not a fresh read of the (possibly
// mid-composition) DOM: it's exactly the string `newText` is being diffed
// against, so the two can never disagree about which base applies.
//
// view.refresh() always runs: it's what drives the actual repaint AND
// view.js's onChange callback (HUD counters, the changelog panel,
// collab-main's hub.submit all key off refresh(), not off any plugin hook --
// review fix wave: an earlier version of this called EITHER notifyChange OR
// refresh, which left every one of those silently stale on a cell edit,
// masked only by hub.js's incidental ~150ms poll). view.notifyChange('edit')
// additionally fires whenever the view exposes it, since that is the
// SEPARATE contract plugin onTransaction hooks rely on (view.js's own
// notifyChange doc comment: "Plugins that mutate the editor directly ...
// call this afterward so onTransaction listeners still see the change") --
// it is not a substitute for refresh(), the two serve different subscribers.
//
// newCaret mirrors this codebase's one other "position after a plain
// replace" convention (EditorView._commitEdit/undo/redo: `pos = from +
// text.length`) -- here `base + delta.from + delta.insert.length`, the
// absolute position right after whatever got inserted.
export function commitCellInput(view, cellEntryIdxAbs, oldText, newText) {
  const delta = textDelta(oldText, newText);
  if (delta === null) return null;

  const base = oldText.length
    ? blockContentStart(view.editor, cellEntryIdxAbs)
    : emptyCellInsertPos(view.editor, cellEntryIdxAbs);

  view.editor.applyEdit(base + delta.from, base + delta.to, delta.insert, view.authorId(), Date.now(), -1);

  view.refresh();
  if (typeof view.notifyChange === 'function') view.notifyChange('edit');

  return base + delta.from + delta.insert.length;
}

// Tab-order walk, row-major, wrapping at row ends but stopping (returning
// null) at the very first/last cell -- "Tab from the last cell inserts
// nothing" (brief). Position-only: doesn't consult grid contents (a table's
// live grid is always rectangular -- table-model.js's ragged-row padding
// only ever arises from a capped/truncated fetch window, never from a
// mounted island's own always-complete claim span), so callers resolve the
// returned {r, c} against their own grid to find the DOM cell.
export function nextCell(model, r, c, dir) {
  if (dir >= 0) {
    if (c + 1 < model.cols) return { r, c: c + 1 };
    if (r + 1 < model.rows) return { r: r + 1, c: 0 };
    return null;
  }
  if (c - 1 >= 0) return { r, c: c - 1 };
  if (r - 1 >= 0) return { r: r - 1, c: model.cols - 1 };
  return null;
}

// Same bindings as the editor's own keymap: Mod+Z undo, Mod+Shift+Z and
// Mod+Y redo, where Mod is Cmd on Apple platforms and Ctrl elsewhere.
export function historyShortcut(e, mac) {
  const mod = mac ? e.metaKey : e.ctrlKey;
  if (!mod || e.altKey) return null;
  const k = (e.key || '').toLowerCase();
  if (k === 'z') return e.shiftKey ? 'redo' : 'undo';
  if (k === 'y') return 'redo';
  return null;
}

// --- DOM shell (browser-only; no node coverage -- see file header) --------

function supportsPlaintextOnly() {
  const probe = document.createElement('div');
  try {
    probe.contentEditable = 'plaintext-only';
  } catch {
    return false;
  }
  return probe.contentEditable === 'plaintext-only';
}

const STRIP_ACTIONS = [
  { id: 'row-above', label: '+row above', title: 'Insert a row above this one' },
  { id: 'row-below', label: '+row below', title: 'Insert a row below this one' },
  { id: 'col-left', label: '+col left', title: 'Insert a column to the left' },
  { id: 'col-right', label: '+col right', title: 'Insert a column to the right' },
  { id: 'del-row', label: 'del row', title: 'Delete this row' },
  { id: 'del-col', label: 'del col', title: 'Delete this column' },
  { id: 'del-table', label: 'del table', title: 'Delete the whole table' },
];

// One mounted island. `el` IS the `<table>` (brief: `create(view)` island:
// `<table class="tpw-table-island">`) -- its resize grips and floating
// control strip are appended as its own DOM children rather than a
// separate wrapper: `.tpw-editor-widgets > *` (style.css) already forces
// `position: absolute` on whatever `el` is, which is enough of a containing
// block for grip/strip children positioned absolutely in turn, so no extra
// wrapper element is needed to host them.
class TableIsland {
  constructor(view) {
    this.view = view;
    this.el = document.createElement('table');
    this.el.className = 'tpw-table-island';
    this._plaintextMode = supportsPlaintextOnly() ? 'plaintext-only' : 'true';
    this.colgroup = document.createElement('colgroup');
    this.tbody = document.createElement('tbody');
    this.el.append(this.colgroup, this.tbody);

    // Session-only column widths (brief): a plain instance field so a
    // rebind (same instance, see canvas/widget-lifecycle.js) carries it
    // forward automatically; a remount (new instance) starts fresh.
    this.colWidths = [];

    this._model = null;
    this._firstIdx = null;
    this._cols = []; // <col> elements, parallel to colWidths
    this._tds = []; // this._tds[r][c] -> <td>, parallel to the live model's grid
    this._focusedCell = null; // {r, c} | null

    this._grips = [];
    // One drag for all grips: resizing two columns at once (two fingers) has
    // no sensible meaning, so the helper's refusal of a second start covers it.
    this._resizing = { col: -1, startWidth: 0, prevWidth: undefined, prevStyle: '' };
    this._colDrag = createPointerDrag({
      onMove: (dx) => this._setColWidth(this._resizing.col, Math.max(24, this._resizing.startWidth + dx)),
      onCancel: () => this._revertColResize(),
    });
    this.strip = this._buildStrip();
    this.el.appendChild(this.strip);

    this.el.addEventListener('focusin', (e) => this._onFocusIn(e));
    this.el.addEventListener('focusout', (e) => this._onFocusOut(e));
  }

  // --- Task 2 instance contract -------------------------------------------

  update(data) {
    const { entries, firstIdx } = data;
    const model = tableModel(entries, 0);
    if (!model) return; // defensive: our own claim always starts on a TABLE entry
    this._firstIdx = firstIdx;

    const shapeChanged = !this._model || this._model.rows !== model.rows || this._model.cols !== model.cols;
    this._model = model;
    if (shapeChanged) {
      // A shape change reaches here for ANY reason a repaint can happen --
      // not just our own strip actions, which explicitly compute a target
      // cell afterward (_refocusAfterOp). The page's Undo button (main.js
      // wires it unconditionally, regardless of what has focus), a collab
      // remote structural edit, or any other caller of view.refresh() all
      // land here the same way, with no intentional "where should focus go"
      // decision made anywhere else. _rebuildGrid wipes and recreates every
      // <td>, which would otherwise silently drop focus (and whatever
      // keystroke/IME state was in flight) out of the table entirely --
      // capture/restore around it is what makes update() safe regardless of
      // WHY the shape changed, not just the strip's own causes.
      const focusSnapshot = this._captureFocus();
      this._rebuildGrid(model);
      this._refreshCellText(model);
      this._restoreFocus(focusSnapshot, model);
    } else {
      this._refreshCellText(model);
    }
    this._positionGrips();
    if (this._focusedCell) this._positionStrip();
  }

  destroy() {
    for (const grip of this._grips) grip.remove();
    this._colDrag.abort();
  }

  focusFirst() {
    this._focusCell(0, 0);
  }

  // --- grid (re)construction -----------------------------------------------

  // Rebuilds <col>/<td> DOM from scratch -- only called when rows/cols
  // change (update()'s shapeChanged gate), never on every paint: a table's
  // own size, not the document's, bounds this work (no O(document) here).
  _rebuildGrid(model) {
    for (const grip of this._grips) grip.remove();
    this._grips = [];
    this.colgroup.textContent = '';
    this.tbody.textContent = '';

    this._cols = [];
    for (let c = 0; c < model.cols; c++) {
      const col = document.createElement('col');
      if (this.colWidths[c]) col.style.width = `${this.colWidths[c]}px`;
      this.colgroup.appendChild(col);
      this._cols.push(col);
    }

    this._tds = [];
    for (let r = 0; r < model.rows; r++) {
      const tr = document.createElement('tr');
      const row = [];
      for (let c = 0; c < model.cols; c++) {
        const td = document.createElement('td');
        td.contentEditable = this._plaintextMode;
        td._tpwText = '';
        td.addEventListener('input', () => this._onCellInput(td));
        td.addEventListener('keydown', (e) => this._onCellKeydown(e, r, c));
        tr.appendChild(td);
        row.push(td);
      }
      this.tbody.appendChild(tr);
      this._tds.push(row);
    }

    for (let c = 0; c < model.cols - 1; c++) {
      const grip = document.createElement('div');
      grip.className = 'tpw-col-grip';
      // The drag helper cancels pointerdown, which also suppresses the compat
      // mousedown, so the focused cell keeps focus.
      grip.addEventListener('pointerdown', (e) => this._startColResize(e, c, grip));
      this.el.appendChild(grip);
      this._grips.push(grip);
    }
  }

  // Refreshes each cell's absolute entry index (always -- needed even for a
  // focused cell so a concurrent structural edit elsewhere in the doc keeps
  // the NEXT commit's position math correct) and its DOM text, EXCEPT never
  // for whatever cell currently holds focus, and never touching a cell's
  // `_tpwText` bookkeeping for that same reason: update() runs every paint
  // and must never clobber live, uncommitted keystrokes/IME composition.
  _refreshCellText(model) {
    for (let r = 0; r < model.rows; r++) {
      for (let c = 0; c < model.cols; c++) {
        const cell = model.grid[r]?.[c];
        const td = this._tds[r]?.[c];
        if (!cell || !td) continue;
        td._tpwAbsIdx = this._firstIdx + cell.entryIdx;
        if (td === document.activeElement) continue;
        if (td._tpwText !== cell.text) {
          td.textContent = cell.text;
          td._tpwText = cell.text;
        }
      }
    }
  }

  // --- focus preservation across a shape-changing rebuild -------------------

  // Locates which (row, col) a <td> currently occupies in the live grid, or
  // null if it isn't one of ours -- shared by focusin tracking and the
  // capture step below (one lookup, not two independent copies of it).
  _findCellCoords(td) {
    for (let r = 0; r < this._tds.length; r++) {
      const c = this._tds[r].indexOf(td);
      if (c !== -1) return { r, c };
    }
    return null;
  }

  // Snapshots focus immediately before _rebuildGrid wipes the tbody, so
  // update() can restore it afterward regardless of what triggered the
  // rebuild (see update()'s own comment). Null when nothing is focused
  // inside this island right now -- nothing to preserve.
  _captureFocus() {
    if (!this.el.contains(document.activeElement)) return null;
    const td = document.activeElement;
    const coords = this._findCellCoords(td);
    if (!coords) return null;
    return { ...coords, offset: this._caretOffsetIn(td) };
  }

  // A plaintext-only cell holds at most one Text node, so the caret's
  // character offset within it is exactly the active Range's startOffset --
  // guarded for the empty-cell case, where the Range can target the <td>
  // itself (among its zero children) rather than a text node at all.
  _caretOffsetIn(td) {
    const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
    if (!sel || sel.rangeCount === 0) return 0;
    const range = sel.getRangeAt(0);
    if (!td.contains(range.startContainer) || range.startContainer.nodeType !== Node.TEXT_NODE) return 0;
    return range.startOffset;
  }

  // Re-focuses the same (row, col) a rebuild just wiped, clamped to the new
  // shape if it shrank. This is also the one case that can't be made exact:
  // if the focused cell's own row and/or column was itself the one just
  // deleted, clamping (Math.min against the new last row/col) lands on the
  // nearest surviving row/col -- not a special-cased "closest surviving
  // cell" search, same rule a plain out-of-range index clamp would apply
  // anywhere else. No-op when nothing was captured (`snapshot` is null) or
  // the new shape is degenerate (defensive; the op layer never actually
  // produces a 0-row/0-col table -- deleteRow/deleteCol no-op instead).
  _restoreFocus(snapshot, model) {
    if (!snapshot || model.rows === 0 || model.cols === 0) return;
    const r = Math.min(snapshot.r, model.rows - 1);
    const c = Math.min(snapshot.c, model.cols - 1);
    const td = this._tds[r]?.[c];
    if (!td) return;
    td.focus();
    this._setCaretOffset(td, snapshot.offset);
  }

  _setCaretOffset(td, offset) {
    const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
    if (!sel) return;
    const range = document.createRange();
    const textNode = td.firstChild;
    if (textNode && textNode.nodeType === Node.TEXT_NODE) {
      range.setStart(textNode, Math.max(0, Math.min(offset, textNode.length)));
    } else {
      range.selectNodeContents(td);
    }
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // --- cell input / keyboard -----------------------------------------------

  _onCellInput(td) {
    const oldText = td._tpwText ?? '';
    const newText = td.textContent;
    commitCellInput(this.view, td._tpwAbsIdx, oldText, newText);
    td._tpwText = newText;
  }

  _onCellKeydown(e, r, c) {
    const history = historyShortcut(e, isMac());
    if (history) {
      // The cell's native contenteditable undo stack knows nothing about the
      // document, so it is suppressed and the editor's history runs instead.
      e.preventDefault();
      if (history === 'undo') this.view.undo();
      else this.view.redo();
      this._resyncFocusedCell();
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      const next = nextCell(this._model, r, c, e.shiftKey ? -1 : 1);
      if (next) this._focusCell(next.r, next.c);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      const range = this.view.islandCharRange(this._firstIdx, this._model.span);
      this.view.exitWidget(Math.min(range.to, this.view.editor.len()));
    }
  }

  // update() never rewrites the focused cell, to protect live keystrokes; an
  // undo or redo is the one change to it that did not come from the cell, so
  // its text is pulled from the model here. The caret goes to the end.
  _resyncFocusedCell() {
    if (!this.el.isConnected || !this._model) return;
    const td = document.activeElement;
    const coords = td ? this._findCellCoords(td) : null;
    if (!coords) return;
    const cell = this._model.grid[coords.r]?.[coords.c];
    if (!cell || td._tpwText === cell.text) return;
    td.textContent = cell.text;
    td._tpwText = cell.text;
    this._setCaretOffset(td, cell.text.length);
  }

  _focusCell(r, c) {
    const td = this._tds[r]?.[c];
    if (td) td.focus();
  }

  // --- floating control strip (structural affordances) ---------------------

  _buildStrip() {
    const strip = document.createElement('div');
    strip.className = 'tpw-table-strip';
    strip.style.display = 'none';
    // Buttons must never steal focus from the cell that's currently
    // driving the strip's visibility -- mousedown (not click) is where
    // that theft would happen, so it's prevented at the earliest point.
    strip.addEventListener('mousedown', (e) => e.preventDefault());
    for (const action of STRIP_ACTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tpw-table-strip-btn';
      btn.textContent = action.label;
      btn.title = action.title;
      btn.addEventListener('click', () => this._runStripAction(action.id));
      strip.appendChild(btn);
    }
    return strip;
  }

  _onFocusIn(e) {
    const td = e.target.closest ? e.target.closest('td') : null;
    if (!td) return;
    const coords = this._findCellCoords(td);
    if (!coords) return;
    this._focusedCell = coords;
    this.strip.style.display = 'flex';
    this._positionStrip();
  }

  _onFocusOut() {
    // Deferred: a Tab/click moving focus from one cell to another (or into
    // the strip itself) fires focusout-then-focusin synchronously-adjacent,
    // not nested -- checking activeElement only after the dust settles is
    // what keeps the strip from flickering closed between the two.
    queueMicrotask(() => {
      if (!this.el.contains(document.activeElement)) {
        this._focusedCell = null;
        this.strip.style.display = 'none';
      }
    });
  }

  _positionStrip() {
    if (!this._focusedCell) return;
    const td = this._tds[this._focusedCell.r]?.[this._focusedCell.c];
    if (!td) return;
    this.strip.style.left = `${td.offsetLeft}px`;
    this.strip.style.top = `${td.offsetTop + td.offsetHeight}px`;
  }

  // Derives the op's target row/col from whichever cell is focused, runs the
  // Task 6 op, then hands its returned {cell, tableIdx} (plus the shape it's
  // known to produce) to _refocusAfterOp -- see that method's own comment for the
  // re-focus mechanics.
  _runStripAction(id) {
    if (!this._focusedCell || !this._model) return;
    const { r, c } = this._focusedCell;
    const { view, _model: model, _firstIdx: firstIdx } = this;

    if (id === 'del-table') {
      const { caretPos } = deleteTable(view, model, firstIdx);
      view.exitWidget(Math.min(caretPos, view.editor.len()));
      return;
    }

    // colWidths is indexed by column position, so a column insert/delete
    // must shift it in lockstep -- otherwise a resize made before the
    // structural op would silently reapply to the WRONG (shifted) column
    // on the next shape-changing rebuild. Spliced before the op runs: the
    // op's own view.refresh() rebuilds the grid synchronously (on a
    // rebind -- see _refocusAfterOp's comment) and reads colWidths while
    // doing it, so the shift must already be in place by then. Row ops
    // never touch column indices, so they're not covered here. del-col's
    // splice (and the del-row case, symmetrically) is guarded on the op
    // actually applying: deleteRow/deleteCol no-op at rows<=1/cols<=1 (use
    // deleteTable instead) -- splicing anyway on that no-op path would
    // silently drop a real column's width for a change that never happened.
    let result;
    let newRows = model.rows;
    let newCols = model.cols;
    switch (id) {
      case 'row-above':
        result = insertRow(view, model, firstIdx, r, c);
        newRows += 1;
        break;
      case 'row-below':
        result = insertRow(view, model, firstIdx, r + 1, c);
        newRows += 1;
        break;
      case 'col-left':
        this.colWidths.splice(c, 0, undefined);
        result = insertCol(view, model, firstIdx, c, r);
        newCols += 1;
        break;
      case 'col-right':
        this.colWidths.splice(c + 1, 0, undefined);
        result = insertCol(view, model, firstIdx, c + 1, r);
        newCols += 1;
        break;
      case 'del-row':
        result = deleteRow(view, model, firstIdx, r, c);
        if (model.rows > 1) newRows -= 1;
        break;
      case 'del-col':
        if (model.cols > 1) this.colWidths.splice(c, 1);
        result = deleteCol(view, model, firstIdx, c, r);
        if (model.cols > 1) newCols -= 1;
        break;
      default:
        return;
    }
    this._refocusAfterOp(result, newRows, newCols);
  }

  // Re-focuses the cell the op names (the acted-on row or column) against a
  // freshly re-derived grid -- recomputed from the editor rather than trusted
  // off `this` post-op, since the op's own `view.refresh()` may already have
  // rebound (or, worst case, remounted) this exact instance before control
  // returns here. The op reports the fresh table's entry index directly:
  // its caret can now sit in any cell, too deep inside the table for
  // `findFreshTable`'s short walk-back to reach the TABLE entry from it.
  _refocusAfterOp({ cell, tableIdx }, rows, cols) {
    const editor = this.view.editor;
    const freshModel = tableModelAt(editor, tableIdx, rows, cols);
    if (!freshModel) return;
    this._firstIdx = tableIdx;
    const target = cell ?? { r: 0, c: 0 };

    // The op's own view.refresh() already ran synchronously; on a rebind
    // that means update() already rebuilt this same instance against
    // freshModel's shape (preserving whatever had focus via
    // _captureFocus/_restoreFocus). Only rebuild here defensively, for the
    // case that didn't happen (e.g. no rebind fired) -- this path always
    // moves focus to the explicitly computed `target`, not a preserved one.
    if (!this._model || this._model.rows !== freshModel.rows || this._model.cols !== freshModel.cols) {
      this._model = freshModel;
      this._rebuildGrid(freshModel);
      this._refreshCellText(freshModel);
    }
    this._focusCell(target.r, target.c);
  }

  // --- column resize grips ---------------------------------------------------

  _positionGrips() {
    let x = 0;
    for (let c = 0; c < this._grips.length; c++) {
      const td = this._tds[0]?.[c];
      if (!td) continue;
      x += td.offsetWidth;
      this._grips[c].style.left = `${x - 3}px`;
      this._grips[c].style.height = `${this.el.offsetHeight}px`;
    }
  }

  _startColResize(e, colIdx, grip) {
    const td = this._tds[0]?.[colIdx];
    if (!td) return;
    // _resizing is replaced only after start() accepts: a refused second
    // pointer must not retarget the running drag, and a same-pointer restart
    // reverts the stale drag (onCancel) against its own _resizing first.
    if (!this._colDrag.start(e, grip)) return;
    this._resizing = {
      col: colIdx,
      startWidth: td.offsetWidth,
      prevWidth: this.colWidths[colIdx],
      prevStyle: this._cols[colIdx]?.style.width ?? '',
    };
  }

  _setColWidth(colIdx, width) {
    this.colWidths[colIdx] = width;
    if (this._cols[colIdx]) this._cols[colIdx].style.width = `${width}px`;
    this._positionGrips();
  }

  // A cancelled gesture was never a deliberate resize, so the column goes
  // back to what it was, including "never resized".
  _revertColResize() {
    const { col, prevWidth, prevStyle } = this._resizing;
    if (col < 0) return;
    this.colWidths[col] = prevWidth;
    if (this._cols[col]) this._cols[col].style.width = prevStyle;
    this._positionGrips();
  }
}

// Plugin factory (Task 2 contract). `toolbarItems` is declarative metadata
// on the plugin object -- nothing in view.js consumes it yet (page wiring
// like main.js currently builds its own toolbar buttons by hand); it's
// produced here so a future generic toolbar builder has something to read.
export function tableWidget() {
  return {
    name: 'table-widget',
    widgets: {
      match,
      create(view) {
        return new TableIsland(view);
      },
    },
    toolbarItems: [
      {
        id: 'insert-table',
        label: '⊞ Table',
        title: 'Insert a 3×3 table at the caret',
        // view.insertTable(rows, cols) already does exactly this: inserts
        // at the caret (this.sel.head) via the capability-detected
        // editor.insertTable, then _invalidateAll() + refresh() -- its
        // semantics match the brief's own fallback body, so reused as-is
        // rather than duplicated here.
        run(view) {
          view.insertTable(3, 3);
        },
      },
    ],
  };
}
