import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TextMeasurer } from '../src/canvas/measure.js';
import {
  DEFAULT_THEME,
  blockStyle,
  fontFor,
  layoutBlock,
  PARAGRAPH,
  H1,
  QUOTE,
  CODE,
  BULLET,
  ORDERED,
  TABLE,
  ROW,
  CELL,
} from '../src/canvas/layout.js';

// 10px per char, any font — deterministic monospace world.
const measurer = new TextMeasurer((text) => text.length * 10);
const T = DEFAULT_THEME;
const entry = (text, kind = PARAGRAPH, spans = []) => ({ kind, depth: 1, text, spans });

test('blockStyle: paragraph uses base size/lineHeight, no chrome', () => {
  const s = blockStyle(PARAGRAPH, T);
  assert.equal(s.size, T.size);
  assert.equal(s.lineHeight, T.lineHeight);
  assert.equal(s.indent, 0);
  assert.ok(!s.quoteBar && !s.codeBg && !s.cellBorder && !s.wrapper && !s.marker);
});

test('blockStyle: h1 is 20px/700 with a taller line', () => {
  const s = blockStyle(H1, T);
  assert.equal(s.size, 20);
  assert.equal(s.weight, 700);
  assert.ok(s.lineHeight > T.lineHeight, 'heading rows grow with their font');
});

test('blockStyle: quote is italic + dim with a bar; code has a background', () => {
  const q = blockStyle(QUOTE, T);
  assert.equal(q.italic, true);
  assert.equal(q.quoteBar, true);
  const c = blockStyle(CODE, T);
  assert.equal(c.codeBg, true);
});

test('blockStyle: lists indent by markerIndent; bullet carries the glyph', () => {
  const b = blockStyle(BULLET, T);
  assert.equal(b.indent, T.markerIndent);
  assert.equal(b.marker, '•');
  const o = blockStyle(ORDERED, T);
  assert.equal(o.indent, T.markerIndent);
  assert.equal(o.marker, 'ordered');
});

test('blockStyle: TABLE/ROW are wrappers; CELL has a border', () => {
  assert.equal(blockStyle(TABLE, T).wrapper, true);
  assert.equal(blockStyle(ROW, T).wrapper, true);
  assert.equal(blockStyle(CELL, T).cellBorder, true);
});

test('fontFor: folds bold/italic mark bits into the block font', () => {
  const s = blockStyle(PARAGRAPH, T);
  assert.equal(fontFor(s, 0, T), `${T.size}px ${T.family}`);
  assert.equal(fontFor(s, 1, T), `600 ${T.size}px ${T.family}`); // MARK_BOLD
  assert.equal(fontFor(s, 2, T), `italic ${T.size}px ${T.family}`); // MARK_ITALIC
  const h = blockStyle(H1, T);
  assert.equal(fontFor(h, 0, T), `700 20px ${T.family}`);
  assert.equal(fontFor(h, 1, T), `700 20px ${T.family}`); // bold can't outrank 700
});

test('layoutBlock: text fitting on one row yields one row', () => {
  const l = layoutBlock(entry('hello world'), 500, measurer, T);
  assert.equal(l.rows.length, 1);
  assert.deepEqual(l.rows[0], { from: 0, to: 11, width: 110 });
  assert.equal(l.height, T.lineHeight);
});

test('layoutBlock: wraps at word boundaries', () => {
  // 200px avail = 20 chars; "aaaa bbbb cccc dddd " repeats
  const l = layoutBlock(entry('aaaa bbbb cccc dddd eeee'), 200, measurer, T);
  assert.ok(l.rows.length >= 2);
  for (const r of l.rows) {
    assert.ok(r.width <= 200 + 10, `row wider than avail: ${r.width}`);
  }
  // rows tile the text exactly: no gaps, no overlaps
  assert.equal(l.rows[0].from, 0);
  for (let i = 1; i < l.rows.length; i++) assert.equal(l.rows[i].from, l.rows[i - 1].to);
  assert.equal(l.rows[l.rows.length - 1].to, 24);
  // word-boundary break: each non-final row ends just after a space
  for (let i = 0; i < l.rows.length - 1; i++) {
    assert.equal('aaaa bbbb cccc dddd eeee'[l.rows[i].to - 1], ' ', `row ${i} breaks mid-word`);
  }
  assert.equal(l.height, l.rows.length * T.lineHeight);
});

test('layoutBlock: an unbreakable long word falls back to character wrap', () => {
  const word = 'x'.repeat(50);
  const l = layoutBlock(entry(word), 200, measurer, T);
  assert.ok(l.rows.length >= 3, `expected char wrap, got ${l.rows.length} rows`);
  assert.equal(l.rows[l.rows.length - 1].to, 50);
});

