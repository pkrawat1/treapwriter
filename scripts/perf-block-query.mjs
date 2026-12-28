// First block query after an edit on the demo's "Load 10 MB" document, where
// profiling showed a keystroke paying a whole-document rescan in blockAt.
// Build first: ./scripts/build-wasm.sh
// Run: node scripts/perf-block-query.mjs [path/to/treapwriter_wasm.js]
// The default pkg-node build is a dev build; pass a `--release` nodejs build
// to compare against the browser numbers.
import { createRequire } from 'node:module';
import path from 'node:path';
import { generate } from '../web/src/bigdoc.js';

const require = createRequire(import.meta.url);
const pkg = process.argv[2]
  ? path.resolve(process.argv[2])
  : new URL('../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js', import.meta.url).pathname;
const { TpwEditor } = require(pkg);

const OPEN = '﷐';
const CLOSE = '﷑';
const ms = (t0) => (performance.now() - t0).toFixed(3);

const ed = new TpwEditor();
let t = performance.now();
ed.load(generate(10), 0);
console.log(`doc: ${(ed.len() / 1e6).toFixed(2)}M units, ${ed.blockCount()} blocks, load ${ms(t)} ms`);
t = performance.now();
ed.blockAt(0);
console.log(`first blockAt after load: ${ms(t)} ms`);

// A position inside text, not on a sentinel, at or after `target`.
function inText(target) {
  let p = Math.max(1, target);
  while (p < ed.len()) {
    const ch = ed.text(p, p + 1);
    if (ch !== OPEN && ch !== CLOSE && ed.text(p - 1, p) !== OPEN) return p;
    p++;
  }
  return target;
}

let time = 1;
let worst = 0;
function step(label, fn, queryAt) {
  let t0 = performance.now();
  fn();
  const edit = performance.now() - t0;
  t0 = performance.now();
  const idx = ed.blockAt(queryAt);
  const first = performance.now() - t0;
  t0 = performance.now();
  ed.blocks(idx, idx + 60);
  const viewport = performance.now() - t0;
  worst = Math.max(worst, first);
  console.log(
    `${label.padEnd(24)} applyEdit ${edit.toFixed(3)} ms, first blockAt ${first.toFixed(3)} ms, blocks(60) ${viewport.toFixed(3)} ms`,
  );
}

for (const [label, frac] of [['start', 0], ['middle', 0.5], ['end', 0.999]]) {
  const p = inText(Math.floor(ed.len() * frac));
  step(`type 'x' at ${label}`, () => ed.applyEdit(p, p, 'x', 0, time++, -1), p);
}
for (const [label, frac] of [['start', 0], ['middle', 0.5], ['end', 0.999]]) {
  const p = inText(Math.floor(ed.len() * frac));
  step(`enter at ${label}`, () => ed.applyEdit(p, p, '\n', 0, time++, -1), p);
  let open = p;
  while (ed.text(open, open + 1) !== OPEN) open++;
  step(`backspace-merge ${label}`, () => ed.applyEdit(open - 1, open + 1, '', 0, time++, -1), p);
}
console.log(`worst first blockAt after an edit: ${worst.toFixed(3)} ms`);
