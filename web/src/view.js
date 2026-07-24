// EditorView: virtualized rendering + input, owning caret/selection entirely in
// JS (spec §7 — contenteditable can't do 10 MB docs or authorship spans cheaply).
//
// Rendering: a scroll container holds a full-height "sizer" (so the native
// scrollbar reflects the whole document) plus absolutely-positioned line divs for
// just the visible range (+overscan). Every mutation re-queries only
// `editor.blocks(first, last)` for the current window — never the whole document —
// so cost stays O(viewport) regardless of doc size (spec §9).
//
// Input: a 1px offscreen <textarea> keeps OS focus/IME/clipboard plumbing working;
// printable text arrives via its `input` event (drained into applyEdit), while
// navigation/deletion/undo are intercepted at `keydown` so we fully own caret math.
import { authorColor, colorWithAlpha } from './colors.js';
import { prevBoundary, nextBoundary } from './utf16.js';
import { selectionToIR, irToHtml, irToText, htmlToIR, textToIR, applyIR } from './clipboard.js';
import { isRTLText, xFromColumn, columnFromX } from './bidi.js';
import { CompositionTracker } from './composition.js';

const LINE_HEIGHT = 22;
const OVERSCAN = 8;
const TAB_SIZE = 4;

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function isMac() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? navigator.userAgent ?? '');
}

// Canvas measureText doesn't implement CSS tab-size tab-stops, so a raw '\t' in a
// measured string would desync from the DOM's rendered width. Expand tabs to the
// same 4-column stops the CSS uses before measuring; logical positions elsewhere
// stay in raw UTF-16 units (a tab is always exactly one unit), only pixel
// measurement needs this.
function expandTabsForMeasure(text, tabSize = TAB_SIZE) {
  if (!text.includes('\t')) return text;
  let out = '';
  let col = 0;
  for (const ch of text) {
    if (ch === '\t') {
      const spaces = tabSize - (col % tabSize);
      out += ' '.repeat(spaces);
      col += spaces;
    } else {
      out += ch;
      col += 1;
    }
  }
  return out;
}

const isWordChar = (ch) => ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);

// Position of the first content character of block `idx`. The frozen §5 API
// only exposes the position -> block-index direction (`blockAt`); this
// derives the reverse by bisecting for the leftmost position whose blockAt()
// is `idx`, then skipping forward over any leading sentinel/boundary
// position(s) (`textContent(p, p+1)` is empty exactly when `p` is itself a
// sentinel — the real core wraps each block in open/close sentinels, this
// mock uses a single '\n' boundary with no separate sentinel, so the two
// backends' bisection result differs by 0-or-1 positions here, and this skip
// step is what makes the query correct against either one). O(log doc
// length) + a tiny constant skip — never a doc-length scan, keeping caret
// math viewport-cheap regardless of document size (spec §9).
export function blockContentStart(editor, idx) {
  const len = editor.len();
  let lo = 0;
  let hi = len;
  if (idx > 0) {
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (editor.blockAt(mid) < idx) lo = mid + 1;
      else hi = mid;
    }
  }
  let p = lo;
  while (p < len && editor.textContent(p, p + 1).length === 0) p++;
  return p;
}

// Marks(u8) bitflags — frozen contract, spec §10.5. Duplicated (not imported)
// from mock-editor.js: view.js must stay backend-agnostic (real WASM swaps in at
// integration with zero code changes here), so it can't depend on the mock module.
const MARK_BOLD = 1;
const MARK_ITALIC = 2;
const MARK_UNDERLINE = 4;
const MARK_CODE = 8;
const MARK_CLASSES = [
  [MARK_BOLD, 'wg-b'],
  [MARK_ITALIC, 'wg-i'],
  [MARK_UNDERLINE, 'wg-u'],
  [MARK_CODE, 'wg-code'],
];
const ALL_MARK_BITS = [MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE];

// Block kinds (u8), one per line — frozen contract, mirrors
// crates/wordgard-core/src/block.rs. Duplicated (not imported) from
// mock-editor.js for the same backend-agnostic reason as the MARK_* constants
// above. Kind 0 (paragraph) has no entry — it renders with no extra class.
const BLOCK_CLASSES = {
  1: 'wg-blk-h1',
  2: 'wg-blk-h2',
  3: 'wg-blk-h3',
  4: 'wg-blk-h4',
  5: 'wg-blk-h5',
  6: 'wg-blk-h6',
  7: 'wg-blk-quote',
  8: 'wg-blk-code',
  9: 'wg-blk-bullet',
  10: 'wg-blk-ordered',
  13: 'wg-blk-cell',
};

// TABLE(11)/ROW(12) are structural wrapper entries synthesized by
// blocks()/`_flatEntries` (mock) or the real core's nested block tree — they
// carry no text of their own (see mock-editor.js header) and render as thin
// grouping markers rather than editable text lines. CELL(13) IS a real,
// editable line (see BLOCK_CLASSES above) and reuses the ordinary paragraph
// rendering path unchanged.
const BLOCK_TABLE = 11;
const BLOCK_ROW = 12;
const BLOCK_CELL = 13;
const BLOCK_KINDS_PARAGRAPH = 0;

// Normalizes a keydown into a plugin-keymap combo string ("Mod-b", "Mod-Shift-z"):
// plugins declare bindings using the platform-neutral "Mod-" prefix (spec §10.5),
// and this is the one place that decides Mod = Cmd (mac) vs Ctrl (else).
function keyCombo(e) {
  const parts = [];
  if (isMac() ? e.metaKey : e.ctrlKey) parts.push('Mod');
  if (e.shiftKey) parts.push('Shift');
  if (e.altKey) parts.push('Alt');
  parts.push(e.key.length === 1 ? e.key.toLowerCase() : e.key);
  return parts.join('-');
}

