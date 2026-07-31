// node --test suite for Task 3 of the widget-island plugin system (caret and
// deletion interplay with islands). Two layers:
//   - computeIslandCharRange: a pure, view-free function — exercised directly
//     against the mock editor (view.js constructs real DOM in its
//     constructor, so EditorView itself can't be instantiated under node).
//   - _claimAt / _deleteRange: real EditorView.prototype methods, exercised
//     via EditorView.prototype.<method>.call(fakeThis, ...) against a fake
//     `this` (a plain object providing only the fields those two methods
//     touch) plus a REAL WgEditor — same "fake view" pattern
//     plugins.test.mjs already uses for markdown/block-input-rules. This
//     covers the two riskiest pieces of Task 3 logic (the doc-start
//     kind-repair gating, and resolving a claim from a non-firstIdx entry)
//     without needing a live view.
// _moveByLines' claim-skip extension, the Backspace/Delete/Enter key-handler
// wiring, and the selection-ring paint pass are thin call sites over the
// above and are covered by manual/code review only — see task-3-report.md.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WgEditor } from '../src/mock-editor.js';
import { EditorView, computeIslandCharRange } from '../src/view.js';
import { resolveClaims } from '../src/canvas/claims.js';
import { PARAGRAPH, TABLE, ROW, CELL } from '../src/canvas/layout.js';

