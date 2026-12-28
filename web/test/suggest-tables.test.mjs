// Suggested changes to the shape of a table (suggest-tables.js): what is
// stored, what a card says, and what accepting and rejecting leave.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows, runsFromSpans, TABLE, ROW, CELL } from '../src/dom/model.js';
import { insertText, insertTableAt, deleteRange } from '../src/dom/commands.js';
import { changeTable, mergeRect, setColumnWidths, splitCell, toggleHeaderRow } from '../src/dom/table-commands.js';
import {
  acceptSuggestion, rejectSuggestion, acceptAll, rejectAll, scanSuggestions, summarize, SuggestionIndex, parseSuggestion, struckRanges, rejectedCopy,
} from '../src/dom/suggest.js';
import { rangeToClipIR, readCopy } from '../src/clipboard-paste.js';
import { irToClipboardHtml } from '../src/clipboard-html.js';
import { describeSuggestion } from '../src/dom/suggest-ui.js';
import { NEVER } from '../src/dom/sliced.js';

const LETTERS = 'abcdefgh';

// 'above', a table of `rows` by `cols` that says a1 a2 / b1 b2 ..., 'below'.
export function setup(TpwEditor, rows = 3, cols = 2) {
  const editor = new TpwEditor();
  editor.load('above\nbelow', 0);
  const index = new ModelIndex(editor);
  let ids = 0;
  let time = 1000;
  const edit = (who = 1) => {
    const t = time++;
    return { editor, index, author: who, now: () => t };
  };
  const sug = (who = 1) => {
    const ctx = edit(who);
    return { ...ctx, suggest: { author: who, time: ctx.now(), newId: () => `t${ids++}` } };
  };
  insertTableAt(edit(), index.firstLeaf().start, rows, cols);
  const grid = () => {
    const open = fetchRows(editor, 0, editor.blockCount()).find((r) => r.kind === TABLE);
    return open && editor.tableAt(index.nextLeaf(open).start);
  };
  const pos = (r, c) => grid().cells.find((x) => r >= x.row && r < x.row + x.rowspan && c >= x.col && c < x.col + x.colspan).pos;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) insertText(edit(), pos(r, c), pos(r, c), `${LETTERS[r]}${c + 1}`);
  editor.clearHistory?.();
  const run = (ctx, op, from, to = from, cross = 0) => changeTable(ctx, op, grid().cells[0].pos, from, to, cross);
  const all = () => fetchRows(editor, 0, editor.blockCount());
  // Everything a user could see: every entry with its attributes and runs.
  const doc = () => all().map((r) => [
    r.kind, r.depth, r.leaf ? r.text : '', r.attrs, r.leaf ? runsFromSpans(r.text, r.spans).map((x) => [x.text, x.marks, x.attrs ?? {}]) : [],
  ]);
  // The rows of the table as text, '+t0|a1|a2' for a row suggestion t0 added
  // and '-t0|...' for one it would take out, and likewise for a cell.
  const mark = (attrs) => ['ins', 'del'].map((op) => (attrs[op] ? `${op === 'ins' ? '+' : '-'}${parseSuggestion(attrs[op]).id}` : '')).join('');
  const show = () => {
    const out = [];
    for (const r of all()) {
      if (r.kind === TABLE) out.push(mark(r.attrs));
      else if (r.kind === ROW) out.push(mark(r.attrs));
      else if (r.kind === CELL) out[out.length - 1] += `|${mark(r.attrs)}`;
      else if (r.depth > 0) out[out.length - 1] += r.text;
    }
    return out.slice(1);
  };
  const say = () => [...summarize(scanSuggestions(editor), editor).values()].map(describeSuggestion);
  const texts = () => all().filter((r) => r.leaf).map((r) => r.text);
  return { editor, index, edit, sug, grid, pos, run, doc, show, say, texts, all };
}

