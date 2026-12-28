// Page breaks and horizontal lines in every format they are read and written
// in.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PAGE_BREAK, RULE, TABLE, breakIn, breakOf } from '../src/clipboard-ir.js';
import { parseClipboardHtml } from '../src/clipboard-parse.js';
import { irToClipboardHtml, irToHtml, irToText } from '../src/clipboard-html.js';
import { irToMarkdown } from '../src/export/markdown.js';
import { markdownToHtml } from '../src/export/md-import.js';
import { irToDocx } from '../src/export/docx.js';
import { docxToIR } from '../src/export/docx-import.js';
import { zipStore, unzipStore } from '../src/export/zip.js';
import { AtomRegistry } from '../src/dom/atoms.js';
import { isAtomText } from '../src/dom/find-core.js';
import { parseImageText, safeImageUrl } from '../src/clipboard-ir.js';
import { parseHtml } from './html-parse.mjs';

const SUG = 'abcdefgh:3:mc0000';
const SUG2 = 'abcdefgi:4:mc0001';
const para = (text, more = {}) => ({ kind: 0, inlines: text ? [{ text, marks: 0 }] : [], ...more });
const cellOf = (...blocks) => ({ blocks });
const SHORT = { [PAGE_BREAK]: '[page]', [RULE]: '[line]' };
const words = (b) => (b.table ? b.table.rows.map((row) => row.map((c) => c.blocks.map(words))) : b.inlines.map((x) => x.text).join(''));
const shown = (ir) => ir.map((b) => { const w = words(b); return SHORT[w] ?? w; });
const fromHtml = (html) => parseClipboardHtml(html, parseHtml);
const ALL = [para('one'), para(PAGE_BREAK), para('two'), para(RULE), para(RULE), para('three'), para(PAGE_BREAK), para(PAGE_BREAK), para('four')];
const LOOK = ['one', '[page]', 'two', '[line]', '[line]', 'three', '[page]', '[page]', 'four'];

describe('how a break is kept', () => {
  test('an editor from before it shows a picture that is missing, by its name', () => {
    for (const [text, alt] of [[PAGE_BREAK, 'Page break'], [RULE, 'Horizontal line']]) {
      const img = parseImageText(text);
      assert.equal(img.alt, alt);
      assert.equal(safeImageUrl(img.src), null, 'nothing is loaded for it');
    }
  });

  test('what such an editor may write of it is still the break', () => {
    assert.equal(breakIn('![Another name](tpw:page-break =200)'), 'page-break');
    assert.equal(breakIn('![](tpw:line)'), 'line');
    for (const text of ['![a](tpw:lines)', 'a ![a](tpw:line)', '![a](https://a.example/tpw:line)', '---', '']) assert.equal(breakIn(text), null, text);
    assert.equal(breakOf({ kind: 8, inlines: [{ text: RULE, marks: 0 }] }), null, 'code is text');
  });

  test('it is an atom of its own, before an image', () => {
    const atoms = new AtomRegistry();
    assert.deepEqual([PAGE_BREAK, RULE, '![a](https://a.example/b.png)'].map((text) => atoms.match({ kind: 0, text, attrs: {}, spans: [] }).type), ['page-break', 'line', 'image']);
  });
});

test('find and the word count pass over it', () => {
  assert.deepEqual([PAGE_BREAK, RULE].map(isAtomText), [true, true]);
});

