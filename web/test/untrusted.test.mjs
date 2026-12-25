// What a peer, a file or a pasted page may send that no program of ours
// would: each test is a harmless sample of one of them.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CommentStore } from '../src/dom/comments-core.js';
import { irToDocx } from '../src/export/docx.js';

const P = 0;

describe('comments from a peer', () => {
  // A relay passes comment ops on unread, so the time in one is whatever its
  // sender wrote. A Date holds 8.64e15 ms either way and no more.
  for (const time of [1e300, -1e300, 8.64e15 + 1, '1e99', -8.64e15 - 1]) {
    test(`a time no clock shows (${time}) does not stop the document from being saved`, () => {
      const store = new CommentStore();
      store.apply({ op: 'add', thread: { id: 't1', author: { id: '7', name: 'Ada' }, text: 'first', time } });
      store.apply({ op: 'reply', id: 't1', reply: { id: 'r1', author: { id: '8', name: 'Bo' }, text: 'second', time } });
      const thread = store.get('t1');
      assert.equal(thread.replies.length, 1);
      for (const t of [thread.time, thread.replies[0].time]) {
        assert.ok(!Number.isNaN(new Date(t).getTime()), `${t} is no time`);
      }
      const ir = [{ kind: P, inlines: [{ text: 'noted', marks: 0, attrs: { comment: 't1' } }] }];
      const file = irToDocx(ir, { comments: (id) => store.get(id) });
      assert.ok(file.length > 0);
    });
  }

  test('a time a clock shows stays as it is', () => {
    const store = new CommentStore();
    for (const [id, time] of [['a', 0], ['b', 1765000000000], ['c', -1], ['d', 8.64e15]]) {
      store.apply({ op: 'add', thread: { id, author: { name: 'Ada' }, text: 'x', time } });
      assert.equal(store.get(id).time, time);
    }
  });
});

describe('the colour a peer names', () => {
  // The least of a page the caret overlay of the canvas view needs.
  function page() {
    const made = [];
    const element = () => {
      const el = { style: {}, dataset: {}, children: [], classList: { toggle() {} }, hidden: false };
      el.append = (...kids) => el.children.push(...kids);
      el.querySelector = () => null;
      el.remove = () => {};
      Object.defineProperty(el, 'firstChild', { get: () => el.children[0] });
      made.push(el);
      return el;
    };
    return { made, document: { createElement: element }, CSS: { escape: (s) => s }, requestAnimationFrame: (fn) => (fn(), 1), cancelAnimationFrame() {} };
  }

  test('is a colour or it is not used: the name of a picture would have every peer fetch it', async () => {
    const fake = page();
    const before = {};
    for (const key of Object.keys(fake)) {
      if (key === 'made') continue;
      before[key] = globalThis[key];
      globalThis[key] = fake[key];
    }
    try {
      const { attachRemoteCarets } = await import('../src/remote-carets.js');
      const fills = [];
      const view = {
        scrollEl: fake.document.createElement(),
        editor: { len: () => 10 },
        use() {},
        registerDecorationStyle: (cls, style) => fills.push(style.fill),
        _xyFromPos: () => ({ x: 0, y: 20, lineHeight: 18 }),
        _schedulePaint() {},
      };
      const peers = [
        { client: 'a', author: 1, name: 'A', color: 'url(//elsewhere.example/x)', anchor: 1, head: 1 },
        { client: 'b', author: 2, name: 'B', color: 'hsl(210, 70%, 45%)', anchor: 2, head: 2 },
        { client: 'c', author: 3, name: 'C', color: '#1a73e8', anchor: 3, head: 3 },
      ];
      attachRemoteCarets(view, () => peers).update();
      const used = [...fills, ...fake.made.flatMap((el) => (el.style.background ? [el.style.background] : []))];
      assert.ok(used.length >= 9, `${used.length} colours set`);
      for (const colour of used) assert.ok(!/url|elsewhere/.test(colour), colour);
      assert.ok(used.includes('hsl(210, 70%, 45%)') && used.includes('#1a73e8'));
    } finally {
      for (const key of Object.keys(before)) {
        if (before[key] === undefined) delete globalThis[key];
        else globalThis[key] = before[key];
      }
    }
  });
});
