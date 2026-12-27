// Find and replace over the core's text, with no DOM so node tests run it on
// both backends. Searching the core (not the rendered DOM) is what lets a
// match in a virtualized, unrendered block be found and counted.
//
// The raw text from `editor.text(0, len)` is the whole document as one
// string whose indexes are model positions (UTF-16 units, sentinels
// included). Blocks are separated by the wasm core's sentinels or the mock's
// '\n', and no match may contain one, which is what keeps a match inside one
// block.
//
// Text suggested for deletion is searched past, as the word count leaves it
// out: it is no longer part of what the document says, and a suggested
// replacement would otherwise find the word it has just struck again.
import { withUndoGroup } from '../undo-group.js';
import { insertText } from './commands.js';
import { PARAGRAPH, atomOf } from './model.js';
import { NEVER, drain } from './sliced.js';

const SEP_CHARS = '\n\uFDD0\uFDD1';
const SEP_RE = new RegExp(`[${SEP_CHARS}]`);
export const SEP_SOURCE = SEP_RE.source;
// A paragraph that is an image or formula draws as one atom; searching or
// replacing inside its markup would corrupt it.
const ATOM_START_RE = new RegExp(`(?:^|[${SEP_CHARS}])(?:!\\[|\\$\\$)`, 'g');

export const MAX_MATCHES = 200000;

// How many steps a pattern may come to at its worst and still be run without
// a trial: a few tenths of a second.
const PLAIN_STEPS = 2e8;

// Whether a pattern somebody typed has to be tried out before the page runs
// it (find-trial.js), which is when its worst case is more than a moment.
//
// A pattern cannot go back on a repeat more often than the block has places
// for it to end, so one with k repeats in a row takes at most the block's
// length to the power of k + 1, and each choice ("a?", "a|b") at most
// doubles that: nothing on paragraphs of ordinary length. A repeat around
// something that itself repeats or chooses ("(a+)+b", "(a|aa)+b") has no
// such bound, and a reference back to a group is no better.
export function needsTrial(source, raw) {
  let repeats = 0;
  let choices = 0;
  // For each group still open, whether something in it repeats or chooses.
  const open = [];
  let closed = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    const after = closed;
    closed = false;
    if (c === '\\') {
      if (/[1-9k]/.test(source[i + 1] ?? '')) return true;
      i++;
      // \p{L} and \u{1F600} have braces that repeat nothing.
      if (/[pPu]/.test(source[i] ?? '') && source[i + 1] === '{') i = Math.max(i, source.indexOf('}', i));
    } else if (c === '[') {
      for (i++; i < source.length && source[i] !== ']'; i++) if (source[i] === '\\') i++;
    } else if (c === '(') {
      open.push(false);
    } else if (c === ')') {
      closed = open.pop() ?? false;
      if (closed && open.length) open[open.length - 1] = true;
    } else if (c === '*' || c === '+' || c === '{') {
      if (after) return true;
      repeats++;
      if (open.length) open[open.length - 1] = true;
    } else if (c === '|' || (c === '?' && !'(*+?}'.includes(source[i - 1] ?? '('))) {
      // Not the "?" of "(?:" or of "+?", which choose nothing. One after a
      // group that repeats inside is a choice like any other.
      choices++;
      if (open.length) open[open.length - 1] = true;
    }
  }
  if (!repeats && choices < 20) return false;
  let longest = 1;
  const cut = new RegExp(SEP_SOURCE, 'g');
  for (let from = 0; from <= raw.length;) {
    cut.lastIndex = from;
    const end = cut.exec(raw)?.index ?? raw.length;
    longest = Math.max(longest, end - from);
    from = end + 1;
  }
  return longest ** (repeats + 1) * 2 ** choices > PLAIN_STEPS;
}

export function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The keyboard has the straight quotes only, and what was typed with them is
// in the document as curly ones, so either finds both (Word, Docs). It has one
// space too, and the document may hold the one a French colon follows or the
// one a Japanese input method types.
const ALIKE = [["'", '\u2018', '\u2019'], ['"', '\u201c', '\u201d'], [' ', '\u3000', '\u00a0', '\u202f']];
const alike = new Map(ALIKE.flatMap((all) => all.filter((c) => c !== '\u00a0' && c !== '\u202f').map((c) => [c, `[${all.join('')}]`])));

