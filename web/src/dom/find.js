// Find and replace bar for the DOM view. The browser's own find cannot see
// blocks the view has not rendered, so the bar searches the core's text
// (find-core.js) and only the highlights and the scrolling touch the DOM.
// Highlights go through the CSS Custom Highlight API, or a layer of
// rectangles beside the editor when it is missing: neither adds a node to
// the editable DOM, which the view diffs against the model.
import { imeKey, isMac, keyCombos } from './keymap.js';
import { keepPlaced, meet, shownBox } from './place.js';
import { t } from './phrases.js';
import { addHook } from './view-hooks.js';
import { scanSuggestions, struckRanges, suggestionIndexFor } from './suggest.js';
import { Highlights } from './decorations.js';
import { ensureStyle } from './style.js';
import { Pacer, runSliced, drain } from './sliced.js';
import { clipToTable, scrollTableTo } from './wide-table.js';
import {
  compileQuery, Snapshot, searchGen, replacementAt, replaceRange, replaceMatches, lowerBound, needsTrial,
} from './find-core.js';
import { Trial } from './find-trial.js';
import { activeBy, targetBy, treeOf } from './tree.js';

const BIG_DOC_LEN = 2000000;
const MAX_PAINTED = 5000;
const GAP = 8;
// Less than this beside the bar shows no more than a word of a line.
const NARROW_PX = 60;
const MAX_PREFILL = 200;

const STYLE = `
.tpw-find{position:fixed;top:60px;right:20px;z-index:60;display:flex;flex-direction:column;gap:6px;box-sizing:border-box;width:min(460px,calc(100vw - 40px));padding:6px;background:var(--tpw-surface, #fff);border:1px solid var(--tpw-border, #d0d7de);border-radius:6px;box-shadow:0 4px 14px var(--tpw-shadow, rgba(0,0,0,.15));font:13px/1.4 system-ui,-apple-system,'Segoe UI',sans-serif;color:var(--tpw-text, #1f2328)}
.tpw-find[hidden]{display:none}
.tpw-find-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.tpw-find-nav{display:flex;align-items:center;gap:4px;margin-inline-start:auto}
.tpw-find-replace-row{padding-inline-start:24px}
.tpw-find-row[hidden]{display:none}
.tpw-find input{flex:1 1 100px;min-width:0;font:inherit;padding:3px 6px;border:1px solid var(--tpw-field-border, #868e97);border-radius:4px}
.tpw-find input.invalid{border-color:var(--tpw-danger, #cf222e);outline-color:var(--tpw-danger, #cf222e)}
.tpw-find button{font:inherit;min-width:26px;padding:2px 6px;border:1px solid var(--tpw-border, #d0d7de);border-radius:4px;background:var(--tpw-control-bg, #f6f8fa);color:inherit;cursor:pointer}
.tpw-find button:disabled{opacity:.45;cursor:default}
.tpw-find button[aria-pressed=true]{background:var(--tpw-active-bg, #dbe9ff);border-color:var(--tpw-active-border, #5b8def)}
.tpw-find .tpw-find-toggle{min-width:20px;padding:2px 3px;border-color:transparent;background:transparent}
.tpw-find-count{min-width:70px;text-align:end;unicode-bidi:plaintext;color:var(--tpw-text-muted, #57606a);font-size:12px;white-space:nowrap}
.tpw-find-count.invalid{color:var(--tpw-danger, #cf222e)}
.tpw-find-layer{position:absolute;inset:0;pointer-events:none;z-index:1;overflow:hidden}
.tpw-find-rect{position:absolute;background:var(--tpw-find-rect, rgba(255,200,0,.5));border-radius:2px;mix-blend-mode:var(--tpw-find-blend, multiply)}
.tpw-find-rect.current{background:var(--tpw-find-rect-current, rgba(255,130,0,.65))}
@media (pointer:coarse){.tpw-find :is(input,button){min-height:40px}.tpw-find button:not(.tpw-find-toggle){min-width:40px}.tpw-find .tpw-find-toggle{min-width:32px}.tpw-find-replace-row{padding-inline-start:0}}
`;

const HIGHLIGHTS = {
  find: 'background:var(--tpw-find-bg,#ffe58a);color:var(--tpw-find-text,inherit)',
  'find-current': 'background:var(--tpw-find-current,#ff9632);color:var(--tpw-find-current-text,#000);text-decoration:var(--tpw-find-current-line,none)',
};

