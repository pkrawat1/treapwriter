// node --test suite for web/src/plugins/*.js — DOM-free: markdown-input-rules is
// tested via its pure matchRule() function plus a fake `view` object (only
// `.editor`/`.refresh()`/`.setCaret()`/`.notifyChange()`/`.authorId()` are
// touched, so a plain object stands in for EditorView); search-highlight is
// tested via its pure findMatches() function. No browser/DOM APIs used here.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WgEditor } from '../src/mock-editor.js';
import { matchRule, markdownInputRules } from '../src/plugins/markdown-input-rules.js';
import { matchBlockRule, blockInputRules } from '../src/plugins/block-input-rules.js';
import { findMatches, searchHighlight } from '../src/plugins/search-highlight.js';

function fakeView(editor, authorId = 1) {
  const calls = { setCaret: [], refresh: 0, notifyChange: [] };
  return {
    editor,
    authorId: () => authorId,
    refresh: () => calls.refresh++,
    setCaret: (pos) => calls.setCaret.push(pos),
    notifyChange: (kind) => calls.notifyChange.push(kind),
    _calls: calls,
  };
}

describe('markdown-input-rules: matchRule (pure regex application)', () => {
  test('matches a completed **bold** wrapper ending at the caret', () => {
    const hit = matchRule('some **bold** text'.slice(0, 13), 100); // "some **bold**"
    assert.ok(hit);
    assert.equal(hit.rule.mark, 1);
    assert.equal(hit.match[1], 'bold');
    assert.equal(hit.from, 100 + 5);
    assert.equal(hit.to, 100 + 13);
  });

  test('does not match while mid-way through typing a bold wrapper', () => {
    for (const partial of ['**b', '**b*', '**bold']) {
      assert.equal(matchRule(partial, 0), null, `should not match "${partial}"`);
    }
  });

  test('matches a completed *italic* wrapper, not confused with a bold pair', () => {
    const hit = matchRule('*i*', 0);
    assert.ok(hit);
    assert.equal(hit.rule.mark, 2);
    assert.equal(hit.match[1], 'i');
  });

  test('bold wins over italic when both delimiters are complete', () => {
    const hit = matchRule('**b**', 0);
    assert.equal(hit.rule.mark, 1);
    assert.equal(hit.from, 0);
    assert.equal(hit.to, 5);
  });

  test('matches a completed `code` wrapper', () => {
    const hit = matchRule('see `x` here'.slice(0, 7), 0); // "see `x`"
    assert.ok(hit);
    assert.equal(hit.rule.mark, 8);
    assert.equal(hit.match[1], 'x');
  });

  test('no match when there is no trailing delimiter at the caret', () => {
    assert.equal(matchRule('plain text', 0), null);
  });

  test('literal asterisks never match, at any point while they are typed', () => {
    for (const text of ['5 * 3 * 2 = 30', 'call f(*args, **kwargs) and g(*a)', '4* hotel, 5* service', 'x**2 + y**2']) {
      for (let n = 1; n <= text.length; n++) {
        assert.equal(matchRule(text.slice(0, n), 0), null, `matched "${text.slice(0, n)}"`);
      }
    }
  });

  test('emphasis opens only at the start, after whitespace or after an opening bracket', () => {
    for (const text of ['**b**', 'a **b**', 'a\t*b*', '(**b**', '[*b*', '{*b*']) {
      assert.ok(matchRule(text, 0), `should match "${text}"`);
    }
    for (const text of ['a**b**', 'a*b*', '4*b*', ')*b*', '"*b*']) {
      assert.equal(matchRule(text, 0), null, `should not match "${text}"`);
    }
  });

  test('a non-space character has to sit just inside both delimiters', () => {
    for (const text of ['** b**', '**b **', '* b*', '*b *', 'a * b*']) {
      assert.equal(matchRule(text, 0), null, `should not match "${text}"`);
    }
    assert.equal(matchRule('**a b**', 0).match[1], 'a b');
  });

  test('from is the opening delimiter, not the character the lookbehind saw', () => {
    const hit = matchRule('(*i*', 10);
    assert.equal(hit.from, 11);
    assert.equal(hit.to, 14);
  });
});

