// node --test suite for web/src/toolbar-items.js (Task 12) -- the generic
// plugin-toolbar renderer (renderToolbarItems) plus the insertBlockLine
// insertion-shape fix. No `document`/DOM is touched anywhere in this file
// (mirrors table-widget.test.mjs/math-widget.test.mjs/image-widget.test.mjs's
// own DOM-free scope split): renderToolbarItems is exercised against a
// minimal fake container/document (only the surface it actually touches --
// createElement/appendChild/addEventListener/click -- same "stub only
// what's used" approach as plugins.test.mjs's own fakeView()), never the
// real global `document`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor } from '../src/mock-editor.js';
import { PARAGRAPH } from '../src/canvas/layout.js';
import { renderToolbarItems, insertBlockLine } from '../src/toolbar-items.js';

// --- fake DOM (renderToolbarItems only ever touches container.ownerDocument
// .createElement, the returned element's .type/.id/.title/.textContent
// properties, el.addEventListener('click', fn), and container.appendChild) --
function fakeDocument() {
  return {
    created: [],
    createElement(tag) {
      const el = {
        tagName: tag,
        _clickHandlers: [],
        addEventListener(type, handler) {
          if (type === 'click') el._clickHandlers.push(handler);
        },
        click() {
          for (const h of el._clickHandlers) h();
        },
      };
      this.created.push(el);
      return el;
    },
  };
}

function fakeContainer() {
  const doc = fakeDocument();
  return {
    ownerDocument: doc,
    children: [],
    appendChild(el) {
      this.children.push(el);
    },
  };
}

describe('toolbar-items: renderToolbarItems', () => {
  test('1. one button per toolbarItems entry, in plugin order', () => {
    const container = fakeContainer();
    const view = {};
    const pluginA = {
      toolbarItems: [
        { id: 'a1', label: 'A1', title: 'title-a1', run() {} },
        { id: 'a2', label: 'A2', title: 'title-a2', run() {} },
      ],
    };
    const pluginB = { toolbarItems: [{ id: 'b1', label: 'B1', title: 'title-b1', run() {} }] };

    renderToolbarItems(container, view, [pluginA, pluginB]);

    assert.equal(container.children.length, 3, 'one button per toolbarItems entry across both plugins');
    assert.deepEqual(
      container.children.map((el) => el.id),
      ['a1', 'a2', 'b1'],
      'plugin order, then item order within a plugin',
    );
  });

  test('2. each button: type="button", id/title from the item, textContent = label', () => {
    const container = fakeContainer();
    const item = { id: 'insert-x', label: '⊞ X', title: 'Insert an X', run() {} };
    renderToolbarItems(container, {}, [{ toolbarItems: [item] }]);

    const [btn] = container.children;
    assert.equal(btn.type, 'button');
    assert.equal(btn.id, 'insert-x');
    assert.equal(btn.title, 'Insert an X');
    assert.equal(btn.textContent, '⊞ X');
  });

  test('3. clicking a button calls that item\'s run(view) with the exact view passed to renderToolbarItems', () => {
    const container = fakeContainer();
    const view = { marker: 'the-one-true-view' };
    const calls = [];
    const item = { id: 'x', label: 'X', title: 'x', run: (v) => calls.push(v) };
    renderToolbarItems(container, view, [{ toolbarItems: [item] }]);

    container.children[0].click();

    assert.equal(calls.length, 1);
    assert.equal(calls[0], view, 'the SAME view reference, not a copy');
  });

  test('4. clicking one button never fires another plugin\'s item', () => {
    const container = fakeContainer();
    const calls = [];
    const pluginA = { toolbarItems: [{ id: 'a', label: 'A', title: 'a', run: () => calls.push('a') }] };
    const pluginB = { toolbarItems: [{ id: 'b', label: 'B', title: 'b', run: () => calls.push('b') }] };
    renderToolbarItems(container, {}, [pluginA, pluginB]);

    container.children[1].click();

    assert.deepEqual(calls, ['b']);
  });

  test('5. a plugin with no toolbarItems key contributes zero buttons (defensive -- e.g. code-highlight has none)', () => {
    const container = fakeContainer();
    renderToolbarItems(container, {}, [{ name: 'code-highlight' }, { toolbarItems: [] }]);
    assert.equal(container.children.length, 0);
  });

  test('6. [supplementary] an empty plugins array renders nothing and never throws', () => {
    const container = fakeContainer();
    assert.doesNotThrow(() => renderToolbarItems(container, {}, []));
    assert.equal(container.children.length, 0);
  });
});

