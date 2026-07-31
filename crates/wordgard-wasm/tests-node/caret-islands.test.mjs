// Integration test (real WASM build, wasm-pack --target nodejs) for caret
// navigation around widget islands. The wasm-lane counterpart to
// web/test/claims.test.mjs + web/test/widget-caret.test.mjs, and the
// AUTHORITY for this behaviour: the defect it pins was demo-visible on the
// real backend while the whole mock lane stayed green, for two independent
// reasons this file exists to close.
//
//   1. `blockContentStart`'s sentinel-skip had no ownership guard, so for an
//      EMPTY block (whose positions are all sentinels) it walked clean out of
//      the block and returned a position belonging to a LATER one. In the
//      seeded demo doc the block it landed in is inside the table island, so
//      ArrowDown from the paragraph above the table parked the caret in the
//      middle of a claimed range -- the toolbar read "Paragraph" (its
//      fallback for CELL), the hidden input sat at the table's bottom edge
//      where every zero-height covered entry collapses, and the caret could
//      not be arrowed out to the math/image islands or the CODE block.
//
//   2. `tableModel` reported a truncated span when the resolver's window
//      ended mid-table, and claims.js accepted it: its forward extension
//      only fires when the span does NOT fit, and a truncated span fits
//      exactly. Every fake plugin in web/test/claims.test.mjs signals "need
//      more" with a deliberately over-long span, so the mock lane's coverage
//      tests could never reach this path with the production match().
//
// Build first:  wasm-pack build crates/wordgard-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/wordgard-wasm/tests-node/caret-islands.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EditorView, blockContentStart } from '../../../web/src/view.js';
import { resolveClaims } from '../../../web/src/canvas/claims.js';
import { HeightMap } from '../../../web/src/canvas/heightmap.js';
import { DEFAULT_THEME, TABLE } from '../../../web/src/canvas/layout.js';
import { tableWidget } from '../../../web/src/plugins/table-widget.js';
import { mathWidget } from '../../../web/src/plugins/math-widget.js';
import { imageWidget, SAMPLE_IMAGE_LINE } from '../../../web/src/plugins/image-widget.js';
import { findFreshTable, emptyCellInsertPos } from '../../../web/src/plugins/table-ops.js';
import { buildSeed } from '../../../web/src/seed.js';

const require = createRequire(import.meta.url);
const { WgEditor } = require('../pkg-node/wordgard_wasm.js');

// The demo's OWN image line -- a ~270-character `data:image/svg+xml` URI. Its
// length is load-bearing, not incidental: it makes the image island's
// underlying text lay out over several rows at any realistic width, which is
// the shape that turned a claimed island into a caret wall. A short
// placeholder URL here lets every test in this file pass against the bug.
const IMAGE_LINE = SAMPLE_IMAGE_LINE;

// The demo document, built by the demo's OWN seed function (not a hand-rolled
// approximation): prose paragraphs, then a 3x3 table with only its header row
// filled -- six empty cells -- then math, image and CODE blocks, every island
// adjacent to the next.
function seededDemoDoc() {
  const ed = new WgEditor();
  ed.load('Alpha paragraph\nBeta paragraph\nAlice says hello there\n', 0);
  buildSeed(ed, { findFreshTable, emptyCellInsertPos, imageLine: IMAGE_LINE });
  return ed;
}

// The demo's three widget plugins, as main.js registers them -- the real
// factories and the real match() functions, in registration order. Stubbed
// span-1 fakes were what let the multi-row-island wall hide: nothing about
// `match` was wrong, the defect lived in how _moveByLines treated a claimed
// entry's LAYOUT, so the fixture has to carry real claim shapes over real
// text. Mounting is never driven here, so their DOM code never runs.
const demoPlugins = [tableWidget(), mathWidget(), imageWidget()];

// [firstIdx, endIdx) of the table's true subtree: the TABLE entry plus every
// following entry deeper than it. Derived from the document, never from a
// fixed offset -- entry indices shift with the prose above the table.
function tableSubtree(ed) {
  const entries = ed.blocks(0, ed.blockCount());
  const first = entries.findIndex((b) => b.kind === TABLE);
  let end = first + 1;
  while (end < entries.length && entries[end].depth > entries[first].depth) end++;
  return { first, end };
}

