// The page setup: what it makes of values it cannot trust, the rules for paper,
// where a document keeps it, and Word files both ways.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { checkDocx } from './check-docx.mjs';
import { parseHtml } from './html-parse.mjs';
import { report, PAGE1 } from './fixtures/report-docx.mjs';
import { ModelIndex } from '../src/dom/model.js';
import { keepingPage } from '../src/dom/page-attr.js';
import { deleteRange, splitBlock } from '../src/dom/commands.js';
import { withUndoGroup } from '../src/undo-group.js';
import { changed, changedKeys, cssString, defaults, describe as told, hasLines, pageCss, PAPERS, setupOf, sheetOf, toKeys } from '../src/page-setup.js';
import { cleanText, literal, partsOf } from '../src/page-text.js';
import { OF_DOCUMENT } from '../src/format-attrs.js';
import { documentIR, documentPage, importIR, importTextToIR } from '../src/export/doc-io.js';
import { docxToIR } from '../src/export/docx-import.js';
import { irToDocx } from '../src/export/docx.js';
import { irToMarkdown } from '../src/export/markdown.js';
import { irToClipboardHtml } from '../src/clipboard-html.js';
import { parseClipboardHtml } from '../src/clipboard-parse.js';
import { rangeToClipIR } from '../src/clipboard-paste.js';
import { wordPages } from '../src/export/docx-setup.js';

const keysOf = (changes, was = defaults()) => Object.fromEntries(changedKeys(was, changed(was, changes)));
const fake = (pageSetup, page) => ({ pageSetup: () => pageSetup, page: () => page });
const K = (name) => `x-tpw-page-${name}`;

describe('the values of a page setup', () => {
  test('come back as they were set', () => {
    const changes = {
      paper: 'Legal', landscape: true, margins: { left: 30 }, header: { left: 'A', right: '{page}' }, footer: { center: '{pages}' },
      differentFirst: true, firstHeader: { left: 'First' }, firstNumber: 0,
    };
    const keys = keysOf(changes);
    assert.deepEqual(Object.keys(keys).map((k) => k.slice(11)).sort(), ['first', 'fm', 'hl', 'hl1', 'hr', 'margins', 'size', 'start', 'turn']);
    const got = told(setupOf(fake(keys)));
    assert.deepEqual([got.paper, got.landscape, got.margins, got.firstNumber], ['Legal', true, { top: 20, right: 18, bottom: 20, left: 30 }, 0]);
    assert.deepEqual([got.header, got.firstHeader.left], [{ left: 'A', center: '', right: '{page}' }, 'First']);
  });

  test('that are none are passed over', () => {
    assert.equal(setupOf(fake({})), null);
    assert.equal(setupOf({}), null);
    const bad = { size: ['A9', '99999x99999', '1x1', 'toString', '12240x15840;x'], turn: ['sideways'], margins: ['1 2 3', '-1 0 0 0', '1 2 3 99999'], first: ['yes'], start: ['-1', '12345', '1e3'] };
    for (const [name, values] of Object.entries(bad)) for (const value of values) assert.deepEqual(setupOf(fake({ [K(name)]: value })), defaults(), `${name} ${value}`);
    assert.equal(setupOf(fake({ [K('hl')]: 'a'.repeat(5000) })).header[0].length, 256);
  });

  test('a host is told what is no setup', () => {
    for (const changes of [{ paper: 'A9' }, { paper: null }, { paper: { width: 5, height: 5 } }, { margins: { left: 300 } }, { margins: { top: -1 } }, { margins: { top: 'x' } }, { firstNumber: 1.5 }]) {
      assert.throws(() => changed(defaults(), changes), RangeError, JSON.stringify(changes));
    }
    assert.deepEqual(changed(defaults(), { paper: { width: 176, height: 250 } }).size, [9978, 14173]);
  });

  test('margins of one and the paper of another leave room for text', () => {
    const sheet = sheetOf({ size: PAPERS.A5, landscape: false, margins: { top: 9000, right: 5000, bottom: 9000, left: 5000 } });
    assert.ok(sheet.width - sheet.margins.left - sheet.margins.right >= 1440);
    assert.ok(sheet.height - sheet.margins.top - sheet.margins.bottom >= 1440);
  });

  test('a field is one word in braces, and two braces are the word', () => {
    assert.deepEqual(partsOf('Page {page} of {pages}, {{page}} {else}'), [{ text: 'Page ' }, { field: 'page' }, { text: ' of ' }, { field: 'pages' }, { text: ', {page} {else}' }]);
    for (const text of ['{page}', '{{page}}', 'a {date} b {title}']) assert.deepEqual(partsOf(literal(text)).length, 1);
    assert.deepEqual(partsOf(literal('{page}')), [{ text: '{page}' }]);
    assert.equal(cleanText('a\nb\u0000c\ud800'), 'a b c\ufffd');
    assert.equal(cleanText('\u00e9'.repeat(200)).length, 128);
  });

  test('no text gets out of its string in CSS', () => {
    const evil = ['"}body{display:none}', '</style><script>alert(1)</script>', '\\', '\\22 ', 'a\nb', "';}", '/*', '*/', '\u{1f600}', 'url(http://x)', '@import'];
    for (const text of evil) assert.match(cssString(text), /^"(?:[A-Za-z0-9 ]|\\[0-9a-f]{1,6} )*"$/u, text);
    const css = pageCss(changed(defaults(), { header: Object.fromEntries(['left', 'center', 'right'].map((k, i) => [k, evil[i]])), footer: { left: '{title}{date}' } }), { title: evil[1], date: evil[0] });
    assert.ok(!css.includes('<'), css);
    // Each string is one, so what is left without them is the rules alone.
    assert.doesNotMatch(css.replace(/"[^"]*"/g, ''), /\\|body|script|"/);
  });
});

