import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { fetchRows } from '../src/dom/model.js';
import {
  compileQuery, findAll, Snapshot, searchGen, replacementAt, replaceMatches, expandTemplate, lowerBound,
} from '../src/dom/find-core.js';
import { drain } from '../src/dom/sliced.js';
import { SAMPLE_IMAGE_LINE } from '../src/plugins/image-widget.js';

const MARK_BOLD = 1;
const ctxFor = (editor) => ({ editor, author: 1, now: () => 0 });
const leafTexts = (editor) => fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf).map((r) => r.text);
const load = (TpwEditor, text) => {
  const e = new TpwEditor();
  e.load(text, 0);
  return e;
};
const texts = (e, res) => res.starts.map((s, i) => e.text(s, res.ends[i]));

for (const { name, TpwEditor } of backends) {
  test(`${name}: plain search is case-insensitive by default and positions are model positions`, () => {
    const e = load(TpwEditor, 'Alpha beta ALPHA\ngamma alpha');
    const res = findAll(e, 'alpha');
    assert.equal(res.starts.length, 3);
    assert.deepEqual(texts(e, res), ['Alpha', 'ALPHA', 'alpha']);
    assert.equal(findAll(e, 'alpha', { matchCase: true }).starts.length, 1);
  });

  test(`${name}: literal queries escape regex characters`, () => {
    const e = load(TpwEditor, 'a.b a+b (x) a\\b');
    assert.equal(findAll(e, 'a.b').starts.length, 1);
    assert.equal(findAll(e, 'a+b').starts.length, 1);
    assert.equal(findAll(e, '(x)').starts.length, 1);
    assert.equal(findAll(e, 'a\\b').starts.length, 1);
  });

  test(`${name}: whole word skips matches inside longer words`, () => {
    const e = load(TpwEditor, 'cat concat cat_x cats cat. café cafés');
    assert.equal(findAll(e, 'cat', { wholeWord: true }).starts.length, 2);
    assert.equal(findAll(e, 'café', { wholeWord: true }).starts.length, 1, 'accented letters are word characters');
  });

  test(`${name}: regex mode, and a bad pattern reports its error instead of throwing`, () => {
    const e = load(TpwEditor, 'a1 b22 c333');
    const res = findAll(e, '[a-z]\\d+', { regex: true });
    assert.deepEqual(texts(e, res), ['a1', 'b22', 'c333']);
    const bad = compileQuery('(', { regex: true });
    assert.equal(bad.re, null);
    assert.match(bad.error, /./);
    assert.equal(findAll(e, '(', { regex: true }).starts.length, 0);
  });

  test(`${name}: matches never span block boundaries`, () => {
    const e = load(TpwEditor, 'one two\nthree four\nfive');
    // `\s` and `.` could cross a boundary if the pattern ran on the raw text.
    assert.equal(findAll(e, 'two\\s*three', { regex: true }).starts.length, 0);
    assert.equal(findAll(e, 'two.three', { regex: true }).starts.length, 0);
    assert.equal(findAll(e, 'two[^x]*five', { regex: true }).starts.length, 0);
    assert.equal(findAll(e, 'two\nthree').starts.length, 0, 'a literal newline matches nothing');
    assert.equal(findAll(e, 'two\uFDD0\uFDD1').starts.length, 0);
    const res = findAll(e, '\\w+$', { regex: true });
    assert.deepEqual(texts(e, res), ['two', 'four', 'five'], '$ anchors at each block end, not once at the document end');
    for (const text of texts(e, findAll(e, '.+', { regex: true }))) assert.ok(!/[\n\uFDD0\uFDD1]/.test(text));
  });

  test(`${name}: positions count UTF-16 units, so emoji and CJK before a match shift it`, () => {
    const e = load(TpwEditor, '\u{1F680} rocket \u5317\u4eac rocket');
    const res = findAll(e, 'rocket');
    assert.equal(res.starts.length, 2);
    assert.deepEqual(texts(e, res), ['rocket', 'rocket']);
    assert.equal(res.starts[1] - res.starts[0], 'rocket \u5317\u4eac '.length);
  });

  test(`${name}: empty matches are skipped and the limit truncates`, () => {
    const e = load(TpwEditor, 'abc\nabc');
    assert.equal(findAll(e, 'x*', { regex: true }).starts.length, 0);
    const limited = findAll(e, 'b', {}, { limit: 1 });
    assert.equal(limited.starts.length, 1);
    assert.equal(limited.truncated, true);
  });

  test(`${name}: image and formula paragraphs are not searched`, () => {
    const e = load(TpwEditor, `sample text\n${SAMPLE_IMAGE_LINE}\nmore sample\n$$sample$$`);
    const res = findAll(e, 'sample');
    assert.equal(res.starts.length, 2);
    assert.deepEqual(texts(e, res), ['sample', 'sample']);
    assert.equal(findAll(e, '.+', { regex: true }).starts.length, 2, 'regex mode skips atoms as well');
  });

  test(`${name}: lowerBound picks the first match at or after a position`, () => {
    assert.equal(lowerBound([3, 7, 12], 0), 0);
    assert.equal(lowerBound([3, 7, 12], 7), 1);
    assert.equal(lowerBound([3, 7, 12], 8), 2);
    assert.equal(lowerBound([3, 7, 12], 13), -1);
    assert.equal(lowerBound([], 0), -1);
  });

  test(`${name}: replace all is one undo step and the text round-trips`, () => {
    const e = load(TpwEditor, 'foo one foo\ntwo foo\nfoo');
    const before = e.text(0, e.len());
    const res = findAll(e, 'foo', {}, { template: 'quux' });
    assert.equal(res.starts.length, 4);
    const sel = replaceMatches(ctxFor(e), res, 'quux', { anchor: res.starts[1] + 1, head: res.ends[3] });
    assert.deepEqual(leafTexts(e), ['quux one quux', 'two quux', 'quux']);
    assert.equal(e.undo() >= 0, true);
    assert.equal(e.text(0, e.len()), before, 'one undo restores everything');
    assert.equal(e.undo(), -1, 'and nothing else was recorded');
    e.redo();
    assert.deepEqual(leafTexts(e), ['quux one quux', 'two quux', 'quux']);
    // The selection start sat inside the second match, the end after the last.
    assert.equal(e.text(sel.anchor, sel.head).startsWith('quux'), true);
  });

  test(`${name}: replacement takes the marks of the matched text, not of its left neighbour`, () => {
    const e = load(TpwEditor, 'xfoo plain foo');
    const first = findAll(e, 'foo').starts[0];
    e.toggleMark(first, first + 3, MARK_BOLD, true, 0, 0);
    const res = findAll(e, 'foo');
    replaceMatches(ctxFor(e), res, 'quux', { anchor: 0, head: 0 });
    const [a, b] = findAll(e, 'quux').starts;
    for (let k = 0; k < 4; k++) assert.equal(e.marksAt(a + k + 1) & MARK_BOLD, MARK_BOLD, 'bold match stays bold');
    for (let k = 0; k < 4; k++) assert.equal(e.marksAt(b + k + 1) & MARK_BOLD, 0, 'plain match stays plain');
    assert.equal(e.marksAt(a) & MARK_BOLD, 0, 'the "x" before it is untouched');
  });

  test(`${name}: replacement keeps valued marks such as colour`, () => {
    const e = load(TpwEditor, 'red foo here');
    const s = findAll(e, 'foo').starts[0];
    e.setMarkAttr(s, s + 3, 'color', '#cc0000', 0, 0);
    replaceMatches(ctxFor(e), findAll(e, 'foo'), 'bar', { anchor: 0, head: 0 });
    const at = findAll(e, 'bar').starts[0];
    assert.equal(e.markAttrsAt(at + 2).color, '#cc0000');
    assert.equal(e.markAttrsAt(at - 1).color, undefined, 'text before it is not coloured');
  });

  test(`${name}: replace with an empty string deletes the matches`, () => {
    const e = load(TpwEditor, 'a-b-c\n-d-');
    replaceMatches(ctxFor(e), findAll(e, '-'), '', { anchor: 0, head: 0 });
    assert.deepEqual(leafTexts(e), ['abc', 'd']);
  });

  test(`${name}: regex replacement expands $1, $&, $<name> and $$`, () => {
    const e = load(TpwEditor, 'ann@home bob@work');
    const t = '$2 at $1 [$&] $$';
    const res = findAll(e, '(?<u>\\w+)@(\\w+)', { regex: true }, { template: t });
    assert.deepEqual(res.repl, ['home at ann [ann@home] $', 'work at bob [bob@work] $']);
    replaceMatches(ctxFor(e), res, t, { anchor: 0, head: 0 });
    assert.deepEqual(leafTexts(e), ['home at ann [ann@home] $ work at bob [bob@work] $']);
    const named = findAll(e, '(?<w>\\w+) at', { regex: true }, { template: '<$<w>>' });
    assert.equal(named.repl[0], '<home>');
  });

  test(`${name}: in literal mode a $ in the replacement stays a $`, () => {
    const e = load(TpwEditor, 'price: X');
    const res = findAll(e, 'X', {}, { template: '$1 $&' });
    assert.equal(res.repl, null);
    replaceMatches(ctxFor(e), res, '$1 $&', { anchor: 0, head: 0 });
    assert.deepEqual(leafTexts(e), ['price: $1 $&']);
  });

  test(`${name}: replacementAt expands one match from its own captures`, () => {
    const e = load(TpwEditor, 'k1=v1 k2=v2');
    const compiled = compileQuery('(\\w+)=(\\w+)', { regex: true });
    const snap = new Snapshot(e);
    const res = drain(searchGen(snap, compiled));
    assert.equal(replacementAt(snap, compiled, res.starts[1], '$2=$1'), 'v2=k2');
    assert.equal(replacementAt(snap, compiled, res.starts[0], 'plain'), 'plain');
  });

  test(`${name}: replace all over hundreds of blocks keeps every block and one undo`, () => {
    const lines = [];
    for (let i = 0; i < 600; i++) lines.push(`line ${i} has the word needle twice: needle`);
    const e = load(TpwEditor, lines.join('\n'));
    const before = e.text(0, e.len());
    const res = findAll(e, 'needle');
    assert.equal(res.starts.length, 1200);
    replaceMatches(ctxFor(e), res, 'pin', { anchor: 0, head: 0 });
    const after = leafTexts(e);
    assert.equal(after.length, 600);
    assert.equal(after[599], 'line 599 has the word pin twice: pin');
    e.undo();
    assert.equal(e.text(0, e.len()), before);
  });
}

