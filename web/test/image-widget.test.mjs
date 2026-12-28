// node --test suite for web/src/plugins/image-widget.js (Task 10) -- the pure
// helpers only (IMAGE_RE/parseImagePattern/serializeImagePattern/matchImage/
// commitImageWidth/safeImageSrc) plus the toolbar item's run(), per the
// brief: "DOM shell stays thin; every position computation a test can pin
// down lives in exported pure functions ... DOM interactions are
// browser-verified in Task 12." No `document`/DOM is touched anywhere in
// this file (mirrors table-widget.test.mjs/math-widget.test.mjs's own scope
// split).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor } from '../src/mock-editor.js';
import { PARAGRAPH, CODE, H1 } from '../src/canvas/layout.js';
import { blockContentStart } from '../src/view.js';
import {
  IMAGE_RE,
  parseImagePattern,
  serializeImagePattern,
  imageDelta,
  matchImage,
  commitImageWidth,
  safeImageSrc,
  imageWidget,
} from '../src/plugins/image-widget.js';
import { parseImageText } from '../src/clipboard-ir.js';

// "before" + an image paragraph + "after" -- gives every test a non-doc-start,
// non-doc-end entryIdx (1), same fixture shape as math-widget.test.mjs's
// buildMathDoc().
function buildImageDoc(pattern) {
  const ed = new TpwEditor();
  ed.load(`before\n${pattern}\nafter`, 1);
  return ed;
}

// "Recording fake view" (table-widget.test.mjs's term, reused verbatim by
// math-widget.test.mjs): a fake view layered over the REAL mock editor so
// blockContentStart resolves real bisection results. `applyEdit` is always
// recorded; `delegate: true` additionally applies each call for real against
// the same `ed` (used wherever a test asserts the doc's actual resulting
// text, not just the recorded args). `sel`/`setCaret` are here (as in
// math-widget.test.mjs) because the toolbar's run(view) reads/moves the
// caret; commitImageWidth never touches either, so their presence is
// harmless for those tests.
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

describe('image-widget: IMAGE_RE', () => {
  test('captures alt, src, and an optional width', () => {
    let m = IMAGE_RE.exec('![a](b)');
    assert.equal(m[1], 'a');
    assert.equal(m[2], 'b');
    assert.equal(m[3], undefined, 'no width capture when the pattern has no "=N" suffix');

    m = IMAGE_RE.exec('![a](b =300)');
    assert.equal(m[1], 'a');
    assert.equal(m[2], 'b');
    assert.equal(m[3], '300');
  });

  test('anchored at both ends -- leading/trailing prose declines', () => {
    assert.equal(IMAGE_RE.test('x ![a](b)'), false);
    assert.equal(IMAGE_RE.test('![a](b) x'), false);
  });

  test('src excludes ")" and whitespace -- "![a](b c)" never matches', () => {
    assert.equal(IMAGE_RE.test('![a](b c)'), false);
  });
});

