// Minimal peer caret + selection drawing for the canvas EditorView, used by
// the networked demo. The DOM view (docs/superpowers/specs/2026-12-20-dom-view-design.md)
// will own presence rendering; this stays a thin overlay until then.
//
// Selections go through the decorate() seam (canvas fills). Carets are DOM
// bars in a layer inside the view's scroll element, positioned with the
// view's own position-to-pixel math (`_xyFromPos`), so they scroll with the
// text like widgets do.
import { blockContentStart } from './block-pos.js';
import { colorWithAlpha } from './colors.js';
import { safeColor } from './dom/remote-cursors.js';

// A peer names its own colour, and `background` takes the address of a
// picture as gladly as a colour: every browser in the document would fetch it.
const colorOf = (p) => safeColor(p.color, '#888');

export function attachRemoteCarets(view, getPeers) {
  const layer = document.createElement('div');
  layer.className = 'tpw-remote-carets';
  view.scrollEl.append(layer);
  const styled = new Set();
  let peers = [];
  let raf = 0;

  const clsFor = (p) => `tpw-remote-sel-${p.client}`;

  view.use({
    name: 'remote-carets',
    decorate(lineIndex, line) {
      if (!peers.length) return [];
      const start = blockContentStart(view.editor, lineIndex);
      const end = start + line.text.length;
      const out = [];
      for (const p of peers) {
        const from = Math.max(Math.min(p.anchor, p.head), start);
        const to = Math.min(Math.max(p.anchor, p.head), end);
        if (to > from) out.push({ from: from - start, to: to - start, cls: clsFor(p) });
      }
      return out;
    },
    onTransaction() {
      update();
    },
  });

  function render() {
    peers = getPeers();
    for (const p of peers) {
      const cls = clsFor(p);
      if (!styled.has(cls)) {
        view.registerDecorationStyle(cls, { fill: colorWithAlpha(colorOf(p), 0.25) });
        styled.add(cls);
      }
    }
    const seen = new Set();
    for (const p of peers) {
      seen.add(p.client);
      let el = layer.querySelector(`[data-client="${CSS.escape(p.client)}"]`);
      if (!el) {
        el = document.createElement('div');
        el.className = 'tpw-remote-caret';
        el.dataset.client = p.client;
        const label = document.createElement('span');
        label.className = 'tpw-remote-caret-label';
        el.append(label);
        layer.append(el);
      }
      let xy;
      try {
        xy = view._xyFromPos(Math.min(p.head, view.editor.len()));
      } catch {
        el.hidden = true;
        continue;
      }
      el.hidden = false;
      el.style.transform = `translate(${xy.x}px, ${xy.y}px)`;
      el.style.height = `${xy.lineHeight}px`;
      // On the first line a label above the caret would be clipped by the
      // scroll box, so it hangs below instead.
      el.classList.toggle('label-below', xy.y < 16);
      el.style.background = colorOf(p);
      const label = el.firstChild;
      label.textContent = p.name || `author ${p.author}`;
      label.style.background = colorOf(p);
    }
    for (const el of [...layer.children]) if (!seen.has(el.dataset.client)) el.remove();
    view._schedulePaint();
  }

  function update() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      render();
    });
  }

  return {
    update,
    destroy() {
      cancelAnimationFrame(raf);
      layer.remove();
    },
  };
}