// Built-in formatting keybindings, implemented as an ordinary plugin (registered
// first, in the constructor) rather than hardcoded in _onKeyDown — dogfoods the
// same plugin keymap surface user plugins get (spec §10.5).
const formattingKeymapPlugin = {
  name: 'formatting-keymap',
  keymap: {
    'Mod-b': (view) => view.toggleMark(MARK_BOLD),
    'Mod-i': (view) => view.toggleMark(MARK_ITALIC),
    'Mod-u': (view) => view.toggleMark(MARK_UNDERLINE),
  },
};

export class EditorView {
  constructor(container, editor, { authorId, onChange, onCaret } = {}) {
    this.container = container;
    this.editor = editor;
    this.authorId = authorId || (() => 1);
    this.onChange = onChange || (() => {});
    this.onCaret = onCaret || (() => {});
    this.lineHeight = LINE_HEIGHT;
    this.overscan = OVERSCAN;
    this.sel = { anchor: 0, head: 0 };
    this.goalColumn = null;
    this.stickyMarks = null; // null = inherit from doc; else an explicit bitmask armed for the next insertion
    this._plugins = [];
    this.use(formattingKeymapPlugin);
    this._composition = new CompositionTracker();
    this._dragging = false;
    this._scrollRaf = null;
    this._visibleFirst = 0;
    this._visibleLineData = [];
    this._lastApplyMicros = 0;
    this._lastRenderMs = 0;

    this._buildDom();
    // Text inset shared with the CSS caret/selection offsets; needed to map
    // click coordinates back into pure text-width space for hit-testing.
    this.textPad =
      parseFloat(getComputedStyle(this.container).getPropertyValue('--wg-text-pad')) || 0;
    this._syncFont();
    this._bindEvents();
    this.refresh();
    this._startBlink();
  }

  // --- DOM setup -------------------------------------------------------------

  _buildDom() {
    this.container.classList.add('wg-editor-root');
    this.container.innerHTML = '';

    this.scrollEl = document.createElement('div');
    this.scrollEl.className = 'wg-editor-scroll';

    this.sizerEl = document.createElement('div');
    this.sizerEl.className = 'wg-editor-sizer';

    this.linesEl = document.createElement('div');
    this.linesEl.className = 'wg-editor-lines';

    this.selectionEl = document.createElement('div');
    this.selectionEl.className = 'wg-editor-selection';

    this.caretEl = document.createElement('div');
    this.caretEl.className = 'wg-editor-caret';

    this.inputEl = document.createElement('textarea');
    this.inputEl.className = 'wg-editor-hidden-input';
    this.inputEl.setAttribute('autocomplete', 'off');
    this.inputEl.setAttribute('autocapitalize', 'off');
    this.inputEl.setAttribute('autocorrect', 'off');
    this.inputEl.setAttribute('spellcheck', 'false');
    this.inputEl.setAttribute('wrap', 'off');
    this.inputEl.setAttribute('aria-label', 'editor input');

    this.scrollEl.append(this.sizerEl, this.linesEl, this.selectionEl, this.caretEl, this.inputEl);
    this.container.appendChild(this.scrollEl);

    this._measureCanvas = document.createElement('canvas');
    this._measureCtx = this._measureCanvas.getContext('2d');

    this._resizeObserver = new ResizeObserver(() => {
      if (this._resizeRaf) return;
      this._resizeRaf = requestAnimationFrame(() => {
        this._resizeRaf = null;
        this.refresh();
      });
    });
    this._resizeObserver.observe(this.container);
  }

  _syncFont() {
    const probe = document.createElement('div');
    probe.className = 'wg-editor-line';
    probe.style.visibility = 'hidden';
    this.linesEl.appendChild(probe);
    const cs = getComputedStyle(probe);
    this._font = cs.font || `${cs.fontSize} ${cs.fontFamily}`;
    this._measureCtx.font = this._font;
    this.linesEl.removeChild(probe);
  }

  // --- event wiring ------------------------------------------------------------

  _bindEvents() {
    this.scrollEl.addEventListener('scroll', () => {
      if (this._scrollRaf) return;
      this._scrollRaf = requestAnimationFrame(() => {
        this._scrollRaf = null;
        const [first, last] = this._computeVisibleRange();
        this._renderLines(first, last);
        this._renderCaretAndSelection(first, last);
      });
    });

    this.inputEl.addEventListener('keydown', (e) => this._onKeyDown(e));
    this.inputEl.addEventListener('input', () => this._onInput());
    this.inputEl.addEventListener('compositionstart', () => {
      this._composition.start();
    });
    this.inputEl.addEventListener('compositionend', (e) => this._onCompositionEnd(e));
    this.inputEl.addEventListener('paste', (e) => this._onPaste(e));
    this.inputEl.addEventListener('copy', (e) => this._onCopy(e));
    this.inputEl.addEventListener('cut', (e) => this._onCut(e));
    this.inputEl.addEventListener('focus', () => this.container.classList.add('focused'));
    this.inputEl.addEventListener('blur', () => this.container.classList.remove('focused'));

    this.scrollEl.addEventListener('mousedown', (e) => this._onMouseDown(e));
    this.scrollEl.addEventListener('dblclick', (e) => this._onDblClick(e));
    this._onMouseMoveBound = (e) => this._onMouseMove(e);
    this._onMouseUpBound = () => {
      this._dragging = false;
    };
    window.addEventListener('mousemove', this._onMouseMoveBound);
    window.addEventListener('mouseup', this._onMouseUpBound);
  }

  _startBlink() {
    this._blinkInterval = setInterval(() => {
      this.caretEl.classList.toggle('dim');
    }, 530);
  }

  _restartBlink() {
    this.caretEl.classList.remove('dim');
    clearInterval(this._blinkInterval);
    this._startBlink();
  }

