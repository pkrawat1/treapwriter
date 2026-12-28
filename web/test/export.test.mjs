// Export and import: ZIP and CRC, Markdown, HTML and .docx writers on
// hand-built IR, the Markdown reader, and file import into both backends.
import { MARK_KEY, NOTE_KEY, REF, splitNotes } from '../src/notes.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { parseHtml } from './html-parse.mjs';
import { backends } from './dom-backends.mjs';
import { crc32, zipStore, unzipStore } from '../src/export/zip.js';
import { irToMarkdown } from '../src/export/markdown.js';
import { irToHtmlDocument } from '../src/export/html.js';
import { irToDocx, imageInfo, cssColorToHex } from '../src/export/docx.js';
import { latexToOmml } from '../src/export/docx-math.js';
import { parseMath } from '../src/plugins/math-render.js';
import { markdownToHtml } from '../src/export/md-import.js';
import { documentIR, importTextToIR, importFileToIR, importIR } from '../src/export/doc-io.js';
import { docxToIR, DocxError } from '../src/export/docx-import.js';
import { ZipReader } from '../src/export/unzip.js';
import { parseXml } from '../src/export/docx-xml.js';
import { seed } from '../src/dom/demo-seed.js';
import { seedFormatting } from '../src/dom/format-seed.js';
import { parseClipboardHtml } from '../src/clipboard-parse.js';
import { irToClipboardHtml } from '../src/clipboard-html.js';
import { ModelIndex } from '../src/dom/model.js';
import { suggestionValid } from '../src/format-attrs.js';
import { authorName } from '../src/colors.js';
import { acceptAll, rejectAll } from '../src/dom/suggest.js';
import { blockText } from '../src/clipboard-ir.js';

const P = 0, H1 = 1, H2 = 2, QUOTE = 7, CODE = 8, BULLET = 9, ORDERED = 10, TABLE = 11, TASK = 14;
const BOLD = 1, ITALIC = 2, UNDERLINE = 4, CODEM = 8, STRIKE = 16, SUB = 32, SUP = 64;

const run = (text, marks = 0, attrs) => (attrs ? { text, marks, attrs } : { text, marks });
const blk = (kind, text, attrs) => ({ kind, inlines: text === '' ? [] : [run(text)], ...(attrs ? { attrs } : {}) });
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const dec = new TextDecoder();
const text = (map, name) => dec.decode(map.get(name));

