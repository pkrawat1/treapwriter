// What an ordinary Word file has that the editor has no exact place for, and
// files that are broken or made to do harm. Each file is written out by hand.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { zipStore, unzipStore } from '../src/export/zip.js';
import { docxToIR } from '../src/export/docx-import.js';
import { irToDocx } from '../src/export/docx.js';
import { readComments } from '../src/export/docx-comments.js';
import { parseXml } from '../src/export/docx-xml.js';
import { importFileToIR } from '../src/export/doc-io.js';
import { parseHtml } from './html-parse.mjs';
import { suggestionValid } from '../src/format-attrs.js';
import { PAGE_BREAK } from '../src/clipboard-ir.js';

const P = 0, BULLET = 9, ORDERED = 10, TASK = 14;
const BOLD = 1, ITALIC = 2;
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS = `xmlns:w="${W}" xmlns:r="${R}" xmlns:mc="mc" xmlns:wp="wp" xmlns:wps="wps" xmlns:a="a" xmlns:v="v"`;

const rel = (type, target) => `<Relationship Id="${type}" Type="${R}/${type}" Target="${target}"/>`;

// A .docx around `body`. `styles`, `numbering` and `settings` are what is in
// those parts, and `parts` others by the type of the relationship to them.
function docxOf(body, { styles, numbering, settings, parts = {} } = {}) {
  const all = {
    ...(styles && { styles: ['styles.xml', `<w:styles ${NS}>${styles}</w:styles>`] }),
    ...(numbering && { numbering: ['numbering.xml', `<w:numbering ${NS}>${numbering}</w:numbering>`] }),
    ...(settings && { settings: ['settings.xml', settings] }),
    ...parts,
  };
  return zipStore([
    { name: 'word/document.xml', data: `<w:document ${NS}><w:body>${body}</w:body></w:document>` },
    { name: 'word/_rels/document.xml.rels', data: `<Relationships>${Object.entries(all).map(([type, [name]]) => rel(type, name)).join('')}</Relationships>` },
    ...Object.values(all).map(([name, data]) => ({ name: `word/${name}`.replace('word/../', ''), data })),
  ]);
}

const r = (text, rPr = '') => `<w:r><w:rPr>${rPr}</w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
const p = (content, pPr = '') => `<w:p><w:pPr>${pPr}</w:pPr>${content}</w:p>`;
const inList = (id, level = 0) => `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${id}"/></w:numPr>`;
const styled = (id) => `<w:pStyle w:val="${id}"/>`;
const mark = (type, inner = '') => `<w:r><w:fldChar w:fldCharType="${type}">${inner}</w:fldChar></w:r>`;
const field = (code, shown, form = '') => `${mark('begin', form)}<w:r><w:instrText xml:space="preserve">${code}</w:instrText></w:r>${mark('separate')}${shown}${mark('end')}`;
const who = 'w:id="1" w:author="Ada" w:date="2026-01-01T00:00:00Z"';

const words = (b) => b.inlines.map((x) => x.text).join('');
const read = async (...args) => (await docxToIR(docxOf(...args))).ir;
const shape = (ir) => ir.map((b) => [b.kind, words(b), b.attrs ?? null]);

