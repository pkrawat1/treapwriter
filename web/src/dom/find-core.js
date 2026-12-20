// Find and replace over the core's text, with no DOM so node tests run it on
// both backends. Searching the core (not the rendered DOM) is what lets a
// match in a virtualized, unrendered block be found and counted.
//
// The raw text from `editor.text(0, len)` is the whole document as one
// string whose indexes are model positions (UTF-16 units, sentinels
// included). Blocks are separated by the wasm core's sentinels or the mock's
// '\n', and no match may contain one, which is what keeps a match inside one
// block.
import { withUndoGroup } from '../undo-group.js';
import { PARAGRAPH, atomOf } from './model.js';
import { NEVER, drain } from './sliced.js';

const SEP_CHARS = '\n\uFDD0\uFDD1';
const SEP_RE = new RegExp(`[${SEP_CHARS}]`);
// A paragraph that is an image or formula draws as one atom; searching or
// replacing inside its markup would corrupt it.
const ATOM_START_RE = new RegExp(`(?:^|[${SEP_CHARS}])(?:!\\[|\\$\\$)`, 'g');

export const MAX_MATCHES = 200000;

export function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Builds the matcher. A bad pattern comes back as `error` so the bar can show
// it instead of throwing. The `u` flag gives `\p{L}` for whole-word checks
// but rejects some legal non-unicode patterns (`\-`), so the second attempt
// drops it.
export function compileQuery(query, { matchCase = false, wholeWord = false, regex = false } = {}) {
  if (!query) return { re: null, error: null, regex };
  if (!regex && SEP_RE.test(query)) return { re: null, error: null, regex, never: true };
  const body = regex ? query : escapeRegex(query);
  let error = null;
  for (const u of ['u', '']) {
    try {
      const word = u ? '[\\p{L}\\p{N}_]' : '\\w';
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
export class Snapshot {
  constructor(editor) {
    this.len = editor.len();
    this.raw = editor.text(0, this.len);
    this._atoms = null;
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
  if (!re) return { starts, ends, repl, truncated };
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
    starts.push(s);
    ends.push(s + m[0].length);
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
    return { starts, ends, repl, truncated };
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
  return { starts, ends, repl, truncated };
}

export function findAll(editor, query, opts = {}, searchOpts = {}) {
  return drain(searchGen(new Snapshot(editor), compileQuery(query, opts), searchOpts));
}

// The match starting exactly at `start`, with its replacement text. A fresh
// exec from `start` finds the same match the scan did, because a regex match
// depends only on the text and the index it starts at.
export function replacementAt(snapshot, compiled, start, template) {
  const { re, regex } = compiled;
  if (!regex || !template.includes('$')) return template;
  const segFrom = segmentStart(snapshot.raw, start);
  const seg = snapshot.raw.slice(segFrom, segmentEnd(snapshot.raw, start));
  re.lastIndex = start - segFrom;
  const m = re.exec(seg);
  return m && m.index === start - segFrom ? expandTemplate(template, m) : template;
}

// The replacement keeps the formatting of the text it replaces: marks and
// valued marks come from the match's first character, not from whatever
// sits left of the match, which is what a plain applyEdit would inherit.
export function replaceRange(editor, from, to, text, author, time) {
  const marks = typeof editor.marksAt === 'function' ? editor.marksAt(from + 1) : -1;
  const attrs = typeof editor.markAttrsAt === 'function' ? editor.markAttrsAt(from + 1) : undefined;
  editor.applyEdit(from, to, text, author, time, marks, attrs);
}

// Maps a position through a replace-all: a position inside a replaced match
// lands at the start of its replacement.
function mapThrough(starts, ends, lens, pos) {
  let delta = 0;
  for (let i = 0; i < starts.length; i++) {
    if (ends[i] <= pos) delta += lens[i] - (ends[i] - starts[i]);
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
  const lens = new Array(n);
  withUndoGroup(editor, () => {
    for (let i = n - 1; i >= 0; i--) {
      const text = res.repl ? res.repl[i] : template;
      lens[i] = text.length;
      replaceRange(editor, res.starts[i], res.ends[i], text, ctx.author, time);
    }
  });
  const map = (p) => mapThrough(res.starts, res.ends, lens, p);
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
