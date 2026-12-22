// Peers' carets and selections over a DomView. The layer is a sibling of the
// contentEditable root inside the same positioned page, so it scrolls with
// the text, takes no part in layout, never holds the DOM selection and is
// invisible to the view's MutationObserver. Geometry comes from
// Range.getClientRects() on the rendered text, so line wrapping, fonts and
// bidi are the browser's own.
//
// Like Google Docs, a peer's name flag shows while they are active and fades
// after `flagMs`; a peer idle for `idleMs` loses the caret too, and both come
// back on their next move.
import { t } from './phrases.js';

const SAFE_COLOR = /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\(\s*[\d.]+(deg)?%?(\s*[,\s/]\s*[\d.]+%?){2,3}\s*\))$/i;
const MAX_RECTS = 400;
const MAX_NAME = 40;

// Colors and names come from peers: a color is only used if it is a plain
// hex/rgb/hsl value (it ends up in style attributes), a name only ever as
// text.
export function safeColor(color, fallback = '#1a73e8') {
  return typeof color === 'string' && SAFE_COLOR.test(color.trim()) ? color.trim() : fallback;
}

function safeName(name) {
  const s = typeof name === 'string' ? name.trim() : '';
  return (s || t('cursors.anonymous')).slice(0, MAX_NAME);
}

export class RemoteCursors {
  constructor(view, { host = view.root.parentElement, flagMs = 3000, idleMs = 60000, now = () => Date.now() } = {}) {
    this.view = view;
    this.host = host;
    this.flagMs = flagMs;
    this.idleMs = idleMs;
    this.now = now;
    this.peers = [];
    this.els = new Map(); // peer id -> {box, caret, flag, sels: []}
    const doc = host.ownerDocument;
    this.layer = doc.createElement('div');
    this.layer.className = 'wg-remote-layer';
    this.layer.setAttribute('aria-hidden', 'true');
    this.layer.setAttribute('contenteditable', 'false');
    host.appendChild(this.layer);
    this._frame = 0;
    this._timer = 0;
    this._onScroll = () => this.schedule();
    this._scroller = view.scroller;
    this._scroller?.addEventListener('scroll', this._onScroll, { passive: true });
    const win = doc.defaultView;
    win.addEventListener('resize', this._onScroll);
    this._resize = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(this._onScroll) : null;
    this._resize?.observe(view.root);
  }

  // `peers`: [{id, name, color, anchor, head, active}] in the view's local
  // coordinates; `active` is when the peer last moved.
  set(peers) {
    this.peers = peers;
    this.draw();
  }

  // Coalesces redraws to one per frame (scroll, resize, renders).
  schedule() {
    if (this._frame) return;
    const win = this.host.ownerDocument.defaultView;
    this._frame = win.requestAnimationFrame(() => {
      this._frame = 0;
      this.draw();
    });
  }

  destroy() {
    const win = this.host.ownerDocument.defaultView;
    if (this._frame) win.cancelAnimationFrame(this._frame);
    clearTimeout(this._timer);
    this._scroller?.removeEventListener('scroll', this._onScroll);
    win.removeEventListener('resize', this._onScroll);
    this._resize?.disconnect();
    this.layer.remove();
  }

  draw() {
    const now = this.now();
    const origin = this.host.getBoundingClientRect();
    const seen = new Set();
    let nextChange = Infinity;
    for (const p of this.peers) {
      seen.add(p.id);
      const idleFor = now - (p.active ?? now);
      const idle = idleFor >= this.idleMs;
      const flag = idleFor < this.flagMs;
      nextChange = Math.min(nextChange, flag ? this.flagMs - idleFor : idle ? Infinity : this.idleMs - idleFor);
      const els = this._elsFor(p.id);
      const color = safeColor(p.color);
      els.flag.textContent = safeName(p.name);
      els.box.style.setProperty('--wg-peer', color);
      els.box.classList.toggle('idle', idle);
      els.box.classList.toggle('flagged', flag);
      const geo = idle ? null : this._geometry(p, origin);
      els.box.hidden = !geo;
      if (!geo) continue;
      const { caret, rects } = geo;
      els.caret.style.transform = `translate(${caret.x}px, ${caret.y}px)`;
      els.caret.style.height = `${caret.h}px`;
      while (els.sels.length < rects.length) {
        const r = this.layer.ownerDocument.createElement('div');
        r.className = 'wg-remote-sel';
        els.box.insertBefore(r, els.caret);
        els.sels.push(r);
      }
      while (els.sels.length > rects.length) els.sels.pop().remove();
      rects.forEach((r, i) => {
        const s = els.sels[i].style;
        s.transform = `translate(${r.x}px, ${r.y}px)`;
        s.width = `${r.w}px`;
        s.height = `${r.h}px`;
      });
    }
    for (const [id, els] of this.els) {
      if (!seen.has(id)) {
        els.box.remove();
        this.els.delete(id);
      }
    }
    clearTimeout(this._timer);
    if (Number.isFinite(nextChange)) this._timer = setTimeout(() => this.draw(), Math.max(50, nextChange + 10));
  }

