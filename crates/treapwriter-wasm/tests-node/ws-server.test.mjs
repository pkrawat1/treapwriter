// End-to-end over a real socket: the wasm editor driven by web/src/ws-transport.js
// against a spawned treapwriter-server binary (node 24's global WebSocket).
//
// Build first:  ./scripts/build-wasm.sh  (the server binary is built here with
// `cargo build -p treapwriter-server`, which needs the usual SDKROOT export).

import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WsTransport } from '../../../web/src/ws-transport.js';
import { CommentStore } from '../../../web/src/dom/comments-core.js';

const require = createRequire(import.meta.url);
const { TpwEditor } = require('../pkg-node/treapwriter_wasm.js');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN = join(ROOT, 'target/debug/treapwriter-server');

before(() => {
  execFileSync('cargo', ['build', '-q', '-p', 'treapwriter-server'], { cwd: ROOT, stdio: 'inherit' });
});

function startServer(args = []) {
  return new Promise((resolve, reject) => {
    const proc = spawn(BIN, ['--no-web', '--port', '0', ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d;
      const m = buf.match(/listening on http:\/\/([\d.]+:\d+)/);
      if (m) resolve({ proc, addr: m[1] });
    });
    proc.on('exit', (code) => reject(new Error(`server exited early (${code})`)));
  });
}

function stopServer(s) {
  return new Promise((resolve) => {
    s.proc.removeAllListeners('exit');
    s.proc.on('exit', resolve);
    s.proc.kill('SIGKILL');
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, ms = 10000, what = 'condition') {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 0xffffffff;
  };
}

let clock = 1_000_000;
// Every transport ever made, closed after each test so a failing assertion
// cannot leave reconnect timers keeping node alive.
const open = [];
afterEach(() => {
  for (const t of open.splice(0)) t.close();
});

function makeClient(addr, doc, author, opts = {}) {
  const editor = new TpwEditor();
  const sel = { anchor: 0, head: 0 };
  const events = [];
  const resets = [];
  const store = new CommentStore();
  const t = new WsTransport({
    url: `ws://${addr}/ws`,
    doc,
    editor,
    author,
    name: `user${author}`,
    color: '#123456',
    getPositions: () => [sel.anchor, sel.head],
    onRemote: (mapped) => {
      if (mapped.length >= 2) [sel.anchor, sel.head] = mapped;
    },
    onComments: (ops, reset) => {
      if (reset) store.load(null);
      for (const op of ops) store.apply(op);
    },
    minBackoffMs: 50,
    maxBackoffMs: 200,
    ...opts,
  });
  store.subscribe((op) => t.sendComment(op));
  t.onEvent = (ev) => {
    events.push(ev.type);
    if (ev.type === 'reset') resets.push(ev);
  };
  open.push(t);
  t.connect();
  return { t, editor, sel, events, resets, store, author };
}

const textOf = (e) => e.textContent(0, e.len());

// The first frame a new client of `doc` gets, as text.
function welcomeFrame(addr, doc) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${addr}/ws`);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', doc, client: 'probe', author: 9 }));
    ws.onmessage = (ev) => {
      ws.close();
      resolve(ev.data);
    };
    ws.onerror = reject;
  });
}

function randomEdit(c, rand) {
  const len = c.editor.len();
  const a = Math.floor(rand() * (len + 1));
  const b = Math.min(len, a + Math.floor(rand() * 5));
  const r = rand();
  if (r < 0.6) {
    const words = ['x', 'hey ', '\n', 'é', '🎉'];
    c.editor.applyEdit(a, a, words[Math.floor(rand() * words.length)], c.author, (clock += 1000));
  } else if (r < 0.85) {
    if (b > a) c.editor.applyEdit(a, b, '', c.author, (clock += 1000));
  } else if (b > a) {
    c.editor.toggleMark(a, b, 1 << Math.floor(rand() * 4), true, c.author, (clock += 1000));
  }
  c.sel.anchor = c.sel.head = Math.min(a, c.editor.len());
  c.t.submit();
}

async function serverDoc(addr, doc) {
  const res = await fetch(`http://${addr}/api/docs/${doc}`);
  assert.equal(res.status, 200);
  return res.json();
}

async function settle(clients) {
  await waitFor(() => clients.every((c) => c.t.isQuiescent()), 15000, 'quiescence');
  await sleep(150);
  await waitFor(() => clients.every((c) => c.t.isQuiescent()), 15000, 'quiescence');
}

