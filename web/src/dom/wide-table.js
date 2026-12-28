// Tables whose columns do not fit the page. Their columns stay wide enough to
// read and the table scrolls sideways, on the <table> itself: a block box
// scrolls, and the browser lays the rows out in an anonymous table inside it.
// Nothing is added around the table, so what walks the DOM sees the same tree.
// Only the screen gets this (dom.css). Print and export keep the shares.
import { columnPercents, storedWidths, MIN_COLUMN } from './table-grid.js';
import { forgetWords, wordWidths } from './long-words.js';

// Columns that would be narrower than LEAST, a few letters, are READABLE.
const LEAST = 48;
const READABLE = 80;
// The text column of a full page (.tpw-page).
const PAGE = 672;
// The stylesheet's fade, which nothing should be scrolled to and left under.
const FADE = 20;

// Pixel widths for `n` columns in `room` pixels, or null when the shares that
// columnPercents gives do. `words` is what each column needs to show its
// longest word in one piece. A column somebody set gets that much too, but no
// more than it was set to.
export function columnPixels(colwidths, n, room, words = null) {
  const share = columnPercents(colwidths, n).map((p) => p / 100);
  const stored = storedWidths(colwidths, n);
  const sum = stored?.reduce((a, b) => a + b, 0) ?? 0;
  // Narrower than a drag can make them, they are ratios and not pixels.
  const own = sum >= n * MIN_COLUMN;
  // A column somebody made narrow on a full page may stay that narrow.
  const legible = share.map((s, i) => Math.min(LEAST, own ? stored[i] : LEAST, s * PAGE));
  const least = legible.map((w, i) => {
    const most = own ? stored[i] : stored ? share[i] * PAGE : Infinity;
    return Math.max(w, Math.min(words?.[i] ?? 0, most));
  });
  const need = least.reduce((a, b) => a + b, 0);
  let total = room;
  if (room < n * LEAST || need > room) {
    let most = room < n * LEAST ? n * READABLE : 0;
    // What a drag stored in this window is what is drawn after it, and nothing
    // is drawn wider than it was set, or than a full page if its words do
    // with that.
    if (own) {
      if (least.some((w, i) => w > legible[i])) most = Math.max(most, PAGE, legible.reduce((a, w, i) => a + Math.max(w, words?.[i] ?? 0), 0));
      most = Math.min(sum, most);
    }
    total = Math.max(room, need, most);
  }
  const out = share.map((s) => s * total);
  if (out.every((w, i) => w >= least[i] - 0.5)) return total === room ? null : out;
  // The others give up what the narrow ones need.
  const held = new Set();
  for (;;) {
    let left = total;
    let shares = 0;
    share.forEach((s, i) => {
      if (held.has(i)) left -= least[i];
      else shares += s;
    });
    const more = share.findIndex((s, i) => !held.has(i) && (s / shares) * left < least[i]);
    if (more < 0) return share.map((s, i) => (held.has(i) ? least[i] : (s / shares) * left));
    held.add(more);
  }
}

// Sets how `tables` show on the screen. They are children of `root`: a table
// inside a cell renders as the cell's own paragraphs.
export function fitTables(tables, root) {
  if (!tables.length) return;
  const { paddingLeft, paddingRight, fontSize, fontFamily } = root.ownerDocument.defaultView.getComputedStyle(root);
  const font = `${fontSize} ${fontFamily}`;
  const room = root.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
  if (!(room > 0)) return;
  for (const table of tables) {
    if (table.tpwRoom === room) continue;
    table.tpwRoom = room;
    const cols = [...table.tpwColgroup.children];
    if (table.tpwFont !== font) forgetWords(table);
    table.tpwFont = font;
    // One wider than what shows of the table would never be seen whole.
    const words = wordWidths(table, cols.length).map((w) => Math.min(w, room - 2 * FADE));
    const px = cols.length ? columnPixels(table.tpwRow?.attrs?.colwidths, cols.length, room, words) : null;
    table.classList.toggle('tpw-table-wide', Boolean(px));
    // Half of each outer border lies outside the columns, which would make a
    // table that just fits scroll by a pixel.
    const give = px && px.reduce((a, b) => a + b, 0) <= room + 0.5 ? 1 / cols.length : 0;
    cols.forEach((c, i) => {
      if (px) c.style.setProperty('--tpw-col', `${(px[i] - give).toFixed(2)}px`);
      else c.style.removeProperty('--tpw-col');
    });
    markMore(table);
  }
}

// Names the ends that have columns past them, which the stylesheet fades.
export function markMore(table) {
  if (!table.classList.contains('tpw-table-wide')) {
    delete table.dataset.more;
    return;
  }
  const past = Math.abs(table.scrollLeft);
  const start = past > 1;
  const end = table.scrollWidth - table.clientWidth - past > 1;
  table.dataset.more = start && end ? 'both' : start ? 'start' : end ? 'end' : '';
}

// Chrome lets Tab stop at anything that scrolls, and with the focus on a table
// typing goes nowhere. A tabindex rules that out, but would also take the
// focus from the text on a click, so it is there only while the key moves it.
export function keepFocusOff(tables) {
  const wide = tables.filter((t) => t.classList.contains('tpw-table-wide'));
  for (const t of wide) t.tabIndex = -1;
  if (wide.length) setTimeout(() => wide.forEach((t) => t.removeAttribute('tabindex')));
}

function wideAround(node) {
  const el = node.nodeType === 1 ? node : node.parentElement;
  return el?.closest('table.tpw-table-wide') ?? null;
}

// The part of `box`, the place of something at `node`, that a table scrolled
// sideways shows of it, or null for none.
export function clipToTable(node, box) {
  const seen = wideAround(node)?.getBoundingClientRect();
  if (!seen) return box;
  const left = Math.max(box.left, seen.left);
  const right = Math.min(box.right, seen.right);
  if (right < left) return null;
  return { left, right, top: box.top, bottom: box.bottom, width: right - left, height: box.height };
}

// Scrolls the table around `node`, if it scrolls, so that `box` shows, a box
// in window coordinates inside it, and with it its cell when there is room.
export function scrollTableTo(node, { left, right }) {
  const table = wideAround(node);
  if (!table) return;
  const seen = table.getBoundingClientRect();
  const cell = (node.nodeType === 1 ? node : node.parentElement).closest('td')?.getBoundingClientRect();
  if (cell && cell.width <= seen.width - 2 * FADE) {
    left = Math.min(left, cell.left);
    right = Math.max(right, cell.right);
  }
  const before = left - FADE - seen.left;
  const after = right + FADE - seen.right;
  const dx = before < 0 ? before : Math.max(0, Math.min(after, before));
  if (dx) table.scrollTo({ left: table.scrollLeft + dx, behavior: 'instant' });
}
