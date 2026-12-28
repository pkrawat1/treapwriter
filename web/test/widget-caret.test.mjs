// node --test suite for Task 3 of the widget-island plugin system (caret and
// deletion interplay with islands). Three layers:
//   - computeIslandCharRange: a pure, view-free function — exercised directly
//     against the mock editor (view.js constructs real DOM in its
//     constructor, so EditorView itself can't be instantiated under node).
//   - _claimAt / _deleteRange / _onKeyDown (Enter, Backspace, Delete): real
//     EditorView.prototype methods, exercised via
//     EditorView.prototype.<method>.call(fakeThis, ...) / .bind(fakeThis)
//     against a fake `this` (a plain object providing only the fields those
//     methods touch, stubbing the DOM/paint-heavy ones) plus a REAL
//     TpwEditor — same "fake view" pattern plugins.test.mjs already uses for
//     markdown/block-input-rules.
//   - the selection-ring paint pass has no standalone-testable surface (no
//     way to fake a canvas paint pass meaningfully) and is covered by
//     manual/code review plus the browser smoke test — see task-3-report.md.
//     _moveByLines' claim-skip WAS in that bucket too, and a demo-visible
//     caret trap slipped through as a result; it now runs against a real
//     HeightMap in crates/treapwriter-wasm/tests-node/caret-islands.test.mjs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor } from '../src/mock-editor.js';
import { EditorView, computeIslandCharRange, blockContentStart } from '../src/view.js';
import { resolveClaims } from '../src/canvas/claims.js';
import { PARAGRAPH, TABLE, ROW, CELL } from '../src/canvas/layout.js';

// The fake span-1 widget plugin from the brief claims exactly the entry
// whose text is 'WIDGET'. computeIslandCharRange never calls a plugin's
// match() itself — it only needs the claim's shape ({firstIdx}) and the
// claim's own entries slice (only its LENGTH, since the HIGH-2 fix — see
// below) — so no resolveClaims wiring is needed here (kept view-free per
// the brief).
function widgetClaim(firstIdx, span = 1) {
  return { firstIdx, span };
}

function texts(ed) {
  return ed.blocks(0, ed.blockCount()).map((e) => e.text);
}

function kinds(ed) {
  return ed.blocks(0, ed.blockCount()).map((e) => e.kind);
}

