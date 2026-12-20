// Rich clipboard for the DOM view: parsing real Word, Google Docs,
// LibreOffice and web clipboard HTML (fixtures/), the copy/paste round trip,
// and pasting into both backends: kinds and attributes on the right blocks,
// tables, cells, images, one undo step, and collab convergence on the core.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseHtml } from './html-parse.mjs';
import { backends } from './dom-backends.mjs';
import { parseClipboardHtml, htmlToIR, detectSource } from '../src/clipboard-parse.js';
import { irToClipboardHtml, irToHtml, irToText } from '../src/clipboard-html.js';
import { pasteIR, rangeToClipIR, flattenToBlock } from '../src/clipboard-paste.js';
import { plainTextToIR } from '../src/clipboard-transfer.js';
import { applyIR } from '../src/clipboard.js';
import { ModelIndex } from '../src/dom/model.js';

const P = 0, H1 = 1, H2 = 2, QUOTE = 7, CODE = 8, BULLET = 9, ORDERED = 10, TABLE = 11, CELL = 13, TASK = 14;
const BOLD = 1, ITALIC = 2, UNDERLINE = 4, STRIKE = 16, SUB = 32, SUP = 64;
const SB = '\u2028';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const parse = (html) => parseClipboardHtml(html, parseHtml);

// [kind, attrs|null, [[text, marks, attrs|null]...]] per block, tables as
// their cell texts: what the assertions below read.
function shape(ir) {
  return ir.map((b) => {
    if (b.table) return ['table', b.table.rows.map((r) => r.map((c) => (c.covered ? '^' : c.blocks.map((x) => x.inlines.map((i) => i.text).join('')).join('|'))))];
    if (b.image) return ['image', b.image.src, b.image.alt];
    return [b.kind, b.attrs ?? null, b.inlines.map((i) => [i.text, i.marks, i.attrs ?? null])];
  });
}

describe('source detection', () => {
  test('each fixture is recognised', () => {
    assert.equal(detectSource(fixture('word-mixed.html')), 'word');
    assert.equal(detectSource(fixture('gdocs-mixed.html')), 'gdocs');
    assert.equal(detectSource(fixture('libreoffice.html')), 'libreoffice');
    assert.equal(detectSource(fixture('web-page.html')), 'web');
    assert.equal(detectSource(irToClipboardHtml([{ kind: P, inlines: [] }])), 'wordgard');
  });
});

describe('Microsoft Word clipboard HTML', () => {
  const ir = parse(fixture('word-mixed.html'));
  const s = shape(ir);
  test('heading, marks, colour and highlight; default black dropped', () => {
    assert.deepEqual(s[0], [H1, null, [['Quarterly report', 0, null]]]);
    assert.deepEqual(s[1][2], [
      ['Sales were ', 0, null], ['up', BOLD, null], [' and costs were ', 0, null], ['down', ITALIC, null],
      [', ', 0, null], ['mostly', UNDERLINE, null], [' thanks to ', 0, null], ['the new', 0, { color: '#c00000' }],
      [' ', 0, null], ['pricing', 0, { highlight: 'yellow' }], ['.', 0, null],
    ]);
    assert.deepEqual(s[2], [P, null, [['Plain black text from a template.', 0, null]]]);
  });
  test('an <o:p>&nbsp;</o:p> paragraph is an empty paragraph', () => {
    assert.deepEqual(s[3], [P, null, []]);
  });
  test('MsoListParagraph runs become nested bullet and numbered lists, markers dropped', () => {
    assert.deepEqual(s.slice(4, 9).map((b) => [b[0], b[1], b[2].map((r) => r[0]).join('')]), [
      [BULLET, null, 'First point'],
      [BULLET, { indent: '1' }, 'Nested point'],
      [BULLET, null, 'Second point'],
      [ORDERED, null, 'Step one'],
      [ORDERED, null, 'Step two H2O x2'],
    ]);
    assert.deepEqual(s[8][2].filter((r) => r[1]).map((r) => [r[0], r[1]]), [['two', STRIKE], ['2', SUB], ['2', SUP]]);
  });
  test('alignment, http links kept, Word bookmarks dropped, margin indent', () => {
    assert.deepEqual(s[9], [P, { align: 'center' }, [
      ['Centred line with a ', 0, null], ['link', 0, { link: 'https://example.com/report' }], [' and an internal one.', 0, null],
    ]]);
    assert.deepEqual(s[10], [P, { indent: '1' }, [['Indented once.', 0, null]]]);
  });
  test('the table keeps its cells, bold headers and cell widths; file: images vanish', () => {
    assert.deepEqual(s[11], ['table', [['Region', 'Total'], ['North', '42']]]);
    assert.equal(ir[11].table.colwidths, '301,301');
    assert.equal(ir[11].table.rows[0][0].blocks[0].inlines[0].marks, BOLD);
    assert.deepEqual(s[12], [P, null, [['After the picture.', 0, null]]]);
    assert.equal(s.length, 13);
  });
});

