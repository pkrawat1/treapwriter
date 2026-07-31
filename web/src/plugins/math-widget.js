// Math widget plugin (Task 9): claims a `$$...$$` PARAGRAPH as an island and
// renders it via parseMath's node tree (Task 8) instead of canvas text (Task
// 2's widgets contract) -- the same "claimed island -> real DOM" pattern
// table-widget.js established for TABLE.
//
// Every position computation a test can pin down lives in the two exported
// pure functions below (matchMath/commitMathSource) -- no DOM/document
// access in either, so they're node-testable directly against the real mock
// editor (test/math-widget.test.mjs). The DOM shell (MathIsland/mathWidget)
// below is deliberately thin around them and is browser-verified in Task 12,
// same split table-widget.js's own header describes.
import { parseMath } from './math-render.js';
import { textDelta } from './table-model.js';
import { blockContentStart } from '../view.js';
import { PARAGRAPH } from '../canvas/layout.js';

// Entire-paragraph pattern: the WHOLE block text, not a substring match --
// anchored at both ^ and $ is what makes "a $$x$$" (leading prose before the
// delimiters) or "$$x$$ b" (trailing prose after) correctly decline rather
// than matching some inner substring. `[\s\S]*` (not `.*`) so the capture
// also stays correct for input containing U+2028/U+2029 (line/paragraph
// separator) -- JS's `.` excludes those two code points even without an
// embedded literal '\n'; a block's own text is already guaranteed to never
// contain '\n' itself (a block IS the unit newlines split on), so
// `[\s\S]*` is exactly as narrow as `.*` would be for realistic input while
// also staying correct for that unicode edge case.
export const MATH_RE = /^\$\$([\s\S]*)\$\$$/;

// Task 2's claims.js contract: entries[i] must itself be the paragraph
// claimed (never a substring/partial match, per MATH_RE's anchoring), and
// only ever a PARAGRAPH -- a CODE block that happens to literally contain
// "$$x$$" (someone documenting the syntax) must never turn into a live math
// island.
export function matchMath(entries, i) {
  const entry = entries[i];
  if (!entry || entry.kind !== PARAGRAPH) return null;
  return MATH_RE.test(entry.text) ? { span: 1 } : null;
}

// Commits the edit textarea's new source back into the document. Pure given
// its arguments -- `view` is only ever called through (blockContentStart's
// `editor`, applyEdit, refresh/notifyChange), never inspected -- so it's
// testable with a fake view over the real mock editor (see
// test/math-widget.test.mjs).
//
// Base position: `blockContentStart` alone is always correct here, unlike
// table-widget.js's commitCellInput which has to branch between it and
// emptyCellInsertPos for a genuinely-empty cell. A math island's own block
// text is NEVER actually empty: matchMath only ever claims a block whose
// text already matches MATH_RE, which requires at least the 4 literal
// characters '$$$$' -- so blockContentStart's skip-forward-over-empty-
// positions loop always finds real content (the leading '$') right where
// the bisection lands, with no empty-block overshoot to guard against.
//
// view.refresh() always runs, unconditionally -- the SAME always-refresh
// discipline the table widget's own review fix wave established (an
// earlier version of that file branched EITHER notifyChange OR refresh,
// which left every edit silently unpainted whenever notifyChange was
// available). view.notifyChange?.('edit') fires ADDITIONALLY when exposed,
// since that's the separate contract plugin onTransaction listeners rely on
// (view.js's own notifyChange doc comment) -- not a substitute for
// refresh().
export function commitMathSource(view, entryIdxAbs, oldInner, newInner) {
  const delta = textDelta(oldInner, newInner);
  if (delta === null) return null;

  const base = blockContentStart(view.editor, entryIdxAbs) + 2; // past the leading '$$'
  view.editor.applyEdit(base + delta.from, base + delta.to, delta.insert, view.authorId(), Date.now(), -1);

  view.refresh();
  view.notifyChange?.('edit');

  return base + delta.from + delta.insert.length;
}

// --- DOM shell (browser-only; no node coverage -- see file header) --------

function errorNode(src) {
  const code = document.createElement('code');
  code.className = 'wg-math-error';
  code.textContent = src;
  return code;
}

