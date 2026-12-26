// Which parts of a text Word needs w:rtl on. Without it Word lays out the
// letters of a right-to-left script the right way, but takes the spaces, signs
// and numbers among them for left-to-right ones, so a full stop ends up on the
// wrong side and the words of a sentence can change places. On Latin letters
// the format leaves open what it does (ISO/IEC 29500-1, 17.3.2.30), so a run
// is cut where the direction changes.
import { hasRTLText } from '../bidi.js';

const ARABIC_COMMA = '\u060c';
// Where a line or a column ends the text on either side is on its own.
const EDGE = /[\t\n\u2028]/;

// `text` as [[piece, whether it reads right to left], ...]. What has no
// direction of its own goes with the letters around it where those agree and
// with the paragraph where they do not, and a number with what is before it,
// as a browser has it (rules W7, N1 and N2 of Unicode's bidirectional
// algorithm). `rtl` is the direction of the paragraph.
export function directedPieces(text, rtl) {
  if (!text) return [];
  if (!rtl && !hasRTLText(text)) return [[text, false]];
  const out = [];
  const add = (piece, dir) => {
    if (out.at(-1)?.[1] === dir) out.at(-1)[0] += piece;
    else if (piece) out.push([piece, dir]);
  };
  let before = rtl;
  let open = '';
  const settle = (dir) => {
    add(open, before === dir ? dir : rtl);
    open = '';
    before = dir;
  };
  for (const c of text) {
    if (EDGE.test(c)) {
      settle(rtl);
      add(c, rtl);
    } else if (/\p{M}/u.test(c)) {
      // A vowel sign goes with its letter.
      if (open) open += c;
      else add(c, before);
    } else if ((hasRTLText(c) && c !== ARABIC_COMMA) || /[\p{Nd}\p{L}]/u.test(c)) {
      settle(hasRTLText(c) || (/\p{Nd}/u.test(c) && before));
      add(c, before);
    } else open += c;
  }
  settle(rtl);
  return out;
}

// `inlines` cut into runs that read one way, those that read right to left with
// `rtl` set.
export function directedRuns(inlines, rtl) {
  const pieces = directedPieces(inlines.map((r) => r.text).join(''), rtl);
  if (!pieces.some(([, dir]) => dir)) return inlines;
  const out = [];
  let i = 0;
  let left = pieces[0][0].length;
  for (const run of inlines) {
    let { text } = run;
    while (text) {
      if (!left) left = pieces[++i][0].length;
      const n = Math.min(left, text.length);
      out.push({ ...run, text: text.slice(0, n), ...(pieces[i][1] && { rtl: true }) });
      text = text.slice(n);
      left -= n;
    }
  }
  return out;
}
