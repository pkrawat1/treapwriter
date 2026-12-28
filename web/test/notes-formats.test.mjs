import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHtml } from './html-parse.mjs';
import { parseClipboardHtml } from '../src/clipboard-parse.js';
import { irToClipboardHtml, irToHtml, irToText } from '../src/clipboard-html.js';
import { irToHtmlDocument } from '../src/export/html.js';
import { irToMarkdown } from '../src/export/markdown.js';
import { importTextToIR } from '../src/export/doc-io.js';
import { NOTE_KEY, REF, noteId, splitNotes } from '../src/notes.js';

const ref = (id, attrs) => ({ text: REF, marks: 0, attrs: { ...attrs, [NOTE_KEY]: id } });
const line = (runs, id = null, kind = 0) => ({
  kind, inlines: [].concat(runs || []).map((r) => (typeof r === 'string' ? { text: r, marks: 0 } : r)), ...(id && { attrs: { [NOTE_KEY]: id } }),
});

// A document as lines: a reference as [1], and "1> text" for a line of note 1.
function shown(ir) {
  const { body, notes } = splitNotes(ir);
  const labels = new Map(notes.map((n) => [n.id, n.label]));
  const words = (b) => (b.table ? b.table.rows.map((row) => row.map((c) => c.blocks.map(words).join('/')).join('|')).join('||')
    : b.inlines.map((r) => (noteId(r.attrs) ? r.text.replaceAll(REF, `[${labels.get(noteId(r.attrs))}]`) : r.text)).join(''));
  return [...body.map(words), ...notes.flatMap((n) => (n.blocks.length ? n.blocks.map((b) => `${n.label}> ${words(b)}`) : [`${n.label}>`]))];
}

const read = (html) => shown(parseClipboardHtml(html, parseHtml));

const DOC = [
  line(['Head', ref('fa')], null, 1),
  line([ref('fb'), ': a', { text: 'bold', marks: 1 }, ref('ec', { color: '#ff0000', link: 'https://a.example/' }), ' [^1]: x']),
  line([{ text: 'one', marks: 2 }], 'fa'), line('two paragraphs', 'fa'), line('', 'fb'), line('end *', 'ec'),
];
const LINES = ['Head[1]', '[2]: abold[i] [^1]: x', '1> one', '1> two paragraphs', '2> ', 'i> end *'];

test('notes go through HTML, the clipboard and Markdown and come back', () => {
  for (const html of [irToHtml(DOC), irToClipboardHtml(DOC), irToHtmlDocument(DOC)]) assert.deepEqual(read(html), LINES);
  const ids = parseClipboardHtml(irToClipboardHtml(DOC), parseHtml).map((b) => noteId(b.attrs)).filter(Boolean);
  assert.deepEqual(ids, ['fa', 'fa', 'fb', 'ec'], 'a cut note is known again');
  const md = irToMarkdown(DOC);
  assert.deepEqual(shown(importTextToIR('a.md', md, parseHtml)), LINES);
  assert.equal(irToMarkdown(importTextToIR('a.md', md, parseHtml)), md);
  assert.equal(irToText(DOC), 'Head[1]\n[2]: abold[i] [^1]: x\n\n[1] one\ntwo paragraphs\n[2]\n[i] end *');
});

test('a saved page has links both ways, and one id for a note with two references', () => {
  const html = irToHtmlDocument([line(['a', ref('fa'), ref('fa')]), line('said', 'fa')]);
  assert.match(html, /<sup><a id="ref-fn1" href="#fn1" role="doc-noteref" data-tpw-note="fa">1<\/a><\/sup><sup><a href="#fn1"/);
  assert.match(html, /<li id="fn1"><p>said<a href="#ref-fn1" role="doc-backlink"/);
  assert.match(html, /<title>Document<\/title>/);
});

test('what a note says is only text', () => {
  const bad = '<img src=x onerror=alert(1)>';
  assert.doesNotMatch(irToHtml([line(['a', ref('fa')]), line(bad, 'fa')]), /<img/);
  assert.deepEqual(read(`<p>a<a role="doc-noteref" href="#fn1" data-tpw-note='"x'>1</a></p><ol><li id="fn1"><script>alert(1)</script>b</li></ol>`), ['a[1]', '1> b']);
});