describe('widget-caret: computeIslandCharRange', () => {
  test('1. mid-document span-1 island: from/to bracket the leading separator and the island itself', () => {
    const ed = new TpwEditor();
    ed.load('a\nWIDGET\nb', 1);
    const claim = widgetClaim(1, 1);
    const entriesSlice = ed.blocks(1, 2);
    assert.equal(entriesSlice[0].text, 'WIDGET');

    // Derivation (mock model, confirmed by direct execution — see
    // task-3-report.md's fix-wave section): lineStarts = [0, 2, 9].
    // afterIdx = firstIdx(1) + span(1) = 2 < blockCount(3).
    // from = bisectBlockOpen(ed,1) - 1 = 2 - 1 = 1.
    // to   = bisectBlockOpen(ed,2) - 1 = 9 - 1 = 8.
    const range = computeIslandCharRange(ed, claim, entriesSlice);
    assert.deepEqual(range, { from: 1, to: 8 });

    ed.applyEdit(range.from, range.to, '', 1, Date.now());
    assert.equal(ed.blockCount(), 2, 'a\\nb leaves exactly 2 blocks');
    assert.deepEqual(texts(ed), ['a', 'b']);
  });

  test('2. doc-start island: from stays 0 (no leading separator to fold in)', () => {
    const ed = new TpwEditor();
    ed.load('WIDGET\nb', 1);
    const claim = widgetClaim(0, 1);
    const entriesSlice = ed.blocks(0, 1);

    // lineStarts = [0, 7]. from = 0 (firstIdx === 0 — no preceding entry to
    // fold a separator in from). afterIdx = 0+1 = 1 < blockCount(2).
    // to = bisectBlockOpen(ed,1) - 1 = 7 - 1 = 6.
    const range = computeIslandCharRange(ed, claim, entriesSlice);
    assert.deepEqual(range, { from: 0, to: 6 });

    ed.applyEdit(range.from, range.to, '', 1, Date.now());
    // The mock's opening-token model (line 0's kind rides a
    // position-independent scalar, not a preceding separator — see
    // mock-editor.js's spliceKinds) leaves the new head block wearing the
    // DELETED island's own former kind. Here that was already PARAGRAPH, so
    // there's nothing to repair: blocks() reads as ['', 'b'] (the leftover
    // separator's now-empty head line, then 'b' keeping its own kind via
    // that same retained separator).
    //
    // Deviation note (LOW-6, review fix wave): the brief's prose describes
    // this as "blocks = [b]-equivalent (head merges)". The actual, verified
    // product of the formula is TWO blocks — an empty head plus 'b' — not a
    // literal merge into one. This is correct per the formula (see the
    // module doc comment: `to` never consumes the separator AFTER the
    // island, precisely so trailing content keeps its own opening token),
    // and is flagged in task-3-report.md as a brief-vs-implementation
    // deviation for the plan to true up, not a bug.
    assert.deepEqual(texts(ed), ['', 'b']);
    assert.equal(kinds(ed)[0], PARAGRAPH, 'head block kind is (already) paragraph');
  });

  test('2b. doc-start repair precondition: a table-kind head block does not self-heal from the delete alone', () => {
    // Pins the exact defect behavior 2's repair clause exists for: without
    // an explicit setBlockKind, mock-editor.js's spliceKinds always carries
    // the PRE-edit line-0 kind forward onto the new line 0. If the deleted
    // doc-start island itself sat on a table-kind line, that stale kind
    // survives a plain editor.applyEdit. The actual repair
    // (setBlockKind(0,0,PARAGRAPH,...)) is view.js's job (_deleteRange) and
    // isn't reachable here — view.js can't be instantiated under node — so
    // this test only pins the precondition on the mock editor directly (see
    // the _deleteRange describe block below for the repair itself).
    const ed = new TpwEditor();
    ed.load('WIDGET\nb', 1);
    ed.kinds[0] = CELL;
    const claim = widgetClaim(0, 1);
    const entriesSlice = ed.blocks(0, 1);
    const range = computeIslandCharRange(ed, claim, entriesSlice);
    assert.deepEqual(range, { from: 0, to: 6 });

    ed.applyEdit(range.from, range.to, '', 1, Date.now());
    assert.equal(kinds(ed)[0], CELL, 'unrepaired: the stale table kind survives the delete alone');
  });

  test('3. doc-end island: to lands exactly at editor.len()', () => {
    const ed = new TpwEditor();
    ed.load('a\nWIDGET', 1);
    const claim = widgetClaim(1, 1);
    const entriesSlice = ed.blocks(1, 2);

    // afterIdx = 1+1 = 2 === blockCount(2) -> to = editor.len() directly
    // (the "afterIdx >= blockCount" branch — there's no entry after the
    // island to bisect toward).
    const range = computeIslandCharRange(ed, claim, entriesSlice);
    assert.deepEqual(range, { from: 1, to: ed.len() });
    assert.equal(range.to, 8);

    ed.applyEdit(range.from, range.to, '', 1, Date.now());
    assert.equal(ed.blockCount(), 1);
    assert.deepEqual(texts(ed), ['a']);
  });

  test('5. empty-block island: a claim on an entirely-empty entry no longer overshoots (HIGH-2 regression)', () => {
    // doc "a\n\nb": entry1 (the middle empty line) is claimed. Before the
    // HIGH-2 fix, computeIslandCharRange's blockContentStart-based `to`
    // OVERSHOT past this empty entry (blockContentStart's skip-forward-over-
    // empty-positions loop — see its doc comment — walked straight through
    // entry1's separator into 'b'), giving to=3 and swallowing 'b' entirely
    // on delete (doc -> "ab"). Every freshly-inserted table has an empty
    // last cell, so this was a guaranteed off-by-one Task 6 would have
    // inherited. Fixed by replacing the whole from/to formula with plain
    // `bisectBlockOpen` bisection (no skip-forward step, so no empty-entry
    // special case is even possible) — see computeIslandCharRange's updated
    // doc comment.
    const ed = new TpwEditor();
    ed.load('a\n\nb', 1);
    assert.deepEqual(texts(ed), ['a', '', 'b']);
    const claim = widgetClaim(1, 1);
    const entriesSlice = ed.blocks(1, 2);
    assert.equal(entriesSlice[0].text, '', 'sanity: the claimed entry is empty');

    // lineStarts = [0, 2, 3]. from = bisectBlockOpen(ed,1)-1 = 2-1 = 1.
    // afterIdx = 1+1 = 2 < blockCount(3).
    // to = bisectBlockOpen(ed,2)-1 = 3-1 = 2. Verified by direct execution.
    const range = computeIslandCharRange(ed, claim, entriesSlice);
    assert.deepEqual(range, { from: 1, to: 2 });

    ed.applyEdit(range.from, range.to, '', 1, Date.now());
    assert.equal(ed.blockCount(), 2, "'b' must survive as its own block, not get swallowed");
    assert.deepEqual(texts(ed), ['a', 'b']);
  });

  test('4. table island: afterIdx-based to, and the delete leaves no TABLE/ROW/CELL entries', () => {
    // doc "x\n" + 2x2 table + "\ny" — the same fixture claims.test.mjs's
    // buildTableDoc() builds. Entry dump (kind/depth/text), confirmed by
    // direct execution: 0:PARAGRAPH/0/"x" 1:TABLE/0 2:ROW/1 3:CELL/2
    // 4:PARAGRAPH-dup/3 5:CELL/2 6:PARAGRAPH-dup/3 7:ROW/1 8:CELL/2
    // 9:PARAGRAPH-dup/3 10:CELL/2 11:PARAGRAPH-dup/3 12:PARAGRAPH/0/"y" —
    // blockCount 13, table subtree is entries [1, 12).
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    assert.equal(ed.blockCount(), 13);

    const claim = widgetClaim(1, 11);
    const entriesSlice = ed.blocks(1, 12);
    const range = computeIslandCharRange(ed, claim, entriesSlice);

    // Derivation (HIGH-2 fix wave, re-derived independently against the
    // real mock — full trace in task-3-report.md):
    //   afterIdx = firstIdx(1) + span(11) = 12; blockCount() = 13, so
    //   to = bisectBlockOpen(ed, 12) - 1.
    // bisectBlockOpen bisects on raw blockAt() (no lastTextBlockOf/
    // duplicate-skipping). Task 6 fixed a pre-existing mock-editor.js bug
    // (_entryIndexOfLine undercounted by exactly the duplicate-paragraph
    // count once past a table, making blockAt() non-monotonic there — see
    // mock-editor.js's _entryIndexOfLine doc comment); with that fix,
    // blockAt is monotonic past the table, so the bisection is sound:
    // blockAt(5)=10 (the last real CELL entry, < 12) and blockAt(6)=12
    // ('y', now correctly reporting its true flat index, >= 12), so
    // bisectBlockOpen(ed,12) converges to 6, giving to=5.
    assert.deepEqual(range, { from: 1, to: 5 });

    ed.applyEdit(range.from, range.to, '', 1, Date.now());
    const survivingKinds = kinds(ed);
    assert.equal(
      survivingKinds.some((k) => k === TABLE || k === ROW || k === CELL),
      false,
      'no TABLE/ROW/CELL entries survive the delete',
    );
  });

  // The brief's stated expectation for case 4 is "deleting islandCharRange
  // drops block count by the table's full entry span" (13 - 11 = 2, i.e. 'x'
  // and 'y' left as separate blocks). This needed BOTH of Task 6's mock
  // fixes, now landed: (a) _entryIndexOfLine's undercount (mock-editor.js,
  // see its doc comment) fixed, so `to` itself is 5 (see test 4 above), not
  // 6 — the old `to=6` deleted one character too many (the separator before
  // 'y'), which was WHY x/y merged into one block instead of staying
  // separate; (b) the `tables` registry is now pruned on a full-table
  // delete (_spliceDocAndPieces), so a stale entry can't ghost a
  // TABLE/ROW/CELL wrapper back onto whatever line ends up at its old
  // startLine afterward.
  test('4b. table island: x and y survive as separate blocks after delete', () => {
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    const claim = widgetClaim(1, 11);
    const entriesSlice = ed.blocks(1, 12);
    const range = computeIslandCharRange(ed, claim, entriesSlice);
    ed.applyEdit(range.from, range.to, '', 1, Date.now());
    assert.equal(ed.blockCount(), 2);
    assert.deepEqual(texts(ed), ['x', 'y']);
  });
});

