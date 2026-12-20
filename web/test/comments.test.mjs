import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows, PARAGRAPH } from '../src/dom/model.js';
import {
  CommentStore, commentIds, withId, withoutId, scanAnchors, addAnchor, removeAnchor, rewriteComments, layoutCards, isThreadId,
} from '../src/dom/comments-core.js';
import { markAttrValid, markAttrInclusive } from '../src/format-attrs.js';
import { rangeToClipIR } from '../src/clipboard-paste.js';
import { irToClipboardHtml, irToText } from '../src/clipboard-html.js';
import { cleanInlineAttrs } from '../src/clipboard-ir.js';
import { createLeaf } from '../src/dom/render.js';

const ctxOf = (editor) => ({ editor, index: new ModelIndex(editor), author: 1, now: () => 1000 });
const leaves = (editor) => fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf);

// The comment value of every character of the document, one entry per leaf.
function valuesPerLeaf(editor) {
  return leaves(editor).map((row) => {
    const out = [];
    for (const sp of row.spans) for (let i = 0; i < sp[0]; i++) out.push(sp[3]?.comment ?? null);
    return out.slice(0, row.len);
  });
}

function seeded(WgEditor, text = 'alpha beta gamma\ndelta epsilon') {
  const e = new WgEditor();
  e.load(text, 0);
  return e;
}

describe('comment value rules', () => {
  test('ids are short alphanumerics and a value is a bounded list of them', () => {
    assert.ok(markAttrValid('comment', 'c1') && markAttrValid('comment', 'a_b-C2 d3'));
    assert.ok(markAttrValid('comment', 'x'.repeat(32)) && !markAttrValid('comment', 'x'.repeat(33)));
    assert.ok(markAttrValid('comment', '1 2 3 4 5 6 7 8') && !markAttrValid('comment', '1 2 3 4 5 6 7 8 9'));
    for (const bad of ['', ' ', 'a ', ' a', 'a  b', 'a,b', 'a\tb', '<x>', 'é', 'a;b']) {
      assert.ok(!markAttrValid('comment', bad), JSON.stringify(bad));
    }
    assert.ok(!markAttrInclusive('comment') && !markAttrInclusive('link') && markAttrInclusive('color'));
    assert.ok(isThreadId('c1') && !isThreadId('a b') && !isThreadId(''));
  });

  test('withId and withoutId keep the list canonical', () => {
    assert.equal(withId(null, 'a'), 'a');
    assert.equal(withId('a', 'b'), 'a b');
    assert.equal(withId('a b', 'a'), 'a b');
    assert.equal(withoutId('a b', 'a'), 'b');
    assert.equal(withoutId('a', 'a'), null);
    assert.equal(withId('1 2 3 4 5 6 7 8', '9'), '2 3 4 5 6 7 8 9');
    assert.deepEqual(commentIds('<script>'), []);
    assert.deepEqual(commentIds(undefined), []);
  });
});

