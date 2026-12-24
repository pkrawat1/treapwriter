// node --test suite for web/src/plugins/math-render.js -- pure recursive-
// descent parser for a small LaTeX subset, consumed by the math widget
// (Task 9). Written first per TDD: this file must fail (module doesn't
// exist yet) before math-render.js is implemented.
//
// Exact-tree cases are built with the tiny local helpers below (txt/sym/
// frac/sqrt/sup/sub) purely for readability -- they're plain object
// literals, not calls into the implementation, so they can't accidentally
// make a wrong implementation look right.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseMath, SYMBOLS } from '../src/plugins/math-render.js';

const txt = (s) => ({ t: 'text', s });
const sym = (s) => ({ t: 'sym', s });
const frac = (num, den) => ({ t: 'frac', num, den });
const sqrtNode = (arg) => ({ t: 'sqrt', arg });
const sup = (base, arg) => ({ t: 'sup', base, arg });
const sub = (base, arg) => ({ t: 'sub', base, arg });

// Strict structural check independent of the exact-tree assertions: every
// node has exactly the documented keys for its `t`, and array/single-node
// fields have the right shape. Used on fuzz output (where we can't predict
// the tree) to catch a malformed node the fuzz loop's other assertions
// wouldn't notice (e.g. an extra stray field, or `base` as an array).
const NODE_KEYS = {
  text: ['s', 't'],
  sym: ['s', 't'],
  frac: ['den', 'num', 't'],
  sqrt: ['arg', 't'],
  sup: ['arg', 'base', 't'],
  sub: ['arg', 'base', 't'],
};

function assertValidNode(node, ctx) {
  assert.ok(node && typeof node === 'object', `${ctx}: node must be an object`);
  assert.ok(Object.prototype.hasOwnProperty.call(NODE_KEYS, node.t), `${ctx}: unknown node.t ${JSON.stringify(node.t)}`);
  assert.deepEqual(Object.keys(node).sort(), NODE_KEYS[node.t], `${ctx}: unexpected keys on a '${node.t}' node`);
  switch (node.t) {
    case 'text':
    case 'sym':
      assert.equal(typeof node.s, 'string', `${ctx}: .s must be a string`);
      break;
    case 'frac':
      assert.ok(Array.isArray(node.num), `${ctx}: .num must be an array`);
      assert.ok(Array.isArray(node.den), `${ctx}: .den must be an array`);
      node.num.forEach((n, i) => assertValidNode(n, `${ctx}.num[${i}]`));
      node.den.forEach((n, i) => assertValidNode(n, `${ctx}.den[${i}]`));
      break;
    case 'sqrt':
      assert.ok(Array.isArray(node.arg), `${ctx}: .arg must be an array`);
      node.arg.forEach((n, i) => assertValidNode(n, `${ctx}.arg[${i}]`));
      break;
    case 'sup':
    case 'sub':
      assertValidNode(node.base, `${ctx}.base`);
      assert.ok(Array.isArray(node.arg), `${ctx}: .arg must be an array`);
      node.arg.forEach((n, i) => assertValidNode(n, `${ctx}.arg[${i}]`));
      break;
  }
}

