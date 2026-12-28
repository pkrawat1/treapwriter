import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { PHRASES, setPhrases, t, formatNumber } from '../src/dom/phrases.js';
import { FindBar } from '../src/dom/find.js';
import { formatCounts } from '../src/dom/wordcount.js';
import { tableActions } from '../src/dom/table-actions.js';

afterEach(() => {
  setPhrases({});
  delete globalThis.document;
});

const source = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');

function findLabel(matches, index = 0, truncated = false) {
  const button = () => ({ disabled: false });
  const bar = {
    countEl: { classList: { toggle() {} }, dataset: {}, textContent: '', title: '' },
    input: { value: 'q' }, res: { starts: new Array(matches).fill(0), truncated }, index, _notice: '',
    prevBtn: button(), nextBtn: button(), replaceBtn: button(), replaceAllBtn: button(),
  };
  FindBar.prototype._updateLabel.call(bar);
  return bar.countEl.textContent;
}

test('an override changes the find bar text', () => {
  assert.equal(findLabel(12, 2), '3 of 12');
  setPhrases({ 'find.count': '{0} von {1}' });
  assert.equal(findLabel(12, 2), '3 von 12');
  assert.equal(findLabel(0), 'No results');
  setPhrases({ 'find.none': 'Nichts' });
  assert.equal(findLabel(0), 'Nichts');
  assert.equal(findLabel(12, 2), '3 of 12', 'a second call replaces the first');
});

test('numbers follow the page language', () => {
  globalThis.document = { documentElement: { lang: 'de' } };
  assert.equal(findLabel(1234), '1 of 1.234');
  assert.equal(formatCounts({ words: 1234, chars: 5 }, null), '1.234 words \u00b7 5 characters');
  globalThis.document = { documentElement: { lang: 'en-IN' } };
  assert.equal(formatNumber(1234567), '12,34,567');
  globalThis.document = { documentElement: { lang: 'not a tag!' } };
  assert.match(formatNumber(1234), /^1.?234$/);
});

test('a phrase may be a function, and text arguments are left alone', () => {
  setPhrases({ 'wordcount.words': (n) => `${n} s\u0142\u00f3w`, 'comments.by': '{0}: {0} {1}' });
  assert.equal(formatCounts({ words: 5, chars: 1 }, null), '5 s\u0142\u00f3w \u00b7 1 character');
  assert.equal(t('comments.by', '{0} $& \u{1F600}'), '{0} $& \u{1F600}: {0} $& \u{1F600} {1}');
  assert.equal(t('no.such.key'), 'no.such.key');
});

test('table actions read the phrases when asked', () => {
  setPhrases({ 'table.merge': 'Zellen verbinden' });
  assert.equal(tableActions.labels().find((a) => a.id === 'merge').label, 'Zellen verbinden');
});

// Every string in quotes or backticks, comments left out.
function literals(code) {
  const out = [];
  const token = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|\/(?![/*])(?:\\.|\[(?:\\.|[^\]\n])*\]|[^/\\\n[])+\/[a-z]*(?=[,.;)\s])|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g;
  for (const [m] of code.matchAll(token)) if (/^['"`]/.test(m)) out.push(m.slice(1, -1));
  return out;
}

// What a person would read: a capitalised word, or several plain words.
const looksLikeText = (s) => /^[A-Z][a-z]+(?:[ .:!?(].*)?$/s.test(s) || /(?:^|[ }])[a-z]{2,} (?:[a-z]{2,}\b(?!-)|\$\{)/.test(s);
const NOT_UI = new Set([
  'Enter', 'Escape', 'Home', 'End', 'Tab', 'Backspace', 'Delete',
  'Arial', 'Georgia', 'Times New Roman', 'Courier New', 'Verdana', 'Trebuchet MS',
  'noopener noreferrer', 'Aa',
  'the server lost the history of this document', 'the server lost the latest changes to this document',
]);
const FILES = [
  'dom/toolbar.js', 'dom/link-ui.js', 'dom/find.js', 'dom/comments.js', 'dom/wordcount.js', 'dom/table-ui.js', 'dom/table-menu.js',
  'dom/table-actions.js', 'dom/table-resize.js', 'dom/remote-cursors.js', 'export/index.js', 'export/print.js', 'index.js',
  'dom/suggest-ui.js', 'dom/ws-recovery.js',
];

test('the scan finds the kinds of literal it is meant to', () => {
  const found = literals("a('Find and replace'); // 'Not this'\nb(`Replaced ${n}`, `${x} characters excluding spaces`, 'tpw-find-row', 'aria-label');").filter(looksLikeText);
  assert.deepEqual(found, ['Find and replace', 'Replaced ${n}', '${x} characters excluding spaces']);
});

test('no English is left in the UI files', () => {
  const left = [];
  for (const file of FILES) {
    // Stylesheets and messages for developers are not UI text.
    const code = source(file).replace(/const STYLE = `[^`]*`/, '').replace(/new \w*Error\([^\n]*/g, '');
    for (const s of literals(code)) if (looksLikeText(s) && !NOT_UI.has(s) && !s.startsWith('<')) left.push(`${file}: ${s}`);
  }
  assert.deepEqual(left, []);
});

test('every phrase the UI names exists, and every phrase is named', () => {
  const files = [...readdirSync(new URL('../src/dom', import.meta.url)).map((f) => `dom/${f}`), 'export/index.js', 'export/print.js', 'index.js', 'clipboard-html.js'];
  const code = files.filter((f) => f.endsWith('.js') && f !== 'dom/phrases.js').map(source).join('\n');
  const groups = [...new Set(Object.keys(PHRASES).map((k) => k.split('.')[0]))].join('|');
  const used = new Set([...code.matchAll(new RegExp(`'((?:${groups})\\.[A-Za-z]+)'`, 'g'))].map((m) => m[1]));
  assert.deepEqual([...used].filter((k) => !(k in PHRASES)), []);
  assert.deepEqual(Object.keys(PHRASES).filter((k) => !used.has(k)), []);
});
