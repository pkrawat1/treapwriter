// Places that links lead to and tables of contents, in every format they are
// read and written in.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { anchorKey, anchorsOf, eachBlock, freshAnchors, githubSlug, placeIn } from '../src/anchors.js';
import { breakOf, contentsText } from '../src/clipboard-ir.js';
import { parseClipboardHtml } from '../src/clipboard-parse.js';
import { irToClipboardHtml, irToHtml, irToText } from '../src/clipboard-html.js';
import { irToMarkdown } from '../src/export/markdown.js';
import { markdownToHtml } from '../src/export/md-import.js';
import { parseHtml } from './html-parse.mjs';

const read = (html) => parseClipboardHtml(html, parseHtml);
const P = (text, link, attrs) => ({ kind: 0, inlines: text ? [{ text, marks: 0, ...(link ? { attrs: { link } } : null) }] : [], ...(attrs ? { attrs } : null) });
const H = (level, text, name) => ({ ...P(text), kind: level, ...(name ? { attrs: { [anchorKey(name)]: '' } } : null) });
const TOC = P(contentsText());
const textOf = (b) => b.inlines.map((r) => r.text).join('');
const linkOf = (b) => b.inlines.map((r) => r.attrs?.link).find(Boolean) ?? null;

// The words of the block that the first link of the block starting with `text`
// leads to.
function leadsTo(blocks, text) {
  const all = [...eachBlock(blocks)];
  const place = placeIn(linkOf(all.find((b) => textOf(b).startsWith(text))));
  const to = place && all.find((b) => anchorsOf(b.attrs).includes(place));
  return to ? textOf(to) || (to.image ? '[image]' : '') : null;
}

const STORY = [P('see', '#habc'), TOC, H(1, 'One', 'habc'), H(3, 'Deep <i>'), H(2, 'Two'), P('end')];