  destroy() {
    this._resizeObserver?.disconnect();
    clearInterval(this._blinkInterval);
    window.removeEventListener('mousemove', this._onMouseMoveBound);
    window.removeEventListener('mouseup', this._onMouseUpBound);
    this.container.textContent = '';
  }

  focus() {
    this.inputEl.focus({ preventScroll: true });
  }

  // --- rendering ---------------------------------------------------------------

  _computeVisibleRange() {
    const scrollTop = this.scrollEl.scrollTop;
    const viewportHeight = this.scrollEl.clientHeight || 1;
    const blockCount = this.editor.blockCount();
    const first = Math.max(0, Math.floor(scrollTop / this.lineHeight) - this.overscan);
    const last = Math.min(blockCount, Math.ceil((scrollTop + viewportHeight) / this.lineHeight) + this.overscan);
    return [first, Math.max(first, last)];
  }

  refresh() {
    const blockCount = this.editor.blockCount();
    this.sizerEl.style.height = `${blockCount * this.lineHeight}px`;
    const [first, last] = this._computeVisibleRange();
    this._renderLines(first, last);
    this._renderCaretAndSelection(first, last);
    // Pass `this` explicitly: the constructor's own initial refresh() fires
    // this callback synchronously, before a `const view = new EditorView(...)`
    // in caller code has finished being assigned — a closure over that binding
    // would hit the TDZ, so callers should use this second argument instead.
    this.onChange(
      {
        len: this.editor.len(),
        blockCount,
        lastApplyMicros: this._lastApplyMicros,
        lastRenderMs: this._lastRenderMs,
      },
      this,
    );
  }

  // Block-typed rendering (design doc §4): each block gets a CSS class from
  // its kind on top of the same text+spans rendering.
  //
  // `first`/`last` and `data`'s indices are entry indices (`blocks()`/
  // `blockAt()` share one flat entry-index space once tables exist — see
  // mock-editor.js's header/blockAt doc comment), NOT necessarily real line
  // indices: a TABLE/ROW wrapper entry or a table cell's synthesized
  // duplicate PARAGRAPH has no backing line of its own. Wrapper entries
  // (TABLE/ROW) render as thin non-editable marker rows so a table's grid
  // structure is visible; a CELL's duplicate child paragraph is skipped
  // entirely (no DOM node) per the "don't double-render a cell's own
  // paragraph" rule — detected structurally (kind PARAGRAPH immediately
  // following a CELL, one depth deeper), NOT via a hardcoded absolute depth
  // number: `depth` is relative to nesting context, so a table inserted
  // inside an already-open block (e.g. mid-paragraph) reports every one of
  // its own depths one level deeper than a table inserted at the document's
  // top level — a hardcoded "depth === 3" would misidentify the CELL itself
  // as the duplicate in that case. Every entry — rendered or skipped — still
  // occupies exactly one `lineHeight` slot at `entryIdx * lineHeight`, so
  // positions stay a simple multiply and `blockCount()`'s inflated total
  // lines up with the sizer height with no extra bookkeeping.
  _renderLines(first, last) {
    const t0 = performance.now();
    const data = this.editor.blocks(first, last);
    const frag = document.createDocumentFragment();
    let prevEntry = null;
    for (let i = 0; i < data.length; i++) {
      const entryIdx = first + i;
      const entry = data[i];
      const isCellDuplicate =
        prevEntry && prevEntry.kind === BLOCK_CELL && entry.kind === BLOCK_KINDS_PARAGRAPH && entry.depth === prevEntry.depth + 1;
      prevEntry = entry;
      if (isCellDuplicate) continue; // duplicate of its parent CELL's own paragraph — no DOM.
      const div = document.createElement('div');
      div.style.top = `${entryIdx * this.lineHeight}px`;
      div.style.height = `${this.lineHeight}px`;
      if (entry.kind === BLOCK_TABLE || entry.kind === BLOCK_ROW) {
        div.className = entry.kind === BLOCK_TABLE ? 'wg-editor-line wg-blk-table' : 'wg-editor-line wg-blk-row';
        frag.appendChild(div);
        continue;
      }
      const blockCls = BLOCK_CLASSES[entry.kind];
      div.className = blockCls ? `wg-editor-line ${blockCls}` : 'wg-editor-line';
      this._renderLineContent(div, entry, entryIdx);
      frag.appendChild(div);
    }
    this.linesEl.textContent = '';
    this.linesEl.appendChild(frag);
    this._lastRenderMs = performance.now() - t0;
    this._visibleFirst = first;
    this._visibleLineData = data;
  }

  // Merges authorship spans (triples [len, author, marks]) with plugin
  // decorations (line-local [{from, to, cls}]) into one pass of DOM spans. Cost
  // is O(spans + decos) per line (a sort over their combined boundary points,
  // both counts small — a handful of author/mark runs and decoration matches per
  // line, never doc-sized): authorship backgrounds and mark/deco classes are
  // ALWAYS additive (mark/deco CSS uses box-shadow/font props, never `background`,
  // so it layers over the inline authorship color instead of replacing it).
  _renderLineContent(div, line, lineIndex) {
    const decos = this._collectDecorations(lineIndex, line);
    const runs = [];
    if (line.spans.length) {
      let pos = 0;
      for (const [len, author, marks] of line.spans) {
        runs.push({ from: pos, to: pos + len, author, marks: marks | 0 });
        pos += len;
      }
    } else {
      runs.push({ from: 0, to: line.text.length, author: undefined, marks: 0 });
    }

    const cuts = new Set([0, line.text.length]);
    for (const r of runs) {
      cuts.add(r.from);
      cuts.add(r.to);
    }
    for (const d of decos) {
      cuts.add(clamp(d.from, 0, line.text.length));
      cuts.add(clamp(d.to, 0, line.text.length));
    }
    const points = [...cuts].sort((a, b) => a - b);

    let runIdx = 0;
    for (let i = 0; i < points.length - 1; i++) {
      const segFrom = points[i];
      const segTo = points[i + 1];
      if (segTo <= segFrom) continue;
      while (runIdx < runs.length - 1 && runs[runIdx].to <= segFrom) runIdx++;
      const run = runs[runIdx];
      const span = document.createElement('span');
      span.textContent = line.text.slice(segFrom, segTo);
      const color = authorColor(run.author);
      if (color) span.style.background = colorWithAlpha(color, 0.26);
      let cls = '';
      for (const [bit, name] of MARK_CLASSES) if (run.marks & bit) cls += ` ${name}`;
      for (const d of decos) if (d.from < segTo && d.to > segFrom) cls += ` ${d.cls}`;
      if (cls) span.className = cls.trim();
      div.appendChild(span);
    }
  }