describe('HTML', () => {
  test('goes round, with what is suggested about it', () => {
    assert.deepEqual(shown(fromHtml(irToClipboardHtml(ALL))), LOOK);
    const ir = [para('a'), para(PAGE_BREAK, { sug: { ins: SUG } }), para('b'), para(RULE, { sug: { del: SUG2 } }), para('c')];
    const html = irToClipboardHtml(ir);
    assert.match(html, /<ins [^>]*><div style="break-after:page;page-break-after:always">.*<\/div><\/ins>/);
    assert.match(html, /<del [^>]*><hr><\/del>/);
    assert.deepEqual(fromHtml(html).map((b) => b.sug ?? null), [null, { ins: SUG }, null, { del: SUG2 }, null]);
  });

  test('of Google Docs', () => {
    const doc = (html) => shown(fromHtml(`<meta charset='utf-8'><b style="font-weight:normal;" id="docs-internal-guid-1">${html}</b>`));
    assert.deepEqual(doc('<p dir="ltr"><span>one</span></p><p dir="ltr"><span><hr style="page-break-before:always;display:none;" /></span></p><p dir="ltr"><span>two</span></p>'), ['one', '[page]', 'two']);
    assert.deepEqual(doc('<p dir="ltr"><span>one</span></p><p dir="ltr"><hr /></p><p dir="ltr"><span>two</span></p>'), ['one', '[line]', 'two']);
  });

  test('of Word', () => {
    const doc = (html) => shown(fromHtml(`<html xmlns:o="urn:schemas-microsoft-com:office:office"><body>${html}</body></html>`));
    const br = "<span><br clear=all style='mso-special-character:line-break;page-break-before:always'></span>";
    assert.deepEqual(doc(`<p class=MsoNormal>one${br}two<o:p></o:p></p>`), ['one', '[page]', 'two']);
    assert.deepEqual(doc(`<p class=MsoNormal>one</p><p class=MsoNormal>${br}<o:p>&nbsp;</o:p></p><p class=MsoNormal>two</p>`), ['one', '[page]', 'two']);
    assert.deepEqual(doc("<p class=MsoNormal>one</p><h1 style='page-break-before:always'>two</h1>"), ['one', '[page]', 'two']);
    assert.deepEqual(doc("<p class=MsoNormal>one</p><h1 style='page-break-after:avoid'>two</h1>"), ['one', 'two']);
    const ruled = (html, more = '') => `<div style='mso-element:para-border-div;border:none;border-bottom:solid windowtext 1.0pt;${more}padding:0cm 0cm 1.0pt 0cm'><p class=MsoNormal style='border:none'>${html}</p></div>`;
    assert.deepEqual(doc(`${ruled('one')}<p class=MsoNormal>two</p>${ruled('<o:p>&nbsp;</o:p>')}<p class=MsoNormal>three</p>`), ['one', '[line]', 'two', '[line]', 'three']);
    assert.deepEqual(doc(ruled('boxed', 'border-top:solid windowtext 1.0pt;')), ['boxed']);
  });

  test('of others', () => {
    assert.deepEqual(shown(fromHtml('<p>one</p><div class="page-break" style="page-break-after:always;"><span style="display:none;">&nbsp;</span></div><p>two</p>')), ['one', '[page]', 'two'], 'CKEditor');
    assert.deepEqual(shown(fromHtml('<p>one</p><p style="break-before: page">two</p><section style="break-after: recto"><p>three</p></section><p>four</p>')), ['one', '[page]', 'two', 'three', '[page]', 'four']);
    assert.deepEqual(shown(fromHtml('<p style="page-break-before: always">one</p>')), ['one'], 'nothing before it to part from');
    assert.deepEqual(shown(fromHtml('<ul><li>one<hr>two</li></ul>')), ['one', '[line]', 'two']);
    assert.deepEqual(shown(fromHtml('<p></p><hr><p></p><p><br></p>')), ['[line]', ''], 'what a browser makes of <p><hr></p>');
  });

  test('no page ends in a table', () => {
    const table = (inner) => fromHtml(`<table><tr><td>${inner}</td><td>x</td></tr></table>`)[0];
    assert.deepEqual(words(table('<p>one</p><hr style="page-break-before:always"><p style="page-break-before:always">two</p>')), [[['one', 'two'], ['x']]]);
    assert.deepEqual(words(table('<p>one</p><hr><p>two</p>'))[0][0], ['one', RULE, 'two']);
  });

  test('plain text has the hyphens and an empty line', () => {
    assert.equal(irToText(ALL.slice(0, 4)), 'one\n\ntwo\n---');
  });
});

