// Suggestion mode for the DOM view as the user sees it, in the style of
// Docs: a mode select (Editing, Suggesting, Viewing) with Docs' keys
// (Mod-Shift-Alt-X suggesting on and off, -Z editing, -C viewing), a menu
// that steps through the suggestions or answers all of them, and a card in
// the margin for every suggestion, aligned to its text, that says who
// suggested what and accepts or rejects it. The suggestions themselves are
// attributes in the document (see suggest.js); this file only finds and
// shows them.
//
//   const suggestions = attachSuggestions(view, { modeHost: element });
//   suggestions.accept(id); suggestions.rejectAll(); suggestions.next();
//
// The panel lives in the page next to the contentEditable root, never inside
// it, so the view's mutation observer never sees it. It shares the margin
// with the comment panel (see margin-cards.js).
import { addHook } from './view-hooks.js';
import { t, pageLocale } from './phrases.js';
import { describeFormats } from './format-words.js';
import { MarginCards, orderCards } from './margin-cards.js';
import { popupMenu } from './popup-menu.js';
import { suggestionIndexFor, resolveSuggestions } from './suggest.js';
import { gridOfEntry, slotsOf } from './suggest-tables.js';
import { authorColor, isImported } from '../colors.js';
import { fileAuthorName } from './file-authors.js';
import { SOFT_BREAK } from './model.js';
import { activeBy } from './tree.js';

const GAP = 8;
const CARD_ESTIMATE = 96;
// Cards further than this from the viewport are not built.
const BAND = 900;
const MODES = [['edit', 'suggest.modeEdit'], ['suggest', 'suggest.modeSuggest'], ['view', 'suggest.modeView']];
const MENU_ICON = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 4.5l1.8 1.8 3-3.6M9 4.5h5.5M1.5 11.5l1.8 1.8 3-3.6M9 11.5h5.5"/></svg>';
const ADDED = { image: 'suggest.addImage', math: 'suggest.addFormula', 'page-break': 'suggest.addPageBreak', line: 'suggest.addLine', toc: 'suggest.addContents' };
const REMOVED = { image: 'suggest.removeImage', math: 'suggest.removeFormula', 'page-break': 'suggest.removePageBreak', line: 'suggest.removeLine', toc: 'suggest.removeContents' };
// What gets a line of its own whatever else the suggestion does: for one, and
// for several.
const LINES = {
  added: { table: ['suggest.addTable'], row: ['suggest.addRow', 'suggest.addRows'], column: ['suggest.addColumn', 'suggest.addColumns'] },
  removed: { table: ['suggest.removeTable'], row: ['suggest.removeRow', 'suggest.removeRows'], column: ['suggest.removeColumn', 'suggest.removeColumns'] },
};
const SOFT_BREAKS = new RegExp(SOFT_BREAK, 'g');