  // Collects decorate() results from every plugin for one line, in registration
  // order. Decorations overlay authorship spans (extra classes) and never
  // replace them (spec §10.5).
  _collectDecorations(lineIndex, line) {
    let decos = [];
    for (const plugin of this._plugins) {
      if (!plugin.decorate) continue;
      const d = plugin.decorate(lineIndex, line);
      if (d && d.length) decos = decos.concat(d);
    }
    return decos;
  }

  _renderCaretAndSelection(first, last) {
    const { anchor, head } = this.sel;
    const selFrom = Math.min(anchor, head);
    const selTo = Math.max(anchor, head);

    this.selectionEl.textContent = '';
    if (selFrom !== selTo) {
      const fromLine = this.editor.blockAt(selFrom);
      const toLine = this.editor.blockAt(selTo);
      const rFrom = Math.max(first, fromLine);
      const rTo = Math.min(last - 1, toLine);
      const frag = document.createDocumentFragment();
      for (let l = rFrom; l <= rTo; l++) {
        const lineData = this._lineDataFor(l);
        if (!lineData) continue;
        const lineStart = blockContentStart(this.editor, l);
        const startCol = l === fromLine ? selFrom - lineStart : 0;
        const endCol = l === toLine ? selTo - lineStart : lineData.text.length;
        const rtl = isRTLText(lineData.text);
        const xStart = this._xFromColumn(lineData.text, startCol, rtl);
        const xEnd = this._xFromColumn(lineData.text, endCol, rtl);
        // RTL: xFromColumn is mirrored (col 0 is the right edge), so the visual
        // left edge of the rect is whichever of the two x's is smaller.
        const x0 = Math.min(xStart, xEnd);
        const x1 = Math.max(xStart, xEnd);
        const rect = document.createElement('div');
        rect.className = 'wg-editor-selection-rect';
        rect.style.top = `${l * this.lineHeight}px`;
        rect.style.left = `${x0}px`;
        // non-final lines get a little extra width so a selection that continues
        // onto the next line doesn't look like it stops dead at the last glyph
        rect.style.width = `${Math.max(2, x1 - x0) + (l < toLine ? 8 : 0)}px`;
        rect.style.height = `${this.lineHeight}px`;
        frag.appendChild(rect);
      }
      this.selectionEl.appendChild(frag);
    }

    const headLine = this.editor.blockAt(head);
    if (headLine >= first && headLine < last) {
      const lineData = this._lineDataFor(headLine);
      const lineStart = blockContentStart(this.editor, headLine);
      const col = head - lineStart;
      const text = lineData?.text ?? '';
      const x = this._xFromColumn(text, col, isRTLText(text));
      const top = headLine * this.lineHeight;
      this.caretEl.style.display = '';
      this.caretEl.style.top = `${top}px`;
      this.caretEl.style.left = `${x}px`;
      this.caretEl.style.height = `${this.lineHeight}px`;
      this.inputEl.style.top = `${top}px`;
      this.inputEl.style.left = `${x}px`;
    } else {
      this.caretEl.style.display = 'none';
    }
  }

  _lineDataFor(lineIdx) {
    const idx = lineIdx - this._visibleFirst;
    if (idx < 0 || idx >= this._visibleLineData.length) return null;
    return this._visibleLineData[idx];
  }

  // Line text for arbitrary lines outside the current render window falls back
  // to a fresh single-line query — cheap (one line), used by caret math that can
  // legitimately land outside the visible range (e.g. Cmd+Home on a long doc).
  _lineTextAt(lineIdx) {
    const cached = this._lineDataFor(lineIdx);
    if (cached) return cached.text;
    const d = this.editor.blocks(lineIdx, lineIdx + 1);
    return d.length ? d[0].text : '';
  }

  _measureWidth(text) {
    return this._measureCtx.measureText(expandTabsForMeasure(text)).width;
  }

  // RTL caret/hit-test (L7 spec): the bisection math itself lives in bidi.js
  // (DOM-free, unit-tested there) — this just binds it to the canvas
  // measurer and this view's own text. `_columnFromX` on an unmirrored x is
  // the old LTR-only call site; both remaining call sites now pass rtl and
  // the *visual* x explicitly, see _posFromXY / _renderCaretAndSelection.
  _columnFromX(text, x, rtl = false) {
    return columnFromX(text, x, (t) => this._measureWidth(t), rtl);
  }

  _xFromColumn(text, col, rtl = false) {
    return xFromColumn(text, col, (t) => this._measureWidth(t), rtl);
  }

  _scrollCaretIntoView() {
    const line = this.editor.blockAt(this.sel.head);
    const top = line * this.lineHeight;
    const bottom = top + this.lineHeight;
    const viewTop = this.scrollEl.scrollTop;
    const viewBottom = viewTop + this.scrollEl.clientHeight;
    if (top < viewTop) {
      this.scrollEl.scrollTop = top;
      return true;
    }
    if (bottom > viewBottom) {
      this.scrollEl.scrollTop = bottom - this.scrollEl.clientHeight;
      return true;
    }
    return false;
  }