describe('markdown-input-rules: apply() mutates a fake view (DOM-free)', () => {
  test('bold rule unwraps the delimiters and applies the bold mark to the inner text', () => {
    const ed = new WgEditor();
    ed.load('say **hi** now', 1);
    const view = fakeView(ed);
    const hit = matchRule('say **hi**', 0);
    const boldRule = markdownInputRules.inputRules.find((r) => r.regex === hit.rule.regex);
    boldRule.apply(view, hit.match, hit.from, hit.to);
    assert.equal(ed.text(0, ed.len()), 'say hi now');
    assert.equal(ed.marksAt(6), 1, 'the unwrapped "hi" must be bold');
    assert.deepEqual(view._calls.setCaret, [6]);
    assert.equal(view._calls.refresh, 1);
    assert.deepEqual(view._calls.notifyChange, ['edit']);
  });

  test('one undo reverts the whole rule: delimiters back, mark gone', () => {
    const ed = new WgEditor();
    ed.load('say **hi** now', 1);
    const hit = matchRule('say **hi**', 0);
    const boldRule = markdownInputRules.inputRules.find((r) => r.regex === hit.rule.regex);
    boldRule.apply(fakeView(ed), hit.match, hit.from, hit.to);
    assert.notEqual(ed.undo(), -1);
    assert.equal(ed.text(0, ed.len()), 'say **hi** now');
    assert.equal(ed.marksAt(7), 0);
  });

  test('code rule unwraps backticks and applies the code mark', () => {
    const ed = new WgEditor();
    ed.load('`hey`', 2);
    const view = fakeView(ed, 2);
    const hit = matchRule('`hey`', 0);
    const codeRule = markdownInputRules.inputRules.find((r) => r.regex === hit.rule.regex);
    codeRule.apply(view, hit.match, hit.from, hit.to);
    assert.equal(ed.text(0, ed.len()), 'hey');
    assert.equal(ed.marksAt(1), 8);
  });
});

describe('block-input-rules: matchBlockRule (pure regex application)', () => {
  test('matches each line-start prefix exactly, anchored at column 0', () => {
    const cases = [
      ['# ', 1],
      ['## ', 2],
      ['### ', 3],
      ['> ', 7],
      ['- ', 9],
      ['1. ', 10],
    ];
    for (const [prefix, kind] of cases) {
      const hit = matchBlockRule(prefix, 100);
      assert.ok(hit, `should match "${prefix}"`);
      assert.equal(hit.rule.kind, kind);
      assert.equal(hit.from, 100);
      assert.equal(hit.to, 100 + prefix.length);
    }
  });

  test('does not match while mid-way through typing a prefix (no trailing space yet)', () => {
    for (const partial of ['#', '##', '###', '1', '1.']) {
      assert.equal(matchBlockRule(partial, 0), null, `should not match "${partial}"`);
    }
  });

  test('does not match a prefix that is not at the start of the line', () => {
    assert.equal(matchBlockRule('foo # ', 0), null);
    assert.equal(matchBlockRule('x> ', 0), null);
  });

  test('does not match once more text follows the prefix on the same line', () => {
    assert.equal(matchBlockRule('# hello', 0), null); // rule already fired when the caret was right after "# "
  });

  test('"## " only matches h2, never falls back to h1 (full-string anchoring, not a shared prefix)', () => {
    const hit = matchBlockRule('## ', 0);
    assert.equal(hit.rule.kind, 2);
  });
});

