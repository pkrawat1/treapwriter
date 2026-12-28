// The dialog for paper, margins, header and footer, and the commands behind
// it. How the document keeps them is in page-setup.js.
//
// A page setup is not a suggestion: there is no text to mark, and Word does
// not track one either. In suggest mode it changes at once, as it does when
// editing.
import { changed, changedKeys, defaults, describe, LINES, MARGINS, marginsFit, PAPERS, paperName, setupOf, SIDES, TWIPS_PER_CM } from '../page-setup.js';
import { cleanText, FIELDS } from '../page-text.js';
import { wordPages } from '../export/docx-setup.js';
import { putOver } from './place.js';
import { activeBy } from './tree.js';
import { pageLocale, t } from './phrases.js';

// The names of what page-setup.js and page-text.js have, in the order they show.
const PRESET_NAMES = {
  default: 'page.marginsDefault', normal: 'page.marginsNormal', narrow: 'page.marginsNarrow', moderate: 'page.marginsModerate',
  wide: 'page.marginsWide', custom: 'page.marginsCustom',
};
const SIDE_NAMES = ['page.top', 'page.right', 'page.bottom', 'page.left'];
const PART_NAMES = ['page.left', 'page.center', 'page.right'];
const FIELD_NAMES = { page: 'page.fieldPage', pages: 'page.fieldPages', title: 'page.fieldTitle', date: 'page.fieldDate' };

const setupNow = (view) => setupOf(view.editor) ?? defaults();

function write(view, was, now) {
  const keys = changedKeys(was, now);
  if (!keys.length) return false;
  const done = view.command((ctx) => {
    for (const [key, value] of keys) ctx.editor.setBlockAttrAt(0, key, value, ctx.author, ctx.now());
  }, 'page');
  if (done) view.announce(t('page.changed'), { key: 'page' });
  return done;
}

export const getPageSetup = (view) => describe(setupNow(view));

export function setPageSetup(view, changes) {
  const was = setupNow(view);
  return write(view, was, changed(was, changes));
}

// Whether margin boxes are printed, by whether the browser keeps the rule for
// one. Asking CSS.supports is no use, as it knows of no at-rules.
export function printsHeaders(win = window) {
  try {
    const sheet = new win.CSSStyleSheet();
    sheet.replaceSync('@page{@top-left{content:"x"}}');
    return sheet.cssRules[0].cssText.includes('@top-left');
  } catch {
    return false;
  }
}

// Where paper is measured in inches. A page that only says "en" leaves it to
// the browser's own language.
function usesInches() {
  try {
    const page = new Intl.Locale(pageLocale() ?? navigator.language);
    const own = navigator.languages.map((l) => new Intl.Locale(l)).find((l) => l.language === page.language && l.region);
    return ['US', 'LR', 'MM'].includes(page.region ?? own?.region ?? page.maximize().region);
  } catch {
    return false;
  }
}

const open = new WeakMap(); // view -> its dialog

// False where nobody can type.
export function openPageSetup(view) {
  if (view.readOnly || view._destroyed) return false;
  if (!open.has(view)) open.set(view, new PageSetupDialog(view, () => open.delete(view)));
  return true;
}

class PageSetupDialog {
  constructor(view, closed) {
    this.view = view;
    this.closed = closed;
    const inches = usesInches();
    this.unit = inches ? 1440 : TWIPS_PER_CM;
    this.unitName = t(inches ? 'page.inch' : 'page.cm');
    this.was = setupNow(view);
    this.build();
    // A lock, or the end of the view, closes it.
    this.off = view.use({ name: 'page-setup', readOnlyChanged: (v, on) => on && this.close(), destroy: () => this.close() });
    putOver(this.el, view.root);
    this.el.showModal();
    // Chrome gives it to the part that scrolls, where there is one.
    this.paper.focus();
  }

  make(tag, into, props = {}, attrs = {}) {
    const el = Object.assign(this.view.doc.createElement(tag), props);
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    into?.append(el);
    return el;
  }

  // A control under its name.
  field(into, name, tag = 'input', props = {}, attrs = {}) {
    const label = this.make('label', into, { className: 'tpw-page-field' });
    this.make('span', label, { textContent: name });
    return this.make(tag, label, { className: 'tpw-page-input', ...props }, attrs);
  }

