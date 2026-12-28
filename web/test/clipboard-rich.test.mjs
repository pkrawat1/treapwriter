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
import { pasteIR, rangeToClipIR, tableRectToClipIR, flattenToBlock, urlToLink } from '../src/clipboard-paste.js';
import { plainTextToIR } from '../src/clipboard-transfer.js';
import { applyIR } from '../src/clipboard.js';
import { ModelIndex, fetchRows } from '../src/dom/model.js';
import { insertTableAt, insertText } from '../src/dom/commands.js';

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
    assert.equal(detectSource(irToClipboardHtml([{ kind: P, inlines: [] }])), 'treapwriter');
  });
});

describe('hostile clipboard HTML', () => {
  const nothing = () => ({ nodeType: 1, nodeName: 'BODY', childNodes: [], getAttribute: () => null });
  for (const [what, html] of [
    ['style tags that nothing closes', '<style>'.repeat(60000)],
    ['style tags cut short', '<style '.repeat(60000)],
    ['a stylesheet without a rule', `<style>${'a'.repeat(100000)}</style>`],
    ['comments that nothing closes', `<style>${'/*'.repeat(400000)}</style>`],
    ['meta tags cut short', '<meta '.repeat(60000)],
  ]) {
    test(`${what} do not hold up the page`, () => {
      const t0 = performance.now();
      parseClipboardHtml(html, nothing);
      const ms = performance.now() - t0;
      assert.ok(ms < 1000, `${Math.round(ms)} ms`);
    });
  }
  test('a table that is nearly all holes comes in as its text', () => {
    const n = 6000;
    const t0 = performance.now();
    const ir = parse(`<table><tr>${'<td>a'.repeat(n)}</tr>${'<tr><td>b</td></tr>'.repeat(n)}</table>`);
    assert.ok(performance.now() - t0 < 1000);
    assert.equal(ir.length, 2 * n);
    assert.ok(ir.every((b) => b.kind === P));
  });
  test('a stylesheet with broken parts still says what its whole rules say', () => {
    const css = '<!-- /* a */ @media screen{ .a, p.b {color:red} } .c{color:blue;} {} .d{ .a{font-weight:bold} .e{color:green';
    const ir = parse(`<style>${css}</style><p class="a">a</p><p class="b">b</p><p class="c">c</p><p class="e">e</p>`);
    assert.deepEqual(shape(ir).map((b) => b[2][0]), [['a', BOLD, { color: 'red' }], ['b', 0, { color: 'red' }], ['c', 0, { color: 'blue' }], ['e', 0, null]]);
  });
});

describe('code from a web page', () => {
  const look = 'font-family: Menlo, monospace; white-space: pre; background-color: #fff';
  const texts = (html) => parse(html).map((b) => b.inlines.map((r) => r.text).join(''));
  test('a line of coloured words is one line, with the text between them', () => {
    const line = (html) => `<div class="cm-line" style="${look}">${html}</div>`;
    assert.deepEqual(texts(line('<span>const</span> <span>x</span> = <b>1</b>') + line('<span>let</span> y')), ['const x = 1', 'let y']);
  });
  test('line breaks in the text and lines deeper down stay apart', () => {
    assert.deepEqual(texts(`<div style="${look}">a<br>b <i>c</i><br>d</div>`), [`a${SB}b c${SB}d`]);
    assert.deepEqual(texts(`<div style="${look}"><div><div>a <span>b</span></div><div>c</div></div></div>`), ['a b', 'c']);
  });
});

