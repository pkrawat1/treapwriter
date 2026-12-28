// Footnotes and endnotes in Word files, out and in again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkDocx } from './check-docx.mjs';
import { zipStore } from '../src/export/zip.js';
import { docxToIR } from '../src/export/docx-import.js';
import { irToDocx } from '../src/export/docx.js';
import { backends } from './dom-backends.mjs';
import { ModelIndex } from '../src/dom/model.js';
import { importIR, documentIR } from '../src/export/doc-io.js';
import { MARK_KEY, NOTE_KEY, REF, splitNotes } from '../src/notes.js';

const TABLE = 11;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const run = (text, marks = 0, attrs = null) => ({ text, marks, ...(attrs && { attrs }) });
const ref = (id, attrs) => run(REF, 0, { ...attrs, [NOTE_KEY]: id });
const line = (inlines, id = null, more = {}) => ({ kind: 0, inlines: [].concat(inlines).map((r) => (typeof r === 'string' ? run(r) : r)), ...more, ...(id && { attrs: { ...more.attrs, [NOTE_KEY]: id } }) });

// The document with every id by its order, as a file gives notes ids anew.
function said(ir) {
  const { body, notes } = splitNotes(ir);
  const names = new Map(notes.map((n, i) => [n.id, `${n.endnote ? 'e' : 'f'}${i}`]));
  const block = (b) => {
    if (b.table) return b.table.rows.map((row) => row.map((c) => c.blocks.map(block)));
    const { [NOTE_KEY]: id, ...attrs } = b.attrs ?? {};
    return [b.kind, attrs, b.sug ?? {}, b.inlines.filter((r) => r.text).map((r) => [r.text, r.marks, { ...r.attrs, ...(r.attrs?.[NOTE_KEY] && { [NOTE_KEY]: names.get(r.attrs[NOTE_KEY]) }) }])];
  };
  return { body: body.map(block), notes: notes.map((n) => [names.get(n.id), n.label, n.blocks.map(block)]) };
}

const again = async (ir, opts, read) => {
  const file = irToDocx(ir, opts);
  const files = checkDocx(file);
  return { files, ...(await docxToIR(file, read)) };
};

test('footnotes and endnotes go out as real ones and come back the same', async () => {
  const cell = (...blocks) => ({ blocks, attrs: {} });
  const ir = [
    line(['Head', ref('fa'), ' and ', ref('ea'), '.'], null, { kind: 1 }),
    { kind: TABLE, inlines: [], table: { rows: [[cell(line(['Cell', ref('fb')])), cell(line('x'))]] } },
    line(['Own mark', ref('fc', { [MARK_KEY]: '*' }), ' then', ref('fd'), ref('eb')]),
    line(['See ', run('bold', 1), ' and ', run('a link', 0, { link: 'https://a.example/?q=1&b=2' })], 'fa'),
    line('A second paragraph', 'fa'), line('an item', 'fa', { kind: 9 }),
    line('of the cell', 'fb'), line('with a mark & <b>', 'fc'), line([], 'fd'),
    line('at the end', 'ea'), line('another', 'eb'),
  ].map((b) => JSON.parse(JSON.stringify(b)));
  const { files, ir: back, skipped } = await again(ir);
  assert.deepEqual([...skipped], []);
  assert.deepEqual(said(back), said(ir));
  assert.deepEqual(said((await again(back)).ir), said(ir), 'and once more');
  assert.match(files.get('word/_rels/footnotes.xml.rels'), /a\.example/);
  assert.doesNotMatch(files.get('word/_rels/document.xml.rels'), /a\.example/);
  assert.match(files.get('word/footnotes.xml'), /<w:footnote w:id="1"><w:p><w:pPr><w:pStyle w:val="FootnoteText"\/><\/w:pPr><w:r><w:rPr><w:rStyle w:val="FootnoteReference"\/><\/w:rPr><w:footnoteRef\/>/);
  assert.match(files.get('word/document.xml'), /<w:footnoteReference w:customMarkFollows="1" w:id="3"\/><w:t>\*<\/w:t>/);
});

test('a file without notes has no part, style or setting for them', () => {
  const files = checkDocx(irToDocx([line('plain')]));
  assert.ok([...files].every(([name, data]) => typeof data !== 'string' || !/(foot|end)note/i.test(name + data)));
});