// An empty block's positions are ALL sentinels, so blockContentStart's
// skip-forward loop used to run clean out of the block and hand back a
// position owned by a LATER one -- the caret could never be placed in an
// empty paragraph at all. Demo-visible because the seeded document puts an
// empty paragraph immediately before the table island: the overshoot parked
// the caret inside a claimed range. The wasm lane
// (crates/treapwriter-wasm/tests-node/caret-islands.test.mjs) is the authority
// for this -- the real core's open/close sentinels give an empty block two
// positions to get wrong, where the mock's single '\n' boundary gives it one.
describe('widget-caret: blockContentStart stays inside empty blocks', () => {
  test('an empty block resolves to a position it actually owns, not one in the next block', () => {
    const ed = new TpwEditor();
    ed.load('a\n\nb', 1);
    assert.deepEqual(texts(ed), ['a', '', 'b'], 'sanity: the middle block is empty');

    const pos = blockContentStart(ed, 1);
    assert.equal(ed.blockAt(pos), 1, `blockContentStart(1) = ${pos} landed in block ${ed.blockAt(pos)}`);
    assert.ok(pos < blockContentStart(ed, 2), 'and still sorts before the following block');
  });

  test('consecutive empty blocks each resolve to their own distinct position', () => {
    const ed = new TpwEditor();
    ed.load('\n\n\n', 1);
    const seen = new Set();
    for (let i = 0; i < ed.blockCount() - 1; i++) {
      const pos = blockContentStart(ed, i);
      assert.equal(ed.blockAt(pos), i, `block ${i} resolved into block ${ed.blockAt(pos)}`);
      seen.add(pos);
    }
    assert.equal(seen.size, ed.blockCount() - 1, 'every empty block gets its own position');
  });
});

