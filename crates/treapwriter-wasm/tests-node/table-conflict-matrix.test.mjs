// Every pair of concurrent ops on one 2x2 table, through the real WASM
// build: after the merge, and again after each side undoes, both editors
// hold the same document, its tables are whole, and nothing sits where no
// view draws it (text or a non-row block straight in a TABLE, a non-cell
// block straight in a ROW).
//
// A ROW holding no cell is not counted when `tablesValid()` passes: that
// is how a cell merged down over the whole row is stored.
//
// Build first:  ./scripts/build-wasm.sh
// Run:          node --test crates/treapwriter-wasm/tests-node/table-conflict-matrix.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { TpwEditor, TpwServer } = require('../pkg-node/treapwriter_wasm.js');

const TABLE = 11;
const ROW = 12;
const CELL = 13;
const MAX_DEPTH = 16;

const [OPEN, CLOSE] = (() => {
  const e = new TpwEditor();
  e.load('a', 0);
  const t = e.text(0, e.len());
  return [t.charCodeAt(0), t.charCodeAt(t.length - 1)];
})();

let clock = 1000;
const now = () => (clock += 10000);

// Positions of every open token, in block order.
function opens(e) {
  const t = e.text(0, e.len());
  const out = [];
  for (let u = 0; u < t.length; u++) if (t.charCodeAt(u) === OPEN) out.push(u);
  return out;
}

// `(kind:` for an open token and `)` for a close, around the text.
function dump(e) {
  const t = e.text(0, e.len());
  let ix = 0;
  let s = '';
  for (let u = 0; u < t.length; u++) {
    const c = t.charCodeAt(u);
    if (c === OPEN) s += `(${e.blockKind(ix++)}:`;
    else if (c === CLOSE) s += ')';
    else s += t[u];
  }
  return s;
}

// What is wrong with the document's structure, as a set of labels.
function violations(e) {
  const t = e.text(0, e.len());
  const bad = new Set();
  const kinds = [];
  const kids = [];
  let ix = 0;
  let deepest = 0;
  for (let u = 0; u < t.length; u++) {
    const c = t.charCodeAt(u);
    const parent = kinds.at(-1);
    if (c === OPEN) {
      const k = e.blockKind(ix++);
      if (parent === TABLE && k !== ROW) bad.add('non-row block in table');
      if (parent === ROW && k !== CELL) bad.add('non-cell block in row');
      if (k === ROW && parent !== TABLE) bad.add('row outside table');
      if (k === CELL && parent !== ROW) bad.add('cell outside row');
      if (k === TABLE && parent !== undefined && parent !== CELL) bad.add('table inside a text block');
      if (kids.length) kids[kids.length - 1]++;
      kinds.push(k);
      kids.push(0);
      deepest = Math.max(deepest, kinds.length);
    } else if (c === CLOSE) {
      if (!kinds.length) {
        bad.add('unbalanced');
        continue;
      }
      const k = kinds.pop();
      const n = kids.pop();
      if (k === TABLE && n === 0) bad.add('table with no row');
      if (k === CELL && n === 0) bad.add('cell with no block');
    } else if (parent === TABLE || parent === ROW) {
      bad.add('text straight in a table or row');
    } else if (parent === CELL) {
      bad.add('text straight in a cell');
    } else if (parent === undefined) {
      bad.add('text outside every block');
    }
  }
  if (kinds.length) bad.add('unbalanced');
  if (deepest > MAX_DEPTH) bad.add('too deep');
  if (!e.tablesValid()) bad.add('tablesValid() is false');
  return bad;
}

// Two editors on one server. `sync` lets the first one in first, so the
// second is always the one that rebases and repairs.
function pair(text) {
  const server = new TpwServer();
  const editors = [0, 1].map(() => {
    const e = new TpwEditor();
    e.load(text, 0);
    e.collabJoin(0);
    return e;
  });
  const pull = (e) => {
    for (const batch of server.changesSince(e.collabVersion())) e.collabReceive(batch, false, []);
  };
  const push = (e) => {
    const s = e.collabSendable();
    if (s && server.tryReceive(s.version, s.batch) >= 0) e.collabReceive(s.batch, true, []);
  };
  const sync = () => {
    for (let round = 0; round < 20; round++) {
      let sent = false;
      for (const e of editors) {
        pull(e);
        if (e.collabSendable()) {
          push(e);
          sent = true;
        }
      }
      if (!sent) break;
    }
    for (const e of editors) pull(e);
  };
  return { editors, sync };
}

const at = (e, s, off = 0) => {
  const p = e.text(0, e.len()).indexOf(s);
  assert.ok(p >= 0, `no ${s} in ${dump(e)}`);
  return p + off;
};
const tablePos = (e) => opens(e).find((_, ix) => e.blockKind(ix) === TABLE);
const type = (e, pos, text, author) => e.applyEdit(pos, pos, text, author, now(), null);

