// Unit tests for web/src/ws-transport.js: the position mapping over the core's
// ChangeSet wire format, and the client side of the protocol driven through
// a fake socket and a fake editor (the end-to-end run against the real server
// lives in crates/wordgard-wasm/tests-node/ws-server.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WsTransport, mapPos, unmapPos, mapThroughSteps, unmapThroughSteps } from '../src/ws-transport.js';

const ins = (at, text, len) => ({
  sections: [
    ...(at > 0 ? [{ retain: at }] : []),
    { replace: { insert: text, deleted: '', deletedSpans: [] } },
    ...(len > at ? [{ retain: len - at }] : []),
  ],
});
const del = (from, to, len) => ({
  sections: [
    ...(from > 0 ? [{ retain: from }] : []),
    { replace: { insert: '', deleted: 'x'.repeat(to - from), deletedSpans: [] } },
    ...(len > to ? [{ retain: len - to }] : []),
  ],
});

test('mapPos follows ChangeSet::map_pos on seams and inside deletions', () => {
  const cs = ins(3, 'ab', 10);
  assert.equal(mapPos(cs, 2), 2);
  assert.equal(mapPos(cs, 3, 'after'), 5);
  assert.equal(mapPos(cs, 3, 'before'), 3);
  assert.equal(mapPos(cs, 4), 6);
  const d = del(2, 6, 10);
  assert.equal(mapPos(d, 4), 2);
  assert.equal(mapPos(d, 6), 2);
  assert.equal(mapPos(d, 8), 4);
  // Surrogate pairs count as two units, as in the core.
  assert.equal(mapPos(ins(0, '😀', 4), 1), 3);
});

test('unmapPos inverts mapPos outside the changed range', () => {
  let s = 12345;
  const rand = (n) => ((s = (s * 1103515245 + 12345) >>> 0) % n);
  for (let i = 0; i < 500; i++) {
    const len = 1 + rand(30);
    const at = rand(len + 1);
    const cs = rand(2) ? ins(at, 'xyz'.slice(0, 1 + rand(3)), len) : del(at, Math.min(len, at + rand(5)), len);
    const p = rand(len + 1);
    const touched = cs.sections.some((x) => x.replace) && p >= at && p <= at + 5;
    if (touched) continue;
    assert.equal(unmapPos(cs, mapPos(cs, p)), p, JSON.stringify({ cs, p }));
  }
  // Inside inserted text collapses to the insertion point.
  assert.equal(unmapPos(ins(3, 'abcd', 10), 5), 3);
});

test('mark and block steps never move positions', () => {
  const steps = [
    { mark: { from: 0, to: 4, mark: 1, on: true, prev: [] } },
    { block: { openPos: 0, kind: 1, prev: 0 } },
    { replace: ins(0, 'Q', 9) },
  ];
  assert.equal(mapThroughSteps(steps, 5), 6);
  assert.equal(unmapThroughSteps(steps, 6), 5);
});

// --- protocol behaviour --------------------------------------------------------