// Balanced-tag check: enough to catch a bad escape or a forgotten close.
function assertWellFormed(xml, label) {
  const stack = [];
  const re = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>|<\?[^>]*\?>|<!--[\s\S]*?-->/g;
  let m;
  let last = 0;
  const strip = (s) => s.replace(/<\?[^>]*\?>/g, '');
  const src = strip(xml);
  re.lastIndex = 0;
  while ((m = re.exec(src))) {
    const gap = src.slice(last, m.index);
    assert.ok(!/[<>]/.test(gap) && !/&(?!(amp|lt|gt|quot|apos|#\d+);)/.test(gap), `${label}: stray markup near ${gap.slice(0, 40)}`);
    last = re.lastIndex;
    if (!m[2]) continue;
    if (m[4]) continue;
    if (m[1]) assert.equal(stack.pop(), m[2], `${label}: mismatched </${m[2]}>`);
    else stack.push(m[2]);
  }
  assert.equal(stack.length, 0, `${label}: unclosed ${stack.join(',')}`);
}

// The children of w:pPr and w:rPr in the sequence of Word's schema.
const PPR_ORDER = ('pStyle keepNext keepLines pageBreakBefore framePr widowControl numPr suppressLineNumbers pBdr shd tabs suppressAutoHyphens '
  + 'kinsoku wordWrap overflowPunct topLinePunct autoSpaceDE autoSpaceDN bidi adjustRightInd snapToGrid spacing ind contextualSpacing mirrorIndents '
  + 'suppressOverlap jc textDirection textAlignment textboxTightWrap outlineLvl divId cnfStyle rPr sectPr pPrChange').split(' ');
const RPR_ORDER = ('ins del moveFrom moveTo rStyle rFonts b bCs i iCs caps smallCaps strike dstrike outline shadow emboss imprint noProof snapToGrid '
  + 'vanish webHidden color spacing w kern position sz szCs highlight u effect bdr shd fitText vertAlign rtl cs em lang eastAsianLayout specVanish '
  + 'oMath rPrChange').split(' ');

// Checks what the schema says of properties and tracked changes in a
// document.xml: their order, what a change may hold, and an id for each.
function assertInOrder(xml) {
  const ids = new Set();
  const walk = (el, up) => {
    const names = el.kids.filter((k) => typeof k !== 'string').map((k) => k.name);
    const label = `${up} > ${el.name}: ${names.join(' ')}`;
    const order = { pPr: PPR_ORDER, rPr: RPR_ORDER }[el.name];
    if (order) {
      assert.ok(names.every((n) => order.includes(n)), label);
      assert.deepEqual(names, [...new Set(names)].sort((a, b) => order.indexOf(a) - order.indexOf(b)), label);
    }
    if (/^[pr]PrChange$/.test(up)) assert.ok(!names.some((n) => ['ins', 'del', 'rPr', 'sectPr', 'pPrChange', 'rPrChange'].includes(n)), label);
    const change = ['ins', 'del', 'moveFrom', 'moveTo'].includes(el.name);
    if (change && up !== 'rPr' && up !== 'trPr') assert.ok(names.length && names.every((n) => ['r', 'oMath', 'oMathPara', 'ins', 'del'].includes(n)), label);
    if (el.name === 'p') assert.ok(!names.slice(1).includes('pPr'), label);
    if (change || /^[pr]PrChange$/.test(el.name)) {
      assert.ok(!ids.has(el.attrs.id), `${label} has the id of another change`);
      ids.add(el.attrs.id);
    }
    for (const k of el.kids) if (typeof k !== 'string') walk(k, el.name);
  };
  walk(parseXml(xml), '');
}

describe('zip', () => {
  test('crc32 matches the standard check value', () => {
    assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  });

  test('stored archive round trips, including UTF-8 names and binary data', () => {
    const bin = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
    const zip = zipStore([{ name: 'a.txt', data: 'hello' }, { name: 'dir/\u00e9.bin', data: bin }, { name: 'empty', data: '' }]);
    const out = unzipStore(zip);
    assert.deepEqual([...out.keys()], ['a.txt', 'dir/\u00e9.bin', 'empty']);
    assert.equal(text(out, 'a.txt'), 'hello');
    assert.deepEqual([...out.get('dir/\u00e9.bin')], [...bin]);
    assert.equal(out.get('empty').length, 0);
  });

  test('a flipped byte fails the crc check', () => {
    const zip = zipStore([{ name: 'a', data: 'payload' }]);
    zip[30 + 1 + 2] ^= 1;
    assert.throws(() => unzipStore(zip), /crc/);
  });
});

// An archive of deflated entries. `lie` replaces the size an entry declares.
function zipDeflate(entries, lie) {
  const plain = zipStore(entries.map(({ name, data }) => ({ name, data: deflateRawSync(typeof data === 'string' ? Buffer.from(data) : data) })));
  const v = new DataView(plain.buffer);
  let p = v.getUint32(plain.length - 6, true);
  for (const { data } of entries) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    v.setUint16(p + 10, 8, true);
    v.setUint32(p + 16, crc32(bytes), true);
    v.setUint32(p + 24, lie ?? bytes.length, true);
    p += 46 + v.getUint16(p + 28, true);
  }
  return plain;
}

describe('unzip', () => {
  test('stored and deflated entries read back', async () => {
    const data = 'word '.repeat(5000);
    for (const zip of [zipStore([{ name: 'a/B.xml', data }]), zipDeflate([{ name: 'a/B.xml', data }])]) {
      const z = new ZipReader(zip);
      assert.equal(dec.decode(await z.read('a/B.xml')), data);
      assert.equal(dec.decode(await z.read('/A/b.XML')), data, 'part names compare without case');
      assert.equal(await z.read('nope'), null);
    }
  });

  test('an entry stops inflating at the limit, whatever size it declares', async () => {
    const zip = zipDeflate([{ name: 'bomb', data: new Uint8Array(20e6) }, { name: 'ok', data: 'fine' }], 10);
    assert.ok(zip.length < 50000);
    const z = new ZipReader(zip);
    assert.equal(await z.read('bomb', 1e6), null);
    assert.equal(dec.decode(await z.read('ok')), 'fine');
    await assert.rejects(new ZipReader(zip, { total: 1e6 }).read('bomb'), /too much/);
  });

  test('all reads together stay under the total', async () => {
    const z = new ZipReader(zipDeflate([{ name: 'a', data: new Uint8Array(600) }, { name: 'b', data: new Uint8Array(600) }]), { total: 1000 });
    await z.read('a');
    await assert.rejects(z.read('b'), /too much/);
  });

  test('damaged archives are refused', async () => {
    const zip = zipStore([{ name: 'a', data: 'payload' }]);
    assert.throws(() => new ZipReader(new TextEncoder().encode('PK')), /not a zip/);
    assert.throws(() => new ZipReader(zip, { entries: 0 }), /entries/);
    const flipped = zip.slice();
    flipped[33] ^= 1;
    await assert.rejects(new ZipReader(flipped).read('a'), /crc/);
    const wild = zip.slice();
    new DataView(wild.buffer).setUint32(wild.length - 6, 0xfffffff0, true);
    assert.throws(() => new ZipReader(wild), /cut short/);
  });
});

describe('docx xml', () => {
  test('elements, attributes, entities and CDATA', () => {
    const [a] = parseXml('<?xml version="1.0"?><!-- c --><w:a w:val="1 &gt; &quot;0&quot;" r:id=\'x>y\'>t &#x1F600;&amp;<b/><![CDATA[<raw>]]></w:a>').kids;
    assert.equal(a.name, 'a');
    assert.deepEqual([a.attrs.val, a.attrs.id, a.attrs['r:id']], ['1 > "0"', 'x>y', 'x>y']);
    assert.deepEqual(a.kids.map((k) => k.name ?? k), ['t \u{1F600}&', 'b', '<raw>']);
  });

  test('a document type, bad nesting and endless depth are refused', () => {
    assert.throws(() => parseXml('<!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>'), /document type/);
    assert.throws(() => parseXml('<a><b></a></b>'), /unexpected/);
    assert.throws(() => parseXml('<a>'), /unclosed/);
    assert.throws(() => parseXml('<a>'.repeat(5000)), /too deep/);
  });
});

const RICH = [
  blk(H1, 'Title & <more>'),
  { kind: P, inlines: [run('plain '), run('bold', BOLD), run(' '), run('it', ITALIC), run(' '), run('both', BOLD | ITALIC), run(' '), run('gone', STRIKE), run(' '), run('code', CODEM), run(' '), run('u', UNDERLINE), run(' H'), run('2', SUB), run('x', SUP), run(' '), run('link', BOLD, { link: 'https://example.com/a b' }), run(' star * and under_score')] },
  blk(BULLET, 'one'), blk(BULLET, 'nested', { indent: '1' }), blk(BULLET, 'two'),
  blk(ORDERED, 'first'), blk(ORDERED, 'second'),
  blk(TASK, 'done', { checked: 'true' }), blk(TASK, 'todo'),
  blk(QUOTE, 'quoted'), blk(QUOTE, 'again'),
  blk(CODE, 'let a = `x`;', { lang: 'js' }), blk(CODE, 'b()', { lang: 'js' }),
  {
    kind: TABLE, inlines: [], table: {
      colwidths: '100,200,100',
      rows: [
        [{ blocks: [blk(P, 'H1')], attrs: { colspan: '2' } }, { blocks: [], covered: true }, { blocks: [blk(P, 'H3')], attrs: { rowspan: '2' } }],
        [{ blocks: [blk(P, 'a|b')] }, { blocks: [blk(P, 'c')] }, { blocks: [], covered: true }],
      ],
    },
  },
  { kind: P, inlines: [], image: { src: PNG, alt: 'dot' } },
  blk(P, ''),
  blk(P, '# not a heading'),
];

describe('markdown writer', () => {
  const md = irToMarkdown(RICH);

  test('headings, marks and links', () => {
    assert.equal(md.split('\n')[0], '# Title & \\<more>');
    assert.match(md, /plain \*\*bold\*\* \*it\* \*\*\*both\*\*\* ~~gone~~ `code` <u>u<\/u> H<sub>2<\/sub><sup>x<\/sup>/);
    assert.match(md, /\[\*\*link\*\*\]\(https:\/\/example\.com\/a%20b\)/);
    assert.match(md, /star \\\* and under\\_score/);
  });

  test('lists nest and tasks carry a checkbox', () => {
    assert.match(md, /\n- one\n {2}- nested\n- two\n/);
    assert.match(md, /\n1\. first\n2\. second\n/);
    assert.match(md, /\n- \[x\] done\n- \[ \] todo\n/);
  });

  test('quotes, code fences and tables', () => {
    assert.match(md, /\n> quoted\n>\n> again\n/);
    assert.match(md, /\n```js\nlet a = `x`;\nb\(\)\n```\n/);
    assert.match(md, /\| H1 {1,}\| {1,}\| H3 \|\n\| --- \| --- \| --- \|\n\| a\\\|b \| c \| {1,}\|/);
  });

  test('images and escapes', () => {
    assert.match(md, /!\[dot\]\(data:image\/png;base64,/);
    assert.match(irToMarkdown(RICH, { images: 'alt' }), /\[image: dot\]/);
    assert.match(md, /\\# not a heading/);
  });

  test('longer fence when the code holds one', () => {
    assert.match(irToMarkdown([blk(CODE, '```\nx\n```')]), /^````\n```/);
  });
});

describe('html writer', () => {
  test('full document with marker, title and body', () => {
    const html = irToHtmlDocument(RICH);
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /<meta name="generator" content="treapwriter">/);
    assert.match(html, /<title>Title &amp; &lt;more&gt;<\/title>/);
    assert.match(html, /<h1>Title &amp; &lt;more&gt;<\/h1>/);
    assert.match(html, /<table/);
    assert.match(html, /<li data-type="taskItem" data-checked="true" role="checkbox" aria-checked="true">/);
    assert.match(html, /li\[data-checked=true\]::before\{content:'\\2611'\}/, 'a tick shows in a browser');
    assertWellFormed(html.replace(/<!doctype html>/, '').replace(/<meta[^>]*>/g, '<meta/>').replace(/<br>/g, '<br/>').replace(/<img([^>]*)>/g, '<img$1/>').replace(/<col(?!group)([^>]*)>/g, '<col$1/>').replace(/<style>[\s\S]*?<\/style>/, ''), 'html');
  });
});

describe('docx writer', () => {
  test('a header row looks like one in Word, and a font is named alone', () => {
    const cell = (t) => ({ blocks: [blk(P, t)] });
    const table = (headerrow) => ({ kind: TABLE, inlines: [], table: { rows: [[cell('a')], [cell('b')]], ...(headerrow && { headerrow }) } });
    const z = unzipStore(irToDocx([table(true), table(false), { kind: P, inlines: [run('x', 0, { font: "'Times New Roman', serif" })] }]));
    const xml = text(z, 'word/document.xml');
    assert.deepEqual([...xml.matchAll(/<w:tblStyle w:val="(\w+)"/g)].map((m) => m[1]), ['HeaderGrid', 'TableGrid']);
    assert.deepEqual([...xml.matchAll(/w:firstRow="(\d)"/g)].map((m) => m[1]), ['1', '0']);
    assert.match(text(z, 'word/styles.xml'), /w:styleId="HeaderGrid">.*<w:tblStylePr w:type="firstRow"><w:rPr><w:b\/>/);
    assert.match(xml, /<w:rFonts w:ascii="Times New Roman" /);
  });

  const NOW = new Date('2026-12-21T00:00:00Z');
  const zip = irToDocx(RICH, { now: NOW });
  const files = unzipStore(zip);
  const doc = text(files, 'word/document.xml');

  test('package holds every required part and each is well formed', () => {
    for (const n of ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/styles.xml', 'word/numbering.xml', 'word/_rels/document.xml.rels', 'word/settings.xml', 'docProps/core.xml']) {
      assert.ok(files.has(n), n);
      assertWellFormed(text(files, n), n);
    }
    assert.ok(files.has('word/media/image1.png'));
    assert.match(text(files, '[Content_Types].xml'), /Extension="png" ContentType="image\/png"/);
    assert.deepEqual([...unzipStore(irToDocx(RICH, { now: NOW })).keys()], [...files.keys()], 'stable output');
  });

  test('styles define headings, title, quote and code', () => {
    const styles = text(files, 'word/styles.xml');
    for (const id of ['Heading1', 'Heading2', 'Heading3', 'Title', 'Quote', 'Code', 'ListParagraph', 'Hyperlink', 'TableGrid']) {
      assert.match(styles, new RegExp(`w:styleId="${id}"`), id);
    }
  });

  test('paragraph styles and run formatting', () => {
    assert.match(doc, /<w:pStyle w:val="Heading1"\/>/);
    assert.match(doc, /<w:pStyle w:val="Quote"\/>/);
    // Its language is js, which has a style based on Code.
    assert.match(doc, /<w:pStyle w:val="Code1"\/>/);
    assert.match(doc, /<w:rPr><w:b\/><w:bCs\/><\/w:rPr><w:t xml:space="preserve">bold/);
    assert.match(doc, /<w:i\/><w:iCs\/><\/w:rPr><w:t xml:space="preserve">it</);
    assert.match(doc, /<w:strike\/>/);
    assert.match(doc, /<w:u w:val="single"\/>/);
    assert.match(doc, /<w:vertAlign w:val="subscript"\/>/);
    assert.match(doc, /<w:vertAlign w:val="superscript"\/>/);
    assert.match(doc, /Courier New/);
    assert.match(doc, /Title &amp; &lt;more&gt;/);
  });

  test('colour, highlight, font and size', () => {
    const xml = text(unzipStore(irToDocx([{ kind: P, inlines: [run('x', 0, { color: '#c00', highlight: 'rgb(255, 255, 0)', font: 'Georgia', size: '14pt' })] }])), 'word/document.xml');
    assert.match(xml, /<w:rFonts w:ascii="Georgia"/);
    assert.match(xml, /<w:color w:val="CC0000"\/>/);
    assert.match(xml, /<w:sz w:val="28"\/>/);
    assert.match(xml, /<w:shd w:val="clear" w:color="auto" w:fill="FFFF00"\/>/);
    assert.equal(cssColorToHex('teal'), '008080');
    assert.equal(cssColorToHex('var(--x)'), null);
  });

  test('hyperlinks get an external relationship', () => {
    const rels = text(files, 'word/_rels/document.xml.rels');
    const id = /<w:hyperlink r:id="(rId\d+)"/.exec(doc)[1];
    assert.match(rels, new RegExp(`Id="${id}"[^>]*Target="https://example.com/a b"[^>]*TargetMode="External"`));
  });

  test('lists use numbering with levels, and numbered runs restart', () => {
    assert.match(doc, /<w:numPr><w:ilvl w:val="1"\/><w:numId w:val="1"\/><\/w:numPr>/);
    const two = text(unzipStore(irToDocx([blk(ORDERED, 'a'), blk(ORDERED, 'b'), blk(P, 'break'), blk(ORDERED, 'c')])), 'word/document.xml');
    assert.deepEqual([...two.matchAll(/<w:numId w:val="(\d+)"/g)].map((m) => m[1]), ['2', '2', '3']);
    const numbering = text(unzipStore(irToDocx([blk(ORDERED, 'a'), blk(P, 'x'), blk(ORDERED, 'c')])), 'word/numbering.xml');
    assert.match(numbering, /<w:num w:numId="3">/);
    assert.match(text(files, 'word/numbering.xml'), /w:ilvl="8"/);
    assert.match(doc, /\u2611 /);
    assert.match(doc, /\u2610 /);
  });

  test('table: grid widths, gridSpan and vMerge', () => {
    const tbl = /<w:tbl>[\s\S]*<\/w:tbl>/.exec(doc)[0];
    assert.match(tbl, /<w:tblGrid><w:gridCol w:w="1500"\/><w:gridCol w:w="3000"\/><w:gridCol w:w="1500"\/><\/w:tblGrid>/);
    assert.match(tbl, /<w:gridSpan w:val="2"\/>/);
    assert.equal((tbl.match(/<w:vMerge w:val="restart"\/>/g) ?? []).length, 1);
    assert.equal((tbl.match(/<w:vMerge\/>/g) ?? []).length, 1);
    // Row one has two cells (the span covers the second), row two has three.
    const rows = tbl.split('<w:tr>').slice(1);
    assert.deepEqual(rows.map((r) => (r.match(/<w:tc>/g) ?? []).length), [2, 3]);
    assert.match(tbl, /a\|b/);
  });

  test('image is embedded with the right relationship and size', () => {
    const rid = /<a:blip r:embed="(rId\d+)"/.exec(doc)[1];
    assert.match(text(files, 'word/_rels/document.xml.rels'), new RegExp(`Id="${rid}"[^>]*Target="media/image1.png"`));
    assert.match(doc, /<wp:extent cx="9525" cy="9525"\/>/);
    assert.match(doc, /descr="dot"/);
    assert.deepEqual(imageInfo(files.get('word/media/image1.png')), { ext: 'png', type: 'image/png', w: 1, h: 1 });
  });

  test('a formula is an equation in Word, and its text where the editor shows no more than that', async () => {
    const bare = [/<w:rPr>.*?<\/w:rPr>/g, /<m:ctrlPr><\/m:ctrlPr>/g, / xml:space="preserve"/g, /<m:(\w+)Pr><\/m:\1Pr>/g];
    const omml = (src) => bare.reduce((x, re) => x?.replace(re, ''), latexToOmml(src, (s) => s) ?? undefined);
    const r = (s) => `<m:r><m:t>${s}</m:t></m:r>`;
    assert.equal(omml('E=mc^2'), `<m:oMath>${r('E=m')}<m:sSup><m:e>${r('c')}</m:e><m:sup>${r('2')}</m:sup></m:sSup></m:oMath>`);
    const root = `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e><m:sSubSup><m:e>${r('x')}</m:e><m:sub>${r('1')}</m:sub><m:sup>${r('10')}</m:sup></m:sSubSup></m:e></m:rad>`;
    assert.equal(omml('\\frac{1}{\\sqrt{x_1^{10}}}'), `<m:oMath><m:f><m:num>${r('1')}</m:num><m:den>${root}</m:den></m:f></m:oMath>`);
    const sum = omml('\\sum_{i=1}^{n} i + 1');
    assert.ok(sum.startsWith('<m:oMath><m:nary><m:naryPr><m:chr m:val="\u2211"/><m:limLoc m:val="undOvr"/></m:naryPr><m:sub>'), sum);
    assert.ok(sum.endsWith(`<m:e>${r(' i ')}</m:e></m:nary>${r('+ 1')}</m:oMath>`), sum);
    for (const src of ['\\frac{a', '\\mathbb{R}', '', '  ', 'a^']) assert.equal(omml(src), undefined, src);

    const sources = [
      'E = mc^2', '\\frac{a+b}{2}', 'a_{ij}^{2}', '\\sum_{i=1}^{n} i^2 = \\frac{n(n+1)}{2}', '\\int_0^1 f(x) dx', 'lim_{x\\rightarrow 0} \\frac{sin x}{x}',
      '{}^{3}\\sqrt{8} = 2', '\\alpha\\beta \\leq {\\alpha}x', '\\{1, 2\\} & <"3">', '10^{-3}', '{}^{14}C', '\\sum\\sum x', '\\sum_{i}', '3^{2^{n}}', '\\mathbb{R}', '\\frac{a',
    ];
    const file = irToDocx([...sources.map((src) => blk(P, `$$${src}$$`)), blk(P, '$$x$$', { align: 'right', indent: '1' }), blk(H1, '$$x$$')]);
    const xml = text(unzipStore(file), 'word/document.xml');
    assertWellFormed(xml, 'equations');
    assert.deepEqual([...xml.matchAll(/<w:t [^>]*>([^<]*)/g)].map((m) => m[1]), ['$$\\mathbb{R}$$', '$$\\frac{a$$', '$$x$$']);
    const { ir, skipped } = await docxToIR(file);
    assert.equal(skipped.size, 0);
    assert.deepEqual(ir.slice(-2).map((b) => [b.kind, words(b), b.attrs ?? null]), [[P, '$$x$$', { align: 'right', indent: '1' }], [H1, '$$x$$', null]]);
    sources.forEach((src, i) => assert.deepEqual(parseMath(words(ir[i]).slice(2, -2)), parseMath(src), src));
  });

  test('a code block keeps its language in a Word file, also after Word saved it', async () => {
    const langs = ['js', 'c++', undefined, 'js', 'objective-c'];
    const file = irToDocx(langs.map((lang, i) => blk(CODE, `line ${i}`, lang && { lang })));
    const styles = text(unzipStore(file), 'word/styles.xml');
    assertWellFormed(styles, 'styles');
    assert.deepEqual([...styles.matchAll(/w:customStyle="1" w:styleId="(Code\d+)"><w:name w:val="([^"]*)"\/><w:basedOn w:val="Code"\/>/g)].map((m) => m.slice(1)), [['Code1', 'Code (js)'], ['Code2', 'Code (c++)'], ['Code3', 'Code (objective-c)']]);
    const { ir } = await docxToIR(file);
    assert.deepEqual(ir.map((b) => [b.kind, b.attrs?.lang]), langs.map((lang) => [CODE, lang]));

    const style = (id, name, base) => `<w:style w:type="paragraph" w:customStyle="1" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="${base}"/></w:style>`;
    const p = (id) => `<w:p><w:pPr><w:pStyle w:val="${id}"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`;
    const { ir: other } = await docxToIR(docxOf(p('a') + p('b') + p('c'), { parts: [{
      name: 'word/styles.xml', data: `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${style('Code', 'Code', 'Normal')}${style('a', 'Code (py)', 'Code')}${style('b', 'Code wide', 'Code')}${style('c', 'Notes (py)', 'Normal')}</w:styles>`,
    }] }));
    assert.deepEqual(other.map((b) => [b.kind, b.attrs?.lang]), [[CODE, 'py'], [CODE, undefined], [P, undefined]]);
  });

  test('an unreachable image becomes its alt text; an empty document stays valid', () => {
    const x = text(unzipStore(irToDocx([{ kind: P, inlines: [], image: { src: 'https://x.test/a.png', alt: 'far' } }])), 'word/document.xml');
    assert.match(x, /\[image: far\]/);
    assertWellFormed(text(unzipStore(irToDocx([])), 'word/document.xml'), 'empty');
  });

  test('python-docx opens the file when it is installed', (t) => {
    const probe = spawnSync('python3', ['-c', 'import docx']);
    if (probe.status !== 0) return t.skip('python-docx not importable');
    const dir = mkdtempSync(join(tmpdir(), 'tpw-docx-'));
    writeFileSync(join(dir, 'out.docx'), zip);
    const r = spawnSync('python3', ['-I', '-c', 'import docx,sys; d=docx.Document(sys.argv[1]); print(len(d.paragraphs), len(d.tables))', join(dir, 'out.docx')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^\d+ 1\n/);
  });
});

describe('markdown reader', () => {
  const parse = (md) => parseClipboardHtml(markdownToHtml(md), parseHtml);

  test('line breaks inside a block, a header row and aligned columns come back from Markdown', () => {
    const lines = (kind) => blk(kind, 'one\u2028- two\u2028\u20283. four');
    const cell = (t, align) => ({ blocks: [blk(P, t, align && { align })] });
    const rows = [[cell('Item'), cell('Cost'), cell('Mixed')], [cell('Tea'), cell('3', 'right'), cell('a', 'center')], [cell('Milk'), cell('12', 'right'), cell('b')]];
    const back = parse(irToMarkdown([lines(P), lines(QUOTE), lines(BULLET), { kind: TABLE, inlines: [], table: { rows, headerrow: true } }]));
    assert.deepEqual(back.map((b) => b.kind), [P, QUOTE, BULLET, TABLE]);
    for (const b of back.slice(0, 3)) assert.equal(b.inlines.map((r) => r.text).join(''), 'one\u2028- two\u2028\u20283. four');
    const { table } = back[3];
    assert.equal(table.headerrow, true);
    assert.deepEqual(table.rows[2].map((c) => c.blocks[0].attrs?.align), [undefined, 'right', undefined]);
  });
  const shape = (ir) => ir.map((b) => (b.table ? ['table', b.table.rows.map((r) => r.map((c) => c.blocks.map((x) => x.inlines.map((i) => i.text).join('')).join('|')))] : b.image ? ['image', b.image.src, b.image.alt] : [b.kind, b.attrs ?? null, b.inlines.map((i) => [i.text, i.marks, i.attrs ?? null])]));

  test('blocks', () => {
    const ir = parse('# Head\n\nSome *em* and **strong** and `code` and ~~gone~~.\n\n- a\n  - b\n- [x] c\n\n1. one\n2. two\n\n> q1\n> q2\n\n```py\nx = 1\n```\n\n| h1 | h2 |\n| --- | --- |\n| 1 | 2 |\n');
    const s = shape(ir);
    assert.deepEqual(s[0], [H1, null, [['Head', 0, null]]]);
    assert.deepEqual(s[1][2].map((r) => [r[0], r[1]]), [['Some ', 0], ['em', ITALIC], [' and ', 0], ['strong', BOLD], [' and ', 0], ['code', CODEM], [' and ', 0], ['gone', STRIKE], ['.', 0]]);
    assert.deepEqual(s.slice(2, 5).map((b) => [b[0], b[1], b[2][0][0]]), [[BULLET, null, 'a'], [BULLET, { indent: '1' }, 'b'], [TASK, { checked: 'true' }, 'c']]);
    assert.deepEqual(s.slice(5, 7).map((b) => [b[0], b[2][0][0]]), [[ORDERED, 'one'], [ORDERED, 'two']]);
    assert.ok(s.some((b) => b[0] === QUOTE && b[2][0][0].startsWith('q1')));
    assert.deepEqual(s.find((b) => b[0] === CODE).slice(0, 2), [CODE, { lang: 'py' }]);
    assert.deepEqual(s.at(-1), ['table', [['h1', 'h2'], ['1', '2']]]);
  });

  test('links, images and escapes; javascript: links are dropped by the parser', () => {
    const ir = parse('[ok](https://e.com/a%20b) [bad](javascript:alert(1)) ![alt](https://e.com/i.png)\n\n\\*not em\\* a_b_c');
    const runs = ir[0].inlines;
    assert.equal(runs.find((r) => r.text === 'ok').attrs.link, 'https://e.com/a b');
    assert.equal(runs.find((r) => r.text === 'bad')?.attrs?.link, undefined);
    assert.equal(ir.at(-1).inlines.map((r) => r.text).join(''), '*not em* a_b_c');
  });

  test('emphasis inside a word: * makes it, _ does not', () => {
    const runs = (md) => parse(md)[0].inlines.map((r) => [r.text, r.marks]);
    assert.deepEqual(runs('foo*bar*baz'), [['foo', 0], ['bar', ITALIC], ['baz', 0]]);
    assert.deepEqual(runs('un*frigging*believable'), [['un', 0], ['frigging', ITALIC], ['believable', 0]]);
    assert.deepEqual(runs('snake_case_name and foo__bar__baz'), [['snake_case_name and foo__bar__baz', 0]]);
    assert.deepEqual(runs('_a_ __b__ ___c___'), [['a', ITALIC], [' ', 0], ['b', BOLD], [' ', 0], ['c', BOLD | ITALIC]]);
    assert.deepEqual(runs('2 * 3 * 4 and a* b*'), [['2 * 3 * 4 and a* b*', 0]]);
    assert.deepEqual(runs('a*"foo"* \u{1F600}*x*'), [['a*"foo"* \u{1F600}', 0], ['x', ITALIC]]);
    assert.deepEqual(runs('***a** b* *foo**bar*'), [['a', BOLD | ITALIC], [' b', ITALIC], [' ', 0], ['foo**bar', ITALIC]]);
  });

  test('an escaped backtick opens no code span, and code shows entities as written', () => {
    const [b] = parse('\\`a\\` `&amp; \\` x\n\n```\n&lt;\n```');
    assert.deepEqual(b.inlines.map((r) => [r.text, r.marks]), [['`a` ', 0], ['&amp; \\', CODEM], [' x', 0]]);
    assert.equal(parse('```\n&lt;\n```')[0].inlines[0].text, '&lt;');
  });

  test('a file cannot name the placeholders the reader works with', () => {
    assert.equal(parse('`secret` \u00000\u0000')[0].inlines.map((r) => r.text).join(''), 'secret \ufffd0\ufffd');
  });

  test('a long line of stray asterisks reads quickly', () => {
    const from = performance.now();
    for (const s of ['*a ', 'a**b', '*a _b ', 'a*']) markdownToHtml(s.repeat(40000));
    assert.ok(performance.now() - from < 5000);
  });

  test('marks inside words survive export and import, whatever stands beside them', () => {
    let seed = 7;
    const rnd = (n) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const WORDS = ['a', 'bar', "it's", 'x.', '(y)', '*', '_z_', '\u{1F600}', ' ', ' sp ', '\u00e9', '"q"', '`c`', '\u05d0', '~~', '&amp;', '<b>'];
    const MARKS = [0, 0, BOLD, ITALIC, BOLD | ITALIC, BOLD, ITALIC, UNDERLINE, BOLD | UNDERLINE, STRIKE, ITALIC | STRIKE, CODEM, BOLD | CODEM];
    // Spaces keep no marks in Markdown.
    const flat = (runs) => runs.flatMap((r) => [...r.text].filter((c) => /\S/.test(c)).map((c) => `${c}${r.marks}${r.attrs?.link ?? ''}`)).join(' ');
    for (let i = 0; i < 3000; i++) {
      const runs = Array.from({ length: 1 + rnd(5) }, () => run(
        Array.from({ length: 1 + rnd(2) }, () => WORDS[rnd(WORDS.length)]).join(''),
        MARKS[rnd(MARKS.length)],
        [undefined, undefined, { link: 'https://e.com/x' }, { color: '#ff0000' }][rnd(4)],
      ));
      const line = [run('S '), ...runs, run(' E')];
      const md = irToMarkdown([{ kind: P, inlines: line }]);
      assert.equal(parse(md).map((b) => flat(b.inlines)).join('|'), flat(line), md);
    }
  });

  test('writer and reader agree on a round trip', () => {
    const keep = RICH.filter((b) => b.kind !== TABLE && !b.image && !(b.kind === P && b.inlines.length === 0));
    const again = parse(irToMarkdown(keep));
    const flat = (ir) => ir.map((b) => [b.kind, b.attrs?.indent ?? null, b.attrs?.lang ?? null, b.attrs?.checked === 'true', b.inlines.map((r) => `${r.text}/${r.marks}/${r.attrs?.link ?? ''}`).join('|')]);
    const want = flat(keep).map((r) => r);
    // Adjacent quote and code blocks stay separate blocks on the way back.
    assert.deepEqual(flat(again), want);
  });
});

const fixture = (name) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const words = (b) => b.inlines.map((r) => r.text).join('');

// A .docx around `body`, with the parts a test names.
function docxOf(body, { rels = '', parts = [] } = {}) {
  const NS = 'xmlns:w="w" xmlns:r="r" xmlns:a="a" xmlns:wp="wp" xmlns:m="m"';
  return zipStore([
    { name: 'word/document.xml', data: `<w:document ${NS}><w:body>${body}</w:body></w:document>` },
    { name: 'word/_rels/document.xml.rels', data: `<Relationships>${rels}</Relationships>` },
    ...parts,
  ]);
}
const para = (text, ppr = '') => `<w:p><w:pPr>${ppr}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
const pictureOf = (attrs) => `<w:r><w:drawing><wp:docPr descr="pic"/><a:blip ${attrs}/></w:drawing></w:r>`;

describe('docx reader', () => {
  test('a file as TextEdit writes it: its lists are text, and right means right', async () => {
    const { ir, skipped } = await docxToIR(fixture('textedit-lists.docx'));
    assert.deepEqual(ir.map((b) => [b.kind, words(b), b.attrs ?? null]), [
      [P, 'Plain bold\u2028second line', { spaceafter: '12' }],
      [BULLET, 'bullet', null], [BULLET, 'nested', { indent: '1' }],
      [ORDERED, 'one', null], [ORDERED, 'aa', { indent: '1' }], [ORDERED, 'bb', { indent: '1' }], [ORDERED, 'two', null],
      [P, 'between', { spaceafter: '12' }],
      [ORDERED, 'three', { start: 'continue' }], [ORDERED, 'four', null],
      [P, '\u05e9\u05dc\u05d5\u05dd', { align: 'right', spaceafter: '12', dir: 'rtl' }],
    ]);
    assert.equal(skipped.size, 0);
  });

  test('a list written as text needs its hanging indent, and counts letters and Roman numbers', async () => {
    const item = (marker, text, ind = 'w:left="720" w:hanging="720"') => `<w:p><w:pPr><w:ind ${ind}/></w:pPr><w:r><w:tab/><w:t>${marker}</w:t><w:tab/><w:t>${text}</w:t></w:r></w:p>`;
    const read = async (...markers) => (await docxToIR(docxOf(markers.map((m) => item(m, 'x')).join('')))).ir.map((b) => [b.kind, b.attrs?.start ?? null]);
    assert.deepEqual(await read('h)', 'i)', 'j)'), [[ORDERED, '8'], [ORDERED, null], [ORDERED, null]]);
    assert.deepEqual(await read('i.', 'ii.', 'iii.', 'iv.'), [[ORDERED, null], [ORDERED, null], [ORDERED, null], [ORDERED, null]]);
    assert.deepEqual(await read('(1)', '\u2043'), [[ORDERED, null], [BULLET, null]]);
    const { ir } = await docxToIR(docxOf(item('1.', 'x', 'w:left="720"')));
    assert.deepEqual([ir[0].kind, words(ir[0])], [P, '\t1.\tx']);
  });

  test('only two tables in a row, or one that ends the text, get a paragraph after them', async () => {
    const line = (text) => ({ kind: P, inlines: text ? [run(text)] : [] });
    const table = { kind: TABLE, inlines: [], table: { rows: [[{ blocks: [line('t')], attrs: {} }]] } };
    const shape = (blocks) => blocks.map((b) => (b.table ? 'T' : words(b)));
    for (const [doc, paragraphs] of [
      [[table, line('a')], 1], [[table, line(''), line('a')], 2], [[table, table, line('a')], 2], [[table, line(''), table], 2], [[table], 1],
    ]) {
      const file = irToDocx(doc);
      const body = text(unzipStore(file), 'word/document.xml').replace(/<w:tbl>[\s\S]*?<\/w:tbl>/g, '');
      assert.equal(body.match(/<w:p>|<w:p\/>/g).length, paragraphs, shape(doc).join('|'));
      assert.deepEqual(shape((await docxToIR(file)).ir), shape(doc));
    }
    // Files from before then have one after every table, told from an empty
    // line only by where it is.
    const tbl = '<w:tbl><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>';
    const { ir } = await docxToIR(docxOf(`${tbl}<w:p/>${para('a')}${tbl}<w:p/><w:p/>`, {
      parts: [{ name: 'docProps/core.xml', data: '<c><dc:creator xmlns:dc="dc">Treapwriter</dc:creator></c>' }],
    }));
    assert.deepEqual(shape(ir), ['T', 'a', 'T', '']);
  });

  test('a file as Word writes it: styles by name, lists, a merged table, links and an image', async () => {
    const { ir, skipped } = await docxToIR(fixture('word-lists-table.docx'));
    assert.deepEqual([ir[0].kind, words(ir[0]), ir[0].inlines[0].marks], [H1, '\u00dcberschrift', 0], 'a localised style id, and no bold from the style');
    assert.deepEqual(ir[1].inlines, [
      run('Plain '), run('strong', BOLD),
      run(' styled', ITALIC, { color: '#c00000', highlight: '#ffff00', font: 'Georgia', size: '14pt' }),
      run('\ttab\u2028\u{1F600} line'),
    ]);
    assert.deepEqual(ir.slice(2, 10).map((b) => [b.kind, words(b), b.attrs ?? null]), [
      [ORDERED, 'First', null], [ORDERED, 'Nested', { indent: '1' }], [ORDERED, 'Second', null],
      [P, 'A note between', { indent: '1' }],
      [ORDERED, 'Third', { start: 'continue' }],
      [BULLET, 'Bullet', null],
      [ORDERED, 'From five', { start: '5' }], [ORDERED, 'Six', null],
    ]);
    const { table } = ir[10];
    assert.equal(table.headerrow, true);
    assert.equal(table.colwidths, '100,200,100');
    assert.deepEqual(table.rows.map((row) => row.map((c) => (c.covered ? '-' : c.blocks.map((b) => `${b.kind}:${words(b)}`).join('|')))), [
      ['0:Wide', '-', '0:Tall'], ['0:a', '0:b|9:one', '-'], ['0:c', '', '-'],
    ]);
    assert.deepEqual([table.rows[0][0].attrs, table.rows[0][2].attrs], [{ colspan: '2' }, { rowspan: '3' }]);
    const warning = ir.find((b) => words(b) === 'Watch out');
    assert.deepEqual([warning.attrs, warning.inlines[0]], [{ align: 'center' }, run('Watch out', BOLD, { color: '#c00000' })]);
    const links = ir.find((b) => words(b).startsWith('See '));
    assert.equal(words(links), 'See site or script on 7 field');
    assert.deepEqual(links.inlines.filter((r) => r.attrs).map((r) => [r.text, r.marks, r.attrs]), [
      ['site', 0, { link: 'https://example.com/a' }], ['field', 0, { link: 'https://example.com/f' }],
    ], 'a javascript: address is dropped');
    const image = ir.find((b) => b.image);
    assert.deepEqual([image.image, image.attrs], [{ src: PNG, alt: 'A dot', width: 100 }, { align: 'right' }]);
    assert.ok(!JSON.stringify(ir).includes('tracker.example'), 'a linked picture leaves no address to load');
    assert.deepEqual(Object.fromEntries(skipped), { fields: 1, linked: 1, textBoxes: 1, footnotes: 1 });
  });

  test('tracked changes come in as suggestions, and what cannot is accepted and said', async () => {
    const { ir, skipped } = await docxToIR(fixture('word-tracked-changes.docx'));
    assert.deepEqual(ir.map((b) => (b.table ? b.table.rows.map((r) => r.map((c) => c.blocks.map(words))) : words(b))), [
      'Kept added removed end.', 'Joined ', 'to this.', 'Restyled', [[['stays']], [[]]], 'Last',
    ]);
    const { ins } = ir[0].inlines[1].attrs;
    assert.ok(suggestionValid(ins));
    assert.equal(parseInt(ins.split(':')[2], 36), Date.parse('2026-01-01T00:00:00Z'));
    assert.deepEqual(ir[0].inlines, [run('Kept '), run('added ', 0, { ins }), run('removed ', 0, { del: ins }), run('end.')], 'side by side, by one person at one time: one suggestion');
    assert.deepEqual([ir[1].sug, ir[2].sug.join.split(':').slice(1)], [undefined, ins.split(':').slice(1)]);
    assert.notEqual(ir[2].sug.join, ins, 'text nobody changed lies between');
    assert.equal(ir[3].inlines[0].marks, ITALIC, 'the run as it is now, not as it was');
    assert.match(ir[3].inlines[0].attrs['was-italic'], /^[^:]+:\d+:[0-9a-z]+$/, 'which it was not');
    // One row of a table.
    const { sug, rowSug } = ir[4].table;
    assert.deepEqual([sug, rowSug[0], rowSug[1].del.split(':').slice(1)], [undefined, null, ins.split(':').slice(1)]);
    assert.equal(skipped.size, 0);
  });

  // The words each thread is on, by the comment it starts with.
  const commented = (ir, comments) => {
    const on = new Map(comments.map((c) => [c.id, '']));
    const walk = (blocks) => {
      for (const b of blocks) {
        for (const row of b.table?.rows ?? []) for (const c of row) walk(c.blocks);
        for (const id of b.image?.comment?.split(' ') ?? []) on.set(id, `${on.get(id)}[image]`);
        for (const r of b.inlines) for (const id of r.attrs?.comment?.split(' ') ?? []) on.set(id, on.get(id) + r.text);
        for (const [id, s] of on) if (s) on.set(id, `${s}|`);
      }
    };
    walk(ir);
    return Object.fromEntries(comments.map((c) => [c.text, on.get(c.id).replace(/\|+$/, '').replace(/\|+/g, '|')]));
  };

  test('comments come in with their words, authors, replies and state', async () => {
    const { ir, skipped, comments } = await docxToIR(fixture('word-comments.docx'), { comments: true });
    assert.equal(skipped.size, 0);
    assert.deepEqual(commented(ir, comments), {
      'Which fox?\nThere are two.': 'quick brown', Overlapping: 'brown fox', Settled: 'here|to here',
      // A caret has no text, so the nearest word is commented on.
      'On the picture': '[image]', 'Nowhere in particular': 'caret',
    });
    assert.deepEqual(ir.map((b) => (b.image ? 'image' : words(b))), ['The quick brown fox jumps.', 'From here', 'to here and on.', 'image', 'A caption', 'At a caret']);
    assert.deepEqual(comments.map((c) => [c.author, c.resolved, c.replies.map((r) => [r.author, r.text])]), [
      ['Ada Lovelace', false, [['Grace', 'The brown one & only']]], ['Grace', false, []], ['Ada Lovelace', true, []], ['Grace', false, []], ['Grace', false, []],
    ]);
    assert.equal(comments[0].time, Date.parse('2026-02-03T04:05:00Z'), 'the time in UTC where the file has it');
    assert.equal(comments[1].time, new Date(2026, 1, 3, 11).getTime(), "else the time on the author's clock");

    const without = await docxToIR(fixture('word-comments.docx'));
    assert.ok(!JSON.stringify(without.ir).includes('comment'));
    assert.deepEqual([[...without.skipped], without.comments], [[['comments', 6]], []]);
  });

  test('a comment whose range has no end, or that is nowhere, takes no other text', async () => {
    const said = (...ids) => ids.map((id) => `<w:comment w:id="${id}" w:author="A"><w:p><w:r><w:t>c${id}</w:t></w:r></w:p></w:comment>`).join('');
    const ref = (id) => `<w:r><w:commentReference w:id="${id}"/></w:r>`;
    const r = (s) => `<w:r><w:t xml:space="preserve">${s}</w:t></w:r>`;
    const { ir, skipped, comments } = await docxToIR(docxOf(
      `<w:p><w:commentRangeStart w:id="1"/>${r('one')}${ref(1)}${r(' two')}</w:p><w:p>${r('x')}${ref(3)}</w:p>
       <w:commentRangeStart w:id="4"/><w:tbl><w:tr><w:tc>${para('in')}</w:tc></w:tr></w:tbl><w:commentRangeEnd w:id="4"/><w:p>${ref(4)}${r('after')}</w:p>`,
      { rels: '<Relationship Id="c" Type="x/comments" Target="comments.xml"/>', parts: [{ name: 'word/comments.xml', data: `<w:comments xmlns:w="w">${said(1, 2, 4)}</w:comments>` }] },
    ), { comments: true });
    assert.deepEqual(commented(ir, comments), { c1: 'one', c4: 'in' });
    assert.deepEqual([...skipped], [['comments', 2]], 'one without a place and one without a text');
  });

  test('a tracked change belongs to who the file says made it', async () => {
    const by = (name, text) => `<w:ins w:id="1" w:author="${name}" w:date="2026-02-03T04:05:00Z"><w:r><w:t>${text}</w:t></w:r></w:ins>`;
    const { ir } = await docxToIR(docxOf(`<w:p>${by('Ada', 'a')}${by('Grace', 'b')}${by('Ada', 'c')}${by('Me', 'd')}</w:p>`), {
      authorId: (name) => (name === 'Me' ? 7 : null),
    });
    const [ada, grace, again, me] = ir[0].inlines.map((r) => r.attrs.ins.split(':')[1]);
    assert.equal(ada, again);
    assert.notEqual(ada, grace);
    assert.equal(me, '7');
    assert.deepEqual([ada, grace].map((id) => authorName(Number(id))), ['Ada', 'Grace']);
  });

  test('moved text and tracked pictures', async () => {
    const who = 'w:author="Ada" w:date="2026-02-03T04:05:00Z"';
    const { ir, skipped } = await docxToIR(docxOf(`
      <w:p><w:moveFromRangeStart w:id="1" w:name="m1" ${who}/><w:moveFrom ${who}><w:r><w:t>moved</w:t></w:r></w:moveFrom><w:moveFromRangeEnd w:id="1"/><w:r><w:t xml:space="preserve"> rest</w:t></w:r></w:p>
      <w:p><w:r><w:t xml:space="preserve">to </w:t></w:r><w:moveToRangeStart w:id="2" w:name="m1" ${who}/><w:moveTo ${who}><w:r><w:t>moved</w:t></w:r></w:moveTo><w:moveToRangeEnd w:id="2"/></w:p>
      <w:p><w:r><w:t>one</w:t></w:r><w:ins ${who}>${pictureOf('r:embed="i"')}</w:ins><w:r><w:t>two</w:t></w:r></w:p>
      <w:p><w:pPr><w:rPr><w:del ${who}/></w:rPr></w:pPr><w:del ${who}>${pictureOf('r:embed="i"')}</w:del></w:p>${para('end')}`, {
      rels: '<Relationship Id="i" Target="media/a.png"/>',
      parts: [{ name: 'word/media/a.png', data: Uint8Array.from(atob(PNG.split(',')[1]), (c) => c.charCodeAt(0)) }],
    }));
    const [from, to] = [ir[0].inlines[0].attrs.del, ir[1].inlines[1].attrs.ins];
    assert.equal(from, to, 'both ends of a move are one suggestion');
    assert.deepEqual(ir.map((b) => (b.image ? 'image' : words(b))), ['moved rest', 'to moved', 'one', 'image', 'two', 'image', 'end']);
    const sug = ir[3].sug.ins;
    // The breaks around the picture are ours: the file has one paragraph.
    assert.deepEqual(ir.map((b) => b.sug), [undefined, undefined, undefined, { ins: sug }, { split: sug }, { del: ir[5].sug.del }, undefined]);
    assert.equal(skipped.size, 0);
  });

  test('spacing someone chose is kept, and what Word gives any paragraph is not', async () => {
    const styles = (normal = '') => ({
      rels: '<Relationship Id="s" Type="http://x/styles" Target="styles.xml"/>',
      parts: [{ name: 'word/styles.xml', data: `<w:styles xmlns:w="w">
        <w:docDefaults><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
        <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr>${normal}</w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="H1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="240" w:after="0"/></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="Tight"><w:name w:val="No Spacing"/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:style>
      </w:styles>` }],
    });
    const spacing = (attrs) => para('x', `<w:spacing ${attrs}/>`);
    const styled = (id, more = '') => para('x', `<w:pStyle w:val="${id}"/>${more}`);
    const read = async (body, normal) => (await docxToIR(docxOf(body, styles(normal)))).ir.map((b) => b.attrs ?? {});
    assert.deepEqual(await read([
      spacing('w:before="240" w:after="240" w:line="480"'),
      spacing('w:before="240" w:after="240" w:line="480" w:lineRule="auto"'),
      para('x'),
      spacing('w:before="0" w:after="160" w:line="259"'),
      spacing('w:after="0"'),
      spacing('w:line="360" w:lineRule="exact"'),
      spacing('w:beforeAutospacing="1" w:before="100"'),
      spacing('w:line="1200" w:before="9000"'),
      styled('H1'),
      styled('H1', '<w:spacing w:before="480"/>'),
      styled('Tight'),
    ].join('')), [
      { spacebefore: '12', spaceafter: '12', lineheight: '2' }, { spacebefore: '12', spaceafter: '12', lineheight: '2' },
      {}, {}, { spaceafter: '0' }, {}, {}, { lineheight: '3', spacebefore: '96' },
      {}, { spacebefore: '24' }, { spaceafter: '0', lineheight: '1' },
    ]);
    // A paper that is double-spaced throughout.
    assert.deepEqual(await read(para('x') + styled('H1') + styled('Tight'), '<w:spacing w:line="480" w:lineRule="auto"/>'), [{ lineheight: '2' }, { lineheight: '2' }, { spaceafter: '0', lineheight: '1' }]);
  });

  test('text that reads as an image pattern loads nothing', async () => {
    const { ir, skipped } = await docxToIR(docxOf(`${para('![x](https://tracker.example/a.png)')}<w:tbl><w:tr><w:tc>${para('![](http://t.example/b)')}</w:tc></w:tr></w:tbl>`));
    assert.ok(!/tracker|t\.example/.test(JSON.stringify(ir)));
    assert.equal(skipped.get('linked'), 2);
  });

  test('pictures over the limit or of another type leave their alt text', async () => {
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set(Uint8Array.from(atob(PNG.split(',')[1]), (c) => c.charCodeAt(0)));
    const zip = docxOf(`<w:p>${pictureOf('r:embed="big"')}</w:p><w:p>${pictureOf('r:embed="svg"')}${pictureOf('r:embed="gone"')}</w:p>`, {
      rels: '<Relationship Id="big" Target="media/a.png"/><Relationship Id="svg" Target="media/a.svg"/><Relationship Id="gone" Target="../../x.png"/>',
      parts: [{ name: 'word/media/a.png', data: big }, { name: 'word/media/a.svg', data: '<svg onload="x()"/>' }],
    });
    const { ir, skipped } = await docxToIR(zip);
    assert.deepEqual(ir.map(words), Array(3).fill('[image: pic]'));
    assert.equal(skipped.get('images'), 3);
  });

  test('an uploader gets each stored picture once and its address goes through the paste check', async () => {
    const zip = docxOf(`${para('t')}<w:p>${pictureOf('r:embed="a"')}${pictureOf('r:embed="a"')}${pictureOf('r:embed="b"')}</w:p>`, {
      rels: '<Relationship Id="a" Target="media/a.png"/><Relationship Id="b" Target="media/b.png"/>',
      parts: ['a', 'b'].map((n) => ({ name: `word/media/${n}.png`, data: Uint8Array.from(atob(PNG.split(',')[1]), (c) => c.charCodeAt(0)) })),
    });
    const seen = [];
    const uploadImage = async (file) => {
      seen.push([file.name, file.type]);
      return file.name === 'a.png' ? 'https://cdn.example/a.png' : 'javascript:alert(1)';
    };
    const { ir, skipped } = await docxToIR(zip, { uploadImage });
    assert.deepEqual(seen, [['a.png', 'image/png'], ['b.png', 'image/png']]);
    assert.deepEqual(ir.filter((b) => b.image).map((b) => b.image.src), Array(2).fill('https://cdn.example/a.png'));
    assert.equal(skipped.get('images'), 1);
  });

  test('right-to-left paragraphs, content controls, equations and an unclosed field', async () => {
    const { ir, skipped } = await docxToIR(docxOf([
      para('\u05e9\u05dc\u05d5\u05dd', '<w:bidi/><w:jc w:val="right"/>'),
      `<w:sdt><w:sdtPr/><w:sdtContent>${para('\u2612 Done')}${para('\u2610 Yes \u2610 No')}</w:sdtContent></w:sdt>`,
      '<w:p><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></w:p>',
      '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r></w:p>',
      para('still here'),
    ].join('')));
    assert.deepEqual(ir.map((b) => [b.kind, words(b), b.attrs ?? null]), [
      [P, '\u05e9\u05dc\u05d5\u05dd', { align: 'left', dir: 'rtl' }], [TASK, 'Done', { checked: 'true' }], [P, '\u2610 Yes \u2610 No', null],
      [P, '$$x$$', null], [P, '', null], [P, 'still here', null],
    ]);
    assert.deepEqual([...skipped], []);
  });

  test('footnotes and endnotes come in as notes, with marks of the author\'s own', async () => {
    const { ir, skipped } = await docxToIR(fixture('word-footnotes.docx'));
    const { body, notes } = splitNotes(ir);
    const note = (n, extra) => run(REF, 0, { ...extra, [NOTE_KEY]: notes[n].id });
    assert.deepEqual(body.filter((b) => !b.table).map((b) => b.inlines), [
      [run('Bees dance'), note(0), run(' to talk'), note(3), run('.')],
      [run('Wasps do not'), note(1, { [MARK_KEY]: '*' }), run('.')],
      [run('The end')],
    ]);
    assert.deepEqual(body.find((b) => b.table).table.rows[0][0].blocks[0].inlines, [run('Ants'), note(2)]);
    assert.deepEqual(notes.map((n) => [n.label, ...n.blocks.map((b) => b.inlines)]), [
      ['1', [run('See '), run('Frisch', 0, { link: 'https://example.com/frisch' }), run('.')], [run('Chapter two.')]],
      ['*', [run('Mostly.')]],
      ['2', [run('Some species.')]],
      ['i', [run('At the back.')]],
    ]);
    assert.ok(notes.every((n) => n.blocks.every((b) => !splitNotes([b]).body[0].attrs)));
    assert.deepEqual([...skipped], []);
  });

  test('a format that was changed in a note comes in as a suggestion, also where the text above has none', async () => {
    const by = (id) => `w:id="${id}" w:author="Ada" w:date="2026-01-02T03:04:05Z"`;
    const ref = (id, was = '') => `<w:r><w:rPr><w:b/>${was}</w:rPr><w:footnoteReference w:id="${id}"/></w:r>`;
    const drawing = '<w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><a:graphic><a:graphicData><a:blip r:embed="none"/></a:graphicData></a:graphic></wp:inline></w:drawing>';
    const note = (id, run) => `<w:footnote w:id="${id}"><w:p><w:pPr><w:jc w:val="center"/><w:pPrChange ${by(id)}><w:pPr/></w:pPrChange></w:pPr><w:r>${run}</w:r></w:p></w:footnote>`;
    const { ir, skipped } = await docxToIR(docxOf(
      `<w:p><w:r><w:t>Ants</w:t></w:r>${ref(2, `<w:rPrChange ${by(1)}><w:rPr/></w:rPrChange>`)}${ref(3)}</w:p>`,
      {
        rels: '<Relationship Id="n" Type="x/footnotes" Target="footnotes.xml"/>',
        parts: [{ name: 'word/footnotes.xml', data: `<w:footnotes xmlns:w="w" xmlns:r="r" xmlns:a="a" xmlns:wp="wp">${note(2, '<w:t>small</w:t>')}${note(3, drawing)}</w:footnotes>` }],
      },
    ));
    assert.equal(skipped.has('changes'), false);
    const [ants, small, picture] = ir;
    assert.deepEqual(ants.inlines.map((r) => [r.text, r.marks, Object.keys(r.attrs ?? {})]), [['Ants', 0, []], [REF, BOLD, ['was-bold', NOTE_KEY]], [REF, BOLD, [NOTE_KEY]]]);
    for (const b of [small, picture]) assert.deepEqual([b.attrs.align, Object.keys(b.sug ?? {})], ['center', ['was-align']]);
  });

  // An equation as Word writes it: a font on every run and control character.
  const cambria = '<w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/><w:i/></w:rPr>';
  const ctrl = `<m:ctrlPr>${cambria}</m:ctrlPr>`;
  const mr = (s) => `<m:r>${cambria}<m:t>${s}</m:t></m:r>`;
  const me = (tag, parts, pr = '') => `<m:${tag}><m:${tag}Pr>${pr}${ctrl}</m:${tag}Pr>${Object.entries(parts).map(([n, x]) => `<m:${n}>${x}</m:${n}>`).join('')}</m:${tag}>`;
  const shown = (x, jc) => `<w:p><m:oMathPara>${jc ? `<m:oMathParaPr><m:jc m:val="${jc}"/></m:oMathParaPr>` : ''}<m:oMath>${x}</m:oMath></m:oMathPara></w:p>`;
  const quadratic = me('f', {
    num: mr('-b\u00b1') + me('rad', { deg: '', e: me('sSup', { e: mr('b'), sup: mr('2') }) + mr('-4ac') }, '<m:degHide m:val="1"/>'),
    den: mr('2a'),
  });

  test('equations Word wrote become formulas, and what is lost of them is counted', async () => {
    const read = async (...body) => {
      const { ir, skipped } = await docxToIR(docxOf(body.join('')));
      return [ir.map((b) => [words(b), b.attrs?.align ?? null]), Object.fromEntries(skipped)];
    };
    const sum = me('nary', { sub: mr('i=1'), sup: mr('n'), e: me('sSub', { e: mr('\u{1D44E}'), sub: mr('i') }) }, '<m:chr m:val="\u2211"/><m:limLoc m:val="undOvr"/>');
    const integral = me('nary', { sub: mr('R'), sup: '', e: mr('f') }, '<m:limLoc m:val="subSup"/><m:supHide m:val="1"/>');
    const set = `<m:d><m:dPr><m:begChr m:val="{"/><m:sepChr m:val=","/><m:endChr m:val="}"/>${ctrl}</m:dPr><m:e>${mr('\u03b1')}</m:e><m:e>${mr('\u03b1x')}</m:e></m:d>`;
    const limit = me('func', { fName: me('limLow', { e: mr('lim'), lim: mr('n\u2192\u221e') }), e: mr('n') });
    assert.deepEqual(await read(
      shown(mr('x=') + quadratic), shown(sum, 'left'), shown(integral, 'right'), shown(set, 'centerGroup'),
      shown(me('rad', { deg: mr('3'), e: mr('8') }) + me('acc', { e: mr('x') })), shown(limit),
    ), [[
      ['$$x=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}$$', 'center'], ['$$\\sum_{i=1}^na_i$$', null], ['$$\\int_Rf$$', 'right'],
      ['$$\\{\\alpha,{\\alpha}x\\}$$', 'center'], ['$${}^3\\sqrt{8}x\u0302$$', 'center'], ['$$lim_{n\\rightarrow\\infty} n$$', 'center'],
    ], {}]);

    // A system of equations is a formula for each, and a matrix one line.
    const array = `<m:eqArr><m:eqArrPr>${ctrl}</m:eqArrPr><m:e>${mr('x&amp;=1')}</m:e><m:e>${mr('y&amp;=2')}</m:e></m:eqArr>`;
    const row = (...cells) => `<m:mr>${cells.map((c) => `<m:e>${mr(c)}</m:e>`).join('')}</m:mr>`;
    const matrix = me('d', { e: `<m:m><m:mPr>${ctrl}</m:mPr>${row('a', 'b')}${row('c', 'd')}</m:m>` });
    assert.deepEqual(await read(shown(array), shown(matrix)), [[['$$x=1$$', 'center'], ['$$y=2$$', 'center'], ['$$(a, b; c, d)$$', 'center']], { equations: 1 }]);
  });

  test('an equation among words becomes text like them, and one set apart gets a line of its own', async () => {
    const r = (s) => `<w:r><w:t xml:space="preserve">${s}</w:t></w:r>`;
    const { ir, skipped } = await docxToIR(docxOf(
      `<w:p>${r('where ')}<m:oMath>${mr('x=')}${quadratic}${me('sSup', { e: mr('y'), sup: mr('2') })}</m:oMath>${r(' holds')}</w:p>
       <w:p>${r('Then')}<m:oMathPara><m:oMath>${mr('z')}</m:oMath></m:oMathPara>${r('follows')}</w:p>`));
    assert.deepEqual(ir.map((b) => b.inlines), [
      [run('where x=(-b\u00b1\u221a(b^(2)-4ac))/2ay'), run('2', SUP), run(' holds')], [run('Then')], [run('$$z$$')], [run('follows')],
    ]);
    assert.deepEqual([...skipped], [['equations', 1]]);
  });

  test('an equation someone added or took out is a suggestion, and one changed inside is as it is now', async () => {
    const who = 'w:id="1" w:author="Ada" w:date="2026-02-03T04:05:00Z"';
    const tracked = (op, s) => `<m:r><w:${op} ${who}>${cambria}</w:${op}><m:t>${s}</m:t></m:r>`;
    const reset = `<m:r><w:rPr><w:b/><w:rPrChange ${who}><w:rPr/></w:rPrChange></w:rPr><m:t>h</m:t></m:r>`;
    const { ir, skipped } = await docxToIR(docxOf([
      shown(tracked('ins', 'a') + tracked('ins', '+b')), shown(`<w:del ${who}>${mr('c')}</w:del>`),
      `<w:p><w:ins ${who}><m:oMathPara><m:oMath>${mr('d')}</m:oMath></m:oMathPara></w:ins></w:p>`,
      shown(mr('e') + tracked('ins', '+f') + tracked('del', '+g')),
      shown(reset), `<w:p><w:r><w:t>so:</w:t></w:r><m:oMath>${reset}</m:oMath></w:p>`,
    ].join('')));
    // As for a picture, the line an equation was put into stays without it.
    assert.deepEqual(ir.map((b) => [words(b), Object.keys(b.sug ?? {}).join()]), [
      ['$$a+b$$', 'ins'], ['', 'join'], ['$$c$$', 'del'], ['$$d$$', 'ins'], ['', 'join'], ['$$e+f$$', ''], ['$$h$$', ''], ['so:h', ''],
    ]);
    assert.deepEqual([...skipped], [['changes', 3], ['equations', 1]]);
  });

  test('a file that is no .docx, a bomb and an empty one', async () => {
    await assert.rejects(docxToIR(new TextEncoder().encode('PK')), DocxError);
    await assert.rejects(docxToIR(zipStore([{ name: 'a.txt', data: 'x' }])), DocxError);
    await assert.rejects(docxToIR(docxOf('<w:p>')), DocxError);
    const bomb = zipDeflate([{ name: 'word/document.xml', data: `<w:document><w:body>${' '.repeat(52e6)}</w:body></w:document>` }], 100);
    await assert.rejects(docxToIR(bomb), DocxError);
    assert.deepEqual((await docxToIR(docxOf('<w:p/>'))).ir, []);
  });
});

for (const { name, TpwEditor } of backends) {
  describe(`document export and import [${name}]`, () => {
    const ctxFor = (editor) => ({ editor, index: new ModelIndex(editor), author: 1, now: () => 7 });
    const viewFor = (editor) => ({
      editor,
      index: new ModelIndex(editor),
      focus() {},
      command(fn) {
        return !!fn({ editor, index: this.index, author: 1, time: 7, now: () => 7 }, 0, 0);
      },
    });
    const kinds = (editor) => editor.blocks(0, editor.blockCount()).map((b) => [b.kind, b.depth, b.text]);

    test('opening a file takes time in step with its length', () => {
      const open = (n) => {
        const ir = Array.from({ length: n }, (_, i) => ({
          kind: P,
          inlines: [run('plain text '), run('bold', BOLD), run(` coloured ${i}`, 0, { color: '#cc0000', font: 'Georgia' })],
        }));
        const ed = new TpwEditor();
        ed.load('', 0);
        const from = performance.now();
        importIR(viewFor(ed), ir, { replace: true });
        assert.equal(ed.blockCount(), n);
        return performance.now() - from;
      };
      open(200);
      const small = open(1000);
      assert.ok(open(6000) < small * 12 + 300);
    });

    test('a link on a picture goes out and comes back', async () => {
      const link = 'https://example.com/a?b=1&c=2';
      const doc = [{ kind: P, inlines: [], image: { src: PNG, alt: 'dot', link } }, { kind: P, inlines: [], image: { src: PNG, alt: 'dot', width: 40, link } }, blk(P, 'end')];
      const ed = new TpwEditor();
      ed.load('', 0);
      importIR(viewFor(ed), doc, { replace: true });
      const ir = documentIR(new ModelIndex(ed));
      assert.deepEqual(ir.map((b) => b.image), doc.map((b) => b.image));
      const html = irToHtmlDocument(ir);
      assert.match(html, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=2"><img [^>]*><\/a>/);
      const back = [
        importTextToIR('a.html', html, parseHtml),
        importTextToIR('a.md', irToMarkdown(ir), parseHtml),
        (await docxToIR(irToDocx(ir))).ir,
      ];
      for (const blocks of back) assert.deepEqual(blocks.filter((b) => b.image).map((b) => b.image.link), [link, link]);
    });

    test('whole-document IR carries kinds, marks and tables', () => {
      const ed = new TpwEditor();
      ed.load('x', 0);
      const view = viewFor(ed);
      importIR(view, importTextToIR('a.md', '# T\n\ntext **b**\n\n- i\n\n| a | b |\n| - | - |\n| 1 | 2 |\n', parseHtml), { replace: true });
      const ir = documentIR(new ModelIndex(ed));
      const md = irToMarkdown(ir);
      assert.match(md, /^# T\n\ntext \*\*b\*\*\n\n- i\n\n\| a \| b \|\n\| --- \| --- \|\n\| 1 \| 2 \|\n/);
      assert.match(irToHtmlDocument(ir), /<table/);
      const docx = unzipStore(irToDocx(ir));
      assertWellFormed(text(docx, 'word/document.xml'), 'document');
      assert.match(text(docx, 'word/document.xml'), /<w:tbl>/);
    });

    test('importing replaces the document in one undo step', () => {
      const ed = new TpwEditor();
      ed.load('first\nsecond\nthird', 0);
      const before = JSON.stringify(kinds(ed));
      const ok = importIR(viewFor(ed), importTextToIR('n.md', '## New\n\n- a\n- b\n\npara', parseHtml), { replace: true });
      assert.ok(ok);
      assert.match(ed.textContent(0, ed.len()), /New/);
      assert.ok(!/first/.test(ed.textContent(0, ed.len())));
      ed.undo();
      // The mock does not undo block kind changes (see its file header).
      if (name === 'wasm') assert.equal(JSON.stringify(kinds(ed)), before, 'one undo restores everything');
      else assert.equal(ed.textContent(0, ed.len()).replace(/\n/g, ''), 'firstsecondthird');
    });

    test('opening a file leaves nothing of what was suggested in the old one', () => {
      const V = 't0:1:rs';
      for (const doc of ['one two\nnext\n', `![i](${PNG})`]) {
        const ed = new TpwEditor();
        ed.load(doc, 0);
        const last = ed.blocks(ed.blockCount() - 1, ed.blockCount())[0];
        for (const op of doc.startsWith('!') ? ['ins', 'del'] : ['split', 'join']) ed.setBlockAttr(last.pos, last.pos, op, V, 1, 0);
        importIR(viewFor(ed), importTextToIR('n.md', 'Fresh\n\nsecond\n', parseHtml), { replace: true });
        assert.deepEqual(ed.blocks(0, ed.blockCount()).map((b) => [b.text, b.attrs ?? {}]), [['Fresh', {}], ['second', {}]]);
      }
    });

    test('the first paragraph of an opened file does not become the heading or bullet the old one began with', () => {
      for (const kind of [H1, BULLET, QUOTE]) {
        for (const old of ['', 'old\nmore']) {
          for (const lines of ['one', 'one\n\ntwo']) {
            const ed = new TpwEditor();
            ed.load(old, 0);
            ed.setBlockKind(0, 0, kind, 1, 0);
            ed.setBlockAttr(0, 0, 'align', 'center', 1, 0);
            importIR(viewFor(ed), importTextToIR('n.md', lines, parseHtml), { replace: true });
            assert.deepEqual(ed.blocks(0, ed.blockCount()).map((b) => [b.kind, b.text, b.attrs ?? {}]), lines.split('\n\n').map((t) => [P, t, {}]), `${kind} ${old}`);
          }
        }
      }
    });

    test('html import keeps structure; table-first documents are replaced, not flattened', () => {
      const ed = new TpwEditor();
      ed.load('x', 0);
      const view = viewFor(ed);
      importIR(view, importTextToIR('t.md', '| a | b |\n| - | - |\n| 1 | 2 |\n\nafter', parseHtml), { replace: true });
      assert.ok(ed.blocks(0, ed.blockCount()).some((b) => b.kind === TABLE));
      importIR(view, importTextToIR('h.html', '<h2>Second</h2><p>body <em>it</em></p>', parseHtml), { replace: true });
      const all = ed.blocks(0, ed.blockCount());
      assert.ok(!all.some((b) => b.kind === TABLE), 'old table gone');
      assert.equal(all[0].kind, H2);
      assert.equal(all[0].text, 'Second');
    });

    test('a picture that is still on its way to the storage is a name in every file', () => {
      const editor = new TpwEditor();
      editor.load('one\n![shot](tpw-upload:abc12_3 =40)\ntwo', 0);
      const ir = documentIR(new ModelIndex(editor));
      const docx = text(unzipStore(irToDocx(ir)), 'word/document.xml');
      for (const file of [irToHtmlDocument(ir), irToMarkdown(ir), docx]) {
        assert.match(file, /shot/);
        assert.doesNotMatch(file, /tpw-upload|!\[/);
      }
      const back = parseClipboardHtml(irToClipboardHtml(ir), parseHtml);
      assert.deepEqual(back.map((x) => x.image?.src), [undefined, 'tpw-upload:abc12_3', undefined]);
    });

    test('a picture someone put in an empty paragraph leaves that paragraph when it is rejected', async () => {
      const who = 'w:author="Ada" w:date="2026-02-03T04:05:00Z"';
      const pic = `<w:ins ${who}>${pictureOf('r:embed="i"')}</w:ins>`;
      const { ir } = await docxToIR(docxOf(`${para('top')}<w:p>${pic}</w:p>${para('mid')}
        <w:p><w:pPr><w:rPr><w:ins ${who}/></w:rPr></w:pPr>${pic}</w:p>${para('end')}`, {
        rels: '<Relationship Id="i" Target="media/a.png"/>',
        parts: [{ name: 'word/media/a.png', data: Uint8Array.from(atob(PNG.split(',')[1]), (c) => c.charCodeAt(0)) }],
      }));
      const said = (blocks) => blocks.map((b) => [b.image ? 'image' : words(b), Object.keys(b.sug ?? {}).join()]);
      const doc = [['top', ''], ['image', 'ins'], ['', 'join'], ['mid', ''], ['image', 'ins'], ['end', '']];
      assert.deepEqual(said(ir), doc);
      const again = await docxToIR(irToDocx(ir));
      assert.deepEqual(said(again.ir), doc, 'the same in a file of ours');
      for (const [accept, left] of [[false, ['top', '', 'mid', 'end']], [true, ['top', 'image', 'mid', 'image', 'end']]]) {
        const ed = new TpwEditor();
        ed.load('x', 0);
        importIR(viewFor(ed), ir, { replace: true });
        (accept ? acceptAll : rejectAll)({ editor: ed, index: new ModelIndex(ed), author: 1, now: () => 0 });
        assert.deepEqual(said(documentIR(new ModelIndex(ed))).map((b) => b[0]), left);
      }
    });

    // The demo's document, its sample picture swapped for one Word can show.
    const demoIR = () => {
      const ed = new TpwEditor();
      seed(ed);
      seedFormatting(ed);
      const ir = documentIR(new ModelIndex(ed));
      for (const b of ir) if (b.image) b.image = { src: PNG, alt: 'sample', width: 200 };
      return ir;
    };
    const cellShape = (c) => (c.covered ? 'covered' : [c.attrs ?? null, c.blocks.map(blockShape)]);
    const blockShape = (b) => {
      if (b.image) return ['image', b.image, b.attrs ?? null];
      if (b.table) return ['table', b.table.dir ?? 'ltr', b.table.headerrow ?? false, b.table.colwidths ?? null, b.table.rows.map((r) => r.map(cellShape))];
      return [b.kind, b.attrs ?? {}, b.inlines.map((r) => [r.text, r.marks, r.attrs ?? null])];
    };

    test('the demo document comes back from .docx as it was', async () => {
      const ir = demoIR();
      const table = ir.find((b) => b.table).table;
      table.headerrow = true;
      const file = new File([irToDocx(ir)], 'demo.docx');
      const { ir: back, skipped } = await importFileToIR(file);
      assert.equal(skipped.size, 0);
      assert.deepEqual(back.map(blockShape), ir.map(blockShape));
      // And through the model.
      const ed = new TpwEditor();
      ed.load('x', 0);
      importIR(viewFor(ed), back, { replace: true });
      assert.deepEqual(documentIR(new ModelIndex(ed)).map(blockShape), ir.map(blockShape));
    });

    test('what is suggested comes back from an HTML and from a Word file', async () => {
      const V = (n, author = 1) => `s${n}:${author}:${(1767225600000 + n * 60000).toString(36)}`;
      const cell = (...blocks) => ({ blocks });
      const table = (sug) => ({ kind: TABLE, inlines: [], table: { rows: [[cell(blk(P, 'c1')), cell(blk(P, 'c2'))]], sug } });
      const picture = (sug) => ({ kind: P, inlines: [], image: { src: PNG, alt: 'i' }, ...(sug ? { sug } : {}) });
      const doc = [
        { kind: P, inlines: [run('one '), run('new', BOLD, { ins: V(1) }), run('old', 0, { del: V(1) }), run('both', 0, { ins: V(2), del: V(3, 2) }), run(' two')] },
        { ...blk(P, 'after a suggested Enter'), sug: { split: V(4) } },
        { ...blk(P, 'going up'), sug: { join: V(5) } },
        picture({ ins: V(6) }),
        blk(P, 'between'),
        picture({ del: V(7) }),
        picture(),
        blk(H1, 'plain'),
        table({ ins: V(8) }),
        blk(P, 'text'),
        table({ del: V(9, 2) }),
        blk(P, 'text'),
        { kind: P, inlines: [run('pasted ahead', 0, { ins: V(10) })], sug: { ins: V(10) } },
        { ...blk(P, '$$x^2$$'), sug: { ins: V(13) } },
        { ...blk(P, '$$y$$'), sug: { del: V(14) } },
        blk(BULLET, 'item'),
        { ...blk(BULLET, 'split item'), sug: { split: V(11) } },
        { ...blk(CODE, 'code'), sug: { split: V(12) } },
        blk(P, 'last'),
      ];
      const ed = new TpwEditor();
      ed.load('x', 0);
      importIR(viewFor(ed), doc, { replace: true });
      const exported = () => documentIR(new ModelIndex(ed), { suggestions: 'keep' });
      const said = (ir) => ir.map((b) => [b.image ? 'image' : b.table ? 'table' : words(b), b.inlines.map((r) => [r.text, r.attrs ?? null]), b.sug ?? b.table?.sug ?? null]);
      assert.deepEqual(said(exported()), said(doc));

      importIR(viewFor(ed), importTextToIR('a.html', irToHtmlDocument(exported()), parseHtml), { replace: true });
      assert.deepEqual(said(exported()), said(doc));

      // Word numbers its changes its own way.
      const { ir, skipped } = await docxToIR(irToDocx(exported(), { authorName: (id) => `Author ${id}` }));
      assert.equal(skipped.size, 0);
      importIR(viewFor(ed), ir, { replace: true });
      const ids = new Map();
      const back = JSON.parse(JSON.stringify(said(exported())), (_, v) => {
        if (typeof v !== 'string' || !suggestionValid(v)) return v;
        const [id, author, time] = v.split(':');
        if (!ids.has(id)) ids.set(id, `s${(parseInt(time, 36) - 1767225600000) / 60000}`);
        return [ids.get(id), author, time].join(':');
      });
      assert.deepEqual(back, JSON.parse(JSON.stringify(said(doc))));
      assert.equal(ids.size, 14);
    });

    test('suggested rows and columns come back from an HTML and from a Word file', async () => {
      const at = (n) => 1767225600000 + n * 60000;
      const V = (n, author = 1) => `s${n}:${author}:${at(n).toString(36)}`;
      const ed = new TpwEditor();
      ed.load('x', 0);
      const cell = (text, sug) => ({ blocks: [blk(P, text)], ...(sug && { sug }) });
      const [added, struck] = [{ ins: V(1) }, { del: V(2, 2) }];
      const doc = [
        blk(P, 'above'),
        {
          kind: TABLE,
          inlines: [],
          table: {
            rows: [
              [cell('a1'), cell('a2', added), cell('a3', added), cell('a4', struck)],
              [cell('b1'), cell('b2', added), cell('b3', added), cell('b4', struck)],
              [cell('c1'), cell('c2', added), cell('c3', added), cell('c4', struck)],
              [cell('d1'), cell('d2', added), cell('d3', added), cell('d4', struck)],
            ],
            rowSug: [null, { ins: V(3, 2) }, { ins: V(3, 2), del: V(4) }, { del: V(5, 2) }],
          },
        },
        blk(P, 'below'),
      ];
      importIR(viewFor(ed), doc, { replace: true });
      const exported = () => documentIR(new ModelIndex(ed), { suggestions: 'keep' });
      const said = (ir) => {
        const { table } = ir[1];
        return [table.rowSug ?? null, table.rows.map((row) => row.map((c) => [c.blocks.map(words), c.sug ?? null]))];
      };
      assert.deepEqual(said(exported()), said(doc));
      importIR(viewFor(ed), importTextToIR('a.html', irToHtmlDocument(exported()), parseHtml), { replace: true });
      assert.deepEqual(said(exported()), said(doc));

      const docx = irToDocx(exported(), { authorName: (id) => `Author ${id}` });
      const { ir, skipped } = await docxToIR(docx);
      assert.equal(skipped.size, 0);
      importIR(viewFor(ed), ir, { replace: true });
      const ids = new Map();
      const back = JSON.parse(JSON.stringify(said(exported())), (_, v) => {
        if (typeof v !== 'string' || !suggestionValid(v)) return v;
        const [id, author, time] = v.split(':');
        if (!ids.has(id)) ids.set(id, `s${(parseInt(time, 36) - at(0)) / 60000}`);
        return [ids.get(id), author, time].join(':');
      });
      assert.deepEqual(back, said(doc));
      assert.equal(ids.size, 5);
      // A page someone else wrote says nothing about suggestions here.
      const page = `<table><tr data-tpw-ins="${V(1)}"><td data-tpw-del="${V(2)}">x</td></tr></table>`;
      const { table } = importTextToIR('b.html', page, parseHtml).find((b) => b.table);
      assert.deepEqual([table.rowSug, table.rows[0][0].sug], [undefined, undefined]);
    });

    test('a suggested header row comes back from an HTML and from a Word file', async () => {
      const time = 1767225600000;
      for (const [now, was] of [[true, ''], [false, ':true']]) {
        const record = `s1:2:${time.toString(36)}`;
        const ed = new TpwEditor();
        ed.load('x', 0);
        const rows = ['a', 'b'].map((text) => [{ blocks: [blk(P, text)] }]);
        const table = { rows, ...(now && { headerrow: true }), sug: { 'was-headerrow': record + was } };
        importIR(viewFor(ed), [{ kind: TABLE, inlines: [], table }, blk(P, 'below')], { replace: true });
        const exported = () => documentIR(new ModelIndex(ed), { suggestions: 'keep' });
        const said = () => {
          const { headerrow, sug } = exported().find((b) => b.table).table;
          return [headerrow, sug];
        };
        const want = [now || undefined, table.sug];
        assert.deepEqual(said(), want);
        const html = irToHtmlDocument(exported());
        importIR(viewFor(ed), importTextToIR('a.html', html, parseHtml), { replace: true });
        assert.deepEqual(said(), want);
        const docx = irToDocx(exported(), { authorName: (id) => `Author ${id}` });
        const { ir, skipped } = await docxToIR(docx);
        assert.equal(skipped.size, 0);
        importIR(viewFor(ed), ir, { replace: true });
        const [headerrow, { 'was-headerrow': back }] = said();
        assert.deepEqual([headerrow, back.replace(/^[^:]+/, 's1')], [want[0], record + was]);
      }
      const row = '<w:tr><w:trPr><w:tblHeader/><w:trPrChange w:id="1" w:author="Ada"><w:trPr/></w:trPrChange></w:trPr><w:tc><w:p/></w:tc></w:tr>';
      const { ir } = await docxToIR(docxOf(`<w:tbl>${row}</w:tbl>`));
      assert.match(ir.find((b) => b.table).table.sug['was-headerrow'], /^[^:]+:\d+:[^:]+$/);
    });

    test('comments, formulas, suggested text and suggested formats in the same places all come back from a Word file', async () => {
      const T = Date.parse('2026-01-01T00:00:00Z');
      const V = (n, author = 1) => `s${n}:${author}:${(T + n * 60000).toString(36)}`;
      const threads = ['c1', 'c2'].map((id) => ({ id, author: { id: 'u', name: 'Ada' }, text: id, time: T, resolved: false, replies: [] }));
      const on = (comment, attrs) => ({ comment, ...attrs });
      // Word has one range for c2, so the formulas in it have the comment too.
      const formula = (tex, more, comment = 'c2') => ({ kind: P, inlines: [run(`$$${tex}$$`, 0, comment && on(comment))], ...more });
      const ed = new TpwEditor();
      ed.load('x', 0);
      // A cell of the mock is one line, which a paste gives no format of its own.
      const flat = new ModelIndex(ed).model === 'newline';
      const cell = ({ kind, inlines, ...own }) => ({ blocks: [{ kind, inlines, ...(!flat && own) }] });
      const doc = [
        {
          kind: H1,
          inlines: [run('A '), run('title', BOLD, on('c1', { 'was-bold': V(1) })), run(' new', BOLD, on('c1', { ins: V(2, 2) })), run(' old', 0, on('c1', { del: V(3) }))],
          attrs: { align: 'center' },
          sug: { 'was-kind': `${V(4)}:${P}`, 'was-align': V(4) },
        },
        { kind: P, inlines: [run('x', BOLD, on('c1', { 'was-bold': V(5), del: V(6, 2) })), run('y', BOLD | ITALIC, on('c1 c2', { 'was-bold': V(5), ins: V(6, 2) })), run(' z', 0, on('c2'))] },
        formula('x^2', { attrs: { align: 'center' }, sug: { ins: V(7, 2), 'was-align': V(8) } }),
        { kind: P, inlines: [run('between', 0, on('c2', { ins: V(9) }))], sug: { 'was-kind': `${V(10)}:${H1}` } },
        formula('a+b', { sug: { 'was-kind': `${V(11)}:${H2}` } }),
        formula('a+c', { sug: { 'was-kind': `${V(12)}:${TASK}`, 'was-checked': `${V(12)}:true` } }),
        { kind: H1, inlines: [run('$$d$$', 0, on('c2'))], sug: { 'was-kind': `${V(13)}:${P}` } },
        { kind: ORDERED, inlines: [run('first', 0, on('c2'))] },
        formula('e', { sug: { 'was-kind': `${V(14)}:${ORDERED}` } }),
        { kind: CODE, inlines: [run('let ', 0, on('c2')), run('a', 0, on('c2', { ins: V(15, 2) }))], attrs: { lang: 'js' }, sug: { 'was-lang': `${V(16)}:python` } },
        { kind: P, inlines: [run('was code', 0, on('c2'))], sug: { 'was-kind': `${V(17)}:${CODE}`, 'was-lang': `${V(17)}:js` } },
        { kind: TASK, inlines: [run('do', BOLD, on('c2', { 'was-bold': V(18) })), run(' it', 0, on('c2', { ins: V(19, 2) }))], attrs: { checked: 'true' }, sug: { 'was-checked': V(20) } },
        {
          kind: TABLE,
          inlines: [],
          table: {
            rows: [[
              cell({ kind: P, inlines: [run('q', BOLD, on('c2', { 'was-bold': V(21) })), run('r', 0, { ins: V(22, 2) })], attrs: { align: 'right' }, sug: { 'was-align': V(23) } }),
              cell(formula('y', { attrs: { align: 'right' }, sug: { 'was-align': V(24) } }, null)),
            ]],
          },
        },
        blk(P, 'end'),
      ];
      const read = () => documentIR(new ModelIndex(ed), { suggestions: 'keep', comments: true });
      // Word numbers changes and comments its own way: a change is known by
      // its minute here, and a comment by its text.
      const said = (ir, comments) => {
        const block = (b) => (b.table ? b.table.rows.flat().map((c) => c.blocks.map(block)) : [b.kind, b.attrs ?? {}, b.sug ?? {}, b.inlines.map((r) => [r.text, r.marks, r.attrs ?? {}])]);
        return JSON.parse(JSON.stringify(ir.map(block)), (key, v) => {
          if (key === 'comment') return v.split(' ').map((id) => comments.find((c) => c.id === id).text).sort().join(' ');
          const m = typeof v === 'string' && /^\w+:(\d+):([0-9a-z]{8})(:.*)?$/.exec(v);
          return m ? `s${(parseInt(m[2], 36) - T) / 60000}:${m[1]}${m[3] ?? ''}` : v;
        });
      };
      importIR(viewFor(ed), doc, { replace: true });
      assert.deepEqual(said(read(), threads), said(doc, threads));
      const file = irToDocx(read(), { comments: (id) => threads.find((c) => c.id === id) ?? null });
      const xml = text(unzipStore(file), 'word/document.xml');
      assertWellFormed(xml, 'document.xml');
      assertInOrder(xml);
      const tags = { 'w:commentRangeStart': 2, 'w:commentRangeEnd': 2, 'm:oMathPara': 5, 'w:rPrChange': 5, 'w:pPrChange': flat ? 9 : 11 };
      for (const [tag, n] of Object.entries(tags)) assert.equal(xml.split(new RegExp(`<${tag}[ >]`)).length - 1, n, tag);

      const back = await docxToIR(file, { comments: true });
      assert.deepEqual([...back.skipped], []);
      importIR(viewFor(ed), back.ir, { replace: true });
      assert.deepEqual(said(read(), back.comments), said(doc, threads));
      rejectAll({ editor: ed, index: new ModelIndex(ed), author: 1, now: () => 0 });
      assert.deepEqual(read().filter((b) => b.kind !== P && !b.table).map((b) => [b.kind, b.attrs ?? {}, words(b)]), [
        [H1, {}, ''], [H2, {}, '$$a+b$$'], [TASK, { checked: 'true' }, '$$a+c$$'], [ORDERED, {}, 'first'], [ORDERED, {}, '$$e$$'],
        [CODE, { lang: 'python' }, 'let '], [CODE, { lang: 'js' }, 'was code'], [TASK, {}, 'do'],
      ]);
    });

    test('comments come back from a Word file as they were, and stay out of the other types', async () => {
      const T = Date.parse('2026-02-03T04:05:06Z');
      const by = (n) => ({ id: `u${n}`, name: ['Ada Lovelace', 'J\u00f6rg <&> "Q"'][n] });
      const threads = [
        { id: 'one', author: by(0), text: 'two lines\nof it', time: T, resolved: false, replies: [{ id: 'r1', author: by(1), text: 'a <reply> & more', time: T + 60000 }] },
        { id: 'two', author: by(1), text: 'done with', time: T + 1000, resolved: true, replies: [{ id: 'r2', author: by(0), text: 'yes', time: 0 }] },
        { id: 'item', author: by(1), text: 'on what is suggested', time: T, resolved: false, replies: [] },
        { id: 'cell', author: by(0), text: 'in a cell', time: T, resolved: false, replies: [] },
        { id: 'gone', author: by(0), text: 'its text was deleted', time: T, resolved: false, replies: [] },
      ];
      const V = 's1:1:rs';
      const on = (text, comment, more) => run(text, 0, { ...more, comment });
      const doc = [
        { kind: H1, inlines: [run('A '), on('title', 'one')] },
        { kind: P, inlines: [on('all of it, ', 'one'), on('both', 'one two'), on(' linked', 'two', { link: 'https://example.com/' }), run(' plain')] },
        { kind: BULLET, inlines: [run('item '), on('struck', 'item unknown', { del: V }), on('put in', 'item unknown', { ins: V })] },
        { kind: TABLE, inlines: [], table: { rows: [[{ blocks: [blk(P, 'a')] }, { blocks: [{ kind: P, inlines: [on('b', 'cell')] }] }]] } },
        blk(P, 'end'),
      ];
      const ed = new TpwEditor();
      ed.load('x', 0);
      importIR(viewFor(ed), doc, { replace: true });
      const ir = documentIR(new ModelIndex(ed), { suggestions: 'keep', comments: true });
      const file = irToDocx(ir, { comments: (id) => threads.find((c) => c.id === id) ?? null, authorName: () => 'Ada' });
      const z = unzipStore(file);
      for (const [part, xml] of z) if (part.endsWith('.xml')) assertWellFormed(dec.decode(xml), part);
      const xml = text(z, 'word/document.xml');
      const ids = (tag) => [...xml.matchAll(new RegExp(`<w:${tag} w:id="(\\d+)"/>`, 'g'))].map((m) => m[1]).sort().join('');
      assert.deepEqual([ids('commentRangeStart'), ids('commentRangeEnd'), ids('commentReference')], ['012345', '012345', '012345'], 'each opened and closed once');
      assert.equal([...text(z, 'word/comments.xml').matchAll(/<w:comment /g)].length, 6);
      assert.match(text(z, 'word/commentsExtended.xml'), /w15:paraId="10000001" w15:paraIdParent="10000000" w15:done="0"/);

      const back = await docxToIR(file, { comments: true });
      assert.equal(back.skipped.size, 0);
      const plain = (c) => ({ author: c.author.name ?? c.author, text: c.text, time: Math.floor(c.time / 1000) * 1000 });
      const said = (list) => list.map((c) => ({ ...plain(c), resolved: c.resolved, replies: c.replies.map(plain) }));
      assert.deepEqual(said(back.comments), said(threads.slice(0, 4)));
      const known = new Map(back.comments.map((c, i) => [c.id, threads[i].id]));
      const again = new TpwEditor();
      again.load('x', 0);
      importIR(viewFor(again), back.ir, { replace: true });
      const spots = (e) => documentIR(new ModelIndex(e), { comments: true }).flatMap((b) => (b.table ? b.table.rows.flat().flatMap((c) => c.blocks) : [b]))
        .map((b) => b.inlines.map((r) => [r.text, r.attrs?.comment?.split(' ').map((id) => known.get(id) ?? id).filter((id) => id !== 'unknown').join(' ') ?? '']));
      assert.deepEqual(spots(again), spots(ed));

      for (const other of [irToHtmlDocument(documentIR(new ModelIndex(ed))), irToMarkdown(documentIR(new ModelIndex(ed)))]) assert.doesNotMatch(other, /comment|unknown|two lines/);
      const none = unzipStore(irToDocx(ir));
      assert.ok(!none.has('word/comments.xml') && !/comment/i.test(text(none, 'word/document.xml')), 'an anchor alone is no comment');
    });

    // What text looks like that was dragged elsewhere while suggesting: struck
    // where it was and added where it is, by one person in one moment.
    const at = (n) => (1767225600000 + n * 60000).toString(36);
    const [gone, came] = [`g1:1:${at(0)}`, `c1:1:${at(0)}`];
    const p = (inlines, sug) => ({ kind: P, inlines: inlines.map((x) => (Array.isArray(x) ? run(x[0], x[2] ?? 0, x[1]) : run(x))), ...(sug && { sug }) });
    const MOVED = {
      words: [[p(['hello ', ['big ', { del: gone }], 'old world']), p(['next ', ['big ', { ins: came }], 'paragraph']), p(['end'])], 2],
      'words in two formats': [[p([['a', { del: gone }], ['b', { del: gone }, BOLD], 'c']), p(['d', ['a', { ins: came }], ['b', { ins: came }, BOLD]])], 4],
      'a paragraph': [[p(['one']), p([['two moves', { del: gone }]]), p(['three'], { join: gone }), p([['two moves', { ins: came }]], { ins: came }), p(['four'])], 4],
      'a paragraph, up': [[p(['one']), p([['three moves', { ins: came }]], { ins: came }), p(['two']), p([['three moves', { del: gone }]]), p(['four'], { join: gone })], 4],
      'the end of one and the start of the next': [[
        p(['one']), p(['two ', ['moves', { del: gone }]]), p([['three', { del: gone }], ' too'], { join: gone }), p(['fi', ['moves', { ins: came }]]), p([['three', { ins: came }], 've'], { split: came }),
      ], 6],
      'words into a cell': [[p([['big ', { del: gone }], 'world']), { kind: TABLE, inlines: [], table: { rows: [[{ blocks: [p([['big ', { ins: came }], 'cell'])] }]] } }, p(['end'])], 2],
      // The times differ, so only the words say that they are the same.
      'a sentence that was cut and pasted': [[p([['It was the best. ', { del: gone }], 'So it was.']), p(['Then. ', ['It was the best. ', { ins: `c1:1:${at(3)}` }]])], 2],
    };
    const MOVES = /<w:move(?:From|To)[ >]/g;

    test('text that was moved goes to a Word file as moved, and is right whichever way it is answered', async () => {
      for (const [label, [doc, tracked]] of Object.entries(MOVED)) {
        const ed = new TpwEditor();
        const show = (ir) => {
          ed.load('x', 0);
          importIR(viewFor(ed), ir, { replace: true });
          return documentIR(new ModelIndex(ed), { suggestions: 'keep' });
        };
        const flat = (ir) => ir.flatMap((b) => (b.table ? b.table.rows.flat().flatMap((c) => c.blocks) : [b]));
        const answered = (ir, answer) => {
          show(ir);
          answer({ editor: ed, index: new ModelIndex(ed), author: 1, now: () => 0 });
          return flat(documentIR(new ModelIndex(ed), { suggestions: 'keep' })).map((b) => [b.inlines.map((r) => [r.text, r.marks]), b.sug ?? null]);
        };
        const kept = show(doc);
        const file = irToDocx(kept);
        const xml = text(unzipStore(file), 'word/document.xml');
        assertWellFormed(xml, label);
        assertInOrder(xml);
        assert.equal(xml.match(MOVES)?.length, tracked, label);
        for (const end of ['From', 'To']) {
          const [start, name] = new RegExp(`<w:move${end}RangeStart w:id="\\d+" w:name="([^"]+)" w:author="[^"]+" w:date="[^"]+"/>`).exec(xml) ?? [];
          assert.equal(name, 'move1', `${label}: ${end}`);
          const id = /w:id="(\d+)"/.exec(start)[1];
          assert.equal(xml.split(`<w:move${end}RangeEnd w:id="${id}"/>`).length, 2, label);
          // The mark of a paragraph is at its end, though the file has it first.
          const ends = xml.replace(/<w:p><w:pPr>((?:(?!<\/w:p>).)*?)<\/w:pPr>(.*?)<\/w:p>/g, '<w:p>$2<w:pPr>$1</w:pPr></w:p>');
          const inside = ends.slice(ends.indexOf(start), ends.indexOf(`<w:move${end}RangeEnd`));
          assert.equal(inside.match(new RegExp(`<w:move${end}[ >]`, 'g')).length, xml.match(new RegExp(`<w:move${end}[ >]`, 'g')).length, `${label}: all of it is in its range`);
        }
        const { ir, skipped } = await docxToIR(file);
        assert.equal(skipped.size, 0, label);
        for (const answer of [acceptAll, rejectAll]) assert.deepEqual(answered(ir, answer), answered(kept, answer), `${label}: ${answer.name}`);
        const ids = (blocks) => new Set(flat(show(blocks)).flatMap((b) => [...Object.values(b.sug ?? {}), ...b.inlines.flatMap((r) => [r.attrs?.ins, r.attrs?.del])]).filter(Boolean).map((v) => v.split(':')[0])).size;
        assert.equal(ids(ir), 2, `${label}: as it was`);
      }
    });

    test('text that is not quite the same is no move in a Word file', async () => {
      const other = `o1:2:${at(0)}`;
      const plain = {
        'typed over': [p(['a ', ['cat', { del: gone }], ['cat', { ins: came }], ' b'])],
        'worked on since': [p([['big ', { del: gone }], 'a']), p(['b ', ['bigger ', { ins: came }]])],
        'half of it struck by someone else': [p([['big old ', { del: gone }], 'a']), p(['b ', ['big ', { ins: came }], ['old ', { ins: came, del: other }]])],
        'by two people': [p([['big old dog ', { del: gone }], 'a']), p(['b ', ['big old dog ', { ins: other }]])],
        'one word at another time': [p([['the ', { del: gone }], 'a']), p(['b ', ['the ', { ins: `c1:1:${at(3)}` }]])],
        'with a link of its own': [p([['big ', { 'was-link': gone, link: 'https://example.com/' }], 'a']), p(['b ', ['big ', { ins: came }]])],
      };
      for (const [label, doc] of Object.entries(plain)) assert.doesNotMatch(text(unzipStore(irToDocx(doc)), 'word/document.xml'), /<w:move/, label);
    });

    // The editor has no table in a cell. Its rows come in as lines, and what
    // was suggested about them has to be about those lines then. A cell of the
    // mock is one line.
    test('suggested rows and columns of a table in a cell of a Word file are suggested lines', { skip: name === 'mock' }, async () => {
      const change = (tag, who) => `<w:${tag} w:id="1" w:author="${who}" w:date="2026-01-01T00:00:00Z"/>`;
      const line = (words) => `<w:p>${words ? `<w:r><w:t>${words}</w:t></w:r>` : ''}</w:p>`;
      const tr = (cells, trPr = '', tcPr = []) => `<w:tr><w:trPr>${trPr}</w:trPr>${cells.map((c, i) => `<w:tc><w:tcPr>${tcPr[i] ?? ''}</w:tcPr>${line(c)}</w:tc>`).join('')}</w:tr>`;
      const [ins, del] = [change('ins', 'Ada'), change('del', 'Ada')];
      const NESTED = {
        'a new row': [[tr(['a', 'b']), tr(['c', 'd'], ins), tr(['e', 'f'])], ['a\tb', 'c\td', 'e\tf'], ['a\tb', 'e\tf']],
        'a new last row': [[tr(['a', 'b']), tr(['c', 'd'], ins)], ['a\tb', 'c\td'], ['a\tb']],
        'a struck first row': [[tr(['a', 'b'], del), tr(['c', 'd'])], ['c\td'], ['a\tb', 'c\td']],
        'struck rows at the end': [[tr(['a', 'b']), tr(['c', 'd'], del), tr(['e', 'f'], del)], ['a\tb'], ['a\tb', 'c\td', 'e\tf']],
        'rows of one cell': [[tr(['a']), tr(['b'], del), tr(['c'], ins)], ['a', 'c'], ['a', 'b']],
        'a new and a struck column': [
          [tr(['a', 'b', 'c'], '', ['', change('cellIns', 'Ada'), change('cellDel', 'Ada')]), tr(['d', 'e', 'f'], '', ['', change('cellIns', 'Ada'), change('cellDel', 'Ada')])],
          ['a\tb', 'd\te'], ['a\tc', 'd\tf']],
        'a new table': [[tr(['a', 'b'], ins), tr(['c', 'd'], ins)], ['a\tb', 'c\td'], []],
      };
      for (const [label, [rows, accepted, rejected]] of Object.entries(NESTED)) {
        const file = zipStore([{
          name: 'word/document.xml',
          data: `<w:document xmlns:w="w"><w:body>${line('above')}<w:tbl><w:tr><w:tc><w:tbl>${rows.join('')}</w:tbl>${line('')}</w:tc><w:tc>${line('beside')}</w:tc></w:tr></w:tbl>${line('below')}</w:body></w:document>`,
        }]);
        const { ir, skipped } = await docxToIR(file);
        assert.deepEqual([...skipped], [['nestedTables', 1]], label);
        for (const [answer, want] of [[acceptAll, accepted], [rejectAll, rejected]]) {
          const ed = new TpwEditor();
          ed.load('x', 0);
          importIR(viewFor(ed), ir, { replace: true });
          answer({ editor: ed, index: new ModelIndex(ed), author: 1, now: () => 0 });
          const [above, table, below] = documentIR(new ModelIndex(ed), { suggestions: 'keep' });
          const [cell, beside] = table.table.rows[0].map((c) => c.blocks);
          assert.deepEqual([blockText(above), cell.map(blockText), beside.map(blockText), blockText(below)], ['above', want, ['beside'], 'below'], `${label}, ${answer.name}`);
          assert.ok(cell.every((b) => !b.sug && b.inlines.every((x) => !x.attrs?.ins && !x.attrs?.del)), label);
        }
      }
    });

    test('a move is one suggestion once Word has saved the file', async () => {
      const file = irToDocx(MOVED.words[0]);
      const xml = text(unzipStore(file), 'word/document.xml').replace(/ tpw:sug="[^"]*"/g, '').replace(/^[\s\S]*<w:body>|<\/w:body>[\s\S]*$/g, '');
      const { ir } = await docxToIR(docxOf(xml));
      assert.equal(ir[0].inlines[1].attrs.del, ir[1].inlines[1].attrs.ins);
    });

    test('comments on pictures and formulas come back from a Word file on them', async () => {
      const threads = ['pic', 'sum', 'both', 'cell', 'resized'].map((id) => ({ id, author: { id: 'u', name: 'Ada' }, text: id, time: 0, resolved: false, replies: [] }));
      const image = (comment, more) => ({ kind: P, inlines: [], image: { src: PNG, alt: 'A dot', ...(comment && { comment }) }, ...more });
      const doc = [
        blk(P, 'above'),
        image('pic both'),
        { kind: P, inlines: [run('$$x^2$$', 0, { comment: 'sum both' })] },
        { kind: P, inlines: [run('words', 0, { comment: 'both' }), run(' after')] },
        image(''),
        image('resized', { sug: { 'was-image': 's1:1:rs:50:Old' } }),
        { kind: TABLE, inlines: [], table: { rows: [[{ blocks: [blk(P, 'a')] }, { blocks: [image('cell')] }]] } },
        blk(P, 'end'),
      ];
      const spots = (ir, names = (id) => id) => {
        const of = (value) => (value ?? '').split(' ').filter(Boolean).map(names).sort().join(' ');
        return ir.flatMap((b) => (b.table ? b.table.rows.flat().flatMap((c) => c.blocks) : [b]))
          .map((b) => (b.image ? ['[image]', of(b.image.comment)] : b.inlines.map((r) => [r.text, of(r.attrs?.comment)])));
      };
      const ed = new TpwEditor();
      ed.load('x', 0);
      importIR(viewFor(ed), doc, { replace: true });
      const read = () => documentIR(new ModelIndex(ed), { suggestions: 'keep', comments: true });
      assert.deepEqual(spots(read()), spots(doc));
      const file = irToDocx(read(), { comments: (id) => threads.find((c) => c.id === id) ?? null });
      const xml = text(unzipStore(file), 'word/document.xml');
      assertWellFormed(xml, 'document.xml');
      const back = await docxToIR(file, { comments: true });
      assert.deepEqual([...back.skipped], []);
      importIR(viewFor(ed), back.ir, { replace: true });
      assert.deepEqual(spots(read(), (id) => back.comments.find((c) => c.id === id).text), spots(doc));
    });

    test('answering the changes in a Word file leaves what Word leaves', async () => {
      const by = 'w:author="Ada" w:date="2026-02-03T04:05:00Z"';
      const pic = pictureOf('r:embed="i"');
      const r = (s) => `<w:r><w:t>${s}</w:t></w:r>`;
      const ins = (x) => `<w:ins ${by}>${x}</w:ins>`;
      const del = (x) => `<w:del ${by}>${x.replaceAll('w:t>', 'w:delText>')}</w:del>`;
      const mark = (op) => (op ? `<w:${op} ${by}/>` : '');
      const p = (x, op) => `<w:p><w:pPr><w:rPr>${mark(op)}</w:rPr></w:pPr>${x}</w:p>`;
      const tr = (x, op) => `<w:tr><w:trPr>${mark(op)}</w:trPr><w:tc>${p(x)}</w:tc></w:tr>`;
      const tc = (x, op) => `<w:tc><w:tcPr>${mark(op)}</w:tcPr>${p(x)}</w:tc>`;
      const row = (...cells) => `<w:tr>${cells.map((x) => (Array.isArray(x) ? tc(...x) : tc(x))).join('')}</w:tr>`;
      const A = p(r('A'));
      const C = p(r('C'));
      const cases = [
        [p(r('A'), 'ins') + p(ins(r('B'))) + C, 'A|B|C', 'A|C'],
        [p(r('A'), 'ins') + p(r('B')), 'A|B', 'AB'],
        [A + p(ins(r('B')), 'ins') + C, 'A|B|C', 'A|C'],
        [A + p('', 'ins') + C, 'A||C', 'A|C'],
        [p(r('A') + ins(r('x')), 'ins') + p(ins(r('B')), 'ins') + p(ins(r('y')) + r('C')), 'Ax|B|yC', 'AC'],
        [p(r('A'), 'ins') + p(ins(pic), 'ins') + p(ins(r('x') + pic + r('y')), 'ins') + C, 'A|[]|x|[]|y|C', 'AC'],
        [A + p(del(r('B')), 'del') + C, 'A|C', 'A|B|C'],
        [p(r('A') + del(r('x')), 'del') + p(del(r('B')), 'del') + p(del(r('y')) + r('C')), 'AC', 'Ax|B|yC'],
        [A + p(del(r('B')), 'del') + p(pic) + C, 'A|[]|C', 'A|B|[]|C'],
        [p(pic, 'del') + C, '[]|C', '[]|C'],
        [p(r('A') + ins(pic + pic) + r('B')) + C, 'A|[]|[]|B|C', 'AB|C'],
        [p(r('A') + del(pic) + r('B')) + C, 'AB|C', 'A|[]|B|C'],
        [A + p(del(pic), 'del') + C, 'A|C', 'A|[]|C'],
        [A + `<w:tbl>${tr(ins(r('t')), 'ins')}${tr(ins(r('u')), 'ins')}</w:tbl>${C}`, 'A|t|u|C', 'A|C'],
        [A + `<w:tbl>${tr(del(r('t')), 'del')}</w:tbl>${C}`, 'A|C', 'A|t|C'],
        [A + `<w:tbl>${tr(r('t'))}${tr(ins(r('u')), 'ins')}${tr(del(r('v')), 'del')}</w:tbl>${C}`, 'A|t|u|C', 'A|t|v|C'],
        [A + `<w:tbl>${row(r('t'), [ins(r('u')), 'cellIns'])}${row(r('v'), ['', 'cellIns'])}</w:tbl>${C}`, 'A|t|u|v||C', 'A|t|v|C'],
        [A + `<w:tbl>${row(r('t'), [del(r('u')), 'cellDel'], [r('z'), 'cellDel'])}${row(r('v'), ['', 'cellDel'], ['', 'cellDel'])}</w:tbl>${C}`, 'A|t|v|C', 'A|t|u|z|v|||C'],
        // Only one cell of its column came in, which Word has no name for but "insert cells".
        [A + `<w:tbl>${row(r('t'), [ins(r('u')), 'cellIns'])}${row(r('v'), r('w'))}</w:tbl>${C}`, 'A|t|u|v|w|C', 'A|t||v|w|C'],
      ];
      for (const [body, accepted, rejected] of cases) {
        const { ir } = await docxToIR(docxOf(body, {
          rels: '<Relationship Id="i" Target="media/a.png"/>',
          parts: [{ name: 'word/media/a.png', data: Uint8Array.from(atob(PNG.split(',')[1]), (c) => c.charCodeAt(0)) }],
        }));
        for (const [answer, want] of [[acceptAll, accepted], [rejectAll, rejected]]) {
          const ed = new TpwEditor();
          ed.load('x', 0);
          importIR(viewFor(ed), ir, { replace: true });
          answer({ editor: ed, index: new ModelIndex(ed), author: 1, now: () => 7 });
          const leaves = ed.blocks(0, ed.blockCount()).filter((b) => b.kind < TABLE);
          assert.equal(leaves.map((b) => (b.text.startsWith('![') ? '[]' : b.text)).join('|'), want, body);
          assert.ok(!leaves.some((b) => b.attrs?.ins ?? b.attrs?.del ?? b.attrs?.split ?? b.attrs?.join), 'nothing is left to answer');
        }
      }
    });

    test('merged cells, lists in cells and a header row come back from .docx', async () => {
      if (name === 'mock') return; // its cells are one line and never merge
      const cell = (...blocks) => ({ blocks });
      const covered = { blocks: [], covered: true };
      const doc = [
        blk(P, 'before'),
        { kind: TABLE, inlines: [], table: {
          headerrow: true,
          colwidths: '100,200,100',
          rows: [
            [{ ...cell(blk(P, 'wide \u{1F600}')), attrs: { colspan: '2' } }, covered, { ...cell(blk(P, 'tall')), attrs: { rowspan: '2' } }],
            [cell(blk(BULLET, 'one'), blk(BULLET, 'deeper', { indent: '1' }), blk(ORDERED, 'n')), cell(blk(TASK, 'done', { checked: 'true' }), blk(TASK, 'todo')), covered],
          ],
        } },
        blk(P, ''),
        blk(P, 'after', { align: 'right', indent: '2' }),
        { kind: TABLE, inlines: [], table: { dir: 'rtl', rows: [[cell(blk(P, 'first')), cell(blk(P, 'second'))]] } },
        blk(P, 'apart', { lineheight: '1.5', spacebefore: '12', spaceafter: '0' }),
        blk(H1, 'heading', { lineheight: '2', spaceafter: '24' }),
        blk(BULLET, 'item', { spacebefore: '6' }),
      ];
      const { ir } = await docxToIR(irToDocx(doc));
      const ed = new TpwEditor();
      ed.load('x', 0);
      importIR(viewFor(ed), ir, { replace: true });
      assert.deepEqual(documentIR(new ModelIndex(ed)).map(blockShape), doc.map(blockShape));
    });

    test('an HTML round trip leaves block attributes as they were', () => {
      const ed = new TpwEditor();
      ed.load('new\nticked\nunticked\nplain', 0);
      const index = new ModelIndex(ed);
      const starts = () => ed.blocks(0, ed.blockCount()).map((_, i) => index.rowAt(i)).filter((r) => r.leaf).map((r) => r.start);
      for (let i = 0; i < 3; i++) ed.setBlockKind(starts()[i], starts()[i], TASK, 1, 1);
      ed.setBlockAttr(starts()[1], starts()[1], 'checked', 'true', 1, 1);
      ed.setBlockAttr(starts()[2], starts()[2], 'checked', 'false', 1, 1);
      const attrs = (e) => JSON.stringify(e.blocks(0, e.blockCount()).map((b) => b.attrs ?? {}));
      const html = irToHtmlDocument(documentIR(index));
      const again = new TpwEditor();
      again.load('x', 0);
      importIR(viewFor(again), importTextToIR('a.html', html, parseHtml), { replace: true });
      assert.equal(attrs(again), attrs(ed));
    });

    test('unsupported extensions are refused', () => {
      assert.throws(() => importTextToIR('a.exe', 'x', parseHtml), /Unsupported/);
    });
  });
}

test('a file names the language of the page or none, and never English for all', () => {
  const page = (opts) => irToHtmlDocument([{ kind: 0, inlines: [{ text: 'a', marks: 0 }] }], opts);
  assert.match(page(), /<html><head>/);
  assert.match(page({ lang: 'ja' }), /<html lang="ja">/);
  assert.match(page({ lang: '"><script>' }), /<html lang="&quot;&gt;&lt;script&gt;">/);
  const styles = new TextDecoder().decode(unzipStore(irToDocx([{ kind: 0, inlines: [{ text: 'a', marks: 0 }] }])).get('word/styles.xml'));
  assert.doesNotMatch(styles, /w:lang/);
});