function button(doc, cls, text, title) {
  const b = doc.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = text;
  b.title = title;
  b.setAttribute('aria-label', title);
  return b;
}

// The bars of each document, the one used last first. All hear every key there.
const bars = new WeakMap();

export class FindBar {
  // `scope` limits which Mod-F presses the bar takes: the whole page by
  // default, or the one editor's root when a page hosts several. Set
  // `highlightApi` false to force the rectangle layer.
  constructor({ container = document.body, scope = document, highlightApi = true } = {}) {
    this.doc = container.ownerDocument;
    this.scope = scope;
    this.useHighlightApi = highlightApi && Highlights.supported(this.doc.defaultView);
    this.options = { matchCase: false, wholeWord: false, regex: false };
    this.view = null;
    this.isOpen = false;
    this.res = null;
    this.index = -1;
    this.stats = { lastSearchMs: 0, lastReplaceMs: 0, lastReplaceCount: 0, searches: 0 };
    this.trial = new Trial(this.doc.defaultView);
    this._compiled = null;
    this._snap = null;
    this._docVersion = 0;
    this._snapVersion = -1;
    this._stale = false;
    // Steps asked for before the search was through.
    this._owed = 0;
    this._origin = 0;
    this._run = null;
    this._timer = 0;
    this._notice = '';
    this._revealToken = 0;
    // Set from a search or a step that asks to show its match until the match
    // is in view. A search that only follows a change to the document takes
    // the place of the one before it, and has to show the match for it.
    this._unrevealed = false;
    // The same for telling a screen reader how many there are.
    this._asked = false;
    this._hooks = [];
    this._layer = null;
    this._build(container);
    this._onKeyDown = this._onKeyDown.bind(this);
    if (!bars.has(this.doc)) bars.set(this.doc, []);
    bars.get(this.doc).push(this);
    this.doc.addEventListener('keydown', this._onKeyDown, true);
    this._onResize = () => this._paint();
    window.addEventListener('resize', this._onResize);
    this._abort = new AbortController();
    // The scroll box's own padding while _makeRoom has its in the place of it.
    this._hostPad = null;
    keepPlaced(this.el, () => this._place(), this._abort.signal);
  }

