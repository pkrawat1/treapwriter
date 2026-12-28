// The panel with the versions of a document, and the view of an old one in the
// place of the text. How versions are kept is said in ../versions.js.
//
// The old one is a view of its own over the live one, which stays where it is,
// locked and out of reach, so peers' edits go on into it, and going back finds
// the caret, the undo history and the place on the page as they were.
import { DomView } from './dom-view.js';
import { Comments } from './comments.js';
import { CommentStore } from './comments-core.js';
import { attachSuggestions } from './suggest-ui.js';
import { LinkUi } from './link-ui.js';
import { noteUi } from './note-ui.js';
import { imeKey } from './keymap.js';
import { addHook } from './view-hooks.js';
import { fileAuthorName } from './file-authors.js';
import { describeFormats } from './format-words.js';
import { atomOf } from './model.js';
import { pageLocale, t } from './phrases.js';
import { Pacer, drain, runSliced } from './sliced.js';
import { holdsCards } from './place.js';
import { activeBy } from './tree.js';
import { authorColor } from '../colors.js';
import { DIFF_KEY } from '../format-attrs.js';
import { compareDocs } from '../version-diff.js';
import { applyRestore, planRestore } from '../version-restore.js';
import { MemoryVersions, VersionError, VersionKeeper, isBlank, openVersion, readVersion, writeVersion } from '../versions.js';

// How often an open panel asks what the others have saved.
const AGAIN_MS = 30000;
// So many are listed at first and with each press of the button for more.
const ROWS = 200;
const NOW = 'now';
const MARKED = `[data-${DIFF_KEY}]`;
// So often a plan to go back is made again because somebody wrote meanwhile.
const TRIES = 4;
const WITH = { none: 'versions.withNone', before: 'versions.withBefore', now: 'versions.withNow' };

const commentsOf = (view) => view._plugins.find((p) => p.comments)?.comments ?? null;

// The versions of the document in `view`, or null.
export const versionsOf = (view) => view._plugins?.find((p) => p.versions)?.versions ?? null;