// Mirrors parseMath's node shapes 1:1 (math-render.js): {t:'text'|'sym', s}
// are leaf text; frac/sqrt/sup/sub recurse via buildSeq for their array-
// valued children (num/den/arg) and buildNode for sup/sub's single `base`.
// Depth is already capped by the parser (MAX_DEPTH), so no separate
// recursion guard is needed here. `textContent`/`createElement` only --
// never innerHTML -- so no user-authored LaTeX source can ever be
// interpreted as markup.
function buildNode(node) {
  switch (node.t) {
    case 'text':
    case 'sym':
      return document.createTextNode(node.s);
    case 'frac': {
      const el = document.createElement('span');
      el.className = 'wg-math-frac';
      const num = document.createElement('span');
      num.className = 'wg-math-frac-num';
      num.appendChild(buildSeq(node.num));
      const den = document.createElement('span');
      den.className = 'wg-math-frac-den';
      den.appendChild(buildSeq(node.den));
      el.append(num, den);
      return el;
    }
    case 'sqrt': {
      const el = document.createElement('span');
      el.className = 'wg-math-sqrt';
      const glyph = document.createElement('span');
      glyph.className = 'wg-math-sqrt-glyph';
      glyph.textContent = '√';
      const arg = document.createElement('span');
      arg.className = 'wg-math-sqrt-arg';
      arg.appendChild(buildSeq(node.arg));
      el.append(glyph, arg);
      return el;
    }
    case 'sup': {
      const el = document.createElement('span');
      el.appendChild(buildNode(node.base));
      const sup = document.createElement('sup');
      sup.appendChild(buildSeq(node.arg));
      el.appendChild(sup);
      return el;
    }
    case 'sub': {
      const el = document.createElement('span');
      el.appendChild(buildNode(node.base));
      const sub = document.createElement('sub');
      sub.appendChild(buildSeq(node.arg));
      el.appendChild(sub);
      return el;
    }
    default:
      // Unreachable given parseMath's own six shapes; a safe empty leaf
      // rather than a crash if that ever changes out from under this file.
      return document.createTextNode('');
  }
}

function buildSeq(nodes) {
  const seq = document.createElement('span');
  seq.className = 'wg-math-seq';
  for (const n of nodes) seq.appendChild(buildNode(n));
  return seq;
}

// Clears `container` and rebuilds it from `parseMath(inner)` -- shared by
// the static root and the edit-mode live preview, so the "ok:false -> raw
// source in a tinted <code>" fallback has exactly one implementation to
// keep in sync with math-render.js's node shapes.
function renderInto(container, inner) {
  container.textContent = '';
  const parsed = parseMath(inner);
  if (!parsed.ok) {
    container.appendChild(errorNode(inner));
    return;
  }
  for (const node of parsed.nodes) container.appendChild(buildNode(node));
}

// One mounted island. `el` is a plain `<div class="wg-math-island">` (unlike
// TableIsland's `el` IS `<table>` -- math has no analogous native element),
// which is exactly why the static view carries an explicit `aria-label`
// (the raw inner LaTeX source): a generic div has no built-in semantics a
// screen reader could otherwise fall back on.
class MathIsland {
  constructor(view) {
    this.view = view;
    this.el = document.createElement('div');
    this.el.className = 'wg-math-island';

    this._mode = 'static'; // 'static' | 'edit'
    this._firstIdx = null;
    this._inner = ''; // last known-good inner source (from data, or just committed)
    this._lastInner = ''; // textarea's last-committed baseline -- same bookkeeping discipline as table-widget.js's td._wgText
    this._textarea = null;
    this._preview = null;

    this.el.addEventListener('click', () => this._enterEdit());
  }

  // --- Task 2 instance contract -------------------------------------------

  update(data) {
    const { entries, firstIdx } = data;
    this._firstIdx = firstIdx;
    // Never clobber the textarea while the user is typing -- same
    // discipline as the table widget's focused-cell rule (`if (td ===
    // document.activeElement) continue;`), just keyed off our own mode
    // instead of DOM focus since edit mode always owns a live textarea.
    if (this._mode === 'edit') return;
    const entry = entries[0];
    if (!entry) return; // defensive: our own claim always starts on a matching PARAGRAPH
    this._renderStatic(entry.text);
  }

  destroy() {
    // No listeners/timers/observers held outside `el`'s own subtree -- the
    // view removes `el` wholesale on destroy, so there's nothing extra to
    // release. Kept as an explicit no-op (not omitted) since it's part of
    // the Task 2 instance contract every island implements.
  }

  focusFirst() {
    this._enterEdit();
  }

  // --- static (read-only) rendering ---------------------------------------

