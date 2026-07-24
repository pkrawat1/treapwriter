import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TextMeasurer, expandTabsForMeasure } from '../src/canvas/measure.js';

function countingMeasurer() {
  const calls = [];
  const fn = (text, font) => {
    calls.push([text, font]);
    return text.length * 10;
  };
  return { fn, calls };
}

test('width: measures via the raw fn and returns its result', () => {
  const { fn } = countingMeasurer();
  const m = new TextMeasurer(fn);
  assert.equal(m.width('hello', '13px monospace'), 50);
});

test('width: repeated (text, font) pairs hit the cache — raw fn called once', () => {
  const { fn, calls } = countingMeasurer();
  const m = new TextMeasurer(fn);
  m.width('hello', '13px monospace');
  m.width('hello', '13px monospace');
  m.width('hello', '13px monospace');
  assert.equal(calls.length, 1);
});

test('width: same text under a different font is a separate cache entry', () => {
  const { fn, calls } = countingMeasurer();
  const m = new TextMeasurer(fn);
  m.width('hello', '13px monospace');
  m.width('hello', '700 20px monospace');
  assert.equal(calls.length, 2);
});

test('flush clears the cache', () => {
  const { fn, calls } = countingMeasurer();
  const m = new TextMeasurer(fn);
  m.width('hello', '13px monospace');
  m.flush();
  m.width('hello', '13px monospace');
  assert.equal(calls.length, 2);
});

test('cache is capped: exceeding cap evicts, size never exceeds cap', () => {
  const { fn } = countingMeasurer();
  const m = new TextMeasurer(fn, 10);
  for (let i = 0; i < 25; i++) m.width(`word${i}`, 'f');
  assert.ok(m.size <= 10, `size ${m.size} exceeds cap`);
  // still functional after eviction
  assert.equal(m.width('again', 'f'), 50);
});

test('expandTabsForMeasure pads tabs to 4-column stops', () => {
  assert.equal(expandTabsForMeasure('a\tb'), 'a   b');
  assert.equal(expandTabsForMeasure('abcd\tb'), 'abcd    b');
  assert.equal(expandTabsForMeasure('no tabs'), 'no tabs');
});