class FakeSocket {
  static last = null;
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeSocket.last = this;
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(text) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  deliver(msg) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

// Counts versions only: enough to observe what the transport applies.
function fakeEditor() {
  return {
    v: 0,
    pending: [],
    received: [],
    loads: 0,
    collabVersion() {
      return this.v;
    },
    collabSendable() {
      return this.pending.length ? { version: this.v, batch: { author: 1, changes: this.pending } } : null;
    },
    collabReceive(batch, own) {
      this.received.push({ n: batch.changes.length, own });
      if (own) this.pending.splice(0, batch.changes.length);
      this.v += batch.changes.length;
      return new Uint32Array([0, 0]);
    },
    load() {
      this.loads++;
      this.v = 0;
      this.pending = [];
    },
    len() {
      return 100;
    },
  };
}

const step = { replace: ins(0, 'a', 10) };
const batch = (from, n, own = false) => ({ from, version: from + n, own, batch: { author: 2, changes: Array(n).fill(step) } });
const tick = () => new Promise((r) => setTimeout(r, 0));

async function joined(editor, opts = {}) {
  const t = new WsTransport({ url: 'ws://x/ws', doc: 'd', editor, author: 1, WebSocketImpl: FakeSocket, minBackoffMs: 1, maxBackoffMs: 2, ...opts });
  t.connect();
  await tick();
  const ws = FakeSocket.last;
  ws.deliver({ type: 'welcome', epoch: 'e1', version: 0, seed: { text: '', author: 0 }, batches: [], peers: [] });
  return { t, ws };
}

test('batches already reached are skipped, so stale catch-up never double-applies', async () => {
  const editor = fakeEditor();
  const { t, ws } = await joined(editor);
  editor.pending = [step];
  t.submit();
  assert.equal(ws.sent.at(-1).type, 'submit');
  ws.deliver({ type: 'batch', ...batch(0, 2) });
  ws.deliver({ type: 'stale', version: 2, batches: [batch(0, 2)] });
  assert.equal(editor.v, 2);
  assert.deepEqual(editor.received, [{ n: 2, own: false }]);
  // Resubmitted at the new version after the stale reply.
  assert.deepEqual([ws.sent.at(-1).type, ws.sent.at(-1).version], ['submit', 2]);
  t.close();
});

test('onRemote gets plain arrays even when the editor returns a typed array', async () => {
  const editor = fakeEditor();
  const seen = [];
  const { t, ws } = await joined(editor, { onRemote: (m) => seen.push(m) });
  ws.deliver({ type: 'batch', ...batch(0, 1) });
  assert.ok(Array.isArray(seen[0]));
  t.close();
});

test('a reconnect rejoins with epoch and version and resends unconfirmed steps', async () => {
  const editor = fakeEditor();
  const { t, ws } = await joined(editor);
  ws.deliver({ type: 'batch', ...batch(0, 3) });
  editor.pending = [step, step];
  t.submit();
  ws.close(); // network drop with the submit unanswered
  await new Promise((r) => setTimeout(r, 20));
  const ws2 = FakeSocket.last;
  assert.notEqual(ws2, ws);
  const join = ws2.sent[0];
  assert.deepEqual([join.type, join.epoch, join.version], ['join', 'e1', 3]);
  // The server had accepted the lost submit: it comes back as own in catch-up.
  ws2.deliver({ type: 'welcome', epoch: 'e1', version: 4, batches: [{ ...batch(3, 1, true) }], peers: [] });
  assert.equal(editor.v, 4);
  assert.equal(editor.pending.length, 1);
  assert.deepEqual([ws2.sent.at(-1).type, ws2.sent.at(-1).version, ws2.sent.at(-1).steps.length], ['submit', 4, 1]);
  assert.equal(editor.loads, 1, 'resume does not reload');
  t.close();
});

test('a submit goes out in parts that each fit a frame', async () => {
  const editor = fakeEditor();
  const { t, ws } = await joined(editor);
  const big = { replace: ins(0, 'a'.repeat(3 << 20), 10) };
  editor.pending = [step, big, big, step];
  t.submit();
  const parts = ws.sent.filter((m) => m.type === 'submit');
  assert.deepEqual(parts.map((m) => [m.version, m.steps.length, m.more]), [[0, 2, true], [0, 2, undefined]]);
  t.submit();
  assert.equal(ws.sent.filter((m) => m.type === 'submit').length, 2, 'one submit in flight at a time');
  t.close();
});

test('a rejected submit reloads from a fresh seed', async () => {
  const editor = fakeEditor();
  const events = [];
  const { t, ws } = await joined(editor);
  t.onEvent = (e) => events.push(e.type);
  editor.pending = [step];
  t.submit();
  ws.deliver({ type: 'rejected', message: 'does not apply' });
  await new Promise((r) => setTimeout(r, 20));
  const ws2 = FakeSocket.last;
  assert.equal(ws2.sent[0].epoch, undefined, 'rejoins without an epoch');
  ws2.deliver({ type: 'welcome', epoch: 'e1', version: 0, seed: { text: '', author: 0 }, batches: [], peers: [] });
  assert.equal(editor.loads, 2);
  assert.ok(events.includes('rejected') && events.includes('reset'));
  t.close();
});

test('peer presence is mapped through batches and drawn through local pending steps', async () => {
  const editor = fakeEditor();
  const { t, ws } = await joined(editor);
  ws.deliver({ type: 'presence', client: 'p', author: 2, name: 'P', color: '#f00', version: 0, anchor: 4, head: 6 });
  ws.deliver({ type: 'batch', ...batch(0, 1) }); // inserts one unit at 0
  let [p] = t.remotePresence();
  assert.deepEqual([p.anchor, p.head], [5, 7]);
  editor.pending = [{ replace: ins(0, 'zz', 11) }];
  [p] = t.remotePresence();
  assert.deepEqual([p.anchor, p.head], [7, 9]);
  // A relay from an older version is moved forward through recent history.
  ws.deliver({ type: 'presence', client: 'p', author: 2, name: 'P', color: '#f00', version: 0, anchor: 1, head: 1 });
  [p] = t.remotePresence();
  assert.deepEqual([p.version, p.anchor], [1, 4]);
  ws.deliver({ type: 'leave', client: 'p' });
  assert.equal(t.remotePresence().length, 0);
  t.close();
});

test('local presence is sent in confirmed coordinates', async () => {
  const editor = fakeEditor();
  const { t, ws } = await joined(editor);
  editor.pending = [{ replace: ins(0, 'abc', 10) }];
  t.setPresence(5, 7);
  await new Promise((r) => setTimeout(r, 60));
  const msg = ws.sent.filter((m) => m.type === 'presence').at(-1);
  assert.deepEqual([msg.version, msg.anchor, msg.head], [0, 2, 4]);
  t.close();
});
