// Shows what a note says over its reference, for the mouse, for a reference
// that has the focus, and beside the caret, so that a reader need not leave the
// place. Mount with view.use(noteUi({ host })), where `host` is the positioned
// element the page scrolls with. Without it all of notes works but this.
import { t } from './phrases.js';
import { createLeaf } from './render.js';
import { elementOf, referenceAt } from './note-marks.js';
import { addHook } from './view-hooks.js';
import { keepPlaced, placeBy } from './place.js';
import { Toast } from './toast.js';

const REST_MS = 200;
// More than anybody reads in passing.
const MOST_ROWS = 6;
let made = 0;

export function noteUi({ host, notify = null }) {
  let ui = null;
  return {
    name: 'note-ui',
    // Before the keys that go to and fro, or that take a selection back.
    keymap: { Escape: () => ui.dismiss() },
    init(view) {
      ui = new NoteUi(view, host, notify);
    },
    noteSays(view, message) {
      ui.notify(message);
      return true;
    },
    destroy() {
      ui?.destroy();
      ui = null;
    },
  };
}

class NoteUi {
  constructor(view, host, notify) {
    this.view = view;
    this.doc = host.ownerDocument;
    if (!notify) this.toast = new Toast(host, (message) => view.announce(message, { key: 'note' }));
    this.notify = notify ?? ((message) => this.toast.show(message));
    this.el = this.doc.createElement('div');
    this.el.className = 'tpw-note-pop';
    this.el.id = `tpw-note-pop-${++made}`;
    this.el.setAttribute('role', 'tooltip');
    this.el.hidden = true;
    host.append(this.el);
    // The reference shown, and the one that Escape put away until the caret or
    // the pointer has been elsewhere.
    this.ref = null;
    this.away = null;
    this._abort = new AbortController();
    const { signal } = this._abort;
    const { root } = view;
    const over = (e) => (e.target.closest?.('.tpw-noteref') ?? null);
    root.addEventListener('pointerover', (e) => {
      if (e.pointerType === 'touch') return;
      const ref = over(e);
      if (ref) this._soon(() => this._show(ref));
      else if (this.ref) this._soon(() => this.update());
    }, { signal });
    root.addEventListener('pointerleave', (e) => {
      if (!this.el.contains(e.relatedTarget)) this._soon(() => this.update());
    }, { signal });
    // The pointer may go onto the text, to read on or to select it.
    this.el.addEventListener('pointerenter', () => clearTimeout(this._timer), { signal });
    this.el.addEventListener('pointerleave', () => this._soon(() => this.update()), { signal });
    root.addEventListener('focusin', (e) => over(e) && this._show(over(e)), { signal });
    root.addEventListener('focusout', (e) => over(e) && this.hide(), { signal });
    keepPlaced(this.el, () => this._place(), signal);
    this._undo = [
      addHook(view, 'onSelectionChange', () => this.update()),
      addHook(view, 'onRender', () => this._redraw()),
    ];
  }

  destroy() {
    clearTimeout(this._timer);
    this._abort.abort();
    for (const undo of this._undo) undo();
    this.toast?.destroy();
    this.el.remove();
  }

  _soon(fn) {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => !this.view._destroyed && fn(), REST_MS);
  }

  // By the caret: shown while it is right behind a reference and nothing is
  // selected.
  update() {
    const { view } = this;
    if (!view.notes.index.shape.labels.size) return this.hide();
    const { anchor, head } = view.getSelection();
    const at = anchor === head && view.hasFocus() ? referenceAt(view) : null;
    const ref = at && at.pos + 1 === head ? elementOf(view, at) : null;
    if (!ref) {
      this.away = null;
      if (!this.doc.activeElement?.matches?.('.tpw-noteref')) this.hide();
    } else if (this.away !== at.id) {
      const news = this.ref?.dataset.note !== at.id;
      this._show(ref);
      if (news && !view.readOnly) view.announce(this.el.textContent, { key: 'note' });
    }
  }

  dismiss() {
    if (this.el.hidden) return false;
    this.away = this.ref?.dataset.note ?? null;
    this.hide();
    return true;
  }

  hide() {
    clearTimeout(this._timer);
    this.ref?.removeAttribute('aria-describedby');
    this.ref = null;
    this.el.hidden = true;
  }

  _show(ref) {
    if (!ref.isConnected) return;
    if (this.ref !== ref) this.ref?.removeAttribute('aria-describedby');
    this.ref = ref;
    this._fill();
    this.el.hidden = false;
    ref.setAttribute('aria-describedby', this.el.id);
    this._place();
  }

  // Drawn as the document is, by the same code, so nothing in it can be more
  // than text.
  _fill() {
    const { view, el, ref } = this;
    const rows = view.notes.rowsOf(ref.dataset.note);
    const said = rows.some((r) => r.len);
    el.replaceChildren(...rows.slice(0, MOST_ROWS).map((r) => createLeaf(this.doc, r, view)));
    if (!said) el.textContent = view.notes.index.shape.notes.has(ref.dataset.note) ? t('note.empty') : ref.getAttribute('aria-label');
    // The picture of one is no place to go to by Tab.
    for (const link of el.querySelectorAll('a')) link.tabIndex = -1;
  }

  _redraw() {
    if (this.el.hidden) return;
    if (!this.ref.isConnected) this.hide();
    else this._show(this.ref);
  }

  _place() {
    if (this.ref?.isConnected) placeBy(this.el, this.ref.getBoundingClientRect());
  }
}
