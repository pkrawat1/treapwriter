// EditorView: virtualized rendering + input, owning caret/selection entirely in
// JS (spec §7 — contenteditable can't do 10 MB docs or authorship spans cheaply).
//
// Rendering: a scroll container holds a full-height "sizer" (so the native
// scrollbar reflects the whole document) plus absolutely-positioned line divs for
// just the visible range (+overscan). Every mutation re-queries only
// `editor.lines(first, last)` for the current window — never the whole document —
// so cost stays O(viewport) regardless of doc size (spec §9).
//
// Input: a 1px offscreen <textarea> keeps OS focus/IME/clipboard plumbing working;
// printable text arrives via its `input` event (drained into applyEdit), while
// navigation/deletion/undo are intercepted at `keydown` so we fully own caret math.
import { authorColor, colorWithAlpha } from './colors.js';
import { prevBoundary, nextBoundary, snapOffSurrogate } from './utf16.js';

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
    this._composing = false;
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
      this._composing = true;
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
    const lineCount = this.editor.lineCount();
    const first = Math.max(0, Math.floor(scrollTop / this.lineHeight) - this.overscan);
    const last = Math.min(lineCount, Math.ceil((scrollTop + viewportHeight) / this.lineHeight) + this.overscan);
    return [first, Math.max(first, last)];
  }

  refresh() {
    const lineCount = this.editor.lineCount();
    this.sizerEl.style.height = `${lineCount * this.lineHeight}px`;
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
        lineCount,
        lastApplyMicros: this._lastApplyMicros,
        lastRenderMs: this._lastRenderMs,
      },
      this,
    );
  }

  _renderLines(first, last) {
    const t0 = performance.now();
    const data = this.editor.lines(first, last);
    const frag = document.createDocumentFragment();
    for (let i = 0; i < data.length; i++) {
      const lineIdx = first + i;
      const div = document.createElement('div');
      div.className = 'wg-editor-line';
      div.style.top = `${lineIdx * this.lineHeight}px`;
      div.style.height = `${this.lineHeight}px`;
      this._renderLineContent(div, data[i]);
      frag.appendChild(div);
    }
    this.linesEl.textContent = '';
    this.linesEl.appendChild(frag);
    this._lastRenderMs = performance.now() - t0;
    this._visibleFirst = first;
    this._visibleLineData = data;
  }

  _renderLineContent(div, line) {
    let offset = 0;
    for (const [len, author] of line.spans) {
      const span = document.createElement('span');
      span.textContent = line.text.slice(offset, offset + len);
      const color = authorColor(author);
      if (color) span.style.background = colorWithAlpha(color, 0.26);
      div.appendChild(span);
      offset += len;
    }
    if (line.spans.length === 0) {
      div.appendChild(document.createTextNode(line.text));
    }
  }

  _renderCaretAndSelection(first, last) {
    const { anchor, head } = this.sel;
    const selFrom = Math.min(anchor, head);
    const selTo = Math.max(anchor, head);

    this.selectionEl.textContent = '';
    if (selFrom !== selTo) {
      const fromLine = this.editor.lineOfPos(selFrom);
      const toLine = this.editor.lineOfPos(selTo);
      const rFrom = Math.max(first, fromLine);
      const rTo = Math.min(last - 1, toLine);
      const frag = document.createDocumentFragment();
      for (let l = rFrom; l <= rTo; l++) {
        const lineData = this._lineDataFor(l);
        if (!lineData) continue;
        const lineStart = this.editor.posOfLine(l);
        const startCol = l === fromLine ? selFrom - lineStart : 0;
        const endCol = l === toLine ? selTo - lineStart : lineData.text.length;
        const x0 = this._measureWidth(lineData.text.slice(0, startCol));
        const x1 = this._measureWidth(lineData.text.slice(0, endCol));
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

    const headLine = this.editor.lineOfPos(head);
    if (headLine >= first && headLine < last) {
      const lineData = this._lineDataFor(headLine);
      const lineStart = this.editor.posOfLine(headLine);
      const col = head - lineStart;
      const x = this._measureWidth((lineData?.text ?? '').slice(0, col));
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
    const d = this.editor.lines(lineIdx, lineIdx + 1);
    return d.length ? d[0].text : '';
  }

  _measureWidth(text) {
    return this._measureCtx.measureText(expandTabsForMeasure(text)).width;
  }

  _columnFromX(text, x) {
    if (x <= 0) return 0;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const w = this._measureWidth(text.slice(0, mid));
      if (w <= x) lo = mid;
      else hi = mid - 1;
    }
    return snapOffSurrogate(text, lo);
  }

  _scrollCaretIntoView() {
    const line = this.editor.lineOfPos(this.sel.head);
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
    const lineIdx = this.editor.lineOfPos(pos);
    const lineStart = this.editor.posOfLine(lineIdx);
    if (pos > lineStart) {
      return lineStart + prevBoundary(this._lineTextAt(lineIdx), pos - lineStart);
    }
    return lineIdx > 0 ? lineStart - 1 : 0; // cross the '\n' into the previous line
  }

  _nextBoundaryPos(pos) {
    const lineIdx = this.editor.lineOfPos(pos);
    const lineText = this._lineTextAt(lineIdx);
    const lineStart = this.editor.posOfLine(lineIdx);
    const col = pos - lineStart;
    if (col < lineText.length) {
      return lineStart + nextBoundary(lineText, col);
    }
    return Math.min(this.editor.len(), lineStart + lineText.length + 1); // cross into next line
  }

  // --- committing mutations ------------------------------------------------------

  _commitEdit(from, to, text) {
    const t0 = performance.now();
    this.editor.applyEdit(from, to, text, this.authorId(), Date.now());
    this._lastApplyMicros = (performance.now() - t0) * 1000;
    const pos = from + text.length;
    this.sel = { anchor: pos, head: pos };
    this.goalColumn = null;
    this._scrollCaretIntoView();
    this._restartBlink();
    this.refresh();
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
    this.onCaret({ ...this.sel });
  }

  _afterSelectionChange(keepGoalColumn = false) {
    if (!keepGoalColumn) this.goalColumn = null;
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
  // character-position window (via editor.posOfLine) for viewport-scoped queries
  // like `deletions(from, to)` without re-deriving scroll math itself.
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
    this.onCaret({ ...this.sel });
  }

  // --- keyboard ---------------------------------------------------------------

  _onKeyDown(e) {
    if (this._composing) return;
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
        const line = this.editor.lineOfPos(this.sel.head);
        const pos = this.editor.posOfLine(line);
        this.sel = { anchor: e.shiftKey ? this.sel.anchor : pos, head: pos };
        this._afterSelectionChange();
        return;
      }
      case 'End': {
        e.preventDefault();
        const line = this.editor.lineOfPos(this.sel.head);
        const pos = this.editor.posOfLine(line) + this._lineTextAt(line).length;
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
    const curLine = this.editor.lineOfPos(head);
    const curLineStart = this.editor.posOfLine(curLine);
    if (this.goalColumn === null) {
      this.goalColumn = this._measureWidth(this._lineTextAt(curLine).slice(0, head - curLineStart));
    }
    const targetLine = clamp(curLine + dir * count, 0, this.editor.lineCount() - 1);
    const targetText = this._lineTextAt(targetLine);
    const targetCol = this._columnFromX(targetText, this.goalColumn);
    const targetPos = this.editor.posOfLine(targetLine) + targetCol;
    this.sel = { anchor: extend ? anchor : targetPos, head: targetPos };
    this._afterSelectionChange(true);
  }

  _replaceSelectionWith(text) {
    const { anchor, head } = this.sel;
    this._commitEdit(Math.min(anchor, head), Math.max(anchor, head), text);
  }

  // --- text input / IME / clipboard -----------------------------------------------

  _onInput() {
    if (this._composing) return;
    const text = this.inputEl.value;
    this.inputEl.value = '';
    if (!text) return;
    this._replaceSelectionWith(text);
  }

  _onCompositionEnd(e) {
    this._composing = false;
    this.inputEl.value = '';
    if (e.data) this._replaceSelectionWith(e.data);
  }

  _onPaste(e) {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData)?.getData('text') ?? '';
    if (text) this._replaceSelectionWith(text);
  }

  _onCopy(e) {
    const { anchor, head } = this.sel;
    if (anchor === head) return;
    const text = this.editor.text(Math.min(anchor, head), Math.max(anchor, head));
    if (e.clipboardData) {
      e.clipboardData.setData('text/plain', text);
      e.preventDefault();
    } else if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
  }

  _onCut(e) {
    const { anchor, head } = this.sel;
    if (anchor === head) return;
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    const text = this.editor.text(from, to);
    if (e.clipboardData) {
      e.clipboardData.setData('text/plain', text);
      e.preventDefault();
    } else if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    this._commitEdit(from, to, '');
  }

  // --- mouse -------------------------------------------------------------------

  _posFromXY(clientX, clientY) {
    const rect = this.scrollEl.getBoundingClientRect();
    const x = clientX - rect.left + this.scrollEl.scrollLeft - this.textPad;
    const y = clientY - rect.top + this.scrollEl.scrollTop;
    const line = clamp(Math.floor(y / this.lineHeight), 0, this.editor.lineCount() - 1);
    const text = this._lineTextAt(line);
    const col = this._columnFromX(text, x);
    return this.editor.posOfLine(line) + col;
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
    const line = this.editor.lineOfPos(pos);
    const lineStart = this.editor.posOfLine(line);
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
