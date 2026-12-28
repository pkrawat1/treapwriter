// Pure per-block layout for the canvas renderer: kind -> style, text ->
// wrapped rows. DOM-free (injected measurer) so it's node-testable; view.js
// binds it to the real canvas measurer and CSS-derived theme. Laying out ONE
// block at a time (never the document) is the spec's core answer to
// canvas-editor's O(document)-per-keystroke relayout.
import { expandTabsForMeasure } from './measure.js';
import { snapOffSurrogate } from '../utf16.js';

// Block kinds (u8) — frozen contract, mirrors crates/treapwriter-core/src/block.rs.
// Duplicated (not imported) so the canvas modules stay backend-agnostic, same
// convention as view.js's own copies.
export const PARAGRAPH = 0;
export const H1 = 1;
export const H2 = 2;
export const H3 = 3;
export const H4 = 4;
export const H5 = 5;
export const H6 = 6;
export const QUOTE = 7;
export const CODE = 8;
export const BULLET = 9;
export const ORDERED = 10;
export const TABLE = 11;
export const ROW = 12;
export const CELL = 13;

// Marks(u8) bitflags — frozen contract, spec §10.5.
export const MARK_BOLD = 1;
export const MARK_ITALIC = 2;
export const MARK_UNDERLINE = 4;
export const MARK_CODE = 8;

// Colors are placeholders overridden from CSS custom properties at runtime
// (view.js _syncTheme); tests only rely on the metric fields.
export const DEFAULT_THEME = {
  family: 'monospace',
  size: 13,
  lineHeight: 22,
  textPad: 10,
  markerIndent: 18,
  textColor: '#e6e6e6',
  dimColor: '#9aa4b2',
  accent: '#5b9dd9',
  accentDim: 'rgba(91, 157, 217, 0.45)',
  selection: 'rgba(91, 157, 217, 0.28)',
  codeChip: 'rgba(120, 130, 150, 0.22)',
  codeBg: 'rgba(120, 130, 150, 0.14)',
};

// Same sizes/weights the DOM renderer's .tpw-blk-h1..h6 CSS used, but rows now
// grow with their font instead of being capped at 22px (the DOM renderer's
// fixed-slot limitation the HeightMap removes).
const HEADING_SIZES = [20, 18, 17, 16, 15, 14];
const HEADING_WEIGHTS = [700, 700, 700, 600, 600, 600];

export function blockStyle(kind, theme) {
  const s = {
    size: theme.size,
    weight: 0,
    italic: false,
    color: theme.textColor,
    indent: 0,
    lineHeight: theme.lineHeight,
    quoteBar: false,
    codeBg: false,
    cellBorder: false,
    wrapper: false,
    marker: null,
  };
  if (kind >= H1 && kind <= H6) {
    s.size = HEADING_SIZES[kind - H1];
    s.weight = HEADING_WEIGHTS[kind - H1];
    s.lineHeight = Math.max(theme.lineHeight, Math.round(s.size * 1.4));
    if (kind === H6) s.color = theme.dimColor;
  } else if (kind === QUOTE) {
    s.italic = true;
    s.color = theme.dimColor;
    s.quoteBar = true;
  } else if (kind === CODE) {
    s.codeBg = true;
  } else if (kind === BULLET) {
    s.indent = theme.markerIndent;
    s.marker = '•';
  } else if (kind === ORDERED) {
    s.indent = theme.markerIndent;
    s.marker = 'ordered';
  } else if (kind === TABLE || kind === ROW) {
    s.wrapper = true;
  } else if (kind === CELL) {
    s.cellBorder = true;
  }
  return s;
}

// Canvas font string for one styled segment. Bold mark = weight 600 (same as
// the DOM's .tpw-b) but never downgrades an already-heavier block weight.
export function fontFor(style, marks, theme) {
  let f = '';
  if (style.italic || marks & MARK_ITALIC) f += 'italic ';
  const weight = Math.max(style.weight, marks & MARK_BOLD ? 600 : 0);
  if (weight) f += `${weight} `;
  return `${f}${style.size}px ${theme.family}`;
}

// Longest prefix of text[from..] fitting `avail` px, preferring to break just
// after the last space; falls back to a character break (surrogate-snapped)
// for unbreakable runs. Bisection over measured slice widths: O(log n)
// measurements per row, each amortized by the TextMeasurer cache.
function breakRow(text, from, avail, font, measurer) {
  const measure = (to) => measurer.width(expandTabsForMeasure(text.slice(from, to)), font);
  if (measure(text.length) <= avail) return text.length;
  let lo = from + 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measure(mid) <= avail) lo = mid;
    else hi = mid - 1;
  }
  const sp = text.lastIndexOf(' ', lo - 1);
  if (sp >= from) return sp + 1; // break after the space; it absorbs any slack
  const snapped = snapOffSurrogate(text, lo);
  if (snapped > from) return snapped;
  // A single glyph wider than avail: overflow the row by one whole code
  // point rather than split a surrogate pair for the sake of the width.
  return from + (text.codePointAt(from) > 0xffff ? 2 : 1);
}