describe('what an ordinary Word file has', () => {
  // As Word writes one: the box itself, and what older versions show for it.
  const box = (inner) => `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor><a:graphic><wps:wsp><wps:txbx><w:txbxContent>${inner}</w:txbxContent></wps:txbx></wps:wsp></a:graphic></wp:anchor></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent>${inner}</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r>`;

  test('the text of a text box follows the paragraph it is tied to, once', async () => {
    const link = p(field('HYPERLINK "https://example.com/"', r('a link')));
    const { ir, skipped } = await docxToIR(docxOf(
      p(r('Before ') + box(p(r('In the box', '<w:b/>')) + link) + r('after')) + p(r('Next'))
      + `<w:tbl><w:tr><w:tc>${p(r('cell') + box(p(r('in a cell'))))}</w:tc></w:tr></w:tbl>`
      + p(box(p(r('one') + box(p(r('box in a box')))) + p(r('two')))),
    ));
    assert.deepEqual(ir.filter((b) => !b.table).map(words), ['Before after', 'In the box', 'a link', 'Next', '', 'one', 'box in a box', 'two']);
    assert.equal(ir[1].inlines[0].marks, BOLD);
    assert.deepEqual(ir[2].inlines[0].attrs, { link: 'https://example.com/' });
    assert.deepEqual(ir.find((b) => b.table).table.rows[0][0].blocks.map(words), ['cell', 'in a cell']);
    assert.deepEqual([...skipped], [['textBoxes', 4]]);
  });

  test('a text box someone added or took out is suggested with its paragraphs, and stays out of a merge', async () => {
    const [body, one, two, next] = await read(p(r('Body') + `<w:ins ${who}>${box(p(r('one')) + p(r('two')))}</w:ins>`) + p(r('Next')));
    const { ins } = one.sug;
    assert.ok(suggestionValid(ins));
    assert.deepEqual([body.sug, one.inlines[0].attrs, two.sug, two.inlines[0].attrs, next.sug], [undefined, { ins }, { ins }, { ins }, undefined]);

    const gone = await read(p(r('Body') + `<w:del ${who}>${box(p(r('one')))}</w:del>`) + p(r('Next')));
    assert.deepEqual(gone.map((b) => [words(b), Object.keys(b.sug ?? {}), Object.keys(b.inlines[0].attrs ?? {})]), [['Body', [], []], ['one', ['join'], ['del']], ['Next', [], []]]);

    // The two paragraphs that would become one are still next to each other.
    const merged = await read(p(r('Body') + box(p(r('one'))), `<w:rPr><w:del ${who}/></w:rPr>`) + p(r('Next')) + p(r('Last')));
    assert.deepEqual(merged.map((b) => [words(b), Object.keys(b.sug ?? {})]), [['Body', []], ['Next', ['join']], ['one', []], ['Last', []]]);
  });

  test('a picture beside a text box in one drawing comes in too', async () => {
    const group = `<w:r><w:drawing><wp:docPr descr="a map"/><a:blip r:embed="image"/><w:txbxContent>${p(r('Caption'))}</w:txbxContent></w:drawing></w:r>`;
    const ir = await read(p(group), { parts: { image: ['media/a.png', PNG] } });
    assert.deepEqual(ir.map((b) => b.image?.alt ?? words(b)), ['a map', 'Caption']);
  });

  test('handwriting comes in as the picture there is of it', async () => {
    const ink = `<w:r><mc:AlternateContent><mc:Choice Requires="wpi"><w:drawing><w14:contentPart r:id="ink"/></w:drawing></mc:Choice><mc:Fallback><w:drawing><wp:docPr descr="signature"/><a:blip r:embed="image"/></w:drawing></mc:Fallback></mc:AlternateContent></w:r>`;
    const { ir, skipped } = await docxToIR(docxOf(p(r('Signed') + ink), { parts: { image: ['media/a.png', PNG] } }));
    assert.deepEqual(ir.map((b) => b.image?.alt ?? words(b)), ['Signed', 'signature']);
    assert.equal(skipped.size, 0);
  });

  test('a page break is one, and a column break keeps the words apart', async () => {
    const br = (type) => `<w:r><w:br w:type="${type}"/></w:r>`;
    assert.deepEqual((await read(
      p(r('one') + br('page') + r('two')) + p(r('one') + br('column') + r(' ') + r('two')) + p(br('page') + r('first')) + p(r('last') + br('page')) + p(r('a') + '<w:r><w:br/></w:r>' + br('page') + r('b')),
    )).map(words), ['one', PAGE_BREAK, 'two', 'one \u2028two', PAGE_BREAK, 'first', 'last', PAGE_BREAK, 'a', PAGE_BREAK, 'b']);
  });

  test('a large first letter is in its word again', async () => {
    const cap = (s) => p(r(s, '<w:position w:val="-9"/><w:b/><w:sz w:val="120"/>'), '<w:keepNext/><w:framePr w:dropCap="drop" w:lines="3"/>');
    const ir = await read(cap('O') + p(r('nce upon a time'), '<w:jc w:val="both"/>') + cap('X') + `<w:tbl><w:tr><w:tc>${p(r('c'))}</w:tc></w:tr></w:tbl>` + cap('E'));
    assert.deepEqual(ir[0], { kind: P, inlines: [{ text: 'O', marks: BOLD }, { text: 'nce upon a time', marks: 0 }], attrs: { align: 'justify' } });
    assert.deepEqual(ir.map((b) => (b.table ? 'table' : words(b))), ['Once upon a time', 'X', 'table', 'E']);
  });

  test('a paragraph that is hidden with its mark leaves no empty line', async () => {
    const hidden = '<w:vanish/>';
    assert.deepEqual((await read(p(r('a')) + p(r('secret', hidden), `<w:rPr>${hidden}</w:rPr>`) + p('') + p(r('b')))).map(words), ['a', '', 'b']);
  });

  test('symbols of Word\'s symbol fonts, inserted or typed', async () => {
    const sym = (font, char) => `<w:r><w:sym w:font="${font}" w:char="${char}"/></w:r>`;
    const { ir, skipped } = await docxToIR(docxOf(
      p(['F061', 'F057', 'F0A5', 'F0CE', 'F0D2', 'F0E5', 'F0F2', '0070'].map((c) => sym('Symbol', c)).join('')) + p(sym('Wingdings', 'F081') + sym('Wingdings 2', 'F050'))
      + p(r('angle '.concat('&#xF062;', '&#xF0B0;'), '<w:rFonts w:ascii="Symbol" w:hAnsi="Symbol"/>')) + p(sym('Webdings', 'F099')),
    ));
    // A character that is no private one stands for itself.
    assert.deepEqual(ir.map(words), ['\u03b1\u03a9\u221e\u2208\u00ae\u2211\u222bp', '\u2460\u2713', 'angle \u03b2\u00b0', '']);
    assert.deepEqual(ir[2].inlines.at(-1), { text: '\u03b2\u00b0', marks: 0 }, 'not in the font it no longer needs');
    assert.deepEqual([...skipped], [['symbols', 1]]);
  });

  test('the boxes and lists of an old form show their answers', async () => {
    const checkBox = (inner) => `<w:ffData><w:checkBox><w:sizeAuto/>${inner}</w:checkBox></w:ffData>`;
    const ir = await read([
      p(r('Yes ') + field(' FORMCHECKBOX ', '', checkBox('<w:default w:val="0"/><w:checked/>'))),
      p(r('No ') + field(' FORMCHECKBOX ', '', checkBox('<w:default w:val="1"/><w:checked w:val="0"/>'))),
      p(field(' FORMCHECKBOX ', '', checkBox('<w:default w:val="1"/>')) + r(' Maybe')),
      p(field(' FORMDROPDOWN ', '', '<w:ffData><w:ddList><w:result w:val="1"/><w:listEntry w:val="red"/><w:listEntry w:val="blue"/></w:ddList></w:ffData>')),
    ].join(''));
    assert.deepEqual(shape(ir), [[P, 'Yes \u2612', null], [P, 'No \u2610', null], [TASK, 'Maybe', { checked: 'true' }], [P, 'blue', null]]);
  });

  test('the address of a link field, whatever it has beside it', async () => {
    const linkOf = async (code) => (await read(p(field(code, r('x')))))[0].inlines[0].attrs?.link ?? null;
    assert.equal(await linkOf(' HYPERLINK "https://example.com/a" \\l "part" '), 'https://example.com/a#part');
    assert.equal(await linkOf(' HYPERLINK \\o "a tip" "https://example.com/b" \\t "_blank"'), 'https://example.com/b');
    assert.equal(await linkOf(' HYPERLINK https://example.com/c \\h'), 'https://example.com/c');
    assert.equal(await linkOf(' HYPERLINK \\l "_Toc1" '), null);
    assert.equal(await linkOf(' HYPERLINK "javascript:alert(1)" \\l "x"'), null);
  });

  test('a field without an end takes neither the text after it nor the links of the others', async () => {
    const good = p(field('HYPERLINK "https://example.com/"', r('link')));
    const ir = await read(p(mark('end') + r('one')) + p(mark('begin') + '<w:r><w:instrText>PAGE</w:instrText></w:r>' + r('two')) + good + p(r('three')));
    assert.deepEqual(ir.map(words), ['one', 'two', 'link', 'three']);
    assert.deepEqual(ir[2].inlines[0].attrs, { link: 'https://example.com/' });
  });

  test('right-to-left text goes by the properties Word has for it', async () => {
    const [cs, plain, off, latin] = await read([
      '<w:bCs/><w:iCs/><w:szCs w:val="40"/><w:rFonts w:cs="David"/><w:rtl/>', '<w:b/><w:rtl/>', '<w:b/><w:bCs w:val="0"/><w:rtl/>', '<w:bCs/><w:szCs w:val="40"/>',
    ].map((rPr) => p(r('\u05e9\u05dc\u05d5\u05dd', rPr), '<w:bidi/>')).join(''));
    assert.deepEqual(cs.inlines[0], { text: '\u05e9\u05dc\u05d5\u05dd', marks: BOLD | ITALIC, attrs: { font: 'David', size: '20pt' } });
    assert.deepEqual([plain, off, latin].map((b) => [b.inlines[0].marks, b.inlines[0].attrs]), [[BOLD, undefined], [0, undefined], [0, undefined]]);
  });

  test('bold and italics are written for right-to-left letters as well', async () => {
    const xml = new TextDecoder().decode(unzipStore(irToDocx([{ kind: P, inlines: [{ text: '\u05e9', marks: BOLD | ITALIC }] }])).get('word/document.xml'));
    assert.match(xml, /<w:rPr><w:b\/><w:bCs\/><w:i\/><w:iCs\/><w:rtl\/><\/w:rPr>/);
  });

  test('a left-to-right paragraph that starts with a Hebrew word stays one, saved and opened again', async () => {
    const ir = await read(p(r('\u05e9\u05dc\u05d5\u05dd is a greeting')) + p(r('\u05e9\u05dc\u05d5\u05dd'), '<w:bidi/>') + p(r('plain')));
    assert.deepEqual(ir.map((b) => b.attrs?.dir), ['ltr', 'rtl', undefined]);
    assert.deepEqual((await docxToIR(irToDocx(ir))).ir, ir);
    // macOS says nothing of a paragraph that it shows by its first letter.
    const mac = await read(p(r('\u05e9\u05dc\u05d5\u05dd')), { parts: { meta: ['../docProps/meta.xml', '<meta><generator>CocoaOOXMLWriter/2575</generator></meta>'] } });
    assert.equal(mac[0].attrs, undefined);
  });
});

