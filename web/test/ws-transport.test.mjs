// Unit tests for web/src/ws-transport.js: the position mapping over the core's
// ChangeSet wire format, and the client side of the protocol driven through
// a fake socket and a fake editor (the end-to-end run against the real server
// lives in crates/treapwriter-wasm/tests-node/ws-server.test.mjs).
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
    content: '',
    blockCount() {
      return this.content.split('\n').length;
    },
    textContent() {
      return this.content;
    },
    toJSON() {
      if (this.broken) throw new Error('waiting for a repair');
      return { v: 1, blocks: this.content.split('\n') };
    },
    fromJSON(snap) {
      this.loads++;
      this.content = snap.blocks.join('\n');
    },
    collabJoin(version) {
      this.v = version;
      this.pending = [];
    },
    collabVersion() {
      return this.v;
    },
    collabSendable() {
      return this.collabPending();
    },
    collabPending() {
      return this.pending.length ? { version: this.v, batch: { author: 1, changes: this.pending } } : null;
    },
    collabPendingCount() {
      return this.pending.length;
    },
    collabReceive(batch, own) {
      this.received.push({ n: batch.changes.length, own });
      if (own) this.pending.splice(0, batch.changes.length);
      this.v += batch.changes.length;
      return new Uint32Array([0, 0]);
    },
    load(text) {
      this.loads++;
      this.content = text;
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

test('an author the server cannot take is refused at once, and not by a socket that never opens', () => {
  const made = (author) => new WsTransport({ url: 'ws://x/ws', doc: 'd', editor: fakeEditor(), author, WebSocketImpl: FakeSocket });
  for (const author of [70000, -1, 1.5, '7', undefined]) assert.throws(() => made(author), /65535/);
  assert.equal(made(65535).author, 65535);
});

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

// Holds the page up for as long as a core with much to rebase.
function slowEditor() {
  const editor = fakeEditor();
  const receive = editor.collabReceive;
  editor.collabReceive = function (...args) {
    for (const end = performance.now() + 2; performance.now() < end; );
    return receive.apply(this, args);
  };
  return editor;
}

const missed = (n) => Array.from({ length: n }, (_, i) => batch(i, 1));
const back = { type: 'welcome', epoch: 'e1', version: 60, digest: 'd60', batches: missed(60), peers: [] };

async function until(done) {
  for (const end = performance.now() + 5000; !done(); await tick()) assert.ok(performance.now() < end, 'in time');
}

// Joined, cut off, and with a new socket.
async function returned(editor, opts) {
  const { t, ws } = await joined(editor, opts);
  ws.close();
  await until(() => FakeSocket.last !== ws && FakeSocket.last.sent.length);
  return { t, ws: FakeSocket.last };
}

test('the page has turns during a long catch-up, and what comes meanwhile waits', async () => {
  const editor = slowEditor();
  const at = [];
  const { t, ws } = await returned(editor, { onPresence: () => at.push(editor.v) });
  editor.pending = [step];
  at.length = 0;
  ws.deliver(back);
  const first = editor.v;
  assert.ok(first > 0 && first < 60, `${first} of 60 in one go`);
  for (let v = 60; v < 100; v++) ws.deliver({ type: 'batch', ...batch(v, 1), digest: `d${v + 1}` });
  ws.deliver({ type: 'presence', client: 'x', author: 2, version: 100, anchor: 3, head: 3 });
  // A key in between waits with the rest: it would only be refused.
  editor.pending.push(step);
  t.submit();
  assert.equal(ws.sent.at(-1).type, 'join');
  assert.equal(t.digest, null);
  const turns = [first];
  await until(() => turns.push(editor.v) && t.peers.size);
  const most = Math.max(...turns.slice(1).map((v, i) => v - turns[i]));
  assert.ok(most < 30, `${most} of 100 in one go`);
  assert.deepEqual(at, [60, 100]);
  assert.equal(t.digest, 'd100');
  assert.equal(t.peers.get('x').anchor, 3);
  const sent = ws.sent.filter((m) => m.type === 'submit');
  assert.deepEqual(sent.map((m) => [m.version, m.steps.length]), [[60, 2]]);
  t.close();
});

test('a catch-up ends with its socket, and the next one goes on from there', async () => {
  const editor = slowEditor();
  const { t, ws } = await returned(editor);
  t.digest = 'd0';
  ws.deliver(back);
  ws.deliver({ type: 'batch', ...batch(60, 1) });
  const { v } = editor;
  ws.close();
  await until(() => FakeSocket.last !== ws && FakeSocket.last.sent.length);
  assert.equal(editor.v, v);
  const next = FakeSocket.last;
  assert.equal(next.sent[0].version, v);
  assert.ok(!('digest' in next.sent[0]), 'the last one known is of another version');
  next.deliver({ ...back, batches: back.batches.slice(v) });
  await until(() => t.joined);
  assert.equal(editor.v, 60);
  assert.equal(editor.received.length, 60);
  t.close();
});

// As routeRemote in dom/collab.js makes it: draws once for all it is handed.
function drawingEditor() {
  const editor = slowEditor();
  editor.drawn = [];
  editor.collabReceiveAll = function (batches, positions) {
    let out = positions;
    let any = false;
    try {
      for (const b of batches) {
        out = this.collabReceive(b, false, positions);
        any = true;
      }
    } finally {
      if (any) this.drawn.push(this.v);
    }
    return out;
  };
  return editor;
}

const told = (t) => {
  const seen = [];
  t.onEvent = (e) => ['rebase', 'confirm', 'gap', 'error'].includes(e.type) && seen.push([e.type, e.version ?? e.message]);
  return seen;
};

test('a long catch-up is drawn once for each turn, and hosts still hear of every batch', async () => {
  const editor = drawingEditor();
  const heard = [];
  const { t, ws } = await returned(editor, { onRemote: (mapped, own, b) => heard.push([Array.isArray(mapped), own, b.changes.length]) });
  const seen = told(t);
  editor.pending = [step];
  t.peers.set('x', { client: 'x', author: 2, version: 0, anchor: 3, head: 3 });
  // The tenth is ours: the server had it, and the socket went before we heard.
  const batches = missed(60).map((b, i) => ({ ...b, own: i === 9 }));
  ws.deliver({ ...back, batches });
  await until(() => t.joined);
  assert.deepEqual(editor.received.map((r) => r.own), batches.map((b) => b.own));
  assert.deepEqual(seen, batches.map((b) => [b.own ? 'confirm' : 'rebase', b.version]));
  assert.deepEqual(heard, batches.map((b) => [true, b.own, 1]));
  assert.ok(editor.drawn.length > 2 && editor.drawn.length < 30, `drawn ${editor.drawn.length} times`);
  assert.deepEqual(t.history.map((h) => h.version), batches.map((b) => b.version));
  t.close();
});

test('batches in a catch-up that are there already are left out, and a gap in it is seen', async () => {
  const editor = drawingEditor();
  const { t, ws } = await returned(editor);
  const seen = told(t);
  ws.deliver({ type: 'welcome', epoch: 'e1', version: 9, batches: [batch(0, 2), batch(0, 1), batch(2, 1), batch(5, 1), batch(6, 1)], peers: [] });
  await until(() => seen.some(([type]) => type === 'gap'));
  assert.equal(editor.v, 3);
  assert.deepEqual(seen, [['rebase', 2], ['rebase', 3], ['gap', 3]]);
  t.close();
});

test('a batch that the core refuses halfway through a catch-up is the one that is told of', async () => {
  const editor = drawingEditor();
  const { t, ws } = await returned(editor);
  const receive = editor.collabReceive;
  editor.collabReceive = function (...args) {
    if (this.v === 3) throw new Error('refused by the core');
    return receive.apply(this, args);
  };
  const seen = told(t);
  ws.deliver(back);
  await until(() => seen.some(([type]) => type === 'error'));
  assert.deepEqual(seen, [['rebase', 1], ['rebase', 2], ['rebase', 3], ['error', 'refused by the core']]);
  assert.equal(editor.received.length, 3);
  assert.equal(editor.drawn.at(-1), 3);
  assert.equal(ws.readyState, 3);
  t.close();
});

test('a message that a page cannot take does not keep back those after it', async () => {
  const editor = fakeEditor();
  const { t, ws } = await joined(editor, {
    onComments: (ops) => {
      if (!ops.length) return;
      ws.deliver({ type: 'batch', ...batch(0, 1) });
      throw new Error('a fault of the page');
    },
  });
  assert.throws(() => ws.deliver({ type: 'comment', seq: 1, client: 'x', n: 1, op: {} }), /a fault of the page/);
  await until(() => editor.v === 1);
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

const seeded = (text, extra = {}) => ({ type: 'welcome', epoch: 'e1', version: 0, seed: { text, author: 0 }, batches: [], peers: [], ...extra });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// A transport that joined, with every `reset` event it raised after that.
async function watched(opts) {
  const editor = fakeEditor();
  const { t, ws } = await joined(editor, opts);
  const resets = [];
  t.onEvent = (e) => e.type === 'reset' && resets.push(e);
  return { editor, t, ws, resets };
}

test('a rejected submit reloads from a fresh seed and hands back what it replaced', async () => {
  const { editor, t, ws, resets } = await watched();
  editor.content = 'mine\nand more';
  editor.pending = [step, step];
  t.submit();
  ws.deliver({ type: 'rejected', message: 'does not apply' });
  // Typed while the reload was on its way: that belongs to the copy too.
  editor.content += ' 🎉';
  await wait(20);
  const ws2 = FakeSocket.last;
  assert.equal(ws2.sent[0].epoch, undefined, 'rejoins without an epoch');
  ws2.deliver(seeded('theirs'));
  assert.equal(editor.loads, 2);
  assert.equal(resets.length, 1);
  assert.deepEqual(resets[0].snapshot, { v: 1, blocks: ['mine', 'and more 🎉'] });
  assert.deepEqual([resets[0].lostChanges, resets[0].reason], [2, 'does not apply']);

  // From here on it resumes like any other.
  ws2.close();
  await wait(20);
  assert.equal(FakeSocket.last.sent[0].epoch, 'e1');
  t.close();
});

test('an edit no frame can hold reloads instead of closing the socket for ever', async () => {
  const { editor, t, ws, resets } = await watched();
  editor.content = 'mine';
  // In characters it would fit; in the bytes they take it does not.
  editor.pending = [step, { replace: ins(0, '\u6f22'.repeat(23 << 20), 10) }];
  t.submit();
  assert.equal(ws.sent.filter((m) => m.type === 'submit').length, 0);
  await wait(20);
  FakeSocket.last.deliver(seeded('theirs'));
  assert.deepEqual(resets.map((r) => r.snapshot), [{ v: 1, blocks: ['mine'] }]);
  assert.match(resets[0].reason, /23 million characters/);
  t.close();
});

test('a server without the history raises reset, unless it has the same document', async () => {
  const { editor, t, ws, resets } = await watched();
  editor.content = 'mine';
  ws.close();
  await wait(20);
  FakeSocket.last.deliver(seeded('seed', { epoch: 'e2' }));
  assert.deepEqual(resets.at(-1).snapshot, { v: 1, blocks: ['mine'] });
  assert.match(resets.at(-1).reason, /history/);
  FakeSocket.last.close();
  await wait(20);
  FakeSocket.last.deliver(seeded('seed', { epoch: 'e3' }));
  assert.equal(resets.length, 2);
  assert.equal(resets[1].snapshot, null, 'nothing was lost this time');
  t.close();
});

test('the digest of what was last taken goes into a rejoin', async () => {
  const { t, ws } = await watched();
  const digestSent = async () => {
    FakeSocket.last.close();
    await wait(20);
    return FakeSocket.last.sent[0].digest;
  };
  ws.deliver({ type: 'batch', ...batch(0, 1), digest: 'd1' });
  ws.deliver({ type: 'comment', seq: 1, client: 'x', n: 1, op: {}, digest: 'd2' });
  ws.deliver({ type: 'pong' });
  assert.equal(await digestSent(), 'd2');
  FakeSocket.last.deliver({ type: 'welcome', epoch: 'e1', version: 2, batches: [batch(1, 1)], peers: [], digest: 'd3' });
  // A gap: this batch is not part of what the editor has.
  FakeSocket.last.deliver({ type: 'batch', ...batch(5, 1), digest: 'd6' });
  await wait(20);
  assert.deepEqual([FakeSocket.last.sent[0].version, FakeSocket.last.sent[0].digest], [2, 'd3']);
  t.close();
});

test('a seed for the same epoch means the server lost the end of its log', async () => {
  const { editor, t, ws, resets } = await watched();
  editor.content = 'mine';
  t.sendComment({ op: 'resolve', id: 't1', value: true });
  ws.close();
  await wait(20);
  FakeSocket.last.deliver(seeded('theirs'));
  assert.match(resets[0].reason, /lost the latest changes/);
  assert.deepEqual([resets[0].same, resets[0].lostComments], [false, []]);
  assert.equal(FakeSocket.last.sent.filter((m) => m.type === 'comment').length, 1, 'the document is still there, so it is sent');
  t.close();
});

test('unsent comments go with a lost document, unless the server has it again', async () => {
  const { editor, t, ws, resets } = await watched();
  const op = { op: 'resolve', id: 't1', value: true };
  const comments = () => FakeSocket.last.sent.filter((m) => m.type === 'comment').map((m) => m.op);
  editor.content = 'mine';
  t.sendComment(op);
  ws.close();
  await wait(20);
  t.sendComment(op);
  FakeSocket.last.deliver(seeded('mine', { epoch: 'e2' }));
  assert.deepEqual([resets[0].same, resets[0].snapshot, resets[0].lostComments], [true, null, []]);
  assert.deepEqual(comments(), [op, op]);
  FakeSocket.last.close();
  await wait(20);
  FakeSocket.last.deliver(seeded('seed', { epoch: 'e3' }));
  assert.deepEqual([resets[1].same, resets[1].lostComments], [false, [op, op]]);
  assert.deepEqual(comments(), []);
  assert.ok(!t.hasUnsent());
  t.close();
});

test('a comment op the server refuses is not sent again', async () => {
  const { t, ws } = await watched();
  const errors = [];
  t.onEvent = (e) => e.type === 'error' && errors.push(e.message);
  t.sendComment({ op: 'reply', id: 't1' });
  t.sendComment({ op: 'resolve', id: 't1', value: true });
  const [first] = ws.sent.filter((m) => m.type === 'comment');
  ws.deliver({ type: 'error', message: 'too long', comment: first.n });
  assert.deepEqual(errors, ['too long']);
  ws.close();
  await wait(20);
  FakeSocket.last.deliver({ type: 'welcome', epoch: 'e1', version: 0, batches: [], peers: [] });
  assert.deepEqual(FakeSocket.last.sent.filter((m) => m.type === 'comment').map((m) => m.op.op), ['resolve']);
  t.close();
});

test('a document that cannot be saved as it is keeps its text', async () => {
  const { editor, t, ws, resets } = await watched();
  editor.content = 'one\n\ntwo 🎉';
  editor.broken = true;
  ws.close();
  await wait(20);
  FakeSocket.last.deliver(seeded('seed', { epoch: 'e2' }));
  const texts = resets[0].snapshot.blocks.map((b) => b.runs.map((r) => r.text).join(''));
  assert.deepEqual(texts, ['one', '', 'two 🎉']);
  t.close();
});

test('a batch this build refuses keeps the copy through a load that breaks off', async () => {
  const { editor, t, ws, resets } = await watched();
  const receive = editor.collabReceive;
  editor.content = 'mine';
  editor.collabReceive = () => {
    throw new Error('unknown step');
  };
  ws.deliver({ type: 'batch', ...batch(0, 1) });
  for (let i = 0; i < 2; i++) {
    await wait(20);
    assert.equal(FakeSocket.last.sent[0].epoch, undefined);
    FakeSocket.last.deliver(seeded('theirs', { version: 1, batches: [batch(0, 1)] }));
    assert.equal(resets.length, 0);
  }
  editor.collabReceive = receive;
  await wait(20);
  FakeSocket.last.deliver(seeded('theirs', { version: 1, batches: [batch(0, 1)] }));
  assert.deepEqual(resets.map((r) => r.snapshot), [{ v: 1, blocks: ['mine'] }]);
  t.close();
});

test('a reload applies the batches this client sent like anyone else\u2019s', async () => {
  const { editor, t, ws } = await watched();
  editor.pending = [step];
  t.submit();
  ws.deliver({ type: 'batch', ...batch(0, 1, true) });
  ws.close();
  await wait(20);
  editor.received = [];
  FakeSocket.last.deliver(seeded('', { version: 1, batches: [batch(0, 1, true)] }));
  assert.deepEqual(editor.received, [{ n: 1, own: false }]);
  t.close();
});

test('a seed with a checkpoint loads it and goes on from its version', async () => {
  const editor = fakeEditor();
  const { t, ws } = await joined(editor);
  ws.close();
  await wait(20);
  const checkpoint = { version: 40, hash: 'h', snapshot: { v: 1, blocks: ['at', 'forty'] } };
  FakeSocket.last.deliver({ ...seeded('old'), epoch: 'e2', version: 42, seed: { text: 'old', author: 0, checkpoint }, batches: [batch(40, 2)] });
  assert.deepEqual([editor.content, editor.v], ['at\nforty', 42]);
  t.close();
});

test('comment ops are resent until the server repeats them, and arrive in its order', async () => {
  const applied = [];
  const { t, ws } = await watched({ onComments: (ops, reset) => applied.push([ops, reset]) });
  assert.deepEqual(applied.shift(), [[], true]);
  t.sendComment('a1');
  t.sendComment('a2');
  assert.ok(t.hasUnsent() && !t.isQuiescent());
  const [first, second] = ws.sent.filter((m) => m.type === 'comment');
  assert.deepEqual([first.op, second.op], ['a1', 'a2']);
  ws.deliver({ type: 'comment', seq: 1, client: 'peer', n: 7, op: 'p1' });
  ws.deliver({ type: 'comment', seq: 2, client: t.clientId, n: first.n, op: 'a1' });
  assert.deepEqual(applied, [[['p1'], false], [['a1'], false]]);
  ws.close();
  t.sendComment('a3');
  await wait(20);
  const ws2 = FakeSocket.last;
  assert.equal(ws2.sent[0].comments, 2);
  // The second had arrived and only its answer was lost.
  ws2.deliver({ type: 'welcome', epoch: 'e1', version: 0, batches: [], comments: [{ seq: 3, client: t.clientId, n: second.n, op: 'a2' }], peers: [] });
  const resent = ws2.sent.filter((m) => m.type === 'comment');
  assert.deepEqual(resent.map((m) => m.op), ['a3']);
  ws2.deliver({ type: 'comment', seq: 4, client: t.clientId, n: resent[0].n, op: 'a3' });
  assert.ok(!t.hasUnsent() && t.isQuiescent());
  t.close();
});

test('a reload starts comments over with the server\u2019s and the own ones on their way', async () => {
  const applied = [];
  const { editor, t, ws } = await watched({ onComments: (ops, reset) => applied.push([ops, reset]) });
  const old = { seq: 1, client: 'peer', n: 1, op: 'p1' };
  ws.deliver({ type: 'comment', ...old });
  t.sendComment('mine');
  editor.pending = [step];
  ws.deliver({ type: 'rejected', message: 'no' });
  await wait(20);
  FakeSocket.last.deliver(seeded('', { comments: [old] }));
  assert.deepEqual(applied.at(-1), [['p1', 'mine'], true]);
  assert.equal(FakeSocket.last.sent.at(-1).op, 'mine');
  // Another history has neither the text nor the comments on it.
  FakeSocket.last.close();
  await wait(20);
  FakeSocket.last.deliver(seeded('', { epoch: 'e2' }));
  assert.deepEqual(applied.at(-1), [[], true]);
  assert.ok(!t.hasUnsent());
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
  assert.deepEqual([msg.version, msg.anchor, msg.head, msg.back], [0, 2, 4, undefined]);
  // Inside the unconfirmed text: where it comes in, and how far from its end.
  t.setPresence(1, 7);
  await new Promise((r) => setTimeout(r, 60));
  const inside = ws.sent.filter((m) => m.type === 'presence').at(-1);
  assert.deepEqual([inside.anchor, inside.head, inside.back], [0, 4, [2, 0]]);
  t.close();
});

test('a comment the page fails on is not counted under the digest from before it', async () => {
  let fail = false;
  const { t, ws } = await watched({
    onComments: () => {
      if (fail) throw new Error('a fault of the page');
    },
  });
  try {
    ws.deliver({ type: 'batch', ...batch(0, 1), digest: 'd1' });
    fail = true;
    assert.throws(() => ws.deliver({ type: 'comment', seq: 1, client: 'x', n: 1, op: {}, digest: 'd2' }), /a fault of the page/);
    ws.close();
    await wait(20);
    const join = FakeSocket.last.sent[0];
    // The server looks the digest up by these two numbers. With the one from
    // before the comment they read as another history, which it answers with
    // a seed, and loading that takes what was typed offline out of the document.
    assert.deepEqual([join.version, join.comments], [1, 1]);
    assert.notEqual(join.digest, 'd1');
  } finally {
    t.close();
  }
});

test('a tab whose timers run once a minute does not take a quiet server for a dead one', async () => {
  const real = { setInterval: globalThis.setInterval, setTimeout: globalThis.setTimeout, now: Date.now };
  let now = real.now();
  let ping = null;
  const waits = [];
  globalThis.setInterval = (fn) => ((ping = fn), 0);
  // Only the wait for a pong is held back. It is the one of five seconds.
  globalThis.setTimeout = (fn, ms, ...rest) => (ms === 5000 ? waits.push(fn) : real.setTimeout(fn, ms, ...rest));
  Date.now = () => now;
  let transport = null;
  try {
    const { t, ws } = await joined(fakeEditor());
    transport = t;
    const events = [];
    t.onEvent = (e) => events.push(e.type);
    // Chrome runs the timers of a tab hidden for five minutes once a minute,
    // those that were due long before with the rest.
    const minute = () => {
      now += 60_000;
      for (const fn of waits.splice(0)) fn();
      ping();
    };
    for (let i = 0; i < 3; i++) {
      minute();
      assert.equal(FakeSocket.last, ws, 'the socket is kept');
      assert.equal(ws.sent.at(-1).type, 'ping');
      now += 50;
      ws.deliver({ type: 'pong' });
    }
    assert.ok(!events.includes('timeout'), 'no timeout while the server answers');
    // One that has stopped answering is still found out, a minute later.
    minute();
    assert.ok(!events.includes('timeout'));
    minute();
    assert.ok(events.includes('timeout'));
  } finally {
    transport?.close();
    Object.assign(globalThis, { setInterval: real.setInterval, setTimeout: real.setTimeout });
    Date.now = real.now;
  }
});
