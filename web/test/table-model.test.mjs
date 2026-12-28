// node --test suite for web/src/plugins/table-model.js — pure table-shape
// parser + surrogate-safe minimal text diff, consumed by the table widget
// (Task 7) and structural ops (Task 6). Case 1's expected span/grid/entryIdx
// values are ground truth dumped from the real mock-editor.js, not copied
// from this implementation's own output (see task-5-report.md's Derivation
// section).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor } from '../src/mock-editor.js';
import { TABLE, ROW, CELL, PARAGRAPH } from '../src/canvas/layout.js';
import { isLowSurrogate } from '../src/utf16.js';
import { tableModel, textDelta } from '../src/plugins/table-model.js';

// doc "x\n" + 2x2 table (cells filled row-major a,b,c,d) + "\ny". Entry dump
// (kind/depth/text), derived by running the real mock:
//   0 PARAGRAPH/0 "x"
//   1 TABLE/0 ""                 <- table start, i=1
//   2 ROW/1 ""
//   3 CELL/2 "a"                 <- (row0,col0)
//   4 PARAGRAPH-dup/3 "a"
//   5 CELL/2 "b"                 <- (row0,col1)
//   6 PARAGRAPH-dup/3 "b"
//   7 ROW/1 ""
//   8 CELL/2 "c"                 <- (row1,col0)
//   9 PARAGRAPH-dup/3 "c"
//   10 CELL/2 "d"                <- (row1,col1)
//   11 PARAGRAPH-dup/3 "d"
//   12 PARAGRAPH/0 "y"           <- depth 0 <= TABLE's depth 0: table ends here
// blockCount 13; table subtree is the 11 entries [1,12) -- matches Task 1's
// independently-derived span of 11 for the same 2x2 shape (task-1-report.md).
function buildFilledTableDoc() {
  const ed = new TpwEditor();
  ed.load('x\n', 1);
  ed.insertTable(ed.len(), 2, 2, 1, 0);
  ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
  // Fill row-major (a,b,c,d); re-read ed.lineStarts[N] fresh right before
  // each edit -- spliceLineStarts mutates the array in place, so ascending
  // order keeps every subsequent index valid (same convention as
  // claims.test.mjs's buildTableDoc / its case 8 single-cell fill).
  ed.applyEdit(ed.lineStarts[1], ed.lineStarts[1], 'a', 1, 0);
  ed.applyEdit(ed.lineStarts[2], ed.lineStarts[2], 'b', 1, 0);
  ed.applyEdit(ed.lineStarts[3], ed.lineStarts[3], 'c', 1, 0);
  ed.applyEdit(ed.lineStarts[4], ed.lineStarts[4], 'd', 1, 0);
  return ed;
}

