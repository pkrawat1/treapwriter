// Suggested changes of format (format-changes.js): what is stored, what a
// card says, and what accepting and rejecting leave.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows, runsFromSpans } from '../src/dom/model.js';
import { insertText, deleteRange, deleteBackward, splitBlock, toggleMarkRange, activeMarksIn, setKind, overRanges, exitCode } from '../src/dom/commands.js';
import {
  setMarkAttrIn, clearInline, setAlignIn, toggleList, toggleChecked, changeIndent, setBlockAttrIn, insertLinkedText, formatState, linkAt, stepSizeIn,
} from '../src/dom/format-commands.js';
import {
  acceptSuggestion, rejectSuggestion, acceptAll, rejectAll, scanSuggestions, summarize, SuggestionIndex, rejectedCopy,
} from '../src/dom/suggest.js';
import { rangeToClipIR, pasteIR } from '../src/clipboard-paste.js';
import { irToClipboardHtml } from '../src/clipboard-html.js';
import { parseClipboardHtml } from '../src/clipboard-parse.js';
import { documentIR, importIR } from '../src/export/doc-io.js';
import { irToHtmlDocument } from '../src/export/html.js';
import { irToMarkdown } from '../src/export/markdown.js';
import { irToDocx } from '../src/export/docx.js';
import { docxToIR } from '../src/export/docx-import.js';
import { unzipStore } from '../src/export/zip.js';
import { parseHtml } from './html-parse.mjs';
import { changeImage } from '../src/dom/image-ui.js';
import { describeSuggestion } from '../src/dom/suggest-ui.js';
import { NEVER } from '../src/dom/sliced.js';

const say = (s) => [...summarize(scanSuggestions(s.editor), s.editor).values()].map(describeSuggestion);
const [BOLD, ITALIC, SUB, SUP] = [1, 2, 32, 64];
const [PARA, H1, QUOTE, CODE, BULLET, ORDERED, TASK] = [0, 1, 7, 8, 9, 10, 14];

// Word keeps times to the second, so what is to stay apart there is a second
// apart here.
function setup(TpwEditor, text) {
  const editor = new TpwEditor();
  editor.load(text, 0);
  const index = new ModelIndex(editor);
  let ids = 0;
  let time = 0;
  const sug = (who = 1) => {
    const t = (time += 1000);
    return { editor, index, author: who, now: () => t, suggest: { author: who, time: t, newId: () => `t${ids++}` } };
  };
  const edit = (who = 1) => {
    const t = (time += 1000);
    return { editor, index, author: who, now: () => t };
  };
  const rows = () => fetchRows(editor, 0, editor.blockCount());
  const leaves = () => rows().filter((r) => r.leaf);
  const at = (n, off = 0) => leaves()[n].start + off;
  const end = (n) => at(n, leaves()[n].len);
  const runs = (r) => runsFromSpans(r.text, r.spans).map((x) => [x.text, x.marks, x.attrs ?? {}]);
  const doc = () => rows().map((r) => [r.kind, r.depth, r.leaf ? r.text : '', r.attrs, r.leaf ? runs(r) : []]);
  // 'bold: null -> 1' and so on, by suggestion.
  const cards = () => [...summarize(scanSuggestions(editor), editor).values()]
    .map((s) => [s.id, s.author, ...s.formats.map((f) => `${f.key} ${f.was} > ${f.now}`)]);
  return { editor, index, sug, edit, rows, leaves, at, end, runs, doc, cards };
}