// Claims a TABLE entry's whole subtree (mirrors claims.test.mjs's
// tableFakePlugin — duplicated locally rather than imported since it's not
// exported there; kept identical so the entry-index math matches).
function tableFakePlugin(name = 'table') {
  return {
    name,
    widgets: {
      match(entries, i) {
        const start = entries[i];
        if (!start || start.kind !== TABLE) return null;
        let j = i + 1;
        while (j < entries.length && entries[j].depth > start.depth) j++;
        if (j < entries.length) return { span: j - i };
        return { span: entries.length - i + 1 };
      },
    },
  };
}

// Builds a real resolveClaims() result and stamps `.docRev` to match, so
// `EditorView.prototype._claimsFresh/_claimStartAt/_claimCovered` (bound to
// a fake `this`) see it as fresh — exactly what `_paint` does each frame.
function freshClaims(ed, docRev = 0) {
  const claims = resolveClaims({ editor: ed, first: 0, last: ed.blockCount(), plugins: [tableFakePlugin()], docRev });
  claims.docRev = docRev;
  return claims;
}

// A minimal fake `{starts, covered, ...}` shape not derived from
// resolveClaims — for tests that want a single synthetic claim without any
// table/mock involvement at all.
function claimsWith(claim) {
  return { starts: new Map([[claim.firstIdx, claim]]), covered: new Set([claim.firstIdx]), docRev: 0, windowFirst: 0, entries: [] };
}

function syntheticClaim(firstIdx, span = 1) {
  return { name: 'fake', span, key: `fake:0:${firstIdx}`, firstIdx };
}

// A single, comprehensive fake `this` for calling real EditorView.prototype
// methods without a live view (view.js constructs DOM in its constructor —
// see the file header) — covers everything from the narrow _claimAt/
// _deleteRange tests up through a full _onKeyDown dispatch. DOM/paint-heavy
// methods (_afterSelectionChange's repaint/scroll/blink, _paint itself) are
// never invoked — `_commitEdit` performs the real mutation via the mock
// editor's own applyEdit (so the post-op state tests inspect is authentic)
// while recording the call; `_afterSelectionChange`/`_invalidateAll`/
// `refresh`/`_fireTransaction` are recording stubs only.
function fakeViewFor(ed, claims, { authorId = 1, widgets = new Map() } = {}) {
  const calls = {
    commitEdit: [],
    setBlockKind: [],
    invalidateAll: 0,
    refresh: 0,
    fireTransaction: [],
    afterSelectionChange: 0,
  };
  const realSetBlockKind = ed.setBlockKind.bind(ed);
  ed.setBlockKind = (...args) => {
    calls.setBlockKind.push(args);
    return realSetBlockKind(...args);
  };
  const view = {
    editor: ed,
    _claims: claims,
    _docRev: claims.docRev,
    _composition: { active: false },
    _plugins: [],
    _widgets: widgets,
    sel: { anchor: 0, head: 0 },
    _visibleFirst: 0,
    _visibleLineData: [],
    authorId: () => authorId,
    _commitEdit(from, to, text) {
      calls.commitEdit.push({ from, to, text });
      ed.applyEdit(from, to, text, authorId, Date.now());
    },
    _invalidateAll() {
      calls.invalidateAll++;
    },
    refresh() {
      calls.refresh++;
    },
    _fireTransaction(kind) {
      calls.fireTransaction.push(kind);
    },
    _afterSelectionChange() {
      calls.afterSelectionChange++;
    },
  };
  for (const m of [
    '_claimsFresh',
    '_claimCovered',
    '_claimStartAt',
    '_claimAt',
    '_claimForward',
    '_claimBackward',
    'islandCharRange',
    '_deleteRange',
    '_deleteRangeUngrouped',
    '_deleteNeedsKindRepair',
    '_mountedIslandAt',
    '_prevBoundaryPos',
    '_nextBoundaryPos',
    '_lineDataFor',
    '_lineTextAt',
    '_replaceSelectionWith',
    '_onKeyDown',
  ]) {
    view[m] = EditorView.prototype[m].bind(view);
  }
  return { view, calls };
}