describe('table-model: tableModel', () => {
  test('1. 2x2 table subtree: rows 2, cols 2, span 11, grid [[a,b],[c,d]], entryIdx points at CELL entries (not dups)', () => {
    const ed = buildFilledTableDoc();
    assert.equal(ed.blockCount(), 13, 'sanity: "x" + 11-entry table subtree + "y"');
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(entries[1].kind, TABLE, 'sanity: entry 1 is the TABLE start');

    const model = tableModel(entries, 1);
    assert.ok(model, 'tableModel must not return null for a real TABLE start');
    assert.deepEqual(model, {
      rows: 2,
      cols: 2,
      span: 11,
      grid: [
        [{ entryIdx: 3, text: 'a' }, { entryIdx: 5, text: 'b' }],
        [{ entryIdx: 8, text: 'c' }, { entryIdx: 10, text: 'd' }],
      ],
      // The walk stopped on the trailing "y" paragraph (a real depth-0
      // boundary), not by running out of entries -- so the span is exact.
      incomplete: false,
    });
  });

  test('2. non-TABLE start returns null', () => {
    const ed = buildFilledTableDoc();
    const entries = ed.blocks(0, ed.blockCount());
    assert.notEqual(entries[0].kind, TABLE, 'sanity: entry 0 is the leading paragraph, not TABLE');
    assert.equal(tableModel(entries, 0), null);
  });

  test('3. [supplementary] an out-of-range index returns null rather than throwing', () => {
    const ed = buildFilledTableDoc();
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(tableModel(entries, entries.length), null);
    assert.equal(tableModel(entries, entries.length + 5), null);
  });

  test('4. [supplementary] ragged rows: a short row pads with null up to the max row length', () => {
    // Hand-built synthetic entries: insertTable() only ever produces uniform
    // rows*cols grids, so ragged input can only arise from a capped/
    // truncated fetch window -- construct that shape directly rather than
    // contorting the mock into producing it.
    const entries = [
      { kind: TABLE, text: '', spans: [], depth: 0 },
      { kind: ROW, text: '', spans: [], depth: 1 },
      { kind: CELL, text: 'a', spans: [], depth: 2 },
      { kind: PARAGRAPH, text: 'a', spans: [], depth: 3 },
      { kind: CELL, text: 'b', spans: [], depth: 2 },
      { kind: PARAGRAPH, text: 'b', spans: [], depth: 3 },
      { kind: ROW, text: '', spans: [], depth: 1 },
      { kind: CELL, text: 'c', spans: [], depth: 2 },
      { kind: PARAGRAPH, text: 'c', spans: [], depth: 3 },
    ];
    const model = tableModel(entries, 0);
    assert.deepEqual(model, {
      rows: 2,
      cols: 2,
      span: 9,
      grid: [
        [{ entryIdx: 2, text: 'a' }, { entryIdx: 4, text: 'b' }],
        [{ entryIdx: 7, text: 'c' }, null],
      ],
      incomplete: true, // these entries end at the array edge, not at a boundary
    });
  });

  test('5. [supplementary] truncated final row: entries end mid-cell, models what is there without crashing', () => {
    const entries = [
      { kind: TABLE, text: '', spans: [], depth: 0 },
      { kind: ROW, text: '', spans: [], depth: 1 },
      { kind: CELL, text: 'z', spans: [], depth: 2 },
      // entries end here -- the duplicate PARAGRAPH never arrived (resolver
      // capped the fetch mid-cell).
    ];
    const model = tableModel(entries, 0);
    assert.deepEqual(model, {
      rows: 1,
      cols: 1,
      span: 3, // TABLE + ROW + CELL only; no duplicate to count
      grid: [[{ entryIdx: 2, text: 'z' }]],
      // The whole point of the flag: span 3 here is a LOWER BOUND, and
      // claims.js must not mistake it for a complete table (see its
      // forward-extension loop -- 0 + 3 === entries.length "fits", so the fit
      // test alone would accept a claim covering only this prefix).
      incomplete: true,
    });
  });
});

describe('table-model: textDelta', () => {
  test('3. minimal prefix/suffix diff: insert, delete, replace-in-middle, equal strings, pure insert into empty', () => {
    assert.deepEqual(textDelta('abc', 'abXc'), { from: 2, to: 2, insert: 'X' });
    assert.deepEqual(textDelta('abXc', 'abc'), { from: 2, to: 3, insert: '' });
    assert.deepEqual(textDelta('aXb', 'aYb'), { from: 1, to: 2, insert: 'Y' });
    assert.equal(textDelta('abc', 'abc'), null);
    assert.deepEqual(textDelta('', 'x'), { from: 0, to: 0, insert: 'x' });
  });

  test('4. surrogate safety: astral-character replacement snaps to whole-codepoint boundaries (1 and 3, never 2)', () => {
    // 'a\u{1D54F}b' -> 'a\u{1D550}b', i.e. a\u{1D54F}b -> a\u{1D550}b: both
    // astral chars share the same high surrogate (0xD835) and differ only in
    // the low surrogate (0xDD4F vs 0xDD50), so the naive common-prefix scan
    // would stop mid-pair at index 2 -- exactly the split this guards.
    const oldText = 'a\u{1D54F}b';
    const newText = 'a\u{1D550}b';
    const delta = textDelta(oldText, newText);
    assert.deepEqual(delta, { from: 1, to: 3, insert: '\u{1D550}' });
    assert.equal(oldText.slice(0, delta.from) + delta.insert + oldText.slice(delta.to), newText);
  });
});

