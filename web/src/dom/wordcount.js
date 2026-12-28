// Word and character counts for the status bar: the whole document, and the
// selection when there is one. Counting runs from timers after the last
// edit and in time slices, so a keystroke only pays for resetting a timer
// and a 10 MB document never blocks input while it is counted.
import { NEVER, Pacer, runSliced, drain } from './sliced.js';
import { suggestionIndexFor, struckRanges } from './suggest.js';
import { isAtomText } from './find-core.js';
import { noteIndexFor } from './note-index.js';
import { addHook } from './view-hooks.js';
import { t, formatNumber } from './phrases.js';
import { ensureStyle } from './style.js';
import { treeOf } from './tree.js';

const DOC_DEBOUNCE_MS = 150;
const BIG_DOC_DEBOUNCE_MS = 500;
const BIG_DOC_LEN = 500000;

const isSepCode = (c) => c === 10 || c === 0xfdd0 || c === 0xfdd1;
const isSpaceCode = (c) =>
  c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0x85 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) ||
  c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000;
// Han, Hiragana and Katakana have no spaces between words, so Word counts
// each character as a word; Hangul is spaced and counts as one. The rarer Han
// characters take two units, and one sign repeats the character before it.
const isCjkCode = (c) =>
  c === 0x3005 || c === 0x3007 || (c >= 0x3040 && c <= 0x30ff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) ||
  (c >= 0xf900 && c <= 0xfaff) || (c >= 0xd840 && c <= 0xd888);

// A token counts as a word when it holds a letter or digit, so a lone dash
// or bullet glyph between spaces does not.
function isAlnumCode(c) {
  if (c < 128) return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
  if (c < 0xc0) return c === 0xaa || c === 0xb5 || c === 0xba || c === 0xb2 || c === 0xb3 || c === 0xb9 || (c >= 0xbc && c <= 0xbe);
  if (c === 0xd7 || c === 0xf7) return false;
  if (c >= 0x2000 && c <= 0x2bff) return false;
  if (c >= 0x3000 && c <= 0x303f) return false;
  if (c >= 0xfe30 && c <= 0xfe6f) return false;
  return true;
}

// {words, chars, charsNoSpace} of raw core text. Block separators end a
// word and are not characters; a soft break ends a word and is not one
// either. Characters are code points, so an emoji counts once. Image and
// formula paragraphs count as nothing.
export function* countGen(raw, pacer = NEVER) {
  let words = 0;
  let chars = 0;
  let charsNoSpace = 0;
  let inWord = false;
  let alnum = false;
  const n = raw.length;
  let i = 0;
  let tick = 0;
  while (i < n) {
    if (++tick === 65536) {
      tick = 0;
      if (pacer.due()) yield;
    }
    const c = raw.charCodeAt(i);
    if (isSepCode(c)) {
      if (inWord && alnum) words++;
      inWord = alnum = false;
      i++;
      continue;
    }
    // A block that is an image or formula draws as one atom and counts as
    // nothing; only a block's first character can start one.
    if ((c === 33 || c === 36) && (i === 0 || isSepCode(raw.charCodeAt(i - 1)))) {
      const end = atomEnd(raw, i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    if (isSpaceCode(c)) {
      if (inWord && alnum) words++;
      inWord = alnum = false;
      if (c !== 0x2028 && c !== 0x2029) chars++;
      i++;
      continue;
    }
    let units = 1;
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < n) {
      const d = raw.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) units = 2;
    }
    chars++;
    charsNoSpace++;
    i += units;
    if (isCjkCode(c)) {
      if (inWord && alnum) words++;
      inWord = alnum = false;
      words++;
      continue;
    }
    inWord = true;
    if (!alnum && (units === 2 || isAlnumCode(c))) alnum = true;
  }
  if (inWord && alnum) words++;
  return { words, chars, charsNoSpace };
}

// Past the end of an image or formula paragraph that starts at `i`, or `i`
// when the block is ordinary text.
function atomEnd(raw, i) {
  let end = raw.length;
  for (const c of '\n\uFDD0\uFDD1') {
    const k = raw.indexOf(c, i);
    if (k !== -1 && k < end) end = k;
  }
  return isAtomText(raw.slice(i, end)) ? end : i;
}

export function countText(raw) {
  return drain(countGen(raw));
}

export function formatCounts(doc, sel) {
  if (!doc) return '';
  const part = (key) => (sel ? t('wordcount.partOf', sel[key], doc[key]) : formatNumber(doc[key]));
  const words = t(doc.words === 1 && !sel ? 'wordcount.word' : 'wordcount.words', part('words'));
  const chars = t(doc.chars === 1 && !sel ? 'wordcount.character' : 'wordcount.characters', part('chars'));
  return `${words} \u00b7 ${chars}`;
}

const STYLE = `
.tpw-statusbar{display:flex;align-items:center;gap:12px;box-sizing:content-box;min-height:1.4em;padding:3px 12px;background:var(--tpw-surface, #fff);border-top:1px solid var(--tpw-border, #d0d7de);font:12px/1.4 system-ui,-apple-system,'Segoe UI',sans-serif;color:var(--tpw-text-muted, #57606a)}
.tpw-statusbar .tpw-wordcount{font-variant-numeric:tabular-nums;unicode-bidi:plaintext}
`;

