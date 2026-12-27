// The outline: a panel beside the page that lists the headings, shows the one
// the reader is in and goes to one on a click. Where there is no room beside the
// page it lies over it, and goes away once a heading was chosen.
import { imeKey } from './keymap.js';
import { updateLines } from './lines.js';
import { outlineIndexFor, watchHeadings } from './outline-index.js';
import { goTo } from './places.js';
import { addHook } from './view-hooks.js';
import { t } from './phrases.js';

const ICON = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 3.5h9M5 8h9M5 12.5h7"/><path d="M2 8h.01M2 12.5h.01" stroke-width="2"/></svg>';

export class OutlinePanel {
  // `scroller` is the element that scrolls the page and has it as a child.
  constructor(scroller) {
    this.scroller = scroller;
    this.view = null;
    this.isOpen = false;
    this.onToggle = null;
    this.list = [];
    this.current = null;
    this._undo = [];
    this._frame = 0;
    const doc = scroller.ownerDocument;
    const make = (tag, className, into) => {
      const el = doc.createElement(tag);
      el.className = className;
      into?.append(el);
      return el;
    };
    // Without a height, so that it takes no room from the page, and stays where
    // the page scrolls by.
    this.dock = make('div', 'wg-outline-dock');
    this.dock.hidden = true;
    this.el = make('nav', 'wg-outline', this.dock);
    this.el.setAttribute('aria-label', t('outline.label'));
    const head = make('div', 'wg-outline-head', this.el);
    make('span', '', head).textContent = t('outline.label');
    this.closeBtn = make('button', 'wg-outline-close', head);
    this.closeBtn.type = 'button';
    this.closeBtn.textContent = '\u00d7';
    this.closeBtn.title = t('outline.close');
    this.closeBtn.setAttribute('aria-label', t('outline.close'));
    this.note = make('p', 'wg-outline-empty', this.el);
    this.tree = make('div', 'wg-outline-list', this.el);
    // Firefox has Tab stop at what scrolls.
    this.tree.tabIndex = -1;
    this.tree.setAttribute('role', 'tree');
    this.tree.setAttribute('aria-label', t('outline.label'));

    // The caret stays in the text for a click.
    this.el.addEventListener('mousedown', (e) => e.preventDefault());
    this.closeBtn.addEventListener('click', () => this.close());
    this.tree.addEventListener('click', (e) => this._go([...this.tree.children].indexOf(e.target.closest('[role=treeitem]'))));
    this.el.addEventListener('keydown', (e) => this._onKeyDown(e));
  }

  attach(view) {
    const open = this.isOpen;
    this.close();
    this.view = view;
    if (open) this.open();
  }

  // Opens the panel. With `focus`, the keyboard goes to the heading that the
  // reader is in.
  open({ focus = false } = {}) {
    const { view } = this;
    if (!view) return;
    if (!this.isOpen) {
      this.isOpen = true;
      if (!this.dock.isConnected) this.scroller.prepend(this.dock);
      this.dock.hidden = false;
      this.scroller.classList.add('wg-has-outline');
      const soon = () => this._soon();
      const win = view.doc.defaultView;
      // Capture, as a scroll does not bubble.
      win.addEventListener('scroll', soon, { capture: true, passive: true });
      win.addEventListener('resize', soon);
      this._undo = [
        () => win.removeEventListener('scroll', soon, { capture: true }),
        () => win.removeEventListener('resize', soon),
        watchHeadings(view, () => this._fill()),
        addHook(view, 'onSelectionChange', soon),
        // A long document draws another part of itself after the scroll.
        addHook(view, 'onRender', soon),
      ];
      this._fill();
      this.onToggle?.();
    }
    if (focus) (this.tree.querySelector('[tabindex="0"]') ?? this.closeBtn).focus({ preventScroll: true });
  }

  close() {
    if (!this.isOpen) return;
    const inside = this._hasFocus();
    this.isOpen = false;
    this.dock.hidden = true;
    this.scroller.classList.remove('wg-has-outline');
    this.view.doc.defaultView.cancelAnimationFrame(this._frame);
    this._frame = 0;
    for (const undo of this._undo.splice(0)) undo();
    if (this.view._destroyed) return;
    if (inside) this.view.focus();
    this.onToggle?.();
  }

  toggle(opts) {
    if (this.isOpen) this.close();
    else this.open(opts);
  }

  destroy() {
    this.close();
    this.dock.remove();
    this.view = null;
  }

  _hasFocus() {
    return this.el.contains(this.el.getRootNode().activeElement);
  }

