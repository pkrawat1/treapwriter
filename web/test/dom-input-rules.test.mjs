// Markdown autoformat as the DOM view runs it, without a DOM: text goes in
// one character at a time through commands.js and after each one the rule
// the text before the caret completes (findInputRule, the same lookup
// DomView._runInputRules does) is applied. Runs on every backend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex, runsFromSpans } from '../src/dom/model.js';
import { insertText } from '../src/dom/commands.js';
import { findInputRule } from '../src/dom/input-rules.js';
import { autoformatRules } from '../src/dom/formatting.js';
import { markdownInputRules } from '../src/plugins/markdown-input-rules.js';
import { blockInputRules } from '../src/plugins/block-input-rules.js';

const PLUGINS = [markdownInputRules, blockInputRules, autoformatRules];
const BOLD = 1;
const ITALIC = 2;
const CODE_MARK = 8;
const CODE_BLOCK = 8;

function typist(TpwEditor, text = '') {
  const editor = new TpwEditor();
  editor.load(text, 0);
  const index = new ModelIndex(editor);
  const ctx = { editor, index, author: 1, now: () => 0 };
  const leaf = () => index.lastLeaf();
  const t = {
    editor,
    index,
    pos: leaf().start + leaf().len,
    sticky: -1,
    fired: 0,
    authorId: () => 1,
    refresh() {},
    notifyChange() {},
    setCaret(pos) {
      t.pos = pos;
    },
    leaf,
    at: (off) => leaf().start + off,
    runs: () => runsFromSpans(leaf().text, leaf().spans),
    type(str) {
      for (const ch of str) {
        t.pos = insertText(ctx, t.pos, t.pos, ch, t.sticky).head;
        t.sticky = -1;
        const row = index.leafAt(t.pos);
        const hit = findInputRule(PLUGINS, row, t.pos - row.start);
        if (!hit) continue;
        // As in DomView: text after a converted run is plain again.
        const carry = editor.marksAt(hit.from);
        hit.rule.apply(t, hit.match, hit.from, hit.to);
        t.sticky = carry;
        t.fired++;
      }
      return t;
    },
  };
  return t;
}

const LITERAL = [
  '5 * 3 * 2 = 30',
  'call f(*args, **kwargs) and g(*a)',
  '4* hotel, 5* service',
  'x**2 + y**2',
];

for (const { name, TpwEditor } of backends) {
  for (const text of LITERAL) {
    test(`${name}: typing "${text}" keeps every asterisk`, () => {
      const t = typist(TpwEditor).type(text);
      assert.equal(t.leaf().text, text);
      assert.equal(t.fired, 0, 'no rule fired on the way');
      assert.deepEqual(t.runs(), [{ text, marks: 0 }]);
    });
  }

  test(`${name}: **bold** and *italic* at a word start still convert`, () => {
    const t = typist(TpwEditor).type('say **hi** and *so* on');
    assert.equal(t.leaf().text, 'say hi and so on');
    assert.deepEqual(t.runs(), [
      { text: 'say ', marks: 0 },
      { text: 'hi', marks: BOLD },
      { text: ' and ', marks: 0 },
      { text: 'so', marks: ITALIC },
      { text: ' on', marks: 0 },
    ]);
  });

  test(`${name}: emphasis opens after a bracket and at the start of the text`, () => {
    assert.equal(typist(TpwEditor).type('(**b**) [*i*]').leaf().text, '(b) [i]');
    assert.deepEqual(typist(TpwEditor).type('**all**').runs(), [{ text: 'all', marks: BOLD }]);
  });

  test(`${name}: a delimiter with a space just inside it is not emphasis`, () => {
    for (const text of ['a ** x**', 'a **x **', 'a * x*', 'a *x *']) {
      assert.equal(typist(TpwEditor).type(text).leaf().text, text);
    }
  });

  test(`${name}: nothing fires inside inline code`, () => {
    const t = typist(TpwEditor, 'run now');
    t.editor.toggleMark(t.at(0), t.at(7), CODE_MARK, true, 1, 0);
    // Typed at the end of the code run, so the new text is code too.
    t.type(' **x** *y* `z`');
    assert.equal(t.leaf().text, 'run now **x** *y* `z`');
    assert.equal(t.fired, 0);
    assert.deepEqual(t.runs(), [{ text: 'run now **x** *y* `z`', marks: CODE_MARK }]);
  });

  test(`${name}: a delimiter sitting in inline code is never consumed`, () => {
    const t = typist(TpwEditor, 'a **b c');
    t.editor.toggleMark(t.at(2), t.at(5), CODE_MARK, true, 1, 0);
    t.sticky = 0;
    t.type('**');
    assert.equal(t.leaf().text, 'a **b c**');
    assert.equal(t.fired, 0);
  });

  test(`${name}: nothing fires in a code block`, () => {
    const t = typist(TpwEditor);
    t.editor.setBlockKind(t.at(0), t.at(0), CODE_BLOCK, 1, 0);
    t.type('**x** - y');
    assert.equal(t.leaf().text, '**x** - y');
    assert.equal(t.leaf().kind, CODE_BLOCK);
  });

  test(`${name}: bold around a link, an italic word and a red word keeps all three`, () => {
    const text = '**go here it red';
    const t = typist(TpwEditor, text);
    const off = (word) => t.at(text.indexOf(word));
    t.editor.setMarkAttr(off('here'), off('here') + 4, 'link', 'https://example.com/', 1, 0);
    t.editor.toggleMark(off('it'), off('it') + 2, ITALIC, true, 1, 0);
    t.editor.setMarkAttr(off('red'), off('red') + 3, 'color', 'red', 1, 0);
    t.sticky = 0;
    t.type('**');
    assert.equal(t.leaf().text, 'go here it red');
    assert.deepEqual(t.runs(), [
      { text: 'go ', marks: BOLD },
      { text: 'here', marks: BOLD, attrs: { link: 'https://example.com/' } },
      { text: ' ', marks: BOLD },
      { text: 'it', marks: BOLD | ITALIC },
      { text: ' ', marks: BOLD },
      { text: 'red', marks: BOLD, attrs: { color: 'red' } },
    ]);
    assert.equal(t.pos, t.at(14), 'the caret ends after the text, where the closing delimiter was');
  });

  test(`${name}: one undo puts both delimiters back and drops the mark`, () => {
    const t = typist(TpwEditor, 'say **hi*');
    t.type('*');
    assert.equal(t.leaf().text, 'say hi');
    assert.notEqual(t.editor.undo(), -1);
    assert.equal(t.leaf().text, 'say **hi**');
    assert.deepEqual(t.runs(), [{ text: 'say **hi**', marks: 0 }]);
  });
}
