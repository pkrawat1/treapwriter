// Headers, footers and sections of a .docx: through the document and out
// again, on both backends, with edits and peers in between.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex } from '../src/dom/model.js';
import { getPage, keepingPage } from '../src/dom/page-attr.js';
import { deleteRange, insertText, splitBlock, deleteBackward } from '../src/dom/commands.js';
import { documentIR, documentPage, importIR, importTextToIR } from '../src/export/doc-io.js';
import { docxToIR } from '../src/export/docx-import.js';
import { irToDocx } from '../src/export/docx.js';
import { irToHtmlDocument } from '../src/export/html.js';
import { irToMarkdown } from '../src/export/markdown.js';
import { irToClipboardHtml } from '../src/clipboard-html.js';
import { rangeToClipIR } from '../src/clipboard-paste.js';
import { checkDocx } from './check-docx.mjs';
import { report, para, BODY, HEADERS, LOGO, EMF, NS, PAGE1, PAGE2, PAGE3 } from './fixtures/report-docx.mjs';

const P = 0;
const refsIn = (sect) => [...sect.matchAll(/<w:(header|footer)Reference w:type="(\w+)" r:id="(\w+)"\/>/g)].map((m) => m.slice(1));
const sectsIn = (files) => [...files.get('word/document.xml').matchAll(/<w:sectPr>(.*?)<\/w:sectPr>/g)].map((m) => m[1]);
const propsIn = (sect) => sect.replace(/<w:(header|footer)Reference[^>]*>/g, '');
const textsOf = (xml) => [...xml.matchAll(/<(?:w:t|w:instrText)(?: [^>]*)?>([^<]*)</g)].map((m) => m[1]);

