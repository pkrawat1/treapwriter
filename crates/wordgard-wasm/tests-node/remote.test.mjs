// End-to-end test of the real-network collab example: spawns
// examples/collab-server.mjs as a child process, runs two WASM clients against
// it over HTTP (submit / long-poll), and asserts convergence.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const require = createRequire(import.meta.url);
const { WgEditor } = require('../pkg-node/wordgard_wasm.js');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PORT = 8748;
const BASE = `http://localhost:${PORT}`;

let child;

before(async () => {
  child = spawn(process.execPath, [join(ROOT, 'examples', 'collab-server.mjs'), String(PORT)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await once(child.stdout, 'data'); // "listening" line
});

after(() => child?.kill());

const now = (() => { let t = 5_000_000; return () => (t += 16); })();

class RemoteClient {
  constructor(author) {
    this.author = author;
    this.editor = new WgEditor();
  }

  async join() {
    // Seed + full-log replay (see /seed note in the server): version 0 aligns
    // with an empty log prefix, so replaying is exact, just not snapshot-cheap.
    const { text } = await (await fetch(`${BASE}/seed`)).json();
    this.editor.load(text, 0);
    await this.pull();
  }

  async pull() {
    const since = this.editor.collabVersion();
    const { batches } = await (await fetch(`${BASE}/changes?since=${since}`)).json();
    for (const batch of batches) {
      // A returned own batch means a lost submit response; confirm it instead
      // of rebasing over ourselves.
      this.editor.collabReceive(batch, batch.author === this.author, []);
    }
    return batches.length;
  }

  async flush() {
    for (;;) {
      const sendable = this.editor.collabSendable();
      if (!sendable) return;
      const r = await (
        await fetch(`${BASE}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(sendable),
        })
      ).json();
      if (r.ok) {
        this.editor.collabReceive(sendable.batch, true, []);
        return;
      }
      await this.pull(); // stale: catch up (rebases unconfirmed), retry
    }
  }
}

test('two clients converge through the real HTTP authority', async () => {
  const a = new RemoteClient(1);
  const b = new RemoteClient(2);
  await a.join();
  await b.join();

  a.editor.applyEdit(0, 0, 'net-A ', 1, now());
  b.editor.applyEdit(0, 0, 'net-B ', 2, now());
  await a.flush();
  await b.flush();
  await a.pull();
  await b.pull();

  assert.equal(a.editor.docHash(), b.editor.docHash(), 'converged over the network');
  const text = a.editor.text(0, a.editor.len());
  assert.match(text, /net-A /);
  assert.match(text, /net-B /);
});

test('late joiner receives current doc and stays consistent', async () => {
  const c = new RemoteClient(3);
  await c.join();
  const a = new RemoteClient(1);
  await a.join();
  assert.equal(c.editor.docHash(), a.editor.docHash(), 'late joiners agree');
});
