// Decorations: colour and underline over text that the document knows
// nothing about (syntax colours, a spell checker's squiggles, search hits).
// They go through the CSS Custom Highlight API, which paints ranges without
// a node in the editable DOM. The view diffs that DOM against the model, and
// an IME works in it, so a decoration must never add to it. A browser
// without the API shows the text undecorated.
//
// A plugin takes part with two optional fields:
//
//   highlights: { keyword: 'color: #cf222e' }
//     What each name looks like, as CSS declarations. ::highlight() takes
//     colours, text-decoration, text-shadow and -webkit-text-stroke.
//
//   decorate(view, { from, to }) -> [{ from, to, name }]
//     The ranges to paint, in document positions. It runs after each render
//     and when scrolling brings other text near the window, for that text
//     only, and before the browser paints. It must not change the document
//     or the DOM. view.textBlocks(from, to) lists the text to look at. When
//     the answer depends on something else (a dictionary that has loaded),
//     call view.redecorate().
import { bisectLeaf } from './model.js';

const MARGIN_PX = 900;
const MAX_RANGES = 10000;
const NAME = /^[a-zA-Z][\w-]*$/;

// The registry of highlights belongs to the page, so every view needs names
// of its own. The count is kept on the page too: a page can hold two copies
// of this module.
function nextViewId() {
  const key = Symbol.for('wordgard.viewCount');
  globalThis[key] = (globalThis[key] ?? 0) + 1;
  return globalThis[key];
}

// One view's named highlights and their styles. The decorations below use
// it, and so do the find bar and the comments, whose ranges come from the
// user rather than from the text. Their names are 'find', 'find-current'
// and 'comment-pending'.
export class Highlights {
  constructor(view) {
    this.view = view;
    this.id = nextViewId();
    this._styles = new Set();
    this._names = new Set();
    this._style = null;
  }

  static supported(win) {
    return Boolean(win?.CSS?.highlights && win.Highlight);
  }

  nameOf(name) {
    return `wg-${this.id}-${name}`;
  }

  // Adds the look of some names and returns a function that takes it away.
  // `screen` leaves them out of print.
  define(styles, { screen = false } = {}) {
    const entry = { styles, screen };
    this._styles.add(entry);
    this._writeStyle();
    return () => {
      this._styles.delete(entry);
      this._writeStyle();
    };
  }

  // Paints `ranges` as `name`, in place of what it painted before. Where two
  // names cover the same text the higher `priority` wins.
  set(name, ranges, priority = 0) {
    const win = this.view.doc.defaultView;
    if (!Highlights.supported(win)) return;
    if (!ranges.length) {
      this.delete(name);
      return;
    }
    if (!this._style) this._writeStyle();
    const highlight = new win.Highlight(...ranges);
    highlight.priority = priority;
    win.CSS.highlights.set(this.nameOf(name), highlight);
    this._names.add(name);
  }

  delete(name) {
    if (!this._names.delete(name)) return;
    this.view.doc.defaultView?.CSS.highlights.delete(this.nameOf(name));
  }

  // The live range over [from, to), or null when either end is not rendered.
  rangeOf(from, to) {
    const { view } = this;
    const a = view.posToDom(from);
    const b = view.posToDom(to);
    if (!a || !b) return null;
    const range = view.doc.createRange();
    try {
      range.setStart(a.node, a.offset);
      range.setEnd(b.node, b.offset);
    } catch {
      // Text a composition has already taken out of the DOM.
      return null;
    }
    return range;
  }

  // Beside the editor when that is in a shadow tree, whose text styles from
  // outside do not reach.
  _writeStyle() {
    const { root, doc } = this.view;
    if (!this._styles.size) {
      this._style?.remove();
      this._style = null;
      return;
    }
    if (!root.isConnected || !Highlights.supported(doc.defaultView)) return;
    if (!this._style) {
      this._style = doc.createElement('style');
      const home = root.getRootNode();
      (home === doc ? doc.head : home).append(this._style);
    }
    const rules = [];
    for (const { styles, screen } of this._styles) {
      for (const [name, css] of Object.entries(styles)) {
        if (!NAME.test(name)) throw new TypeError(`Highlight name ${JSON.stringify(name)} must be letters, digits and dashes`);
        const rule = `::highlight(${this.nameOf(name)}){${css}}`;
        rules.push(screen ? `@media screen{${rule}}` : rule);
      }
    }
    this._style.textContent = rules.join('\n');
  }

  destroy() {
    for (const name of [...this._names]) this.delete(name);
    this._styles.clear();
    this._writeStyle();
  }
}

// Runs the plugins' decorate() and paints what they return.
export class Decorations {
  constructor(view) {
    this.view = view;
    // name -> [{ el, range }], `el` the leaf element it is in.
    this._painted = new Map();
    this._frame = 0;
    this._covered = null;
    this._printing = false;
    this._failed = new WeakSet();
    this._onPrint = (e) => {
      this._printing = e.type === 'beforeprint';
      this.schedule();
    };
  }