test('two clients with concurrent edits and an offline spell converge with the server', async () => {
  const server = await startServer();
  try {
    const rand = rng(2024);
    const a = makeClient(server.addr, 'node-conv', 1);
    const b = makeClient(server.addr, 'node-conv', 2);
    await Promise.all([a.t.ready(), b.t.ready()]);
    for (let i = 0; i < 120; i++) {
      if (i === 40) b.t.setOffline(true);
      if (i === 80) b.t.setOffline(false);
      randomEdit(rand() < 0.5 ? a : b, rand);
      if (i % 3 === 0) await sleep(1);
    }
    await settle([a, b]);
    const snap = await serverDoc(server.addr, 'node-conv');
    assert.equal(a.editor.docHash(), snap.hash);
    assert.equal(b.editor.docHash(), snap.hash);
    assert.equal(a.editor.collabVersion(), snap.version);
    assert.ok(b.events.includes('offline') && b.events.includes('online'));
    assert.ok(!a.events.includes('rejected') && !b.events.includes('rejected'));
    a.t.close();
    b.t.close();
  } finally {
    await stopServer(server);
  }
});

test('an editor in a document nobody has edited yet knows that the server has it', async () => {
  const s = await startServer();
  try {
    const a = makeClient(s.addr, 'untouched', 1);
    await waitFor(() => a.t.status === 'online');
    assert.deepEqual([a.editor.collabVersion(), a.editor.collabJoined()], [0, true]);
  } finally {
    stopServer(s);
  }
});