describe('CommentStore', () => {
  const me = { id: 'u1', name: 'Ann' };

  test('threads, replies, resolve and delete mirror to a peer as ops', () => {
    const a = new CommentStore();
    const b = new CommentStore();
    a.subscribe((op) => b.apply(op));
    const t = a.addThread({ id: 'c1', author: me, text: 'look at this', time: 5 });
    assert.equal(t.id, 'c1');
    const r = a.reply('c1', { author: { id: 'u2', name: 'Bo' }, text: 'agreed', time: 6 });
    a.setResolved('c1', true);
    assert.deepEqual(b.snapshot(), a.snapshot());
    assert.equal(b.get('c1').replies[0].id, r.id);
    assert.equal(b.list().length, 0);
    assert.equal(b.list({ resolved: true }).length, 1);
    a.setDeleted('c1', true);
    assert.equal(b.get('c1').deleted, true);
    assert.equal(b.list({ resolved: true }).length, 0);
    a.setDeleted('c1', false);
    assert.equal(b.get('c1').deleted, false);
  });

  test('applying an op twice, or one for an unknown thread, changes nothing', () => {
    const s = new CommentStore();
    const seen = [];
    s.onChange((op, remote) => seen.push([op.op, remote]));
    const add = { op: 'add', thread: { id: 'c1', author: me, text: 'hi', time: 1, replies: [] } };
    assert.ok(s.apply(add));
    assert.ok(!s.apply(add));
    const rep = { op: 'reply', id: 'c1', reply: { id: 'r1', author: me, text: 'x', time: 2 } };
    assert.ok(s.apply(rep) && !s.apply(rep));
    assert.equal(s.get('c1').replies.length, 1);
    assert.ok(!s.apply({ op: 'reply', id: 'nope', reply: rep.reply }));
    assert.ok(!s.apply({ op: 'resolve', id: 'nope', value: true }));
    assert.deepEqual(seen, [['add', true], ['reply', true]]);
  });

  test('a peer cannot smuggle bad ids, empty text, oversized text or non-booleans', () => {
    const s = new CommentStore();
    assert.ok(!s.apply({ op: 'add', thread: { id: 'a b', author: me, text: 'x' } }));
    assert.ok(!s.apply({ op: 'add', thread: { id: '"><img>', author: me, text: 'x' } }));
    assert.ok(!s.apply({ op: 'add', thread: { id: 'ok', author: me, text: '   ' } }));
    assert.ok(!s.apply(null) && !s.apply('x') && !s.apply({ op: 'zap' }));
    s.apply({ op: 'add', thread: { id: 'ok', author: { name: 'n'.repeat(500) }, text: 'y'.repeat(9000) } });
    assert.equal(s.get('ok').text.length, 4000);
    assert.equal(s.get('ok').author.name.length, 80);
    assert.ok(!s.apply({ op: 'resolve', id: 'ok', value: 'yes' }));
    assert.equal(s.get('ok').resolved, false);
  });

  test('snapshot round-trips through JSON, and merge only adds what is missing', () => {
    const a = new CommentStore();
    a.addThread({ id: 'c1', author: me, text: 'one', time: 1 });
    a.reply('c1', { author: me, text: 'r', time: 2, replyId: 'r1' });
    a.addThread({ id: 'c2', author: me, text: 'two', time: 3 });
    const b = new CommentStore();
    b.load(JSON.parse(JSON.stringify(a.snapshot())));
    assert.deepEqual(b.snapshot(), a.snapshot());
    b.setResolved('c2', true);
    a.reply('c1', { author: me, text: 'later', time: 4, replyId: 'r2' });
    assert.ok(b.merge(a.snapshot().threads));
    assert.equal(b.get('c1').replies.length, 2);
    assert.equal(b.get('c2').resolved, true);
    assert.ok(!b.merge(a.snapshot().threads));
  });
});

