// The controls for images: a toolbar item that inserts one from a file or an
// address, and on a selected image a popover (alt text, width, delete) and a
// corner handle that resizes it. Also shows why an image was refused, and what
// else a paste could not keep. All of
// it lives in the page beside the editor, never inside the contentEditable
// root. Mount with view.use(imageUi({ host, toolbar })), where `host` is the
// positioned element around the text and `notify(message)`, when given,
// replaces the toast.
import { deleteRange } from './commands.js';
import { parseImagePattern, imageDelta } from '../plugins/image-widget.js';
import { createPointerDrag } from '../plugins/pointer-drag.js';
import { pasteIR } from '../clipboard-paste.js';
import { safeAlt, safeImageUrl } from '../clipboard-ir.js';
import { IMAGE_ACCEPT, imageAddress } from '../clipboard-transfer.js';
import { normalizeUserUrl } from './format.js';
import { setImageFormat } from './format-changes.js';
import { addBar, NEAR } from './bars.js';
import { addHook } from './view-hooks.js';
import { keepPlaced, placeBy, putOver } from './place.js';
import { Toast } from './toast.js';
import { clipToTable } from './wide-table.js';
import { t } from './phrases.js';
import { activeBy, onScroll } from './tree.js';
import { imeKey } from './keymap.js';

const MIN_WIDTH = 40;
const WIDTHS = [25, 50, 75, 100];
const ICON = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="5.5" cy="6.5" r="1"/><path d="M2.5 12l3.5-3.5 2.5 2.5 2-2 3 3"/></svg>';

// Gives the image `leaf` another `alt` or `width`, and returns the edit to its
// text (see imageDelta), or null when nothing changes.
export function changeImage(ctx, leaf, change) {
  const delta = imageDelta(leaf.text, change);
  if (!delta) return null;
  const [from, to] = [leaf.start + delta.from, leaf.start + delta.to];
  setImageFormat(ctx, leaf, { ...parseImagePattern(leaf.text), ...change }, () => {
    ctx.editor.applyEdit(from, to, delta.insert, ctx.author, ctx.now(), -1);
  });
  return delta;
}

export function imageUi({ host, toolbar = null, notify = null }) {
  let ui = null;
  return {
    name: 'image-ui',
    init(view) {
      ui = new ImageUi(view, host, toolbar, notify);
    },
    readOnlyChanged(view, on) {
      ui.lock(on);
    },
    destroy() {
      ui?.destroy();
      ui = null;
    },
  };
}

class ImageUi {
  constructor(view, host, toolbar, notify) {
    this.view = view;
    this.host = host;
    this.doc = host.ownerDocument;
    // The selected image as {pos, seq}: a position inside its text, to be
    // mapped, since it can move while the popover has the focus.
    this.target = null;
    this._abort = new AbortController();
    this._buildForm();
    this._buildPopover();
    this._buildHandle();
    if (!notify) this.toast = new Toast(host, (message) => view.announce(message));
    this.notify = notify ?? ((message) => this.toast.show(message));

    const { signal } = this._abort;
    const { root } = view;
    root.addEventListener('tpw-paste-rejected', (e) => this._rejected(e.detail), { signal });
    root.addEventListener('tpw-paste-changed', (e) => {
      const what = [...e.detail.changed].map(([name, n]) => t(`docx.${name}`, n));
      this._say(t('paste.changed', what.join(', ')));
    }, { signal });
    root.addEventListener('tpw-upload-failed', (e) => this.notify(t('image.uploadFailed', e.detail.name || t('image.unnamed'))), { signal });
    // An image has its size only once it is loaded, and load does not bubble.
    root.addEventListener('load', () => this._place(), { signal, capture: true });
    onScroll(root, () => this._place(), signal);
    keepPlaced(this.form, () => this._placeForm(), signal);
    this._sizes = new ResizeObserver(() => this._place());
    this._sizes.observe(root);

    this._undo = [
      addBar(view, this.pop, NEAR.image, () => this._focusPopover()),
      addHook(view, 'onSelectionChange', () => this.update()),
      addHook(view, 'onRender', () => this.update()),
      // A group of its own, last: in a narrow window it goes to the overflow
      // menu before the lists do.
      toolbar?.addItem({ id: 'image', group: 'image', label: t('image.insert'), icon: ICON, run: () => this.openForm() }),
    ];
  }

  destroy() {
    this._abort.abort();
    this._sizes.disconnect();
    this.drag.abort();
    this.toast?.destroy();
    for (const undo of this._undo) undo?.();
    for (const el of [this.form, this.pop, this.handle]) el?.remove();
  }

