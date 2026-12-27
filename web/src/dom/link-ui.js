// Link popover for the DOM view, after Google Docs: Mod-K (or the toolbar
// button) opens a small form to add or edit the link on the selection, or
// to insert linked text at a caret; with the caret in a link a chip shows
// its address with Edit and Remove. The form also offers the headings of the
// document, those with the words typed so far. A selected picture is linked and shows its
// link the same way. The popover lives in the page beside
// the editor, never inside the contentEditable root.
import { normalizeUserUrl, safeHref } from './format.js';
import { linkAt, insertLinkedText, setMarkAttrIn } from './format-commands.js';
import { linkable, overRanges } from './commands.js';
import { addBar, NEAR } from './bars.js';
import { keepPlaced, placeBy } from './place.js';
import { t } from './phrases.js';
import { Toast } from './toast.js';
import { activeBy } from './tree.js';
import { imeKey, sideStep } from './keymap.js';
import { followLink, headingsOf, linkTo, placeOf } from './places.js';

// More than anyone reads through; typing finds the others.
const MAX_LISTED = 100;
let made = 0;

export class LinkUi {
  // `notify(message)`, when given, replaces the form's own toast.
  constructor(host, { notify = null } = {}) {
    this.host = host;
    if (!notify) this.toast = new Toast(host, (message) => this.view?.announce(message));
    this.notify = notify ?? ((message) => this.toast.show(message));
    this.view = null;
    this.mode = null;
    // The address whose chip Escape put away, while the caret stays in it.
    this.putAway = null;
    const doc = host.ownerDocument;
    const el = (tag, cls, attrs = {}) => {
      const n = doc.createElement(tag);
      if (cls) n.className = cls;
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      return n;
    };
    this.el = el('div', 'wg-link-pop', { contenteditable: 'false', role: 'dialog', 'aria-label': t('link.label') });
    this.el.hidden = true;

    this.form = el('form', 'wg-link-form');
    this.textInput = el('input', 'wg-link-text', { type: 'text', placeholder: t('link.text'), 'aria-label': t('link.textLabel') });
    this.urlInput = el('input', 'wg-link-url', {
      type: 'text', inputmode: 'url', placeholder: t('link.url'), 'aria-label': t('link.urlLabel'), spellcheck: 'false',
      autocomplete: 'off', role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false',
    });
    const apply = el('button', 'wg-link-apply', { type: 'submit' });
    apply.textContent = t('link.apply');
    this.applyButton = apply;
    this.list = el('div', 'wg-link-list', { role: 'listbox', id: `wg-link-list-${++made}`, 'aria-label': t('link.headings') });
    this.list.hidden = true;
    this.urlInput.setAttribute('aria-controls', this.list.id);
    this.form.append(this.textInput, this.urlInput, apply, this.list);
    // The headings in the list and the one that Enter takes.
    this.found = [];
    this.active = -1;

    this.chip = el('div', 'wg-link-chip');
    this.chipLink = el('a', 'wg-link-open', { target: '_blank', rel: 'noopener noreferrer' });
    // What changes the document; a read-only view hides it.
    this.editButtons = [];
    const edit = el('button', 'wg-link-edit', { type: 'button' });
    edit.textContent = t('link.edit');
    const remove = el('button', 'wg-link-remove', { type: 'button' });
    remove.textContent = t('link.remove');
    this.editButtons.push(edit, remove);
    this.chip.append(this.chipLink, edit, remove);
    this.el.append(this.form, this.chip);
    host.appendChild(this.el);

    this.form.addEventListener('submit', (e) => {
      e.preventDefault();
      this.apply();
    });
    this.form.addEventListener('keydown', (e) => {
      if (imeKey(e)) return;
      if (e.target === this.urlInput && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && this.found.length) {
        e.preventDefault();
        const n = this.found.length;
        this._activate(e.key === 'ArrowDown' ? (this.active + 1) % n : this.active < 1 ? n - 1 : this.active - 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
        this.view?.focus();
      }
    });
    this.chip.addEventListener('keydown', (e) => this._onChipKey(e));
    // Clicking back into the document abandons the form, as in Docs. Going to
    // another window, to copy the address there, does not.
    this.form.addEventListener('focusout', (e) => {
      if (this.mode === 'form' && doc.hasFocus() && !this.el.contains(e.relatedTarget)) this.close();
    });
    this.urlInput.addEventListener('input', () => {
      this.urlInput.removeAttribute('aria-invalid');
      this._find();
    });
    // The focus stays in the field.
    this.list.addEventListener('mousedown', (e) => e.preventDefault());
    this.list.addEventListener('click', (e) => {
      const k = [...this.list.children].indexOf(e.target.closest('[role=option]'));
      if (k < 0) return;
      this._activate(k);
      this.apply();
    });
    this.chipLink.addEventListener('click', (e) => {
      const href = this.chipLink.getAttribute('href');
      if (!href?.startsWith('#')) return;
      e.preventDefault();
      followLink(this.view, href);
    });
    this._abort = new AbortController();
    keepPlaced(this.el, () => this._replace(), this._abort.signal);
    for (const b of [edit, remove]) b.addEventListener('mousedown', (e) => e.preventDefault());
    edit.addEventListener('click', () => this.open());
    remove.addEventListener('click', () => this.remove());
  }

  // Binds to a (new) view and registers Mod-K on it.
  attach(view) {
    this.detach();
    this.view = view;
    // Work that goes on elsewhere, such as in the find bar, is not to be
    // covered by the chip.
    const away = new AbortController();
    const { signal } = away;
    const undefine = view.highlights.define({ 'link-pending': 'background:var(--wg-comment-pending,rgba(26,86,219,.22))' }, { screen: true });
    view.root.addEventListener('focusin', () => this.update(), { signal });
    view.root.addEventListener('focusout', ({ relatedTarget: to }) => {
      if (to && this.mode === 'chip' && !this.el.contains(to)) this.close();
    }, { signal });
    const removeBar = addBar(view, this.chip, NEAR.link, () => this._focusChip());
    const remove = view.use({
      name: 'link-ui',
      // Alt+Enter follows a link in Google Docs.
      keymap: { 'Mod-k': () => this.open(), 'Alt-Enter': () => this._follow(), Escape: () => this._hideChip() },
      placeGone: () => {
        this.notify(t('place.gone'));
        return true;
      },
      readOnlyChanged: (v, on) => {
        // The address waits in the form until it can be applied. A submit
        // button that is off keeps Enter from it too.
        this.applyButton.disabled = on;
        this.update();
      },
      destroy: () => {
        away.abort();
        this.close();
        undefine();
        this.view = null;
      },
    });
    this._remove = () => {
      removeBar();
      remove();
    };
  }

  detach() {
    const remove = this._remove;
    this._remove = null;
    remove?.();
  }

  destroy() {
    this.detach();
    this._abort.abort();
    this.toast?.destroy();
    this.el.remove();
  }

  // What the form edits: the link around a caret or a part of it that is
  // selected, the selected range, or a caret where new linked text goes.
  _target() {
    const view = this.view;
    const { anchor, head } = view.getSelection();
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    const link = linkAt(view.index, head);
    if (link && link.from <= from && link.to >= to) return { from: link.from, to: link.to, href: link.href, insert: false };
    return { from, to, href: '', insert: from === to };
  }

  open() {
    const { view } = this;
    if (!view || view.readOnly) return false;
    const at = this._target();
    if (!at.insert && !view.cells.active && !linkable(view.index, at.from, at.to)) return true;
    this.mode = 'form';
    this.inserts = at.insert;
    this.el.hidden = false;
    this.form.hidden = false;
    this.chip.hidden = true;
    this.textInput.hidden = !at.insert;
    this.textInput.value = '';
    // A link to a heading shows as the heading's words, which it keeps unless
    // somebody writes something else.
    this.shown = placeOf(view, at.href)?.text || at.href;
    this.urlInput.value = this.shown;
    this.href = at.href;
    this._find();
    this.urlInput.removeAttribute('aria-invalid');
    this._place(at.from, at.to);
    this._paint(at);
    this.urlInput.focus();
    this.urlInput.select();
    return true;
  }

  // Lists the headings with the words in the field, or all of them before
  // anything was typed. The first is what Enter takes, unless what was typed is
  // an address.
  _find() {
    const { view } = this;
    const typed = this.urlInput.value.trim();
    const words = typed === this.shown ? [] : typed.replace(/^#/, '').toLowerCase().split(/\s+/).filter(Boolean);
    this.seq = view.editor.changeSeq();
    const has = ({ text }) => {
      const low = text.toLowerCase();
      return words.every((w) => low.includes(w));
    };
    const all = headingsOf(view).filter(has);
    this.found = all.slice(0, MAX_LISTED);
    const top = Math.min(...this.found.map((h) => h.level));
    this.list.replaceChildren(...this.found.map((h, k) => {
      const option = view.doc.createElement('div');
      option.id = `${this.list.id}-${k}`;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-label', t('link.heading', h.text, h.level));
      option.style.setProperty('--wg-depth', String(h.level - top));
      option.dir = 'auto';
      option.textContent = h.text;
      return option;
    }));
    this.list.hidden = !this.found.length;
    this.urlInput.setAttribute('aria-expanded', String(!this.list.hidden));
    this._activate(words.length && !normalizeUserUrl(typed) ? 0 : -1);
    if (words.length) view.announce(all.length === 1 ? t('link.foundOne') : t('link.found', all.length), { key: 'link' });
    this._replace();
  }

  _activate(k) {
    this.active = k < this.found.length ? k : -1;
    [...this.list.children].forEach((option, i) => option.setAttribute('aria-selected', String(i === this.active)));
    const option = this.list.children[this.active];
    if (option) this.urlInput.setAttribute('aria-activedescendant', option.id);
    else this.urlInput.removeAttribute('aria-activedescendant');
    option?.scrollIntoView({ block: 'nearest' });
  }

  // The heading that was chosen in the list, where it is by now, or null.
  _chosen() {
    const { view } = this;
    const h = this.found[this.active];
    if (!h) return null;
    const [start] = view.mapPositions([h.start], this.seq) ?? [];
    return headingsOf(view).find((now) => now.start === start) ?? null;
  }

  // The browser stops showing the selection once the form has the focus.
  _paint({ from, to }) {
    const range = from < to ? this.view.highlights.rangeOf(from, to) : null;
    if (range) this.view.highlights.set('link-pending', [range], 1);
    else this.view.highlights.delete('link-pending');
  }

  apply() {
    const view = this.view;
    const raw = this.urlInput.value.trim();
    if (!raw) {
      // An empty address on an existing link removes it.
      this.remove();
      return;
    }
    const heading = this._chosen();
    const href = heading ? linkTo(view, heading) : raw === this.shown && this.href ? this.href : normalizeUserUrl(raw);
    if (!href) {
      this.urlInput.setAttribute('aria-invalid', 'true');
      this.urlInput.focus();
      return;
    }
    // Recomputed now rather than when the form opened, so an edit that
    // arrived from a peer meanwhile has already moved the positions.
    const at = this._target();
    const text = this.textInput.value || heading?.text || raw;
    this.mode = null;
    view.focus();
    if (at.insert) {
      view.command((ctx) => {
        const end = insertLinkedText(ctx, at.from, text, href, view.stickyMarks ?? -1);
        return { anchor: end, head: end };
      }, 'edit');
    } else {
      this._setLink(at, href);
    }
    this.close();
    // The address of a picture shows nowhere else.
    if (view.index.leafAt(at.from)?.atom) this.update();
  }

  remove() {
    const view = this.view;
    const link = linkAt(view.index, view.getSelection().head);
    this.mode = null;
    view.focus();
    if (link || view.cells.active) this._setLink(link, null);
    this.close();
  }

  // Links (or with a null `href` unlinks) `range`, or every selected cell.
  _setLink(range, href) {
    const view = this.view;
    const ranges = view.cells.active ? view.selectionRanges() : [range];
    view.command((ctx, from, to, sel) => (
      overRanges(ctx, ranges, (c, a, b) => setMarkAttrIn(c, a, b, 'link', href)) ? sel : null
    ), 'format');
  }

  close() {
    this.mode = null;
    this.el.hidden = true;
    this.view?.highlights.delete('link-pending');
  }

  _chipControls() {
    return [this.chipLink, ...this.editButtons].filter((c) => !c.hidden && (c !== this.chipLink || c.href));
  }

  _focusChip() {
    const first = this.mode === 'chip' ? this._chipControls()[0] : null;
    first?.focus({ preventScroll: true });
    return Boolean(first);
  }

  _onChipKey(e) {
    const by = sideStep(e, this.chip);
    if (e.key === 'Escape') this.view?.focus();
    else if (by) {
      const list = this._chipControls();
      list[(list.indexOf(e.target) + by + list.length) % list.length]?.focus();
    } else return;
    e.preventDefault();
  }

  _hideChip() {
    if (this.mode !== 'chip') return false;
    this.putAway = linkAt(this.view.index, this.view.getSelection().head)?.href ?? null;
    this.close();
    return true;
  }

  // The link the caret is in, or that of the picture that is selected.
  _link() {
    const { index } = this.view;
    const { anchor, head } = this.view.getSelection();
    const link = linkAt(index, head);
    const whole = link && index.leafAt(head).atom && link.from === Math.min(anchor, head) && link.to === Math.max(anchor, head);
    return anchor === head || whole ? link : null;
  }

  _follow() {
    const link = this._link();
    if (link) followLink(this.view, link.href);
    return Boolean(link);
  }

  // Whether something other than the text and the popover has the focus.
  _elsewhere() {
    const { doc, root } = this.view;
    const at = activeBy(root, this.el);
    return Boolean(at) && at !== doc.body && !root.contains(at) && !this.el.contains(at);
  }

  // After every selection change: the chip follows a caret inside a link.
  update() {
    this.view?.keepingFocus(() => this._update());
  }

  _update() {
    if (this.mode === 'form') {
      const at = this._target();
      // A peer took out what was to be linked. Its address would go into the
      // text as new words.
      if (at.insert && !this.inserts) {
        if (this.urlInput.value !== this.href) this.notify(t('link.wordsGone'));
        this.close();
      } else {
        this._paint(at);
        this._place(at.from, at.to);
      }
      return;
    }
    const link = this._elsewhere() ? null : this._link();
    const href = link ? safeHref(link.href) : null;
    if (link?.href !== this.putAway) this.putAway = null;
    if (!link || this.putAway !== null) {
      this.close();
      return;
    }
    this.mode = 'chip';
    this.el.hidden = false;
    this.form.hidden = true;
    this.chip.hidden = false;
    for (const b of this.editButtons) b.hidden = this.view.readOnly;
    const place = placeOf(this.view, link.href);
    this.chipLink.textContent = place === null ? t('place.gone') : place?.text || link.href;
    this.chipLink.classList.toggle('wg-link-gone', place === null);
    if (href && place !== null) this.chipLink.href = href;
    else this.chipLink.removeAttribute('href');
    this._place(link.from, link.to);
  }

  _replace() {
    if (!this.view) return;
    const at = this.mode === 'form' ? this._target() : linkAt(this.view.index, this.view.getSelection().head);
    if (at) this._place(at.from, at.to);
  }

  // Under [from, to], or over it at the foot of the window.
  _place(from, to) {
    const view = this.view;
    const a = view.posToDom(from);
    const b = view.posToDom(to);
    if (!a || !b) return;
    const range = view.doc.createRange();
    try {
      range.setStart(a.node, a.offset);
      range.setEnd(b.node, b.offset);
    } catch {
      return;
    }
    const rects = range.getClientRects();
    const box = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
    const first = rects.length ? rects[0] : box;
    let { top } = first;
    let { bottom } = box;
    // The controls of a selected picture are beside it already.
    const tools = view.index.leafAt(from)?.atom && this.host.querySelector('.wg-image-tools:not([hidden])')?.getBoundingClientRect();
    if (tools) [top, bottom] = [Math.min(top, tools.top), Math.max(bottom, tools.bottom)];
    placeBy(this.el, { left: first.left, right: box.right, top, bottom }, { within: this.host });
  }
}
