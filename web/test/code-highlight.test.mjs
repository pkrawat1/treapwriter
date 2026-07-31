// node --test suite for web/src/plugins/code-highlight.js — DOM-free, pure
// tokenizeCode() plus the plugin's decorate()/register() wiring over the
// existing decoration seam (Task 4). No browser/DOM APIs used here.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CODE, PARAGRAPH } from '../src/canvas/layout.js';
import { tokenizeCode, codeHighlight } from '../src/plugins/code-highlight.js';

describe('tokenizeCode: strings', () => {
  test('a string containing // is one str token, not a comment', () => {
    const line = "const x = 'a// not comment';";
    const toks = tokenizeCode(line);
    assert.equal(toks.length, 2, 'exactly kw + str, no com token');
    assert.deepEqual(toks[0], { from: 0, to: 5, cls: 'wg-code-kw' });
    const strFrom = line.indexOf("'");
    const strTo = line.lastIndexOf("'") + 1;
    assert.deepEqual(toks[1], { from: strFrom, to: strTo, cls: 'wg-code-str' });
    assert.ok(!toks.some((t) => t.cls === 'wg-code-com'));
  });

  test('escaped quote inside a single-quoted string does not end the string early', () => {
    const line = "'a\\'b'"; // source text: 'a\'b'
    assert.deepEqual(tokenizeCode(line), [{ from: 0, to: line.length, cls: 'wg-code-str' }]);
  });

  test('double-quoted and backtick strings are recognized', () => {
    assert.deepEqual(tokenizeCode('"hi"'), [{ from: 0, to: 4, cls: 'wg-code-str' }]);
    assert.deepEqual(tokenizeCode('`hi`'), [{ from: 0, to: 4, cls: 'wg-code-str' }]);
  });

  test('backtick strings do not parse ${} interpolation — the whole span is one token', () => {
    const line = '`sum: ${a + b}`';
    assert.deepEqual(tokenizeCode(line), [{ from: 0, to: line.length, cls: 'wg-code-str' }]);
  });

  test('an unterminated string runs to end of line without overshooting it', () => {
    const line = "'abc";
    const toks = tokenizeCode(line);
    assert.deepEqual(toks, [{ from: 0, to: line.length, cls: 'wg-code-str' }]);
  });

  test('a dangling backslash at end-of-line does not push the span past line bounds', () => {
    const line = "'ab\\";
    const toks = tokenizeCode(line);
    assert.deepEqual(toks, [{ from: 0, to: line.length, cls: 'wg-code-str' }]);
  });
});

describe('tokenizeCode: comments', () => {
  test('a full-line comment is one com token covering the whole line', () => {
    const line = '// tail';
    assert.deepEqual(tokenizeCode(line), [{ from: 0, to: line.length, cls: 'wg-code-com' }]);
  });

  test('a terminated block comment covers exactly the /* ... */ span', () => {
    const line = 'a /* c */ b';
    assert.deepEqual(tokenizeCode(line), [{ from: 2, to: 9, cls: 'wg-code-com' }]);
  });

  test('an unterminated block comment runs to end of line (no cross-line state)', () => {
    const line = 'code(); /* start of a comment';
    const toks = tokenizeCode(line);
    assert.equal(toks.filter((t) => t.cls === 'wg-code-com').length, 1);
    const com = toks.find((t) => t.cls === 'wg-code-com');
    assert.equal(com.from, line.indexOf('/*'));
    assert.equal(com.to, line.length);
  });
});

describe('tokenizeCode: numbers', () => {
  test('hex and float literals are both tokenized as numbers, keywords still found', () => {
    const line = 'let n = 0x1F + 2.5;';
    const toks = tokenizeCode(line);
    assert.deepEqual(
      toks.filter((t) => t.cls === 'wg-code-kw'),
      [{ from: 0, to: 3, cls: 'wg-code-kw' }],
    );
    const nums = toks.filter((t) => t.cls === 'wg-code-num');
    const hexFrom = line.indexOf('0x1F');
    const floatFrom = line.indexOf('2.5');
    assert.deepEqual(nums, [
      { from: hexFrom, to: hexFrom + 4, cls: 'wg-code-num' },
      { from: floatFrom, to: floatFrom + 3, cls: 'wg-code-num' },
    ]);
  });

  test('a bare integer is tokenized as a number', () => {
    assert.deepEqual(tokenizeCode('42'), [{ from: 0, to: 2, cls: 'wg-code-num' }]);
  });
});

describe('tokenizeCode: keywords', () => {
  test('keyword substrings are NOT tokenized (classic, newton)', () => {
    assert.deepEqual(tokenizeCode('classic newton'), []);
  });

  test('the same keywords ARE tokenized as whole words elsewhere on the line', () => {
    const line = 'classic new newton';
    const newFrom = line.indexOf(' new ') + 1;
    assert.deepEqual(tokenizeCode(line), [{ from: newFrom, to: newFrom + 3, cls: 'wg-code-kw' }]);
  });

  test('a sampling of the fixed keyword set is recognized as whole words', () => {
    for (const kw of [
      'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while',
      'class', 'new', 'import', 'export', 'from', 'async', 'await', 'try',
      'catch', 'throw', 'typeof', 'instanceof', 'null', 'undefined', 'true', 'false',
    ]) {
      assert.deepEqual(tokenizeCode(kw), [{ from: 0, to: kw.length, cls: 'wg-code-kw' }], `"${kw}" should be a keyword`);
    }
  });
});

describe('tokenizeCode: edges and invariants', () => {
  test('an empty line tokenizes to no tokens', () => {
    assert.deepEqual(tokenizeCode(''), []);
  });

  test('tokens are non-overlapping, ordered, and stay within line bounds', () => {
    const line = "const s = 'x'; // trailing, with 0x2A and let-like text";
    const toks = tokenizeCode(line);
    let prevTo = 0;
    for (const t of toks) {
      assert.ok(t.from >= prevTo, 'tokens must not overlap');
      assert.ok(t.to <= line.length, 'token must stay within line bounds');
      assert.ok(t.from < t.to, 'token span must be non-empty');
      prevTo = t.to;
    }
  });
});

describe('codeHighlight(): decorate() gating', () => {
  test('decorate delegates to tokenizeCode only for CODE-kind lines', () => {
    const plugin = codeHighlight();
    const text = 'let n = 1;';
    assert.deepEqual(plugin.decorate(0, { kind: CODE, text }), tokenizeCode(text));
  });

  test('decorate returns [] for a non-CODE kind line, even if it looks like code', () => {
    const plugin = codeHighlight();
    assert.deepEqual(plugin.decorate(0, { kind: PARAGRAPH, text: "const x = 'y';" }), []);
  });

  test('decorate returns [] for an empty CODE-kind line', () => {
    const plugin = codeHighlight();
    assert.deepEqual(plugin.decorate(5, { kind: CODE, text: '' }), []);
  });
});

describe('codeHighlight(): register(view)', () => {
  test('registers the four classes as foreground colors only (no fill)', () => {
    const calls = [];
    const fakeView = { registerDecorationStyle: (cls, style) => calls.push([cls, style]) };
    codeHighlight().register(fakeView);
    assert.deepEqual(calls, [
      ['wg-code-kw', { color: '#c678dd' }],
      ['wg-code-str', { color: '#98c379' }],
      ['wg-code-num', { color: '#d19a66' }],
      ['wg-code-com', { color: '#7f848e' }],
    ]);
  });
});