test('layoutBlock: character wrap never splits a surrogate pair', () => {
  const emoji = '😀'.repeat(30); // 60 UTF-16 units
  const l = layoutBlock(entry(emoji), 205, measurer, T); // odd budget tempts a mid-pair split
  for (const r of l.rows.slice(0, -1)) {
    assert.equal(r.to % 2, 0, `row break at ${r.to} splits a surrogate pair`);
  }
});

test('layoutBlock: a single glyph wider than avail overflows, never splits the pair', () => {
  const wide = new TextMeasurer((text) => text.length * 15); // one pair = 30px > 20px floor
  const l = layoutBlock(entry('😀😀'), 20, wide, T);
  assert.equal(l.rows.length, 2, 'one whole pair per row');
  assert.deepEqual(l.rows.map((r) => [r.from, r.to]), [[0, 2], [2, 4]]);
});

test('layoutBlock: empty text still yields one (empty) row', () => {
  const l = layoutBlock(entry(''), 500, measurer, T);
  assert.deepEqual(l.rows, [{ from: 0, to: 0, width: 0 }]);
  assert.equal(l.height, T.lineHeight);
});

test('layoutBlock: list indent narrows the wrap budget', () => {
  const text = 'aaaa bbbb cccc';
  const plain = layoutBlock(entry(text), 150, measurer, T);
  const listed = layoutBlock(entry(text, BULLET), 150, measurer, T);
  assert.ok(listed.rows.length >= plain.rows.length, 'indent must not widen rows');
  const wide = layoutBlock(entry(text, BULLET), 150 + T.markerIndent, measurer, T);
  assert.equal(wide.rows.length, plain.rows.length);
});

test('layoutBlock: TABLE/ROW wrappers get one empty row at base height', () => {
  for (const kind of [TABLE, ROW]) {
    const l = layoutBlock(entry('', kind), 500, measurer, T);
    assert.deepEqual(l.rows, [{ from: 0, to: 0, width: 0 }]);
    assert.equal(l.height, T.lineHeight);
  }
});

test('layoutBlock: heading rows use the heading lineHeight', () => {
  const l = layoutBlock(entry('aaaa bbbb cccc dddd eeee', H1), 200, measurer, T);
  const s = blockStyle(H1, T);
  assert.equal(l.height, l.rows.length * s.lineHeight);
});

import { styledSegments, isCellDuplicate, orderedStart, decoTextColor } from '../src/canvas/layout.js';

// --- styledSegments -----------------------------------------------------------

test('styledSegments: no spans, no decos -> one plain segment', () => {
  const segs = styledSegments(entry('hello'), []);
  assert.deepEqual(segs, [{ from: 0, to: 5, author: undefined, marks: 0, decoCls: [] }]);
});

test('styledSegments: authorship spans split into runs', () => {
  const e = entry('aabbb');
  e.spans = [
    [2, 7, 0],
    [3, 9, 1],
  ];
  const segs = styledSegments(e, []);
  assert.equal(segs.length, 2);
  assert.deepEqual(segs[0], { from: 0, to: 2, author: 7, marks: 0, decoCls: [] });
  assert.deepEqual(segs[1], { from: 2, to: 5, author: 9, marks: 1, decoCls: [] });
});

test('styledSegments: decorations cut across span boundaries additively', () => {
  const e = entry('abcdef');
  e.spans = [[6, 1, 0]];
  const segs = styledSegments(e, [{ from: 2, to: 4, cls: 'tpw-search-match' }]);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs[1], { from: 2, to: 4, author: 1, marks: 0, decoCls: ['tpw-search-match'] });
  assert.deepEqual(segs[2].decoCls, []);
});

test('styledSegments: out-of-range decorations are clamped', () => {
  const segs = styledSegments(entry('abc'), [{ from: -5, to: 99, cls: 'x' }]);
  assert.equal(segs.length, 1);
  assert.deepEqual(segs[0].decoCls, ['x']);
});

test('styledSegments: empty text -> no segments', () => {
  assert.deepEqual(styledSegments(entry(''), []), []);
});

test('styledSegments: a deco range produces a segment carrying its class over exactly that range', () => {
  const segs = styledSegments(entry('abcdefgh'), [{ from: 3, to: 6, cls: 'tpw-code-str' }]);
  const withCls = segs.filter((s) => s.decoCls.includes('tpw-code-str'));
  assert.equal(withCls.length, 1, 'exactly one segment carries the class');
  assert.equal(withCls[0].from, 3);
  assert.equal(withCls[0].to, 6);
  for (const s of segs) {
    if (s !== withCls[0]) assert.ok(!s.decoCls.includes('tpw-code-str'), 'class must not leak past its range');
  }
});

// --- decoTextColor --------------------------------------------------------------
// Task 11 (code-highlight) registers {color}-only classes; search-highlight's
// fill-only (string-normalized) class must keep resolving to no text color.