describe('Markdown', () => {
  const read = (md) => shown(fromHtml(markdownToHtml(md)));

  test('goes round', () => {
    const md = irToMarkdown(ALL);
    assert.equal(md.split('\n\n').slice(0, 5).join('|'), 'one|<div style="page-break-after: always;"></div>|two|---|---');
    assert.deepEqual(read(md), LOOK);
    assert.deepEqual(read(irToMarkdown([para('---'), para('<div style="page-break-after: always;"></div>'), para('\\newpage')])), ['---', '<div style="page-break-after: always;"></div>', '\\newpage'], 'typed text stays text');
  });

  test('the ways others write a new page', () => {
    for (const line of ['\\newpage', '\\pagebreak', '<!-- pagebreak -->', '<!-- page-break -->', '<div style="page-break-after: always"></div>', '<div class="page-break" style="page-break-after:always;"><span style="display:none;">&nbsp;</span></div>', '<p style="page-break-before: always;">&nbsp;</p>', '<div style="break-after:page"></div>']) {
      assert.deepEqual(read(`one\n\n${line}\n\ntwo`), ['one', '[page]', 'two'], line);
      assert.deepEqual(read(`- one\n\n${line}\n\ntwo`), ['one', '[page]', 'two'], `${line} below a list`);
    }
    for (const line of ['***', '___', '- - -']) assert.deepEqual(read(`one\n\n${line}\n\ntwo`), ['one', '[line]', 'two'], line);
  });

  test('in a cell the line is HTML', () => {
    const table = { kind: TABLE, inlines: [], table: { rows: [[cellOf(para('h')), cellOf()], [cellOf(para('a'), para(RULE), para('b')), cellOf(para('<hr>'))]] } };
    const md = irToMarkdown([table]);
    assert.match(md, /\| a<br><hr><br>b \| \\<hr> \|/);
    assert.deepEqual(words(fromHtml(markdownToHtml(md))[0])[1], [['a', RULE, 'b'], ['<hr>']]);
  });
});

