// Line and paragraph spacing, list numbering, text direction and typography:
// the commands, the input rules, what paste reads and what the writers write.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { parseHtml } from './html-parse.mjs';
import { ModelIndex, fetchRows } from '../src/dom/model.js';
import { insertText, splitBlock, deleteBackward, insertTableAt } from '../src/dom/commands.js';
import { toggleList, setAlignIn, formatState } from '../src/dom/format-commands.js';
import { findInputRule } from '../src/dom/input-rules.js';
import { blockInputRules } from '../src/plugins/block-input-rules.js';
import { markdownInputRules } from '../src/plugins/markdown-input-rules.js';
import { typographyRules } from '../src/plugins/typography-rules.js';
import { parseClipboardHtml } from '../src/clipboard-parse.js';
import { irToHtml, irToText } from '../src/clipboard-html.js';
import { pasteIR, rangeToClipIR } from '../src/clipboard-paste.js';
import { irToMarkdown } from '../src/export/markdown.js';
import { markdownToHtml } from '../src/export/md-import.js';
import { irToDocx } from '../src/export/docx.js';
import { documentIR } from '../src/export/doc-io.js';
import { ListNumbering, numberBlocks } from '../src/list-numbering.js';

const P = 0, CODE = 8, BULLET = 9, ORDERED = 10;

const parse = (html) => parseClipboardHtml(html, parseHtml);
const ours = (html) => `<meta name="generator" content="treapwriter">${html}`;
const item = (start, indent) => {
  const attrs = { ...(start && { start }), ...(indent && { indent }) };
  return { kind: ORDERED, inlines: [{ text: 'x', marks: 0 }], ...(Object.keys(attrs).length && { attrs }) };
};
const para = { kind: P, inlines: [{ text: 'p', marks: 0 }] };

// document.xml of a zip that stores its entries uncompressed.
function documentXmlOf(bytes, name = 'word/document.xml') {
  const text = Buffer.from(bytes).toString('latin1');
  const at = text.indexOf(`${name}<?xml`);
  assert.ok(at >= 0, name);
  return Buffer.from(text.slice(at + name.length, text.indexOf('PK\u0003\u0004', at)), 'latin1').toString('utf8');
}

test('a list is numbered by its start attributes and the lists before it', () => {
  const list = [item('5'), item(), para, item('continue'), para, item(), item('1'), item()];
  assert.deepEqual(numberBlocks(list), [5, 6, null, 7, null, 1, 1, 2]);
  // Nested lists start over under each parent; continue goes on regardless.
  const nested = [item(), item(null, '1'), item(null, '1'), item(), item(null, '1'), item('continue', '1')];
  assert.deepEqual(numberBlocks(nested), [1, 1, 2, 2, 1, 2]);
  const n = new ListNumbering();
  n.item(ORDERED, 0);
  n.item(ORDERED, 0);
  n.end();
  assert.equal(n.startFor(0, 1), null);
  assert.equal(n.startFor(0, 3), 'continue');
  assert.equal(n.startFor(0, 9), '9');
});

test('pasted lists keep the numbers they showed', () => {
  const starts = (html) => parse(html).map((b) => b.attrs?.start ?? null);
  assert.deepEqual(starts('<ol start="5"><li>a</li><li>b</li></ol>'), ['5', null]);
  assert.deepEqual(starts('<ol><li>a</li><li>b</li></ol><p>n</p><ol start="3"><li>c</li></ol>'), [null, null, null, 'continue']);
  assert.deepEqual(starts('<ol><li>a</li></ol><ol><li>b</li></ol>'), [null, '1']);
  assert.deepEqual(starts('<ol><li>a</li><li value="7">b</li><li>c</li></ol>'), [null, '7', null]);
  assert.deepEqual(starts('<ol><li>a<ol><li>aa</li></ol></li><li>b</li></ol>'), [null, null, null]);
  // Our own copy says which items were given a number, and no other.
  assert.deepEqual(starts(ours('<ol start="3"><li>c</li><li data-tpw-start="continue">d</li></ol>')), [null, 'continue']);
  // Word writes the number as the marker.
  const word = (marker, text) => `<p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><span style='mso-list:Ignore'>${marker}</span>${text}</p>`;
  assert.deepEqual(starts(word('4.', 'd') + word('5.', 'e') + '<p>n</p>' + word('6.', 'f')), ['4', null, null, 'continue']);
});

