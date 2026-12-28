import test from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows, noteOf, BULLET } from '../src/dom/model.js';
import {
  deleteBackward, deleteForward, deleteRange, insertTableAt, insertText, splitBlock,
} from '../src/dom/commands.js';
import { acceptAll, rejectAll, rejectedCopy, resolveSuggestions, suggestContext } from '../src/dom/suggest.js';
import { insertNote, keepingNotes, noteIndexFor } from '../src/dom/note-index.js';
import { pasteIR, rangeToClipIR, readCopy } from '../src/clipboard-paste.js';
import { headingsIn } from '../src/anchors.js';
import { addAnchor, scanAnchors } from '../src/dom/comments-core.js';
import { documentTitle } from '../src/export/html.js';
import { NOTE_KEY, REF, noteId, noteLabels, refsIn, splitNotes } from '../src/notes.js';

// A document and what a view does with it. `show` has a reference as [1], or
// (1) when it is struck, and a line of note 1 as "1> text"; "?>" is a note
// whose reference is gone and [1!] a reference whose note is.
function world(TpwEditor, text = 'One two\nThree four') {
  const editor = new TpwEditor();
  editor.load(text, 0);
  const index = new ModelIndex(editor);
  const w = { editor, index, time: 1000, author: 1, suggest: false, gone: 0, refused: [] };
  w.ctx = () => ({
    editor, index, author: w.author, now: () => w.time, suggest: w.suggest ? suggestContext(w.author, w.time) : null,
    refuse: (why) => (w.refused.push(why), null),
  });
  w.do = (fn, ...args) => {
    w.time += 5000;
    const ctx = w.ctx();
    w.sel = keepingNotes(ctx, () => fn(ctx, ...args), (n) => (w.gone += n));
    return w.sel;
  };
  w.rows = () => fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf);
  w.show = () => {
    const { labels, notes } = noteIndexFor(editor).readNow().shape;
    return w.rows().map((r) => {
      const id = noteOf(r);
      let out = '';
      const refs = id ? [] : refsIn(r.text, r.spans);
      for (let i = 0; i < r.text.length; i++) {
        const ref = refs.find((x) => x.at === i);
        const n = ref && labels.get(ref.id) + (notes.has(ref.id) ? '' : '!');
        out += ref ? (ref.struck ? `(${n})` : `[${n}]`) : r.text[i];
      }
      return id ? `${labels.get(id) ?? '?'}> ${out}` : out;
    }).join('\n');
  };
  w.at = (needle, end = true) => {
    for (const r of w.rows()) {
      const i = r.text.indexOf(needle);
      if (i >= 0) return r.start + i + (end ? needle.length : 0);
    }
    throw new Error(`no ${needle}`);
  };
  w.ref = (n) => noteIndexFor(editor).readNow().refs()[n].pos;
  // A note behind `needle` that says `says`.
  w.note = (needle, says = '', opts = {}) => {
    const at = w.at(needle);
    const { head } = w.do(insertNote, at, at, opts);
    if (says) w.do(insertText, head, head, says);
  };
  w.copy = (from, to) => readCopy(() => rangeToClipIR(index, from, to));
  w.undo = () => editor.undo();
  w.redo = () => editor.redo();
  return w;
}

const each = (name, fn) => {
  for (const { name: backend, TpwEditor } of backends) test(`${name} (${backend})`, () => fn(TpwEditor));
};

test('the numbers of notes', () => {
  assert.deepEqual([...noteLabels(['fa', 'eb', 'fc', 'fa', 'ed'].map((id) => ({ id }))).values()], ['1', 'i', '2', 'ii']);
  const many = [...noteLabels(Array.from({ length: 49 }, (_, i) => ({ id: `e${i}` }))).values()];
  assert.deepEqual([many[3], many[8], many[39], many[48]], ['iv', 'ix', 'xl', 'xlix']);
  assert.deepEqual([...noteLabels([{ id: 'fa' }, { id: 'fb', mark: '*' }, { id: 'fc' }]).values()], ['1', '*', '2']);
  for (const bad of [undefined, '', 'f', 'x123', 'f<b>', 'F1', `f${'1'.repeat(60)}`, 7]) assert.equal(noteId({ [NOTE_KEY]: bad }), null);
  assert.deepEqual(refsIn(`a${REF}b`, [[1, 0, 0, null], [1, 0, 0, { [NOTE_KEY]: 'nope' }], [1, 0, 0, null]]), []);
});