// Pairs of cases that the `i` flag does not know: the Turkish letters, and the
// two capitals that a sharp s has. In small letters "ss" and "\u0131" are
// other words than "\u00df" and "i", so those only stand for their capitals,
// which takes a browser that can switch the flag off inside a pattern.
const only = (capitals) => {
  try {
    return new RegExp(`(?-i:${capitals})`, 'iu') && `|(?-i:${capitals})`;
  } catch {
    return '';
  }
};
const CASES = {
  i: '[i\u0130]', I: '[I\u0131]', '\u0130': '[\u0130i]',
  '\u0131': `(?:\u0131${only('I')})`, '\u00df': `(?:\u00df${only('SS')})`, '\u1e9e': `(?:\u00df${only('SS')})`,
};

// A letter with its marks, or a Hangul syllable in its parts.
const LETTERS = /[\u1100-\u1112][\u1161-\u1175][\u11a8-\u11c2]?|\P{M}\p{M}*|\p{M}+/gsu;
// Half a letter is no match: "cafe" is not in a "caf\u00e9" whose accent is a
// character of its own, and replacing it would hand the accent to the next text.
const NO_ACCENT = '(?![\\u0300-\\u036f])';

// The pattern for text taken literally. An accented letter is one character or
// two, as in the names macOS gives files, and looks the same.
function literal(query, matchCase) {
  const body = query.replace(LETTERS, (c) => {
    const special = alike.get(c) ?? (matchCase ? undefined : CASES[c]);
    if (special) return special;
    const forms = [...new Set([c, c.normalize('NFC'), c.normalize('NFD')])].map(escapeRegex);
    return forms.length > 1 ? `(?:${forms.join('|')})` : forms[0];
  });
  return body + NO_ACCENT;
}

// What goes on a word on either side of it. Scripts written without spaces
// have no letter that does: nothing in them would ever be a whole word.
const UNSPACED = ['Han', 'Hira', 'Kana', 'Thai', 'Laoo', 'Khmr', 'Mymr'].map((s) => `\\p{scx=${s}}`).join('');
const WORD = `(?![${UNSPACED}])[\\p{L}\\p{M}\\p{N}_\\u200c\\u200d]`;

// Builds the matcher. A bad pattern comes back as `error` so the bar can show
// it instead of throwing. The `u` flag gives `\p{L}` for whole-word checks
// but rejects some legal non-unicode patterns (`\-`), so the second attempt
// drops it.
export function compileQuery(query, { matchCase = false, wholeWord = false, regex = false } = {}) {
  if (!query) return { re: null, error: null, regex };
  if (!regex && SEP_RE.test(query)) return { re: null, error: null, regex, never: true };
  const body = regex ? query : literal(query, matchCase);
  let error = null;
  for (const u of ['u', '']) {
    try {
      const word = u ? WORD : '\\w';
      const src = wholeWord ? `(?<!${word})(?:${body})(?!${word})` : body;
      return { re: new RegExp(src, `g${matchCase ? '' : 'i'}s${u}`), error: null, regex };
    } catch (e) {
      error ??= e.message.replace(/^Invalid regular expression: /, '');
    }
  }
  return { re: null, error, regex };
}

// Replacement templates in regex mode follow String.prototype.replace:
// $&, $1..$99, $<name>, $$, $` and $'.
export function expandTemplate(t, m) {
  if (!t.includes('$')) return t;
  return t.replace(/\$(\$|&|`|'|\d{1,2}|<[^>]*>)/g, (all, k) => {
    if (k === '$') return '$';
    if (k === '&') return m[0];
    if (k === '`') return m.input.slice(0, m.index);
    if (k === "'") return m.input.slice(m.index + m[0].length);
    if (k[0] === '<') return m.groups ? m.groups[k.slice(1, -1)] ?? '' : all;
    const n = Number(k);
    if (n >= 1 && n < m.length) return m[n] ?? '';
    if (k.length === 2) {
      const d = Number(k[0]);
      if (d >= 1 && d < m.length) return (m[d] ?? '') + k[1];
    }
    return all;
  });
}

function segmentEnd(raw, from) {
  let end = raw.length;
  for (const c of SEP_CHARS) {
    const i = raw.indexOf(c, from);
    if (i !== -1 && i < end) end = i;
  }
  return end;
}