for (const { name, WgEditor } of backends) {
  describe(`${name}: comment anchors`, () => {
    test('addAnchor marks the range, scanAnchors finds it with its quote', () => {
      const e = seeded(WgEditor);
      const [l0] = leaves(e);
      assert.ok(addAnchor(ctxOf(e), l0.start + 6, l0.start + 10, 'c1'));
      const a = scanAnchors(e).get('c1');
      assert.deepEqual([a.from, a.to, a.quote], [l0.start + 6, l0.start + 10, 'beta']);
      assert.equal(a.ranges.length, 1);
    });

    test('a range over two blocks is one core step and one undo', () => {
      const e = seeded(WgEditor);
      const [l0, l1] = leaves(e);
      assert.ok(addAnchor(ctxOf(e), l0.start + 6, l1.start + 5, 'c1'));
      const a = scanAnchors(e).get('c1');
      assert.equal(a.ranges.length, 2);
      assert.equal(a.quote, 'beta gamma delta');
      e.undo();
      assert.equal(scanAnchors(e).size, 0);
    });

    test('overlapping comments share runs as id lists and each removes cleanly', () => {
      const e = seeded(WgEditor);
      const [l0] = leaves(e);
      const ctx = ctxOf(e);
      addAnchor(ctx, l0.start, l0.start + 10, 'c1'); // "alpha beta"
      addAnchor(ctx, l0.start + 6, l0.start + 16, 'c2'); // "beta gamma"
      const v = valuesPerLeaf(e)[0];
      assert.equal(v[0], 'c1');
      assert.equal(v[7], 'c1 c2');
      assert.equal(v[12], 'c2');
      assert.equal(scanAnchors(e).get('c1').quote, 'alpha beta');
      assert.equal(scanAnchors(e).get('c2').quote, 'beta gamma');

      assert.ok(removeAnchor(ctx, 'c1'));
      assert.equal(scanAnchors(e).has('c1'), false);
      assert.equal(scanAnchors(e).get('c2').quote, 'beta gamma');
      assert.equal(valuesPerLeaf(e)[0][7], 'c2');
    });

    test('removing a comment that spans runs is one undo step', () => {
      const e = seeded(WgEditor);
      const [l0] = leaves(e);
      const ctx = ctxOf(e);
      addAnchor(ctx, l0.start + 6, l0.start + 10, 'c2');
      addAnchor(ctx, l0.start, l0.start + 16, 'c1'); // c1 now sits on three runs
      const before = JSON.stringify(valuesPerLeaf(e));
      assert.ok(removeAnchor(ctx, 'c1'));
      assert.deepEqual(valuesPerLeaf(e)[0].filter(Boolean).length, 4);
      assert.ok(e.undo() !== -1);
      assert.equal(JSON.stringify(valuesPerLeaf(e)), before);
      e.redo();
      assert.equal(scanAnchors(e).has('c1'), false);
    });

    test('the anchor follows its text through edits before it and inside it', () => {
      const e = seeded(WgEditor);
      const [l0] = leaves(e);
      addAnchor(ctxOf(e), l0.start + 6, l0.start + 10, 'c1'); // beta
      e.applyEdit(l0.start, l0.start, '>>', 1, 2000, -1);
      assert.equal(scanAnchors(e).get('c1').quote, 'beta');
      e.applyEdit(l0.start + 10, l0.start + 10, '-', 1, 3000, -1); // inside "beta" after the shift
      assert.equal(scanAnchors(e).get('c1').quote, 'be-ta');
    });

    test('typing at either edge stays outside the comment', () => {
      const e = seeded(WgEditor);
      const [l0] = leaves(e);
      addAnchor(ctxOf(e), l0.start + 6, l0.start + 10, 'c1');
      e.applyEdit(l0.start + 10, l0.start + 10, '!', 1, 2000, -1);
      e.applyEdit(l0.start + 6, l0.start + 6, '<', 1, 3000, -1);
      assert.equal(scanAnchors(e).get('c1').quote, 'beta');
    });

    test('deleting the commented text leaves no anchor and undo brings it back', () => {
      const e = seeded(WgEditor);
      const [l0] = leaves(e);
      addAnchor(ctxOf(e), l0.start + 6, l0.start + 10, 'c1');
      e.applyEdit(l0.start + 5, l0.start + 11, '', 1, 2000, -1);
      assert.equal(scanAnchors(e).has('c1'), false);
      e.undo();
      assert.equal(scanAnchors(e).get('c1').quote, 'beta');
    });

    test('rewriteComments reports no change when nothing differs', () => {
      const e = seeded(WgEditor);
      const [l0] = leaves(e);
      assert.equal(rewriteComments(ctxOf(e), l0.start, l0.start + 5, (v) => v), false);
      assert.equal(removeAnchor(ctxOf(e), 'missing'), false);
    });

    test('copy drops the comment ids from the clipboard payloads', () => {
      const e = seeded(WgEditor);
      const [l0] = leaves(e);
      addAnchor(ctxOf(e), l0.start + 6, l0.start + 10, 'cSECRET');
      const ir = rangeToClipIR(new ModelIndex(e), l0.start, l0.start + 16);
      const html = irToClipboardHtml(ir);
      assert.ok(html.includes('beta'));
      assert.ok(!/SECRET|comment/i.test(html), html);
      assert.ok(!/SECRET/.test(irToText(ir)));
      assert.ok(!JSON.stringify(ir).includes('SECRET'));
    });
  });
}

