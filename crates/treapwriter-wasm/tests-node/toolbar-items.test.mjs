// Integration test (real WASM build, wasm-pack --target nodejs) for
// web/src/toolbar-items.js's `insertBlockLine` — the wasm-lane counterpart to
// web/test/toolbar-items.test.mjs, which only ever exercises the JS mock.
//
// Exists because a first version of insertBlockLine derived its
// leading/trailing separator from adjacent CHARACTER content
// (`textContent(p, p+1).length === 0` as "is p a boundary"), reasoning that
// the frozen §5 contract strips boundary markers from textContent
// uniformly on both backends. Correct for INTER-block boundaries, wrong at
// the two ends of the DOCUMENT itself: on the real core (unlike the mock,
// which has no sentinels at all) position 0 is block 0's own OPEN sentinel
// and len-1 is the last block's own CLOSE sentinel — both read as empty
// content too, exactly like a real separator, so that version dropped the
// needed boundary character at doc start/end and glued the insert onto the
// neighboring paragraph instead of starting a new block. Invisible to the
// mock lane (it has no sentinels to expose the gap); confirmed here by
// driving pkg-node directly with all four non-degenerate placements plus
// the empty-doc edge case.
//
// Build first:  wasm-pack build crates/treapwriter-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/treapwriter-wasm/tests-node/toolbar-items.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { blockContentStart } from '../../../web/src/view.js';
import { insertBlockLine } from '../../../web/src/toolbar-items.js';

const require = createRequire(import.meta.url);
const { TpwEditor } = require('../pkg-node/treapwriter_wasm.js');

function fakeView(editor, authorId, head) {
  const view = {
    editor,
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
    notifyChangeCalls: [],
    notifyChange(kind) {
      view.notifyChangeCalls.push(kind);
    },
  };
  return view;
}

// [text, ...] over depth-0 entries only — no tables in any fixture here, so
// this is every block, but filtering keeps the assertion robust regardless.
function topLevelTexts(editor) {
  return editor.blocks(0, editor.blockCount()).filter((b) => b.depth === 0).map((b) => b.text);
}

describe('toolbar-items (real wasm build): insertBlockLine placements', () => {
  test('1. doc start: no leading, trailing added -- the regression this file exists to pin (position 0 is block 0\'s own open sentinel, not an inter-block boundary)', () => {
    const ed = new TpwEditor();
    ed.load('existing\nafter', 1);
    const view = fakeView(ed, 4, 0);

    const newCaret = insertBlockLine(view, 'INSERTED');

    assert.deepEqual(
      topLevelTexts(ed),
      ['INSERTED', 'existing', 'after'],
      'new text is its own block; both seeded neighbors unchanged; no stray empty block',
    );
    assert.deepEqual(view.setCaretCalls, [newCaret]);
    assert.equal(view.refreshCalls, 1);
    assert.deepEqual(view.notifyChangeCalls, ['block']);
  });

  test('2. mid-block interior (real content strictly on both sides): both leading and trailing added', () => {
    const ed = new TpwEditor();
    ed.load('before\nhello world\nafter', 1);
    const idx = ed.blocks(0, ed.blockCount()).findIndex((b) => b.text === 'hello world');
    const head = blockContentStart(ed, idx) + 5; // right after "hello", before the space
    const view = fakeView(ed, 4, head);

    insertBlockLine(view, 'INSERTED');

    assert.deepEqual(topLevelTexts(ed), ['before', 'hello', 'INSERTED', ' world', 'after']);
  });

  test('3. end-of-block mid-doc: leading added, trailing omitted -- the regression on the OTHER end (a close sentinel reads exactly like a real inter-block separator too)', () => {
    const ed = new TpwEditor();
    ed.load('before\nafter', 1);
    const idx = ed.blocks(0, ed.blockCount()).findIndex((b) => b.text === 'before');
    const entry = ed.blocks(idx, idx + 1)[0];
    const head = blockContentStart(ed, idx) + entry.text.length; // content end of "before"
    const view = fakeView(ed, 4, head);

    insertBlockLine(view, 'INSERTED');

    assert.deepEqual(topLevelTexts(ed), ['before', 'INSERTED', 'after']);
  });

  test('4. doc end: leading added, trailing omitted', () => {
    const ed = new TpwEditor();
    ed.load('before\nafter', 1);
    const view = fakeView(ed, 4, ed.len());

    insertBlockLine(view, 'INSERTED');

    assert.deepEqual(topLevelTexts(ed), ['before', 'after', 'INSERTED']);
  });

  test('5. [supplementary] start-of-block mid-doc (immediately preceded by the previous block\'s own separator): leading omitted, trailing added', () => {
    const ed = new TpwEditor();
    ed.load('before\nafter', 1);
    const idx = ed.blocks(0, ed.blockCount()).findIndex((b) => b.text === 'after');
    const head = blockContentStart(ed, idx); // the very start of "after"
    const view = fakeView(ed, 4, head);

    insertBlockLine(view, 'INSERTED');

    assert.deepEqual(topLevelTexts(ed), ['before', 'INSERTED', 'after']);
  });

  test('6. [supplementary] empty doc (blockCount() === 0, not 1 -- a real difference from the mock): both omitted, fills the doc rather than leaving a stray empty block', () => {
    const ed = new TpwEditor();
    assert.equal(ed.len(), 0);
    assert.equal(ed.blockCount(), 0, 'sanity: the real backend starts with ZERO blocks, unlike the mock\'s one empty paragraph');
    const view = fakeView(ed, 4, 0);

    insertBlockLine(view, 'INSERTED');

    assert.deepEqual(topLevelTexts(ed), ['INSERTED']);
  });

  test('7. the actual math/image toolbar shape end to end: both plugins insert cleanly at doc start on the real backend', async () => {
    const { mathWidget } = await import('../../../web/src/plugins/math-widget.js');
    const { imageWidget, SAMPLE_IMAGE_LINE } = await import('../../../web/src/plugins/image-widget.js');

    const edMath = new TpwEditor();
    edMath.load('existing text', 1);
    mathWidget().toolbarItems[0].run(fakeView(edMath, 4, 0));
    assert.deepEqual(topLevelTexts(edMath), ['$$E = mc^2$$', 'existing text']);

    const edImage = new TpwEditor();
    edImage.load('existing text', 1);
    imageWidget().toolbarItems[0].run(fakeView(edImage, 4, 0));
    assert.deepEqual(topLevelTexts(edImage), [SAMPLE_IMAGE_LINE, 'existing text']);
  });
});