function segmentStart(raw, before) {
  let start = 0;
  for (const c of SEP_CHARS) start = Math.max(start, raw.lastIndexOf(c, before - 1) + 1);
  return start;
}

export function isAtomText(text) {
  return atomOf({ kind: PARAGRAPH, text }) !== null;
}

// [start, end) of every image or formula paragraph.
export function atomRanges(raw) {
  const out = [];
  ATOM_START_RE.lastIndex = 0;
  let m;
  while ((m = ATOM_START_RE.exec(raw))) {
    const start = m.index + (m[0].length - 2);
    const end = segmentEnd(raw, start);
    if (isAtomText(raw.slice(start, end))) out.push([start, end]);
    ATOM_START_RE.lastIndex = Math.max(ATOM_START_RE.lastIndex, end);
  }
  return out;
}

// The document's text at one moment, plus what is derived from it once.
// `struck` are the stretches to leave out, as struckRanges() gives them:
// `raw` is the text without them, and docPos() and rawPos() go between the
// two.
export class Snapshot {
  constructor(editor, struck = []) {
    this.len = editor.len();
    this.full = editor.text(0, this.len);
    this.raw = this.full;
    this.struck = struck;
    this._atoms = null;
    if (!struck.length) return;
    let at = 0;
    let gone = 0;
    const kept = [];
    // Where each stretch would be in `raw`.
    this._cuts = struck.map(([a, b]) => {
      kept.push(this.full.slice(at, a));
      at = b;
      gone += b - a;
      return b - gone;
    });
    this.raw = kept.join('') + this.full.slice(at);
    this._ends = struck.map(([, b]) => b);
  }

  // The model position of the character at `i` of `raw`.
  docPos(i) {
    if (!this.struck.length) return i;
    const next = lowerBound(this._cuts, i + 1);
    const n = (next < 0 ? this._cuts.length : next) - 1;
    return n < 0 ? i : i - this._cuts[n] + this._ends[n];
  }

  // Of a character that is not struck.
  rawPos(pos) {
    if (!this.struck.length) return pos;
    const next = lowerBound(this._ends, pos + 1);
    const n = (next < 0 ? this._ends.length : next) - 1;
    return n < 0 ? pos : pos - this._ends[n] + this._cuts[n];
  }

  // The stretches of [from, to) that are not struck.
  live(from, to) {
    const out = [];
    let at = from;
    let n = this.struck.length ? lowerBound(this._ends, from + 1) : -1;
    for (; n >= 0 && this.struck[n]?.[0] < to; n++) {
      const [a, b] = this.struck[n];
      if (a > at) out.push([at, a]);
      at = b;
    }
    if (at < to) out.push([at, to]);
    return out;
  }

  get atoms() {
    return (this._atoms ??= atomRanges(this.raw));
  }
}

// Every non-empty match of `compiled` as parallel start/end arrays of model
// positions. `template` (replace-all) is expanded per match in regex mode
// into `repl`; otherwise it is null and the template is literal. Yields when
// `pacer` says the slice is spent.
export function* searchGen(snapshot, compiled, { limit = MAX_MATCHES, template = null, pacer = NEVER } = {}) {
  const { re } = compiled;
  const starts = [];
  const ends = [];
  const expands = Boolean(compiled.regex && template !== null && template.includes('$'));
  const repl = expands ? [] : null;
  let truncated = false;
  if (!re) return { starts, ends, repl, truncated, snapshot };
  const { raw } = snapshot;
  const atoms = snapshot.atoms;
  let ai = 0;
  const inAtom = (pos) => {
    while (ai < atoms.length && atoms[ai][1] <= pos) ai++;
    return ai < atoms.length && atoms[ai][0] <= pos;
  };
  const add = (m, offset) => {
    const s = offset + m.index;
    if (atoms.length && inAtom(s)) return true;
    if (starts.length >= limit) {
      truncated = true;
      return false;
    }
    starts.push(snapshot.docPos(s));
    ends.push(snapshot.docPos(s + m[0].length - 1) + 1);
    if (repl) repl.push(expandTemplate(template, m));
    return true;
  };
  let tick = 0;
  if (!compiled.regex) {
    // A literal query cannot contain a separator, so one pass over the
    // whole string cannot produce a match across blocks.
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(raw))) {
      if (m[0].length === 0) re.lastIndex++;
      else if (!add(m, 0)) break;
      if ((++tick & 1023) === 0 && pacer.due()) yield;
    }
    return { starts, ends, repl, truncated, snapshot };
  }
  // A user pattern can match `\s` or `[^x]` across a separator, so it
  // runs on each block's text alone.
  const sep = new RegExp(SEP_RE.source, 'g');
  let from = 0;
  while (from <= raw.length && !truncated) {
    sep.lastIndex = from;
    const next = sep.exec(raw);
    const end = next ? next.index : raw.length;
    if (end > from) {
      const seg = raw.slice(from, end);
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(seg))) {
        if (m[0].length === 0) re.lastIndex++;
        else if (!add(m, from)) break;
      }
    }
    from = end + 1;
    if ((++tick & 255) === 0 && pacer.due()) yield;
  }
  return { starts, ends, repl, truncated, snapshot };
}