describe('image-widget: parseImagePattern / serializeImagePattern', () => {
  test('1. round-trip: no width -- the width key is absent, not width:undefined', () => {
    const parsed = parseImagePattern('![a](b)');
    assert.deepEqual(parsed, { alt: 'a', src: 'b' });
    assert.equal('width' in parsed, false, 'omitted entirely, not present-with-undefined');
    assert.equal(serializeImagePattern(parsed), '![a](b)');
  });

  test('2. round-trip: with width', () => {
    const parsed = parseImagePattern('![a](b =300)');
    assert.deepEqual(parsed, { alt: 'a', src: 'b', width: 300 });
    assert.equal(serializeImagePattern(parsed), '![a](b =300)');
  });

  test('3. round-trip: empty alt', () => {
    const parsed = parseImagePattern('![](b)');
    assert.deepEqual(parsed, { alt: '', src: 'b' });
    assert.equal(serializeImagePattern(parsed), '![](b)');
  });

  test('4. parse "=0" yields width 0 -- a real property, not treated as absent', () => {
    const parsed = parseImagePattern('![a](b =0)');
    assert.deepEqual(parsed, { alt: 'a', src: 'b', width: 0 });
    assert.equal('width' in parsed, true);
  });

  test('5. serialize omits width < 1 (0, negative, null, undefined all omitted)', () => {
    assert.equal(serializeImagePattern({ alt: 'a', src: 'b', width: 0 }), '![a](b)');
    assert.equal(serializeImagePattern({ alt: 'a', src: 'b', width: -5 }), '![a](b)');
    assert.equal(serializeImagePattern({ alt: 'a', src: 'b', width: null }), '![a](b)');
    assert.equal(serializeImagePattern({ alt: 'a', src: 'b' }), '![a](b)', 'width key absent entirely');
  });

  test('6. [supplementary] serialize rounds a fractional width >= 1 -- IMAGE_RE\'s width group is \\d+ (integer digits only), so a fraction must never leak into the serialized text', () => {
    assert.equal(serializeImagePattern({ alt: 'a', src: 'b', width: 45.6 }), '![a](b =46)');
    // The >=1 threshold is checked on the RAW value, before rounding -- 0.9
    // stays omitted rather than rounding up to 1 first.
    assert.equal(serializeImagePattern({ alt: 'a', src: 'b', width: 0.9 }), '![a](b)');
  });

  test('of two widths set at once the last one counts, and the next change leaves one', () => {
    const both = '![a](b =124 =248)';
    assert.deepEqual(parseImagePattern(both), { alt: 'a', src: 'b', width: 248 });
    assert.deepEqual(parseImageText(both), { alt: 'a', src: 'b', width: 248 });
    const change = (text, to) => {
      const d = imageDelta(text, to);
      return d && text.slice(0, d.from) + d.insert + text.slice(d.to);
    };
    assert.equal(change(both, { width: 100 }), '![a](b =100)');
    assert.equal(change(both, { width: undefined }), '![a](b)');
    assert.equal(change(both, { alt: 'c' }), '![c](b =248)');
  });

  test('a width is replaced whole, so that two at once cannot mix their digits', () => {
    assert.deepEqual(imageDelta('![a](b =124)', { width: 128 }), { from: 6, to: 11, insert: ' =128' });
    assert.deepEqual(imageDelta('![a](b)', { width: 128 }), { from: 6, to: 6, insert: ' =128' });
    assert.deepEqual(imageDelta('![a](b =128)', { width: undefined }), { from: 6, to: 11, insert: '' });
    assert.equal(imageDelta('![a](b =128)', { width: 128 }), null);
    assert.deepEqual(imageDelta('![a](b =124 =128)', { width: 128 }), { from: 6, to: 16, insert: ' =128' });
    assert.equal(imageDelta('no image', { width: 128 }), null);
  });

  test('7. reject: space in src (![a](b c))', () => {
    assert.equal(parseImagePattern('![a](b c)'), null);
  });

  test('8. reject: leading prose before the pattern', () => {
    assert.equal(parseImagePattern('x ![a](b)'), null);
  });

  test('9. [supplementary] reject: trailing prose after the pattern', () => {
    assert.equal(parseImagePattern('![a](b) x'), null);
  });
});

describe('image-widget: matchImage', () => {
  test('1. a PARAGRAPH matching the image pattern -> {span: 1}', () => {
    const ed = buildImageDoc('![a](b)');
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(entries[1].kind, PARAGRAPH, 'sanity: entry 1 is the image paragraph');
    assert.deepEqual(matchImage(entries, 1), { span: 1 });
  });

  test('2. a PARAGRAPH matching the image pattern with a width -> {span: 1}', () => {
    const ed = buildImageDoc('![a](b =300)');
    const entries = ed.blocks(0, ed.blockCount());
    assert.deepEqual(matchImage(entries, 1), { span: 1 });
  });

  test('3. a CODE-kind entry with the identical text never matches (kind gating)', () => {
    const ed = buildImageDoc('![a](b)');
    ed.setBlockKind(ed.lineStarts[1], ed.lineStarts[1], CODE, 1, 0);
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(entries[1].kind, CODE, 'sanity: line 1 is now CODE');
    assert.equal(entries[1].text, '![a](b)', 'sanity: text unchanged by the kind flip');
    assert.equal(matchImage(entries, 1), null);
  });

  test('4. [supplementary] any other non-PARAGRAPH kind (H1) also declines', () => {
    const ed = buildImageDoc('![a](b)');
    ed.setBlockKind(ed.lineStarts[1], ed.lineStarts[1], H1, 1, 0);
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(entries[1].kind, H1);
    assert.equal(matchImage(entries, 1), null);
  });

  test('5. a non-matching PARAGRAPH (plain text) -> null', () => {
    const ed = buildImageDoc('just some text');
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(matchImage(entries, 1), null);
  });

  test('6. [supplementary] out-of-range i (entries[i] undefined) -> null, never throws', () => {
    const ed = buildImageDoc('![a](b)');
    const entries = ed.blocks(0, ed.blockCount());
    assert.equal(matchImage(entries, entries.length), null);
  });
});