describe('math-render: parseMath -- brief cases', () => {
  test('1. x^2 -> sup(base text x, arg [text 2])', () => {
    assert.deepEqual(parseMath('x^2'), { ok: true, nodes: [sup(txt('x'), [txt('2')])] });
  });

  test('2. \\frac{a+b}{2} -> exact frac tree (num/den are contiguous text runs)', () => {
    assert.deepEqual(parseMath('\\frac{a+b}{2}'), {
      ok: true,
      nodes: [frac([txt('a+b')], [txt('2')])],
    });
  });

  test('3. \\alpha\\beta -> two sym nodes', () => {
    assert.deepEqual(parseMath('\\alpha\\beta'), {
      ok: true,
      nodes: [sym(SYMBOLS.alpha), sym(SYMBOLS.beta)],
    });
  });

  test('4. E = mc^2 mixed: the whole preceding text run ("E = mc") becomes the sup base, not just "c"', () => {
    assert.deepEqual(parseMath('E = mc^2'), {
      ok: true,
      nodes: [sup(txt('E = mc'), [txt('2')])],
    });
  });

  test('5. unbalanced \\frac{a}{ -> {ok:false, nodes:[text whole source]}', () => {
    const src = '\\frac{a}{';
    assert.deepEqual(parseMath(src), { ok: false, nodes: [txt(src)] });
  });

  test('6. \\unknown -> literal text \\unknown, ok stays true', () => {
    assert.deepEqual(parseMath('\\unknown'), { ok: true, nodes: [txt('\\unknown')] });
  });

  test('7. nested \\frac{\\sqrt{x}}{2} -> exact tree', () => {
    assert.deepEqual(parseMath('\\frac{\\sqrt{x}}{2}'), {
      ok: true,
      nodes: [frac([sqrtNode([txt('x')])], [txt('2')])],
    });
  });

  test('8. a_{ij}^{2} -> sup wraps sub (sub-then-sup chain), not two siblings', () => {
    assert.deepEqual(parseMath('a_{ij}^{2}'), {
      ok: true,
      nodes: [sup(sub(txt('a'), [txt('ij')]), [txt('2')])],
    });
  });

  test('9. empty string -> {ok:true, nodes:[]}', () => {
    assert.deepEqual(parseMath(''), { ok: true, nodes: [] });
  });

  test('10. 10k-char pathological nesting (depth cap 32) terminates -> ok:false, whole source as text', () => {
    const src = '{'.repeat(5000) + 'x' + '}'.repeat(5000);
    assert.equal(src.length, 10001, 'sanity: ~10k chars as the brief specifies');
    const started = Date.now();
    const result = parseMath(src);
    const elapsed = Date.now() - started;
    assert.deepEqual(result, { ok: false, nodes: [txt(src)] });
    assert.ok(elapsed < 1000, `expected the depth cap to short-circuit quickly, took ${elapsed}ms`);
  });
});

describe('math-render: parseMath -- supplementary', () => {
  test('11. [supplementary] a contiguous text run is absorbed WHOLE as the sup base, not just its last char', () => {
    assert.deepEqual(parseMath('abc^2'), { ok: true, nodes: [sup(txt('abc'), [txt('2')])] });
  });

  test('12. [supplementary] bare {...} grouping is transparent: {ab} parses identically to ab', () => {
    const plain = parseMath('ab');
    const grouped = parseMath('{ab}');
    assert.deepEqual(plain, { ok: true, nodes: [txt('ab')] });
    assert.deepEqual(grouped, plain);
  });

  test('13. [supplementary] \\sqrt{x} alone -> simple sqrt node', () => {
    assert.deepEqual(parseMath('\\sqrt{x}'), { ok: true, nodes: [sqrtNode([txt('x')])] });
  });

  test('14. [supplementary] maximal munch: \\fractional is NOT \\frac + text -- whole name looked up/falls through as unknown', () => {
    assert.deepEqual(parseMath('\\fractional'), { ok: true, nodes: [txt('\\fractional')] });
  });

  test('15. [supplementary] maximal munch applies to symbol names too: \\etax != \\eta + "x"', () => {
    assert.deepEqual(parseMath('\\etax'), { ok: true, nodes: [txt('\\etax')] });
  });

  test('16. [supplementary] depth-cap exact boundary: 32 levels of bare-brace nesting succeeds', () => {
    const src = '{'.repeat(32) + 'x' + '}'.repeat(32);
    assert.deepEqual(parseMath(src), { ok: true, nodes: [txt('x')] });
  });

  test('17. [supplementary] depth-cap exact boundary: 33 levels of bare-brace nesting fails over to ok:false', () => {
    const src = '{'.repeat(33) + 'x' + '}'.repeat(33);
    assert.deepEqual(parseMath(src), { ok: false, nodes: [txt(src)] });
  });

  test('18. [supplementary] dangling ^ at end of string (no argument available) -> ok:false fallback', () => {
    assert.deepEqual(parseMath('x^'), { ok: false, nodes: [txt('x^')] });
    assert.deepEqual(parseMath('x_'), { ok: false, nodes: [txt('x_')] });
  });

  test('19. [supplementary] stray unmatched } -> ok:false fallback (braces must always pair)', () => {
    const src = 'a}b';
    assert.deepEqual(parseMath(src), { ok: false, nodes: [txt(src)] });
  });

  test('20. [supplementary] x_2 (bare subscript, no braces) mirrors x^2', () => {
    assert.deepEqual(parseMath('x_2'), { ok: true, nodes: [sub(txt('x'), [txt('2')])] });
  });

  test('21. [supplementary] ^2 at the very start: base is an empty text node, per the grammar\'s explicit rule', () => {
    assert.deepEqual(parseMath('^2'), { ok: true, nodes: [sup(txt(''), [txt('2')])] });
  });
});

