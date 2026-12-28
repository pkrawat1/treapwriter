// The special characters: a dialog with the characters a keyboard lacks, in
// groups and by name, those used lately first.
import { insertText } from './commands.js';
import { imeKey, sideStep } from './keymap.js';
import { boxOf, keepPlaced, placeBy } from './place.js';
import { t } from './phrases.js';

const GROUPS = [
  ['symbols.punctuation', 'symbols.punctuationNames'],
  ['symbols.currency', 'symbols.currencyNames'],
  ['symbols.maths', 'symbols.mathsNames'],
  ['symbols.arrows', 'symbols.arrowsNames'],
  ['symbols.greek', 'symbols.greekNames'],
  ['symbols.latin', 'symbols.latinNames'],
];
const MAX_RECENT = 18;
const SPACE = '\u00a0';

const wordsOf = (text) => text.toLowerCase().split(/[\s,]+/).filter(Boolean);

function charsOf(lines) {
  const out = [];
  for (const line of lines.split('\n')) {
    const [, code, name] = /^\s*([0-9a-f]+)\s+(.+)$/i.exec(line) ?? [];
    if (code) out.push({ char: String.fromCodePoint(parseInt(code, 16)), code: code.toUpperCase().padStart(4, '0'), name });
  }
  return out;
}

// Whether each word of the search starts a word of the name. The character
// itself and its code find it too.
function matches({ char, code, words }, query, asked) {
  if (query === char || query.toUpperCase().replace(/^U\+/, '') === code) return true;
  return asked.every((w) => words.some((x) => x.startsWith(w)));
}

// Types `text` as the keyboard does: in the format at the caret, over what is
// selected, and as a suggestion while suggesting. One step to undo.
export function typeText(view, text) {
  if (view.readOnly) return false;
  view.getSelection();
  // Over selected cells it goes into one of them, as a typed letter.
  if (view.cells.active) return view.cells.beforeInput({ inputType: 'insertText', data: text });
  return view.command((ctx, from, to) => insertText(ctx, from, to, text, view.stickyMarks ?? -1, view.stickyAttrs ?? undefined), 'edit');
}

export class SymbolPicker {
  constructor(host) {
    this.host = host;
    this.view = null;
    // The characters used lately, the last one first. A host may keep them and
    // put them back.
    this.recent = [];
    this.el = null;
    this._abort = new AbortController();
  }

  attach(view) {
    this.detach();
    this.view = view;
    const undefine = view.highlights.define({ 'symbol-pending': 'background:var(--tpw-comment-pending,rgba(26,86,219,.22))' }, { screen: true });
    this._remove = view.use({
      name: 'symbols',
      readOnlyChanged: (v, on) => on && this.close(),
      destroy: () => {
        this.close();
        undefine();
        this.view = null;
      },
    });
  }

  detach() {
    const remove = this._remove;
    this._remove = null;
    remove?.();
  }

  destroy() {
    this.detach();
    this._abort.abort();
    this.el?.remove();
  }

  get isOpen() {
    return Boolean(this.el && !this.el.hidden);
  }

  open() {
    const { view } = this;
    if (!view || view.readOnly) return false;
    if (!this.el) this._build();
    this.input.value = '';
    this._fillRecent();
    this.el.hidden = false;
    this._find();
    this.grid.scrollTop = 0;
    this._place();
    this._paint();
    this.input.focus();
    return true;
  }

  close() {
    if (!this.isOpen) return;
    const inside = this.el.contains(this.el.getRootNode().activeElement);
    this.el.hidden = true;
    this.view.highlights.delete('symbol-pending');
    if (inside) this.view.focus();
  }

  _build() {
    const doc = this.host.ownerDocument;
    const make = (tag, className, into, attrs = {}) => {
      const el = doc.createElement(tag);
      el.className = className;
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      into.append(el);
      return el;
    };
    this.el = make('div', 'tpw-symbols', this.host, { contenteditable: 'false', role: 'dialog', 'aria-label': t('symbols.label') });
    this.el.hidden = true;
    this.input = make('input', 'tpw-symbols-search', this.el, {
      type: 'text', placeholder: t('symbols.search'), 'aria-label': t('symbols.search'), autocomplete: 'off', spellcheck: 'false',
    });
    // Firefox has Tab stop at what scrolls.
    this.grid = make('div', 'tpw-symbols-grid', this.el, { tabindex: '-1' });
    this.none = make('p', 'tpw-symbols-none', this.el);
    this.none.textContent = t('symbols.none');
    // What the pointer or the keyboard is at. A screen reader has it from the
    // button.
    this.name = make('div', 'tpw-symbols-name', this.el, { 'aria-hidden': 'true' });
    this.items = new Map();
    this.groups = ['symbols.recent', ...GROUPS.map(([label]) => label)].map((label) => {
      const el = make('div', 'tpw-symbols-group', this.grid, { role: 'group', 'aria-label': t(label) });
      make('div', 'tpw-symbols-head', el, { 'aria-hidden': 'true' }).textContent = t(label);
      return { el, buttons: make('div', 'tpw-symbols-buttons', el) };
    });
    this.made = new Map();
    GROUPS.forEach(([, names], k) => {
      for (const item of charsOf(t(names))) {
        item.words = wordsOf(item.name);
        if (!this.items.has(item.char)) this.items.set(item.char, item);
        this.groups[k + 1].buttons.append(this._button(item));
      }
    });

    // The focus stays where it is for a click.
    this.el.addEventListener('mousedown', (e) => e.target !== this.input && e.preventDefault());
    this.grid.addEventListener('click', (e) => this._choose(this.made.get(e.target.closest('button'))));
    for (const type of ['mouseover', 'focusin']) this.grid.addEventListener(type, (e) => this._show(this.made.get(e.target.closest('button'))));
    this.input.addEventListener('input', () => this._find(true));
    this.el.addEventListener('keydown', (e) => this._onKeyDown(e));
    // As with the form for a link, going on in the text puts it away, and going
    // to another window does not.
    this.el.addEventListener('focusout', (e) => {
      if (this.isOpen && doc.hasFocus() && !this.el.contains(e.relatedTarget)) this.close();
    });
    keepPlaced(this.el, () => this._place(), this._abort.signal);
  }