test('a client keeps editing through a server restart and resumes from the log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'treapwriter-ws-'));
  let server = await startServer(['--data', dir]);
  const port = server.addr.split(':')[1];
  try {
    const rand = rng(7);
    const a = makeClient(server.addr, 'node-restart', 1);
    const b = makeClient(server.addr, 'node-restart', 2);
    await Promise.all([a.t.ready(), b.t.ready()]);
    for (let i = 0; i < 30; i++) randomEdit(i % 2 ? a : b, rand);
    await settle([a, b]);
    const epoch = a.t.epoch;

    await stopServer(server);
    // Edits made while the server is down queue up as unconfirmed.
    for (let i = 0; i < 10; i++) randomEdit(i % 2 ? a : b, rand);
    await sleep(300);
    server = await startServer(['--data', dir, '--port', port]);

    await settle([a, b]);
    assert.equal(a.t.epoch, epoch, 'resumed, not reset');
    assert.equal(a.events.filter((e) => e === 'reset').length, 1, 'only the first load reset');
    assert.ok(a.events.filter((e) => e === 'welcome').length >= 2, 'rejoined after the restart');
    const snap = await serverDoc(server.addr, 'node-restart');
    assert.equal(a.editor.docHash(), snap.hash);
    assert.equal(b.editor.docHash(), snap.hash);
    a.t.close();
    b.t.close();
  } finally {
    await stopServer(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('everything typed offline arrives, however long it took', async () => {
  const server = await startServer();
  try {
    const a = makeClient(server.addr, 'node-long', 1);
    const b = makeClient(server.addr, 'node-long', 2);
    await Promise.all([a.t.ready(), b.t.ready()]);
    a.t.setOffline(true);
    const KEYS = 10500;
    for (let i = 0; i < KEYS; i++) a.editor.applyEdit(1 + i, 1 + i, i % 7 ? 'k' : ' ', 1, (clock += 200));
    b.editor.applyEdit(b.editor.len() - 1, b.editor.len() - 1, ' meanwhile', 2, clock);
    b.t.submit();
    a.t.setOffline(false);
    await waitFor(() => a.t.isQuiescent() && b.editor.len() === a.editor.len(), 60000, 'the keys to land');
    assert.ok(!a.events.includes('rejected'));
    const text = b.editor.text(0, b.editor.len());
    assert.ok(text.includes('meanwhile'));
    assert.equal(text.slice(1, KEYS + 1).match(/^[k ]+$/)?.[0].length, KEYS);
    assert.equal(a.editor.docHash(), b.editor.docHash());
  } finally {
    await stopServer(server);
  }
});

test('a connection lost halfway through a catch-up costs no offline work', async () => {
  const server = await startServer();
  try {
    const a = makeClient(server.addr, 'node-halfway', 1);
    const b = makeClient(server.addr, 'node-halfway', 2);
    await Promise.all([a.t.ready(), b.t.ready()]);
    a.t.setOffline(true);
    a.editor.applyEdit(1, 1, 'written on a train ', 1, clock);
    for (let i = 0; i < 40; i++) {
      b.editor.applyEdit(b.editor.len() - 1, b.editor.len() - 1, 'p', 2, (clock += 200));
      b.t.submit();
      await waitFor(() => b.t.isQuiescent());
    }
    const { onRemote } = a.t;
    let taken = 0;
    a.t.onRemote = (...args) => {
      onRemote?.(...args);
      if (++taken === 15) a.t.setOffline(true);
    };
    a.t.setOffline(false);
    await waitFor(() => taken === 15);
    a.t.setOffline(false);
    await settle([a, b]);
    assert.equal(a.events.filter((e) => e === 'reset').length, 1, 'only the first load reset');
    assert.ok(textOf(b.editor).includes('written on a train '));
    assert.equal(a.editor.docHash(), b.editor.docHash());
    a.t.close();
    b.t.close();
  } finally {
    await stopServer(server);
  }
});

test('long offline work lands while a peer keeps typing', async () => {
  const server = await startServer();
  let typing;
  let beat;
  try {
    const a = makeClient(server.addr, 'node-busy', 1);
    const b = makeClient(server.addr, 'node-busy', 2);
    await Promise.all([a.t.ready(), b.t.ready()]);
    a.t.setOffline(true);
    const KEYS = 10500;
    let at = 1;
    const start = performance.now();
    for (let i = 0; i < KEYS; i++) {
      const key = i % 10 ? 'ж' : '🎉';
      a.editor.applyEdit(at, at, key, 1, (clock += 200));
      at += key.length;
    }
    const toType = performance.now() - start;
    let typed = 0;
    typing = setInterval(() => {
      b.editor.applyEdit(b.editor.len() - 1, b.editor.len() - 1, 'p', 2, (clock += 200));
      typed++;
      b.t.submit();
    }, 25);
    await sleep(100);
    const back = typed;
    // Both clients are in this process, so neither can hold up the other's
    // page for longer than this sees.
    let last = performance.now();
    let pause = 0;
    beat = setInterval(() => {
      const now = performance.now();
      pause = Math.max(pause, now - last);
      last = now;
    }, 5);
    a.t.setOffline(false);
    // Landed means acknowledged, with the peer still at it.
    await waitFor(() => !a.editor.collabPendingCount(), 60000, 'the offline work to land');
    assert.ok(typed > back, 'the peer typed throughout');
    clearInterval(typing);
    clearInterval(beat);
    // Measured by what this computer needs to type all of it, a 14th part, and
    // more than half with a step for each key.
    assert.ok(pause < toType / 4, `${toType} ms to type, and a page stood still for ${pause} ms`);
    await settle([a, b]);
    assert.ok(!a.events.includes('rejected'));
    assert.equal(a.editor.docHash(), b.editor.docHash());
    const text = b.editor.text(0, b.editor.len());
    assert.equal(text.match(/ж/g).length + text.match(/🎉/gu).length, KEYS);
    const doc = await serverDoc(server.addr, 'node-busy');
    assert.equal(a.editor.docHash(), doc.hash);
    assert.ok(doc.version < 2000, `${doc.version} steps for ${KEYS} keys`);
  } finally {
    clearInterval(typing);
    clearInterval(beat);
    await stopServer(server);
  }
});

test('a submit too large for one frame arrives in parts', async () => {
  const server = await startServer();
  try {
    const a = makeClient(server.addr, 'node-parts', 1);
    const b = makeClient(server.addr, 'node-parts', 2);
    await Promise.all([a.t.ready(), b.t.ready()]);
    a.t.setOffline(true);
    // Six million characters, three bytes each in UTF-8: past the 16 MiB
    // the server takes in one frame.
    const chunk = '\u6f22'.repeat(1_000_000);
    for (let i = 0; i < 6; i++) a.editor.applyEdit(1, 1, chunk, 1, (clock += 5000));
    a.t.setOffline(false);
    await waitFor(() => a.t.isQuiescent() && b.editor.len() === a.editor.len(), 60000, 'the parts to land');
    assert.ok(!a.events.includes('rejected'));
    assert.equal(a.editor.docHash(), b.editor.docHash());
  } finally {
    await stopServer(server);
  }
});

test('a rejected submit reloads and hands the document as it was to the page', async () => {
  const server = await startServer();
  try {
    const a = makeClient(server.addr, 'node-reject', 1);
    const b = makeClient(server.addr, 'node-reject', 2);
    await Promise.all([a.t.ready(), b.t.ready()]);
    // One no server can read, and one that reads well and fits no document.
    const bad = [{ bogus: 1 }, { replace: { sections: [{ retain: 9999 }] } }];
    for (const [i, step] of bad.entries()) {
      a.t.setOffline(true);
      a.editor.applyEdit(1, 1, `kept ${i} 🎉`, 1, (clock += 5000));
      a.editor.insertTable(1, 2, 2, 1, (clock += 5000));
      a.editor.tableMergeCells(1, 0, 0, 0, 1, 1, (clock += 5000));
      const before = JSON.stringify(a.editor.toJSON());
      const text = textOf(a.editor);
      const { submit } = a.t;
      a.t.submit = () => {};
      a.t.setOffline(false);
      await waitFor(() => a.t.joined, 5000, 'the join');
      a.t.submit = submit;
      a.t._send({ type: 'submit', version: a.editor.collabVersion(), steps: [step] });
      await waitFor(() => a.resets.length === i + 2, 5000, 'the reset');
      const reset = a.resets.at(-1);
      assert.equal(JSON.stringify(reset.snapshot), before);
      assert.ok(reset.lostChanges > 5 && reset.reason, JSON.stringify([reset.lostChanges, reset.reason]));
      await waitFor(() => a.t.isQuiescent(), 5000, 'the reload');
      assert.equal(a.editor.docHash(), b.editor.docHash(), 'the server\u2019s document');

      const copy = new TpwEditor();
      copy.fromJSON(reset.snapshot);
      assert.equal(textOf(copy), text);
      a.editor.restoreJSON(reset.snapshot, 1, (clock += 5000));
      a.t.submit();
      await settle([a, b]);
      assert.equal(JSON.stringify(b.editor.toJSON()), before, 'brought back for everyone');
    }
  } finally {
    await stopServer(server);
  }
});

test('a server that comes back empty loses nothing anyone had open', async () => {
  let server = await startServer();
  const port = server.addr.split(':')[1];
  try {
    const a = makeClient(server.addr, 'node-empty', 1);
    const b = makeClient(server.addr, 'node-empty', 2);
    await Promise.all([a.t.ready(), b.t.ready()]);
    const seed = textOf(a.editor);
    a.editor.applyEdit(1, 1, 'confirmed ', 1, (clock += 5000));
    a.t.submit();
    await settle([a, b]);
    await stopServer(server);
    b.editor.applyEdit(1, 1, 'during the outage 🎉 ', 2, (clock += 5000));
    b.t.submit();
    server = await startServer(['--port', port]);
    await waitFor(() => a.resets.length === 2 && b.resets.length === 2, 10000, 'both resets');
    await settle([a, b]);
    assert.equal(textOf(a.editor), seed);
    assert.equal(a.resets[1].lostChanges, 0);
    assert.equal(b.resets[1].lostChanges, 1);
    b.editor.restoreJSON(b.resets[1].snapshot, 2, (clock += 5000));
    b.t.submit();
    await settle([a, b]);
    assert.equal(textOf(a.editor), `during the outage 🎉 confirmed ${seed}`);
    assert.equal(a.editor.docHash(), b.editor.docHash());
    assert.equal(a.editor.docHash(), (await serverDoc(server.addr, 'node-empty')).hash);
  } finally {
    await stopServer(server);
  }
});

test('a long history joins from a checkpoint, before and after a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'treapwriter-ws-'));
  let server = await startServer(['--data', dir]);
  const doc = 'node-long-join';
  try {
    const a = makeClient(server.addr, doc, 1);
    await a.t.ready();
    a.editor.insertTable(1, 2, 3, 1, (clock += 5000));
    a.editor.tableMergeCells(1, 0, 0, 1, 1, 1, (clock += 5000));
    // Every key a batch of its own, as when typing online.
    for (let i = 0; i < 3000; i++) {
      const at = a.editor.len() - 1;
      a.editor.applyEdit(at, at, i % 50 ? 'k' : '🎉', 1, (clock += 5000));
      a.t.submit();
      await waitFor(() => !a.t.inFlight);
    }
    await settle([a]);
    const log = join(dir, `${doc}.jsonl`);
    assert.ok(readFileSync(log).length > 400_000);
    const check = async (id) => {
      const frame = await welcomeFrame(server.addr, doc);
      assert.ok(frame.length < 100_000, `${id}: the welcome is ${frame.length} characters`);
      const c = makeClient(server.addr, doc, 3);
      await c.t.ready();
      assert.equal(c.editor.docHash(), a.editor.docHash(), id);
      assert.equal(c.editor.collabVersion(), a.editor.collabVersion(), id);
      const { snapshot, hash } = await serverDoc(server.addr, doc);
      const copy = new TpwEditor();
      copy.fromJSON(snapshot);
      assert.deepEqual([copy.docHash(), hash], [a.editor.docHash(), a.editor.docHash()], id);
      return c;
    };
    const c = await check('before');
    c.editor.applyEdit(c.editor.len() - 1, c.editor.len() - 1, 'and on', 3, (clock += 5000));
    c.t.submit();
    await settle([a, c]);
    a.t.close();
    c.t.close();
    await stopServer(server);

    // Torn at the end, as a crash leaves it.
    writeFileSync(log, '{"client":"x","batch":{"aut', { flag: 'a' });
    server = await startServer(['--data', dir]);
    await check('after a restart');
    // A log from before there were checkpoints.
    await stopServer(server);
    rmSync(join(dir, `${doc}.checkpoint.json`));
    server = await startServer(['--data', dir]);
    await check('without a checkpoint');
  } finally {
    await stopServer(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('comments reach peers, wait out an outage and come back with the document', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'treapwriter-ws-'));
  let server = await startServer(['--data', dir]);
  const port = server.addr.split(':')[1];
  const doc = 'node-comments';
  const ann = { id: 'u1', name: 'Ann' };
  const threads = (c) => c.store.snapshot().threads;
  try {
    const a = makeClient(server.addr, doc, 1);
    const b = makeClient(server.addr, doc, 2);
    await Promise.all([a.t.ready(), b.t.ready()]);
    a.editor.setMarkAttr(1, 7, 'comment', 't1', 1, (clock += 5000));
    a.t.submit();
    a.store.addThread({ id: 't1', author: ann, text: 'first 🎉' });
    await waitFor(() => threads(b).length === 1, 5000, 'the thread at b');
    await settle([a, b]);
    assert.deepEqual(threads(b), threads(a));

    await stopServer(server);
    a.store.reply('t1', { author: ann, text: 'written while the server was down' });
    b.store.setResolved('t1', true);
    server = await startServer(['--data', dir, '--port', port]);
    await waitFor(() => a.t.isQuiescent() && b.t.isQuiescent(), 10000, 'the ops to land');
    await waitFor(() => threads(a)[0].resolved && threads(b)[0].replies.length === 1, 5000, 'both ops at both');

    // Two who set the same thing at once agree on it afterwards.
    for (let i = 0; i < 10; i++) {
      a.store.setResolved('t1', i % 2 === 0);
      b.store.setResolved('t1', i % 3 === 0);
      if (i % 4 === 0) await sleep(1);
    }
    await settle([a, b]);
    assert.deepEqual(threads(a), threads(b));

    const c = makeClient(server.addr, doc, 3);
    await c.t.ready();
    assert.deepEqual(threads(c), threads(a), 'a page that loads later');
    assert.equal(c.editor.docHash(), a.editor.docHash());
  } finally {
    await stopServer(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('presence is relayed and mapped through remote and unconfirmed edits', async () => {
  const server = await startServer();
  try {
    let bSaw = 0;
    const a = makeClient(server.addr, 'node-pres', 1);
    const b = makeClient(server.addr, 'node-pres', 2, { onPresence: () => bSaw++ });
    await Promise.all([a.t.ready(), b.t.ready()]);
    a.t.setPresence(5, 8);
    await waitFor(() => b.t.remotePresence().length === 1, 3000, 'presence at b');
    let [p] = b.t.remotePresence();
    assert.deepEqual([p.anchor, p.head, p.name], [5, 8, 'user1']);

    // A remote insert before the selection moves it at b.
    a.editor.applyEdit(1, 1, 'abc', 1, (clock += 1000));
    a.t.submit();
    await settle([a, b]);
    [p] = b.t.remotePresence();
    assert.deepEqual([p.anchor, p.head], [8, 11]);

    // b's own unconfirmed insert before it shifts the drawn position at once.
    b.t.setOffline(true);
    b.editor.applyEdit(1, 1, 'zz', 2, (clock += 1000));
    b.t.setOffline(false);
    await b.t.ready();
    await waitFor(() => b.t.remotePresence().length === 1, 3000, 'presence after reconnect');
    [p] = b.t.remotePresence();
    assert.deepEqual([p.anchor, p.head], [10, 13]);
    await settle([a, b]);
    assert.ok(bSaw > 0);
    a.t.close();
    b.t.close();
  } finally {
    await stopServer(server);
  }
});