describe('paste filter', () => {
  test('a comment attribute from outside never survives the inline attribute filter', () => {
    assert.equal(cleanInlineAttrs({ comment: 'c1' }), null);
    assert.deepEqual(cleanInlineAttrs({ comment: 'c1', color: 'red' }), { color: 'red' });
  });
});

describe('rendering', () => {
  function fakeDoc() {
    const doc = {
      createElement(tag) {
        const attrs = new Map();
        const el = {
          nodeName: tag.toUpperCase(), ownerDocument: doc, children: [], dataset: {}, style: {}, className: '',
          setAttribute: (k, v) => attrs.set(k, String(v)),
          getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
          removeAttribute: (k) => attrs.delete(k),
          appendChild(c) { this.children.push(c); return c; },
          set textContent(_) { this.children = []; },
        };
        return el;
      },
      createTextNode: (text) => ({ nodeName: '#text', textContent: text }),
    };
    return doc;
  }
  const find = (n, pred, out = []) => {
    if (pred(n)) out.push(n);
    for (const c of n.children ?? []) find(c, pred, out);
    return out;
  };

  test('a run with a comment value gets a span carrying only valid ids', () => {
    const doc = fakeDoc();
    const mk = (value) => createLeaf(doc, {
      kind: PARAGRAPH, attrs: {}, text: 'abcd', len: 4, start: 0, idx: 0, depth: 0, leaf: true,
      spans: [[2, 0, 0, null], [2, 0, 0, { comment: value }]],
    });
    const spans = find(mk('c1 c2'), (n) => n.className === 'wg-comment');
    assert.equal(spans.length, 1);
    assert.equal(spans[0].dataset.comment, 'c1 c2');
    assert.equal(find(mk('"><b>'), (n) => n.className === 'wg-comment').length, 0);
  });
});

describe('layoutCards', () => {
  const noOverlap = (items, tops, gap = 8) => {
    const rows = items.map((i) => [tops.get(i.id), i.h]).sort((a, b) => a[0] - b[0]);
    for (let k = 1; k < rows.length; k++) assert.ok(rows[k][0] >= rows[k - 1][0] + rows[k - 1][1] + gap, JSON.stringify(rows));
    assert.ok(rows.every(([t]) => t >= 0));
  };

  test('cards at distinct anchors stay where they are', () => {
    const items = [{ id: 'a', y: 10, h: 50 }, { id: 'b', y: 200, h: 50 }];
    const tops = layoutCards(items);
    assert.equal(tops.get('a'), 10);
    assert.equal(tops.get('b'), 200);
  });

  test('cards on the same line stack without overlapping', () => {
    const items = [{ id: 'a', y: 100, h: 60 }, { id: 'b', y: 100, h: 60 }, { id: 'c', y: 110, h: 60 }];
    noOverlap(items, layoutCards(items));
  });

  test('the pinned card keeps its anchor and the others move around it', () => {
    const items = [{ id: 'a', y: 100, h: 60 }, { id: 'b', y: 110, h: 60 }, { id: 'c', y: 120, h: 60 }];
    const tops = layoutCards(items, { pinned: 'b' });
    assert.equal(tops.get('b'), 110);
    assert.ok(tops.get('a') + 60 + 8 <= 110 && tops.get('c') >= 110 + 60 + 8);
    noOverlap(items, tops);
  });

  test('a pinned card near the top falls back to a clean stack', () => {
    const items = [{ id: 'a', y: 0, h: 60 }, { id: 'b', y: 5, h: 60 }, { id: 'c', y: 8, h: 60 }];
    noOverlap(items, layoutCards(items, { pinned: 'c' }));
  });

  test('random layouts never overlap, with or without a pinned card', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
    for (let round = 0; round < 300; round++) {
      const n = 1 + Math.floor(rnd() * 12);
      const items = Array.from({ length: n }, (_, i) => ({ id: `i${i}`, y: Math.floor(rnd() * 400), h: 20 + Math.floor(rnd() * 120) }));
      const pinned = rnd() < 0.5 ? `i${Math.floor(rnd() * n)}` : null;
      noOverlap(items, layoutCards(items, { pinned }));
    }
  });
});
