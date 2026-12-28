// Two clients on a document of about 10 million characters: milliseconds to
// receive a peer's new paragraph with steps of one's own waiting, and to undo
// and redo after that.
//
// Run:   TPW_PKG=<dir> node scripts/collab-bench.mjs
// The default, pkg-node, is a debug build. docs/internals.md has the command
// for a release one.
import { createRequire } from 'node:module';
import path from 'node:path';
import { generate } from '../web/src/bigdoc.js';

const require = createRequire(import.meta.url);
const pkgDir = process.env.TPW_PKG
  ? path.resolve(process.env.TPW_PKG)
  : new URL('../crates/treapwriter-wasm/pkg-node', import.meta.url).pathname;
const { TpwEditor, TpwServer } = require(path.join(pkgDir, 'treapwriter_wasm.js'));
const text = generate(10);
const server = new TpwServer();
const mk = () => { const e = new TpwEditor(); e.load(text, 0); return e; };
const a = mk(), b = mk();
const inbox = { a: [], b: [] };
function push(ed, name) {
  const s = ed.collabSendable(); if (!s) return;
  const r = server.tryReceive(s.version, s.batch);
  if (r >= 0) { ed.collabReceive(s.batch, true, []); (name === 'a' ? inbox.b : inbox.a).push(s.batch); }
}
function pull(ed, name) { const q = inbox[name]; while (q.length) ed.collabReceive(q.shift(), false, []); }
const t = (f) => { const s = performance.now(); f(); return performance.now() - s; };
const med = (xs) => xs.sort((x, y) => x - y)[xs.length >> 1].toFixed(3);
const mid = Math.floor(a.len() / 2);
const recv = [], undo = [], redo = [], enterRecv = [];
for (let i = 0; i < 20; i++) {
  a.applyEdit(mid + i, mid + i, 'a', 1, i, -1);           // unconfirmed local typing on A
  b.applyEdit(100 + i, 100 + i, '\n', 2, i, -1);          // B presses Enter (moves sentinels)
  push(b, 'b');
  enterRecv.push(t(() => pull(a, 'a')));                   // A receives a sentinel-moving batch while it has unconfirmed steps
  push(a, 'a'); pull(b, 'b');
}
for (let i = 0; i < 10; i++) { undo.push(t(() => a.undo())); }
for (let i = 0; i < 10; i++) { redo.push(t(() => a.redo())); }
push(a, 'a'); pull(b, 'b'); push(b, 'b'); pull(a, 'a');
console.log(JSON.stringify({ len: a.len(), receiveWithPending: med(enterRecv), undoAfterRemote: med(undo), redoAfterRemote: med(redo), converged: a.docHash?.() === b.docHash?.() }));
