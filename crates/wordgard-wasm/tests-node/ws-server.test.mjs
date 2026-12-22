// End-to-end over a real socket: the wasm editor driven by web/src/ws-transport.js
// against a spawned wordgard-server binary (node 24's global WebSocket).
//
// Build first:  ./scripts/build-wasm.sh  (the server binary is built here with
// `cargo build -p wordgard-server`, which needs the usual SDKROOT export).

import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WsTransport } from '../../../web/src/ws-transport.js';

const require = createRequire(import.meta.url);
const { WgEditor } = require('../pkg-node/wordgard_wasm.js');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN = join(ROOT, 'target/debug/wordgard-server');

before(() => {
  execFileSync('cargo', ['build', '-q', '-p', 'wordgard-server'], { cwd: ROOT, stdio: 'inherit' });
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
  const editor = new WgEditor();
  const sel = { anchor: 0, head: 0 };
  const events = [];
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
    minBackoffMs: 50,
    maxBackoffMs: 200,
    ...opts,
  });
  t.onEvent = (ev) => events.push(ev.type);
  open.push(t);
  t.connect();
  return { t, editor, sel, events, author };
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

test('a client keeps editing through a server restart and resumes from the log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wordgard-ws-'));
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
