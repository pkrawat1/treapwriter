// Word-style formatting toolbar for the DOM view. It builds its controls
// into a host element, drives the view through formatting.js and reflects
// the selection on update(): pressed marks, the focus block's style,
// alignment and list kind, and the current colours. Every control keeps
// focus and the selection in the document, so a click formats what the
// user had selected.
import { MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE } from '../canvas/layout.js';
import { MARK_STRIKE, MARK_SUB, MARK_SUP, TASK, safeColor } from './format.js';
import { formatState } from './format-commands.js';
import {
  setAlign, indent, toggleListKind, setBlockStyle, setStyle, clearFormatting,
} from './formatting.js';
import { addBar, NEAR } from './bars.js';
import { isMac, sideStep } from './keymap.js';
import { keepPlaced, placeBy } from './place.js';
import { TEXT_COLORS, HIGHLIGHT_COLORS, SIZES } from './palettes.js';
import { t } from './phrases.js';
import { activeBy, targetBy } from './tree.js';

const BULLET = 9;
const ORDERED = 10;

const icon = (body) => `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const lines = (d) => icon(`<path d="${d}"/>`);

const ICONS = {
  left: lines('M2 3h12M2 6.5h8M2 10h12M2 13.5h8'),
  center: lines('M2 3h12M4 6.5h8M2 10h12M4 13.5h8'),
  right: lines('M2 3h12M6 6.5h8M2 10h12M6 13.5h8'),
  justify: lines('M2 3h12M2 6.5h12M2 10h12M2 13.5h12'),
  bullet: icon('<path d="M6.5 4h7.5M6.5 8h7.5M6.5 12h7.5"/><circle cx="3" cy="4" r=".9" fill="currentColor"/><circle cx="3" cy="8" r=".9" fill="currentColor"/><circle cx="3" cy="12" r=".9" fill="currentColor"/>'),
  ordered: icon('<path d="M6.5 4h7.5M6.5 8h7.5M6.5 12h7.5M2.2 2.8l1-.6v3.6M2 9.6c.3-.7 1.9-.7 1.9.3 0 .8-1.9 1.4-1.9 2.3h2"/>'),
  task: icon('<rect x="1.8" y="2.3" width="3.4" height="3.4" rx=".6"/><path d="M2.4 11.4l1 1 1.6-2M7.5 4h6.5M7.5 11.5h6.5"/>'),
  outdent: lines('M2 3h12M7 6.5h7M7 10h7M2 13.5h12M4.5 6.3 2.5 8.2l2 1.9'),
  indent: lines('M2 3h12M7 6.5h7M7 10h7M2 13.5h12M2.5 6.3l2 1.9-2 1.9'),
  link: lines('M6.6 9.4l2.8-2.8M7.2 4.6l1.1-1.1a2.6 2.6 0 0 1 3.7 3.7l-1.1 1.1M8.8 11.4l-1.1 1.1a2.6 2.6 0 0 1-3.7-3.7l1.1-1.1'),
  clear: lines('M3.5 3h8M7.5 3 5.6 13M2.5 13.5 13.5 2.5'),
  highlight: lines('M9.5 2.5l3 3-5.5 5.5H4v-3zM2.5 13.5h5'),
};

// A control's tooltip with its shortcut: withShortcut('Bold', 'B').
export const withShortcut = (label, key) => `${label} (${isMac() ? '\u2318' : 'Ctrl+'}${key})`;

const MARK_BUTTONS = [
  ['bold', MARK_BOLD, 'toolbar.bold', '<b>B</b>', 'B'],
  ['italic', MARK_ITALIC, 'toolbar.italic', '<i>I</i>', 'I'],
  ['underline', MARK_UNDERLINE, 'toolbar.underline', '<u>U</u>', 'U'],
  ['strike', MARK_STRIKE, 'toolbar.strike', '<s>S</s>', 'Shift+X'],
  ['sub', MARK_SUB, 'toolbar.sub', '<span>x<sub>2</sub></span>', ','],
  ['sup', MARK_SUP, 'toolbar.sup', '<span>x<sup>2</sup></span>', '.'],
  ['code', MARK_CODE, 'toolbar.code', '&lt;/&gt;', null],
];

// The styles the select offers, and ones that only label a block that
// already has that kind.
const STYLES = [
  [0, 'style.normal'], [1, 'style.heading', 1], [2, 'style.heading', 2], [3, 'style.heading', 3], [7, 'style.quote'], [8, 'style.code'],
];
const LABEL_ONLY_STYLES = [
  [4, 'style.heading', 4], [5, 'style.heading', 5], [6, 'style.heading', 6],
  [BULLET, 'style.bullet'], [ORDERED, 'style.ordered'], [TASK, 'style.task'],
];

export { TEXT_COLORS, HIGHLIGHT_COLORS, SIZES };
export const FONTS = ['Arial', 'Georgia', 'Times New Roman', 'Courier New', 'Verdana', 'Trebuchet MS'];

const ALIGNS = [
  ['left', 'toolbar.alignLeft', 'L'], ['center', 'toolbar.alignCenter', 'E'], ['right', 'toolbar.alignRight', 'R'], ['justify', 'toolbar.alignJustify', 'J'],
];
const LISTS = [['bullet', BULLET, 'style.bullet', '8'], ['ordered', ORDERED, 'style.ordered', '7'], ['task', TASK, 'style.task', '9']];

// The groups a narrow row keeps, the most used first. A host's own groups go
// into the menu before any of these.
const KEEP = ['marks', 'lists', 'style', 'script', 'insert', 'align', 'font'];

export class FormatToolbar {
  // `undo` and `redo` are the host's own buttons, which sit outside this
  // toolbar: the host wires their clicks, and update() disables whichever has
  // nothing to do.
  constructor(host, { linkUi = null, undo = null, redo = null } = {}) {
    this.host = host;
    this.view = null;
    this.linkUi = linkUi;
    this.historyButtons = { undo, redo };
    this.doc = host.ownerDocument;
    this.buttons = {};
    this.items = [];
    this.addedGroups = new Set();
    // Aborting it takes off every listener outside the toolbar's own elements.
    this._abort = new AbortController();
    const { signal } = this._abort;
    host.classList.add('tpw-fmt-toolbar');
    host.setAttribute('role', 'group');
    host.setAttribute('aria-label', t('toolbar.label'));
    this._build();
    host.addEventListener('keydown', (e) => this._onKeyDown(e), { signal });
    // A press on the row itself, or on a disabled button (see dom.css), must
    // not take focus from the text.
    (host.closest('.tpw-toolbar') ?? host).addEventListener('mousedown', (e) => {
      if (!e.target.closest('button, select, input, a')) e.preventDefault();
    }, { signal });
    // A palette closes when the user presses anywhere else.
    this.doc.addEventListener('mousedown', (e) => {
      const at = targetBy(e, host);
      if (this.openPalette && !this.openPalette.wrap.contains(at)) this._closePalette();
      if (!this.more.menu.hidden && !this.more.wrap.contains(at)) this._toggleMore(false);
    }, { signal });
    // One opened with the mouse leaves the focus in the text, where Escape has
    // to put it away all the same.
    this.doc.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || host.contains(targetBy(e, host)) || (!this.openPalette && this.more.menu.hidden)) return;
      e.preventDefault();
      e.stopPropagation();
      if (this.openPalette) this._closePalette();
      else this._toggleMore(false);
    }, { capture: true, signal });
    // Fonts load after the first layout and change the controls' widths.
    this.doc.fonts?.ready?.then(() => this.layoutOverflow());
    this.layoutOverflow();
  }

  attach(view) {
    this.detach();
    this.view = view;
    // Tab belongs to the document.
    const removeBar = addBar(view, this.host, NEAR.toolbar, () => this.focus());
    const remove = view.use({
      name: 'format-toolbar',
      readOnlyChanged: () => this.update(),
      destroy: () => {
        this.view = null;
      },
    });
    this._remove = () => {
      removeBar();
      remove();
    };
    this.update();
  }

  detach() {
    const remove = this._remove;
    this._remove = null;
    remove?.();
  }

  destroy() {
    this.detach();
    this._abort.abort();
    this._resize?.disconnect();
    for (const el of [...this.groups, this.more.wrap]) el.remove();
    this.host.classList.remove('tpw-fmt-toolbar');
    this.host.removeAttribute('role');
    this.host.removeAttribute('aria-label');
  }

  // Adds a button and returns a function that takes it out again.
  //
  //   id         unique; the button's data-cmd
  //   group      an existing group (style, font, marks, insert, align, lists,
  //              clear) or a new one, which goes after them
  //   label      accessible name, already translated
  //   title      tooltip, the label by default (see withShortcut)
  //   icon       trusted HTML for the button's face; the label by default
  //   run(view)  the click. Focus goes back to the text afterwards, unless
  //              run moved it somewhere else, such as into a dialog.
  //   pressedTwice   a second press soon after means something, so the More
  //              menu stays open for it
  //   isActive(view, state)   makes the button a toggle (aria-pressed)
  //   isEnabled(view, state)  a read-only view disables the button anyway,
  //              unless the item has `whenLocked`
  //   menu       instead of run: the choices the button opens, as an array
  //              of { id, label, icon, run, isActive, isEnabled } or a
  //              function (view) => array, called each time it opens
  //
  // `state` is formatState() for the selection plus `marks`, computed once
  // per update for all items.
  addItem(spec) {
    return this._addItem(spec, spec.menu && ((el) => this._fillMenu(el, spec.menu)));
  }

  focus() {
    const first = this._controls()[0];
    first?.focus();
    return Boolean(first);
  }

  _controls() {
    return [...this.host.querySelectorAll('select, button')].filter((c) => !c.disabled && !c.closest('[hidden]'));
  }

  // Left and Right move between controls, Escape goes back to the text. A
  // select keeps Up and Down: some browsers would change its value with all
  // four, and a change goes back to the text.
  _onKeyDown(e) {
    const t = e.target;
    if (e.key === 'Escape' && !this.openPalette) {
      e.preventDefault();
      if (!this.more.menu.hidden) {
        this._toggleMore(false);
        this.more.btn.focus();
      } else {
        this.view?.focus();
      }
      return;
    }
    const by = sideStep(e, this.host);
    if (!by || t.closest('.tpw-tb-palette')) return;
    const list = this._controls().filter((c) => !c.closest('.tpw-tb-palette'));
    const i = list.indexOf(t);
    if (i < 0) return;
    e.preventDefault();
    list[(i + by + list.length) % list.length].focus();
  }

  // `fill(el)` draws what the button opens, for a button that opens
  // something.
  _addItem({ id, group, label, title = label, icon: face, run, isActive, isEnabled, pressedTwice, whenLocked = false }, fill) {
    if (this.buttons[id]) throw new Error(`The toolbar already has an item "${id}"`);
    const btn = this.doc.createElement('button');
    btn.type = 'button';
    btn.dataset.cmd = id;
    if (face) btn.innerHTML = face;
    else btn.textContent = label;
    btn.setAttribute('aria-label', label);
    btn.title = title;
    if (isActive) btn.setAttribute('aria-pressed', 'false');
    const item = { id, btn, el: btn, isActive, isEnabled, whenLocked };
    const popup = fill ? this._popup(item, label, fill) : null;
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', (e) => {
      if (!this.view) return;
      const focused = this._active();
      // A click without a pointer came from the keyboard.
      if (popup) this._togglePalette(popup, e.detail === 0);
      else run(this.view);
      this._after(focused, pressedTwice);
    });
    this.buttons[id] = btn;
    this.items.push(item);
    let g = this.groups.find((x) => x.dataset.group === group);
    if (!g) {
      g = this._group(group ?? id);
      if (this.more) {
        this.addedGroups.add(g);
        this.host.insertBefore(g, this.more.wrap);
      }
    }
    g.appendChild(item.el);
    this._itemsChanged();
    return () => {
      const at = this.items.indexOf(item);
      if (at < 0) return;
      this.items.splice(at, 1);
      delete this.buttons[id];
      if (popup && this.openPalette === popup) this._closePalette();
      item.el.remove();
      if (!g.childElementCount && this.addedGroups.delete(g)) {
        this.groups.splice(this.groups.indexOf(g), 1);
        g.remove();
      }
      this._itemsChanged();
    };
  }

  // While the constructor is still building there is nothing to lay out.
  _itemsChanged() {
    if (!this.more) return;
    this.layoutOverflow();
    this.update();
  }

  // Controls live in groups so the overflow menu moves a whole group at
  // once and a group never splits across the row and the menu.
  _group(name) {
    const g = this.doc.createElement('span');
    g.className = 'tpw-tb-group';
    g.dataset.group = name;
    this.groups.push(g);
    return g;
  }

  _active() {
    return activeBy(this.host, this.view?.root);
  }

  // `focused` is what had focus before the command ran.
  _after(focused = null, stays = false) {
    // What is open in the menu lives in it, so keep both.
    if (this.openPalette) return;
    if (!stays) this._toggleMore(false);
    const at = this._active();
    const moved = at !== focused && at !== this.doc.body && !this.host.contains(at) && !this.view?.root.contains(at);
    if (at && focused && moved) return;
    this.view?.focus();
    this.update();
  }

  _build() {
    const doc = this.doc;
    this.groups = [];
    const select = doc.createElement('select');
    select.dataset.cmd = 'style';
    select.setAttribute('aria-label', t('toolbar.style'));
    select.title = t('toolbar.style');
    for (const [kind, key, level] of [...STYLES, ...LABEL_ONLY_STYLES]) {
      const o = doc.createElement('option');
      o.value = String(kind);
      o.textContent = t(key, level);
      o.hidden = !STYLES.some(([k]) => k === kind);
      select.appendChild(o);
    }
    select.addEventListener('change', () => {
      if (!this.view) return;
      setBlockStyle(this.view, Number(select.value));
      this._after();
    });
    this.styleSelect = select;
    this.fontSelect = this._valueSelect('font', t('toolbar.font'), FONTS.map((f) => [f, f]), t('toolbar.fontDefault'));
    this.sizeSelect = this._valueSelect('size', t('toolbar.size'), SIZES.map((v) => [v, v.replace('pt', '')]), t('toolbar.sizeDefault'));
    this._group('style').appendChild(select);
    this._group('font').append(this.fontSelect, this.sizeSelect);

    const add = (id, group, key, face, shortcut, rest) => {
      const label = t(key);
      this.addItem({ id, group, label, title: shortcut ? withShortcut(label, shortcut) : label, icon: face, ...rest });
    };
    for (const [id, bit, key, face, shortcut] of MARK_BUTTONS) {
      add(id, ['sub', 'sup', 'code'].includes(id) ? 'script' : 'marks', key, face, shortcut, { run: (view) => view.toggleMark(bit), isActive: (view, st) => Boolean(st.marks & bit) });
      this.buttons[id].dataset.bit = String(bit);
    }
    add('link', 'insert', 'toolbar.link', ICONS.link, 'K', { run: () => this.linkUi?.open(), isActive: (view, st) => Boolean(st.link), isEnabled: (view, st) => st.links });
    this._colorItem('color', 'toolbar.color', '<span class="tpw-tb-glyph">A</span>', TEXT_COLORS, 'toolbar.colorNone');
    this._colorItem('highlight', 'toolbar.highlight', ICONS.highlight, HIGHLIGHT_COLORS, 'toolbar.highlightNone');
    for (const [align, key, shortcut] of ALIGNS) {
      add(`align-${align}`, 'align', key, ICONS[align], `Shift+${shortcut}`, {
        run: (view) => setAlign(view, align), isActive: (view, st) => st.align === align && !st.mixed.has('align'),
      });
    }
    for (const [name, kind, key, shortcut] of LISTS) {
      add(`list-${name}`, 'lists', key, ICONS[name], `Shift+${shortcut}`, {
        run: (view) => toggleListKind(view, kind), isActive: (view, st) => st.kind === kind && !st.mixed.has('kind'),
      });
    }
    add('outdent', 'lists', 'toolbar.outdent', ICONS.outdent, '[', { run: (view) => indent(view, -1), isEnabled: (view, st) => st.outdents });
    add('indent', 'lists', 'toolbar.indent', ICONS.indent, ']', { run: (view) => indent(view, 1) });
    add('clear', 'clear', 'toolbar.clear', ICONS.clear, '\\', { run: (view) => clearFormatting(view) });

    this._buildOverflow();
  }

  // The "more" button and its menu come last in the row. layoutOverflow()
  // moves trailing groups into the menu until the rest fit, and back out
  // when the row grows. The menu holds the real controls, not copies, so
  // update() and the key handling need no second code path.
  _buildOverflow() {
    const doc = this.doc;
    const wrap = doc.createElement('span');
    wrap.className = 'tpw-tb-more';
    wrap.hidden = true;
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.dataset.cmd = 'more';
    btn.className = 'tpw-tb-more-btn';
    btn.setAttribute('aria-label', t('toolbar.moreLabel'));
    btn.title = t('toolbar.more');
    btn.setAttribute('aria-haspopup', 'true');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = icon('<circle cx="3" cy="8" r="1.1" fill="currentColor"/><circle cx="8" cy="8" r="1.1" fill="currentColor"/><circle cx="13" cy="8" r="1.1" fill="currentColor"/>');
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', () => this._toggleMore());
    const menu = doc.createElement('div');
    menu.className = 'tpw-tb-more-menu';
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', t('toolbar.moreLabel'));
    menu.hidden = true;
    wrap.append(btn, menu);
    this.more = { wrap, btn, menu };
    keepPlaced(menu, () => this._placeMore(), this._abort.signal);
    this.host.append(...this.groups, wrap);
    this.overflowCount = 0;
    if (typeof ResizeObserver !== 'undefined') {
      let width = -1;
      this._resize = new ResizeObserver(() => {
        if (this.host.clientWidth === width) return;
        width = this.host.clientWidth;
        this.layoutOverflow();
      });
      this._resize.observe(this.host);
    }
  }

  _toggleMore(open = this.more.menu.hidden) {
    this._closePalette();
    this.more.menu.hidden = !open;
    if (open) this._placeMore();
    this.more.btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  _placeMore() {
    placeBy(this.more.menu, this.more.btn.getBoundingClientRect(), { gap: 4, end: true });
  }

  // Puts every group back in the row, measures, then moves what does not fit
  // (plus room for the button) into the menu, the least used first. Whole
  // groups only, so nothing wraps mid-group.
  layoutOverflow() {
    const { wrap, menu } = this.more;
    const avail = this.host.clientWidth;
    if (!avail || this._abort.signal.aborted) return;
    const open = !menu.hidden;
    const held = this._active();
    const palette = this.openPalette;
    this.host.insertBefore(wrap, null);
    for (const g of this.groups) this.host.insertBefore(g, wrap);
    wrap.hidden = true;
    const gap = parseFloat(getComputedStyle(this.host).columnGap) || 0;
    const widths = this.groups.map((g) => g.offsetWidth);
    // Controls the page put in the row itself stay in it, so they take room.
    const others = [...this.host.children].filter((el) => el !== wrap && !this.groups.includes(el));
    const total = [...widths, ...others.map((el) => el.offsetWidth)].reduce((a, w) => a + w, 0) + gap * (widths.length + others.length - 1);
    const out = new Set();
    if (total > avail) {
      wrap.hidden = false;
      let over = total - (avail - wrap.offsetWidth - gap);
      const rank = (i) => (KEEP.indexOf(this.groups[i].dataset.group) + 1 || KEEP.length + 1) * widths.length + i;
      for (const i of widths.map((_, k) => k).sort((a, b) => rank(b) - rank(a))) {
        if (over <= 0) break;
        out.add(this.groups[i]);
        over -= widths[i] + gap;
      }
    }
    for (const g of this.groups) if (out.has(g)) menu.appendChild(g);
    this.overflowCount = out.size;
    wrap.hidden = !this.overflowCount;
    // What is in use stays open and keeps the focus, in the row or in the menu.
    const used = menu.contains(held) || menu.contains(palette?.wrap ?? null);
    menu.hidden = !this.overflowCount || !(open || used);
    this.more.btn.setAttribute('aria-expanded', String(!menu.hidden));
    if (!menu.hidden) this._placeMore();
    if (palette) this._placePalette();
    if (this.host.contains(held) && this._active() !== held) held.focus({ preventScroll: true });
  }

  // Font and size: '' is the document default and removes the mark. A
  // value the list lacks (from a paste or a peer) shows as its own entry. A
  // selection with several shows none: a browser reports only a choice that
  // changes what the list shows, so each has to be there to pick.
  _valueSelect(key, label, options, defaultLabel) {
    const doc = this.doc;
    const select = doc.createElement('select');
    select.dataset.cmd = key;
    select.setAttribute('aria-label', label);
    select.title = label;
    for (const [value, text] of [['', defaultLabel], ...options]) {
      const o = doc.createElement('option');
      o.value = value;
      o.textContent = text;
      select.appendChild(o);
    }
    select.addEventListener('change', () => {
      if (!this.view) return;
      setStyle(this.view, key, select.value || null);
      this._after();
    });
    return select;
  }

  _showValue(select, value, mixed) {
    if (this._active() === select) return;
    if (mixed) {
      select.selectedIndex = -1;
      return;
    }
    const v = value ?? '';
    let extra = select.querySelector('option[data-extra]');
    const known = [...select.options].some((o) => o.value === v && !o.hasAttribute('data-extra'));
    if (!known) {
      if (!extra) {
        extra = this.doc.createElement('option');
        extra.dataset.extra = '';
        select.appendChild(extra);
      }
      extra.value = v;
      extra.textContent = v.replace(/pt$/, '');
    } else if (extra) {
      extra.remove();
    }
    select.value = v;
  }

  // Wraps an item's button with what it opens.
  _popup(item, label, fill) {
    const wrap = this.doc.createElement('span');
    wrap.className = 'tpw-tb-picker';
    const menu = this.doc.createElement('div');
    menu.className = 'tpw-tb-palette';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', label);
    menu.hidden = true;
    menu.addEventListener('keydown', (e) => this._onPaletteKey(e, menu));
    // Tab goes on from it.
    menu.addEventListener('focusout', (e) => {
      if (e.relatedTarget && !menu.contains(e.relatedTarget) && this.openPalette?.menu === menu) this._closePalette();
    });
    item.btn.setAttribute('aria-haspopup', 'true');
    item.btn.setAttribute('aria-expanded', 'false');
    wrap.append(item.btn, menu);
    keepPlaced(menu, () => this._placePalette(), this._abort.signal);
    item.el = wrap;
    return { wrap, btn: item.btn, menu, fill };
  }

  // Up, Down, Home and End walk the choices, and Left and Right those that lie
  // side by side. Escape goes back to the button.
  _onPaletteKey(e, menu) {
    if (e.key === 'Escape') {
      const { btn } = this.openPalette;
      e.preventDefault();
      e.stopPropagation();
      this._closePalette();
      btn.focus();
      return;
    }
    const list = [...menu.querySelectorAll('button:not(:disabled)')];
    const at = list.indexOf(e.target);
    const next = (at + 1) % list.length;
    const before = (at <= 0 ? list.length : at) - 1;
    const grid = !menu.classList.contains('tpw-tb-menu');
    const by = grid ? sideStep(e, menu) : 0;
    const to = by ? (by > 0 ? next : before) : { ArrowDown: next, ArrowUp: before, Home: 0, End: list.length - 1 }[e.key];
    if (to === undefined || !list.length) return;
    e.preventDefault();
    list[to].focus();
  }

  // One entry of an open popup. `run` acts with the popup already closed.
  _choice(menu, className, label, run) {
    const b = this.doc.createElement('button');
    b.type = 'button';
    b.className = className;
    b.tabIndex = -1;
    b.setAttribute('role', 'menuitem');
    b.setAttribute('aria-label', label);
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => {
      this._closePalette();
      const focused = this._active();
      if (this.view) run(this.view);
      this._after(focused);
    });
    menu.appendChild(b);
    return b;
  }

  _fillMenu(menu, spec) {
    menu.classList.add('tpw-tb-menu');
    const { view } = this;
    const state = this._state();
    for (const c of typeof spec === 'function' ? spec(view) : spec) {
      const b = this._choice(menu, 'tpw-tb-choice', c.label, (v) => c.run(v));
      b.dataset.choice = c.id;
      if (c.icon) b.innerHTML = c.icon;
      // Read from its own first letter in a page read from the right, where
      // the dots that end some would come first (see dom.css).
      const words = this.doc.createElement('bdi');
      words.textContent = c.label;
      b.append(words);
      if (c.isActive) {
        b.setAttribute('role', 'menuitemcheckbox');
        b.setAttribute('aria-checked', String(Boolean(c.isActive(view, state))));
      }
      b.disabled = c.isEnabled ? !c.isEnabled(view, state) : false;
    }
  }

  // A swatch button with a fixed palette under it.
  _colorItem(key, labelKey, glyph, colors, noneKey) {
    this._addItem({ id: key, group: 'insert', label: t(labelKey), icon: `${glyph}<span class="tpw-tb-bar"></span>` }, (menu) => {
      const state = this._state();
      const now = state.mixed.has(key) ? null : (state[key] ?? '').toLowerCase();
      const colour = (className, label, value) => {
        const b = this._choice(menu, className, label, (view) => setStyle(view, key, value || null));
        b.setAttribute('role', 'menuitemradio');
        b.setAttribute('aria-checked', String(now === value));
        return b;
      };
      const none = colour('tpw-swatch-none', t(noneKey), '');
      none.textContent = t(noneKey);
      none.dataset.value = '';
      for (const [value, nameKey] of colors) {
        const s = colour('tpw-swatch', t(nameKey), value);
        s.dataset.value = value;
        s.style.backgroundColor = value;
        s.title = t(nameKey);
      }
    });
  }

  _togglePalette(pal, focusFirst) {
    const open = this.openPalette === pal;
    this._closePalette();
    if (open) return;
    pal.menu.textContent = '';
    pal.fill(pal.menu);
    pal.menu.hidden = false;
    pal.btn.setAttribute('aria-expanded', 'true');
    this.openPalette = pal;
    this._placePalette();
    if (focusFirst) pal.menu.querySelector('button:not(:disabled)')?.focus();
  }

  _placePalette() {
    const { btn, menu } = this.openPalette;
    placeBy(menu, btn.getBoundingClientRect(), { gap: 2 });
  }

  _closePalette() {
    const pal = this.openPalette;
    if (!pal) return;
    pal.menu.hidden = true;
    pal.btn.setAttribute('aria-expanded', 'false');
    this.openPalette = null;
  }

  _state() {
    const { view } = this;
    return { marks: view.activeMarks(), ...formatState(view.index, view.editor, view.getSelection(), view.stickyAttrs, view.selectionRanges()) };
  }

  // Reflects the selection. Cheap enough to call on every selection change:
  // a few O(log n) core lookups.
  update() {
    const view = this.view;
    if (!view) return;
    const st = this._state();
    const locked = view.readOnly;
    const some = this.items.some((item) => item.whenLocked);
    if (locked && !some && !this.more.menu.hidden) this._toggleMore(false);
    else if (locked && !this.items.some((item) => item.whenLocked && item.btn === this.openPalette?.btn)) this._closePalette();
    for (const { btn, isActive, isEnabled, whenLocked } of this.items) {
      if (isActive) {
        const on = Boolean(isActive(view, st));
        btn.setAttribute('aria-pressed', String(on));
        btn.classList.toggle('active', on);
      }
      btn.disabled = (locked && !whenLocked) || (isEnabled ? !isEnabled(view, st) : false);
    }
    for (const c of [this.styleSelect, this.fontSelect, this.sizeSelect]) c.disabled = locked;
    this.more.btn.disabled = locked && !some;
    if (this._active() !== this.styleSelect) {
      const v = String(st.kind);
      if (st.mixed.has('kind')) this.styleSelect.selectedIndex = -1;
      else this.styleSelect.value = [...this.styleSelect.options].some((o) => o.value === v) ? v : '0';
    }
    const { undo, redo } = this.historyButtons;
    if (undo) undo.disabled = !view.canUndo();
    if (redo) redo.disabled = !view.canRedo();
    this._showValue(this.fontSelect, st.font, st.mixed.has('font'));
    this._showValue(this.sizeSelect, st.size, st.mixed.has('size'));
    this._bar('color', safeColor(st.color) ?? '#000000');
    this._bar('highlight', safeColor(st.highlight) ?? 'transparent');
  }

  _bar(key, color) {
    const bar = this.buttons[key]?.querySelector('.tpw-tb-bar');
    if (bar && bar.style.backgroundColor !== color) bar.style.backgroundColor = color;
    this.buttons[key]?.setAttribute('data-current', color);
  }
}
