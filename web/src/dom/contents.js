// The table of contents as the view draws it: a list of links to the headings,
// read off the document again whenever those change. The document only says that
// there is one (contentsText in clipboard-ir.js), so following the headings is
// no edit: nothing to undo and nothing for peers.
import { watchHeadings, outlineIndexFor } from './outline-index.js';
import { goTo } from './places.js';
import { eachBlock } from '../anchors.js';
import { breakOf } from '../clipboard-ir.js';
import { directionOf } from '../text-direction.js';
import { t } from './phrases.js';

let views = 0;

// The blocks of a copy, where a contents block also says what it lists: for
// other programs, which do not have the headings to read that off.
export function withContents(view, blocks) {
  for (const b of eachBlock(blocks)) {
    if (breakOf(b) === 'toc') b.contents = outlineIndexFor(view.editor).readNow().headings.map(({ level, text }) => ({ level, text }));
  }
  return blocks;
}

export class ContentsBlocks {
  constructor(view) {
    this.view = view;
    // For ids on paper, where a page can have several editors.
    this.id = `wg-${++views}`;
    // Those drawn, by element: { levels, list }, `list` what is in it.
    this.blocks = new Map();
    this._stop = null;
  }

  // The element for a contents block with `levels` levels.
  draw(levels) {
    const el = this.view.doc.createElement('span');
    el.className = 'wg-toc';
    el.setAttribute('aria-label', t('toc.label'));
    el.addEventListener('keydown', (e) => this._onKeyDown(e));
    this.blocks.set(el, { levels, list: null });
    this._stop ??= watchHeadings(this.view, () => this.refresh());
    this._fill(el, this._now());
    return el;
  }

  // Null while a long document is read for the first time.
  _now() {
    const index = outlineIndexFor(this.view.editor);
    return index.ready ? index.headings : null;
  }

  refresh() {
    for (const el of this.blocks.keys()) if (!el.isConnected) this.blocks.delete(el);
    if (!this.blocks.size) {
      this._stop?.();
      this._stop = null;
      return;
    }
    const now = this._now();
    this.view.redrawing(() => {
      for (const el of this.blocks.keys()) this._fill(el, now);
    });
  }

  // Only the entries that changed are made again.
  _fill(el, headings) {
    const block = this.blocks.get(el);
    const list = headings && headings.map((h, i) => ({ ...h, i })).filter((h) => h.level <= block.levels);
    const { doc } = this.view;
    // A list without items is announced as broken.
    el.setAttribute('role', list?.length ? 'list' : 'group');
    if (!list?.length) {
      block.list = [];
      const note = doc.createElement('span');
      note.className = 'wg-toc-empty';
      note.textContent = list ? t('toc.empty') : t('toc.reading');
      el.replaceChildren(note);
      return;
    }
    // Setting it again has the browser lay out every line again.
    const dir = directionOf(null, list[0].text);
    if (el.dir !== dir) el.dir = dir;
    if (!block.list?.length) el.replaceChildren();
    const old = block.list ?? [];
    const top = Math.min(...list.map((h) => h.level));
    const same = (a, b) => a.text === b.text && a.level - block.top === b.level - top;
    let a = 0;
    while (a < old.length && a < list.length && same(old[a], list[a])) a++;
    let z = 0;
    while (z < old.length - a && z < list.length - a && same(old[old.length - 1 - z], list[list.length - 1 - z])) z++;
    const lines = [...el.children];
    // A line that stays an element saves the browser laying out the others.
    const changed = lines.slice(a, lines.length - z);
    const now = list.slice(a, list.length - z);
    now.slice(0, changed.length).forEach((h, k) => this._say(changed[k], h, h.level - top));
    for (const line of changed.slice(now.length)) line.remove();
    const fresh = now.slice(changed.length).map((h) => this._line(h, h.level - top));
    if (fresh.length) {
      const before = lines[lines.length - z] ?? null;
      const some = doc.createDocumentFragment();
      some.append(...fresh);
      el.insertBefore(some, before);
    }
    block.list = list;
    block.top = top;
    this._tabStop(el);
  }

  _line(h, depth) {
    const { doc } = this.view;
    const line = doc.createElement('span');
    line.className = 'wg-toc-line';
    line.setAttribute('role', 'listitem');
    // Firefox gives no <a> in text that can be edited the focus, and dragging one
    // would take its address where here the block goes.
    const link = doc.createElement('span');
    link.className = 'wg-toc-link';
    link.setAttribute('role', 'link');
    link.tabIndex = -1;
    link.dir = 'auto';
    line.append(link);
    this._say(line, h, depth);
    return line;
  }

