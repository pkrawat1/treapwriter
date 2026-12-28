// One script run on the mock and on the core: where the two differ, a test on
// the mock alone says nothing about the editor people get. mock-editor.js
// lists the differences that are left.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';

const TABLE = 11;
const leaves = (e) => e.blocks(0, e.blockCount()).filter((b, i, all) => !(all[i + 1]?.depth > b.depth));
// `off` units into the `n`th block of text, where each backend has it.
const at = (e, n, off = 0) => leaves(e)[n].pos + off;
const isContainer = (b) => b.kind >= TABLE && b.kind < 14;
// What a view draws. The core counts block tokens in the spans of a table.
const drawn = (e) => e.blocks(0, e.blockCount()).map((b) => [b.kind, b.depth, b.text, b.attrs, isContainer(b) ? [] : b.spans]);

// Three lines, or with a table of one row and two cells after the first.
function open(TpwEditor, table) {
  const e = new TpwEditor();
  if (!table) {
    e.load('one\ntwo\nthree', 1);
    return e;
  }
  // The core puts the table after the line, the mock makes a line its first cell.
  const flat = e.blockModel === 'newline';
  e.load(flat ? 'one\n\ntwo' : 'one\ntwo', 1);
  e.insertTable(flat ? at(e, 1) : at(e, 0, 3), 1, 2, 1, 1);
  e.applyEdit(at(e, 1), at(e, 1), 'left', 1, 2);
  e.applyEdit(at(e, 2), at(e, 2), 'right', 1, 3);
  e.clearHistory();
  return e;
}

const SCRIPTS = {
  'an edit that changes nothing is no undo step': [(e) => {
    e.applyEdit(at(e, 0, 1), at(e, 0, 1), '', 1, 10);
    return e.canUndo();
  }, false],
  'a range given backwards is empty': [(e) => {
    e.applyEdit(at(e, 0, 3), at(e, 0, 1), 'X', 1, 10);
    e.toggleMark(at(e, 1, 3), at(e, 1), 1, true, 1, 11);
    return [leaves(e).map((b) => b.text), e.text(at(e, 0, 3), at(e, 0, 1)), e.marksAt(at(e, 1, 2))];
  }, [['oneX', 'two', 'three'], '', 0]],
  'a position below zero is past the end': [(e) => {
    e.applyEdit(-1, -1, '!', 1, 10);
    return leaves(e)[0].text;
  }, 'one'],
  'an edit inside an emoji goes in front of it': [(e) => {
    e.applyEdit(at(e, 0), at(e, 0), '\u{1F600}', 1, 10);
    e.applyEdit(at(e, 0, 1), at(e, 0, 1), 'a', 1, 11);
    return leaves(e)[0].text;
  }, 'a\u{1F600}one'],
  'an empty line after bold text is plain until the view arms it': [(e) => {
    e.toggleMark(at(e, 0), at(e, 0, 3), 1, true, 1, 10);
    e.applyEdit(at(e, 0, 3), at(e, 0, 3), '\n', 1, 11, -1);
    const marks = e.marksAt(at(e, 1));
    e.applyEdit(at(e, 1), at(e, 1), 'new', 1, 12, -1);
    return [marks, leaves(e)[1].spans];
  }, [0, [[3, 1, 0]]]],
  'text put in at the start of a line looks like that line': [(e) => {
    e.toggleMark(at(e, 1), at(e, 1, 3), 2, true, 1, 10);
    const marks = e.marksAt(at(e, 1));
    e.applyEdit(at(e, 1), at(e, 1), 'x', 1, 11, -1);
    return [marks, leaves(e)[1].spans];
  }, [2, [[4, 1, 2]]]],
  'spans are as long as the text, and an empty line has none': [(e) => {
    e.applyEdit(at(e, 0, 3), at(e, 0, 3), '\n', 1, 10);
    return leaves(e).map((b) => b.spans.map(([len]) => len));
  }, [[3], [], [3], [5]]],
};