const el = (doc, tag, cls, text) => {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

function fmtTime(ms) {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleString(pageLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

// What a suggestion does (see summarize in suggest.js): a line for each thing
// it does to tables and their rows, and one for the rest.
export function describeSuggestion(s) {
  const lines = [];
  const rest = { ...s };
  for (const [way, kinds] of Object.entries(LINES)) {
    for (const [kind, [one, several]] of Object.entries(kinds)) {
      const n = s[way].filter((x) => x === kind).length;
      if (n) lines.push(n > 1 && several ? t(several, n) : t(one));
      rest[way] = rest[way].filter((x) => x !== kind);
    }
  }
  const { ins, del, added, removed, formats } = rest;
  // A table comes with the line below it, which is not worth a word.
  if (!lines.length || ins || del || added.length || removed.length || formats.length) lines.push(describeRest(rest));
  return lines.join('\n');
}

function describeRest(s) {
  const show = (text) => text.replace(SOFT_BREAKS, ' ');
  const other = s.ins || s.del || s.splits || s.joins || s.added.length || s.removed.length;
  if (s.formats.length && !other) return describeFormats(s.formats);
  if (s.ins && s.del) return t('suggest.replace', show(s.del), show(s.ins));
  if (s.ins) return t('suggest.add', show(s.ins));
  if (s.del) return t('suggest.delete', show(s.del));
  if (s.added.length) return t(ADDED[s.added[0]] ?? 'suggest.split');
  if (s.removed.length) return t(REMOVED[s.removed[0]] ?? 'suggest.join');
  return t(s.splits ? 'suggest.split' : 'suggest.join');
}

export class Suggestions {
  // `modeHost` is the element the mode select and the menu go into; without
  // one the host switches modes itself (view.setMode). `authors.name(id)` and
  // `authors.color(id)` say how an author id shows.
  constructor({ modeHost = null, authors = null } = {}) {
    this.modeHost = modeHost;
    this.authors = authors;
    this.view = null;
    this.index = null;
    this.active = null;
    this.cards = new Map();
    this.heights = new Map();
    this._colored = new Set();
    this._unhooks = [];
    this._raf = 0;
    this._wanted = false; // as in Comments
  }

  attach(view) {
    this.detach();
    this.view = view;
    this.index = suggestionIndexFor(view.editor);
    this._unhooks.push(this.index.listen(() => this._schedule()));
    const doc = view.doc;
    this.doc = doc;
    this.page = view.root.parentElement;
    this.scroller = view.scroller;
    this.panel = el(doc, 'aside', 'tpw-suggestions');
    this.panel.setAttribute('contenteditable', 'false');
    this.panel.setAttribute('aria-label', t('suggest.label'));
    this.panel.hidden = true;
    this.page.appendChild(this.panel);

    const hook = (name, fn) => this._unhooks.push(addHook(view, name, fn));
    hook('onChange', (ev) => {
      this._schedule();
      this._edit = ev?.remote || ev?.kind === 'comment' || ev?.kind === 'suggest' ? 'other' : 'own';
      // After every other listener has seen the peer's batch.
      if (ev?.remote) queueMicrotask(() => this._answerAgain());
    });
    hook('onSelectionChange', () => this._onSelection());
    // Before the browser paints, or a rebuilt block would flash unmarked.
    hook('onRender', () => {
      this._paintAuthors();
      this._paintActive();
      this._schedule();
    });

    const click = (e) => {
      const hit = e.target.closest?.('[data-sug]');
      if (!hit || !view.root.contains(hit)) return;
      this.setActive(hit.dataset.sug);
      this._want();
    };
    view.root.addEventListener('click', click);
    this._unhooks.push(() => view.root.removeEventListener('click', click));

    const win = doc.defaultView;
    const again = () => this._schedule();
    win.addEventListener('resize', again);
    win.visualViewport?.addEventListener('resize', again);
    this.scroller?.addEventListener('scroll', again, { passive: true });
    this._unhooks.push(() => win.removeEventListener('resize', again), () => win.visualViewport?.removeEventListener('resize', again));
    this._unhooks.push(() => this.scroller?.removeEventListener('scroll', again));
    if (win.ResizeObserver) {
      const ro = new win.ResizeObserver(again);
      ro.observe(this.page);
      this._unhooks.push(() => ro.disconnect());
    }
    this._margin = new MarginCards(this.page, { gap: GAP, moved: (tops) => this._moved(tops), dropped: () => this.setActive(null) });
    this._margin.hold(this.panel, () => this._schedule());
    this._unhooks.push(() => this._margin.remove());

    this._mountMode();
    this._remove = view.use({
      name: 'suggestions',
      // Docs' own keys. Word's Ctrl+Shift+E centres a paragraph here, as
      // it does in Docs.
      keymap: {
        'Mod-Shift-Alt-x': (v) => {
          v.setMode(v.mode === 'suggest' ? 'edit' : 'suggest');
          return true;
        },
        'Mod-Shift-Alt-z': (v) => (v.setMode('edit'), true),
        'Mod-Shift-Alt-c': (v) => (v.setMode('view'), true),
        // Word's key for this.
        'Alt-F12': () => this.focusCard(),
      },
      modeChanged: () => {
        this._syncMode();
        this._schedule();
        if (view.mode !== 'view') view.announce(t(view.mode === 'suggest' ? 'suggest.modeSuggest' : 'suggest.modeEdit'), { key: 'mode' });
      },
      covers: () => void this._schedule(),
      uncovers: () => void this._schedule(),
      destroy: () => this._unbind(),
    });
    this._schedule();
    return this;
  }

  detach() {
    const remove = this._remove;
    this._remove = null;
    remove?.();
  }

  destroy() {
    this.detach();
  }

  _unbind() {
    for (const off of this._unhooks.splice(0)) off();
    this.panel?.remove();
    this.cards.clear();
    for (const id of this._colored) this.view?.root.style.removeProperty(`--tpw-sug-author-${id}`);
    this._colored.clear();
    this.scroller?.classList.remove('tpw-has-suggestions');
    if (this._raf) this.doc.defaultView.cancelAnimationFrame(this._raf);
    this._raf = 0;
    // A scan still under way must not go on reading an editor the host may
    // be about to free. Whoever asks the index next starts it again.
    this.index?.dispose();
    this.index = null;
    this.view = null;
  }

  // --- the mode

  get mode() {
    return this.view?.mode ?? 'edit';
  }

  setMode(mode) {
    this.view?.setMode(mode);
  }

  // The mode select, and beside it the menu of what acts on every suggestion
  // at once, since the cards scroll away with the text. Those are no choices
  // of the select: a letter typed in a select picks what starts with it, and
  // that must not answer everything in the document. The two are no part of
  // the formatting toolbar: that one is off in a read-only view, where the
  // select is the way back out.
  _mountMode() {
    const host = this.modeHost;
    if (!host) return;
    const doc = this.doc;
    const box = el(doc, 'span', 'tpw-mode');
    const select = el(doc, 'select', 'tpw-mode-select');
    select.dataset.cmd = 'mode';
    select.setAttribute('aria-label', t('suggest.mode'));
    select.title = `${t('suggest.mode')} (${/Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '') ? '\u2325\u21e7\u2318X' : 'Ctrl+Alt+Shift+X'})`;
    for (const [mode, key] of MODES) {
      const o = el(doc, 'option', null, t(key));
      o.value = mode;
      select.appendChild(o);
    }
    select.addEventListener('change', () => {
      this.view?.setMode(select.value);
      this.view?.focus();
    });
    this._modeSelect = select;

    const button = el(doc, 'button', 'tpw-sug-menu-btn');
    button.type = 'button';
    button.innerHTML = MENU_ICON;
    button.title = t('suggest.menu');
    button.setAttribute('aria-label', t('suggest.label'));
    box.append(select, button);
    host.appendChild(box);
    const any = () => this.count() > 0;
    const answers = () => any() && !this.view.readOnly;
    const action = (name, key, enabled) => ({ name, label: t(key), enabled, run: () => this[name]() });
    const menu = popupMenu(button, [
      action('next', 'suggest.next', any),
      action('previous', 'suggest.previous', any),
      null,
      action('acceptAll', 'suggest.acceptAll', answers),
      action('rejectAll', 'suggest.rejectAll', answers),
    ], { label: t('suggest.label'), done: () => this.view?.focus() });
    this._unhooks.push(() => menu.destroy(), () => box.remove());
    this._syncMode();
  }

  _syncMode() {
    const select = this._modeSelect;
    if (!select || !this.view) return;
    select.value = this.view.mode;
    select.dataset.mode = this.view.mode;
    select.disabled = this.view.covered;
  }

  // --- the suggestions

  // id -> what it is and where (see summarize in suggest.js). Complete once
  // the index has read the whole of a long document; see `ready`.
  get suggestions() {
    this.index?.update();
    return this.index?.suggestions ?? new Map();
  }

  get ready() {
    return Boolean(this.index?.update());
  }

  count() {
    return this.suggestions.size;
  }

  // In document order.
  list() {
    return [...this.suggestions.values()].sort((a, b) => a.from - b.from);
  }

  accept(id) {
    return this._answer([id], true, 'suggest.accepted');
  }

  reject(id) {
    return this._answer([id], false, 'suggest.rejected');
  }

  acceptAll() {
    return this._answer(null, true, 'suggest.allAccepted');
  }

  rejectAll() {
    return this._answer(null, false, 'suggest.allRejected');
  }

  _answer(ids, accept, said) {
    const done = this._resolve(ids, accept);
    if (done) this.view.announce(t(said));
    return done;
  }

  // One undo step, in any mode but a read-only one. The selection stays
  // with its text.
  _resolve(ids, accept) {
    const view = this.view;
    if (!view || view.readOnly) return false;
    const { editor } = view;
    // While a long document is still being read the resolve reads it itself.
    const entries = this.index.update() ? this.index.entries : undefined;
    const sel = view.getSelection();
    const seq = editor.changeSeq();
    const done = view.command((ctx) => {
      const at = resolveSuggestions({ ...ctx, suggest: null }, ids, accept, entries);
      if (!at) return null;
      const kept = editor.mapPositions([sel.anchor, sel.head], seq);
      return kept ? { anchor: kept[0], head: kept[1] } : at;
    }, 'suggest');
    if (ids?.includes(this.active)) this.active = null;
    this.refresh();
    return done;
  }

  // "Accept all" that met one suggestion a peer had just rejected: the core
  // took the whole of it back, and the rest is still the user's to have.
  _answerAgain() {
    const left = this.view?.editor.takeUnanswered() ?? [];
    for (const accept of [true, false]) {
      const ids = left.filter((a) => a.accept === accept).map((a) => a.suggestion);
      if (ids.length) this._resolve(ids, accept);
    }
  }

  next() {
    return this._step(1);
  }

  previous() {
    return this._step(-1);
  }

  // Selects the suggestion after or before the caret, round the ends.
  _step(dir) {
    const view = this.view;
    if (!view) return false;
    this.index.update();
    const list = this.list();
    if (!list.length) return false;
    const { head } = view.getSelection();
    const at = list.findIndex((s) => s.id === this.active);
    let k;
    if (at >= 0) k = (at + dir + list.length) % list.length;
    else if (dir > 0) k = Math.max(0, list.findIndex((s) => s.from >= head));
    else {
      k = list.length - 1;
      while (k > 0 && list[k].from >= head) k--;
    }
    this.select(list[k].id);
    this._sayActive();
    return true;
  }

  // The host knows nothing of the authors that came with a Word file.
  authorName(id) {
    if (this.authors && !isImported(id)) return this.authors.name(id);
    return fileAuthorName(this.view.editor, id) ?? t(id === this.view.authorId() ? 'comments.you' : 'suggest.someone');
  }

  authorColor(id) {
    return (!isImported(id) && this.authors?.color?.(id)) || authorColor(id);
  }

  // Makes a suggestion the active one and selects what it covers, which
  // also brings it on screen.
  select(id) {
    const s = this.suggestions.get(id);
    if (!s || !this.view) return false;
    this._picked = id;
    if (!this._selectLines(id)) this.view.setSelection(s.from, s.to);
    this._pickedSel = { ...this.view.sel };
    this.setActive(id);
    this._want();
    return true;
  }

  // Selects the cells of the table rows or columns that `id` is about, if any.
  _selectLines(id) {
    const { view } = this;
    if (typeof view.editor.tableAt !== 'function') return false;
    let grid = null;
    let box = null;
    for (const e of this.index.entries) {
      if ((e.type !== 'row' && e.type !== 'cell') || !e.sugs.some((s) => s.id === id)) continue;
      const at = gridOfEntry(view.editor, e, grid);
      if (!at || (grid && at.open !== grid.open)) continue;
      grid = at;
      const slots = slotsOf(view.editor, grid, e);
      box = box ? [Math.min(box[0], slots[0]), Math.max(box[1], slots[1]), Math.min(box[2], slots[2]), Math.max(box[3], slots[3])] : slots;
    }
    const cellIn = (r, c) => grid.cells.find((x) => x.row <= r && r < x.row + x.rowspan && x.col <= c && c < x.col + x.colspan)?.pos;
    const [from, to] = box ? [cellIn(box[0], box[2]), cellIn(box[1], box[3])] : [];
    if (from === undefined || to === undefined || from === to) return false;
    view.cells.select(from, to);
    view._scrollSelectionIntoView();
    return true;
  }

  // Puts the keyboard on the card of the suggestion at the caret, if any.
  // Escape there goes back to the text.
  focusCard() {
    if (!this.active) {
      const { anchor, head } = this.view.sel;
      if (this.index.update()) this.setActive(this._at(Math.min(anchor, head), Math.max(anchor, head)));
    }
    if (!this.cards.has(this.active)) {
      this._want();
      this.refresh();
    }
    const card = this.cards.get(this.active)?.el;
    if (!card) return false;
    (card.querySelector('button') ?? card).focus();
    return true;
  }

  setActive(id) {
    if (this.active === id) return;
    this.active = id;
    this._paintActive();
    for (const [key, card] of this.cards) card.el.classList.toggle('tpw-active', key === id);
    this._schedule();
  }

  // As in Comments.
  _want() {
    this._wanted = true;
    this._schedule();
  }

  // The suggestion that `from` to `to` is in, or for a caret beside, if any.
  _at(from, to = from) {
    const { entries } = this.index;
    let lo = 0;
    let hi = entries.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const e = entries[mid];
      if (from < e.start) hi = mid - 1;
      else if (from > e.end) lo = mid + 1;
      else {
        const run = e.runs.find((r) => r.from <= from && to <= r.to);
        if (run) return (run.ins ?? run.del).id;
        if (to === e.start && e.sugs.length) return e.sugs[0].id;
        const within = e.formats.filter((f) => f.from <= from && to <= f.to);
        const format = within.find((f) => !f.block) ?? within[0];
        if (format) return format.id;
        break;
      }
    }
    // A table or row that is suggested is all around the caret.
    const { root } = this.view;
    const around = this.view._leafRowAt(from)?.el?.closest('[data-sug]');
    return around && root.contains(around) && around.contains(this.view._leafRowAt(to)?.el) ? around.dataset.sug : null;
  }

  _onSelection() {
    if (!this.view) return;
    const { anchor, head } = this.view.sel;
    const edit = this._edit;
    this._edit = null;
    const seen = `${anchor}:${head}`;
    const moved = seen !== this._seen;
    this._seen = seen;
    // A card's click selects its range; that must not hand the highlight to
    // a neighbour that starts where it does.
    if (this._picked) {
      if (anchor === this._pickedSel?.anchor && head === this._pickedSel.head) return;
      this._picked = null;
    }
    // A peer's edit moves the caret along with its text, and an answer or a
    // comment leaves it where it was. Neither says where the user is looking.
    if (edit === 'other' || (!edit && !moved)) return;
    this._follow = edit ?? 'moved';
    if (!edit && this.index.update()) this._followSelection();
  }

  // The active suggestion is the one the user's selection is in. After an
  // edit the next refresh() calls this, so that a key does not wait for the
  // index to read the change.
  _followSelection() {
    const typed = this._follow === 'own';
    this._follow = null;
    const { anchor, head } = this.view.sel;
    const id = this._at(Math.min(anchor, head), Math.max(anchor, head));
    // A card that lies over the page would come up over what is being typed.
    const was = this.active;
    if (typed && id !== was && this._over()) this.setActive(null);
    else this.setActive(id);
    if (!typed && this.active !== was) this._sayActive();
  }

  // Whose the active suggestion is and what it does: of that the text only has
  // the looks.
  _sayActive() {
    const s = this.active && this.suggestions.get(this.active);
    this.view.announce(s ? t('suggest.at', this.authorName(s.author), describeSuggestion(s)) : '', { key: 'suggestion' });
  }

  _over() {
    return this.doc.defaultView.getComputedStyle(this.panel).getPropertyValue('--tpw-suggestions-over').trim() === '1';
  }

  // The host's own colours, for what suggest-render.js draws.
  _paintAuthors(again = false) {
    if (!this.authors?.color) return;
    const { root } = this.view;
    if (again) this._colored.clear();
    for (const { dataset } of root.querySelectorAll('[data-sug-author]')) {
      const id = Number(dataset.sugAuthor);
      if (this._colored.has(id)) continue;
      this._colored.add(id);
      root.style.setProperty(`--tpw-sug-author-${id}`, this.authorColor(id) ?? '');
    }
  }

  _paintActive() {
    if (!this.view) return;
    for (const node of this.view.root.querySelectorAll('.tpw-sug-active')) {
      if (node.dataset.sug !== this.active) node.classList.remove('tpw-sug-active');
    }
    if (!this.active) return;
    for (const node of this.view.root.querySelectorAll('[data-sug]')) {
      if (node.dataset.sug === this.active) node.classList.add('tpw-sug-active');
    }
  }

  _schedule() {
    if (this._raf || !this.view) return;
    this._raf = this.doc.defaultView.requestAnimationFrame(() => {
      this._raf = 0;
      this.refresh();
    });
  }

  // --- the panel

  refresh() {
    if (this.view && !this._margin.pressed) this.view.keepingFocus(() => this._refresh());
  }

  _refresh() {
    const { view } = this;
    if (this._raf) this.doc.defaultView.cancelAnimationFrame(this._raf);
    this._raf = 0;
    const ready = this.index.update();
    const all = this.suggestions;
    // A long document is read in slices; the cards it has not got back to
    // yet stay as they are until it has.
    if (!ready) for (const id of this.cards.keys()) if (!all.has(id)) return;
    const wanted = this._wanted;
    this._wanted = false;
    if (this._follow && ready) this._followSelection();
    if (this.active && !all.has(this.active)) this.active = null;
    this._paintAuthors(true);
    this._paintActive();
    this._syncMode();
    this.panel.hidden = all.size === 0;
    this.scroller?.classList.toggle('tpw-has-suggestions', !this.panel.hidden);
    if (this.panel.hidden) {
      for (const c of this.cards.values()) c.el.remove();
      this.cards.clear();
      this._margin.clear();
      return;
    }

    const pageTop = this.page.getBoundingClientRect().top;
    const marks = new Map();
    for (const node of view.root.querySelectorAll('[data-sug]')) {
      const r = node.getBoundingClientRect();
      const seen = marks.get(node.dataset.sug);
      if (seen) seen.bottom = Math.max(seen.bottom, r.bottom - pageTop);
      else marks.set(node.dataset.sug, { y: r.top - pageTop, bottom: r.bottom - pageTop });
    }
    const rootTop = view.root.getBoundingClientRect().top - pageTop;
    let items = [];
    for (const s of this.list()) {
      let box = marks.get(s.id);
      // Not rendered (a virtualized window): where the view estimates its
      // block to be.
      if (!box && view._heights) {
        const hm = view._heights;
        const y = rootTop + hm.yOfBlock(Math.min(view.editor.blockAt(s.from), hm.count - 1));
        box = { y, bottom: y };
      }
      if (box) items.push({ id: s.id, ...box, at: s.from, s });
    }
    const over = this._over();
    if (over) {
      items = items.filter((it) => it.id === this.active);
      if (items.length && view._offer('holdsCards', this.panel, wanted)) items = [];
    }

    const shown = view._viewport();
    const lo = shown.top - pageTop - BAND;
    const hi = shown.bottom - pageTop + BAND;
    let tops = null;
    for (let pass = 0; pass < 3; pass++) {
      const sized = items.map((it) => ({ ...it, h: this.heights.get(it.id) ?? CARD_ESTIMATE }));
      if (over) tops = this._margin.float(sized[0], lo + BAND, hi - BAND);
      else tops = this._margin.layout(sized, this.active, { lo: lo + BAND, hi: hi - BAND });
      let moved = false;
      const keep = new Set();
      for (const it of items) {
        const top = tops.get(it.id);
        const h = this.heights.get(it.id) ?? CARD_ESTIMATE;
        if ((top + h < lo || top > hi) && it.id !== this.active) continue;
        keep.add(it.id);
        const card = this._card(it.s);
        if (card.el.parentNode !== this.panel) this.panel.appendChild(card.el);
        card.el.style.top = `${Math.round(top)}px`;
        card.el.classList.toggle('tpw-active', it.id === this.active);
        const measured = card.el.offsetHeight;
        if (measured && measured !== this.heights.get(it.id)) {
          this.heights.set(it.id, measured);
          moved = true;
        }
      }
      for (const [id, c] of this.cards) {
        if (!keep.has(id)) {
          c.el.remove();
          this.cards.delete(id);
        }
      }
      if (!moved) break;
    }
    orderCards(this.panel, items.filter((it) => this.cards.has(it.id)).map((it) => this.cards.get(it.id).el));
    this.layout = tops;
    // Virtualized heights settle after a render, which moves the marks
    // without any event; repeat until the layout is stable.
    const sig = view._heights ? items.map((it) => Math.round(it.y)).join() : '';
    if (sig !== this._sig) {
      this._sig = sig;
      if (sig) this._schedule();
    }
  }

  // The comment cards made these move.
  _moved(tops) {
    for (const [id, card] of this.cards) if (tops.has(id)) card.el.style.top = `${Math.round(tops.get(id))}px`;
    this.layout = tops;
    this._schedule();
  }

  _card(s) {
    const view = this.view;
    const name = this.authorName(s.author);
    const what = describeSuggestion(s);
    const color = this.authorColor(s.author);
    const sig = `${name}|${color}|${s.time}|${what}|${view.readOnly}`;
    let card = this.cards.get(s.id);
    if (card && card.sig === sig) return card;
    const doc = this.doc;
    const root = el(doc, 'div', 'tpw-sug-card');
    root.dataset.sug = s.id;
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', `${t('suggest.by', name)}: ${what}`);
    root.tabIndex = -1;
    if (color) root.style.setProperty('--tpw-sug-color', color);
    const head = el(doc, 'div', 'tpw-sug-head');
    head.append(el(doc, 'span', 'tpw-sug-author', name), el(doc, 'time', 'tpw-sug-time', fmtTime(s.time)));
    root.append(head, el(doc, 'div', 'tpw-sug-what', what));
    if (!view.readOnly) {
      const actions = el(doc, 'div', 'tpw-sug-actions');
      const act = (cls, key, fn) => {
        const b = el(doc, 'button', cls, t(key));
        b.type = 'button';
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          fn.call(this, s.id);
          this.view?.focus();
        });
        actions.appendChild(b);
      };
      act('tpw-sug-accept', 'suggest.accept', this.accept);
      act('tpw-sug-reject', 'suggest.reject', this.reject);
      root.append(actions);
    }
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.view?.focus();
    });
    // The text keeps its selection while a card is pressed.
    root.addEventListener('mousedown', (e) => e.preventDefault());
    root.addEventListener('click', () => {
      this.select(s.id);
      // The text can have a comment too.
      this._margin.pick();
      this.view?.focus();
    });
    // A peer who types on in it must not take the keyboard off its buttons,
    // nor bring back whoever has scrolled on.
    const at = card?.el.contains(activeBy(card.el)) ? [...card.el.querySelectorAll('button')].indexOf(activeBy(card.el)) : -1;
    card?.el.replaceWith?.(root);
    root.querySelectorAll('button')[at]?.focus({ preventScroll: true });
    card = { el: root, sig };
    this.cards.set(s.id, card);
    return card;
  }
}

// A Suggestions bound to `view` for as long as the view lives: its mode
// select, panel and listeners go when the view is destroyed.
export function attachSuggestions(view, opts) {
  return new Suggestions(opts).attach(view);
}
