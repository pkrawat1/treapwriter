// Integration test: drives the real WASM build (wasm-pack --target nodejs)
// through the v1 block API (blocks/blockKind/setBlockKind).
//
// Build first:  wasm-pack build crates/wordgard-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/wordgard-wasm/tests-node/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WgEditor } = require('../pkg-node/wordgard_wasm.js');

const now = (() => { let t = 2_000_000; return () => (t += 16); })(); // deterministic clock

// Block kind constants (see wordgard-core::block) — not re-exported to JS,
// so mirrored here as plain numbers.
const PARAGRAPH = 0;
const H1 = 1;
const QUOTE = 7;

test('setBlockKind updates blockKind() and blocks() for the touched lines', () => {
  const e = new WgEditor();
  e.load('title\nbody\n', 1); // 3 lines: "title", "body", ""

  assert.equal(e.blockKind(0), PARAGRAPH, 'starts as paragraph');
  e.setBlockKind(0, 0, H1, 1, now());

  assert.equal(e.blockKind(0), H1, 'line 0 promoted to H1');
  assert.equal(e.blockKind(1), PARAGRAPH, 'line 1 untouched');

  const blocks = e.blocks(0, e.lineCount());
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].kind, H1);
  assert.equal(blocks[0].text, 'title\n');
  assert.equal(blocks[1].kind, PARAGRAPH);
  assert.equal(blocks[1].text, 'body\n');
});

test('splitting a heading keeps the head half; the split-off half becomes a paragraph (opening-token semantics)', () => {
  const e = new WgEditor();
  e.load('aaa\nbbb', 1); // 2 lines: "aaa", "bbb"
  e.setBlockKind(0, 0, H1, 1, now()); // line 0 = H1

  assert.equal(e.blockKind(0), H1);
  assert.equal(e.lineCount(), 2);

  // Split "aaa" -> "a\naa" by inserting a newline inside line 0. Block kind
  // rides each line's *opening* newline, so the head half keeps H1 and the
  // newly created break (a fresh paragraph newline) starts the split-off half.
  e.applyEdit(1, 1, '\n', 1, now());

  assert.equal(e.lineCount(), 3);
  assert.equal(e.blockKind(0), H1, 'head half keeps H1');
  assert.equal(e.blockKind(1), PARAGRAPH, 'split-off half is a fresh paragraph');
  assert.equal(e.blockKind(2), PARAGRAPH, 'untouched line unaffected');

  const blocks = e.blocks(0, e.lineCount());
  assert.equal(blocks[0].kind, H1);
  assert.equal(blocks[1].kind, PARAGRAPH);
  assert.equal(blocks[2].kind, PARAGRAPH);
});

test('blocks() spans are [len, author, marks] triples', () => {
  const e = new WgEditor();
  e.load('hello\nworld\n', 1);
  e.setBlockKind(0, e.len(), QUOTE, 1, now()); // whole doc -> quote
  e.applyEdit(0, 0, 'X', 2, now()); // second author's text at the front of line 0

  const [first] = e.blocks(0, 1);
  assert.equal(first.kind, QUOTE);
  assert.ok(Array.isArray(first.spans));
  assert.ok(first.spans.length >= 2, 'two authors on line 0 -> at least two spans');
  for (const span of first.spans) {
    assert.equal(span.length, 3, 'span is a [len, author, marks] triple');
    const [len, author, marks] = span;
    assert.equal(typeof len, 'number');
    assert.equal(typeof author, 'number');
    assert.equal(typeof marks, 'number');
  }
  // First span is author 2's freshly inserted "X".
  assert.equal(first.spans[0][1], 2);
});