  _elsFor(id) {
    let els = this.els.get(id);
    if (els) return els;
    const doc = this.layer.ownerDocument;
    const box = doc.createElement('div');
    box.className = 'wg-remote';
    box.dataset.peer = String(id);
    const caret = doc.createElement('div');
    caret.className = 'wg-remote-caret';
    const flag = doc.createElement('div');
    flag.className = 'wg-remote-flag';
    caret.appendChild(flag);
    box.appendChild(caret);
    this.layer.appendChild(box);
    els = { box, caret, flag, sels: [] };
    this.els.set(id, els);
    return els;
  }

  // Caret box and selection rectangles in the host's coordinates, or null
  // when the peer's head is not rendered (virtualized away).
  _geometry(p, origin) {
    const view = this.view;
    const head = view.posToDom(p.head);
    if (!head) return null;
    const doc = this.host.ownerDocument;
    const caret = this._caretRect(head, doc);
    if (!caret) return null;
    const rel = (r) => ({ x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height });
    const rects = [];
    if (p.anchor !== p.head) {
      const a = view.posToDom(Math.min(p.anchor, p.head));
      const b = view.posToDom(Math.max(p.anchor, p.head));
      if (a && b) {
        const range = doc.createRange();
        range.setStart(a.node, a.offset);
        range.setEnd(b.node, b.offset);
        for (const r of this._textRects(range, doc)) rects.push(rel(r));
      }
    }
    return { caret: { x: caret.left - origin.left, y: caret.top - origin.top, h: caret.height }, rects };
  }

  _caretRect(point, doc) {
    const range = doc.createRange();
    range.setStart(point.node, point.offset);
    range.collapse(true);
    const r = range.getClientRects()[0];
    if (r && r.height) return r;
    // An empty block has no text to measure: use the block's own line box.
    const el = point.node.nodeType === 1 ? point.node : point.node.parentElement;
    if (!el) return null;
    const box = el.getBoundingClientRect();
    const style = doc.defaultView.getComputedStyle(el);
    const line = parseFloat(style.lineHeight) || box.height;
    return { left: box.left + (parseFloat(style.paddingLeft) || 0), top: box.top + (parseFloat(style.paddingTop) || 0), height: Math.min(line, box.height || line) };
  }

  // Rectangles of the selected text only. A range's own getClientRects()
  // also returns the border box of every element it fully contains, which
  // would paint whole blocks twice.
  _textRects(range, doc) {
    const out = [];
    const rootNode = range.commonAncestorContainer;
    if (rootNode.nodeType === 3) {
      for (const r of range.getClientRects()) out.push(r);
      return out;
    }
    const walker = doc.createTreeWalker(rootNode, 4 /* SHOW_TEXT */);
    const sub = doc.createRange();
    for (let n = walker.nextNode(); n && out.length < MAX_RECTS; n = walker.nextNode()) {
      if (!range.intersectsNode(n)) continue;
      sub.selectNodeContents(n);
      if (n === range.startContainer) sub.setStart(n, range.startOffset);
      if (n === range.endContainer) sub.setEnd(n, range.endOffset);
      for (const r of sub.getClientRects()) if (r.width > 0) out.push(r);
    }
    return out;
  }
}