  // `text` is the raw block text, still wrapped in '$$...$$' -- re-derives
  // `inner` via MATH_RE defensively rather than trusting a match happened:
  // update() can hand this a paint's text one last time after an in-flight
  // edit has already broken MATH_RE, in the brief window before the claim
  // actually drops (or this instance is destroyed/replaced) -- render the
  // raw text as an error rather than assume a match and crash on `m[1]`.
  _renderStatic(text) {
    const m = MATH_RE.exec(text);
    if (!m) {
      this._inner = text;
      this.el.setAttribute('aria-label', text);
      this.el.textContent = '';
      this.el.appendChild(errorNode(text));
      return;
    }
    this._inner = m[1];
    this.el.setAttribute('aria-label', this._inner);
    renderInto(this.el, this._inner);
  }

  // --- edit mode ------------------------------------------------------------

  _enterEdit() {
    if (this._mode === 'edit') {
      this._textarea?.focus();
      return;
    }
    this._mode = 'edit';
    this._lastInner = this._inner;
    this.el.classList.add('wg-math-editing');
    this.el.textContent = '';

    this._textarea = document.createElement('textarea');
    this._textarea.className = 'wg-math-edit-source';
    this._textarea.spellcheck = false;
    this._textarea.value = this._inner;
    this._textarea.addEventListener('input', () => this._onInput());
    this._textarea.addEventListener('keydown', (e) => this._onKeydown(e));
    this._textarea.addEventListener('blur', () => this._onBlur());

    this._preview = document.createElement('div');
    this._preview.className = 'wg-math-edit-preview';

    this.el.append(this._textarea, this._preview);
    renderInto(this._preview, this._inner);
    this._textarea.focus();
  }

  // Every keystroke commits immediately (table-widget.js's own cell-input
  // convention) then re-renders the preview from the JUST-typed value --
  // `_lastInner` is updated right after, mirroring td._wgText's role of
  // tracking "the text the model was last diffed against".
  _onInput() {
    const newInner = this._textarea.value;
    commitMathSource(this.view, this._firstIdx, this._lastInner, newInner);
    this._lastInner = newInner;
    this._inner = newInner;
    renderInto(this._preview, newInner);
  }

  _onKeydown(e) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    const range = this.view.islandCharRange(this._firstIdx, 1); // math claims are always span 1
    this._exitToStatic();
    this.view.exitWidget(Math.min(range.to, this.view.editor.len()));
  }

  // Plain blur (click/Tab elsewhere) -- static mode only, per spec: no
  // exitWidget/caret move here. Escape's own handler above calls
  // _exitToStatic() directly and separately drives exitWidget; the blur
  // that setCaret/focus() then triggers on this same textarea just finds
  // _mode already 'static' and no-ops harmlessly (see _exitToStatic's own
  // guard).
  _onBlur() {
    this._exitToStatic();
  }

  _exitToStatic() {
    if (this._mode !== 'edit') return;
    this._mode = 'static';
    this._textarea = null;
    this._preview = null;
    this.el.classList.remove('wg-math-editing');
    this.el.setAttribute('aria-label', this._inner);
    renderInto(this.el, this._inner);
  }
}

// Plugin factory (Task 2 contract). `toolbarItems` is declarative metadata
// on the plugin object, same as table-widget.js's own -- nothing in view.js
// consumes it yet; page wiring builds its own toolbar buttons by hand.
export function mathWidget() {
  return {
    name: 'math-widget',
    widgets: {
      match: matchMath,
      create(view) {
        return new MathIsland(view);
      },
    },
    toolbarItems: [
      {
        id: 'insert-math',
        label: '∑ Math',
        title: 'Insert a math island at the caret',
        // No editor.insertMath-style capability exists (unlike
        // view.insertTable) -- the public path available here is a plain
        // applyEdit against view.editor, mirroring (not calling)
        // view._replaceSelectionWith's own semantics: caret lands at
        // `head + text.length`, the same "position after a plain insert"
        // convention _commitEdit/commitCellInput/markdown-input-rules.js's
        // applyRule all use. Structural (adds a new block), so
        // notifyChange('block') mirrors insertTable's own
        // _fireTransaction('block') choice.
        run(view) {
          const head = view.sel.head;
          const text = '\n$$E = mc^2$$\n';
          view.editor.applyEdit(head, head, text, view.authorId(), Date.now(), -1);
          view.setCaret?.(head + text.length);
          view.refresh();
          view.notifyChange?.('block');
        },
      },
    ],
  };
}
