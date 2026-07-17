import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRTLText, xFromColumn, columnFromX } from '../src/bidi.js';

// Monospace fake measurer: 10px/char — keeps the math deterministic without a
// canvas, matching the shape of view.js's real `_measureWidth`.
const measure = (t) => t.length * 10;

test('isRTLText: plain ASCII is LTR', () => {
  assert.equal(isRTLText('hello world'), false);
});

test('isRTLText: Hebrew string is RTL (first-strong-char rule)', () => {
  assert.equal(isRTLText('שלום world'), true);
});

test('isRTLText: Arabic string is RTL', () => {
  assert.equal(isRTLText('مرحبا'), true);
});

test('isRTLText: leading digits/punctuation defer to the first letter', () => {
  assert.equal(isRTLText('123 שלום'), true);
  assert.equal(isRTLText('123 hello'), false);
});

test('xFromColumn/columnFromX round-trip for LTR text', () => {
  const text = 'hello world';
  for (let col = 0; col <= text.length; col++) {
    const x = xFromColumn(text, col, measure, false);
    assert.equal(x, col * 10);
    assert.equal(columnFromX(text, x, measure, false), col);
  }
});

test('xFromColumn mirrors for RTL text: column 0 is the right edge', () => {
  const text = 'שלום';
  const total = measure(text);
  assert.equal(xFromColumn(text, 0, measure, true), total);
  assert.equal(xFromColumn(text, text.length, measure, true), 0);
});

test('columnFromX hit-test round-trips for an RTL string', () => {
  const text = 'שלום world';
  for (let col = 0; col <= text.length; col++) {
    const x = xFromColumn(text, col, measure, true);
    assert.equal(columnFromX(text, x, measure, true), col, `col ${col} round-trip`);
  }
});

test('columnFromX: RTL click near the visual left edge lands at the end of the string', () => {
  const text = 'שלום';
  // Visual left edge (x=0) is where the *last* character sits, per xFromColumn's mirroring.
  assert.equal(columnFromX(text, 0, measure, true), text.length);
});

test('columnFromX: RTL click near the visual right edge lands at the start of the string', () => {
  const text = 'שלום';
  const total = measure(text);
  assert.equal(columnFromX(text, total, measure, true), 0);
});

test('columnFromX clamps out-of-range x', () => {
  assert.equal(columnFromX('abc', -5, measure, false), 0);
  assert.equal(columnFromX('abc', 999, measure, false), 3);
  // RTL: x < 0 is past the mirrored right edge, i.e. target width > total -> clamps to the full string.
  assert.equal(columnFromX('abc', -5, measure, true), 3);
});