// "one", a 2x2 table reading W X / Y Z, "two"; both editors in step.
function fixture() {
  const net = pair('one\ntwo');
  const [a] = net.editors;
  a.insertTable(at(a, 'two') - 1, 2, 2, 1, now());
  const cells = opens(a).filter((_, ix) => a.blockKind(ix) === CELL);
  for (let i = 3; i >= 0; i--) type(a, cells[i] + 2, 'WXYZ'[i], 1);
  net.sync();
  return net;
}

const TYPED = 'typed';
const OPS = {
  typeW: (e, a) => type(e, at(e, 'W', 1), TYPED, a),
  enterW: (e, a) => type(e, at(e, 'W', 1), '\n', a),
  typeZ: (e, a) => type(e, at(e, 'Z', 1), TYPED, a),
  row0above: (e, a) => e.tableInsertRow(tablePos(e), 0, false, a, now()),
  row0below: (e, a) => e.tableInsertRow(tablePos(e), 0, true, a, now()),
  delrow0: (e, a) => e.tableDeleteRow(tablePos(e), 0, a, now()),
  delrow1: (e, a) => e.tableDeleteRow(tablePos(e), 1, a, now()),
  col0right: (e, a) => e.tableInsertColumn(tablePos(e), 0, true, a, now()),
  delcol0: (e, a) => e.tableDeleteColumn(tablePos(e), 0, a, now()),
  delcol1: (e, a) => e.tableDeleteColumn(tablePos(e), 1, a, now()),
  mergerow0: (e, a) => e.tableMergeCells(tablePos(e), 0, 0, 0, 1, a, now()),
  mergecol0: (e, a) => e.tableMergeCells(tablePos(e), 0, 0, 1, 0, a, now()),
  mergeall: (e, a) => e.tableMergeCells(tablePos(e), 0, 0, 1, 1, a, now()),
  deltable: (e, a) => e.tableDelete(tablePos(e), a, now()),
};
const types = (name) => name.startsWith('type');
const count = (e, s) => e.textContent(0, e.len()).split(s).length - 1;

// Runs `first` on one editor and `second` on the other at once, then each
// side's undo, and returns what broke at each stage.
function race(net, first, second, firstName, secondName) {
  const [a, b] = net.editors;
  const failures = [];
  const stage = (label, typedLeft) => {
    net.sync();
    const bad = violations(a);
    if (a.docHash() !== b.docHash()) bad.add('the editors differ');
    if (count(a, TYPED) < typedLeft) bad.add(`typed text lost (${count(a, TYPED)} of ${typedLeft})`);
    if (bad.size) failures.push(`${label}: ${[...bad].join(', ')} => ${dump(a)}`);
  };
  first(a, 1);
  second(b, 2);
  stage('merge', types(firstName) + types(secondName));
  a.undo();
  stage('first undoes', +types(secondName));
  b.undo();
  stage('both undo', 0);
  return failures;
}

test('all 14x14 concurrent op pairs on a 2x2 table leave a whole table, also after each undo', () => {
  const broken = [];
  let pairs = 0;
  for (const [na, fa] of Object.entries(OPS)) {
    for (const [nb, fb] of Object.entries(OPS)) {
      pairs++;
      let failures;
      try {
        failures = race(fixture(), fa, fb, na, nb);
      } catch (err) {
        failures = [`threw ${err.message}`];
      }
      if (failures.length) broken.push(`${na} x ${nb}\n    ${failures.join('\n    ')}`);
    }
  }
  assert.equal(pairs, 196);
  assert.equal(broken.length, 0, `${broken.length} of ${pairs} pairs broke:\n  ${broken.join('\n  ')}`);
});

test('splitting a merged cell against every other op leaves a whole table', () => {
  // Row 0 starts merged into one cell, so there is something to split.
  const merged = () => {
    const net = fixture();
    const [a] = net.editors;
    a.tableMergeCells(tablePos(a), 0, 0, 0, 1, 1, now());
    net.sync();
    return net;
  };
  const split = (e, a) => e.tableSplitCell(tablePos(e), 0, 0, a, now());
  const broken = [];
  for (const [name, op] of Object.entries(OPS)) {
    for (const [first, second, na, nb] of [[split, op, 'split', name], [op, split, name, 'split']]) {
      let failures;
      try {
        failures = race(merged(), first, second, na, nb);
      } catch (err) {
        failures = [`threw ${err.message}`];
      }
      if (failures.length) broken.push(`${na} x ${nb}\n    ${failures.join('\n    ')}`);
    }
  }
  assert.equal(broken.length, 0, `${broken.length} pairs broke:\n  ${broken.join('\n  ')}`);
});
