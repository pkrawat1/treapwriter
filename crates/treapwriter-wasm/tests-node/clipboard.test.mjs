// Wasm-lane twin of web/test/clipboard.test.mjs's empty-first-block cases.
// The real core wraps every block in open/close sentinels, so an empty
// block owns more than one non-content position, which is exactly where an
// unguarded sentinel skip walks out of the block. The mock alone cannot show
// that shape.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { selectionToIR } from '../../../web/src/clipboard.js';
import { blockContentStart } from '../../../web/src/block-pos.js';

const require = createRequire(import.meta.url);
const { TpwEditor } = require('../pkg-node/treapwriter_wasm.js');

const PARAGRAPH = 0;

function countingProxy(editor) {
  const counter = { probes: 0 };
  const proxy = new Proxy(editor, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop === 'textContent') return (...args) => (counter.probes++, value.apply(target, args));
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { proxy, counter };
}

describe('clipboard (real wasm build): selections starting at an empty block', () => {
  test('exact IR across a run of blank paragraphs, without rescanning the run', () => {
    const blanks = 40;
    const ed = new TpwEditor();
    ed.load(`ab\n${'\n'.repeat(blanks)}cd`, 1);
    assert.equal(ed.blockCount(), blanks + 2, 'sanity: one block per line');
    const { proxy, counter } = countingProxy(ed);
    const from = blockContentStart(ed, 1);
    const to = blockContentStart(ed, blanks + 1) + 1; // through the "c"
    const ir = selectionToIR(proxy, from, to);
    assert.deepEqual(ir, [
      ...Array.from({ length: blanks }, () => ({ kind: PARAGRAPH, inlines: [] })),
      { kind: PARAGRAPH, inlines: [{ text: 'c', marks: 0 }] },
    ]);
    assert.ok(counter.probes <= 3 * (blanks + 1), `${counter.probes} textContent probes for ${blanks + 1} blocks`);
  });

  test('an empty block selected on its own yields one empty block', () => {
    const ed = new TpwEditor();
    ed.load('ab\n\ncd', 1);
    const at = blockContentStart(ed, 1);
    assert.deepEqual(selectionToIR(ed, at, at + 1), [{ kind: PARAGRAPH, inlines: [] }]);
  });
});