// "Recording fake view" (table-widget.test.mjs's term, reused verbatim by
// math-widget.test.mjs/image-widget.test.mjs): a fake view layered over the
// REAL mock editor so the boundary checks inside insertBlockLine resolve
// against real textContent()/len() behavior, not a hand-rolled stand-in.
// `applyEdit` is always recorded; `delegate: true` additionally applies each
// call for real against the same `ed` (used wherever a test asserts the
// doc's actual resulting text/blocks, not just the recorded args).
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

// Every case below derives its expected leading/trailing '\n' from ONE rule:
// add a boundary character on a side ONLY if the caret is still strictly
// inside its OWNING block's own content on that side (blockAt +
// blockContentStart + that block's text length -- see insertBlockLine's own
// doc comment for the full derivation, including why an earlier,
// character-content-based version of this rule broke doc start/end on the
// real backend specifically, which is why crates/treapwriter-wasm/tests-node/
// toolbar-items.test.mjs re-pins these same placements against pkg-node, not
// just against this file's mock). Also verified by direct execution, not
// hand-derived only. Table-adjacency (the caret landing inside a table's own
// last, still-empty cell) is deliberately NOT handled by this rule -- see
// web/src/seed.js's own doc comment for why the seed builder does not route
// its post-table appends through this function.
describe('toolbar-items: insertBlockLine', () => {
  test('1. caret at doc start (non-empty first block, more content follows): no leading, trailing added', () => {
    const ed = new TpwEditor();
    ed.load('existing\nafter', 1);
    const { view, calls } = recordingView(ed, 4, { delegate: true, head: 0, withNotifyChange: true });

    const newCaret = insertBlockLine(view, 'INSERTED');

    assert.equal(calls.length, 1, 'exactly one applyEdit call');
    const [from, to, insert, authorId, timeMs, marks] = calls[0];
    assert.equal(from, 0);
    assert.equal(to, 0);
    assert.equal(insert, 'INSERTED\n', 'no leading (doc start) -- trailing added (real content follows)');
    assert.equal(authorId, 4);
    assert.equal(typeof timeMs, 'number');
    assert.equal(marks, -1, 'marks sentinel: inherit from the position left of the insertion');
    assert.equal(ed.text(0, ed.len()), 'INSERTED\nexisting\nafter');
    assert.deepEqual(
      ed.blocks(0, ed.blockCount()).map((e) => e.text),
      ['INSERTED', 'existing', 'after'],
      'new text is its own block; both seeded neighbors unchanged; no empty block',
    );
    assert.equal(newCaret, 9, 'return value lands right after the inserted text');
    assert.deepEqual(view.setCaretCalls, [9]);
    assert.equal(view.refreshCalls, 1);
    assert.deepEqual(view.notifyChangeCalls, ['block']);
  });

  test('2. caret mid-block interior (real content strictly on both sides): both leading and trailing added', () => {
    const ed = new TpwEditor();
    ed.load('before\nhello world\nafter', 1);
    const head = 12; // right after "hello", before the space -- see file header derivation
    const { view, calls } = recordingView(ed, 4, { delegate: true, head });

    const newCaret = insertBlockLine(view, 'INSERTED');

    assert.equal(calls.length, 1);
    const [from, to, insert] = calls[0];
    assert.equal(from, 12);
    assert.equal(to, 12);
    assert.equal(insert, '\nINSERTED\n', 'both sides added -- splits the block in two around the new one');
    assert.equal(ed.text(0, ed.len()), 'before\nhello\nINSERTED\n world\nafter');
    assert.deepEqual(
      ed.blocks(0, ed.blockCount()).map((e) => e.text),
      ['before', 'hello', 'INSERTED', ' world', 'after'],
      'neighbors "before"/"after" unchanged; no empty block',
    );
    assert.equal(newCaret, 22);
  });

  test('3. caret at end-of-block mid-doc (immediately followed by the block\'s own separator): leading added, trailing omitted', () => {
    const ed = new TpwEditor();
    ed.load('before\nafter', 1);
    const head = 6; // right after "before", right before its own terminating '\n'
    const { view, calls } = recordingView(ed, 4, { delegate: true, head });

    const newCaret = insertBlockLine(view, 'INSERTED');

    assert.equal(calls.length, 1);
    const [from, to, insert] = calls[0];
    assert.equal(from, 6);
    assert.equal(to, 6);
    assert.equal(insert, '\nINSERTED', 'trailing omitted -- adding one would double up into a stray empty block');
    assert.equal(ed.text(0, ed.len()), 'before\nINSERTED\nafter');
    assert.deepEqual(
      ed.blocks(0, ed.blockCount()).map((e) => e.text),
      ['before', 'INSERTED', 'after'],
      'this is exactly the bug this function fixes -- Task 9\'s review finding',
    );
    assert.equal(newCaret, 15);
  });

  test('4. caret at doc end (nothing follows): leading added, trailing omitted', () => {
    const ed = new TpwEditor();
    ed.load('before\nafter', 1);
    const head = ed.len(); // 12
    const { view, calls } = recordingView(ed, 4, { delegate: true, head });

    const newCaret = insertBlockLine(view, 'INSERTED');

    assert.equal(calls.length, 1);
    const [from, to, insert] = calls[0];
    assert.equal(from, 12);
    assert.equal(to, 12);
    assert.equal(insert, '\nINSERTED', 'trailing omitted -- would otherwise leave a stray empty final block');
    assert.equal(ed.text(0, ed.len()), 'before\nafter\nINSERTED');
    assert.deepEqual(
      ed.blocks(0, ed.blockCount()).map((e) => e.text),
      ['before', 'after', 'INSERTED'],
    );
    assert.equal(newCaret, 21);
  });

  test('5. empty doc: both omitted -- the inserted text becomes the sole (formerly empty) block, not a second one', () => {
    const ed = new TpwEditor(); // len()===0, blockCount()===1 (one empty PARAGRAPH)
    assert.equal(ed.len(), 0);
    assert.equal(ed.blockCount(), 1);
    const { view, calls } = recordingView(ed, 4, { delegate: true, head: 0 });

    const newCaret = insertBlockLine(view, 'INSERTED');

    assert.equal(calls.length, 1);
    const [from, to, insert] = calls[0];
    assert.equal(from, 0);
    assert.equal(to, 0);
    assert.equal(insert, 'INSERTED', 'unavoidable: no neighbor to separate from, so no boundary character at all');
    assert.equal(ed.text(0, ed.len()), 'INSERTED');
    const blocks = ed.blocks(0, ed.blockCount());
    assert.equal(blocks.length, 1, 'still exactly one block -- the empty one, now filled, not a second empty one');
    assert.equal(blocks[0].kind, PARAGRAPH);
    assert.equal(blocks[0].text, 'INSERTED');
    assert.equal(newCaret, 8);
  });

  test('6. [supplementary] caret at start-of-block mid-doc (immediately preceded by the previous block\'s own separator): leading omitted, trailing added', () => {
    const ed = new TpwEditor();
    ed.load('before\nafter', 1);
    const head = 7; // right after "before\n" -- the very start of "after"
    const { view, calls } = recordingView(ed, 4, { delegate: true, head });

    insertBlockLine(view, 'INSERTED');

    const [from, to, insert] = calls[0];
    assert.equal(from, 7);
    assert.equal(to, 7);
    assert.equal(insert, 'INSERTED\n', 'leading omitted -- already right after a real separator');
    assert.equal(ed.text(0, ed.len()), 'before\nINSERTED\nafter');
    assert.deepEqual(
      ed.blocks(0, ed.blockCount()).map((e) => e.text),
      ['before', 'INSERTED', 'after'],
    );
  });

  test('7. [supplementary] no-op text ("") still inserts a real (empty) block, never throws -- not a documented case but must not crash', () => {
    const ed = new TpwEditor();
    ed.load('before\nafter', 1);
    const { view } = recordingView(ed, 4, { delegate: true, head: ed.len() });
    assert.doesNotThrow(() => insertBlockLine(view, ''));
  });
});
