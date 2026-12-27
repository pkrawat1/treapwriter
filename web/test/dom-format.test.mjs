import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  safeHref, safeColor, safeFont, safeSize, runStyles, linkExtent, uniformAttr, trailingUrl, indentOf, alignOf, safeLang,
} from '../src/dom/format.js';

test('safeHref keeps web, mail and phone links and drops every other scheme', () => {
  assert.equal(safeHref('https://example.com/a?b#c'), 'https://example.com/a?b#c');
  assert.equal(safeHref('  http://x.org  '), 'http://x.org');
  assert.equal(safeHref('mailto:a@b.co'), 'mailto:a@b.co');
  assert.equal(safeHref('tel:+15551234'), 'tel:+15551234');
  assert.equal(safeHref('#section'), '#section');
  assert.equal(safeHref('example.com'), 'https://example.com');
  assert.equal(safeHref('www.example.com/path?q=1'), 'https://www.example.com/path?q=1');
  assert.equal(safeHref('me@example.com'), 'mailto:me@example.com');
  for (const bad of [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', ' javascript:x', 'vbscript:x',
    'data:text/html,<b>', 'file:///etc/passwd', 'ftp://x', 'localhost:3000', 'not a url', '', null, 42,
    `https://x.com/${'a'.repeat(2100)}`, 'https://x.com/\u0000',
  ]) {
    assert.equal(safeHref(bad), null, `refused: ${String(bad).slice(0, 30)}`);
  }
});

test('safeColor allows hex, names and numeric rgb/hsl only', () => {
  for (const ok of ['#f00', '#ff0000', '#ff000080', 'red', 'rebeccapurple', 'rgb(1, 2, 3)', 'rgba(0,0,0,0.5)', 'hsl(120 50% 50% / 0.5)']) {
    assert.equal(safeColor(ok), ok);
  }
  for (const bad of ['expression(alert(1))', 'url(x)', 'var(--x)', 'red;background:url(x)', '#ff', 'rgb(a,b,c)', '', null]) {
    assert.equal(safeColor(bad), null, `refused: ${bad}`);
  }
});

test('font and size sanitising', () => {
  assert.equal(safeFont('Georgia, "Times New Roman", serif'), 'Georgia, "Times New Roman", serif');
  assert.equal(safeFont('x; color: red'), null);
  assert.equal(safeFont('a{b}'), null);
  assert.equal(safeSize('12pt'), '12pt');
  assert.equal(safeSize('10.5px'), '10.5px');
  assert.equal(safeSize('0pt'), null);
  assert.equal(safeSize('401px'), null);
  assert.equal(safeSize('12em'), null);
  assert.deepEqual(runStyles({ color: 'red', highlight: 'expression(x)', size: '14pt', link: 'https://x' }), [
    ['color', 'red'], ['fontSize', '14pt'],
  ]);
});

test('linkExtent widens over same-href spans and prefers the character before', () => {
  const L = { link: 'https://a.com' };
  const spans = [[2, 1, 0], [3, 1, 0, L], [2, 1, 1, L], [3, 1, 0]];
  const text = 'ab' + 'cdefg' + 'hij';
  assert.deepEqual(linkExtent(text, spans, 4), { from: 2, to: 7, href: 'https://a.com' });
  assert.deepEqual(linkExtent(text, spans, 7), { from: 2, to: 7, href: 'https://a.com' }, 'caret just after the link');
  assert.deepEqual(linkExtent(text, spans, 2), { from: 2, to: 7, href: 'https://a.com' }, 'caret just before the link');
  assert.equal(linkExtent(text, spans, 1), null);
  assert.equal(linkExtent(text, spans, 9), null);
  const two = [[2, 1, 0, { link: 'https://a' }], [2, 1, 0, { link: 'https://b' }]];
  assert.deepEqual(linkExtent('abcd', two, 3), { from: 2, to: 4, href: 'https://b' });
});

test('uniformAttr reports one value or null', () => {
  const spans = [[2, 1, 0, { color: 'red' }], [2, 1, 0, { color: 'red' }], [2, 1, 0]];
  assert.equal(uniformAttr('abcdef', spans, 0, 4, 'color'), 'red');
  assert.equal(uniformAttr('abcdef', spans, 1, 5, 'color'), null);
  assert.equal(uniformAttr('abcdef', spans, 3, 3, 'color'), 'red', 'caret reads the character before');
  assert.equal(uniformAttr('abcdef', spans, 0, 0, 'color'), null);
});

test('trailingUrl stops at the signs of Chinese, Japanese, Arabic and Hindi', () => {
  const url = (text) => trailingUrl(text)?.href;
  assert.equal(url('\u53c2\u89c1 https://example.com/a\u3002'), 'https://example.com/a');
  assert.equal(url('\u8bf7\u770bhttps://example.com\uff0c\u8c22\u8c22'), 'https://example.com');
  assert.equal(url('\uff08www.example.com\uff09'), 'https://www.example.com');
  assert.equal(url('https://example.com/a\u061f'), 'https://example.com/a');
  assert.equal(url('https://example.com/a\u0964'), 'https://example.com/a');
  assert.equal(url('https://ja.wikipedia.org/wiki/\u65e5\u672c'), 'https://ja.wikipedia.org/wiki/\u65e5\u672c');
  assert.equal(url('xhttps://example.com'), undefined);
});

test('trailingUrl finds the URL a space or Enter completes', () => {
  assert.deepEqual(trailingUrl('see https://example.com/x'), { start: 4, end: 25, href: 'https://example.com/x' });
  assert.deepEqual(trailingUrl('go to www.example.com.'), { start: 6, end: 21, href: 'https://www.example.com' });
  assert.deepEqual(trailingUrl('(https://a.org/b)'), { start: 1, end: 16, href: 'https://a.org/b' });
  assert.deepEqual(trailingUrl('https://en.wikipedia.org/wiki/Foo_(bar)'), {
    start: 0, end: 39, href: 'https://en.wikipedia.org/wiki/Foo_(bar)',
  });
  assert.deepEqual(trailingUrl('mailto:a@b.co'), { start: 0, end: 13, href: 'mailto:a@b.co' });
  assert.equal(trailingUrl('plain words'), null);
  assert.equal(trailingUrl('https://'), null);
  assert.equal(trailingUrl('xhttps://a.com'), null, 'only at a word start');
  assert.equal(trailingUrl('javascript:alert(1)'), null);
});

test('block attribute readers clamp and validate', () => {
  assert.equal(indentOf({ indent: '3' }), 3);
  assert.equal(indentOf({ indent: '12' }), 8);
  assert.equal(indentOf({ indent: 'x' }), 0);
  assert.equal(indentOf(undefined), 0);
  assert.equal(alignOf({ align: 'center' }), 'center');
  assert.equal(alignOf({ align: 'middle' }), null);
  assert.equal(safeLang('c++'), 'c++');
  assert.equal(safeLang('a b'), null);
});
