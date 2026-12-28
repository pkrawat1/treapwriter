// Builds and places the DOM for rendered rows. A leaf becomes one block
// element holding its mark runs; containers become table/tr/td; consecutive
// list items share a ul or ol. Placement only moves elements that are out
// of place, so an unchanged document costs pointer comparisons.
import {
  PARAGRAPH, QUOTE, CODE, BULLET, ORDERED, TABLE, ROW, CELL, TASK, SOFT_BREAK, isHeading, isListKind, runsFromSpans, tableCells,
} from './model.js';
import { directionOf, ownDirection } from '../text-direction.js';
import { ListNumbering } from '../list-numbering.js';
import { MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE } from '../canvas/layout.js';
import {
  MARK_STRIKE, MARK_SUB, MARK_SUP, safeHref, runStyles, indentOf, alignOf, safeLang, atomLink,
} from './format.js';
import { columnPercents, spanWidth } from './table-grid.js';
import { commentIds } from './comments-core.js';
import { openKeys } from '../clipboard-ir.js';
import { suggestedRun, suggestedBlock } from './suggest-render.js';
import { parseSuggestion } from './suggest.js';
import { REF, noteId, withoutNote } from '../notes.js';
import { noteOf } from './model.js';

const SOFT_BREAK_RE = new RegExp(SOFT_BREAK, 'g');

export function leafTag(row) {
  if (row.atom) return 'P';
  if (isHeading(row.kind)) return `H${row.kind}`;
  if (row.kind === QUOTE) return 'BLOCKQUOTE';
  if (row.kind === CODE) return 'PRE';
  if (isListKind(row.kind)) return 'LI';
  return 'P';
}

const MARK_TAGS = [
  [MARK_CODE, 'code'], [MARK_SUB, 'sub'], [MARK_SUP, 'sup'], [MARK_STRIKE, 's'],
  [MARK_UNDERLINE, 'u'], [MARK_ITALIC, 'em'], [MARK_BOLD, 'strong'],
];

function wrapMarks(doc, node, marks, attrs, before, leaf) {
  // Innermost first, so <strong><em>..</em></strong> nests the same way
  // every time and the clipboard's HTML reader sees familiar markup.
  for (const [bit, tag] of MARK_TAGS) {
    if (marks & bit) {
      const el = doc.createElement(tag);
      el.appendChild(node);
      node = el;
    }
  }
  const styles = runStyles(attrs);
  if (styles.length) {
    const span = doc.createElement('span');
    for (const [prop, value] of styles) span.style[prop] = value;
    span.appendChild(node);
    node = span;
  }
  if (openKeys(attrs).length) {
    const span = doc.createElement('span');
    applyOpenAttrs(span, attrs);
    span.appendChild(node);
    node = span;
  }
  // Comment anchors carry only ids; whether one shows as highlighted depends
  // on the thread store, which the comments add-on applies after render.
  const ids = commentIds(attrs?.comment);
  if (ids.length) {
    const span = doc.createElement('span');
    span.className = 'tpw-comment';
    span.dataset.comment = ids.join(' ');
    span.appendChild(node);
    node = span;
  }
  return suggestedRun(doc, node, marks, attrs, before, leaf);
}

// A value that fails safeHref still renders as a link-styled element with no
// href.
function linkEl(doc, link) {
  const a = doc.createElement('a');
  const href = safeHref(link);
  if (href) {
    a.href = href;
    a.rel = 'noopener noreferrer nofollow';
  } else {
    a.className = 'tpw-link-inert';
  }
  return a;
}

// Consecutive runs with the same link share one <a>, so a link reads as
// one element however many formats it crosses.
// `notes` draws the references among them (note-marks.js), null in a note itself.
function appendRuns(doc, host, runs, leaf, notes) {
  let a = null;
  let aLink = null;
  let last = null;
  for (const run of notes ? runs.flatMap(aroundRefs) : runs) {
    const link = run.attrs?.link ?? null;
    if (link !== aLink) last = null;
    const inner = run.ref ? notes.reference(run.ref) : doc.createTextNode(run.text.replace(SOFT_BREAK_RE, '\n'));
    const node = wrapMarks(doc, inner, run.marks, run.attrs, last, leaf);
    if (node === last) continue;
    last = node;
    if (!link) {
      a = aLink = null;
      host.appendChild(node);
      continue;
    }
    if (!a || aLink !== link) {
      a = linkEl(doc, link);
      aLink = link;
      host.appendChild(a);
    }
    a.appendChild(node);
  }
}

