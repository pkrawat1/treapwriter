// How wide the columns of a drawn table have to be so that no ordinary word in
// them breaks. The browser could say, but only by laying out all of the table
// once more after every letter, and it counts the longest address too. So each
// block keeps what its longest words need, which are measured where they
// stand, and a long table measures those of a few blocks in each column only.

// A word of more letters may break, and so may an address, hyphens or not.
const ORDINARY = 24;
// Letters say only roughly how wide a word is, so this many are measured of
// what looks widest, in a block and in a column.
const TRIED = 4;

// Where a line can end: at a space that is none of the non-breaking ones,
// at a hyphen, a dash and the few other signs that all browsers break after,
// and between any two letters of the scripts that put no spaces between words.
const BREAKS = /[^\S\u00a0\u202f]|[\u00ad\u200b\ufffc\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Hang}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmr}\p{sc=Mymr}]|(?<=[-\u2010\u2013\u2014\u2026?])|(?=\u2014)/u;
const LONG = new RegExp(`\\S{${ORDINARY + 1},}`, 'g');

const WIDTHS = [[/[iljtfrI.,:;'|!()[\]]/, 0.35], [/[mwMW@%]/, 0.95], [/\p{Lu}/u, 0.72], [/./su, 0.55]];
const letters = new Map();

function roughly(word) {
  let sum = 0;
  for (const c of word) {
    if (!letters.has(c)) letters.set(c, WIDTHS.find(([like]) => like.test(c))[1]);
    sum += letters.get(c);
  }
  return sum;
}

// The text nodes of `el` and their text, with a space for all that is no text.
function textIn(el) {
  const parts = [];
  let text = '';
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        parts.push([child, text.length]);
        text += child.data;
      } else if (child.nodeType === 1) {
        if (child.nodeName === 'BR' || child.contentEditable === 'false') text += ' ';
        else walk(child);
      }
    }
  };
  walk(el);
  return { parts, text };
}

const byRough = (a, b) => b.rough - a.rough;

// The words of the block `el` that may be its widest, kept until it is drawn
// otherwise. A block that an input method has in hand has no signature.
function wordsOf(el) {
  const { sig, spans } = el.tpwRow;
  const had = el.tpwWords;
  if (had && sig && had.sig === sig) return had;
  const text = textIn(el).text.replace(LONG, (s) => (/[/@]/.test(s) ? ' '.repeat(s.length) : s));
  // A heading, or words set larger, can be wider than longer ones.
  const big = /^H\d$/.test(el.nodeName) ? 2 : 1;
  const sizes = (spans ?? []).map(([, , , attrs]) => (parseFloat(attrs?.size) || 0) / 12);
  const scale = Math.max(big, ...sizes);
  const words = [];
  let at = 0;
  for (const word of text.split(BREAKS)) {
    const from = text.indexOf(word, at);
    at = from + word.length;
    if (!word || word.length > ORDINARY) continue;
    words.push({ from, to: at, rough: roughly(word) * scale });
    if (words.length > 2 * TRIED) words.sort(byRough).length = TRIED;
  }
  words.sort(byRough);
  el.tpwWords = { sig, words: words.slice(0, TRIED), rough: words[0]?.rough ?? 0, need: null, group: had?.group };
  return el.tpwWords;
}

// The room between the edges of `from` and of the cell it is in.
function around(from, upTo, view) {
  let sum = 0;
  for (let el = from; el; el = el.parentElement) {
    const s = view.getComputedStyle(el);
    const sides = [s.paddingLeft, s.paddingRight, s.borderLeftWidth, s.borderRightWidth];
    if (el !== upTo) sides.push(s.marginLeft, s.marginRight);
    for (const side of sides) sum += parseFloat(side) || 0;
    if (el === upTo) break;
  }
  return sum;
}