describe('Microsoft Word clipboard HTML', () => {
  const ir = parse(fixture('word-mixed.html'));
  const s = shape(ir);
  const place = s[9][2].at(-2)[2].link.slice(1);
  test('heading, marks, colour and highlight; default black dropped', () => {
    assert.deepEqual(s[0], [H1, { [`x-tpw-at-${place}`]: '_Toc1' }, [['Quarterly report', 0, null]]]);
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
  test('alignment, links kept, those to a bookmark too, margin indent', () => {
    assert.deepEqual(s[9], [P, { align: 'center' }, [
      ['Centred line with a ', 0, null], ['link', 0, { link: 'https://example.com/report' }], [' and an ', 0, null], ['internal one', 0, { link: `#${place}` }], ['.', 0, null],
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
  test('pictures that are on the disk of the one who copied are counted, and those of a page that show nothing are not', () => {
    const lost = (html) => {
      let n = 0;
      parseClipboardHtml(html, parseHtml, { onLostPicture: () => n++ });
      return n;
    };
    assert.equal(lost('<p class=MsoNormal>a<img width=60 height=60 src="file:///C:/Temp/clip_image001.png">b<img src="cid:one@mail"></p>'), 2);
    assert.equal(lost(fixture('word-mixed.html')), 1);
    assert.equal(lost('<p>a<img src="https://a.example/b.png"><img src="file:///dot.gif" width=1 height=1><img src="data:image/svg+xml,x"><img></p>'), 0);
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
    for (const tag of ['<h1 style="text-align:center">', '<a href="https://a.example/?q=1&amp;r=&lt;2&gt;"><strong>bold link</strong> link</a>', '<s>', '<sub>', '<sup>', '<ul><li>b0<ul><li data-indent', '<ol style="list-style-type:lower-roman">', '<ul data-type="taskList"><li data-type="taskItem" data-checked="true" role="checkbox" aria-checked="true">', '<pre data-lang="rust"><code class="language-rust">fn main() {\n  x &lt; y &amp;&amp; z</code></pre>', '<blockquote><p>q1</p><p><em>q2</em></p></blockquote>', '<td colspan="2"', '<td rowspan="2"', '<img src="https://img.example/a.png" alt="A pic" width="320">', '<br>']) {
      assert.ok(html.includes(tag.replace('<ul><li>b0<ul><li data-indent', '<ul><li>b0<ul><li>b1')), `missing ${tag} in ${html}`);
    }
    assert.ok(!/class="(?!language-)/.test(html));
  });
  test('text/plain reads like Markdown', () => {
    assert.equal(
      irToText(RICH),
      [
        'Title', `plain bold link link s2nredfonta\nb <&>`, '> q1', '> q2', '- b0', '  - b1', '    1. o2', '    2. o2b',
        '  - [x] t1', '- b0b', '- [ ] todo', 'fn main() {', '  x < y && z', '', 'A pic', 'wide\t\ttall', 'c1 in cell\t\t', 'end',
      ].join('\n'),
    );
  });
  test('values from the model are re-checked on copy', () => {
    const html = irToHtml([{ kind: P, inlines: [{ text: 'x', marks: 0, attrs: { link: 'javascript:alert(1)', color: 'red;background:url(x)' } }] }]);
    assert.equal(html, '<p>x</p>');
  });
});

describe('whitespace survives our own copy and paste', () => {
  const para = (...inlines) => [{ kind: P, inlines }];
  const run = (text, marks = 0) => ({ text, marks });
  const cases = {
    'edges, runs and a tab': para(run('  lead  two   three\ttabbed ')),
    'one space': para(run(' ')),
    'only spaces': para(run('    ')),
    'a run of spaces split between marks': para(run('a ', BOLD), run('  b '), run(' c', ITALIC)),
    'spaces around line breaks': para(run(`a ${SB}  b${SB} `)),
    'trailing line breaks': para(run(`a${SB}${SB}`)),
    'only a line break': para(run(SB)),
    'tabs at both ends': para(run('\t a \t')),
    'a real no-break space stays one': para(run('10\u00a0km  \u00a0 x')),
    'a lone no-break space': para(run('\u00a0')),
    'a list item': [{ kind: BULLET, inlines: [run('  x  ')] }],
    'code keeps trailing spaces and blank lines': ['  a  ', '', '\tb', ''].map((t) => ({ kind: CODE, inlines: t ? [run(t)] : [] })),
  };
  for (const [name, ir] of Object.entries(cases)) {
    test(name, () => assert.deepEqual(parse(irToClipboardHtml(ir)), ir));
  }
  test('other apps get no-break spaces and a preserved tab', () => {
    assert.equal(
      irToHtml(para(run(' a   b\tc '))),
      '<p>\u00a0a \u00a0 b<span style="white-space:pre">\t</span>c\u00a0</p>',
    );
  });
  test('a web page still collapses', () => {
    assert.deepEqual(parse('<p>  a \n  b  </p>'), para(run('a b')));
  });
  test('line breaks a tool added around our markup are not content', () => {
    const html = irToClipboardHtml(para(run('a'))).replace('<p>', '\n  <p>').replace('</p>', '</p>\n');
    assert.deepEqual(parse(html), para(run('a')));
  });
});

describe('code blocks', () => {
  test('<pre><code class="language-js"> keeps its language', () => {
    assert.deepEqual(shape(parse("<pre><code class='language-js'>let a;\n  b()</code></pre>")), [
      [CODE, { lang: 'js' }, [['let a;', 0, null]]], [CODE, { lang: 'js' }, [['  b()', 0, null]]],
    ]);
  });
});

describe('header rows and captions', () => {
  const grid = (...rows) => rows.map((r) => r.map((t) => ({ blocks: t ? [{ kind: P, inlines: [{ text: t, marks: 0 }] }] : [] })));
  test('a header row copies as <thead><th scope=col> and comes back', () => {
    const ir = [{ kind: TABLE, inlines: [], table: { headerrow: true, rows: grid(['N', ''], ['1', '2']) } }];
    const html = irToClipboardHtml(ir);
    assert.match(html, /<thead><tr><th scope="col"[^>]*><p>N<\/p><\/th>.*<\/thead><tbody><tr><td/);
    assert.deepEqual(parse(html), ir);
  });
  test('a table whose columns go from right to left comes back so', () => {
    const he = '\u05e9\u05dc\u05d5\u05dd';
    const ir = [{ kind: TABLE, inlines: [], table: { dir: 'rtl', rows: grid([he, 'latin'], ['', he]) } }];
    const html = irToClipboardHtml(ir);
    assert.match(html, /^[^]*<table dir="rtl"/);
    assert.deepEqual(parse(html), ir);
    const table = (s) => parse(s)[0].table;
    assert.equal(table(`<table dir="rtl"><tr><td>${he}</td><td>b</td></tr></table>`).dir, 'rtl');
    assert.equal(table(`<div dir="rtl"><table><tr><td>${he}</td><td>b</td></tr></table></div>`).dir, 'rtl');
    assert.equal(table(`<table dir="auto"><tr><td>${he}</td><td>b</td></tr></table>`).dir, 'rtl');
    assert.equal(table(`<div dir="rtl"><table dir="ltr"><tr><td>${he}</td></tr><tr><td>b</td></tr></table></div>`).dir, undefined);
    assert.equal(table(`<table><tr><td dir="rtl">${he}</td><td>b</td></tr></table>`).dir, undefined);
    // Elsewhere what a cell holds reads the way its table does.
    assert.deepEqual(table('<table dir="rtl"><tr><td>a</td><td><p>b</p></td><td dir="ltr">c</td></tr></table>').rows[0].map((c) => c.blocks[0].attrs?.dir), ['rtl', 'rtl', undefined]);
  });
  test('a header cell that spans into the body stays in one row group', () => {
    const rows = grid(['tall', 'b'], ['', 'd']);
    rows[0][0].attrs = { rowspan: '2' };
    rows[1][0].covered = true;
    const ir = [{ kind: TABLE, inlines: [], table: { headerrow: true, rows } }];
    const html = irToClipboardHtml(ir);
    assert.ok(!html.includes('<thead>') && html.includes('<th scope="col" rowspan="2"'), html);
    assert.deepEqual(parse(html), ir);
  });
  test('a first row of <th>, or a <thead> of <td>, is a header row; a header column is not', () => {
    const head = (html) => parse(html)[0].table.headerrow;
    assert.equal(head('<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>'), true);
    assert.equal(head('<table><thead><tr><td>a</td></tr></thead><tbody><tr><td>1</td></tr></tbody></table>'), true);
    assert.equal(head('<table><tr><th>a</th><td>b</td></tr><tr><th>1</th><td>2</td></tr></table>'), undefined);
  });
  test('a <th> is not bold by itself', () => {
    assert.equal(parse('<table><tr><th>a</th></tr></table>')[0].table.rows[0][0].blocks[0].inlines[0].marks, 0);
  });
  test('the caption becomes a paragraph before the table', () => {
    assert.deepEqual(shape(parse('<table><caption>Table 1. <b>Sales</b></caption><tr><td>a</td></tr></table>')), [
      [P, null, [['Table 1. ', 0, null], ['Sales', BOLD, null]]], ['table', [['a']]],
    ]);
  });
});

describe('spreadsheet cells', () => {
  test('marks, colour and alignment set on the <td> reach its text; the fill does not', () => {
    const [t] = parse('<google-sheets-html-origin><table><tr>'
      + '<td style="font-weight:bold;font-style:italic;color:#ff0000;background-color:#ffff00;text-align:right">12</td>'
      + '<td style="text-align:center;text-decoration:line-through">x<br>y</td><td style="text-align:right"></td></tr></table>');
    const cells = t.table.rows[0].map((c) => c.blocks);
    assert.deepEqual(cells[0], [{ kind: P, attrs: { align: 'right' }, inlines: [{ text: '12', marks: BOLD | ITALIC, attrs: { color: '#ff0000' } }] }]);
    assert.deepEqual(cells[1], [{ kind: P, attrs: { align: 'center' }, inlines: [{ text: `x${SB}y`, marks: STRIKE }] }]);
    assert.deepEqual(cells[2], []);
  });
});

describe('nested lists', () => {
  const item = (text, indent, kind = BULLET) => ({ kind, inlines: text ? [{ text, marks: 0 }] : [], ...(indent ? { attrs: { indent: String(indent) } } : {}) });
  test('a list that starts nested is written without an empty wrapper item', () => {
    const ir = [item('a', 2), item('b', 0)];
    assert.equal(irToHtml(ir), '<ul><ul><ul><li>a</li></ul></ul><li>b</li></ul>');
    assert.deepEqual(parse(irToClipboardHtml(ir)), ir);
  });
  test('an <li> holding only a nested list adds no item', () => {
    assert.deepEqual(parse('<ul><li>\n<ul><li>x</li></ul></li><li>y</li></ul>'), [item('x', 1), item('y', 0)]);
  });
  test('an empty item with children stays an item', () => {
    const ir = [item('', 0), item('x', 1)];
    assert.deepEqual(parse(irToClipboardHtml(ir)), ir);
  });
});

describe('our own copy of right to left and of blank items', () => {
  const block = (kind, text, attrs) => ({ kind, inlines: text ? [{ text, marks: 0 }] : [], ...(attrs && { attrs }) });
  const HEBREW = '\u05e9\u05dc\u05d5\u05dd';
  test('the direction someone gave a code block comes back', () => {
    const ir = [block(CODE, 'a', { dir: 'rtl' }), block(CODE, 'b', { dir: 'ltr', lang: 'js' }), block(CODE, 'c')];
    assert.deepEqual(parse(irToClipboardHtml(ir)), ir);
  });
  test('an item does not take on the direction of the list or the item it is in', () => {
    const ir = [block(BULLET, 'a', { dir: 'rtl' }), block(BULLET, 'b', { indent: '1' }), block(BULLET, HEBREW), block(BULLET, 'c')];
    assert.deepEqual(parse(irToClipboardHtml(ir)), ir);
    // Another program reads what a browser would.
    const html = irToHtml(ir);
    for (const text of ['b', 'c']) assert.match(html, new RegExp(`<li[^>]* dir="auto"[^>]*>${text}<`));
    assert.doesNotMatch(irToHtml([block(BULLET, 'a'), block(BULLET, 'b')]), /dir=/);
  });
  test('an item of only a space keeps it and its place above a nested item', () => {
    const ir = [block(BULLET, ' '), block(BULLET, 'a', { indent: '1' })];
    assert.deepEqual(parse(irToClipboardHtml(ir)), ir);
  });
});

describe('what other programs put on the clipboard', () => {
  const WORD = '<html xmlns:o="urn:schemas-microsoft-com:office:office">';
  const listed = (tag, marker, text, list) => `<${tag} style='margin-left:.5in;text-indent:-.25in;mso-list:${list} lfo1'><![if !supportLists]><span style='mso-list:Ignore'>${marker}<span>&nbsp;&nbsp; </span></span><![endif]>${text}<o:p></o:p></${tag}>`;
  // Kind, text and attributes of each block.
  const lines = (html) => parse(html).map((b) => [b.kind, b.image ? b.image.src : b.inlines.map((i) => i.text).join(''), b.attrs ?? null]);
  const table = (html) => shape(parse(html))[0][1];

  test('the empty row Word ends a table of uneven columns with stays out', () => {
    assert.deepEqual(table(`${WORD}<table><tr><td colspan=2>a</td></tr><tr><td>b</td><td>c</td></tr><![if !supportMisalignedColumns]><tr height=0><td width=80 style='border:none'></td><td width=120 style='border:none'></td></tr><![endif]></table>`),
      [['a', '^'], ['b', 'c']]);
  });
  test('rows and cells that are hidden in the sheet or page stay out', () => {
    const hidden = 'style="display:none"';
    const html = `<table><colgroup><col width=60><col width=0 ${hidden}><col width=70></colgroup><tr><td>a</td><td ${hidden}>x</td><td>b</td></tr><tr ${hidden}><td>x</td><td>x</td><td>x</td></tr><tr><td>c</td><td ${hidden}>x</td><td>d</td></tr></table>`;
    assert.deepEqual(table(html), [['a', 'b'], ['c', 'd']]);
    assert.equal(parse(html)[0].table.colwidths, '60,70');
    assert.deepEqual(parse(`<table><tr ${hidden}><td>x</td></tr></table>`), []);
  });
  test('a list of Word that looks different here says so, item by item', () => {
    const changed = (...items) => {
      const seen = [];
      const html = WORD + items.map(([marker, level]) => listed('p', marker, 'x', `l0 level${level ?? 1}`)).join('');
      parseClipboardHtml(html, parseHtml, { onListChange: (what) => seen.push(what) });
      return seen;
    };
    assert.deepEqual(changed(['1.'], ['2.'], ['a.', 2], ['b.', 2], ['i.', 3], ['4.', 4]), []);
    assert.deepEqual(changed(['\u00b7'], ['o', 2], ['\u00a7', 3], ['\u2022']), [], 'the bullets Word starts with');
    assert.deepEqual(changed(['(a)'], ['1)'], ['1.1', 2], ['A.'], ['IV.']), Array(5).fill('listNumbers'));
    assert.deepEqual(changed(['-'], ['\u00d8'], ['\u00fc', 2]), Array(3).fill('bullets'));
    const kinds = lines(WORD + listed('p', '(a)', 'x', 'l0 level1') + listed('p', '-', 'y', 'l1 level1')).map(([kind]) => kind);
    assert.deepEqual(kinds, [ORDERED, BULLET], 'and still is a list');
  });
  test('a numbered heading of Word is a heading that still has its number', () => {
    assert.deepEqual(lines(WORD + listed('h1', '1', 'Intro', 'l1 level1') + listed('h2', '1.1.', 'Scope', 'l1 level2')), [[H1, '1 Intro', null], [H2, '1.1. Scope', null]]);
  });
  test('a list marker of Word is a number or a bullet by its look, and counts from what it shows', () => {
    const kinds = (markers) => markers.map((m) => parse(WORD + listed('p', m, 'x', 'l0 level1'))[0]).map((b) => [b.kind, b.attrs?.start ?? '1']);
    assert.deepEqual(kinds(['1', 'a.', 'i)', '(1)', '1.1.']), Array(5).fill([ORDERED, '1']));
    assert.deepEqual(kinds(['c.', '(iv)', 'aa.', 'XXXVIII.', '2.3']), ['3', '4', '27', '38', '3'].map((n) => [ORDERED, n]));
    assert.deepEqual(kinds(['·', 'o', 'v', '§', '-']), Array(5).fill([BULLET, '1']));
    const letters = 'abcdefghijk'.split('').map((c) => listed('p', `${c}.`, c, 'l0 level1')).join('');
    assert.deepEqual(parse(WORD + letters).filter((b) => b.attrs?.start), []);
  });
  test('a picture keeps an address a browser can load, and only a width in pixels', () => {
    const image = (attrs) => parse(`<img ${attrs}>`)[0]?.image;
    assert.equal(image('src="https://a.example/x_(1).png"')?.src, 'https://a.example/x_%281%29.png');
    assert.equal(image('src="data:image/jpg;base64,AAAA"')?.src, 'data:image/jpeg;base64,AAAA');
    assert.equal(image('src="data:image/png;base64, AA\nBB"')?.src, 'data:image/png;base64,AABB');
    assert.equal(image('src="https://a.example/x.png" width="100%"').width, undefined);
    assert.equal(image('src="https://a.example/x.png" width="100%" style="width:300px"').width, 300);
    assert.equal(image('src="https://a.example/x.png" width="602px"').width, 602);
  });
  test('an emoji drawn as a picture is a letter of its sentence, and a tracking dot is nothing', () => {
    assert.deepEqual(lines('<p>Hi <img src="https://a.example/e.png" alt="\u{1F44D}\u{1F3FD}" width="20"> all<img src="https://a.example/dot.gif" width="1" height="1"></p>'), [[P, 'Hi \u{1F44D}\u{1F3FD} all', null]]);
    assert.equal(lines('<img src="https://a.example/big.png" alt="\u{1F44D}" width="400">')[0][1], 'https://a.example/big.png');
    assert.equal(lines('<img src="https://a.example/3.png" alt="3">')[0][1], 'https://a.example/3.png');
  });
  test('colours in the newer notation keep their spaces, and what is no colour is left out', () => {
    const color = (css, source = '') => parse(`<p><span style="${source}color:${css}">x</span></p>`)[0].inlines[0].attrs?.color;
    assert.equal(color('rgb(255 0 0 / 50%)'), 'rgba(255,0,0,50%)');
    assert.equal(color('rgb(255, 0, 0)'), 'rgb(255,0,0)');
    assert.equal(color('oklch(0.6 0.2 20 / 0.5)'), 'oklch(0.6 0.2 20)');
    assert.equal(color('hsl(120deg 50% 50%)'), 'hsl(120deg 50% 50%)');
    assert.equal(color('var(--ink)'), undefined);
    assert.equal(parse('<p><span style="background:linear-gradient(red,blue)">x</span></p>')[0].inlines[0].attrs, undefined);
    const page = '-webkit-text-stroke-width:0px;';
    assert.equal(color('oklch(0.21 0.034 264.6)', page), undefined);
    assert.equal(color('lab(8.1 0.8 -12.2)', page), undefined);
    assert.equal(color('oklch(0.6 0.2 20)', page), 'oklch(0.6 0.2 20)');
  });
  test('what a list item has behind code, a picture or a nested list is no item of its own', () => {
    assert.deepEqual(lines('<ol><li><p>Install</p><pre>npm i</pre><p>Then run</p>\n<p>twice</p></li><li>Go</li></ol>'), [
      [ORDERED, 'Install', null], [CODE, 'npm i', null], [P, 'Then run', { indent: '1' }], [P, 'twice', { indent: '1' }], [ORDERED, 'Go', { start: 'continue' }],
    ]);
    assert.deepEqual(lines('<ul><li>a<ul><li>b</li></ul>c</li><li>d</li></ul>'), [
      [BULLET, 'a', null], [BULLET, 'b', { indent: '1' }], [P, 'c', { indent: '1' }], [BULLET, 'd', null],
    ]);
    assert.deepEqual(lines('<ol><li>a</li><li><img src="https://a.example/x.png">b</li><li>c</li></ol>'), [
      [ORDERED, 'a', null], [P, 'https://a.example/x.png', null], [ORDERED, 'b', { start: 'continue' }], [ORDERED, 'c', null],
    ]);
  });
  test('a quote in a list item is a quote, and one that is the whole item its text', () => {
    assert.deepEqual(lines('<ul><li>a<blockquote><p>q</p></blockquote></li><li><blockquote><p>b</p></blockquote></li></ul>'), [[BULLET, 'a', null], [QUOTE, 'q', { indent: '1' }], [BULLET, 'b', null]]);
  });
  test('parts of a list item stay on lines of their own', () => {
    assert.deepEqual(lines('<ul><li><div>Title</div>\n<span>said</span> more</li><li><p>a</p>\n<p>b</p></li></ul>'), [[BULLET, `Title${SB}said more`, null], [BULLET, `a${SB}b`, null]]);
  });
  test('code with an element for each line has those lines and no blank one before them', () => {
    assert.deepEqual(lines('<pre><div>a</div><div><br></div><div>b\n</div><div>c</div></pre>').map((b) => b[1]), ['a', '', 'b', 'c']);
    assert.deepEqual(lines('<pre><div><button>Copy</button></div><div><code class="language-js"><span>x</span> = 1\ny\n</code></div></pre>'), [[CODE, 'x = 1', { lang: 'js' }], [CODE, 'y', { lang: 'js' }]]);
  });
  test('characters no text has are left out, and a \\v of Word breaks the line', () => {
    assert.deepEqual(plainTextToIR('a\u000bb\u0000c\ufdd0\td').map((b) => b.inlines[0].text), ['a', 'bc\td']);
    assert.deepEqual(lines('<p>a\u0001b\ufdd1c</p>'), [[P, 'abc', null]]);
  });
});

describe('text/plain of a table', () => {
  test('line breaks and tabs inside a cell do not add rows or columns', () => {
    const cell = (...texts) => ({ blocks: texts.map((text) => ({ kind: P, inlines: [{ text, marks: 0 }] })) });
    const ir = [{ kind: TABLE, inlines: [], table: { rows: [[cell(`a${SB}b`), cell('c\td', 'e')], [cell('f'), cell('g')]] } }];
    assert.equal(irToText(ir), 'a b\tc d e\nf\tg');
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

for (const { name, TpwEditor } of backends) {
  const isCore = name === 'wasm';
  describe(`pasteIR [${name}]`, () => {
    test('kinds, attrs and marks land on the right blocks', () => {
      const ed = new TpwEditor();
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
      const ed = new TpwEditor();
      ed.load('host', 0);
      const before = JSON.stringify(leaves(ed));
      pasteIR(ctxFor(ed), at(ed, 0, 2), at(ed, 0, 2), RICH.filter((b) => !b.table && !b.image));
      assert.ok(ed.blockCount() > 5);
      ed.undo();
      assert.equal(ed.textContent(0, ed.len()), 'host');
      if (isCore) assert.equal(JSON.stringify(leaves(ed)), before);
    });

    test('plain text lines take the kind of the block they land in', () => {
      const ed = new TpwEditor();
      ed.load('item\nafter', 0);
      ed.setBlockKind(at(ed, 0), at(ed, 0), BULLET, 0, 0);
      ed.setBlockAttr(at(ed, 0), at(ed, 0), 'indent', '1', 0, 0);
      pasteIR(ctxFor(ed), at(ed, 0, 4), at(ed, 0, 4), plainTextToIR('A\nB\nC'));
      assert.deepEqual(leaves(ed), [
        [BULLET, 'itemA', { indent: '1' }], [BULLET, 'B', { indent: '1' }], [BULLET, 'C', { indent: '1' }], [P, 'after', null],
      ]);
    });

    test('plain text in a code block stays code', () => {
      const ed = new TpwEditor();
      ed.load('x', 0);
      ed.setBlockKind(at(ed, 0), at(ed, 0), CODE, 0, 0);
      pasteIR(ctxFor(ed), at(ed, 0, 1), at(ed, 0, 1), plainTextToIR('  a\n<b>'));
      assert.deepEqual(leaves(ed), [[CODE, 'x  a', null], [CODE, '<b>', null]]);
    });

    test('plain text looks like the text it is pasted into, and formatted text as it did', () => {
      const runs = (from, to, ir, prepare = () => {}, armed = null) => {
        const ed = new TpwEditor();
        ed.load('one two six', 0);
        ed.toggleMark(at(ed, 0, 4), at(ed, 0, 7), BOLD, true, 0, 0);
        ed.setMarkAttr(at(ed, 0, 4), at(ed, 0, 7), 'color', 'red', 0, 0);
        prepare(ed);
        pasteIR({ ...ctxFor(ed), author: 0, armed }, at(ed, 0, from), at(ed, 0, to), ir);
        const { text, spans } = ed.blocks(0, 1)[0];
        let off = 0;
        return spans.map(([len, , marks, attrs]) => [text.slice(off, (off += len)), marks, attrs ?? {}]);
      };
      const red = { color: 'red' };
      const X = plainTextToIR('X');
      const rich = parse('<p>X</p>');
      assert.deepEqual(runs(5, 5, X), [['one ', 0, {}], ['tXwo', BOLD, red], [' six', 0, {}]]);
      assert.deepEqual(runs(4, 7, X), [['one ', 0, {}], ['X', BOLD, red], [' six', 0, {}]]);
      assert.deepEqual(runs(5, 5, rich), [['one ', 0, {}], ['t', BOLD, red], ['X', 0, {}], ['wo', BOLD, red], [' six', 0, {}]]);
      assert.deepEqual(runs(1, 1, X, undefined, { marks: ITALIC, attrs: null }), [['o', 0, {}], ['X', ITALIC, {}], ['ne ', 0, {}], ['two', BOLD, red], [' six', 0, {}]]);
      const link = (ed) => ed.setMarkAttr(at(ed, 0, 0), at(ed, 0, 3), 'link', 'https://a.example', 0, 0);
      assert.deepEqual(runs(1, 1, X, link)[0], ['oXne', 0, { link: 'https://a.example' }]);
      assert.deepEqual(runs(3, 3, X, link).slice(0, 2), [['one', 0, { link: 'https://a.example' }], ['X ', 0, {}]]);
    });

    test('what is pasted inside a commented text belongs to it', { skip: !isCore && 'the mock has no comments' }, () => {
      for (const ir of [plainTextToIR('X\nY'), parse('<p><b>X</b></p><p>Y</p>')]) {
        const ed = new TpwEditor();
        ed.load('one two six', 0);
        ed.setMarkAttr(at(ed, 0, 4), at(ed, 0, 7), 'comment', 'c1', 0, 0);
        pasteIR(ctxFor(ed), at(ed, 0, 5), at(ed, 0, 5), ir);
        const commented = ed.blocks(0, 2).map((b) => {
          let off = 0;
          return b.spans.map(([len, , , attrs]) => [b.text.slice(off, (off += len)), attrs?.comment]).filter(([, id]) => id).map(([text]) => text).join('');
        });
        assert.deepEqual(commented, ['tX', 'Ywo']);
        pasteIR(ctxFor(ed), at(ed, 1, 3), at(ed, 1, 3), plainTextToIR('Z'));
        assert.equal(ed.blocks(1, 2)[0].spans.at(-1)[3]?.comment, undefined);
      }
    });

    test('a rich block pasted into an empty paragraph takes its kind', () => {
      const ed = new TpwEditor();
      ed.load('a\n\nb', 0);
      pasteIR(ctxFor(ed), at(ed, 1), at(ed, 1), [{ kind: H2, inlines: [{ text: 'Head', marks: 0 }] }]);
      assert.deepEqual(leaves(ed), [[P, 'a', null], [H2, 'Head', null], [P, 'b', null]]);
    });

    test('the first of several paragraphs pasted into an empty bullet, heading or quote stays in it', () => {
      const para = (text) => ({ kind: P, inlines: [{ text, marks: 0 }], attrs: { align: 'center' } });
      for (const [kind, attrs] of [[BULLET, { indent: '1' }], [ORDERED, null], [TASK, { checked: 'true' }], [2, null], [QUOTE, null]]) {
        const ed = new TpwEditor();
        ed.load('a\n\nb', 0);
        ed.setBlockKind(at(ed, 1), at(ed, 1), kind, 1, 0);
        for (const [key, value] of Object.entries(attrs ?? {})) ed.setBlockAttr(at(ed, 1), at(ed, 1), key, value, 1, 0);
        if (kind === ORDERED) ed.setBlockAttr(at(ed, 1), at(ed, 1), 'start', '4', 1, 0);
        pasteIR(ctxFor(ed), at(ed, 1), at(ed, 1), [para('one'), para('two'), para('three')]);
        assert.deepEqual(leaves(ed), [[P, 'a', null], [kind, 'one', attrs], [P, 'two', { align: 'center' }], [P, 'three', { align: 'center' }], [P, 'b', null]]);
        if (kind === ORDERED) assert.deepEqual(ed.blocks(0, 4).map((b) => b.attrs?.start), [undefined, '4', undefined, undefined]);
        // What has a kind of its own still brings it.
        const own = new TpwEditor();
        own.load('', 0);
        own.setBlockKind(at(own, 0), at(own, 0), kind, 1, 0);
        pasteIR(ctxFor(own), at(own, 0), at(own, 0), [{ kind: 1, inlines: [{ text: 'title', marks: 0 }] }, para('two')]);
        assert.deepEqual(leaves(own).map((l) => l[0]), [1, P]);
      }
    });

    test('a fragment pasted mid-line keeps the line\'s kind', () => {
      const ed = new TpwEditor();
      ed.load('Heading', 0);
      ed.setBlockKind(at(ed, 0), at(ed, 0), H1, 0, 0);
      pasteIR(ctxFor(ed), at(ed, 0, 4), at(ed, 0, 4), [{ kind: P, inlines: [{ text: 'XY', marks: BOLD }] }]);
      assert.deepEqual(leaves(ed), [[H1, 'HeadXYing', null]]);
    });

    test('an image lands as its own paragraph, even mid-line', () => {
      const ed = new TpwEditor();
      ed.load('abcd', 0);
      const img = { kind: P, inlines: [], image: { src: 'data:image/png;base64,iVBORw0KGgo=', alt: 'shot' } };
      pasteIR(ctxFor(ed), at(ed, 0, 2), at(ed, 0, 2), [img]);
      assert.deepEqual(leaves(ed), [[P, 'ab', null], [P, '![shot](data:image/png;base64,iVBORw0KGgo=)', null], [P, 'cd', null]]);
    });

    test('text pasted at either edge of an image goes beside it, not into its pattern', () => {
      const img = '![x](https://i.example/p.png)';
      for (const [off, want] of [[img.length, [img, 'T']], [0, ['T', img]]]) {
        const ed = new TpwEditor();
        ed.load(`a\n${img}\nb`, 0);
        pasteIR(ctxFor(ed), at(ed, 1, off), at(ed, 1, off), plainTextToIR('T'));
        assert.deepEqual(leaves(ed).map((l) => l[1]), ['a', ...want, 'b']);
      }
    });

    test('a table pasted into an empty paragraph inserts a table, cells filled', () => {
      const ed = new TpwEditor();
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
      const ed = new TpwEditor();
      ed.load('leftright', 0);
      ed.setBlockKind(at(ed, 0), at(ed, 0), H1, 0, 0);
      pasteIR(ctxFor(ed), at(ed, 0, 4), at(ed, 0, 4), parse('<table><tr><td>a</td><td>b</td></tr></table>'));
      const l = leaves(ed);
      assert.deepEqual(l[0], [H1, 'left', null]);
      assert.deepEqual(l[l.length - 1], [H1, 'right', null]);
      assert.deepEqual(ed.blocks(0, ed.blockCount()).filter((b) => b.kind === CELL).map((c) => c.text), ['a', 'b']);
    });

    const oneCell = () => {
      const ed = new TpwEditor();
      ed.load('', 0);
      ed.insertTable(0, 1, 2, 0, 0);
      const cellIdx = ed.blocks(0, ed.blockCount()).findIndex((b) => b.kind === CELL);
      const cellLeaves = () => {
        const all = ed.blocks(cellIdx + 1, ed.blockCount());
        return all.slice(0, all.findIndex((b) => b.kind === CELL)).map((b) => [b.kind, b.text]);
      };
      return { ed, pos: at(ed, cellIdx + 1), cellLeaves };
    };

    test('pasting into a table cell keeps its blocks; only a nested table is flattened', () => {
      const { ed, pos, cellLeaves } = oneCell();
      const sel = pasteIR(ctxFor(ed), pos, pos, parse('<h1>Big</h1><ul><li>x</li></ul><table><tr><td>t1</td><td>t2</td></tr><tr><td>t3</td><td></td></tr></table><p>end</p>'));
      // The mock holds one line per cell, so there the blocks join.
      assert.deepEqual(cellLeaves(), isCore
        ? [[H1, 'Big'], [BULLET, 'x'], [P, 't1\tt2'], [P, 't3\t'], [P, 'end']]
        : [[P, `Big${SB}x${SB}t1\tt2${SB}t3\t${SB}end`]]);
      assert.equal(ed.blocks(0, ed.blockCount()).filter((b) => b.kind === TABLE).length, 1);
      const idx = new ModelIndex(ed);
      assert.equal(sel.head, idx.leafAt(sel.head).start + idx.leafAt(sel.head).len);
      if (isCore) assert.ok(ed.tablesValid());
      ed.undo();
      assert.deepEqual(cellLeaves(), [[P, '']]);
    });

    test('a one-cell table pasted into a cell is that cell\'s content', () => {
      const { ed, pos, cellLeaves } = oneCell();
      pasteIR(ctxFor(ed), pos, pos, parse('<table><tr><td><b>v</b></td></tr></table>'));
      assert.deepEqual(cellLeaves(), [[P, 'v']]);
    });

    test('an image pasted into an empty cell is an image there', () => {
      const { ed, pos, cellLeaves } = oneCell();
      pasteIR(ctxFor(ed), pos, pos, parse('<img src="https://i.example/p.png" alt="p">'));
      assert.deepEqual(cellLeaves(), [[P, '![p](https://i.example/p.png)']]);
    });

    test('an image pasted beside text in a cell', () => {
      const { ed, pos, cellLeaves } = oneCell();
      ed.applyEdit(pos, pos, 'ab', 1, 1);
      pasteIR(ctxFor(ed), pos + 1, pos + 1, parse('<img src="https://i.example/p.png" alt="p">'));
      // One line cannot hold both, so the mock keeps the picture's name.
      assert.deepEqual(cellLeaves(), isCore ? [[P, 'a'], [P, '![p](https://i.example/p.png)'], [P, 'b']] : [[P, 'apb']]);
    });

    test('a paste at the end of a very long cell stays in the cell', { skip: !isCore && 'the mock keeps one line per cell' }, () => {
      const { ed, pos, cellLeaves } = oneCell();
      const many = Array.from({ length: 200 }, (_, i) => ({ kind: P, inlines: [{ text: `l${i}`, marks: 0 }] }));
      const sel = pasteIR(ctxFor(ed), pos, pos, many);
      pasteIR(ctxFor(ed), sel.head, sel.head, parse('<table><tr><td>t1</td><td>t2</td></tr></table>'));
      assert.equal(ed.blocks(0, ed.blockCount()).filter((b) => b.kind === TABLE).length, 1);
      assert.equal(cellLeaves().at(-1)[1], 'l199t1\tt2');
    });

    const listDoc = (indent) => {
      const ed = new TpwEditor();
      ed.load('p\nhost\nafter', 0);
      ed.setBlockKind(at(ed, 1), at(ed, 1), BULLET, 0, 0);
      if (indent) ed.setBlockAttr(at(ed, 1), at(ed, 1), 'indent', String(indent), 0, 0);
      return ed;
    };
    const nested = '<ul><li>x1</li><li>x2<ul><li>x3</li></ul></li></ul>';

    test('list items pasted into a nested item nest from its level', () => {
      const ed = listDoc(1);
      pasteIR(ctxFor(ed), at(ed, 1, 4), at(ed, 1, 4), parse(nested));
      assert.deepEqual(leaves(ed), [
        [P, 'p', null], [BULLET, 'hostx1', { indent: '1' }], [BULLET, 'x2', { indent: '1' }], [BULLET, 'x3', { indent: '2' }], [P, 'after', null],
      ]);
    });

    test('items copied from a nested level land at the level of the item pasted into', () => {
      const ed = listDoc(0);
      pasteIR(ctxFor(ed), at(ed, 1, 4), at(ed, 1, 4), parse('<ul><ul><li>a</li><li>b</li></ul><li>c</li></ul>'));
      assert.deepEqual(leaves(ed).slice(1, 4), [[BULLET, 'hosta', null], [BULLET, 'b', null], [BULLET, 'c', null]]);
    });

    test('copied list items start at level 0 and keep their nesting', () => {
      const ed = new TpwEditor();
      ed.load('a\nb\nc', 0);
      ed.setBlockKind(at(ed, 0), at(ed, 2), BULLET, 0, 0);
      ed.setBlockAttr(at(ed, 1), at(ed, 1), 'indent', '1', 0, 0);
      ed.setBlockAttr(at(ed, 2), at(ed, 2), 'indent', '2', 0, 0);
      const idx = new ModelIndex(ed);
      const levels = (ir) => ir.map((b) => b.attrs?.indent ?? '0');
      assert.deepEqual(levels(rangeToClipIR(idx, at(ed, 1), at(ed, 2, 1))), ['0', '1']);
      assert.deepEqual(levels(rangeToClipIR(idx, at(ed, 0), at(ed, 2, 1))), ['0', '1', '2']);
      assert.deepEqual(levels(rangeToClipIR(idx, at(ed, 1), at(ed, 2, 1), { keepIndent: true })), ['1', '2'], 'an export keeps the levels');
    });

    test('left stays left where the text reads right to left', () => {
      const he = '\u05e9\u05dc\u05d5\u05dd';
      const doc = [
        [P, he, { align: 'left' }], [P, he, { align: 'left', dir: 'rtl' }], [P, he, null], [H1, he, { align: 'center' }],
        [BULLET, he, { align: 'left' }], [P, 'abc', { align: 'left', dir: 'rtl' }], [P, 'abc', { align: 'right' }],
      ];
      const ed = new TpwEditor();
      ed.load(doc.map((d) => d[1]).join('\n'), 0);
      doc.forEach(([kind, , attrs], i) => {
        if (kind) ed.setBlockKind(at(ed, i), at(ed, i), kind, 0, 0);
        for (const key of Object.keys(attrs ?? {})) ed.setBlockAttr(at(ed, i), at(ed, i), key, attrs[key], 0, 0);
      });
      const html = irToClipboardHtml(rangeToClipIR(new ModelIndex(ed), 0, ed.len(), { keepIndent: true }));
      const back = new TpwEditor();
      back.load('', 0);
      pasteIR(ctxFor(back), at(back, 0), at(back, 0), parse(html));
      const formats = back.blocks(0, back.blockCount()).map((b) => {
        const { align, dir } = b.attrs ?? {};
        return [b.kind, b.text, align || dir ? { ...(align && { align }), ...(dir && { dir }) } : null];
      });
      assert.deepEqual(formats, doc);
      // From another page, where nothing need say that the text reads so.
      const aligned = (s) => parse(s).map((b) => b.attrs?.align ?? null);
      assert.deepEqual(aligned(`<p style="text-align:left">${he}</p><p dir="auto" style="text-align:left">${he}</p><p dir="auto" style="text-align:end">${he}</p>`), ['left', 'left', 'left']);
      assert.deepEqual(aligned('<p style="text-align:left">abc</p><div align="center"><p align="left">abc</p><p>abc</p></div>'), [null, null, 'center']);
      assert.deepEqual(aligned(`<div style="text-align:left"><p>abc</p><p>${he}</p></div>`), [null, 'left']);
    });

    test('a line copied with its line break stays a line of its own', () => {
      const make = () => {
        const ed = new TpwEditor();
        ed.load('aaa\nbbb\nccc\nddd', 0);
        ed.setBlockKind(at(ed, 1), at(ed, 1), H1, 0, 0);
        ed.setBlockAttr(at(ed, 1), at(ed, 1), 'align', 'center', 0, 0);
        ed.setBlockKind(at(ed, 3), at(ed, 3), TASK, 0, 0);
        ed.setBlockAttr(at(ed, 3), at(ed, 3), 'checked', 'true', 0, 0);
        return ed;
      };
      const B = [H1, 'bbb', { align: 'center' }];
      const D = [TASK, 'ddd', { checked: 'true' }];
      const src = make();
      const ir = rangeToClipIR(new ModelIndex(src), at(src, 1), at(src, 2));
      const html = irToClipboardHtml(ir);
      assert.equal(irToText(ir), 'bbb\n');
      for (const content of [ir, parse(html)]) {
        const start = make();
        const sel = pasteIR(ctxFor(start), at(start, 3), at(start, 3), content);
        assert.deepEqual(leaves(start), [[P, 'aaa', null], B, [P, 'ccc', null], B, D]);
        assert.equal(sel.head, at(start, 4), 'the caret stands before what was there');
        const inside = make();
        pasteIR(ctxFor(inside), at(inside, 2, 1), at(inside, 2, 1), content);
        assert.deepEqual(leaves(inside).slice(2), [[P, 'cbbb', null], [P, 'cc', null], D]);
        const none = new TpwEditor();
        none.load('aaa\n\nccc', 0);
        pasteIR(ctxFor(none), at(none, 1), at(none, 1), content);
        assert.deepEqual(leaves(none), [[P, 'aaa', null], B, [P, '', null], [P, 'ccc', null]]);
      }
      // Part of a line with its break is the end of that line, in its format.
      assert.deepEqual(rangeToClipIR(new ModelIndex(src), at(src, 1, 1), at(src, 2))[0], { kind: H1, inlines: [{ text: 'bb', marks: 0 }], attrs: { align: 'center' } });
      // Without the break it is text.
      const text = make();
      pasteIR(ctxFor(text), at(text, 3), at(text, 3), rangeToClipIR(new ModelIndex(text), at(text, 1), at(text, 1, 3)));
      assert.deepEqual(leaves(text)[3], [TASK, 'bbbddd', { checked: 'true' }]);
    });

    test('a header row survives paste and copy; its body rows alone carry none', () => {
      const ed = new TpwEditor();
      ed.load('', 0);
      pasteIR(ctxFor(ed), at(ed, 0), at(ed, 0), parse('<table><thead><tr><th>h1</th><th>h2</th></tr></thead><tbody><tr><td>a</td><td>b</td></tr></tbody></table>'));
      const t = ed.blocks(0, ed.blockCount()).findIndex((b) => b.kind === TABLE);
      assert.equal(ed.blocks(t, t + 1)[0].attrs.headerrow, 'true');
      const idx = new ModelIndex(ed);
      const leafOf = (text) => idx.rowsBetween(0, ed.blockCount()).find((r) => r.leaf && r.text === text);
      const cut = (a, b) => rangeToClipIR(idx, leafOf(a).start, leafOf(b).start + 1)[0].table;
      assert.equal(cut('h1', 'b').headerrow, true);
      assert.equal(cut('a', 'b').headerrow, undefined);
      assert.equal(tableRectToClipIR(idx, t, { top: 0, left: 0, bottom: 1, right: 0 })[0].table.headerrow, true);
      assert.equal(tableRectToClipIR(idx, t, { top: 1, left: 0, bottom: 1, right: 1 })[0].table.headerrow, undefined);
    });

    // A 3x2 table r0c0..r2c1 between 'top' and 'below', rows `from`..from+1
    // merged into one cell.
    const mergedRows = (from) => {
      const ed = new TpwEditor();
      ed.load('top\n\nbelow', 0);
      const rows = [0, 1, 2].map((r) => `<tr><td>r${r}c0</td><td>r${r}c1</td></tr>`).join('');
      pasteIR(ctxFor(ed), at(ed, 1), at(ed, 1), parse(`<table>${rows}</table>`));
      assert.ok(ed.tableMergeCells(at(ed, 1), from, 0, from + 1, 1, 1, 1) >= 0);
      return ed;
    };
    const tableShape = (ed) => ed.blocks(0, ed.blockCount()).filter((b) => b.depth > 0).map((b) => [b.kind, b.text, b.attrs]);
    const merges = { skip: !isCore && 'the mock keeps the cells a merge covers' };

    test('a table copies whole when merged cells leave rows without cells', merges, () => {
      for (const from of [0, 1]) {
        const ed = mergedRows(from);
        const idx = new ModelIndex(ed);
        const want = tableShape(ed);
        assert.equal(want.filter((r) => r[0] === 12).length, 3);
        const [table] = rangeToClipIR(idx, at(ed, 0), ed.len()).filter((b) => b.table);
        assert.equal(table.table.rows.length, 3, `rows ${from} and ${from + 1} merged`);
        const [rect] = tableRectToClipIR(idx, 1, { top: 0, left: 0, bottom: 2, right: 1 });
        assert.equal(rect.table.rows.length, 3);
        for (const ir of [[table], parse(irToClipboardHtml([table])), [rect]]) {
          const to = new TpwEditor();
          to.load('x\n\ny', 0);
          pasteIR(ctxFor(to), at(to, 1), at(to, 1), ir);
          assert.deepEqual(tableShape(to), want);
        }
      }
    });

    test('copying part of a table takes the rows its merged cells reach into', merges, () => {
      const ed = mergedRows(1);
      const idx = new ModelIndex(ed);
      const leafOf = (text) => idx.rowsBetween(0, ed.blockCount()).find((r) => r.leaf && r.text === text);
      const [{ table }] = rangeToClipIR(idx, leafOf('r0c1').start, leafOf('r1c0').start + 2);
      assert.equal(table.rows.length, 3);
      assert.deepEqual(table.rows[1][0].attrs, { colspan: '2', rowspan: '2' });
    });

    test('a table pasted from a row without cells goes below its table', merges, () => {
      const ed = mergedRows(1);
      const covered = ed.blocks(0, ed.blockCount()).filter((b) => b.kind === 12)[2].pos;
      const before = tableShape(ed);
      const t = '<table><tr><td>A</td><td>B</td></tr></table>';
      const tops = () => ed.blocks(0, ed.blockCount()).filter((b) => b.depth === 0).map((b) => b.text);
      const whole = tops();
      pasteIR(ctxFor(ed), covered, covered, parse(t));
      assert.deepEqual(tops().slice(0, 3), [...whole.slice(0, 2), 'AB']);
      assert.deepEqual(tableShape(ed).slice(0, before.length), before);
      ed.undo();
      assert.deepEqual(tops(), whole);
      pasteIR(ctxFor(ed), covered, covered, parse(`<p>P1</p>${t}<p>P2</p>`));
      assert.deepEqual(tops().slice(0, 5), [...whole.slice(0, 2), 'P1', 'AB', 'P2']);
    });

    const IMG = '![x](https://i.example/p.png)';
    const MATH = '$$x^2$$';

    // 'top', a 2x2 table, 'mid', an image, a formula, 'end'.
    const mixed = () => {
      const ed = new TpwEditor();
      ed.load(`top\nmid\n${IMG}\n${MATH}\nend`, 0);
      const ctx = ctxFor(ed);
      insertTableAt(ctx, at(ed, 0, 3), 2, 2);
      const rows = () => ctx.index.rowsBetween(0, ed.blockCount()).filter((r) => r.leaf);
      ['a1', 'b1', 'a2', 'b2'].forEach((t, i) => insertText(ctx, rows()[1 + i].start, rows()[1 + i].start, t));
      return { ed, ctx, rows };
    };

    test('pasting over a selection takes away what typing over it does', () => {
      const probe = mixed();
      const snap = probe.ed.toJSON();
      const copy = () => {
        const ed = new TpwEditor();
        ed.fromJSON(snap);
        return { ed, ctx: ctxFor(ed) };
      };
      const spots = probe.rows().flatMap((r) => [r.start, ...(['top', 'b1', 'end'].includes(r.text) ? [r.start + 1] : []), r.start + r.len]);
      for (const from of spots) {
        for (const to of spots) {
          if (to <= from) continue;
          const typed = copy();
          const pasted = copy();
          const want = insertText(typed.ctx, from, to, 'X').head;
          const got = pasteIR(pasted.ctx, from, to, plainTextToIR('X')).head;
          assert.deepEqual(leaves(pasted.ed), leaves(typed.ed), `${from} to ${to}`);
          assert.equal(got, want, `caret, ${from} to ${to}`);
          if (isCore) assert.ok(pasted.ed.tablesValid(), `${from} to ${to}`);
          pasted.ed.undo();
          assert.deepEqual(leaves(pasted.ed), leaves(probe.ed), `one undo, ${from} to ${to}`);
        }
      }
    });

    test('a formula lands as its own paragraph beside other text, like an image', () => {
      const math = parse(irToClipboardHtml([{ kind: P, inlines: [{ text: MATH, marks: 0 }] }]));
      const paste = (off, ir, kind = P) => {
        const ed = new TpwEditor();
        ed.load('host\nafter', 0);
        if (kind !== P) ed.setBlockKind(at(ed, 0), at(ed, 0), kind, 0, 0);
        pasteIR(ctxFor(ed), at(ed, 0, off), at(ed, 0, off), ir);
        return leaves(ed).slice(0, -1).map((l) => l.slice(0, 2));
      };
      assert.deepEqual(paste(2, math), [[P, 'ho'], [P, MATH], [P, 'st']]);
      assert.deepEqual(paste(4, math), [[P, 'host'], [P, MATH]]);
      assert.deepEqual(paste(0, math, H1), [[P, MATH], [H1, 'host']]);
      assert.deepEqual(paste(2, [{ kind: P, inlines: [{ text: 'one', marks: 0 }] }, ...math], H1), [[H1, 'hoone'], [P, MATH], [H1, 'st']]);
      assert.deepEqual(paste(2, plainTextToIR(MATH)), [[P, `ho${MATH}st`]], 'plain text stays in the line');
    });

    test('pasting over an image or formula leaves no blank paragraph', () => {
      for (const atom of [IMG, MATH]) {
        const over = (ir) => {
          const ed = new TpwEditor();
          ed.load(`one\n${atom}\ntwo`, 0);
          pasteIR(ctxFor(ed), at(ed, 1), at(ed, 1, atom.length), ir);
          return leaves(ed).map((l) => l[1]);
        };
        assert.deepEqual(over(plainTextToIR('X')), ['one', 'X', 'two']);
        assert.deepEqual(over(plainTextToIR('X\nY')), ['one', 'X', 'Y', 'two']);
        assert.deepEqual(over(parse('<p>$$y$$</p>')), ['one', '$$y$$', 'two']);
        assert.deepEqual(over(parse(`<img src="https://i.example/q.png" alt="q">`)), ['one', '![q](https://i.example/q.png)', 'two']);
      }
    });

    test('black text, a white highlight, a #section link and an aligned image survive a copy from this editor', () => {
      const ed = new TpwEditor();
      ed.load(`dark lit jump\n${IMG}\nend`, 0);
      ed.setMarkAttr(at(ed, 0, 0), at(ed, 0, 4), 'color', '#000000', 0, 0);
      ed.setMarkAttr(at(ed, 0, 5), at(ed, 0, 8), 'highlight', '#FFFFFF', 0, 0);
      ed.setMarkAttr(at(ed, 0, 9), at(ed, 0, 13), 'link', '#section', 0, 0);
      ed.setBlockAttr(at(ed, 1), at(ed, 1), 'align', 'center', 0, 0);
      const runs = (r) => {
        let off = 0;
        return r.spans.map(([len, , , attrs]) => [r.text.slice(off, (off += len)), attrs ?? {}]);
      };
      const shape = (e, a, b) => fetchRows(e, 0, e.blockCount()).slice(a, b).map((r) => [r.attrs, runs(r)]);
      const html = irToClipboardHtml(rangeToClipIR(new ModelIndex(ed), 0, at(ed, 2)));
      const into = new TpwEditor();
      into.load('', 0);
      pasteIR(ctxFor(into), at(into, 0), at(into, 0), parse(html));
      assert.deepEqual(shape(into, 0, 2), shape(ed, 0, 2));
    });

    test('a foreign page still loses its default colours and fragment links', () => {
      const ir = parse('<p><span style="color:#000000;background-color:#ffffff">a</span><a href="#_Toc12">b</a></p>');
      assert.deepEqual(ir.map((b) => b.inlines), [[{ text: 'ab', marks: 0 }]]);
    });

    test('paragraphs between pasted tables keep their own kind, the split line keeps its', () => {
      const t = '<table><tr><td>t</td></tr></table>';
      const paste = (text, off, kind, attrs, html) => {
        const ed = new TpwEditor();
        ed.load(`${text}\ntail`, 0);
        ed.setBlockKind(at(ed, 0), at(ed, 0), kind, 0, 0);
        for (const [k, v] of Object.entries(attrs)) ed.setBlockAttr(at(ed, 0), at(ed, 0), k, v, 0, 0);
        pasteIR(ctxFor(ed), at(ed, 0, off), at(ed, 0, off), parse(html));
        const all = ed.blocks(0, ed.blockCount()).filter((b) => b.depth === 0);
        assert.deepEqual([all.at(-1).kind, all.at(-1).text], [P, 'tail']);
        return all.slice(0, -1).map((b) => (b.kind === TABLE ? 'T' : [b.kind, b.text, b.attrs ?? {}]));
      };
      assert.deepEqual(paste('Heading', 4, H1, {}, `<p>A</p>${t}<p style="text-align:center">mid</p>${t}<p>B</p>`), [
        [H1, 'HeadA', {}], 'T', [P, 'mid', { align: 'center' }], 'T', [H1, 'Bing', {}],
      ]);
      const item = { indent: '1' };
      assert.deepEqual(paste('item', 2, BULLET, item, `${t}<p>m1</p><p>m2</p>${t}`), [
        [BULLET, 'it', item], 'T', [P, 'm1', {}], [P, 'm2', {}], 'T', [BULLET, 'em', item],
      ]);
      assert.deepEqual(paste('item', 2, BULLET, item, `<p>m1</p><h2>m2</h2>${t}<p>m3</p><h2>m4</h2>`), [
        [BULLET, 'itm1', item], [H2, 'm2', {}], 'T', [P, 'm3', {}], [H2, 'm4em', {}],
      ]);
    });

    test('blank paragraphs around pasted tables stay', () => {
      const t = (x) => `<table><tr><td>${x}</td></tr></table>`;
      const top = (html) => {
        const ed = new TpwEditor();
        ed.load('top\n\nbottom', 0);
        pasteIR(ctxFor(ed), at(ed, 1), at(ed, 1), parse(html));
        return ed.blocks(0, ed.blockCount()).filter((b) => b.depth === 0).map((b) => (b.kind === TABLE ? 'T' : b.text));
      };
      assert.deepEqual(top(`${t(1)}<p><br></p>${t(2)}`), ['top', 'T', '', 'T', '', 'bottom']);
      assert.deepEqual(top(`${t(1)}${t(2)}`), ['top', 'T', 'T', '', 'bottom']);
      assert.deepEqual(top(`<p>x</p><p><br></p>${t(1)}<p>mid</p>${t(2)}<p><br></p>`), ['top', 'x', '', 'T', 'mid', 'T', '', 'bottom']);
    });

    test('a URL is a link only over plain text of one block', () => {
      const ed = new TpwEditor();
      ed.load('see here\nhttps://old.example\nx', 0);
      const idx = new ModelIndex(ed);
      const ask = (a, b, text) => urlToLink(idx, a, b, plainTextToIR(text));
      assert.equal(ask(at(ed, 0, 4), at(ed, 0, 8), ' https://a.example/x?y=1 '), 'https://a.example/x?y=1');
      assert.equal(ask(at(ed, 0, 4), at(ed, 0, 4), 'https://a.example'), null, 'nothing is selected');
      assert.equal(ask(at(ed, 0, 4), at(ed, 0, 8), 'https://a.example and more'), null);
      assert.equal(ask(at(ed, 0, 4), at(ed, 0, 8), 'javascript:alert(1)'), null);
      assert.equal(ask(at(ed, 1), at(ed, 1, 19), 'https://new.example'), null, 'a selected URL is replaced');
      assert.equal(ask(at(ed, 0, 4), at(ed, 2, 1), 'https://a.example'), null, 'several blocks are replaced');
    });

    test('the whole Docs fixture pastes and copies back the same', { skip: !isCore && 'the mock keeps one line per cell' }, () => {
      const ed = new TpwEditor();
      ed.load('', 0);
      const ir = parse(fixture('gdocs-mixed.html'));
      pasteIR(ctxFor(ed), at(ed, 0), at(ed, 0), ir);
      const copied = rangeToClipIR(new ModelIndex(ed), at(ed, 0), ed.len());
      // The empty paragraph that stays after the table is the only extra.
      assert.deepEqual(copied.slice(0, ir.length), ir);
    });

    test('the rich IR survives paste then copy', { skip: !isCore && 'the mock keeps one line per cell' }, () => {
      const ed = new TpwEditor();
      ed.load('', 0);
      pasteIR(ctxFor(ed), at(ed, 0), at(ed, 0), RICH);
      const copied = rangeToClipIR(new ModelIndex(ed), at(ed, 0), ed.len());
      assert.deepEqual(copied, RICH);
    });

    test('copy inside one cell is that text, across cells the touched rows', () => {
      const ed = new TpwEditor();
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
      const ed = new TpwEditor();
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
  test('blocks join with line breaks, cells with tabs, an image leaves its name', () => {
    const b = flattenToBlock([
      { kind: H1, inlines: [{ text: 'a', marks: BOLD }] },
      { kind: P, inlines: [], image: { src: 'https://x/y.png', alt: '' } },
      { kind: P, inlines: [], image: { src: 'https://x/z.png', alt: 'pic' } },
      { kind: TABLE, inlines: [], table: { rows: [[{ blocks: [{ kind: P, inlines: [{ text: 'c', marks: 0 }] }] }, { blocks: [], covered: true }, { blocks: [{ kind: P, inlines: [{ text: 'd', marks: 0 }] }] }]] } },
    ]);
    assert.deepEqual(b, { kind: undefined, inlines: [
      { text: 'a', marks: BOLD }, { text: SB, marks: 0 }, { text: 'pic', marks: 0, attrs: { link: 'https://x/z.png' } }, { text: `${SB}c\td`, marks: 0 },
    ] });
  });
});

// --- collab: a rich paste is ordinary steps, so peers converge

const require = createRequire(import.meta.url);
const pkgPath = fileURLToPath(new URL('../../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js', import.meta.url));

describe('collab convergence of a rich paste [wasm]', { skip: !existsSync(pkgPath) && 'wasm build missing' }, () => {
  const { TpwEditor, TpwServer } = existsSync(pkgPath) ? require(pkgPath) : {};
  class Client {
    constructor(author, seed) {
      this.author = author;
      this.editor = new TpwEditor();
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
      const server = new TpwServer();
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
