// node --test suite for web/src/plugins/code-highlight.js — DOM-free, pure
// tokenizeCode() plus the plugin's decorate()/register() wiring over the
// existing decoration seam (Task 4). No browser/DOM APIs used here.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CODE, PARAGRAPH } from '../src/canvas/layout.js';
import { tokenizeCode, codeHighlight } from '../src/plugins/code-highlight.js';
import { codeHighlight as domCodeHighlight } from '../src/dom/code-highlight.js';

describe('tokenizeCode: strings', () => {
  test('a string containing // is one str token, not a comment', () => {
    const line = "const x = 'a// not comment';";
    const toks = tokenizeCode(line);
    assert.equal(toks.length, 2, 'exactly kw + str, no com token');
    assert.deepEqual(toks[0], { from: 0, to: 5, cls: 'tpw-code-kw' });
    const strFrom = line.indexOf("'");
    const strTo = line.lastIndexOf("'") + 1;
    assert.deepEqual(toks[1], { from: strFrom, to: strTo, cls: 'tpw-code-str' });
    assert.ok(!toks.some((t) => t.cls === 'tpw-code-com'));
  });

  test('escaped quote inside a single-quoted string does not end the string early', () => {
    const line = "'a\\'b'"; // source text: 'a\'b'
    assert.deepEqual(tokenizeCode(line), [{ from: 0, to: line.length, cls: 'tpw-code-str' }]);
  });

  test('double-quoted and backtick strings are recognized', () => {
    assert.deepEqual(tokenizeCode('"hi"'), [{ from: 0, to: 4, cls: 'tpw-code-str' }]);
    assert.deepEqual(tokenizeCode('`hi`'), [{ from: 0, to: 4, cls: 'tpw-code-str' }]);
  });

  test('backtick strings do not parse ${} interpolation — the whole span is one token', () => {
    const line = '`sum: ${a + b}`';
    assert.deepEqual(tokenizeCode(line), [{ from: 0, to: line.length, cls: 'tpw-code-str' }]);
  });

  test('an unterminated string runs to end of line without overshooting it', () => {
    const line = "'abc";
    const toks = tokenizeCode(line);
    assert.deepEqual(toks, [{ from: 0, to: line.length, cls: 'tpw-code-str' }]);
  });

  test('a dangling backslash at end-of-line does not push the span past line bounds', () => {
    const line = "'ab\\";
    const toks = tokenizeCode(line);
    assert.deepEqual(toks, [{ from: 0, to: line.length, cls: 'tpw-code-str' }]);
  });
});

describe('tokenizeCode: comments', () => {
  test('a full-line comment is one com token covering the whole line', () => {
    const line = '// tail';
    assert.deepEqual(tokenizeCode(line), [{ from: 0, to: line.length, cls: 'tpw-code-com' }]);
  });

  test('a terminated block comment covers exactly the /* ... */ span', () => {
    const line = 'a /* c */ b';
    assert.deepEqual(tokenizeCode(line), [{ from: 2, to: 9, cls: 'tpw-code-com' }]);
  });

  test('an unterminated block comment runs to end of line (no cross-line state)', () => {
    const line = 'code(); /* start of a comment';
    const toks = tokenizeCode(line);
    assert.equal(toks.filter((t) => t.cls === 'tpw-code-com').length, 1);
    const com = toks.find((t) => t.cls === 'tpw-code-com');
    assert.equal(com.from, line.indexOf('/*'));
    assert.equal(com.to, line.length);
  });
});

describe('tokenizeCode: numbers', () => {
  test('hex and float literals are both tokenized as numbers, keywords still found', () => {
    const line = 'let n = 0x1F + 2.5;';
    const toks = tokenizeCode(line);
    assert.deepEqual(
      toks.filter((t) => t.cls === 'tpw-code-kw'),
      [{ from: 0, to: 3, cls: 'tpw-code-kw' }],
    );
    const nums = toks.filter((t) => t.cls === 'tpw-code-num');
    const hexFrom = line.indexOf('0x1F');
    const floatFrom = line.indexOf('2.5');
    assert.deepEqual(nums, [
      { from: hexFrom, to: hexFrom + 4, cls: 'tpw-code-num' },
      { from: floatFrom, to: floatFrom + 3, cls: 'tpw-code-num' },
    ]);
  });

  test('a bare integer is tokenized as a number', () => {
    assert.deepEqual(tokenizeCode('42'), [{ from: 0, to: 2, cls: 'tpw-code-num' }]);
  });
});

