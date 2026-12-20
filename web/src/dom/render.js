// Builds and places the DOM for rendered rows. A leaf becomes one block
// element holding its mark runs; containers become table/tr/td; consecutive
// list items share a ul or ol. Placement only moves elements that are out
// of place, so an unchanged document costs pointer comparisons.
import {
  PARAGRAPH, QUOTE, CODE, BULLET, ORDERED, TABLE, ROW, CELL, SOFT_BREAK, isHeading, isListKind, runsFromSpans,
} from './model.js';
import { MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE } from '../canvas/layout.js';
import { parseMath } from '../plugins/math-render.js';
import { safeImageSrc } from '../plugins/image-widget.js';

const SOFT_BREAK_RE = new RegExp(SOFT_BREAK, 'g');

export function leafTag(row) {
  if (row.atom) return 'P';
  if (isHeading(row.kind)) return `H${row.kind}`;
  if (row.kind === QUOTE) return 'BLOCKQUOTE';
  if (row.kind === CODE) return 'PRE';
  if (isListKind(row.kind)) return 'LI';
  return 'P';
}

function wrapMarks(doc, node, marks) {
  // Innermost first, so <strong><em>..</em></strong> nests the same way
  // every time and the clipboard's HTML reader sees familiar markup.
  for (const [bit, tag] of [[MARK_CODE, 'code'], [MARK_UNDERLINE, 'u'], [MARK_ITALIC, 'em'], [MARK_BOLD, 'strong']]) {
    if (marks & bit) {
      const el = doc.createElement(tag);
      el.appendChild(node);
      node = el;
    }
  }
  return node;
}

function mathNode(doc, node) {
  const span = (cls, ...kids) => {
    const el = doc.createElement('span');
    if (cls) el.className = cls;
    el.append(...kids);
    return el;
  };
  const seq = (nodes) => span('wg-math-seq', ...nodes.map((n) => mathNode(doc, n)));
  switch (node.t) {
    case 'text':
    case 'sym':
      return doc.createTextNode(node.s);
    case 'frac':
      return span('wg-math-frac', span('wg-math-frac-num', seq(node.num)), span('wg-math-frac-den', seq(node.den)));
    case 'sqrt':
      return span('wg-math-sqrt', span('wg-math-sqrt-glyph', '√'), span('wg-math-sqrt-arg', seq(node.arg)));
    case 'sup':
    case 'sub': {
      const tag = doc.createElement(node.t);
      tag.appendChild(seq(node.arg));
      return span(null, mathNode(doc, node.base), tag);
    }
    default:
      return doc.createTextNode('');
  }
}

function atomEl(doc, row) {
  const { atom } = row;
  let el;
  if (atom.type === 'image') {
    const src = safeImageSrc(atom.src, doc.baseURI);
    if (src) {
      el = doc.createElement('img');
      el.src = src;
      el.alt = atom.alt;
      if (atom.width) el.style.width = `${atom.width}px`;
    } else {
      el = doc.createElement('span');
      el.className = 'wg-image-missing';
      el.textContent = atom.alt || 'image';
    }
    el.classList.add('wg-image');
  } else {
    el = doc.createElement('span');
    el.className = 'wg-math';
    const parsed = parseMath(atom.src);
    if (parsed.ok) for (const n of parsed.nodes) el.appendChild(mathNode(doc, n));
    else el.textContent = atom.src;
    el.setAttribute('aria-label', atom.src);
  }
  el.setAttribute('contenteditable', 'false');
  el.setAttribute('data-wg-atom', atom.type);
  el.setAttribute('data-wg-len', String(row.len));
  el.setAttribute('data-wg-text', row.text);
  return el;
}

// (Re)fills a leaf element from its row. Returns the element the caret
// lives in for an empty block, which is the <code> inside <pre>.
export function fillLeaf(el, row) {
  const doc = el.ownerDocument;
  el.textContent = '';
  let host = el;
  if (el.nodeName === 'PRE') {
    host = doc.createElement('code');
    el.appendChild(host);
  }
  if (row.atom) {
    host.appendChild(atomEl(doc, row));
  } else {
    for (const run of runsFromSpans(row.text, row.spans)) {
      host.appendChild(wrapMarks(doc, doc.createTextNode(run.text.replace(SOFT_BREAK_RE, '\n')), run.marks));
    }
    // An empty line, or one ending in a soft break, has no height of its
    // own without a placeholder <br>.
    if (row.len === 0 || row.text.endsWith(SOFT_BREAK)) {
      const br = doc.createElement('br');
      br.setAttribute('data-wg-filler', '');
      host.appendChild(br);
    }
  }
  el.wgText = row.text;
  return el;
}

