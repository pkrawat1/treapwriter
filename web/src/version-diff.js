// What is different between two versions of a document, as the document to show
// it in: the later one with what went put back in its old place, all of it
// marked. No DOM here.
//
// It goes from the large to the small, and stops where it is not sure: blocks
// that are the same, then those with the same words, then those that share
// enough of them, whose words are compared one by one. What finds no partner
// went or came as a whole. A table is compared by its cells only when its rows
// or its columns still line up, and pictures and formulas never in parts.
//
// The generators yield when their slice is spent (dom/sliced.js), so a long
// document does not hold up the page.
import { ListNumbering } from './list-numbering.js';
import { NOTE_KEY, REF, noteId } from './notes.js';
import { DIFF_KEY, MARK_BITS, OF_DOCUMENT, PAGE_SETUP_KEYS, isOfDocument } from './format-attrs.js';
import { NEVER } from './dom/sliced.js';

const ORDERED = 10;
const TABLE = 11;
const LISTS = new Set([9, ORDERED, 14]);

// So much of the words two blocks have to share to be one that was edited.
const ALIKE = 0.45;
// Below this share of kept text a paragraph is shown as replaced.
const KEPT = 0.3;
// Comparisons in one gap between blocks that are the same.
const PAIRS = 60000;
const CELLS = 1e6;
const MOVED_MIN = 12;
const EXCERPT = 80;