describe('Google Docs clipboard HTML', () => {
  const ir = parse(fixture('gdocs-mixed.html'));
  const s = shape(ir);
  test('the docs-internal-guid <b> wrapper does not bold everything', () => {
    assert.deepEqual(s[0], [H2, null, [['Project notes', 0, null]]]);
  });
  test('span styles become marks; Docs link styling is not kept as underline/colour', () => {
    assert.deepEqual(s[1][2], [
      ['Normal, ', 0, null], ['bold', BOLD, null], [', ', 0, null], ['italic', ITALIC, null], [', ', 0, null],
      ['underlined', UNDERLINE, null], [', ', 0, null], ['struck', STRIKE, null], [' and ', 0, null],
      ['red on yellow', 0, { color: '#ff0000', highlight: '#ffff00' }], ['. E = mc', 0, null], ['2', SUP, null],
      ['. See ', 0, null], ['the docs', 0, { link: 'https://www.example.org/docs' }], ['.', 0, null],
    ]);
  });
  test('a <br> between blocks is an empty paragraph; the Apple newline marker is not', () => {
    assert.deepEqual(s[2], [P, null, []]);
    assert.notDeepEqual(s[s.length - 1], [P, null, []]);
  });
  test('aria-level lists nest', () => {
    assert.deepEqual(s.slice(3, 7).map((b) => [b[0], b[1], b[2][0][0]]), [
      [BULLET, null, 'Top item'], [BULLET, { indent: '1' }, 'Sub item'], [BULLET, null, 'Another top item'], [ORDERED, null, 'Numbered'],
    ]);
  });
  test('centred paragraph, merged table cell and image', () => {
    assert.deepEqual(s[7], [P, { align: 'center' }, [['Centred', 0, null]]]);
    assert.deepEqual(s[8], ['table', [['Merged header', '^'], ['A1', 'B1']]]);
    assert.deepEqual(ir[8].table.rows[0][0].attrs, { colspan: '2' });
    assert.equal(ir[8].table.colwidths, '301,301');
    assert.deepEqual(s[9], ['image', 'https://lh7-us.googleusercontent.com/docsz/AD_4nXabc123', '']);
    assert.equal(ir[9].image.width, 120);
    assert.equal(s.length, 10);
  });
});

describe('LibreOffice clipboard HTML', () => {
  const s = shape(parse(fixture('libreoffice.html')));
  test('heading, marks, <font color>, nested ordered list, cm indent, empty line, right align', () => {
    assert.deepEqual(s.map((b) => [b[0], b[1], b[2].map((r) => r[0]).join('')]), [
      [H1, null, 'Minutes'],
      [P, null, 'Bold and italic with colour and marker.'],
      [ORDERED, null, 'One'],
      [ORDERED, null, 'Two'],
      [ORDERED, { indent: '1' }, 'Two a'],
      [P, { indent: '1' }, 'Indented paragraph'],
      [P, null, ''],
      [P, { align: 'right' }, 'Right aligned'],
    ]);
    assert.deepEqual(s[1][2].filter((r) => r[2]), [['colour', 0, { color: '#2a6099' }], ['marker', 0, { highlight: '#ffff00' }]]);
  });
});

