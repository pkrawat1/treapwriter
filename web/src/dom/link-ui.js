// Link popover for the DOM view, after Google Docs: Mod-K (or the toolbar
// button) opens a small form to add or edit the link on the selection, or
// to insert linked text at a caret; with the caret in a link a chip shows
// its address with Edit and Remove. The popover lives in the page beside
// the editor, never inside the contentEditable root.
import { normalizeUserUrl, safeHref } from './format.js';
import { linkAt, insertLinkedText, setMarkAttrIn } from './format-commands.js';
import { overRanges } from './commands.js';

export class LinkUi {
  constructor(host) {
    this.host = host;
    this.view = null;
    this.mode = null;
    const doc = host.ownerDocument;
    const el = (tag, cls, attrs = {}) => {
      const n = doc.createElement(tag);
      if (cls) n.className = cls;
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      return n;
    };
    this.el = el('div', 'wg-link-pop', { contenteditable: 'false', role: 'dialog', 'aria-label': 'Link' });
    this.el.hidden = true;

    this.form = el('form', 'wg-link-form');
    this.textInput = el('input', 'wg-link-text', { type: 'text', placeholder: 'Text', 'aria-label': 'Text to display' });
    this.urlInput = el('input', 'wg-link-url', {
      type: 'text', inputmode: 'url', placeholder: 'Paste or type a link', 'aria-label': 'Link address', spellcheck: 'false',
    });
    const apply = el('button', 'wg-link-apply', { type: 'submit' });
    apply.textContent = 'Apply';
    this.form.append(this.textInput, this.urlInput, apply);

    this.chip = el('div', 'wg-link-chip');
    this.chipLink = el('a', 'wg-link-open', { target: '_blank', rel: 'noopener noreferrer' });
    const edit = el('button', 'wg-link-edit', { type: 'button' });
    edit.textContent = 'Edit';
    const remove = el('button', 'wg-link-remove', { type: 'button' });
    remove.textContent = 'Remove';
    this.chip.append(this.chipLink, edit, remove);
    this.el.append(this.form, this.chip);
    host.appendChild(this.el);

    this.form.addEventListener('submit', (e) => {
      e.preventDefault();
      this.apply();
    });
    this.form.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
        this.view?.focus();
      }
    });
    // Clicking back into the document abandons the form, as in Docs.
    this.form.addEventListener('focusout', (e) => {
      if (this.mode === 'form' && !this.el.contains(e.relatedTarget)) this.close();
    });
    this.urlInput.addEventListener('input', () => this.urlInput.removeAttribute('aria-invalid'));
    for (const b of [edit, remove]) b.addEventListener('mousedown', (e) => e.preventDefault());
    edit.addEventListener('click', () => this.open());
    remove.addEventListener('click', () => this.remove());
  }

  // Binds to a (new) view and registers Mod-K on it.
  attach(view) {
    this.view = view;
    this.close();
    view.use({ name: 'link-ui', keymap: { 'Mod-k': () => this.open() } });
  }

  // What the form edits: the link around a caret, the selected range, or a
  // caret where new linked text goes.
  _target() {
    const view = this.view;
    const { anchor, head } = view.getSelection();
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    const link = linkAt(view.index, head);
    if (from === to) return link ? { from: link.from, to: link.to, href: link.href, insert: false } : { from, to, href: '', insert: true };
    const inside = link && link.from <= from && link.to >= to;
    return { from, to, href: inside ? link.href : '', insert: false };
  }

  open() {
    if (!this.view) return false;
    const t = this._target();
    this.mode = 'form';
    this.el.hidden = false;
    this.form.hidden = false;
    this.chip.hidden = true;
    this.textInput.hidden = !t.insert;
    this.textInput.value = '';
    this.urlInput.value = t.href;
    this.urlInput.removeAttribute('aria-invalid');
    this._place(t.from, t.to);
    this.urlInput.focus();
    this.urlInput.select();
    return true;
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
    const t = this._target();
    const text = this.textInput.value || raw;
    this.mode = null;
    view.focus();
    if (t.insert) {
      view.command((ctx) => {
        const end = insertLinkedText(ctx, t.from, text, href, view.stickyMarks ?? -1);
        return { anchor: end, head: end };
      }, 'edit');
    } else {
      this._setLink(t, href);
    }
    this.close();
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
  }

  // After every selection change: the chip follows a caret inside a link.
  update() {
    if (!this.view || this.mode === 'form') return;
    const { anchor, head } = this.view.getSelection();
    const link = anchor === head ? linkAt(this.view.index, head) : null;
    const href = link ? safeHref(link.href) : null;
    if (!link) {
      this.close();
      return;
    }
    this.mode = 'chip';
    this.el.hidden = false;
    this.form.hidden = true;
    this.chip.hidden = false;
    this.chipLink.textContent = link.href;
    if (href) this.chipLink.href = href;
    else this.chipLink.removeAttribute('href');
    this._place(link.from, link.to);
  }

  // Under the last line of [from, to], inside the host's box.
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
    const hostBox = this.host.getBoundingClientRect();
    const maxLeft = Math.max(0, this.host.clientWidth - this.el.offsetWidth - 8);
    this.el.style.top = `${Math.round(box.bottom - hostBox.top + 6)}px`;
    this.el.style.left = `${Math.round(Math.min(Math.max(0, first.left - hostBox.left), maxLeft))}px`;
  }
}