each('a note goes in behind the reference before it, and the numbers follow', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('four', 'about four');
  assert.equal(w.show(), 'One two\nThree four[1]\n1> about four');
  w.note('One', 'about one');
  assert.equal(w.show(), 'One[1] two\nThree four[2]\n1> about one\n2> about four');
  w.note('two', 'about two');
  w.note('Three', 'an endnote', { endnote: true });
  w.note('Three', 'about three');
  assert.equal(w.show(), 'One[1] two[2]\nThree[3][i] four[4]\n1> about one\n2> about two\n3> about three\n4> about four\ni> an endnote');
});

each('adding a note is one undo step and typing in it another', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'said');
  w.undo();
  assert.equal(w.show(), 'One[1] two\nThree four\n1> ');
  w.undo();
  assert.equal(w.show(), 'One two\nThree four');
  w.redo();
  w.redo();
  assert.equal(w.show(), 'One[1] two\nThree four\n1> said');
});

each('text beside a reference is not part of it', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One');
  const at = w.ref(0);
  w.do(insertText, at + 1, at + 1, 'b');
  w.do(insertText, at, at, 'a');
  assert.equal(w.show(), 'Onea[1]b two\nThree four\n1> ');
  assert.equal(w.editor.markAttrsAt(w.ref(0) + 2)[NOTE_KEY], undefined);
});

each('a note goes with its last reference, in the same undo step', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'first');
  w.note('four', 'second');
  w.do(deleteBackward, w.ref(0) + 1);
  assert.equal(w.show(), 'One two\nThree four[1]\n1> second');
  assert.equal(w.gone, 1);
  w.undo();
  assert.equal(w.show(), 'One[1] two\nThree four[2]\n1> first\n2> second');
  w.redo();
  assert.equal(w.show(), 'One two\nThree four[1]\n1> second');
});

each('letters typed over a selection with a reference are one step', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'first');
  w.editor.setUndoCoalesceMs(500);
  const { head } = w.do(insertText, w.at('One', false), w.at(' two'), 'a');
  w.time -= 5000;
  w.do(insertText, head, head, 'b');
  assert.equal(w.show(), 'ab\nThree four');
  w.undo();
  assert.equal(w.show(), 'One[1] two\nThree four\n1> first');
});

each('Backspace in an empty note takes the reference too', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'x');
  const start = w.at('x', false);
  assert.equal(w.do(deleteBackward, start).selectOnly, true);
  w.do(deleteBackward, start + 1);
  const { head } = w.do(deleteBackward, start);
  assert.equal(w.show(), 'One two\nThree four');
  assert.equal(head, w.at('One'));
  assert.equal(w.gone, 0);
});

each('a note never runs into the text or into another note', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'first');
  w.note('four', 'second');
  const all = w.show();
  w.do(deleteBackward, w.at('second', false));
  w.do(deleteForward, w.at('first'));
  w.do(deleteForward, w.rows()[1].start + w.rows()[1].len);
  assert.equal(w.show(), all);
  w.do(deleteRange, w.at('fir'), w.at('sec'));
  assert.equal(w.show(), 'One[1] two\nThree four[2]\n1> fir\n2> ond');
  w.do(deleteRange, w.at('Three'), w.at('on'));
  assert.equal(w.show(), 'One[1] two\nThree\n1> ');
  w.undo();
  w.do(insertText, w.at('Three '), w.at('fi'), 'Z');
  assert.equal(w.show(), 'One[1] two\nThree Z\n1> r');
});

each('a note of several paragraphs', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'firstsecond');
  const at = w.at('first');
  w.do(splitBlock, at, at);
  assert.equal(w.show(), 'One[1] two\nThree four\n1> first\n1> second');
  w.do(deleteBackward, w.at('second', false));
  assert.equal(w.show(), 'One[1] two\nThree four\n1> firstsecond');
  w.do(splitBlock, at, at);
  w.do(deleteRange, w.ref(0), w.ref(0) + 1);
  assert.equal(w.show(), 'One two\nThree four');
});

each('everything deleted', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'first');
  w.note('four', 'second');
  const rows = w.rows();
  const last = rows[rows.length - 1];
  w.do(deleteRange, rows[0].start, last.start + last.len);
  assert.equal(w.show(), '');
  w.undo();
  assert.equal(w.show(), 'One[1] two\nThree four[2]\n1> first\n2> second');
});

each('where a note cannot go', (TpwEditor) => {
  const w = world(TpwEditor, 'code\ntext');
  w.editor.setBlockKind(w.at('code'), w.at('code'), 8, 0, 0);
  assert.equal(w.do(insertNote, w.at('code'), w.at('code')), null);
  w.note('text', 'said');
  assert.equal(w.do(insertNote, w.at('said'), w.at('said')), null);
  assert.equal(w.do(insertTableAt, w.at('said'), 2, 2), null);
  assert.deepEqual(w.refused, ['note.notHere', 'note.inNote', 'note.noTable']);
  assert.equal(w.show(), 'code\ntext[1]\n1> said');
});