// A run with each reference to a note in it on its own, as `ref` its id.
function aroundRefs(run) {
  const ref = noteId(run.attrs);
  if (!ref) return [run];
  const { attrs } = withoutNote(run);
  return run.text.split(REF).flatMap((text, i) => [...(i ? [{ ...run, attrs, text: REF, ref }] : []), ...(text ? [{ ...run, text }] : [])]);
}

// A host's own attributes (`x-mention`) as data-x-mention, for its CSS and
// click handlers. The values can come from a peer or a pasted page, so a
// host must check them like any input. Clears what an earlier render of a
// reused element left.
export function applyOpenAttrs(el, attrs) {
  const keys = openKeys(attrs);
  for (const key of el.tpwOpen ?? []) if (!keys.includes(key)) el.removeAttribute(`data-${key}`);
  for (const key of keys) el.setAttribute(`data-${key}`, attrs[key]);
  if (keys.length || el.tpwOpen) el.tpwOpen = keys;
}

function setStyleProp(el, name, value) {
  if (el.style[name] !== (value ?? '')) el.style[name] = value ?? '';
}

// Block attributes the element shows. Every one is set or cleared, since a
// reused element keeps whatever the previous render left on it.
function applyBlockAttrs(el, row) {
  const attrs = row.attrs ?? {};
  setStyleProp(el, 'textAlign', alignOf(attrs));
  setStyleProp(el, 'lineHeight', attrs.lineheight);
  setStyleProp(el, 'marginTop', attrs.spacebefore && `${attrs.spacebefore}pt`);
  setStyleProp(el, 'marginBottom', attrs.spaceafter && `${attrs.spaceafter}pt`);
  // Each block takes its direction from its own text. Source code reads left
  // to right whatever its comments are written in.
  const dir = attrs.dir ?? (row.atom ? null : row.kind === CODE ? 'ltr' : row.dirAs ?? 'auto');
  if (dir === null) el.removeAttribute('dir');
  else if (el.getAttribute('dir') !== dir) el.setAttribute('dir', dir);
  const indent = indentOf(attrs);
  if (indent) el.dataset.indent = String(indent);
  else delete el.dataset.indent;
  if (row.kind === TASK) {
    el.dataset.checked = attrs.checked === 'true' ? 'true' : 'false';
    // The box is drawn in CSS, so screen readers need the state spelled out.
    el.setAttribute('role', 'checkbox');
    el.setAttribute('aria-checked', el.dataset.checked);
  } else {
    delete el.dataset.checked;
    if (el.getAttribute('role') === 'checkbox') {
      el.removeAttribute('role');
      el.removeAttribute('aria-checked');
    }
  }
  const lang = row.kind === CODE ? safeLang(attrs.lang) : null;
  if (lang) el.dataset.lang = lang;
  else delete el.dataset.lang;
  applyOpenAttrs(el, attrs);
  suggestedBlock(el, row);
}

const rowDirection = (r) => r.attrs.dir ?? (r.kind === CODE ? 'ltr' : ownDirection(r.text));

// A line with no letter of its own reads the way the line before it does, as
// in Word and Docs. Left to dir="auto", every new line of an Arabic or Hebrew
// text would begin at the left, caret and bullet, until its first letter came.
// Such rows get `dirAs` and a signature that says so. Only lines of one
// container follow each other, and a picture between two is passed over. With
// none before it in its cell a line reads as the columns run, or the numbers
// in a Hebrew table would stand at the left and its words at the right.
export function followDirections(rows) {
  const last = [];
  // Whether the columns run from the right, for each container still open.
  const mirrored = [];
  for (const r of rows) {
    if (r.spacer) {
      last.length = 0;
      continue;
    }
    last.length = Math.min(last.length, r.depth + 1);
    mirrored.length = Math.min(mirrored.length, r.depth);
    if (!r.leaf) {
      last[r.depth] = null;
      mirrored[r.depth] = r.kind === TABLE ? r.attrs.dir === 'rtl' : mirrored[r.depth - 1];
      continue;
    }
    if (r.atom) continue;
    const own = rowDirection(r);
    const dir = own ?? last[r.depth] ?? (mirrored[r.depth - 1] ? 'rtl' : null);
    if (!own && dir === 'rtl') {
      r.dirAs = dir;
      r.sig += '|rtl';
    }
    last[r.depth] = dir;
  }
}

