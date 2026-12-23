// Integration test: undo and redo while peers edit, through the real WASM
// build. Each scenario runs two or three editors against one WgServer and
// checks that they converge and that undo takes back what its own edit did,
// no more and no less.
//
// Build first:  wasm-pack build crates/wordgard-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/wordgard-wasm/tests-node/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WgEditor, WgServer } = require('../pkg-node/wordgard_wasm.js');

const OPEN = 0xfdd0;
const CLOSE = 0xfdd1;
const TABLE = 11;
const ROW = 12;
const CELL = 13;

const now = (() => { let t = 1000; return () => (t += 10000); })();

// The document as nested blocks: "(kind:text)" per block.
function raw(e) {
  const t = e.text(0, e.len());
  let s = '';
  let i = 0;
  for (let u = 0; u < t.length; u++) {
    const c = t.charCodeAt(u);
    if (c === OPEN) s += `(${e.blockKind(i++)}:`;
    else if (c === CLOSE) s += ')';
    else s += t[u];
  }
  return s;
}

function opens(e) {
  const t = e.text(0, e.len());
  const out = [];
  for (let u = 0; u < t.length; u++) if (t.charCodeAt(u) === OPEN) out.push(u);
  return out;
}

// `n` editors on `text` and their server. sync() runs everyone to
// quiescence and fails the test if they end up different.
function peers(text, n = 2) {
  const s = new WgServer();
  const es = [];
  for (let i = 0; i < n; i++) {
    const e = new WgEditor();
    e.load(text, 0);
    e.collabJoin(0);
    es.push(e);
  }
  const net = {
    es,
    pull(i) {
      for (const b of s.changesSince(es[i].collabVersion())) es[i].collabReceive(b, false, []);
    },
    push(i) {
      const x = es[i].collabSendable();
      if (!x) return;
      if (s.tryReceive(x.version, x.batch) >= 0) es[i].collabReceive(x.batch, true, []);
    },
    sync(label = '') {
      for (let round = 0; round < 20; round++) {
        let any = false;
        for (let i = 0; i < n; i++) {
          net.pull(i);
          if (es[i].collabSendable()) {
            net.push(i);
            any = true;
          }
        }
        if (!any) break;
      }
      for (let i = 0; i < n; i++) net.pull(i);
      const hashes = new Set(es.map((e) => e.docHash()));
      assert.equal(hashes.size, 1, `diverged ${label}: ${es.map(raw).join(' | ')}`);
      for (const e of es) assert.ok(e.tablesValid(), `ragged table ${label}: ${raw(e)}`);
      return raw(es[0]);
    },
  };
  return net;
}

const at = (e, str, off = 0) => {
  const p = e.text(0, e.len()).indexOf(str);
  assert.ok(p >= 0, `no ${str}`);
  return p + off;
};
const ins = (e, p, t, a) => e.applyEdit(p, p, t, a, now());
const del = (e, from, to, a) => e.applyEdit(from, to, '', a, now());

// A 2x2 table between "bef" and "aft" holding A, B, C, D.
function withTable() {
  const n = peers('bef\naft');
  const a = n.es[0];
  a.insertTable(at(a, 'aft') - 1, 2, 2, 1, now());
  for (let i = 3; i >= 0; i--) {
    const cells = opens(a).filter((_, ix) => a.blockKind(ix) === CELL);
    ins(a, cells[i] + 2, 'ABCD'[i], 1);
  }
  n.sync();
  return n;
}
const tableOf = (e) => opens(e).find((_, ix) => e.blockKind(ix) === TABLE);
const TABLE_BASE = '(0:bef)(11:(12:(13:(0:A))(13:(0:B)))(12:(13:(0:C))(13:(0:D))))(0:aft)';

// ---------------------------------------------------------------------------
// Both peers delete the same thing
// ---------------------------------------------------------------------------