test('expandTemplate follows String.prototype.replace for the common forms', () => {
  const m = /(a)(b)?/.exec('xay');
  assert.equal(expandTemplate('[$1|$2|$&|$`|$\'|$$|$3|$0]', m), '[a||a|x|y|$|$3|$0]');
  assert.equal(expandTemplate('no dollars', m), 'no dollars');
});

test('an accent is found whether it is part of the letter or a character of its own', () => {
  const found = (q, text, opts) => [...text.matchAll(compileQuery(q, opts).re)].map((m) => m[0]);
  const text = 'Cafe\u0301 caf\u00e9 cafe';
  for (const q of ['caf\u00e9', 'cafe\u0301']) assert.deepEqual(found(q, text), ['Cafe\u0301', 'caf\u00e9']);
  assert.deepEqual(found('cafe', text), ['cafe'], 'half a letter is no match');
  assert.deepEqual(found('\ud55c', '\u1112\u1161\u11ab \ud55c'), ['\u1112\u1161\u11ab', '\ud55c']);
  assert.deepEqual(found('\u0958', '\u0958 \u0915\u093c'), ['\u0958', '\u0915\u093c']);
});

test('the capitals that a dotless i, a dotted I and a sharp s have', () => {
  const found = (q, text, opts) => [...text.matchAll(compileQuery(q, opts).re)].map((m) => m[0]);
  assert.deepEqual(found('istanbul', '\u0130stanbul ISTANBUL istanbul'), ['\u0130stanbul', 'ISTANBUL', 'istanbul']);
  assert.deepEqual(found('\u0130', 'i \u0130', { matchCase: true }), ['\u0130']);
  // Node 24 can switch the `i` flag off inside a pattern, as Chrome 125 can.
  assert.deepEqual(found('\u0131\u015f\u0131k', 'I\u015eIK \u0131\u015f\u0131k i\u015fik'), ['I\u015eIK', '\u0131\u015f\u0131k']);
  assert.deepEqual(found('ma\u00dfe', 'MASSE Ma\u00dfe Masse MA\u1e9eE'), ['MASSE', 'Ma\u00dfe', 'MA\u1e9eE']);
  assert.deepEqual(found('masse', 'Ma\u00dfe Masse'), ['Masse'], 'another word');
});

test('a space finds the ones that look like it', () => {
  const found = (q, text) => [...text.matchAll(compileQuery(q).re)].length;
  assert.equal(found('bon !', 'bon\u00a0! bon\u202f! bon ! bon!'), 3);
  assert.equal(found('a\u3000b', 'a b'), 1);
  assert.equal(found('a\u00a0b', 'a b a\u00a0b'), 1, 'one that is asked for by name');
});

test('whole words in scripts with marks, joiners and no spaces', () => {
  const found = (q, text) => [...text.matchAll(compileQuery(q, { wholeWord: true }).re)].length;
  assert.equal(found('\u0928\u092e\u0938\u094d\u0924', '\u0928\u092e\u0938\u094d\u0924\u0947'), 0, 'Hindi');
  assert.equal(found('\u0645\u06cc', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645 \u0645\u06cc'), 1, 'Persian');
  assert.equal(found('\u65e5\u672c', '\u79c1\u306f\u65e5\u672c\u4eba\u3067\u3059'), 1, 'Japanese');
  assert.equal(found('PDF', '\u3053\u306ePDF\u3092 PDFs'), 1);
  assert.equal(found('caf', 'caf\u00e9'), 0);
});
