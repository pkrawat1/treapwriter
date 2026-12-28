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
import { irToDocx } from '../src/export/docx.js';
import { docxToIR } from '../src/export/docx-import.js';
import { unzipStore, zipStore } from '../src/export/zip.js';
import { checkDocx } from './check-docx.mjs';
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
    assert.match(html, /<a href="#tpw-habc">see<\/a>/);
    assert.match(html, /<h1 id="tpw-habc"/);
    assert.match(html, /<h3 id="tpw--1">Deep &lt;i&gt;<\/h3><h2 id="tpw--2">/);
    assert.match(html, /<nav data-tpw-toc="6" aria-label="Table of contents"><ul><li><a href="#tpw-habc">One<\/a><ul><li><a href="#tpw--1">Deep &lt;i&gt;<\/a><\/li><li><a href="#tpw--2">Two<\/a><\/li><\/ul><\/li><\/ul><\/nav>/);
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

[row](#tpw-p1)

- [A & \\[b\\]!](#a--b)
  - [Two \\*times\\*](#two-times)
  - [Two \\*times\\*](#two-times-1)

# A & \\[b\\]!

## Two \\*times\\*

## Two \\*times\\*

<a id="tpw-p1"></a>words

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

describe('places in Word files', () => {
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const docx = (body, styles = '') => zipStore([
    { name: 'word/document.xml', data: `<w:document xmlns:w="${W}"><w:body>${body}</w:body></w:document>` },
    { name: 'word/_rels/document.xml.rels', data: '<Relationships><Relationship Id="s" Type="x/styles" Target="styles.xml"/></Relationships>' },
    { name: 'word/styles.xml', data: `<w:styles xmlns:w="${W}">${[1, 2].map((n) => `<w:style w:type="paragraph" w:styleId="H${n}"><w:name w:val="heading ${n}"/></w:style>`).join('')}${styles}</w:styles>` },
  ]);
  const readDocx = async (...args) => (await docxToIR(docx(...args))).ir;
  const r = (text) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
  const p = (content, style) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${content}</w:p>`;
  const mark = (name, id = 1) => `<w:bookmarkStart w:id="${id}" w:name="${name}"/><w:bookmarkEnd w:id="${id}"/>`;
  const go = (name) => `<w:hyperlink w:anchor="${name}">${r('go')}</w:hyperlink>`;
  const char = (type) => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`;
  const code = (text) => `<w:r><w:instrText xml:space="preserve">${text}</w:instrText></w:r>`;
  const field = (text, shown) => char('begin') + code(text) + char('separate') + shown + char('end');
  const xmlOf = (blocks, opts) => new TextDecoder().decode(unzipStore(irToDocx(blocks, opts)).get('word/document.xml'));

  test('a file of ours says it as Word does and is read back as it was', async () => {
    const bytes = irToDocx(STORY);
    checkDocx(bytes);
    const xml = xmlOf(STORY);
    assert.match(xml, /<w:hyperlink w:anchor="_habc" w:history="1">/);
    assert.match(xml, /<w:sdt><w:sdtPr><w:docPartObj><w:docPartGallery w:val="Table of Contents"\/>/);
    assert.match(xml, /<w:pStyle w:val="TOC1"\/>.*? TOC \\o "1-6" \\h \\z \\u .*?<w:hyperlink w:anchor="_Toc100000001" w:history="1">.*?One/);
    assert.match(xml, /<w:pStyle w:val="Heading1"\/><\/w:pPr><w:bookmarkStart w:id="\d+" w:name="_habc"\/><w:bookmarkStart w:id="\d+" w:name="_Toc100000001"\/>/);
    const { ir, skipped } = await docxToIR(bytes);
    assert.deepEqual(ir.map((b) => [b.kind, textOf(b)]), STORY.map((b) => [b.kind, textOf(b)]));
    assert.equal(leadsTo(ir, 'see'), 'One');
    assert.equal(skipped.size, 0);
    assert.deepEqual(ir.map((b) => anchorsOf(b.attrs).length), [0, 0, 1, 0, 0, 0], 'the names for the list alone are gone');
  });

  test('one with nothing to list, one at the end, in a cell, with fewer levels and one suggested', async () => {
    const toc3 = P(contentsText(3));
    const table = { kind: 11, inlines: [], table: { rows: [[{ blocks: [TOC] }, { blocks: [P('b')] }]] } };
    for (const blocks of [[TOC], [H(1, 'One'), H(4, 'Four'), toc3], [table, H(1, 'One')], [H(1, 'One'), { ...TOC, sug: { ins: 'abcdefgh:3:mc0000' } }, P('x')], [H(1, 'One'), { ...TOC, sug: { del: 'abcdefgh:3:mc0000' } }, P('x')]]) {
      const bytes = irToDocx(blocks);
      checkDocx(bytes);
      const { ir } = await docxToIR(bytes);
      const flat = (all) => [...eachBlock(all)].map((b) => [b.kind, textOf(b), Object.keys(b.sug ?? {}).join()]);
      assert.deepEqual(flat(ir), flat(blocks), JSON.stringify(flat(blocks)));
    }
    assert.doesNotMatch(xmlOf([H(1, 'One'), H(4, 'Four'), toc3]), /TOC4|<w:sdt>/);
  });

  test('names that Word would not take, or that are there twice', () => {
    const at = (name, was) => ({ ...P(name), attrs: { [anchorKey(name)]: was } });
    const doc = [P('a', '#a'), P('b', '#b'), P('c', '#c-1'), P('d', '#gone'), at('a', 'My_Place'), at('b', 'my_place'), at('c-1', 'x"/><w:p>')];
    const xml = xmlOf(doc);
    checkDocx(irToDocx(doc));
    assert.deepEqual([...xml.matchAll(/w:name="([^"]*)"/g)].map((m) => m[1]), ['My_Place', '_b', '_c_1']);
    assert.equal([...xml.matchAll(/w:hyperlink /g)].length, 3, 'a link to nothing is only words');
  });

  test('the links of a Word file lead to their place', async () => {
    for (const [name, body, to] of [
      ['on the paragraph', p(mark('Here') + r('There')), 'There'],
      ['between paragraphs', mark('Here') + p(r('There')), 'There'],
      ['behind a page break', p(`<w:r><w:br w:type="page"/></w:r>${mark('Here')}${r('There')}`), 'There'],
      ['in a cell', `<w:tbl><w:tr><w:tc>${p(r('a'))}</w:tc><w:tc>${p(mark('Here') + r('There'))}</w:tc></w:tr></w:tbl>`, 'There'],
      ['behind the last paragraph', p(r('There')) + mark('Here'), 'There'],
    ]) {
      assert.equal(leadsTo(await readDocx(p(go('Here')) + body), 'go'), to, name);
      assert.equal(leadsTo(await readDocx(p(field(' HYPERLINK \\l "Here" ', r('go'))) + body), 'go'), to, name);
      assert.equal(leadsTo(await readDocx(p(field(' REF Here \\h ', r('go'))) + body), 'go'), to, name);
    }
    const ir = await readDocx(p(go('Nowhere')) + p(mark('_GoBack') + r('x')));
    assert.equal(linkOf(ir[0]), null);
    assert.deepEqual(ir[1], P('x'));
  });

  test('a table of contents of Word and of Google Docs', async () => {
    const entry = (n, text, before = '', after = '') => p(`${before}<w:hyperlink w:anchor="_Toc${n}">${r(text)}<w:r><w:tab/></w:r>${field(` PAGEREF _Toc${n} \\h `, r('7'))}</w:hyperlink>${after}`);
    const toc = (text) => entry(1, 'One', char('begin') + code(text) + char('separate')) + entry(2, 'Two') + p(char('end'));
    const rest = p(mark('_Toc1') + r('One'), 'H1') + p(mark('_Toc2', 2) + r('Two'), 'H2');
    const heading = '<w:style w:type="paragraph" w:styleId="TT"><w:name w:val="TOC Heading"/><w:basedOn w:val="H1"/></w:style>';
    const word = `<w:sdt><w:sdtContent>${p(r('Contents'), 'TT')}${toc(' TOC \\o "1-3" \\h \\z \\u ')}</w:sdtContent></w:sdt>`;
    const { ir, skipped } = await docxToIR(docx(word + rest, heading));
    assert.deepEqual(ir, [P('Contents'), P(contentsText(3)), H(1, 'One'), H(2, 'Two')]);
    assert.equal(skipped.size, 0);
    assert.deepEqual(await readDocx(toc(' TOC \\h \\u \\z \\t "Heading 1,1,Heading 2,2,Heading 3,3"') + rest), [P(contentsText(3)), H(1, 'One'), H(2, 'Two')]);
    // A list of tables is not one of headings.
    const other = await readDocx(toc(' TOC \\h \\z \\c "Table" ') + rest);
    assert.equal(leadsTo(other, 'One'), 'One');
    assert.equal(breakOf(other[0]), null);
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

test('one heading that a page links to by a hundred ids gets a few names', () => {
  const ids = Array.from({ length: 100 }, (_, i) => `to-${i}`);
  const blocks = read(`${ids.map((id) => `<p>see ${id} <a href="#${id}">here</a></p>`).join('')}<h1>${ids.map((id) => `<a id="${id}"></a>`).join('')}Title</h1>`);
  assert.ok(anchorsOf(blocks.at(-1).attrs).length <= 16);
  for (const id of ids) assert.equal(leadsTo(blocks, `see ${id} `), 'Title');
});

test('addresses of headings on GitHub', () => {
  const seen = new Map();
  const slug = (text) => githubSlug(text, seen);
  assert.deepEqual(['Hello, World!', 'Hello world', 'Hello world 1', 'a  b', 'Über_uns & Co.', 'hello-world'].map(slug),
    ['hello-world', 'hello-world-1', 'hello-world-1-1', 'a--b', 'über_uns--co', 'hello-world-2']);
});