describe('tokenizeCode: keywords', () => {
  test('keyword substrings are NOT tokenized (classic, newton)', () => {
    assert.deepEqual(tokenizeCode('classic newton'), []);
  });

  test('the same keywords ARE tokenized as whole words elsewhere on the line', () => {
    const line = 'classic new newton';
    const newFrom = line.indexOf(' new ') + 1;
    assert.deepEqual(tokenizeCode(line), [{ from: newFrom, to: newFrom + 3, cls: 'tpw-code-kw' }]);
  });

  test('a sampling of the fixed keyword set is recognized as whole words', () => {
    for (const kw of [
      'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while',
      'class', 'new', 'import', 'export', 'from', 'async', 'await', 'try',
      'catch', 'throw', 'typeof', 'instanceof', 'null', 'undefined', 'true', 'false',
    ]) {
      assert.deepEqual(tokenizeCode(kw), [{ from: 0, to: kw.length, cls: 'tpw-code-kw' }], `"${kw}" should be a keyword`);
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
      ['tpw-code-kw', { color: '#c678dd' }],
      ['tpw-code-str', { color: '#98c379' }],
      ['tpw-code-num', { color: '#d19a66' }],
      ['tpw-code-com', { color: '#7f848e' }],
    ]);
  });
});

describe('the DOM view plugin', () => {
  // A view as far as decorate() goes: `lines` are [text, lang?] code lines.
  const viewOf = (lines, first = 0) => {
    let pos = 1;
    const rows = lines.map(([text, lang], idx) => {
      const row = { idx, kind: 8, depth: 0, leaf: true, attrs: lang ? { lang } : {}, text, start: pos, pos };
      pos += text.length + 2;
      return row;
    });
    return {
      range: { from: rows[first].start, to: pos },
      textBlocks: () => rows.slice(first),
      index: { rowsBetween: (a, b) => rows.slice(a, b) },
      read: (d) => {
        const row = rows.find((r) => d.from >= r.start && d.to <= r.start + r.text.length);
        return [d.name, row.text.slice(d.from - row.start, d.to - row.start)];
      },
    };
  };
  const run = (view) => domCodeHighlight().decorate(view, view.range).map(view.read);

  test('names each token at its document position', () => {
    assert.deepEqual(run(viewOf([['const n = 42; // \u{1F600}', 'js'], ["return 'a'", 'js']])), [
      ['code-keyword', 'const'], ['code-number', '42'], ['code-comment', '// \u{1F600}'], ['code-keyword', 'return'], ['code-string', "'a'"],
    ]);
  });

  test('a comment and a template string run over lines, a quoted string does not', () => {
    assert.deepEqual(run(viewOf([['a /* one', 'js'], ['', 'js'], ['two */ let', 'js'], ['`x', 'js'], ["y` 'open", 'js'], ['if', 'js']])), [
      ['code-comment', '/* one'], ['code-comment', 'two */'], ['code-keyword', 'let'],
      ['code-string', '`x'], ['code-string', 'y`'], ['code-string', "'open"], ['code-keyword', 'if'],
    ]);
  });

  test('a comment opened above the window is known below it', () => {
    assert.deepEqual(run(viewOf([['/*', 'js'], ['if', 'js'], ['*/ if', 'js']], 1)), [
      ['code-comment', 'if'], ['code-comment', '*/'], ['code-keyword', 'if'],
    ]);
  });

  test('other languages and plain listings stay as they are, and end a listing', () => {
    assert.deepEqual(run(viewOf([['if', 'python'], ['if']])), []);
    assert.deepEqual(run(viewOf([['/*', 'js'], ['if', 'python'], ['if', 'ts']])), [['code-comment', '/*'], ['code-keyword', 'if']]);
  });
});
