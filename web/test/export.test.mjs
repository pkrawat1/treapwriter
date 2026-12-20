// Export and import: ZIP and CRC, Markdown, HTML and .docx writers on
// hand-built IR, the Markdown reader, and file import into both backends.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseHtml } from './html-parse.mjs';
import { backends } from './dom-backends.mjs';
import { crc32, zipStore, unzipStore } from '../src/export/zip.js';
import { irToMarkdown } from '../src/export/markdown.js';
import { irToHtmlDocument } from '../src/export/html.js';
import { irToDocx, imageInfo, cssColorToHex } from '../src/export/docx.js';
import { markdownToHtml } from '../src/export/md-import.js';
import { documentIR, importTextToIR, importIR } from '../src/export/doc-io.js';
import { parseClipboardHtml } from '../src/clipboard-parse.js';
import { ModelIndex } from '../src/dom/model.js';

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
    assert.match(html, /<meta name="generator" content="wordgard">/);
    assert.match(html, /<title>Title &amp; &lt;more&gt;<\/title>/);
    assert.match(html, /<h1>Title &amp; &lt;more&gt;<\/h1>/);
    assert.match(html, /<table/);
    assert.match(html, /<li data-type="taskItem" data-checked="true">/);
    assertWellFormed(html.replace(/<!doctype html>/, '').replace(/<meta[^>]*>/g, '<meta/>').replace(/<br>/g, '<br/>').replace(/<img([^>]*)>/g, '<img$1/>').replace(/<col(?!group)([^>]*)>/g, '<col$1/>').replace(/<style>[\s\S]*?<\/style>/, ''), 'html');
  });
});

describe('docx writer', () => {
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
    assert.match(doc, /<w:pStyle w:val="Code"\/>/);
    assert.match(doc, /<w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">bold/);
    assert.match(doc, /<w:i\/><\/w:rPr><w:t xml:space="preserve">it</);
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

  test('an unreachable image becomes its alt text; an empty document stays valid', () => {
    const x = text(unzipStore(irToDocx([{ kind: P, inlines: [], image: { src: 'https://x.test/a.png', alt: 'far' } }])), 'word/document.xml');
    assert.match(x, /\[image: far\]/);
    assertWellFormed(text(unzipStore(irToDocx([])), 'word/document.xml'), 'empty');
  });

  test('python-docx opens the file when it is installed', (t) => {
    const probe = spawnSync('python3', ['-c', 'import docx']);
    if (probe.status !== 0) return t.skip('python-docx not importable');
    const dir = mkdtempSync(join(tmpdir(), 'wg-docx-'));
    writeFileSync(join(dir, 'out.docx'), zip);
    const r = spawnSync('python3', ['-I', '-c', 'import docx,sys; d=docx.Document(sys.argv[1]); print(len(d.paragraphs), len(d.tables))', join(dir, 'out.docx')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^\d+ 1\n/);
  });
});

describe('markdown reader', () => {
  const parse = (md) => parseClipboardHtml(markdownToHtml(md), parseHtml);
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

  test('writer and reader agree on a round trip', () => {
    const keep = RICH.filter((b) => b.kind !== TABLE && !b.image && !(b.kind === P && b.inlines.length === 0));
    const again = parse(irToMarkdown(keep));
    const flat = (ir) => ir.map((b) => [b.kind, b.attrs?.indent ?? null, b.attrs?.lang ?? null, b.attrs?.checked === 'true', b.inlines.map((r) => `${r.text}/${r.marks}/${r.attrs?.link ?? ''}`).join('|')]);
    const want = flat(keep).map((r) => r);
    // Adjacent quote and code blocks stay separate blocks on the way back.
    assert.deepEqual(flat(again), want);
  });
});

for (const { name, WgEditor } of backends) {
  describe(`document export and import [${name}]`, () => {
    const ctxFor = (editor) => ({ editor, index: new ModelIndex(editor), author: 1, now: () => 7 });
    const viewFor = (editor) => ({
      editor,
      index: new ModelIndex(editor),
      focus() {},
      _range: () => ({ from: 0, to: 0 }),
      _run(fn) {
        return !!fn({ editor, index: this.index, author: 1, time: 7, now: () => 7 });
      },
    });
    const kinds = (editor) => editor.blocks(0, editor.blockCount()).map((b) => [b.kind, b.depth, b.text]);

    test('whole-document IR carries kinds, marks and tables', () => {
      const ed = new WgEditor();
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
      const ed = new WgEditor();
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

    test('html import keeps structure; table-first documents are replaced, not flattened', () => {
      const ed = new WgEditor();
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

    test('unsupported extensions are refused', () => {
      assert.throws(() => importTextToIR('a.exe', 'x', parseHtml), /Unsupported/);
    });
  });
}