describe('lists in a Word file', () => {
  const level = (n, extra = '', format = 'decimal') => `<w:lvl w:ilvl="${n}"><w:start w:val="1"/><w:numFmt w:val="${format}"/>${extra}</w:lvl>`;
  const abstract = (id, levels) => `<w:abstractNum w:abstractNumId="${id}">${levels}</w:abstractNum>`;
  const num = (id, def = id, extra = '') => `<w:num w:numId="${id}"><w:abstractNumId w:val="${def}"/>${extra}</w:num>`;
  const from = (n, start) => `<w:lvlOverride w:ilvl="${n}"><w:startOverride w:val="${start}"/></w:lvlOverride>`;

  test('List Bullet 2 and List Number 3 are deeper levels, though each is a list of its own', async () => {
    const names = ['List Bullet', 'List Bullet 2', 'List Number 3'];
    const ir = await read([1, 2, 3, 4, 1].map((n) => p(r(`s${n}`), styled(`s${n}`))).join('') + p(r('own'), styled('s2') + inList(1)), {
      styles: names.map((name, i) => `<w:style w:type="paragraph" w:styleId="s${i + 1}"><w:name w:val="${name}"/><w:pPr><w:numPr><w:numId w:val="${i + 1}"/></w:numPr></w:pPr></w:style>`).join('')
        + '<w:style w:type="paragraph" w:styleId="s4"><w:name w:val="Mine"/><w:basedOn w:val="s2"/></w:style>',
      numbering: [1, 2, 3].map((n) => abstract(n, level(0, `<w:pStyle w:val="s${n}"/>`, n < 3 ? 'bullet' : 'decimal'))).join('') + [1, 2, 3].map((n) => num(n)).join(''),
    });
    assert.deepEqual(shape(ir), [
      [BULLET, 's1', null], [BULLET, 's2', { indent: '1' }], [ORDERED, 's3', { indent: '2' }], [BULLET, 's4', { indent: '1' }], [BULLET, 's1', null], [BULLET, 'own', null],
    ]);
  });

  test('a list in a list style starts over where the file says so', async () => {
    const ir = await read(p(r('a'), inList(2)) + p(r('b'), inList(2)) + p(r('between')) + p(r('c'), inList(3)) + p(r('d'), inList(2)), {
      styles: `<w:style w:type="numbering" w:styleId="L"><w:name w:val="L"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>`,
      numbering: abstract(1, level(0)) + abstract(2, '<w:numStyleLink w:val="L"/>') + num(1) + num(2) + num(3, 2, from(0, 1)),
    });
    assert.deepEqual(shape(ir), [[ORDERED, 'a', null], [ORDERED, 'b', null], [P, 'between', null], [ORDERED, 'c', null], [ORDERED, 'd', null]]);
  });

  test('a deeper level starts over at the number its list gives it, and only after the levels it names', async () => {
    const ir = await read([[1, 0], [1, 1], [1, 0], [1, 1], [2, 0], [2, 1], [2, 2], [2, 1], [2, 2], [2, 0], [2, 2]].map(([id, n]) => p(r('x'), inList(id, n))).join(''), {
      numbering: abstract(1, level(0) + level(1)) + abstract(2, level(0) + level(1) + level(2, '<w:lvlRestart w:val="1"/>')) + num(1, 1, from(0, 1) + from(1, 3)) + num(2, 2, from(0, 1)),
    });
    assert.deepEqual(ir.map((b) => b.attrs?.start ?? null), [null, '3', null, '3', '1', null, null, null, '2', null, null]);
  });

  const text = (s) => `<w:lvlText w:val="${s}"/>`;

  test('the notice counts the bullets that show as another sign, and passes over those Word starts with', async () => {
    const signs = ['\uf0b7', 'o', '\uf0a7', '\u2022', '\u2013', '\uf0d8'];
    const { ir, skipped } = await docxToIR(docxOf(signs.map((_, i) => p(r('x'), inList(i + 1))).join('') + p(r('y'), inList(5)), {
      numbering: signs.map((s, i) => abstract(i + 1, level(0, text(s), 'bullet'))).join('') + signs.map((_, i) => num(i + 1)).join(''),
    }));
    assert.deepEqual([...skipped], [['bullets', 3]]);
    assert.ok(ir.every((b) => b.kind === BULLET));
  });

  const headings = [1, 2, 3].map((n) => `<w:style w:type="paragraph" w:styleId="h${n}"><w:name w:val="heading ${n}"/><w:pPr><w:numPr><w:ilvl w:val="${n - 1}"/><w:numId w:val="1"/></w:numPr></w:pPr></w:style>`).join('');

  test('the number of a heading stays as text in front of it, and the notice says so', async () => {
    const { ir, skipped } = await docxToIR(docxOf(
      [1, 2, 2, 3, 1, 3].map((n) => p(r('x'), styled(`h${n}`))).join('') + p(r('none'), styled('h1') + inList(0)) + p('', styled('h2')),
      { styles: headings, numbering: abstract(1, level(0, text('Article %1:'), 'upperRoman') + level(1, text('%1.%2')) + level(2, `<w:isLgl/>${text('%1.%2.%3')}`)) + num(1) },
    ));
    assert.deepEqual(ir.map((b) => [b.kind, words(b)]), [
      [1, 'Article I: x'], [2, 'I.1 x'], [2, 'I.2 x'], [3, '1.2.1 x'], [1, 'Article II: x'], [3, '2.1.1 x'], [1, 'none'], [2, ''],
    ]);
    assert.deepEqual([...skipped], [['headingNumbers', 6]]);
    assert.deepEqual((await docxToIR(irToDocx(ir))).ir, ir, 'and stays what it is when saved and opened again');
  });

  test('items numbered in another way than here are counted, and those that look the same are not', async () => {
    const same = [level(0, text('%1.')), level(1, text('%2.'), 'lowerLetter'), level(2, text('%3.'), 'lowerRoman')];
    const read = async (levels, items) => {
      const { ir, skipped } = await docxToIR(docxOf(items.map((n) => p(r('x'), inList(1, n))).join(''), { numbering: abstract(1, levels.join('')) + num(1) }));
      return [ir.map((b) => b.kind), [...skipped]];
    };
    assert.deepEqual(await read(same, [0, 1, 2, 2, 0]), [[ORDERED, ORDERED, ORDERED, ORDERED, ORDERED], []]);
    assert.deepEqual(await read([level(0), level(1, '', 'lowerLetter')], [0, 1]), [[ORDERED, ORDERED], []], 'a level that does not say how it looks');
    assert.deepEqual(await read([level(0, text('%1.'), 'upperLetter'), level(1, text('%1.%2')), same[2]], [0, 1, 1, 2]), [[ORDERED, ORDERED, ORDERED, ORDERED], [['listNumbers', 3]]]);
    assert.deepEqual(await read([level(0, text('(%1)'))], [0]), [[ORDERED], [['listNumbers', 1]]]);
    assert.deepEqual(await read([level(0, text(''))], [0]), [[P], []], 'Word shows no number here');
  });

  test('a number of a thousand million in Roman numerals or letters is no work', async () => {
    const lvl = (format) => `<w:lvl w:ilvl="0"><w:start w:val="999999999999"/><w:numFmt w:val="${format}"/>${text('%1')}</w:lvl>`;
    for (const format of ['upperRoman', 'lowerLetter', 'decimalZero']) {
      const ir = await read(p(r('x'), styled('h1')), { styles: headings, numbering: abstract(1, lvl(format)) + num(1) });
      assert.ok(words(ir[0]).length < 40);
    }
  });
});

