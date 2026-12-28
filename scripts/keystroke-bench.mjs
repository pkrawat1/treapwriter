// Keystroke latency on a ~10M-char / ~190k-block doc (canvas-renderer spec,
// "Measured results": the < 16ms size-independent bar).
//
// Times single-char insert and delete via applyEdit at the start, middle and
// end of the doc, plus the core calls the canvas view makes right after each
// edit (blockAt for the touched block, blocks() for a 60-entry window), since
// a cache rebuilt lazily there is still per-keystroke cost.
//
// Build: wasm-pack build crates/treapwriter-wasm --target nodejs --release --out-dir <dir>
// Run:   TPW_PKG=<dir> node scripts/keystroke-bench.mjs
// (defaults to the dev-profile pkg-node build, which is much slower than release)
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const pkgDir = process.env.TPW_PKG
  ? path.resolve(process.env.TPW_PKG)
  : new URL('../crates/treapwriter-wasm/pkg-node', import.meta.url).pathname;
const { TpwEditor } = require(path.join(pkgDir, 'treapwriter_wasm.js'));

// bigdoc.js draws from Math.random; seed it so every run builds the same doc.
let seed = 0x2545f491;
Math.random = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 4294967296;
};
const { generate } = await import('../web/src/bigdoc.js');

const REPS = Number(process.env.TPW_REPS ?? 40);
const AUTHOR = 1;

const text = generate(10);
const ed = new TpwEditor();
let t0 = performance.now();
ed.load(text, AUTHOR);
const loadMs = performance.now() - t0;
const count = ed.blockCount();
console.log(`doc: ${(ed.len() / 1e6).toFixed(2)}M utf16 units, ${count} blocks, load ${loadMs.toFixed(0)} ms`);

// Leftmost position whose blockAt() is `idx`: the block's open token.
function openOf(idx) {
  let lo = 0;
  let hi = ed.len();
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ed.blockAt(mid) < idx) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// A position strictly inside the text of the first block at or after `idx`
// with at least 2 chars, so insert-then-delete at it touches plain text only.
function contentPos(idx) {
  for (let i = idx; i < count; i++) {
    const [b] = ed.blocks(i, i + 1);
    if (b.depth === 0 && b.text.length >= 2 && !/[\uD800-\uDFFF]/.test(b.text.slice(0, 2))) {
      return { idx: i, pos: openOf(i) + 2 };
    }
  }
  throw new Error(`no text block at or after ${idx}`);
}

function stats(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { med: q(0.5), p95: q(0.95), max: s[s.length - 1] };
}
const fmt = ({ med, p95, max }) =>
  `med ${med.toFixed(3)}  p95 ${p95.toFixed(3)}  max ${max.toFixed(3)}`;

const targets = [
  ['start', 0],
  ['middle', Math.floor(count / 2)],
  ['end', Math.max(0, count - 50)],
];

const results = {};
for (const [name, idx] of targets) {
  const { idx: bi, pos } = contentPos(idx);
  const ins = [];
  const del = [];
  const view = [];
  // One untimed warm-up pair so a lazily built cache does not count against
  // the first sample.
  ed.applyEdit(pos, pos, 'x', AUTHOR, 0, -1);
  ed.applyEdit(pos, pos + 1, '', AUTHOR, 0, -1);
  for (let r = 0; r < REPS; r++) {
    t0 = performance.now();
    ed.applyEdit(pos, pos, 'x', AUTHOR, r, -1);
    ins.push(performance.now() - t0);

    t0 = performance.now();
    const at = ed.blockAt(pos);
    ed.blocks(Math.max(0, at - 30), at + 30);
    view.push(performance.now() - t0);

    t0 = performance.now();
    ed.applyEdit(pos, pos + 1, '', AUTHOR, r, -1);
    del.push(performance.now() - t0);
  }
  // Enter then rejoin: structural edits, which move sentinels, timed
  // apply + the view's follow-up reads together.
  const enter = [];
  for (let r = 0; r < Math.min(REPS, 8); r++) {
    t0 = performance.now();
    ed.applyEdit(pos, pos, '\n', AUTHOR, r, -1);
    ed.blocks(Math.max(0, ed.blockAt(pos) - 30), ed.blockAt(pos) + 30);
    ed.applyEdit(pos, pos + 2, '', AUTHOR, r, -1);
    ed.blocks(Math.max(0, ed.blockAt(pos) - 30), ed.blockAt(pos) + 30);
    enter.push((performance.now() - t0) / 2);
  }
  if (ed.blockCount() !== count) throw new Error('bench edits changed the block count');
  results[name] = {
    block: bi,
    pos,
    insert: stats(ins),
    delete: stats(del),
    view: stats(view),
    enter: stats(enter),
  };
  console.log(`${name.padEnd(6)} block ${bi} pos ${pos}`);
  console.log(`  insert apply   ${fmt(results[name].insert)} ms`);
  console.log(`  delete apply   ${fmt(results[name].delete)} ms`);
  console.log(`  blockAt+blocks ${fmt(results[name].view)} ms`);
  console.log(`  enter|join+view ${fmt(results[name].enter)} ms`);
}

if (process.env.TPW_JSON) console.log(JSON.stringify(results));
