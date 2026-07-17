// Headless perf smoke against the real WASM build (spec §9 targets).
// Build first: ./scripts/build-wasm.sh   Run: node scripts/perf-smoke.mjs
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { WgEditor } = require('../crates/wordgard-wasm/pkg-node/wordgard_wasm.js');

const WORDS = ['lorem', 'ipsum', 'dolor', 'sit', 'amet🦀', 'wordgard', 'rust', 'editor', 'βeta'];
function genDoc(targetMb) {
  const lines = [];
  let bytes = 0;
  let i = 0;
  while (bytes < targetMb * 1024 * 1024) {
    const n = 3 + ((i * 7) % 15);
    const line = Array.from({ length: n }, (_, j) => WORDS[(i + j) % WORDS.length]).join(' ');
    lines.push(line);
    bytes += line.length + 1;
    i++;
  }
  return lines.join('\n');
}

const ms = (t0) => (performance.now() - t0).toFixed(1);

const doc = genDoc(10);
console.log(`doc: ${(doc.length / 1e6).toFixed(1)}M utf16 units, ~10 MB`);

const ed = new WgEditor();
let t = performance.now();
ed.load(doc, 0);
console.log(`load:            ${ms(t)} ms   (target < 1500)`);
console.log(`lines: ${ed.lineCount()}`);

let seed = 12345;
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
t = performance.now();
const N = 1000;
for (let k = 0; k < N; k++) {
  const pos = Math.floor(rand() * ed.len());
  ed.applyEdit(pos, pos, 'x', 1, k);
}
console.log(`applyEdit avg:   ${((performance.now() - t) / N * 1000).toFixed(0)} µs  (target < 1000)`);

t = performance.now();
const mid = Math.floor(ed.lineCount() / 2);
for (let k = 0; k < 100; k++) ed.lines(mid + k, mid + k + 60);
console.log(`60-line query:   ${((performance.now() - t) / 100).toFixed(2)} ms  (target < 8 incl. render)`);

t = performance.now();
for (let k = 0; k < 100; k++) ed.undo();
console.log(`undo x100:       ${ms(t)} ms`);

t = performance.now();
ed.docHash();
console.log(`docHash (O(n)):  ${ms(t)} ms   (demo/convergence only)`);
console.log(`rss: ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