describe('block-input-rules: apply() mutates a fake view (DOM-free)', () => {
  test('"# " at line start converts the line to H1 and removes the prefix', () => {
    const ed = new WgEditor();
    ed.load('# hello', 1);
    const view = fakeView(ed);
    const hit = matchBlockRule('# ', 0);
    const h1Rule = blockInputRules.inputRules.find((r) => r.regex === hit.rule.regex);
    h1Rule.apply(view, hit.match, hit.from, hit.to);
    assert.equal(ed.text(0, ed.len()), 'hello');
    assert.equal(ed.blockKind(0), 1);
    assert.deepEqual(view._calls.setCaret, [0]);
    assert.equal(view._calls.refresh, 1);
    assert.deepEqual(view._calls.notifyChange, ['block']);
  });

  test('"> " converts the line to a quote, "- " to a bullet list, "1. " to an ordered list', () => {
    for (const [prefix, kind] of [
      ['> ', 7],
      ['- ', 9],
      ['1. ', 10],
    ]) {
      const ed = new WgEditor();
      ed.load(`${prefix}item`, 1);
      const view = fakeView(ed);
      const hit = matchBlockRule(prefix, 0);
      const rule = blockInputRules.inputRules.find((r) => r.regex === hit.rule.regex);
      rule.apply(view, hit.match, hit.from, hit.to);
      assert.equal(ed.text(0, ed.len()), 'item');
      assert.equal(ed.blockKind(0), kind);
    }
  });

  test('only the matched prefix is removed; the rest of the line is untouched', () => {
    const ed = new WgEditor();
    ed.load('- buy milk\nsecond line', 1);
    const view = fakeView(ed);
    const hit = matchBlockRule('- ', 0);
    const rule = blockInputRules.inputRules.find((r) => r.regex === hit.rule.regex);
    rule.apply(view, hit.match, hit.from, hit.to);
    assert.equal(ed.text(0, ed.len()), 'buy milk\nsecond line');
    assert.equal(ed.blockKind(0), 9);
    assert.equal(ed.blockKind(1), 0);
  });

  // The mock does not record setBlockKind for undo, so this pins the grouping
  // by call order; the wasm lane checks the real undo.
  test('the prefix delete and the kind change share one undo group', () => {
    const ed = new WgEditor();
    ed.load('# hello', 1);
    const log = [];
    for (const m of ['beginUndoGroup', 'endUndoGroup', 'applyEdit', 'setBlockKind']) {
      const real = ed[m].bind(ed);
      ed[m] = (...args) => {
        log.push(m);
        return real(...args);
      };
    }
    const hit = matchBlockRule('# ', 0);
    const h1Rule = blockInputRules.inputRules.find((r) => r.regex === hit.rule.regex);
    h1Rule.apply(fakeView(ed), hit.match, hit.from, hit.to);
    assert.deepEqual(log, ['beginUndoGroup', 'applyEdit', 'setBlockKind', 'endUndoGroup']);
  });

  test('apply() is a no-op (leaves the typed prefix as plain text) when the backend lacks setBlockKind', () => {
    const ed = new WgEditor();
    ed.load('# hello', 1);
    const noBlocksEditor = { ...ed, setBlockKind: undefined }; // capability check must short-circuit before touching applyEdit
    const view = fakeView(noBlocksEditor);
    const hit = matchBlockRule('# ', 0);
    const h1Rule = blockInputRules.inputRules.find((r) => r.regex === hit.rule.regex);
    h1Rule.apply(view, hit.match, hit.from, hit.to);
    assert.equal(ed.text(0, ed.len()), '# hello', 'original editor must be untouched');
    assert.equal(view._calls.refresh, 0);
  });
});

describe('search-highlight: findMatches (pure, case-insensitive)', () => {
  test('finds all case-insensitive, non-overlapping matches', () => {
    assert.deepEqual(findMatches('Hello hello HELLO', 'hello'), [
      { from: 0, to: 5 },
      { from: 6, to: 11 },
      { from: 12, to: 17 },
    ]);
  });

  test('empty query yields no matches', () => {
    assert.deepEqual(findMatches('anything', ''), []);
  });

  test('no matches when the query is absent', () => {
    assert.deepEqual(findMatches('anything here', 'zzz'), []);
  });

  test('plugin decorate() wraps findMatches for a line, returning wg-search-match classes', () => {
    const plugin = searchHighlight();
    plugin.setQuery('lo');
    assert.deepEqual(plugin.decorate(0, { text: 'hello world' }), [
      { from: 3, to: 5, cls: 'wg-search-match' },
    ]);
    plugin.setQuery('');
    assert.deepEqual(plugin.decorate(0, { text: 'hello world' }), []);
  });
});