describe('Word files', () => {
  const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:v="v" xmlns:o="o"';
  const read = async (body, styles = '') => {
    const { ir, skipped } = await docxToIR(zipStore([
      { name: 'word/document.xml', data: `<w:document ${NS}><w:body>${body}</w:body></w:document>` },
      { name: 'word/_rels/document.xml.rels', data: '<Relationships><Relationship Id="s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' },
      { name: 'word/styles.xml', data: `<w:styles ${NS}>${styles}</w:styles>` },
    ]));
    assert.equal(skipped.size, 0, [...skipped].join());
    return ir;
  };
  const r = (text) => `<w:r><w:t>${text}</w:t></w:r>`;
  const p = (content, pPr = '') => `<w:p><w:pPr>${pPr}</w:pPr>${content}</w:p>`;
  const PAGE = '<w:r><w:br w:type="page"/></w:r>';
  const border = (side = 'bottom', sz = 6) => `<w:${side} w:val="single" w:sz="${sz}" w:space="1" w:color="auto"/>`;
  const ruled = (sides = border()) => `<w:pBdr>${sides}</w:pBdr>`;

  const xmlOf = async (ir) => {
    const bytes = irToDocx(ir);
    return { bytes, xml: new TextDecoder().decode((await unzipStore(bytes)).get('word/document.xml')) };
  };

  test('go round', async () => {
    const { bytes, xml } = await xmlOf(ALL);
    assert.equal(xml.match(/<w:br w:type="page"\/>/g).length, 3);
    assert.equal(xml.match(/<w:pBdr>/g).length, 2);
    const [a, b] = xml.match(/<w:bottom [^>]*>/g);
    assert.notEqual(a, b, 'Word would draw one line for the two');
    assert.doesNotMatch(xml, /tpw:/);
    assert.deepEqual(shown((await docxToIR(bytes)).ir), LOOK);
  });

  test('go round with what is suggested about them', async () => {
    for (const text of [PAGE_BREAK, RULE]) {
      for (const op of ['ins', 'del']) {
        const { bytes, xml } = await xmlOf([para('a'), para(text, { sug: { [op]: SUG } }), para('b')]);
        assert.match(xml, new RegExp(`<w:${op} `));
        const { ir } = await docxToIR(bytes);
        assert.deepEqual(shown(ir), ['a', SHORT[text], 'b']);
        assert.deepEqual(ir.map((b) => Object.keys(b.sug ?? {})), [[], [op], []], `${text} ${op}`);
      }
    }
  });

  test('a page break of Word\'s, in a paragraph or asked for by one', async () => {
    assert.deepEqual(shown(await read(p(r('one') + PAGE + r('two')) + p(PAGE) + p(r('three')))), ['one', '[page]', 'two', '[page]', 'three']);
    const before = '<w:pageBreakBefore/>';
    assert.deepEqual(shown(await read(p(r('one'), before) + p(r('two'), before) + p(r('three'), '<w:pageBreakBefore w:val="0"/>') + p(PAGE) + p(r('four'), before))), ['one', '[page]', 'two', 'three', '[page]', 'four']);
    const styles = `<w:style w:type="paragraph" w:styleId="H"><w:name w:val="heading 1"/><w:pPr>${before}</w:pPr></w:style>`;
    assert.deepEqual(shown(await read(p(r('one')) + p(r('two'), '<w:pStyle w:val="H"/>'), styles)), ['one', '[page]', 'two']);
    const ins = 'w:id="1" w:author="Ada" w:date="2026-01-01T00:00:00Z"';
    const [, brk] = await read(p(r('one')) + p(`<w:ins ${ins}>${PAGE}</w:ins>`, `<w:rPr><w:ins ${ins}/></w:rPr>`) + p(r('two')));
    assert.equal(words(brk), PAGE_BREAK);
    assert.ok(brk.sug.ins);
  });

  test('no page ends in a table', async () => {
    const [table] = await read(`<w:tbl><w:tr><w:tc>${p(r('a') + PAGE + r('b'))}${p(r('c'), '<w:pageBreakBefore/>')}</w:tc></w:tr></w:tbl>`);
    assert.deepEqual(words(table), [[['a\u2028b', 'c']]]);
  });

  test('a border below a paragraph is a line, as Word makes one of three hyphens', async () => {
    assert.deepEqual(shown(await read(p('', ruled()) + p(r('one'), ruled()) + p(r('two'), ruled()) + p(r('three')))), ['[line]', 'one', 'two', '[line]', 'three'], 'one for all in a row');
    assert.deepEqual(shown(await read(p(r('one'), ruled()) + p(r('two'), ruled(border('bottom', 12))))), ['one', '[line]', 'two', '[line]']);
    assert.deepEqual(shown(await read(p(r('boxed'), ruled(border('top') + border())) + p('', ruled(border('top'))))), ['boxed', '']);
    const styles = `<w:style w:type="paragraph" w:styleId="T"><w:name w:val="Title"/><w:pPr>${ruled()}</w:pPr></w:style>`;
    assert.deepEqual(shown(await read(p(r('Title'), '<w:pStyle w:val="T"/>') + p(r('text')), styles)), ['Title', 'text'], 'the look of a style is not a line someone drew');
    const rect = '<w:r><w:pict><v:rect style="width:0;height:1.5pt" o:hralign="center" o:hrstd="t" o:hr="t"/></w:pict></w:r>';
    assert.deepEqual(shown(await read(p(r('one')) + p(rect) + p(r('two')))), ['one', '[line]', 'two'], 'the picture Google Docs writes');
  });
});

test('saved HTML has no trace of how it is kept', () => {
  assert.doesNotMatch(irToHtml(ALL), /tpw:/);
  assert.doesNotMatch(irToMarkdown(ALL), /tpw:/);
});