export function findAll(editor, query, opts = {}, searchOpts = {}) {
  return drain(searchGen(new Snapshot(editor), compileQuery(query, opts), searchOpts));
}

// The match starting exactly at model position `start`, with its replacement text. A fresh
// exec from `start` finds the same match the scan did, because a regex match
// depends only on the text and the index it starts at.
export function replacementAt(snapshot, compiled, start, template) {
  const { re, regex } = compiled;
  if (!regex || !template.includes('$')) return template;
  start = snapshot.rawPos(start);
  const segFrom = segmentStart(snapshot.raw, start);
  const seg = snapshot.raw.slice(segFrom, segmentEnd(snapshot.raw, start));
  re.lastIndex = start - segFrom;
  const m = re.exec(seg);
  return m && m.index === start - segFrom ? expandTemplate(template, m) : template;
}

// The replacement keeps the formatting of the text it replaces: marks and
// valued marks come from the match's first character, not from whatever
// sits left of the match, which is what a plain applyEdit would inherit.
// In suggest mode the match is struck and the new text suggested. `snapshot`
// knows what in it somebody else suggested to delete, which stays. Returns
// the position after the new text.
export function replaceRange(ctx, from, to, text, snapshot = null) {
  const { editor } = ctx;
  const marks = typeof editor.marksAt === 'function' ? editor.marksAt(from + 1) : -1;
  const attrs = typeof editor.markAttrsAt === 'function' ? editor.markAttrsAt(from + 1) : undefined;
  if (ctx.suggest) return insertText(ctx, from, to, text, marks, attrs)?.head ?? to;
  const [first, ...rest] = snapshot?.live(from, to) ?? [[from, to]];
  withUndoGroup(editor, () => {
    for (const [a, b] of rest.reverse()) editor.applyEdit(a, b, '', ctx.author, ctx.now());
    editor.applyEdit(first[0], first[1], text, ctx.author, ctx.now(), marks, attrs);
  });
  return first[0] + text.length;
}

// Maps a position through a replace-all, where each match made the document
// `grew` units longer: a position inside a replaced match lands at its start.
function mapThrough(starts, ends, grew, pos) {
  let delta = 0;
  for (let i = 0; i < starts.length; i++) {
    if (ends[i] <= pos) delta += grew[i];
    else {
      if (starts[i] < pos) return starts[i] + delta;
      break;
    }
  }
  return pos + delta;
}

// Replaces every match as one undo step. Last to first, so positions of the
// matches still to do stay valid. `ctx` is the view's command context.
export function replaceMatches(ctx, res, template, sel) {
  const { editor } = ctx;
  const n = res.starts.length;
  if (!n) return null;
  const time = ctx.now();
  ctx = { ...ctx, now: () => time };
  const grew = new Array(n);
  withUndoGroup(editor, () => {
    let len = editor.len();
    for (let i = n - 1; i >= 0; i--) {
      replaceRange(ctx, res.starts[i], res.ends[i], res.repl ? res.repl[i] : template, res.snapshot);
      const now = editor.len();
      grew[i] = now - len;
      len = now;
    }
  });
  const map = (p) => mapThrough(res.starts, res.ends, grew, p);
  return { anchor: map(sel.anchor), head: map(sel.head) };
}

// Index of the first match starting at or after `pos`, or -1.
export function lowerBound(starts, pos) {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo < starts.length ? lo : -1;
}