test('text both peers deleted comes back with the first undo, and once', () => {
  for (const first of [0, 1]) {
    const n = peers('hello \u{1F600}world');
    n.es.forEach((e, i) => del(e, at(e, ' \u{1F600}world'), at(e, ' \u{1F600}world', 8), i + 1));
    assert.equal(n.sync(), '(0:hello)');
    n.es[first].undo();
    assert.equal(n.sync(), '(0:hello \u{1F600}world)');
    // The other's delete is taken back with it.
    const other = n.es[1 - first];
    assert.equal(other.canUndo(), false);
    assert.equal(other.undo(), -1);
    assert.equal(n.sync(), '(0:hello \u{1F600}world)');
  }
});

test('overlapping deletes restore each character once', () => {
  const n = peers('abcdefgh');
  const [a, b] = n.es;
  del(a, at(a, 'bcde'), at(a, 'bcde', 4), 1);
  del(b, at(b, 'defg'), at(b, 'defg', 4), 2);
  assert.equal(n.sync(), '(0:ah)');
  a.undo();
  assert.equal(n.sync(), '(0:abcdeh)');
  b.undo();
  assert.equal(n.sync(), '(0:abcdefgh)');
});

test('a block both peers deleted comes back once', () => {
  const n = peers('abc\ndef\nghi');
  const [a, b] = n.es;
  const p = at(a, 'def');
  del(a, p - 1, p + 4, 1);
  del(b, p - 1, p + 4, 2);
  assert.equal(n.sync(), '(0:abc)(0:ghi)');
  a.undo();
  n.sync();
  b.undo();
  assert.equal(n.sync(), '(0:abc)(0:def)(0:ghi)');
});

test('a join both peers made comes apart once', () => {
  const n = peers('abc\ndef');
  const [a, b] = n.es;
  const p = at(a, 'def');
  del(a, p - 2, p, 1);
  del(b, p - 2, p, 2);
  assert.equal(n.sync(), '(0:abcdef)');
  a.undo();
  assert.equal(n.sync(), '(0:abc)(0:def)');
  b.undo();
  assert.equal(n.sync(), '(0:abc)(0:def)');
});

test('a delete undone, or undone and redone, before a peer\'s delete of the same text arrives', () => {
  for (const redo of [false, true]) {
    const n = peers('hello world');
    const [a, b] = n.es;
    del(a, at(a, ' world'), at(a, ' world', 6), 1);
    a.undo();
    if (redo) a.redo();
    del(b, at(b, ' world'), at(b, ' world', 6), 2);
    n.push(1);
    assert.equal(n.sync(), '(0:hello)');
    if (redo) {
      // Both have deleted it, and either undo brings it back.
      a.undo();
      assert.equal(n.sync(), '(0:hello world)');
      assert.equal(b.undo(), -1);
    } else {
      // A's steps came to nothing between them, and B's delete stands.
      assert.equal(a.canRedo(), false);
      assert.equal(a.undo(), -1);
      b.undo();
    }
    assert.equal(n.sync(), '(0:hello world)');
  }
});

test('a table row both peers deleted comes back once', () => {
  for (const row of [0, 1]) {
    const n = withTable();
    const [a, b] = n.es;
    const before = a.docHash();
    a.tableDeleteRow(tableOf(a), row, 1, now());
    b.tableDeleteRow(tableOf(b), row, 2, now());
    n.sync(`row ${row}`);
    assert.equal(a.tableAt(tableOf(a)).rows.length, 1);
    a.undo();
    assert.equal(n.sync(), TABLE_BASE);
    b.undo();
    assert.equal(n.sync(), TABLE_BASE);
    assert.equal(a.docHash(), before);
    assert.equal(b.docHash(), before);
  }
});

// ---------------------------------------------------------------------------
// Undo next to a peer's edit
// ---------------------------------------------------------------------------