describe('image-widget: commitImageWidth', () => {
  test('1. add a width where none existed: one applyEdit at the derived insertion point; refresh() always runs', () => {
    const ed = buildImageDoc('![a](b)');
    const base = blockContentStart(ed, 1); // pre-edit content start (the paragraph's own leading '!')
    const { view, calls } = recordingView(ed, 7);

    const newCaret = commitImageWidth(view, 1, '![a](b)', 300);

    assert.equal(calls.length, 1, 'exactly one applyEdit call');
    const [from, to, insert, authorId, timeMs, marks] = calls[0];
    // textDelta('![a](b)', '![a](b =300)') = {from:6, to:6, insert:' =300'}
    // (verified directly against table-model.js's textDelta) -- a pure
    // insertion right before the closing ')'.
    assert.equal(from, base + 6, 'from = base + delta.from (6)');
    assert.equal(to, base + 6, 'to = base + delta.to (6): nothing deleted, a pure insertion');
    assert.equal(insert, ' =300');
    assert.equal(authorId, 7, 'view.authorId() passed through');
    assert.equal(typeof timeMs, 'number');
    assert.equal(marks, -1, 'marks sentinel: inherit from the position left of the insertion');
    assert.equal(newCaret, base + 6 + 5, 'newCaret lands right after the inserted " =300"');
    assert.equal(view.refreshCalls, 1, 'refresh() always runs (drives paint + onChange)');
  });

  test('2. notifyChange("edit") fires additionally when available; refresh() still always runs', () => {
    const ed = buildImageDoc('![a](b)');
    const { view, calls } = recordingView(ed, 7, { withNotifyChange: true });

    commitImageWidth(view, 1, '![a](b)', 300);

    assert.equal(calls.length, 1);
    // Review fix wave precedent (table-widget.js/math-widget.js): refresh()
    // must fire regardless of notifyChange's availability -- it's the
    // separate, additive contract plugin onTransaction hooks rely on.
    assert.equal(view.refreshCalls, 1, 'refresh() still runs even though notifyChange is also available');
    assert.deepEqual(view.notifyChangeCalls, ['edit'], 'notifyChange("edit") ALSO fires, additively');
  });

  test('3. no-op (committing the width the text already has): returns null, no applyEdit, no refresh/notifyChange', () => {
    const ed = buildImageDoc('![a](b =300)');
    const { view, calls } = recordingView(ed, 7, { withNotifyChange: true });

    const result = commitImageWidth(view, 1, '![a](b =300)', 300);

    assert.equal(result, null);
    assert.equal(calls.length, 0, 'a true no-op never touches the editor');
    assert.equal(view.refreshCalls, 0);
    assert.deepEqual(view.notifyChangeCalls, []);
  });

  test('4. width below 40 clamps to the minimum', () => {
    const ed = buildImageDoc('![a](b)');
    const base = blockContentStart(ed, 1);
    const { view, calls } = recordingView(ed, 7, { delegate: true });

    commitImageWidth(view, 1, '![a](b)', 5);

    assert.equal(calls.length, 1);
    const [from, to, insert] = calls[0];
    assert.equal(from, base + 6);
    assert.equal(to, base + 6);
    assert.equal(insert, ' =40', 'clamped to the 40 minimum, not the requested 5');
    assert.equal(ed.text(0, ed.len()), 'before\n![a](b =40)\nafter');
  });

  test('5. a fractional width rounds', () => {
    const ed = buildImageDoc('![a](b)');
    const base = blockContentStart(ed, 1);
    const { view, calls } = recordingView(ed, 7);

    commitImageWidth(view, 1, '![a](b)', 45.6);

    assert.equal(calls.length, 1);
    const [from, to, insert] = calls[0];
    assert.equal(from, base + 6);
    assert.equal(to, base + 6);
    assert.equal(insert, ' =46', 'Math.round(45.6) = 46');
  });

  test('6. replacing an existing width: minimal diff touches only the digits, not the whole pattern', () => {
    const ed = buildImageDoc('![a](b =300)');
    const base = blockContentStart(ed, 1);
    const { view, calls } = recordingView(ed, 7, { delegate: true });

    const newCaret = commitImageWidth(view, 1, '![a](b =300)', 45);

    assert.equal(calls.length, 1);
    const [from, to, insert] = calls[0];
    // textDelta('![a](b =300)', '![a](b =45)') = {from:8, to:11, insert:'45'}
    assert.equal(from, base + 8);
    assert.equal(to, base + 11);
    assert.equal(insert, '45');
    assert.equal(newCaret, base + 8 + 2);
    assert.equal(ed.text(0, ed.len()), 'before\n![a](b =45)\nafter');
  });

  test('7. [supplementary] parse "=0" then commit that width back: clamps to 40 -- minimal diff finds just the one changed digit', () => {
    const ed = buildImageDoc('![a](b =0)');
    const base = blockContentStart(ed, 1);
    const { view, calls } = recordingView(ed, 7, { delegate: true });

    const parsed = parseImagePattern('![a](b =0)');
    assert.equal(parsed.width, 0, 'sanity: parse of "=0" is a real 0, not omitted');

    commitImageWidth(view, 1, '![a](b =0)', parsed.width);

    assert.equal(calls.length, 1);
    const [from, to, insert] = calls[0];
    // textDelta('![a](b =0)', '![a](b =40)') = {from:8, to:8, insert:'4'} --
    // the trailing '0)' is a shared suffix between old and new, so the
    // minimal diff is a pure insertion of '4' right before it, not a
    // replace of the whole digit run (verified directly against
    // table-model.js's textDelta).
    assert.equal(from, base + 8);
    assert.equal(to, base + 8);
    assert.equal(insert, '4');
    assert.equal(ed.text(0, ed.len()), 'before\n![a](b =40)\nafter');
  });

  test('8. [supplementary] defensive: oldText that does not match the image pattern -> null, never throws', () => {
    const ed = buildImageDoc('plain text, not an image');
    const { view, calls } = recordingView(ed, 7, { withNotifyChange: true });

    const result = commitImageWidth(view, 1, 'plain text, not an image', 300);

    assert.equal(result, null);
    assert.equal(calls.length, 0);
    assert.equal(view.refreshCalls, 0);
  });
});