  _say(line, { text }, depth) {
    line.setAttribute('aria-level', String(depth + 1));
    line.style.setProperty('--wg-depth', String(depth));
    if (line.firstChild.textContent !== text) line.firstChild.textContent = text;
  }

  linksIn(el) {
    return [...el.getElementsByClassName('wg-toc-link')];
  }

  // With the text locked, Tab gets to the links. In text that can be edited it
  // would stop there each time it comes back to the text.
  _tabStop(el) {
    const first = el.querySelector('.wg-toc-link');
    const stop = el.querySelector('[tabindex="0"]');
    if (stop && stop !== first) stop.tabIndex = -1;
    if (first) first.tabIndex = this.view.readOnly ? 0 : -1;
  }

  readOnlyChanged() {
    for (const el of this.blocks.keys()) this._tabStop(el);
  }

  // Goes to the heading of an entry's link. The document may have changed since
  // the entry was drawn.
  follow(link) {
    const el = link.closest('.wg-toc');
    const k = this.linksIn(el).indexOf(link);
    const drawn = this.blocks.get(el)?.list[k];
    if (!drawn) return;
    const { headings } = outlineIndexFor(this.view.editor).readNow();
    const at = headings[drawn.i];
    const now = at?.text === drawn.text ? at : headings.find((h) => h.text === drawn.text && h.level === drawn.level) ?? at;
    if (now) goTo(this.view, now);
  }

  // Moves the focus from the contents block that is selected to its first link.
  enter() {
    const { view } = this;
    const { anchor, head } = view.getSelection();
    const leaf = view.index.leafAt(Math.min(anchor, head));
    if (leaf?.atom?.type !== 'toc') return false;
    const el = view._leafRowAt(leaf.start)?.el?.querySelector('.wg-toc');
    const first = el && this.linksIn(el)[0];
    first?.focus();
    return true;
  }

  _onKeyDown(e) {
    const link = e.target.closest('.wg-toc-link');
    if (!link || e.ctrlKey || e.metaKey || e.altKey) return;
    // What the text does with a key is about the selection.
    e.stopPropagation();
    const links = this.linksIn(e.currentTarget);
    const k = links.indexOf(link);
    const to = { ArrowDown: k + 1, ArrowRight: k + 1, ArrowUp: k - 1, ArrowLeft: k - 1, Home: 0, End: links.length - 1 }[e.key];
    if (e.key === 'Escape') this.view.focus();
    else if (e.key === 'Enter') this.follow(link);
    else if (to !== undefined) links[Math.max(0, Math.min(links.length - 1, to))].focus();
    else return;
    e.preventDefault();
  }

  // For paper: gives each heading that is drawn an id, and has the entries and
  // the links in the text lead there. Returns a function that undoes it.
  mark() {
    const { view } = this;
    const links = [...view.root.querySelectorAll('a[href^="#"]')];
    if (!this.blocks.size && !links.length) return () => {};
    const index = outlineIndexFor(view.editor).readNow();
    this.refresh();
    const undo = [];
    const set = (el, name, value) => {
      const was = el.getAttribute(name);
      undo.push(() => (was === null ? el.removeAttribute(name) : el.setAttribute(name, was)));
      el.setAttribute(name, value);
    };
    const elAt = new Map(view.leaves.map((leaf) => [leaf.start, leaf.el]));
    const ids = new Map();
    const mark = (place, id) => {
      const el = elAt.get(place.start);
      if (el && !ids.has(place)) set(el, 'id', id);
      ids.set(place, ids.get(place) ?? id);
    };
    if (this.blocks.size) index.headings.forEach((h, i) => mark(h, `${this.id}-${i}`));
    view.redrawing(() => {
      for (const [el, { list }] of this.blocks) {
        this.linksIn(el).forEach((entry, k) => {
          const a = view.doc.createElement('a');
          a.href = `#${this.id}-${list[k].i}`;
          a.append(...entry.childNodes);
          entry.append(a);
        });
      }
    });
    undo.push(() => view.redrawing(() => {
      for (const el of this.blocks.keys()) for (const entry of this.linksIn(el)) entry.textContent = entry.textContent;
    }));
    links.forEach((link, k) => {
      const place = index.place(link.getAttribute('href').slice(1));
      if (!place) return;
      mark(place, `${this.id}-p${k}`);
      set(link, 'href', `#${ids.get(place)}`);
    });
    return () => {
      for (const fn of undo) fn();
    };
  }

  destroy() {
    this._stop?.();
    this._stop = null;
    this.blocks.clear();
  }
}