// The same for the one leaf `row`, drawn anew in place of rows[k]. Says whether
// it still reads the way that one did: if not, the lines after it may turn too.
export function followDirection(rows, k, row) {
  const own = rowDirection(row);
  let dir = own;
  let i = k - 1;
  for (; !dir && i >= 0 && rows[i].depth >= row.depth; i--) {
    const r = rows[i];
    if (r.depth > row.depth || r.atom) continue;
    if (!r.leaf) break;
    dir = r.dirAs ?? rowDirection(r);
  }
  for (; !dir && row.depth > 0 && i >= 0; i--) {
    const r = rows[i];
    if (r.kind !== TABLE || r.leaf || r.depth >= row.depth) continue;
    dir = r.attrs.dir ?? 'ltr';
  }
  if (!own && dir === 'rtl') {
    row.dirAs = dir;
    row.sig += '|rtl';
  }
  return (dir === 'rtl') === ((rows[k].dirAs ?? rowDirection(rows[k])) === 'rtl');
}

// Moves the selected look from the atom in `was` (what the last call returned)
// to the one in leaf element `leafEl`; either may be null. A render can have
// replaced the old element, so the class never travels with a row.
export function moveAtomSelection(was, leafEl) {
  const el = leafEl?.querySelector('[data-tpw-atom]') ?? null;
  if (was !== el) was?.classList.remove('tpw-atom-selected');
  el?.classList.add('tpw-atom-selected');
  return el;
}

// (Re)fills a leaf element from its row. `view` is only for atoms, whose
// type draws itself (atoms.js).
export function fillLeaf(el, row, view) {
  const doc = el.ownerDocument;
  el.textContent = '';
  // First, since the runs go by whose colour the block has.
  applyBlockAttrs(el, row);
  let host = el;
  if (el.nodeName === 'PRE') {
    host = doc.createElement('code');
    el.appendChild(host);
  }
  if (row.atom) {
    const link = atomLink(row);
    if (link) host = host.appendChild(linkEl(doc, link));
    const atom = host.appendChild(view.atoms.toDOM(row, view));
    const ids = commentIds(row.spans[0]?.[3]?.comment);
    if (ids.length) {
      atom.classList.add('tpw-comment');
      atom.dataset.comment = ids.join(' ');
    }
  } else {
    appendRuns(doc, host, runsFromSpans(row.text, row.spans), el, noteOf(row) ? null : view?.notes);
    // An empty line, or one ending in a soft break, has no height of its
    // own without a placeholder <br>, and Firefox no place for the caret
    // behind a number that ends a line.
    if (row.len === 0 || row.text.endsWith(SOFT_BREAK) || row.text.endsWith(REF)) {
      const br = doc.createElement('br');
      br.setAttribute('data-tpw-filler', '');
      host.appendChild(br);
    }
  }
  el.tpwText = row.text;
  return el;
}

export function createLeaf(doc, row, view) {
  const el = doc.createElement(leafTag(row));
  if (row.atom) el.className = 'tpw-atom-block';
  else if (row.kind > ORDERED || (row.kind !== PARAGRAPH && leafTag(row) === 'P')) el.dataset.kind = String(row.kind);
  return fillLeaf(el, row, view);
}

const REPLACED = 'img, svg, canvas, video, audio, iframe, embed, object';

// Puts the element of a host's atom, once it is on the page, in a box within
// the line when it is laid out as a block. Next to a block there is no place
// for a caret, and Chrome then sends what is typed to the paragraph after it,
// or without one drops it and sends no event.
export function boxAtom(leafEl) {
  const el = leafEl.querySelector('[data-tpw-atom]');
  const display = el && !el.matches(REPLACED) && el.ownerDocument.defaultView?.getComputedStyle(el).display;
  if (!display || /^inline/.test(display)) return;
  const box = el.ownerDocument.createElement('span');
  for (const { name, value } of [...el.attributes]) {
    if (name !== 'contenteditable' && name !== 'data-comment' && !name.startsWith('data-tpw-')) continue;
    box.setAttribute(name, value);
    el.removeAttribute(name);
  }
  box.setAttribute('data-tpw-box', '');
  if (el.classList.contains('tpw-comment')) {
    el.classList.remove('tpw-comment');
    box.classList.add('tpw-comment');
  }
  el.before(box);
  // Else a frame inside would load again.
  if (box.moveBefore) box.moveBefore(el, null);
  else box.append(el);
}

