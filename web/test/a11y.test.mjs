import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mirrorMarkup } from '../src/canvas/a11y.js';
import { PARAGRAPH, H1, H2, QUOTE, CODE, BULLET, ORDERED, TABLE, ROW, CELL } from '../src/canvas/layout.js';

const e = (text, kind = PARAGRAPH, depth = 1) => ({ kind, depth, text, spans: [] });

test('paragraphs render as <p>', () => {
  assert.equal(mirrorMarkup([e('hello')]), '<p>hello</p>');
});

test('headings map to their levels', () => {
  assert.equal(mirrorMarkup([e('title', H1), e('sub', H2)]), '<h1>title</h1><h2>sub</h2>');
});

test('quote and code use blockquote/pre', () => {
  assert.equal(mirrorMarkup([e('q', QUOTE), e('c', CODE)]), '<blockquote>q</blockquote><pre>c</pre>');
});

test('consecutive bullets group into one <ul>; ordered into <ol>', () => {
  assert.equal(mirrorMarkup([e('a', BULLET), e('b', BULLET)]), '<ul><li>a</li><li>b</li></ul>');
  assert.equal(mirrorMarkup([e('a', ORDERED), e('b', ORDERED)]), '<ol><li>a</li><li>b</li></ol>');
});

test('a paragraph closes an open list group', () => {
  assert.equal(mirrorMarkup([e('a', BULLET), e('p'), e('b', BULLET)]), '<ul><li>a</li></ul><p>p</p><ul><li>b</li></ul>');
});

test('table entries: wrappers announce structure, cells carry text, duplicates skipped', () => {
  const entries = [
    e('', TABLE, 1),
    e('', ROW, 2),
    e('x', CELL, 3),
    e('x', PARAGRAPH, 4), // cell-duplicate — must not appear
    e('y', CELL, 3),
    e('y', PARAGRAPH, 4),
  ];
  assert.equal(
    mirrorMarkup(entries),
    '<p aria-label="table">table</p><p aria-label="table row">row</p><p aria-label="table cell">x</p><p aria-label="table cell">y</p>',
  );
});

test('text is HTML-escaped', () => {
  assert.equal(mirrorMarkup([e('<b>&"x"</b>')]), '<p>&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;</p>');
});

test('empty window renders empty string', () => {
  assert.equal(mirrorMarkup([]), '');
});