  _el(tag, cls, attrs = {}, text = '') {
    const n = this.doc.createElement(tag);
    if (cls) n.className = cls;
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text) n.textContent = text;
    return n;
  }

  // What is being typed in either field waits there until it can be used. A
  // submit button that is off keeps Enter from it too.
  lock(on) {
    for (const button of [this.applyButton, this.chooseButton]) button.disabled = on;
    this.update();
  }

  // --- inserting

  _buildForm() {
    const form = this._el('form', 'tpw-image-pop tpw-image-form', { role: 'dialog', 'aria-label': t('image.insert') });
    form.hidden = true;
    this.form = form;
    this.fileInput = this._el('input', 'tpw-image-file', { type: 'file', accept: IMAGE_ACCEPT, multiple: '', tabindex: '-1', 'aria-label': t('image.choose') });
    this.fileInput.hidden = true;
    const choose = this._el('button', 'tpw-image-choose', { type: 'button' }, t('image.choose'));
    this.urlInput = this._el('input', 'tpw-image-url', {
      type: 'text', inputmode: 'url', placeholder: t('image.url'), 'aria-label': t('image.urlLabel'), spellcheck: 'false',
    });
    this.newAlt = this._el('input', 'tpw-image-new-alt', { type: 'text', placeholder: t('image.alt'), 'aria-label': t('image.altLabel') });
    this.applyButton = this._el('button', 'tpw-image-apply', { type: 'submit' }, t('image.apply'));
    this.chooseButton = choose;
    form.append(this.fileInput, choose, this.urlInput, this.newAlt, this.applyButton);
    this.host.appendChild(form);

    choose.addEventListener('click', () => {
      this.fileInput.value = '';
      this.fileInput.click();
    });
    this.fileInput.addEventListener('change', () => this._insertFiles([...this.fileInput.files]));
    this.urlInput.addEventListener('input', () => this.urlInput.removeAttribute('aria-invalid'));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      this._insertUrl();
    });
    form.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || imeKey(e)) return;
      e.preventDefault();
      this.closeForm();
      this.view.focus();
    });
    // Clicking back into the document abandons the form. The file dialog takes
    // the focus from the whole page, which does not.
    form.addEventListener('focusout', (e) => {
      if (this.doc.hasFocus() && !form.contains(e.relatedTarget)) this.closeForm();
    });
    form.addEventListener('mousedown', (e) => {
      if (!e.target.closest('input, button')) e.preventDefault();
    });
  }

  openForm() {
    const { view } = this;
    if (view.readOnly) return;
    this.pop.hidden = true;
    this.handle.hidden = true;
    for (const input of [this.urlInput, this.newAlt]) input.value = '';
    this.urlInput.removeAttribute('aria-invalid');
    this.form.hidden = false;
    this._placeForm();
    this.urlInput.focus({ preventScroll: true });
  }

  _placeForm() {
    const { view } = this;
    const leaf = view._leafRowAt(view.getSelection().head);
    const box = leaf && (view._caretRect(leaf, view.sel.head) ?? leaf.el?.getBoundingClientRect());
    if (box) placeBy(this.form, box, { gap: 8, within: this.host });
  }

  closeForm() {
    if (this.form.hidden) return;
    if (this.form.contains(activeBy(this.form))) this._backSoon();
    this.form.hidden = true;
    this.update();
  }

  _insertFiles(files) {
    if (!files.length) return;
    const alt = this.newAlt.value;
    this._backToText();
    this.view.cells.beforePaste();
    this.view._insertImageFiles(files, { alt });
  }

  _insertUrl() {
    const raw = this.urlInput.value.trim();
    const src = safeImageUrl(raw) ?? imageAddress(normalizeUserUrl(raw) ?? '', this.doc.baseURI);
    if (!src) {
      this.urlInput.setAttribute('aria-invalid', 'true');
      this.urlInput.focus();
      return;
    }
    const ir = [{ kind: 0, inlines: [], image: { src, alt: safeAlt(this.newAlt.value) } }];
    this._backToText();
    this.view.cells.beforePaste();
    this.view.command((ctx, from, to) => pasteIR(ctx, from, to, ir), 'paste');
  }

  _backToText() {
    this.form.hidden = true;
    this.view.focus();
  }

  // --- the selected image

  _buildPopover() {
    const pop = this._el('div', 'tpw-image-pop tpw-image-tools', { role: 'dialog', 'aria-label': t('image.label') });
    pop.hidden = true;
    this.pop = pop;
    this.altInput = this._el('input', 'tpw-image-alt', { type: 'text', placeholder: t('image.alt'), 'aria-label': t('image.altLabel') });
    const widths = this._el('span', 'tpw-image-widths', { role: 'group', 'aria-label': t('image.width') });
    this.widthButtons = [...WIDTHS, null].map((pct) => {
      const b = this._el('button', '', { type: 'button', 'data-width': pct ?? 'original' }, pct ? t('image.percent', pct) : t('image.original'));
      b.addEventListener('click', () => this._resize(pct ? this._percent(pct) : undefined));
      widths.appendChild(b);
      return { pct, b };
    });
    const remove = this._el('button', 'tpw-image-delete', { type: 'button' }, t('image.delete'));
    remove.addEventListener('click', () => this._delete());
    pop.append(this.altInput, widths, remove);
    this.host.appendChild(pop);

    // The image stays selected while its buttons are used with the mouse.
    pop.addEventListener('mousedown', (e) => {
      if (!e.target.closest('input')) e.preventDefault();
    });
    pop.addEventListener('keydown', (e) => {
      if (imeKey(e)) return;
      if (e.key === 'Escape') this.altInput.value = this._image()?.alt ?? '';
      else if (e.key !== 'Enter' || e.target !== this.altInput) return;
      e.preventDefault();
      if (this.view.readOnly && e.key === 'Enter') return;
      this._commitAlt();
      this.view.focus();
    });
    this.altInput.addEventListener('focusout', () => {
      const target = this.target;
      const value = this.altInput.value;
      // Changing the document puts the page's selection back in the text, so
      // it waits until the focus is where it was going.
      setTimeout(() => {
        if (this._abort.signal.aborted) return;
        const at = activeBy(this.pop);
        this._commitAlt(target, value);
        if (at && at !== activeBy(this.pop) && at !== this.doc.body) at.focus({ preventScroll: true });
      });
    });
  }

  _focusPopover() {
    if (this.pop.hidden) return false;
    this.altInput.focus({ preventScroll: true });
    this.altInput.select();
    return true;
  }

  // The leaf of the image `target` points at, or null.
  _leaf(target = this.target) {
    if (!target) return null;
    const { editor, index } = this.view;
    const at = editor.mapPositions([target.pos], target.seq);
    const leaf = at && index.leafAt(at[0]);
    return leaf?.atom?.type === 'image' ? leaf : null;
  }

  _image(target) {
    const leaf = this._leaf(target);
    return leaf && parseImagePattern(leaf.text);
  }

  update() {
    const { view } = this;
    if (this._abort.signal.aborted || this.drag.active) return;
    const { from, to } = view._range();
    const typing = activeBy(this.pop) === this.altInput;
    const row = from < to && (typing || !view.readOnly) && this.form.hidden ? view._leafRowAt(from) : null;
    const on = row?.atom?.type === 'image' && row.start === from && row.start + row.len === to;
    if (!on) {
      if (typing && this.altInput.value !== this.alt && !this._leaf()) this.notify(t('image.gone'));
      if (!this.pop.hidden && this.pop.contains(activeBy(this.pop))) this._backSoon();
      this.pop.hidden = true;
      this.handle.hidden = true;
      this.target = null;
      return;
    }
    this.target = { pos: from + 2, seq: view.editor.changeSeq() };
    this.pop.hidden = false;
    this.handle.hidden = false;
    if (!typing) this.altInput.value = this.alt = row.atom.alt;
    for (const { pct, b } of this.widthButtons) {
      const { width } = row.atom;
      const pressed = pct ? width !== undefined && Math.abs(width - this._percent(pct)) <= 1 : width === undefined;
      b.setAttribute('aria-pressed', String(pressed));
    }
    this._place();
  }

  // A peer who deletes the image takes the popover from under the user's hands.
  // The view may be rendering, so the focus goes to the text a little later,
  // unless it is somewhere else by then.
  _backSoon() {
    setTimeout(() => {
      if (this._abort.signal.aborted) return;
      const at = activeBy(this.pop);
      if (!at || at === this.doc.body || this.pop.contains(at) || this.form.contains(at)) this.view.takeFocus();
    });
  }

  // The rendered image, found anew each time: any render may replace it.
  _img() {
    const leaf = this._leaf();
    return (leaf && this.view._leafRowAt(leaf.start)?.el?.querySelector('[data-tpw-atom]')) ?? null;
  }

  _place() {
    if (this.pop.hidden && this.handle.hidden) return;
    const img = this._img();
    if (!img) return;
    const r = img.getBoundingClientRect();
    const host = this.host.getBoundingClientRect();
    const left = this._side(img) < 0;
    const seen = clipToTable(img, r);
    this.handle.style.visibility = seen && (left ? seen.left === r.left : seen.right === r.right) ? '' : 'hidden';
    this.handle.classList.toggle('tpw-image-handle-left', left);
    this.handle.style.left = `${(left ? r.left : r.right) - host.left}px`;
    this.handle.style.top = `${r.bottom - host.top}px`;
    if (!this.pop.hidden) placeBy(this.pop, seen ?? r, { gap: 8, within: this.host });
  }

  // --- changing it

  // Rewrites the image's text with `change` as one undo step.
  _rewrite(target, change) {
    return this.view.command((ctx, from, to, sel) => {
      const leaf = this._leaf(target);
      const { editor } = ctx;
      const seq = editor.changeSeq();
      const delta = leaf && changeImage(ctx, leaf, change);
      if (!delta) return null;
      if (from === leaf.start && to === leaf.start + leaf.len) return { anchor: from, head: to + delta.insert.length - (delta.to - delta.from) };
      const [anchor, head] = editor.mapPositions([sel.anchor, sel.head], seq);
      return { anchor, head };
    }, 'image');
  }

  _commitAlt(target = this.target, value = this.altInput.value) {
    const image = this._image(target);
    const alt = safeAlt(value);
    if (image && alt !== image.alt) this._rewrite(target, { alt });
  }

  // `width` undefined shows the image at its own size.
  _resize(width) {
    this._commitAlt();
    this._rewrite(this.target, { width });
  }

  _delete() {
    const leaf = this._leaf();
    if (!leaf) return;
    this.view.focus();
    this.view.command((ctx) => deleteRange(ctx, leaf.start, leaf.start + leaf.len), 'edit');
  }

  // The widest the image can show, which is its paragraph's width.
  _room() {
    const el = this._img()?.closest('.tpw-atom-block');
    if (!el) return 0;
    const { paddingLeft, paddingRight } = this.doc.defaultView.getComputedStyle(el);
    return el.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
  }

  _percent(pct) {
    return Math.max(MIN_WIDTH, Math.round((this._room() * pct) / 100));
  }

  // --- the corner handle

  _buildHandle() {
    this.handle = this._el('div', 'tpw-image-handle', { title: t('image.resize') });
    this.handle.hidden = true;
    this.host.appendChild(this.handle);
    let start = null;
    const show = (width) => {
      const img = this._img();
      if (img) img.style.width = width;
      this._place();
    };
    const revert = () => {
      show(start.style);
      start = null;
      this.update();
    };
    this.drag = createPointerDrag({
      onMove: (dx) => {
        start.width = Math.round(Math.max(MIN_WIDTH, Math.min(start.room, start.from + dx * start.per)));
        show(`${start.width}px`);
      },
      onEnd: () => {
        const { width, from, style } = start;
        if (width === undefined || width === Math.round(from)) {
          revert();
          return;
        }
        start = null;
        // Refused when the document was locked meanwhile.
        if (!this._rewrite(this.target, { width })) show(style);
        this.update();
      },
      onCancel: revert,
    });
    this.handle.addEventListener('mousedown', (e) => e.preventDefault());
    this.handle.addEventListener('pointerdown', (e) => {
      const img = this._img();
      if (!img || this.view.readOnly) return;
      const from = { style: img.style.width, from: img.getBoundingClientRect().width, room: this._room(), per: this._side(img) };
      if (!this.drag.start(e, this.handle)) return;
      start = from;
      this.pop.hidden = true;
    });
    this.doc.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !this.drag.active) return;
      e.preventDefault();
      e.stopPropagation();
      this.drag.abort();
      revert();
    }, { signal: this._abort.signal, capture: true });
  }

  // How much wider the image gets per pixel the handle moves right. A centred
  // one grows on both sides, and one on the right has its handle on the left.
  _side(img) {
    const block = img.closest('.tpw-atom-block');
    const { textAlign, direction } = this.doc.defaultView.getComputedStyle(block);
    if (textAlign === 'center') return 2;
    const right = textAlign === 'right' || textAlign === (direction === 'rtl' ? 'start' : 'end');
    return right ? -1 : 1;
  }

  // --- what went wrong

  // One paste can have several things to tell, and a notice takes the place of
  // the one before it.
  _say(message) {
    if (!this._said) {
      this._said = [];
      queueMicrotask(() => {
        this.notify(this._said.join(' '));
        this._said = null;
      });
    }
    this._said.push(message);
  }

  _rejected({ rejected, maxBytes }) {
    const keys = { size: 'image.tooBig', type: 'image.badType', read: 'image.unreadable' };
    const names = rejected.map((r) => r.name || t('image.unnamed')).join(', ');
    this._say(t(keys[rejected[0].reason] ?? 'image.unreadable', names, maxBytes / 1024 / 1024));
  }
}