// The words in each header and footer a section has, by its kind and pages.
function shownIn(files) {
  const rels = new Map([...files.get('word/_rels/document.xml.rels').matchAll(/Id="(\w+)"[^>]*Target="([^"]+)"/g)].map((m) => m.slice(1)));
  return sectsIn(files).map((sect) => Object.fromEntries(refsIn(sect).map(([kind, pages, id]) => [`${kind} ${pages}`, textsOf(files.get(`word/${rels.get(id)}`)).join('|')])));
}
const ONE = {
  'header default': 'Annual report|Site|In a table', 'header first': 'First page',
  'footer default': 'Page | PAGE |1| of |9', 'footer even': ' PAGE \\* roman |ii|Even|Even',
};
const TWO = { 'header default': 'Tables &amp; figures caf\u00e9' };

describe('headers and footers of a .docx', () => {
  test('all of them come back, on their sections, in a valid file', async () => {
    const { ir, page, kept, skipped } = await docxToIR(report());
    assert.deepEqual([kept, skipped.get('margins')], [5, undefined]);
    assert.deepEqual(ir.map((b) => b.section ?? 0), [0, 0, 0, 1, 0, 2, 0]);
    const files = checkDocx(irToDocx(ir, { page }));
    assert.deepEqual(shownIn(files), [ONE, TWO, {}]);
    assert.deepEqual(sectsIn(files).map(propsIn), [PAGE1, PAGE2, PAGE3]);
    assert.match(files.get('word/settings.xml'), /<w:evenAndOddHeaders\/>/);
    const media = [...files].filter(([name]) => name.startsWith('word/media/')).map(([, bytes]) => [...bytes]);
    assert.deepEqual(media, [[...LOGO], [...EMF]]);
    assert.match(files.get('word/_rels/header1.xml.rels'), /hyperlink" Target="https:\/\/example.com\/\?a=1&amp;b=2" TargetMode="External"/);
    // Nothing in the parts but the styles is another.
    const [part] = [...files].filter(([name]) => name === 'word/footer4.xml' || name === 'word/footer3.xml').map(([, xml]) => xml);
    assert.equal(part.replace(/^<\?xml[^>]*\?>\s*/, ''), HEADERS['footer1.xml']);
  });

  test('they look as they did, and so does the text', async () => {
    const { ir, page } = await docxToIR(report());
    const files = checkDocx(irToDocx(ir, { page }));
    const styles = files.get('word/styles.xml');
    const style = (id) => new RegExp(`<w:style [^>]*w:styleId="${id}">.*?</w:style>`).exec(styles)?.[0];
    assert.match(styles, /<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi"\/><w:sz w:val="24"\/><\/w:rPr>/);
    assert.match(style('Header'), /<w:basedOn w:val="PageNormal"\/>.*<w:tab w:val="right" w:pos="9360"\/>/);
    assert.doesNotMatch(style('Header'), /numPr|w:link/);
    assert.match(style('PageNormal'), /w:customStyle="1".*<w:name w:val="Page Normal"\/>.*Garamond/);
    assert.match(style('PageHyperlink'), /C00000/);
    assert.match(style('Normal'), /w:default="1".*w:after="120" w:line="276".*w:ascii="Calibri".*w:val="22"/);
    assert.match(files.get('word/theme/theme1.xml'), /Aptos/);
    // A paragraph that named no style had the look of the file's plain one.
    assert.match(files.get('word/header1.xml'), /<w:tc>.*?<w:p><w:pPr><w:pStyle w:val="PageNormal"\/><\/w:pPr><w:r><w:t>In a table/);
    const plain = irToDocx(ir);
    assert.match(checkDocx(plain).get('word/styles.xml'), /<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri"/, 'without a page nothing is another');
  });

  test('saved, opened and saved again it is the same file', async () => {
    const now = new Date(0);
    const once = await docxToIR(report());
    const first = irToDocx(once.ir, { page: once.page, now });
    const twice = await docxToIR(first);
    assert.deepEqual(twice.ir, once.ir);
    const second = checkDocx(irToDocx(twice.ir, { page: twice.page, now }));
    assert.deepEqual([...second], [...checkDocx(first)]);
  });

  test('a section that ends with a table, a tracked change and a comment', async () => {
    const tbl = '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="100"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
    const { ir, page } = await docxToIR(report({ body: BODY.replace(para('Wide things'), para('Wide things') + tbl) }));
    // The user deleted the line that Word had put the section break in.
    const at = ir.findIndex((b) => b.table);
    ir.splice(at + 1, 1);
    ir[at - 1].sug = { 'was-align': 'a1:2:0:center' };
    const files = checkDocx(irToDocx(ir, { page }));
    assert.deepEqual(shownIn(files), [ONE, TWO, {}]);
    const again = await docxToIR(irToDocx(ir, { page }));
    assert.deepEqual(again.ir.map((b) => [Boolean(b.table), b.section ?? 0]), ir.map((b) => [Boolean(b.table), b.section ?? 0]));

    const last = ir.findIndex((b) => b.section === 1) - 1;
    ir[last].sug = { 'was-align': 'a1:2:0:center', split: 'b1:2:0' };
    ir[last + 1].sug = { split: 'c1:2:0' };
    assert.match(checkDocx(irToDocx(ir, { page })).get('word/document.xml'), /<w:rPr><w:ins [^>]*\/><\/w:rPr><w:sectPr>.*?<\/w:sectPr><w:pPrChange /);
  });

  test('a part that would not hold is left out and counted, and its pages stay blank', async () => {
    const chart = HEADERS['header3.xml'].replace('</w:hdr>', '<w:p><w:r><w:object><o:OLEObject r:id="rId9"/></w:object></w:r></w:p></w:hdr>');
    const { ir, page, kept, skipped } = await docxToIR(report({ parts: {
      'word/header3.xml': chart,
      'word/_rels/header3.xml.rels': '<Relationships><Relationship Id="rId9" Type="x/oleObject" Target="embeddings/a.bin"/></Relationships>',
      'word/header2.xml': null,
    } }));
    assert.deepEqual([kept, skipped.get('margins')], [3, 2]);
    const files = checkDocx(irToDocx(ir, { page }));
    assert.deepEqual(shownIn(files), [{ ...ONE, 'header first': '' }, { 'header default': '' }, {}]);
  });

  test('a picture kept on a server is not asked for when the file is opened', async () => {
    const rels = { 'header1.xml': [['rId1', 'image', 'https://spy.test/a.png', true], ['rId2', 'hyperlink', 'https://example.com', true]] };
    const { ir, page } = await docxToIR(report({ rels }));
    for (const [name, data] of checkDocx(irToDocx(ir, { page }))) assert.ok(typeof data !== 'string' || !data.includes('spy.test'), name);
  });

  test('empty ones, as Word adds them, are nothing to keep', async () => {
    const empty = (kind) => `<w:${kind} ${NS}><w:p/></w:${kind}>`;
    const parts = Object.fromEntries(Object.keys(HEADERS).map((name) => [`word/${name}`, empty(name.startsWith('h') ? 'hdr' : 'ftr')]));
    const { ir, page, kept, skipped } = await docxToIR(report({ parts }));
    assert.deepEqual([kept, skipped.size], [0, 0]);
    const files = checkDocx(irToDocx(ir, { page }));
    assert.deepEqual(shownIn(files), [{}, {}, {}]);
    assert.deepEqual(sectsIn(files), [PAGE1, PAGE2, PAGE3], 'and the pages are those of the file');
  });

  test('a file without any has the pages it came with, and the look of one without a page', async () => {
    const legal = '<w:pgSz w:w="12240" w:h="20160"/><w:pgMar w:top="720" w:right="1000" w:bottom="720" w:left="1000" w:header="300" w:footer="300" w:gutter="0"/>';
    for (const [sect, props] of [[`<w:sectPr>${legal}</w:sectPr>`, legal], ['<w:sectPr/>', ''], ['', '']]) {
      const { ir, page, kept } = await docxToIR(report({ body: para('Text') + sect }));
      assert.equal(kept, 0);
      const now = new Date(0);
      const first = irToDocx(ir, { page, now });
      const files = checkDocx(first);
      assert.deepEqual(sectsIn(files), [props]);
      assert.equal(files.get('word/styles.xml'), checkDocx(irToDocx(ir)).get('word/styles.xml'));
      const again = await docxToIR(first);
      assert.deepEqual([...checkDocx(irToDocx(again.ir, { page: again.page, now }))], [...files]);
    }
    // Nothing to open is still that.
    assert.deepEqual((await docxToIR(report({ body: `<w:p/><w:sectPr>${legal}</w:sectPr>` }))).ir, []);
  });

  describe('with parts of their own', () => {
    const twice = async (file) => {
      const now = new Date(0);
      const { ir, page, kept, skipped } = await docxToIR(file);
      const first = irToDocx(ir, { page, now });
      const again = await docxToIR(first);
      const files = checkDocx(irToDocx(again.ir, { page: again.page, now }));
      assert.deepEqual([...files], [...checkDocx(first)], 'saved, opened and saved again it is the same file');
      return { ir, page, kept, lost: skipped.get('margins'), files };
    };
    // The file as a program from before `full` saves it.
    const byOld = (ir, page) => {
      const { full, ...value } = JSON.parse(page);
      assert.ok(full);
      value.parts = value.parts.map(({ xml, rels }) => ({ xml, rels }));
      return checkDocx(irToDocx(ir, { page: JSON.stringify(value) }));
    };
    const quietly = (fn) => {
      const { warn } = console;
      console.warn = () => {};
      try {
        return fn();
      } finally {
        console.warn = warn;
      }
    };
    const lastPart = (files, text) => [...files].find(([name, xml]) => /^word\/(header|footer)/.test(name) && xml.includes(text))[1];

    test('lists keep their numbers beside those of the text', async () => {
      const inList = (text, id, more = '') => `<w:p><w:pPr>${more}<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${id}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
      const def = (id, text, more = '') => `<w:abstractNum w:abstractNumId="${id}" w15:restartNumberingAfterBreak="0"><w:nsid w:val="1A2B3C4${id}"/><w:multiLevelType w:val="multilevel"/>${more}`
        + `<w:lvl w:ilvl="0" w:tplc="0409000F"><w:start w:val="1"/><w:numFmt w:val="upperRoman"/><w:pStyle w:val="Header"/><w:lvlText w:val="${text}"/><w:lvlPicBulletId w:val="0"/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum>`;
      const list = (id, to, more = '') => `<w:num w:numId="${id}"><w:abstractNumId w:val="${to}"/>${more}</w:num>`;
      const numbering = `<w:numbering ${NS} xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"><w:numPicBullet w:numPicBulletId="0"/>${def(3, 'Of text %1')}${def(5, 'Annex %1:')}${def(7, 'By style %1', '<w:styleLink w:val="Outline"/>')}`
        + `<w:abstractNum w:abstractNumId="8"><w:numStyleLink w:val="Outline"/></w:abstractNum>${list(1, 3)}${list(4, 5, '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="7"/></w:lvlOverride>')}${list(6, 7)}${list(9, 8)}</w:numbering>`;
      const parts = {
        'word/numbering.xml': numbering,
        'word/header3.xml': `<w:hdr ${NS}>${inList('one', 9)}${inList('two', 9)}${inList('none', 0)}${inList('gone', 77)}</w:hdr>`,
      };
      const { ir, page, kept, lost, files } = await twice(report({ parts, body: inList('first', 1) + inList('second', 1) + BODY, link: [['rId20', 'numbering', 'numbering.xml']],
        styles: '<w:style w:type="numbering" w:styleId="Outline"><w:name w:val="Outline"/><w:pPr><w:numPr><w:numId w:val="6"/></w:numPr></w:pPr></w:style>' }));
      assert.deepEqual([kept, lost], [5, undefined]);
      const shownBy = (numId) => {
        const xml = files.get('word/numbering.xml');
        const [, to] = new RegExp(`<w:num w:numId="${numId}"><w:abstractNumId w:val="(\\d+)"`).exec(xml);
        return new RegExp(`<w:abstractNum w:abstractNumId="${to}">.*?</w:abstractNum>`).exec(xml)[0];
      };
      const ids = [...lastPart(files, '>one<').matchAll(/<w:numId w:val="(\d+)"/g)].map((m) => m[1]);
      assert.equal(ids[0], ids[1]);
      assert.deepEqual(ids.slice(2), ['0'], 'a list that is not in the file is none');
      assert.match(shownBy(ids[0]), /By style %1/);
      assert.doesNotMatch(files.get('word/numbering.xml'), /tyleLink|PicBullet|w15|Of text/);
      const style = /<w:style [^>]*w:styleId="Header">.*?<\/w:style>/.exec(files.get('word/styles.xml'))[0];
      assert.match(shownBy(/<w:numId w:val="(\d+)"/.exec(style)[1]), /<w:pStyle w:val="Header"\/><w:lvlText w:val="Annex %1:"/);
      assert.match(files.get('word/numbering.xml'), /<w:startOverride w:val="7"\/>/);
      // The list of the text is the export's own.
      const [, own] = /<w:numId w:val="(\d+)"\/><\/w:numPr>(?:(?!<w:t[ >]).)*<w:t[^>]*>first/.exec(files.get('word/document.xml'));
      assert.match(shownBy(own), /lowerLetter/);

      const old = byOld(ir, page);
      assert.deepEqual(shownIn(old), shownIn(files));
      assert.doesNotMatch(lastPart(old, '>one<'), /numPr/);
      for (const change of [
        (v) => (v.full.lists = v.full.lists.replace('w:numId="1"', 'w:numId="3"')),
        (v) => (v.full.lists += '<w:evil/>'),
        (v) => (v.full.lists = ''),
        (v) => (v.full.lists = v.full.lists.replace('<w:lvlText', '<w:lvlPicBulletId w:val="0"/><w:lvlText')),
        (v) => (v.full.styles += '<w:evil/>'),
        (v) => delete v.full.carried,
      ]) {
        const value = JSON.parse(page);
        change(value);
        assert.deepEqual([...quietly(() => checkDocx(irToDocx(ir, { page: JSON.stringify(value), now: new Date(0) })))].map(([name]) => name), [...old.keys()], String(change));
        assert.doesNotMatch(lastPart(quietly(() => checkDocx(irToDocx(ir, { page: JSON.stringify(value) }))), '>one<'), /numPr/);
      }
    });

    const O = 'http://schemas.openxmlformats.org';
    const REL = `${O}/officeDocument/2006/relationships`;
    const MS = 'http://schemas.microsoft.com/office';
    const relsOf = (...rels) => `<Relationships xmlns="${O}/package/2006/relationships">${rels.map(([id, type, to, ext]) => `<Relationship Id="${id}" Type="${/^http/.test(type) ? type : `${REL}/${type}`}" Target="${to}"${ext ? ' TargetMode="External"' : ''}/>`).join('')}</Relationships>`;
    const book = report();
    const graphic = (uri, xml) => `<w:hdr ${NS}><w:p><w:r><w:t>Before</w:t></w:r><w:r><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><wp:docPr id="1" name="Chart"/><a:graphic><a:graphicData uri="${uri}">${xml}</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:hdr>`;

    test('a chart has its numbers, its look and the table it is from', async () => {
      const C = `${O}/drawingml/2006/chart`;
      const chart = `<c:chartSpace xmlns:c="${C}" xmlns:a="${O}/drawingml/2006/main" xmlns:r="${REL}"><c:chart><c:v>42</c:v><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></c:chart><c:externalData r:id="rId3"><c:autoUpdate val="0"/></c:externalData></c:chartSpace>`;
      const file = (book_, external) => report({ parts: {
        'word/header3.xml': graphic(C, `<c:chart xmlns:c="${C}" r:id="rId1"/>`),
        'word/_rels/header3.xml.rels': relsOf(['rId1', 'chart', 'charts/chart1.xml']),
        'word/charts/chart1.xml': chart,
        'word/charts/_rels/chart1.xml.rels': relsOf(['rId1', `${MS}/2011/relationships/chartStyle`, 'style1.xml'], ['rId2', `${MS}/2011/relationships/chartColorStyle`, 'colors1.xml'], ['rId3', external ? 'oleObject' : 'package', book_, external]),
        'word/charts/style1.xml': `<cs:chartStyle xmlns:cs="${MS}/drawing/2012/chartStyle" id="201"/>`,
        'word/charts/colors1.xml': `<cs:colorStyle xmlns:cs="${MS}/drawing/2012/chartStyle" id="10"/>`,
        'word/embeddings/Sheet1.xlsx': book,
        'word/embeddings/Sheet1.xlsm': book,
      } });
      const { ir, page, kept, lost, files } = await twice(file('../embeddings/Sheet1.xlsx'));
      assert.deepEqual([kept, lost], [5, undefined]);
      const [name, xml] = [...files].find(([n]) => n.startsWith('word/charts/page') && files.get(n).includes('chartSpace'));
      assert.equal(xml.replace(/^<\?xml[^>]*\?>\s*/, ''), chart);
      assert.match(files.get(name.replace('charts/', 'charts/_rels/').concat('.rels')), /chartStyle".*chartColorStyle"|package".*chartStyle"/);
      assert.deepEqual([...[...files].find(([n]) => n.endsWith('.xlsx'))[1]], [...book]);
      assert.ok(files.has('word/theme/theme1.xml'));
      assert.deepEqual(shownIn(byOld(ir, page))[1], { 'header default': '' });

      // Its table kept elsewhere, or in a kind of file that runs programs.
      for (const other of [file('https://spy.test/a.xlsx', true), file('../embeddings/Sheet1.xlsm')]) {
        const got = await twice(other);
        assert.deepEqual([got.kept, got.lost], [5, undefined]);
        assert.ok([...got.files].some(([, data]) => typeof data === 'string' && data.includes('<c:v>42</c:v>')));
        for (const [n, data] of got.files) assert.ok(!/xlsx|xlsm/.test(n) && (typeof data !== 'string' || !/spy\.test|externalData/.test(data)), n);
      }

      for (const change of [
        (v) => (v.full.carried.find((c) => c.type === 'chart').xml = '<c:evil/>'),
        (v) => v.full.carried.find((c) => c.type === 'chart').rels.push(['rId9', 'oleObject', 0]),
        (v) => v.full.carried.find((c) => c.type === 'chart').rels.push(['rId9', 'chart', 0]),
        (v) => (v.full.carried.find((c) => c.type === 'package').ext = 'exe'),
        (v) => (v.full.carried.find((c) => c.type === 'package').data = btoa('MZ not a workbook')),
        (v) => v.full.carried.push({ type: 'vbaProject', xml: '<x/>', rels: [] }),
        (v) => (v.full.carried = []),
      ]) {
        const value = JSON.parse(page);
        change(value);
        const got = quietly(() => checkDocx(irToDocx(ir, { page: JSON.stringify(value) })));
        assert.deepEqual(shownIn(got), [ONE, { 'header default': '' }, {}], String(change));
        assert.ok(![...got.keys()].some((n) => /charts|embeddings/.test(n)));
      }
    });

    test('a diagram has all its parts, with the drawing it names among its data', async () => {
      const D = `${O}/drawingml/2006/diagram`;
      const dgm = (root, inner = '') => `<dgm:${root} xmlns:dgm="${D}" xmlns:a="${O}/drawingml/2006/main">${inner}</dgm:${root}>`;
      const { kept, lost, files } = await twice(report({ parts: {
        'word/header3.xml': graphic(D, `<dgm:relIds xmlns:dgm="${D}" r:dm="rId1" r:lo="rId2" r:qs="rId3" r:cs="rId4"/>`),
        'word/_rels/header3.xml.rels': relsOf(['rId1', 'diagramData', 'diagrams/data1.xml'], ['rId2', 'diagramLayout', 'diagrams/layout1.xml'], ['rId3', 'diagramQuickStyle', 'diagrams/quickStyle1.xml'],
          ['rId4', 'diagramColors', 'diagrams/colors1.xml'], ['rId5', `${MS}/2007/relationships/diagramDrawing`, 'diagrams/drawing1.xml']),
        'word/diagrams/data1.xml': dgm('dataModel', `<a:ext uri="x"><dsp:dataModelExt xmlns:dsp="${MS}/drawing/2008/diagram" relId="rId5"/></a:ext>`),
        'word/diagrams/layout1.xml': dgm('layoutDef'), 'word/diagrams/quickStyle1.xml': dgm('styleDef'), 'word/diagrams/colors1.xml': dgm('colorsDef'),
        'word/diagrams/drawing1.xml': `<dsp:drawing xmlns:dsp="${MS}/drawing/2008/diagram"/>`,
      } }));
      assert.deepEqual([kept, lost], [5, undefined]);
      assert.equal([...files.keys()].filter((n) => /^word\/diagrams\/page/.test(n)).length, 5);
    });

    test('an embedded workbook opens, and of an object that could be a program there is the picture', async () => {
      const object = `<w:object w:dxaOrig="100"><v:shape id="s1"><v:imagedata r:id="rId1"/></v:shape><o:OLEObject Type="Embed" ProgID="Excel.Sheet.12" r:id="rId2"/></w:object>`;
      const file = (type, to) => report({ parts: {
        'word/header3.xml': `<w:hdr ${NS}><w:p><w:r><w:t>Before</w:t></w:r><w:r>${object}</w:r></w:p></w:hdr>`,
        'word/_rels/header3.xml.rels': relsOf(['rId1', 'image', 'media/image2.emf'], ['rId2', type, to]),
        'word/embeddings/a.xlsx': book, 'word/embeddings/a.bin': book,
      } });
      const whole = await twice(file('package', 'embeddings/a.xlsx'));
      assert.deepEqual([whole.kept, whole.lost], [5, undefined]);
      assert.ok(lastPart(whole.files, 'Before').includes(object));
      const old = byOld(whole.ir, whole.page);
      const picture = await twice(file('oleObject', 'embeddings/a.bin'));
      assert.deepEqual([picture.kept, picture.lost, JSON.parse(picture.page).full], [5, undefined, undefined]);
      for (const files of [old, picture.files]) {
        assert.match(lastPart(files, 'Before'), /<w:pict><v:shape id="s1"><v:imagedata r:id="rId1"\/><\/v:shape><\/w:pict>/);
        assert.ok(![...files.keys()].some((n) => n.includes('embeddings')));
      }
    });
  });

  test('a value that did not come from a file is not written', async () => {
    const { ir, page } = await docxToIR(report());
    const with_ = (change) => {
      const value = JSON.parse(page);
      change(value);
      return checkDocx(irToDocx(ir, { page: JSON.stringify(value) }));
    };
    const { warn } = console;
    console.warn = () => {};
    try {
      for (const change of [
        (v) => (v.parts[0].xml = '<w:hdr><w:p></w:hdr>'),
        (v) => (v.parts[0].xml = '<x/>'),
        (v) => (v.parts[0].rels[0][0] = 'rId7'),
        (v) => (v.parts[0].rels[1][2] = 'javascript:alert(1)'),
        (v) => (v.parts[0].rels.push(['rId8', 'oleObject', 'x'])),
        (v) => (v.media[0][0] = 'exe'),
        (v) => (v.styles += '</w:styles><w:evil/>'),
        (v) => (v.styles += '<w:docDefaults/>'),
        (v) => (v.defaults = '<w:style/>'),
        (v) => (v.theme = '<a:theme><a:blip r:embed="rId1"/></a:theme>'),
        (v) => (v.sections[0].refs[0][2] = 99),
        (v) => delete v.parts,
      ]) assert.deepEqual(shownIn(with_(change)), [{}], String(change));
      assert.deepEqual(shownIn(checkDocx(irToDocx(ir, { page: '{]' }))), [{}]);
    } finally {
      console.warn = warn;
    }
    // Nothing of a section but its own properties.
    assert.doesNotMatch(with_((v) => (v.sections[0].props += '<w:printerSettings r:id="rId1"/><w:evil/>')).get('word/document.xml'), /printer|evil/);
  });

  for (const { name, TpwEditor } of backends) {
    // A view as far as importIR needs one.
    const viewOf = (text = '') => {
      const editor = new TpwEditor();
      editor.load(text, 0);
      const index = new ModelIndex(editor);
      let time = 1;
      const ctx = { editor, index, author: 1, time: 1, now: () => time++ };
      const run = (fn) => keepingPage(editor, 1, (dropPage) => fn({ ...ctx, dropPage }));
      return {
        editor, index, run,
        command: (fn) => Boolean(run((c) => fn(c, 0, 0))),
        applyUntracked(fn) {
          editor.beginUntracked();
          fn(editor, ctx);
          editor.endUntracked();
        },
        setCaret() {},
        save() {
          const ir = documentIR(index, { suggestions: 'keep' });
          return checkDocx(irToDocx(ir, { page: documentPage(index, ir) }));
        },
      };
    };
    const opened = async (text, file = report()) => {
      const view = viewOf(text);
      const { ir, page } = await docxToIR(file);
      assert.ok(importIR(view, ir, { replace: true, page }));
      return view;
    };
    const leafAt = ({ index, editor }, text) => {
      const found = index.leavesIn(0, editor.len()).find((r) => r.text.startsWith(text));
      assert.ok(found, text);
      return found;
    };
    const lines = (view) => view.index.leavesIn(0, view.editor.len()).map((r) => r.text);

    describe(name, () => {
      test('kept through the document, a snapshot of it and undo', async () => {
        for (const before of ['', 'Something else']) {
          const view = await opened(before);
          assert.deepEqual(shownIn(view.save()), [ONE, TWO, {}]);
          assert.deepEqual(sectsIn(view.save()).map(propsIn), [PAGE1, PAGE2, PAGE3]);
          const copy = viewOf();
          copy.editor.fromJSON(view.editor.toJSON());
          assert.deepEqual(shownIn(copy.save()), [ONE, TWO, {}]);
          if (!before) continue;
          view.editor.undo();
          assert.deepEqual([lines(view), getPage(view.editor, [])], [[before], null]);
          view.editor.redo();
          assert.deepEqual(shownIn(view.save()), [ONE, TWO, {}]);
        }
      });

      test('kept when the text around the breaks is edited', async () => {
        const view = await opened('');
        view.run((ctx) => insertText(ctx, leafAt(view, 'Wide').start, leafAt(view, 'Wide').start, 'Very '));
        view.run((ctx) => splitBlock(ctx, leafAt(view, 'Very').start + 4, leafAt(view, 'Very').start + 4));
        view.run((ctx) => splitBlock(ctx, leafAt(view, 'Summary').start, leafAt(view, 'Summary').start));
        const end = leafAt(view, 'The end');
        view.run((ctx) => splitBlock(ctx, end.start + end.len, end.start + end.len));
        const files = view.save();
        assert.deepEqual(shownIn(files), [ONE, TWO, {}]);
        // Word has the end of a section in its last paragraph.
        const ends = [...files.get('word/document.xml').matchAll(/<w:p>(?:(?!<\/w:p>).)*<w:sectPr>.*?<\/w:p>/g)].map((m) => textsOf(m[0]).join(''));
        assert.deepEqual(ends, ['Last of one', 'Last of two']);
      });

      test('kept by the pages when the text is deleted', async () => {
        const all = (view) => [view.index.firstLeaf().start, view.index.lastLeaf().start + view.index.lastLeaf().len];
        const view = await opened('');
        view.run((ctx) => deleteRange(ctx, ...all(view)));
        view.run((ctx) => insertText(ctx, view.index.firstLeaf().start, view.index.firstLeaf().start, 'New'));
        assert.deepEqual(lines(view), ['New']);
        assert.deepEqual(shownIn(view.save()), [ONE]);
        view.editor.undo();
        view.editor.undo();
        assert.deepEqual(shownIn(view.save()), [ONE, TWO, {}]);
      });

      test('a table the text starts with can go', async () => {
        const tbl = '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="100"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
        const view = await opened('', report({ body: tbl + BODY }));
        assert.deepEqual(shownIn(view.save()), [ONE, TWO, {}]);
        view.run(({ editor, index, author, now }) => editor.tableDelete(index.firstLeaf().start, author, now()));
        assert.equal(lines(view)[0], 'Summary');
        assert.deepEqual(shownIn(view.save()), [ONE, TWO, {}]);
        view.editor.undo();
        assert.deepEqual(shownIn(view.save()), [ONE, TWO, {}]);
        view.editor.redo();
        // The mock redoes a table command by putting the lines beside the table
        // back as the command left them.
        if (name !== 'mock') assert.deepEqual(shownIn(view.save()), [ONE, TWO, {}]);
      });

      test('a section keeps its headers when the one it has them from goes', async () => {
        const view = await opened('');
        // From the first word to the last section, with both breaks.
        view.run((ctx) => deleteRange(ctx, leafAt(view, 'It went').start, leafAt(view, 'In columns').start));
        view.run((ctx) => deleteBackward(ctx, leafAt(view, 'In columns').start));
        assert.deepEqual(shownIn(view.save()), [ONE], 'the text is on the pages of the first section');
        const { ir, page } = await docxToIR(report());
        const cut = ir.slice(0, 2).concat(ir.slice(5));
        const [, last] = shownIn(checkDocx(irToDocx(cut, { page })));
        assert.deepEqual(last, { ...ONE, ...TWO });
      });

      test('no other document has them, nor any copy', async () => {
        const view = await opened('');
        const { editor, index } = view;
        const ir = rangeToClipIR(index, 0, editor.len());
        const page = getPage(editor, []);
        assert.ok(page);
        for (const out of [JSON.stringify(ir), irToClipboardHtml(ir), irToHtmlDocument(ir), irToMarkdown(ir)]) assert.doesNotMatch(out, /Annual|sectPr|section/);
        assert.ok(importIR(view, importTextToIR('a.txt', 'plain'), { replace: true }));
        assert.deepEqual([lines(view), getPage(editor, [])], [['plain'], null]);
        editor.undo();
        assert.equal(getPage(editor, []), page);
      });

      test('a file put into the text leaves the pages as they are', async () => {
        const view = await opened('Mine');
        const { ir, page } = await docxToIR(report({ body: BODY.replace('Annual', 'Other') }));
        assert.ok(importIR(view, ir, { page }));
        assert.deepEqual(shownIn(view.save()), [ONE, TWO, {}]);
      });

      test('everyone who has the document can save them, whoever edits it', async () => {
        const [ann, ben] = [viewOf('Hello'), viewOf('Hello')];
        // What `from` did, taken by the authority as the next batch.
        const send = (from, to) => {
          const { batch } = from.editor.collabSendable();
          to.editor.collabReceive(batch, false, []);
          from.editor.collabReceive(batch, true, []);
        };
        const { ir, page } = await docxToIR(report());
        importIR(ann, ir, { replace: true, page });
        // Ben is typing meanwhile, on the text that Ann takes out.
        ben.run((ctx) => insertText(ctx, leafAt(ben, 'Hello').start + 5, leafAt(ben, 'Hello').start + 5, ' there'));
        send(ann, ben);
        send(ben, ann);
        assert.deepEqual(shownIn(ben.save()), [ONE, TWO, {}]);

        ben.run((ctx) => deleteRange(ctx, ben.index.firstLeaf().start, leafAt(ben, 'It went').start + 3));
        ann.run((ctx) => insertText(ctx, leafAt(ann, 'Last of two').start, leafAt(ann, 'Last of two').start, 'The '));
        send(ben, ann);
        send(ann, ben);
        assert.deepEqual(lines(ann), lines(ben));
        for (const view of [ann, ben]) assert.deepEqual(shownIn(view.save()), [ONE, TWO, {}]);
        // The mock can lose the kind of a block that two people changed at once.
        if (name === 'mock') return;
        const blocks = ({ index }) => documentIR(index).map(({ kind, attrs, inlines }) => ({ kind, attrs, text: inlines.map((r) => r.text).join('') }));
        assert.deepEqual(blocks(ann), blocks(ben));
      });

      test('two people who delete the first and the second paragraph at once keep them', async () => {
        // The mock maps positions only and leaves this to the core.
        if (name === 'mock') return;
        for (const undone of [false, true]) {
          const [ann, ben] = [viewOf('Hello'), viewOf('Hello')];
          const send = (from, to) => {
            for (let next = from.editor.collabSendable(); next; next = from.editor.collabSendable()) {
              to.editor.collabReceive(next.batch, false, []);
              from.editor.collabReceive(next.batch, true, []);
            }
          };
          const { ir, page } = await docxToIR(report());
          importIR(ann, ir, { replace: true, page });
          send(ann, ben);
          const drop = (view, from, to) => view.run((ctx) => deleteRange(ctx, leafAt(view, from).start, leafAt(view, to).start));
          // Ben is offline when he deletes the second and what Ann goes on with.
          drop(ann, 'Summary', 'It went');
          drop(ben, 'It went', 'Last of one');
          if (undone) ben.editor.undo();
          if (undone) ben.editor.redo();
          send(ann, ben);
          send(ben, ann);
          assert.deepEqual([lines(ann)[0], lines(ann)], ['Last of one', lines(ben)]);
          for (const view of [ann, ben]) assert.deepEqual(shownIn(view.save()), [ONE, TWO, {}]);
          ben.editor.undo();
          send(ben, ann);
          ann.editor.undo();
          send(ann, ben);
          for (const view of [ann, ben]) assert.deepEqual(shownIn(view.save()), [ONE, TWO, {}]);
        }
      });

      test('a letterhead with no text yet', async () => {
        const { ir, page } = await docxToIR(report({ body: `<w:p/>${BODY.slice(BODY.lastIndexOf('<w:sectPr>')).replace('<w:sectPr>', '<w:sectPr><w:headerReference w:type="default" r:id="rId10"/>')}` }));
        const view = viewOf();
        assert.ok(importIR(view, ir, { replace: true, page }));
        assert.deepEqual(shownIn(view.save()), [{ 'header default': ONE['header default'] }]);
      });
    });
  }
});
