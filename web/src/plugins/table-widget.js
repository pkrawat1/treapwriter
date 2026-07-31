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
import { insertRow, insertCol, deleteRow, deleteCol, deleteTable, emptyCellInsertPos } from './table-ops.js';
import { blockContentStart } from '../view.js';

// Task 2's claims.js contract: entries/i is the resolver's current fetch
// window/cursor, not necessarily this table's own firstIdx. tableModel()
// already returns null for a non-TABLE start, so this just forwards its
// span -- no separate kind check needed (and none added, to avoid the two
// ever disagreeing about what counts as a valid table start).
export function match(entries, i) {
  const model = tableModel(entries, i);
  return model ? { span: model.span } : null;
}

// Commits one cell's DOM text back into the document. Pure given its
// arguments -- `view` is only ever called through (editor reads, applyEdit,
// notifyChange/refresh), never inspected -- so it's testable with a fake
// view over the real mock editor (see test/table-widget.test.mjs).
//
// Base position: an entirely-empty cell has no content of its own for
// blockContentStart's sentinel-skip loop to land inside (it slides past an
// empty block into whatever follows -- see view.js's doc comment on that
// function, and table-ops.js's emptyCellInsertPos doc comment for the same
// asymmetry from the ops side). `oldText` -- the cell's last-known text,
// tracked by the DOM shell across commits -- is what's authoritative for
// "is this cell empty right now", not a fresh read of the (possibly
// mid-composition) DOM: it's exactly the string `newText` is being diffed
// against, so the two can never disagree about which base applies.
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

  if (typeof view.notifyChange === 'function') view.notifyChange('edit');
  else view.refresh();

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
// `<table class="wg-table-island">`) -- its resize grips and floating
// control strip are appended as its own DOM children rather than a
// separate wrapper: `.wg-editor-widgets > *` (style.css) already forces
// `position: absolute` on whatever `el` is, which is enough of a containing
// block for grip/strip children positioned absolutely in turn, so no extra
// wrapper element is needed to host them.
class TableIsland {
  constructor(view) {
    this.view = view;
    this.el = document.createElement('table');
    this.el.className = 'wg-table-island';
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
    if (shapeChanged) this._rebuildGrid(model);
    this._refreshCellText(model);
    this._positionGrips();
    if (this._focusedCell) this._positionStrip();
  }

  destroy() {
    for (const grip of this._grips) grip.remove();
    if (this._colResizeCleanup) this._colResizeCleanup();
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
        td._wgText = '';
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
      grip.className = 'wg-col-grip';
      grip.addEventListener('mousedown', (e) => this._startColResize(e, c));
      this.el.appendChild(grip);
      this._grips.push(grip);
    }
  }

  // Refreshes each cell's absolute entry index (always -- needed even for a
  // focused cell so a concurrent structural edit elsewhere in the doc keeps
  // the NEXT commit's position math correct) and its DOM text, EXCEPT never
  // for whatever cell currently holds focus, and never touching a cell's
  // `_wgText` bookkeeping for that same reason: update() runs every paint
  // and must never clobber live, uncommitted keystrokes/IME composition.
  _refreshCellText(model) {
    for (let r = 0; r < model.rows; r++) {
      for (let c = 0; c < model.cols; c++) {
        const cell = model.grid[r]?.[c];
        const td = this._tds[r]?.[c];
        if (!cell || !td) continue;
        td._wgAbsIdx = this._firstIdx + cell.entryIdx;
        if (td === document.activeElement) continue;
        if (td._wgText !== cell.text) {
          td.textContent = cell.text;
          td._wgText = cell.text;
        }
      }
    }
  }

  // --- cell input / keyboard -----------------------------------------------

  _onCellInput(td) {
    const oldText = td._wgText ?? '';
    const newText = td.textContent;
    commitCellInput(this.view, td._wgAbsIdx, oldText, newText);
    td._wgText = newText;
  }

  _onCellKeydown(e, r, c) {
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

  _focusCell(r, c) {
    const td = this._tds[r]?.[c];
    if (td) td.focus();
  }

  // --- floating control strip (structural affordances) ---------------------

  _buildStrip() {
    const strip = document.createElement('div');
    strip.className = 'wg-table-strip';
    strip.style.display = 'none';
    // Buttons must never steal focus from the cell that's currently
    // driving the strip's visibility -- mousedown (not click) is where
    // that theft would happen, so it's prevented at the earliest point.
    strip.addEventListener('mousedown', (e) => e.preventDefault());
    for (const action of STRIP_ACTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wg-table-strip-btn';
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
    for (let r = 0; r < this._tds.length; r++) {
      const c = this._tds[r].indexOf(td);
      if (c !== -1) {
        this._focusedCell = { r, c };
        this.strip.style.display = 'flex';
        this._positionStrip();
        return;
      }
    }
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

  // Re-derives the op's target row/col from whichever cell is focused, runs
  // the Task 6 op, then re-focuses using its returned {caretPos} against a
  // freshly rebuilt grid -- recomputed from the editor rather than trusted
  // off `this` post-op, since the op's own `view.refresh()` may have already
  // rebound (or, in the worst case, remounted) this exact instance.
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
    // never touch column indices, so they're not covered here.
    let result;
    switch (id) {
      case 'row-above':
        result = insertRow(view, model, firstIdx, r);
        break;
      case 'row-below':
        result = insertRow(view, model, firstIdx, r + 1);
        break;
      case 'col-left':
        this.colWidths.splice(c, 0, undefined);
        result = insertCol(view, model, firstIdx, c);
        break;
      case 'col-right':
        this.colWidths.splice(c + 1, 0, undefined);
        result = insertCol(view, model, firstIdx, c + 1);
        break;
      case 'del-row':
        result = deleteRow(view, model, firstIdx, r);
        break;
      case 'del-col':
        this.colWidths.splice(c, 1);
        result = deleteCol(view, model, firstIdx, c);
        break;
      default:
        return;
    }
    this._refocusAfterOp(result.caretPos);
  }

  _refocusAfterOp(caretPos) {
    const editor = this.view.editor;
    const entries = editor.blocks(this._firstIdx, editor.blockCount());
    const freshModel = tableModel(entries, 0);
    if (!freshModel) return;

    let target = { r: 0, c: 0 };
    outer: for (let r = 0; r < freshModel.rows; r++) {
      for (let c = 0; c < freshModel.cols; c++) {
        const cell = freshModel.grid[r][c];
        if (!cell) continue;
        const absIdx = this._firstIdx + cell.entryIdx;
        const start = cell.text.length ? blockContentStart(editor, absIdx) : emptyCellInsertPos(editor, absIdx);
        if (start === caretPos) {
          target = { r, c };
          break outer;
        }
      }
    }

    // The op's own view.refresh() already ran synchronously; on a rebind
    // that means update() already rebuilt this same instance against
    // freshModel's shape. Only rebuild here defensively, for the case that
    // didn't happen (e.g. no rebind fired).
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

  _startColResize(e, colIdx) {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = this._tds[0][colIdx].offsetWidth;
    const onMove = (moveEvt) => {
      const width = Math.max(24, startWidth + (moveEvt.clientX - startX));
      this.colWidths[colIdx] = width;
      if (this._cols[colIdx]) this._cols[colIdx].style.width = `${width}px`;
      this._positionGrips();
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      this._colResizeCleanup = null;
    };
    this._colResizeCleanup = onUp;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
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
