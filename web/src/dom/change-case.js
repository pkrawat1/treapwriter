// Change case: lower case, upper case and a capital on each word, from the
// toolbar menu or with Shift+F3, which goes round the three as in Word.
import { internals } from './commands.js';
import { t } from './phrases.js';
import { oneSuggestion, parseSuggestion, suggestInsertText } from './suggest.js';
import { attrsKey } from './format.js';
import { parentOf } from './tree.js';

const WORD = /[\p{Alphabetic}\p{M}\p{N}\u00ad\u200c\u200d]+(?:['\u2019][\p{Alphabetic}\p{M}\p{N}\u00ad\u200c\u200d]+)*/gu;
const LETTER = /\P{M}\p{M}*|\p{M}+/gsu;
const letters = (s) => s.match(LETTER) ?? [];

// Letters that are two in one have a third form for the start of a word.
const TITLE = { '\u01c4': '\u01c5', '\u01c7': '\u01c8', '\u01ca': '\u01cb', '\u01f1': '\u01f2' };

// Languages whose rules for one letter differ from the others'. Greek capitals
// lose their accents only where the whole word is in capitals.
const OWN_LETTERS = /^(tr|az|lt)\b/i;

function capital(letter, lang) {
  if (/^\p{Script=Georgian}/u.test(letter)) return letter;
  const up = OWN_LETTERS.test(lang) ? letter.toLocaleUpperCase(lang) : letter.toUpperCase();
  const [first, ...rest] = letters(up);
  return (TITLE[first] ?? first) + rest.join('').toLowerCase();
}

function convert(s, mode, lang) {
  if (mode === 'upper') return lang ? s.toLocaleUpperCase(lang) : s.toUpperCase();
  return lang ? s.toLocaleLowerCase(lang) : s.toLowerCase();
}

// `parts` are the pieces of one text. Returns what each becomes. A letter may
// depend on the word around it, as a Greek sigma does, and may become two, as
// the German sharp s does, so the word is converted whole and dealt out again
// where its letters still pair up.
export function changedParts(parts, mode, lang = '') {
  const text = parts.join('');
  const edges = new Set();
  parts.reduce((at, p) => (edges.add(at + p.length), at + p.length), 0);
  const out = parts.map(() => '');
  let part = 0;
  let end = parts[0]?.length ?? 0;
  let at = 0;
  const put = (from, now) => {
    while (from >= end && part < parts.length - 1) end += parts[++part].length;
    out[part] += now;
  };
  const same = (to) => {
    while (at < to) {
      while (at >= end && part < parts.length - 1) end += parts[++part].length;
      const stop = Math.min(to, end);
      out[part] += text.slice(at, stop);
      at = stop;
    }
  };
  for (const m of text.matchAll(WORD)) {
    same(m.index);
    const units = [];
    for (const letter of letters(m[0])) {
      let open = '';
      for (const c of letter) {
        open += c;
        at += c.length;
        if (!edges.has(at)) continue;
        units.push(open);
        open = '';
      }
      if (open) units.push(open);
    }
    const whole = letters(convert(m[0], mode, lang));
    const now = whole.length === units.length ? whole : units.map((u) => convert(u, mode, lang));
    if (mode === 'title' && /^\p{Alphabetic}/u.test(units[0])) now[0] = capital(units[0], lang);
    let from = m.index;
    units.forEach((u, i) => {
      put(from, now[i]);
      from += u.length;
    });
  }
  same(text.length);
  return out;
}

// The language of the text, by which a Turkish i gets its dot: that of the
// nearest element that says one, else the browser's.
function languageOf(view) {
  let lang = '';
  for (let el = view.root; el && !lang; el = parentOf(el)) lang = el.getAttribute('lang') ?? '';
  for (const tag of [lang, view.doc.defaultView?.navigator.language]) {
    try {
      if (tag) return Intl.getCanonicalLocales(tag)[0];
    } catch {
      // The page's author wrote something else there.
    }
  }
  return '';
}

// The text of the leaves in `ranges` as pieces of one format each, without
// what is suggested to go: { row, pieces: [{ from, to, text, marks, attrs, on }] },
// `on` for those the change is about. A caret stands for the word it is in.
function readRanges(index, ranges) {
  const found = [];
  for (const { from, to } of ranges) {
    for (const row of index.leavesIn(from, to)) {
      if (row.atom || !row.len) continue;
      const kept = [];
      let off = row.start;
      for (const [len, , marks, attrs] of row.spans) {
        const end = Math.min(off + len, row.start + row.len);
        const look = `${marks | 0} ${attrsKey(attrs ?? {})}`;
        const before = kept[kept.length - 1];
        // The core has a stretch for each edit, also where they look the same.
        if (before?.to === off && before.look === look && !attrs?.del) before.to = end;
        else if (end > off && !attrs?.del) kept.push({ from: off, to: end, marks: marks | 0, attrs: attrs ?? {}, look });
        off += len;
      }
      let [a, b] = [Math.max(from, row.start), Math.min(to, row.start + row.len)];
      if (from === to) [a, b] = wordAt(row, kept, from);
      const pieces = [];
      for (const k of kept) {
        const cuts = [k.from, ...[a, b].filter((c) => c > k.from && c < k.to), k.to];
        for (let i = 1; i < cuts.length; i++) {
          const [s, e] = [cuts[i - 1], cuts[i]];
          if (e > s) pieces.push({ ...k, from: s, to: e, text: row.text.slice(s - row.start, e - row.start), on: s >= a && e <= b });
        }
      }
      if (pieces.some((p) => p.on)) found.push({ row, pieces });
    }
  }
  return found;
}

function wordAt(row, kept, pos) {
  const text = kept.map((k) => row.text.slice(k.from - row.start, k.to - row.start)).join('');
  // Offsets in `text` and places in the document, past what is struck out.
  const placeOf = (off, end) => {
    for (const k of kept) {
      const len = k.to - k.from;
      if (off < len || (end && off === len)) return k.from + off;
      off -= len;
    }
    return pos;
  };
  let at = 0;
  for (const k of kept) at += Math.max(0, Math.min(pos, k.to) - k.from);
  for (const m of text.matchAll(WORD)) {
    if (m.index <= at && at <= m.index + m[0].length) return [placeOf(m.index, false), placeOf(m.index + m[0].length, true)];
  }
  return [pos, pos];
}

const textsOf = (leaves) => leaves.map(({ pieces }) => pieces.map((p) => p.text));
const become = (source, leaves, mode, lang) => leaves.map(({ pieces }, i) => {
  const now = changedParts(source[i], mode, lang);
  return pieces.map((p, k) => (p.on ? now[k] : p.text));
});
const sameTexts = (a, b) => a.length === b.length && a.every((x, i) => x.length === b[i].length && x.every((s, k) => s === b[i][k]));

const midPair = (s, i) => i > 0 && i < s.length && /[\ud800-\udbff]/.test(s[i - 1]) && /[\udc00-\udfff]/.test(s[i]);

// The edits that make `now` of the piece `p`. A word at a time and no letter
// more than needed, so that what a peer types in the middle of one stays
// there. With `whole`, words in a row are one edit.
function editsFor(p, now, whole) {
  const [old, next] = [p.text.split(/(\s+)/), now.split(/(\s+)/)];
  const edits = [];
  let from = p.from;
  old.forEach((word, i) => {
    const at = from;
    from += word.length;
    if (word === next[i]) return;
    const last = edits[edits.length - 1];
    if (whole) {
      const between = p.text.slice((last?.to ?? 0) - p.from, at - p.from);
      if (last && !between.trim()) Object.assign(last, { to: from, text: last.text + between + next[i] });
      else edits.push({ from: at, to: from, text: next[i] });
      return;
    }
    let a = 0;
    while (word[a] === next[i][a]) a++;
    while (midPair(word, a) || midPair(next[i], a)) a--;
    let z = 0;
    while (z < Math.min(word.length, next[i].length) - a && word[word.length - 1 - z] === next[i][next[i].length - 1 - z]) z++;
    while (midPair(word, word.length - z) || midPair(next[i], next[i].length - z)) z--;
    edits.push({ from: at + a, to: from - z, text: next[i].slice(a, next[i].length - z) });
  });
  return edits.map((e) => ({ ...e, marks: p.marks, attrs: p.attrs }));
}

// Where this author's own text goes back to what it was suggested for, the
// suggestion goes instead: the struck text in front of it, or null.
function struckBefore(ctx, row, e) {
  const mine = (value) => parseSuggestion(value)?.author === ctx.suggest.author;
  if (!mine(e.attrs.ins)) return null;
  let off = row.start;
  let start = null;
  for (const [len, , , attrs] of row.spans) {
    if (off >= e.from) break;
    if (!mine(attrs?.del)) start = null;
    else start ??= off;
    off += len;
  }
  return off === e.from && start !== null && row.text.slice(start - row.start, e.from - row.start) === e.text ? start : null;
}

// Characters in a change from which on it goes by the line and not the word.
const MANY = 20000;

// Writes `leaves` as `texts`, the last first, as each edit moves what is
// behind it. Returns where a position is afterwards.
function write(ctx, leaves, texts) {
  const { editor, author } = ctx;
  const done = [];
  // One edit reads better as a suggestion, and thousands take seconds.
  const size = leaves.reduce((n, { pieces }) => n + pieces.reduce((m, p) => m + (p.on ? p.text.length : 0), 0), 0);
  const whole = Boolean(ctx.suggest) || size > MANY;
  for (let i = leaves.length - 1; i >= 0; i--) {
    const { row, pieces } = leaves[i];
    const edits = pieces.flatMap((p, k) => (p.on && texts[i][k] !== p.text ? editsFor(p, texts[i][k], whole) : []));
    for (const e of edits.reverse()) {
      const len = editor.len();
      const back = ctx.suggest ? struckBefore(ctx, row, e) : null;
      if (back !== null) {
        internals.replace(ctx, e.from, e.to, '');
        editor.setMarkAttr(back, e.from, 'del', null, author, ctx.now());
      } else if (ctx.suggest) suggestInsertText(ctx, e.from, e.to, e.text, e.marks, e.attrs);
      else internals.replace(ctx, e.from, e.to, e.text, e.marks, e.attrs);
      done.push({ ...e, back, by: editor.len() - len });
    }
  }
  return (pos, opens) => done.reduce((at, e) => {
    if (e.back !== null && pos === e.from && opens) return at - (e.from - e.back);
    if (e.to <= pos && !(opens && e.from === pos)) return at + e.by;
    return at;
  }, pos);
}

const ROUND = ['lower', 'title', 'upper'];
const NAMES = { lower: 'case.lower', upper: 'case.upper', title: 'case.title' };

// What Shift+F3 last made in a view, and of what: going round, the text comes
// from what it was before, or a sharp s would come back as two letters.
const rounds = new WeakMap();

function change(view, pick) {
  view.getSelection();
  if (view.readOnly) return false;
  const lang = languageOf(view);
  const ranges = view.selectionRanges();
  const leaves = readRanges(view.index, ranges);
  if (!leaves.length) return false;
  const texts = textsOf(leaves);
  const placeOf = () => leaves[0].pieces.find((p) => p.on).from;
  const before = rounds.get(view);
  const known = before?.seq === view.editor.changeSeq() && before.at === placeOf() && before.source.length === leaves.length
    && sameTexts(become(before.source, leaves, before.mode, lang), texts);
  const source = known ? before.source : texts;
  const results = new Map();
  const made = (mode) => results.get(mode) ?? results.set(mode, become(source, leaves, mode, lang)).get(mode);
  const mode = pick((m) => sameTexts(made(m), texts));
  if (!mode || sameTexts(made(mode), texts)) return false;
  const { cells } = view;
  const ends = cells.active ? [cells.anchor, cells.head] : null;
  const selected = { ...view.sel };
  let to = null;
  const done = view.command((ctx) => {
    to = write(oneSuggestion(ctx), leaves, made(mode));
    const { anchor, head } = selected;
    if (anchor === head) return { anchor: to(anchor, false), head: to(anchor, false) };
    return { anchor: to(anchor, anchor < head), head: to(head, head < anchor) };
  }, 'edit');
  if (!done) return false;
  if (ends) cells.select(to(ends[0], true), to(ends[1], true), true);
  rounds.set(view, { mode, source, seq: view.editor.changeSeq(), at: to(placeOf(), true) });
  view.announce(t(NAMES[mode]), { key: 'case' });
  return true;
}

// Gives the selected text, or the word at the caret, the case `mode`: 'lower',
// 'upper' or 'title'.
export const changeCase = (view, mode) => ROUND.includes(mode) && change(view, () => mode);

// The next one round that changes anything. Text that is in none of the three
// goes to capitals first.
export function cycleCase(view) {
  if (view.readOnly) return false;
  change(view, (is) => {
    const at = ['upper', 'lower', 'title'].find(is);
    const from = at ? ROUND.indexOf(at) + 1 : 2;
    return [0, 1, 2].map((i) => ROUND[(from + i) % 3]).find((m) => !is(m));
  });
  return true;
}

export function addCaseItem(toolbar) {
  toolbar.addItem({
    id: 'case',
    group: 'reuse',
    label: t('case.menu'),
    title: `${t('case.menu')} (Shift+F3)`,
    icon: 'Aa',
    isEnabled: (view, state) => state.text,
    menu: () => Object.keys(NAMES).map((mode) => ({ id: `case-${mode}`, label: t(NAMES[mode]), run: (view) => changeCase(view, mode) })),
  });
}