// The width in pixels of a column that shows each of the words of `el` in one
// piece. One that is broken now is as wide as its pieces together.
function measure(el) {
  const known = wordsOf(el);
  if (known.need !== null) return known.need;
  known.need = 0;
  if (!known.words.length) return 0;
  const doc = el.ownerDocument;
  const view = doc.defaultView;
  const cell = el.closest('td');
  const box = cell.getBoundingClientRect().width;
  // The page can be shown scaled.
  const k = box && cell.offsetWidth ? box / cell.offsetWidth : 1;
  const { parts } = textIn(el);
  const range = doc.createRange();
  let widest = 0;
  for (const { from, to } of known.words) {
    let sum = 0;
    for (const [node, start] of parts) {
      const a = Math.max(from - start, 0);
      const b = Math.min(to - start, node.length);
      if (a >= b) continue;
      range.setStart(node, a);
      range.setEnd(node, b);
      for (const rect of range.getClientRects()) sum += rect.width / k;
      for (let up = node.parentElement; up !== el; up = up.parentElement) {
        const s = view.getComputedStyle(up);
        sum += (parseFloat(s.paddingLeft) || 0) + (parseFloat(s.paddingRight) || 0);
      }
    }
    widest = Math.max(widest, sum);
  }
  // And one for what rounding takes.
  if (widest) known.need = Math.ceil(widest + around(el, cell, view)) + 1;
  return known.need;
}

function blocksIn(el, out = []) {
  for (const child of el.children) {
    if (!child.tpwRow?.leaf) blocksIn(child, out);
    else if (!child.tpwRow.atom) out.push(child);
  }
  return out;
}

// What the blocks over the same columns need. `least` is what a block has to
// look like to change that.
function weigh(group) {
  let tried = [];
  for (const el of group.blocks) {
    tried.push(el);
    if (tried.length > 8 * TRIED) tried = tried.sort((a, b) => wordsOf(b).rough - wordsOf(a).rough).slice(0, TRIED);
  }
  tried = tried.sort((a, b) => wordsOf(b).rough - wordsOf(a).rough).slice(0, TRIED);
  group.least = tried.length < TRIED ? 0 : wordsOf(tried[TRIED - 1]).rough;
  group.need = Math.max(0, ...tried.map(measure));
}

function groupsOf(table) {
  const groups = new Map();
  const taken = [];
  for (const tr of table.tpwTbody.children) {
    let col = 0;
    for (const td of tr.children) {
      while (taken[col] > 0) col++;
      const span = td.colSpan;
      const key = `${col} ${span}`;
      if (!groups.has(key)) groups.set(key, { col, span, blocks: [], least: 0, need: 0 });
      const group = groups.get(key);
      for (const el of blocksIn(td)) {
        group.blocks.push(el);
        wordsOf(el).group = group;
      }
      for (let c = col; c < col + span; c++) taken[c] = td.rowSpan;
      col += span;
    }
    for (let c = 0; c < taken.length; c++) if (taken[c] > 0) taken[c]--;
  }
  return [...groups.values()];
}

// What each of the `n` columns of `table` needs, in pixels. A cell over several
// of them gets what it lacks from all of them.
export function wordWidths(table, n) {
  if (!table.tpwGroups) {
    table.tpwGroups = groupsOf(table);
    table.tpwGroups.forEach(weigh);
  }
  const out = Array(n).fill(0);
  for (const { col, span, need } of [...table.tpwGroups].sort((a, b) => a.span - b.span)) {
    const over = out.slice(col, col + span);
    const lacks = need - over.reduce((a, b) => a + b, 0);
    if (lacks > 0) over.forEach((_, i) => (out[col + i] += lacks / over.length));
  }
  return out;
}

// After the text of the block `el` was drawn anew. True when its table needs
// other columns.
export function wordsChanged(el) {
  const was = el.tpwWords;
  if (!was?.group) return false;
  const { group } = was;
  const now = wordsOf(el);
  if (Math.max(was.rough, now.rough) < group.least) return false;
  const { need } = group;
  weigh(group);
  return group.need !== need;
}

// For when the letters have another size or font.
export function forgetWords(table) {
  for (const { blocks } of table.tpwGroups ?? []) for (const el of blocks) el.tpwWords = null;
  table.tpwGroups = null;
}
