// node --test suite for web/src/plugins/math-widget.js (Task 9) -- the pure
// helpers only (MATH_RE/matchMath/commitMathSource) plus the toolbar item's
// run(), per the brief: "DOM shell stays thin; every position computation a
// test can pin down lives in exported pure functions ... DOM interactions
// are browser-verified in Task 12." No `document`/DOM is touched anywhere in
// this file (mirrors table-widget.test.mjs's own scope split).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor } from '../src/mock-editor.js';
import { PARAGRAPH, CODE, H1 } from '../src/canvas/layout.js';
import { blockContentStart } from '../src/view.js';
import { MATH_RE, matchMath, commitMathSource, mathWidget } from '../src/plugins/math-widget.js';

// "before" + a math paragraph (text "$$" + inner + "$$") + "after" -- gives
// every test a non-doc-start, non-doc-end entryIdx (1) so base position math
// is meaningfully derived, not a degenerate 0 case.
function buildMathDoc(inner) {
  const ed = new TpwEditor();
  ed.load(`before\n$$${inner}$$\nafter`, 1);
  return ed;
}

// "Recording fake view" (table-widget.test.mjs's term): a fake view layered
// over the REAL mock editor so blockContentStart resolves real bisection
// results. `applyEdit` is always recorded; `delegate: true` additionally
// applies each call for real against the same `ed` (used wherever a test
// asserts the doc's actual resulting text, not just the recorded args).
// `sel`/`setCaret` are here (unlike table-widget.test.mjs's helper) because
// the toolbar's run(view) reads/moves the caret; commitMathSource never
// touches either, so their presence is harmless for those tests.
function recordingView(ed, authorId, { withNotifyChange = false, delegate = false, head = 0 } = {}) {
  const calls = [];
  const realApplyEdit = ed.applyEdit.bind(ed);
  ed.applyEdit = (...args) => {
    calls.push(args);
    if (delegate) return realApplyEdit(...args);
  };
  const view = {
    editor: ed,
    authorId: () => authorId,
    sel: { anchor: head, head },
    refreshCalls: 0,
    refresh() {
      view.refreshCalls++;
    },
    setCaretCalls: [],
    setCaret(pos) {
      view.setCaretCalls.push(pos);
      view.sel = { anchor: pos, head: pos };
    },
  };
  if (withNotifyChange) {
    view.notifyChangeCalls = [];
    view.notifyChange = (kind) => view.notifyChangeCalls.push(kind);
  }
  return { view, calls };
}

describe('math-widget: MATH_RE', () => {
  test('anchored $$...$$ capture, including an empty inner', () => {
    const m = MATH_RE.exec('$$x^2$$');
    assert.equal(m[0], '$$x^2$$');
    assert.equal(m[1], 'x^2');
    assert.equal(MATH_RE.exec('$$$$')[1], '', 'empty inner captured as an empty string');
    assert.equal(MATH_RE.test('a $$x$$'), false, 'anchored at the start -- leading prose declines');
    assert.equal(MATH_RE.test('$$x$$ b'), false, 'anchored at the end -- trailing prose declines');
  });
});

describe('math-widget: matchMath', () => {
  test('1. a PARAGRAPH matching $$...$$ -> {span: 1}', () => {
    const ed = buildMathDoc('x^2');
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(entries[1].kind, PARAGRAPH, 'sanity: entry 1 is the math paragraph');
    assert.deepEqual(matchMath(entries, 1), { span: 1 });
  });

  test('2. empty inner ($$$$) still matches -- {span: 1}', () => {
    const ed = buildMathDoc('');
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(entries[1].text, '$$$$');
    assert.deepEqual(matchMath(entries, 1), { span: 1 });
  });

  test('3. a CODE-kind entry with the identical text never matches (kind gating)', () => {
    const ed = buildMathDoc('x^2');
    ed.setBlockKind(ed.lineStarts[1], ed.lineStarts[1], CODE, 1, 0);
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(entries[1].kind, CODE, 'sanity: line 1 is now CODE');
    assert.equal(entries[1].text, '$$x^2$$', 'sanity: text unchanged by the kind flip');
    assert.equal(matchMath(entries, 1), null);
  });

  test('4. [supplementary] any other non-PARAGRAPH kind (H1) also declines', () => {
    const ed = buildMathDoc('x^2');
    ed.setBlockKind(ed.lineStarts[1], ed.lineStarts[1], H1, 1, 0);
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(entries[1].kind, H1);
    assert.equal(matchMath(entries, 1), null);
  });

  test('5. leading prose before the delimiters declines (regex anchored at ^)', () => {
    const ed = new TpwEditor();
    ed.load('before\na $$x$$\nafter', 1);
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(entries[1].text, 'a $$x$$');
    assert.equal(matchMath(entries, 1), null);
  });

  test('6. [supplementary] trailing prose after the delimiters declines (regex anchored at $)', () => {
    const ed = new TpwEditor();
    ed.load('before\n$$x$$ b\nafter', 1);
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(entries[1].text, '$$x$$ b');
    assert.equal(matchMath(entries, 1), null);
  });

  test('7. [supplementary] out-of-range i (entries[i] undefined) -> null, never throws', () => {
    const ed = buildMathDoc('x');
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(matchMath(entries, entries.length), null);
  });
});