  _button(item) {
    const b = this.el.ownerDocument.createElement('button');
    b.type = 'button';
    b.tabIndex = -1;
    b.textContent = item.char === SPACE ? '\u2423' : item.char;
    b.setAttribute('aria-label', item.name);
    b.title = item.name;
    this.made.set(b, item);
    return b;
  }

  _fillRecent() {
    const { buttons } = this.groups[0];
    for (const b of buttons.children) this.made.delete(b);
    const known = this.recent.map((char) => this.items.get(char)).filter(Boolean);
    buttons.replaceChildren(...known.slice(0, MAX_RECENT).map((item) => this._button(item)));
  }

  _find(say = false) {
    const query = this.input.value.trim();
    const asked = wordsOf(query);
    let n = 0;
    this.groups.forEach(({ el, buttons }, k) => {
      let some = false;
      for (const b of buttons.children) {
        // A character is not found twice.
        b.hidden = Boolean(query) && (k === 0 || !matches(this.made.get(b), query, asked));
        if (!b.hidden) n++;
        some ||= !b.hidden;
      }
      el.hidden = !some;
    });
    this.none.hidden = n > 0;
    const first = this._shown()[0];
    this._stopAt(first);
    // What Enter in the field types.
    this._show(query ? this.made.get(first) : null);
    if (say && query) this.view.announce(n === 0 ? t('symbols.none') : n === 1 ? t('symbols.foundOne') : t('symbols.found', n), { key: 'symbols' });
  }

  _shown() {
    return [...this.grid.querySelectorAll('button:not([hidden])')].filter((b) => !b.closest('.tpw-symbols-group').hidden);
  }

  _show(item) {
    if (item === undefined) return;
    this.name.textContent = item ? `${item.name} (U+${item.code})` : '';
  }

  _stopAt(b) {
    const old = this.grid.querySelector('[tabindex="0"]');
    if (old && old !== b) old.tabIndex = -1;
    if (b) b.tabIndex = 0;
  }

  _choose(item) {
    const { view } = this;
    if (!item || !view) return;
    this.recent = [item.char, ...this.recent.filter((c) => c !== item.char)].slice(0, MAX_RECENT);
    this.close();
    typeText(view, item.char);
  }

  // The browser stops showing the selection once the field has the focus.
  _paint() {
    const { from, to } = this._range();
    const range = from < to ? this.view.highlights.rangeOf(from, to) : null;
    if (range) this.view.highlights.set('symbol-pending', [range], 1);
  }

  _range() {
    const { anchor, head } = this.view.getSelection();
    return { from: Math.min(anchor, head), to: Math.max(anchor, head) };
  }

  _place() {
    if (!this.isOpen) return;
    const { from, to } = this._range();
    const box = boxOf(this.view, from, to);
    if (box) placeBy(this.el, box, { within: this.host });
  }

  _onKeyDown(e) {
    if (imeKey(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.close();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const shown = this._shown();
    if (e.target === this.input) {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (this.input.value.trim()) this._choose(this.made.get(shown[0]));
      } else if (e.key === 'ArrowDown' && shown.length) {
        e.preventDefault();
        this._goTo(shown[0]);
      }
      return;
    }
    const k = shown.indexOf(e.target);
    if (k < 0) return;
    const by = sideStep(e, this.grid);
    let to;
    if (by) to = shown[k + by] ?? shown[k];
    else if (e.key === 'Home') to = shown[0];
    else if (e.key === 'End') to = shown.at(-1);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') to = this._across(shown, k, e.key === 'ArrowDown' ? 1 : -1);
    else if (e.key.length === 1 && e.key !== ' ') {
      // A letter goes on with the search.
      this.input.focus();
      return;
    } else return;
    e.preventDefault();
    this._goTo(to);
  }

  _goTo(b) {
    if (b !== this.input) this._stopAt(b);
    b.focus();
  }

  // The button above or below, or the field over the first row.
  _across(shown, k, by) {
    const at = shown[k].getBoundingClientRect();
    let row = null;
    let best = shown[k];
    let off = Infinity;
    for (let i = k + by; i >= 0 && i < shown.length; i += by) {
      const box = shown[i].getBoundingClientRect();
      if (Math.abs(box.top - at.top) < 2) continue;
      row ??= box.top;
      if (Math.abs(box.top - row) >= 2) break;
      if (Math.abs(box.left - at.left) < off) [best, off] = [shown[i], Math.abs(box.left - at.left)];
    }
    return row === null && by < 0 ? this.input : best;
  }
}