test('undo and redo of a split leave a peer\'s typing in the block alone', () => {
  const n = peers('hello world');
  const [a, b] = n.es;
  ins(a, at(a, ' world'), '\n', 1);
  ins(b, at(b, 'world', 5), '!!', 2);
  assert.equal(n.sync(), '(0:hello)(0: world!!)');
  a.undo();
  assert.equal(n.sync(), '(0:hello world!!)');
  a.redo();
  assert.equal(n.sync(), '(0:hello)(0: world!!)');
  b.undo();
  assert.equal(n.sync(), '(0:hello)(0: world)');
});

test('two splits of one block undo one at a time', () => {
  for (const [pa, pb, both, afterA] of [
    ['c', 'e', '(0:ab)(0:cd)(0:ef)', '(0:abcd)(0:ef)'],
    ['d', 'd', '(0:abc)(0:)(0:def)', '(0:abc)(0:def)'],
  ]) {
    const n = peers('abcdef');
    const [a, b] = n.es;
    ins(a, at(a, pa), '\n', 1);
    ins(b, at(b, pb), '\n', 2);
    assert.equal(n.sync(), both);
    a.undo();
    assert.equal(n.sync(), afterA);
    b.undo();
    assert.equal(n.sync(), '(0:abcdef)');
  }
});

test('undoing a join keeps what a peer typed or split meanwhile', () => {
  let n = peers('abc\ndef');
  let [a, b] = n.es;
  let p = at(a, 'def');
  del(a, p - 2, p, 1);
  ins(b, at(b, 'def'), 'X', 2);
  assert.equal(n.sync(), '(0:abcXdef)');
  a.undo();
  assert.equal(n.sync(), '(0:abcX)(0:def)');

  n = peers('abc\ndef');
  [a, b] = n.es;
  p = at(a, 'def');
  del(a, p - 2, p, 1);
  ins(b, at(b, 'ef'), '\n', 2);
  assert.equal(n.sync(), '(0:abcd)(0:ef)');
  a.undo();
  assert.equal(n.sync(), '(0:abc)(0:d)(0:ef)');
});

test('undoing a delete a peer typed into brings the text back beside the typing', () => {
  let n = peers('abc\ndef\nghi');
  let [a, b] = n.es;
  const p = at(a, 'def');
  del(a, p - 1, p + 4, 1);
  ins(b, at(b, 'ef'), 'X', 2);
  assert.equal(n.sync(), '(0:abc)(0:X)(0:ghi)');
  a.undo();
  assert.equal(n.sync(), '(0:abc)(0:X)(0:def)(0:ghi)');

  n = peers('hello world');
  [a, b] = n.es;
  del(a, at(a, 'ello'), at(a, 'rld'), 1);
  ins(b, at(b, ' world'), 'ZZ', 2);
  assert.equal(n.sync(), '(0:hZZrld)');
  a.undo();
  assert.equal(n.sync(), '(0:hZZello world)');
});

test('undo of a delete over several blocks restores every character once and the kinds', () => {
  let n = peers('abc\ndef\nghi');
  let [a, b] = n.es;
  del(a, at(a, 'bc'), at(a, 'hi'), 1);
  ins(b, at(b, 'ef'), '\n', 2);
  assert.equal(n.sync(), '(0:a)(0:hi)');
  a.undo();
  const text = n.sync().replace(/[^a-z]/g, '');
  assert.equal(text, 'abcdefghi');

  n = peers('abc\ndef\nghi');
  [a, b] = n.es;
  a.setBlockKind(at(a, 'def'), at(a, 'def'), 1, 1, now());
  a.setBlockKind(at(a, 'ghi'), at(a, 'ghi'), 9, 1, now());
  n.sync();
  del(a, at(a, 'bc'), at(a, 'hi'), 1);
  assert.equal(raw(a), '(0:ahi)');
  a.undo();
  assert.equal(n.sync(), '(0:abc)(1:def)(9:ghi)');
  a.redo();
  assert.equal(n.sync(), '(0:ahi)');

  // A peer's heading on the deleted blocks does not stop the undo.
  n = peers('abc\ndef\nghi');
  [a, b] = n.es;
  del(a, at(a, 'bc'), at(a, 'hi'), 1);
  b.setBlockKind(at(b, 'ghi'), at(b, 'ghi'), 1, 2, now());
  assert.equal(n.sync(), '(0:ahi)');
  a.undo();
  assert.equal(n.sync().replace(/[^a-z]/g, ''), 'abcdefghi');
});

