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
  toggleMark, setAlign, indent, toggleListKind, setBlockStyle, setStyle, clearFormatting,
} from './formatting.js';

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

const mod = () => (typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? '') ? '\u2318' : 'Ctrl+');

const MARK_BUTTONS = [
  ['bold', MARK_BOLD, 'Bold', '<b>B</b>', 'B'],
  ['italic', MARK_ITALIC, 'Italic', '<i>I</i>', 'I'],
  ['underline', MARK_UNDERLINE, 'Underline', '<u>U</u>', 'U'],
  ['strike', MARK_STRIKE, 'Strikethrough', '<s>S</s>', 'Shift+X'],
  ['sub', MARK_SUB, 'Subscript', '<span>x<sub>2</sub></span>', ','],
  ['sup', MARK_SUP, 'Superscript', '<span>x<sup>2</sup></span>', '.'],
  ['code', MARK_CODE, 'Inline code', '&lt;/&gt;', null],
];

// The styles the select offers; the hidden ones only label a block that
// already has that kind.
const STYLES = [
  [0, 'Normal text'], [1, 'Heading 1'], [2, 'Heading 2'], [3, 'Heading 3'], [7, 'Quote'], [8, 'Code'],
  [4, 'Heading 4', true], [5, 'Heading 5', true], [6, 'Heading 6', true],
  [BULLET, 'Bulleted list', true], [ORDERED, 'Numbered list', true], [TASK, 'Checklist', true],
];

export const TEXT_COLORS = [
  ['#000000', 'Black'], ['#434343', 'Dark grey'], ['#999999', 'Grey'], ['#cc0000', 'Red'], ['#e69138', 'Orange'],
  ['#bf9000', 'Dark yellow'], ['#38761d', 'Green'], ['#134f5c', 'Teal'], ['#1155cc', 'Blue'], ['#674ea7', 'Purple'],
  ['#a64d79', 'Magenta'], ['#ffffff', 'White'],
];

export const HIGHLIGHT_COLORS = [
  ['#ffff00', 'Yellow'], ['#fce5cd', 'Light orange'], ['#fff2cc', 'Light yellow'], ['#d9ead3', 'Light green'],
  ['#d0e0e3', 'Light teal'], ['#c9daf8', 'Light blue'], ['#d9d2e9', 'Light purple'], ['#f4cccc', 'Light red'],
  ['#00ffff', 'Cyan'], ['#ff00ff', 'Pink'],
];

export const FONTS = ['Arial', 'Georgia', 'Times New Roman', 'Courier New', 'Verdana', 'Trebuchet MS'];
export const SIZES = ['8pt', '9pt', '10pt', '11pt', '12pt', '14pt', '18pt', '24pt', '30pt', '36pt'];

