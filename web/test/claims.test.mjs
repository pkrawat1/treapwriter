// node --test suite for web/src/canvas/claims.js — the widget claim resolver.
// Fakes here stand in for real widget plugins (Tasks 7/9/10): `spanOnePlugin`
// claims a single entry by exact text match; `tableFakePlugin` claims a TABLE
// subtree by walking depth, matching the brief's "claims TABLE runs by
// walking depth" fake. Doc/index numbers in comments below are derived from
// an actual entry dump of the mock (see task report), not guessed.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor } from '../src/mock-editor.js';
import { TABLE } from '../src/canvas/layout.js';
import { searchHighlight } from '../src/plugins/search-highlight.js';
import { match as realTableMatch } from '../src/plugins/table-widget.js';
import { claimKey, resolveClaims } from '../src/canvas/claims.js';

// --- fake plugins shared across tests ---------------------------------------

// Claims exactly one entry whose text is 'WIDGET'.
function spanOnePlugin(name = 'spanOne') {
  return {
    name,
    widgets: {
      match(entries, i) {
        return entries[i] && entries[i].text === 'WIDGET' ? { span: 1 } : null;
      },
    },
  };
}

// Claims a TABLE entry's whole subtree by walking forward while depth stays
// greater than the TABLE's own depth (mirrors Task 5's real tableModel
// boundary rule closely enough for test purposes). When the walk runs off
// the end of the currently-fetched `entries` without finding a shallower
// sibling, it cannot yet tell whether the table truly ends there or
// continues past the window — so it deliberately returns a span bigger than
// what's visible, forcing resolveClaims to fetch more and re-ask (per the
// brief: "a table's true span is only knowable from complete entries").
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
        return { span: entries.length - i + 1 }; // "need more" signal
      },
    },
  };
}

// Always claims whatever index it's asked about with a fixed, oversized
// span — exercises the cap-decline path independent of any real structure.
function greedyPlugin(name, span) {
  return { name, widgets: { match: () => ({ span }) } };
}

// A plugin whose "need more" signal is a loose, oversized placeholder (NOT a
// tight, self-correcting estimate) until `readyAt` entries are visible from
// i — at which point it reveals its true, small span. Regression fake for a
// bug where the extension loop's own continuation condition gated on
// `span <= cap`: an oversized-but-still-provisional sentinel would abandon
// the claim before a re-match with more entries ever got the chance to
// reveal a true span comfortably under cap.
function lateBloomerPlugin(name, trueSpan, readyAt) {
  return {
    name,
    widgets: {
      match(entries, i) {
        if (!entries[i] || entries[i].text !== 'LATE') return null;
        if (entries.length - i >= readyAt) return { span: trueSpan };
        return { span: entries.length + 100 }; // deliberately > cap
      },
    },
  };
}

// A plugin that never settles: its "need more" sentinel always outpaces
// however much has been fetched, no matter how many entries become
// visible — models a buggy plugin (or one not following the "need more"
// convention) that never reveals a real, fitting span. Regression fake for
// a bug where the extension loop's continuation condition had no bound tied
// to `cap` at all (only `blockCount()`), so a plugin like this would cause
// fetching all the way to the end of the document once per resolveClaims
// call — this proves fetch work instead stays bounded by cap.
function neverSettlesPlugin(name) {
  return {
    name,
    widgets: {
      match(entries, i) {
        if (!entries[i] || entries[i].text !== 'NEVER') return null;
        return { span: entries.length + 100 }; // never fits, never settles
      },
    },
  };
}

// Wraps a real editor, counting every entry returned across all blocks()
// calls resolveClaims makes — lets a test assert fetch work stays bounded
// instead of only inferring it from wall-clock timing.
function countingEditor(ed) {
  let fetched = 0;
  return {
    editor: {
      blocks(from, to) {
        const result = ed.blocks(from, to);
        fetched += result.length;
        return result;
      },
      blockCount() {
        return ed.blockCount();
      },
    },
    get fetched() {
      return fetched;
    },
  };
}

// Records every relative index a plugin's match() is actually invoked with,
// so a test can assert indices covered by an earlier claim are never offered.
function spy(plugin) {
  const calls = [];
  const inner = plugin.widgets.match;
  return {
    calls,
    plugin: {
      name: plugin.name,
      widgets: { match: (entries, i, ctx) => { calls.push(i); return inner(entries, i, ctx); } },
    },
  };
}