// --- fuzz: seeded PRNG for reproducible failures, not Math.random ----------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Mix of plain ASCII and astral (surrogate-pair) code points, so a healthy
// fraction of fuzz iterations actually exercise the surrogate-snap path
// instead of only ever cutting between single-unit characters.
const ASTRAL_CODE_POINTS = [0x1d54f, 0x1d550, 0x1f600, 0x1f4a9, 0x10000, 0x10ffff];
const ASCII_CHARS = 'abcXYZ 0123456789'.split('');

function randomChar(rand) {
  if (rand() < 0.3) return String.fromCodePoint(ASTRAL_CODE_POINTS[Math.floor(rand() * ASTRAL_CODE_POINTS.length)]);
  return ASCII_CHARS[Math.floor(rand() * ASCII_CHARS.length)];
}

function randomString(rand, maxLen) {
  const len = Math.floor(rand() * (maxLen + 1));
  let s = '';
  for (let i = 0; i < len; i++) s += randomChar(rand);
  return s;
}

// Derives `newText` from `oldText` via a random point edit at a raw UTF-16
// index -- deliberately NOT pre-aligned to a code-point boundary, since
// textDelta must stay correct regardless of where the "conceptual" edit
// landed; it only trims prefix/suffix and snaps its own from/to.
function randomEdit(rand, oldText) {
  const pos = Math.floor(rand() * (oldText.length + 1));
  const kind = rand();
  const maxDel = oldText.length - pos;
  if (kind < 0.34) return oldText.slice(0, pos) + randomString(rand, 5) + oldText.slice(pos);
  if (kind < 0.67) {
    const delLen = Math.floor(rand() * (maxDel + 1));
    return oldText.slice(0, pos) + oldText.slice(pos + delLen);
  }
  const delLen = Math.floor(rand() * (maxDel + 1));
  return oldText.slice(0, pos) + randomString(rand, 5) + oldText.slice(pos + delLen);
}

describe('table-model: textDelta fuzz', () => {
  test('[fuzz] 500 random (old,new) pairs incl. astral chars: delta always reconstructs new; boundaries never split a surrogate pair', () => {
    const rand = mulberry32(0xc0ffee);
    for (let iter = 0; iter < 500; iter++) {
      const oldText = randomString(rand, 12);
      const newText = randomEdit(rand, oldText);
      const delta = textDelta(oldText, newText);
      const ctx = () => `iter ${iter}: old=${JSON.stringify(oldText)} new=${JSON.stringify(newText)} delta=${JSON.stringify(delta)}`;

      if (oldText === newText) {
        assert.equal(delta, null, ctx());
        continue;
      }
      assert.ok(delta !== null, ctx());
      const { from, to, insert } = delta;
      assert.ok(from >= 0 && from <= to && to <= oldText.length, ctx());

      // The whole point of a delta: applying it to old always reproduces new.
      assert.equal(oldText.slice(0, from) + insert + oldText.slice(to), newText, ctx());

      // Boundaries never split a surrogate pair -- checked independently via
      // isLowSurrogate directly, not by re-invoking snapOffSurrogate (which
      // would just tautologically confirm the implementation agrees with
      // itself).
      for (const pos of [from, to]) {
        const splits = pos > 0 && pos < oldText.length && isLowSurrogate(oldText.charCodeAt(pos));
        assert.equal(splits, false, `${ctx()}: boundary ${pos} splits a surrogate pair`);
      }
    }
  });
});