  group(into, name) {
    const set = this.make('fieldset', into);
    this.make('legend', set, { textContent: name });
    return set;
  }

  choice(select, value, text) {
    this.make('option', select, { value, textContent: text });
  }

  number(twips) {
    const n = twips / this.unit;
    try {
      return n.toLocaleString(pageLocale(), { maximumFractionDigits: 2, useGrouping: false, numberingSystem: 'latn' });
    } catch {
      return String(Math.round(n * 100) / 100);
    }
  }

  build() {
    const { was } = this;
    this.el = this.make('dialog', null, { className: 'tpw-page-dialog' }, { 'aria-label': t('page.label') });
    // The language and direction of the editor, which is not always the page's.
    this.el.dir = this.view.doc.defaultView.getComputedStyle(this.view.root.parentNode).direction;
    this.el.addEventListener('close', () => this.close());
    const form = this.make('form', this.el, { noValidate: true });
    this.make('h2', form, { textContent: t('page.label') });
    const body = this.make('div', form, { className: 'tpw-page-body' });

    const top = this.make('div', body, { className: 'tpw-page-row' });
    this.paper = this.field(top, t('page.paper'), 'select');
    for (const [name, size] of Object.entries(PAPERS)) this.choice(this.paper, name, `${name} (${this.sizeText(size)})`);
    const named = paperName(was.size);
    // One that a file brought.
    if (!named) this.choice(this.paper, 'own', this.sizeText(was.size));
    this.paper.value = named ?? 'own';
    const turn = this.make('div', this.group(top, t('page.orientation')), { className: 'tpw-page-row' });
    this.turn = [['portrait', 'page.portrait'], ['landscape', 'page.landscape']].map(([name, phrase]) => {
      const label = this.make('label', turn, { className: 'tpw-page-check' });
      const input = this.make('input', label, { type: 'radio', name: 'tpw-page-turn', value: name, checked: (name === 'landscape') === was.landscape });
      label.append(t(phrase));
      return input;
    });

    const margins = this.group(body, t('page.marginsIn', this.unitName));
    this.preset = this.make('select', margins, { className: 'tpw-page-input' }, { 'aria-label': t('page.margins') });
    for (const [name, phrase] of Object.entries(PRESET_NAMES)) this.choice(this.preset, name, t(phrase));
    const sides = this.make('div', margins, { className: 'tpw-page-sides' });
    this.sides = SIDES.map((side, i) => {
      const input = this.field(sides, t(SIDE_NAMES[i]), 'input', { type: 'text', inputMode: 'decimal', autocomplete: 'off', value: this.number(was.margins[side]) });
      input.addEventListener('input', () => this.showPreset());
      return input;
    });
    this.preset.addEventListener('change', () => {
      const picked = MARGINS[this.preset.value];
      if (picked) SIDES.forEach((side, i) => (this.sides[i].value = this.number(picked[side])));
    });
    this.showPreset();

    this.lines = {};
    const word = wordPages(this.view.editor.page?.());
    const line = (into, name, phrase) => {
      const set = this.group(into, t(phrase));
      // Left is left on paper, whatever way the page around the dialog reads.
      const row = this.make('div', set, { className: 'tpw-page-row', dir: 'ltr' });
      this.lines[name] = PART_NAMES.map((part, i) => {
        const input = this.field(row, t(part), 'input', { type: 'text', autocomplete: 'off', dir: 'auto', value: was[name][i] });
        input.addEventListener('focus', () => (this.into = input));
        return input;
      });
      const shown = word?.rich.includes(name) && was[name].every((text, i) => text === word.setup[name][i]);
      if (shown) this.describedBy(set, t('page.replaces'));
    };
    line(body, 'header', 'page.header');
    line(body, 'footer', 'page.footer');
    [, this.into] = this.lines.footer;

    const insert = this.make('div', body, { className: 'tpw-page-insert' }, { role: 'group', 'aria-label': t('page.insert') });
    this.make('span', insert, { textContent: `${t('page.insert')}:` }, { 'aria-hidden': 'true' });
    for (const name of FIELDS) {
      const button = this.make('button', insert, { type: 'button', textContent: t(FIELD_NAMES[name]) }, { 'data-field': name });
      button.addEventListener('click', () => this.insert(`{${name}}`));
    }
    this.describedBy(insert, t('page.fieldHint'));

    const check = this.make('label', body, { className: 'tpw-page-check' });
    this.first = this.make('input', check, { type: 'checkbox', checked: was.differentFirst });
    check.append(t('page.differentFirst'));
    const first = this.make('div', body, { className: 'tpw-page-first', hidden: !was.differentFirst });
    this.first.addEventListener('change', () => {
      first.hidden = !this.first.checked;
      if (first.contains(this.into)) this.into = this.lines.footer[1];
    });
    this.describedBy(first, t('page.firstHint'));
    line(first, 'firstHeader', 'page.firstHeader');
    line(first, 'firstFooter', 'page.firstFooter');

    this.start = this.field(this.make('div', body, { className: 'tpw-page-row' }), t('page.firstNumber'), 'input', { type: 'text', inputMode: 'numeric', autocomplete: 'off', value: String(was.firstNumber) });
    this.start.classList.add('tpw-page-number');
    if (!printsHeaders(this.view.doc.defaultView)) this.make('p', body, { className: 'tpw-page-hint', textContent: t('page.noBoxes') });

    this.error = this.make('p', form, { className: 'tpw-page-error' }, { role: 'alert' });
    const ends = this.make('div', form, { className: 'tpw-page-ends' });
    this.make('button', ends, { type: 'button', textContent: t('page.cancel') }).addEventListener('click', () => this.close());
    this.make('button', ends, { type: 'submit', className: 'tpw-page-apply', textContent: t('page.apply') });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      this.apply();
    });
    // The editor and the page have keys of their own, and none is for in here.
    this.el.addEventListener('keydown', (e) => e.stopPropagation());
  }

  describedBy(el, text) {
    const hint = this.make('p', el, { className: 'tpw-page-hint', textContent: text, id: `tpw-page-hint-${++hints}` });
    el.setAttribute('aria-describedby', hint.id);
  }

  sizeText([w, h]) {
    return t('page.paperSize', this.number(w), this.number(h), this.unitName);
  }

  // What the side `i` has, in twips. A value nobody touched is what it was,
  // and not that value rounded to what is shown.
  margin(i) {
    const text = this.sides[i].value.trim().replace(',', '.');
    const before = this.was.margins[SIDES[i]];
    if (this.sides[i].value === this.number(before)) return before;
    const preset = MARGINS[this.preset.value]?.[SIDES[i]];
    if (preset !== undefined && this.sides[i].value === this.number(preset)) return preset;
    return /^\d*\.?\d+$|^\d+\.$/.test(text) ? Math.round(Number(text) * this.unit) : NaN;
  }

  showPreset() {
    const shown = this.sides.map((input) => input.value);
    this.preset.value = Object.keys(MARGINS).find((name) => SIDES.every((side, i) => this.number(MARGINS[name][side]) === shown[i])) ?? 'custom';
  }

  insert(text) {
    const input = this.into;
    input.focus();
    input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
  }

  apply() {
    const { was } = this;
    const now = {
      ...was,
      size: PAPERS[this.paper.value] ?? was.size,
      landscape: this.turn[1].checked,
      margins: Object.fromEntries(SIDES.map((side, i) => [side, this.margin(i)])),
      differentFirst: this.first.checked,
      firstNumber: /^\d{1,4}$/.test(this.start.value.trim()) ? Number(this.start.value) : NaN,
    };
    for (const name of Object.keys(LINES)) now[name] = this.lines[name].map((input) => cleanText(input.value).trim());
    if (paperName(was.size) === this.paper.value) now.size = was.size;
    this.error.textContent = '';
    for (const input of [...this.sides, this.start]) input.removeAttribute('aria-invalid');
    if (!marginsFit(now)) return this.refuse(this.sides.find((_, i) => !Number.isFinite(this.margin(i))) ?? this.sides[0], 'page.badMargin');
    if (Number.isNaN(now.firstNumber)) return this.refuse(this.start, 'page.badNumber');
    this.close();
    write(this.view, was, now);
  }

  refuse(input, why) {
    input.setAttribute('aria-invalid', 'true');
    this.error.textContent = t(why);
    input.focus();
    input.select();
  }

  close() {
    if (!this.closed) return;
    const had = this.el.contains(activeBy(this.el));
    this.closed();
    this.closed = null;
    this.off?.();
    this.el.close();
    this.el.remove();
    if (had && !this.view._destroyed) this.view.focus();
  }
}

let hints = 0;
