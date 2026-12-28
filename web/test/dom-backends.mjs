// Backends for the DOM view's node tests: the JS mock always, plus the wasm
// core when its node build exists (./scripts/build-wasm.sh). Not a test file
// itself (no .test. in the name), just shared setup.
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TpwEditor as MockEditor } from '../src/mock-editor.js';

const require = createRequire(import.meta.url);
const pkgPath = fileURLToPath(new URL('../../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js', import.meta.url));

export const backends = [{ name: 'mock', TpwEditor: MockEditor }];
if (existsSync(pkgPath)) {
  backends.push({ name: 'wasm', TpwEditor: require(pkgPath).TpwEditor });
}

// A document with every shape the view draws: heading, marks, list run,
// quote, code, a 2x2 table with text, a math and an image paragraph.
export function buildRichDoc(TpwEditor) {
  const e = new TpwEditor();
  e.load('Title\nplain bold\none\ntwo\nquote\ncode', 0);
  const idx = (n) => n; // top-level blocks before the table are 1:1 with lines
  const start = (n) => {
    const p = bisect(e, idx(n));
    return e.blockModel === 'newline' ? p : p + 1;
  };
  e.setBlockKind(start(0), start(0), 1, 0, 0);
  e.toggleMark(start(1) + 6, start(1) + 10, 1, true, 0, 0);
  e.setBlockKind(start(2), start(3), 9, 0, 0);
  e.setBlockKind(start(4), start(4), 7, 0, 0);
  e.setBlockKind(start(5), start(5), 8, 0, 0);
  return e;
}

function bisect(editor, idx) {
  let lo = 0;
  let hi = editor.len();
  if (idx > 0) {
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (editor.blockAt(mid) < idx) lo = mid + 1;
      else hi = mid;
    }
  }
  return lo;
}