describe('the rules for paper', () => {
  test('have the sheet, the margins and the fields', () => {
    const css = pageCss(changed(defaults(), { landscape: true, footer: { right: '{page}/{pages}' }, firstNumber: 5 }), { name: 'x' });
    assert.match(css, /^@page x\{size:297mm 210mm;margin:20mm 18mm 20mm 18mm;/);
    assert.match(css, /@bottom-right\{content:counter\(page\) "\\2f " counter\(pages\);/);
    assert.match(css, /@page x:first\{counter-set:page 5;\}$/);
    // An empty box keeps the browser's own line away.
    assert.match(css, /@top-left\{content:""\}/);
  });

  test('leave the browser its own lines where the document has none', () => {
    assert.equal(pageCss(defaults()), '@page {size:210mm 297mm;margin:20mm 18mm 20mm 18mm;}');
    assert.ok(!hasLines(changed(defaults(), { firstHeader: { left: 'x' } })), 'a first page that is as the others');
  });

  test('a part that reads from the right is told to', () => {
    const css = pageCss(changed(defaults(), { header: { left: '{page} \u05e2\u05de\u05d5\u05d3', right: 'Page' } }));
    assert.equal(css.match(/direction:rtl/g).length, 1);
  });
});

for (const { name, TpwEditor } of backends) {
  describe(`[${name}] the page setup of a document`, () => {
    const viewOf = (text) => {
      const editor = new TpwEditor();
      editor.load(text, 0);
      const index = new ModelIndex(editor);
      const ctx = { editor, index, author: 1, time: 0, now: () => 0 };
      const run = (fn) => keepingPage(editor, 1, (dropPage) => withUndoGroup(editor, () => fn({ ...ctx, dropPage })));
      return {
        editor, index, run,
        set: (changes) => run(() => {
          for (const [key, value] of changedKeys(setupOf(editor) ?? defaults(), changed(setupOf(editor) ?? defaults(), changes))) editor.setBlockAttrAt(0, key, value, 1, 0);
        }),
        setup: () => { const s = setupOf(editor); return s && told(s); },
        save(ir = documentIR(index)) {
          return checkDocx(irToDocx(ir, { page: documentPage(index, ir), setup: { keys: editor.pageSetup(), setup: setupOf(editor), title: 'T', date: 'D' } }));
        },
        command: (fn) => Boolean(run((c) => fn(c, 0, 0))),
        applyUntracked(fn) {
          editor.beginUntracked();
          fn(editor, ctx);
          editor.endUntracked();
        },
        setCaret() {},
      };
    };
    const leaf = (view, text) => { for (let l = view.index.firstLeaf(); l; l = view.index.nextLeaf(l)) if (l.text === text) return l; };
    const all = (view) => view.run((ctx) => deleteRange(ctx, 0, view.editor.len()));

    test('there is none before one is set, and one undo takes it away', () => {
      const view = viewOf('One\nTwo');
      assert.deepEqual([view.editor.pageSetup(), view.setup()], [{}, null]);
      view.set({ paper: 'A5', landscape: true, header: { left: 'Essay' } });
      assert.deepEqual([view.setup().paper, view.setup().header.left], ['A5', 'Essay']);
      view.editor.undo();
      assert.deepEqual([view.editor.pageSetup(), view.setup()], [{}, null]);
      view.editor.redo();
      assert.equal(view.setup().paper, 'A5');
    });

    test('stays when blocks go, split and join, and with other text', () => {
      const view = viewOf('One\nTwo\nThree');
      view.set({ paper: 'A5', footer: { center: '{page}' } });
      const want = view.setup();
      const first = view.index.firstLeaf();
      view.run((ctx) => splitBlock(ctx, first.start + 1));
      assert.deepEqual(view.setup(), want);
      view.run((ctx) => deleteRange(ctx, view.index.firstLeaf().start, leaf(view, 'Two').start + 1));
      assert.deepEqual(view.setup(), want);
      all(view);
      assert.deepEqual(view.setup(), want);
      view.editor.undo();
      view.editor.undo();
      view.editor.undo();
      assert.deepEqual(view.setup(), want);
    });

    test('no block tells it and no copy has it', () => {
      const view = viewOf('One\nTwo');
      view.set({ paper: 'A5', header: { left: 'Secret' } });
      const { editor, index } = view;
      const ir = rangeToClipIR(index, 0, editor.len());
      const out = [editor.blocks(0, 2), editor.blockAttrs(0), ir, irToClipboardHtml(ir), irToMarkdown(documentIR(index)), documentIR(index)];
      for (const o of out) assert.doesNotMatch(JSON.stringify(o), /tpw-page|Secret/);
    });

    test('a page that is pasted cannot bring one', () => {
      const html = `<p ${OF_DOCUMENT.slice(1).map((k) => `data-${k}="A5"`).join(' ')} data-x-host="1">Hi</p>`;
      assert.deepEqual(parseClipboardHtml(html, parseHtml)[0].attrs, { 'x-host': '1' });
    });

    test('is saved, and goes when another document is opened', () => {
      const view = viewOf('One');
      view.set({ paper: 'Letter' });
      const other = new TpwEditor();
      other.fromJSON(view.editor.toJSON());
      assert.deepEqual(other.pageSetup(), { [K('size')]: 'Letter' });
      assert.ok(importIR(view, importTextToIR('a.txt', 'plain'), { replace: true }));
      assert.equal(view.setup(), null);
      view.editor.undo();
      assert.equal(view.setup().paper, 'Letter');
    });

    test('of two people who change it at once both get theirs', () => {
      const [ann, ben] = [viewOf('One'), viewOf('One')];
      const send = (from, to) => {
        const { batch } = from.editor.collabSendable();
        to.editor.collabReceive(batch, false, []);
        from.editor.collabReceive(batch, true, []);
      };
      ann.set({ margins: { left: 40 }, header: { left: 'Ann' } });
      ben.set({ paper: 'A5', header: { right: 'Ben' } });
      send(ann, ben);
      send(ben, ann);
      assert.deepEqual(ann.setup(), ben.setup());
      const got = ann.setup();
      assert.deepEqual([got.paper, got.margins.left, got.header], ['A5', 40, { left: 'Ann', center: '', right: 'Ben' }]);
      ann.editor.undo();
      assert.deepEqual([ann.setup().paper, ann.setup().margins.left, ann.setup().header.right], ['A5', 18, 'Ben']);
    });

    test('a Word file has it, and it comes back from there', async () => {
      const view = viewOf('One');
      const set = {
        paper: 'A5', landscape: true, margins: { top: 25, right: 10, bottom: 25, left: 30 }, header: { left: '{title}', right: 'a <b> & {{page}}' },
        footer: { center: 'Page {page} of {pages}', right: '{date}' }, differentFirst: true, firstFooter: { left: 'First' }, firstNumber: 3,
      };
      view.set(set);
      const want = view.setup();
      const files = view.save();
      const doc = files.get('word/document.xml');
      assert.match(doc, /<w:pgSz w:w="11906" w:h="8391" w:orient="landscape"\/><w:pgMar w:top="1417" w:right="567" w:bottom="1417" w:left="1701"[^>]*\/><w:pgNumType w:start="3"\/><w:titlePg\/>/);
      const bytes = irToDocx(documentIR(view.index), { setup: { keys: view.editor.pageSetup(), setup: setupOf(view.editor), title: 'T', date: 'D' } });
      const { ir, page } = await docxToIR(bytes);
      const back = viewOf('');
      assert.ok(importIR(back, ir, { replace: true, page }));
      assert.deepEqual(back.setup(), want);
      assert.deepEqual(back.editor.pageSetup(), {});
    });

    test('a change of one thing leaves the rest of a Word file as it was', async () => {
      const { ir, page } = await docxToIR(report());
      const view = viewOf('');
      assert.ok(importIR(view, ir, { replace: true, page }));
      const was = view.save();
      assert.equal(view.setup().paper, 'Letter');
      assert.equal(view.setup().footer.left, 'Page {page} of {pages}');
      view.set({ margins: { left: 40 } });
      const now = view.save();
      for (const [file, data] of was) if (/header|footer|media/.test(file)) assert.deepEqual(now.get(file), data, file);
      assert.equal([...now.get('word/document.xml').matchAll(/w:left="2268"/g)].length, 3);
      assert.equal([...now.get('word/document.xml').matchAll(/w:orient="landscape"/g)].length, 1);
      view.set({ header: { left: 'Mine' }, differentFirst: false });
      const last = view.save();
      const texts = [...last].filter(([file]) => /word\/(header|footer)\d+\.xml$/.test(file)).map(([, data]) => data).join('');
      assert.match(texts, /Mine/);
      assert.doesNotMatch(texts, /In a table/);
      assert.match(texts, /Even/);
      assert.doesNotMatch(last.get('word/document.xml'), /titlePg/);
      // What was set and emptied again is not what the file had.
      view.set({ header: { left: '', center: '', right: '' } });
      assert.deepEqual(view.setup().header, { left: '', center: '', right: '' });
    });

    test('a Word file that is opened over a document has its own pages', async () => {
      const view = viewOf('One');
      view.set({ paper: 'A5', header: { left: 'Mine' } });
      const { ir, page } = await docxToIR(report());
      assert.ok(importIR(view, ir, { replace: true, page }));
      assert.deepEqual([view.editor.pageSetup(), view.setup().paper], [{}, 'Letter']);
      assert.doesNotMatch(JSON.stringify(view.setup()), /Mine/);
      view.editor.undo();
      assert.deepEqual([view.setup().paper, view.setup().header.left], ['A5', 'Mine']);
    });

    test('without one a Word file is what it was before there were any', () => {
      const view = viewOf('One');
      const at = { now: new Date(0) };
      const none = { keys: view.editor.pageSetup(), setup: setupOf(view.editor), title: '', date: '' };
      assert.deepEqual(irToDocx(documentIR(view.index), { ...at, setup: none }), irToDocx(documentIR(view.index), at));
    });
  });
}

describe('the headers of Word files', () => {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const t = (s) => `<w:r><w:t xml:space="preserve">${s}</w:t></w:r>`;
  const tab = '<w:r><w:tab/></w:r>';
  const f = (code, shown) => `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>${code}</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${t(shown)}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
  const header = (body) => {
    const value = JSON.stringify({ v: 1, sections: [{ props: PAGE1, refs: [['header', 'default', 0]] }], parts: [{ xml: `<w:hdr ${W}>${body}</w:hdr>`, rels: [] }], media: [] });
    const got = wordPages(value);
    return [got.setup.header, got.rich.length > 0];
  };
  const p = (inner, pPr = '') => `<w:p><w:pPr>${pPr}</w:pPr>${inner}</w:p>`;

  test('are their text, by tabs, alignment and cells', () => {
    assert.deepEqual(header(p(t('L') + tab + t('M') + tab + t('R'))), [['L', 'M', 'R'], false]);
    assert.deepEqual(header(p(tab + tab + f(' PAGE \\* MERGEFORMAT ', '7'))), [['', '', '{page}'], false]);
    assert.deepEqual(header(p(t('L') + tab + t('R'), '<w:tabs><w:tab w:val="clear" w:pos="4680"/><w:tab w:val="right" w:pos="9360"/></w:tabs>')), [['L', '', 'R'], false]);
    assert.deepEqual(header(p(t('x'), '<w:jc w:val="center"/>')), [['', 'x', ''], false]);
    assert.deepEqual(header(p(t('x'), '<w:jc w:val="right"/>') + p(t('y'))), [['y', '', 'x'], false]);
    assert.deepEqual(header(`<w:tbl><w:tr><w:tc>${p(t('a'))}</w:tc><w:tc>${p(t('b'))}</w:tc></w:tr></w:tbl>`), [['a', '', 'b'], true]);
    assert.deepEqual(header(p(`<w:r><w:drawing/></w:r>${t('x')}`)), [['x', '', ''], true]);
    assert.deepEqual(header(`<w:sdt><w:sdtContent>${p('<w:fldSimple w:instr=" NUMPAGES ">' + t('9') + '</w:fldSimple>')}</w:sdtContent></w:sdt>`), [['{pages}', '', ''], false]);
  });

  test('a field that is not ours is what Word last made of it, and no text is a field', () => {
    assert.deepEqual(header(p(f(' FILENAME ', 'a.docx') + t(' {page} ') + `<w:del>${t('gone')}</w:del>` + f(' DATE \\@ "d" ', '1')))[0][0], 'a.docx {{page}} {date}');
    // Word cuts text into runs wherever it likes.
    assert.deepEqual(header(p(t('{pa') + t('ge') + t('} of {') + t('pages}')))[0][0], '{{page}} of {{pages}}');
  });

  test('what is no header is none, and nothing throws', () => {
    for (const value of ['{}', '{"sections":[{}]}', '{"sections":[{"props":"<w:x"}]}', '[]', 'x', '{"sections":[{"props":"","refs":[["header","default",9]]}],"parts":[]}', '{"sections":5}']) assert.equal(wordPages(value), null, value);
  });

  test('several sections are told of', async () => {
    const { page } = await docxToIR(report());
    const got = wordPages(page);
    assert.deepEqual([got.sections, got.rich.length > 0], [3, true]);
  });
});