export function createContainer(doc, row) {
  if (row.kind === TABLE) {
    const table = doc.createElement('table');
    table.className = 'tpw-table';
    table.tpwColgroup = doc.createElement('colgroup');
    table.tpwTbody = doc.createElement('tbody');
    table.append(table.tpwColgroup, table.tpwTbody);
    return table;
  }
  if (row.kind === ROW) return doc.createElement('tr');
  if (row.kind === CELL) return doc.createElement('td');
  const div = doc.createElement('div');
  div.className = 'tpw-container';
  return div;
}

export function createSpacer(doc) {
  const el = doc.createElement('div');
  el.className = 'tpw-spacer';
  el.setAttribute('contenteditable', 'false');
  el.setAttribute('aria-hidden', 'true');
  return el;
}

// Makes `parent`'s children exactly `desired`, in order, touching only
// nodes that are out of place. The one holding `pin` stays where it is and
// the others go round it.
export function syncChildren(parent, desired, pin = null) {
  const keep = new Set(desired);
  let cur = parent.firstChild;
  for (const el of desired) {
    // Drop leaving children first so an element already in place is never
    // moved: moving the block under an IME composition ends the composition,
    // and a remote edit can delete blocks above it at any time.
    while (cur && cur !== el && !keep.has(cur)) {
      const next = cur.nextSibling;
      parent.removeChild(cur);
      cur = next;
    }
    if (pin && el.parentNode === parent && el.contains(pin)) {
      while (cur !== el) {
        const next = cur.nextSibling;
        parent.removeChild(cur);
        cur = next;
      }
    }
    if (cur === el) {
      cur = cur.nextSibling;
      continue;
    }
    parent.insertBefore(el, cur);
  }
  while (cur) {
    const next = cur.nextSibling;
    parent.removeChild(cur);
    cur = next;
  }
}

function placeTable(rows, i, opts, usedLists) {
  const t = rows[i];
  const { trs: tableRows, end } = tableCells(rows, i);
  const used = new Set();
  const trs = tableRows.map((tr) => {
    const tds = tr.cells.map((c) => {
      const blocks = placeBlocks(t.el.ownerDocument, c.leaves, usedLists, opts.pin);
      return { el: c.row && !c.row.leaf ? c.row.el : looseEl('td', blocks[0], used), blocks, attrs: c.row?.attrs };
    });
    return { el: tr.row ? tr.row.el : looseEl('tr', tds[0].el, used), tds };
  });
  let cols = Math.max(0, ...trs.map((tr) => tr.tds.length));
  const table = t.el;
  // Spans render only when they tile the grid as HTML lays them out: an
  // editor without native merges keeps the covered cells, which then show
  // one slot each rather than pushing the row out of the table.
  const spanned = opts.spans === false ? null : spanWidth(trs.map((tr) => tr.tds.map((td) => td.attrs)));
  if (spanned) cols = spanned;
  const attrs = t.attrs ?? {};
  const colKey = `${cols}|${attrs.colwidths ?? ''}`;
  if (table.tpwColKey !== colKey) {
    // Shares of the text column, from the colwidths attribute when it has
    // one per column; table-layout: fixed keeps typing in one cell from
    // resizing the others, but for a word that would break (fitTables).
    const was = table.tpwColgroup.children;
    const colEls = columnPercents(attrs.colwidths, cols).map((pct, k) => {
      const col = table.ownerDocument.createElement('col');
      col.style.width = `${pct}%`;
      // Until fitTables sets it again: a table that is narrower for a moment
      // loses the place it was scrolled to.
      const px = was[k]?.style.getPropertyValue('--tpw-col');
      if (px) col.style.setProperty('--tpw-col', px);
      return col;
    });
    syncChildren(table.tpwColgroup, colEls);
    table.tpwColKey = colKey;
    // For fitTables, which the view runs once this is in the page.
    table.tpwRoom = null;
  }
  if (attrs.headerrow === 'true') table.dataset.headerRow = 'true';
  else delete table.dataset.headerRow;
  // Which side the columns start from. What is in a cell has a direction of
  // its own, as in Word.
  const rtl = attrs.dir === 'rtl';
  if (rtl) table.dir = 'rtl';
  else table.removeAttribute('dir');
  suggestedBlock(table, { kind: TABLE, attrs });
  showSuggestedLines(trs, tableRows);
  syncChildren(table.tpwTbody, trs.map((tr) => tr.el), opts.pin);
  for (const tr of trs) {
    syncChildren(tr.el, tr.tds.map((td) => td.el), opts.pin);
    for (const td of tr.tds) {
      const cs = spanned ? Math.max(1, Number(td.attrs?.colspan ?? 1) | 0) : 1;
      const rs = spanned ? Math.max(1, Number(td.attrs?.rowspan ?? 1) | 0) : 1;
      if (td.el.colSpan !== cs) td.el.colSpan = cs;
      if (td.el.rowSpan !== rs) td.el.rowSpan = rs;
      if (rtl) td.el.dir = 'ltr';
      else if (td.el.dir) td.el.removeAttribute('dir');
      const header = tr === trs[0] && attrs.headerrow === 'true';
      if (header) td.el.setAttribute('role', 'columnheader');
      else if (td.el.hasAttribute('role')) td.el.removeAttribute('role');
      syncChildren(td.el, td.blocks, opts.pin);
    }
  }
  return end;
}

