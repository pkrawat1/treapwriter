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
const { TpwServer, TpwEditor } = require('../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js');

const PORT = Number(process.argv[2]) || 8747;
const SEED = 'Networked treapwriter document.\nEdits from every connected client merge here.\n';

const server = new TpwServer();
// Shadow editor: lets /doc serve the CURRENT text to late joiners without
// replaying the whole log client-side.
const shadow = new TpwEditor();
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
    // One line per block, which `load` turns back into the same blocks; the
    // raw text holds block tokens that `load` drops, so a client seeded
    // from it would hold a shorter doc than this one.
    const text = shadow.blocks(0, shadow.blockCount()).map((b) => b.text).join('\n');
    return json(res, 200, { text, version: server.version() });
  }

  if (req.method === 'GET' && url.pathname === '/changes') {
    const since = Number(url.searchParams.get('since') ?? 0);
    const wait = Math.min(25_000, Number(url.searchParams.get('wait') ?? 25_000));
    const batches = server.changesSince(since);
    if (batches.length > 0 || wait <= 0) {
      return json(res, 200, { batches, version: server.version() });
    }
    const w = { since, res, timer: null };
    w.timer = setTimeout(() => {
      waiters.delete(w);
      json(res, 200, { batches: [], version: server.version() });
    }, wait);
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
    if (msg.version !== server.version()) return json(res, 200, { ok: false, version: server.version() });
    // The shadow holds the authority's doc and has no local edits, so
    // own=false pure-applies; it throws, changing nothing, on a batch that
    // does not fit that doc, which then never reaches the log.
    try {
      shadow.collabReceive(msg.batch, false, []);
    } catch (e) {
      return json(res, 400, { error: String(e?.message ?? e) });
    }
    const v = server.tryReceive(msg.version, msg.batch);
    releaseWaiters();
    return json(res, 200, { ok: true, version: v });
  }

  json(res, 404, { error: 'not found' });
}).listen(PORT, () => {
  console.log(`treapwriter collab authority on http://localhost:${PORT}`);
  console.log(`seed doc: ${SEED.length} chars, version ${server.version()}`);
});