  // --- boundary-aware caret movement (UTF-16 surrogate safe) --------------------

  _prevBoundaryPos(pos) {
    const lineIdx = this.editor.blockAt(pos);
    const lineStart = blockContentStart(this.editor, lineIdx);
    if (pos > lineStart) {
      return lineStart + prevBoundary(this._lineTextAt(lineIdx), pos - lineStart);
    }
    return lineIdx > 0 ? lineStart - 1 : 0; // cross the block boundary into the previous block
  }

  _nextBoundaryPos(pos) {
    const lineIdx = this.editor.blockAt(pos);
    const lineText = this._lineTextAt(lineIdx);
    const lineStart = blockContentStart(this.editor, lineIdx);
    const col = pos - lineStart;
    if (col < lineText.length) {
      return lineStart + nextBoundary(lineText, col);
    }
    return Math.min(this.editor.len(), lineStart + lineText.length + 1); // cross into next block
  }

  // --- committing mutations ------------------------------------------------------

  _commitEdit(from, to, text) {
    const t0 = performance.now();
    // Sticky caret marks (spec §10.5): an armed bitmask is exact for this
    // insertion only, then reverts to inherit; -1 is the "inherit" sentinel the
    // frozen applyEdit contract uses for "no explicit marks given".
    const marksArg = this.stickyMarks !== null ? this.stickyMarks : -1;
    this.editor.applyEdit(from, to, text, this.authorId(), Date.now(), marksArg);
    this.stickyMarks = null;
    this._lastApplyMicros = (performance.now() - t0) * 1000;
    const pos = from + text.length;
    this.sel = { anchor: pos, head: pos };
    this.goalColumn = null;
    this._scrollCaretIntoView();
    this._restartBlink();
    this.refresh();
    if (text.length) this._runInputRules();
    this._fireTransaction('edit');
    this.onCaret({ ...this.sel });
  }

  undo() {
    const t0 = performance.now();
    const pos = this.editor.undo();
    this._lastApplyMicros = (performance.now() - t0) * 1000;
    if (pos === -1) return;
    this.sel = { anchor: pos, head: pos };
    this.goalColumn = null;
    this._scrollCaretIntoView();
    this._restartBlink();
    this.refresh();
    this._fireTransaction('undo');
    this.onCaret({ ...this.sel });
  }

  redo() {
    const t0 = performance.now();
    const pos = this.editor.redo();
    this._lastApplyMicros = (performance.now() - t0) * 1000;
    if (pos === -1) return;
    this.sel = { anchor: pos, head: pos };
    this.goalColumn = null;
    this._scrollCaretIntoView();
    this._restartBlink();
    this.refresh();
    this._fireTransaction('redo');
    this.onCaret({ ...this.sel });
  }

  // --- marks / plugins --------------------------------------------------------

  use(plugin) {
    this._plugins.push(plugin);
    return this;
  }

  // Standard toggle semantics (spec §10.5): empty selection arms/disarms a sticky
  // bit for the next insertion; non-empty selection sets the bit unless the ENTIRE
  // selection already has it, in which case it clears. Returns true so it can be
  // used directly as a plugin keymap handler (`(view) => view.toggleMark(BIT)`).
  toggleMark(mark) {
    const { anchor, head } = this.sel;
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    if (from === to) {
      const base = this.stickyMarks !== null ? this.stickyMarks : this.editor.marksAt(from);
      this.stickyMarks = base & mark ? base & ~mark : base | mark;
    } else {
      const allOn = this._marksAllOn(from, to, mark);
      this.editor.toggleMark(from, to, mark, !allOn, this.authorId(), Date.now());
      this.refresh();
    }
    this._fireTransaction('mark');
    this.onCaret({ ...this.sel });
    return true;
  }

  // Sets the block kind (paragraph/heading/quote/code/list — see BLOCK_CLASSES
  // above) for every line touched by the current selection (a collapsed caret
  // means just its own line, matching setBlockKind's [from, to) contract on a
  // point range). Capability-detected like the renderer: a no-op on a backend
  // that doesn't have setBlockKind yet, rather than throwing.
  setBlockKind(kind) {
    if (typeof this.editor.setBlockKind !== 'function') return;
    const { anchor, head } = this.sel;
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    this.editor.setBlockKind(from, to, kind, this.authorId(), Date.now());
    this.refresh();
    this._fireTransaction('block');
    this.onCaret({ ...this.sel });
  }

  // Inserts a `rows`x`cols` table at the caret (spec §5's frozen `insertTable`
  // signature). Capability-detected like setBlockKind/toggleMark: a no-op on
  // a backend without it. Caret lands right after the inserted table, same
  // convention as a plain text insert.
  insertTable(rows, cols) {
    if (typeof this.editor.insertTable !== 'function') return;
    const pos = this.sel.head;
    this.editor.insertTable(pos, rows, cols, this.authorId(), Date.now());
    this.refresh();
    this.setCaret(pos);
    this._fireTransaction('block');
    this.onCaret({ ...this.sel });
  }

  // The block kind a toolbar <select> should show as "current" right now: the
  // caret line's kind. Paragraph (0) on a backend without blocks support yet
  // (same capability-detection as setBlockKind/the renderer).
  activeBlockKind() {
    if (typeof this.editor.blockKind !== 'function') return 0;
    return this.editor.blockKind(this.editor.blockAt(this.sel.head));
  }

