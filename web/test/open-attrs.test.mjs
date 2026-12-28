// A host's own attributes (x-...) on text and blocks: through HTML and back
// into a document, on both backends, and what happens to them on paste.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseHtml } from './html-parse.mjs';
import { backends } from './dom-backends.mjs';
import { parseClipboardHtml } from '../src/clipboard-parse.js';
import { irToHtml } from '../src/clipboard-html.js';
import { pasteIR } from '../src/clipboard-paste.js';
import { documentIR } from '../src/export/doc-io.js';
import { irToHtmlDocument } from '../src/export/html.js';
import { ModelIndex } from '../src/dom/model.js';

const parse = (html) => parseClipboardHtml(html, parseHtml);

const open = (TpwEditor, text = '') => {
  const editor = new TpwEditor();
  editor.load(text, 0);
  const index = new ModelIndex(editor);
  return { editor, index, ctx: { editor, index, author: 1, time: 1, now: () => 1 } };
};
const paste = ({ ctx, index }, html, at = index.firstLeaf().start) => pasteIR(ctx, at, at, parse(html));

const HTML = [
  '<h1 data-x-id="h">Title</h1>',
  '<p data-x-flag="" data-x-id="p">Hi <span data-x-mention="u1 &quot;Zoë&quot;">@Zo\u{1F600}</span>, ',
  '<span style="color:red" data-x-a="1" data-x-b="2"><strong>both</strong></span> <a href="https://x.test/"><span data-x-a="3">link</span></a></p>',
  '<ul><li data-x-id="li">item</li></ul>',
  '<ul data-type="taskList"><li data-type="taskItem" data-checked="true" role="checkbox" aria-checked="true" data-x-id="t">done</li></ul>',
  '<blockquote><p data-x-id="q">quote</p></blockquote>',
  '<pre data-lang="js" data-x-id="c"><code class="language-js">one\ntwo</code></pre>',
  '<pre data-lang="js"><code class="language-js">three</code></pre>',
  '<p data-x-id="img"><img src="https://x.test/a.png" alt="a"></p>',
].join('');

for (const { name, TpwEditor } of backends) {
  describe(`host attributes in HTML (${name})`, () => {
    test('every block and run keeps its own through import and export', () => {
      const doc = open(TpwEditor);
      paste(doc, HTML);
      const out = irToHtml(documentIR(doc.index));
      assert.equal(out, HTML);
      const again = open(TpwEditor);
      paste(again, irToHtmlDocument(documentIR(doc.index)));
      assert.equal(irToHtml(documentIR(again.index)), HTML, 'and through a saved file');
    });

    test('they reach the model', () => {
      const doc = open(TpwEditor);
      paste(doc, HTML);
      const [h, p] = doc.editor.blocks(0, 2);
      assert.deepEqual({ ...h.attrs }, { 'x-id': 'h' });
      assert.deepEqual({ ...p.attrs }, { 'x-id': 'p', 'x-flag': '' });
      assert.deepEqual(p.spans.map((s) => s[3]?.['x-mention']).filter(Boolean), ['u1 "Zoë"']);
    });

    test('tables and cells, merged ones too', () => {
      const doc = open(TpwEditor, 'end');
      const td = (attrs, text) => `<td ${attrs}><p>${text}</p></td>`;
      paste(doc, `<table data-x-id="t"><tr>${td('colspan="2" data-x-id="wide"', 'a')}</tr><tr>${td('', 'b')}${td('data-x-id="c"', 'c')}</tr></table>`);
      const { table } = documentIR(doc.index).find((b) => b.table);
      assert.deepEqual(table.attrs, { 'x-id': 't' });
      assert.deepEqual(table.rows.map((r) => r.map((c) => c.attrs?.['x-id'] ?? null)), [['wide', null], [null, 'c']]);
      assert.equal(table.rows[0][0].attrs.colspan, '2');
      const html = irToHtml(documentIR(doc.index));
      const again = open(TpwEditor);
      paste(again, html);
      assert.equal(irToHtml(documentIR(again.index)), html);
    });

    test('bad names and values are left out', () => {
      const doc = open(TpwEditor);
      paste(doc, `<p data-x-="a" data-x-a_b="b" data-y-c="c" data-x-long="${'é'.repeat(129)}" data-x-ok="1">t</p>`);
      assert.deepEqual({ ...doc.editor.blocks(0, 1)[0].attrs }, { 'x-ok': '1' });
    });

    test('a wrapper keeps its attributes off the paragraphs in it', () => {
      const doc = open(TpwEditor);
      paste(doc, '<div data-x-id="card"><p>a</p><p data-x-id="b">b</p></div>');
      assert.deepEqual(doc.editor.blocks(0, 2).map((b) => b.attrs?.['x-id'] ?? null), [null, 'b']);
    });

    test('lines pasted into a marked block do not copy its mark', () => {
      const doc = open(TpwEditor, 'host');
      const at = doc.index.firstLeaf().start;
      doc.editor.setBlockAttr(at, at, 'x-id', 'h', 1, 0);
      pasteIR(doc.ctx, at + 4, at + 4, [{ kind: undefined, inlines: [{ text: '1' }] }, { kind: undefined, inlines: [{ text: '2' }] }]);
      assert.deepEqual(doc.editor.blocks(0, 2).map((b) => [b.text, b.attrs?.['x-id'] ?? null]), [['host1', 'h'], ['2', null]]);
    });
  });
}