// doc "x\n" + 2x2 table + "\ny". Entry dump (kind/depth/text), derived from
// the real mock: 0:PARAGRAPH/0/"x" 1:TABLE/0 2:ROW/1 3:CELL/2 4:PARAGRAPH-dup/3
// 5:CELL/2 6:PARAGRAPH-dup/3 7:ROW/1 8:CELL/2 9:PARAGRAPH-dup/3 10:CELL/2
// 11:PARAGRAPH-dup/3 12:PARAGRAPH/0/"y" — blockCount 13, table subtree is the
// 11 consecutive entries [1, 12).
function buildTableDoc() {
  const ed = new TpwEditor();
  ed.load('x\n', 1);
  ed.insertTable(ed.len(), 2, 2, 1, 0);
  ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
  return ed;
}

function consecutive(base, count) {
  return new Set(Array.from({ length: count }, (_, k) => base + k));
}

describe('claims: resolveClaims', () => {
  test('1. no plugins, and plugins with no widgets object, resolve to nothing', () => {
    const ed = new TpwEditor();
    ed.load('a\nb', 1);

    const empty = resolveClaims({ editor: ed, first: 0, last: 2, plugins: [], docRev: 0 });
    assert.equal(empty.windowFirst, 0);
    assert.deepEqual(empty.starts, new Map());
    assert.deepEqual(empty.covered, new Set());

    // searchHighlight() is a real plugin (decorate-only, no `widgets`) — must
    // not participate.
    const noWidgets = resolveClaims({ editor: ed, first: 0, last: 2, plugins: [searchHighlight()], docRev: 0 });
    assert.equal(noWidgets.windowFirst, 0);
    assert.deepEqual(noWidgets.starts, new Map());
    assert.deepEqual(noWidgets.covered, new Set());
  });

  test('2. spanOne claims the one entry whose text is WIDGET', () => {
    const ed = new TpwEditor();
    ed.load('a\nWIDGET\nb', 1);
    const { starts, covered, windowFirst } = resolveClaims({
      editor: ed,
      first: 0,
      last: 3,
      plugins: [spanOnePlugin()],
      docRev: 0,
    });
    assert.equal(windowFirst, 0);
    assert.deepEqual(covered, new Set([1]));
    assert.deepEqual(starts, new Map([[1, { name: 'spanOne', span: 1, key: 'spanOne:0:1', firstIdx: 1 }]]));
  });

  test('3. first-registered plugin wins when two plugins both match', () => {
    const ed = new TpwEditor();
    ed.load('a\nWIDGET\nb', 1);
    const pluginA = spanOnePlugin('pluginA');
    const pluginB = spanOnePlugin('pluginB');
    const { starts } = resolveClaims({
      editor: ed,
      first: 0,
      last: 3,
      plugins: [pluginA, pluginB],
      docRev: 0,
    });
    assert.deepEqual(starts, new Map([[1, { name: 'pluginA', span: 1, key: 'pluginA:0:1', firstIdx: 1 }]]));
  });

  test('4. a 2x2 table subtree spans exactly 11 entries', () => {
    const ed = buildTableDoc();
    assert.equal(ed.blockCount(), 13, 'sanity: "x" + 11-entry table subtree + "y"');
    const { starts, covered, windowFirst } = resolveClaims({
      editor: ed,
      first: 0,
      last: 13,
      plugins: [tableFakePlugin()],
      docRev: 0,
    });
    assert.equal(windowFirst, 0);
    assert.deepEqual(starts, new Map([[1, { name: 'table', span: 11, key: 'table:0:1', firstIdx: 1 }]]));
    assert.deepEqual(covered, consecutive(1, 11));
  });

  test('5. forward windowing: a visible range ending mid-table still claims the full span', () => {
    const ed = buildTableDoc();
    // last=4 cuts right after the first CELL (idx 3), before its own
    // duplicate PARAGRAPH (idx 4) — the resolver must extend forward.
    const { starts, covered, windowFirst, entries } = resolveClaims({
      editor: ed,
      first: 0,
      last: 4,
      plugins: [tableFakePlugin()],
      docRev: 0,
    });
    assert.equal(windowFirst, 0);
    assert.deepEqual(starts, new Map([[1, { name: 'table', span: 11, key: 'table:0:1', firstIdx: 1 }]]));
    assert.deepEqual(covered, consecutive(1, 11));
    assert.equal(entries.length, 13, 'resolver extended the window to see the whole table');
  });

  test('6. backward windowing: first landing on a depth-2 CELL walks back to the TABLE start', () => {
    const ed = new TpwEditor();
    ed.insertTable(0, 2, 2, 1, 0); // table sits at the very start of the doc
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    assert.equal(ed.blocks(2, 3)[0].depth, 2, 'sanity: idx 2 is a depth-2 CELL');

    const { starts, covered, windowFirst } = resolveClaims({
      editor: ed,
      first: 2,
      last: 4,
      plugins: [tableFakePlugin()],
      docRev: 0,
    });
    assert.equal(windowFirst, 0, 'walked back to the TABLE entry itself (depth 0)');
    assert.deepEqual(starts, new Map([[0, { name: 'table', span: 11, key: 'table:0:0', firstIdx: 0 }]]));
    assert.deepEqual(covered, consecutive(0, 11));
  });

  test('7. a claim demanding more than the cap is declined and the resolver terminates', () => {
    const ed = new TpwEditor();
    ed.load(Array.from({ length: 10 }, (_, i) => `p${i}`).join('\n'), 1);
    assert.equal(ed.blockCount(), 10);
    const cap = 5;
    const { starts, covered } = resolveClaims({
      editor: ed,
      first: 0,
      last: 1,
      plugins: [greedyPlugin('greedy', cap + 1)],
      docRev: 0,
      cap,
    });
    assert.deepEqual(starts, new Map());
    assert.deepEqual(covered, new Set());
  });

  test('8. claims never overlap: spanOne is never offered indices already covered by an earlier table claim', () => {
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    // Fill cell (row0,col1) with 'WIDGET' so spanOne WOULD match it if it were
    // ever given the chance — makes the "never offered" assertion meaningful.
    const cellStart = ed.lineStarts[2];
    ed.applyEdit(cellStart, cellStart, 'WIDGET', 1, 0);

    const { calls, plugin: spiedSpanOne } = spy(spanOnePlugin());
    const { starts, covered } = resolveClaims({
      editor: ed,
      first: 0,
      last: ed.blockCount(),
      plugins: [tableFakePlugin(), spiedSpanOne], // table registered first
      docRev: 0,
    });

    assert.deepEqual(starts, new Map([[1, { name: 'table', span: 11, key: 'table:0:1', firstIdx: 1 }]]));
    assert.deepEqual(covered, consecutive(1, 11));
    assert.deepEqual(calls, [0, 12], 'spanOne was only ever asked about the two uncovered entries');
  });

  test('9. an oversized "need more" sentinel does not pre-decline a claim that resolves small once more entries are fetched', () => {
    const ed = new TpwEditor();
    // 'LATE' at entry 0, plus 19 plain paragraphs so lateBloomerPlugin has
    // somewhere to fetch into and only ever engages at index 0.
    ed.load(['LATE', ...Array.from({ length: 19 }, (_, i) => `p${i}`)].join('\n'), 1);
    assert.equal(ed.blockCount(), 20);
    const cap = 8;
    // readyAt=6 is deliberately < cap=8: the true span must resolve WITHIN
    // the cap-bounded lookahead, not merely because a single 64-entry fetch
    // happened to reach the end of this (small) test document.
    const { starts, covered } = resolveClaims({
      editor: ed,
      first: 0,
      last: 1, // narrow initial window forces extension
      plugins: [lateBloomerPlugin('late', 5, 6)], // true span 5 revealed once >=6 entries visible
      docRev: 0,
      cap,
    });
    assert.deepEqual(starts, new Map([[0, { name: 'late', span: 5, key: 'late:0:0', firstIdx: 0 }]]));
    assert.deepEqual(covered, consecutive(0, 5));
  });

  test('10. a plugin that never settles is declined with fetch work bounded by cap, not document size', () => {
    const ed = new TpwEditor();
    // 'NEVER' at entry 0, plus 199 plain paragraphs — big enough that an
    // O(document) regression here would be unmistakable (200 vs. a bound
    // well under 100).
    ed.load(['NEVER', ...Array.from({ length: 199 }, (_, i) => `p${i}`)].join('\n'), 1);
    assert.equal(ed.blockCount(), 200);

    const cap = 8;
    const initialWindow = 1; // first=0, last=1
    // `proxy.fetched` is a live getter — read it AFTER resolveClaims runs,
    // never destructured early (that would just snapshot 0).
    const proxy = countingEditor(ed);
    const { starts, covered } = resolveClaims({
      editor: proxy.editor,
      first: 0,
      last: initialWindow,
      plugins: [neverSettlesPlugin('never')],
      docRev: 0,
      cap,
    });

    assert.deepEqual(starts, new Map());
    assert.deepEqual(covered, new Set());
    // Bound: initial window + cap-bounded lookahead + one chunk of slack
    // (the fetch that pushes the lookahead past cap still completes).
    const bound = initialWindow + cap + 64;
    assert.ok(proxy.fetched <= bound, `fetched ${proxy.fetched} entries, expected <= ${bound} (not O(document)'s 200)`);
  });

  // Regression: every fake plugin in this file signals "need more" with an
  // over-long span, so the fit test alone (`i + span > entries.length`) was
  // enough to drive forward extension and these tests all passed. The REAL
  // table plugin cannot do that -- tableModel measures what it can see, so a
  // window cut mid-table yields span === entries.length - i, which FITS. The
  // resolver accepted that truncated claim and left the rest of the table
  // unclaimed, which is what put phantom caret stops (and stray a11y mirror
  // rows) inside a rendered island. Driven with the production match() rather
  // than a fake precisely because the fakes are what hid this.
  test('16. the REAL table plugin: a window ending mid-table still claims the whole subtree', () => {
    const ed = buildTableDoc();
    const plugins = [{ name: 'table', widgets: { match: realTableMatch } }];
    const count = ed.blockCount();
    const full = consecutive(1, 11); // the table subtree, entries [1, 12)

    // Every window edge that cuts the table, plus the ones that don't.
    for (let last = 2; last <= count; last++) {
      const { starts, covered } = resolveClaims({ editor: ed, first: 0, last, plugins, docRev: 0 });
      assert.equal(starts.get(1)?.span, 11, `window [0,${last}) must resolve the table's full span`);
      for (const idx of full) {
        assert.ok(covered.has(idx), `window [0,${last}) left entry ${idx} of the table unclaimed`);
      }
    }
  });

  // The other half of the `incomplete` contract: it must not turn a table
  // that genuinely ends at the last entry into a decline. The walk runs off
  // the end of `entries` there too, so `incomplete` is true, but the document
  // has nothing more to fetch and the measured span is exact.
  test('17. the REAL table plugin: a table at the very end of the document is still claimed', () => {
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    const plugins = [{ name: 'table', widgets: { match: realTableMatch } }];
    const count = ed.blockCount();

    const { starts, covered } = resolveClaims({ editor: ed, first: 0, last: count, plugins, docRev: 0 });
    assert.equal(starts.get(1)?.span, count - 1, 'claim runs to the last entry');
    for (let idx = 1; idx < count; idx++) assert.ok(covered.has(idx), `entry ${idx} unclaimed`);
  });

  // Fold-in fix: neither existing fake models the REAL table plugin's honest
  // shape -- `incomplete: j >= entries.length` with span EXACTLY what's been
  // seen (table-model.js), never an oversized "need more" placeholder like
  // greedyPlugin/lateBloomerPlugin/neverSettlesPlugin above. That distinction
  // matters here: a small custom cap makes `entries.length - i` land EXACTLY
  // on `cap` on the very first match() call (no extension needed to
  // reproduce it), which is precisely what let a truncated, still-incomplete
  // claim slip past both `span > cap` (false: equal, not greater) and
  // `i + span > entries.length` (false: span was set to exactly fill it) --
  // the real-world trigger was a >=1024-entry table whose chunked (64-entry)
  // extension fetches happened to land the same way.
  test('18. an `incomplete` claim whose span lands exactly on cap is declined, not accepted truncated', () => {
    const ed = new TpwEditor();
    ed.load(['INCOMPLETE', ...Array.from({ length: 10 }, (_, i) => `p${i}`)].join('\n'), 1);
    const cap = 4;
    assert.ok(ed.blockCount() > cap, 'sanity: more document exists past the window below');

    const honestIncomplete = {
      name: 'honest',
      widgets: {
        match(entries, i) {
          if (!entries[i] || entries[i].text !== 'INCOMPLETE') return null;
          return { span: entries.length - i, incomplete: true }; // honest lower bound, never oversized
        },
      },
    };

    // first=0, last=cap: entries.length === cap exactly on the first (and
    // only) match() call -- the extension loop's own `entries.length - i < cap`
    // guard is already false, so it never even runs.
    const { starts, covered } = resolveClaims({
      editor: ed,
      first: 0,
      last: cap,
      plugins: [honestIncomplete],
      docRev: 0,
      cap,
    });

    assert.deepEqual(starts, new Map(), 'must be declined -- accepting it would claim only a prefix of the table');
    assert.deepEqual(covered, new Set());
  });

  // Companion: the SAME exact-cap alignment, but the document truly ends
  // there (no more entries past the window) -- the decline must NOT fire,
  // same exception test 17 pins for the real plugin.
  test('19. [supplementary] an `incomplete` claim landing exactly on cap IS accepted when the document also ends there', () => {
    const ed = new TpwEditor();
    ed.load('INCOMPLETE', 1); // a single block -- blockCount() === 1
    const cap = 1;
    assert.equal(ed.blockCount(), cap, 'sanity: the document ends exactly at the window/cap boundary too');

    const honestIncomplete = {
      name: 'honest',
      widgets: {
        match(entries, i) {
          if (!entries[i] || entries[i].text !== 'INCOMPLETE') return null;
          return { span: entries.length - i, incomplete: true };
        },
      },
    };

    const { starts, covered } = resolveClaims({
      editor: ed,
      first: 0,
      last: cap,
      plugins: [honestIncomplete],
      docRev: 0,
      cap,
    });

    assert.equal(starts.get(0)?.span, 1, 'accepted -- there is no more document to have extended into');
    assert.deepEqual(covered, new Set([0]));
  });
});