export function createLeaf(doc, row) {
  const el = doc.createElement(leafTag(row));
  if (row.atom) el.className = 'wg-atom-block';
  else if (row.kind > ORDERED || (row.kind !== PARAGRAPH && leafTag(row) === 'P')) el.dataset.kind = String(row.kind);
  return fillLeaf(el, row);
}

export function createContainer(doc, row) {
  if (row.kind === TABLE) {
    const table = doc.createElement('table');
    table.className = 'wg-table';
    table.wgColgroup = doc.createElement('colgroup');
    table.wgTbody = doc.createElement('tbody');
    table.append(table.wgColgroup, table.wgTbody);
    return table;
  }
  if (row.kind === ROW) return doc.createElement('tr');
  if (row.kind === CELL) return doc.createElement('td');
  const div = doc.createElement('div');
  div.className = 'wg-container';
  return div;
}

export function createSpacer(doc) {
  const el = doc.createElement('div');
  el.className = 'wg-spacer';
  el.setAttribute('contenteditable', 'false');
  el.setAttribute('aria-hidden', 'true');
  return el;
}

// Makes `parent`'s children exactly `desired`, in order, touching only
// nodes that are out of place.
export function syncChildren(parent, desired) {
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

function placeTable(rows, i) {
  const t = rows[i];
  const d = t.depth;
  const trs = [];
  let tds = null;
  let leaves = null;
  let cols = 0;
  let j = i + 1;
  for (; j < rows.length && !rows[j].spacer && rows[j].depth > d; j++) {
    const r = rows[j];
    if (!r.leaf && r.kind === ROW && r.depth === d + 1) {
      tds = [];
      trs.push({ el: r.el, tds });
    } else if (!r.leaf && r.kind === CELL && r.depth === d + 2 && tds) {
      leaves = [];
      tds.push({ el: r.el, leaves });
      cols = Math.max(cols, tds.length);
    } else if (r.leaf && leaves) {
      leaves.push(r.el);
    }
  }
  const table = t.el;
  if (table.wgCols !== cols) {
    // Equal shares of the text column; table-layout: fixed keeps typing in
    // one cell from resizing the others.
    const colEls = [];
    for (let c = 0; c < cols; c++) {
      const col = table.ownerDocument.createElement('col');
      col.style.width = `${100 / cols}%`;
      colEls.push(col);
    }
    syncChildren(table.wgColgroup, colEls);
    table.wgCols = cols;
  }
  syncChildren(table.wgTbody, trs.map((tr) => tr.el));
  for (const tr of trs) {
    syncChildren(tr.el, tr.tds.map((td) => td.el));
    for (const td of tr.tds) syncChildren(td.el, td.leaves);
  }
  return j;
}

// Arranges every row's element under `root`. Rows are in document order;
// spacer rows (virtualization) are plain placeholders.
export function placeRows(root, rows) {
  const top = [];
  const usedLists = new Set();
  let i = 0;
  while (i < rows.length) {
    const r = rows[i];
    if (r.spacer) {
      top.push(r.el);
      i++;
    } else if (!r.leaf && r.kind === TABLE) {
      top.push(r.el);
      i = placeTable(rows, i);
    } else if (r.leaf && isListKind(r.kind) && !r.atom) {
      const tag = r.kind === BULLET ? 'UL' : 'OL';
      const items = [];
      while (i < rows.length && rows[i].leaf && !rows[i].spacer && rows[i].kind === r.kind && !rows[i].atom) items.push(rows[i++].el);
      // Any item's current list will do, not only the first's: a peer can add
      // an item above the one under an IME composition, which must not move.
      let list = null;
      for (const it of items) {
        const pn = it.parentNode;
        if (pn && pn.nodeName === tag && !usedLists.has(pn)) {
          list = pn;
          break;
        }
      }
      if (!list) list = root.ownerDocument.createElement(tag);
      usedLists.add(list);
      syncChildren(list, items);
      top.push(list);
    } else if (r.leaf) {
      top.push(r.el);
      i++;
    } else {
      i++;
    }
  }
  syncChildren(root, top);
}

export { BULLET, ORDERED };
