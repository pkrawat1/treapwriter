import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { CODE, TABLE, ModelIndex, fetchRows, runsFromSpans, SOFT_BREAK } from '../src/dom/model.js';
import {
  insertText, deleteRange, deleteBackward, deleteForward, splitBlock, softBreak, insertTableAt, pasteBlocks,
  insertParagraphBeside,
} from '../src/dom/commands.js';
import {
  parseSuggestion, blockSuggestions, acceptSuggestion, rejectSuggestion, acceptAll, rejectAll, scanSuggestions,
  SuggestionIndex, summarize, struckRanges, rejectedCopy,
} from '../src/dom/suggest.js';
import { pasteIR, rangeToClipIR } from '../src/clipboard-paste.js';
import { parseClipboardHtml } from '../src/clipboard-parse.js';
import { irToClipboardHtml, irToText } from '../src/clipboard-html.js';
import { irToHtmlDocument } from '../src/export/html.js';
import { irToMarkdown } from '../src/export/markdown.js';
import { irToDocx } from '../src/export/docx.js';
import { documentIR } from '../src/export/doc-io.js';
import { parseHtml } from './html-parse.mjs';
import { NEVER } from '../src/dom/sliced.js';
import { SAMPLE_IMAGE_LINE } from '../src/plugins/image-widget.js';
import { markdownInputRules } from '../src/plugins/markdown-input-rules.js';
import { typographyRules } from '../src/plugins/typography-rules.js';
import { findInputRule } from '../src/dom/input-rules.js';
import { tabIndent } from '../src/dom/tab-indent.js';
import { insertLinkedText } from '../src/dom/format-commands.js';
import { drain } from '../src/dom/sliced.js';
import {
  Snapshot, compileQuery, findAll, replaceMatches, replaceRange, replacementAt, searchGen,
} from '../src/dom/find-core.js';
import { graphemeStops } from '../src/dom/commands.js';

const H1 = 1;
// A 1x1 PNG, which every exporter can embed (the sample image is an SVG).
const SAMPLE_PNG_LINE = '![pixel](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==)';

export function setup(TpwEditor, text, author = 1) {
  const editor = new TpwEditor();
  editor.load(text, 0);
  const index = new ModelIndex(editor);
  let ids = 0;
  let time = 1000;
  // A context as DomView._ctx() builds it, in suggest mode and in edit mode.
  const sug = (who = author) => {
    const t = time++;
    return { editor, index, author: who, now: () => t, suggest: { author: who, time: t, newId: () => `t${ids++}` } };
  };
  const edit = (who = author) => {
    const t = time++;
    return { editor, index, author: who, now: () => t };
  };
  const rows = () => fetchRows(editor, 0, editor.blockCount());
  const leaves = () => rows().filter((r) => r.leaf);
  const at = (n, off = 0) => leaves()[n].start + off;
  const end = (n) => leaves()[n].start + leaves()[n].len;
  const texts = () => leaves().map((r) => r.text);
  // Everything a user could see: every entry with its attributes and runs.
  const doc = () => rows().map((r) => [r.kind, r.depth, r.leaf ? r.text : '', r.attrs, r.leaf ? formats(r) : []]);
  const sugs = () => summarize(scanSuggestions(editor), editor);
  return { editor, index, sug, edit, rows, leaves, at, end, texts, doc, sugs };
}

// [text, marks, valued marks] of each stretch of a leaf that looks the same.
const formats = (r) => runsFromSpans(r.text, r.spans).map((x) => [x.text, x.marks, x.attrs ?? {}]);
// The same with each suggestion mark as 'ins' or 'del' and its id.
const marked = (r) => formats(r).map(([text, , attrs]) => {
  const ins = parseSuggestion(attrs.ins)?.id;
  const del = parseSuggestion(attrs.del)?.id;
  return [text, ...(ins ? [`ins:${ins}`] : []), ...(del ? [`del:${del}`] : [])];
});
// 'ins:<id>', 'split:<id>' and so on, of a block.
const blockSug = (r) => blockSuggestions(r.attrs).map((p) => `${p.op}:${p.id}`).join(' ') || null;

function typeText(s, text, pos, who) {
  for (const ch of text) pos = insertText(s.sug(who), pos, pos, ch).head;
  return pos;
}