function fakeEvent(key, overrides = {}) {
  return { key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, preventDefault() {}, ...overrides };
}

describe('widget-caret: _claimAt (EditorView.prototype, fake this)', () => {
  test('resolves the covering claim from a nested entry, not just the firstIdx', () => {
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    const { view } = fakeViewFor(ed, freshClaims(ed));

    // Entry 4 is a mid-table PARAGRAPH-dup (see the entry dump in test 4
    // above) — nowhere near the claim's own firstIdx (1) — _claimAt must
    // still walk back to it.
    const claim = view._claimAt(4);
    assert.ok(claim);
    assert.equal(claim.firstIdx, 1);
  });

  test('returns null for an uncovered entry and for a negative index', () => {
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    const { view } = fakeViewFor(ed, freshClaims(ed));

    assert.equal(view._claimAt(0 - 1), null);
    assert.equal(view._claimAt(12), null, 'entry 12 ("y") is not covered by the table claim');
  });
});

describe('widget-caret: _deleteRange kind-repair gating (EditorView.prototype, fake this)', () => {
  test('a doc-start island whose position 0 resolves past its own firstIdx: the repair still fires', () => {
    // Regression pin for a bug caught in self-review: `_deleteRange` must
    // check `_claimStartAt(0)` (the flat entry index directly), not
    // `_claimStartAt(blockAt(0))` — a claim's firstIdx is a flat entry
    // index, not a character position, and for a wrapper-nested doc-start
    // claim (a real TABLE is the motivating case — see the module comment
    // above for why this test doesn't use one directly) those two can
    // differ. blockAt is monkey-patched here to return a value other than 0
    // for position 0, simulating exactly that nesting without depending on
    // the mock's separate table limitations.
    const ed = new TpwEditor();
    ed.load('ab', 1);
    ed.kinds[0] = CELL;
    ed.blockAt = (pos) => (pos === 0 ? 7 : TpwEditor.prototype.blockAt.call(ed, pos));

    const claim = syntheticClaim(0, 1);
    const { view, calls } = fakeViewFor(ed, claimsWith(claim));
    const range = view.islandCharRange(claim.firstIdx, claim.span);
    assert.deepEqual(range, { from: 0, to: 2 }, 'sanity: firstIdx===0 never calls blockAt, so the monkey-patch above cannot skew this');

    view._deleteRange(range.from, range.to);

    assert.equal(calls.commitEdit.length, 1);
    assert.deepEqual(calls.commitEdit[0], { from: 0, to: 2, text: '' });
    assert.equal(calls.setBlockKind.length, 1, 'the repair fired');
    assert.deepEqual(calls.setBlockKind[0].slice(0, 3), [0, 0, PARAGRAPH]);
    assert.equal(ed.blockKind(0), PARAGRAPH, 'block 0 no longer reports a table kind');
    assert.deepEqual(calls.fireTransaction, ['block'], 'LOW-5: the repair fires a block transaction');
  });

  test('the delete and its kind repair share one undo group', () => {
    const ed = new TpwEditor();
    ed.load('ab', 1);
    ed.kinds[0] = CELL;
    const claim = syntheticClaim(0, 1);
    const { view } = fakeViewFor(ed, claimsWith(claim));
    const log = [];
    for (const m of ['beginUndoGroup', 'endUndoGroup', 'applyEdit', 'setBlockKind']) {
      const real = ed[m];
      ed[m] = (...args) => {
        log.push(m);
        return real.apply(ed, args);
      };
    }
    const range = view.islandCharRange(claim.firstIdx, claim.span);
    view._deleteRange(range.from, range.to);
    assert.deepEqual(log, ['beginUndoGroup', 'applyEdit', 'setBlockKind', 'endUndoGroup']);
  });

  test('LOW-4: the repair gate also fires when the ghost wrapper at entry 0 is ROW or TABLE, not just CELL', () => {
    const ed = new TpwEditor();
    ed.load('ab', 1);
    ed.kinds[0] = TABLE;
    const claim = syntheticClaim(0, 1);
    const { view, calls } = fakeViewFor(ed, claimsWith(claim));
    const range = view.islandCharRange(claim.firstIdx, claim.span);

    view._deleteRange(range.from, range.to);

    assert.equal(calls.setBlockKind.length, 1, 'a TABLE-kind ghost at entry 0 is repaired too, not just CELL');
    assert.equal(ed.blockKind(0), PARAGRAPH);
  });

  test('a partial delete starting at 0 that does NOT match the full island range leaves the kind alone', () => {
    const ed = new TpwEditor();
    ed.load('ab', 1);
    ed.kinds[0] = CELL;
    const claim = syntheticClaim(0, 1);
    const { view, calls } = fakeViewFor(ed, claimsWith(claim));
    const fullRange = view.islandCharRange(claim.firstIdx, claim.span);
    assert.equal(fullRange.to, 2);

    // One character short of the full island range — e.g. editing inside
    // the claimed block without removing the whole thing.
    view._deleteRange(0, fullRange.to - 1);

    assert.equal(calls.setBlockKind.length, 0, 'a partial delete must not strip the surviving block kind');
    assert.equal(ed.blockKind(0), CELL, 'unrepaired: the cell survives, so its kind must survive too');
  });

  test('a burst of plain Backspaces coalesces into one undo press', () => {
    const ed = new TpwEditor();
    ed.load('hello', 1);
    ed.setUndoCoalesceMs(500);
    const claims = { starts: new Map(), covered: new Set(), docRev: 0, windowFirst: 0, entries: [] };
    const { view } = fakeViewFor(ed, claims);
    for (let head = 5; head > 0; head--) {
      view.sel = { anchor: head, head };
      view._onKeyDown(fakeEvent('Backspace'));
    }
    assert.equal(ed.text(0, ed.len()), '');
    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'hello', 'one undo press puts back the whole burst');
  });

  test('an ordinary from=0 delete with no claim at all never touches setBlockKind', () => {
    const ed = new TpwEditor();
    ed.load('ab\ncd', 1);
    const claims = { starts: new Map(), covered: new Set(), docRev: 0, windowFirst: 0, entries: [] };
    const { view, calls } = fakeViewFor(ed, claims);

    view._deleteRange(0, 1);

    assert.equal(calls.commitEdit.length, 1);
    assert.equal(calls.setBlockKind.length, 0);
  });
});