test('the Word file with notes goes out with them again', async () => {
  const { ir } = await docxToIR(new Uint8Array(readFileSync(new URL('./fixtures/word-footnotes.docx', import.meta.url))));
  const back = await again(ir);
  assert.deepEqual([...back.skipped], []);
  assert.deepEqual(said(back.ir), said(ir));
});

test('what is suggested stays so, and a note comes with its reference', async () => {
  const V = 's1:1:rs';
  const T = 'taken:2:rt';
  const ir = [
    line(['Kept ', ref('fa', { ins: V }), ' and ', ref('fb', { del: T }), ' or ', ref('fc')]),
    line(run('new note', 0, { ins: V }), 'fa', { sug: { ins: V } }), line(run('its second', 0, { ins: V }), 'fa', { sug: { ins: V } }),
    line('struck reference', 'fb'),
    line(['was ', run('taken', 0, { del: T }), run('put', 0, { ins: V })], 'fc'),
  ];
  const { ir: back, files, skipped } = await again(ir, { authorName: (n) => `Writer ${n}` });
  assert.deepEqual([...skipped], []);
  const { body, notes } = splitNotes(back);
  const [, added, , struck] = body[0].inlines;
  assert.ok(added.attrs.ins && struck.attrs.del);
  const [a, b, c] = notes;
  assert.deepEqual(a.blocks.map((x) => x.sug?.ins), [added.attrs.ins, added.attrs.ins], 'one suggestion with its reference');
  assert.ok(a.blocks.every((x) => x.inlines.every((r) => r.attrs.ins === added.attrs.ins)));
  assert.deepEqual([b.blocks[0].sug, b.blocks[0].inlines], [undefined, [run('struck reference')]]);
  assert.deepEqual(c.blocks[0].inlines.map((r) => [r.text, Object.keys(r.attrs ?? {})]), [['was ', []], ['taken', ['del']], ['put', ['ins']]]);
  assert.match(files.get('word/document.xml'), /<w:ins [^>]*><w:r><w:rPr><w:rStyle w:val="FootnoteReference"\/><\/w:rPr><w:footnoteReference w:id="1"\/><\/w:r><\/w:ins>/);
  assert.match(files.get('word/document.xml'), /<w:del [^>]*><w:r>.*?<w:footnoteReference w:id="2"\/><\/w:r><\/w:del>/);
});