describe('generic web page: structural, allowlist sanitising', () => {
  const ir = parse(fixture('web-page.html'));
  const all = JSON.stringify(ir);
  test('no script, style, iframe or hidden text, no unsafe URL, no foreign fonts or classes', () => {
    for (const bad of ['alert', 'cookie', 'steal', 'javascript', 'svg', 'Hidden text', 'evil', '/relative', 'apple-system', 'display']) {
      assert.ok(!all.includes(bad), `${bad} leaked into ${all}`);
    }
  });
  test('structure survives', () => {
    const s = shape(ir);
    assert.deepEqual(s[0], [3, null, [['A web article', 0, null]]]);
    assert.deepEqual(s[1][2], [['Intro with a bad link, ', 0, null], ['a good link', 0, { link: 'https://good.example/x?a=1&b=2' }], [' and a relative one.', 0, null]]);
    assert.deepEqual(s[2], ['image', 'https://cdn.example/pic.png', 'A [bracketed picture']);
    assert.deepEqual(s.slice(3, 5).map((b) => [b[0], b[2].map((r) => r[0]).join('')]), [[QUOTE, 'Quoted marked line'], [QUOTE, 'Second quoted line']]);
    assert.deepEqual(s[3][2][1], ['marked', 0, { highlight: 'yellow' }]);
    assert.deepEqual(s.slice(5, 9).map((b) => [b[0], b[1], b[2][0][0]]), [
      [CODE, { lang: 'js' }, 'const a = 1;'], [CODE, { lang: 'js' }, 'if (a < 2) {'], [CODE, { lang: 'js' }, '  run();'], [CODE, { lang: 'js' }, '}'],
    ]);
    assert.deepEqual(s.slice(9, 11).map((b) => [b[0], b[1], b[2][0][0]]), [[TASK, { checked: 'true' }, 'Done thing'], [TASK, { checked: 'false' }, 'Open thing']]);
    assert.deepEqual(s[11], [P, null, [[`Loose text in a div${SB}with a line break`, 0, null]]]);
    assert.deepEqual(s[12], ['table', [['Tall', 'R1'], ['^', 'R2']]]);
    assert.equal(s.length, 13);
  });
});

// Everything copy can produce, for the lossless round trip.
const RICH = [
  { kind: H1, inlines: [{ text: 'Title', marks: 0 }], attrs: { align: 'center' } },
  {
    kind: P,
    attrs: { indent: '2' },
    inlines: [
      { text: 'plain ', marks: 0 },
      { text: 'bold link', marks: BOLD, attrs: { link: 'https://a.example/?q=1&r=<2>' } },
      { text: ' link', marks: 0, attrs: { link: 'https://a.example/?q=1&r=<2>' } },
      { text: ' s', marks: STRIKE },
      { text: '2', marks: SUB },
      { text: 'n', marks: SUP | ITALIC },
      { text: 'red', marks: UNDERLINE, attrs: { color: '#ff0000', highlight: 'rgb(255,255,0)' } },
      { text: 'font', marks: 0, attrs: { font: '"Times New Roman", serif', size: '14pt' } },
      { text: `a${SB}b <&>`, marks: 8 },
    ],
  },
  { kind: QUOTE, inlines: [{ text: 'q1', marks: 0 }] },
  { kind: QUOTE, inlines: [{ text: 'q2', marks: ITALIC }] },
  { kind: BULLET, inlines: [{ text: 'b0', marks: 0 }] },
  { kind: BULLET, inlines: [{ text: 'b1', marks: 0 }], attrs: { indent: '1' } },
  { kind: ORDERED, inlines: [{ text: 'o2', marks: 0 }], attrs: { indent: '2' } },
  { kind: ORDERED, inlines: [{ text: 'o2b', marks: 0 }], attrs: { indent: '2' } },
  { kind: TASK, inlines: [{ text: 't1', marks: 0 }], attrs: { indent: '1', checked: 'true' } },
  { kind: BULLET, inlines: [{ text: 'b0b', marks: 0 }] },
  { kind: TASK, inlines: [{ text: 'todo', marks: 0 }], attrs: { checked: 'false' } },
  { kind: CODE, inlines: [{ text: 'fn main() {', marks: 0 }], attrs: { lang: 'rust' } },
  { kind: CODE, inlines: [{ text: '  x < y && z', marks: 0 }], attrs: { lang: 'rust' } },
  { kind: P, inlines: [] },
  { kind: P, inlines: [], image: { src: 'https://img.example/a.png', alt: 'A pic', width: 320 } },
  {
    kind: TABLE,
    inlines: [],
    table: {
      colwidths: '120,80,90',
      rows: [
        [{ blocks: [{ kind: P, inlines: [{ text: 'wide', marks: BOLD }] }], attrs: { colspan: '2' } }, { blocks: [], covered: true }, { blocks: [{ kind: P, inlines: [{ text: 'tall', marks: 0 }] }], attrs: { rowspan: '2' } }],
        [{ blocks: [{ kind: P, inlines: [{ text: 'c1', marks: 0 }] }, { kind: BULLET, inlines: [{ text: 'in cell', marks: 0 }] }] }, { blocks: [] }, { blocks: [], covered: true }],
      ],
    },
  },
  { kind: P, inlines: [{ text: 'end', marks: 0 }], attrs: { align: 'justify' } },
];

