// EditorView: virtualized rendering + input, owning caret/selection entirely in
// JS (spec §7 — contenteditable can't do 10 MB docs or authorship spans cheaply).
//
// Rendering: a single <canvas> paints just the visible range (+overscan) each
// frame from HeightMap geometry, laid out per-block via canvas/layout.js and
// cached by (docRev, wrapWidth) — cost stays O(viewport) regardless of doc size
// (spec §9). A transparent scroll <div> sits on top for native scrollbar/wheel
// handling; a visually-hidden a11y mirror (canvas/a11y.js) gives assistive tech
// real DOM structure for the same window (spec §6).
//
// Input: a 1px offscreen <textarea> keeps OS focus/IME/clipboard plumbing working;
// printable text arrives via its `input` event (drained into applyEdit), while
// navigation/deletion/undo are intercepted at `keydown` so we fully own caret math.
import { authorColor, colorWithAlpha } from './colors.js';
import { prevBoundary, nextBoundary } from './utf16.js';
import { selectionToIR, irToHtml, irToText, htmlToIR, textToIR, applyIR } from './clipboard.js';
import { withUndoGroup } from './undo-group.js';
import { isRTLText, xFromColumn, columnFromX } from './bidi.js';
import { CompositionTracker } from './composition.js';
import { TextMeasurer, expandTabsForMeasure } from './canvas/measure.js';
import { HeightMap } from './canvas/heightmap.js';
import { resolveClaims } from './canvas/claims.js';
import {
  DEFAULT_THEME,
  layoutBlock,
  fontFor,
  styledSegments,
  isCellDuplicate,
  orderedStart,
  decoTextColor,
  MARK_BOLD,
  MARK_ITALIC,
  MARK_UNDERLINE,
  MARK_CODE,
  ORDERED,
  PARAGRAPH,
  TABLE,
  ROW,
  CELL,
} from './canvas/layout.js';
import { mirrorMarkup } from './canvas/a11y.js';
import { blockContentStart, bisectBlockOpen } from './block-pos.js';
import { planWidgetSync } from './canvas/widget-lifecycle.js';

const OVERSCAN = 8;
// Keystrokes closer together than this undo as one press. Long enough to
// span a typed word, short enough that a pause starts a new entry.
const UNDO_COALESCE_MS = 500;

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

export function isMac() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? navigator.userAgent ?? '');
}

const isWordChar = (ch) => ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);

// TABLE/ROW are structural grouping markers synthesized by blocks() — they
// carry no text of their own (see canvas/layout.js's TABLE/ROW doc comment),
// so `blockContentStart` cannot resolve a real position for them (it would
// round-trip to the wrong entry via `blockAt`). Caret math must treat them as
// transparent, never a stop, same as the pre-canvas DOM renderer's rendering
// of them as non-editable marker rows.
const isWrapperEntry = (entry) => entry.kind === TABLE || entry.kind === ROW;

// Re-exported so existing importers of view.js keep working.
export { blockContentStart, bisectBlockOpen };

// Pure: the sentinel-inclusive char range [from, to) that removes a claimed
// island AND its block separators, merging cleanly per the mock/real core's
// shared opening-token model (a line's kind rides its OPENING newline char —
// see mock-editor.js's spliceKinds doc comment).
//
// from = firstIdx === 0 ? 0 : bisectBlockOpen(editor, firstIdx) - 1
// to   = afterIdx >= editor.blockCount() ? editor.len() : bisectBlockOpen(editor, afterIdx) - 1
//   where afterIdx = firstIdx + span (entriesSlice.length stands in for
//   span, so this never needs claim.span directly)
//
// `bisectBlockOpen(editor, k) - 1` is "the separator character immediately
// before entry k's content begins" — for `from` that's the separator
// BEFORE the island (folding it into the deletion); for `to` it's the
// separator AFTER the island (left in place, stopping there rather than
// past it, so whatever follows keeps ITS OWN opening token — and therefore
// its own kind — instead of inheriting the island's; see islandCharRange's
// doc comment on the doc-start exception, where `from` has no such
// separator to fold in and the caller must repair the surviving kind
// itself). Using the RAW bisection (no skip-forward) is what makes this
// correct even when the island's own last entry (or a wrapper/duplicate at
// its tail) is empty — unlike `blockContentStart`, this never slides past
// an empty entry into a neighbor's content, so no separate "walk back past
// wrapper/duplicate entries to find a non-empty one" step is needed at all:
// `afterIdx` is a plain index one past the claim's span, empty or not.
export function computeIslandCharRange(editor, claim, entriesSlice) {
  const { firstIdx } = claim;
  const afterIdx = firstIdx + entriesSlice.length;
  // Clamped: `bisectBlockOpen(idx) - 1` can go negative for a malformed
  // claim whose firstIdx is where blockAt(0) is already > 0 (a doc-start
  // table's subtree — see _claimForward/_claimBackward's doc comments) —
  // and this range flows straight into _deleteRange/selection, so it must
  // never come out negative or inverted (to < from).
  const from = Math.max(0, firstIdx === 0 ? 0 : bisectBlockOpen(editor, firstIdx) - 1);
  const to = Math.max(from, afterIdx >= editor.blockCount() ? editor.len() : bisectBlockOpen(editor, afterIdx) - 1);
  return { from, to };
}