test('comments and pictures in notes', async () => {
  const thread = (id, text) => ({ id, text, author: { id: 'u', name: 'Ada' }, time: Date.parse('2026-02-03T04:05:06Z'), resolved: false, replies: [] });
  const threads = [thread('on', 'on the reference'), thread('in', 'in the note'), thread('both', 'from the text into the note')];
  const ir = [
    line([run('Text', 0, { comment: 'both' }), ref('fa', { comment: 'on' }), run(' more', 0, { comment: 'both' })]),
    { image: { src: PNG, alt: 'dot' } },
    line(['Look ', run('here', 0, { comment: 'in' }), run(' too', 0, { comment: 'both' })], 'fa'),
    { image: { src: PNG, alt: 'dot' }, attrs: { [NOTE_KEY]: 'fa' } },
  ];
  const { ir: back, files, comments, skipped } = await again(ir, { comments: (id) => threads.find((t) => t.id === id) }, { comments: true });
  assert.deepEqual([...skipped], []);
  for (const name of ['document', 'footnotes']) {
    const xml = files.get(`word/${name}.xml`);
    const ids = (tag) => [...xml.matchAll(new RegExp(`<w:${tag} w:id="(\\d+)"`, 'g'))].map((m) => m[1]).sort();
    assert.deepEqual(ids('commentRangeStart'), ids('commentRangeEnd'), name);
    assert.doesNotMatch(xml, /[\0\x01]/);
  }
  assert.match(files.get('word/_rels/footnotes.xml.rels'), /media\//);
  const on = (r) => (r.attrs?.comment ?? '').split(' ').filter(Boolean).map((id) => comments.find((c) => c.id === id).text).sort();
  const { body, notes: [note] } = splitNotes(back);
  assert.deepEqual(body[0].inlines.map((r) => [r.text, on(r)]), [['Text', [threads[2].text]], [REF, [threads[2].text, threads[0].text]], [' more', [threads[2].text]]]);
  assert.deepEqual(note.blocks[0].inlines.map((r) => [r.text, on(r)]), [['Look ', []], ['here', [threads[1].text]], [' too', []]]);
  assert.ok(note.blocks.some((b) => b.image?.src.startsWith('data:image/png')));
});

// --- files that others wrote

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="r"';
const r = (text) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const p = (inner) => `<w:p>${inner}</w:p>`;
const to = (id, kind = 'footnote') => `<w:r><w:${kind}Reference w:id="${id}"/></w:r>`;
const note = (id, inner, kind = 'footnote') => `<w:${kind} w:id="${id}">${inner}</w:${kind}>`;
const fileOf = (body, footnotes, { settings } = {}) => zipStore([
  { name: 'word/document.xml', data: `<w:document ${NS}><w:body>${body}</w:body></w:document>` },
  { name: 'word/_rels/document.xml.rels', data: `<Relationships><Relationship Id="a" Type="x/footnotes" Target="footnotes.xml"/>${settings ? '<Relationship Id="b" Type="x/settings" Target="settings.xml"/>' : ''}</Relationships>` },
  { name: 'word/footnotes.xml', data: `<w:footnotes ${NS}>${footnotes}</w:footnotes>` },
  ...(settings ? [{ name: 'word/settings.xml', data: `<w:settings ${NS}>${settings}</w:settings>` }] : []),
]);

test('numbers that Word was told to draw in another way are reported', async () => {
  const body = p(r('a') + to(1)) + p(r('b') + to(2));
  const notes = note(1, p(r(' one'))) + note(2, p(r(' two')));
  const lost = async (...args) => [...(await docxToIR(fileOf(...args))).skipped];
  assert.deepEqual(await lost(body, notes), []);
  assert.deepEqual(await lost(body, notes, { settings: '<w:footnotePr><w:numFmt w:val="decimal"/><w:footnote w:id="-1"/></w:footnotePr>' }), []);
  assert.deepEqual(await lost(body, notes, { settings: '<w:footnotePr><w:numFmt w:val="lowerLetter"/></w:footnotePr>' }), [['noteNumbers', 2]]);
  assert.deepEqual(await lost(`${body}<w:sectPr><w:footnotePr><w:numRestart w:val="eachPage"/></w:footnotePr></w:sectPr>`, notes), [['noteNumbers', 2]]);
});

test('a note that is not there, is empty, has only a table or refers to itself harms nothing', async () => {
  const table = `<w:tbl><w:tr><w:tc>${p(r('in a table'))}</w:tc></w:tr></w:tbl>`;
  const { ir, skipped } = await docxToIR(fileOf(
    p(r('a') + to(9) + to(1) + to(2) + to(3) + to(3)),
    note(1, '') + note(2, table + p('')) + note(3, p(r('see ') + to(3) + to(1) + to(2))),
  ));
  assert.deepEqual([...skipped], [['footnotes', 1]]);
  const { body, notes } = splitNotes(ir);
  assert.equal(body[0].inlines.map((x) => x.text).join(''), `a${REF.repeat(4)}`);
  assert.equal(notes.length, 3);
  assert.ok(notes.every((n) => n.blocks.length));
  assert.match(JSON.stringify(notes[1]), /in a table/);
  assert.match(JSON.stringify(notes[2]), /\[in a table\]/);
  checkDocx(irToDocx(ir));
});

for (const { name, TpwEditor } of backends) {
  test(`a Word file with notes goes through the editor (${name})`, async () => {
    const open = (ir) => {
      const editor = new TpwEditor();
      editor.load('', 0);
      importIR({ editor, index: new ModelIndex(editor), focus() {}, command(fn) { return !!fn({ editor, index: this.index, author: 1, now: () => 7 }, 0, 0); } }, ir, { replace: true });
      return documentIR(new ModelIndex(editor), { suggestions: 'keep' });
    };
    const { ir } = await docxToIR(new Uint8Array(readFileSync(new URL('./fixtures/word-footnotes.docx', import.meta.url))));
    const kept = open(ir);
    assert.deepEqual(said(kept), said(ir));
    assert.deepEqual(said((await again(kept)).ir), said(ir));

    // A note cannot hold a table in the editor, and its words stay in it.
    const table = `<w:tbl><w:tr><w:tc>${p(r('in a'))}</w:tc><w:tc>${p(r('table'))}</w:tc></w:tr></w:tbl>`;
    const odd = open((await docxToIR(fileOf(p(r('a') + to(1)) + p(r('b')), note(1, p(r(' before')) + table + p(r('after')))))).ir);
    const { body, notes } = splitNotes(odd);
    assert.equal(body.length, 2);
    assert.match(JSON.stringify(notes[0].blocks), /before.*in a.*table.*after/);
    checkDocx(irToDocx(odd));
  });
}