for (const { name, TpwEditor } of backends) {
  const merges = TpwEditor === backends.at(-1).TpwEditor && name !== 'mock';

  test(`${name}: a row inserted in suggest mode is there, marked, and goes when it is rejected`, () => {
    const s = setup(TpwEditor);
    const before = s.doc();
    const { caret } = s.run(s.sug(), 'insertRow', 1, 1, 1);
    assert.deepEqual(s.show(), ['|a1|a2', '+t0||', '|b1|b2', '|c1|c2']);
    assert.equal(caret, s.pos(1, 1), 'the caret is in the new row, in its column');
    assert.deepEqual(s.say(), ['Add row']);
    const suggested = s.doc();
    acceptAll(s.edit());
    assert.deepEqual(s.show(), ['|a1|a2', '||', '|b1|b2', '|c1|c2']);
    assert.equal(scanSuggestions(s.editor).length, 0);
    s.editor.undo();
    assert.deepEqual(s.doc(), suggested, 'one undo step');
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    s.editor.undo();
    assert.deepEqual(s.doc(), suggested);
    s.editor.undo();
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: a row deleted in suggest mode stays, struck, until that is accepted`, () => {
    const s = setup(TpwEditor);
    const before = s.doc();
    const at = s.pos(0, 0);
    assert.deepEqual(s.run(s.sug(), 'deleteRow', 1), { caret: at, keep: true });
    assert.deepEqual(s.show(), ['|a1|a2', '-t0|b1|b2', '|c1|c2']);
    assert.deepEqual(s.say(), ['Remove row']);
    assert.equal(s.run(s.sug(2), 'deleteRow', 1), null, 'a struck row is as good as gone');
    const suggested = s.doc();
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    s.editor.undo();
    acceptAll(s.edit());
    assert.deepEqual(s.show(), ['|a1|a2', '|c1|c2']);
    s.editor.undo();
    assert.deepEqual(s.doc(), suggested);
  });

  test(`${name}: rows side by side make one suggestion, others one each`, () => {
    const s = setup(TpwEditor, 4);
    s.run(s.sug(), 'deleteRow', 1, 2);
    assert.deepEqual(s.show(), ['|a1|a2', '-t0|b1|b2', '-t0|c1|c2', '|d1|d2']);
    assert.deepEqual(s.say(), ['Remove 2 rows']);
    s.run(s.sug(), 'insertRow', 4);
    s.run(s.sug(), 'insertRow', 5);
    s.run(s.sug(), 'insertRow', 0);
    assert.deepEqual(s.show(), ['+t2||', '|a1|a2', '-t0|b1|b2', '-t0|c1|c2', '|d1|d2', '+t1||', '+t1||']);
    assert.deepEqual(s.say(), ['Add row', 'Remove 2 rows', 'Add 2 rows']);
    // Another person's is another suggestion, and each is answered by itself.
    s.run(s.sug(2), 'insertRow', 6);
    acceptSuggestion(s.edit(), 't0');
    assert.deepEqual(s.show(), ['+t2||', '|a1|a2', '|d1|d2', '+t1||', '+t3||', '+t1||']);
    rejectSuggestion(s.edit(), 't1');
    assert.deepEqual(s.show(), ['+t2||', '|a1|a2', '|d1|d2', '+t3||']);
    rejectAll(s.edit());
    assert.deepEqual(s.show(), ['|a1|a2', '|d1|d2']);
  });

  test(`${name}: what the author types in a suggested row is part of it, and what someone else types goes with it`, () => {
    const s = setup(TpwEditor);
    const before = s.doc();
    s.run(s.sug(), 'insertRow', 3);
    insertText(s.sug(), s.pos(3, 0), s.pos(3, 0), 'new');
    insertText(s.sug(2), s.pos(3, 1), s.pos(3, 1), 'theirs');
    insertText(s.sug(), s.pos(2, 1), s.pos(2, 1), 'x');
    assert.deepEqual(s.show(), ['|a1|a2', '|b1|b2', '|c1|xc2', '+t0|new|theirs']);
    assert.deepEqual(s.say(), ['Add \u201cx\u201d', 'Add row\nAdd \u201cnew\u201d', 'Add \u201ctheirs\u201d']);
    const suggested = s.doc();
    acceptSuggestion(s.edit(), 't0');
    assert.deepEqual(s.say(), ['Add \u201cx\u201d', 'Add \u201ctheirs\u201d']);
    assert.deepEqual(s.show(), ['|a1|a2', '|b1|b2', '|c1|xc2', '|new|theirs']);
    s.editor.undo();
    assert.deepEqual(s.doc(), suggested);
    rejectSuggestion(s.edit(), 't0');
    assert.deepEqual(s.say(), ['Add \u201cx\u201d']);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: a row the author suggested adding really goes, whatever is in it`, () => {
    const s = setup(TpwEditor);
    const before = s.doc();
    s.run(s.sug(), 'insertRow', 1);
    insertText(s.sug(), s.pos(1, 0), s.pos(1, 0), 'new');
    const { caret, keep } = s.run(s.sug(), 'deleteRow', 1);
    assert.equal(keep, undefined);
    assert.equal(caret, s.pos(1, 0));
    assert.deepEqual(s.doc(), before);
    // Of several, theirs is struck.
    s.run(s.sug(), 'insertRow', 1);
    s.run(s.sug(2), 'deleteRow', 1, 2);
    assert.deepEqual(s.show(), ['|a1|a2', '+t2-t3||', '-t3|b1|b2', '|c1|c2']);
    s.run(s.sug(1), 'deleteRow', 1, 2);
    assert.deepEqual(s.show(), ['|a1|a2', '-t3|b1|b2', '|c1|c2']);
  });

  test(`${name}: a row one person added and another struck goes either way`, () => {
    for (const answer of [acceptAll, rejectAll]) {
      const s = setup(TpwEditor);
      s.run(s.sug(1), 'insertRow', 1);
      s.run(s.sug(2), 'deleteRow', 1);
      assert.deepEqual(s.show(), ['|a1|a2', '+t0-t1||', '|b1|b2', '|c1|c2']);
      answer(s.edit());
      assert.deepEqual(s.show(), ['|a1|a2', '|b1|b2', '|c1|c2']);
      assert.equal(scanSuggestions(s.editor).length, 0);
    }
  });

  test(`${name}: deleting the table, or every row of it, suggests that the table goes`, () => {
    for (const change of [(s, who) => s.run(s.sug(who), 'deleteTable', 0), (s, who) => s.run(s.sug(who), 'deleteRow', 0, 2)]) {
      const s = setup(TpwEditor);
      const before = s.doc();
      assert.equal(change(s).keep, true);
      const table = s.all().find((r) => r.kind === TABLE);
      assert.equal(parseSuggestion(table.attrs.del)?.id, 't0');
      assert.deepEqual(s.show(), ['|a1|a2', '|b1|b2', '|c1|c2']);
      assert.deepEqual(s.say(), ['Remove table']);
      assert.equal(change(s, 2), null);
      const suggested = s.doc();
      rejectAll(s.edit());
      assert.deepEqual(s.doc(), before);
      s.editor.undo();
      acceptAll(s.edit());
      assert.deepEqual(s.texts(), ['above', '', 'below']);
      s.editor.undo();
      assert.deepEqual(s.doc(), suggested);
    }
  });

  test(`${name}: a header row turned on or off in suggest mode has a card and goes back`, () => {
    for (const had of [false, true]) {
      const s = setup(TpwEditor);
      if (had) toggleHeaderRow(s.edit(), s.grid());
      const table = () => s.all().find((r) => r.kind === TABLE).attrs;
      const [before, head] = [s.doc(), table().headerrow];
      toggleHeaderRow(s.sug(1), s.grid());
      assert.equal(table().headerrow, had ? undefined : 'true');
      assert.deepEqual(s.say(), [had ? 'Format: no header row' : 'Format: header row']);
      const after = s.doc();
      rejectAll(s.edit());
      assert.deepEqual(s.doc(), before);
      s.editor.undo();
      assert.deepEqual(s.doc(), after);
      acceptAll(s.edit());
      assert.deepEqual(table(), had ? {} : { headerrow: 'true' });
      s.editor.undo();
      s.editor.undo();
      assert.deepEqual(s.doc(), before);
      // Back to what it was, whoever does it, is nothing to answer.
      toggleHeaderRow(s.sug(1), s.grid());
      toggleHeaderRow(s.sug(2), s.grid());
      assert.deepEqual([s.say(), table().headerrow], [[], head]);
      // So is a change on top of it that is no suggestion.
      toggleHeaderRow(s.sug(1), s.grid());
      toggleHeaderRow(s.edit(), s.grid());
      assert.deepEqual([s.say(), table().headerrow], [[], head]);
    }
  });

  test(`${name}: the header row of a table the author suggested is part of that`, () => {
    const s = setup(TpwEditor);
    s.editor.setBlockAttrAt(s.grid().index, 'ins', 'x1:1:rs', 1, 5);
    toggleHeaderRow(s.sug(1), s.grid());
    assert.deepEqual(s.say(), ['Add table']);
    toggleHeaderRow(s.sug(2), s.grid());
    assert.deepEqual(s.say(), ['Add table', 'Format: no header row']);
  });

  test(`${name}: whoever changes a table in a way that has no card is told`, { skip: !merges && 'no merges here' }, () => {
    const s = setup(TpwEditor);
    const said = [];
    const heard = (who) => {
      const ctx = s.sug(who);
      ctx.suggest.unmarked = (what) => said.push(what);
      return ctx;
    };
    const all = () => {
      mergeRect(heard(1), s.grid(), { top: 0, left: 0, bottom: 1, right: 0 });
      splitCell(heard(1), s.grid(), s.grid().cells[0]);
      setColumnWidths(heard(1), s.grid(), [100, said.length + 100]);
    };
    all();
    assert.deepEqual(said, ['merge', 'split', 'widths']);
    assert.deepEqual(s.say(), []);
    // In a table the author suggested it is all part of that.
    s.editor.setBlockAttrAt(s.grid().index, 'ins', 'x1:1:rs', 1, 5);
    all();
    assert.equal(said.length, 3);
  });

  test(`${name}: column widths set beside suggested columns stay with their columns`, () => {
    for (const [op, kept, gone] of [['insertCol', '10,20,30,40', '10,30,40'], ['deleteCol', '10,20,30', '10,30']]) {
      for (const accept of [true, false]) {
        const s = setup(TpwEditor, 2, 3);
        const widths = () => s.all().find((r) => r.kind === TABLE).attrs.colwidths;
        s.run(s.sug(1), op, 1);
        setColumnWidths(s.sug(2), s.grid(), kept.split(',').map(Number));
        assert.equal(s.say().length, 1);
        (accept ? acceptAll : rejectAll)(s.edit());
        assert.equal(widths(), accept === (op === 'insertCol') ? kept : gone);
        s.editor.undo();
        assert.equal(widths(), kept);
        assert.equal(s.say().length, 1);
      }
    }
  });

  test(`${name}: a cell merged out of a suggested column and another is not marked as if all of it were`, { skip: !merges && 'no merges here' }, () => {
    for (const op of ['insertCol', 'deleteCol']) {
      const s = setup(TpwEditor, 2, 3);
      s.run(s.sug(1), op, 1);
      mergeRect(s.edit(), s.grid(), { top: 0, left: 1, bottom: 0, right: 2 });
      assert.deepEqual(s.show()[0], op === 'insertCol' ? '|a1|a2|a3' : '|a1|a2a3');
      assert.deepEqual(rejectedAndAccepted(s), op === 'insertCol'
        ? [['|a1|a2|a3', '|b1|b2|b3'], ['|a1|a2|a3', '|b1||b2|b3']]
        : [['|a1|a2a3', '|b1|b2|b3'], ['|a1|a3', '|b1|b3']]);
      // All of a struck column merged is still that.
      const t = setup(TpwEditor, 2, 3);
      t.run(t.sug(1), op, 1);
      mergeRect(t.edit(), t.grid(), { top: 0, left: 1, bottom: 1, right: 1 });
      assert.match(t.show()[0], op === 'insertCol' ? /^\|a1\|\+t0\|/ : /^\|a1\|-t0a2b2\|/);
    }
  });

  test(`${name}: text of a struck row or column stays struck in the cell it is merged into`, { skip: !merges && 'no merges here' }, () => {
    const at = (top, left, bottom, right) => ({ top, left, bottom, right });
    for (const [op, line, rect, merged, rest] of [
      ['deleteCol', 1, at(0, 0, 0, 1), ['|a1a2', '|b1|-t0b2'], ['|a1', '|b1']],
      ['deleteCol', 0, at(0, 0, 0, 1), ['|a1a2', '|-t0b1|b2'], ['|a2', '|b2']],
      ['deleteRow', 1, at(0, 1, 1, 1), ['|a1|a2b2', '-t0|b1'], ['|a1|a2']],
      ['deleteRow', 0, at(0, 0, 1, 0), ['-t0|a1b1|a2', '|b2'], ['|b1|b2']],
    ]) {
      const s = setup(TpwEditor, 2, 2);
      s.run(s.sug(2), op, line);
      const before = s.doc();
      mergeRect(s.sug(1), s.grid(), rect);
      assert.deepEqual(s.show(), merged);
      const [entry] = summarize(scanSuggestions(s.editor), s.editor).values();
      assert.equal(entry.author, 2, 'it is still theirs');
      const [rejected, accepted] = rejectedAndAccepted(s);
      assert.deepEqual(rejected, merged.map((row) => row.replace('-t0', '')));
      assert.deepEqual(accepted, rest);
      // One step back and the suggestion is about the line again.
      s.editor.undo();
      assert.deepEqual(s.doc(), before);
    }
  });

  test(`${name}: whoever merges away the last cell of a suggested column is told, in any mode`, { skip: !merges && 'no merges here' }, () => {
    for (const op of ['insertCol', 'deleteCol']) {
      for (const mode of ['edit', 'sug']) {
        const s = setup(TpwEditor, 2, 3);
        const said = [];
        const ctx = () => ({ ...s[mode](), tell: (what) => said.push(what) });
        s.run(s.sug(2), op, 1);
        mergeRect(ctx(), s.grid(), { top: 0, left: 1, bottom: 0, right: 2 });
        assert.deepEqual(said, [], 'the row below still has a cell of it');
        mergeRect(ctx(), s.grid(), { top: 1, left: 1, bottom: 1, right: 2 });
        assert.deepEqual(said, ['mergeStays'], `${op} ${mode}`);
      }
    }
    // Two columns of one suggestion merged with each other are still in it.
    const t = setup(TpwEditor, 2, 3);
    t.run(t.sug(2), 'deleteCol', 0, 1);
    mergeRect({ ...t.edit(), tell: (what) => assert.fail(what) }, t.grid(), { top: 0, left: 0, bottom: 1, right: 1 });
    assert.deepEqual(t.show(), ['|-t0a1a2b1b2|a3', '|b3']);
  });

  test(`${name}: a table of one column keeps its empty first row when the rows below go`, () => {
    const s = setup(TpwEditor, 2, 1);
    s.run(s.sug(1), 'insertRow', 0);
    s.run(s.sug(2), 'deleteRow', 1);
    s.run(s.sug(3), 'deleteRow', 2);
    acceptAll(s.edit());
    assert.deepEqual(s.show(), ['|']);
    s.editor.undo();
    assert.deepEqual(s.show(), ['+t0|', '-t1|a1', '-t2|b1']);
  });

  test(`${name}: a table the author suggested adding is changed for real, and its deletion leaves nothing behind`, () => {
    const s = setup(TpwEditor);
    s.run(s.edit(), 'deleteTable', 0);
    s.editor.clearHistory?.();
    const before = s.doc();
    insertTableAt(s.sug(), s.index.firstLeaf().start, 2, 2);
    insertText(s.sug(), s.pos(0, 0), s.pos(0, 0), 'x');
    s.run(s.sug(), 'insertRow', 1);
    assert.deepEqual(s.show(), ['|x|', '||', '||']);
    s.run(s.sug(), 'deleteRow', 1);
    assert.deepEqual(s.show(), ['|x|', '||']);
    assert.deepEqual(s.say(), ['Add table\nAdd \u201cx\u201d']);
    // Someone else's row in it is a suggestion of theirs.
    s.run(s.sug(2), 'insertRow', 1);
    assert.deepEqual(s.show(), ['|x|', '+t2||', '||']);
    const { caret } = s.run(s.sug(), 'deleteTable', 0);
    assert.deepEqual(s.doc(), before);
    assert.equal(caret, s.index.firstLeaf().start + 'above'.length);
  });

  test(`${name}: every answer to rows and the text around and in them comes out right at once`, () => {
    const s = setup(TpwEditor);
    const before = s.doc();
    const leaf = (text) => s.all().find((r) => r.leaf && r.text === text);
    // Joins above, in and below the table, and rows between them.
    insertText(s.sug(), leaf('b1').start, leaf('b1').start, s.index.model === 'newline' ? 'x' : 'x\ny');
    s.run(s.sug(2), 'deleteRow', 0);
    s.run(s.sug(3), 'insertRow', 2);
    insertText(s.sug(3), s.pos(2, 0), s.pos(2, 0), 'z');
    const below = s.all().find((r) => r.leaf && r.text === 'below');
    deleteRange(s.sug(4), below.start - (s.index.model === 'newline' ? 1 : 2), below.start + 2);
    insertText(s.sug(4), 2, 2, '\n');
    const suggested = s.doc();
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    s.editor.undo();
    assert.deepEqual(s.doc(), suggested);
    acceptAll(s.edit());
    assert.equal(scanSuggestions(s.editor).length, 0);
    const rows = s.show();
    assert.deepEqual([rows.length, rows[1], rows[2]], [3, '|z|', '|c1|c2']);
    assert.equal(s.texts().at(-1), 'low');
    assert.equal(s.editor.tablesValid(), true);
  });

  test(`${name}: the index of suggestions follows rows as they change`, () => {
    const s = setup(TpwEditor, 6);
    const index = new SuggestionIndex(s.editor, { pacer: NEVER });
    const same = (what) => {
      index.update();
      assert.deepEqual(index.entries, scanSuggestions(s.editor), what);
    };
    same('at first');
    s.run(s.sug(), 'insertRow', 4);
    same('a row went in');
    s.run(s.sug(), 'deleteRow', 1);
    same('a row was struck');
    insertText(s.sug(), s.pos(4, 1), s.pos(4, 1), 'word');
    same('text in the new row');
    insertText(s.sug(2), s.pos(0, 0) + 1, s.pos(0, 0) + 1, 'word');
    same('text in the first cell');
    s.run(s.sug(3), 'deleteTable', 0);
    insertText(s.sug(2), s.pos(0, 0) + 6, s.pos(0, 0) + 6, 'word');
    same('text in the first cell of a struck table');
    rejectSuggestion(s.edit(), 't0');
    same('the new row was rejected');
    s.editor.undo();
    same('undone');
    acceptAll(s.edit());
    same('all accepted');
  });

  test(`${name}: rows that merged cells go through come back as they were`, { skip: !merges && 'no merges here' }, () => {
    const s = setup(TpwEditor, 4, 3);
    // a1 takes in b1, and b3 takes in c3 and d3.
    s.editor.tableMergeCells(s.pos(0, 0), 0, 0, 1, 0, 1, 0);
    s.editor.tableMergeCells(s.pos(0, 0), 1, 2, 3, 2, 1, 0);
    s.editor.clearHistory();
    const before = s.doc();
    s.run(s.sug(), 'insertRow', 1);
    assert.equal(s.show()[1], '+t0||', 'the merged cell goes through it');
    s.run(s.sug(), 'deleteRow', 0);
    s.run(s.sug(2), 'deleteRow', 2);
    const suggested = s.doc();
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    s.editor.undo();
    assert.deepEqual(s.doc(), suggested);
    acceptAll(s.edit());
    assert.equal(s.editor.tablesValid(), true);
    assert.deepEqual(s.show().map((row) => row.replace(/\|/g, ' ').trim().split(/ +/).filter(Boolean)), [['a1b1'], ['c1', 'c2', 'b3c3d3'], ['d1', 'd2']]);
    s.editor.undo();
    assert.deepEqual(s.doc(), suggested);
  });

  test(`${name}: a column inserted in suggest mode is there, marked, and goes when it is rejected`, () => {
    const s = setup(TpwEditor);
    s.editor.tableSetColumnWidths(s.pos(0, 0), [100, 200], 1, 0);
    s.editor.clearHistory?.();
    const before = s.doc();
    const { caret } = s.run(s.sug(), 'insertCol', 1, 1, 2);
    assert.deepEqual(s.show(), ['|a1|+t0|a2', '|b1|+t0|b2', '|c1|+t0|c2']);
    assert.equal(caret, s.pos(2, 1), 'the caret is in the new column, in its row');
    assert.deepEqual(s.say(), ['Add column']);
    insertText(s.sug(), caret, caret, 'new');
    assert.deepEqual(s.say(), ['Add column\nAdd \u201cnew\u201d'], 'what is typed there is part of it');
    const suggested = s.doc();
    acceptAll(s.edit());
    assert.deepEqual(s.show(), ['|a1||a2', '|b1||b2', '|c1|new|c2']);
    assert.equal(scanSuggestions(s.editor).length, 0);
    s.editor.undo();
    assert.deepEqual(s.doc(), suggested, 'one undo step');
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    s.editor.undo();
    assert.deepEqual(s.doc(), suggested);
    s.editor.undo();
    s.editor.undo();
    assert.deepEqual(s.doc(), before);
  });

  test(`${name}: a column deleted in suggest mode stays, struck, until that is accepted`, () => {
    const s = setup(TpwEditor, 2, 4);
    const before = s.doc();
    assert.deepEqual(s.run(s.sug(), 'deleteCol', 1, 2), { caret: s.pos(0, 0), keep: true });
    assert.deepEqual(s.show(), ['|a1|-t0a2|-t0a3|a4', '|b1|-t0b2|-t0b3|b4']);
    assert.deepEqual(s.say(), ['Remove 2 columns']);
    assert.equal(s.run(s.sug(2), 'deleteCol', 1), null, 'a struck column is as good as gone');
    // One beside it joins; another person's does not.
    s.run(s.sug(), 'deleteCol', 3);
    s.run(s.sug(2), 'insertCol', 0);
    assert.deepEqual(s.show(), ['|+t2|a1|-t0a2|-t0a3|-t0a4', '|+t2|b1|-t0b2|-t0b3|-t0b4']);
    assert.deepEqual(s.say(), ['Add column', 'Remove 3 columns']);
    const suggested = s.doc();
    acceptSuggestion(s.edit(), 't0');
    assert.deepEqual(s.show(), ['|+t2|a1', '|+t2|b1']);
    s.editor.undo();
    assert.deepEqual(s.doc(), suggested);
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    s.editor.undo();
    acceptAll(s.edit());
    assert.deepEqual(s.show(), ['||a1', '||b1']);
  });

  test(`${name}: a column the author suggested adding really goes, and every column is the table`, () => {
    const s = setup(TpwEditor);
    const before = s.doc();
    s.run(s.sug(), 'insertCol', 2);
    insertText(s.sug(), s.pos(1, 2), s.pos(1, 2), 'x');
    s.run(s.sug(), 'insertRow', 1);
    assert.deepEqual(s.show(), ['|a1|a2|+t0', '+t1|||+t0', '|b1|b2|+t0x', '|c1|c2|+t0'], 'a new row takes the marks of the columns');
    assert.equal(s.run(s.sug(), 'deleteCol', 2).keep, undefined);
    assert.deepEqual(s.show(), ['|a1|a2', '+t1||', '|b1|b2', '|c1|c2']);
    s.run(s.sug(), 'deleteRow', 1);
    assert.deepEqual(s.doc(), before);
    s.run(s.sug(), 'deleteCol', 0, 1);
    assert.deepEqual(s.say(), ['Remove table']);
  });

  test(`${name}: rows and columns added and struck by two people are answered one by one and at once`, () => {
    const build = () => {
      const s = setup(TpwEditor);
      s.run(s.sug(1), 'insertCol', 1);
      s.run(s.sug(2), 'insertRow', 1);
      s.run(s.sug(2), 'deleteCol', 0);
      s.run(s.sug(1), 'deleteRow', 3);
      insertText(s.sug(3), s.pos(1, 1), s.pos(1, 1), 'both');
      return s;
    };
    const s = build();
    assert.deepEqual(s.show(), ['|-t2a1|+t0|a2', '+t1|-t2|+t0+|', '|-t2b1|+t0|b2', '-t3|-t2c1|+t0|c2'].map((x) => x.replace('+t0+|', '+t0both|')));
    acceptAll(s.edit());
    assert.deepEqual(s.show(), ['||a2', '|both|', '||b2']);
    const r = build();
    rejectAll(r.edit());
    assert.deepEqual(r.show(), ['|a1|a2', '|b1|b2', '|c1|c2']);
    const one = build();
    rejectSuggestion(one.edit(), 't1');
    acceptSuggestion(one.edit(), 't2');
    rejectSuggestion(one.edit(), 't3');
    acceptSuggestion(one.edit(), 't0');
    assert.deepEqual(one.show(), ['||a2', '||b2', '||c2']);
    assert.equal(scanSuggestions(one.editor).length, 0);
    // A row put in without suggesting is in the suggested columns too.
    const p = build();
    p.run(p.edit(), 'insertRow', 0);
    assert.equal(p.show()[0], '|-t2|+t0|');
  });

  test(`${name}: the index of suggestions follows columns as they change`, () => {
    const s = setup(TpwEditor, 3, 3);
    const index = new SuggestionIndex(s.editor, { pacer: NEVER });
    const same = (what) => {
      index.update();
      assert.deepEqual(index.entries, scanSuggestions(s.editor), what);
      assert.deepEqual([...index.suggestions.values()], [...summarize(index.entries, s.editor).values()], what);
    };
    same('at first');
    s.run(s.sug(), 'insertCol', 1);
    same('a column went in');
    s.run(s.sug(), 'insertCol', 1);
    same('and another');
    assert.deepEqual(s.say(), ['Add 2 columns']);
    s.run(s.sug(), 'deleteCol', 0);
    same('a column was struck');
    s.run(s.sug(2), 'insertRow', 0);
    same('a row went in');
    insertText(s.edit(), 0, 0, 'more ');
    same('text above');
    rejectSuggestion(s.edit(), 't0');
    same('rejected');
    s.editor.undo();
    same('undone');
    acceptAll(s.edit());
    same('all accepted');
  });

  test(`${name}: columns that merged cells go through come back as they were`, { skip: !merges && 'no merges here' }, () => {
    const s = setup(TpwEditor, 3, 4);
    // a1 takes in a2, and b2 takes in b3.
    s.editor.tableMergeCells(s.pos(0, 0), 0, 0, 0, 1, 1, 0);
    s.editor.tableMergeCells(s.pos(0, 0), 1, 1, 1, 2, 1, 0);
    s.editor.clearHistory();
    const before = s.doc();
    s.run(s.sug(), 'insertCol', 1);
    assert.deepEqual(s.show(), ['|a1a2|a3|a4', '|b1|+t0|b2b3|b4', '|c1|+t0|c2|c3|c4']);
    s.run(s.sug(2), 'deleteCol', 2);
    assert.deepEqual(s.show()[2], '|c1|+t0|-t1c2|c3|c4');
    const suggested = s.doc();
    rejectAll(s.edit());
    assert.deepEqual(s.doc(), before);
    s.editor.undo();
    assert.deepEqual(s.doc(), suggested);
    acceptAll(s.edit());
    assert.equal(s.editor.tablesValid(), true);
    assert.deepEqual(s.show(), ['|a1a2|a3|a4', '|b1||b2b3|b4', '|c1||c3|c4']);
    // Both columns of a merged cell take it with them.
    const m = setup(TpwEditor, 2, 3);
    m.editor.tableMergeCells(m.pos(0, 0), 0, 0, 0, 1, 1, 0);
    m.run(m.sug(), 'deleteCol', 0, 1);
    assert.deepEqual(m.show(), ['|-t0a1a2|a3', '|-t0b1|-t0b2|b3']);
    assert.deepEqual(m.say(), ['Remove 2 columns']);
    acceptAll(m.edit());
    assert.deepEqual(m.show(), ['|a3', '|b3']);
  });

  test(`${name}: a column whose only cell is in a suggested row goes with either`, { skip: !merges && 'no merges here' }, () => {
    const build = () => {
      const s = setup(TpwEditor, 2, 3);
      s.editor.tableMergeCells(s.pos(0, 0), 0, 0, 1, 1, 1, 0);
      s.editor.clearHistory();
      const before = s.doc();
      s.run(s.sug(1), 'insertRow', 2);
      s.run(s.sug(2), 'insertCol', 1);
      assert.deepEqual(s.show(), ['|a1a2b1b2|a3', '|b3', '+t0||+t1||']);
      return { ...s, before };
    };
    const all = build();
    rejectAll(all.edit());
    assert.deepEqual(all.doc(), all.before);
    const row = build();
    rejectSuggestion(row.edit(), 't0');
    assert.deepEqual(row.doc(), row.before);
    const own = build();
    own.run(own.sug(1), 'deleteRow', 2);
    assert.deepEqual(own.doc(), own.before);
    const col = build();
    rejectSuggestion(col.edit(), 't1');
    assert.deepEqual(col.show(), ['|a1a2b1b2|a3', '|b3', '+t0|||']);
  });

  test(`${name}: a cell of a suggested column merged with one beside it takes no other column along`, { skip: !merges && 'no merges here' }, () => {
    const s = setup(TpwEditor);
    s.run(s.sug(), 'insertCol', 0);
    // As a peer that knows nothing of suggested columns does it.
    s.editor.tableMergeCells(s.pos(0, 0), 0, 0, 0, 1, 1, 0);
    rejectAll(s.edit());
    assert.deepEqual(s.show(), ['|a1|a2', '|b1|b2', '|c1|c2']);
    assert.equal(scanSuggestions(s.editor).length, 0);
    assert.equal(s.editor.tablesValid(), true);
  });

  test(`${name}: a cell merged with a suggested row or column and split again loses no text with it`, { skip: !merges && 'no merges here' }, () => {
    const merge = (s, r, c) => mergeRect(s.edit(), s.grid(), { top: 0, left: 0, bottom: r, right: c });
    const split = (s) => splitCell(s.edit(), s.grid(), s.grid().cells[0]);
    const left = (s) => rejectedAndAccepted(s).map((rows) => rows.join(' '));
    // A new line in front of the one the text is in.
    const col = setup(TpwEditor);
    const before = col.doc();
    col.run(col.sug(), 'insertCol', 0);
    merge(col, 0, 1);
    assert.ok(split(col) !== null);
    assert.deepEqual(col.show(), ['|+t0|a1|a2', '|+t0|b1|b2', '|+t0|c1|c2']);
    assert.deepEqual(left(col), ['|a1|a2 |b1|b2 |c1|c2', '||a1|a2 ||b1|b2 ||c1|c2']);
    col.editor.undo();
    col.editor.undo();
    col.editor.undo();
    assert.deepEqual(col.doc(), before);
    const row = setup(TpwEditor);
    row.run(row.sug(), 'insertRow', 0);
    merge(row, 1, 0);
    const caret = split(row);
    assert.equal(caret, row.pos(1, 0), 'the caret is with the text');
    assert.deepEqual(row.show(), ['+t0||', '|a1|a2', '|b1|b2', '|c1|c2']);
    // One that is struck: what was merged into it is not.
    const struck = setup(TpwEditor);
    struck.run(struck.sug(), 'deleteCol', 0);
    merge(struck, 0, 1);
    split(struck);
    assert.deepEqual(struck.show(), ['|-t0|a1a2', '|-t0b1|b2', '|-t0c1|c2']);
    // All of it in one suggestion stays in it.
    const own = setup(TpwEditor, 1);
    own.run(own.sug(), 'insertCol', 0);
    own.run(own.sug(), 'insertCol', 0);
    merge(own, 0, 1);
    split(own);
    assert.deepEqual(own.show(), ['|+t0|+t0|a1|a2']);
    assert.equal(own.editor.tablesValid(), true);
  });

  test(`${name}: whatever is merged and split among suggestions, answering them loses no text and leaves none of them`, { skip: !merges && 'no merges here' }, () => {
    const words = (s) => (s.editor.text(0, 1e9).match(/[a-h]\d|x/g) ?? []).sort().join();
    for (let seed = 1; seed <= 80; seed++) {
      let x = seed * 7919;
      const rand = (n) => {
        x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
        return (x >> 8) % n;
      };
      const s = setup(TpwEditor, 2 + rand(3), 2 + rand(3));
      const before = words(s);
      const height = s.grid().rows.length;
      const log = [];
      let direct = false;
      for (let k = 0; k < 8 && !direct; k++) {
        const g = s.grid();
        const op = ['insertRow', 'insertCol', 'deleteRow', 'deleteCol', 'type', 'merge', 'merge', 'split'][rand(8)];
        const count = op.endsWith('Col') ? g.width : g.rows.length;
        const at = rand(op.startsWith('insert') ? count + 1 : count);
        const [r, c, down, right] = [rand(g.rows.length), rand(g.width), rand(2), rand(3)];
        const who = 1 + rand(3);
        const ctx = rand(4) ? s.sug(who) : s.edit(who);
        const merged = g.cells.filter((q) => q.rowspan * q.colspan > 1);
        log.push(`${who} ${op} ${at} ${r},${c} ${down},${right}`);
        if (op === 'type') insertText(s.sug(who), s.pos(r, c), s.pos(r, c), 'x');
        else if (op === 'merge') {
          // As the cell selection has it, no merged cell sticks out.
          const rect = { top: r, left: c, bottom: Math.min(g.rows.length - 1, r + down), right: Math.min(g.width - 1, c + right) };
          const out = merged.some((q) => q.row <= rect.bottom && q.row + q.rowspan > rect.top && q.col <= rect.right && q.col + q.colspan > rect.left);
          if (!out) mergeRect(ctx, g, rect);
        } else if (op === 'split') {
          if (merged.length) splitCell(ctx, g, merged[at % merged.length]);
        } else if (count > 1) {
          const own = s.sug(who);
          own.suggest.unmarked = () => (direct = true);
          s.run(own, op, at);
        }
      }
      // A column of merged cells only is gone at once.
      if (direct) continue;
      const where = `seed ${seed}: ${log.join('; ')}`;
      const suggested = s.doc();
      rejectAll(s.edit());
      assert.equal(words(s), before, where);
      assert.equal(s.grid().rows.length, height, where);
      assert.equal(s.editor.tablesValid(), true, where);
      assert.equal(scanSuggestions(s.editor).length, 0, where);
      s.editor.undo();
      assert.deepEqual(s.doc(), suggested, where);
      acceptAll(s.edit());
      assert.equal(scanSuggestions(s.editor).length, 0, where);
    }
  });

  test(`${name}: a column change with no cell to mark is made at once and says so`, { skip: !merges && 'no merges here' }, () => {
    const s = setup(TpwEditor, 1, 3);
    s.editor.tableMergeCells(s.pos(0, 0), 0, 0, 0, 2, 1, 0);
    const said = [];
    const ctx = s.sug();
    ctx.suggest.unmarked = (what) => said.push(what);
    s.run(ctx, 'insertCol', 1);
    assert.equal(s.grid().width, 4);
    s.run(ctx, 'deleteCol', 1);
    assert.equal(s.grid().width, 3);
    assert.deepEqual([said, scanSuggestions(s.editor).length], [['columns', 'columns'], 0]);
  });

  test(`${name}: what is struck in a table is neither counted, found nor copied`, () => {
    const s = setup(TpwEditor, 4, 3);
    s.run(s.sug(), 'deleteRow', 1);
    s.run(s.sug(2), 'deleteCol', 0);
    s.run(s.sug(), 'insertRow', 4);
    const at = s.pos(2, 1);
    deleteRange(s.sug(), at, at + 1);
    const struck = () => struckRanges(s.editor, scanSuggestions(s.editor)).map(([a, b]) => s.editor.text(a, b));
    assert.deepEqual(struck(), ['a1', 'b1', 'b2', 'b3', 'c1', 'c', 'd1']);
    const [from] = struckRanges(s.editor, scanSuggestions(s.editor), s.pos(1, 0) + 1);
    assert.equal(from[0], s.pos(1, 0) + 1, 'clipped to where it is asked for');
    const copied = readCopy(() => rangeToClipIR(s.index, 0, s.editor.len()));
    const texts = (ir) => ir.find((b) => b.table).table.rows.map((row) => row.map((c) => c.blocks.map((b) => b.inlines.map((r) => r.text).join('')).join('/')));
    assert.deepEqual(texts(copied), [['a2', 'a3'], ['2', 'c3'], ['d2', 'd3'], ['', '']]);
    assert.doesNotMatch(irToClipboardHtml(copied), /data-tpw-(ins|del|sug)/);
    // Only what is struck: that is what was asked for.
    const row = readCopy(() => rangeToClipIR(s.index, s.pos(1, 0), s.pos(1, 2) + 2));
    assert.deepEqual(texts(row), [['b1', 'b2', 'b3']]);
    s.run(s.sug(), 'deleteTable', 0);
    assert.equal(struck().join(''), 'a1a2a3b1b2b3c1c2c3d1d2d3');
    assert.deepEqual(readCopy(() => rangeToClipIR(s.index, 0, s.editor.len())).map((b) => Boolean(b.table)), [false, false, false]);
    // Without its suggestions, as a format with no word for them has it.
    assert.deepEqual(rejectedCopy(s.editor).text(0, 1e9).match(/[a-d][1-3]/g).join(''), 'a1a2a3b1b2b3c1c2c3d1d2d3');
  });

  test(`${name}: a copy without the struck rows and columns of merged cells is a whole table`, { skip: !merges && 'no merges here' }, () => {
    const s = setup(TpwEditor, 4, 4);
    s.editor.tableMergeCells(s.pos(0, 0), 0, 0, 1, 1, 1, 0);
    s.editor.tableMergeCells(s.pos(0, 0), 2, 2, 3, 3, 1, 0);
    s.run(s.sug(), 'deleteRow', 0);
    s.run(s.sug(), 'deleteCol', 3);
    s.run(s.sug(), 'deleteCol', 1);
    const copied = readCopy(() => rangeToClipIR(s.index, 0, s.editor.len()));
    acceptAll(s.edit());
    assert.deepEqual(copied, rangeToClipIR(s.index, 0, s.editor.len()), 'as if it were accepted');
    // A row whose merged cell goes on below stays in the count.
    s.editor.undo();
    const struck = struckRanges(s.editor, scanSuggestions(s.editor)).map(([a, b]) => s.editor.text(a, b));
    assert.ok(!struck.some((x) => x.includes('a1')));
  });

  test(`${name}: whatever three people suggest in a table, rejecting it all gives back the start and accepting it all what was meant`, () => {
    for (let seed = 1; seed <= 40; seed++) {
      let x = seed * 7919;
      const rand = (n) => {
        x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
        return (x >> 8) % n;
      };
      const s = setup(TpwEditor, 2 + rand(3), 2 + rand(3));
      if (merges && rand(2)) {
        const [r, c] = [rand(s.grid().rows.length), rand(s.grid().width)];
        s.editor.tableMergeCells(s.pos(0, 0), r, c, Math.min(r + rand(2), s.grid().rows.length - 1), Math.min(c + 1, s.grid().width - 1), 1, 0);
        s.editor.clearHistory();
      }
      let start = s.doc();
      const log = [];
      const states = [start];
      for (let k = 0; k < 7; k++) {
        const g = s.grid();
        const who = 1 + rand(3);
        const op = ['insertRow', 'insertCol', 'deleteRow', 'deleteCol', 'type', 'type', 'strike'][rand(7)];
        const count = op.endsWith('Col') ? g.width : g.rows.length;
        // One line at a time, but not all of them: that is the whole table.
        const at = rand(op.startsWith('insert') ? count + 1 : count);
        const [r, c] = [rand(g.rows.length), rand(g.width)];
        log.push(`${who} ${op} ${at} ${r},${c}`);
        const undoable = JSON.stringify(s.doc());
        if (op === 'type') insertText(s.sug(who), s.pos(r, c), s.pos(r, c), `t${k}`);
        else if (op === 'strike') {
          const leaf = s.index.leafAt(s.pos(r, c));
          if (leaf.len) deleteRange(s.sug(who), leaf.start, leaf.start + 1 + rand(leaf.len));
        } else if (count > 1) {
          const ctx = s.sug(who);
          let direct = false;
          ctx.suggest.unmarked = () => (direct = true);
          s.run(ctx, op, at);
          // A column of merged cells only changed at once.
          if (direct) {
            start = null;
            break;
          }
        }
        if (!s.grid()) break;
        if (JSON.stringify(s.doc()) !== undoable) states.push(s.doc());
      }
      if (!start) continue;
      const where = `seed ${seed}: ${log.join('; ')}`;
      if (merges) assert.equal(s.editor.tablesValid(), true, where);
      const suggested = s.doc();
      // What is there without what is struck.
      const g = s.grid();
      const rows = g && [...g.rows.keys()].map((r) => [...Array(g.width).keys()].map((c) => {
        const leaf = s.index.leafAt(s.pos(r, c));
        return runsFromSpans(leaf.text, leaf.spans).filter((q) => !q.attrs?.del).map((q) => q.text).join('');
      }));
      acceptAll(s.edit());
      assert.equal(scanSuggestions(s.editor).length, 0, where);
      if (merges) assert.equal(s.editor.tablesValid(), true, where);
      if (g && g.cells.every((q) => q.rowspan * q.colspan === 1)) {
        const marks = suggestedLines(suggested);
        assert.equal(!s.grid(), marks.rows.every(Boolean) || marks.cols.every(Boolean), where);
      }
      if (s.grid() && g.cells.every((q) => q.rowspan * q.colspan === 1)) {
        const marks = suggestedLines(suggested);
        const left = rows.filter((_, r) => !marks.rows[r]).map((row) => row.filter((_, c) => !marks.cols[c]));
        const now = [...s.grid().rows.keys()].map((r) => [...Array(s.grid().width).keys()].map((c) => s.index.leafAt(s.pos(r, c)).text));
        assert.deepEqual(now, left, where);
      }
      s.editor.undo();
      assert.deepEqual(s.doc(), suggested, `undone, ${where}`);
      rejectAll(s.edit());
      assert.deepEqual(s.doc(), start, `rejected, ${where}`);
      s.editor.undo();
      for (let k = states.length - 1; k >= 0; k--) {
        assert.deepEqual(s.doc(), states[k], `${states.length - k - 1} undone, ${where}`);
        s.editor.undo();
      }
    }
  });
}

// The table once everything is rejected and once it is accepted instead.
function rejectedAndAccepted(s) {
  return [rejectAll, acceptAll].map((answer) => {
    answer(s.edit());
    const shown = s.show();
    s.editor.undo();
    return shown;
  });
}

// Which rows and columns of the table in `doc` (see setup) are struck.
function suggestedLines(doc) {
  const rows = [];
  const cols = [];
  let c = 0;
  for (const [kind, , , attrs] of doc) {
    if (kind === ROW) {
      rows.push(Boolean(attrs.del));
      c = 0;
    } else if (kind === CELL) cols[c++] ||= Boolean(attrs.del);
  }
  return { rows, cols };
}
