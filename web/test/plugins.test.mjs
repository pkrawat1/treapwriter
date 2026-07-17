// node --test suite for web/src/plugins/*.js — DOM-free: markdown-input-rules is
// tested via its pure matchRule() function plus a fake `view` object (only
// `.editor`/`.refresh()`/`.setCaret()`/`.notifyChange()`/`.authorId()` are
// touched, so a plain object stands in for EditorView); search-highlight is
// tested via its pure findMatches() function. No browser/DOM APIs used here.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WgEditor } from '../src/mock-editor.js';
import { matchRule, markdownInputRules } from '../src/plugins/markdown-input-rules.js';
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