  _build(container) {
    const d = this.doc;
    const el = d.createElement('div');
    el.className = 'tpw-find';
    el.setAttribute('role', 'search');
    el.setAttribute('aria-label', t('find.label'));
    el.hidden = true;
    const row1 = d.createElement('div');
    row1.className = 'tpw-find-row';
    this.toggleBtn = button(d, 'tpw-find-toggle', '\u25b8', t('find.showReplace'));
    this.toggleBtn.setAttribute('aria-expanded', 'false');
    this.input = d.createElement('input');
    this.input.className = 'tpw-find-input';
    this.input.type = 'text';
    this.input.placeholder = t('find.find');
    this.input.setAttribute('aria-label', t('find.find'));
    this.input.spellcheck = false;
    this.input.autocomplete = 'off';
    const option = (key) => (isMac() ? t(key).replace(/ \(Alt\+.\)$/, '') : t(key));
    this.caseBtn = button(d, 'tpw-find-opt', 'Aa', option('find.matchCase'));
    this.wordBtn = button(d, 'tpw-find-opt', 'ab', option('find.wholeWord'));
    this.regexBtn = button(d, 'tpw-find-opt', '.*', option('find.regex'));
    for (const b of [this.caseBtn, this.wordBtn, this.regexBtn]) b.setAttribute('aria-pressed', 'false');
    this.countEl = d.createElement('span');
    this.countEl.className = 'tpw-find-count';
    this.prevBtn = button(d, 'tpw-find-prev', '\u25b2', t('find.previous'));
    this.nextBtn = button(d, 'tpw-find-next', '\u25bc', t('find.next'));
    this.closeBtn = button(d, 'tpw-find-close', '\u00d7', t('find.close'));
    // In a narrow window these go to the next line together.
    const nav = d.createElement('span');
    nav.className = 'tpw-find-nav';
    nav.append(this.countEl, this.prevBtn, this.nextBtn, this.closeBtn);
    row1.append(this.toggleBtn, this.input, this.caseBtn, this.wordBtn, this.regexBtn, nav);
    const row2 = d.createElement('div');
    row2.className = 'tpw-find-row tpw-find-replace-row';
    row2.hidden = true;
    this.replaceRow = row2;
    row2.addEventListener('focusout', (e) => {
      if (this.view?.readOnly && !row2.contains(e.relatedTarget)) this.setReplaceVisible(false);
    });
    this.replaceInput = d.createElement('input');
    this.replaceInput.className = 'tpw-find-replace';
    this.replaceInput.type = 'text';
    this.replaceInput.placeholder = t('find.replaceWith');
    this.replaceInput.setAttribute('aria-label', t('find.replaceWith'));
    this.replaceInput.spellcheck = false;
    this.replaceInput.autocomplete = 'off';
    this.replaceBtn = button(d, 'tpw-find-replace-one', t('find.replace'), t('find.replaceTitle'));
    this.replaceAllBtn = button(d, 'tpw-find-replace-all', t('find.replaceAll'), t('find.replaceAllTitle'));
    row2.append(this.replaceInput, this.replaceBtn, this.replaceAllBtn);
    el.append(row1, row2);
    container.append(el);
    this.el = el;

    this.input.addEventListener('input', () => {
      this._notice = '';
      this._origin = this.index >= 0 && this.res ? this.res.starts[this.index] : this._origin;
      this._scheduleSearch({ reveal: true });
    });
    for (const [btn, key] of [[this.caseBtn, 'matchCase'], [this.wordBtn, 'wholeWord'], [this.regexBtn, 'regex']]) {
      btn.addEventListener('click', () => this.setOption(key, !this.options[key]));
    }
    this.toggleBtn.addEventListener('click', () => this.setReplaceVisible(this.replaceRow.hidden));
    this.prevBtn.addEventListener('click', () => this.step(-1));
    this.nextBtn.addEventListener('click', () => this.step(1));
    this.closeBtn.addEventListener('click', () => this.close());
    this.replaceBtn.addEventListener('click', () => this.replaceCurrent());
    this.replaceAllBtn.addEventListener('click', () => this.replaceAll());
    // Buttons keep the focus where it was, so clicking Replace in a row does
    // not drop the caret out of the input it came from.
    el.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) e.preventDefault();
    });
  }

  attach(view) {
    this.detach();
    this.view = view;
    this._hooks = [
      view.highlights.define(HIGHLIGHTS, { screen: true }),
      addHook(view, 'onChange', () => this._onDocChange()),
      addHook(view, 'onRender', () => this._paint()),
      // Whoever goes back to the text while a long document is searched is not
      // taken from it to the match that turns up.
      addHook(view, 'onFocus', () => {
        this._dropReveal();
        this._first();
      }),
    ];
    // A panel that opens beside the text moves its corner, and the window is
    // as wide as it was.
    if (typeof ResizeObserver !== 'undefined') {
      const sizes = new ResizeObserver(() => this.isOpen && this._place());
      for (let el = view.root.parentElement; el; el = el.parentElement) sizes.observe(el);
      this._hooks.push(() => sizes.disconnect());
    }
    this._remove = view.use({
      name: 'find',
      readOnlyChanged: () => this._syncReadOnly(),
      // In a narrow window there is room over the text for one thing, and in
      // one less narrow none for what would lie on the bar.
      covers: (v, who) => void (who !== this && (this._covers() || meet(this.el, who.el)) && this.close({ restore: false })),
      destroy: () => this._unbind(),
    });
    this._syncReadOnly();
    this._suggested = suggestionIndexFor(view.editor);
    this._docVersion++;
    if (this.isOpen) this._runSearch({ reveal: false });
    return this;
  }

  detach() {
    const remove = this._remove;
    this._remove = null;
    remove?.();
  }

  // Where the search goes on from. It moves with the text around it, or an edit
  // above would make another match the current one.
  get _origin() {
    const { pos, seq } = this._from;
    return this.view?.mapPositions([pos], seq)?.[0] ?? pos;
  }

  set _origin(pos) {
    this._from = { pos, seq: this.view?.editor.changeSeq() ?? 0 };
  }

  // Searching goes on in a read-only view; replacing is put away, but not from
  // under the hands of who types there.
  _syncReadOnly() {
    const locked = this.view.readOnly;
    const at = activeBy(this.el);
    if (locked && !this.replaceRow.contains(at)) this.setReplaceVisible(false);
    this.toggleBtn.hidden = locked;
    // What stays for who types there shows that it does nothing for now.
    if (locked && (at === this.replaceBtn || at === this.replaceAllBtn)) this.replaceInput.focus();
    this._syncReplaceButtons();
  }

  _syncReplaceButtons() {
    const none = !(Number(this.countEl.dataset.count) > 0) || Boolean(this.view?.readOnly);
    this.replaceBtn.disabled = this.replaceAllBtn.disabled = none;
  }

  _unbind() {
    for (const remove of this._hooks) remove();
    this._hooks = [];
    this._cancel();
    this._research?.();
    this._research = null;
    this._clearHighlights();
    if (this._hostPad) this.view.scroller.style.paddingTop = this._hostPad.style;
    this._hostPad = null;
    this.view = null;
  }

  destroy() {
    this.detach();
    const all = bars.get(this.doc);
    all.splice(all.indexOf(this), 1);
    this.doc.removeEventListener('keydown', this._onKeyDown, true);
    window.removeEventListener('resize', this._onResize);
    this._abort.abort();
    this.trial.dispose();
    this._layer?.remove();
    this.el.remove();
  }

  // The bar is fixed to the window, in the top corner of the text where the
  // lines end: the right one, and the left one of a page read from the right,
  // which has its outline on the right.
  _place() {
    if (!this.view) return;
    const seen = shownBox(this.view.root);
    const page = this.doc.documentElement.clientWidth;
    const width = Math.min(460, page - 2 * GAP, Math.max(280, seen.right - seen.left - 2 * GAP));
    const rtl = this._rtl();
    const side = Math.max(GAP, Math.min((rtl ? seen.left : page - seen.right) + GAP, page - width - GAP));
    const top = Math.max(0, seen.top) + GAP;
    const { style } = this.el;
    const [near, far] = rtl ? ['left', 'right'] : ['right', 'left'];
    Object.assign(style, { top: `${top}px`, [near]: `${side}px`, [far]: 'auto', width: `${width}px` });
    // Around an editor in a dialog that is moved with a transform, it is fixed
    // to the dialog instead of the window.
    const now = this.el.getBoundingClientRect();
    style.top = `${top + top - now.top}px`;
    style[near] = `${side + (rtl ? side - now.left : now.right - (page - side))}px`;
    this._makeRoom();
  }

  _rtl() {
    return getComputedStyle(this.el).direction === 'rtl';
  }

  // How much of a line of the text is free beside the bar.
  _beside() {
    const [bar, text] = [this.el.getBoundingClientRect(), this.view.root.getBoundingClientRect()];
    return this._rtl() ? text.right - bar.right : bar.left - text.left;
  }

  // Whether the bar is as wide as the text.
  _covers() {
    return this.isOpen && Boolean(this.view) && this._beside() < NARROW_PX;
  }

  // In a narrow window the bar covers whole lines, and at the start of the
  // document nothing scrolls them out from under it.
  _makeRoom() {
    const { scroller, root } = this.view ?? {};
    // Where the page itself scrolls, what is above the editor is not ours.
    if (!scroller || scroller === this.doc.scrollingElement) return;
    const text = root.getBoundingClientRect();
    const bar = this.el.getBoundingClientRect();
    // Not from where the bar is: the page around the editor may have scrolled.
    const above = text.top + scroller.scrollTop - scroller.getBoundingClientRect().top;
    const had = parseFloat(getComputedStyle(scroller).paddingTop) || 0;
    const { px, style } = (this._hostPad ??= { px: had, style: scroller.style.paddingTop });
    const need = this.isOpen && this._beside() < NARROW_PX ? Math.round(bar.height + 2 * GAP - (above - had)) : 0;
    if (need > px) {
      if (Math.abs(need - had) > 1) scroller.style.paddingTop = `${need}px`;
      return;
    }
    scroller.style.paddingTop = style;
    this._hostPad = null;
  }

  // --- open and close

  open({ replace } = {}) {
    if (!this.view) return;
    this._first();
    if (this.view.readOnly) replace = undefined;
    ensureStyle(treeOf(this.el), 'tpw-find-style', STYLE);
    const wasOpen = this.isOpen;
    this.isOpen = true;
    this.el.hidden = false;
    if (wasOpen) {
      // Pressing Mod-F again selects the query to type over it, as in
      // every find bar; the matches and the current one stay.
      if (replace !== undefined) this.setReplaceVisible(replace || !this.replaceRow.hidden);
      (replace && this.input.value ? this.replaceInput : this.input).focus();
      (replace && this.input.value ? this.replaceInput : this.input).select();
      return;
    }
    this._place();
    const wide = this._covers();
    this.view._offer('covers', this, (el) => wide || meet(this.el, el));
    if (replace !== undefined) this.setReplaceVisible(replace || !this.replaceRow.hidden);
    const { anchor, head } = this.view.sel;
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    if (to > from && to - from <= MAX_PREFILL) {
      const text = this.view.editor.textContent(from, to);
      if (text.length === to - from && !/[\n\u2028]/.test(text)) this.input.value = text;
    }
    this._origin = from;
    const first = replace && this.input.value ? this.replaceInput : this.input;
    first.focus();
    first.select();
    this._runSearch({ reveal: true });
  }

  close({ restore = true } = {}) {
    if (!this.isOpen) return;
    const view = this.view;
    const res = this.res;
    const i = this.index;
    const usable = res && i >= 0 && !this._searching;
    const target = usable ? [res.starts[i], res.ends[i]] : null;
    this.isOpen = false;
    this.el.hidden = true;
    this._makeRoom();
    this._cancel();
    this._clearHighlights();
    if (!restore || !view) return;
    view.focus();
    if (target) view.setSelection(target[0], target[1]);
  }

  setReplaceVisible(on) {
    this.replaceRow.hidden = !on;
    this._makeRoom();
    this.toggleBtn.textContent = on ? '\u25be' : '\u25b8';
    this.toggleBtn.setAttribute('aria-expanded', String(on));
    this.toggleBtn.title = t(on ? 'find.hideReplace' : 'find.showReplace');
    this.toggleBtn.setAttribute('aria-label', this.toggleBtn.title);
  }

  setOption(key, on) {
    this.options[key] = on;
    const btn = { matchCase: this.caseBtn, wholeWord: this.wordBtn, regex: this.regexBtn }[key];
    btn.setAttribute('aria-pressed', String(on));
    this._notice = '';
    this._scheduleSearch({ reveal: true });
  }

  setQuery(text) {
    this.input.value = text;
    this._notice = '';
    this._scheduleSearch({ reveal: true });
  }

  // --- keys

  _first() {
    bars.get(this.doc).sort((a, b) => (b === this) - (a === this));
  }

  get _wholePage() {
    return this.scope.nodeType === 9;
  }

  // Whether the key was pressed in the part of the page that the bar is for.
  _holds(e) {
    const t = targetBy(e, this.el);
    return this.el.contains(t) || (!this._wholePage && this.scope.contains(t));
  }

  // Of a key pressed in no such part only one bar may hear. A step is for one
  // that is open, and a bar that opens where nobody sees it is no use.
  _handles(e, step) {
    if (this._holds(e)) return true;
    const live = bars.get(this.doc).filter((b) => b.view);
    if (live.some((b) => b._holds(e))) return false;
    const nowhere = targetBy(e, this.el) === this.doc.body;
    const able = live.filter((b) => (nowhere || b._wholePage) && (b.isOpen || !step));
    return this === (able.find((b) => b.view.root.getClientRects().length) ?? able[0]);
  }

  _onKeyDown(e) {
    // Escape and Enter end a composition before they mean anything here.
    if (!this.view || imeKey(e)) return;
    const combos = keyCombos(e);
    const is = (name) => combos.includes(name);
    const step = is('Mod-g') || is('Mod-Shift-g') || e.key === 'F3';
    if (!this._handles(e, step)) return;
    const at = targetBy(e, this.el);
    if (is('Mod-f')) {
      e.preventDefault();
      e.stopPropagation();
      this.open();
    } else if (is('Mod-h') || is('Mod-Shift-h')) {
      e.preventDefault();
      e.stopPropagation();
      this.open({ replace: true });
    } else if (this.isOpen && step) {
      e.preventDefault();
      this.step(e.shiftKey ? -1 : 1);
    } else if (this.isOpen && e.key === 'Escape' && (this.el.contains(at) || this.view.root.contains(at))) {
      e.preventDefault();
      // Whoever is back in the text has a caret of their own there.
      this.close({ restore: this.el.contains(at) });
    } else if (this.isOpen && this.el.contains(at)) {
      this._onBarKey(e, at);
    }
  }

  _onBarKey(e, at) {
    const inFind = at === this.input;
    if (e.altKey && !e.metaKey && !e.ctrlKey) {
      // Option types letters on a Mac: a c with a cedilla, a c with an acute.
      if (isMac()) return;
      const names = { 'Alt-c': 'matchCase', 'Alt-w': 'wholeWord', 'Alt-r': 'regex' };
      const opt = names[keyCombos(e).find((c) => names[c])];
      if (opt) {
        e.preventDefault();
        this.setOption(opt, !this.options[opt]);
      }
    } else if (e.key === 'Enter' && (inFind || at === this.replaceInput)) {
      e.preventDefault();
      if (inFind) this.step(e.shiftKey ? -1 : 1);
      else this.replaceCurrent();
    } else if (inFind && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      this.step(e.key === 'ArrowDown' ? 1 : -1);
    }
  }

  // --- searching

  _onDocChange() {
    this._docVersion++;
    if (!this.isOpen) return;
    this._stale = true;
    this._clearHighlights();
    this._notice = '';
    this._scheduleSearch({ reveal: false });
  }

  _cancel() {
    clearTimeout(this._timer);
    this._timer = 0;
    this._run?.cancel();
    this._run = null;
    this._owed = 0;
    this._dropReveal();
  }

  _dropReveal() {
    this._revealToken++;
    this._unrevealed = false;
  }

  // Whether the results are of another query or document than the current one.
  get _searching() {
    return Boolean(this._stale || this._timer || this._run);
  }

  // Typing in a 10 MB document waits for a pause before it searches again.
  _scheduleSearch(opts) {
    clearTimeout(this._timer);
    this._run?.cancel();
    this._run = null;
    if (opts.reveal) {
      this._owed = 0;
      this._revealToken++;
      this._unrevealed = this._asked = true;
    }
    const big = (this.view?.editor.len() ?? 0) > BIG_DOC_LEN;
    if (!big) {
      this._runSearch(opts);
      return;
    }
    this._timer = setTimeout(() => {
      this._timer = 0;
      this._runSearch(opts);
    }, 150);
  }

  _snapshot() {
    const len = this.view.editor.len();
    if (!this._snap || this._snapVersion !== this._docVersion || this._snap.len !== len) {
      this._snap = new Snapshot(this.view.editor, this._struck());
      this._snapVersion = this._docVersion;
    }
    return this._snap;
  }

  // What is suggested for deletion. While a long document is still being
  // read for suggestions nothing is, and if there was some after all, the
  // search runs again. Otherwise its highlights would go and come back.
  _struck() {
    const index = this._suggested;
    if (!index.update() && !this._research) {
      this._research = index.listen(() => {
        this._research?.();
        this._research = null;
        if (!this.view) return;
        const now = struckRanges(this.view.editor, index.entries);
        if (String(now) !== String(this._struckThen)) this._onDocChange();
      });
    }
    this._struckThen = struckRanges(this.view.editor, index.entries);
    return this._struckThen;
  }

  _runSearch({ reveal = false } = {}) {
    if (!this.view) return;
    if (reveal) this._unrevealed = this._asked = true;
    clearTimeout(this._timer);
    this._timer = 0;
    this._run?.cancel();
    this._run = null;
    const compiled = compileQuery(this.input.value, this.options);
    this._compiled = compiled;
    this._markInvalid(Boolean(compiled.error));
    if (!compiled.re) {
      this.res = null;
      this.index = -1;
      this._stale = false;
      this._owed = 0;
      this._clearHighlights();
      this._updateLabel(compiled.error);
      return;
    }
    const t0 = performance.now();
    const snap = this._snapshot();
    const pacer = new Pacer(8);
    const search = () => runSliced(searchGen(snap, compiled, { pacer }), pacer, (res) => {
      this._run = null;
      this.stats.lastSearchMs = performance.now() - t0;
      this.stats.searches++;
      res.query = this.input.value;
      this.res = res;
      this._stale = false;
      // Set anew, as positions can be moved over so many changes only.
      const from = this._origin;
      this._origin = from;
      this.index = res.starts.length ? lowerBound(res.starts, from) : -1;
      if (this.index < 0 && res.starts.length) this.index = 0;
      const owed = this._owed;
      this._owed = 0;
      if (owed && res.starts.length) {
        this.step(owed);
        return;
      }
      this._updateLabel();
      this._focusBack(activeBy(this.el));
      this._paint();
      if (this.index < 0) this._unrevealed = false;
      else if (this._unrevealed) this._reveal(this.index);
    });
    const tooSlow = () => {
      this._run = null;
      this.res = null;
      this.index = -1;
      this._stale = false;
      this._owed = 0;
      this._clearHighlights();
      this._markInvalid(true);
      this._updateLabel(t('find.slowHint'), t('find.slow'));
    };
    const tried = compiled.regex && needsTrial(compiled.re.source, snap.raw);
    const run = tried ? this.trial.run(snap.raw, compiled.re, search, tooSlow) : search();
    if (!run.finished) {
      this._run = run;
      this.countEl.textContent = t('find.searching');
    }
  }

  _markInvalid(on) {
    this.input.classList.toggle('invalid', on);
    if (on) this.input.setAttribute('aria-invalid', 'true');
    else this.input.removeAttribute('aria-invalid');
  }

  // `error` is what a pattern cannot be read for, or with `label` what else
  // is wrong with it.
  _updateLabel(error = null, label = t('find.invalid')) {
    const c = this.countEl;
    c.classList.toggle('invalid', Boolean(error));
    c.title = error ?? '';
    const n = this.res?.starts.length ?? 0;
    let text;
    if (error) text = label;
    else if (this._notice) text = this._notice;
    else if (!this.input.value) text = '';
    else if (!n) text = t('find.none');
    else text = t(this.res.truncated ? 'find.countMore' : 'find.count', this.index + 1, n);
    c.textContent = text;
    // Told of a search, a step and a replacement the user asked for, not each
    // time the text changes. A query being typed has a moment to go on.
    if (this._asked) this.view.announce(text, { key: 'find', wait: 400 });
    this._asked = false;
    c.dataset.count = String(n);
    c.dataset.index = String(this.index);
    const has = n > 0;
    this.prevBtn.disabled = this.nextBtn.disabled = !has;
    this.replaceBtn.disabled = this.replaceAllBtn.disabled = !has || Boolean(this.view?.readOnly);
  }

  // Puts the focus on `el` when it is in the bar. A button that has nothing
  // left to do is disabled and cannot have it, so the keyboard goes to the
  // query instead of nowhere.
  _focusBack(el) {
    if (el && this.el.contains(el)) (el.disabled ? this.input : el).focus();
  }

  step(dir) {
    // A long document takes a while to search, longer than a fast Enter after
    // the query, and a peer's typing has it searched again.
    if (this._searching) {
      this._owed += dir;
      return;
    }
    const n = this.res?.starts.length ?? 0;
    if (!n) return;
    this.index = (((this.index + dir) % n) + n) % n;
    this._origin = this.res.starts[this.index];
    this._notice = '';
    this._asked = true;
    this._updateLabel();
    this._paint();
    this._reveal(this.index);
  }

  // --- replacing

  replaceCurrent() {
    const view = this.view;
    const res = this.res;
    if (!view || view.readOnly || !res || this.index < 0 || this._searching) return false;
    const s = res.starts[this.index];
    const e = res.ends[this.index];
    const snap = this._snap;
    // The snapshot predates any edit the view made behind the bar's back,
    // so confirm the match is still there before replacing it.
    if (view.editor.text(s, e) !== snap.full.slice(s, e)) {
      this._docVersion++;
      this._runSearch({ reveal: true });
      return false;
    }
    const text = replacementAt(snap, this._compiled, s, this.replaceInput.value);
    const focused = activeBy(this.el);
    view.command((ctx) => {
      this._origin = replaceRange(ctx, s, e, text, snap);
      return { anchor: this._origin, head: this._origin };
    }, 'replace');
    this._docVersion++;
    this._notice = '';
    this._runSearch({ reveal: true });
    this._focusBack(focused);
    return true;
  }

  replaceAll() {
    const view = this.view;
    if (view?.readOnly) return 0;
    const compiled = compileQuery(this.input.value, this.options);
    if (!view || !compiled.re) return 0;
    const template = this.replaceInput.value;
    const t0 = performance.now();
    const struck = this._suggested.update() ? this._suggested.entries : scanSuggestions(view.editor);
    const res = drain(searchGen(new Snapshot(view.editor, struckRanges(view.editor, struck)), compiled, { limit: Infinity, template }));
    const n = res.starts.length;
    if (!n) return 0;
    const focused = activeBy(this.el);
    view.command((ctx, from, to, sel) => replaceMatches(ctx, res, template, sel), 'replace');
    this.stats.lastReplaceMs = performance.now() - t0;
    this.stats.lastReplaceCount = n;
    this._docVersion++;
    this._origin = 0;
    this._notice = t('find.replaced', n);
    this._asked = true;
    this._runSearch({ reveal: false });
    this._focusBack(focused);
    return n;
  }

  // --- highlights

  _clearHighlights() {
    this.view?.highlights.delete('find');
    this.view?.highlights.delete('find-current');
    if (this._layer) this._layer.textContent = '';
  }

  // Ranges for the matches inside the rendered leaves only; the rest of a
  // virtualized document has no DOM to mark, and they are painted when
  // scrolling renders them.
  _paint() {
    if (!this.isOpen || !this.view || !this.res || this._stale) {
      this._clearHighlights();
      return;
    }
    const { starts, ends } = this.res;
    const regular = [];
    let current = null;
    let lo = 0;
    for (const leaf of this.view.leaves) {
      lo = lowerBound(starts, leaf.start);
      if (lo < 0) break;
      const leafEnd = leaf.start + leaf.len;
      for (let k = lo; k < starts.length && starts[k] <= leafEnd; k++) {
        const r = this.view.highlights.rangeOf(starts[k], ends[k]);
        if (!r) continue;
        if (k === this.index) current = r;
        else if (regular.length < MAX_PAINTED) regular.push(r);
      }
      if (regular.length >= MAX_PAINTED && current) break;
    }
    if (this.useHighlightApi) {
      this.view.highlights.set('find', regular, 2);
      this.view.highlights.set('find-current', current ? [current] : [], 3);
    } else {
      this._paintLayer(regular, current);
    }
  }

  _paintLayer(regular, current) {
    const page = this.view.root.parentElement;
    if (!this._layer || this._layer.parentElement !== page) {
      this._layer?.remove();
      this._layer = this.doc.createElement('div');
      this._layer.className = 'tpw-find-layer';
      this._layer.setAttribute('aria-hidden', 'true');
      page.append(this._layer);
      // A table that scrolls sideways moves its matches under their boxes.
      this.view.root.addEventListener('scroll', () => this._paint(), { signal: this._abort.signal, capture: true, passive: true });
    }
    const layer = this._layer;
    layer.textContent = '';
    const base = layer.getBoundingClientRect();
    const frag = this.doc.createDocumentFragment();
    const add = (range, isCurrent) => {
      for (const whole of range.getClientRects()) {
        const r = clipToTable(range.commonAncestorContainer, whole);
        if (!r) continue;
        const d = this.doc.createElement('div');
        d.className = isCurrent ? 'tpw-find-rect current' : 'tpw-find-rect';
        d.style.cssText = `left:${r.left - base.left}px;top:${r.top - base.top}px;width:${r.width}px;height:${r.height}px`;
        frag.append(d);
      }
    };
    for (const r of regular) add(r, false);
    if (current) add(current, true);
    layer.append(frag);
  }

  // --- scrolling to a match

  // Brings match `i` into view without touching the editor's selection:
  // moving the selection would pull focus out of the find input while the
  // user is still typing. A match in a block the view has not rendered is
  // reached by scrolling to the height map's estimate for its block, which
  // renders the window around it, then correcting against the real rect.
  async _reveal(i) {
    const token = ++this._revealToken;
    const view = this.view;
    const sc = view?.scroller;
    if (!sc || !this.res) return;
    this._unrevealed = true;
    const { starts, ends } = this.res;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    for (let attempt = 0; attempt < 8; attempt++) {
      if (token !== this._revealToken || !this.isOpen || !this.res || this.res.starts !== starts) return;
      const box = shownBox(view.root);
      const range = this.view.highlights.rangeOf(starts[i], ends[i]);
      const rect = range?.getClientRects()[0];
      if (rect && rect.height) {
        scrollTableTo(range.startContainer, rect);
        // The find bar floats over the top right of the page, so a match
        // there counts as hidden.
        const margin = 48;
        const head = Math.max(margin, this.el.getBoundingClientRect().bottom - box.top + 8);
        if (rect.top >= box.top + head && rect.bottom <= box.bottom - margin) {
          this._unrevealed = false;
          return;
        }
        const before = sc.scrollTop;
        sc.scrollTop += (rect.top + rect.bottom - (box.top + head) - box.bottom) / 2;
        if (sc.scrollTop === before) {
          // An editor that grows with its text has the page scroll instead.
          view._scrollIntoView({ top: rect.top - head, bottom: rect.bottom + margin });
          this._unrevealed = false;
          return;
        }
      } else {
        const hm = view._heights;
        const idx = view.editor.blockAt(starts[i]);
        const rootTop = view.root.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop;
        const y = hm ? hm.yOfBlock(idx) : (starts[i] / Math.max(1, view.editor.len())) * view.root.offsetHeight;
        sc.scrollTop = Math.max(0, rootTop + y - (box.bottom - box.top) / 2);
      }
      await frame();
      await frame();
    }
    if (token === this._revealToken) this._unrevealed = false;
  }
}