for (const { name, TpwEditor } of backends) {
  test(`${name}: typing in suggest mode gives one suggested run with one id`, () => {
    const s = setup(TpwEditor, 'hello world');
    const caret = typeText(s, 'big ', s.at(0, 6));
    assert.equal(caret, s.at(0, 10));
    assert.deepEqual(marked(s.leaves()[0]), [['hello '], ['big ', 'ins:t0'], ['world']]);
    assert.deepEqual([...s.sugs().values()].map((x) => [x.id, x.author, x.ins, x.del]), [['t0', 1, 'big ', '']]);
    // A pause and a caret move back to the end of it carry on the same one.
    typeText(s, 'red ', s.at(0, 10));
    assert.deepEqual(marked(s.leaves()[0]), [['hello '], ['big red ', 'ins:t0'], ['world']]);
    // Somewhere else it is a new suggestion.
    typeText(s, '!', s.end(0));
    assert.deepEqual(marked(s.leaves()[0]), [['hello '], ['big red ', 'ins:t0'], ['world'], ['!', 'ins:t1']]);
  });

  test(`${name}: Backspace over text strikes it, leaves the length alone and walks on to the left`, () => {
    const s = setup(TpwEditor, 'hello world');
    const len = s.editor.len();
    let res = deleteBackward(s.sug(), s.end(0));
    assert.deepEqual(res, { anchor: s.at(0, 10), head: s.at(0, 10) });
    res = deleteBackward(s.sug(), res.head);
    res = deleteBackward(s.sug(), res.head);
    assert.equal(res.head, s.at(0, 8));
    assert.equal(s.editor.len(), len);
    assert.deepEqual(marked(s.leaves()[0]), [['hello wo'], ['rld', 'del:t0']]);
    // Delete at the same place steps over the struck text and changes nothing.
    res = deleteForward(s.sug(), res.head);
    assert.deepEqual(res, { anchor: s.at(0, 9), head: s.at(0, 9), selectOnly: true });
    assert.deepEqual(marked(s.leaves()[0]), [['hello wo'], ['rld', 'del:t0']]);
  });

  test(`${name}: Delete strikes forward and leaves the caret behind the struck text`, () => {
    const s = setup(TpwEditor, 'hello');
    let res = deleteForward(s.sug(), s.at(0, 1));
    assert.deepEqual(res, { anchor: s.at(0, 2), head: s.at(0, 2) });
    res = deleteForward(s.sug(), res.head);
    assert.equal(res.head, s.at(0, 3));
    assert.deepEqual(marked(s.leaves()[0]), [['h'], ['el', 'del:t0'], ['lo']]);
  });

  test(`${name}: an emoji and a combining mark are struck whole`, () => {
    const s = setup(TpwEditor, 'a\u{1F600}e\u0301z');
    let res = deleteBackward(s.sug(), s.at(0, 5));
    assert.equal(res.head, s.at(0, 3));
    res = deleteBackward(s.sug(), res.head);
    assert.equal(res.head, s.at(0, 1));
    assert.deepEqual(marked(s.leaves()[0]), [['a'], ['\u{1F600}e\u0301', 'del:t0'], ['z']]);
    res = deleteForward(s.sug(), s.at(0, 1));
    assert.equal(res.head, s.at(0, 3));
    typeText(s, '\u{1F680}', s.at(0, 1));
    assert.deepEqual(marked(s.leaves()[0]), [['a'], ['\u{1F680}', 'ins:t0'], ['\u{1F600}e\u0301', 'del:t0'], ['z']]);
    rejectAll(s.edit());
    assert.deepEqual(marked(s.leaves()[0]), [['a\u{1F600}e\u0301z']]);
  });

  test(`${name}: deleting text this author suggested removes it, another author's is struck`, () => {
    const s = setup(TpwEditor, 'hello');
    typeText(s, 'abc', s.end(0), 1);
    typeText(s, 'xyz', s.end(0), 2);
    assert.deepEqual(marked(s.leaves()[0]), [['hello'], ['abc', 'ins:t0'], ['xyz', 'ins:t1']]);
    // Author 1 selects everything behind "hel" and deletes.
    const res = deleteRange(s.sug(1), s.at(0, 3), s.end(0));
    assert.deepEqual(res, { anchor: s.at(0, 3), head: s.at(0, 3) });
    assert.deepEqual(marked(s.leaves()[0]), [['hel'], ['lo', 'del:t2'], ['xyz', 'ins:t1', 'del:t2']]);
    // Backspace inside the author's own text takes one letter of it.
    const t = setup(TpwEditor, 'hello');
    typeText(t, 'abc', t.end(0));
    deleteBackward(t.sug(), t.end(0));
    assert.deepEqual(marked(t.leaves()[0]), [['hello'], ['ab', 'ins:t0']]);
  });

  test(`${name}: typing over a selection strikes it and adds the new text behind it under one id`, () => {
    const s = setup(TpwEditor, 'hello world');
    const res = insertText(s.sug(), s.at(0, 6), s.end(0), 'p');
    typeText(s, 'eople', res.head);
    assert.deepEqual(marked(s.leaves()[0]), [['hello '], ['world', 'del:t0'], ['people', 'ins:t0']]);
    const [only, ...rest] = [...s.sugs().values()];
    assert.deepEqual(rest, []);
    assert.deepEqual([only.id, only.del, only.ins], ['t0', 'world', 'people']);
    // Struck first and retyped after is one replacement too.
    const t = setup(TpwEditor, 'hello world');
    let pos = t.end(0);
    for (let i = 0; i < 5; i++) pos = deleteBackward(t.sug(), pos).head;
    typeText(t, 'all', pos);
    assert.deepEqual(marked(t.leaves()[0]), [['hello '], ['all', 'ins:t0'], ['world', 'del:t0']]);
  });

  test(`${name}: text typed inside struck text is not struck, and inside another author's suggestion is this author's`, () => {
    const s = setup(TpwEditor, 'abcdef');
    deleteRange(s.sug(1), s.at(0, 1), s.at(0, 5));
    typeText(s, 'X', s.at(0, 3), 1);
    assert.deepEqual(marked(s.leaves()[0]), [['a'], ['bc', 'del:t0'], ['X', 'ins:t0'], ['de', 'del:t0'], ['f']]);
    const t = setup(TpwEditor, 'ab');
    typeText(t, 'one', t.at(0, 1), 1);
    typeText(t, 'Z', t.at(0, 2), 2);
    assert.deepEqual(marked(t.leaves()[0]), [['a'], ['o', 'ins:t0'], ['Z', 'ins:t1'], ['ne', 'ins:t0'], ['b']]);
  });

  test(`${name}: Enter makes a real block that carries the suggestion, and Backspace by the same author takes it back`, () => {
    const s = setup(TpwEditor, 'hello world\nnext');
    const before = s.doc();
    const res = splitBlock(s.sug(), s.at(0, 5), s.at(0, 5));
    assert.deepEqual(s.texts(), ['hello', ' world', 'next']);
    assert.equal(res.head, s.at(1));
    assert.deepEqual(s.leaves().map(blockSug), [null, 'split:t0', null]);
    const back = deleteBackward(s.sug(), res.head);
    assert.equal(back.head, s.at(0, 5));
    assert.deepEqual(s.doc(), before);
    assert.equal(s.sugs().size, 0);
    // Delete from the end of the line above does the same.
    splitBlock(s.sug(), s.at(0, 5), s.at(0, 5));
    deleteForward(s.sug(), s.end(0));
    assert.deepEqual(s.doc(), before);
    // Another author's Backspace there suggests the merge instead.
    splitBlock(s.sug(1), s.at(0, 5), s.at(0, 5));
    const other = deleteBackward(s.sug(2), s.at(1));
    assert.equal(other.head, s.end(0));
    assert.deepEqual(s.texts(), ['hello', ' world', 'next']);
    assert.equal(blockSug(s.leaves()[1]), 'split:t2 join:t3');
  });

  test(`${name}: Enter at the end of a heading suggests a paragraph, and typing goes on in one suggestion`, () => {
    const s = setup(TpwEditor, 'Title\nbody');
    s.editor.setBlockKind(s.at(0), s.at(0), H1, 1, 0);
    const before = s.doc();
    let pos = typeText(s, '!', s.end(0));
    pos = splitBlock(s.sug(), pos, pos).head;
    pos = typeText(s, 'new', pos);
    pos = splitBlock(s.sug(), pos, pos).head;
    typeText(s, 'more', pos);
    assert.deepEqual(s.leaves().map((r) => [r.kind, r.text, blockSug(r)]), [
      [H1, 'Title!', null], [0, 'new', 'split:t0'], [0, 'more', 'split:t0'], [0, 'body', null],
    ]);
    const [only] = [...s.sugs().values()];
    assert.deepEqual([s.sugs().size, only.splits, only.ins], [1, 2, '! new more']);
    rejectSuggestion(s.edit(), 't0');
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: Backspace at a block start and Delete at a block end suggest the merge on the later block`, () => {
    const s = setup(TpwEditor, 'one\ntwo\nthree');
    const before = s.doc();
    const back = deleteBackward(s.sug(), s.at(1));
    assert.deepEqual(back, { anchor: s.end(0), head: s.end(0) });
    assert.deepEqual(s.texts(), ['one', 'two', 'three']);
    assert.deepEqual(s.leaves().map(blockSug), [null, 'join:t0', null]);
    // Again changes nothing more.
    assert.deepEqual(deleteBackward(s.sug(), s.at(1)), { anchor: s.end(0), head: s.end(0), selectOnly: true });
    const fwd = deleteForward(s.sug(), s.end(1));
    assert.deepEqual(fwd, { anchor: s.at(2), head: s.at(2) });
    assert.deepEqual(s.leaves().map(blockSug), [null, 'join:t0', 'join:t1']);
    const kept = s.doc();
    acceptSuggestion(s.edit(), 't0');
    assert.deepEqual(s.texts(), ['onetwo', 'three']);
    assert.deepEqual(s.leaves().map(blockSug), [null, 'join:t1']);
    s.editor.undo();
    assert.deepEqual(s.doc(), kept);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: a selection across blocks is struck in each and the later blocks are suggested to merge`, () => {
    const s = setup(TpwEditor, 'first line\nmiddle\nlast line');
    const before = s.doc();
    const res = deleteRange(s.sug(), s.at(0, 6), s.at(2, 5));
    assert.equal(res.head, s.at(0, 6));
    assert.deepEqual(s.leaves().map((r) => [marked(r), blockSug(r)]), [
      [[['first '], ['line', 'del:t0']], null],
      [[['middle', 'del:t0']], 'join:t0'],
      [[['last ', 'del:t0'], ['line']], 'join:t0'],
    ]);
    const struck = s.doc();
    acceptAll(s.edit());
    assert.deepEqual(s.texts(), ['first line']);
    assert.equal(s.sugs().size, 0);
    s.editor.undo();
    assert.deepEqual(s.doc(), struck);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: accepting a struck heading line leaves the paragraph after it a paragraph`, () => {
    const s = setup(TpwEditor, 'Title\nbody text');
    s.editor.setBlockKind(s.at(0), s.at(0), H1, 1, 0);
    // The whole heading and the boundary after it, as Shift+Down selects.
    deleteRange(s.sug(), s.at(0), s.at(1));
    acceptAll(s.edit());
    assert.deepEqual(s.leaves().map((r) => [r.kind, r.text]), [[0, 'body text']]);
    // Reaching into the paragraph keeps the heading, as the same delete does
    // in edit mode.
    const t = setup(TpwEditor, 'Title\nbody text');
    t.editor.setBlockKind(t.at(0), t.at(0), H1, 1, 0);
    deleteRange(t.sug(), t.at(0), t.at(1, 5));
    acceptAll(t.edit());
    const u = setup(TpwEditor, 'Title\nbody text');
    u.editor.setBlockKind(u.at(0), u.at(0), H1, 1, 0);
    deleteRange(u.edit(), u.at(0), u.at(1, 5));
    assert.deepEqual(t.leaves().map((r) => [r.kind, r.text]), u.leaves().map((r) => [r.kind, r.text]));
  });

  // Every way to select from one block into another, of blocks that differ.
  test(`${name}: a merge that ended up on a table is answered like any other`, () => {
    for (const op of ['join', 'split']) {
      for (const answer of [acceptAll, rejectAll]) {
        const s = setup(TpwEditor, 'a\nb');
        insertTableAt(s.edit(), s.at(1), 1, 1);
        const before = s.doc();
        const table = s.rows().find((r) => r.kind === TABLE);
        s.editor.setBlockAttrAt(table.idx, op, 's1:1:a', 1, 0);
        assert.equal(s.sugs().size, 1);
        answer(s.edit());
        assert.deepEqual(s.doc(), before);
      }
    }
  });

  test(`${name}: rejecting the table an image was put behind keeps the image`, () => {
    const image = '![p](https://x.test/a.png)';
    for (const kind of [0, 9, 14]) {
      const s = setup(TpwEditor, 'a\nitem\nz');
      if (kind) s.editor.setBlockKind(s.at(1), s.at(1), kind, 1, 0);
      splitBlock(s.sug(), s.end(1), s.end(1));
      insertTableAt(s.sug(), s.at(2), 1, 1);
      const line = s.leaves().length - 2;
      assert.equal(s.leaves()[line].text, '');
      s.editor.applyEdit(s.at(line), s.at(line), image, 1, 0);
      rejectAll(s.edit());
      assert.deepEqual(s.leaves().map((r) => [r.kind, r.text]), [[0, 'a'], [kind, 'item'], [0, image], [0, 'z']]);
    }
  });

  test(`${name}: an edit over several blocks leaves the block it would leave in edit mode`, () => {
    const KINDS = [[H1, 'center'], [9], [0, 'right'], [7]];
    const edits = [deleteRange, (ctx, a, b) => insertText(ctx, a, b, 'X'), splitBlock];
    const fresh = (texts) => {
      const s = setup(TpwEditor, texts.map((x) => (x === 'image' ? SAMPLE_IMAGE_LINE : x)).join('\n'));
      texts.forEach((x, i) => {
        if (x === 'image') return;
        const [kind, align] = KINDS[i];
        if (kind) s.editor.setBlockKind(s.at(i), s.at(i), kind, 1, 0);
        if (align) s.editor.setBlockAttr(s.at(i), s.at(i), 'align', align, 1, 0);
      });
      return s;
    };
    const same = (texts, edit, [i, off], [j, to]) => {
      const [s, e, r] = [fresh(texts), fresh(texts), fresh(texts)];
      const range = [s.at(i, off), s.at(j, to)];
      const before = r.doc();
      edit(s.sug(), ...range);
      edit(r.sug(), ...range);
      edit(e.edit(), ...range);
      const what = `${edit.name || 'type'} ${texts.join('/')} from ${i}+${off} to ${j}+${to}`;
      acceptAll(s.edit());
      const look = (x) => x.leaves().map((r) => [r.kind, r.text, r.attrs]);
      assert.deepEqual(look(s), look(e), what);
      rejectAll(r.edit());
      assert.deepEqual(r.doc(), before, `${what}, rejected`);
    };
    let shapes = [[]];
    for (let n = 1; n <= 4; n++) {
      shapes = shapes.flatMap((x) => [[...x, ''], [...x, 'ab']]);
      for (const texts of shapes) {
        // From the first block to the last, and with one more on each side.
        for (const [i, j] of [[0, n - 1], [1, n - 2]]) {
          if (j <= i || (i && n < 4)) continue;
          for (let off = 0; off <= texts[i].length; off++) {
            for (let to = 0; to <= texts[j].length; to++) for (const edit of edits) same(texts, edit, [i, off], [j, to]);
          }
        }
      }
    }
    // What is typed over an image and text stays text of a block there was.
    const len = SAMPLE_IMAGE_LINE.length;
    for (const to of [0, len]) for (const off of [0, 1, 2]) same(['ab', 'image'], edits[1], [0, off], [1, to]);
    for (const to of [0, len]) same(['', '', 'image'], edits[1], [0, 0], [2, to]);
    for (const edit of edits.slice(0, 2)) for (const to of [1, 2]) same(['image', 'ab'], edit, [0, 0], [1, to]);
  });

  test(`${name}: undo of each suggested step restores the attributes it changed`, () => {
    const s = setup(TpwEditor, 'hello world\nsecond');
    const steps = [
      (c) => insertText(c, s.at(0, 5), s.at(0, 5), ','),
      (c) => deleteRange(c, s.at(0, 7), s.at(0, 9)),
      (c) => splitBlock(c, s.at(0, 3), s.at(0, 3)),
      (c) => deleteBackward(c, s.at(2)),
      (c) => deleteRange(c, s.at(0, 1), s.at(1, 2)),
      (c) => insertText(c, s.at(1, 1), s.at(1, 4), 'X'),
      (c) => splitBlock(c, s.at(1, 2), s.at(1, 2)),
    ];
    const states = [s.doc()];
    for (const step of steps) {
      step(s.sug());
      states.push(s.doc());
    }
    for (let i = steps.length - 1; i >= 0; i--) {
      assert.notEqual(s.editor.undo(), -1);
      assert.deepEqual(s.doc(), states[i], `after undoing step ${i}`);
    }
    for (let i = 1; i <= steps.length; i++) {
      assert.notEqual(s.editor.redo(), -1);
      assert.deepEqual(s.doc(), states[i], `after redoing step ${i - 1}`);
    }
  });

  test(`${name}: accept and reject of one id leave the others alone, in one undo step each`, () => {
    const s = setup(TpwEditor, 'alpha beta gamma');
    const before = s.doc();
    typeText(s, 'NEW ', s.at(0, 6), 1);
    deleteRange(s.sug(2), s.at(0, 10), s.at(0, 14));
    const both = s.doc();
    assert.deepEqual(marked(s.leaves()[0]), [['alpha '], ['NEW ', 'ins:t0'], ['beta', 'del:t1'], [' gamma']]);
    const caret = acceptSuggestion(s.edit(), 't0');
    assert.deepEqual(caret, { anchor: s.at(0, 6), head: s.at(0, 6) });
    assert.deepEqual(marked(s.leaves()[0]), [['alpha NEW '], ['beta', 'del:t1'], [' gamma']]);
    assert.equal(acceptSuggestion(s.edit(), 't0'), null);
    s.editor.undo();
    assert.deepEqual(s.doc(), both);
    rejectSuggestion(s.edit(), 't0');
    assert.deepEqual(marked(s.leaves()[0]), [['alpha '], ['beta', 'del:t1'], [' gamma']]);
    acceptSuggestion(s.edit(), 't1');
    assert.deepEqual(marked(s.leaves()[0]), [['alpha  gamma']]);
    s.editor.undo();
    rejectSuggestion(s.edit(), 't1');
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: an image is suggested for removal as a block, and one this author added is taken back`, () => {
    const s = setup(TpwEditor, `above\n${SAMPLE_IMAGE_LINE}\nbelow`);
    const before = s.doc();
    assert.ok(s.leaves()[1].atom);
    // Backspace from inside or after the image.
    const res = deleteBackward(s.sug(), s.end(1));
    assert.equal(res.head, s.at(1));
    assert.deepEqual(s.leaves().map((r) => [blockSug(r), marked(r).length]), [[null, 1], ['del:t0', 1], [null, 1]]);
    assert.deepEqual([...s.sugs().values()].map((x) => x.removed), [['image']]);
    acceptAll(s.edit());
    assert.deepEqual(s.texts(), ['above', 'below']);
    s.editor.undo();
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    // A range over it: the image goes, and the text around it joins.
    deleteRange(s.sug(), s.at(0, 2), s.at(2, 2));
    assert.deepEqual(s.leaves().map(blockSug), [null, 'del:t1', 'join:t1']);
    acceptAll(s.edit());
    assert.deepEqual(s.texts(), ['ablow']);
  });

  test(`${name}: text typed beside an image goes into a suggested paragraph of its own`, () => {
    const s = setup(TpwEditor, `${SAMPLE_IMAGE_LINE}\nbelow`);
    const before = s.doc();
    const res = insertText(s.sug(), s.end(0), s.end(0), 'x');
    assert.deepEqual(s.leaves().map((r) => [Boolean(r.atom), r.text.length < 3 ? r.text : '', blockSug(r)]), [
      [true, '', null], [false, 'x', 'split:t0'], [false, '', null],
    ]);
    assert.equal(res.head, s.end(1));
    assert.deepEqual(marked(s.leaves()[1]), [['x', 'ins:t0']]);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    const front = insertText(s.sug(), s.at(0), s.at(0), 'y');
    assert.equal(front.head, s.end(0));
    assert.deepEqual(s.leaves().map((r) => [Boolean(r.atom), blockSug(r)]), [[false, null], [true, 'split:t1'], [false, null]]);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: a soft break and a tab are suggested text`, () => {
    const s = setup(TpwEditor, 'ab');
    softBreak(s.sug(), s.at(0, 1), s.at(0, 1));
    insertText(s.sug(), s.at(0, 2), s.at(0, 2), '\t');
    assert.deepEqual(marked(s.leaves()[0]), [['a'], [`${SOFT_BREAK}\t`, 'ins:t0'], ['b']]);
  });

  test(`${name}: a pasted run of blocks is suggested text and suggested paragraphs, and the selection under it is struck`, () => {
    const s = setup(TpwEditor, 'hello world\nend');
    const before = s.doc();
    const ir = [{ kind: 0, inlines: [{ text: 'one', marks: 1 }] }, { kind: 0, inlines: [{ text: 'two', marks: 0 }] }];
    const res = pasteIR(s.sug(), s.at(0, 6), s.at(0, 8), ir);
    assert.deepEqual(s.leaves().map((r) => [marked(r), blockSug(r)]), [
      [[['hello '], ['wo', 'del:t0'], ['one', 'ins:t0']], null],
      [[['two', 'ins:t0'], ['rld']], 'split:t0'],
      [[['end']], null],
    ]);
    assert.equal(res.head, s.at(1, 3));
    const pasted = s.doc();
    acceptAll(s.edit());
    assert.deepEqual(s.texts(), ['hello one', 'tworld', 'end']);
    s.editor.undo();
    assert.deepEqual(s.doc(), pasted);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    // The older entry point for flat blocks.
    pasteBlocks(s.sug(), s.end(1), s.end(1), [{ kind: 0, inlines: [{ text: 'A', marks: 0 }] }, { kind: 0, inlines: [{ text: 'B', marks: 0 }] }]);
    assert.deepEqual(s.leaves().map((r) => [marked(r), blockSug(r)]), [
      [[['hello world']], null], [[['end'], ['A', 'ins:t1']], null], [[['B', 'ins:t1']], 'split:t1'],
    ]);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: a pasted image is a suggested block and rejecting it leaves no empty line`, () => {
    const s = setup(TpwEditor, 'hello\nend');
    const before = s.doc();
    const ir = [{ kind: 0, inlines: [{ text: 'cap', marks: 0 }] }, { kind: 0, inlines: [{ text: SAMPLE_IMAGE_LINE, marks: 0 }] }];
    pasteIR(s.sug(), s.end(0), s.end(0), ir);
    assert.deepEqual(s.leaves().map((r) => [Boolean(r.atom), blockSug(r)]), [[false, null], [true, 'ins:t0'], [false, null]]);
    assert.deepEqual([...s.sugs().values()].map((x) => [x.ins, x.added]), [['cap', ['image']]]);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: an inserted table is a suggested block with the line made for it`, () => {
    const s = setup(TpwEditor, 'hello\nend');
    const before = s.doc();
    const res = insertTableAt(s.sug(), s.at(0, 2), 2, 2);
    const table = s.rows().find((r) => !r.leaf && r.kind === 11);
    assert.equal(blockSug(table), 'ins:t0');
    assert.equal(s.editor.tableAt(res.head).index, table.idx);
    assert.deepEqual(s.leaves().filter((r) => r.depth === 0).map((r) => [r.text, blockSug(r)]), [['hello', null], ['', 'split:t0'], ['end', null]]);
    assert.deepEqual([...s.sugs().values()].map((x) => [x.added, x.splits]), [[['table'], 1]]);
    const made = s.doc();
    acceptAll(s.edit());
    assert.equal(s.sugs().size, 0);
    assert.equal(s.editor.tablesValid(), true);
    s.editor.undo();
    assert.deepEqual(s.doc(), made);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    assert.equal(s.editor.tablesValid(), true);
  });

  test(`${name}: a table inside a struck range is suggested for removal whole, and its cells are left alone`, () => {
    const s = setup(TpwEditor, 'above\nbelow');
    insertTableAt(s.edit(), s.end(0), 2, 2);
    const cell = s.leaves().find((r) => r.depth > 0);
    insertText(s.edit(), cell.start, cell.start, 'in cell');
    const top = () => s.leaves().filter((r) => r.depth === 0);
    const before = s.doc();
    deleteRange(s.sug(), top()[0].start + 2, top()[2].start + 3);
    const table = s.rows().find((r) => !r.leaf && r.kind === 11);
    assert.equal(blockSug(table), 'del:t0');
    assert.deepEqual(s.leaves().filter((r) => r.depth > 0).map((r) => marked(r).flat().length), [1, 0, 0, 0]);
    assert.deepEqual(top().map((r) => [marked(r), blockSug(r)]), [
      [[['ab'], ['ove', 'del:t0']], null], [[], 'join:t0'], [[['bel', 'del:t0'], ['ow']], 'join:t0'],
    ]);
    assert.deepEqual([...s.sugs().values()].map((x) => [x.removed, x.joins]), [[['table'], 2]]);
    const struck = s.doc();
    acceptAll(s.edit());
    assert.deepEqual(s.texts(), ['abow']);
    assert.equal(s.editor.tablesValid(), true);
    s.editor.undo();
    assert.deepEqual(s.doc(), struck);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: a range that ends inside a table strikes the cells it reaches and keeps the table`, () => {
    const s = setup(TpwEditor, 'above\nbelow');
    insertTableAt(s.edit(), s.end(0), 2, 2);
    const cells = () => s.leaves().filter((r) => r.depth > 0);
    for (let i = 3; i >= 0; i--) insertText(s.edit(), cells()[i].start, cells()[i].start, `c${i}`);
    const before = s.doc();
    deleteRange(s.sug(), s.at(0, 2), cells()[1].start + 1);
    assert.equal(blockSug(s.rows().find((r) => !r.leaf && r.kind === 11)), null);
    assert.deepEqual(cells().map((r) => [marked(r), blockSug(r)]), [
      [[['c0', 'del:t0']], null], [[['c', 'del:t0'], ['1']], null], [[['c2']], null], [[['c3']], null],
    ]);
    acceptAll(s.edit());
    assert.deepEqual(cells().map((r) => r.text), ['', '1', 'c2', 'c3']);
    assert.equal(s.editor.tablesValid(), true);
    s.editor.undo();
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: striking into a merged cell and over a list in a cell keeps the table whole`, (t) => {
    const s = setup(TpwEditor, 'above\nbelow');
    insertTableAt(s.edit(), s.end(0), 2, 2);
    const cells = () => s.leaves().filter((r) => r.depth > 0);
    for (let i = 3; i >= 0; i--) insertText(s.edit(), cells()[i].start, cells()[i].start, `cell${i}`);
    if (typeof s.editor.tableMergeCells !== 'function' || s.editor.canMergeCells === false) {
      t.skip('this backend has no merged cells');
      return;
    }
    // The top row becomes one cell holding two paragraphs, the second a list item.
    assert.ok(s.editor.tableMergeCells(cells()[0].start, 0, 0, 0, 1, 1, 0) >= 0);
    assert.deepEqual(cells().map((r) => r.text), ['cell0', 'cell1', 'cell2', 'cell3']);
    s.editor.setBlockKind(cells()[1].start, cells()[1].start, 9, 1, 0);
    const before = s.doc();
    // From the line above, through the merged cell, into the row below it.
    deleteRange(s.sug(), s.at(0, 3), cells()[2].start + 2);
    assert.deepEqual(cells().map((r) => [marked(r), blockSug(r)]), [
      [[['cell0', 'del:t0']], null], [[['cell1', 'del:t0']], 'join:t0'], [[['ce', 'del:t0'], ['ll2']], null], [[['cell3']], null],
    ]);
    assert.equal(blockSug(s.rows().find((r) => !r.leaf && r.kind === 11)), null, 'the table itself stays');
    // Enter and typing in the merged cell, on top of that.
    const made = splitBlock(s.sug(), cells()[1].start + 5, cells()[1].start + 5);
    typeText(s, 'new', made.head);
    assert.deepEqual([s.index.leafAt(made.head).kind, blockSug(s.index.leafAt(made.head))], [9, 'split:t0']);
    const suggested = s.doc();
    acceptAll(s.edit());
    assert.equal(s.editor.tablesValid(), true);
    assert.deepEqual(cells().map((r) => r.text), ['', 'new', 'll2', 'cell3']);
    assert.equal(s.texts()[0], 'abo');
    assert.notEqual(s.editor.undo(), -1);
    assert.deepEqual(s.doc(), suggested);
    rejectAll(s.edit());
    assert.equal(s.editor.tablesValid(), true);
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: the table menu's paragraph beside a table is a suggested paragraph`, () => {
    const s = setup(TpwEditor, 'above\nbelow');
    insertTableAt(s.edit(), s.end(0), 1, 2);
    const before = s.doc();
    const grid = s.editor.tableAt(s.leaves().find((r) => r.depth > 0).start);
    const res = insertParagraphBeside(s.sug(), grid, true);
    const made = s.index.leafAt(res.head);
    assert.deepEqual([made.text, made.depth, blockSug(made)], ['', 0, 'split:t0']);
    typeText(s, 'hi', res.head);
    assert.equal(s.sugs().size, 1);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    assert.equal(s.editor.tablesValid(), true);
  });

  test(`${name}: a second suggestion on a block leaves the first one there`, () => {
    for (const how of ['Delete', 'a selection']) {
      const s = setup(TpwEditor, `one\n${SAMPLE_IMAGE_LINE}\ntwo`);
      const before = s.doc();
      splitBlock(s.sug(), s.at(1), s.at(1));
      const image = s.leaves().findIndex((r) => r.atom);
      if (how === 'Delete') deleteForward(s.sug(), s.at(image));
      else deleteRange(s.sug(), s.at(image), s.end(image));
      assert.deepEqual([...s.sugs().values()].map((x) => [x.splits, x.removed]), [[1, ['image']]], how);
      rejectAll(s.edit());
      assert.deepEqual(s.doc(), before, how);
    }
    // Each is answered by itself, in either order.
    const s = setup(TpwEditor, `one\n${SAMPLE_IMAGE_LINE}\ntwo`);
    splitBlock(s.sug(), s.at(1), s.at(1));
    deleteForward(s.sug(2), s.at(s.leaves().findIndex((r) => r.atom)));
    acceptSuggestion(s.edit(), 't1');
    assert.deepEqual(s.leaves().map((r) => r.text), ['one', '', 'two']);
    rejectSuggestion(s.edit(), 't0');
    assert.deepEqual(s.leaves().map((r) => [r.text, r.attrs]), [['one', {}], ['two', {}]]);
  });

  test(`${name}: what is pasted at the start of a paragraph, on an empty line or over a line is rejected whole`, () => {
    const pasted = {
      image: `<p><img src="${SAMPLE_PNG_LINE.slice(9, -1)}" alt="n"></p>`,
      heading: '<h1>HH</h1>',
      'heading and text': '<h1>HH</h1><p>tail</p>',
      list: '<ul><li>L1</li><li>L2</li></ul>',
      table: '<table><tr><td>T1</td><td>T2</td></tr></table>',
    };
    const places = { start: (s) => [s.at(1), s.at(1)], line: (s) => [s.at(1), s.end(1)], empty: (s) => [s.at(2), s.at(2)] };
    for (const [what, html] of Object.entries(pasted)) {
      for (const [where, range] of Object.entries(places)) {
        const s = setup(TpwEditor, 'one\ntwo\n\nend');
        s.editor.setBlockAttr(s.at(1), s.at(2), 'align', 'center', 1, 0);
        const before = s.doc();
        pasteIR(s.sug(), ...range(s), parseClipboardHtml(html, parseHtml));
        assert.ok(s.sugs().size, `${what}, ${where}: nothing is suggested`);
        rejectAll(s.edit());
        assert.deepEqual(s.doc(), before, `${what}, ${where}`);
      }
    }
  });

  test(`${name}: accepting what was pasted on an empty line leaves no spare line`, () => {
    const s = setup(TpwEditor, 'one\n\nend');
    pasteIR(s.sug(), s.at(1), s.at(1), parseClipboardHtml('<ul><li>L1</li><li>L2</li></ul>', parseHtml));
    const plain = setup(TpwEditor, 'one\n\nend');
    pasteIR(plain.edit(), plain.at(1), plain.at(1), parseClipboardHtml('<ul><li>L1</li><li>L2</li></ul>', parseHtml));
    acceptAll(s.edit());
    assert.deepEqual(s.doc(), plain.doc());
  });

  test(`${name}: Enter in the first cell of a table with nothing above it is taken back whole`, () => {
    for (const above of ['nothing', 'a table']) {
      const s = setup(TpwEditor, 'x');
      const table = '<table><tr><td>aa</td><td>bb</td></tr></table>';
      pasteIR(s.edit(), s.at(0), s.at(0), parseClipboardHtml(above === 'nothing' ? table : `${table}${table}`, parseHtml));
      const before = s.doc();
      const cell = s.leaves().filter((r) => r.text === 'aa').at(-1);
      splitBlock(s.sug(), cell.start, cell.start);
      assert.equal(s.sugs().size, 1);
      rejectAll(s.edit());
      assert.deepEqual(s.doc(), before, `below ${above}`);
    }
  });

  test(`${name}: in edit mode a suggested break or image goes with its suggestion, and the line that is left has none of it`, () => {
    const says = (s) => s.leaves().map((r) => [r.atom ? 'image' : r.text, blockSug(r)]);
    const ends = (s) => [s.at(0), s.end(s.leaves().length - 1)];
    // Everything, with a suggested Enter at the end of it.
    for (const over of ['delete', 'type', 'paste']) {
      const s = setup(TpwEditor, 'one two\nnext');
      splitBlock(s.sug(), s.end(1), s.end(1));
      const [from, to] = ends(s);
      if (over === 'delete') deleteRange(s.edit(), from, to);
      else if (over === 'type') insertText(s.edit(), from, to, 'new');
      else pasteIR(s.edit(), from, to, parseClipboardHtml('<p>new</p><p>second</p>', parseHtml));
      assert.deepEqual(says(s), { delete: [['', null]], type: [['new', null]], paste: [['new', null], ['second', null]] }[over], over);
    }
    // The empty line above one a suggested Enter made.
    for (const key of ['Backspace', 'Delete']) {
      const s = setup(TpwEditor, 'abc\n\nx');
      insertText(s.edit(), s.at(1), s.at(1), 'def');
      splitBlock(s.sug(), s.at(1), s.at(1));
      assert.deepEqual(says(s), [['abc', null], ['', null], ['def', 'split:t0'], ['x', null]]);
      if (key === 'Backspace') deleteBackward(s.edit(), s.at(2));
      else deleteForward(s.edit(), s.at(1));
      assert.deepEqual(says(s), [['abc', null], ['def', null], ['x', null]], key);
    }
    // An image somebody suggested to take out, and one suggested to go in.
    for (const added of [false, true]) {
      const s = setup(TpwEditor, added ? 'one\ntwo' : `one\n${SAMPLE_IMAGE_LINE}\ntwo`);
      if (added) pasteIR(s.sug(), s.at(1), s.at(1), [{ kind: 0, inlines: [{ text: SAMPLE_IMAGE_LINE, marks: 0 }] }]);
      else deleteForward(s.sug(), s.at(1));
      assert.deepEqual(says(s), [['one', null], ['image', added ? 'ins:t0' : 'del:t0'], ['two', null]]);
      insertText(s.edit(), s.at(1), s.end(1), 'text');
      assert.deepEqual(says(s), [['one', null], ['text', null], ['two', null]]);
      s.editor.undo();
      assert.deepEqual(says(s), [['one', null], ['image', added ? 'ins:t0' : 'del:t0'], ['two', null]]);
    }
    // One that stays keeps what is said about it.
    const s = setup(TpwEditor, 'one\ntwo\nthree');
    splitBlock(s.sug(), s.at(2, 2), s.at(2, 2));
    deleteBackward(s.edit(), s.at(2));
    deleteRange(s.edit(), s.at(0), s.at(1));
    assert.deepEqual(says(s), [['twoth', null], ['ree', 'split:t0']]);
  });

  const V = (id, who = 2) => `${id}:${who}:1`;
  // What Reject all and Accept all make of the document.
  const answers = (s) => [rejectAll, acceptAll].map((answer) => {
    const copy = new TpwEditor();
    copy.fromJSON(s.editor.toJSON());
    answer({ editor: copy, index: new ModelIndex(copy), author: 9, now: () => 0 });
    return fetchRows(copy, 0, copy.blockCount()).filter((r) => r.leaf).map((r) => r.text);
  });

  test(`${name}: Replace strikes the old word and suggests the new one`, () => {
    const s = setup(TpwEditor, 'one alpha two alpha\nalpha');
    const before = s.doc();
    const res = findAll(s.editor, 'alpha');
    const sel = replaceMatches(s.sug(), res, 'beta', { anchor: s.at(0, 12), head: s.end(1) });
    assert.deepEqual(marked(s.leaves()[0]), [['one '], ['alpha', 'del:t2'], ['beta', 'ins:t2'], [' two '], ['alpha', 'del:t1'], ['beta', 'ins:t1']]);
    assert.deepEqual(sel, { anchor: s.at(0, 16), head: s.end(1) });
    assert.deepEqual(answers(s), [['one alpha two alpha', 'alpha'], ['one beta two beta', 'beta']]);
    s.editor.undo();
    assert.deepEqual(s.doc(), before);
    const caret = replaceRange(s.sug(), s.at(0, 4), s.at(0, 9), 'x');
    assert.equal(caret, s.at(0, 10));
    replaceRange(s.sug(), s.at(1), s.end(1), '');
    assert.deepEqual(answers(s), [['one alpha two alpha', 'alpha'], ['one x two alpha', '']]);
  });

  test(`${name}: Find passes over struck text, and replacing around it leaves it for whoever answers`, () => {
    const s = setup(TpwEditor, 'one alpha two alphXa\nend');
    s.editor.setMarkAttr(s.at(0, 4), s.at(0, 9), 'del', V('a'), 2, 0);
    s.editor.setMarkAttr(s.at(0, 18), s.at(0, 19), 'del', V('b'), 2, 0);
    const search = (query, opts) => drain(searchGen(new Snapshot(s.editor, struckRanges(s.editor, scanSuggestions(s.editor))), compileQuery(query, opts), { template: '<$&>' }));
    const res = search('alpha');
    assert.deepEqual([res.starts, res.ends], [[s.at(0, 14)], [s.end(0)]]);
    assert.deepEqual(search('one  two').starts, [s.at(0)]);
    assert.deepEqual(search('d$', { regex: true }).starts, [s.at(1, 2)]);
    const snap = res.snapshot;
    for (let i = 0; i < snap.raw.length; i++) assert.deepEqual([snap.rawPos(snap.docPos(i)), snap.full[snap.docPos(i)]], [i, snap.raw[i]]);
    assert.equal(replacementAt(snap, compileQuery('a(l)', { regex: true }), s.at(0, 14), '$1'), 'l');
    const copy = setup(TpwEditor, 'x');
    copy.editor.fromJSON(s.editor.toJSON());
    // In edit mode the word changes for good, whatever the answer is.
    replaceMatches(s.edit(), res, 'beta', { anchor: 0, head: 0 });
    assert.deepEqual(answers(s), [['one alpha two betaX', 'end'], ['one  two beta', 'end']]);
    replaceMatches(copy.sug(), res, 'beta', { anchor: 0, head: 0 });
    assert.deepEqual(answers(copy), [['one alpha two alphXa', 'end'], ['one  two beta', 'end']]);
  });

  test(`${name}: new text for a link is suggested, an address on text that is there is not`, () => {
    const s = setup(TpwEditor, 'see here');
    const end = insertLinkedText(s.sug(), s.at(0, 4), 'site', 'https://a.test/');
    assert.equal(end, s.at(0, 8));
    assert.deepEqual(formats(s.leaves()[0]).map(([text, , attrs]) => [text, attrs.link ?? null, Boolean(attrs.ins)]),
      [['see ', null, false], ['site', 'https://a.test/', true], ['here', null, false]]);
    assert.deepEqual(answers(s), [['see here'], ['see sitehere']]);
  });

  test(`${name}: Tab and Shift+Tab over lines of code are one suggestion`, () => {
    const s = setup(TpwEditor, 'a\n\tb\n\nc');
    s.editor.setBlockKind(s.at(0), s.at(3), CODE, 1, 0);
    const before = s.doc();
    const sel = tabIndent(s.sug(), s.at(0), s.end(3), 1);
    assert.deepEqual(sel, { anchor: s.at(0), head: s.end(3) });
    assert.equal(s.sugs().size, 1);
    assert.deepEqual(answers(s), [['a', '\tb', '', 'c'], ['\ta', '\t\tb', '', '\tc']]);
    // The tabs just suggested go, then the one that was there is struck, and
    // after that there is none left to take.
    tabIndent(s.sug(), s.at(0), s.end(3), -1);
    assert.deepEqual(s.doc(), before);
    assert.deepEqual(tabIndent(s.sug(), s.at(0), s.end(3), -1), { anchor: s.at(0), head: s.end(3) });
    assert.deepEqual(answers(s), [['a', '\tb', '', 'c'], ['a', 'b', '', 'c']]);
    assert.equal(tabIndent(s.sug(), s.at(0), s.end(3), -1), null);
  });

  test(`${name}: quotes, dashes and fractions are corrected in suggest mode, as suggestions`, () => {
    const s = setup(TpwEditor, 'the 1/ word');
    const shortcuts = [markdownInputRules, typographyRules()];
    const type = (pos, str) => {
      for (const ch of str) {
        pos = insertText(s.sug(), pos, pos, ch).head;
        const row = s.index.leafAt(pos);
        const hit = findInputRule(shortcuts, row, pos - row.start, true);
        hit?.rule.apply({ editor: s.editor, index: s.index, command: (fn) => (pos = fn(s.sug()).head) }, hit.match, hit.from, hit.to);
      }
      return pos;
    };
    // Over a word: the quote opens as if the word were gone.
    deleteRange(s.sug(), s.at(0, 7), s.at(0, 11));
    type(s.at(0, 11), '"a" -- **b** ');
    assert.deepEqual(answers(s), [['the 1/ word'], ['the 1/ \u201ca\u201d \u2013 **b** ']]);
    // Part of what a rule replaces was there before.
    const caret = type(s.at(0, 6), '2 ');
    assert.deepEqual(answers(s), [['the 1/ word'], ['the \u00bd  \u201ca\u201d \u2013 **b** ']]);
    assert.equal(s.leaves()[0].text.slice(0, caret - s.at(0)), 'the 1/\u00bd ');
  });

  test(`${name}: edit mode never hands a suggested deletion on to typed text`, () => {
    const s = setup(TpwEditor, 'abcdef');
    deleteRange(s.sug(), s.at(0, 2), s.at(0, 4));
    // Backspace in edit mode takes the struck "d" for real; what is typed
    // next must not be struck.
    const res = deleteBackward({ ...s.edit(), armed: null }, s.at(0, 4));
    assert.equal(res.format?.attrs?.del, undefined);
    const typed = insertText(s.edit(), res.head, res.head, 'X', res.format?.marks ?? -1, res.format?.attrs);
    assert.equal(typed.head, s.at(0, 4));
    assert.deepEqual(marked(s.leaves()[0]), [['ab'], ['c', 'del:t0'], ['Xef']]);
  });

  test(`${name}: the index follows edits, undo and block suggestions without rereading the document`, () => {
    const s = setup(TpwEditor, Array.from({ length: 40 }, (_, i) => `paragraph ${i}`).join('\n'));
    const index = new SuggestionIndex(s.editor, { pacer: NEVER });
    assert.equal(index.update(), true);
    assert.equal(index.suggestions.size, 0);
    const check = (label) => {
      index.update();
      assert.deepEqual(index.entries, scanSuggestions(s.editor), label);
    };
    typeText(s, 'new', s.at(30, 3));
    check('typed');
    deleteRange(s.sug(), s.at(3, 2), s.at(5, 4));
    check('struck over blocks');
    deleteBackward(s.sug(), s.at(20));
    check('a join alone');
    splitBlock(s.sug(), s.at(10, 4), s.at(10, 4));
    check('a split');
    insertText(s.edit(), s.at(0, 0), s.at(0, 0), 'shift everything ');
    check('an edit before them');
    s.editor.undo();
    s.editor.undo();
    check('undo');
    s.editor.undo();
    check('undo of the join');
    s.editor.redo();
    check('redo of the join');
    acceptSuggestion(s.edit(), [...index.suggestions.keys()][0], index.entries);
    check('accepted through the index');
    rejectAll(s.edit(), index.entries);
    check('all rejected');
    assert.equal(index.suggestions.size, 0);
    // Only the blocks around a change are read.
    typeText(s, 'x', s.at(35, 1));
    const { blocks } = s.editor;
    let read = 0;
    s.editor.blocks = function (a, b) {
      read += b - a;
      return blocks.call(this, a, b);
    };
    index.update();
    s.editor.blocks = blocks;
    assert.ok(read > 0 && read < 20, `read ${read} blocks for one keystroke`);
  });
}

// --- export, copy and import

for (const { name, TpwEditor } of backends) {
  const suggested = () => {
    const s = setup(TpwEditor, 'hello world\nsecond\nthird\nfourth');
    insertText(s.sug(), s.at(0, 6), s.end(0), 'you');
    deleteBackward(s.sug(), s.at(1));
    splitBlock(s.sug(), s.end(2), s.end(2));
    typeText(s, 'new', s.at(3));
    return s;
  };
  const read = (html) => parseClipboardHtml(html, parseHtml);

  test(`${name}: exported HTML says what is suggested, and reading it back gives the same suggestions`, () => {
    const s = suggested();
    const html = irToHtmlDocument(documentIR(s.index, { suggestions: 'keep' }));
    assert.match(html, /<p>hello <del data-tpw-sug="t0:1:[a-z0-9]+" data-author="1" datetime="1970-01-01T00:00:01\.\d+Z">world<\/del><ins data-tpw-sug="t0:1:[a-z0-9]+"[^>]*>you<\/ins><\/p>/);
    assert.match(html, /<p><del data-tpw-sug="t1:1:[a-z0-9]+"[^>]* data-tpw-block="join"><\/del>second<\/p>/);
    assert.match(html, /<p><ins data-tpw-sug="t2:1:[a-z0-9]+"[^>]* data-tpw-block="split"><\/ins><ins [^>]*>new<\/ins><\/p>/);
    const back = setup(TpwEditor, '');
    pasteIR(back.edit(), back.at(0), back.at(0), read(html));
    assert.deepEqual(back.leaves().map((r) => [marked(r), blockSug(r)]), s.leaves().map((r) => [marked(r), blockSug(r)]));
    assert.deepEqual([...back.sugs().values()], [...s.sugs().values()]);
    // Rejecting in the copy that was read back gives the original text.
    rejectAll(back.edit());
    assert.deepEqual(back.texts(), ['hello world', 'second', 'third', 'fourth']);
  });

  test(`${name}: a copy carries the text and none of the suggestion marks`, () => {
    const s = suggested();
    const ir = rangeToClipIR(s.index, 0, s.editor.len());
    const html = irToClipboardHtml(ir);
    assert.doesNotMatch(html, /<ins|<del|data-tpw-sug|tpw-sug/);
    assert.match(html, /hello worldyou/);
    assert.equal(irToText(ir), 'hello worldyou\nsecond\nthird\nnew\nfourth');
    const back = setup(TpwEditor, '');
    pasteIR(back.edit(), back.at(0), back.at(0), read(html));
    assert.equal(back.sugs().size, 0);
    // The default document read is the same: all the text, no marks.
    assert.deepEqual(documentIR(s.index), rangeToClipIR(s.index, 0, s.editor.len(), { keepIndent: true }));
    // A page that is not this editor's cannot bring suggestions in.
    const foreign = setup(TpwEditor, '');
    pasteIR(foreign.edit(), foreign.at(0), foreign.at(0), read('<p>a<ins data-tpw-sug="x:1:0">b</ins><del data-tpw-sug="y:1:0">c</del></p>'));
    assert.deepEqual([foreign.texts(), foreign.sugs().size], [['abc'], 0]);
  });

  test(`${name}: Markdown is the document with every suggestion rejected`, () => {
    const s = suggested();
    const before = s.doc();
    assert.equal(irToMarkdown(documentIR(s.index, { suggestions: 'reject' })).trim(), 'hello world\n\nsecond\n\nthird\n\nfourth');
    assert.deepEqual(s.doc(), before, 'the document itself is untouched');
    assert.equal(rejectedCopy(setup(TpwEditor, 'plain').editor).len() > 0, true);
    const plain = setup(TpwEditor, 'plain');
    assert.equal(rejectedCopy(plain.editor), plain.editor, 'nothing suggested, nothing copied');
  });

  test(`${name}: a Word export tracks the suggestions as Word does`, () => {
    const s = suggested();
    const zip = irToDocx(documentIR(s.index, { suggestions: 'keep' }), { authorName: (id) => `Person <${id}>` });
    const xml = new TextDecoder().decode(zip).match(/<w:body>.*<\/w:body>/s)[0];
    const rev = 'w:id="\\d+" w:author="Person &lt;1&gt;" w:date="[^"]+" w16du:dateUtc="1970-01-01T00:00:01Z" tpw:sug="t\\d+"';
    assert.match(xml, new RegExp(`<w:del ${rev}><w:r><w:delText xml:space="preserve">world</w:delText></w:r></w:del><w:ins ${rev}><w:r><w:t xml:space="preserve">you</w:t></w:r></w:ins>`));
    // The merge and the new paragraph are on the paragraph mark before them.
    assert.match(xml, new RegExp(`<w:p><w:pPr><w:rPr><w:del ${rev}/></w:rPr></w:pPr><w:r><w:t xml:space="preserve">hello </w:t>`));
    assert.match(xml, new RegExp(`<w:p><w:pPr><w:rPr><w:ins ${rev}/></w:rPr></w:pPr><w:r><w:t xml:space="preserve">third</w:t>`));
    const ids = [...xml.matchAll(/<w:(?:ins|del) w:id="(\d+)"/g)].map((m) => m[1]);
    assert.equal(new Set(ids).size, ids.length, 'every tracked change has an id of its own');
  });

  test(`${name}: a suggested table and image are tracked in HTML and Word`, () => {
    const s = setup(TpwEditor, `above\n${SAMPLE_PNG_LINE}\nbelow`);
    insertTableAt(s.sug(), s.at(0, 2), 1, 2);
    const image = s.leaves().find((r) => r.atom);
    deleteRange(s.sug(), image.start, image.start + image.len);
    const ir = documentIR(s.index, { suggestions: 'keep' });
    const html = irToHtmlDocument(ir);
    assert.match(html, /<ins data-tpw-sug="t0:1:[a-z0-9]+"[^>]* data-tpw-block="ins"><table/);
    assert.match(html, /<p><del data-tpw-sug="t1:1:[a-z0-9]+"[^>]* data-tpw-block="del"><img /);
    const xml = new TextDecoder().decode(irToDocx(ir)).match(/<w:body>.*<\/w:body>/s)[0];
    assert.match(xml, /<w:tr><w:trPr><w:ins w:id="\d+" w:author="Author 1"[^>]*\/><\/w:trPr>/);
    // Its paragraph goes with it, or accepting would leave an empty one.
    assert.match(xml, /<w:p><w:pPr><w:rPr><w:del w:id="\d+"[^>]*\/><\/w:rPr><\/w:pPr><w:del w:id="\d+" w:author="Author 1"[^>]*><w:r><w:drawing>/);
    ir.find((b) => b.table).table.headerrow = true;
    const withHeader = new TextDecoder().decode(irToDocx(ir));
    assert.match(withHeader, /<w:tr><w:trPr><w:tblHeader\/><w:ins [^>]*\/><\/w:trPr>/);
  });

  test(`${name}: the stretches that are struck are known for the word count`, () => {
    const s = suggested();
    const entries = scanSuggestions(s.editor);
    assert.deepEqual(struckRanges(s.editor, entries), [[s.at(0, 6), s.at(0, 11)]]);
    assert.deepEqual(struckRanges(s.editor, entries, s.at(0, 8), s.at(0, 9)), [[s.at(0, 8), s.at(0, 9)]]);
    assert.deepEqual(struckRanges(s.editor, entries, s.at(1), Infinity), []);
  });
}

// --- images on lines of their own, and answers given one by one

const PASTED_TABLE = { table: { rows: [[{ blocks: [{ kind: 0, inlines: [{ text: 'c', marks: 0 }] }] }]] } };
const PASTED_IMAGE = { kind: 0, inlines: [], image: { src: 'https://a.example/new.png', alt: 'new' } };
const pastedLine = (text) => ({ kind: 0, inlines: text ? [{ text, marks: 0 }] : [] });

for (const { name, TpwEditor } of backends) {
  test(`${name}: what is pasted behind an image or over it leaves the image there when it is rejected`, () => {
    for (const over of [false, true]) {
      for (const ir of [[pastedLine('p')], [pastedLine('p'), pastedLine('q')]]) {
        const s = setup(TpwEditor, `ab\n${SAMPLE_IMAGE_LINE}\ncd`);
        const before = s.doc();
        pasteIR(s.sug(), over ? s.at(1) : s.end(1), s.end(1), ir);
        assert.equal(blockSug(s.leaves()[1]), over ? 'del:t0' : null);
        rejectAll(s.edit());
        assert.deepEqual(s.doc(), before);
      }
    }
  });

  test(`${name}: an image pasted behind a table onto a line of one's own is suggested too`, () => {
    const s = setup(TpwEditor, 'ab\ncd');
    const before = s.doc();
    splitBlock(s.sug(), s.end(0), s.end(0));
    pasteIR(s.sug(), s.at(1), s.at(1), [PASTED_TABLE, PASTED_IMAGE]);
    const image = s.leaves().find((r) => r.atom);
    assert.match(blockSug(image), /ins:/);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: an image on a line of one's own goes with that line, and with no other`, () => {
    const s = setup(TpwEditor, 'a\n\nb');
    const before = s.doc();
    splitBlock(s.sug(), s.end(1), s.end(1));
    pasteIR(s.sug(), s.at(2), s.at(2), [PASTED_IMAGE]);
    deleteRange(s.sug(), s.at(1), s.at(3));
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: text typed over one's own image is on a line that goes when it is rejected`, () => {
    const s = setup(TpwEditor, 'a\nb');
    const before = s.doc();
    pasteIR(s.sug(), s.end(0), s.end(0), [pastedLine('x'), PASTED_IMAGE, pastedLine('')]);
    const image = s.leaves().find((r) => r.atom);
    insertText(s.sug(), image.start, image.start + image.len, 'new');
    assert.ok(s.texts().includes('new'));
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  // The two are one break and what was typed ahead of it, by two people.
  test(`${name}: a line break rejected ahead of the text above it leaves no empty line`, () => {
    for (const order of [['t0', 't1'], ['t1', 't0']]) {
      const s = setup(TpwEditor, `a\n${SAMPLE_IMAGE_LINE}`);
      const before = s.doc();
      splitBlock(s.sug(1), s.at(1), s.at(1));
      insertText(s.sug(2), s.at(1), s.at(1), 'typed');
      assert.deepEqual([...s.sugs().keys()].sort(), ['t0', 't1']);
      for (const id of order) rejectSuggestion(s.edit(), id);
      assert.deepEqual(s.doc(), before, order.join());
    }
  });

  test(`${name}: merges over a table that goes too come out the same in any order`, () => {
    for (const order of ['012', '021', '102', '120', '201', '210']) {
      const s = setup(TpwEditor, 'ab\ncd');
      insertTableAt(s.edit(), s.end(0), 2, 2);
      const [last, below] = [s.leaves().length - 1, s.leaves().length - 2];
      assert.deepEqual([s.texts()[below], s.texts()[last]], ['', 'cd']);
      deleteBackward(s.sug(1), s.at(last));
      deleteBackward(s.sug(2), s.at(below));
      deleteRange(s.sug(3), s.at(0, 1), s.at(last, 1));
      assert.deepEqual([...s.sugs().keys()].sort(), ['t0', 't1', 't2']);
      for (const n of order) acceptSuggestion(s.edit(), `t${n}`);
      assert.deepEqual(s.texts(), ['ad'], order);
    }
  });

  test(`${name}: random scripts with images and pastes reject one by one to the start, in any order`, () => {
    for (let seed = 1; seed <= 250; seed++) {
      const rand = rng(Number(process.env.TPW_SEED ?? seed) * 13);
      const n = (k) => Math.floor(rand() * k);
      const lines = Array.from({ length: 1 + n(4) }, () => (rand() < 0.3 ? SAMPLE_IMAGE_LINE : 'abcdef'.slice(0, n(5))));
      const s = setup(TpwEditor, lines.join('\n'));
      const before = s.doc();
      const place = () => {
        const all = s.leaves();
        const r = all[n(all.length)];
        return r.start + (r.atom ? n(2) * r.len : n(r.len + 1));
      };
      const log = [];
      for (let i = 0; i < 7; i++) {
        const [a, b] = [place(), place()].sort((x, y) => x - y);
        const act = n(8);
        const c = s.sug(1 + n(2));
        log.push(`${c.author}:${act}:${a}-${b}`);
        if (act === 0) insertText(c, a, a, 'x');
        else if (act === 1) deleteRange(c, a, b);
        else if (act === 2) deleteBackward(c, a);
        else if (act === 3) deleteForward(c, a);
        else if (act === 4) splitBlock(c, a, a);
        else if (act === 5) insertText(c, a, b, 'yz');
        else pasteIR(c, a, act === 6 ? a : b, [pastedLine('p'), pastedLine('q'), pastedLine('')].slice(n(2), 2 + n(2)));
      }
      for (let ids; (ids = [...s.sugs().keys()]).length;) rejectSuggestion(s.edit(), ids[n(ids.length)]);
      assert.deepEqual(s.doc(), before, `seed ${seed}: ${JSON.stringify(lines)} ${log.join(' ')}`);
    }
  });
}

// --- seeded random scripts

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Each grapheme is one code point, so a caret stop in the suggested document
// is one in the edited document too.
const LETTERS = ['a', 'b', 'c', 'd', 'e', ' ', ' ', '\u00e9', '\u{1F600}', '\u{1F680}', '\u4e2d'];

function randomDoc(rand, headings) {
  const lines = [];
  const n = 2 + Math.floor(rand() * 5);
  for (let i = 0; i < n; i++) {
    const len = Math.floor(rand() * 9);
    lines.push(Array.from({ length: len }, () => LETTERS[Math.floor(rand() * LETTERS.length)]).join(''));
  }
  const kinds = lines.map(() => (headings && rand() < 0.3 ? 1 + Math.floor(rand() * 2) : 0));
  return { text: lines.join('\n'), kinds };
}

function build(TpwEditor, { text, kinds }) {
  const s = setup(TpwEditor, text);
  kinds.forEach((kind, i) => {
    if (kind) s.editor.setBlockKind(s.at(i), s.at(i), kind, 1, 0);
  });
  // Some formatting for a reject to bring back exactly.
  const first = s.leaves().find((r) => r.len >= 2);
  if (first) {
    s.editor.toggleMark(first.start, first.start + 1, 1, true, 1, 0);
    s.editor.setMarkAttr(first.start + 1, first.start + first.len, 'color', '#cc0000', 1, 0);
  }
  s.editor.clearHistory?.();
  return s;
}

// Where a place in the suggested document is once every suggestion is
// accepted: struck text is gone and a block waiting to merge has merged.
function acceptedPlace(leaves, n, off) {
  let block = -1;
  let base = 0;
  for (let i = 0; i <= n; i++) {
    const r = leaves[i];
    const merged = block >= 0 && r.attrs.join != null;
    if (!merged) {
      block++;
      base = 0;
    }
    let pos = 0;
    let live = 0;
    for (const [len, , , attrs] of r.spans) {
      const take = Math.max(0, Math.min(len, r.len - pos, i === n ? off - pos : Infinity));
      if (!attrs?.del) live += take;
      pos += len;
    }
    if (i === n) return { block, off: base + live };
    base += live;
  }
  return null;
}

// The text of each block once every suggestion is accepted.
function acceptedTexts(leaves) {
  const out = [];
  for (const r of leaves) {
    let text = '';
    let pos = 0;
    for (const [len, , , attrs] of r.spans) {
      if (!attrs?.del) text += r.text.slice(pos, pos + len);
      pos += len;
    }
    if (out.length && r.attrs.join != null) out[out.length - 1] += text;
    else out.push(text);
  }
  return out;
}

function runScript(TpwEditor, seed, { headings, authors }) {
  const rand = rng(seed);
  const start = randomDoc(rand, headings);
  const s = build(TpwEditor, start);
  const e = build(TpwEditor, start);
  const before = s.doc();
  const log = [];
  const pick = (edge) => {
    const leaves = s.leaves();
    const n = Math.floor(rand() * leaves.length);
    const stops = graphemeStops(leaves[n].text);
    const off = edge === 'start' ? 0 : edge === 'end' ? leaves[n].len : stops[Math.floor(rand() * stops.length)];
    const place = acceptedPlace(leaves, n, off);
    const target = e.leaves()[place.block];
    assert.ok(target && place.off <= target.len, `seed ${seed}: no place for leaf ${n}+${off} after ${log.join(' ')}`);
    return { sug: leaves[n].start + off, edit: target.start + place.off };
  };
  // A key press in suggest mode steps over struck text without changing
  // anything, so it is pressed until it does, as a user would.
  const press = (fn, pos, who) => {
    for (let i = 0; i < 200; i++) {
      const res = fn(s.sug(who), pos);
      if (!res || !res.selectOnly) return;
      pos = res.head;
    }
    assert.fail(`seed ${seed}: the key never got anywhere`);
  };
  const steps = 6 + Math.floor(rand() * 14);
  for (let i = 0; i < steps; i++) {
    const who = authors > 1 && rand() < 0.4 ? 2 : 1;
    const roll = rand();
    if (roll < 0.3) {
      const at = pick();
      const text = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => LETTERS[Math.floor(rand() * LETTERS.length)]).join('');
      log.push(`ins@${at.sug}:${JSON.stringify(text)}`);
      insertText(s.sug(who), at.sug, at.sug, text);
      insertText(e.edit(who), at.edit, at.edit, text);
    } else if (roll < 0.5) {
      let [a, b] = [pick(), pick()];
      if (a.sug > b.sug) [a, b] = [b, a];
      log.push(`del@${a.sug}-${b.sug}`);
      deleteRange(s.sug(who), a.sug, b.sug);
      deleteRange(e.edit(who), Math.min(a.edit, b.edit), Math.max(a.edit, b.edit));
    } else if (roll < 0.68) {
      const at = pick(rand() < 0.4 ? 'start' : undefined);
      log.push(`bksp@${at.sug}`);
      press(deleteBackward, at.sug, who);
      deleteBackward(e.edit(who), at.edit);
    } else if (roll < 0.84) {
      const at = pick(rand() < 0.4 ? 'end' : undefined);
      log.push(`del1@${at.sug}`);
      press(deleteForward, at.sug, who);
      deleteForward(e.edit(who), at.edit);
    } else {
      const at = pick();
      log.push(`enter@${at.sug}`);
      splitBlock(s.sug(who), at.sug, at.sug);
      splitBlock(e.edit(who), at.edit, at.edit);
    }
    assert.deepEqual(acceptedTexts(s.leaves()), e.texts(), `seed ${seed}: by ${who}, ${JSON.stringify(start)} ${log.join(' ')}`);
  }
  const where = `seed ${seed}: ${JSON.stringify(start)} ${log.join(' ')}`;
  const suggested = s.doc();
  const shape = (x) => x.leaves().map((r) => (headings ? [r.text] : [r.kind, r.text]));
  const rejected = rejectAll(s.edit());
  assert.equal(scanSuggestions(s.editor).length, 0, `suggestions left after rejecting, ${where}`);
  // Two authors can suggest opposite things for one block, where the later
  // one replaces the earlier and rejecting it does not bring that back.
  if (authors === 1) assert.deepEqual(s.doc(), before, `rejecting all, ${where}`);
  if (rejected) {
    assert.notEqual(s.editor.undo(), -1);
    assert.deepEqual(s.doc(), suggested, `undo of rejecting all, ${where}`);
  }
  acceptAll(s.edit());
  assert.equal(scanSuggestions(s.editor).length, 0, `suggestions left after accepting, ${where}`);
  assert.deepEqual(shape(s), shape(e), `accepting all, ${where}`);
}

for (const { name, TpwEditor } of backends) {
  // Rejecting everything gives back the document the script started from,
  // and accepting everything gives what the same keys do in edit mode.
  // TPW_SEED=n runs one script.
  test(`${name}: random scripts in suggest mode reject to the start and accept to the edited document`, () => {
    for (let seed = 1; seed <= 300; seed++) runScript(TpwEditor, Number(process.env.TPW_SEED ?? seed), { headings: false, authors: 1 });
  });

  // With headings in the document the kinds are compared after a reject
  // only: which of two merged blocks keeps its kind in edit mode depends on
  // the order of the keys, which a suggestion does not record.
  test(`${name}: random scripts over headings reject to the start and accept to the same text`, () => {
    for (let seed = 1001; seed <= 1150; seed++) runScript(TpwEditor, Number(process.env.TPW_SEED ?? seed), { headings: true, authors: 1 });
  });

  test(`${name}: random scripts by two authors accept to the edited document`, () => {
    for (let seed = 2001; seed <= 2150; seed++) runScript(TpwEditor, Number(process.env.TPW_SEED ?? seed), { headings: false, authors: 2 });
  });
}

test('a summary says when there is more text than it shows', () => {
  const p = { id: 'a', author: 1, time: 1 };
  const of = (text) => summarize([{ start: 0, end: 200, type: 'text', sugs: [], formats: [], runs: [{ from: 0, to: text.length, ins: p, del: null, text }] }]).get('a').ins;
  assert.equal(of('x'.repeat(80)), 'x'.repeat(80));
  assert.equal(of('x'.repeat(81)), `${'x'.repeat(79)}\u2026`);
  assert.equal(of(`${'x'.repeat(78)}\u{1f600}yz`), `${'x'.repeat(78)}\u2026`);
});