// A fake `this` for EditorView's caret methods: real prototype methods, a real
// WgEditor, a real HeightMap, and a `paint` that runs the same window ->
// resolveClaims -> height-writeback sequence _paint does. Enough to exercise
// _moveByLines end to end; EditorView itself can't be constructed under node
// (its constructor builds DOM).
function fakeView(ed, { viewportHeight = 300 } = {}) {
  const v = {
    editor: ed,
    measurer: { width: (t) => t.length * 8 },
    _theme: DEFAULT_THEME,
    _wrapWidth: 600,
    _docRev: 1,
    _layoutCache: new Map(),
    _visibleLineData: [],
    _visibleFirst: 0,
    overscan: 4,
    heightMap: new HeightMap(ed.blockCount(), DEFAULT_THEME.lineHeight),
    goalColumn: null,
    sel: { anchor: 0, head: 0 },
    scrollEl: { scrollTop: 0, clientHeight: viewportHeight },
    _claims: null,
    _afterSelectionChange() {
      this.paint();
    },
    _setMeasuredAnchored(i, h) {
      this.heightMap.setMeasured(i, h);
    },
    paint() {
      const { y, lineHeight } = this._xyFromPos(this.sel.head);
      if (y < this.scrollEl.scrollTop) this.scrollEl.scrollTop = y;
      else if (y + lineHeight > this.scrollEl.scrollTop + viewportHeight) {
        this.scrollEl.scrollTop = y + lineHeight - viewportHeight;
      }
      const [first, last] = this._computeVisibleRange();
      this._claims = resolveClaims({
        editor: this.editor,
        first,
        last,
        plugins: demoPlugins,
        docRev: this._docRev,
        matchCtx: this,
      });
      this._claims.docRev = this._docRev;
      for (const idx of this._claims.covered) {
        const claim = this._claims.starts.get(idx);
        this._setMeasuredAnchored(idx, claim ? claim.span * DEFAULT_THEME.lineHeight : 0);
      }
      const data = this.editor.blocks(first, last);
      for (let i = 0; i < data.length; i++) {
        if (this._claims.covered.has(first + i)) continue;
        this._ensureLayout(first + i, data[i]);
      }
    },
  };
  for (const m of [
    '_measureRow',
    '_ensureLayout',
    '_lineDataFor',
    '_lineTextAt',
    '_locate',
    '_xyFromPos',
    '_computeVisibleRange',
    '_claimsFresh',
    '_claimCovered',
    '_moveByLines',
  ]) {
    v[m] = EditorView.prototype[m];
  }
  return v;
}

const caretEntry = (v) => v.editor.blockAt(v.sel.head);

// Guards the fixture's own discriminating property: at least one CLAIMED entry
// must lay out over 2+ visual rows. If a future edit shortens the image line
// or widens the fake viewport, every caret-walk test below would still pass
// against a reintroduced wall, silently. Asserting it here makes that
// impossible.
function assertMultiRowIslandPresent(v, ed) {
  const rows = [...v._claims.covered]
    .map((idx) => ({ idx, n: v._ensureLayout(idx, ed.blocks(idx, idx + 1)[0]).rows.length }))
    .filter((r) => r.n >= 2);
  assert.ok(
    rows.length > 0,
    'fixture must contain a claimed entry whose layout wraps to 2+ rows (the caret-wall shape)',
  );
  return rows;
}

describe('caret-islands (real wasm build): position resolution inside empty blocks', () => {
  test('1. every block that owns a position resolves blockContentStart back to ITSELF', () => {
    const ed = seededDemoDoc();
    const len = ed.len();
    // Ground truth straight off the backend: which block owns each position.
    const owner = [];
    for (let p = 0; p <= len; p++) owner.push(ed.blockAt(p));

    const entries = ed.blocks(0, ed.blockCount());
    let emptyChecked = 0;
    for (let i = 0; i < entries.length; i++) {
      if (!owner.includes(i)) continue; // block owns no position at all -- nothing to resolve
      const start = blockContentStart(ed, i);
      assert.equal(
        ed.blockAt(start),
        i,
        `blockContentStart(${i}) = ${start} resolves to block ${ed.blockAt(start)} (${JSON.stringify(entries[i].text)})`,
      );
      if (entries[i].text === '') emptyChecked++;
    }
    assert.ok(emptyChecked >= 6, `expected the six empty cells and more; only checked ${emptyChecked}`);
  });

  test('2. the empty paragraph between the prose and the table is addressable, not a slide into the table', () => {
    const ed = seededDemoDoc();
    const { first } = tableSubtree(ed);
    const emptyIdx = first - 1; // buildSeed's own leading '\n' leaves this behind
    assert.equal(ed.blocks(emptyIdx, emptyIdx + 1)[0].text, '', 'sanity: the entry before the table is empty');

    const pos = blockContentStart(ed, emptyIdx);
    assert.equal(ed.blockAt(pos), emptyIdx, 'the caret position must belong to the empty paragraph itself');
    assert.ok(pos < blockContentStart(ed, first), 'and must sit before the table starts');
  });
});