export function layoutBlock(entry, wrapWidth, measurer, theme = DEFAULT_THEME) {
  const style = blockStyle(entry.kind, theme);
  if (style.wrapper || entry.text.length === 0) {
    return { style, rows: [{ from: 0, to: 0, width: 0 }], height: style.lineHeight };
  }
  const font = fontFor(style, 0, theme);
  const avail = Math.max(20, wrapWidth - style.indent);
  const rows = [];
  let from = 0;
  while (from < entry.text.length) {
    const to = breakRow(entry.text, from, avail, font, measurer);
    rows.push({
      from,
      to,
      width: measurer.width(expandTabsForMeasure(entry.text.slice(from, to)), font),
    });
    from = to;
  }
  return { style, rows, height: rows.length * style.lineHeight };
}

function clampCol(n, len) {
  return Math.max(0, Math.min(len, n));
}

// Merges authorship spans (triples [len, author, marks]) with plugin
// decorations into flat styled segments — the canvas twin of the DOM
// renderer's _renderLineContent merge, minus the DOM. Decorations are always
// additive (extra classes), never replacing authorship (spec §10.5).
export function styledSegments(entry, decos) {
  const len = entry.text.length;
  if (len === 0) return [];
  const runs = [];
  if (entry.spans.length) {
    let pos = 0;
    for (const [n, author, marks] of entry.spans) {
      runs.push({ from: pos, to: pos + n, author, marks: marks | 0 });
      pos += n;
    }
  } else {
    runs.push({ from: 0, to: len, author: undefined, marks: 0 });
  }

  const cuts = new Set([0, len]);
  for (const r of runs) {
    cuts.add(r.from);
    cuts.add(r.to);
  }
  for (const d of decos) {
    cuts.add(clampCol(d.from, len));
    cuts.add(clampCol(d.to, len));
  }
  const points = [...cuts].sort((a, b) => a - b);

  const segs = [];
  let runIdx = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const from = points[i];
    const to = points[i + 1];
    if (to <= from) continue;
    while (runIdx < runs.length - 1 && runs[runIdx].to <= from) runIdx++;
    const run = runs[runIdx];
    const decoCls = [];
    for (const d of decos) if (d.from < to && d.to > from) decoCls.push(d.cls);
    segs.push({ from, to, author: run.author, marks: run.marks, decoCls });
  }
  return segs;
}

// Foreground color for a styled segment's decoration classes. `styles` is the
// view's decoration registry — normalized {fill?, color?} entries (see
// registerDecorationStyle) keyed by class. Walks decoCls in order (the order
// decorations were collected, i.e. plugin order) so a later plugin's color
// wins over an earlier one's on an overlapping segment; fill-only entries
// (search-highlight, and any string-registered style) are skipped since they
// paint a background, not a glyph color.
export function decoTextColor(decoCls, styles) {
  let color = null;
  for (const cls of decoCls) {
    const s = styles[cls];
    if (s && s.color) color = s.color;
  }
  return color;
}

// A CELL's own child paragraph is reported as a separate entry one depth
// deeper immediately after it; painting both would double-render the cell
// text. Structural (relative-depth) detection, NOT an absolute depth check —
// a table nested inside an open block reports every depth one deeper.
export function isCellDuplicate(prevEntry, entry) {
  return (
    !!prevEntry &&
    prevEntry.kind === CELL &&
    entry.kind === PARAGRAPH &&
    entry.depth === prevEntry.depth + 1
  );
}

// 1-based list number for the ORDERED entry at entryIdx: 1 + the length of
// the consecutive ORDERED run immediately before it. Backward chunked scan,
// capped: a run longer than `cap` visibly restarts at 1 rather than paying an
// unbounded scan — the painter numbers forward within the viewport from this
// seed, so the cap is paid once per paint, not per entry.
export function orderedStart(editor, entryIdx, cap = 1024) {
  let n = 1;
  let i = entryIdx;
  const CHUNK_BACK = 64;
  while (i > 0 && entryIdx - i < cap) {
    const lo = Math.max(0, Math.max(i - CHUNK_BACK, entryIdx - cap));
    const data = editor.blocks(lo, i);
    for (let j = data.length - 1; j >= 0; j--) {
      if (data[j].kind !== ORDERED) return n;
      n++;
      if (entryIdx - (lo + j) >= cap) return n;
    }
    i = lo;
  }
  return n;
}