each('a copy brings its notes, with ids of their own', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'first');
  w.note('two', 'second');
  const ir = w.copy(w.at('One', false), w.ref(0) + 1);
  assert.equal(ir.length, 2);
  const end = w.at('four');
  const { head } = w.do(pasteIR, end, end, ir);
  assert.equal(w.show(), 'One[1] two[2]\nThree fourOne[3]\n1> first\n2> second\n3> first');
  assert.equal(head, w.ref(2) + 1);
  const start = w.rows()[0].start;
  w.do(pasteIR, start, start, ir);
  assert.equal(w.show(), 'One[1]One[2] two[3]\nThree fourOne[4]\n1> first\n2> first\n3> second\n4> first');
  w.undo();
  w.undo();
  assert.equal(w.show(), 'One[1] two[2]\nThree four\n1> first\n2> second');
});

each('all of it copied', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('four', 'second');
  w.note('One', 'first');
  const rows = w.rows();
  const last = rows[rows.length - 1];
  const ir = w.copy(rows[0].start, last.start + last.len);
  const to = world(TpwEditor, '');
  const at = to.rows()[0].start;
  to.do(pasteIR, at, at, ir);
  assert.equal(to.show(), 'One[1] two\nThree four[2]\n1> first\n2> second');
});

each('the text of a note copied without its reference is only text', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'first');
  const row = w.rows()[2];
  const ir = w.copy(row.start, row.start + row.len);
  assert.equal(ir.some((b) => b.attrs?.[NOTE_KEY]), false);
  const start = w.rows()[0].start;
  w.do(pasteIR, start, start, [...ir, { kind: 0, inlines: [] }]);
  assert.equal(w.show(), 'first\nOne[1] two\nThree four\n1> first');
});

each('pasted into a note', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'first');
  w.note('four', 'second');
  const ir = w.copy(w.at('One', false), w.ref(0) + 1);
  const at = w.at('second');
  w.do(pasteIR, at, at, [...ir, { kind: BULLET, inlines: [{ text: 'more', marks: 0 }] }]);
  assert.equal(w.show(), 'One[1] two\nThree four[2]\n1> first\n2> secondOne[first]\n2> more');
});

each('cut and pasted, and moved in one command', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'first');
  w.note('four', 'second');
  const [from, to] = [w.at('One', false), w.ref(0) + 1];
  const ir = w.copy(from, to);
  w.do(deleteRange, from, to);
  assert.equal(w.show(), ' two\nThree four[1]\n1> second');
  const end = w.ref(0) + 1;
  w.do(pasteIR, end, end, ir);
  assert.equal(w.show(), ' two\nThree four[1]One[2]\n1> second\n2> first');
  w.undo();
  w.undo();
  const ids = w.index.editor && noteIndexFor(w.editor).readNow().refs().map((r) => r.id);
  w.do((ctx) => {
    const taken = w.copy(from, to);
    deleteRange(ctx, from, to);
    const there = w.at('four');
    return pasteIR(ctx, there, there, taken);
  });
  assert.equal(w.show(), ' two\nThree fourOne[1][2]\n1> first\n2> second');
  assert.deepEqual(noteIndexFor(w.editor).readNow().refs().map((r) => r.id), ids);
});

each('a copy by an editor that does not know notes', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'first');
  const id = noteIndexFor(w.editor).readNow().refs()[0].id;
  const end = w.at('four');
  w.do(pasteIR, end, end, [{ kind: 0, inlines: [{ text: REF, marks: 0, attrs: { [NOTE_KEY]: id } }] }]);
  assert.equal(w.show(), 'One[1] two\nThree four[2]\n1> first\n2> first');
});

each('suggesting a note, and answering', (TpwEditor) => {
  for (const accept of [true, false]) {
    const w = world(TpwEditor);
    w.note('four', 'here before');
    const was = w.show();
    w.suggest = true;
    w.note('One', 'mine');
    assert.equal(w.show(), 'One[1] two\nThree four[2]\n1> mine\n2> here before');
    assert.equal(rejectedCopy(w.editor).blockCount(), 3);
    w.suggest = false;
    w.author = 2;
    w.do((ctx) => (accept ? acceptAll : rejectAll)(ctx));
    assert.equal(w.show(), accept ? 'One[1] two\nThree four[2]\n1> mine\n2> here before' : was);
    assert.equal(w.rows().some((r) => r.attrs.ins || r.spans.some((s) => s[3]?.ins)), false);
    w.undo();
    assert.equal(w.show(), 'One[1] two\nThree four[2]\n1> mine\n2> here before');
  }
});