describe('image-widget: safeImageSrc (security gate)', () => {
  const BASE = 'http://localhost/doc';

  test('1. http: allowed, returns the original src unchanged', () => {
    assert.equal(safeImageSrc('http://example.com/a.png', BASE), 'http://example.com/a.png');
  });

  test('2. https: allowed', () => {
    assert.equal(safeImageSrc('https://example.com/a.png', BASE), 'https://example.com/a.png');
  });

  test('3. data:image/svg+xml,... allowed', () => {
    const src = 'data:image/svg+xml,%3Csvg%2F%3E';
    assert.equal(safeImageSrc(src, BASE), src);
  });

  test('4. [supplementary] data:image/png;base64,... allowed', () => {
    const src = 'data:image/png;base64,AAAA';
    assert.equal(safeImageSrc(src, BASE), src);
  });

  test('5. javascript: rejected -- never loaded, regardless of payload', () => {
    assert.equal(safeImageSrc('javascript:alert(1)', BASE), null);
  });

  test('6. data:text/html,... rejected -- data: alone is not enough, the mime must be image/*', () => {
    assert.equal(safeImageSrc('data:text/html,<script>alert(1)</script>', BASE), null);
  });

  test('7. unparseable src -> null (catch branch), never throws', () => {
    assert.equal(safeImageSrc('http://', BASE), null);
  });

  test('8. [supplementary] relative src resolved against an http(s) base is allowed; the ORIGINAL relative src is returned, not the resolved absolute URL', () => {
    assert.equal(safeImageSrc('photo.png', 'https://example.com/doc'), 'photo.png');
  });

  test('9. [supplementary] a relative src cannot even be resolved against a non-special base (javascript:/data:) -- new URL itself throws, caught -> null', () => {
    assert.equal(safeImageSrc('x.png', 'javascript:void(0)'), null);
  });

  test('10. [supplementary] data: mime check is case-insensitive', () => {
    const src = 'data:IMAGE/PNG;base64,AAAA';
    assert.equal(safeImageSrc(src, BASE), src);
  });
});