// What rows and the cells of columns show of the suggestions about them. A
// cell that goes on past the rows that would go moves down when they do, so
// it is not struck with them.
function showSuggestedLines(trs, rows) {
  const goes = rows.map(({ row }) => Boolean(row && parseSuggestion(row.attrs?.del)));
  trs.forEach((tr, r) => {
    if (rows[r].row) suggestedBlock(tr.el, rows[r].row);
    for (const td of tr.tds) {
      suggestedBlock(td.el, td);
      const span = Math.max(1, Number(td.attrs?.rowspan ?? 1) | 0);
      const stays = goes[r] && goes.slice(r, r + span).includes(false);
      if (stays || td.el.classList.contains('tpw-sug-stays')) td.el.classList.toggle('tpw-sug-stays', stays);
    }
  });
}

// The table cell or row around content that has none in the document. The
// one its first child is in already serves again, since moving a block ends
// an IME composition in it.
function looseEl(tag, child, used) {
  let el = child.parentNode;
  if (el?.nodeName !== tag.toUpperCase() || !el.classList.contains('tpw-loose') || used.has(el)) {
    el = child.ownerDocument.createElement(tag);
    el.className = 'tpw-loose';
  }
  used.add(el);
  return el;
}

const listTag = (kind) => (kind === ORDERED ? 'OL' : 'UL');

// A run of consecutive list items becomes nested lists, one level per
// indent step. A deeper list sits in a marker-less <li class="tpw-nest">
// after its parent item rather than inside it, so every leaf element holds
// only its own text and the position mapping never has to skip a sublist.
// Ordered items get an explicit value, so numbering per level does not
// depend on the browser skipping the wrapper items. `numbering` holds what
// the items before this run counted to.
function placeListRun(doc, items, used, pin, numbering) {
  const n = items.length;
  let k = 0;
  // The kind of the list at `level` that takes the next item, which may be
  // nested deeper in it.
  const kindAt = (level) => {
    const { kind, attrs } = items[k];
    return (indentOf(attrs) > level && numbering.open[level]) || kind;
  };
  // Any child's current parent will do, not only the first's: a peer can add
  // an item above the one under an IME composition, which must not move.
  const reuse = (kids, ok, make) => {
    let el = null;
    const pinned = pin && kids.find((kid) => kid.contains(pin));
    for (const kid of pinned ? [pinned, ...kids] : kids) {
      const c = kid.parentNode;
      if (c && ok(c) && !used.has(c)) {
        el = c;
        break;
      }
    }
    if (!el) el = make();
    used.add(el);
    return el;
  };
  const build = (level, kind) => {
    const children = [];
    const first = items[k];
    while (k < n) {
      const it = items[k];
      const lvl = indentOf(it.attrs);
      if (lvl < level || (lvl === level && it.kind !== kind)) break;
      if (lvl === level) {
        const number = numbering.item(kind, level, it.attrs?.start);
        if (number !== null && it.el.value !== number) it.el.value = number;
        children.push(it.el);
        k++;
        continue;
      }
      const nested = [];
      while (k < n && indentOf(items[k].attrs) > level) nested.push(build(level + 1, kindAt(level + 1)));
      const wrap = reuse(nested, (c) => c.nodeName === 'LI' && c.classList.contains('tpw-nest'), () => {
        const li = doc.createElement('li');
        li.className = 'tpw-nest';
        // Or it would count as one more item.
        li.setAttribute('role', 'none');
        return li;
      });
      syncChildren(wrap, nested, pin);
      children.push(wrap);
    }
    const tag = listTag(kind);
    const list = reuse(children, (c) => c.nodeName === tag, () => doc.createElement(tag));
    if (list.dataset.level !== String(level)) list.dataset.level = String(level);
    // The markers' side and the list's padding follow its first item.
    const rtl = first && (first.dirAs ?? directionOf(first.attrs, first.text)) === 'rtl';
    if (rtl) list.setAttribute('dir', 'rtl');
    else list.removeAttribute('dir');
    const tasks = kind === TASK;
    if (list.classList.contains('tpw-tasks') !== tasks) {
      list.classList.toggle('tpw-tasks', tasks);
      // Checkbox items are not listitems, so the list becomes a plain group.
      if (tasks) list.setAttribute('role', 'group');
      else list.removeAttribute('role');
    }
    syncChildren(list, children, pin);
    return list;
  };
  const lists = [];
  while (k < n) lists.push(build(0, kindAt(0)));
  return lists;
}