  // The marks a toolbar should show as "active" right now: the sticky/inherited
  // bitmask at an empty caret, or (for a real selection) the bits set across the
  // WHOLE selection — the same "all on" test toggleMark's clear-vs-set uses.
  activeMarks() {
    const { anchor, head } = this.sel;
    if (anchor === head) return this.stickyMarks !== null ? this.stickyMarks : this.editor.marksAt(head);
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    let mask = 0;
    for (const bit of ALL_MARK_BITS) if (this._marksAllOn(from, to, bit)) mask |= bit;
    return mask;
  }

  // Plugins that mutate the editor directly (bypassing _commitEdit/toggleMark,
  // e.g. an input rule replacing `**b**` with styled `b`) call this afterward so
  // onTransaction listeners still see the change.
  notifyChange(kind = 'edit') {
    this._fireTransaction(kind);
  }

  // Whether every character in [from, to) already has `mark` set — queried via
  // the frozen blocks()/blockAt() API, bounded by the selection's own block
  // span (never a whole-doc scan, matching this file's viewport-scoped query
  // philosophy elsewhere).
  _marksAllOn(from, to, mark) {
    if (from >= to) return false;
    const fromLine = this.editor.blockAt(from);
    const toLine = this.editor.blockAt(to);
    const linesData = this.editor.blocks(fromLine, toLine + 1);
    for (let i = 0; i < linesData.length; i++) {
      const line = linesData[i];
      const lineStart = blockContentStart(this.editor, fromLine + i);
      let off = 0;
      for (const [len, , marks] of line.spans) {
        const spanFrom = lineStart + off;
        const spanTo = spanFrom + len;
        off += len;
        const ovFrom = Math.max(spanFrom, from);
        const ovTo = Math.min(spanTo, to);
        if (ovTo > ovFrom && (marks & mark) === 0) return false;
      }
    }
    return true;
  }

  // After a committed insertion, tests each plugin's inputRules regexes against
  // the current line's text up to caret (spec §10.5); the first rule whose match
  // ends exactly at the caret (i.e. was just completed by this keystroke) wins.
  _runInputRules() {
    const { head } = this.sel;
    const lineIdx = this.editor.blockAt(head);
    const lineStart = blockContentStart(this.editor, lineIdx);
    const col = head - lineStart;
    const textUpToCaret = this._lineTextAt(lineIdx).slice(0, col);
    for (const plugin of this._plugins) {
      if (!plugin.inputRules) continue;
      for (const rule of plugin.inputRules) {
        const match = rule.regex.exec(textUpToCaret);
        if (match && match.index + match[0].length === textUpToCaret.length) {
          const from = lineStart + match.index;
          const to = lineStart + match.index + match[0].length;
          rule.apply(this, match, from, to);
          return;
        }
      }
    }
  }

  _fireTransaction(kind) {
    for (const plugin of this._plugins) plugin.onTransaction?.(this, { kind });
  }

  _afterSelectionChange(keepGoalColumn = false) {
    if (!keepGoalColumn) this.goalColumn = null;
    this.stickyMarks = null; // sticky only applies to an armed empty caret; any nav/selection clears it
    const scrolled = this._scrollCaretIntoView();
    const [first, last] = this._computeVisibleRange();
    if (scrolled) this._renderLines(first, last);
    this._renderCaretAndSelection(first, last);
    this._restartBlink();
    this.onCaret({ ...this.sel });
  }

  // --- public API used by page wiring / collab hub --------------------------------

  // Not in spec §5 (that's the WASM/JS editor contract) — this is EditorView's
  // own surface, so page wiring (e.g. remapping a caret after an out-of-band
  // edit like the "typing monkey") can read it without reaching into `.sel`.
  getSelection() {
    return { ...this.sel };
  }

  // The lines currently rendered (cheap, viewport-bounded) — used e.g. to derive
  // per-author character counts for the legend without a full-document scan,
  // which the frozen §5 API has no cheap way to do on a 10 MB doc.
  getVisibleLines() {
    return this._visibleLineData;
  }

  // [firstLine, lastLine) currently rendered — lets page wiring turn that into a
  // character-position window (via blockContentStart) for viewport-scoped
  // queries like `deletions(from, to)` without re-deriving scroll math itself.
  getVisibleRange() {
    return [this._visibleFirst, this._visibleFirst + this._visibleLineData.length];
  }

  setCaret(pos) {
    pos = clamp(pos, 0, this.editor.len());
    this.sel = { anchor: pos, head: pos };
    this.goalColumn = null;
    this._afterSelectionChange();
  }

  // Called after `editor.collabReceive(batch, own, [anchor, head])` with the
  // returned mapped positions, so the local caret/selection tracks the doc
  // through remote edits instead of landing in stale text.
  applyRemote(mappedPositions) {
    if (Array.isArray(mappedPositions) && mappedPositions.length >= 2) {
      this.sel = { anchor: mappedPositions[0], head: mappedPositions[1] };
    }
    this.refresh(); // re-renders lines (doc changed) and caret/selection together
    this._fireTransaction('remote');
    this.onCaret({ ...this.sel });
  }

  // --- keyboard ---------------------------------------------------------------

  _onKeyDown(e) {
    if (this._composition.active) return;

    // Plugin keymaps run before built-ins, first true wins (spec §10.5). The
    // built-in Mod-b/i/u formatting keymap (registered in the constructor) is
    // itself just the first entry in this same list, not a special case.
    const combo = keyCombo(e);
    for (const plugin of this._plugins) {
      const handler = plugin.keymap?.[combo];
      if (handler && handler(this)) {
        e.preventDefault();
        return;
      }
    }

    const mod = isMac() ? e.metaKey : e.ctrlKey;

    if (mod && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'z') {
        e.preventDefault();
        if (e.shiftKey) this.redo();
        else this.undo();
        return;
      }
      if (k === 'y') {
        e.preventDefault();
        this.redo();
        return;
      }
      if (k === 'a') {
        e.preventDefault();
        this.sel = { anchor: 0, head: this.editor.len() };
        this._afterSelectionChange();
        return;
      }
      // c / x / v are left to the native copy/cut/paste events below.
    }