// The fake span-1 widget plugin from the brief claims exactly the entry
// whose text is 'WIDGET'. computeIslandCharRange never calls a plugin's
// match() itself — it only needs the claim's shape ({firstIdx}) and the
// claim's own entries slice — so no resolveClaims wiring is needed here
// (kept view-free per the brief).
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
    const ed = new WgEditor();
    ed.load('a\nWIDGET\nb', 1);
    const claim = widgetClaim(1, 1);
    const entriesSlice = ed.blocks(1, 2);
    assert.equal(entriesSlice[0].text, 'WIDGET');

    // Derivation (mock model, confirmed by direct execution against the
    // real WgEditor + blockContentStart — see task-3-report.md):
    // lineStarts = [0, 2, 9]; blockContentStart(ed,0)=0, blockContentStart(ed,1)=2.
    // from = contentEnd(0) = 0 + len('a') = 1.
    // to   = contentEnd(1) = 2 + len('WIDGET') = 8.
    const range = computeIslandCharRange(ed, claim, entriesSlice);
    assert.deepEqual(range, { from: 1, to: 8 });

    ed.applyEdit(range.from, range.to, '', 1, Date.now());
    assert.equal(ed.blockCount(), 2, 'a\\nb leaves exactly 2 blocks');
    assert.deepEqual(texts(ed), ['a', 'b']);
  });

  test('2. doc-start island: from stays 0 (no leading separator to fold in)', () => {
    const ed = new WgEditor();
    ed.load('WIDGET\nb', 1);
    const claim = widgetClaim(0, 1);
    const entriesSlice = ed.blocks(0, 1);

    // lineStarts = [0, 7]; blockContentStart(ed,0)=0.
    // from = 0 (firstIdx === 0 — no preceding entry to fold a separator in from).
    // to   = contentEnd(0) = 0 + len('WIDGET') = 6.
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
    // this test only pins the precondition on the mock editor directly.
    const ed = new WgEditor();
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
    const ed = new WgEditor();
    ed.load('a\nWIDGET', 1);
    const claim = widgetClaim(1, 1);
    const entriesSlice = ed.blocks(1, 2);

    const range = computeIslandCharRange(ed, claim, entriesSlice);
    assert.deepEqual(range, { from: 1, to: ed.len() });
    assert.equal(range.to, 8);

    ed.applyEdit(range.from, range.to, '', 1, Date.now());
    assert.equal(ed.blockCount(), 1);
    assert.deepEqual(texts(ed), ['a']);
  });

  test('4. table island: to skips the trailing cell-duplicate paragraph, and the delete leaves no TABLE/ROW/CELL entries', () => {
    // doc "x\n" + 2x2 table + "\ny" — the same fixture claims.test.mjs's
    // buildTableDoc() builds. Entry dump (kind/depth/text), confirmed by
    // direct execution: 0:PARAGRAPH/0/"x" 1:TABLE/0 2:ROW/1 3:CELL/2
    // 4:PARAGRAPH-dup/3 5:CELL/2 6:PARAGRAPH-dup/3 7:ROW/1 8:CELL/2
    // 9:PARAGRAPH-dup/3 10:CELL/2 11:PARAGRAPH-dup/3 12:PARAGRAPH/0/"y" —
    // blockCount 13, table subtree is entries [1, 12).
    const ed = new WgEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    assert.equal(ed.blockCount(), 13);
    const dump = ed.blocks(0, 13);
    assert.equal(dump[10].kind, CELL, 'sanity: entry 10 is the last CELL');
    assert.equal(dump[11].kind, PARAGRAPH, 'sanity: entry 11 is its depth-3 duplicate');

    const claim = widgetClaim(1, 11);
    const entriesSlice = ed.blocks(1, 12);
    const range = computeIslandCharRange(ed, claim, entriesSlice);
    // lastTextBlockOf must resolve to entry 10 (the last real CELL), never
    // entry 11 (its PARAGRAPH-dup): the dup isn't real-line-backed (see
    // canvas/layout.js's isCellDuplicate), so blockContentStart(ed, 11)
    // resolves PAST it (into 'y') and using it would swallow 'y' into the
    // deletion entirely. Verified by direct execution: from=1, to=6.
    assert.deepEqual(range, { from: 1, to: 6 });

    ed.applyEdit(range.from, range.to, '', 1, Date.now());
    const survivingKinds = kinds(ed);
    assert.equal(
      survivingKinds.some((k) => k === TABLE || k === ROW || k === CELL),
      false,
      'no TABLE/ROW/CELL entries survive the delete',
    );
  });

  // TODO(Task 6): the brief's stated expectation for case 4 is "deleting
  // islandCharRange drops block count by the table's full entry span"
  // (13 - 11 = 2, i.e. 'x' and 'y' left as separate blocks). Verified by
  // direct execution this does NOT hold on the mock: the last cell of a
  // freshly-inserted, entirely-empty table is itself empty, so
  // blockContentStart overshoots past its true content-start (view.js's own
  // interface note: "overshoots empty cells") straight through to 'y',
  // making `to` consume the separator before 'y' too and merging 'x'+'y'
  // into one block ("xy") instead of leaving them separate — block count
  // drops by 12, not 11. This is exactly the class of mock/table friction
  // the brief pre-authorizes a todo for ("if the mock's tables registry
  // ghosts here, fix it in Task 6"); Task 6 owns the table-registry/mock
  // fix. Not a computeIslandCharRange bug — the formula is applied
  // uniformly and is verified correct for cases 1-3 above.
  test(
    '4b. table island: x and y survive as separate blocks after delete',
    { todo: 'mock empty-cell blockContentStart overshoot merges x/y into one block — Task 6 fixes the table registry/mock' },
    () => {
      const ed = new WgEditor();
      ed.load('x\n', 1);
      ed.insertTable(ed.len(), 2, 2, 1, 0);
      ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
      const claim = widgetClaim(1, 11);
      const entriesSlice = ed.blocks(1, 12);
      const range = computeIslandCharRange(ed, claim, entriesSlice);
      ed.applyEdit(range.from, range.to, '', 1, Date.now());
      assert.equal(ed.blockCount(), 2);
      assert.deepEqual(texts(ed), ['x', 'y']);
    },
  );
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