  _fill() {
    const index = outlineIndexFor(this.view.editor);
    // Null while a long document is read for the first time.
    const now = index.ready ? index.headings : null;
    this.note.textContent = now ? t('outline.empty') : t('toc.reading');
    this.note.hidden = Boolean(now?.length);
    updateLines(this.tree, this.list, now ?? [], {
      same: (a, b) => a.text === b.text && a.level === b.level,
      say: (item, h) => this._say(item, h),
      make: (h) => {
        const item = this.tree.ownerDocument.createElement('div');
        item.setAttribute('role', 'treeitem');
        item.tabIndex = -1;
        // Every heading starts on the same side, whichever way it reads.
        item.append(this.tree.ownerDocument.createElement('bdi'));
        return this._say(item, h);
      },
    });
    this.list = now ?? [];
    this.current = null;
    this._place();
  }

  _say(item, { text, level }) {
    item.firstChild.textContent = text;
    item.title = text;
    item.setAttribute('aria-level', String(level));
    item.style.setProperty('--wg-depth', String(level - 1));
    return item;
  }

  _soon() {
    this._frame ||= this.view.doc.defaultView.requestAnimationFrame(() => {
      this._frame = 0;
      if (this.isOpen && !this.view._destroyed) this._place();
    });
  }

  // Fits the panel to the part of the page that shows, and marks where the
  // reader is.
  _place() {
    const { view, el } = this;
    const area = view._viewport();
    const bottom = Math.min(area.bottom, view.doc.defaultView.innerHeight);
    const top = this.dock.getBoundingClientRect().top;
    // Where the scroller does not scroll but what it is in, the panel does not
    // stay by itself.
    const down = Math.max(0, Math.max(area.top, 0) - top);
    el.style.top = `${down}px`;
    el.style.height = `${Math.max(120, bottom - top - down)}px`;
    const index = outlineIndexFor(view.editor);
    index.update();
    this._mark(index.headingAt(this._here(area)));
  }

  // Where the reader is: at the caret as long as that shows, or else at the top
  // of what does.
  _here(area) {
    const { view } = this;
    const { head } = view.getSelection();
    const at = view._leafRowAt(head)?.el?.getBoundingClientRect();
    if (at && at.bottom > area.top && at.top < area.bottom) return head;
    const idx = view._topOfView()?.blocks[0]?.idx;
    return view.leaves.find((r) => r.idx === idx)?.start ?? head;
  }

  _mark(k) {
    const { children } = this.tree;
    if (k === this.current) return;
    const old = this.tree.querySelector('[aria-current]');
    old?.removeAttribute('aria-current');
    this.current = k;
    const item = children[k];
    item?.setAttribute('aria-current', 'true');
    if (!this._hasFocus()) this._stopAt(item ?? children[0]);
    if (!item) return;
    // Not scrollIntoView, which would move the page as well.
    const { offsetTop: top, offsetHeight: height } = item;
    const { scrollTop, clientHeight } = this.tree;
    if (top < scrollTop || top + height > scrollTop + clientHeight) this.tree.scrollTop = top - (clientHeight - height) / 2;
  }

  // One item is in the order of Tab, and the arrows go to the others.
  _stopAt(item) {
    const old = this.tree.querySelector('[tabindex="0"]');
    if (old && old !== item) old.tabIndex = -1;
    if (item) item.tabIndex = 0;
  }

  _go(k) {
    const h = this.list[k];
    if (!h) return;
    const { headings } = outlineIndexFor(this.view.editor).readNow();
    const at = headings[k];
    const now = at?.text === h.text ? at : headings.find((x) => x.text === h.text && x.level === h.level) ?? at;
    if (!now) return;
    if (this._covers()) this.close();
    goTo(this.view, now);
  }

  _covers() {
    return this.view.doc.defaultView.getComputedStyle(this.el).getPropertyValue('--wg-outline-over').trim() === '1';
  }

  _onKeyDown(e) {
    if (imeKey(e) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (this._covers()) this.close();
      else this.view.focus();
      return;
    }
    const items = [...this.tree.children];
    const k = items.indexOf(e.target);
    if (k < 0) return;
    const to = { ArrowDown: k + 1, ArrowUp: k - 1, Home: 0, End: items.length - 1 }[e.key];
    if (e.key === 'Enter' || e.key === ' ') this._go(k);
    else if (to === undefined) return;
    else {
      const item = items[Math.max(0, Math.min(items.length - 1, to))];
      this._stopAt(item);
      item.focus();
    }
    e.preventDefault();
  }
}

// A button that opens the outline, in text that is locked too.
export function addOutlineItem(toolbar, outline) {
  outline.onToggle = () => toolbar.update();
  return toolbar.addItem({
    id: 'outline',
    group: 'outline',
    label: t('outline.label'),
    icon: ICON,
    whenLocked: true,
    isActive: () => outline.isOpen,
    run: () => outline.toggle({ focus: true }),
  });
}
