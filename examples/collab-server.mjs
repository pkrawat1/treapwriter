// Minimal real-network collaboration authority — zero dependencies.
//
// Wraps the WASM CollabServer in a tiny HTTP long-poll API so two browser tabs
// (or machines) can collaborate through an actual server process instead of the
// in-page Hub. Batches are opaque JSON — this file never inspects steps, which
// is the point: the protocol is transport-agnostic (spec §6).
//
//   node examples/collab-server.mjs [port=8747]
//
// API (all JSON):
//   GET  /doc                 -> { text, version }         (seed for new clients)
//   POST /submit              <- { version, batch }        -> { ok: true, version }
//                                                          |  { ok: false, version }  (stale)
//   GET  /changes?since=V     -> { batches: [...], version }   (long-polls up to 25 s)
//
// Build first: ./scripts/build-wasm.sh

import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WgServer, WgEditor } = require('../crates/wordgard-wasm/pkg-node/wordgard_wasm.js');

const PORT = Number(process.argv[2]) || 8747;
const SEED = 'Networked wordgard-rust document.\nEdits from every connected client merge here.\n';

const server = new WgServer();
// Shadow editor: lets /doc serve the CURRENT text to late joiners without
// replaying the whole log client-side.
const shadow = new WgEditor();
shadow.load(SEED, 0);

const waiters = new Set(); // pending long-polls: { since, res, timer }

function json(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
  });
  res.end(s);
}

function releaseWaiters() {
  for (const w of [...waiters]) {
    const batches = server.changesSince(w.since);
    if (batches.length > 0) {
      clearTimeout(w.timer);
      waiters.delete(w);
      json(w.res, 200, { batches, version: server.version() });
    }
  }
}

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (req.method === 'OPTIONS') return json(res, 204, {});

  if (req.method === 'GET' && url.pathname === '/doc') {
    return json(res, 200, { text: shadow.text(0, shadow.len()), version: server.version() });
  }

  // Join anchor: clients load this and replay the full log, because load()
  // resets a client's collab version to 0. Snapshot joins (/doc + version,
  // no replay) need Editor::collab_join(version) — queued for the core.
  if (req.method === 'GET' && url.pathname === '/seed') {
    return json(res, 200, { text: SEED });
  }

  if (req.method === 'GET' && url.pathname === '/changes') {
    const since = Number(url.searchParams.get('since') ?? 0);
    const batches = server.changesSince(since);
    if (batches.length > 0) return json(res, 200, { batches, version: server.version() });
    const w = { since, res, timer: null };
    w.timer = setTimeout(() => {
      waiters.delete(w);
      json(res, 200, { batches: [], version: server.version() });
    }, 25_000);
    waiters.add(w);
    req.on('close', () => {
      clearTimeout(w.timer);
      waiters.delete(w);
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/submit') {
    let body = '';
    for await (const chunk of req) body += chunk;
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      return json(res, 400, { error: 'bad json' });
    }
    const v = server.tryReceive(msg.version, msg.batch);
    if (v < 0) return json(res, 200, { ok: false, version: server.version() });
    // Keep the shadow in sync: it has no local edits, so own=false pure-applies.
    shadow.collabReceive(msg.batch, false, []);
    releaseWaiters();
    return json(res, 200, { ok: true, version: v });
  }

  json(res, 404, { error: 'not found' });
}).listen(PORT, () => {
  console.log(`wordgard-rust collab authority on http://localhost:${PORT}`);
  console.log(`seed doc: ${SEED.length} chars, version ${server.version()}`);
});