  _plugins() {
    return this.view._plugins.filter((p) => p.decorate);
  }

  // Before the next paint, so new text never shows undecorated first.
  schedule() {
    const { view } = this;
    const win = view.doc.defaultView;
    if (this._frame || !win || view._destroyed) return;
    if (!this._plugins().length) {
      this._listen(false);
      this._clear();
      return;
    }
    this._listen(true);
    // The page is printed before another frame comes.
    if (this._printing) this.run();
    else {
      this._frame = win.requestAnimationFrame(() => {
        this._frame = 0;
        this.run();
      });
    }
  }

  // The window moved over the text: paints on when it nears the end of what
  // is painted.
  moved() {
    if (this._frame || !this._covered) return;
    const near = this._visible(MARGIN_PX / 3);
    if (near && (near.from < this._covered.from || near.to > this._covered.to)) this.schedule();
  }

  run() {
    const { view } = this;
    if (view._destroyed) return;
    const range = this._visible(this._printing ? Infinity : MARGIN_PX);
    this._covered = range;
    if (!range) {
      this._clear();
      return;
    }
    // The block an IME is composing in differs from the model until the
    // composition ends. Its ranges are live and move with the composed text.
    const busy = view.composing?.el ?? null;
    const next = new Map();
    let left = MAX_RANGES;
    const add = (name, el, r) => {
      if (!next.has(name)) next.set(name, []);
      next.get(name).push({ el, range: r });
    };
    if (busy) {
      for (const [name, list] of this._painted) for (const { el, range: r } of list) if (el === busy) add(name, el, r);
    }
    for (const plugin of this._plugins()) {
      for (const d of this._ask(plugin, range)) {
        if (!NAME.test(d.name)) continue;
        const from = Math.max(d.from, range.from);
        const to = Math.min(d.to, range.to);
        for (let i = Math.max(0, bisectLeaf(view.leaves, from)); i < view.leaves.length; i++) {
          const leaf = view.leaves[i];
          if (leaf.start >= to || left <= 0) break;
          const a = Math.max(from, leaf.start);
          const b = Math.min(to, leaf.start + leaf.len);
          if (a >= b || leaf.atom || leaf.el === busy) continue;
          const r = view.highlights.rangeOf(a, b);
          if (r) add(d.name, leaf.el, r);
          left--;
        }
      }
    }
    for (const name of this._painted.keys()) if (!next.has(name)) view.highlights.delete(name);
    for (const [name, list] of next) view.highlights.set(name, list.map((x) => x.range));
    this._painted = next;
  }

  _ask(plugin, range) {
    try {
      return plugin.decorate(this.view, { ...range }) ?? [];
    } catch (err) {
      // Said once: this runs after every keystroke.
      if (!this._failed.has(plugin)) console.error(`Plugin ${plugin.name ?? ''}: decorate failed`, err);
      this._failed.add(plugin);
      return [];
    }
  }

  // From the start of the first leaf within `margin` of the window to the
  // end of the last one, or null when the view is hidden or empty.
  _visible(margin) {
    const { view } = this;
    const { leaves } = view;
    if (!leaves.length || (margin !== Infinity && view._hidden())) return null;
    const { top, bottom } = margin === Infinity ? { top: -Infinity, bottom: Infinity } : view._viewport();
    const first = (test) => {
      let lo = 0;
      let hi = leaves.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (test(leaves[mid].el.getBoundingClientRect())) hi = mid;
        else lo = mid + 1;
      }
      return lo;
    };
    let a = 0;
    let b = leaves.length;
    if (margin !== Infinity) {
      a = Math.min(first((r) => r.bottom > top - margin), leaves.length - 1);
      b = Math.max(a + 1, first((r) => r.top >= bottom + margin));
      // Cells of a row lie beside each other, so take whole tables.
      while (a > 0 && leaves[a].depth > 0) a--;
      while (b < leaves.length && leaves[b].depth > 0) b++;
    }
    const last = leaves[b - 1];
    return { from: leaves[a].start, to: last.start + last.len };
  }

  _listen(on) {
    if (Boolean(this._listening) === on) return;
    const win = this.view.doc.defaultView;
    this._listening = on;
    for (const type of ['beforeprint', 'afterprint']) win?.[on ? 'addEventListener' : 'removeEventListener'](type, this._onPrint);
  }

  _clear() {
    for (const name of this._painted.keys()) this.view.highlights.delete(name);
    this._painted = new Map();
    this._covered = null;
  }

  destroy() {
    this.view.doc.defaultView?.cancelAnimationFrame(this._frame);
    this._frame = 0;
    this._listen(false);
    this._clear();
  }
}