test('text in all caps or small caps is counted where its capitals are lost', async () => {
  const caps = '<w:caps/>', small = '<w:smallCaps/>';
  const { ir, skipped } = await docxToIR(docxOf(
    p(r('Terms ', caps) + r('and', `<w:b/>${caps}`) + r(' plain') + r('Seller', small)) + p(r('Named', '<w:rStyle w:val="C"/>') + r('off', '<w:rStyle w:val="C"/><w:caps w:val="0"/>'))
      + p(r('ALREADY 12', caps) + r('hidden', `<w:vanish/>${caps}`)),
    { styles: '<w:style w:type="character" w:styleId="C"><w:name w:val="C"/><w:rPr><w:caps/></w:rPr></w:style>' },
  ));
  assert.deepEqual(ir.map(words), ['Terms and plainSeller', 'Namedoff', 'ALREADY 12'], 'the letters stay as they were typed');
  assert.deepEqual([...skipped], [['caps', 3]]);
});

describe('right-to-left text in a saved Word file', () => {
  const SHALOM = '\u05e9\u05dc\u05d5\u05dd', SALAM = '\u0633\u0644\u0627\u0645';
  const xmlOf = (ir, part = 'word/document.xml') => new TextDecoder().decode(unzipStore(irToDocx(ir)).get(part));
  // Each run as its text, in angle brackets where it is a right-to-left one.
  const runs = (...ir) => [...xmlOf(ir).matchAll(/<w:r>(?:<w:rPr>(.*?)<\/w:rPr>)?<w:t [^>]*>(.*?)<\/w:t>/g)].map(([, rPr = '', t]) => (rPr.includes('<w:rtl/>') ? `<${t}>` : t));
  const para = (text, attrs) => ({ kind: P, inlines: [{ text, marks: 0 }], ...(attrs && { attrs }) });

  test('letters of such a script are marked, with the signs and numbers that belong to them', () => {
    assert.deepEqual(runs(para(`${SHALOM}, ${SHALOM} 12.`)), [`<${SHALOM}, ${SHALOM} 12.>`]);
    assert.deepEqual(runs(para(`${SALAM} (Word 97) ${SALAM}!`)), [`<${SALAM} (>`, 'Word 97', `<) ${SALAM}!>`]);
    assert.deepEqual(runs(para(`He said ${SHALOM}, ${SHALOM}. Bye`)), ['He said ', `<${SHALOM}, ${SHALOM}>`, '. Bye']);
    assert.deepEqual(runs(para('plain, 12.')), ['plain, 12.']);
    assert.deepEqual(runs(para('12.', { dir: 'rtl' })), ['<12.>']);
  });

  test('a sign takes the direction of the text around it, whatever its own format', () => {
    const at = (text, marks = 0) => ({ text, marks });
    assert.deepEqual(runs({ kind: P, attrs: { dir: 'ltr' }, inlines: [at(SHALOM), at(' - ', BOLD), at(SHALOM), at(' a')] }), [`<${SHALOM}>`, '< - >', `<${SHALOM}>`, ' a']);
  });

  test('w:rtl comes last in the properties, and the styles are bold and italic for these letters too', () => {
    const file = [{ kind: P, inlines: [{ text: SHALOM, marks: BOLD | 32, attrs: { highlight: '#ffff00' } }] }];
    assert.match(xmlOf(file), /<w:b\/><w:bCs\/>.*<w:rtl\/><\/w:rPr>/);
    const styles = xmlOf(file, 'word/styles.xml');
    for (const id of ['Title', 'Heading1', 'Heading6']) assert.match(styles, new RegExp(`w:styleId="${id}".*?<w:b/><w:bCs/>`));
    assert.match(styles, /w:styleId="Quote".*?<w:i\/><w:iCs\/>/);
  });

  test('it opens again as it was, formats, links and suggestions included', async () => {
    const ins = 'abc:1:k';
    const ir = [
      para(`${SHALOM} Word 97, ${SHALOM}!`, { dir: 'rtl' }),
      { kind: P, inlines: [{ text: `a ${SHALOM} 1`, marks: BOLD | ITALIC, attrs: { font: 'David', size: '20pt' } }, { text: `${SALAM} b`, marks: 0, attrs: { link: 'https://example.com/' } }] },
      { kind: TASK, attrs: { dir: 'rtl' }, inlines: [{ text: SHALOM, marks: 0 }] },
    ];
    assert.deepEqual((await docxToIR(irToDocx(ir))).ir, ir);
    const suggested = [{ kind: P, inlines: [{ text: `${SHALOM} one `, marks: 0 }, { text: `two ${SALAM} three`, marks: 0, attrs: { ins } }] }];
    const back = (await docxToIR(irToDocx(suggested), { authorId: () => 1 })).ir;
    assert.deepEqual(back[0].inlines.map((x) => x.text), suggested[0].inlines.map((x) => x.text));
    assert.equal(new Set(back[0].inlines.map((x) => x.attrs?.ins).filter(Boolean)).size, 1, 'one suggestion stays one');
  });
});