    switch (e.key) {
      case 'Enter':
        e.preventDefault();
        this._replaceSelectionWith('\n');
        return;
      case 'Backspace': {
        e.preventDefault();
        const { anchor, head } = this.sel;
        if (anchor !== head) this._commitEdit(Math.min(anchor, head), Math.max(anchor, head), '');
        else this._commitEdit(this._prevBoundaryPos(head), head, '');
        return;
      }
      case 'Delete': {
        e.preventDefault();
        const { anchor, head } = this.sel;
        if (anchor !== head) this._commitEdit(Math.min(anchor, head), Math.max(anchor, head), '');
        else this._commitEdit(head, this._nextBoundaryPos(head), '');
        return;
      }
      case 'ArrowLeft': {
        e.preventDefault();
        const { anchor, head } = this.sel;
        if (!e.shiftKey && anchor !== head) {
          const p = Math.min(anchor, head);
          this.sel = { anchor: p, head: p };
        } else {
          const p = this._prevBoundaryPos(head);
          this.sel = { anchor: e.shiftKey ? anchor : p, head: p };
        }
        this._afterSelectionChange();
        return;
      }
      case 'ArrowRight': {
        e.preventDefault();
        const { anchor, head } = this.sel;
        if (!e.shiftKey && anchor !== head) {
          const p = Math.max(anchor, head);
          this.sel = { anchor: p, head: p };
        } else {
          const p = this._nextBoundaryPos(head);
          this.sel = { anchor: e.shiftKey ? anchor : p, head: p };
        }
        this._afterSelectionChange();
        return;
      }
      case 'ArrowUp':
      case 'ArrowDown': {
        e.preventDefault();
        this._moveByLines(e.key === 'ArrowUp' ? -1 : 1, 1, e.shiftKey);
        return;
      }
      case 'PageUp':
      case 'PageDown': {
        e.preventDefault();
        const linesPerPage = Math.max(1, Math.floor(this.scrollEl.clientHeight / this.lineHeight) - 1);
        this._moveByLines(e.key === 'PageUp' ? -1 : 1, linesPerPage, e.shiftKey);
        this.scrollEl.scrollTop += (e.key === 'PageUp' ? -1 : 1) * linesPerPage * this.lineHeight;
        return;
      }
      case 'Home': {
        e.preventDefault();
        const line = this.editor.blockAt(this.sel.head);
        const pos = blockContentStart(this.editor, line);
        this.sel = { anchor: e.shiftKey ? this.sel.anchor : pos, head: pos };
        this._afterSelectionChange();
        return;
      }
      case 'End': {
        e.preventDefault();
        const line = this.editor.blockAt(this.sel.head);
        const pos = blockContentStart(this.editor, line) + this._lineTextAt(line).length;
        this.sel = { anchor: e.shiftKey ? this.sel.anchor : pos, head: pos };
        this._afterSelectionChange();
        return;
      }
      default:
      // printable characters fall through to the `input` event
    }
  }

  _moveByLines(dir, count, extend) {
    const { anchor, head } = this.sel;
    const curLine = this.editor.blockAt(head);
    const curLineStart = blockContentStart(this.editor, curLine);
    const curText = this._lineTextAt(curLine);
    if (this.goalColumn === null) {
      this.goalColumn = this._xFromColumn(curText, head - curLineStart, isRTLText(curText));
    }
    const targetLine = clamp(curLine + dir * count, 0, this.editor.blockCount() - 1);
    const targetText = this._lineTextAt(targetLine);
    const targetCol = this._columnFromX(targetText, this.goalColumn, isRTLText(targetText));
    const targetPos = blockContentStart(this.editor, targetLine) + targetCol;
    this.sel = { anchor: extend ? anchor : targetPos, head: targetPos };
    this._afterSelectionChange(true);
  }

  _replaceSelectionWith(text) {
    const { anchor, head } = this.sel;
    this._commitEdit(Math.min(anchor, head), Math.max(anchor, head), text);
  }

  // --- text input / IME / clipboard -----------------------------------------------

  _onInput() {
    const raw = this.inputEl.value;
    this.inputEl.value = '';
    const text = this._composition.input(raw);
    if (!text) return;
    this._replaceSelectionWith(text);
  }

  _onCompositionEnd(e) {
    this.inputEl.value = '';
    const text = this._composition.end(e.data);
    if (text) this._replaceSelectionWith(text);
  }

  // Rich paste (L5): prefer structured HTML (parsed via the browser-native
  // DOMParser — kept out of clipboard.js so htmlToIR stays node-testable on a
  // fake DOM), falling back to plain text. applyIR capability-degrades to
  // text-only on a backend without setBlockKind/toggleMark, so nothing here
  // needs to branch on backend features.
  _onPaste(e) {
    e.preventDefault();
    const data = e.clipboardData || window.clipboardData;
    if (!data) return;
    let blocks = null;
    const html = data.getData('text/html');
    if (html && typeof DOMParser !== 'undefined') {
      try {
        blocks = htmlToIR(new DOMParser().parseFromString(html, 'text/html').body);
      } catch {
        blocks = null; // malformed HTML → fall through to the plain-text path
      }
    }
    if (!blocks || blocks.length === 0) {
      const text = data.getData('text/plain') || data.getData('text') || '';
      if (!text) return;
      blocks = textToIR(text);
    }
    this._applyPastedIR(blocks);
  }

  // Applies pasted IR at the current selection via clipboard.applyIR (which
  // composes applyEdit + setBlockKind + toggleMark), then runs the same
  // post-mutation housekeeping _commitEdit does — minus the applyEdit (applyIR
  // already did it) and minus input rules (a paste isn't a keystroke). NOT one
  // undo step: see applyIR's note — the block/mark calls land as their own
  // separate history entries after the single applyEdit.
  _applyPastedIR(blocks) {
    const { anchor, head } = this.sel;
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    const t0 = performance.now();
    const pos = applyIR(this.editor, from, to, blocks, this.authorId(), Date.now());
    this._lastApplyMicros = (performance.now() - t0) * 1000;
    this.stickyMarks = null;
    this.sel = { anchor: pos, head: pos };
    this.goalColumn = null;
    this._scrollCaretIntoView();
    this._restartBlink();
    this.refresh();
    this._fireTransaction('paste');
    this.onCaret({ ...this.sel });
  }

  // Serializes the current selection as structured HTML + a plain-text
  // fallback onto the ClipboardEvent. Shared by copy and cut; returns false
  // (and writes nothing) for an empty selection so callers can bail early.
  _writeSelectionClipboard(e) {
    const { anchor, head } = this.sel;
    if (anchor === head) return false;
    const ir = selectionToIR(this.editor, Math.min(anchor, head), Math.max(anchor, head));
    if (e.clipboardData) {
      e.clipboardData.setData('text/html', irToHtml(ir));
      e.clipboardData.setData('text/plain', irToText(ir));
      e.preventDefault();
    } else if (navigator.clipboard?.writeText) {
      // No synchronous dataTransfer (rare non-event path): the async Clipboard
      // API can't carry the structured HTML from here, so write the
      // lossless-enough plain-text form only.
      navigator.clipboard.writeText(irToText(ir)).catch(() => {});
    }
    return true;
  }

  _onCopy(e) {
    this._writeSelectionClipboard(e);
  }

  _onCut(e) {
    if (!this._writeSelectionClipboard(e)) return;
    const { anchor, head } = this.sel;
    this._commitEdit(Math.min(anchor, head), Math.max(anchor, head), '');
  }

  // --- mouse -------------------------------------------------------------------

  _posFromXY(clientX, clientY) {
    const rect = this.scrollEl.getBoundingClientRect();
    const x = clientX - rect.left + this.scrollEl.scrollLeft - this.textPad;
    const y = clientY - rect.top + this.scrollEl.scrollTop;
    const line = clamp(Math.floor(y / this.lineHeight), 0, this.editor.blockCount() - 1);
    // An empty CELL has no real character anywhere inside it for
    // `blockContentStart`'s generic sentinel-skip to land on — on the real
    // (sentinel-based) core it walks straight through the cell's own empty
    // child paragraph and out into the next sibling cell, since nothing
    // there is non-empty either. Detect that case structurally (via
    // `blocks()`, which we already trust) and use the one-sentinel-hop-in
    // position `insert_table` itself creates for a fresh empty cell, instead
    // of searching for content that doesn't exist.
    // Known gap: this "+1" is tuned to the real wasm core's sentinel layout
    // (CELL_OPEN immediately followed by its empty child's PARA_OPEN); the
    // mock backend has no per-character sentinels, so its own line-start IS
    // already the right position and this overshoots by one char for an
    // empty mock cell. Not exercised by the wasm-backed table demo this
    // ships for; documented rather than papered over given the two
    // backends' fundamentally different position models (see
    // mock-editor.js's header for the matching bullet on the mock side).
    const [entry] = this.editor.blocks(line, line + 1);
    if (entry && entry.kind === BLOCK_CELL && entry.text === '') {
      return this._bisectBlockOpen(line) + 1;
    }
    const text = this._lineTextAt(line);
    const col = this._columnFromX(text, x, isRTLText(text));
    return blockContentStart(this.editor, line) + col;
  }

  // The bisection half of `blockContentStart` (see its comment), without the
  // trailing sentinel-skip loop — the leftmost content position whose
  // `blockAt()` first reaches `idx`. Used only by the empty-CELL case above,
  // where the skip loop's usual "walk forward off any leading sentinel"
  // has nothing correct to walk to.
  _bisectBlockOpen(idx) {
    const len = this.editor.len();
    let lo = 0;
    let hi = len;
    if (idx > 0) {
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.editor.blockAt(mid) < idx) lo = mid + 1;
        else hi = mid;
      }
    }
    return lo;
  }

  _onMouseDown(e) {
    if (e.button !== 0 || e.target === this.inputEl) return;
    e.preventDefault();
    this.inputEl.focus({ preventScroll: true });
    const pos = this._posFromXY(e.clientX, e.clientY);
    this._dragging = true;
    this._dragAnchor = pos;
    this.sel = { anchor: pos, head: pos };
    this._afterSelectionChange();
  }

  _onMouseMove(e) {
    if (!this._dragging) return;
    const pos = this._posFromXY(e.clientX, e.clientY);
    this.sel = { anchor: this._dragAnchor, head: pos };
    this._afterSelectionChange();
  }

  _onDblClick(e) {
    const pos = this._posFromXY(e.clientX, e.clientY);
    const line = this.editor.blockAt(pos);
    const lineStart = blockContentStart(this.editor, line);
    const text = this._lineTextAt(line);
    const col = clamp(pos - lineStart, 0, text.length);
    let start = col;
    let end = col;
    if (isWordChar(text[col]) || isWordChar(text[col - 1])) {
      while (start > 0 && isWordChar(text[start - 1])) start--;
      while (end < text.length && isWordChar(text[end])) end++;
    } else {
      while (start > 0 && !isWordChar(text[start - 1]) && text[start - 1] !== ' ') start--;
      while (end < text.length && !isWordChar(text[end]) && text[end] !== ' ') end++;
    }
    this.sel = { anchor: lineStart + start, head: lineStart + end };
    this._afterSelectionChange();
  }
}