const inList = (r) => r?.leaf && !r.spacer && !r.atom && isListKind(r.kind);

// The elements for a run of leaves, with list items put into lists. They are
// counted on from `numbering`.
function placeBlocks(doc, leaves, usedLists, pin, numbering = new ListNumbering()) {
  const out = [];
  let i = 0;
  while (i < leaves.length) {
    if (!inList(leaves[i])) {
      numbering.end();
      out.push(leaves[i++].el);
      continue;
    }
    const items = [];
    while (inList(leaves[i])) items.push(leaves[i++]);
    out.push(...placeListRun(doc, items, usedLists, pin, numbering));
  }
  return out;
}

// What the blocks from `rows[from]` to the next spacer count on from, when a
// spacer hides what is before them.
function numberingBefore(rows, from, listsBefore) {
  // The levels that go on from a list other than the open one.
  let resume = 0;
  for (let i = from; i < rows.length && !rows[i].spacer; i++) {
    const r = rows[i];
    if (inList(r) && r.depth === 0 && r.attrs?.start === 'continue') resume |= 1 << indentOf(r.attrs);
  }
  if (!listsBefore || (!resume && !inList(rows[from]))) return new ListNumbering();
  return new ListNumbering(listsBefore(rows[from].idx, resume));
}

// Arranges every row's element under `root`. Rows are in document order;
// spacer rows (virtualization) are plain placeholders. `opts.spans: false`
// renders every table cell one slot wide (see placeTable). `opts.pin` is an
// element that must not move, `opts.listsBefore(idx, resume)` is the editor's,
// for numbering the lists behind a spacer.
export function placeRows(root, rows, opts = {}) {
  const top = [];
  const usedLists = new Set();
  let numbering = new ListNumbering();
  let hidden = false;
  let i = 0;
  while (i < rows.length) {
    const r = rows[i];
    if (r.spacer) {
      top.push(r.el);
      hidden = true;
      i++;
      continue;
    }
    if (hidden) numbering = numberingBefore(rows, i, opts.listsBefore);
    hidden = false;
    if (!r.leaf && r.kind === TABLE) {
      numbering.end();
      top.push(r.el);
      i = placeTable(rows, i, opts, usedLists);
    } else if (r.leaf) {
      const from = i;
      while (i < rows.length && rows[i].leaf && !rows[i].spacer) i++;
      top.push(...placeBlocks(root.ownerDocument, rows.slice(from, i), usedLists, opts.pin, numbering));
    } else {
      i++;
    }
  }
  syncChildren(root, top, opts.pin);
  markCutLists(root, top);
}

// A browser counts the items it is given, and a list that goes on behind a
// spacer has more. -1 says that nobody knows how many.
function markCutLists(root, top) {
  const cut = new Set();
  // `side` is the end of the list that is at the spacer. Lists nested there
  // are cut too.
  const add = (list, side) => {
    while (list && /^[OU]L$/.test(list.nodeName)) {
      for (const li of list.children) if (!li.hasAttribute('role')) cut.add(li);
      const last = list[side];
      list = last?.classList.contains('tpw-nest') ? last[side] : null;
    }
  };
  top.forEach((el, i) => {
    if (!el.classList.contains('tpw-spacer')) return;
    add(top[i - 1], 'lastElementChild');
    add(top[i + 1], 'firstElementChild');
  });
  for (const li of root.tpwCutItems ?? []) if (!cut.has(li)) li.removeAttribute('aria-setsize');
  for (const li of cut) li.setAttribute('aria-setsize', '-1');
  root.tpwCutItems = cut;
}

export { BULLET, ORDERED };
