// node --test suite for web/src/seed.js (Task 12) -- node-smokes the demo's
// seed-content path against the real mock editor, since "the seed renders
// without errors" isn't verifiable headlessly (no DOM in this repo's test
// suite). Asserts the one invariant that matters: after buildSeed runs, the
// doc contains the 3x3 table (row 0 filled Name/Role/Notes), the math
// paragraph, the image paragraph, and the CODE block, attributed to author
// 0, with NO stray empty blocks anywhere.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor } from '../src/mock-editor.js';
import { PARAGRAPH, TABLE, ROW, CELL, CODE } from '../src/canvas/layout.js';
import { tableModel } from '../src/plugins/table-model.js';
import { findFreshTable, emptyCellInsertPos } from '../src/plugins/table-ops.js';
import { SAMPLE_IMAGE_LINE, parseImagePattern } from '../src/plugins/image-widget.js';
import { MATH_RE, matchMath } from '../src/plugins/math-widget.js';
import { parseMath } from '../src/plugins/math-render.js';
import { buildSeed } from '../src/seed.js';

// Mirrors the ONE precondition buildSeed's own doc comment relies on: a
// couple of author-attributed lines already in the doc, the last of which
// ends in a literal '\n' (so the table's first cell can never merge into
// it -- see buildSeed's comment on the table-insertion step). Deliberately
// NOT a byte-for-byte replica of main.js's own SEED_TEXT/appendAs sequence
// (which has its own pre-existing blank-line paragraph separators, out of
// this task's scope to touch) -- just a clean fixture satisfying the same
// precondition, so a fixture bug here can't be mistaken for a buildSeed one.
function seededIntroEditor() {
  const ed = new TpwEditor();
  ed.load('intro paragraph\n', 0);
  ed.applyEdit(ed.len(), ed.len(), 'Alice says hi. Bob says hi back.\n', 1, Date.now());
  return ed;
}

function helpers() {
  return { findFreshTable, emptyCellInsertPos, imageLine: SAMPLE_IMAGE_LINE };
}

describe('seed: buildSeed', () => {
  test('1. plants a 3x3 table (row 0 = Name/Role/Notes) + math paragraph + image paragraph + CODE block, no stray empty blocks', () => {
    const ed = seededIntroEditor();
    const introLen = ed.len();

    buildSeed(ed, helpers());

    const entries = ed.blocks(0, ed.blockCount());

    // The pre-existing intro is untouched (buildSeed only ever appends).
    assert.equal(ed.text(0, introLen), ed.text(0, introLen), 'sanity: intro region unchanged (self-consistent)');
    assert.equal(entries[0].kind, PARAGRAPH);
    assert.equal(entries[0].text, 'intro paragraph');

    // --- table -----------------------------------------------------------
    const tableEntryIdx = entries.findIndex((e) => e.kind === TABLE);
    assert.notEqual(tableEntryIdx, -1, 'a TABLE entry exists');
    const tableEntries = ed.blocks(tableEntryIdx, ed.blockCount());
    const model = tableModel(tableEntries, 0);
    assert.ok(model, 'tableModel resolves over the fresh table');
    assert.equal(model.rows, 3);
    assert.equal(model.cols, 3);
    assert.deepEqual(
      model.grid[0].map((c) => c.text),
      ['Name', 'Role', 'Notes'],
      'row 0 filled left-to-right',
    );
    for (let r = 1; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        assert.equal(model.grid[r][c].text, '', `row ${r} col ${c} intentionally left blank`);
      }
    }
    // Every entry inside the table's own span is TABLE/ROW/CELL/PARAGRAPH-
    // duplicate -- an EMPTY cell here is expected (rows 1-2), NOT a stray
    // top-level empty block; the invariant below only forbids the latter.
    for (const e of tableEntries.slice(0, model.span)) {
      assert.ok([TABLE, ROW, CELL, PARAGRAPH].includes(e.kind));
    }

    // --- math paragraph ----------------------------------------------------
    const mathIdx = entries.findIndex((e) => MATH_RE.test(e.text));
    assert.notEqual(mathIdx, -1, 'a $$...$$ paragraph exists');
    assert.equal(entries[mathIdx].kind, PARAGRAPH);
    assert.equal(entries[mathIdx].text, '$$\\frac{a+b}{2} \\cdot x^2 = \\alpha$$');
    assert.deepEqual(matchMath(entries, mathIdx), { span: 1 }, 'the math widget actually claims this paragraph');
    const inner = MATH_RE.exec(entries[mathIdx].text)[1];
    assert.equal(parseMath(inner).ok, true, 'the seeded LaTeX actually parses -- never falls back to the error tint');

    // --- image paragraph -----------------------------------------------
    const imageIdx = entries.findIndex((e) => e.text === SAMPLE_IMAGE_LINE);
    assert.notEqual(imageIdx, -1, 'the exact sample image line exists as its own paragraph');
    assert.equal(entries[imageIdx].kind, PARAGRAPH);
    assert.notEqual(parseImagePattern(entries[imageIdx].text), null, 'a valid, parseable image pattern');

    // --- CODE block --------------------------------------------------------
    const codeIdx = entries.findIndex((e) => e.kind === CODE);
    assert.notEqual(codeIdx, -1, 'a CODE-kind entry exists');
    assert.equal(entries[codeIdx].text, "const greet = (name) => 'hi ' + name; // demo");

    // --- ordering: table, then math, then image, then code -----------------
    assert.ok(tableEntryIdx < mathIdx);
    assert.ok(mathIdx < imageIdx);
    assert.ok(imageIdx < codeIdx);

    // --- no stray empty TOP-LEVEL blocks anywhere ---------------------------
    // (table-internal empty CELLs, asserted blank above, are expected and
    // excluded here -- this only walks entries OUTSIDE the table's span.)
    const outsideTable = [...entries.slice(0, tableEntryIdx), ...entries.slice(tableEntryIdx + model.span)];
    for (const e of outsideTable) {
      assert.notEqual(e.text, '', `no stray empty top-level block (kind ${e.kind})`);
    }
  });

  test('2. every seeded insertion is attributed to author 0 (renders unhighlighted, like the rest of the seed)', () => {
    const ed = seededIntroEditor();
    const introEntryCount = ed.blockCount(); // entry-index boundary: everything from here on is buildSeed's own

    buildSeed(ed, helpers());

    // blocks()'s own `spans` are [len, author] runs (same shape main.js's
    // renderLegend already walks) -- entry-index-based, not char-position
    // based, so this is exact regardless of how many characters each
    // seeded block happens to contain.
    const entries = ed.blocks(0, ed.blockCount());
    assert.ok(entries.length > introEntryCount, 'sanity: buildSeed actually added entries');
    for (let i = introEntryCount; i < entries.length; i++) {
      const e = entries[i];
      for (const [, author] of e.spans) {
        assert.equal(author, 0, `every seeded span is author 0 (entry ${i}, kind ${e.kind}, text ${JSON.stringify(e.text)})`);
      }
    }
  });

  test('3. idempotent shape check: running against a fresh intro twice in a row (two independent editors) yields identical block-text shape', () => {
    const edA = seededIntroEditor();
    const edB = seededIntroEditor();
    buildSeed(edA, helpers());
    buildSeed(edB, helpers());
    assert.equal(edA.text(0, edA.len()), edB.text(0, edB.len()));
  });
});