describe('math-render: SYMBOLS', () => {
  test('22. explicit glyphs named in the brief, pinned via \\uXXXX escapes (not eyeballed literals)', () => {
    assert.equal(SYMBOLS.alpha, 'α');
    assert.equal(SYMBOLS.beta, 'β');
    assert.equal(SYMBOLS.pi, 'π');
    assert.equal(SYMBOLS.sum, '∑');
    assert.equal(SYMBOLS.int, '∫');
    assert.equal(SYMBOLS.infty, '∞');
    assert.equal(SYMBOLS.cdot, '·');
    assert.equal(SYMBOLS.times, '×');
    assert.equal(SYMBOLS.pm, '±');
    assert.equal(SYMBOLS.leq, '≤');
    assert.equal(SYMBOLS.geq, '≥');
    assert.equal(SYMBOLS.neq, '≠');
    assert.equal(SYMBOLS.rightarrow, '→');
  });

  test('23. \\sqrt has no SYMBOLS entry -- it is only ever produced as a structural {t:"sqrt",...} node', () => {
    assert.equal(Object.prototype.hasOwnProperty.call(SYMBOLS, 'sqrt'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(SYMBOLS, 'frac'), false);
  });

  test('24. every declared SYMBOLS entry is reachable via \\name and round-trips to its exact glyph', () => {
    const names = Object.keys(SYMBOLS);
    assert.ok(names.length >= 13, 'sanity: at least the brief\'s explicit operator/arrow set is present');
    for (const name of names) {
      const result = parseMath('\\' + name);
      assert.deepEqual(result, { ok: true, nodes: [sym(SYMBOLS[name])] }, `\\${name} must parse to its own SYMBOLS glyph`);
    }
  });
});

describe('math-render: parseMath fuzz', () => {
  // Seeded PRNG for reproducible failures, not Math.random -- same
  // mulberry32 precedent as table-model.test.mjs's textDelta fuzz suite.
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function rand() {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Alphabet includes every grammar-special character (\ { } ^ _) plus
  // letters, digits and spaces, per the task's fuzz requirement -- skewed
  // toward the special characters (roughly half the draws) so most
  // iterations actually stress brace/command/sup-sub parsing rather than
  // producing inert plain-text runs.
  const SPECIAL_CHARS = ['\\', '{', '}', '^', '_'];
  const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  const DIGITS = '0123456789'.split('');
  const OTHER_CHARS = [...LETTERS, ...DIGITS, ' '];

  function randomChar(rand) {
    if (rand() < 0.5) return SPECIAL_CHARS[Math.floor(rand() * SPECIAL_CHARS.length)];
    return OTHER_CHARS[Math.floor(rand() * OTHER_CHARS.length)];
  }

  function randomString(rand, maxLen) {
    const len = Math.floor(rand() * (maxLen + 1));
    let s = '';
    for (let i = 0; i < len; i++) s += randomChar(rand);
    return s;
  }

  test('24b. \\{ \\} and the like are those characters, and {}^3 has an empty base after other text', () => {
    assert.deepEqual(parseMath('\\{1\\}\\_\\$'), { ok: true, nodes: [{ t: 'text', s: '{1}_$' }] });
    assert.deepEqual(parseMath('a{}^3b').nodes, [
      { t: 'text', s: 'a' }, { t: 'sup', base: { t: 'text', s: '' }, arg: [{ t: 'text', s: '3' }] }, { t: 'text', s: 'b' },
    ]);
  });

  test('25. [fuzz] 300 random strings over \\{}^_ + letters/digits/spaces: never throws, always the contract shape', () => {
    const rand = mulberry32(0xda7aba5e);
    for (let iter = 0; iter < 300; iter++) {
      const src = randomString(rand, 60);
      const ctx = () => `iter ${iter}: src=${JSON.stringify(src)}`;

      let result;
      assert.doesNotThrow(() => { result = parseMath(src); }, ctx());

      assert.equal(typeof result.ok, 'boolean', ctx());
      assert.ok(Array.isArray(result.nodes), ctx());

      if (result.ok) {
        result.nodes.forEach((n, i) => assertValidNode(n, `${ctx()} nodes[${i}]`));
      } else {
        // The documented ok:false shape is exact, not just "some array" --
        // hold fuzzed input to the same contract as the hand-written cases.
        assert.deepEqual(result.nodes, [txt(src)], ctx());
      }
    }
  });
});