for (const { name, TpwEditor } of backends) {
  test(`${name}: bold in suggest mode is there at once, and says what suggested it`, () => {
    const s = setup(TpwEditor, 'one two three');
    const before = s.doc();
    toggleMarkRange(s.sug(), s.at(0, 4), s.at(0, 7), BOLD);
    assert.deepEqual(s.runs(s.leaves()[0]).map(([t, m]) => [t, m]), [['one ', 0], ['two', BOLD], [' three', 0]]);
    assert.deepEqual(s.cards(), [['t0', 1, 'bold null > 1']]);
    const bold = s.doc();
    assert.ok(rejectSuggestion(s.edit(), 't0'));
    assert.deepEqual(s.doc(), before);
    s.editor.undo();
    assert.deepEqual(s.doc(), bold);
    assert.ok(acceptSuggestion(s.edit(), 't0'));
    assert.deepEqual(s.runs(s.leaves()[0]), [['one ', 0, {}], ['two', BOLD, {}], [' three', 0, {}]]);
    s.editor.undo();
    s.editor.undo();
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: rejecting gives mixed text back exactly, over several blocks and a table`, () => {
    const s = setup(TpwEditor, 'aaa bbb ccc\nddd\n\neee fff');
    s.editor.insertTable(s.end(3), 1, 2, 0, 0);
    insertText(s.edit(), s.at(4), s.at(4), 'cell');
    s.editor.toggleMark(s.at(0, 4), s.at(0, 7), BOLD, true, 0, 0);
    s.editor.toggleMark(s.at(0, 2), s.at(0, 5), SUP, true, 0, 0);
    s.editor.setMarkAttr(s.at(0, 5), s.at(1, 2), 'color', 'red', 0, 0);
    s.editor.setMarkAttr(s.at(3, 1), s.at(3, 3), 'link', 'https://a.example/x:y:z', 0, 0);
    const before = s.doc();
    const last = s.leaves().length - 1;
    const range = () => [s.at(0, 1), s.end(last)];
    toggleMarkRange(s.sug(), ...range(), BOLD);
    setMarkAttrIn(s.sug(), ...range(), 'color', 'blue');
    setMarkAttrIn(s.sug(), ...range(), 'link', 'https://b.example/');
    toggleMarkRange(s.sug(), ...range(), SUB);
    assert.deepEqual(s.cards().map((c) => c.slice(0, 2)), [['t0', 1]], 'four changes to one range are one suggestion');
    assert.ok(rejectAll(s.edit()));
    assert.deepEqual(s.doc(), before);
    s.editor.undo();
    assert.ok(acceptAll(s.edit()));
    assert.deepEqual(s.cards(), []);
    const all = s.leaves().flatMap((r, i) => s.runs(r).slice(i ? 0 : 1));
    for (const run of all) assert.deepEqual(run.slice(1), [BOLD | SUB, { color: 'blue', link: 'https://b.example/' }]);
  });

  test(`${name}: a change back to what it was leaves no suggestion`, () => {
    const s = setup(TpwEditor, 'one two');
    s.editor.setMarkAttr(s.at(0), s.at(0, 3), 'color', 'red', 0, 0);
    const before = s.doc();
    toggleMarkRange(s.sug(), s.at(0), s.end(0), BOLD);
    toggleMarkRange(s.sug(), s.at(0), s.end(0), BOLD);
    assert.deepEqual(s.doc(), before);
    setMarkAttrIn(s.sug(), s.at(0), s.end(0), 'color', 'blue');
    setMarkAttrIn(s.sug(), s.at(0), s.at(0, 3), 'color', 'red');
    assert.deepEqual(s.cards(), [['t1', 1, 'color null > blue']]);
    setMarkAttrIn(s.sug(), s.at(0), s.end(0), 'color', null);
    assert.deepEqual(s.cards().map((c) => c.slice(2)), [['color red > null']]);
    toggleMarkRange(s.sug(), s.at(0), s.end(0), SUP);
    toggleMarkRange(s.sug(), s.at(0), s.end(0), SUB);
    toggleMarkRange(s.sug(), s.at(0), s.end(0), SUB);
    setMarkAttrIn(s.sug(), s.at(0), s.at(0, 3), 'color', 'red');
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: which changes share a suggestion`, () => {
    const s = setup(TpwEditor, 'one two three four');
    s.editor.toggleMark(s.at(0, 4), s.at(0, 7), BOLD, true, 0, 0);
    // "two" was bold before, and the range is one all the same.
    toggleMarkRange(s.sug(), s.at(0), s.at(0, 13), BOLD);
    toggleMarkRange(s.sug(), s.at(0), s.at(0, 13), ITALIC);
    assert.deepEqual(s.cards(), [['t0', 1, 'bold null > 1', 'italic null > 1']]);
    // Another range, inside it or beyond it, is another suggestion.
    setMarkAttrIn(s.sug(), s.at(0), s.at(0, 3), 'color', 'red');
    setMarkAttrIn(s.sug(), s.at(0), s.end(0), 'font', 'Georgia');
    // And so is another author's change to the same one.
    setMarkAttrIn(s.sug(2), s.at(0), s.at(0, 3), 'size', '20px');
    const sorted = s.cards().sort((a, b) => a[0].localeCompare(b[0]));
    assert.deepEqual(sorted.slice(1), [['t1', 1, 'color null > red'], ['t2', 1, 'font null > Georgia'], ['t3', 2, 'size null > 20px']]);
    rejectSuggestion(s.edit(), 't0');
    assert.deepEqual(s.runs(s.leaves()[0]).map(([t, m]) => [t, m]), [['one', 0], [' ', 0], ['two', BOLD], [' three four', 0]]);
    assert.equal(s.cards().length, 3);
  });

  test(`${name}: text the author suggested is formatted without another suggestion`, () => {
    const s = setup(TpwEditor, 'one two');
    insertText(s.sug(), s.at(0, 3), s.at(0, 3), ' new');
    toggleMarkRange(s.sug(), s.at(0, 4), s.at(0, 7), BOLD);
    assert.deepEqual(s.cards(), [['t0', 1]]);
    // For somebody else it is text like any other.
    toggleMarkRange(s.sug(2), s.at(0, 4), s.at(0, 7), ITALIC);
    assert.deepEqual(s.cards(), [['t0', 1], ['t1', 2, 'italic null > 1']]);
    // Over both, only the text that was there is a suggestion.
    setMarkAttrIn(s.sug(), s.at(0), s.end(0), 'color', 'red');
    assert.deepEqual(s.cards().find(([id]) => id === 't2'), ['t2', 1, 'color null > red']);
    assert.ok(!JSON.stringify(s.runs(s.leaves()[0]).filter(([t]) => ' new'.includes(t))).includes('was-color'));
    rejectAll(s.edit());
    assert.deepEqual(s.runs(s.leaves()[0]), [['one two', 0, {}]]);
  });

  test(`${name}: typing in reformatted text goes with it, and an armed format does not`, () => {
    const s = setup(TpwEditor, 'one two');
    toggleMarkRange(s.sug(), s.at(0), s.at(0, 3), BOLD);
    setMarkAttrIn(s.sug(), s.at(0), s.at(0, 3), 'color', 'red');
    insertText(s.edit(2), s.at(0, 3), s.at(0, 3), 'X');
    insertText(s.edit(2), s.at(0, 4), s.at(0, 4), 'Y', 0, { color: 'red' });
    rejectSuggestion(s.edit(), 't0');
    assert.deepEqual(s.runs(s.leaves()[0]), [['oneX', 0, {}], ['Y', 0, { color: 'red' }], [' two', 0, {}]]);
  });

  test(`${name}: a link typed inside a relinked one has no record of it`, () => {
    const s = setup(TpwEditor, 'one');
    setMarkAttrIn(s.sug(), s.at(0), s.end(0), 'link', 'https://a.example/');
    insertLinkedText(s.edit(2), s.at(0, 1), 'X', 'https://b.example/');
    rejectAll(s.edit());
    assert.deepEqual(s.runs(s.leaves()[0]), [['o', 0, {}], ['X', 0, { link: 'https://b.example/' }], ['ne', 0, {}]]);
  });

  test(`${name}: formatting in edit mode settles what was suggested about that format`, () => {
    const s = setup(TpwEditor, 'one two');
    toggleMarkRange(s.sug(), s.at(0), s.end(0), BOLD);
    toggleMarkRange(s.sug(), s.at(0), s.end(0), SUP);
    toggleMarkRange(s.edit(2), s.at(0), s.at(0, 3), BOLD);
    assert.deepEqual(s.cards(), [['t0', 1, 'superscript null > 1', 'bold null > 1']]);
    toggleMarkRange(s.edit(2), s.at(0), s.end(0), SUB);
    clearInline(s.edit(2), s.at(0, 3), s.end(0));
    assert.deepEqual(s.cards(), []);
    assert.deepEqual(s.runs(s.leaves()[0]), [['one', SUB, {}], [' two', 0, {}]]);
  });

  test(`${name}: clearing the format of mixed text is one suggestion`, () => {
    const s = setup(TpwEditor, 'one two three');
    s.editor.toggleMark(s.at(0), s.at(0, 3), BOLD, true, 0, 0);
    s.editor.setMarkAttr(s.at(0, 4), s.at(0, 7), 'color', 'red', 0, 0);
    const before = s.doc();
    clearInline(s.sug(), s.at(0), s.end(0));
    assert.deepEqual(s.cards(), [['t0', 1, 'bold 1 > null', 'color red > null']]);
    assert.deepEqual(s.runs(s.leaves()[0]).map(([t, m, a]) => [t, m, a.color]), [['one', 0, undefined], [' ', 0, undefined], ['two', 0, undefined], [' three', 0, undefined]]);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: the index follows a change of marks`, () => {
    const s = setup(TpwEditor, 'one\ntwo\nthree');
    const idx = new SuggestionIndex(s.editor, { pacer: NEVER });
    idx.update();
    toggleMarkRange(s.sug(), s.at(1), s.end(1), BOLD);
    idx.update();
    assert.deepEqual([...idx.suggestions.keys()], ['t0']);
    insertText(s.edit(), s.at(0), s.at(0), 'xx');
    idx.update();
    assert.deepEqual(idx.entries, scanSuggestions(s.editor));
    s.editor.toggleMark(s.at(1), s.end(1), BOLD, false, 0, 0);
    idx.update();
    assert.deepEqual(idx.entries, []);
  });

  test(`${name}: a paragraph made a centred heading is one suggestion, and goes back`, () => {
    const s = setup(TpwEditor, 'title\ntext');
    s.editor.setBlockAttr(s.at(0), s.at(0), 'align', 'right', 0, 0);
    const before = s.doc();
    setKind(s.sug(), s.at(0, 2), s.at(0, 2), H1);
    setAlignIn(s.sug(), s.at(0, 1), s.at(0, 1), 'center');
    assert.deepEqual(s.cards(), [['t0', 1, 'kind 0 > 1', 'align right > center']]);
    assert.deepEqual([s.leaves()[0].kind, s.leaves()[0].attrs.align], [H1, 'center']);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    s.editor.undo();
    acceptAll(s.edit());
    assert.deepEqual([s.leaves()[0].kind, s.leaves()[0].attrs], [H1, { align: 'center' }]);
    // Back to what it was, there is nothing left to answer.
    setKind(s.sug(), s.at(1), s.at(1), QUOTE);
    setKind(s.sug(), s.at(1), s.at(1), PARA);
    assert.deepEqual(s.cards(), []);
    assert.deepEqual(s.leaves()[1].attrs, {});
  });

  test(`${name}: a whole paragraph made bold and then a heading is one suggestion, a word in it another`, () => {
    const s = setup(TpwEditor, 'one two\nthree');
    toggleMarkRange(s.sug(), s.at(0), s.end(0), BOLD);
    setKind(s.sug(), s.at(0), s.end(0), H1);
    toggleMarkRange(s.sug(), s.at(0), s.end(0), ITALIC);
    assert.equal(s.cards().length, 1);
    toggleMarkRange(s.sug(), s.at(0), s.at(0, 3), SUB);
    assert.deepEqual(s.cards().at(-1), ['t1', 1, 'sub null > 1']);
    setAlignIn(s.sug(), s.at(1), s.at(1), 'center');
    toggleMarkRange(s.sug(), s.at(1), s.at(1, 2), BOLD);
    assert.deepEqual(s.cards().slice(-2).map((c) => c[0]), ['t2', 't3']);
  });

  test(`${name}: list changes over mixed blocks go back, numbering, ticks and indents with them`, () => {
    const s = setup(TpwEditor, 'a\nb\nc\nd\ne');
    const kinds = [PARA, ORDERED, TASK, ORDERED, ORDERED];
    kinds.forEach((k, i) => s.editor.setBlockKind(s.at(i), s.at(i), k, 0, 0));
    s.editor.setBlockAttr(s.at(1), s.at(1), 'start', '4', 0, 0);
    s.editor.setBlockAttr(s.at(2), s.at(2), 'checked', 'true', 0, 0);
    s.editor.setBlockAttr(s.at(3), s.at(3), 'indent', '2', 0, 0);
    const before = s.doc();
    toggleList(s.sug(), s.at(0), s.end(3), BULLET);
    assert.deepEqual(s.leaves().map((r) => r.kind), [BULLET, BULLET, BULLET, BULLET, ORDERED]);
    assert.equal(s.cards().length, 1);
    changeIndent(s.sug(), s.at(0), s.end(3), 1);
    assert.equal(s.cards().length, 1);
    const id = s.cards()[0][0];
    rejectSuggestion(s.edit(), id);
    assert.deepEqual(s.doc(), before);
    toggleChecked(s.sug(), s.at(2));
    assert.deepEqual(s.cards().map((c) => c.slice(2)), [['checked true > null']]);
    toggleChecked(s.sug(), s.at(2));
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: an item that leaves a numbered list gives the one below its number back`, () => {
    const s = setup(TpwEditor, 'a\nb\nc');
    s.editor.setBlockKind(s.at(0), s.at(2), ORDERED, 0, 0);
    s.editor.setBlockAttr(s.at(0), s.at(0), 'start', '3', 0, 0);
    const before = s.doc();
    toggleList(s.sug(), s.at(0), s.at(0), ORDERED);
    assert.equal(s.leaves()[1].attrs.start, '3');
    toggleList(s.sug(), s.at(1), s.at(1), ORDERED);
    assert.equal(s.cards().length, 2);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: Backspace and Enter that take a line out of a list are suggestions`, () => {
    const s = setup(TpwEditor, 'a\nb\n');
    s.editor.setBlockKind(s.at(0), s.at(2), BULLET, 0, 0);
    s.editor.setBlockAttr(s.at(1), s.at(1), 'indent', '1', 0, 0);
    const before = s.doc();
    deleteBackward(s.sug(), s.at(1));
    deleteBackward(s.sug(), s.at(1));
    assert.deepEqual([s.leaves()[1].kind, s.leaves()[1].attrs.indent], [PARA, undefined]);
    splitBlock(s.sug(), s.at(2), s.at(2));
    assert.equal(s.leaves()[2].kind, PARA);
    assert.deepEqual(s.cards().map((c) => c.slice(2)), [['kind 9 > 0', 'indent 1 > null'], ['kind 9 > 0']]);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    // A line this author has just suggested leaves the list with no more ado.
    splitBlock(s.sug(), s.end(0), s.end(0));
    splitBlock(s.sug(), s.at(1), s.at(1));
    assert.deepEqual([s.leaves()[1].kind, s.cards().length], [PARA, 1]);
  });

  test(`${name}: both halves of a paragraph split in two go back`, () => {
    const s = setup(TpwEditor, 'one two');
    setKind(s.sug(), s.at(0), s.at(0), QUOTE);
    setAlignIn(s.sug(), s.at(0), s.at(0), 'center');
    splitBlock(s.edit(2), s.at(0, 3), s.at(0, 3));
    assert.equal(s.leaves().length, 2);
    rejectAll(s.edit());
    assert.deepEqual(s.leaves().map((r) => [r.kind, r.attrs]), [[PARA, {}], [PARA, {}]]);
  });

  test(`${name}: spacing, direction and indent of several paragraphs`, () => {
    const s = setup(TpwEditor, 'a\nb\nc');
    s.editor.setBlockAttr(s.at(1), s.at(1), 'lineheight', '2', 0, 0);
    s.editor.setBlockAttr(s.at(2), s.at(2), 'dir', 'rtl', 0, 0);
    const before = s.doc();
    const all = () => [s.at(0), s.end(2)];
    for (const [key, value] of [['lineheight', '1.5'], ['spacebefore', '12'], ['spaceafter', '6'], ['dir', 'ltr']]) {
      setBlockAttrIn(s.sug(), ...all(), key, value);
    }
    changeIndent(s.sug(), ...all(), 1);
    assert.equal(s.cards().length, 1);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: a format no block can have is no suggestion`, () => {
    const s = setup(TpwEditor, 'a');
    setBlockAttrIn(s.sug(), s.at(0), s.at(0), 'align', 'sideways');
    setMarkAttrIn(s.sug(), s.at(0), s.end(0), 'size', 'huge');
    assert.deepEqual(s.doc(), [[0, 0, 'a', {}, [['a', 0, {}]]]]);
  });

  test(`${name}: selected cells reformatted are one suggestion`, () => {
    const s = setup(TpwEditor, 'x\n');
    s.editor.insertTable(s.end(1), 2, 2, 0, 0);
    const cells = () => s.leaves().filter((r) => r.depth > 0);
    for (let i = 0; i < 4; i++) insertText(s.edit(), cells()[i].start, cells()[i].start, `cell${i}`);
    const before = s.doc();
    const ranges = () => cells().slice(0, 3).map((r) => ({ from: r.start, to: r.start + r.len, whole: true }));
    overRanges(s.sug(), ranges(), (c, from, to) => setMarkAttrIn(c, from, to, 'color', 'red'));
    overRanges(s.sug(), ranges(), (c, from, to) => setAlignIn(c, from, to, 'center'));
    assert.deepEqual(s.cards(), [['t0', 1, 'align null > center', 'color null > red']]);
    overRanges(s.sug(), ranges().slice(0, 1), (c, from, to) => setMarkAttrIn(c, from, to, 'size', '20px'));
    assert.equal(s.cards().length, 2);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: a copy with every suggestion rejected has the formats from before`, () => {
    const s = setup(TpwEditor, 'one\ntwo');
    const before = s.doc();
    toggleMarkRange(s.sug(), s.at(0), s.end(1), BOLD);
    setKind(s.sug(), s.at(1), s.at(1), H1);
    const copy = rejectedCopy(s.editor);
    assert.deepEqual(fetchRows(copy, 0, copy.blockCount()).map((r) => [r.kind, r.depth, r.text, r.attrs, s.runs(r)]), before);
  });

  test(`${name}: what the cards say`, () => {
    const s = setup(TpwEditor, 'one\ntwo');
    const over = (fn, ...args) => fn(s.sug(), s.at(0), s.end(0), ...args);
    over(toggleMarkRange, BOLD);
    assert.deepEqual(say(s), ['Format: bold']);
    over(toggleMarkRange, ITALIC);
    over(setMarkAttrIn, 'color', '#cc0000');
    over(setMarkAttrIn, 'size', '14pt');
    over(setKind, H1);
    over(setAlignIn, 'center');
    assert.deepEqual(say(s), ['Format: heading 1, centered, bold, italic, text colour red, size 14 pt']);
    acceptAll(s.edit());
    over(clearInline);
    over(setMarkAttrIn, 'link', 'https://a.example/');
    over(toggleList, ORDERED);
    over(setAlignIn, 'left');
    over(changeIndent, 1);
    assert.deepEqual(say(s), [
      'Format: numbered list, more indent, align left, not bold, not italic, link to https://a.example/, automatic text colour, default size',
    ]);
    // What a block loses with its kind is not worth a word.
    acceptAll(s.edit());
    setBlockAttrIn(s.edit(), s.at(0), s.at(0), 'start', '7');
    over(toggleList, ORDERED);
    assert.deepEqual(say(s), ['Format: normal text']);
    acceptAll(s.edit());
    over(setMarkAttrIn, 'font', '"Courier New", Courier, monospace');
    assert.deepEqual(say(s), ['Format: font Courier New']);
  });

  test(`${name}: an image or a formula has no part in the format of the text around it`, () => {
    const s = setup(TpwEditor, 'one\n![cat](https://a.example/c.png)\n$$x^2$$\ntwo');
    const before = s.doc();
    const over = (a, b, bit) => toggleMarkRange(s.sug(), s.at(a), s.end(b), bit);
    for (const atom of [1, 2]) {
      over(atom, atom, BOLD);
      setMarkAttrIn(s.sug(), s.at(atom), s.end(atom), 'color', '#cc0000');
      assert.deepEqual(say(s), [], 'nothing to see, so nothing to answer');
    }
    over(0, 3, BOLD);
    assert.deepEqual(say(s), ['Format: bold']);
    assert.equal(activeMarksIn(s.index, s.at(0), s.end(3)), BOLD);
    setMarkAttrIn(s.sug(), s.at(0), s.end(3), 'color', '#cc0000');
    const all = { anchor: s.at(0), head: s.end(3) };
    assert.equal(formatState(s.index, s.editor, all).color, '#cc0000', 'the picker shows it');
    setMarkAttrIn(s.sug(), s.at(0), s.end(3), 'color', null);
    over(0, 3, BOLD);
    assert.deepEqual(s.doc(), before, 'the second press takes it off');
  });

  test(`${name}: larger text of several sizes is one suggestion`, () => {
    const s = setup(TpwEditor, 'one two\n![cat](https://a.example/c.png)\nthree');
    setMarkAttrIn(s.edit(), s.at(0), s.at(0, 3), 'size', '8pt');
    const before = s.doc();
    const larger = (size) => ({ '8pt': '9pt', '9pt': '10pt', '14pt': '18pt' })[size] ?? '14pt';
    const step = () => overRanges(s.sug(), [{ from: s.at(0), to: s.end(2) }], (c, a, b) => stepSizeIn(c, a, b, larger));
    step();
    step();
    assert.deepEqual(s.runs(s.leaves()[0]).map(([t, , a]) => [t, a.size]), [['one', '10pt'], [' two', '18pt']]);
    assert.equal(s.leaves()[1].spans.some((x) => x[3]?.size), false, 'a picture has no size of text');
    assert.equal(s.cards().length, 1);
    assert.ok(rejectSuggestion(s.edit(), s.cards()[0][0]));
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: a link suggested on a picture can be taken and turned down`, () => {
    const s = setup(TpwEditor, 'one\n![cat](https://a.example/c.png)\ntwo');
    const before = s.doc();
    const link = (href) => setMarkAttrIn(s.sug(), s.at(1), s.end(1), 'link', href);
    const shown = () => linkAt(s.index, s.at(1))?.href ?? null;
    link('https://x.example/');
    assert.deepEqual(say(s), ['Format: link to https://x.example/']);
    assert.equal(shown(), 'https://x.example/');
    assert.ok(rejectSuggestion(s.edit(), s.cards()[0][0]));
    assert.deepEqual(s.doc(), before);
    link('https://x.example/');
    assert.ok(acceptSuggestion(s.edit(), s.cards()[0][0]));
    assert.deepEqual([say(s), shown()], [[], 'https://x.example/']);
    link(null);
    assert.equal(shown(), null);
    assert.ok(rejectSuggestion(s.edit(), s.cards()[0][0]));
    assert.deepEqual([say(s), shown()], [[], 'https://x.example/']);
  });

  // A document with a suggestion of each kind, some of them over the same text.
  function reformatted() {
    const s = setup(TpwEditor, 'title\none two three\nitem\n\nlast');
    s.editor.setMarkAttr(s.at(1, 4), s.at(1, 7), 'link', 'https://a.example/?q="x"&y', 0, 0);
    s.editor.toggleMark(s.at(1, 4), s.at(1, 7), SUP, true, 0, 0);
    s.editor.setBlockAttr(s.at(2), s.at(2), 'spacebefore', '6', 0, 0);
    s.editor.setBlockKind(s.at(2), s.at(2), ORDERED, 0, 0);
    const before = s.doc();
    setKind(s.sug(), s.at(0), s.at(0), H1);
    setAlignIn(s.sug(), s.at(0), s.at(0), 'center');
    clearInline(s.sug(), s.at(1), s.end(1));
    setMarkAttrIn(s.sug(2), s.at(1), s.at(1, 7), 'link', 'https://b.example/');
    toggleMarkRange(s.sug(), s.at(1), s.at(1, 3), BOLD);
    toggleList(s.sug(2), s.at(2), s.end(2), TASK);
    setBlockAttrIn(s.sug(2), s.at(2), s.at(2), 'spacebefore', null);
    return { ...s, before };
  }

  test(`${name}: a copy leaves the record of a suggested format behind, and the format in`, () => {
    const s = reformatted();
    const html = irToClipboardHtml(rangeToClipIR(s.index, s.at(0), s.end(4)));
    assert.ok(!html.includes('was'), html);
    const to = setup(TpwEditor, '');
    pasteIR(to.edit(), 0, 0, parseClipboardHtml(html, parseHtml));
    assert.deepEqual([to.leaves()[0].kind, to.leaves()[0].attrs], [H1, { align: 'center' }]);
    assert.deepEqual(to.cards(), []);
  });

  test(`${name}: an HTML file keeps suggested formats, and Markdown has what stood before`, () => {
    const s = reformatted();
    const html = irToHtmlDocument(documentIR(s.index, { suggestions: 'keep' }));
    const to = setup(TpwEditor, '');
    pasteIR(to.edit(), to.at(0), to.at(0), parseClipboardHtml(html, parseHtml));
    assert.deepEqual(to.doc().slice(0, 5), s.doc());
    assert.deepEqual(to.cards(), s.cards());
    rejectAll(to.edit());
    assert.deepEqual(to.doc().slice(0, 5), s.before);
    assert.equal(irToMarkdown(documentIR(s.index, { suggestions: 'reject' })).trim(), 'title\n\none [<sup>two</sup>](https://a.example/?q="x"&y) three\n\n1. item\n\nlast');
  });

  test(`${name}: a line pasted beside a suggested one goes back with it`, () => {
    const s = setup(TpwEditor, 'one two');
    setAlignIn(s.sug(), s.at(0), s.at(0), 'center');
    pasteIR(s.edit(2), s.at(0, 3), s.at(0, 3), [{ kind: undefined, inlines: [{ text: 'a', marks: 0 }] }, { kind: undefined, inlines: [{ text: 'b', marks: 0 }] }]);
    assert.deepEqual(s.leaves().map((r) => [r.text, r.attrs.align]), [['onea', 'center'], ['b two', 'center']]);
    rejectAll(s.edit());
    assert.deepEqual(s.leaves().map((r) => r.attrs), [{}, {}]);
  });

  // What a Word file of `s` comes back as, and its document.xml.
  async function throughWord(s) {
    const file = irToDocx(documentIR(s.index, { suggestions: 'keep' }));
    const { ir, skipped } = await docxToIR(file);
    assert.equal(skipped.size, 0);
    const to = setup(TpwEditor, '');
    pasteIR(to.edit(), to.at(0), to.at(0), ir);
    return { to, xml: new TextDecoder().decode(unzipStore(file).get('word/document.xml')) };
  }
  const shown = (s) => s.doc().map(([kind, , text, attrs, runs]) => [kind, text, attrs, runs]);

  test(`${name}: Word tracks a suggested format with the properties before, and reading it back can reject it`, async () => {
    const s = reformatted();
    const { to, xml } = await throughWord(s);
    assert.match(xml, /<w:pPrChange [^>]*w:author="Author 1"[^>]*><w:pPr><\/w:pPr><\/w:pPrChange>/);
    assert.match(xml, /<w:b\/><w:bCs\/><w:rPrChange [^>]*w:author="Author 1"[^>]*><w:rPr><\/w:rPr><\/w:rPrChange><\/w:rPr>/);
    assert.deepEqual(to.cards().map((c) => c[1]).slice(0, 1), s.cards().map((c) => c[1]).slice(0, 1));
    rejectAll(to.edit());
    assert.deepEqual(shown(to), s.before.map(([kind, , text, attrs, runs]) => [kind, text, attrs, runs]));
  });

  test(`${name}: accepting what a Word file suggests gives the new formats`, async () => {
    const s = reformatted();
    const { to } = await throughWord(s);
    acceptAll(to.edit());
    acceptAll(s.edit());
    assert.deepEqual(shown(to), shown(s));
  });

  test(`${name}: Word keeps the numbers and boxes of lists that a suggestion changed`, async () => {
    for (const change of [
      (s) => toggleList(s.sug(), s.at(1), s.end(1), ORDERED),
      (s) => toggleList(s.sug(), s.at(0), s.end(2), TASK),
      (s) => toggleList(s.sug(), s.at(1), s.end(4), BULLET),
      (s) => setBlockAttrIn(s.sug(), s.at(4), s.at(4), 'checked', 'true'),
      (s) => toggleList(s.sug(), s.at(3), s.end(4), TASK),
      (s) => toggleList(s.sug(), s.at(3), s.end(4), ORDERED),
    ]) {
      const s = setup(TpwEditor, 'a\nb\nc\nd\ne');
      for (const i of [0, 1, 2]) s.editor.setBlockKind(s.at(i), s.at(i), ORDERED, 0, 0);
      for (const i of [3, 4]) s.editor.setBlockKind(s.at(i), s.at(i), TASK, 0, 0);
      s.editor.setBlockAttr(s.at(3), s.at(3), 'checked', 'true', 0, 0);
      const before = shown(s);
      change(s);
      assert.equal(s.cards().length, 1);
      const { to } = await throughWord(s);
      assert.deepEqual(to.cards().map((c) => c.slice(1)), s.cards().map((c) => c.slice(1)));
      rejectAll(to.edit());
      assert.deepEqual(shown(to), before, change.toString());
    }
    // In Word too the item goes back into the list it left, not into one of
    // its own.
    const s = setup(TpwEditor, 'a\nb\nc');
    for (const i of [0, 1, 2]) s.editor.setBlockKind(s.at(i), s.at(i), ORDERED, 0, 0);
    toggleList(s.sug(), s.at(1), s.end(1), ORDERED);
    const { xml } = await throughWord(s);
    const [a, bWas, c, cWas] = [...xml.matchAll(/<w:numId w:val="(\d+)"/g)].map((m) => m[1]);
    assert.deepEqual([bWas, cWas], [a, a]);
    assert.notEqual(c, a);
  });

  test(`${name}: opening a file leaves nothing of what was suggested about the first line`, () => {
    const s = setup(TpwEditor, 'title');
    setKind(s.sug(), s.at(0), s.at(0), H1);
    setAlignIn(s.sug(), s.at(0), s.at(0), 'center');
    const view = { editor: s.editor, index: s.index, command: (run) => run(s.sug(), s.at(0), s.at(0)) };
    importIR(view, [{ kind: PARA, inlines: [{ text: 'new', marks: 0 }] }], { replace: true });
    assert.deepEqual(shown(s), [[PARA, 'new', {}, [['new', 0, {}]]]]);
  });

  const CAT = '![a cat](https://a.example/c.png)';

  test(`${name}: an Enter in front of an image, taken back, leaves the card for its size`, () => {
    const s = setup(TpwEditor, 'one\n![a cat](https://a.example/c.png)\nthree');
    const image = () => s.leaves().find((r) => r.atom);
    splitBlock(s.sug(1), image().start, image().start);
    changeImage(s.sug(2), image(), { width: 300 });
    deleteBackward(s.sug(1), image().start);
    assert.deepEqual(say(s), ['Format: image 300 px wide']);
    rejectAll(s.edit());
    assert.deepEqual(s.leaves().map((r) => r.text), ['one', '![a cat](https://a.example/c.png)', 'three']);
  });

  test(`${name}: the size and the alt text of an image are one suggestion, which goes either way`, () => {
    const s = setup(TpwEditor, `one\n${CAT}\ntwo`);
    const before = s.doc();
    const image = () => s.leaves()[1];
    changeImage(s.sug(), image(), { width: 300 });
    changeImage(s.sug(), image(), { alt: 'my: cat' });
    assert.equal(image().text, '![my: cat](https://a.example/c.png =300)');
    assert.deepEqual(s.cards(), [['t0', 1, 'image :a cat > 300:my: cat']]);
    assert.deepEqual(say(s), ['Format: image 300 px wide, alternative text \u201cmy: cat\u201d']);
    const changed = s.doc();
    assert.ok(rejectSuggestion(s.edit(), 't0'));
    assert.deepEqual(s.doc(), before);
    s.editor.undo();
    assert.deepEqual(s.doc(), changed);
    assert.ok(acceptSuggestion(s.edit(), 't0'));
    assert.deepEqual([image().text, image().attrs], ['![my: cat](https://a.example/c.png =300)', {}]);
    changeImage(s.sug(), image(), { width: undefined });
    assert.deepEqual(s.cards().map((c) => c[2]), ['image 300:my: cat > :my: cat']);
    changeImage(s.sug(), image(), { width: 300 });
    assert.deepEqual(s.cards(), [], 'back at the size it had');
    changeImage(s.sug(), image(), { width: 200 });
    changeImage(s.edit(2), image(), { width: 100 });
    assert.deepEqual(s.cards(), [], 'someone who edits settles it');
  });

  test(`${name}: rejecting everything gets images and the text around them right`, () => {
    const s = setup(TpwEditor, `one\n${CAT}\ntwo\n${CAT}\nthree four`);
    const before = s.doc();
    changeImage(s.sug(), s.leaves()[1], { width: 1234 });
    setAlignIn(s.sug(), s.at(1), s.at(1), 'center');
    changeImage(s.sug(2), s.leaves()[3], { alt: '' });
    splitBlock(s.sug(2), s.at(4, 5));
    deleteBackward(s.sug(2), s.at(4), null);
    toggleMarkRange(s.sug(), s.at(0), s.end(2), BOLD);
    const changed = s.doc();
    assert.ok(rejectAll(s.edit(3)));
    assert.deepEqual(s.doc(), before);
    s.editor.undo();
    assert.deepEqual(s.doc(), changed);
    assert.ok(acceptAll(s.edit(3)));
    assert.deepEqual(s.cards(), []);
    assert.ok(s.leaves()[1].text.endsWith('c.png =1234)'));
  });

  test(`${name}: an image someone suggested is resized without a second suggestion, and HTML keeps a changed one`, () => {
    const s = setup(TpwEditor, `one\n${CAT}`);
    pasteIR(s.sug(), s.end(0), s.end(0), [{ kind: PARA, inlines: [], image: { src: 'https://a.example/d.png', alt: 'dog' } }]);
    const at = s.leaves().findIndex((r) => r.text.includes('dog'));
    changeImage(s.sug(), s.leaves()[at], { width: 90 });
    assert.equal(s.leaves()[at].attrs['was-image'], undefined);
    rejectAll(s.edit());
    changeImage(s.sug(), s.leaves()[1], { width: 90 });
    const to = setup(TpwEditor, '');
    pasteIR(to.edit(), to.at(0), to.at(0), parseClipboardHtml(irToHtmlDocument(documentIR(s.index, { suggestions: 'keep' })), parseHtml));
    assert.deepEqual(to.cards(), s.cards());
    rejectAll(to.edit());
    assert.equal(to.leaves()[1].text, CAT);
    assert.ok(irToMarkdown(documentIR(s.index, { suggestions: 'reject' })).includes(CAT));
  });

  test(`${name}: Enter and typing in front of an image take along what is suggested about it`, () => {
    for (const act of [(s) => splitBlock(s.sug(), s.at(1), s.at(1)), (s) => insertText(s.sug(), s.at(1), s.at(1), 'new')]) {
      const s = setup(TpwEditor, `one\n${CAT}\ntwo`);
      const before = s.doc();
      setAlignIn(s.sug(), s.at(1), s.at(1), 'right');
      changeImage(s.sug(), s.leaves()[1], { width: 90 });
      act(s);
      assert.equal(s.leaves().length, 4);
      rejectAll(s.edit());
      assert.deepEqual(s.doc(), before);
    }
  });

  test(`${name}: leaving a code block is suggested, by Enter on a blank line and by Mod-Enter`, () => {
    const s = setup(TpwEditor, 'code\n\n\nafter');
    s.editor.setBlockKind(s.at(0), s.at(2), CODE, 0, 0);
    s.editor.setBlockAttr(s.at(0), s.at(2), 'lang', 'js', 0, 0);
    const before = s.doc();
    splitBlock(s.sug(), s.at(2), s.at(2));
    assert.deepEqual(s.leaves().map((r) => r.kind), [CODE, CODE, PARA, PARA]);
    assert.deepEqual(say(s), ['Format: normal text']);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    exitCode(s.sug(), s.at(0, 2));
    assert.deepEqual(s.leaves().map((r) => r.kind), [CODE, CODE, CODE, PARA, PARA]);
    assert.equal(say(s).length, 1);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: a code block left by Enter in suggest mode has no blank line at its end once that is accepted`, () => {
    const enter = (s, who, times) => {
      let pos = s.end(0);
      for (let i = 0; i < times; i++) pos = splitBlock(s.sug(who), pos, pos).head;
      return pos;
    };
    const left = (s) => s.leaves().map((r) => [r.kind, r.text]);
    for (const after of [[], [[PARA, 'after']]]) {
      const s = setup(TpwEditor, ['code', ...after.map(([, text]) => text)].join('\n'));
      s.editor.setBlockKind(s.at(0), s.at(0), CODE, 0, 0);
      const before = s.doc();
      const pos = enter(s, 1, 3);
      insertText(s.sug(), pos, pos, 'x');
      assert.equal(s.cards().length, 1);
      rejectAll(s.edit());
      assert.deepEqual(s.doc(), before);
      enter(s, 1, 3);
      acceptAll(s.edit());
      assert.deepEqual(left(s), [[CODE, 'code'], [PARA, ''], ...after]);
    }
    // A blank line somebody else suggested is theirs.
    const s = setup(TpwEditor, 'code');
    s.editor.setBlockKind(s.at(0), s.at(0), CODE, 0, 0);
    splitBlock(s.sug(2), s.end(0), s.end(0));
    let pos = s.end(1);
    for (let i = 0; i < 2; i++) pos = splitBlock(s.sug(1), pos, pos).head;
    acceptAll(s.edit());
    assert.deepEqual(left(s), [[CODE, 'code'], [CODE, ''], [PARA, '']]);
  });

  // Any mix of suggestions by one person, formats over text that comes and
  // goes: rejected, all of it is as if it had never been.
  test(`${name}: rejecting whatever was suggested gives the document from before, and accepting leaves no trace`, () => {
    for (let seed = 1; seed <= 60; seed++) {
      let state = seed * 7919;
      const rnd = (n) => {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        return (state >> 8) % n;
      };
      const s = setup(TpwEditor, `hello wide world\nsecond line\nthird\n${CAT}\nlast one`);
      s.editor.toggleMark(s.at(0, 3), s.at(1, 4), BOLD, true, 0, 0);
      s.editor.setMarkAttr(s.at(0, 6), s.end(1), 'color', 'red', 0, 0);
      s.editor.setBlockKind(s.at(1), s.end(2), ORDERED, 0, 0);
      const before = s.doc();
      const log = [];
      for (let step = 0; step < 10; step++) {
        const spot = () => {
          const row = s.leaves()[rnd(s.leaves().length)];
          return row.start + (row.atom ? 0 : rnd(row.len + 1));
        };
        const [from, to] = [spot(), spot()].sort((x, y) => x - y);
        const act = rnd(12);
        const c = s.sug(1 + rnd(2));
        const image = s.leaves().find((r) => r.atom);
        log.push(`${act}:${from}-${to}`);
        if (act === 0) toggleMarkRange(c, from, to, [BOLD, ITALIC, SUB, SUP][rnd(4)]);
        else if (act === 1) setMarkAttrIn(c, from, to, 'color', ['red', 'blue', null][rnd(3)]);
        else if (act === 2) clearInline(c, from, to);
        else if (act === 3) setKind(c, from, to, rnd(3));
        else if (act === 4) setAlignIn(c, from, to, ['left', 'center', 'right'][rnd(3)]);
        else if (act === 5) toggleList(c, from, to, [BULLET, ORDERED, TASK][rnd(3)]);
        else if (act === 6) changeIndent(c, from, to, rnd(2) ? 1 : -1);
        else if (act === 7) changeImage(c, image, { width: [80, 120, undefined][rnd(3)] });
        else if (act === 8) insertText(c, from, rnd(3) ? from : to, 'xyz'.slice(rnd(3)));
        else if (act === 9) deleteRange(c, from, to);
        else if (act === 10) splitBlock(c, from, from);
        else deleteBackward(c, from, null);
      }
      const changed = s.doc();
      rejectAll(s.edit());
      const seen = (doc) => doc.map(([kind, depth, text, { 'was-image': record, ...attrs }, runs]) => [kind, depth, text, attrs, runs]);
      assert.deepEqual(seen(s.doc()), before, `seed ${seed}: ${log.join(' ')}`);
      assert.deepEqual(say(s), []);
      if (JSON.stringify(changed) === JSON.stringify(before)) continue;
      s.editor.undo();
      acceptAll(s.edit());
      assert.deepEqual(say(s), []);
    }
  });
}
