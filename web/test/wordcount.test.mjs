import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { countText, countGen, formatCounts } from '../src/dom/wordcount.js';
import { Pacer, runSliced, drain } from '../src/dom/sliced.js';
import { SAMPLE_IMAGE_LINE } from '../src/plugins/image-widget.js';

const load = (TpwEditor, text) => {
  const e = new TpwEditor();
  e.load(text, 0);
  return e;
};
const countDoc = (e) => countText(e.text(0, e.len()));

test('words are runs of text with a letter or digit, split by any space', () => {
  const c = (s) => countText(s).words;
  assert.equal(c(''), 0);
  assert.equal(c('hello'), 1);
  assert.equal(c('  hello   world\t again '), 3);
  assert.equal(c('a - b \u2014 c'), 3, 'a lone dash is not a word');
  assert.equal(c("don't stop-me 3.14 a_b"), 4);
  assert.equal(c('caf\u00e9 na\u00efve'), 2);
  assert.equal(c('hello\u00a0world'), 2, 'a no-break space separates words');
  assert.equal(c('one\u2028two'), 2, 'a soft break separates words');
});

test('blocks separate words even with no space between them', () => {
  assert.equal(countText('end\uFDD1\uFDD0start').words, 2);
  assert.equal(countText('end\nstart').words, 2);
});

test('each Han, Hiragana and Katakana character is a word; Hangul counts by space', () => {
  assert.equal(countText('\u5317\u4eac\u5927\u5b66').words, 4);
  assert.equal(countText('\u3053\u3093\u306b\u3061\u306f hi').words, 6);
  assert.equal(countText('\ud55c\uad6d\uc5b4 \ud55c\uae00').words, 2);
});

test('characters count code points and leave out block and line breaks', () => {
  assert.deepEqual(countText('ab cd'), { words: 2, chars: 5, charsNoSpace: 4 });
  assert.equal(countText('\u{1F680}\u{1F680}').chars, 2, 'an emoji is one character');
  assert.equal(countText('a\uFDD1\uFDD0b').chars, 2);
  assert.equal(countText('a\u2028b').chars, 2);
  assert.equal(countText('a\tb').chars, 3);
});

test('an emoji alone is a word', () => {
  assert.equal(countText('\u{1F680}').words, 1);
});

test('image and formula paragraphs count as nothing', () => {
  const raw = `one two\n${SAMPLE_IMAGE_LINE}\nthree\n$$x^2$$\nfour`;
  assert.deepEqual(countText(raw), { words: 4, chars: 'one twothreefour'.length, charsNoSpace: 'onetwothreefour'.length });
  assert.equal(countText('!important thing').words, 2, 'text that merely starts with ! is text');
  assert.equal(countText('$5 off').words, 2);
});

test('the sliced run gives the same answer as the synchronous one', async () => {
  const raw = Array.from({ length: 40000 }, (_, i) => `word${i} and \u5317\u4eac more`).join('\n');
  const want = countText(raw);
  // A pacer that is always due yields at every check, to prove resuming is exact.
  const eager = { due: () => true, reset() {} };
  let yields = 0;
  const gen = countGen(raw, eager);
  let r = gen.next();
  while (!r.done) {
    yields++;
    r = gen.next();
  }
  assert.ok(yields > 1);
  assert.deepEqual(r.value, want);
  const got = await new Promise((resolve) => runSliced(countGen(raw, new Pacer(0)), new Pacer(0), resolve));
  assert.deepEqual(got, want);
});

test('formatCounts shows the selection against the document', () => {
  const doc = { words: 1234, chars: 7890, charsNoSpace: 6000 };
  assert.equal(formatCounts(doc, null), '1,234 words \u00b7 7,890 characters');
  assert.equal(formatCounts(doc, { words: 12, chars: 60 }), '12 of 1,234 words \u00b7 60 of 7,890 characters');
  assert.equal(formatCounts({ words: 1, chars: 1, charsNoSpace: 1 }, null), '1 word \u00b7 1 character');
});

for (const { name, TpwEditor } of backends) {
  test(`${name}: the document count matches the leaves' own text`, () => {
    const e = load(TpwEditor, 'Title here\nsome plain words\n\nlast one, two-three');
    const leaves = [];
    for (const b of e.blocks(0, e.blockCount())) leaves.push(b.text);
    const expected = leaves.join(' ').split(/\s+/).filter((t) => /[\p{L}\p{N}]/u.test(t)).length;
    const c = countDoc(e);
    assert.equal(c.words, expected);
    assert.equal(c.words, 8);
    assert.equal(c.chars, leaves.join('').length);
  });

  test(`${name}: a selection counts only its own text`, () => {
    const e = load(TpwEditor, 'alpha beta gamma\ndelta epsilon');
    const raw = e.text(0, e.len());
    const from = raw.indexOf('beta');
    const to = raw.indexOf('delta') + 5;
    const c = countText(e.text(from, to));
    assert.equal(c.words, 3);
    assert.equal(c.chars, 'beta gamma'.length + 'delta'.length);
  });

  test(`${name}: counting follows edits and a table's cells`, () => {
    const e = load(TpwEditor, 'one two');
    assert.equal(countDoc(e).words, 2);
    const end = e.len();
    e.applyEdit(end, end, ' three', 0, 0);
    assert.equal(countDoc(e).words, 3);
    e.insertTable(e.len(), 2, 2, 0, 0);
    assert.equal(countDoc(e).words, 3, 'empty cells add nothing');
  });
}

test('drain finishes a generator without a pacer', () => {
  assert.equal(drain(countGen('a b c')).words, 3);
});

test('rare Han characters and the sign that repeats one count as the others', () => {
  assert.equal(countText('\u4f50\u3005\u6728').words, 3);
  assert.equal(countText('\u4eba\u3005').words, 2);
  assert.equal(countText('\u{20bb7}\u{20bb7}').words, 2);
});