test('an undo whose text a peer deleted is skipped', () => {
  const n = peers('one\ntwo\nthree');
  const [a, b] = n.es;
  ins(a, at(a, 'one', 3), 'A', 1);
  ins(a, at(a, 'two', 3), 'B', 1);
  n.sync();
  const p = at(b, 'twoB');
  del(b, p - 1, p + 5, 2);
  assert.equal(n.sync(), '(0:oneA)(0:three)');
  // The entry for B is gone, so one press reaches A.
  assert.notEqual(a.undo(), -1);
  assert.equal(n.sync(), '(0:one)(0:three)');
  assert.equal(a.undo(), -1);
});

test('redo and undo of a replace land around a peer\'s text', () => {
  let n = peers('one\ntwo');
  let [a, b] = n.es;
  ins(a, at(a, 'one', 3), 'AAA', 1);
  n.sync();
  a.undo();
  n.sync();
  ins(b, at(b, 'one'), 'BBB', 2);
  n.sync();
  a.redo();
  assert.equal(n.sync(), '(0:BBBoneAAA)(0:two)');

  n = peers('hello world');
  [a, b] = n.es;
  a.applyEdit(at(a, 'world'), at(a, 'world', 5), 'there', 1, now());
  ins(b, at(b, 'world', 2), 'Q', 2);
  assert.equal(n.sync(), '(0:hello thereQ)');
  a.undo();
  assert.equal(n.sync(), '(0:hello worldQ)');
});

test('an open undo group survives a remote batch', () => {
  const n = peers('hello world');
  const [a, b] = n.es;
  a.beginUndoGroup();
  ins(a, 3, 'X', 1);
  ins(b, 1, 'RRR', 2);
  n.push(1);
  n.pull(0);
  ins(a, at(a, 'X', 1), 'Y', 1);
  a.endUndoGroup();
  assert.equal(n.sync(), '(0:RRRheXYllo world)');
  a.undo();
  assert.equal(n.sync(), '(0:RRRhello world)');
});

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

test('a row insert and a column insert undo back to the table they started from', () => {
  const n = withTable();
  const [a, b] = n.es;
  a.tableInsertRow(tableOf(a), 0, true, 1, now());
  b.tableInsertColumn(tableOf(b), 0, true, 2, now());
  n.sync('insert');
  assert.deepEqual(a.tableAt(tableOf(a)).rows.map((r) => r.cells.length), [3, 3, 3]);
  a.undo();
  n.sync('undo a');
  assert.deepEqual(a.tableAt(tableOf(a)).rows.map((r) => r.cells.length), [3, 3]);
  b.undo();
  assert.equal(n.sync('undo b'), TABLE_BASE);
});

test('undoing a row or table delete keeps what a peer did to it', () => {
  let n = withTable();
  let [a, b] = n.es;
  a.tableDeleteRow(tableOf(a), 0, 1, now());
  ins(b, at(b, 'B'), 'xx', 2);
  n.sync('typed into a deleted row');
  a.undo();
  let out = n.sync('undo');
  for (const ch of 'ABCDx') assert.equal(out.split(ch).length - 1, ch === 'x' ? 2 : 1, `${ch} in ${out}`);

  n = withTable();
  [a, b] = n.es;
  a.tableDeleteRow(tableOf(a), 0, 1, now());
  b.tableDeleteColumn(tableOf(b), 0, 2, now());
  assert.equal(n.sync('row and column'), '(0:bef)(11:(12:(13:(0:D))))(0:aft)');
  a.undo();
  n.sync('undo a');
  b.undo();
  out = n.sync('undo b');
  for (const ch of 'ABCD') assert.equal(out.split(ch).length - 1, 1, `${ch} in ${out}`);

  n = withTable();
  [a, b] = n.es;
  a.tableDelete(tableOf(a), 1, now());
  ins(b, at(b, 'B'), 'xx', 2);
  assert.equal(n.sync('typed into a deleted table'), '(0:bef)(0:xx)(0:aft)');
  a.undo();
  assert.equal(n.sync('undo'), `(0:bef)(0:xx)${TABLE_BASE.slice('(0:bef)'.length)}`);

  n = withTable();
  [a, b] = n.es;
  a.tableDelete(tableOf(a), 1, now());
  b.tableInsertRow(tableOf(b), 0, true, 2, now());
  assert.equal(n.sync('row into a deleted table'), '(0:bef)(0:aft)');
  a.undo();
  assert.equal(n.sync('undo'), TABLE_BASE);
});