describe('copy HTML round trip', () => {
  test('irToClipboardHtml -> parse is lossless for every kind, mark and attribute', () => {
    const html = irToClipboardHtml(RICH);
    assert.deepEqual(parse(html), RICH);
  });
  test('the HTML is plain semantic markup', () => {
    const html = irToHtml(RICH);
    for (const tag of ['<h1 style="text-align:center">', '<a href="https://a.example/?q=1&amp;r=&lt;2&gt;"><strong>bold link</strong> link</a>', '<s>', '<sub>', '<sup>', '<ul><li>b0<ul><li data-indent', '<ol>', '<ul data-type="taskList"><li data-type="taskItem" data-checked="true">', '<pre data-lang="rust"><code class="language-rust">fn main() {\n  x &lt; y &amp;&amp; z</code></pre>', '<blockquote><p>q1</p><p><em>q2</em></p></blockquote>', '<td colspan="2"', '<td rowspan="2"', '<img src="https://img.example/a.png" alt="A pic" width="320">', '<br>']) {
      assert.ok(html.includes(tag.replace('<ul><li>b0<ul><li data-indent', '<ul><li>b0<ul><li>b1')), `missing ${tag} in ${html}`);
    }
    assert.ok(!/class="(?!language-)/.test(html));
  });
  test('text/plain reads like Markdown', () => {
    assert.equal(
      irToText(RICH),
      [
        'Title', `plain bold link link s2nredfonta\nb <&>`, '> q1', '> q2', '- b0', '  - b1', '    1. o2', '    2. o2b',
        '  - [x] t1', '- b0b', '- [ ] todo', 'fn main() {', '  x < y && z', '', 'A pic', 'wide\ttall', 'c1 in cell\t', 'end',
      ].join('\n'),
    );
  });
  test('values from the model are re-checked on copy', () => {
    const html = irToHtml([{ kind: P, inlines: [{ text: 'x', marks: 0, attrs: { link: 'javascript:alert(1)', color: 'red;background:url(x)' } }] }]);
    assert.equal(html, '<p>x</p>');
  });
});

// --- pasting into both backends

const ctxFor = (editor) => ({ editor, index: new ModelIndex(editor), author: 1, now: () => 7 });

function leaves(editor) {
  const all = editor.blocks(0, editor.blockCount());
  const out = [];
  all.forEach((b, i) => {
    const next = all[i + 1];
    if (next && next.depth > b.depth) return;
    const attrs = Object.fromEntries(Object.entries(b.attrs ?? {}).filter(([k]) => ['indent', 'align', 'checked', 'lang'].includes(k)));
    out.push([b.kind, b.text, Object.keys(attrs).length ? attrs : null]);
  });
  return out;
}

function at(editor, i, off = 0) {
  return editor.blocks(i, i + 1)[0].pos + off;
}

for (const { name, WgEditor } of backends) {
  const isCore = name === 'wasm';
  describe(`pasteIR [${name}]`, () => {
    test('kinds, attrs and marks land on the right blocks', () => {
      const ed = new WgEditor();
      ed.load('first\nlast', 0);
      const ir = parse(fixture('word-mixed.html')).filter((b) => !b.table);
      const sel = pasteIR(ctxFor(ed), at(ed, 0, 5), at(ed, 0, 5), ir);
      const got = leaves(ed);
      assert.deepEqual(got.slice(0, 2), [[P, 'firstQuarterly report', null], [P, 'Sales were up and costs were down, mostly thanks to the new pricing.', null]]);
      assert.deepEqual(got.slice(4, 9), [
        [BULLET, 'First point', null], [BULLET, 'Nested point', { indent: '1' }], [BULLET, 'Second point', null],
        [ORDERED, 'Step one', null], [ORDERED, 'Step two H2O x2', null],
      ]);
      assert.deepEqual(got.slice(9, 12), [[P, 'Centred line with a link and an internal one.', { align: 'center' }], [P, 'Indented once.', { indent: '1' }], [P, 'After the picture.', null]]);
      assert.deepEqual(got[12], [P, 'last', null]);
      assert.equal(sel.head, at(ed, 11, 'After the picture.'.length));
      const marks = (bi, off) => ed.blocks(bi, bi + 1)[0].spans.reduce((acc, sp) => {
        acc.list.push(...Array(sp[0]).fill(sp));
        return acc;
      }, { list: [] }).list[off];
      assert.equal(marks(1, 11)[2], BOLD);
      assert.equal(marks(1, 52)[3]?.color, '#c00000');
      assert.equal(marks(8, 5)[2], STRIKE);
      assert.equal(marks(8, 10)[2], SUB);
      assert.equal(marks(8, 14)[2], SUP);
      assert.equal(marks(9, 20)[3]?.link, 'https://example.com/report');
    });

    test('one undo removes the whole paste', () => {
      const ed = new WgEditor();
      ed.load('host', 0);
      const before = JSON.stringify(leaves(ed));
      pasteIR(ctxFor(ed), at(ed, 0, 2), at(ed, 0, 2), RICH.filter((b) => !b.table && !b.image));
      assert.ok(ed.blockCount() > 5);
      ed.undo();
      assert.equal(ed.textContent(0, ed.len()), 'host');
      if (isCore) assert.equal(JSON.stringify(leaves(ed)), before);
    });

    test('plain text lines take the kind of the block they land in', () => {
      const ed = new WgEditor();
      ed.load('item\nafter', 0);
      ed.setBlockKind(at(ed, 0), at(ed, 0), BULLET, 0, 0);
      ed.setBlockAttr(at(ed, 0), at(ed, 0), 'indent', '1', 0, 0);
      pasteIR(ctxFor(ed), at(ed, 0, 4), at(ed, 0, 4), plainTextToIR('A\nB\nC'));
      assert.deepEqual(leaves(ed), [
        [BULLET, 'itemA', { indent: '1' }], [BULLET, 'B', { indent: '1' }], [BULLET, 'C', { indent: '1' }], [P, 'after', null],
      ]);
    });

    test('plain text in a code block stays code', () => {
      const ed = new WgEditor();
      ed.load('x', 0);
      ed.setBlockKind(at(ed, 0), at(ed, 0), CODE, 0, 0);
      pasteIR(ctxFor(ed), at(ed, 0, 1), at(ed, 0, 1), plainTextToIR('  a\n<b>'));
      assert.deepEqual(leaves(ed), [[CODE, 'x  a', null], [CODE, '<b>', null]]);
    });

    test('a rich block pasted into an empty paragraph takes its kind', () => {
      const ed = new WgEditor();
      ed.load('a\n\nb', 0);
      pasteIR(ctxFor(ed), at(ed, 1), at(ed, 1), [{ kind: H2, inlines: [{ text: 'Head', marks: 0 }] }]);
      assert.deepEqual(leaves(ed), [[P, 'a', null], [H2, 'Head', null], [P, 'b', null]]);
    });

    test('a fragment pasted mid-line keeps the line\'s kind', () => {
      const ed = new WgEditor();
      ed.load('Heading', 0);
      ed.setBlockKind(at(ed, 0), at(ed, 0), H1, 0, 0);
      pasteIR(ctxFor(ed), at(ed, 0, 4), at(ed, 0, 4), [{ kind: P, inlines: [{ text: 'XY', marks: BOLD }] }]);
      assert.deepEqual(leaves(ed), [[H1, 'HeadXYing', null]]);
    });

    test('an image lands as its own paragraph, even mid-line', () => {
      const ed = new WgEditor();
      ed.load('abcd', 0);
      const img = { kind: P, inlines: [], image: { src: 'data:image/png;base64,iVBORw0KGgo=', alt: 'shot' } };
      pasteIR(ctxFor(ed), at(ed, 0, 2), at(ed, 0, 2), [img]);
      assert.deepEqual(leaves(ed), [[P, 'ab', null], [P, '![shot](data:image/png;base64,iVBORw0KGgo=)', null], [P, 'cd', null]]);
    });

    test('text pasted at either edge of an image goes beside it, not into its pattern', () => {
      const img = '![x](https://i.example/p.png)';
      for (const [off, want] of [[img.length, [img, 'T']], [0, ['T', img]]]) {
        const ed = new WgEditor();
        ed.load(`a\n${img}\nb`, 0);
        pasteIR(ctxFor(ed), at(ed, 1, off), at(ed, 1, off), plainTextToIR('T'));
        assert.deepEqual(leaves(ed).map((l) => l[1]), ['a', ...want, 'b']);
      }
    });

    test('a table pasted into an empty paragraph inserts a table, cells filled', () => {
      const ed = new WgEditor();
      ed.load('top\n\nbottom', 0);
      const ir = parse(fixture('gdocs-mixed.html')).filter((b) => b.table);
      const sel = pasteIR(ctxFor(ed), at(ed, 1), at(ed, 1), ir);
      const all = ed.blocks(0, ed.blockCount());
      assert.equal(all.filter((b) => b.kind === TABLE).length, 1);
      const cells = all.filter((b) => b.kind === CELL);
      // The core lays spans out as HTML does, with no cell under the merge;
      // the mock, which cannot merge, keeps the covered cell.
      const want = isCore ? ['Merged header', 'A1', 'B1'] : ['Merged header', '', 'A1', 'B1'];
      assert.deepEqual(cells.map((c) => c.text), want);
      assert.deepEqual(cells[0].attrs, { colspan: '2' });
      assert.deepEqual(all.find((b) => b.kind === TABLE).attrs, { colwidths: '301,301' });
      const l = leaves(ed);
      assert.deepEqual(l[0], [P, 'top', null]);
      assert.deepEqual(l.slice(-2), [[P, '', null], [P, 'bottom', null]]);
      // The caret ends in the empty paragraph after the table.
      const after = ed.blocks(ed.blockCount() - 2, ed.blockCount() - 1)[0];
      assert.equal(sel.head, after.pos);
    });

    test('a table pasted mid-line splits the line around it', () => {
      const ed = new WgEditor();
      ed.load('leftright', 0);
      ed.setBlockKind(at(ed, 0), at(ed, 0), H1, 0, 0);
      pasteIR(ctxFor(ed), at(ed, 0, 4), at(ed, 0, 4), parse('<table><tr><td>a</td><td>b</td></tr></table>'));
      const l = leaves(ed);
      assert.deepEqual(l[0], [H1, 'left', null]);
      assert.deepEqual(l[l.length - 1], [H1, 'right', null]);
      assert.deepEqual(ed.blocks(0, ed.blockCount()).filter((b) => b.kind === CELL).map((c) => c.text), ['a', 'b']);
    });

    test('pasting into a table cell pastes inline content only', () => {
      const ed = new WgEditor();
      ed.load('', 0);
      ed.insertTable(0, 1, 2, 0, 0);
      const cells = () => ed.blocks(0, ed.blockCount()).filter((b) => b.kind === CELL);
      const cellLeaf = ed.blocks(0, ed.blockCount()).findIndex((b) => b.kind === CELL) + 1;
      const pos = at(ed, cellLeaf);
      const before = ed.blockCount();
      pasteIR(ctxFor(ed), pos, pos, parse('<h1>Big</h1><ul><li>x</li></ul><table><tr><td>t1</td><td>t2</td></tr></table>'));
      assert.equal(ed.blockCount(), before, 'no blocks added inside or around the table');
      assert.equal(cells()[0].text, `Big${SB}x${SB}t1\tt2`);
      assert.equal(ed.blocks(cellLeaf, cellLeaf + 1)[0].kind, P);
    });

    test('the whole Docs fixture pastes and copies back the same', { skip: !isCore && 'the mock keeps one line per cell' }, () => {
      const ed = new WgEditor();
      ed.load('', 0);
      const ir = parse(fixture('gdocs-mixed.html'));
      pasteIR(ctxFor(ed), at(ed, 0), at(ed, 0), ir);
      const copied = rangeToClipIR(new ModelIndex(ed), at(ed, 0), ed.len());
      // The empty paragraph that stays after the table is the only extra.
      assert.deepEqual(copied.slice(0, ir.length), ir);
    });

    test('the rich IR survives paste then copy', { skip: !isCore && 'the mock keeps one line per cell' }, () => {
      const ed = new WgEditor();
      ed.load('', 0);
      pasteIR(ctxFor(ed), at(ed, 0), at(ed, 0), RICH);
      const copied = rangeToClipIR(new ModelIndex(ed), at(ed, 0), ed.len());
      assert.deepEqual(copied, RICH);
    });

    test('copy inside one cell is that text, across cells the touched rows', () => {
      const ed = new WgEditor();
      ed.load('', 0);
      pasteIR(ctxFor(ed), at(ed, 0), at(ed, 0), parse('<p>before</p><table><tr><td>a1</td><td>b1</td></tr><tr><td>a2</td><td>b2</td></tr><tr><td>a3</td><td>b3</td></tr></table>'));
      const idx = new ModelIndex(ed);
      const leafOf = (text) => idx.rowsBetween(0, ed.blockCount()).find((r) => r.leaf && r.text === text);
      const a2 = leafOf('a2');
      assert.deepEqual(shape(rangeToClipIR(idx, a2.start, a2.start + 1)), [[P, null, [['a', 0, null]]]]);
      const b2 = leafOf('b2');
      assert.deepEqual(shape(rangeToClipIR(idx, a2.start, b2.start + 2)), [['table', [['a2', 'b2']]]]);
      const before = leafOf('before');
      assert.deepEqual(shape(rangeToClipIR(idx, before.start + 3, b2.start + 1)), [[P, null, [['ore', 0, null]]], ['table', [['a1', 'b1'], ['a2', 'b2']]]]);
    });

    test('legacy applyIR puts kinds and marks on the right blocks', () => {
      const ed = new WgEditor();
      ed.load('x', 0);
      applyIR(ed, at(ed, 0), at(ed, 0, 1), [
        { kind: H1, inlines: [{ text: 'one', marks: 0 }] },
        { kind: BULLET, inlines: [{ text: 'two', marks: 0 }, { text: 'B', marks: BOLD }] },
        { kind: QUOTE, inlines: [{ text: 'three', marks: ITALIC }] },
      ], 1, 1);
      assert.deepEqual(leaves(ed).map((b) => [b[0], b[1]]), [[H1, 'one'], [BULLET, 'twoB'], [QUOTE, 'three']]);
      assert.equal(ed.blocks(1, 2)[0].spans.find((s) => s[2] === BOLD)[0], 1);
      assert.equal(ed.blocks(2, 3)[0].spans[0][2], ITALIC);
    });
  });
}

describe('flattenToBlock', () => {
  test('blocks join with line breaks, cells with tabs, images drop', () => {
    const b = flattenToBlock([
      { kind: H1, inlines: [{ text: 'a', marks: BOLD }] },
      { kind: P, inlines: [], image: { src: 'https://x/y.png', alt: '' } },
      { kind: TABLE, inlines: [], table: { rows: [[{ blocks: [{ kind: P, inlines: [{ text: 'c', marks: 0 }] }] }, { blocks: [], covered: true }, { blocks: [{ kind: P, inlines: [{ text: 'd', marks: 0 }] }] }]] } },
    ]);
    assert.deepEqual(b, { kind: undefined, inlines: [{ text: 'a', marks: BOLD }, { text: `${SB}c\td`, marks: 0 }] });
  });
});

// --- collab: a rich paste is ordinary steps, so peers converge

const require = createRequire(import.meta.url);
const pkgPath = fileURLToPath(new URL('../../crates/wordgard-wasm/pkg-node/wordgard_wasm.js', import.meta.url));

describe('collab convergence of a rich paste [wasm]', { skip: !existsSync(pkgPath) && 'wasm build missing' }, () => {
  const { WgEditor, WgServer } = existsSync(pkgPath) ? require(pkgPath) : {};
  class Client {
    constructor(author, seed) {
      this.author = author;
      this.editor = new WgEditor();
      this.editor.load(seed, 0);
      this.inbox = [];
    }
    flush(server, all) {
      for (const { batch } of this.inbox.splice(0)) this.editor.collabReceive(batch, false, []);
      for (;;) {
        const s = this.editor.collabSendable();
        if (!s) return;
        if (server.tryReceive(s.version, s.batch) >= 0) {
          this.editor.collabReceive(s.batch, true, []);
          for (const c of all) if (c !== this) c.inbox.push({ batch: s.batch });
          return;
        }
        this.inbox = [];
        for (const b of server.changesSince(this.editor.collabVersion())) this.editor.collabReceive(b, false, []);
      }
    }
  }
  const quiesce = (cs, server) => {
    for (let r = 0; r < 8; r++) for (const c of cs) c.flush(server, cs);
  };
  // Deterministic PRNG so a failure reproduces from its seed.
  const rng = (seed) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

  test('random concurrent edits around rich pastes converge', () => {
    const sources = [parse(fixture('gdocs-mixed.html')), parse(fixture('word-mixed.html')), RICH, plainTextToIR('p\nq')];
    for (let seed = 1; seed <= 12; seed++) {
      const rand = rng(seed);
      const server = new WgServer();
      const a = new Client(1, 'alpha beta\ngamma\ndelta');
      const b = new Client(2, 'alpha beta\ngamma\ndelta');
      const cs = [a, b];
      for (let step = 0; step < 6; step++) {
        for (const c of cs) {
          const ed = c.editor;
          const ctx = { editor: ed, index: new ModelIndex(ed), author: c.author, now: () => seed * 1000 + step };
          const leavesNow = ctx.index.rowsBetween(0, ed.blockCount()).filter((r) => r.leaf && r.depth === 0);
          const leaf = leavesNow[Math.floor(rand() * leavesNow.length)];
          const off = Math.floor(rand() * (leaf.len + 1));
          const r = rand();
          if (r < 0.35) pasteIR(ctx, leaf.start + off, leaf.start + off, sources[Math.floor(rand() * sources.length)]);
          else if (r < 0.7) ed.applyEdit(leaf.start + off, leaf.start + off, 'zz', c.author, 1);
          else if (leaf.len > 1) ed.applyEdit(leaf.start, leaf.start + 1, '', c.author, 1);
        }
        if (rand() < 0.5) quiesce(cs, server);
        else a.flush(server, cs);
      }
      quiesce(cs, server);
      assert.equal(a.editor.docHash(), b.editor.docHash(), `seed ${seed}: doc hash`);
      assert.deepEqual(
        a.editor.blocks(0, a.editor.blockCount()).map((x) => [x.kind, x.text, x.attrs]),
        b.editor.blocks(0, b.editor.blockCount()).map((x) => [x.kind, x.text, x.attrs]),
        `seed ${seed}: blocks`,
      );
    }
  });
});

describe('htmlToIR keeps the old fake-DOM contract', () => {
  test('nodes without getAttribute still parse', () => {
    const el = (tag, ...childNodes) => ({ nodeType: 1, tagName: tag, childNodes });
    const tx = (text) => ({ nodeType: 3, textContent: text });
    assert.deepEqual(htmlToIR(el('body', el('p', el('s', tx('x'))))), [{ kind: P, inlines: [{ text: 'x', marks: STRIKE }] }]);
  });
});