describe('caret-islands (real wasm build): claim coverage over a truncated window', () => {
  test('3. every resolver window that cuts the table still claims the whole subtree', () => {
    const ed = seededDemoDoc();
    const plugins = [demoPlugins[0]];
    const count = ed.blockCount();
    const { first, end } = tableSubtree(ed);
    assert.ok(end - first >= 22, `sanity: 3x3 subtree, got ${end - first} entries`);

    for (let last = first + 1; last <= count; last++) {
      const { starts, covered } = resolveClaims({ editor: ed, first: 0, last, plugins, docRev: 1 });
      assert.equal(starts.get(first)?.span, end - first, `window [0,${last}) resolved a partial table span`);
      for (let idx = first; idx < end; idx++) {
        assert.ok(covered.has(idx), `window [0,${last}) left table entry ${idx} unclaimed`);
      }
    }
  });

  test('4. the a11y mirror (claimed entries excluded) exposes no entry from inside the table', () => {
    const ed = seededDemoDoc();
    const count = ed.blockCount();
    const { first, end } = tableSubtree(ed);
    // A viewport small enough that the visible range genuinely stops inside
    // the table -- the shape that produced the stray mirror rows.
    const { covered } = resolveClaims({ editor: ed, first: 0, last: first + 4, plugins: demoPlugins, docRev: 1 });
    const exposed = [];
    for (let i = 0; i < count; i++) if (!covered.has(i)) exposed.push(i);
    for (const idx of exposed) {
      assert.ok(idx < first || idx >= end, `entry ${idx} is inside the table but not claimed`);
    }
  });
});