each('suggesting to delete a reference', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'first');
  const was = w.show();
  w.suggest = true;
  w.do(deleteBackward, w.ref(0) + 1);
  assert.equal(w.show(), 'One(1) two\nThree four\n1> first');
  assert.deepEqual([...noteIndexFor(w.editor).readNow().shape.struck].length, 1);
  w.suggest = false;
  w.do(rejectAll);
  assert.equal(w.show(), was);
  w.undo();
  w.do(acceptAll);
  assert.equal(w.show(), 'One two\nThree four');
  assert.equal(w.gone, 1);
  w.undo();
  assert.equal(w.show(), 'One(1) two\nThree four\n1> first');
});

each('taking back a note one suggested', (TpwEditor) => {
  const w = world(TpwEditor);
  w.suggest = true;
  w.note('One');
  w.do(deleteBackward, w.sel.head);
  assert.equal(w.show(), 'One two\nThree four');
  assert.equal(w.rows().some((r) => r.attrs.ins || r.attrs.join), false);
});

each('what is typed at the end of the text is no part of a suggested note', (TpwEditor) => {
  const w = world(TpwEditor);
  w.suggest = true;
  w.note('One', 'said');
  const end = w.at('four');
  w.do(insertText, end, end, ' five');
  const [id] = noteIndexFor(w.editor).readNow().refs();
  w.suggest = false;
  w.do((ctx) => resolveSuggestions(ctx, [id.ins.split(':')[0]], false));
  assert.equal(w.show(), 'One two\nThree four five');
});

each('typed over text and notes while suggesting', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('four', 'second');
  w.suggest = true;
  w.do(insertText, w.at('Three '), w.at('sec'), 'Z');
  assert.equal(w.show(), 'One two\nThree four(1)Z\n1> second');
  w.suggest = false;
  w.do(acceptAll);
  assert.equal(w.show(), 'One two\nThree Z');
});

each('a paste of notes while suggesting', (TpwEditor) => {
  const w = world(TpwEditor);
  w.note('One', 'first');
  const was = w.show();
  const ir = w.copy(w.at('One', false), w.at(' two'));
  w.suggest = true;
  const end = w.at('four');
  w.do(pasteIR, end, end, [...ir.slice(0, 1), { kind: 0, inlines: [{ text: 'line', marks: 0 }] }, ...ir.slice(1)]);
  assert.equal(w.show(), 'One[1] two\nThree fourOne[2] two\nline\n1> first\n2> first');
  w.suggest = false;
  w.do(rejectAll);
  assert.equal(w.show(), was);
});

test('taken apart for a file', () => {
  const run = (text, id) => ({ text, marks: 0, ...(id && { attrs: { [NOTE_KEY]: id } }) });
  const { body, notes } = splitNotes([
    { kind: 0, inlines: [run('a'), run(REF, 'f2'), run(REF, 'e1'), run(REF, 'f3')] },
    { kind: 0, attrs: { [NOTE_KEY]: 'e1' }, inlines: [run('end')] },
    { kind: 0, attrs: { [NOTE_KEY]: 'f2', align: 'center' }, inlines: [run('foot'), run(REF, 'f2')] },
    { kind: 0, attrs: { [NOTE_KEY]: 'f9' }, inlines: [run('left over')] },
  ]);
  assert.equal(body.length, 2);
  assert.deepEqual(body[1], { kind: 0, inlines: [run('left over')] });
  assert.deepEqual(notes.map((n) => [n.id, n.label, n.blocks.length]), [['f2', '1', 1], ['f3', '2', 0], ['e1', 'i', 1]]);
  assert.deepEqual(notes[0].blocks[0].attrs, { align: 'center' });
  assert.equal(notes[0].blocks[0].inlines[1].attrs, undefined);
});

test('a heading, a title and a comment have the words and not the number', () => {
  const heading = (...runs) => ({ kind: 1, inlines: [...runs.map((text) => ({ text, marks: 0 })), { text: REF, marks: 0, attrs: { [NOTE_KEY]: 'f1' } }] });
  assert.deepEqual(headingsIn([heading('On bees')]).map((h) => h.text), ['On bees']);
  assert.equal(documentTitle([heading('On bees')]), 'On bees');
  const mine = heading('a real \u2020 dagger');
  assert.equal(documentTitle([mine]), 'a real \u2020 dagger');
  for (const { TpwEditor } of backends) {
    const w = world(TpwEditor);
    w.do(insertNote, 4, 4);
    const [row] = w.rows();
    addAnchor(w.ctx(), row.start, row.start + 8, 't1');
    assert.equal(scanAnchors(w.editor).get('t1').quote, 'One two');
  }
});
