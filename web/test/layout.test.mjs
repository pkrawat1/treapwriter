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