describe('caret-islands (real wasm build): _moveByLines over adjacent islands', () => {
  // The reported defect, end to end: ArrowDown from the last prose paragraph
  // must step into the empty paragraph below it, then clear all three
  // adjacent islands in one press, landing on the CODE block -- never inside
  // a claimed range, and never dead-ending.
  test('5. ArrowDown from the prose above the table reaches the CODE block without stopping inside an island', () => {
    const ed = seededDemoDoc();
    const { first, end } = tableSubtree(ed);
    const count = ed.blockCount();
    const v = fakeView(ed);

    v.sel = { anchor: 0, head: blockContentStart(ed, first - 2) }; // "Alice says hello there"
    v.paint();
    assert.equal(caretEntry(v), first - 2, 'sanity: caret starts in the last prose paragraph');
    assertMultiRowIslandPresent(v, ed);

    v._moveByLines(1, 1, false);
    assert.equal(caretEntry(v), first - 1, 'first ArrowDown lands in the empty paragraph, not inside the table');
    assert.equal(v._claimCovered(caretEntry(v)), false);

    v._moveByLines(1, 1, false);
    const landed = caretEntry(v);
    assert.ok(landed < first || landed >= end, `second ArrowDown parked inside the table (entry ${landed})`);
    assert.equal(v._claimCovered(landed), false, 'and must not park inside any claimed island');
    assert.equal(landed, count - 1, 'it clears the table, math and image islands to reach the CODE block');
  });

  test('6. ArrowUp from the CODE block mirrors it -- islands are passable in both directions', () => {
    const ed = seededDemoDoc();
    const { first } = tableSubtree(ed);
    const count = ed.blockCount();
    const v = fakeView(ed);

    v.sel = { anchor: 0, head: blockContentStart(ed, count - 1) };
    v.paint();
    assert.equal(caretEntry(v), count - 1, 'sanity: caret starts on the CODE block');

    v._moveByLines(-1, 1, false);
    assert.equal(caretEntry(v), first - 1, 'ArrowUp clears every island back to the empty paragraph');
    assert.equal(v._claimCovered(caretEntry(v)), false);

    v._moveByLines(-1, 1, false);
    assert.equal(caretEntry(v), first - 2, 'and on into the prose above it');
  });

  test('7. repeated ArrowDown/ArrowUp never dead-ends mid-document (the caret trap)', () => {
    const ed = seededDemoDoc();
    const count = ed.blockCount();
    const v = fakeView(ed);
    v.sel = { anchor: 0, head: blockContentStart(ed, 0) };
    v.paint();

    // Down to the bottom: every press must move until the LAST entry is
    // reached. A press that stops moving anywhere earlier is the trap.
    const seen = [caretEntry(v)];
    for (let n = 0; n < count + 4; n++) {
      const before = v.sel.head;
      v._moveByLines(1, 1, false);
      if (v.sel.head === before) break;
      seen.push(caretEntry(v));
    }
    assert.equal(seen.at(-1), count - 1, `ArrowDown dead-ended at entry ${seen.at(-1)} of ${count - 1}`);

    // ...and back up to the top the same way.
    const back = [caretEntry(v)];
    for (let n = 0; n < count + 4; n++) {
      const before = v.sel.head;
      v._moveByLines(-1, 1, false);
      if (v.sel.head === before) break;
      back.push(caretEntry(v));
    }
    assert.equal(back.at(-1), 0, `ArrowUp dead-ended at entry ${back.at(-1)}, expected entry 0`);
  });

  // The exact live repro. An island is ONE caret unit; how many visual rows
  // its underlying text happens to occupy must not matter. With the row-step
  // branch ungated, stepping into the image island (a ~270-char data URI, so
  // 2+ rows at any real width) parked rowIdx at 0, the NEXT iteration took the
  // row-step INSIDE the claimed entry, `remaining` hit 0 there, and the
  // post-loop bail returned with the caret unmoved -- no exception, no
  // movement, on every press. Live trace that pinned it:
  //   down->36 k=0 claimed=true | down->37 k=0 claimed=true | row->1/2 | (end)
  //   wouldBail=true finalIdx=37 finalRow=1 moved=false
  test('8. a claimed island whose text wraps to several rows is not a caret wall', () => {
    const ed = seededDemoDoc();
    const { first } = tableSubtree(ed);
    const count = ed.blockCount();
    const v = fakeView(ed);
    const emptyIdx = first - 1; // the empty paragraph the live session arrowed from

    v.sel = { anchor: 0, head: blockContentStart(ed, emptyIdx) };
    v.paint();
    assert.equal(caretEntry(v), emptyIdx, 'sanity: caret starts in the empty paragraph');

    // The island that does the walling, named explicitly.
    const wide = assertMultiRowIslandPresent(v, ed);
    const imgIdx = ed.blocks(0, count).findIndex((b) => b.text === IMAGE_LINE);
    assert.ok(
      wide.some((r) => r.idx === imgIdx),
      `the image island (entry ${imgIdx}) must be one of the multi-row claimed entries`,
    );
    assert.ok(v._claimCovered(imgIdx), 'and it must actually be claimed');
    assert.ok(
      v._ensureLayout(imgIdx, ed.blocks(imgIdx, imgIdx + 1)[0]).rows.length >= 2,
      'and its layout must genuinely wrap',
    );

    const before = v.sel.head;
    v._moveByLines(1, 1, false);
    assert.notEqual(v.sel.head, before, 'ArrowDown must move at all');
    assert.equal(caretEntry(v), count - 1, 'and must clear every island to the CODE block');

    // Symmetric upward path: entering an island from below sets rowIdx to its
    // LAST row, so the ungated row-step walled it in that direction too.
    const back = v.sel.head;
    v._moveByLines(-1, 1, false);
    assert.notEqual(v.sel.head, back, 'ArrowUp must move at all');
    assert.equal(caretEntry(v), emptyIdx, 'and must clear every island back to the empty paragraph');
  });

  // Belt and braces for the same gate: a caret that somehow STARTS inside a
  // claimed multi-row entry (a stale selection remapped by a structural edit)
  // must be able to get out rather than row-step forever within it.
  test('9. a caret parked inside a multi-row island can still arrow out of it', () => {
    const ed = seededDemoDoc();
    const count = ed.blockCount();
    const v = fakeView(ed);
    const imgIdx = ed.blocks(0, count).findIndex((b) => b.text === IMAGE_LINE);

    v.sel = { anchor: 0, head: blockContentStart(ed, imgIdx) };
    v.paint();
    assert.equal(caretEntry(v), imgIdx, 'sanity: caret starts on the image island entry');
    assert.ok(v._claimCovered(imgIdx));

    v._moveByLines(1, 1, false);
    assert.equal(v._claimCovered(caretEntry(v)), false, 'ArrowDown escapes the island');

    v.sel = { anchor: 0, head: blockContentStart(ed, imgIdx) };
    v.goalColumn = null;
    v.paint();
    v._moveByLines(-1, 1, false);
    assert.equal(v._claimCovered(caretEntry(v)), false, 'ArrowUp escapes the island too');
  });
});