describe('image-widget: imageWidget()', () => {
  test('1. shape: {name, widgets:{match, create}, toolbarItems:[{id, label, run}]}', () => {
    const plugin = imageWidget();
    assert.equal(plugin.name, 'image-widget');
    assert.equal(plugin.widgets.match, matchImage, 'match is the same exported pure function');
    assert.equal(typeof plugin.widgets.create, 'function');
    assert.equal(plugin.toolbarItems.length, 1);
    const item = plugin.toolbarItems[0];
    assert.equal(item.id, 'insert-image');
    assert.equal(item.label, '🖼 Image');
    assert.equal(typeof item.run, 'function');
  });

  test('2. toolbarItems[0].run(view) delegates to insertBlockLine(SAMPLE_IMAGE_LINE) -- exact resulting doc text, valid image pattern, under the 500-char line budget, no stray empty block', () => {
    const ed = new TpwEditor();
    ed.load('before', 1);
    const head = ed.len(); // caret at the end of "before" (doc end)
    const { view, calls } = recordingView(ed, 4, { delegate: true, head, withNotifyChange: true });

    imageWidget().toolbarItems[0].run(view);

    assert.equal(calls.length, 1, 'exactly one applyEdit call');
    const [from, to, insert, authorId, timeMs, marks] = calls[0];
    assert.equal(from, head, 'inserted at the caret, nothing before it disturbed');
    assert.equal(to, head, 'pure insertion, nothing replaced');
    assert.equal(authorId, 4);
    assert.equal(typeof timeMs, 'number');
    assert.equal(marks, -1);

    // insertBlockLine (Task 12): leading '\n' added (doc end is not already
    // a boundary on the mock's char before it), trailing OMITTED (head is
    // doc end -- adding one would leave a stray empty final block; this
    // used to be replicated verbatim from math-widget.js's own former
    // shape, including that same quirk -- now fixed in both uniformly, see
    // insertBlockLine's own doc comment).
    assert.equal(insert[0], '\n');
    const line = insert.slice(1);
    assert.match(line, /^!\[sample\]\(data:image\/svg\+xml,/);
    assert.ok(line.length < 500, `whole inserted line must stay under 500 chars (was ${line.length})`);
    assert.notEqual(parseImagePattern(line), null, 'the inserted line itself is a valid, parseable image pattern');

    assert.equal(ed.text(0, ed.len()), `before\n${line}`, 'exact resulting doc text -- no trailing empty block');
    assert.deepEqual(
      ed.blocks(0, ed.blockCount()).map((e) => e.text),
      ['before', line],
      'exactly two blocks -- no stray empty one',
    );
    assert.deepEqual(view.setCaretCalls, [head + insert.length], 'caret lands right after the inserted text');
    assert.equal(view.refreshCalls, 1);
    assert.deepEqual(view.notifyChangeCalls, ['block']);
  });

  test('3. [supplementary] the inserted sample src passes the same security gate the widget applies at render time', () => {
    const ed = new TpwEditor();
    ed.load('before', 1);
    const { view, calls } = recordingView(ed, 4, { head: ed.len() });

    imageWidget().toolbarItems[0].run(view);

    const insert = calls[0][2];
    const line = insert.slice(1);
    const parsed = parseImagePattern(line);
    assert.equal(
      safeImageSrc(parsed.src, 'http://localhost/'),
      parsed.src,
      'the toolbar sample must never be rejected by the same gate the widget applies at render time',
    );
  });
});