test('highlighted text in Courier New is no code when it is opened again, and code is', async () => {
  const run = (text, marks, attrs) => ({ text, marks, ...(attrs && { attrs }) });
  const CODE = 8, link = 'https://example.com/';
  const ir = [{ kind: P, inlines: [
    run('typed', 0, { highlight: '#ffff00', font: 'Courier New' }), run('grey', 0, { highlight: '#f2f2f2', font: 'Courier New' }),
    run('code', CODE), run('marked', CODE, { highlight: '#ffff00' }), run('linked', CODE, { link }), run('link', 0, { link }),
  ] }];
  const file = irToDocx(ir);
  assert.deepEqual((await docxToIR(file)).ir, ir);
  // A file saved before code had a style of its own.
  const old = zipStore([...unzipStore(file)].map(([name, data]) => ({ name, data: /document|styles/.test(name) ? new TextDecoder().decode(data).replace(/InlineCode(Link)?/g, 'Gone') : data })));
  assert.deepEqual((await docxToIR(old)).ir[0].inlines.map((x) => Boolean(x.marks & CODE)), [true, true, true, true, false]);
});

describe('a file that is broken, or made to do harm', () => {
  test('styles, lists or links that cannot be read do not keep the text from opening', async () => {
    const good = { styles: '<w:style w:type="paragraph" w:styleId="h1"><w:name w:val="heading 1"/></w:style>', numbering: '<w:num w:numId="1"/>' };
    for (const part of ['styles', 'numbering']) {
      const { ir, skipped } = await docxToIR(docxOf(p(r('text'), styled('h1')) + p(r('item'), inList(1)), { ...good, [part]: '<w:broken' }));
      assert.deepEqual([ir.map(words), [...skipped]], [['text', 'item'], [['damaged', 1]]]);
    }
    const page = docxOf(`${p(r('text'))}<w:sectPr><w:headerReference w:type="default" r:id="header"/></w:sectPr>`, {
      styles: '<w:broken', parts: { header: ['header1.xml', `<w:hdr ${NS}>${p(r('H'), styled('h1'))}</w:hdr>`] },
    });
    assert.deepEqual((await docxToIR(page)).ir.map(words), ['text']);
    const all = [...unzipStore(docxOf(p(r('text')), good))].map(([name, data]) => ({ name, data: name.endsWith('.rels') ? '<Relationships' : data }));
    const { ir, skipped } = await docxToIR(zipStore(all));
    assert.deepEqual([ir.map(words), [...skipped]], [['text'], [['damaged', 1]]]);
  });

  test('a table that is nearly all holes comes in as its text', async () => {
    const n = 6000;
    const tc = (s) => `<w:tc>${p(r(s))}</w:tc>`;
    const rows = (before) => `<w:tr>${tc('a').repeat(before ? 1 : n)}</w:tr>${`<w:tr>${before}${tc('b')}</w:tr>`.repeat(n)}`;
    for (const before of ['', '<w:trPr><w:gridBefore w:val="1000"/></w:trPr>']) {
      const file = docxOf(`<w:tbl>${rows(before)}</w:tbl>`);
      const { ir, skipped } = await docxToIR(file);
      assert.ok(ir.every((b) => !b.table));
      assert.equal(ir.map(words).join(''), 'a'.repeat(before ? 1 : n) + 'b'.repeat(n));
      assert.deepEqual([...skipped], [['holedTables', 1]]);
    }
  });

  test('settings or a theme that cannot be read do not keep the text from opening', async () => {
    const header = `<w:hdr ${NS}><w:p><w:r><w:rPr><w:color w:themeColor="accent1"/></w:rPr><w:t>H</w:t></w:r></w:p></w:hdr>`;
    const { ir, kept } = await docxToIR(docxOf(`${p(r('text'))}<w:sectPr><w:headerReference w:type="default" r:id="header"/></w:sectPr>`, {
      settings: '<w:settings><w:broken', parts: { header: ['header1.xml', header], theme: ['theme/theme1.xml', '<a:theme><a:x>'] },
    }));
    assert.deepEqual([ir.map(words), kept], [['text'], 1]);
  });

  test('a header whose style is based on thousands of others', async () => {
    const styles = Array.from({ length: 30000 }, (_, i) => `<w:style w:type="paragraph" w:styleId="s${i}"><w:name w:val="s${i}"/><w:basedOn w:val="s${i - 1}"/></w:style>`).join('');
    const header = `<w:hdr ${NS}><w:p><w:pPr><w:pStyle w:val="s29999"/></w:pPr><w:r><w:t>H</w:t></w:r></w:p></w:hdr>`;
    const { ir } = await docxToIR(docxOf(`${p(r('text'))}<w:sectPr><w:headerReference w:type="default" r:id="header"/></w:sectPr>`, { styles, parts: { header: ['header1.xml', header] } }));
    assert.deepEqual(ir.map(words), ['text']);
  });

  test('a table whose cells say they are a part of a column wide, or less than none', async () => {
    const cell = (s, span) => `<w:tc><w:tcPr><w:gridSpan w:val="${span}"/></w:tcPr>${p(r(s))}</w:tc>`;
    const table = (before, ...cells) => `<w:tbl><w:tr><w:trPr><w:gridBefore w:val="${before}"/></w:trPr>${cells.join('')}</w:tr></w:tbl>`;
    const ir = await read(table(0, cell('a', 1.5), cell('b', 1)) + p(r('x')) + table(-3, cell('c', -2), cell('d', 0)));
    assert.deepEqual(ir.filter((b) => b.table).map((b) => b.table.rows[0].map((c) => c.blocks.map(words).join())), [['a', 'b'], ['c', 'd']]);
  });

  test('answers to answers, ever on or in a ring, are read quickly and each once', () => {
    const read = (pairs) => readComments({
      comments: parseXml(`<w:comments>${pairs.map(([id]) => `<w:comment w:id="${id}" w:author="A"><w:p w14:paraId="p${id}"><w:r><w:t>c${id}</w:t></w:r></w:p></w:comment>`).join('')}</w:comments>`),
      commentsExtended: parseXml(`<w15:commentsEx>${pairs.map(([id, to]) => `<w15:commentEx w15:paraId="p${id}" w15:paraIdParent="p${to}"/>`).join('')}</w15:commentsEx>`),
    }).threads.map((t) => 1 + t.replies.length);
    assert.deepEqual(read([[1, 2], [2, 1], [3, 1]]).reduce((a, b) => a + b), 3);
    read(Array.from({ length: 500 }, (_, i) => [i, i - 1]));
    const since = performance.now();
    assert.deepEqual(read(Array.from({ length: 12000 }, (_, i) => [i, i - 1])), [12000]);
    assert.ok(performance.now() - since < 3000);
  });
});

