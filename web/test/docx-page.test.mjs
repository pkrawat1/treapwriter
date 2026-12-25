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
    const { page, kept, skipped } = await docxToIR(report({ parts }));
    assert.deepEqual([page, kept, skipped.size], [null, 0, 0]);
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

  for (const { name, WgEditor } of backends) {
    // A view as far as importIR needs one.
    const viewOf = (text = '') => {
      const editor = new WgEditor();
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

      test('a letterhead with no text yet', async () => {
        const { ir, page } = await docxToIR(report({ body: `<w:p/>${BODY.slice(BODY.lastIndexOf('<w:sectPr>')).replace('<w:sectPr>', '<w:sectPr><w:headerReference w:type="default" r:id="rId10"/>')}` }));
        const view = viewOf();
        assert.ok(importIR(view, ir, { replace: true, page }));
        assert.deepEqual(shownIn(view.save()), [{ 'header default': ONE['header default'] }]);
      });
    });
  }
});
