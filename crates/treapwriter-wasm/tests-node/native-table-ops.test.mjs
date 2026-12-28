// The core's native table ops through the real WASM build: shape, kept
// marks, exact one-press undo, merges, table attributes, and two clients
// whose concurrent row and column ops converge on a valid table.
//
// Build first:  ./scripts/build-wasm.sh
// Run:          node --test crates/treapwriter-wasm/tests-node/native-table-ops.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { TpwEditor, TpwServer } = require('../pkg-node/treapwriter_wasm.js');

const BOLD = 1;
const ME = 1;

// "x", then a rows x cols table whose cell (r, c) reads `${r}${c}`.
function table(rows, cols, author = ME) {
  const e = new TpwEditor();
  e.load('x', author);
  e.insertTable(e.len(), rows, cols, author, 1);
  const at = 4;
  for (let r = rows - 1; r >= 0; r--) {
    for (let c = cols - 1; c >= 0; c--) {
      const p = cellAt(e, at, r, c).pos;
      e.applyEdit(p, p, `${r}${c}`, author, 2, null);
    }
  }
  return { e, at };
}

function cellAt(e, at, row, col) {
  const g = e.tableAt(at);
  return g.cells.find((c) => c.row <= row && row < c.row + c.rowspan && c.col <= col && col < c.col + c.colspan);
}

// Cell texts row by row; null where a merged cell covers the slot.
function texts(e, at) {
  const g = e.tableAt(at);
  const out = [];
  for (let r = 0; r < g.rows.length; r++) {
    const row = [];
    for (let c = 0; c < g.width; c++) {
      const cell = cellAt(e, at, r, c);
      if (cell.row !== r || cell.col !== c) {
        row.push(null);
        continue;
      }
      const depth = e.blocks(cell.index, cell.index + 1)[0].depth;
      const paras = e
        .blocks(cell.index + 1, e.blockCount())
        .filter((b) => b.pos <= cell.close && b.depth === depth + 1)
        .map((b) => b.text);
      row.push(paras.join('|'));
    }
    out.push(row);
  }
  return out;
}

test('inserting a row keeps the cells and their marks, and one undo restores the table exactly', () => {
  const { e, at } = table(2, 2);
  const c = cellAt(e, at, 1, 1);
  e.toggleMark(c.pos, c.pos + 2, BOLD, true, ME, 3);
  const before = e.docHash();

  const caret = e.tableInsertRow(at, 0, true, ME, 4);
  assert.ok(caret >= 0);
  assert.deepEqual(texts(e, at), [['00', '01'], ['', ''], ['10', '11']]);
  const moved = cellAt(e, at, 2, 1);
  assert.equal(e.marksAt(moved.pos + 1) & BOLD, BOLD, 'bold survives the insert');
  assert.ok(e.tablesValid());

  const undoCaret = e.undo();
  assert.ok(undoCaret >= 0, 'undo says where the caret goes');
  assert.equal(e.docHash(), before);
  assert.ok(e.redo() >= 0);
  assert.equal(e.tableAt(at).rows.length, 3);
});

test('row and column deletes, and the last one deletes the table', () => {
  const { e, at } = table(2, 3);
  e.tableDeleteColumn(at, 1, ME, 3);
  assert.deepEqual(texts(e, at), [['00', '02'], ['10', '12']]);
  e.tableDeleteRow(at, 0, ME, 4);
  assert.deepEqual(texts(e, at), [['10', '12']]);
  e.tableDeleteRow(at, 0, ME, 5);
  assert.equal(e.tableAt(at), undefined);
  assert.equal(e.textContent(0, e.len()), 'x');
});

test('merge concatenates content into the top-left cell and split gives the slots back', () => {
  const { e, at } = table(2, 2);
  const end = e.tableMergeCells(at, 0, 0, 1, 1, ME, 3);
  assert.ok(end >= 0);
  assert.deepEqual(texts(e, at), [['00|01|10|11', null], [null, null]]);
  const anchor = e.tableAt(at).cells[0];
  assert.deepEqual([anchor.rowspan, anchor.colspan], [2, 2]);
  assert.deepEqual(e.blockAttrs(anchor.index), { colspan: '2', rowspan: '2' });

  e.tableSplitCell(at, 1, 1, ME, 4);
  assert.deepEqual(texts(e, at), [['00|01|10|11', ''], ['', '']]);
  e.undo();
  e.undo();
  assert.deepEqual(texts(e, at), [['00', '01'], ['10', '11']]);
});

test('header row and column widths are table attributes that follow column ops', () => {
  const { e, at } = table(1, 2);
  assert.equal(e.tableSetHeaderRow(at, true, ME, 3), true);
  assert.equal(e.tableSetColumnWidths(at, new Uint32Array([120, 80]), ME, 4), true);
  e.tableInsertColumn(at, 1, true, ME, 5);
  assert.deepEqual(e.tableAt(at).attrs, { colwidths: '120,80,80', headerrow: 'true' });
  assert.equal(e.tableSetHeaderRow(at, false, ME, 6), true);
  assert.equal(e.tableAt(at).attrs.headerrow, undefined);
});

