import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CompositionTracker } from '../src/composition.js';

// Real CompositionEvents aren't dispatchable in node/jsdom with OS-level IME
// semantics, so this tests the pure state machine view.js delegates to
// (compositionstart -> N suppressed `input` events -> compositionend commits
// once). See docs/superpowers/plans/2026-07-17-l7-manual-checklist.md for the
// manual real-IME verification this can't replace.

test('input() passes text through when not composing', () => {
  const t = new CompositionTracker();
  assert.equal(t.input('a'), 'a');
});

test('compositionstart suppresses every input event until compositionend', () => {
  const t = new CompositionTracker();
  t.start();
  // A Japanese IME fires several intermediate `input` events (romaji ->
  // candidate updates) while composing "こんにちは" — none should commit.
  assert.equal(t.input('k'), null);
  assert.equal(t.input('こ'), null);
  assert.equal(t.input('こんにちは'), null);
  assert.equal(t.active, true);
});

test('compositionend commits the final composed text exactly once', () => {
  const t = new CompositionTracker();
  t.start();
  t.input('こんにちは');
  const committed = t.end('こんにちは');
  assert.equal(committed, 'こんにちは');
  assert.equal(t.active, false);
});

test('compositionend with no data (cancelled composition) commits nothing', () => {
  const t = new CompositionTracker();
  t.start();
  t.input('x');
  assert.equal(t.end(''), null);
  assert.equal(t.end(undefined), null);
});

test('input events resume normally after composition ends', () => {
  const t = new CompositionTracker();
  t.start();
  t.end('a');
  assert.equal(t.input('b'), 'b');
});

test('empty input text (e.g. a pure deletion) yields null even outside composition', () => {
  const t = new CompositionTracker();
  assert.equal(t.input(''), null);
});