describe('math-widget: commitMathSource', () => {
  test('1. exact derived applyEdit args (x^2 -> x^3): base = blockContentStart + 2, delta from textDelta', () => {
    const ed = buildMathDoc('x^2');
    const base = blockContentStart(ed, 1); // pre-edit content start (the paragraph's own leading '$')
    const { view, calls } = recordingView(ed, 7);

    commitMathSource(view, 1, 'x^2', 'x^3');

    assert.equal(calls.length, 1, 'exactly one applyEdit call');
    const [from, to, insert, authorId, timeMs, marks] = calls[0];
    // delta = textDelta('x^2', 'x^3') = {from:2, to:3, insert:'3'} (shared
    // prefix "x^" length 2, no shared suffix: '2' vs '3' differ at the last
    // char). Inner starts at base+2 (past the leading '$$'), so applyEdit's
    // own [from, to) = (base+2+2, base+2+3) = (base+4, base+5) -- the
    // brief's own literal numbers.
    assert.equal(from, base + 4, 'from = base + 2 (past "$$") + delta.from (2)');
    assert.equal(to, base + 5, 'to = base + 2 + delta.to (3)');
    assert.equal(insert, '3');
    assert.equal(authorId, 7, 'view.authorId() passed through');
    assert.equal(typeof timeMs, 'number');
    assert.equal(marks, -1, 'marks sentinel: inherit from the position left of the insertion');
    assert.equal(view.refreshCalls, 1, 'refresh() always runs');
  });

  test('2. notifyChange("edit") fires additionally when available; refresh() still always runs', () => {
    const ed = buildMathDoc('x^2');
    const { view, calls } = recordingView(ed, 7, { withNotifyChange: true });

    commitMathSource(view, 1, 'x^2', 'x^3');

    assert.equal(calls.length, 1);
    assert.equal(view.refreshCalls, 1, 'refresh() still runs even though notifyChange is also available');
    assert.deepEqual(view.notifyChangeCalls, ['edit'], 'notifyChange("edit") ALSO fires, additively');
  });

  test('3. no-op (identical oldInner/newInner): returns null, no applyEdit, no refresh/notifyChange', () => {
    const ed = buildMathDoc('x^2');
    const { view, calls } = recordingView(ed, 7, { withNotifyChange: true });

    const result = commitMathSource(view, 1, 'x^2', 'x^2');

    assert.equal(result, null);
    assert.equal(calls.length, 0, 'a true no-op never touches the editor');
    assert.equal(view.refreshCalls, 0);
    assert.deepEqual(view.notifyChangeCalls, []);
  });

  test('4. empty inner ($$$$): base is blockContentStart alone -- the block is never actually empty (it always contains at least "$$$$"), so no emptyCellInsertPos-style second branch is needed', () => {
    const ed = buildMathDoc(''); // "before\n$$$$\nafter"
    const base = blockContentStart(ed, 1);
    const { view, calls } = recordingView(ed, 3, { delegate: true });

    const newCaret = commitMathSource(view, 1, '', 'z');

    assert.equal(calls.length, 1);
    const [from, to, insert] = calls[0];
    assert.equal(from, base + 2, 'no shared prefix/suffix: from = base + 2 + 0');
    assert.equal(to, base + 2);
    assert.equal(insert, 'z');
    assert.equal(newCaret, base + 3, 'newCaret lands right after the inserted char');
    assert.equal(ed.text(0, ed.len()), 'before\n$$z$$\nafter', 'doc ends up correct end-to-end, delimiters untouched');
  });
});

describe('math-widget: mathWidget()', () => {
  test('1. shape: {name, widgets:{match, create}, toolbarItems:[{id, label, run}]}', () => {
    const plugin = mathWidget();
    assert.equal(plugin.name, 'math-widget');
    assert.equal(plugin.widgets.match, matchMath, 'match is the same exported pure function');
    assert.equal(typeof plugin.widgets.create, 'function');
    assert.equal(plugin.toolbarItems.length, 1);
    const item = plugin.toolbarItems[0];
    assert.equal(item.id, 'insert-math');
    assert.equal(item.label, '∑ Math');
    assert.equal(typeof item.run, 'function');
  });

  test('2. toolbarItems[0].run(view) delegates to insertBlockLine("$$E = mc^2$$") -- exact resulting doc text, no stray empty block', () => {
    const ed = new TpwEditor();
    ed.load('before', 1);
    const head = ed.len(); // caret at the end of "before" (doc end)
    const { view, calls } = recordingView(ed, 4, { delegate: true, head, withNotifyChange: true });

    mathWidget().toolbarItems[0].run(view);

    assert.equal(calls.length, 1, 'exactly one applyEdit call');
    const [from, to, insert, authorId, timeMs, marks] = calls[0];
    assert.equal(from, head, 'inserted at the caret, nothing before it disturbed');
    assert.equal(to, head, 'pure insertion, nothing replaced');
    // insertBlockLine (Task 12): leading '\n' added (doc end is not already
    // a boundary on the mock's char before it), trailing OMITTED (head is
    // doc end -- adding one would leave a stray empty final block, the
    // Task 9 review finding this now fixes).
    assert.equal(insert, '\n$$E = mc^2$$');
    assert.equal(authorId, 4);
    assert.equal(typeof timeMs, 'number');
    assert.equal(marks, -1);
    assert.equal(ed.text(0, ed.len()), 'before\n$$E = mc^2$$', 'exact resulting doc text -- no trailing empty block');
    assert.deepEqual(
      ed.blocks(0, ed.blockCount()).map((e) => e.text),
      ['before', '$$E = mc^2$$'],
      'exactly two blocks -- no stray empty one',
    );
    assert.deepEqual(view.setCaretCalls, [head + insert.length], 'caret lands right after the inserted text');
    assert.equal(view.refreshCalls, 1);
    assert.deepEqual(view.notifyChangeCalls, ['block']);
  });
});