function sync(editor, server, author) {
  for (let i = 0; i < 8; i++) {
    for (const batch of server.changesSince(editor.collabVersion())) {
      editor.collabReceive(batch, batch.author === author, []);
    }
    const s = editor.collabSendable();
    if (!s) return;
    server.tryReceive(s.version, s.batch);
  }
}

test('two clients inserting a row and a column at once converge on a valid table', () => {
  const server = new TpwServer();
  const { e: a, at } = table(2, 2, 1);
  sync(a, server, 1);
  const b = new TpwEditor();
  b.load('x', 1);
  sync(b, server, 2);
  assert.equal(a.docHash(), b.docHash());

  a.tableInsertColumn(at, 1, true, 1, 10);
  b.tableInsertRow(at, 1, true, 2, 10);
  sync(a, server, 1);
  sync(b, server, 2);
  sync(a, server, 1);

  assert.equal(a.docHash(), b.docHash());
  assert.ok(a.tablesValid() && b.tablesValid());
  const g = a.tableAt(at);
  assert.deepEqual([g.rows.length, g.width], [3, 3]);
});

test('a malformed remote batch throws and changes nothing', () => {
  const { e } = table(1, 1);
  const before = e.docHash();
  const len = e.len();
  // Well-formed on the wire, so only the core's check refuses it.
  const pastEnd = { author: 7, changes: [{ replace: { sections: [{ retain: len + 5 }] } }] };
  assert.throws(() => e.collabReceive(pastEnd, false, []), /step 0/);
  const lyingDelete = {
    author: 7,
    changes: [
      {
        replace: {
          sections: [{ replace: { insert: '', deleted: 'zz', deletedSpans: [[2, 7]] } }, { retain: len - 2 }],
        },
      },
    ],
  };
  assert.throws(() => e.collabReceive(lyingDelete, false, []), /step 0/);
  assert.equal(e.docHash(), before);
});

const OPEN = '\ufdd0';
const CLOSE = '\ufdd1';

// `(kind:` for an open token and `)` for a close, around the text.
function dump(e) {
  let ix = 0;
  let s = '';
  for (const ch of e.text(0, e.len())) {
    if (ch === OPEN) s += `(${e.blockKind(ix++)}:`;
    else if (ch === CLOSE) s += ')';
    else s += ch;
  }
  return s;
}

test('insertTable never nests a table in a paragraph, and setBlockKind refuses kinds no peer accepts', () => {
  const e = new TpwEditor();
  e.load('hello world', ME);
  e.collabJoin(0);
  e.insertTable(4, 2, 2, ME, 1);
  const grid = '(11:(12:(13:(0:))(13:(0:)))(12:(13:(0:))(13:(0:))))';
  assert.equal(dump(e), `(0:hel)${grid}(0:lo world)`);
  assert.ok(e.tablesValid());
  assert.deepEqual(e.blocks(0, 1).map((b) => b.text), ['hel']);
  e.undo();
  assert.equal(dump(e), '(0:hello world)');

  const sent = JSON.stringify(e.collabSendable());
  e.setBlockKind(1, 1, 42, ME, 2);
  assert.equal(dump(e), '(0:hello world)');
  assert.equal(JSON.stringify(e.collabSendable()), sent, 'nothing a peer would throw on is queued');
  e.setBlockKind(1, 1, 1, ME, 3);
  for (const container of [11, 12, 13]) {
    e.setBlockKind(1, 1, container, ME, 4);
    assert.equal(dump(e), '(0:hello world)');
    e.setBlockKind(1, 1, 1, ME, 5);
  }
  assert.equal(dump(e), '(1:hello world)');
});

test('the log server and every editor refuse a batch no editor would make', () => {
  const server = new TpwServer();
  const e = new TpwEditor();
  e.load('abc', ME);
  e.collabJoin(0);
  const before = e.docHash();
  const insert = (text) => ({
    author: 7,
    changes: [
      { replace: { sections: [{ retain: 3 }, { replace: { insert: text, deleted: '', deletedSpans: [] } }, { retain: 2 }] } },
    ],
  });
  // 40 nested blocks in one insert: wrong whatever the document.
  const deep = insert(OPEN.repeat(40) + CLOSE.repeat(40));
  assert.throws(() => server.tryReceive(0, deep), /deep/);
  assert.throws(() => e.collabReceive(deep, false, []), /deep/);
  const unknownKind = { author: 7, changes: [{ block: { openPos: 0, kind: 42, prev: 0 } }] };
  assert.throws(() => server.tryReceive(0, unknownKind), /kind 42/);
  assert.equal(server.version(), 0, 'nothing reached the log');

  // A row outside any table depends on the document, which only editors hold.
  const orphanRow = { author: 7, changes: [{ block: { openPos: 0, kind: 12, prev: 0 } }] };
  assert.throws(() => e.collabReceive(orphanRow, false, []), /not directly in a table/);
  assert.equal(e.docHash(), before);

  // What an editor does make goes through both.
  const ok = insert('x');
  assert.equal(server.tryReceive(0, ok), 1);
  e.collabReceive(ok, false, []);
  assert.equal(e.textContent(0, e.len()), 'abxc');
});