// A fake `this` for calling real EditorView.prototype methods without a live
// view (view.js constructs DOM in its constructor — see the file header).
// Only the fields `_claimAt`/`_deleteRange`/`islandCharRange` actually touch
// are provided: `_commitEdit` is stubbed to perform the real mutation via
// the mock editor's own applyEdit (so the post-delete state `_deleteRange`
// inspects is authentic) while also recording the call, and
// `editor.setBlockKind` is wrapped the same way.
function fakeViewFor(ed, claims, { authorId = 1 } = {}) {
  const calls = { commitEdit: [], setBlockKind: [], invalidateAll: 0, refresh: 0 };
  const realSetBlockKind = ed.setBlockKind.bind(ed);
  ed.setBlockKind = (...args) => {
    calls.setBlockKind.push(args);
    return realSetBlockKind(...args);
  };
  const view = {
    editor: ed,
    _claims: claims,
    _docRev: claims.docRev,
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
  };
  view._claimsFresh = EditorView.prototype._claimsFresh.bind(view);
  view._claimCovered = EditorView.prototype._claimCovered.bind(view);
  view._claimStartAt = EditorView.prototype._claimStartAt.bind(view);
  view._claimAt = EditorView.prototype._claimAt.bind(view);
  view.islandCharRange = EditorView.prototype.islandCharRange.bind(view);
  view._deleteRange = EditorView.prototype._deleteRange.bind(view);
  return { view, calls };
}

describe('widget-caret: _claimAt (EditorView.prototype, fake this)', () => {
  test('resolves the covering claim from a nested entry, not just the firstIdx', () => {
    const ed = new WgEditor();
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
    const ed = new WgEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    const { view } = fakeViewFor(ed, freshClaims(ed));

    assert.equal(view._claimAt(0 - 1), null);
    assert.equal(view._claimAt(12), null, 'entry 12 ("y") is not covered by the table claim');
  });
});

// A synthetic single-entry claim at firstIdx 0, wired directly into a
// minimal `_claims` shape (bypassing resolveClaims/tableFakePlugin
// entirely). Deliberately NOT built from a real insertTable: a doc-start
// table immediately followed by real content hits a separate, pre-existing
// mock-editor.js limitation (_entryIndexOfLine undercounts flat entries once
// past a table by exactly the duplicate-paragraph count — confirmed by
// direct execution: for "x\n"+2x2 table+"\ny", the 'y' character's own
// position reports blockAt()=8 while blocks() shows 'y' is actually flat
// entry 12), which then makes the table's registry entry "ghost" onto
// whatever line ends up at its stale startLine after a delete — the exact
// mock/table friction class the brief pre-authorizes routing around (see
// test 4b above), unrelated to anything _deleteRange does. Isolating the
// claim this way tests the actual logic under review without wading through
// that separate, out-of-scope limitation.
function syntheticClaim(firstIdx, span = 1) {
  return { name: 'fake', span, key: `fake:0:${firstIdx}`, firstIdx };
}

function claimsWith(claim) {
  return { starts: new Map([[claim.firstIdx, claim]]), covered: new Set([claim.firstIdx]), docRev: 0, windowFirst: 0, entries: [] };
}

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
    const ed = new WgEditor();
    ed.load('ab', 1);
    ed.kinds[0] = CELL;
    ed.blockAt = (pos) => (pos === 0 ? 7 : WgEditor.prototype.blockAt.call(ed, pos));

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
  });

  test('a partial delete starting at 0 that does NOT match the full island range leaves the kind alone', () => {
    const ed = new WgEditor();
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

  test('an ordinary from=0 delete with no claim at all never touches setBlockKind', () => {
    const ed = new WgEditor();
    ed.load('ab\ncd', 1);
    const claims = { starts: new Map(), covered: new Set(), docRev: 0, windowFirst: 0, entries: [] };
    const { view, calls } = fakeViewFor(ed, claims);

    view._deleteRange(0, 1);

    assert.equal(calls.commitEdit.length, 1);
    assert.equal(calls.setBlockKind.length, 0);
  });
});