test('the HTML of Word', () => {
  const html = `<html xmlns:o="urn:schemas-microsoft-com:office:office"><body><p class=MsoNormal>Text<a style='mso-footnote-id:ftn1' href="#_ftn1" name="_ftnref1" title=""><span class=MsoFootnoteReference><span style='mso-special-character:footnote'>[1]</span></span></a> on.<a style='mso-endnote-id:edn1' href="#_edn1" name="_ednref1"><sup>[i]</sup></a></p>
<div style='mso-element:footnote-list'><br clear=all><hr align=left size=1 width="33%"><div style='mso-element:footnote' id=ftn1>
<p class=MsoFootnoteText><a style='mso-footnote-id:ftn1' href="#_ftnref1" name="_ftn1" title=""><span class=MsoFootnoteReference>[1]</span></a><span style='font-size:10.0pt'> A <b>note</b>.</span></p><p class=MsoFootnoteText><span style='font-size:10.0pt'>More.</span></p></div></div>
<div style='mso-element:endnote-list'><br clear=all><hr><div style='mso-element:endnote' id=edn1><p class=MsoEndnoteText><a href="#_ednref1" name="_edn1">[i]</a> The end.</p></div></div></body></html>`;
  assert.deepEqual(read(html), ['Text[1] on.[i]', '1> A note.', '1> More.', 'i> The end.']);
  assert.ok(parseClipboardHtml(html, parseHtml).every((b) => b.inlines.every((r) => !r.attrs?.size)));
});

test('the HTML of Google Docs, LibreOffice and GitHub', () => {
  assert.deepEqual(read('<p>Text<sup><a href="#ftnt1" id="ftnt_ref1">[1]</a></sup> and<sup><a href="#ftnt2" id="ftnt_ref2">[2]</a></sup>.</p><hr class="c5"><div><p class="c1"><a href="#ftnt_ref1" id="ftnt1">[1]</a><span>&nbsp;One</span></p></div><div><p><a href="#ftnt_ref2" id="ftnt2">[2]</a><span>&nbsp;Two</span></p></div>'),
    ['Text[1] and[2].', '1> One', '2> Two']);
  assert.deepEqual(read('<p>Text<a class="sdfootnoteanc" name="sdfootnote1anc" href="#sdfootnote1sym"><sup>1</sup></a></p><div id="sdfootnote1"><p><a class="sdfootnotesym" name="sdfootnote1sym" href="#sdfootnote1anc">1</a> Libre</p></div>'),
    ['Text[1]', '1> Libre']);
  assert.deepEqual(read('<p>Text<sup><a href="#user-content-fn-1-a" id="user-content-fnref-1-a">1</a></sup></p><section class="footnotes"><h2 class="sr-only">Footnotes</h2><ol><li id="user-content-fn-1-a"><p>Git <a href="#user-content-fnref-1-a">\u21a9</a></p></li></ol></section>'),
    ['Text[1]', '1> Git']);
});

test('a page that only looks as if it had notes loses no text', () => {
  assert.deepEqual(read('<p>One<a href="#fn1"><sup>1</sup></a></p>'), ['One1'], 'the note was not copied');
  assert.deepEqual(read('<div id="fn1"><p>All<a href="#fn1">1</a> of it</p></div>'), ['All1 of it']);
  assert.deepEqual(read('<p>a<a href="#fn1">1</a></p><ol><li id="fn1">said</li><li id="fn2">nobody refers to it</li></ol>'), ['a[1]', 'nobody refers to it', '1> said']);
  assert.deepEqual(read('<p>a<a href="#fn1">1</a></p><div>before<p id="fn1">said</p>after</div>'), ['a[1]', 'before', 'after', '1> said']);
});

test('Markdown by others', () => {
  const md = (text) => shown(importTextToIR('a.md', text, parseHtml));
  assert.deepEqual(md('Here[^a] and[^none].\n\n[^a]: Lazy\ngoes on\n\n    second\n\n    - item\n\nBack.\n\n```\n[^b]: code\n```\n[^c]: unused\n'),
    ['Here[1] and[^none].', 'Back.', '[^b]: code', '[^c]: unused', '1> Lazy goes on', '1> second', '1> item']);
  assert.deepEqual(md('a[^1]\n\n[^1]: see[^2]\n[^2]: other'), ['a[1]', '[^2]: other', '1> see[^2]']);
  assert.deepEqual(md('| a[^1] |\n|---|\n| b |\n\n[^1]: cell'), ['a[1]||b', '1> cell']);
  assert.deepEqual(md('`[^1]` \\[^1]\n\n[^1]: no reference'), ['[^1] [^1]', '[^1]: no reference']);
});

test('ten thousand notes are read and written in a moment', () => {
  const ir = [];
  for (let i = 0; i < 10000; i++) ir.push(line(['text', ref(`f${i}`)]));
  for (let i = 0; i < 10000; i++) ir.push(line(`note ${i}`, `f${i}`));
  const t0 = performance.now();
  assert.equal(shown(parseClipboardHtml(irToHtml(ir), parseHtml)).length, 20000);
  assert.equal(shown(importTextToIR('a.md', irToMarkdown(ir), parseHtml)).length, 20000);
  assert.ok(performance.now() - t0 < 8000, `${performance.now() - t0} ms`);
});
