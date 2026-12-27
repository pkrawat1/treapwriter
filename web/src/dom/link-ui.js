// Link popover for the DOM view, after Google Docs: Mod-K (or the toolbar
// button) opens a small form to add or edit the link on the selection, or
// to insert linked text at a caret; with the caret in a link a chip shows
// its address with Edit and Remove. A selected picture is linked and shows its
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
    });
    const apply = el('button', 'wg-link-apply', { type: 'submit' });
    apply.textContent = t('link.apply');
    this.applyButton = apply;
    this.form.append(this.textInput, this.urlInput, apply);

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
      if (e.key === 'Escape' && !imeKey(e)) {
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
    this.urlInput.addEventListener('input', () => this.urlInput.removeAttribute('aria-invalid'));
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
    this.urlInput.value = at.href;
    this.href = at.href;
    this.urlInput.removeAttribute('aria-invalid');
    this._place(at.from, at.to);
    this._paint(at);
    this.urlInput.focus();
    this.urlInput.select();
    return true;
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
    const href = normalizeUserUrl(raw);
    if (!href) {
      this.urlInput.setAttribute('aria-invalid', 'true');
      this.urlInput.focus();
      return;
    }
    // Recomputed now rather than when the form opened, so an edit that
    // arrived from a peer meanwhile has already moved the positions.
    const at = this._target();
    const text = this.textInput.value || raw;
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
    const href = link && safeHref(link.href);
    if (href) this.view.doc.defaultView.open(href, '_blank', 'noopener,noreferrer');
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
    this.chipLink.textContent = link.href;
    if (href) this.chipLink.href = href;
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