const ALIGNS = [['left', 'Align left', 'L'], ['center', 'Center', 'E'], ['right', 'Align right', 'R'], ['justify', 'Justify', 'J']];
const LISTS = [['bullet', BULLET, 'Bulleted list', '8'], ['ordered', ORDERED, 'Numbered list', '7'], ['task', TASK, 'Checklist', '9']];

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
    host.classList.add('wg-fmt-toolbar');
    host.setAttribute('role', 'group');
    host.setAttribute('aria-label', 'Text formatting');
    this._build();
    host.addEventListener('keydown', (e) => this._onKeyDown(e));
    // A press on the row itself, or on a disabled button (see dom.css), must
    // not take focus from the text.
    (host.closest('.toolbar') ?? host).addEventListener('mousedown', (e) => {
      if (!e.target.closest('button, select, input, a')) e.preventDefault();
    });
    // A palette closes when the user presses anywhere else.
    this.doc.addEventListener('mousedown', (e) => {
      if (this.openPalette && !this.openPalette.wrap.contains(e.target)) this._closePalette();
      if (!this.more.menu.hidden && !this.more.wrap.contains(e.target)) this._toggleMore(false);
    });
    // Fonts load after the first layout and change the controls' widths.
    this.doc.fonts?.ready?.then(() => this.layoutOverflow());
    this.layoutOverflow();
  }

  attach(view) {
    this.view = view;
    // Tab belongs to the document, so the toolbar is reached the way
    // CKEditor 5 does it.
    view.use({ name: 'format-toolbar', keymap: { 'Alt-F10': () => this.focus() } });
    this.update();
  }

  focus() {
    this._controls()[0]?.focus();
    return true;
  }

  _controls() {
    return [...this.host.querySelectorAll('select, button')].filter((c) => !c.disabled && !c.closest('[hidden]'));
  }

  // Arrow keys move between controls, Escape goes back to the text.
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
    if ((e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') || t.nodeName === 'SELECT' || t.closest('.wg-tb-palette')) return;
    const list = this._controls().filter((c) => !c.closest('.wg-tb-palette'));
    const i = list.indexOf(t);
    if (i < 0) return;
    e.preventDefault();
    list[(i + (e.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length].focus();
  }

  _button(cmd, label, html, shortcut, run) {
    const b = this.doc.createElement('button');
    b.type = 'button';
    b.dataset.cmd = cmd;
    b.innerHTML = html;
    b.setAttribute('aria-label', label);
    b.title = shortcut ? `${label} (${mod()}${shortcut})` : label;
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => {
      if (!this.view) return;
      run();
      this._after();
    });
    this.buttons[cmd] = b;
    return b;
  }

  // Controls live in groups so the overflow menu moves a whole group at
  // once and a group never splits across the row and the menu.
  _group(name) {
    const g = this.doc.createElement('span');
    g.className = 'wg-tb-group';
    g.dataset.group = name;
    this.groups.push(g);
    return g;
  }

  _after() {
    // A palette opened from inside the menu lives in it, so keep both.
    if (!this.openPalette) this._toggleMore(false);
    if (this.linkUi?.mode === 'form') return;
    this.view.focus();
    this.update();
  }

  _build() {
    const doc = this.doc;
    this.groups = [];
    const select = doc.createElement('select');
    select.dataset.cmd = 'style';
    select.setAttribute('aria-label', 'Paragraph style');
    select.title = 'Paragraph style';
    for (const [kind, label, hidden] of STYLES) {
      const o = doc.createElement('option');
      o.value = String(kind);
      o.textContent = label;
      if (hidden) o.hidden = true;
      select.appendChild(o);
    }
    select.addEventListener('change', () => {
      if (!this.view) return;
      setBlockStyle(this.view, Number(select.value));
      this._after();
    });
    this.styleSelect = select;
    this.fontSelect = this._valueSelect('font', 'Font', FONTS.map((f) => [f, f]), 'Default font');
    this.sizeSelect = this._valueSelect('size', 'Font size', SIZES.map((v) => [v, v.replace('pt', '')]), 'Size');
    this._group('style').appendChild(select);
    this._group('font').append(this.fontSelect, this.sizeSelect);

    const marks = this._group('marks');
    for (const [cmd, bit, label, html, key] of MARK_BUTTONS) {
      const b = this._button(cmd, label, html, key, () => toggleMark(this.view, bit));
      b.dataset.bit = String(bit);
      b.setAttribute('aria-pressed', 'false');
      marks.appendChild(b);
    }

    const link = this._button('link', 'Insert link', ICONS.link, 'K', () => this.linkUi?.open());
    link.setAttribute('aria-pressed', 'false');
    this._group('insert').append(
      link,
      this._palette('color', 'Text colour', '<span class="wg-tb-glyph">A</span>', TEXT_COLORS, 'Automatic'),
      this._palette('highlight', 'Highlight colour', ICONS.highlight, HIGHLIGHT_COLORS, 'None'),
    );

    const aligns = this._group('align');
    for (const [align, label, key] of ALIGNS) {
      const b = this._button(`align-${align}`, label, ICONS[align], `Shift+${key}`, () => setAlign(this.view, align));
      b.setAttribute('aria-pressed', 'false');
      aligns.appendChild(b);
    }
    const lists = this._group('lists');
    for (const [name, kind, label, key] of LISTS) {
      const b = this._button(`list-${name}`, label, ICONS[name], `Shift+${key}`, () => toggleListKind(this.view, kind));
      b.setAttribute('aria-pressed', 'false');
      lists.appendChild(b);
    }
    lists.append(
      this._button('outdent', 'Decrease indent', ICONS.outdent, '[', () => indent(this.view, -1)),
      this._button('indent', 'Increase indent', ICONS.indent, ']', () => indent(this.view, 1)),
    );
    this._group('clear').appendChild(this._button('clear', 'Clear formatting', ICONS.clear, '\\', () => clearFormatting(this.view)));

    this._buildOverflow();
  }

  // The "more" button and its menu come last in the row. layoutOverflow()
  // moves trailing groups into the menu until the rest fit, and back out
  // when the row grows. The menu holds the real controls, not copies, so
  // update() and the key handling need no second code path.
  _buildOverflow() {
    const doc = this.doc;
    const wrap = doc.createElement('span');
    wrap.className = 'wg-tb-more';
    wrap.hidden = true;
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.dataset.cmd = 'more';
    btn.className = 'wg-tb-more-btn';
    btn.setAttribute('aria-label', 'More formatting options');
    btn.title = 'More';
    btn.setAttribute('aria-haspopup', 'true');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = icon('<circle cx="3" cy="8" r="1.1" fill="currentColor"/><circle cx="8" cy="8" r="1.1" fill="currentColor"/><circle cx="13" cy="8" r="1.1" fill="currentColor"/>');
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', () => this._toggleMore());
    const menu = doc.createElement('div');
    menu.className = 'wg-tb-more-menu';
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', 'More formatting options');
    menu.hidden = true;
    wrap.append(btn, menu);
    this.more = { wrap, btn, menu };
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
    this.more.btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  // Puts every group back in the row, measures, then moves the groups that
  // do not fit (plus room for the button) into the menu. Whole groups only,
  // so nothing wraps mid-group.
  layoutOverflow() {
    const { wrap, menu } = this.more;
    const avail = this.host.clientWidth;
    if (!avail) return;
    const open = !menu.hidden;
    this.host.insertBefore(wrap, null);
    for (const g of this.groups) this.host.insertBefore(g, wrap);
    wrap.hidden = true;
    const gap = parseFloat(getComputedStyle(this.host).columnGap) || 0;
    const widths = this.groups.map((g) => g.offsetWidth);
    const total = widths.reduce((a, w) => a + w, 0) + gap * (widths.length - 1);
    let keep = this.groups.length;
    if (total > avail) {
      wrap.hidden = false;
      const room = avail - wrap.offsetWidth - gap;
      let used = 0;
      keep = 0;
      while (keep < widths.length && used + widths[keep] + (keep ? gap : 0) <= room) {
        used += widths[keep] + (keep ? gap : 0);
        keep++;
      }
    }
    for (let i = keep; i < this.groups.length; i++) menu.appendChild(this.groups[i]);
    this.overflowCount = this.groups.length - keep;
    if (!this.overflowCount) {
      wrap.hidden = true;
      this._toggleMore(false);
    } else if (!open) {
      this._toggleMore(false);
    }
  }

  // Font and size: '' is the document default and removes the mark. A
  // value the list lacks (from a paste or a peer) shows as its own entry.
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

  _showValue(select, value) {
    if (this.doc.activeElement === select) return;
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

  // A swatch button with a fixed palette under it.
  _palette(key, label, glyph, colors, noneLabel) {
    const doc = this.doc;
    const wrap = doc.createElement('span');
    wrap.className = 'wg-tb-picker';
    const btn = this._button(key, label, `${glyph}<span class="wg-tb-bar"></span>`, null, () => this._togglePalette(pal));
    btn.setAttribute('aria-haspopup', 'true');
    btn.setAttribute('aria-expanded', 'false');
    const menu = doc.createElement('div');
    menu.className = 'wg-tb-palette';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', label);
    menu.hidden = true;
    const choose = (value) => {
      this._closePalette();
      this._toggleMore(false);
      if (!this.view) return;
      setStyle(this.view, key, value);
      this.view.focus();
      this.update();
    };
    const none = doc.createElement('button');
    none.type = 'button';
    none.className = 'wg-swatch-none';
    none.textContent = noneLabel;
    none.dataset.value = '';
    none.setAttribute('role', 'menuitem');
    none.addEventListener('mousedown', (e) => e.preventDefault());
    none.addEventListener('click', () => choose(null));
    menu.appendChild(none);
    for (const [value, name] of colors) {
      const s = doc.createElement('button');
      s.type = 'button';
      s.className = 'wg-swatch';
      s.dataset.value = value;
      s.style.backgroundColor = value;
      s.title = name;
      s.setAttribute('aria-label', name);
      s.setAttribute('role', 'menuitem');
      s.addEventListener('mousedown', (e) => e.preventDefault());
      s.addEventListener('click', () => choose(value));
      menu.appendChild(s);
    }
    menu.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        this._closePalette();
        this.view?.focus();
      }
    });
    wrap.append(btn, menu);
    const pal = { wrap, btn, menu };
    return wrap;
  }

  _togglePalette(pal) {
    const open = this.openPalette === pal;
    this._closePalette();
    if (open) return;
    pal.menu.hidden = false;
    pal.btn.setAttribute('aria-expanded', 'true');
    this.openPalette = pal;
  }

  _closePalette() {
    const pal = this.openPalette;
    if (!pal) return;
    pal.menu.hidden = true;
    pal.btn.setAttribute('aria-expanded', 'false');
    this.openPalette = null;
  }

  // Reflects the selection. Cheap enough to call on every selection change:
  // a few O(log n) core lookups.
  update() {
    const view = this.view;
    if (!view) return;
    const marks = view.activeMarks();
    const st = formatState(view.index, view.editor, view.getSelection(), view.stickyAttrs, view.selectionRanges());
    const press = (b, on) => {
      if (!b) return;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.classList.toggle('active', on);
    };
    for (const [cmd, bit] of MARK_BUTTONS) press(this.buttons[cmd], !!(marks & bit));
    for (const [align] of ALIGNS) press(this.buttons[`align-${align}`], st.align === align);
    for (const [name, kind] of LISTS) press(this.buttons[`list-${name}`], st.kind === kind);
    press(this.buttons.link, !!st.link);
    if (this.doc.activeElement !== this.styleSelect) {
      const v = String(st.kind);
      this.styleSelect.value = STYLES.some(([k]) => String(k) === v) ? v : '0';
    }
    this.buttons.outdent.disabled = st.indent === 0;
    const { undo, redo } = this.historyButtons;
    if (undo) undo.disabled = !view.canUndo();
    if (redo) redo.disabled = !view.canRedo();
    this._showValue(this.fontSelect, st.font);
    this._showValue(this.sizeSelect, st.size);
    this._bar('color', safeColor(st.color) ?? '#000000');
    this._bar('highlight', safeColor(st.highlight) ?? 'transparent');
  }

  _bar(key, color) {
    const bar = this.buttons[key]?.querySelector('.wg-tb-bar');
    if (bar && bar.style.backgroundColor !== color) bar.style.backgroundColor = color;
    this.buttons[key]?.setAttribute('data-current', color);
  }
}
