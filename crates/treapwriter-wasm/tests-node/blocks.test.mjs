// Integration test: drives the real WASM build (wasm-pack --target nodejs)
// through the v1 block API (blocks/blockKind/setBlockKind/blockCount).
//
// Build first:  wasm-pack build crates/treapwriter-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/treapwriter-wasm/tests-node/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { matchBlockRule, blockInputRules } from '../../../web/src/plugins/block-input-rules.js';

const require = createRequire(import.meta.url);
const { TpwEditor } = require('../pkg-node/treapwriter_wasm.js');

const now = (() => { let t = 2_000_000; return () => (t += 16); })(); // deterministic clock

// Block kind constants (see treapwriter-core::block) — not re-exported to JS,
// so mirrored here as plain numbers.
const PARAGRAPH = 0;
const H1 = 1;
const QUOTE = 7;

test('setBlockKind updates blockKind() and blocks() for the touched blocks', () => {
  const e = new TpwEditor();
  e.load('title\nbody\n', 1); // 3 blocks: "title", "body", ""

  assert.equal(e.blockKind(0), PARAGRAPH, 'starts as paragraph');
  e.setBlockKind(0, 0, H1, 1, now());

  assert.equal(e.blockKind(0), H1, 'block 0 promoted to H1');
  assert.equal(e.blockKind(1), PARAGRAPH, 'block 1 untouched');

  const blocks = e.blocks(0, e.blockCount());
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].kind, H1);
  assert.equal(blocks[0].text, 'title', 'block text is sentinel/newline-stripped');
  assert.equal(blocks[1].kind, PARAGRAPH);
  assert.equal(blocks[1].text, 'body');
});

test('splitting a heading keeps the head half; the split-off half becomes a paragraph (opening-token semantics)', () => {
  const e = new TpwEditor();
  e.load('aaa\nbbb', 1); // 2 blocks: "aaa", "bbb"
  e.setBlockKind(0, 0, H1, 1, now()); // block 0 = H1

  assert.equal(e.blockKind(0), H1);
  assert.equal(e.blockCount(), 2);

  // Split "aaa" -> "a\naa" by inserting a newline inside block 0's content.
  // Block kind rides each block's *opening* sentinel, so the head half keeps
  // H1 and the newly created break starts the split-off half as a paragraph.
  e.applyEdit(2, 2, '\n', 1, now()); // pos 2 = inside "aaa" content (after open sentinel + 1 char)

  assert.equal(e.blockCount(), 3);
  assert.equal(e.blockKind(0), H1, 'head half keeps H1');
  assert.equal(e.blockKind(1), PARAGRAPH, 'split-off half is a fresh paragraph');
  assert.equal(e.blockKind(2), PARAGRAPH, 'untouched block unaffected');

  const blocks = e.blocks(0, e.blockCount());
  assert.equal(blocks[0].kind, H1);
  assert.equal(blocks[1].kind, PARAGRAPH);
  assert.equal(blocks[2].kind, PARAGRAPH);
});

test('blocks() spans are [len, author, marks] triples', () => {
  const e = new TpwEditor();
  e.load('hello\nworld\n', 1);
  e.setBlockKind(0, e.len(), QUOTE, 1, now()); // whole doc -> quote
  e.applyEdit(1, 1, 'X', 2, now()); // second author's text just inside block 0's open sentinel

  const [first] = e.blocks(0, 1);
  assert.equal(first.kind, QUOTE);
  assert.ok(Array.isArray(first.spans));
  assert.ok(first.spans.length >= 2, 'two authors on block 0 -> at least two spans');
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

test('blockAt maps a content position to its containing block index', () => {
  const e = new TpwEditor();
  e.load('aaa\nbbb\nccc', 1);
  assert.equal(e.blockCount(), 3);

  // Positions are raw (sentinels included): block 0 opens at 0, "aaa" spans
  // 1..4, block 0 closes at 4, block 1 opens at 5, etc. Rather than hardcode
  // sentinel-aware offsets, just check the boundary behavior via blocks().
  const mid0 = e.blockAt(2);
  const lastBlock = e.blockAt(e.len());
  assert.equal(mid0, 0, 'position inside first block resolves to block 0');
  assert.equal(lastBlock, 2, 'position at end of doc resolves to the last block');
});

test('one undo reverts a setBlockKind that spans several blocks', () => {
  const e = new TpwEditor();
  e.load('a\nb\nc', 1);
  e.setBlockKind(0, e.len(), QUOTE, 1, now());
  assert.deepEqual([0, 1, 2].map((i) => e.blockKind(i)), [QUOTE, QUOTE, QUOTE]);

  assert.notEqual(e.undo(), -1);
  assert.deepEqual([0, 1, 2].map((i) => e.blockKind(i)), [PARAGRAPH, PARAGRAPH, PARAGRAPH]);
  assert.equal(e.undo(), -1);
});

// The mock does not record kinds for undo, so web/test only pins the call
// order of this rule; this is the real-core check that one press reverts it.
test('the "# " input rule is one undo press: prefix back, kind back', () => {
  const e = new TpwEditor();
  e.load('# hello', 1);
  const before = e.docHash();
  const contentStart = 1; // just past block 0's open token
  const hit = matchBlockRule('# ', contentStart);
  const rule = blockInputRules.inputRules.find((r) => r.regex === hit.rule.regex);
  rule.apply({ editor: e, authorId: () => 1, refresh() {} }, hit.match, hit.from, hit.to);
  assert.equal(e.textContent(0, e.len()), 'hello');
  assert.equal(e.blockKind(0), H1);

  assert.notEqual(e.undo(), -1);
  assert.equal(e.textContent(0, e.len()), '# hello');
  assert.equal(e.blockKind(0), PARAGRAPH);
  assert.equal(e.docHash(), before);
});