const IN_A_TABLE = {
  'a table and its row hold the text of their cells': [(e) => e.blocks(1, 3).map((b) => b.text), ['leftright', 'leftright']],
  'a line in a cell can be a heading, also after a row above it': [(e) => {
    e.setBlockKind(at(e, 1), at(e, 1), 2, 1, 10);
    e.tableInsertRow(at(e, 1), 0, false, 1, 11);
    const kinds = leaves(e).map((b) => b.kind);
    e.undo();
    e.undo();
    return [kinds, leaves(e).map((b) => b.kind)];
  }, [[0, 0, 0, 2, 0, 0], [0, 0, 0, 0]]],
  'a paragraph in a cell made one again is no undo step': [(e) => {
    e.setBlockKind(at(e, 1), at(e, 1), 0, 1, 10);
    return e.canUndo();
  }, false],
  'the caret is at the start of its cell after a column went': [(e) => e.tableDeleteColumn(at(e, 2, 3), 0, 1, 10) - at(e, 1), 0],
};

for (const { name, TpwEditor } of backends) {
  describe(`${name} does what the core does`, () => {
    for (const [scripts, table] of [[SCRIPTS, false], [IN_A_TABLE, true]]) {
      for (const [what, [run, expected]] of Object.entries(scripts)) {
        test(what, () => assert.deepEqual(run(open(TpwEditor, table)), expected));
      }
    }
  });
}

function random(seed) {
  return (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
}

// Untracked edits are left out: undoing a mark over one is a listed difference.
test('random edits, marks, kinds and undo draw the same on both', { skip: backends.length < 2 }, () => {
  const TEXTS = ['a', 'word ', '\n', 'x\ny', '\u{1F600}', '\u2028', '', 'A\nB\nC'];
  const MARK_ATTRS = [['link', 'https://a.test/'], ['link', null], ['color', '#ff0000'], ['size', '14'], ['bogus', 'x']];
  const BLOCK_ATTRS = [['align', 'center'], ['align', null], ['indent', '2'], ['indent', '99'], ['checked', 'true']];
  for (let seed = 1; seed <= 150; seed++) {
    const rnd = random(seed);
    const both = backends.map(({ TpwEditor }) => open(TpwEditor));
    const log = [];
    for (let step = 1; step <= 25; step++) {
      const lines = leaves(both[1]);
      const spot = () => {
        const n = rnd(lines.length);
        return [n, rnd(lines[n].text.length + 1)];
      };
      const [a, b, op, x, y] = [spot(), rnd(2) ? spot() : null, rnd(8), rnd(120), 1 + rnd(2)];
      log.push([a, b, op, x, y]);
      const seen = both.map((e) => {
        const [from, to] = [at(e, ...a), at(e, ...(b ?? a))];
        if (op < 3) e.applyEdit(from, to, TEXTS[x % TEXTS.length], y, step * 300, -1);
        else if (op === 3) e.toggleMark(from, to, 1 << x % 7, x % 3 > 0, y, step * 300);
        else if (op === 4) e.setMarkAttr(from, to, ...MARK_ATTRS[x % MARK_ATTRS.length], y, step * 300);
        else if (op === 5) e.setBlockKind(from, to, x % 11, y, step * 300);
        else if (op === 6) e.setBlockAttr(from, to, ...BLOCK_ATTRS[x % BLOCK_ATTRS.length], y, step * 300);
        else if (x % 3) e.undo();
        else e.redo();
        const caret = at(e, 0, Math.min(a[1], leaves(e)[0].text.length));
        return [drawn(e), e.canUndo(), e.canRedo(), e.marksAt(caret), e.markAttrsAt(caret)];
      });
      assert.deepEqual(seen[0], seen[1], `seed ${seed}: ${JSON.stringify(log)}`);
    }
  }
});
