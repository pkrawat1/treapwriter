import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows, PARAGRAPH } from '../src/dom/model.js';
import {
  CommentStore, commentIds, withId, withoutId, scanAnchors, addAnchor, removeAnchor, rewriteComments, roomFor, layoutCards, columnShift, isThreadId,
  AnchorIndex, COMMENT_KEY,
} from '../src/dom/comments-core.js';
import { MarginCards } from '../src/dom/margin-cards.js';
import { restoreComments } from '../src/dom/ws-recovery.js';
import { markAttrValid, markAttrInclusive } from '../src/format-attrs.js';
import { rangeToClipIR, withComments, pasteIR } from '../src/clipboard-paste.js';
import { CutComments } from '../src/dom/cut-comments.js';
import { deleteRange } from '../src/dom/commands.js';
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

function seeded(TpwEditor, text = 'alpha beta gamma\ndelta epsilon') {
  const e = new TpwEditor();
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
    assert.equal(withId('1 2 3 4 5 6 7 8', '9'), '1 2 3 4 5 6 7 8', 'a full list loses none of its own');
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
    assert.equal(b.get('c1'), null, 'a peer has no undo that needs it');
    assert.deepEqual(a.snapshot().threads, [], 'nor does a saved document');
    a.setDeleted('c1', false);
    assert.deepEqual(b.snapshot(), a.snapshot());
    assert.equal(b.get('c1').replies[0].text, 'agreed');
  });

  test('a peer that deleted the same thread keeps its own copy for its own undo', () => {
    const a = new CommentStore();
    const b = new CommentStore();
    a.addThread({ id: 'c1', author: me, text: 'x', time: 1 });
    b.merge(a.snapshot().threads);
    b.setDeleted('c1', true);
    assert.ok(!b.apply({ op: 'delete', id: 'c1', value: true }));
    assert.ok(b.setDeleted('c1', false));
    a.setDeleted('c1', true);
    a.dropDeleted();
    assert.equal(a.threads.size, 0);
    assert.ok(!a.apply({ op: 'delete', id: 'c1', value: false, thread: { id: 'c1', text: '' } }), 'a bad thread is refused');
  });

  // Stores on a relay that hands every op to all of them, its sender's too, in
  // the order they reached it. Those of someone offline wait in `held`.
  function relayed(n) {
    const log = [];
    const stores = Array.from({ length: n }, () => Object.assign(new CommentStore(), { held: [], seen: 0 }));
    for (const s of stores) s.subscribe((op) => s.held.push(JSON.parse(JSON.stringify(op))));
    const sync = (...order) => {
      for (const s of order.length ? order : stores) log.push(...s.held.splice(0));
      for (const s of stores) while (s.seen < log.length) s.apply(log[s.seen++]);
    };
    // Someone who joins now, or loads the page again.
    const joined = () => {
      const s = new CommentStore();
      for (const op of log) s.apply(op);
      return s;
    };
    return { stores, sync, joined, log };
  }
  const texts = (s, id = 'c1') => s.snapshot().threads.find((t) => t.id === id)?.replies.map((r) => r.text);

  test('a deleted thread comes back with the replies others wrote meanwhile', () => {
    const { stores: [a, b, c], sync, joined } = relayed(3);
    a.addThread({ id: 'c1', author: me, text: 'question', time: 1 });
    sync();
    // Before the delete is there, between it and the undo, and after that.
    a.setDeleted('c1', true);
    assert.ok(b.reply('c1', { author: me, text: 'before', time: 2 }));
    sync(b, a);
    assert.equal(texts(b), undefined, 'deleted for everyone');
    assert.equal(b.get('c1'), null);
    a.setDeleted('c1', false);
    sync();
    for (const s of [a, b, c, joined()]) assert.deepEqual(texts(s), ['before']);

    // Written before the delete was there, whichever reached the relay first.
    for (const [i, order] of [[b, a], [a, b]].entries()) {
      a.setDeleted('c1', true);
      b.reply('c1', { author: me, text: `crossing ${i}`, time: 3 });
      b.setResolved('c1', i === 0);
      a.setDeleted('c1', false);
      sync(...order);
      for (const s of [a, b, c, joined()]) {
        assert.deepEqual(texts(s), ['before', 'crossing 0', 'crossing 1'].slice(0, i + 2));
        assert.equal(s.get('c1').resolved, i === 0);
      }
    }
  });

  test('a long thread comes back in ops a server takes', () => {
    for (const [replies, text] of [[70, 'x'.repeat(900)], [6, '\u6f22'.repeat(4000)], [40, '\u0001'.repeat(4000)]]) {
      const { stores: [a, b], sync, joined, log } = relayed(2);
      a.addThread({ id: 'c1', author: me, text: 'question', time: 1 });
      for (let i = 0; i < replies; i++) a.reply('c1', { author: me, text: `${i} ${text}`, time: i });
      sync();
      const before = a.snapshot();
      a.setDeleted('c1', true);
      sync();
      a.setDeleted('c1', false);
      // Loaded from what was saved in between, so it never had the thread.
      const late = new CommentStore();
      late.load({ v: 1, threads: [] });
      for (const op of a.held) late.apply(op);
      sync();
      for (const s of [a, b, joined(), late]) assert.deepEqual(s.snapshot(), before);
      for (const op of log) assert.ok(Buffer.byteLength(JSON.stringify(op)) < 64 << 10);
    }
  });

  test('replies written at the same moment read in one order for everyone', () => {
    const { stores: [a, b], sync, joined } = relayed(2);
    a.addThread({ id: 'c1', author: me, text: 'q', time: 1 });
    sync();
    for (const [s, text] of [[a, 'a1'], [b, 'b1'], [a, 'a2'], [b, 'b2']]) s.reply('c1', { author: me, text, time: 2 });
    sync(b, a);
    for (const s of [a, b, joined()]) assert.deepEqual(texts(s), ['b1', 'b2', 'a1', 'a2']);
  });

  test('deletes and undos that cross end the same for everyone', () => {
    const { stores: [a, b], sync, joined } = relayed(2);
    a.addThread({ id: 'c1', author: me, text: 'q', time: 1 });
    sync();
    a.setDeleted('c1', true);
    a.setDeleted('c1', false);
    b.setDeleted('c1', true);
    sync();
    for (const s of [a, b, joined()]) assert.equal(texts(s), undefined);
    assert.ok(b.get('c1')?.deleted && !a.get('c1'), 'and is there for the undo of the one who deleted it last');
    b.setDeleted('c1', false);
    sync();
    for (const s of [a, b, joined()]) assert.deepEqual(texts(s), []);
    // Deleted, undone and deleted again before any of it came back.
    for (const on of [true, false, true]) a.setDeleted('c1', on);
    sync();
    assert.ok(a.get('c1').deleted, 'an undo can still bring it back');
    assert.equal(b.get('c1'), null);
  });

  test('a restored copy brings back what the store lacks, and what was not sent', () => {
    const { stores: [a, b], sync } = relayed(2);
    for (const id of ['c1', 'c2', 'c3']) a.addThread({ id, author: me, text: id, time: 1 });
    a.reply('c1', { author: me, text: 'known', time: 2 });
    a.reply('c1', { author: me, text: 'last', time: 3 });
    sync();
    const copy = { comments: b.snapshot(), lostComments: [{ op: 'resolve', id: 'c2', value: true }] };
    copy.comments.threads[0].replies.push({ id: 'r9', author: me, text: 'only here', time: 4 });
    b.setDeleted('c3', true);
    sync();
    const sent = [];
    restoreComments(copy, a, (op) => sent.push(op));
    assert.deepEqual(sent.map((op) => [op.op, op.id ?? op.thread.id]), [['reply', 'c1'], ['add', 'c3'], ['resolve', 'c2']]);
    for (const op of sent) b.apply(op);
    assert.deepEqual(texts(b), ['known', 'last', 'only here']);
    for (const s of [a, b]) assert.deepEqual([s.get('c2').resolved, s.get('c3').deleted], [true, false]);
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

for (const { name, TpwEditor } of backends) {
  describe(`${name}: comment anchors`, () => {
    test('addAnchor marks the range, scanAnchors finds it with its quote', () => {
      const e = seeded(TpwEditor);
      const [l0] = leaves(e);
      assert.ok(addAnchor(ctxOf(e), l0.start + 6, l0.start + 10, 'c1'));
      const a = scanAnchors(e).get('c1');
      assert.deepEqual([a.from, a.to, a.quote], [l0.start + 6, l0.start + 10, 'beta']);
      assert.equal(a.ranges.length, 1);
    });

    test('a range over two blocks is one core step and one undo', () => {
      const e = seeded(TpwEditor);
      const [l0, l1] = leaves(e);
      assert.ok(addAnchor(ctxOf(e), l0.start + 6, l1.start + 5, 'c1'));
      const a = scanAnchors(e).get('c1');
      assert.equal(a.ranges.length, 2);
      assert.equal(a.quote, 'beta gamma delta');
      e.undo();
      assert.equal(scanAnchors(e).size, 0);
    });

    test('overlapping comments share runs as id lists and each removes cleanly', () => {
      const e = seeded(TpwEditor);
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

    test('a ninth comment goes on the words that have room, and nowhere when none have', () => {
      const e = seeded(TpwEditor);
      const ctx = ctxOf(e);
      const at = leaves(e)[0].start;
      for (let i = 1; i <= 8; i++) addAnchor(ctx, at + 6, at + 10, `c${i}`);
      assert.equal(roomFor(e, at + 6, at + 10), false);
      assert.equal(addAnchor(ctx, at + 6, at + 10, 'c9'), false);
      assert.equal(scanAnchors(e).size, 8);
      assert.equal(roomFor(e, at, at + 16), true);
      assert.equal(addAnchor(ctx, at, at + 16, 'c9'), true);
      const anchors = scanAnchors(e);
      assert.equal(anchors.size, 9);
      assert.deepEqual(anchors.get('c9').ranges, [{ from: at, to: at + 6 }, { from: at + 10, to: at + 16 }]);
    });

    test('a picture and a formula take a comment as a whole, and keep it when they change', () => {
      const e = seeded(TpwEditor, 'above\n![A dot](https://example.com/a.png =40)\n$$x^2$$\n![](https://example.com/b.png)\nbelow');
      const ctx = ctxOf(e);
      const [, dot, formula, bare] = leaves(e);
      assert.ok(dot.atom && formula.atom && bare.atom);
      assert.ok(roomFor(e, dot.start, dot.start + dot.len));
      assert.ok(addAnchor(ctx, dot.start, dot.start + dot.len, 'c1'));
      assert.ok(addAnchor(ctx, formula.start, formula.start + formula.len, 'c2'));
      assert.ok(addAnchor(ctx, bare.start, bare.start + bare.len, 'c3'));
      const anchors = scanAnchors(e);
      assert.deepEqual([...anchors.values()].map((a) => [a.id, a.quote]), [['c1', 'A dot'], ['c2', 'x^2'], ['c3', 'Image']]);
      assert.deepEqual(anchors.get('c1').ranges, [{ from: dot.start, to: dot.start + dot.len }]);
      e.applyEdit(dot.start + 2, dot.start + 7, 'Another', 1, 1000, 0, {});
      assert.equal(scanAnchors(e).get('c1').quote, 'Another');
      assert.ok(removeAnchor(ctx, 'c2'));
      assert.deepEqual([...scanAnchors(e).keys()], ['c1', 'c3']);
      e.undo();
      assert.equal(scanAnchors(e).get('c2').quote, 'x^2');
    });

    test('a comment on a picture or a formula goes with it when that is cut and pasted', () => {
      const e = seeded(TpwEditor, 'above\n![A dot](https://example.com/a.png)\n$$x^2$$\nbelow');
      const ctx = ctxOf(e);
      const [, dot, formula] = leaves(e);
      addAnchor(ctx, dot.start, dot.start + dot.len, 'c1');
      addAnchor(ctx, formula.start, formula.start + formula.len, 'c2');
      const [from, to] = [dot.start, formula.start + formula.len];
      const plain = rangeToClipIR(ctx.index, from, to);
      const html = irToClipboardHtml(plain);
      assert.ok(!JSON.stringify(plain).includes('c1') && !html.includes('c1'), 'the clipboard says nothing of it');
      const cut = new CutComments();
      cut.remember(withComments(() => rangeToClipIR(ctx.index, from, to)), html);
      deleteRange(ctx, from, to);
      assert.equal(scanAnchors(e).size, 0);
      const last = leaves(e).at(-1);
      pasteIR(ctx, last.start + last.len, last.start + last.len, cut.read(html, e, last.start, last.start));
      assert.deepEqual([...scanAnchors(e).values()].map((a) => [a.id, a.quote]), [['c1', 'A dot'], ['c2', 'x^2']]);
      assert.ok(!JSON.stringify(cut.read(html, e, 0, 0)).includes('"c'), 'they have a place now');
    });

    test('a comment inside one table cell is found', () => {
      const e = seeded(TpwEditor);
      e.insertTable(0, 2, 2, 1, 0);
      const at = leaves(e)[1].start;
      e.applyEdit(at, at, 'in a \u{1F600} cell', 1, 0);
      assert.ok(addAnchor(ctxOf(e), at + 5, at + 7, 'c1'));
      assert.equal(scanAnchors(e).get('c1').quote, '\u{1F600}');
    });

    test('removing a comment that spans runs is one undo step', () => {
      const e = seeded(TpwEditor);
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
      const e = seeded(TpwEditor);
      const [l0] = leaves(e);
      addAnchor(ctxOf(e), l0.start + 6, l0.start + 10, 'c1'); // beta
      e.applyEdit(l0.start, l0.start, '>>', 1, 2000, -1);
      assert.equal(scanAnchors(e).get('c1').quote, 'beta');
      e.applyEdit(l0.start + 10, l0.start + 10, '-', 1, 3000, -1); // inside "beta" after the shift
      assert.equal(scanAnchors(e).get('c1').quote, 'be-ta');
    });

    test('typing at either edge stays outside the comment', () => {
      const e = seeded(TpwEditor);
      const [l0] = leaves(e);
      addAnchor(ctxOf(e), l0.start + 6, l0.start + 10, 'c1');
      e.applyEdit(l0.start + 10, l0.start + 10, '!', 1, 2000, -1);
      e.applyEdit(l0.start + 6, l0.start + 6, '<', 1, 3000, -1);
      assert.equal(scanAnchors(e).get('c1').quote, 'beta');
    });

    test('deleting the commented text leaves no anchor and undo brings it back', () => {
      const e = seeded(TpwEditor);
      const [l0] = leaves(e);
      addAnchor(ctxOf(e), l0.start + 6, l0.start + 10, 'c1');
      e.applyEdit(l0.start + 5, l0.start + 11, '', 1, 2000, -1);
      assert.equal(scanAnchors(e).has('c1'), false);
      e.undo();
      assert.equal(scanAnchors(e).get('c1').quote, 'beta');
    });

    test('an AnchorIndex kept through random edits equals a fresh scan', () => {
      const plain = (anchors) => [...anchors.values()]
        .map(({ id, from, to, idx, ranges, quote }) => ({ id, from, to, idx, ranges, quote }))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      let seed = 7;
      const rnd = (n) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      const texts = ['', 'x', 'a\nb', '\u{1F680}', 'more text'];
      for (let round = 0; round < 25; round++) {
        const e = seeded(TpwEditor, 'alpha \u{1F600} beta gamma\ndelta epsilon\n\nzeta eta theta iota');
        const peer = seeded(TpwEditor, 'alpha \u{1F600} beta gamma\ndelta epsilon\n\nzeta eta theta iota');
        const ctx = ctxOf(e);
        const index = new AnchorIndex(e, COMMENT_KEY, { ids: commentIds });
        index.update();
        // Leaf edges and character starts only: the core snaps the rest, and
        // the mock does not.
        const spot = (ed) => {
          const row = leaves(ed)[rnd(leaves(ed).length)];
          const chars = [...row.text.slice(0, row.len)];
          return row.start + chars.slice(0, rnd(chars.length + 1)).join('').length;
        };
        for (let step = 0; step < 30; step++) {
          const [a, b] = [spot(e), spot(e)].sort((x, y) => x - y);
          const what = rnd(9);
          if (what < 3) e.applyEdit(a, what ? a : b, texts[rnd(texts.length)], 1, step * 1000);
          else if (what < 5) addAnchor(ctx, a, b, `c${rnd(4)}`);
          else if (what === 5) removeAnchor(ctx, `c${rnd(4)}`);
          else if (what === 6) e.undo();
          else if (what === 7) e.redo();
          // The mock can leave a cell outside its table when tables, undo and
          // a peer mix, and has no position map for one.
          else if (rnd(3) === 0 && name === 'wasm') e.insertTable(a, 2, 2, 1, step * 1000);
          else {
            const at = spot(peer);
            peer.applyEdit(at, at, 'peer', 2, step * 1000);
            for (const [from, to] of [[e, peer], [peer, e]]) {
              const s = from.collabSendable();
              if (!s) continue;
              from.collabReceive(s.batch, true, []);
              to.collabReceive(s.batch, false, []);
            }
          }
          // Several edits can go by between two updates.
          if (rnd(3)) assert.ok(index.update());
        }
        index.update();
        assert.deepEqual(plain(index.anchors), plain(scanAnchors(e)), `round ${round}`);
      }
    });

    test('an AnchorIndex reads only what an edit touched, and starts again after a load', () => {
      const e = seeded(TpwEditor, Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n'));
      const rows = leaves(e);
      addAnchor(ctxOf(e), rows[2000].start, rows[2000].start + 4, 'c1');
      const index = new AnchorIndex(e, COMMENT_KEY, { ids: commentIds, pacer: { due: () => false, reset() {} } });
      index.update();
      let read = 0;
      const blocks = e.blocks;
      e.blocks = function (from, to) {
        read += to - from;
        return blocks.call(this, from, to);
      };
      e.applyEdit(rows[5].start, rows[5].start, 'a\nb', 1, 0);
      assert.ok(index.update());
      assert.ok(read < 20, `${read} blocks read`);
      const a = index.anchors.get('c1');
      const shift = leaves(e)[2001].start - rows[2000].start;
      assert.deepEqual([a.from, a.idx], [rows[2000].start + shift, 2001]);
      e.load('nothing here', 0);
      assert.ok(index.update());
      assert.equal(index.anchors.size, 0);
    });

    test('a long scan runs in slices, reads what was just edited first and says when it is done', async () => {
      const e = seeded(TpwEditor, Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n'));
      const rows = leaves(e);
      const ctx = ctxOf(e);
      addAnchor(ctx, rows[1900].start, rows[1900].start + 4, 'far');
      let ready = 0;
      const index = new AnchorIndex(e, COMMENT_KEY, { ids: commentIds, onReady: () => ready++, pacer: { due: () => true, reset() {} } });
      assert.equal(index.update(), false);
      addAnchor(ctx, rows[1000].start, rows[1000].start + 4, 'near');
      assert.equal(index.update(), false);
      assert.deepEqual([...index.anchors.keys()], ['near']);
      e.applyEdit(rows[0].start, rows[0].start, 'typed while it reads ', 1, 0);
      await new Promise((r) => { const poll = () => (index.ready ? r() : setTimeout(poll, 1)); poll(); });
      assert.equal(ready, 1);
      assert.deepEqual([...index.anchors.keys()], ['near', 'far']);
      assert.equal(index.anchors.get('far').from, scanAnchors(e).get('far').from);
    });

    test('rewriteComments reports no change when nothing differs', () => {
      const e = seeded(TpwEditor);
      const [l0] = leaves(e);
      assert.equal(rewriteComments(ctxOf(e), l0.start, l0.start + 5, (v) => v), false);
      assert.equal(removeAnchor(ctxOf(e), 'missing'), false);
    });

    test('copy drops the comment ids from the clipboard payloads', () => {
      const e = seeded(TpwEditor);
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
    const spans = find(mk('c1 c2'), (n) => n.className === 'tpw-comment');
    assert.equal(spans.length, 1);
    assert.equal(spans[0].dataset.comment, 'c1 c2');
    assert.equal(find(mk('"><b>'), (n) => n.className === 'tpw-comment').length, 0);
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

  test('cards of one line stand in the order of its text, whatever box each mark has', () => {
    const items = [{ id: 'a', y: 98, h: 60, at: 40 }, { id: 'b', y: 100, h: 60, at: 3 }, { id: 'c', y: 101, h: 60, at: 20 }, { id: 'd', y: 125, h: 60, at: 60 }];
    const tops = layoutCards(items);
    assert.deepEqual([...items].sort((x, y) => tops.get(x.id) - tops.get(y.id)).map((it) => it.id), ['b', 'c', 'a', 'd']);
    noOverlap(items, tops);
  });

  test('what stands above the cards keeps its room, whichever card is in use', () => {
    const items = [{ id: 'a', y: 4, h: 60, at: 1 }, { id: 'b', y: 30, h: 60, at: 2 }, { id: 'c', y: 60, h: 60, at: 3 }];
    for (const pinned of [null, 'a', 'b', 'c']) {
      const tops = layoutCards(items, { pinned, floor: 28 });
      assert.equal(Math.min(...tops.values()), 28, `pinned ${pinned}`);
      noOverlap(items, tops);
    }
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

  test('a pinned card with more above it than fits stays beside its text, and the first of them go below it', () => {
    const items = Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, y: i * 25, h: 90 }));
    const sorted = (tops) => [...tops].sort();
    assert.deepEqual(sorted(layoutCards(items, { pinned: 'c5' })), sorted(layoutCards(items)), 'however far it goes');
    const tops = layoutCards(items, { pinned: 'c5', reach: 300 });
    noOverlap(items, tops);
    assert.ok(tops.get('c5') >= 125 && tops.get('c5') <= 125 + 90, `${tops.get('c5')}`);
    const order = [...items].sort((a, b) => tops.get(a.id) - tops.get(b.id)).map((i) => i.id);
    assert.deepEqual(order, ['c3', 'c4', 'c5', 'c0', 'c1', 'c2', 'c6', 'c7']);
  });

  test('two panels beside one page make one column', () => {
    const page = {};
    const moves = [];
    const a = new MarginCards(page, { moved: (tops) => moves.push(['a', tops]) });
    const b = new MarginCards(page, { moved: (tops) => moves.push(['b', tops]) });
    const notes = [{ id: 'x', y: 0, h: 50 }, { id: 'z', y: 40, h: 50 }];
    const edits = [{ id: 'x', y: 20, h: 50 }];
    assert.deepEqual([...a.layout(notes)], [['x', 0], ['z', 58]]);
    assert.deepEqual([...b.layout(edits)], [['x', 58]], 'between the two, by its text');
    assert.deepEqual(moves.map(([who, tops]) => [who, [...tops]]), [['a', [['x', 0], ['z', 116]]]]);
    // Nothing moves again once both have been told.
    a.layout(notes);
    b.layout(edits);
    assert.equal(moves.length, 1);
    // The card picked last is the one beside its text.
    a.layout([{ id: 'x', y: 100, h: 50 }, { id: 'z', y: 140, h: 50 }], 'z');
    b.layout([{ id: 'x', y: 120, h: 50 }], 'x');
    assert.deepEqual([[...a.tops], [...b.tops]], [[['x', 62], ['z', 178]], [['x', 120]]]);
    b.remove();
    assert.deepEqual([...a.tops], [['x', 82], ['z', 140]]);
    assert.equal(moves.at(-1)[0], 'a');
  });

  test('a column longer than its text keeps pace with it, and leaves none out', () => {
    // Three cards of 100 to each paragraph of 100.
    const items = Array.from({ length: 90 }, (_, i) => ({ id: `c${i}`, y: 100 * Math.floor(i / 3), h: 92, at: i }));
    const height = 3100;
    const screen = 800;
    const tops = layoutCards(items);
    const seen = new Set();
    let last = null;
    for (let lo = -24; lo <= height - screen + 48; lo += 4) {
      const shown = { lo, hi: lo + screen, height };
      const shift = columnShift(items, tops, shown);
      if (last !== null) assert.ok(Math.abs(shift - last) < 24, `no jump at ${lo}: ${last} to ${shift}`);
      last = shift;
      const on = items.filter((it) => tops.get(it.id) - shift + it.h > lo && tops.get(it.id) - shift < shown.hi);
      for (const it of on) seen.add(it.id);
      assert.ok(on.some((it) => it.y >= lo && it.y < shown.hi), `cards of the text on screen at ${lo}`);
      // The one in use stays with its text.
      assert.equal(columnShift(items, tops, { ...shown, pinned: items.find((it) => it.y >= lo).id }), 0);
    }
    // The last ones stand below the page, where the window scrolls on to.
    assert.ok(seen.size >= items.length - 6, `${seen.size} came by`);
    assert.equal(columnShift(items.slice(0, 3), layoutCards(items.slice(0, 3)), { lo: 0, hi: screen, height }), 0, 'a few cards stay');
    assert.equal(columnShift(items, tops, { lo: 0, hi: screen, height: 700 }), 0, 'nothing to scroll');
  });

  test('random layouts never overlap, with or without a pinned card', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
    for (let round = 0; round < 300; round++) {
      const n = 1 + Math.floor(rnd() * 12);
      const items = Array.from({ length: n }, (_, i) => ({ id: `i${i}`, y: Math.floor(rnd() * 400), h: 20 + Math.floor(rnd() * 120) }));
      const pinned = rnd() < 0.5 ? `i${Math.floor(rnd() * n)}` : null;
      noOverlap(items, layoutCards(items, { pinned }));
      noOverlap(items, layoutCards(items, { pinned, reach: 150 }));
    }
  });
});