// Marks(u8) bitflags — frozen contract, spec §10.5. Imported (not duplicated)
// from canvas/layout.js, which is itself backend-agnostic (real WASM swaps in
// at integration with zero code changes here).
const ALL_MARK_BITS = [MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE];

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
    // Feature-detected so a backend without coalescing keeps one undo entry
    // per edit instead of throwing.
    if (typeof editor.setUndoCoalesceMs === 'function') editor.setUndoCoalesceMs(UNDO_COALESCE_MS);
    this.authorId = authorId || (() => 1);
    this.onChange = onChange || (() => {});
    this.onCaret = onCaret || (() => {});
    this.overscan = OVERSCAN;
    this.sel = { anchor: 0, head: 0 };
    this.goalColumn = null;
    this.stickyMarks = null; // null = inherit from doc; else an explicit bitmask armed for the next insertion
    this._plugins = [];
    // Hoisted here and maintained by `use()` rather than rescanned every
    // paint (see `_paint`'s fast path) — must exist before the very first
    // `use()` call on the next line.
    this._hasWidgetPlugins = false;
    this.use(formattingKeymapPlugin);
    this._composition = new CompositionTracker();
    this._dragging = false;
    this._visibleFirst = 0;
    this._visibleLineData = [];
    this._lastApplyMicros = 0;
    this._lastRenderMs = 0;
    // Widget islands (DOM plugins positioned over the canvas — see the
    // "--- widget islands ---" section below): mounted instances keyed by
    // claim key, the last paint's resolved claims (null = no widget plugin
    // registered, the fast path — see `_paint`), and whether DOM focus
    // currently sits inside `widgetLayer` (suppresses the canvas caret and
    // keeps the hidden input from reclaiming focus while true).
    this._widgets = new Map();
    this._claims = null;
    this._widgetFocused = false;

    this._buildDom();
    this._syncTheme();
    this._docRev = 0;
    // Bumped on every path that changes text/marks, even ones that deliberately
    // leave `_docRev` alone (same-block-count keystroke edits — see
    // `_commitEdit`'s targeted-invalidation comment). The a11y key needs this:
    // `_docRev` + `editor.len()` alone miss a same-length replacement (select
    // "cat", type "dog") since neither block count nor doc length changes.
    this._editSeq = 0;
    this._layoutCache = new Map();
    this._wrapWidth = 0;
    this._caretDim = false;
    this._a11yKey = '';
    this.heightMap = new HeightMap(this.editor.blockCount(), this._theme.lineHeight);
    // Canvas can't resolve plugin CSS classes, so decoration classes (from
    // plugin.decorate()) map to {fill?, color?} style objects through this
    // registry instead (see registerDecorationStyle for the normalization).
    // The search-highlight plugin's class is pre-registered here.
    this._decorationFills = { 'tpw-search-match': { fill: 'rgba(255, 214, 51, 0.38)' } };

    this._bindEvents();
    this._onResize();
    this._startBlink();

    // Font swaps (webfont load) invalidate every cached measurement + layout.
    this._onFontsLoaded = () => {
      this.measurer.flush();
      this._invalidateAll();
      this.refresh();
    };
    document.fonts?.addEventListener?.('loadingdone', this._onFontsLoaded);
  }

  // --- DOM setup -------------------------------------------------------------

  _buildDom() {
    this.container.classList.add('tpw-editor-root');
    this.container.innerHTML = '';

    // Paint surface behind, transparent scroller in front: native scrollbar +
    // wheel handling stay the browser's, the canvas just repaints per frame
    // from heightMap geometry (spec §3, viewport-canvas topology).
    this.canvasEl = document.createElement('canvas');
    this.canvasEl.className = 'tpw-editor-canvas';

    this.scrollEl = document.createElement('div');
    this.scrollEl.className = 'tpw-editor-scroll';

    this.sizerEl = document.createElement('div');
    this.sizerEl.className = 'tpw-editor-sizer';

    // DOM layer for widget islands (tables/math/images — plugin `widgets`
    // capability): a plain sibling of the a11y mirror inside the scroller,
    // so islands scroll natively with content. Empty space in the layer is
    // click-through to the canvas beneath it (see style.css); only a
    // mounted island's own root element captures pointer events.
    this.widgetLayer = document.createElement('div');
    this.widgetLayer.className = 'tpw-editor-widgets';

    // Off-screen semantic mirror of the visible window (spec §6) — real
    // elements for AT, visually clipped to 1px.
    this.a11yEl = document.createElement('div');
    this.a11yEl.className = 'tpw-editor-a11y';

    this.inputEl = document.createElement('textarea');
    this.inputEl.className = 'tpw-editor-hidden-input';
    this.inputEl.setAttribute('autocomplete', 'off');
    this.inputEl.setAttribute('autocapitalize', 'off');
    this.inputEl.setAttribute('autocorrect', 'off');
    this.inputEl.setAttribute('spellcheck', 'false');
    this.inputEl.setAttribute('wrap', 'off');
    this.inputEl.setAttribute('aria-label', 'editor input');

    this.scrollEl.append(this.sizerEl, this.widgetLayer, this.a11yEl, this.inputEl);
    this.container.append(this.canvasEl, this.scrollEl);

    this._ctx = this.canvasEl.getContext('2d');
    this._measureCanvas = document.createElement('canvas');
    this._measureCtx = this._measureCanvas.getContext('2d');
    this._measureFontSet = '';
    this.measurer = new TextMeasurer((text, font) => {
      if (font !== this._measureFontSet) {
        this._measureCtx.font = font;
        this._measureFontSet = font;
      }
      return this._measureCtx.measureText(text).width;
    });

    this._resizeObserver = new ResizeObserver(() => {
      if (this._resizeRaf) return;
      this._resizeRaf = requestAnimationFrame(() => {
        this._resizeRaf = null;
        this._onResize();
      });
    });
    this._resizeObserver.observe(this.container);
  }

  // Theme = metrics + colors the canvas needs, sourced from the same CSS custom
  // properties the DOM renderer used so both demo pages keep their look.
  _syncTheme() {
    const cs = getComputedStyle(this.container);
    const cssVar = (name, fallback) => (cs.getPropertyValue(name) || '').trim() || fallback;
    this._theme = {
      ...DEFAULT_THEME,
      textPad: parseFloat(cssVar('--tpw-text-pad', '10')) || 10,
      textColor: cssVar('--text', DEFAULT_THEME.textColor),
      dimColor: cssVar('--text-dim', DEFAULT_THEME.dimColor),
      accent: cssVar('--accent', DEFAULT_THEME.accent),
      accentDim: cssVar('--accent-dim', DEFAULT_THEME.accentDim),
    };
    this.lineHeight = this._theme.lineHeight; // kept: callers/tests read view.lineHeight
    this.textPad = this._theme.textPad;
  }

  _onResize() {
    const dpr = window.devicePixelRatio || 1;
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.canvasEl.width = Math.max(1, Math.round(w * dpr));
    this.canvasEl.height = Math.max(1, Math.round(h * dpr));
    this.canvasEl.style.width = `${w}px`;
    this.canvasEl.style.height = `${h}px`;
    this._ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const wrapWidth = Math.max(40, w - 2 * this._theme.textPad);
    if (wrapWidth !== this._wrapWidth) {
      this._wrapWidth = wrapWidth; // width change invalidates every layout (cache keys include wrapWidth)
    }
    this.refresh();
  }

  // --- event wiring ------------------------------------------------------------

  _bindEvents() {
    this.scrollEl.addEventListener('scroll', () => this._schedulePaint());

    this.inputEl.addEventListener('keydown', (e) => this._onKeyDown(e));
    this.inputEl.addEventListener('input', () => this._onInput());
    this.inputEl.addEventListener('compositionstart', () => {
      this._composition.start();
    });
    this.inputEl.addEventListener('compositionend', (e) => this._onCompositionEnd(e));
    this.inputEl.addEventListener('paste', (e) => this._onPaste(e));
    this.inputEl.addEventListener('copy', (e) => this._onCopy(e));
    this.inputEl.addEventListener('cut', (e) => this._onCut(e));
    this.inputEl.addEventListener('focus', () => {
      this.container.classList.add('focused');
      this._schedulePaint();
    });
    this.inputEl.addEventListener('blur', () => {
      this.container.classList.remove('focused');
      this._schedulePaint();
    });

    // Tracks whether DOM focus currently sits inside an island (`focusin`/
    // `focusout` bubble, unlike `focus`/`blur`, so one listener on the layer
    // catches focus moving to/from any descendant) — read by `_paint`'s
    // caret condition and by `_syncWidgets` to find which mounted record is
    // eligible for a rebind.
    this.widgetLayer.addEventListener('focusin', () => {
      this._widgetFocused = true;
      this._schedulePaint();
    });
    this.widgetLayer.addEventListener('focusout', () => {
      this._widgetFocused = false;
      this._schedulePaint();
    });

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
      this._caretDim = !this._caretDim;
      this._schedulePaint();
    }, 530);
  }

  _restartBlink() {
    this._caretDim = false;
    clearInterval(this._blinkInterval);
    this._startBlink();
  }

  destroy() {
    this._resizeObserver?.disconnect();
    clearInterval(this._blinkInterval);
    cancelAnimationFrame(this._paintRaf);
    cancelAnimationFrame(this._resizeRaf);
    window.removeEventListener('mousemove', this._onMouseMoveBound);
    window.removeEventListener('mouseup', this._onMouseUpBound);
    document.fonts?.removeEventListener?.('loadingdone', this._onFontsLoaded);
    for (const w of this._widgets.values()) {
      w._resizeObserver.disconnect();
      w.inst.destroy();
    }
    this._widgets.clear();
    this._widgetFocused = false;
    this._claims = null;
    this.container.textContent = '';
  }

  focus() {
    this.inputEl.focus({ preventScroll: true });
  }

  // Canvas can't resolve plugin CSS classes for decorate() results (spec
  // §10.5) — this registers the style a decoration `cls` paints as. `style`
  // is either a bare fill color (back-compat with search-highlight's original
  // string form) or a {fill?, color?} object; normalized to the object shape
  // here so the paint loop and decoTextColor have one shape to read.
  registerDecorationStyle(cls, style) {
    this._decorationFills[cls] = typeof style === 'string' ? { fill: style } : style;
  }

  // --- rendering ---------------------------------------------------------------

  _computeVisibleRange() {
    const top = this.scrollEl.scrollTop;
    const bottom = top + (this.scrollEl.clientHeight || 1);
    const count = this.editor.blockCount();
    if (count === 0) return [0, 0];
    const first = Math.max(0, this.heightMap.blockAtY(top) - this.overscan);
    const last = Math.min(count, this.heightMap.blockAtY(bottom) + 1 + this.overscan);
    return [first, Math.max(first, last)];
  }

  // Layout for one entry, cached by (docRev, wrapWidth). First layout of a
  // block corrects its HeightMap estimate; corrections fully above the viewport
  // shift scrollTop by the same delta so content doesn't visibly jump
  // (spec §2 scroll anchoring).
  _ensureLayout(entryIdx, entry) {
    const cached = this._layoutCache.get(entryIdx);
    if (cached && cached.rev === this._docRev && cached.wrapWidth === this._wrapWidth) {
      return cached.layout;
    }
    const e = entry ?? this.editor.blocks(entryIdx, entryIdx + 1)[0];
    const layout = layoutBlock(e, this._wrapWidth, this.measurer, this._theme);
    if (this._layoutCache.size > 4096) {
      let n = this._layoutCache.size >> 1;
      for (const k of this._layoutCache.keys()) {
        this._layoutCache.delete(k);
        if (--n <= 0) break;
      }
    }
    this._layoutCache.set(entryIdx, { rev: this._docRev, wrapWidth: this._wrapWidth, layout });
    // A claimed entry's height belongs to the island (DOM/estimate — see
    // `_paint`'s measure pass), never to this plain-text layout. This method
    // is reachable for a claimed entryIdx from more than just `_paint`
    // (caret math: `_locate`, `_posFromXY`, `_moveByLines` all call this
    // before checking whether the entry is claimed) — guarding at this
    // single source, not just in `_paint`, is what makes every call site
    // safe. `_claims` is null without widget plugins, so the fast path is
    // unaffected.
    // Reads raw `_claims` here, not the freshness-checked `_claimCovered` —
    // deliberate: degrading a stale claim to "no claims" here would
    // reintroduce the claimed-height clobber this guard exists to prevent,
    // whereas a stale false-positive merely skips one write the next paint
    // corrects.
    if (!this._claims?.covered.has(entryIdx)) {
      this._setMeasuredAnchored(entryIdx, layout.height);
    }
    return layout;
  }

  // Writes a measured height into the HeightMap with scroll anchoring: a
  // correction fully above the viewport shifts scrollTop by the same delta
  // so content already scrolled past doesn't visibly jump (spec §2). Shared
  // by `_ensureLayout` (text layout) and the widget-island height paths in
  // `_paint`/`setWidgetHeight` — one anchoring implementation, not one per
  // height source.
  _setMeasuredAnchored(idx, h) {
    const oldH = this.heightMap.heightOf(idx);
    if (oldH !== h) {
      const yBottom = this.heightMap.yOfBlock(idx) + oldH;
      this.heightMap.setMeasured(idx, h);
      if (yBottom <= this.scrollEl.scrollTop) {
        this.scrollEl.scrollTop += h - oldH;
      }
    } else if (!this.heightMap.isMeasured(idx)) {
      this.heightMap.setMeasured(idx, h);
    }
  }

  // Coarse invalidation: anything that changed structure or styling beyond a
  // same-block-count text edit. Cache rebuilds lazily for the ~viewport blocks
  // only, so this stays O(viewport) work, never O(document).
  _invalidateAll() {
    this._docRev++;
    this._layoutCache.clear();
    const count = this.editor.blockCount();
    if (count !== this.heightMap.count) {
      this.heightMap = new HeightMap(count, this._theme.lineHeight);
    }
  }

  // Structural edit with a known extent: only blocks [first, last] of the old
  // document changed, so every other measured height survives and the ones
  // after the edit shift by the count delta. A full reset would drop all
  // measurements and move the caret line's y by the estimate error of every
  // block above it. The range is widened by one block per side because the
  // wasm backend attributes a position on a block boundary to the following
  // block's sentinel, unlike the mock.
  _invalidateEditedBlocks(first, last, oldCount, newCount) {
    const lo = Math.max(0, Math.min(first, last) - 1);
    const hi = Math.min(oldCount - 1, Math.max(first, last) + 1);
    if (
      oldCount === 0 ||
      this.heightMap.count !== oldCount ||
      !this.heightMap.replaceRange(lo, hi, newCount)
    ) {
      this._invalidateAll();
      return;
    }
    this._docRev++;
    this._layoutCache.clear();
  }

  refresh() {
    const blockCount = this.editor.blockCount();
    if (blockCount !== this.heightMap.count) this._invalidateAll();
    this._paint();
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

  _schedulePaint() {
    if (this._paintRaf) return;
    this._paintRaf = requestAnimationFrame(() => {
      this._paintRaf = null;
      this._paint();
    });
  }

  _measureRow(text, font) {
    return this.measurer.width(expandTabsForMeasure(text), font);
  }

  _paint() {
    const t0 = performance.now();
    const ctx = this._ctx;
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    ctx.clearRect(0, 0, w, h);

    const [first, last] = this._computeVisibleRange();
    const data = this.editor.blocks(first, last);

    // Fast path: zero new work per paint when no registered plugin declares
    // `widgets` — resolveClaims is skipped entirely and every entry below
    // takes the exact pre-widget-islands code path (`_claims` stays null).
    this._claims = this._hasWidgetPlugins
      ? resolveClaims({
          editor: this.editor,
          first,
          last,
          plugins: this._plugins,
          docRev: this._docRev,
          matchCtx: this,
        })
      : null;
    // Stamped so `_claimCovered`/`_claimStartAt` (called from outside this
    // paint, e.g. Task 3's caret math) can detect a docRev bump that's
    // happened since this was resolved and answer "no information" instead
    // of a stale (and possibly index-shifted) claim.
    if (this._claims) this._claims.docRev = this._docRev;

    // Measure pass first: it can correct heights (and scrollTop, via
    // anchoring), so all y math below reads a settled heightMap.
    //
    // Claimed entries are written from the FULL resolver window
    // (`_claims.starts`/`.covered`), not just the visible `data`
    // ([first,last)) range: the resolver's backward/forward structure-
    // completeness extension means a claim can cover entries outside what's
    // currently visible (scrolled into the middle of, or just above, a tall
    // table) — those entries' heightMap slots still need the island's
    // 0/real-height split, or they keep stale `lineHeight` estimates
    // (phantom gaps, un-anchored jumps once they scroll into view).
    if (this._claims) {
      for (const entryIdx of this._claims.covered) {
        const claim = this._claims.starts.get(entryIdx);
        if (claim) {
          const mounted = this._widgets.get(claim.key);
          const estimatedH = mounted ? mounted.inst.el.offsetHeight : claim.span * this._theme.lineHeight;
          this._setMeasuredAnchored(entryIdx, estimatedH);
        } else {
          this._setMeasuredAnchored(entryIdx, 0);
        }
      }
    }
    // Plain text layout for the visible range, skipping anything already
    // handled above — islands paint themselves as real DOM in
    // `_syncWidgets`, never via `layoutBlock`/the canvas.
    for (let i = 0; i < data.length; i++) {
      const entryIdx = first + i;
      if (this._claims && this._claims.covered.has(entryIdx)) continue;
      this._ensureLayout(entryIdx, data[i]);
    }

    const scrollTop = this.scrollEl.scrollTop;
    const { anchor, head } = this.sel;
    const selFrom = Math.min(anchor, head);
    const selTo = Math.max(anchor, head);
    const pad = this._theme.textPad;

    let orderedN = data.length && data[0].kind === ORDERED ? orderedStart(this.editor, first) : 1;
    let prevEntry = null;
    let y = this.heightMap.yOfBlock(first) - scrollTop;

    for (let i = 0; i < data.length; i++) {
      const entryIdx = first + i;
      const entry = data[i];
      // A claimed entry's height was already written into the heightMap by
      // the measure pass above (island DOM or estimate) — skip `_ensureLayout`
      // entirely for it so that pass's anchored write isn't immediately
      // clobbered by a plain-text `layoutBlock` height computed here.
      const claimed = this._claims !== null && this._claims.covered.has(entryIdx);
      const layout = claimed ? null : this._ensureLayout(entryIdx, entry);
      const skip = !claimed && isCellDuplicate(prevEntry, entry);
      prevEntry = entry;
      const entryTop = y;
      y += claimed ? this.heightMap.heightOf(entryIdx) : layout.height;
      if (entry.kind !== ORDERED) orderedN = 1;
      if (claimed || skip || entryTop > h || y < 0) {
        if (entry.kind === ORDERED) orderedN++;
        continue;
      }
      const { style } = layout;

      // --- block chrome (parity with the DOM renderer's .tpw-blk-* CSS) ---
      if (entry.kind === TABLE || entry.kind === ROW) {
        ctx.globalAlpha = entry.kind === TABLE ? 0.6 : 0.4;
        ctx.fillStyle = entry.kind === TABLE ? this._theme.accent : this._theme.accentDim;
        ctx.fillRect(0, entryTop, w, entry.kind === TABLE ? 2 : 1);
        ctx.globalAlpha = 1;
        continue;
      }
      if (style.codeBg) {
        ctx.fillStyle = this._theme.codeBg;
        ctx.fillRect(0, entryTop, w, layout.height);
      }
      if (style.quoteBar) {
        ctx.fillStyle = this._theme.accentDim;
        ctx.fillRect(0, entryTop, 3, layout.height);
      }
      if (style.cellBorder) {
        ctx.strokeStyle = this._theme.accentDim;
        ctx.lineWidth = 1;
        ctx.strokeRect(0.5, entryTop + 0.5, w - 1, layout.height - 1);
      }
      // --- list marker ---
      if (style.marker) {
        const label = style.marker === 'ordered' ? `${orderedN}.` : style.marker;
        if (entry.kind === ORDERED) orderedN++;
        ctx.fillStyle = this._theme.dimColor;
        ctx.font = fontFor(style, 0, this._theme);
        ctx.textBaseline = 'middle';
        ctx.fillText(label, pad, entryTop + style.lineHeight / 2);
      }

      // --- selection rects (behind glyphs) ---
      if (selFrom !== selTo) {
        const lineStart = blockContentStart(this.editor, entryIdx);
        const lineEnd = lineStart + entry.text.length;
        if (selFrom <= lineEnd && selTo >= lineStart) {
          const rtl = isRTLText(entry.text);
          const font = fontFor(style, 0, this._theme);
          const fromCol = Math.max(0, selFrom - lineStart);
          const toCol = Math.min(entry.text.length, selTo - lineStart);
          ctx.fillStyle = this._theme.selection;
          for (let r = 0; r < layout.rows.length; r++) {
            const row = layout.rows[r];
            const a = Math.max(fromCol, row.from);
            const b = Math.min(toCol, row.to);
            if (b < a) continue;
            const rowText = entry.text.slice(row.from, row.to);
            const mfn = (t) => this._measureRow(t, font);
            const x1 = xFromColumn(rowText, a - row.from, mfn, rtl);
            const x2 = xFromColumn(rowText, b - row.from, mfn, rtl);
            const x0 = pad + style.indent + Math.min(x1, x2);
            const trailing = selTo > lineStart + row.to ? 8 : 0;
            ctx.fillRect(
              x0,
              entryTop + r * style.lineHeight,
              Math.max(2, Math.abs(x2 - x1)) + trailing,
              style.lineHeight,
            );
          }
        }
      }

      // --- text rows: authorship bg, mark styling, decorations, glyphs ---
      const decos = this._collectDecorations(entryIdx, entry);
      const segs = styledSegments(entry, decos);
      // A uniformly-RTL row must paint its segments in reverse logical order —
      // the last logical segment sits leftmost — to match the caret/selection
      // math above (bidi.js's xFromColumn: col 0 = right edge) and the old DOM
      // renderer (browser bidi reordered the spans). Each piece's own glyphs
      // still render internally bidi'd by fillText; only the segment-to-segment
      // walk order (and thus the `x` each piece paints at) needs reversing.
      const rtl = isRTLText(entry.text);
      const orderedSegs = rtl ? segs.slice().reverse() : segs;
      ctx.textBaseline = 'middle';
      for (let r = 0; r < layout.rows.length; r++) {
        const row = layout.rows[r];
        const rowMidY = entryTop + r * style.lineHeight + style.lineHeight / 2;
        let x = pad + style.indent;
        for (const seg of orderedSegs) {
          const a = Math.max(seg.from, row.from);
          const b = Math.min(seg.to, row.to);
          if (b <= a) continue;
          const piece = entry.text.slice(a, b);
          const font = fontFor(style, seg.marks, this._theme);
          const width = this._measureRow(piece, font);
          const color = authorColor(seg.author);
          if (color) {
            ctx.fillStyle = colorWithAlpha(color, 0.26);
            ctx.fillRect(x, rowMidY - style.lineHeight / 2, width, style.lineHeight);
          }
          if (seg.marks & MARK_CODE) {
            ctx.fillStyle = this._theme.codeChip;
            ctx.fillRect(x, rowMidY - style.lineHeight / 2 + 2, width, style.lineHeight - 4);
          }
          for (const cls of seg.decoCls) {
            const fill = this._decorationFills[cls]?.fill;
            if (fill) {
              ctx.fillStyle = fill;
              ctx.fillRect(x, rowMidY - style.lineHeight / 2 + 2, width, style.lineHeight - 4);
            }
          }
          ctx.font = font;
          ctx.fillStyle = decoTextColor(seg.decoCls, this._decorationFills) || style.color;
          ctx.fillText(expandTabsForMeasure(piece), x, rowMidY);
          if (seg.marks & MARK_UNDERLINE) {
            ctx.fillStyle = style.color;
            ctx.fillRect(x, rowMidY + style.size / 2 + 1, width, 1);
          }
          x += width;
        }
      }
    }

    // Sync widget islands against this pass's claims (mount/update/destroy/
    // rebind) now that the heightMap is settled for every visible entry;
    // skipped entirely under the fast path (`_claims === null`), so a
    // plugin-less document never allocates the sync machinery below.
    if (this._claims) this._syncWidgets();

    // --- caret + hidden input positioning ---
    const headXY = this._xyFromPos(head);
    if (headXY && headXY.y - scrollTop > -headXY.lineHeight && headXY.y - scrollTop < h) {
      // While focus sits inside an island, the canvas caret is not painted
      // (the island is the thing being edited) — the hidden input still
      // tracks position so it's ready the moment focus returns to it.
      if ((!this._caretDim || !this._focused()) && !this._widgetFocused) {
        const alpha = this._focused() ? 1 : 0.35;
        ctx.globalAlpha = alpha;
        ctx.fillStyle = this._theme.accent;
        ctx.fillRect(headXY.x, headXY.y - scrollTop, 2, headXY.lineHeight);
        ctx.globalAlpha = 1;
      }
      this.inputEl.style.top = `${headXY.y}px`;
      this.inputEl.style.left = `${headXY.x}px`;
    }

    // --- a11y mirror (only when the window or doc actually changed) ---
    // `editor.len()` (not just `_docRev`) is part of the key: an ordinary
    // same-block-count keystroke edit deliberately does NOT bump `_docRev`
    // (targeted layout-cache eviction only, to keep the hot path O(1) block —
    // see `_commitEdit`), but it does change document length, and the mirror
    // must still refresh for that case or screen readers see stale text. Even
    // `len()` misses a same-length replacement (select "cat", type "dog"), so
    // `_editSeq` — bumped on every text/mark-mutating path — is also in the key.
    const a11yKey = `${first}:${last}:${this._docRev}:${this._wrapWidth}:${this.editor.len()}:${this._editSeq}`;
    if (a11yKey !== this._a11yKey) {
      this._a11yKey = a11yKey;
      // Claimed entries are skipped: islands are real, self-describing DOM
      // (a real <table>, an <img alt>, ...) already reachable by AT — the
      // mirror would otherwise announce the same content twice.
      this.a11yEl.innerHTML = this._claims
        ? mirrorMarkup(data.filter((e, i) => !this._claims.covered.has(first + i)))
        : mirrorMarkup(data);
    }

    this.sizerEl.style.height = `${Math.ceil(this.heightMap.totalHeight())}px`;
    this._visibleFirst = first;
    this._visibleLineData = data;
    this._lastRenderMs = performance.now() - t0;
  }

  _focused() {
    return this.container.classList.contains('focused');
  }

  // --- widget islands (DOM plugins positioned over the canvas) ---------------
  //
  // A plugin declares `widgets: { match(entries, i, view), create(view) }`
  // (`match` is canvas/claims.js's `resolveClaims` contract — see its header).
  // `create(view)` returns the mounted instance contract:
  //   { el,             // root element; view owns position (absolute, inside
  //                      // `widgetLayer`) — the plugin owns everything inside it
  //     update(data),    // data = {entries, firstIdx, key}; `entries` is the
  //                      // claimed slice only, not the whole resolver window
  //     destroy(),       // release listeners/state; the view removes `el`
  //     focusFirst() }   // OPTIONAL: move focus into the island's primary
  //                      // editing surface. Nothing in this file calls it —
  //                      // Task 3's Enter-into-island behavior does; an
  //                      // island without one simply isn't keyboard-enterable.

  // Applies one paint's mount/update/destroy/rebind plan (`planWidgetSync`,
  // pure) against real DOM: destroys first (so a rebind never collides with
  // a stale instance already occupying its target key), then rebinds
  // (reusing the focused instance in place so DOM focus survives a docRev
  // bump), then mounts new claims, then positions + updates every surviving
  // island against this frame's now-settled heightMap geometry.
  _syncWidgets() {
    let focusedKey = null;
    if (this._widgetFocused) {
      for (const [key, w] of this._widgets) {
        if (w.inst.el.contains(document.activeElement)) {
          focusedKey = key;
          break;
        }
      }
    }

    const { mount, update, destroy, rebind } = planWidgetSync({
      mounted: this._widgets,
      starts: this._claims.starts,
      focusedKey,
    });

    for (const key of destroy) {
      const w = this._widgets.get(key);
      if (!w) continue;
      // Removing the focused island's DOM doesn't reliably fire `focusout`
      // in every engine — clear the flag ourselves rather than depend on
      // that, or `_widgetFocused` could stay stranded true forever
      // (permanently suppressing the canvas caret). Just the flag: focus
      // restoration afterward is the widget's/Task 3's concern.
      if (w.inst.el.contains(document.activeElement)) this._widgetFocused = false;
      w._resizeObserver.disconnect();
      w.inst.destroy();
      w.inst.el.remove();
      this._widgets.delete(key);
    }

    for (const { fromKey, to } of rebind) {
      const w = this._widgets.get(fromKey);
      if (!w) continue;
      this._widgets.delete(fromKey);
      w.firstIdx = to.firstIdx;
      w.span = to.span;
      w.name = to.name;
      this._widgets.set(to.key, w);
    }

    for (const claim of mount) {
      const record = this._mountWidget(claim);
      if (record) this._widgets.set(claim.key, record);
    }

    // `update` entries only carry {key, firstIdx} (planWidgetSync's return
    // contract) — an already-mounted key's span/name don't change without a
    // rebind, which updates its own record fields above.
    for (const { key, firstIdx } of update) {
      const w = this._widgets.get(key);
      if (w) w.firstIdx = firstIdx;
    }

    const { anchor: selAnchor, head: selHead } = this.sel;
    const selFrom = Math.min(selAnchor, selHead);
    const selTo = Math.max(selAnchor, selHead);
    for (const [key, w] of this._widgets) {
      w.inst.el.style.top = `${this.heightMap.yOfBlock(w.firstIdx)}px`;
      const from = w.firstIdx - this._claims.windowFirst;
      const entries = this._claims.entries.slice(from, from + w.span);
      w.inst.update({ entries, firstIdx: w.firstIdx, key });
      // Selection ring (Task 3): painted only when the current selection
      // fully encloses the island's own char range — a partial overlap
      // (e.g. a drag that ends mid-island, accepted v1 behavior) doesn't
      // ring it, matching how a partial text selection isn't shown as fully
      // selected either.
      const range = this.islandCharRange(w.firstIdx, w.span);
      w.inst.el.classList.toggle('tpw-widget-selected', selFrom <= range.from && range.to <= selTo);
      // Re-anchor immediately: a brand-new mount/rebind had no DOM to read
      // during this paint's earlier measure pass (it used the `span *
      // lineHeight` estimate instead), so this corrects THIS frame's
      // scrollbar sizing rather than waiting for the next paint to notice.
      this._setMeasuredAnchored(w.firstIdx, w.inst.el.offsetHeight);
    }
  }

  // Instantiates a brand-new claim's owning plugin and wires a
  // ResizeObserver so size changes the island causes on its own (column
  // resize, image load, cell rewrap) push through to the HeightMap even
  // between paints. The observer callback reads `firstIdx`/`el` off the
  // record (not the claim closure) because a rebind mutates this SAME record
  // in place under a new key — see `_syncWidgets`'s rebind loop.
  _mountWidget(claim) {
    const plugin = this._plugins.find((p) => p.name === claim.name);
    // Defensive: a claim was resolved against `this._plugins` moments ago
    // (same paint), but if the owning plugin vanished (or never had
    // `.widgets.create`) between then and now, skip the mount rather than
    // throw — the claim is simply not realized as an island this pass.
    if (!plugin?.widgets?.create) return null;
    const inst = plugin.widgets.create(this);
    const record = { inst, firstIdx: claim.firstIdx, span: claim.span, name: claim.name };
    record._resizeObserver = new ResizeObserver(() => {
      this.setWidgetHeight(record.firstIdx, inst.el.offsetHeight);
    });
    record._resizeObserver.observe(inst.el);
    this.widgetLayer.appendChild(inst.el);
    return record;
  }

  // Public view API (called by island instances): a size change outside the
  // normal paint cycle (the per-island ResizeObserver, or a plugin's own
  // code) writes through the same scroll-anchored path text layout uses,
  // then requests a repaint — unlike `_syncWidgets`'s own re-anchor, this
  // isn't necessarily called from inside an in-progress `_paint()`.
  setWidgetHeight(firstIdx, px) {
    // Defends against a stale `firstIdx` (e.g. a doc-shrinking edit landed
    // between this island's last reposition and an async ResizeObserver
    // callback firing): writing past the current heightMap would read back
    // as NaN and poison `totalHeight()`/the sizer's CSS height.
    if (!this.heightMap || firstIdx >= this.heightMap.count) return;
    this._setMeasuredAnchored(firstIdx, px);
    this._schedulePaint();
  }

  // Public view API (called by island instances): hands focus back to the
  // canvas at `pos` — matches the design's "Escape inside an island returns
  // focus to the editor with the caret placed after the island."
  exitWidget(pos) {
    this.setCaret(pos);
    this.focus();
  }

  // Cached-claims lookups for callers outside the paint cycle (Task 3's
  // caret/selection math skipping over islands like it already does for
  // TABLE/ROW wrapper entries) — read whatever `_paint` last resolved, and
  // degrade to "no claims" when no widget plugin is registered (the fast
  // path never populates `_claims`).
  // A stale `_claims` (resolved for a docRev that's since bumped — the
  // caller ran between an edit's `_invalidateAll()` and the next `_paint()`)
  // answers as "no information" rather than risk an index-shifted claim: a
  // wrong-but-confident answer is worse for Task 3's caret math than none.
  _claimsFresh() {
    return this._claims != null && this._claims.docRev === this._docRev;
  }

  _claimCovered(entryIdx) {
    return this._claimsFresh() ? this._claims.covered.has(entryIdx) : false;
  }

  _claimStartAt(entryIdx) {
    return this._claimsFresh() ? (this._claims.starts.get(entryIdx) ?? null) : null;
  }

  // Walks backward from any covered `entryIdx` (not necessarily a claim's
  // own firstIdx — e.g. landing mid-table) to the claim that covers it. This
  // loop does not itself bound how far back it walks — it relies entirely on
  // canvas/claims.js's own invariant that a claim's covered entries are a
  // CONTIGUOUS run back to its firstIdx (no gap, no other claim's start
  // interleaved), so the nearest `_claimStartAt` hit at or before `entryIdx`
  // is always the right one, reached within the claim's own span (itself
  // capped, default 1024) — not an independent guarantee this function
  // enforces or checks, just the cost `_claimCovered`'s caller-side gate
  // above plus that external contiguity invariant together produce.
  _claimAt(entryIdx) {
    if (entryIdx < 0 || !this._claimCovered(entryIdx)) return null;
    for (let j = entryIdx; j >= 0; j--) {
      const claim = this._claimStartAt(j);
      if (claim) return claim;
    }
    return null;
  }

  // Behavior 3/5's "the thing a direction-op (Backspace / Delete / Enter)
  // is about to touch is a covered block" detection, in ENTRY-INDEX space.
  //
  // These used to probe CHARACTER positions — `blockAt(prevBoundaryPos(pos))`
  // for backward, `blockAt(nextBoundaryPos(pos))` for forward — with a
  // fallback for the other side. That encodes ONE backend's attribution of a
  // block's opening separator: the mock gives it to the PRECEDING block, so
  // both probes landed on the island. The real core resolves that same
  // separator FORWARD, to the block it opens, so with two adjacent islands
  // (the demo's image line immediately followed by the CODE block) both
  // probes returned the uncovered CODE block, the ring never fired, and
  // Backspace took the ordinary boundary delete — merging the CODE block into
  // the image island's text block, breaking the image pattern and unclaiming
  // the island. Exactly the corruption the ring exists to prevent, and the
  // mock lane could not see it.
  //
  // Entry adjacency has no such assumption. A caret at its block's content
  // START has the PREVIOUS entry behind it and a caret at its content END has
  // the NEXT entry ahead of it, on every backend — `blockContentStart` is
  // ownership-guarded, so it resolves to a position the block actually owns
  // even when the block is empty. Claims cover every entry of their structure
  // (wrappers and CELL paragraph-duplicates included), so the neighbour test
  // hits a table's trailing duplicate just as surely as a span-1 image
  // island, and `_claimAt` walks from whichever entry it lands on back to the
  // claim's own firstIdx. Still no false positives: a claim comes back only
  // when that specific neighbour entry is genuinely covered.
  //
  // The caret's OWN entry is checked first in both directions, unchanged in
  // spirit from the old first probe: a caret sitting inside a covered block
  // rings that block's island whichever way it is about to move.
  _claimForward(pos) {
    const entryIdx = this.editor.blockAt(pos);
    const own = this._claimAt(entryIdx);
    if (own) return own;
    const entry = this.editor.blocks(entryIdx, entryIdx + 1)[0];
    if (!entry) return null;
    const atEnd = pos === blockContentStart(this.editor, entryIdx) + entry.text.length;
    return atEnd ? this._claimAt(entryIdx + 1) : null;
  }

  // Mirror of `_claimForward` for Backspace — see its doc comment.
  _claimBackward(pos) {
    const entryIdx = this.editor.blockAt(pos);
    const own = this._claimAt(entryIdx);
    if (own) return own;
    return pos === blockContentStart(this.editor, entryIdx) ? this._claimAt(entryIdx - 1) : null;
  }

  // Thin per the design: resolves the claim's own entries, then delegates
  // the actual math to the pure, view-independent `computeIslandCharRange`
  // (node-testable directly against a mock editor — see
  // test/widget-caret.test.mjs). Also used by Task 6's delete-table op.
  islandCharRange(firstIdx, span) {
    const entriesSlice = this.editor.blocks(firstIdx, firstIdx + span);
    return computeIslandCharRange(this.editor, { firstIdx, span }, entriesSlice);
  }

  // Deletes [from, to) via the ordinary commit path, then — ONLY when that
  // exact range is (right now, before the delete) a claimed island's full
  // computed range starting at document position 0 — repairs the
  // surviving head block's kind. Doc-start islands have no preceding
  // separator (islandCharRange's `from` stays 0), so mock-editor.js's
  // spliceKinds carries the DELETED island's own former kind onto the new
  // block 0 (see computeIslandCharRange's doc comment); if that kind is a
  // table kind (CELL), it must be repaired back to paragraph.
  //
  // Deliberately re-derives "is this an island" from the claim rather than
  // trusting a stashed flag from wherever `from`/`to` came from: it's cheap
  // (claims are already resolved this paint) and correctly leaves an
  // ordinary selection delete that merely STARTS at 0 alone — e.g. editing
  // inside an actual table's first cell without removing the whole table
  // must NOT strip that cell's kind, and only matching the island's FULL
  // range (not just its start) tells the two apart.
  _deleteRange(from, to) {
    const needsKindRepair = this._deleteNeedsKindRepair(from, to);
    // Only a delete with a repair gets a caller group: both backends turn
    // typing coalescing off inside one, so grouping every plain Backspace
    // would make each its own undo press.
    if (needsKindRepair) {
      withUndoGroup(this.editor, () => this._deleteRangeUngrouped(from, to, true));
    } else {
      this._deleteRangeUngrouped(from, to, false);
    }
  }

  _deleteNeedsKindRepair(from, to) {
    let needsKindRepair = false;
    if (from === 0) {
      // Flat entry index 0 directly — NOT `blockAt(0)`: for a doc-start
      // TABLE claim, character position 0 lands in the first CELL several
      // entries deep (the TABLE/ROW wrapper entries precede it), so
      // `blockAt(0)` would resolve past the claim's own firstIdx entirely.
      // A claim's firstIdx is itself an absolute flat entry index, so
      // "does a claim start at the very first entry" is exactly
      // `_claimStartAt(0)`, independent of character positions.
      const claim = this._claimStartAt(0);
      if (claim) {
        const range = this.islandCharRange(claim.firstIdx, claim.span);
        needsKindRepair = range.from === from && range.to === to;
      }
    }
    return needsKindRepair;
  }

  _deleteRangeUngrouped(from, to, needsKindRepair) {
    this._commitEdit(from, to, '');
    // CELL, ROW, or TABLE: a ghost table-registry entry (mock-editor.js's
    // `tables` array isn't pruned when its lines are deleted — see
    // task-3-report.md's Concerns) can resynthesize a wrapper, not just a
    // CELL, at flat entry 0 if its stale `startLine` still lines up with
    // whatever real line ends up there post-delete.
    if (
      needsKindRepair &&
      typeof this.editor.blockKind === 'function' &&
      typeof this.editor.setBlockKind === 'function' &&
      [CELL, ROW, TABLE].includes(this.editor.blockKind(0))
    ) {
      // Not undo-reversible in this mock (setBlockKind isn't wired into
      // undo/redo — see mock-editor.js's file header): acceptable for v1,
      // same documented limitation the view's own public `setBlockKind`
      // method already lives with.
      this.editor.setBlockKind(0, 0, PARAGRAPH, this.authorId(), Date.now());
      this._invalidateAll();
      this.refresh();
      this._fireTransaction('block');
    }
  }

  // Finds the mounted island instance for a claim's firstIdx — matched by
  // firstIdx rather than `_widgets.get(claim.key)` so this stays correct
  // even if a rebind (widget-lifecycle.js) has the instance parked under a
  // key computed for a different paint than the one `claim` was just read
  // from.
  _mountedIslandAt(firstIdx) {
    for (const w of this._widgets.values()) {
      if (w.firstIdx === firstIdx) return w;
    }
    return null;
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

  // --- position <-> pixel mapping ------------------------------------------

  // (entryIdx, rowIdx, col-in-row) for a document position. Row choice: a
  // position exactly on a wrap boundary belongs to the row it starts (caret
  // after the wrap point paints at the next row's left edge).
  _locate(pos) {
    const entryIdx = this.editor.blockAt(pos);
    const layout = this._ensureLayout(entryIdx);
    const entry = this._lineDataFor(entryIdx) ?? this.editor.blocks(entryIdx, entryIdx + 1)[0];
    const lineStart = blockContentStart(this.editor, entryIdx);
    const col = clamp(pos - lineStart, 0, entry.text.length);
    let rowIdx = layout.rows.length - 1;
    for (let r = 0; r < layout.rows.length; r++) {
      if (col < layout.rows[r].to || (col === layout.rows[r].to && r === layout.rows.length - 1)) {
        rowIdx = r;
        break;
      }
    }
    return { entryIdx, entry, layout, lineStart, col, rowIdx };
  }

  // Container-space x + document-space y of a position (top of its row).
  _xyFromPos(pos) {
    const { entryIdx, entry, layout, lineStart, col, rowIdx } = this._locate(pos);
    const { style } = layout;
    const row = layout.rows[rowIdx];
    const rowText = entry.text.slice(row.from, row.to);
    const font = fontFor(style, 0, this._theme);
    const mfn = (t) => this._measureRow(t, font);
    const x = this._theme.textPad + style.indent + xFromColumn(rowText, col - row.from, mfn, isRTLText(entry.text));
    const y = this.heightMap.yOfBlock(entryIdx) + rowIdx * style.lineHeight;
    return { x, y, lineHeight: style.lineHeight };
  }

  _posFromXY(clientX, clientY) {
    const rect = this.scrollEl.getBoundingClientRect();
    const xIn = clientX - rect.left;
    const y = clientY - rect.top + this.scrollEl.scrollTop;
    const count = this.editor.blockCount();
    if (count === 0) return 0;
    let entryIdx = clamp(this.heightMap.blockAtY(y), 0, count - 1);
    let [entry] = this.editor.blocks(entryIdx, entryIdx + 1);
    // A click landing on a TABLE/ROW marker bar has no real position of its
    // own (see `isWrapperEntry`) — route it forward into the table's first
    // real (editable) entry instead of computing a bogus position.
    while (entry && isWrapperEntry(entry) && entryIdx < count - 1) {
      entryIdx++;
      [entry] = this.editor.blocks(entryIdx, entryIdx + 1);
    }
    const layout = this._ensureLayout(entryIdx, entry);
    const { style } = layout;
    const rowIdx = clamp(
      Math.floor((y - this.heightMap.yOfBlock(entryIdx)) / style.lineHeight),
      0,
      layout.rows.length - 1,
    );
    const row = layout.rows[rowIdx];
    const rowText = entry ? entry.text.slice(row.from, row.to) : '';
    const font = fontFor(style, 0, this._theme);
    const mfn = (t) => this._measureRow(t, font);
    const x = xIn - this._theme.textPad - style.indent;
    const col = row.from + columnFromX(rowText, x, mfn, isRTLText(entry?.text ?? ''));
    return blockContentStart(this.editor, entryIdx) + col;
  }

  _scrollCaretIntoView() {
    const { y, lineHeight } = this._xyFromPos(this.sel.head);
    const bottom = y + lineHeight;
    const viewTop = this.scrollEl.scrollTop;
    const viewBottom = viewTop + this.scrollEl.clientHeight;
    if (y < viewTop) {
      this.scrollEl.scrollTop = y;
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
    const oldCount = this.editor.blockCount();
    const oldFirst = oldCount ? this.editor.blockAt(from) : 0;
    const oldLast = oldCount ? this.editor.blockAt(to) : 0;
    const ownerUnknown = oldCount > 0 && (this._pastBlockAt(from) || this._pastBlockAt(to));
    const behind = this.editor.len() - to;
    this.editor.applyEdit(from, to, text, this.authorId(), Date.now(), marksArg);
    this._editSeq++;
    this.stickyMarks = null;
    this._lastApplyMicros = (performance.now() - t0) * 1000;
    // Not `from + text.length`: a line break is two units in the core.
    const pos = text ? this.editor.len() - behind : from;
    const newCount = this.editor.blockCount();
    if (ownerUnknown) {
      // The block that owns the edited text is an ancestor of `oldFirst`
      // somewhere before it, so no window around `oldFirst` is known to
      // cover it.
      this._invalidateAll();
    } else if (newCount !== oldCount) {
      this._invalidateEditedBlocks(oldFirst, oldLast, oldCount, newCount);
    } else {
      // Targeted: the keystroke hot path relayouts only the touched block(s),
      // never the whole cache.
      const startBlock = this.editor.blockAt(from);
      const endBlock = this.editor.blockAt(pos);
      for (let b = startBlock; b <= endBlock; b++) this._layoutCache.delete(b);
    }
    this.sel = { anchor: pos, head: pos };
    this.goalColumn = null;
    this._scrollCaretIntoView();
    this._restartBlink();
    this.refresh();
    if (text.length) this._runInputRules();
    this._fireTransaction('edit');
    this.onCaret({ ...this.sel });
  }

  // `blockAt` names the last block opened at or before `pos`, so text a parent
  // continues after a nested child ("hel" + table + "lo") reads as the
  // child's. Only a nested block can be that child, which keeps the extra
  // lookups off the top-level typing path.
  _pastBlockAt(pos) {
    const idx = this.editor.blockAt(pos);
    const data = this._lineDataFor(idx) ?? this.editor.blocks(idx, idx + 1)[0];
    if (!data?.depth) return false;
    return pos > blockContentStart(this.editor, idx) + data.text.length;
  }

  // Undo/redo report only where the caret lands, the END of the change, not
  // which blocks changed, so the HeightMap is spliced over the window that
  // ends at the caret's block. When the count grew, the blocks the change
  // inserted sit before that block, so the window starts `grown` blocks
  // earlier in old indexes. Misplacing it by a block or two (a multi-edit
  // undo group) is harmless: those blocks are near the caret, on screen, and
  // get re-measured on the next paint, while every block elsewhere keeps its
  // measured height instead of reverting to an estimate.
  _spliceHeightsAround(pos, oldCount) {
    const newCount = this.editor.blockCount();
    if (newCount === oldCount) {
      this._invalidateAll();
      return;
    }
    const removed = Math.max(1, 1 + oldCount - newCount);
    const grown = Math.max(0, newCount - oldCount);
    const caretBlock = this.editor.blockAt(pos);
    const first = Math.max(0, Math.min(caretBlock - grown, oldCount - removed));
    this._invalidateEditedBlocks(first, first + removed - 1, oldCount, newCount);
  }

  undo() {
    const t0 = performance.now();
    const oldCount = this.editor.blockCount();
    const pos = this.editor.undo();
    this._lastApplyMicros = (performance.now() - t0) * 1000;
    if (pos === -1) return;
    this._editSeq++;
    this._spliceHeightsAround(pos, oldCount);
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
    const oldCount = this.editor.blockCount();
    const pos = this.editor.redo();
    this._lastApplyMicros = (performance.now() - t0) * 1000;
    if (pos === -1) return;
    this._editSeq++;
    this._spliceHeightsAround(pos, oldCount);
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
    if (plugin.widgets) this._hasWidgetPlugins = true;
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
      this._editSeq++;
      this._invalidateAll();
      this.refresh();
    }
    this._fireTransaction('mark');
    this.onCaret({ ...this.sel });
    return true;
  }

  // Sets the block kind (paragraph/heading/quote/code/list — see canvas/layout.js
  // kind constants) for every line touched by the current selection (a collapsed
  // caret means just its own line, matching setBlockKind's [from, to) contract on
  // a point range). Capability-detected like the renderer: a no-op on a backend
  // that doesn't have setBlockKind yet, rather than throwing.
  setBlockKind(kind) {
    if (typeof this.editor.setBlockKind !== 'function') return;
    const { anchor, head } = this.sel;
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    this.editor.setBlockKind(from, to, kind, this.authorId(), Date.now());
    this._invalidateAll();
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
    this._invalidateAll();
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
    this._scrollCaretIntoView();
    this._paint();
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
    if (mappedPositions != null && mappedPositions.length >= 2) {
      this.sel = { anchor: mappedPositions[0], head: mappedPositions[1] };
    }
    this._editSeq++;
    this._invalidateRemoteEdit();
    this.refresh(); // re-renders lines (doc changed) and caret/selection together
    this._fireTransaction('remote');
    this.onCaret({ ...this.sel });
  }

  // The editor's `lastBlockSplice()` names the blocks the receive changed,
  // so a peer's edit splices the HeightMap like a local one and the local
  // scroll offset keeps every other measured height. It is null when
  // something else changed the doc since the receive (the demo bot edits
  // locally, then calls `applyRemote`), and the view then resets.
  _invalidateRemoteEdit() {
    const splice = this.editor.lastBlockSplice?.();
    if (!splice) {
      this._invalidateAll();
      return;
    }
    const [first, oldLen, newLen] = splice;
    const newCount = this.editor.blockCount();
    const oldCount = newCount - newLen + oldLen;
    if (oldCount !== this.heightMap.count) {
      this._invalidateAll();
      return;
    }
    if (oldLen === newLen) {
      for (let b = first; b < first + newLen; b++) this._layoutCache.delete(b);
      return;
    }
    this._invalidateEditedBlocks(first, first + oldLen - 1, oldCount, newCount);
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
      case 'Enter': {
        e.preventDefault();
        const { anchor, head } = this.sel;
        // Reuses Delete's forward covered-block detection (behavior 3): an
        // empty caret whose forward boundary sits right at a mounted
        // island enters it instead of splitting the block (spec: "Enter
        // when the caret sits immediately before it"). Falls through to
        // the default Enter when the claim isn't mounted or has no
        // focusFirst — nothing in this file besides Task 3 calls it.
        if (anchor === head && head < this.editor.len()) {
          const claim = this._claimForward(head);
          const widget = claim && this._mountedIslandAt(claim.firstIdx);
          if (widget && typeof widget.inst.focusFirst === 'function') {
            widget.inst.focusFirst();
            return;
          }
        }
        this._replaceSelectionWith('\n');
        return;
      }
      case 'Backspace': {
        e.preventDefault();
        const { anchor, head } = this.sel;
        // The char Backspace would consume falls inside a covered block:
        // select the island instead of eating one of its characters — a
        // second Backspace then deletes it via the non-empty-selection
        // branch below.
        const claim = anchor === head && head > 0 ? this._claimBackward(head) : null;
        if (anchor !== head) {
          this._deleteRange(Math.min(anchor, head), Math.max(anchor, head));
        } else if (claim) {
          const range = this.islandCharRange(claim.firstIdx, claim.span);
          this.sel = { anchor: range.from, head: range.to };
          this._afterSelectionChange();
        } else {
          this._deleteRange(this._prevBoundaryPos(head), head);
        }
        return;
      }
      case 'Delete': {
        e.preventDefault();
        const { anchor, head } = this.sel;
        // Mirrors Backspace above, forward direction.
        const claim = anchor === head && head < this.editor.len() ? this._claimForward(head) : null;
        if (anchor !== head) {
          this._deleteRange(Math.min(anchor, head), Math.max(anchor, head));
        } else if (claim) {
          const range = this.islandCharRange(claim.firstIdx, claim.span);
          this.sel = { anchor: range.from, head: range.to };
          this._afterSelectionChange();
        } else {
          this._deleteRange(head, this._nextBoundaryPos(head));
        }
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

  // Up/Down now move by VISUAL rows (wrapped lines), not blocks: goalColumn is
  // a visual x (incl. pad+indent) preserved across moves, matching every
  // wrapping editor's behavior.
  _moveByLines(dir, count, extend) {
    const { anchor, head } = this.sel;
    if (this.goalColumn === null) this.goalColumn = this._xyFromPos(head).x;
    let { entryIdx, entry, layout, rowIdx } = this._locate(head);
    // TABLE/ROW wrapper entries own no real character position — they're
    // synthesized grouping markers, not addressable text (see layout.js's
    // TABLE/ROW doc comment), so `blockContentStart` can't resolve a position
    // for them (round-trips to the WRONG entry via blockAt). They pass through
    // as a single caret stop, same as the pre-canvas DOM renderer treating
    // them as non-editable marker rows. A claimed island (Task 3) is skipped
    // the same way — vertical motion rests before/after an island, never
    // inside (spec: "Caret interplay").
    //
    // This gates the ROW-STEP branches too, not just the entry-step skips, and
    // that is load-bearing: crossing an island costs ZERO of `remaining` —
    // every entry inside it is skipped via the `continue` branches above,
    // never reaching the `remaining--` at the loop's bottom, however many
    // rows its underlying text happens to lay out over. (The unit is still
    // spent, same as any other move — just on whatever real, non-passing
    // entry is reached right after the island, not on the island itself.)
    // The demo's image line is a ~270-character `data:image/svg+xml` URI
    // that wraps at any real width, and with the row-step ungated it was a
    // caret WALL in both directions — stepping into the island parked rowIdx
    // at 0, the next iteration took the row-step branch INSIDE the claimed
    // entry (bypassing the entry-step `continue` that skips it for free),
    // `remaining` hit 0 there, and the post-loop bail returned with the
    // caret unmoved. No exception, no movement, indefinitely. Gating here
    // also gets the caret back OUT of an island it somehow starts inside (a
    // stale selection remapped by a structural edit), instead of trapping it.
    const passing = (idx, e) => isWrapperEntry(e) || this._claimCovered(idx);
    let remaining = count;
    while (remaining > 0) {
      if (dir < 0) {
        if (rowIdx > 0 && !passing(entryIdx, entry)) {
          rowIdx--;
        } else if (entryIdx > 0) {
          entryIdx--;
          entry = this.editor.blocks(entryIdx, entryIdx + 1)[0];
          layout = this._ensureLayout(entryIdx, entry);
          rowIdx = layout.rows.length - 1;
          if (passing(entryIdx, entry)) continue;
        } else break;
      } else {
        if (rowIdx < layout.rows.length - 1 && !passing(entryIdx, entry)) {
          rowIdx++;
        } else if (entryIdx < this.editor.blockCount() - 1) {
          entryIdx++;
          entry = this.editor.blocks(entryIdx, entryIdx + 1)[0];
          layout = this._ensureLayout(entryIdx, entry);
          rowIdx = 0;
          if (passing(entryIdx, entry)) continue;
        } else break;
      }
      remaining--;
    }
    // The transparent-skip above (the `continue` branches) only advances past
    // a TABLE/ROW wrapper or claimed island when there's a further entry to
    // step to; if it sits at the document boundary (e.g. the doc ENDS with a
    // table), the loop's `else break` exits while still parked on it. Landing
    // here with `entry` still a wrapper/claimed means the skip failed to find
    // a real stop in this direction — bail out rather than let
    // `blockContentStart` below resolve a position for one (wrong entry, see
    // `isWrapperEntry`'s doc comment; a claimed entry has the same problem
    // when it's a synthesized wrapper, and even a real-line-backed claimed
    // entry should never be a caret stop per spec). With the row-step gated
    // above this is now reachable ONLY at a document boundary, which is the
    // one case where "don't move" is the right answer.
    if (passing(entryIdx, entry)) return;
    const { style } = layout;
    const row = layout.rows[rowIdx];
    const rowText = entry.text.slice(row.from, row.to);
    const font = fontFor(style, 0, this._theme);
    const mfn = (t) => this._measureRow(t, font);
    const x = this.goalColumn - this._theme.textPad - style.indent;
    const col = row.from + columnFromX(rowText, x, mfn, isRTLText(entry.text));
    const targetPos = blockContentStart(this.editor, entryIdx) + clamp(col, 0, entry.text.length);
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
    this._editSeq++;
    this.stickyMarks = null;
    this.sel = { anchor: pos, head: pos };
    this.goalColumn = null;
    this._invalidateAll();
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

  _onMouseDown(e) {
    // Islands own their own interactions (spec: table cell clicks, drag
    // handles, ...) — never start a canvas selection/drag from inside one.
    if (e.button !== 0 || e.target === this.inputEl || e.target.closest?.('.tpw-editor-widgets')) return;
    e.preventDefault();
    this.inputEl.focus({ preventScroll: true });
    const pos = this._posFromXY(e.clientX, e.clientY);
    this._dragging = true;
    this._dragAnchor = pos;
    this.sel = { anchor: pos, head: pos };
    this._afterSelectionChange();
  }

  // Deliberately does NOT check `.tpw-editor-widgets` here (unlike mousedown/
  // dblclick, which block a *new* interaction from starting inside an
  // island): once a canvas selection drag is already in progress, it must
  // keep tracking smoothly even while the cursor passes over island DOM —
  // only starting a drag from inside an island is blocked, not continuing
  // one that started on canvas text.
  _onMouseMove(e) {
    if (!this._dragging) return;
    const pos = this._posFromXY(e.clientX, e.clientY);
    this.sel = { anchor: this._dragAnchor, head: pos };
    this._afterSelectionChange();
  }

  _onDblClick(e) {
    if (e.target.closest?.('.tpw-editor-widgets')) return;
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