test('spacing and direction survive paste and the HTML writer', () => {
  const [p] = parse('<p style="line-height:2;margin-top:12pt;margin-bottom:16px" dir="rtl">x</p>');
  assert.deepEqual(p.attrs, { lineheight: '2', spacebefore: '12', spaceafter: '12', dir: 'rtl' });
  assert.deepEqual(parse(ours(irToHtml([p])))[0].attrs, p.attrs);
  // Direction is inherited; a left alignment means something in right-to-left text.
  const [a] = parse('<div dir="rtl"><p style="text-align:left">x</p></div>');
  assert.deepEqual(a.attrs, { align: 'left', dir: 'rtl' });
  // A page's zero margins, and the left-to-right Google Docs writes everywhere, say nothing.
  assert.equal(parse('<p dir="ltr" style="margin-top:0pt;margin-bottom:0pt">x</p>')[0].attrs, undefined);
  const docs = (line) => parse(`<b id="docs-internal-guid-1"><p style="line-height:${line}">x</p></b>`)[0].attrs?.lineheight ?? null;
  assert.deepEqual(['1.2', '1.38', '1.8', '2.4'].map(docs), ['1', null, '1.5', '2']);
  // Text that reads right to left on its letters is marked for other readers, and stays automatic here.
  const hebrew = [{ kind: P, inlines: [{ text: 'שלום', marks: 0 }] }];
  assert.match(irToHtml(hebrew), /<p dir="auto">/);
  assert.equal(parse(ours(irToHtml(hebrew)))[0].attrs, undefined);
});

test('the writers number lists as the editor does', () => {
  const list = [item('5'), item(), para, item('continue'), item('1')];
  const html = irToHtml(list);
  assert.match(html, /<ol start="5">/);
  assert.match(html, /<ol start="7">/);
  assert.equal((html.match(/<ol[ >]/g) ?? []).length, 3);
  assert.equal(irToText(list), '5. x\n6. x\np\n7. x\n1. x');
  const md = irToMarkdown(list);
  assert.equal(md, '5. x\n6. x\n\np\n\n7. x\n<!-- -->\n1. x\n');
  assert.deepEqual(numberBlocks(parse(markdownToHtml(md))), [5, 6, null, 7, 1]);

  const bytes = irToDocx(list);
  const nums = [...documentXmlOf(bytes).matchAll(/<w:numId w:val="(\d+)"\/>/g)].map((m) => m[1]);
  assert.deepEqual(nums, ['2', '2', '3', '4']);
  const numbering = documentXmlOf(bytes, 'word/numbering.xml');
  const startOf = (num) => new RegExp(`<w:num w:numId="${num}">.*?<w:lvlOverride w:ilvl="0"><w:startOverride w:val="(\\d+)"`).exec(numbering)[1];
  assert.deepEqual(['2', '3', '4'].map(startOf), ['5', '7', '1']);
});

test('a nested item that goes on from an earlier one gets its own numbering in Word', () => {
  const list = [item(), item(null, '1'), item(), item('continue', '1'), item(null, '1')];
  assert.deepEqual(numberBlocks(list), [1, 1, 2, 2, 3]);
  const bytes = irToDocx(list);
  const nums = [...documentXmlOf(bytes).matchAll(/<w:numId w:val="(\d+)"\/>/g)].map((m) => m[1]);
  assert.deepEqual(nums, ['2', '2', '2', '3', '3']);
  // The level above the new numbering goes on from 2.
  assert.match(documentXmlOf(bytes, 'word/numbering.xml'), /w:numId="3">.*?w:ilvl="0"><w:startOverride w:val="3"\/>.*?w:ilvl="1"><w:startOverride w:val="2"\/>/);
});