const WORDS = /\p{RI}{2}|\p{Extended_Pictographic}(?:\uFE0F|\p{EMod})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{EMod})?)*|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{M}\p{N}_]+(?:['\u2019][\p{L}\p{M}]+)*|\s|[^]/gu;

const textOf = (block) => (block.runs ?? []).map((r) => r.text).join('');

// Blocks as trees, a table with its rows, their cells and what is in those.
// `at` is the index in the flat list, `end` the one behind it.
export function treeOf(blocks) {
  const top = [];
  const open = [];
  blocks.forEach((block, at) => {
    const node = { block, at, end: at + 1, kids: [], text: null, key: null, words: null, bag: null };
    while (open.length > block.depth) open.pop();
    (open.at(-1)?.kids ?? top).push(node);
    for (const up of open) up.end = at + 1;
    open.push(node);
  });
  return top;
}

function* leavesOf(node) {
  if (!node.kids.length) yield node;
  else for (const kid of node.kids) yield* leavesOf(kid);
}

// Names what is compared by small numbers, which are quick to compare.
class Names {
  constructor(isAtom) {
    this.isAtom = isAtom;
    this.ids = new Map();
  }

  id(text) {
    let id = this.ids.get(text);
    if (id === undefined) this.ids.set(text, (id = this.ids.size));
    return id;
  }

  text(node) {
    node.text ??= this.id([...leavesOf(node)].map((n) => textOf(n.block)).join('\n') + (node.kids.length ? `\0${node.kids.length}` : ''));
    return node.text;
  }

  // Everything that shows. Who wrote it and which comments are on it does not.
  key(node) {
    if (node.key === null) {
      const { block } = node;
      const parts = [block.kind, attrText(block.attrs, isOfDocument)];
      for (const r of block.runs ?? []) parts.push(r.text, r.marks ?? 0, attrText(r.attrs, isComment));
      for (const kid of node.kids) parts.push(this.key(kid));
      node.key = this.id(joinRuns(parts));
    }
    return node.key;
  }

  words(node) {
    if (!node.words) {
      // Two notes are not the same word, though both show a dagger.
      const notes = new Map();
      let from = 0;
      for (const r of node.block.runs ?? []) {
        const note = noteId(r.attrs);
        for (let k = r.text.indexOf(REF); note && k >= 0; k = r.text.indexOf(REF, k + 1)) notes.set(from + k, note);
        from += r.text.length;
      }
      node.words = Array.from(textOf(node.block).matchAll(WORDS), ({ 0: word, index: at }) => ({ id: this.id(notes.has(at) ? `${word}\0${notes.get(at)}` : word), at, len: word.length, word }));
    }
    return node.words;
  }

  // How much of the words each has, by number.
  bag(node) {
    if (!node.bag) {
      const bag = new Map();
      let size = 0;
      for (const leaf of leavesOf(node)) {
        for (const { id, len, word } of this.words(leaf)) {
          if (!/[\p{L}\p{N}]/u.test(word)) continue;
          bag.set(id, (bag.get(id) ?? 0) + len);
          size += len;
        }
      }
      node.bag = { bag, size };
    }
    return node.bag;
  }

  whole(node) {
    return !node.kids.length && this.isAtom(node.block);
  }

  // From 0 to 1, how much of both is in both.
  alike(a, b) {
    if (this.text(a) === this.text(b)) return 1;
    if (Boolean(a.kids.length) !== Boolean(b.kids.length) || this.whole(a) || this.whole(b)) return 0;
    let [x, y] = [this.bag(a), this.bag(b)];
    // An empty line that somebody wrote in is still that line.
    if (!a.kids.length && (!textOf(a.block) || !textOf(b.block))) return ALIKE;
    if (!x.size || !y.size) return 0;
    if (2 * Math.min(x.size, y.size) < ALIKE * (x.size + y.size)) return 0;
    if (x.bag.size > y.bag.size) [x, y] = [y, x];
    let both = 0;
    for (const [id, n] of x.bag) both += Math.min(n, y.bag.get(id) ?? 0);
    return (2 * both) / (x.size + y.size);
  }
}

const isComment = (key) => key === 'comment';

function attrText(attrs, leave) {
  let out = '';
  for (const key of Object.keys(attrs ?? {}).sort()) if (!leave(key)) out += `${key}\u0001${attrs[key]}\u0002`;
  return out;
}

// The parts as one text. Runs that differ only in what is left out count as
// one, or a comment would make a difference by cutting its text off.
function joinRuns([kind, attrs, ...rest]) {
  let out = `${kind}\u0003${attrs}`;
  let last = null;
  let i = 0;
  for (; i + 2 < rest.length && typeof rest[i] === 'string'; i += 3) {
    const look = `${rest[i + 1]}\u0001${rest[i + 2]}`;
    if (look !== last) out += `\u0003${look}\u0003`;
    out += rest[i];
    last = look;
  }
  for (; i < rest.length; i++) out += `\u0004${rest[i]}`;
  return out;
}

// --- alignment

// For each of `a` the index of its like in `b` or -1, in the same order in
// both. What occurs once in both holds the rest in place, as in a patience diff.
function* alignSame(a, b, pacer) {
  const to = new Int32Array(a.length).fill(-1);
  const todo = [[0, a.length, 0, b.length]];
  while (todo.length) {
    let [i, n, j, m] = todo.pop();
    while (i < n && j < m && a[i] === b[j]) to[i++] = j++;
    while (i < n && j < m && a[n - 1] === b[m - 1]) to[--n] = --m;
    if (i === n || j === m) continue;
    if (pacer.due()) yield;
    const seen = new Map();
    for (let k = i; k < n; k++) seen.set(a[k], seen.has(a[k]) ? null : { a: k, b: -1 });
    for (let k = j; k < m; k++) {
      const one = seen.get(b[k]);
      if (one) one.b = one.b < 0 ? k : Infinity;
    }
    const held = longestRise([...seen.values()].filter((x) => x && x.b >= 0 && x.b < Infinity));
    if (held.length) {
      for (const x of held) {
        todo.push([i, x.a, j, x.b]);
        to[x.a] = x.b;
        [i, j] = [x.a + 1, x.b + 1];
      }
      todo.push([i, n, j, m]);
    } else if ((n - i) * (m - j) <= CELLS) longestCommon(a, b, i, n, j, m, to);
  }
  return to;
}

// The most of `pairs`, which rise in `a`, that rise in `b` too.
function longestRise(pairs) {
  const ends = [];
  const before = new Map();
  for (const p of pairs) {
    let [lo, hi] = [0, ends.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ends[mid].b < p.b) lo = mid + 1;
      else hi = mid;
    }
    before.set(p, ends[lo - 1]);
    ends[lo] = p;
  }
  const out = [];
  for (let p = ends.at(-1); p; p = before.get(p)) out.push(p);
  return out.reverse();
}

function longestCommon(a, b, i0, n, j0, m, to) {
  const w = m - j0 + 1;
  const best = new Uint32Array((n - i0 + 1) * w);
  for (let i = n - 1; i >= i0; i--) {
    for (let j = m - 1; j >= j0; j--) {
      const at = (i - i0) * w + j - j0;
      best[at] = a[i] === b[j] ? best[at + w + 1] + 1 : Math.max(best[at + w], best[at + 1]);
    }
  }
  for (let i = i0, j = j0; i < n && j < m;) {
    const at = (i - i0) * w + j - j0;
    if (a[i] === b[j]) to[i++] = j++;
    else if (best[at + w] >= best[at + 1]) i++;
    else j++;
  }
}

// Pairs of `a` and `b`, in the same order in both, that are the most alike in
// all. Where there are too many to try, only those near the same place.
function* alignAlike(a, b, alike, pacer) {
  const [n, m] = [a.length, b.length];
  if (!n || !m) return [];
  const reach = n * m <= PAIRS ? m : Math.max(8, Math.floor(PAIRS / n / 2));
  const from = (i) => Math.max(0, Math.min(m, Math.floor((i * m) / n) - reach));
  const until = (i) => Math.max(0, Math.min(m, Math.floor((i * m) / n) + reach));
  // best[i][j - from(i)]: of a[i..] and b[j..]
  const best = new Array(n + 1);
  const score = new Array(n);
  best[n] = new Float32Array(1);
  const at = (i, j) => (i >= n || j >= m ? 0 : best[i][Math.max(0, Math.min(best[i].length - 1, j - from(i)))]);
  for (let i = n - 1; i >= 0; i--) {
    const [lo, hi] = [from(i), until(i)];
    best[i] = new Float32Array(hi - lo + 1);
    score[i] = new Float32Array(hi - lo + 1);
    best[i][hi - lo] = at(i + 1, hi);
    for (let j = hi - 1; j >= lo; j--) {
      if (pacer.due()) yield;
      const s = alike(a[i], b[j]);
      score[i][j - lo] = s >= ALIKE ? s : 0;
      best[i][j - lo] = Math.max(best[i][j - lo + 1], at(i + 1, j), score[i][j - lo] ? score[i][j - lo] + at(i + 1, j + 1) : 0);
    }
  }
  const out = [];
  let j = 0;
  for (let i = 0; i < n; i++) {
    j = Math.max(j, from(i));
    while (j < until(i) && best[i][j - from(i)] === best[i][j - from(i) + 1]) j++;
    if (j >= until(i)) continue;
    const s = score[i][j - from(i)];
    if (s && best[i][j - from(i)] === Math.fround(s + at(i + 1, j + 1))) out.push([i, j++]);
  }
  return out;
}

// How `a` became `b`, both lists of nodes, as steps in order: { a, b, same }
// for a pair, one of the two for what went or came, with `moved` when it is on
// both sides.
export function* matchNodes(a, b, names, pacer, { moves = false } = {}) {
  const to = yield* alignSame(a.map((n) => names.key(n)), b.map((n) => names.key(n)), pacer);
  // Between those the same words, in another format.
  const gaps = (fill) => {
    const out = [];
    let [i, j] = [0, 0];
    for (let k = 0; k <= a.length; k++) {
      if (k < a.length && to[k] < 0) continue;
      const until = k < a.length ? to[k] : b.length;
      if (k > i && until > j) out.push([i, k, j, until]);
      [i, j] = [k + 1, until + 1];
    }
    return out.map(fill);
  };
  for (const [i, n, j, m] of gaps((g) => g)) {
    const words = yield* alignSame(a.slice(i, n).map((x) => names.text(x)), b.slice(j, m).map((x) => names.text(x)), pacer);
    words.forEach((x, k) => {
      if (x >= 0) to[i + k] = j + x;
    });
  }
  const moved = new Set();
  if (moves) {
    const taken = new Set(to);
    const once = new Map();
    const count = (node, side) => {
      const id = names.text(node);
      const one = once.get(id) ?? { a: [], b: [] };
      one[side].push(node);
      once.set(id, one);
    };
    a.forEach((x, k) => to[k] < 0 && count(x, 'a'));
    b.forEach((x, k) => !taken.has(k) && count(x, 'b'));
    for (const { a: from, b: here } of once.values()) {
      if (from.length !== 1 || here.length !== 1) continue;
      const [x] = from;
      if (!names.whole(x) && names.bag(x).size < MOVED_MIN) continue;
      moved.add(x).add(here[0]);
    }
  }
  for (const [i, n, j, m] of gaps((g) => g)) {
    const olds = a.slice(i, n).filter((x) => !moved.has(x));
    const news = b.slice(j, m).filter((x) => !moved.has(x));
    const pairs = yield* alignAlike(olds, news, (x, y) => names.alike(x, y), pacer);
    for (const [x, y] of pairs) to[a.indexOf(olds[x], i)] = b.indexOf(news[y], j);
  }
  const steps = [];
  let j = 0;
  const came = (until) => {
    for (; j < until; j++) steps.push({ a: null, b: b[j], same: false, moved: moved.has(b[j]) });
  };
  for (let k = 0; k < a.length; k++) {
    if (to[k] < 0) {
      steps.push({ a: a[k], b: null, same: false, moved: moved.has(a[k]) });
      continue;
    }
    came(to[k]);
    j++;
    steps.push({ a: a[k], b: b[to[k]], same: names.key(a[k]) === names.key(b[to[k]]) });
  }
  came(b.length);
  return steps;
}

// Of `each and every one` in the place of `each one` it cannot be seen which of
// the spaces came. The one with the same author as the words did.
function byAuthor(to, words, runs) {
  if (new Set(runs.map((r) => r.author)).size < 2) return;
  const authors = [];
  let [k, end] = [0, 0];
  for (const { at } of words) {
    while (at >= end && k < runs.length) end += runs[k++].text.length;
    authors.push(runs[k - 1]?.author);
  }
  const mixed = (from, until) => new Set(authors.slice(from, until)).size;
  for (let i = 0; i < to.length; i++) {
    const until = i + 1 < to.length ? to[i + 1] : words.length;
    const from = to[i] + 1;
    if (to[i] < 0 || until < 0 || until - from < 1 || until - from > 500 || mixed(from, until) === 1) continue;
    let back = 1;
    while (i - back + 1 >= 0 && back <= until - from && to[i - back + 1] === from - back && words[from - back].id === words[until - back].id) {
      if (mixed(from - back, until - back) === 1) {
        for (let n = 0; n < back; n++) to[i - n] = until - 1 - n;
        break;
      }
      back++;
    }
  }
}

// The words of two texts as [from, to, kind] in parts: 0 in both, -1 in `a`
// only, 1 in `b` only, `from` and `to` in `a` for the first two. Null when there
// is not enough in common to show one as an edit of the other.
export function* diffWords(a, b, names, pacer) {
  const [x, y] = [names.words(a), names.words(b)];
  const to = yield* alignSame(x.map((w) => w.id), y.map((w) => w.id), pacer);
  byAuthor(to, y, b.block.runs ?? []);
  let parts = [];
  const put = (kind, words, i, n, atB) => {
    if (i === n) return;
    const from = words[i].at;
    const end = words[n - 1].at + words[n - 1].len;
    const last = parts.at(-1);
    if (last && last.kind === kind && last.to === from && (kind || last.b + last.to - last.from === atB)) last.to = end;
    else parts.push({ kind, from, to: end, b: atB, letters: 0 });
    for (let k = i; k < n; k++) if (/[\p{L}\p{N}]/u.test(words[k].word)) parts.at(-1).letters += words[k].len;
  };
  let j = 0;
  for (let i = 0; i <= x.length;) {
    let n = i;
    while (n < x.length && to[n] < 0) n++;
    put(-1, x, i, n);
    const until = n < x.length ? to[n] : y.length;
    put(1, y, j, until);
    if (n < x.length) put(0, x, n, n + 1, y[until].at);
    j = until + 1;
    i = n + 1;
  }
  // A space or a lone short word that stayed between two changes is there by
  // chance, and would only cut one change into many.
  const size = (p) => p.to - p.from;
  const changed = (k, step) => {
    let n = 0;
    for (k += step; parts[k]?.kind; k += step) n += size(parts[k]);
    return n;
  };
  const chance = parts.map((p, k) => !p.kind && p.letters <= 3 && Math.min(changed(k, -1), changed(k, 1)) > 2 * size(p) + 2);
  if (!x.length || !y.length) return parts.map(({ kind, from, to: end, b: at }) => ({ kind, from, to: end, b: at }));
  const cleaned = [];
  let [gone, came] = [null, null];
  const flush = () => {
    if (gone) cleaned.push(gone);
    if (came) cleaned.push(came);
    gone = came = null;
  };
  parts.forEach((p, k) => {
    if (!p.kind && !chance[k]) {
      flush();
      cleaned.push(p);
      return;
    }
    if (p.kind <= 0) gone = gone ? { ...gone, to: p.to } : { kind: -1, from: p.from, to: p.to };
    if (p.kind > 0) came = came ? { ...came, to: p.to } : { kind: 1, from: p.from, to: p.to };
    if (!p.kind) came = came ? { ...came, to: p.b + size(p) } : { kind: 1, from: p.b, to: p.b + size(p) };
  });
  flush();
  parts = cleaned;
  const kept = parts.reduce((n, p) => n + (p.kind ? 0 : size(p)), 0);
  const total = Math.max(textOf(a.block).length, textOf(b.block).length);
  return kept < KEPT * total ? null : parts;
}

// --- the document that shows it

// The run pieces of `runs` in [from, to).
export function sliceRuns(runs, from, to) {
  const out = [];
  let at = 0;
  for (const r of runs ?? []) {
    const [i, n] = [Math.max(from - at, 0), Math.min(to - at, r.text.length)];
    if (i < n) out.push({ ...r, text: r.text.slice(i, n) });
    at += r.text.length;
    if (at >= to) break;
  }
  return out;
}

const SUGGESTION = /^(?:ins|del|split|join|was-.*)$/;

// What has gone keeps its look, but not what would count, list or name it as a
// part of the document.
const goneAttrs = (attrs) => Object.fromEntries(Object.entries(attrs ?? {}).filter(([key]) => !key.startsWith('x-') && !isOfDocument(key) && key !== 'comment' && !SUGGESTION.test(key)));

// What differs in the attributes of two pieces of text or two blocks, as
// format-words.js takes it. What it has no words for is 'suggestion' or 'other'.
const NAMED = new Set([...Object.keys(MARK_BITS), 'color', 'highlight', 'font', 'size', 'link', 'kind', 'align', 'indent', 'checked', 'lang', 'start', 'lineheight', 'spacebefore', 'spaceafter', 'dir', 'headerrow']);

function formatsOf(was, now, leave) {
  const out = [];
  for (const [key, bit] of Object.entries(MARK_BITS)) {
    const [x, y] = [(was.marks ?? 0) & bit, (now.marks ?? 0) & bit];
    if (x !== y) out.push({ key, was: x ? '1' : null, now: y ? '1' : null });
  }
  if (was.kind !== now.kind) out.push({ key: 'kind', was: String(was.kind), now: String(now.kind) });
  for (const key of new Set([...Object.keys(was.attrs ?? {}), ...Object.keys(now.attrs ?? {})])) {
    const [x, y] = [was.attrs?.[key] ?? null, now.attrs?.[key] ?? null];
    if (x === y || leave(key)) continue;
    // An unticked box says so or says nothing.
    if ((key === 'checked' || key === 'headerrow') && (x ?? 'false') === (y ?? 'false')) continue;
    out.push(NAMED.has(key) ? { key, was: x, now: key === 'headerrow' && y !== 'true' ? null : y } : { key: SUGGESTION.test(key) ? 'suggestion' : 'other', was: null, now: null });
  }
  return out;
}

class Marked {
  constructor(names, pacer) {
    this.names = names;
    this.pacer = pacer;
    this.blocks = [];
    this.changes = [];
    this.open = null; // the change that goes on
    this.at = 0; // how far the block that is written has come
    this.numbers = new Map(); // block -> the number it showed
  }

  // The value of the mark for a piece that changed, in the change it is part of.
  mark(what, author, text, formats = []) {
    const group = what === 'ins' || what === 'del' ? 'text' : what;
    let c = this.open;
    if (c?.group !== group) {
      c = { group, n: this.changes.length + 1, block: this.blocks.length, at: this.at, ins: '', del: '', authors: new Set(), formats: [], tables: 0, atoms: 0 };
      this.changes.push(c);
      this.open = c;
    }
    const into = what === 'del' || what === 'off' ? 'del' : 'ins';
    if (c[into].length < EXCERPT) c[into] += (c[into] && !/\s$/.test(c[into]) && this.fresh ? ' ' : '') + text.slice(0, EXCERPT);
    c.has = { ...c.has, [what]: true };
    if (author) c.authors.add(author);
    for (const f of formats) if (c.formats.length < 8 && !c.formats.some((x) => x.key === f.key && x.now === f.now)) c.formats.push(f);
    this.fresh = false;
    return `${what}-${author || 0}-${c.n}`;
  }

  same() {
    this.open = null;
  }

  put(block) {
    this.blocks.push(block);
    this.fresh = true;
    this.at = 0;
  }

  // A block that came or went with everything in it.
  whole(node, what) {
    const gone = what === 'del' || what === 'off';
    const { block } = node;
    const attrs = gone ? goneAttrs(block.attrs) : withoutPage(block.attrs);
    // It stays among the notes, but no number leads to it.
    if (gone && noteId(block.attrs)) attrs[NOTE_KEY] = `${noteId(block.attrs)[0]}gone${this.blocks.length}`;
    const out = { ...block, attrs, runs: [] };
    if (node.kids.length) {
      this.put(out);
      for (const kid of node.kids) this.whole(kid, what);
      if (block.kind === TABLE && this.open) this.open.tables++;
      return;
    }
    const runs = block.runs ?? [];
    const by = gone ? 0 : runs[0]?.author ?? block.open?.author ?? 0;
    attrs[DIFF_KEY] = this.mark(what, by, '');
    const parts = !this.names.whole(node);
    out.runs = runs.map((r) => {
      const value = this.mark(what, gone ? 0 : r.author, parts ? r.text : '');
      const kept = gone ? goneAttrs(r.attrs) : r.attrs;
      return { ...r, attrs: parts ? { ...kept, [DIFF_KEY]: value } : kept };
    });
    if (!parts && this.open) this.open.atoms++;
    this.put(out);
  }

  // The text of `b` in [from, to), which was that of `a` from `at` on.
  kept(a, b, from, to, at) {
    const out = [];
    for (const now of sliceRuns(b.block.runs, from, to)) {
      for (const was of sliceRuns(a.block.runs, at, at + now.text.length)) {
        const text = now.text.slice(0, was.text.length);
        now.text = now.text.slice(was.text.length);
        const formats = formatsOf(was, { ...now, kind: was.kind }, isComment);
        if (formats.length) out.push({ ...now, text, attrs: { ...now.attrs, [DIFF_KEY]: this.mark('fmt', 0, text, formats) } });
        else {
          // A space between two changes of format does not part them.
          if (!(this.open?.group === 'fmt' && !text.trim())) this.same();
          out.push({ ...now, text });
        }
        at += was.text.length;
        this.at += text.length;
      }
    }
    return out;
  }

  // Marks a change in the format of a container on the first text in it.
  onFirst(node, formats) {
    const from = this.blocks.length;
    return () => {
      const leaf = this.blocks.slice(from).find((x) => ![TABLE, 12, 13].includes(x.kind));
      if (!formats.length || !leaf || leaf.attrs[DIFF_KEY]) return;
      const at = this.blocks.indexOf(leaf);
      const n = this.changes.length + 1;
      this.changes.push({ group: 'fmt', n, block: at, at: 0, ins: '', del: '', authors: new Set(), formats, tables: 0, atoms: 0, has: { fmt: true } });
      leaf.attrs = { ...leaf.attrs, [DIFF_KEY]: `fmt-0-${n}` };
      this.same();
    };
  }

  * pair(a, b) {
    if (b.kids.length || a.kids.length) {
      yield* this.container(a, b);
      return;
    }
    if (this.names.text(a) !== this.names.text(b) && (this.names.whole(a) || this.names.whole(b))) {
      this.whole(a, 'del');
      this.whole(b, 'ins');
      return;
    }
    const parts = this.names.text(a) === this.names.text(b)
      ? [{ kind: 0, from: 0, to: textOf(b.block).length, b: 0 }]
      : yield* diffWords(a, b, this.names, this.pacer);
    if (!parts) {
      this.whole(a, 'del');
      this.whole(b, 'ins');
      return;
    }
    const out = { ...b.block, attrs: withoutPage(b.block.attrs), runs: [] };
    const formats = formatsOf(a.block, b.block, isOfDocument);
    if (formats.length) out.attrs[DIFF_KEY] = this.mark('fmt', 0, '', formats);
    for (const p of parts) {
      if (!p.kind) out.runs.push(...this.kept(a, b, p.b, p.b + p.to - p.from, p.from));
      else {
        for (const r of sliceRuns((p.kind < 0 ? a : b).block.runs, p.from, p.to)) {
          const what = p.kind < 0 ? 'del' : 'ins';
          const value = this.mark(what, p.kind < 0 ? 0 : r.author, r.text);
          this.at += r.text.length;
          out.runs.push({ ...r, attrs: { ...(p.kind < 0 ? goneAttrs(r.attrs) : r.attrs), [DIFF_KEY]: value } });
        }
      }
    }
    // A picture in another format shows nothing of what is on its text.
    if (this.names.whole(b)) out.runs = b.block.runs;
    if (!parts.length && !formats.length) this.same();
    this.put(out);
  }

  * container(a, b) {
    const grid = a.block.kind === TABLE && b.block.kind === TABLE ? yield* this.grid(a, b) : null;
    if (!grid) {
      this.whole(a, 'del');
      this.whole(b, 'ins');
      return;
    }
    const attrs = { ...withoutPage(b.block.attrs) };
    if (grid.columns.some((c) => !c.b)) delete attrs.colwidths;
    this.same();
    const done = this.onFirst(b, formatsOf(a.block, b.block, isOfDocument));
    this.put({ ...b.block, attrs, runs: [] });
    // A column that came is one change, though it is a cell in each row.
    const changeOf = new Map();
    for (const row of grid.rows) {
      const own = row.b ?? row.a;
      this.put({ ...own.block, attrs: row.b ? own.block.attrs : goneAttrs(own.block.attrs), runs: [] });
      for (const col of grid.columns) {
        if (this.pacer.due()) yield;
        const [was, now] = [row.a?.kids[col.a?.at], row.b?.kids[col.b?.at]];
        if (row.a && row.b && was && now) {
          const said = this.onFirst(now, formatsOf(was.block, now.block, () => false));
          this.put({ ...now.block, runs: [] });
          yield* this.list(was.kids, now.kids);
          said();
          this.same();
          continue;
        }
        const alone = row.a && row.b;
        if (alone) this.open = changeOf.get(col) ?? null;
        if (now) this.whole(now, 'ins');
        else if (was) this.whole(was, 'del');
        else this.blank(own.kids[0], row.b ? 'del' : 'ins');
        if (alone) {
          changeOf.set(col, this.open);
          this.same();
        }
      }
    }
    this.same();
    done();
  }

  // The cell of a column that came in a row that went, or the other way round.
  blank(like, what) {
    this.put({ ...like.block, attrs: {}, runs: [] });
    const p = { kind: 0, depth: like.block.depth + 1, attrs: {}, runs: [] };
    p.attrs[DIFF_KEY] = this.mark(what, 0, '');
    this.put(p);
  }

  // Rows and columns of both tables, paired. Null when they do not line up.
  * grid(a, b) {
    const width = (t) => {
      const n = t.kids[0]?.kids.length ?? 0;
      const plain = t.kids.every((row) => row.kids.length === n && row.kids.every((c) => !(Number(c.block.attrs?.colspan) > 1) && !(Number(c.block.attrs?.rowspan) > 1)));
      return plain ? n : 0;
    };
    const [n, m] = [width(a), width(b)];
    if (!n || !m) return null;
    let columns = Array.from({ length: n }, (_, at) => ({ a: { at }, b: { at } }));
    let rows = [];
    if (n !== m) {
      // With both rows and columns to find there would be nothing to hold on to.
      if (a.kids.length !== b.kids.length) return null;
      const column = (t, at) => ({ block: { kind: 13, depth: 0, attrs: {}, runs: [] }, kids: t.kids.map((row) => row.kids[at]), at, text: null, key: null, words: null, bag: null });
      const steps = yield* matchNodes(Array.from({ length: n }, (_, k) => column(a, k)), Array.from({ length: m }, (_, k) => column(b, k)), this.names, this.pacer);
      const pairs = steps.filter((s) => s.a && s.b).length;
      if (pairs !== Math.min(n, m)) return null;
      columns = steps;
      rows = a.kids.map((row, k) => ({ a: row, b: b.kids[k] }));
    } else rows = yield* matchNodes(a.kids, b.kids, this.names, this.pacer);
    return rows.some((r) => r.a && r.b) ? { rows, columns } : null;
  }

  * list(a, b, opts) {
    const steps = yield* matchNodes(a, b, this.names, this.pacer, opts);
    const from = this.blocks.length;
    const [old, now] = [numbersOf(a), numbersOf(b)];
    const want = [];
    for (const s of steps) {
      if (this.pacer.due()) yield;
      const at = this.blocks.length;
      if (s.same) {
        this.same();
        this.copy(s.b);
      } else if (s.a && s.b) yield* this.pair(s.a, s.b);
      else this.whole(s.a ?? s.b, s.moved ? (s.a ? 'off' : 'mov') : s.a ? 'del' : 'ins');
      for (let k = at; k < this.blocks.length; k++) {
        const gone = /^(?:del|off)/.test(this.blocks[k].attrs[DIFF_KEY] ?? '');
        want[k] = gone || !s.b ? old.get(s.a) : now.get(s.b);
      }
    }
    this.renumber(from, want, a[0]?.block.depth ?? b[0]?.block.depth ?? 0);
  }

  copy(node) {
    const { block } = node;
    this.put(isFirst(block.attrs) ? { ...block, attrs: withoutPage(block.attrs) } : block);
    for (const kid of node.kids) this.copy(kid);
  }

  // Says who took away what has gone, unless somebody else wrote here too and
  // may as well have done that.
  goneBy(id) {
    if (!id || this.changes.some((c) => [...c.authors].some((x) => x !== id))) return;
    for (const c of this.changes) if (c.has.del || c.has.off) c.authors.add(id);
    const sign = (attrs) => {
      const value = attrs[DIFF_KEY];
      return /^(?:del|off)/.test(value ?? '') ? { ...attrs, [DIFF_KEY]: value.replace('-0-', `-${id}-`) } : attrs;
    };
    this.blocks = this.blocks.map((b) => {
      const attrs = sign(b.attrs ?? {});
      const runs = b.runs?.some((r) => r.attrs?.[DIFF_KEY]) ? b.runs.map((r) => ({ ...r, attrs: sign(r.attrs ?? {}) })) : b.runs;
      return attrs === b.attrs && runs === b.runs ? b : { ...b, attrs, runs };
    });
  }

  // Each item shows the number it has in its own version, whatever stands
  // between them here.
  renumber(from, want, depth) {
    const count = new ListNumbering();
    for (let k = from; k < this.blocks.length; k++) {
      const block = this.blocks[k];
      if (block.depth !== depth) continue;
      if (!LISTS.has(block.kind)) {
        count.end();
        continue;
      }
      const level = Number(block.attrs.indent ?? 0);
      if (block.kind === ORDERED && want[k]) {
        const start = count.startFor(level, want[k]);
        if (start !== (block.attrs.start ?? null) && count.next(level, block.attrs.start) !== want[k]) {
          const attrs = { ...block.attrs, start };
          if (start === null) delete attrs.start;
          this.blocks[k] = { ...block, attrs };
        }
      }
      count.item(block.kind, level, this.blocks[k].attrs.start);
    }
  }
}

function numbersOf(nodes) {
  const count = new ListNumbering();
  const out = new Map();
  for (const node of nodes) {
    const { kind, attrs } = node.block;
    if (LISTS.has(kind)) out.set(node, count.item(kind, Number(attrs?.indent ?? 0), attrs?.start));
    else count.end();
  }
  return out;
}

const isFirst = (attrs) => Object.keys(attrs ?? {}).some(isOfDocument);
const withoutPage = (attrs) => Object.fromEntries(Object.entries(attrs ?? {}).filter(([key]) => !isOfDocument(key)));

// What was set and is no longer has an empty value.
export const pageOf = (blocks) => Object.fromEntries(OF_DOCUMENT.map((key) => [key, blocks.find((b) => b.attrs?.[key] !== undefined)?.attrs[key]]).filter(([, value]) => value));

// How the document `was` became `now`, both as `toJSON` writes them. Returns
// { doc, changes, page }: a document of the same form with DIFF_KEY on what
// changed, the changes in order as { n, type, block, at, ins, del, authors, formats,
// tables, atoms }, `n` the number in its marks, `block` an index into it, and whether the page setup is another one.
// `goneBy` is who is known to have changed it, where that is one person, and
// `isAtom(block)` says what is shown as one thing.
export function* compareDocs(was, now, { goneBy = 0, isAtom = () => false, pacer = NEVER } = {}) {
  const names = new Names(isAtom);
  const [a, b] = [treeOf(was.blocks), treeOf(now.blocks)];
  if (pacer.due()) yield;
  // Named in slices here, since nothing below stops while it names.
  for (const node of [...a, ...b]) {
    names.key(node);
    if (pacer.due()) yield;
  }
  const out = new Marked(names, pacer);
  yield* out.list(a, b, { moves: true });
  out.goneBy(goneBy);
  const page = pageOf(now.blocks);
  const before = pageOf(was.blocks);
  if (Object.keys(page).length && out.blocks.length) out.blocks[0] = { ...out.blocks[0], attrs: { ...out.blocks[0].attrs, ...page } };
  return {
    doc: { v: 1, blocks: out.blocks },
    // In the order of the document, as they were numbered as they were found.
    changes: out.changes.sort((x, y) => x.block - y.block || x.at - y.at).map(({ group, has, authors, ...c }) => ({
      ...c,
      type: group === 'text' ? (has.ins && has.del ? 'rep' : has.ins ? 'ins' : 'del') : group,
      authors: [...authors],
    })),
    page: PAGE_SETUP_KEYS.some((key) => page[key] !== before[key]),
  };
}

// The steps of matchNodes for the blocks of two documents.
export function* matchDocs(was, now, { isAtom = () => false, pacer = NEVER } = {}) {
  const names = new Names(isAtom);
  const [a, b] = [treeOf(was), treeOf(now)];
  // Named in slices here, since nothing below stops while it names.
  for (const node of [...a, ...b]) {
    names.key(node);
    if (pacer.due()) yield;
  }
  return { steps: yield* matchNodes(a, b, names, pacer), names };
}