test('undoing a merge keeps a peer\'s typing and column', () => {
  let n = withTable();
  let [a, b] = n.es;
  a.tableMergeCells(tableOf(a), 0, 0, 0, 1, 1, now());
  ins(b, at(b, 'B', 1), 'yy', 2);
  n.sync('merge and type');
  a.undo();
  let out = n.sync('undo');
  for (const ch of 'ABCD') assert.equal(out.split(ch).length - 1, 1, `${ch} in ${out}`);
  assert.equal(out.split('yy').length - 1, 1, out);

  n = withTable();
  [a, b] = n.es;
  a.tableMergeCells(tableOf(a), 0, 0, 0, 1, 1, now());
  b.tableInsertColumn(tableOf(b), 0, true, 2, now());
  n.sync('merge and column');
  a.undo();
  out = n.sync('undo');
  assert.deepEqual(a.tableAt(tableOf(a)).rows.map((r) => r.cells.length), [3, 3]);
  for (const ch of 'ABCD') assert.equal(out.split(ch).length - 1, 1, `${ch} in ${out}`);
});

test('a split and a table inserted at the same place undo separately', () => {
  const n = peers('abcdef');
  const [a, b] = n.es;
  ins(a, at(a, 'def'), '\n', 1);
  b.insertTable(at(b, 'def'), 1, 1, 2, now());
  assert.equal(n.sync(), '(0:abc)(0:)(11:(12:(13:(0:))))(0:def)');
  a.undo();
  assert.equal(n.sync(), '(0:abc)(11:(12:(13:(0:))))(0:def)');
  b.undo();
  assert.equal(n.sync(), '(0:abcdef)');
});

// ---------------------------------------------------------------------------
// Random runs
// ---------------------------------------------------------------------------