function dateText(ms, opts) {
  try {
    return new Date(ms).toLocaleString(pageLocale(), opts);
  } catch {
    return new Date(ms).toLocaleString(undefined, opts);
  }
}
const timeText = (ms) => dateText(ms, { hour: 'numeric', minute: '2-digit' });
const whenText = (ms) => dateText(ms, { day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' });

function dayText(ms) {
  const day = new Date(ms);
  const at = (back) => {
    const d = new Date();
    d.setDate(d.getDate() - back);
    return d.toDateString() === day.toDateString();
  };
  if (at(0)) return t('versions.today');
  if (at(1)) return t('versions.yesterday');
  const year = day.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' };
  return dateText(ms, { weekday: 'long', day: 'numeric', month: 'long', ...year });
}

function listText(names) {
  try {
    return new Intl.ListFormat(pageLocale(), { type: 'conjunction' }).format(names);
  } catch {
    return names.join(', ');
  }
}

const toText = (json) => (typeof json === 'string' ? json : JSON.stringify(json));

// What `steps` returns, run in slices. `started` gets the handle to cancel it,
// after which this never settles.
function sliced(steps, pacer, started = () => {}) {
  return new Promise((done, fail) => {
    const caught = (function* () {
      try {
        done(yield* steps);
      } catch (err) {
        fail(err);
      }
    })();
    started(runSliced(caught, pacer, () => {}));
  });
}

export class Versions {
  // `stage` is the element that holds the scroller of the view, and nothing
  // else. `parts(view)` has what is there once for the page, such as the find
  // bar, attend to the view that shows. `authors` is as for Suggestions.
  constructor({ stage, store = new MemoryVersions(), authors = null, times, atoms, parts = () => {} }) {
    this.stage = stage;
    this.authors = authors;
    this.atoms = atoms;
    this.parts = parts;
    this.view = null;
    this.shown = null; // the view of the version that is looked at
    this.version = null; // and that version, as the list has it
    this.isOpen = false;
    this.comparing = 'none'; // or 'before' or 'now', what a version is compared with
    this.changes = null; // what is different, while that is marked
    this._asked = 0;
    this._unopened = null; // why the version asked for last cannot be shown
    this._compared = 0;
    this._edits = 0; // counts the changes of the document, whoever makes them
    this._rows = ROWS;
    this._hooks = [];
    this._times = times;
    this._build();
    this.setStore(store);
  }

  // Another document: its versions are elsewhere. The host opens it just before
  // this or just after, and neither store is to get a version of the other's.
  setStore(store) {
    const { view } = this;
    this.leave({ focus: false });
    this._offKeeper?.();
    const opened = this.keeper?.untouched;
    this.keeper?.detach({ keep: !opened });
    this.keeper = new VersionKeeper(store, { nameOf: (id) => this._nameOf(id), times: this._times });
    this._offKeeper = this.keeper.onChange(() => this._fill());
    if (view) this.keeper.attach(view, () => this._threads(), { later: !opened });
    this._rows = ROWS;
    this._fill();
    if (this.isOpen) this._refresh();
  }

  attach(view) {
    this.detach();
    this.view = view;
    this._hooks = [
      addHook(view, 'onChange', (ev) => {
        this._edits++;
        if (ev?.kind === 'load') this.keeper.loaded(view.authorId());
        else if (!ev?.remote) this.keeper.changed(view.authorId(), true);
        else this._givenUp();
      }),
      addHook(view, 'applyRemote', (batch, own) => {
        this._edits++;
        if (own) return;
        for (const b of Symbol.iterator in batch ? batch : [batch]) this.keeper.changed(b.author, false);
      }),
    ];
    this._remove = view.use({
      name: 'versions',
      versions: this,
      keymap: { 'Mod-Shift-Alt-h': () => (this.open({ focus: true }), true) },
      readOnlyChanged: () => this._sync(),
      ...this._overText(),
      destroy: () => this._unbind(),
    });
    this.keeper.attach(view, () => this._threads());
    this._sync();
  }

  // The hooks by which the panel makes way, in the document and in an earlier
  // version alike. In a narrow window there is room over the text for one thing.
  _overText() {
    return {
      covers: (v, who, inWay) => void (who !== this && this.isOpen && this._covers() && (inWay?.(this.el) ?? true) && this.close()),
      holdsCards: (v, column, wanted) => holdsCards(this, column, wanted),
    };
  }

  detach() {
    const remove = this._remove;
    this._remove = null;
    remove?.();
  }

  _unbind() {
    for (const off of this._hooks.splice(0)) off();
    this.keeper.detach({ keep: true });
    this._takeDown();
    this.view = null;
  }

  destroy() {
    this.detach();
    this.close();
    this._offKeeper();
    this.el.remove();
    this.old.remove();
  }

  // Whether the document can be changed here once nothing covers it.
  get _mayEdit() {
    return Boolean(this.view) && !this.view.locked;
  }

  _threads() {
    return commentsOf(this.view)?.store.snapshot().threads ?? [];
  }

  _nameOf(id) {
    return this.authors?.name?.(id) ?? (this.view ? fileAuthorName(this.view.editor, id) : null);
  }

  // Makes a version of the document now, with a name or without, and returns
  // its id.
  save(name = '') {
    return this.keeper.keep({ kind: name ? 'named' : 'auto', name });
  }

  // Before something takes the place of the document, `kind` says what.
  before(kind) {
    if (this._mayEdit && !isBlank(this.view.editor)) this.keeper.keep({ kind }).catch(() => {});
  }

  beforeLoad() {
    // Until then the document is the one that an earlier store was for.
    if (!this.keeper.waits) this.before('file');
  }

  // --- the panel

  _make(tag, className, into, text) {
    const el = this.stage.ownerDocument.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    into?.append(el);
    return el;
  }

  _button(className, into, text, run) {
    const b = this._make('button', className, into, text);
    b.type = 'button';
    b.addEventListener('click', run);
    return b;
  }

  _build() {
    this.el = this._make('aside', 'tpw-versions');
    this.el.setAttribute('aria-label', t('versions.label'));
    this.el.hidden = true;
    const head = this._make('div', 'tpw-versions-head', this.el);
    this._make('h2', '', head, t('versions.label'));
    this.closeBtn = this._button('tpw-versions-close', head, '\u00d7', () => this.close());
    this.closeBtn.title = t('versions.close');
    this.closeBtn.setAttribute('aria-label', t('versions.close'));
    this.saveBtn = this._button('tpw-versions-save', this.el, t('versions.saveNow'), () => this._askName(null));
    this.note = this._make('p', 'tpw-versions-note', this.el);
    this.box = this._make('div', 'tpw-versions-list', this.el);
    this.box.setAttribute('role', 'listbox');
    this.box.setAttribute('aria-label', t('versions.label'));
    // Firefox has Tab stop at what scrolls.
    this.box.tabIndex = -1;
    this.moreBtn = this._button('tpw-versions-more', this.el, t('versions.more'), () => {
      this._rows += ROWS;
      this._fill();
    });
    // At the foot, or the list would jump from under the pointer.
    this.failedEl = this._make('p', 'tpw-versions-failed', this.el);
    this.retryBtn = this._button('tpw-versions-retry', this.el, t('versions.retry'), () => this._refresh());

    this.old = this._make('section', 'tpw-version');
    this.old.setAttribute('aria-label', t('versions.old'));
    this.old.hidden = true;
    this.bar = this._make('div', 'tpw-version-bar', this.old);
    this.backBtn = this._button('tpw-version-back', this.bar, t('versions.back'), () => this.leave());
    this.title = this._make('div', 'tpw-version-title', this.bar);
    this.titleMain = this._make('strong', '', this.title);
    this.titleMore = this._make('span', '', this.title);
    this.restoreBtn = this._button('tpw-version-restore', this.bar, t('versions.restore'), () => this.restore());
    this.nameBtn = this._button('tpw-version-name', this.bar, t('versions.name'), () => this._askName(this.version));
    this.listBtn = this._button('tpw-version-list', this.bar, t('versions.all'), () => this.open({ focus: true }));
    // It is there from the start, as a region that comes with its first message
    // is often not read. The one of the live view is out of reach.
    this.status = this._make('div', 'tpw-versions-status');
    this.status.setAttribute('role', 'status');

    this._buildChanges();
    this._buildForm();
    this.box.addEventListener('click', (e) => this._choose(e.target.closest('[role=option]')));
    for (const el of [this.el, this.old]) el.addEventListener('keydown', (e) => this._onKeyDown(e));
    this.stage.append(this.old, this.el, this.status);
  }

  _buildChanges() {
    const row = this._make('div', 'tpw-version-changes', this.bar);
    const label = this._make('label', '', row, `${t('versions.changes')} `);
    this.withSelect = this._make('select', '', label);
    for (const [value, phrase] of Object.entries(WITH)) this._make('option', '', this.withSelect, t(phrase)).value = value;
    this.withSelect.addEventListener('change', () => this.compare(this.withSelect.value));
    this.steps = this._make('span', 'tpw-version-steps', row);
    for (const [text, phrase, by] of [['\u2191', 'versions.previous', -1], ['\u2193', 'versions.next', 1]]) {
      const b = this._button('', this.steps, text, () => this.step(by));
      b.title = t(phrase);
      b.setAttribute('aria-label', t(phrase));
    }
    this.count = this._make('span', '', this.steps);
    this.change = this._make('span', 'tpw-version-change', row);
  }

  _buildForm() {
    const form = this._make('form', 'tpw-versions-form');
    const label = this._make('label', '', form, t('versions.nameLabel'));
    this.input = this._make('input', '', label);
    this.input.type = 'text';
    this.input.maxLength = 200;
    this.input.autocomplete = 'off';
    this.formNote = this._make('p', 'tpw-versions-failed', form);
    this.formNote.setAttribute('role', 'alert');
    const ends = this._make('div', 'tpw-versions-ends', form);
    this.formOk = this._button('tpw-versions-ok', ends, t('versions.ok'));
    this.formOk.type = 'submit';
    this._button('', ends, t('versions.cancel'), () => this._closeForm(true));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      this._submitName();
    });
    this.form = form;
  }

  say(message) {
    this.status.textContent = '';
    // The same message twice is read twice.
    const line = this._make('div', '', null, message);
    this.status.append(line);
  }

  open({ focus = false } = {}) {
    if (!this.view) return;
    if (!this.isOpen) {
      this.isOpen = true;
      this.el.hidden = false;
      this.stage.classList.add('tpw-has-versions');
      this._fill();
      this._refresh();
      this._again = setInterval(() => {
        if (!this.stage.ownerDocument.hidden) this.keeper.refresh();
      }, AGAIN_MS);
      if (this._covers()) this._tell('covers');
    }
    this._sync();
    if (focus) (this.box.querySelector('[tabindex="0"]') ?? this.closeBtn).focus({ preventScroll: true });
  }

  close() {
    if (!this.isOpen) return;
    const inside = this.el.contains(activeBy(this.el));
    this.isOpen = false;
    this._unopened = null;
    clearInterval(this._again);
    if (this.form.parentNode === this.el) this._closeForm(false);
    this.el.hidden = true;
    this.stage.classList.remove('tpw-has-versions');
    this._sync();
    this._tell('uncovers');
    if (!inside) return;
    if (this.shown) this.backBtn.focus({ preventScroll: true });
    else this.view?.focus();
  }

  // An earlier version has cards of its own.
  _tell(what) {
    for (const view of [this.view, this.shown]) view?._offer(what, this);
  }

  toggle(opts) {
    if (this.isOpen) this.close();
    else this.open(opts);
  }

  async _refresh() {
    this.el.setAttribute('aria-busy', 'true');
    await this.keeper.refresh();
    this.el.removeAttribute('aria-busy');
    this._fill();
  }

  // Buttons and messages by what is possible now.
  _sync() {
    const may = this._mayEdit;
    if (!may && this.form.isConnected) this._closeForm(false);
    this.saveBtn.hidden = !may || this.form.parentNode === this.el;
    this.nameBtn.hidden = !may || this.form.parentNode === this.bar;
    this.restoreBtn.hidden = !may;
    this.listBtn.hidden = this.isOpen;
    this.withSelect.value = this.comparing;
    this.steps.hidden = !this.changes?.length;
    const { failed, list } = this.keeper;
    const lost = failed === 'list' ? 'versions.noList' : this._unopened ?? (failed === 'save' ? 'versions.noSave' : null);
    this.failedEl.textContent = lost ? t(lost) : '';
    this.failedEl.hidden = !lost;
    this.retryBtn.hidden = failed !== 'list';
    this.note.textContent = list ? t('versions.empty') : t('versions.reading');
    this.note.hidden = list ? list.length > 0 : failed === 'list';
  }

  // The list without what two people saved at the same moment.
  _once() {
    const list = this.keeper.list ?? [];
    return list.filter((v, i) => v.name || v.id === this.version?.id || !v.hash || v.hash !== list[i + 1]?.hash);
  }

  _fill() {
    if (!this.isOpen) return;
    const all = this._once();
    const chosen = this.version ? String(this.version.id) : NOW;
    const held = this.box.contains(activeBy(this.box)) ? activeBy(this.box).dataset.id : null;
    const top = this.box.scrollTop;
    this.box.textContent = '';
    this.items = new Map();
    this._option(this.box, NOW, { main: t('versions.now') });
    let day = null;
    let group = null;
    for (const v of all.slice(0, this._rows)) {
      const at = new Date(v.time).toDateString();
      if (at !== day) {
        day = at;
        group = this._make('div', 'tpw-versions-day', this.box);
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', dayText(v.time));
        this._make('div', 'tpw-versions-date', group, dayText(v.time)).setAttribute('aria-hidden', 'true');
      }
      this._option(group, String(v.id), {
        main: v.name || timeText(v.time),
        more: [v.name && timeText(v.time), this._why(v)].filter(Boolean).join(' \u00b7 '),
        people: v.people,
        version: v,
      });
    }
    this.moreBtn.hidden = all.length <= this._rows;
    this._mark(chosen);
    this.box.scrollTop = top;
    const again = held && this.items.get(held);
    if (again) {
      this._stopAt(again.el);
      again.el.focus({ preventScroll: true });
    }
    this._sync();
  }

  _why({ kind }) {
    return { file: t('versions.beforeFile'), restore: t('versions.beforeRestore') }[kind] ?? '';
  }

  _option(into, id, { main, more = '', people = [], version = null }) {
    const el = this._make('div', 'tpw-versions-item', into);
    el.setAttribute('role', 'option');
    el.tabIndex = -1;
    el.dataset.id = id;
    // Somebody's words, whichever way they read.
    this._make('bdi', 'tpw-versions-main', el, main);
    if (more) this._make('bdi', '', this._make('div', 'tpw-versions-more-text', el), more);
    if (people.length) {
      const row = this._make('div', 'tpw-versions-people', el);
      for (const p of people) {
        const one = this._make('span', '', row);
        const dot = this._make('span', 'tpw-versions-dot', one);
        const color = this._colorOf(p.id);
        if (color) dot.style.background = color;
        this._make('bdi', '', one, this._personText(p));
      }
    }
    const said = [main, more, listText(people.map((p) => this._personText(p)))].filter(Boolean).join(', ');
    el.setAttribute('aria-label', said);
    this.items.set(id, { el, version });
    return el;
  }

  _personText({ id, name }) {
    return this._nameOf(id) || name || t('suggest.someone');
  }

  _colorOf(id) {
    return this.authors?.color?.(id) ?? authorColor(id);
  }

  _mark(id) {
    for (const [key, { el }] of this.items ?? []) el.setAttribute('aria-selected', String(key === id));
    const item = this.items?.get(id) ?? this.items?.get(NOW);
    if (item) this._stopAt(item.el);
  }

  // One item is in the order of Tab, and the arrows go to the others.
  _stopAt(el) {
    const old = this.box.querySelector('[tabindex="0"]');
    if (old && old !== el) old.tabIndex = -1;
    el.tabIndex = 0;
  }

  _choose(el) {
    if (!el) return;
    this._stopAt(el);
    const { version } = this.items.get(el.dataset.id);
    const covers = this._covers();
    if (!version) {
      if (covers) this.close();
      this.leave({ focus: covers });
      return;
    }
    this.show(version).then((done) => {
      if (done && covers) this.close();
    });
  }

  // Whether there is no room for the panel beside the text.
  _covers() {
    return getComputedStyle(this.el).getPropertyValue('--tpw-versions-over').trim() === '1';
  }

  _onKeyDown(e) {
    if (imeKey(e) || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (this.form.contains(e.target)) this._closeForm(true);
      else if (this.shown && !(this.el.contains(e.target) && this._covers())) this.leave();
      else this.close();
      return;
    }
    const items = [...this.box.querySelectorAll('[role=option]')];
    const k = items.indexOf(e.target);
    if (k < 0) return;
    const to = { ArrowDown: k + 1, ArrowUp: k - 1, Home: 0, End: items.length - 1 }[e.key];
    if (e.key === 'Enter' || e.key === ' ') this._choose(items[k]);
    else if (to === undefined) return;
    else {
      const el = items[Math.max(0, Math.min(items.length - 1, to))];
      this._stopAt(el);
      el.focus();
    }
    e.preventDefault();
  }

  // --- names

  // Asks for the name of `version`, or of one to be made now, where it was
  // asked for.
  _askName(version) {
    this._naming = version;
    this.formNote.textContent = '';
    this.input.value = version?.name ?? '';
    if (version) this.bar.append(this.form);
    else this.saveBtn.after(this.form);
    this._sync();
    this.input.focus();
    this.input.select();
  }

  _closeForm(focus) {
    const into = this.form.parentNode;
    this.form.remove();
    this._sync();
    if (focus) (into === this.bar ? this.nameBtn : this.saveBtn).focus();
  }

  async _submitName() {
    const name = this.input.value.trim();
    const version = this._naming;
    if (!name && !version) {
      this.input.focus();
      return;
    }
    this.formOk.disabled = true;
    try {
      if (version) await this.keeper.rename(version.id, name);
      else await this.save(name);
    } catch {
      // What was written stays there to be sent again.
      this.formNote.textContent = t('versions.noName');
      return;
    } finally {
      this.formOk.disabled = false;
    }
    if (this.form.isConnected && this._naming === version) this._closeForm(this.form.contains(activeBy(this.form)));
    if (version && this.version?.id === version.id) {
      this.version = { ...this.version, name };
      this._title();
    }
    this.say(t('versions.saved'));
  }

  // --- looking at one

  // Shows `version`, one of the list or an id, in the place of the text.
  // Returns whether it did.
  async show(version) {
    const asked = ++this._asked;
    const { view } = this;
    if (!view) return false;
    this._unopened = null;
    this._sync();
    if (typeof version !== 'object') version = (this.keeper.list ?? await this.keeper.refresh())?.find((v) => v.id === version);
    const stale = () => asked !== this._asked || view !== this.view || view._destroyed;
    if (!version || stale()) return false;
    const id = String(version.id);
    this._busy(id, true);
    let data;
    let editor;
    try {
      const content = await this.keeper.load(version.id);
      if (stale()) return false;
      data = readVersion(content);
      editor = openVersion(view.editor.constructor, data);
    } catch (err) {
      if (!stale()) this._cannot(err);
      return false;
    } finally {
      this._busy(id, false);
    }
    this.version = version;
    this.data = data;
    this._put(editor);
    this._title();
    this._mark(id);
    this._sync();
    this.say(t('versions.showing', this.titleMain.textContent));
    if (this.comparing !== 'none') this.compare(this.comparing);
    return true;
  }

  _busy(id, on) {
    const el = this.items?.get(id)?.el;
    if (on) el?.setAttribute('aria-busy', 'true');
    else el?.removeAttribute('aria-busy');
  }

  _cannot(err) {
    console.warn('treapwriter: versions:', err);
    const why = err instanceof VersionError ? { newer: 'versions.newer', damaged: 'versions.damaged' }[err.why] : 'versions.noLoad';
    this._unopened = why;
    this._sync();
    this.say(t(why));
  }

  // `changes` are those marked in the document of `editor`, if any.
  _put(editor, changes = null) {
    const live = this.view;
    const from = this.shown ? this.scroller.scrollTop : 0;
    const inside = this.scroller?.contains(activeBy(this.scroller));
    this._dropOld();
    this.changes = changes;
    this._current = -1;
    this.change.textContent = '';
    if (!live.covered) {
      const win = live.doc.defaultView;
      this._scroll = [win.scrollX, win.scrollY];
      live.setCovered(true);
      live.scroller.inert = true;
    }
    this.old.hidden = false;
    this.stage.classList.add('tpw-shows-version');
    this.scroller = this._make('div', 'tpw-scroller', this.old);
    const page = this._make('div', 'tpw-page', this.scroller);
    const root = this._make('div', '', page);
    root.setAttribute('aria-label', t('versions.old'));
    root.style.whiteSpace = 'pre-wrap';
    this.shown = new DomView(root, editor, { readOnly: true, authorId: () => live.authorId(), atoms: this.atoms, scroller: this.scroller });
    this.links = new LinkUi(page);
    this.links.attach(this.shown);
    this.shown.use(noteUi({ host: page }));
    const store = new CommentStore();
    store.load({ threads: this.data.threads });
    this.comments = new Comments({ store, fixed: true });
    this.comments.attach(this.shown);
    attachSuggestions(this.shown, { authors: this.authors });
    this.shown.use({ name: 'versions', ...this._overText() });
    this.parts(this.shown);
    if (changes) {
      addHook(this.shown, 'onRender', () => this._paint());
      root.addEventListener('click', (e) => {
        const n = Number(e.target.closest(MARKED)?.getAttribute(`data-${DIFF_KEY}`).split('-')[2]);
        const k = changes.findIndex((c) => c.n === n);
        if (k >= 0) this._stepTo(k);
      });
      this._paint();
    }
    this.scroller.scrollTop = from;
    if (inside) root.focus({ preventScroll: true });
    if (this.stage.getBoundingClientRect().top < 0) this.stage.scrollIntoView({ block: 'start' });
  }

  _title() {
    const { name, time, people } = this.version;
    this.titleMain.textContent = name || whenText(time);
    const who = people.length ? listText(people.map((p) => this._personText(p))) : '';
    this.titleMore.textContent = [name && whenText(time), who].filter(Boolean).join(' \u00b7 ');
  }

  // --- what changed

  // Marks in the version that shows what is different: 'before' to the one
  // before it, 'now' from it to the document as it is at this moment, or
  // 'none'. The next versions are compared like that too.
  async compare(how) {
    this.comparing = WITH[how] ? how : 'none';
    this._comparison?.cancel();
    this._comparison = null;
    const asked = ++this._compared;
    const { version, view, data } = this;
    if (!this.shown) {
      this._sync();
      return;
    }
    const stale = () => asked !== this._compared || !this.shown || version.id !== this.version?.id || view._destroyed;
    const whole = () => {
      if (this.changes) this._put(openVersion(view.editor.constructor, data));
      this._sync();
    };
    this.count.textContent = '';
    if (this.comparing === 'none') {
      this.change.textContent = '';
      whole();
      return;
    }
    const ends = (phrase) => {
      whole();
      this.change.textContent = t(phrase);
      this.say(t(phrase));
    };
    this.steps.hidden = true;
    this.change.textContent = t('versions.comparing');
    try {
      let [was, now] = [data.doc, data.doc];
      let goneBy = 0;
      if (this.comparing === 'now') {
        const { content } = await writeVersion(view.editor.copyOut(), []);
        if (stale()) return;
        now = readVersion(content).doc;
      } else {
        const list = this.keeper.list ?? [];
        const at = list.findIndex((v) => v.id === version.id);
        const older = at < 0 ? null : list.slice(at + 1).find((v) => !v.hash || v.hash !== version.hash);
        if (!older) {
          ends('versions.noOlder');
          return;
        }
        const content = await this.keeper.load(older.id);
        if (stale()) return;
        was = readVersion(content).doc;
        if (version.people.length === 1) goneBy = version.people[0].id;
      }
      const pacer = new Pacer();
      const { doc, changes, page } = await sliced(compareDocs(was, now, { goneBy, isAtom: this._isAtom(), pacer }), pacer, (run) => {
        this._comparison = run;
      });
      if (stale()) return;
      if (!changes.length) {
        ends(page ? 'versions.onlyPage' : 'versions.same');
        return;
      }
      this._put(openVersion(view.editor.constructor, { doc }), changes);
      this._sync();
      this.count.textContent = t('versions.count', changes.length);
      if (page) this.change.textContent = t('versions.alsoPage');
      this.say([this.count.textContent, this.change.textContent].filter(Boolean).join('. '));
    } catch (err) {
      if (stale()) return;
      console.warn('treapwriter: versions:', err);
      ends('versions.noCompare');
    }
  }

  // The version without marks of what changed, for a file.
  whole() {
    if (this.changes) this.compare('none');
    return this.shown;
  }

  // --- going back to one

  // Makes the document what the version that shows is, as one step to undo, and
  // returns whether it did. What is there now is kept as a version. Going back
  // is no suggestion, so someone who suggests changes is told to edit instead.
  async restore() {
    const { view, version, data } = this;
    if (!this.shown || !this._mayEdit || this._restoring) return false;
    const cannot = (phrase) => {
      this.change.textContent = t(phrase);
      this.say(t(phrase));
      return false;
    };
    if (view.suggesting) return cannot('versions.noSuggestion');
    const step = view.editor.undoStep();
    this._restoring = true;
    this.restoreBtn.disabled = true;
    try {
      const store = commentsOf(view)?.store;
      const opts = { isAtom: this._isAtom(), keeps: (id) => !store || Boolean(store.get(id)) };
      let plan;
      let edits;
      for (let n = 1; edits !== this._edits; n++) {
        edits = this._edits;
        // The last time in one go, as nobody can write during that.
        const pacer = n < TRIES ? new Pacer() : null;
        const parts = pacer ? (await writeVersion(view.editor.copyOut(), [])).content : `{"v":1,"doc":${toText(view.editor.toJSON())}}`;
        const steps = planRestore(readVersion(parts).doc.blocks, data.doc.blocks, { ...opts, ...(pacer && { pacer }) });
        plan = pacer ? await sliced(steps, pacer) : drain(steps);
        if (view !== this.view || view._destroyed || version.id !== this.version?.id || !this._mayEdit) return false;
      }
      if (view.suggesting) return cannot('versions.noSuggestion');
      if (!plan) return cannot('versions.already');
      // Of this very moment, so that nothing a peer wrote is left out of it.
      if (!isBlank(view.editor)) {
        this.keeper.keep({ kind: 'restore' }).catch(() => {
          if (view === this.view) this.say(t('versions.noSaveBefore'));
        });
      }
      this.leave();
      view.command((ctx) => {
        applyRestore(ctx.editor, plan, ctx.author, ctx.now());
        // Two people who go back to it at the same moment mean it once.
        ctx.editor.noteOnce();
      }, 'restore');
      this.say(t('versions.restored'));
      return true;
    } catch (err) {
      console.warn('treapwriter: versions:', err);
      // Half of one version and half of another is worse than either.
      if (!this.shown && view.editor.undoStep() !== step) view.undo();
      if (view === this.view) cannot('versions.noRestore');
      return false;
    } finally {
      this._restoring = false;
      this.restoreBtn.disabled = false;
    }
  }

  // A peer went back to the same version at the same moment and was first, so
  // what was said of undo no longer holds here.
  _givenUp() {
    const by = this.view.editor.takeGivenUp();
    if (by.length) this.say(t('versions.restoredBy', this._nameOf(by.at(-1)) || t('suggest.someone')));
  }

  // Whether a block of a snapshot is drawn as one thing.
  _isAtom() {
    const { atoms } = this.shown;
    return (block) => Boolean(atomOf({ ...block, text: (block.runs ?? []).map((r) => r.text).join('') }, atoms));
  }

  // To the next change, or back with -1. From the last one it goes on at the
  // first.
  step(by = 1) {
    const n = this.changes?.length;
    if (!n) return;
    this._stepTo(this._current < 0 ? (by > 0 ? 0 : n - 1) : (this._current + by + n) % n);
  }

  _stepTo(k) {
    this._current = k;
    const c = this.changes[k];
    this.count.textContent = t('versions.at', k + 1, this.changes.length);
    const names = c.authors.map((id) => this._nameOf(id)).filter(Boolean);
    this.change.textContent = '';
    const color = c.authors.length === 1 && this._colorOf(c.authors[0]);
    if (color) this._make('span', 'tpw-versions-dot', this.change).style.background = color;
    this._make('bdi', '', this.change, [listText(names), this._changeText(c)].filter(Boolean).join(': '));
    this._paint();
    this._toChange(c);
    this.say(`${this.count.textContent}. ${this.change.textContent}`);
  }

  _changeText(c) {
    const short = (text) => {
      const words = text.replace(/\s+/g, ' ').trim();
      return words.length > 60 ? `${words.slice(0, 59).replace(/[\ud800-\udbff]$/, '').trimEnd()}\u2026` : words;
    };
    const what = (text) => {
      if (short(text)) return `\u201c${short(text)}\u201d`;
      return t(c.tables ? 'versions.aTable' : c.atoms ? 'versions.aPicture' : text ? 'versions.aSpace' : 'versions.aLine');
    };
    if (c.type === 'fmt') {
      const known = c.formats.filter((f) => f.key !== 'suggestion' && f.key !== 'other');
      const more = [known.length ? describeFormats(known) : '', c.formats.some((f) => f.key === 'suggestion') && t('versions.suggestion')].filter(Boolean);
      return more.join(', ') || t('versions.otherFormat');
    }
    if (c.type === 'rep' && short(c.del) && short(c.ins)) return t('versions.replaced', what(c.del), what(c.ins));
    return t({ ins: 'versions.added', del: 'versions.removed', rep: 'versions.changed', mov: 'versions.movedHere', off: 'versions.movedAway' }[c.type], what(c.ins || c.del));
  }

  _toChange(c) {
    const { shown, scroller } = this;
    const find = () => scroller.querySelector(`[data-${DIFF_KEY}$="-${c.n}"]`);
    const [entry] = shown.editor.blocks(c.block, c.block + 1);
    const seen = () => {
      const el = find();
      const r = el?.getClientRects()[0];
      if (!r) return false;
      const box = scroller.getBoundingClientRect();
      const top = Math.max(box.top, this.bar.getBoundingClientRect().bottom);
      return r.top >= top && r.top + Math.min(r.height, 40) <= Math.min(box.bottom, shown.doc.defaultView.innerHeight);
    };
    if (seen()) return;
    if (entry) shown.scrollToTop(entry.pos);
    // Far down in a long paragraph, or in a table that is wider than the page.
    if (!seen()) find()?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  }

  _paint() {
    if (!this.shown || !this.changes) return;
    const now = this.changes[this._current]?.n;
    for (const el of this.shown.root.querySelectorAll(MARKED)) {
      const [, author, n] = el.getAttribute(`data-${DIFF_KEY}`).split('-').map(Number);
      const color = (author && this._colorOf(author)) || '';
      if (el.style.getPropertyValue('--tpw-diff') !== color) el.style.setProperty('--tpw-diff', color);
      el.classList.toggle('tpw-diff-now', n === now);
    }
  }

  _dropOld() {
    this.comments?.destroy();
    this.links?.destroy();
    this.shown?.destroy();
    this.scroller?.remove();
    this.comments = this.links = this.shown = this.scroller = this.changes = null;
  }

  _takeDown() {
    this._asked++;
    this._unopened = null;
    if (!this.shown) return false;
    if (this.form.parentNode === this.bar) this._closeForm(false);
    this._comparison?.cancel();
    this._compared++;
    this._dropOld();
    this.version = this.data = null;
    this.count.textContent = this.change.textContent = '';
    this.old.hidden = true;
    this.stage.classList.remove('tpw-shows-version');
    this.view.scroller.inert = false;
    if (!this.view._destroyed) this.view.setCovered(false);
    return true;
  }

  // Back to the document.
  leave({ focus = true } = {}) {
    const { view } = this;
    const inside = this.old.contains(activeBy(this.old));
    if (!view || !this._takeDown()) return;
    // Its place says enough of the mode it is in.
    view.announce('', { key: 'mode' });
    this.parts(view);
    this._mark(NOW);
    this._sync();
    view.doc.defaultView.scrollTo(...this._scroll);
    this.say(t('versions.left'));
    if (focus || inside) view.focus();
  }
}