test('docx carries spacing and right-to-left paragraphs', () => {
  const xml = documentXmlOf(irToDocx([
    { kind: P, inlines: [{ text: 'a', marks: 0 }], attrs: { lineheight: '2', spacebefore: '12', spaceafter: '0' } },
    { kind: P, inlines: [{ text: 'שלום', marks: 0 }], attrs: { align: 'left' } },
    { kind: CODE, inlines: [{ text: 'שלום', marks: 0 }] },
  ]));
  assert.match(xml, /<w:spacing w:before="240" w:after="0" w:line="480" w:lineRule="auto"\/>/);
  // Left is the far side of a right-to-left line, which Word calls right.
  assert.match(xml, /<w:pPr><w:bidi\/><w:jc w:val="right"\/><\/w:pPr>/);
  assert.equal((xml.match(/<w:bidi\/>/g) ?? []).length, 1);
});

for (const { name, TpwEditor } of backends) {
  describe(`numbering in the document (${name})`, () => {
    const setup = (lines) => {
      const editor = new TpwEditor();
      editor.load(lines.map((l) => l[1]).join('\n'), 0);
      const index = new ModelIndex(editor);
      const ctx = { editor, index, author: 1, now: () => 0 };
      const leaves = () => fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf);
      lines.forEach(([kind, , attrs], i) => {
        const at = leaves()[i].start;
        if (kind) editor.setBlockKind(at, at, kind, 0, 0);
        for (const [k, v] of Object.entries(attrs ?? {})) editor.setBlockAttr(at, at, k, v, 0, 0);
      });
      const end = (n) => leaves()[n].start + leaves()[n].len;
      const shape = () => leaves().map((l) => [l.kind, l.attrs.start ?? null]);
      return { editor, index, ctx, leaves, end, shape };
    };
    const three = [[ORDERED, 'one'], [ORDERED, 'two'], [ORDERED, 'three']];

    test('Enter out of the middle of a list has the rest go on counting', () => {
      const s = setup(three);
      let sel = splitBlock(s.ctx, s.end(1), s.end(1));
      sel = splitBlock(s.ctx, sel.head, sel.head);
      assert.deepEqual(s.shape(), [[ORDERED, null], [ORDERED, null], [P, null], [ORDERED, 'continue']]);
    });

    test('turning items off keeps the numbers of those below, and only of those', () => {
      const s = setup([...three, [ORDERED, 'four']]);
      toggleList(s.ctx, s.leaves()[1].start, s.end(2), ORDERED, true);
      assert.deepEqual(s.shape(), [[ORDERED, null], [P, null], [P, null], [ORDERED, 'continue']]);
      const all = setup(three);
      toggleList(all.ctx, all.leaves()[0].start, all.end(2), ORDERED, true);
      assert.deepEqual(all.shape(), [[P, null], [P, null], [P, null]]);
    });

    test('a first item that goes leaves its number to the next, as Backspace does it', () => {
      const s = setup([[ORDERED, 'one', { start: '5' }], [ORDERED, 'two']]);
      deleteBackward(s.ctx, s.leaves()[0].start);
      assert.deepEqual(s.shape(), [[P, null], [ORDERED, '5']]);
    });

    test('Enter carries spacing and direction to the new paragraph, not the list number', () => {
      const s = setup([[ORDERED, 'one', { start: '5', lineheight: '2', spacebefore: '6', spaceafter: '0', dir: 'rtl' }]]);
      splitBlock(s.ctx, s.end(0), s.end(0));
      assert.deepEqual(s.leaves()[1].attrs, { lineheight: '2', spacebefore: '6', spaceafter: '0', dir: 'rtl' });
    });

    test('a copy from the middle of a list still writes its numbers', () => {
      const s = setup([...three, [P, 'n'], [ORDERED, 'four', { start: 'continue' }]]);
      const ir = rangeToClipIR(s.index, s.leaves()[1].start, s.end(4));
      assert.equal(irToText(ir), '2. two\n3. three\nn\n4. four');
      assert.match(irToHtml(ir), /^<ol start="2">/);
      // Pasted back, only what was given a number keeps it.
      assert.deepEqual(parse(ours(irToHtml(ir))).map((b) => b.attrs?.start ?? null), [null, null, null, 'continue']);
    });

    test('plain lines pasted into a numbered item count on from it', () => {
      const s = setup([[ORDERED, 'one', { start: '5' }]]);
      pasteIR(s.ctx, s.end(0), s.end(0), [{ inlines: [{ text: ' a', marks: 0 }] }, { inlines: [{ text: 'b', marks: 0 }] }]);
      assert.deepEqual(s.shape(), [[ORDERED, '5'], [ORDERED, null]]);
    });

    // The mock keeps a table cell to plain lines.
    test('a list in a table cell counts on its own, in the export too', { skip: name === 'mock' }, () => {
      const s = setup([[ORDERED, 'one'], [ORDERED, 'two'], [P, '']]);
      insertTableAt(s.ctx, s.leaves()[2].start, 1, 1);
      const cell = () => s.leaves().find((l) => l.depth > 0);
      let at = insertText(s.ctx, cell().start, cell().start, 'a').head;
      s.editor.setBlockKind(at, at, ORDERED, 0, 0);
      s.editor.setBlockAttr(at, at, 'start', 'continue', 0, 0);
      const md = irToMarkdown(documentIR(s.index));
      assert.match(md, /\| 1\. a \|/);
      assert.doesNotMatch(irToHtml(documentIR(s.index)), /<ol start/);
    });

    test('alignment to the side text starts on is no alignment, by direction', () => {
      const s = setup([[P, 'שלום'], [P, 'hello']]);
      const state = () => formatState(s.index, s.editor, { anchor: s.end(0), head: s.end(0) });
      assert.equal(state().align, 'right');
      setAlignIn(s.ctx, s.leaves()[0].start, s.end(1), 'left');
      assert.deepEqual(s.leaves().map((l) => l.attrs.align ?? null), ['left', null]);
      setAlignIn(s.ctx, s.leaves()[0].start, s.end(1), 'right');
      assert.deepEqual(s.leaves().map((l) => l.attrs.align ?? null), [null, 'right']);
    });
  });

  describe(`typography and block rules (${name})`, () => {
    const typist = (plugins, text = '') => {
      const editor = new TpwEditor();
      editor.load(text, 0);
      const index = new ModelIndex(editor);
      const ctx = { editor, index, author: 1, now: () => 0 };
      const leaf = () => index.lastLeaf();
      const t = {
        editor,
        index,
        pos: leaf().start + leaf().len,
        authorId: () => 1,
        refresh() {},
        notifyChange() {},
        setCaret(pos) {
          t.pos = pos;
        },
        command(fn) {
          t.pos = fn(ctx, t.pos, t.pos).head;
          return true;
        },
        leaf,
        type(str) {
          let sticky = -1;
          for (const ch of str) {
            t.pos = insertText(ctx, t.pos, t.pos, ch, sticky).head;
            sticky = -1;
            const row = index.leafAt(t.pos);
            const hit = findInputRule(plugins, row, t.pos - row.start);
            if (!hit) continue;
            const carry = editor.marksAt(hit.from);
            hit.rule.apply(t, hit.match, hit.from, hit.to);
            sticky = carry;
          }
          return t;
        },
      };
      return t;
    };
    const typed = (str, rules = typographyRules()) => typist([markdownInputRules, blockInputRules, rules]).type(str).leaf().text;

    test('quotes curl by context and apostrophes close', () => {
      assert.equal(typed('"hi" (\'ok\') don\'t'), '“hi” (‘ok’) don’t');
      assert.equal(typed('say "\'nested\'"'), 'say “‘nested’”');
    });

    test('dashes, ellipsis, symbols, arrows and fractions', () => {
      assert.equal(typed('a -- b --- c... (c) (R) (tm) -> <- --> '), 'a – b — c… © ® ™ → ← → ');
      assert.equal(typed('1/2 1/4, 3/4. '), '½ ¼, ¾. ');
      assert.equal(typed('11/2 1/25 '), '11/2 1/25 ');
    });

    test('code, inline code and addresses keep what was typed', () => {
      assert.equal(typed('`a -- "b"'), '`a -- "b"');
      assert.equal(typed('http://x.test/a--b... '), 'http://x.test/a--b... ');
      const block = typist([typographyRules()]);
      block.editor.setBlockKind(block.pos, block.pos, CODE, 0, 0);
      assert.equal(block.type('"a" -- ').leaf().text, '"a" -- ');
      const marked = typist([typographyRules()], 'x ');
      marked.editor.toggleMark(marked.leaf().start, marked.pos, 8, true, 0, 0);
      assert.equal(marked.type('"-- ').leaf().text, 'x "-- ');
    });

    test('a replacement keeps marks and is one undo step', () => {
      const t = typist([typographyRules()], 'a -');
      t.editor.toggleMark(t.leaf().start, t.pos, 1, true, 0, 0);
      t.type('-');
      assert.equal(t.leaf().text, 'a –');
      assert.deepEqual(t.leaf().spans.map((s) => s[2]), t.leaf().spans.map(() => 1));
      t.editor.undo();
      assert.equal(t.leaf().text, 'a --');
    });

    test('turned off, nothing changes', () => {
      const off = typographyRules({ enabled: false });
      assert.equal(typed('"a" -- ... (c) 1/2 ', off), '"a" -- ... (c) 1/2 ');
      off.enabled = true;
      assert.equal(typed('"a"', off), '“a”');
    });

    test('the further block and mark shortcuts', () => {
      const made = (str) => {
        const t = typist([markdownInputRules, blockInputRules]).type(str);
        const leaf = t.leaf();
        return [leaf.kind, leaf.text, leaf.attrs.start ?? null, leaf.spans[0]?.[2] ?? 0];
      };
      assert.deepEqual(made('1) '), [ORDERED, '', null, 0]);
      assert.deepEqual(made('5. '), [ORDERED, '', '5', 0]);
      assert.deepEqual(made('12) '), [ORDERED, '', '12', 0]);
      assert.deepEqual(made('0. '), [P, '0. ', null, 0]);
      assert.deepEqual(made('+ '), [BULLET, '', null, 0]);
      for (const n of [4, 5, 6]) assert.deepEqual(made(`${'#'.repeat(n)} `), [n, '', null, 0]);
      assert.deepEqual(made('```'), [CODE, '', null, 0]);
      assert.deepEqual(made('~~no~~'), [P, 'no', null, 16]);
      assert.deepEqual(made('_it_'), [P, 'it', null, 2]);
      assert.deepEqual(made('__bo__'), [P, 'bo', null, 1]);
      assert.equal(made('snake_case_')[1], 'snake_case_');
      assert.equal(made('a ~~ b ~~')[1], 'a ~~ b ~~');
    });

    test('a typed number goes on from a list above where it matches', () => {
      const t = typist([blockInputRules], 'one\ntwo\nbetween\n');
      const rows = () => fetchRows(t.editor, 0, t.editor.blockCount());
      for (const i of [0, 1]) t.editor.setBlockKind(rows()[i].start, rows()[i].start, ORDERED, 0, 0);
      assert.equal(t.type('3. ').leaf().attrs.start, 'continue');
    });
  });
}