test('pictures of a web page or a Markdown file that lie beside it are counted', async () => {
  const skipped = async (name, text) => [...(await importFileToIR(new File([text], name), { parse: parseHtml })).skipped];
  assert.deepEqual(await skipped('a.html', '<p>a<img src="a_files/one.png"><img src="https://a.example/two.png"></p>'), [['linked', 1]]);
  assert.deepEqual(await skipped('a.md', 'text\n\n![one](one.png)\n'), [['linked', 1]]);
});

test('a name with a dollar sign in it breaks no file', async () => {
  const blocks = [{ kind: P, inlines: [{ text: 'a', marks: 0 }], attrs: { align: 'center' } }, { kind: P, inlines: [{ text: 'b', marks: 0 }], sug: { split: 'abc:1:k' } }];
  for (const name of ['Ca$&h', 'O$\'Hara', '$$', '$`']) {
    const file = irToDocx(blocks, { authorName: () => name });
    const seen = [];
    const { ir } = await docxToIR(file, { authorId: (n) => seen.push(n) });
    assert.deepEqual([seen, ir.map(words)], [[name], ['a', 'b']]);
  }
});

test('saving a file takes time in step with its length', () => {
  const save = (n) => {
    const ir = Array.from({ length: n }, (_, i) => ({ kind: P, inlines: [{ text: `a paragraph of plain text, number ${i}`, marks: 0 }] }));
    const since = performance.now();
    irToDocx(ir);
    return performance.now() - since;
  };
  save(500);
  const small = save(4000);
  assert.ok(save(32000) < small * 20 + 400);
});