export class WordCount {
  // `el` receives the text.
  constructor(el, { debounceMs = null } = {}) {
    this.el = el;
    this.debounceMs = debounceMs;
    this.doc = null;
    this.sel = null;
    this.view = null;
    this._docRun = null;
    this._selRun = null;
    this._docTimer = 0;
    this._selTimer = 0;
    this._restore = [];
    el.classList.add('tpw-wordcount');
    ensureStyle(treeOf(el), 'tpw-wordcount-style', STYLE);
  }

  attach(view) {
    this.detach();
    this.view = view;
    this._restore = [
      addHook(view, 'onChange', () => this._scheduleDoc()),
      addHook(view, 'onSelectionChange', () => this._scheduleSel()),
    ];
    this._remove = view.use({ name: 'word-count', destroy: () => this._unbind() });
    this._suggested = suggestionIndexFor(view.editor);
    this.doc = null;
    this.sel = null;
    this._render();
    this._scheduleDoc();
    return this;
  }

  detach() {
    const remove = this._remove;
    this._remove = null;
    remove?.();
  }

  destroy() {
    this.detach();
    this.el.classList.remove('tpw-wordcount', 'pending');
    this.el.textContent = '';
  }

  // The text of [from, to) without what is suggested for deletion, which is
  // not part of the document until someone rejects the suggestion, and without
  // the references to notes, whose own words count as Word counts them. While a
  // long document is still being read for suggestions everything counts, and
  // the count is taken again when the reading is done.
  _text(from, to) {
    const raw = this.view.editor.text(from, to);
    const index = this._suggested;
    if (!index.update() && !this._recount) {
      this._recount = index.listen(() => {
        this._recount?.();
        this._recount = null;
        if (this.view) this._scheduleDoc();
      });
    }
    const struck = struckRanges(this.view.editor, index.entries, from, to);
    const refs = noteIndexFor(this.view.editor).readNow().refs();
    const skip = [...struck, ...refs.map(({ pos }) => [pos, pos + 1])].filter(([a, b]) => b > from && a < to).sort((x, y) => x[0] - y[0]);
    if (!skip.length) return raw;
    let out = '';
    let at = from;
    for (const [a, b] of skip) {
      if (b <= at) continue;
      out += raw.slice(at - from, Math.max(at, a) - from);
      at = b;
    }
    return out + raw.slice(at - from);
  }

  _unbind() {
    this._recount?.();
    this._recount = null;
    // As in suggest-ui.js: no reading of an editor the host may free.
    this._suggested?.dispose();
    for (const remove of this._restore) remove();
    this._restore = [];
    this._cancel();
    this.view = null;
  }

  _cancel() {
    clearTimeout(this._docTimer);
    clearTimeout(this._selTimer);
    this._docRun?.cancel();
    this._selRun?.cancel();
    this._docRun = this._selRun = null;
  }

  _scheduleDoc() {
    clearTimeout(this._docTimer);
    this._docRun?.cancel();
    this._docRun = null;
    this.el.classList.add('pending');
    const big = this.view.editor.len() > BIG_DOC_LEN;
    this._docTimer = setTimeout(() => this.updateDoc(), this.debounceMs ?? (big ? BIG_DOC_DEBOUNCE_MS : DOC_DEBOUNCE_MS));
    // A text change also moves the selection's counts.
    this._scheduleSel();
  }

  _scheduleSel() {
    clearTimeout(this._selTimer);
    this._selRun?.cancel();
    this._selRun = null;
    this._selTimer = setTimeout(() => this.updateSel(), this.debounceMs ?? 120);
  }

  // Counts the whole document now, in slices.
  updateDoc() {
    const view = this.view;
    if (!view) return;
    const { editor } = view;
    const raw = this._text(0, editor.len());
    this._docRun?.cancel();
    const run = runSliced(countGen(raw, new Pacer(8)), new Pacer(8), (counts) => {
      this._docRun = null;
      this.doc = counts;
      this.el.classList.remove('pending');
      this._render();
    });
    if (!run.finished) this._docRun = run;
  }

  updateSel() {
    const view = this.view;
    if (!view) return;
    const { anchor, head } = view.sel;
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    this._selRun?.cancel();
    this._selRun = null;
    if (from === to) {
      if (this.sel) {
        this.sel = null;
        this._render();
      }
      return;
    }
    const raw = this._text(from, to);
    const run = runSliced(countGen(raw, new Pacer(8)), new Pacer(8), (counts) => {
      this._selRun = null;
      this.sel = counts;
      this._render();
    });
    if (!run.finished) this._selRun = run;
  }

  _render() {
    this.el.textContent = formatCounts(this.doc, this.sel);
    if (this.doc) {
      this.el.title = t('wordcount.noSpaces', this.doc.charsNoSpace);
      this.el.dataset.words = String(this.doc.words);
      this.el.dataset.chars = String(this.doc.chars);
    }
    if (this.sel) {
      this.el.dataset.selWords = String(this.sel.words);
      this.el.dataset.selChars = String(this.sel.chars);
    } else {
      delete this.el.dataset.selWords;
      delete this.el.dataset.selChars;
    }
  }
}