describe('places in HTML', () => {
  test('ours has ids that no page has, and is read back as it was', () => {
    const html = irToHtml(STORY);
    assert.match(html, /<a href="#wg-habc">see<\/a>/);
    assert.match(html, /<h1 id="wg-habc"/);
    assert.match(html, /<h3 id="wg--1">Deep &lt;i&gt;<\/h3><h2 id="wg--2">/);
    assert.match(html, /<nav data-wg-toc="6" aria-label="Table of contents"><ul><li><a href="#wg-habc">One<\/a><ul><li><a href="#wg--1">Deep &lt;i&gt;<\/a><\/li><li><a href="#wg--2">Two<\/a><\/li><\/ul><\/li><\/ul><\/nav>/);
    for (const again of [read(html), read(irToClipboardHtml(STORY))]) {
      assert.deepEqual(again.map((b) => [b.kind, textOf(b)]), STORY.map((b) => [b.kind, textOf(b)]));
      assert.equal(leadsTo(again, 'see'), 'One');
      assert.equal(linkOf(again[0]), '#habc');
      assert.deepEqual(anchorsOf(again[3].attrs), [], 'an id for the list alone is no name');
    }
  });

  test('a document without any of this is written as before', () => {
    assert.equal(irToHtml([H(1, 'One'), P('a')]), '<h1>One</h1><p>a</p>');
  });

  test('a copy of a part says what the whole lists', () => {
    const toc = { ...TOC, contents: [{ level: 1, text: 'One' }, { level: 2, text: 'Two' }] };
    assert.match(irToClipboardHtml([toc]), /<nav[^>]*><ul><li>One<ul><li>Two<\/li><\/ul><\/li><\/ul><\/nav>/);
    assert.equal(irToText([toc]), '- One\n  - Two');
    assert.deepEqual(read(irToClipboardHtml([toc])), [TOC]);
  });

  test('a page keeps the links to its own places', () => {
    const page = (html) => read(`<p><a href="#x">go</a> on</p>${html}<p>end</p>`);
    for (const [html, to] of [
      ['<h2 id="x">There</h2>', 'There'],
      ['<a name="x"></a><h2>There</h2>', 'There'],
      ['<h2><a id="x"></a>There</h2>', 'There'],
      ['<h2>There <span id="x">it</span> is</h2>', 'There it is'],
      ['<section id="x"><h2>There</h2><p>b</p></section>', 'There'],
      ['<ul id="x"><li>There</li><li>b</li></ul>', 'There'],
      ['<ul><li>a<ul><li id="x">There</li></ul></li></ul>', 'There'],
      ['<ul><li>a<div id="x">There</div></li></ul>', 'aThere'],
      ['<table id="x"><tr><td>There</td><td>b</td></tr></table>', 'There'],
      ['<table><tr><td>a</td><td id="x">There</td></tr></table>', 'There'],
      ['<table><tr><td>a</td><td><p>b</p><h3 id="x">There</h3></td></tr></table>', 'There'],
      ['<pre id="x">There\nb</pre>', 'There'],
      ['<blockquote id="x"><p>There</p></blockquote>', 'There'],
      ['<div id="x"></div><p>There</p>', 'There'],
      ['<p><a id="x"></a><img src="https://a.b/c.png"></p>', '[image]'],
    ]) assert.equal(leadsTo(page(html), 'go')?.replace(/\u2028|\n/g, ''), to, html);
    assert.equal(leadsTo(page(''), 'go'), null);
    assert.equal(linkOf(page('')[0]), null, 'a link to nowhere is only words');
    assert.equal(leadsTo(read('<p><a href="#%C3%BC">go</a></p><h1 id="\u00fc">There</h1>'), 'go'), 'There');
    assert.equal(leadsTo(read('<p><a href="#x">go</a></p><p>last</p><a id="x"></a>'), 'go'), 'last');
  });

  test('an id nobody links to leaves nothing, and a bad one is a name like any other', () => {
    assert.deepEqual(read('<h1 id="x">There</h1>'), [H(1, 'There')]);
    const [link, there] = read('<p><a href="#&quot;onload=1">go</a></p><h1 id="&quot;onload=1">There</h1>');
    assert.match(linkOf(link), /^#h[a-z0-9]{12}$/);
    assert.equal(Object.values(there.attrs)[0], '');
  });
});

describe('places in Markdown', () => {
  const readMd = (md) => read(markdownToHtml(md));

  test('headings have the address GitHub gives them', () => {
    const doc = [
      P('see', '#h2'), P('gone', '#hx'), P('row', '#p1'), TOC, H(1, 'A & [b]!', 'h1'), H(2, 'Two *times*'), H(2, 'Two *times*', 'h2'),
      { ...P('words'), attrs: { [anchorKey('p1')]: '' } },
      { ...P('item'), kind: 9, attrs: { [anchorKey('nolink')]: '' } },
    ];
    const md = irToMarkdown(doc);
    assert.equal(md, `[see](#two-times-1)

gone

[row](#wg-p1)

- [A & \\[b\\]!](#a--b)
  - [Two \\*times\\*](#two-times)
  - [Two \\*times\\*](#two-times-1)

# A & \\[b\\]!

## Two \\*times\\*

## Two \\*times\\*

<a id="wg-p1"></a>words

- item
`);
    const again = readMd(md);
    assert.equal(leadsTo(again, 'row'), 'words');
    const to = placeIn(linkOf(again[0]));
    assert.equal(again.filter((b) => b.kind === 2).findIndex((b) => anchorsOf(b.attrs).includes(to)), 1, 'the second of two alike');
    assert.equal(leadsTo(again, 'A &'), 'A & [b]!');
  });

  test('a file from GitHub', () => {
    const again = readMd('[to](#über-code--more) [no](#nowhere)\n\nÜber `code` & more\n===\n\n> ## Über <b>');
    assert.equal(leadsTo(again, 'to'), 'Über code & more');
    assert.equal(again[0].inlines.length, 2);
  });
});

test('names of blocks that are there already are made new, or dropped', () => {
  const taken = new Set(['habc']);
  const [alone] = freshAnchors([H(1, 'One', 'habc')], taken);
  assert.deepEqual(anchorsOf(alone.attrs), []);
  const both = freshAnchors([P('see', '#habc'), H(1, 'One', 'habc')], taken);
  assert.equal(leadsTo(both, 'see'), 'One');
  assert.notEqual(linkOf(both[0]), '#habc');
});

test('addresses of headings on GitHub', () => {
  const seen = new Map();
  const slug = (text) => githubSlug(text, seen);
  assert.deepEqual(['Hello, World!', 'Hello world', 'Hello world 1', 'a  b', 'Über_uns & Co.', 'hello-world'].map(slug),
    ['hello-world', 'hello-world-1', 'hello-world-1-1', 'a--b', 'über_uns--co', 'hello-world-2']);
});