test('decoTextColor: no decoration classes -> null', () => {
  assert.equal(decoTextColor([], {}), null);
});

test('decoTextColor: a fill-only (string-registered) class has no text color', () => {
  // Mirrors the shape registerDecorationStyle normalizes a bare string into.
  const styles = { 'tpw-search-match': { fill: 'rgba(255, 214, 51, 0.38)' } };
  assert.equal(decoTextColor(['tpw-search-match'], styles), null);
});

test('decoTextColor: a class with a color returns it', () => {
  const styles = { 'tpw-code-kw': { color: '#c586c0' } };
  assert.equal(decoTextColor(['tpw-code-kw'], styles), '#c586c0');
});

test('decoTextColor: two color classes -> the last one (in decoCls order) wins', () => {
  const styles = {
    'tpw-code-kw': { color: '#c586c0' },
    'tpw-code-str': { color: '#ce9178' },
  };
  assert.equal(decoTextColor(['tpw-code-kw', 'tpw-code-str'], styles), '#ce9178');
  assert.equal(decoTextColor(['tpw-code-str', 'tpw-code-kw'], styles), '#c586c0');
});

test('decoTextColor: a fill-only class mixed with a color class -> the color wins', () => {
  const styles = {
    'tpw-search-match': { fill: 'rgba(255, 214, 51, 0.38)' },
    'tpw-code-kw': { color: '#c586c0' },
  };
  assert.equal(decoTextColor(['tpw-search-match', 'tpw-code-kw'], styles), '#c586c0');
});

test('decoTextColor: a trailing fill-only class does not clear an earlier color', () => {
  // Pins that resolution never unconditionally reassigns per iteration —
  // only classes carrying a `color` update the running result, so a
  // fill-only class (e.g. search-match) coming AFTER a color class in
  // decoCls order must not null it back out.
  const styles = {
    'tpw-code-kw': { color: '#c586c0' },
    'tpw-search-match': { fill: 'rgba(255, 214, 51, 0.38)' },
  };
  assert.equal(decoTextColor(['tpw-code-kw', 'tpw-search-match'], styles), '#c586c0');
});

// --- isCellDuplicate ------------------------------------------------------------

test('isCellDuplicate: PARAGRAPH one deeper right after a CELL is the duplicate', () => {
  const cell = { kind: CELL, depth: 3, text: 'x', spans: [] };
  const dup = { kind: PARAGRAPH, depth: 4, text: 'x', spans: [] };
  assert.equal(isCellDuplicate(cell, dup), true);
});

test('isCellDuplicate: depth is relative — a nested table one level deeper still matches', () => {
  const cell = { kind: CELL, depth: 5, text: 'x', spans: [] };
  const dup = { kind: PARAGRAPH, depth: 6, text: 'x', spans: [] };
  assert.equal(isCellDuplicate(cell, dup), true);
});

test('isCellDuplicate: non-duplicates do not match', () => {
  const cell = { kind: CELL, depth: 3, text: 'x', spans: [] };
  assert.equal(isCellDuplicate(cell, { kind: PARAGRAPH, depth: 3, text: '', spans: [] }), false);
  assert.equal(isCellDuplicate(cell, { kind: BULLET, depth: 4, text: '', spans: [] }), false);
  assert.equal(isCellDuplicate({ kind: PARAGRAPH, depth: 3 }, { kind: PARAGRAPH, depth: 4 }), false);
  assert.equal(isCellDuplicate(null, { kind: PARAGRAPH, depth: 4 }), false);
});

// --- orderedStart ----------------------------------------------------------------

function stubEditor(kinds) {
  return {
    blocks(first, last) {
      return kinds.slice(first, last).map((kind) => ({ kind, depth: 1, text: '', spans: [] }));
    },
  };
}

test('orderedStart: first item of a run is 1', () => {
  const ed = stubEditor([PARAGRAPH, ORDERED, ORDERED, ORDERED]);
  assert.equal(orderedStart(ed, 1), 1);
});

test('orderedStart: counts the consecutive ORDERED run before the entry', () => {
  const ed = stubEditor([PARAGRAPH, ORDERED, ORDERED, ORDERED, PARAGRAPH, ORDERED]);
  assert.equal(orderedStart(ed, 2), 2);
  assert.equal(orderedStart(ed, 3), 3);
  assert.equal(orderedStart(ed, 5), 1, 'a paragraph breaks the run');
});

test('orderedStart: run starting at document top', () => {
  const ed = stubEditor([ORDERED, ORDERED]);
  assert.equal(orderedStart(ed, 0), 1);
  assert.equal(orderedStart(ed, 1), 2);
});

test('orderedStart: lookback is capped', () => {
  const kinds = new Array(2000).fill(ORDERED);
  const ed = stubEditor(kinds);
  assert.equal(orderedStart(ed, 1999, 100), 101, 'cap bounds the scan, numbering restarts');
});
