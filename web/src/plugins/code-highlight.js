// Code kind decoration plugin (spec's second plugin axis: paint decorations,
// not widgets) — highlights js-flavored tokens inside CODE blocks by
// exercising the existing decorate() seam (Task 4), not a new one.
//
// The canvas plugin below is per line, NO cross-line state: an unterminated `/* ...` runs to
// end of line (treated as a comment) and the next line is tokenized fresh —
// a `/* */` spanning multiple lines is NOT recognized as one comment run.
// Acceptable for a line-oriented canvas renderer where decorate() only ever
// sees one line at a time; a cross-line-aware tokenizer would need state
// threaded across calls, which the decorate() seam doesn't carry.
//
// Backtick strings are one opaque span in v1: no `${...}` interpolation
// parsing — the whole `...` (including any embedded expression syntax) is a
// single tpw-code-str token.
import { CODE } from '../canvas/layout.js';

const KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while',
  'class', 'new', 'import', 'export', 'from', 'async', 'await', 'try',
  'catch', 'throw', 'typeof', 'instanceof', 'null', 'undefined', 'true', 'false',
  'do', 'switch', 'case', 'default', 'break', 'continue', 'finally', 'in', 'of',
  'extends', 'super', 'this', 'static', 'void', 'delete', 'yield', 'debugger',
  'interface', 'enum', 'implements',
]);

// The DOM view's plugin (src/dom/code-highlight.js) passes a whole listing,
// lines joined by '\n', and a line can hold soft breaks. A line comment and
// a quoted string end with their line; block comments and backticks do not.
const LINE_END = /[\n\u2028]/g;

function lineEnd(text, from) {
  LINE_END.lastIndex = from;
  return LINE_END.exec(text)?.index ?? text.length;
}

// `undefined`-safe: these all gate on it explicitly because a bare
// `/regex/.test(undefined)` coerces to the string "undefined", which
// contains 'd'/'e'/'f' — false positives for isHexDigit right at line end.
function isIdentStart(ch) {
  return ch !== undefined && /[A-Za-z_$]/.test(ch);
}

function isIdentChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function isDigit(ch) {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function isHexDigit(ch) {
  return ch !== undefined && /[0-9a-fA-F]/.test(ch);
}

// Single-pass, js-flavored tokenizer for CODE-block text, O(text).
// Every branch advances past exactly what it consumed, so spans never
// overlap and never exceed text.length — including the string branch's
// backslash-escape skip, the one place a naive `+2` could overshoot at
// end-of-line (clamped below).
export function tokenizeCode(text) {
  const out = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const ch = text[i];
    const two = ch + (text[i + 1] ?? '');

    // Line comment: the rest of the line.
    if (two === '//') {
      const to = lineEnd(text, i);
      out.push({ from: i, to, cls: 'tpw-code-com' });
      i = to;
      continue;
    }

    // Block comment fragment: terminated normally, or runs to end of line
    // (documented per-line limitation — see file header).
    if (two === '/*') {
      const end = text.indexOf('*/', i + 2);
      const to = end === -1 ? n : end + 2;
      out.push({ from: i, to, cls: 'tpw-code-com' });
      i = to;
      continue;
    }

    // Strings: ' " ` with backslash-escape handling. Quote-matching only —
    // a backtick's contents (incl. ${...}) are never re-parsed (file header).
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const stop = quote === '`' ? n : lineEnd(text, i);
      let j = i + 1;
      while (j < stop) {
        if (text[j] === '\\') {
          j += 2; // skip escaped char sight-unseen, whatever it is
          continue;
        }
        if (text[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      const to = Math.min(j, stop); // dangling escape at EOL can push j past it
      out.push({ from: i, to, cls: 'tpw-code-str' });
      i = to;
      continue;
    }

    // Numbers: hex (0x...) or int/float (digits with an optional .digits).
    if (isDigit(ch)) {
      let j = i;
      if (ch === '0' && (text[i + 1] === 'x' || text[i + 1] === 'X')) {
        j = i + 2;
        while (isHexDigit(text[j])) j++;
      } else {
        while (isDigit(text[j])) j++;
        if (text[j] === '.' && isDigit(text[j + 1])) {
          j++;
          while (isDigit(text[j])) j++;
        }
      }
      out.push({ from: i, to: j, cls: 'tpw-code-num' });
      i = j;
      continue;
    }

    // Identifiers / keywords: maximal-munch the whole word first, then test
    // set membership — this IS the identifier-boundary check (both sides):
    // a keyword substring like "class" inside "classic" is never isolated
    // because the run only ever starts where the previous one left off and
    // only ever ends at the first non-identifier char.
    if (isIdentStart(ch)) {
      let j = i;
      while (isIdentChar(text[j])) j++;
      const word = text.slice(i, j);
      if (KEYWORDS.has(word)) out.push({ from: i, to: j, cls: 'tpw-code-kw' });
      i = j;
      continue;
    }

    i++;
  }
  return out;
}

// Plugin over the decorate() seam (Task 4): no claims, no DOM, no widgets.
export function codeHighlight() {
  return {
    name: 'code-highlight',
    // Kind check first, before any scanning — a non-CODE line (the common
    // case across a real document) must cost nothing beyond the check.
    decorate(_lineIndex, lineData) {
      if (lineData.kind !== CODE) return [];
      return tokenizeCode(lineData.text);
    },
    // Foreground colors only ({color}, no fill) — a CODE line's normal
    // background/selection painting shows through every token unchanged.
    register(view) {
      view.registerDecorationStyle('tpw-code-kw', { color: '#c678dd' });
      view.registerDecorationStyle('tpw-code-str', { color: '#98c379' });
      view.registerDecorationStyle('tpw-code-num', { color: '#d19a66' });
      view.registerDecorationStyle('tpw-code-com', { color: '#7f848e' });
    },
  };
}