// mulberry32. Not the audit's `seed * 1103515245` generator: in doubles
// that product loses its low bits and the sequence falls into a cycle of a
// few hundred draws, so its 150 storms were a handful of storms repeated.
function prng(seed) {
  let s = seed >>> 0;
  return (n) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

// WG_FUZZ_SCALE=20 runs twenty times as many, from other seeds, for a soak.
const SCALE = Math.max(1, Number(process.env.WG_FUZZ_SCALE) || 1);

// What no view can draw: tokens out of balance, text or a wrong block
// directly in a table or row, a row or cell outside its container.
function broken(e) {
  const t = e.text(0, e.len());
  const stack = [];
  const bad = new Set();
  let ix = 0;
  for (let u = 0; u < t.length; u++) {
    const c = t.charCodeAt(u);
    const parent = stack[stack.length - 1];
    if (c === OPEN) {
      const k = e.blockKind(ix++);
      if (parent === TABLE && k !== ROW) bad.add('non-row block in table');
      if (parent === ROW && k !== CELL) bad.add('non-cell block in row');
      if (k === ROW && parent !== TABLE) bad.add('row outside table');
      if (k === CELL && parent !== ROW) bad.add('cell outside row');
      stack.push(k);
    } else if (c === CLOSE) {
      if (stack.pop() === undefined) bad.add('unbalanced');
    } else if (parent === TABLE || parent === ROW) bad.add('text directly in table or row');
    else if (parent === undefined) bad.add('text outside every block');
  }
  if (stack.length) bad.add('unbalanced');
  if (!e.tablesValid()) bad.add('ragged');
  return [...bad];
}

test('150 three-client storms of typing, deleting, undo and redo converge', () => {
  const r = prng(9 * SCALE);
  for (let it = 0; it < 150 * SCALE; it++) {
    const n = peers('one\ntwo\nthree', 3);
    for (let k = 0; k < 25; k++) {
      const i = r(3);
      const e = n.es[i];
      const q = r(10);
      const len = e.len();
      const p = r(len + 1);
      if (q < 5) e.applyEdit(p, p, 'ab\n'[r(3)], i + 1, now());
      else if (q < 7) e.applyEdit(p, Math.min(len, p + r(5)), '', i + 1, now());
      else if (q < 9) e.undo();
      else e.redo();
      if (r(3) === 0) n.sync(`storm ${it}`);
    }
    n.sync(`storm ${it}`);
    for (const e of n.es) for (let c = 0; c < 60 && e.undo() !== -1; c++);
    n.sync(`storm ${it} after undoing everything`);
    assert.deepEqual(broken(n.es[0]), [], `storm ${it}: ${raw(n.es[0])}`);
  }
});

test('600 two-client runs of text, table, undo and redo ops converge on a drawable doc', () => {
  for (const [seed, mode, runs] of [[1, 'all', 300], [7, 'all', 100], [5, 'text', 100], [3, 'noundo', 100]]) {
    const rnd = prng(seed * SCALE);
    const tables = (e) => opens(e).filter((_, i) => e.blockKind(i) === TABLE);
    const op = (e, author) => {
      const len = e.len();
      const r = rnd(100);
      const ts = tables(e);
      const p = rnd(len + 1);
      if (ts.length && r < 45 && mode !== 'text') {
        const t = ts[rnd(ts.length)];
        const k = rnd(6);
        const i = rnd(3);
        if (k === 0) e.tableInsertRow(t, i, !!rnd(2), author, now());
        else if (k === 1) e.tableDeleteRow(t, i, author, now());
        else if (k === 2) e.tableInsertColumn(t, i, !!rnd(2), author, now());
        else if (k === 3) e.tableDeleteColumn(t, i, author, now());
        else if (k === 4 && mode === 'all') e.tableMergeCells(t, 0, 0, rnd(2), rnd(2), author, now());
        else e.applyEdit(p, p, 't', author, now());
      } else if (r < 70) e.applyEdit(p, p, ['a', 'b', '\u{1F600}'][rnd(3)], author, now());
      else if (r < 80) e.applyEdit(p, p, '\n', author, now());
      else if (r < 92) e.applyEdit(p, Math.min(len, p + rnd(6)), '', author, now());
      else if (r < 95) e.setBlockKind(p, p, rnd(11), author, now());
      else if (mode === 'noundo') return;
      else if (r < 98) e.undo();
      else e.redo();
    };
    for (let it = 0; it < runs * SCALE; it++) {
      const label = `${mode} seed ${seed} run ${it}`;
      const n = peers('one\ntwo\nthree');
      const a = n.es[0];
      if (mode !== 'text') {
        a.insertTable(at(a, 'two') - 1, 2, 2, 1, now());
        const cells = opens(a).filter((_, ix) => a.blockKind(ix) === CELL);
        for (let i = 3; i >= 0; i--) ins(a, cells[i] + 2, 'WXYZ'[i], 1);
      }
      n.sync(label);
      for (let round = 0; round < 4; round++) {
        for (const [i, e] of n.es.entries()) {
          for (let k = 0; k < 1 + rnd(2); k++) op(e, i + 1);
        }
        n.sync(label);
        assert.deepEqual(broken(a), [], `${label}: ${raw(a)}`);
      }
    }
  }
});
