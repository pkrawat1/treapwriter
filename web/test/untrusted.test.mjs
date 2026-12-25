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