// HIGH-1 regression suite: the review found that checking blockAt(pos)
// alone misses an island when the caret sits exactly at the boundary next
// to it, because the mock attributes an island's own opening separator to
// the block BEFORE it (same opening-token model computeIslandCharRange's
// doc comment describes) — Delete/Enter's forward check needs a
// nextBoundaryPos(pos) fallback, Backspace's backward check needs a
// blockAt(pos) (not just prevBoundaryPos(pos)) fallback. Uses the brief's
// own "a\nWIDGET\nb" span-1 fixture (not a table) so these tests are
// unaffected by the separate mock/table limitations documented above.
describe('widget-caret: Enter/Backspace/Delete at an island boundary (EditorView.prototype, fake this, HIGH-1)', () => {
  function widgetClaims(span1FirstIdx = 1) {
    return {
      starts: new Map([[span1FirstIdx, { name: 'spanOne', span: 1, key: `spanOne:0:${span1FirstIdx}`, firstIdx: span1FirstIdx }]]),
      covered: new Set([span1FirstIdx]),
      docRev: 0,
      windowFirst: 0,
      entries: [],
    };
  }

  test('Delete with caret immediately BEFORE the island selects it, without mutating the doc', () => {
    const ed = new TpwEditor();
    ed.load('a\nWIDGET\nb', 1);
    // Position 1 = right after 'a', right before WIDGET. blockAt(1) === 0
    // (attributed to 'a', not the island) — exactly the bug: without the
    // nextBoundaryPos fallback, _claimForward(1) would return null here.
    assert.equal(ed.blockAt(1), 0, 'sanity: position 1 resolves to the PRECEDING block, not the island');
    const { view, calls } = fakeViewFor(ed, widgetClaims());
    view.sel = { anchor: 1, head: 1 };
    const hashBefore = ed.docHash();

    view._onKeyDown(fakeEvent('Delete'));

    assert.deepEqual(view.sel, { anchor: 1, head: 8 }, 'selected exactly the island range');
    assert.equal(calls.commitEdit.length, 0, 'first press must not delete anything');
    assert.equal(calls.afterSelectionChange, 1);
    assert.equal(ed.docHash(), hashBefore, 'doc unchanged by the first press');
  });

  test('Enter with caret immediately BEFORE the island calls focusFirst instead of splitting', () => {
    const ed = new TpwEditor();
    ed.load('a\nWIDGET\nb', 1);
    let focusFirstCalls = 0;
    const widgets = new Map([['spanOne:0:1', { firstIdx: 1, inst: { focusFirst: () => focusFirstCalls++ } }]]);
    const { view, calls } = fakeViewFor(ed, widgetClaims(), { widgets });
    view.sel = { anchor: 1, head: 1 };
    const hashBefore = ed.docHash();

    view._onKeyDown(fakeEvent('Enter'));

    assert.equal(focusFirstCalls, 1, 'focusFirst was called exactly once');
    assert.equal(calls.commitEdit.length, 0, 'no split happened');
    assert.equal(ed.docHash(), hashBefore, 'doc unchanged');
  });

  test('Enter falls through to the default split when the claim exists but has no mounted widget', () => {
    const ed = new TpwEditor();
    ed.load('a\nWIDGET\nb', 1);
    const { view, calls } = fakeViewFor(ed, widgetClaims()); // no _widgets entry at all
    view.sel = { anchor: 1, head: 1 };

    view._onKeyDown(fakeEvent('Enter'));

    assert.equal(calls.commitEdit.length, 1, 'fell through to the default Enter');
    assert.equal(calls.commitEdit[0].text, '\n');
  });

  // Two ADJACENT islands with no plain block between them — the demo's image
  // line immediately followed by the CODE block. The old backward probe
  // consulted `blockAt(prevBoundaryPos(head))` FIRST, which on this mock
  // crosses back over the separator into the PREVIOUS entry, so a caret
  // sitting inside the second island rang the FIRST one. Entry adjacency
  // checks the caret's own entry first, so it rings the island it is in.
  function twoIslandClaims(a, b) {
    return {
      starts: new Map([
        [a, { name: 'spanOne', span: 1, key: `spanOne:0:${a}`, firstIdx: a }],
        [b, { name: 'spanOne', span: 1, key: `spanOne:0:${b}`, firstIdx: b }],
      ]),
      covered: new Set([a, b]),
      docRev: 0,
      windowFirst: 0,
      entries: [],
    };
  }

  test('Backspace inside the SECOND of two adjacent islands rings that island, not the one before it', () => {
    const ed = new TpwEditor();
    ed.load('a\nWIDGET\nWIDGET2\nb', 1);
    const { view, calls } = fakeViewFor(ed, twoIslandClaims(1, 2));
    const head = blockContentStart(ed, 2); // the second island's own content start
    assert.equal(ed.blockAt(head), 2, 'sanity: that position belongs to the second island');
    view.sel = { anchor: head, head };
    const hashBefore = ed.docHash();

    view._onKeyDown(fakeEvent('Backspace'));

    const expected = computeIslandCharRange(ed, { firstIdx: 2, span: 1 }, ed.blocks(2, 3));
    assert.deepEqual(view.sel, { anchor: expected.from, head: expected.to }, 'rings the SECOND island');
    assert.equal(calls.commitEdit.length, 0, 'and mutates nothing');
    assert.equal(ed.docHash(), hashBefore);
  });

  test('Backspace with caret immediately AFTER the island selects it (baseline direction)', () => {
    const ed = new TpwEditor();
    ed.load('a\nWIDGET\nb', 1);
    const { view, calls } = fakeViewFor(ed, widgetClaims());
    view.sel = { anchor: 9, head: 9 }; // right after WIDGET, right before 'b'
    const hashBefore = ed.docHash();

    view._onKeyDown(fakeEvent('Backspace'));

    assert.deepEqual(view.sel, { anchor: 1, head: 8 });
    assert.equal(calls.commitEdit.length, 0);
    assert.equal(ed.docHash(), hashBefore);
  });

  test("Backspace with caret AT the island's own first char selects it instead of merging it into the previous block (mirror-hole fix)", () => {
    const ed = new TpwEditor();
    ed.load('a\nWIDGET\nb', 1);
    // Position 2 = WIDGET's own content start. prevBoundaryPos(2) crosses
    // back to position 1, which blockAt() attributes to 'a' (the SAME
    // opening-token attribution as the Delete case above) — without the
    // blockAt(head) fallback, _claimBackward(2) would return null and the
    // ordinary path would delete the separator, silently merging WIDGET
    // into 'a'.
    const { view, calls } = fakeViewFor(ed, widgetClaims());
    view.sel = { anchor: 2, head: 2 };
    const hashBefore = ed.docHash();

    view._onKeyDown(fakeEvent('Backspace'));

    assert.deepEqual(view.sel, { anchor: 1, head: 8 }, 'selected the island instead of merging it into "a"');
    assert.equal(calls.commitEdit.length, 0);
    assert.equal(ed.docHash(), hashBefore);
  });

  test('a second Backspace press (now a non-empty selection) deletes the selected island via the ordinary path', () => {
    const ed = new TpwEditor();
    ed.load('a\nWIDGET\nb', 1);
    const { view, calls } = fakeViewFor(ed, widgetClaims());
    view.sel = { anchor: 1, head: 8 }; // as left by the first press above

    view._onKeyDown(fakeEvent('Backspace'));

    assert.deepEqual(calls.commitEdit, [{ from: 1, to: 8, text: '' }]);
    assert.deepEqual(texts(ed), ['a', 'b']);
  });

  test('ordinary Delete/Backspace/Enter on plain text with no claims anywhere are unaffected (no false positives)', () => {
    {
      const ed = new TpwEditor();
      ed.load('hello world', 1);
      const { view, calls } = fakeViewFor(ed, { starts: new Map(), covered: new Set(), docRev: 0, windowFirst: 0, entries: [] });
      view.sel = { anchor: 5, head: 5 };
      view._onKeyDown(fakeEvent('Delete'));
      assert.deepEqual(calls.commitEdit, [{ from: 5, to: 6, text: '' }]);
    }
    {
      const ed = new TpwEditor();
      ed.load('hello world', 1);
      const { view, calls } = fakeViewFor(ed, { starts: new Map(), covered: new Set(), docRev: 0, windowFirst: 0, entries: [] });
      view.sel = { anchor: 5, head: 5 };
      view._onKeyDown(fakeEvent('Backspace'));
      assert.deepEqual(calls.commitEdit, [{ from: 4, to: 5, text: '' }]);
    }
    {
      const ed = new TpwEditor();
      ed.load('hello world', 1);
      const { view, calls } = fakeViewFor(ed, { starts: new Map(), covered: new Set(), docRev: 0, windowFirst: 0, entries: [] });
      view.sel = { anchor: 5, head: 5 };
      view._onKeyDown(fakeEvent('Enter'));
      assert.deepEqual(calls.commitEdit, [{ from: 5, to: 5, text: '\n' }]);
    }
  });

  test('a claim DOES exist, but far from the caret: Delete/Backspace still take the normal path (probe breadth check)', () => {
    // doc "aa\nbb\ncc\nWIDGET" — the island is claimed at the LAST entry
    // (firstIdx=3), but the caret sits two entries away, inside 'bb', with
    // 'cc' entirely between it and the island. Distinct from the previous
    // test (no claims at all anywhere): this pins that _claimForward/
    // _claimBackward's two-step probe — checking blockAt(pos) AND
    // blockAt(nextBoundaryPos(pos))/blockAt(prevBoundaryPos(pos)) — only
    // ever resolves to entries genuinely adjacent to `pos`, and can't reach
    // all the way to an unrelated claim elsewhere in the document.
    const claims = {
      starts: new Map([[3, { name: 'spanOne', span: 1, key: 'spanOne:0:3', firstIdx: 3 }]]),
      covered: new Set([3]),
      docRev: 0,
      windowFirst: 0,
      entries: [],
    };
    {
      const ed = new TpwEditor();
      ed.load('aa\nbb\ncc\nWIDGET', 1);
      const { view, calls } = fakeViewFor(ed, claims);
      view.sel = { anchor: 4, head: 4 }; // between the two 'b's in 'bb'
      view._onKeyDown(fakeEvent('Delete'));
      assert.deepEqual(calls.commitEdit, [{ from: 4, to: 5, text: '' }], 'deleted forward normally, not the far-away island');
      assert.deepEqual(texts(ed), ['aa', 'b', 'cc', 'WIDGET']);
    }
    {
      const ed = new TpwEditor();
      ed.load('aa\nbb\ncc\nWIDGET', 1);
      const { view, calls } = fakeViewFor(ed, claims);
      view.sel = { anchor: 4, head: 4 };
      view._onKeyDown(fakeEvent('Backspace'));
      assert.deepEqual(calls.commitEdit, [{ from: 3, to: 4, text: '' }], 'deleted backward normally, not the far-away island');
      assert.deepEqual(texts(ed), ['aa', 'b', 'cc', 'WIDGET']);
    }
  });
});
