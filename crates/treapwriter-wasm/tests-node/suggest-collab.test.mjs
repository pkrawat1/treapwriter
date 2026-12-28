// Integration test: suggestions (web/src/dom/suggest.js) between peers,
// through the real WASM build. A suggestion is ordinary attributes and its
// accept and reject are ordinary edits, so the core's rebasing is all that
// keeps two people apart; these scenarios check what that leaves when they
// resolve or edit the same suggestion at the same moment.
//
// Build first:  wasm-pack build crates/treapwriter-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/treapwriter-wasm/tests-node/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ModelIndex, fetchRows } from '../../../web/src/dom/model.js';
import {
  insertText, deleteRange, deleteBackward, splitBlock, insertTableAt, toggleMarkRange, setKind,
} from '../../../web/src/dom/commands.js';
import { setMarkAttrIn, clearInline, setAlignIn, toggleList, changeIndent } from '../../../web/src/dom/format-commands.js';
import { changeTable, toggleHeaderRow } from '../../../web/src/dom/table-commands.js';
import { changeImage } from '../../../web/src/dom/image-ui.js';
import { blockChanges } from '../../../web/src/dom/format-changes.js';
import {
  acceptSuggestion, rejectSuggestion, acceptAll, rejectAll, scanSuggestions, summarize, parseSuggestion, blockSuggestions,
} from '../../../web/src/dom/suggest.js';

const require = createRequire(import.meta.url);
const { TpwEditor, TpwServer } = require('../pkg-node/treapwriter_wasm.js');

const IMAGE = '![pixel](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==)';
let clock = 1000;

// `n` editors on `text` and their server. sync() runs everyone to
// quiescence and fails the test if they end up different. It returns what
// `read` says of the document.
function peers(text, n = 2, read = shape) {
  const server = new TpwServer();
  const es = [];
  for (let i = 0; i < n; i++) {
    const e = new TpwEditor();
    e.load(text, 0);
    e.collabJoin(0);
    es.push(e);
  }
  const pull = (i) => {
    for (const b of server.changesSince(es[i].collabVersion())) es[i].collabReceive(b, false, []);
  };
  const sync = (label = '', order = [...es.keys()]) => {
    for (let round = 0; round < 20; round++) {
      let any = false;
      for (const i of order) {
        pull(i);
        const x = es[i].collabSendable();
        if (!x) continue;
        if (server.tryReceive(x.version, x.batch) >= 0) es[i].collabReceive(x.batch, true, []);
        any = true;
      }
      if (!any) break;
    }
    for (let i = 0; i < n; i++) pull(i);
    assert.equal(new Set(es.map((e) => e.docHash())).size, 1, `diverged ${label}: ${es.map((e) => JSON.stringify(read(e))).join(' | ')}`);
    for (const e of es) assert.ok(e.tablesValid(), `ragged table ${label}`);
    return read(es[0]);
  };
  return { es, sync };
}

const leaves = (e) => fetchRows(e, 0, e.blockCount()).filter((r) => r.leaf);
const at = (e, n, off = 0) => leaves(e)[n].start + off;
const end = (e, n) => leaves(e)[n].start + leaves(e)[n].len;

// Each leaf as its text with suggested text in {+ +} and struck text in
// {- -}, behind the op of its own suggestion, plus 'T' per table.
function shape(e) {
  return fetchRows(e, 0, e.blockCount()).filter((r) => r.leaf || r.kind === 11).map((r) => {
    const op = blockSuggestions(r.attrs).map((p) => p.op).join('+');
    if (!r.leaf) return `${op ? `${op}:` : ''}T`;
    let text = '';
    let pos = 0;
    for (const [len, , , attrs] of r.spans) {
      const piece = r.atom ? '' : r.text.slice(pos, pos + len);
      pos += len;
      if (!piece) continue;
      const ins = parseSuggestion(attrs?.ins);
      const del = parseSuggestion(attrs?.del);
      text += del ? `{-${piece}-}` : ins ? `{+${piece}+}` : piece;
    }
    return `${op ? `${op}:` : ''}${r.atom ? 'IMG' : text}`.replace(/\+\}\{\+|-\}\{-/g, '');
  });
}

// Each leaf with its kind, its attributes and the formats of its text, and
// with what is suggested about them but for whose and when.
function looks(e) {
  const plain = (attrs) => Object.entries(attrs ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => (k.startsWith('was-') ? `${k}=${v.split(':').slice(3).join(':')}` : `${k}=${v}`)).join(' ');
  return leaves(e).map((r) => {
    const out = [];
    let pos = 0;
    for (const [len, , marks, attrs] of r.spans) {
      const text = r.text.slice(pos, pos + len);
      pos += len;
      const look = `${marks} ${plain(attrs)}`.trim();
      if (!text) continue;
      if (out.at(-1)?.[1] === look) out.at(-1)[0] += text;
      else out.push([text, look]);
    }
    // One that says nothing changed stays on an image, for no one to see.
    const { 'was-image': size, ...attrs } = r.attrs;
    if (blockChanges(r).some((c) => c.key === 'image')) attrs['was-image'] = size;
    return [`${r.kind} ${plain(attrs)}`.trim(), ...out.map(([text, look]) => (look === '0' ? text : `${text}<${look}>`))];
  });
}

// Each line outside tables, and each row of one as its cells, behind what is
// suggested about it.
function grids(e) {
  const out = [];
  const ops = (attrs) => blockSuggestions(attrs).map((p) => `${p.op}:`).join('');
  for (const r of fetchRows(e, 0, e.blockCount())) {
    if (r.kind === 11) out.push(`${ops(r.attrs)}T`);
    else if (r.kind === 12) out.push(ops(r.attrs));
    else if (r.kind === 13) out[out.length - 1] += `|${ops(r.attrs)}`;
    else if (r.depth) out[out.length - 1] += r.text;
    else out.push(r.text);
  }
  return out;
}

const cellAt = (e, r, c) => e.tableAt(leaves(e).find((x) => x.depth).start).cells.find((x) => x.row === r && x.col === c).pos;
const lines = (context, op, from, to = from) => changeTable(context, op, cellAt(context.editor, 0, 0), from, to);
const TWO_BY_TWO = {
  read: grids,
  doc: 'above\nbelow',
  before: (a) => {
    insertTableAt(edit(a), end(a, 0), 2, 2);
    for (const [r, c, text] of [[1, 1, 'd'], [1, 0, 'c'], [0, 1, 'b'], [0, 0, 'a']]) insertText(edit(a), cellAt(a, r, c), cellAt(a, r, c), text);
  },
  rejected: ['above', 'T', '|a|b', '|c|d', '', 'below'],
};

const TABLE_SEEDS = Number(process.env.TABLE_SEEDS ?? 80);
let ids = 0;
function ctx(e, author, suggesting) {
  const t = clock++;
  const base = { editor: e, index: new ModelIndex(e), author, now: () => t };
  return suggesting ? { ...base, suggest: { author, time: t, newId: () => `s${ids++}` } } : base;
}
const sug = (e, author = 1) => ctx(e, author, true);
const edit = (e, author = 1) => ctx(e, author, false);
const only = (e) => {
  const all = [...summarize(scanSuggestions(e), e).keys()];
  assert.equal(all.length, 1, `one suggestion expected, got ${all}`);
  return all[0];
};

// One suggestion of each kind, made by `a` and known to everyone, with what
// the document is once it is accepted and once it is rejected.
const KINDS = {
  'inserted text': {
    doc: 'hello world\nnext',
    make: (a) => insertText(sug(a), at(a, 0, 5), at(a, 0, 5), ' big'),
    accepted: ['hello big world', 'next'],
    rejected: ['hello world', 'next'],
  },
  'struck text': {
    doc: 'hello world\nnext',
    make: (a) => deleteRange(sug(a), at(a, 0, 5), end(a, 0)),
    accepted: ['hello', 'next'],
    rejected: ['hello world', 'next'],
  },
  'a replacement': {
    doc: 'hello world\nnext',
    make: (a) => insertText(sug(a), at(a, 0, 6), end(a, 0), 'you'),
    accepted: ['hello you', 'next'],
    rejected: ['hello world', 'next'],
  },
  'a new paragraph': {
    doc: 'hello world\nnext',
    make: (a) => splitBlock(sug(a), at(a, 0, 5), at(a, 0, 5)),
    accepted: ['hello', ' world', 'next'],
    rejected: ['hello world', 'next'],
  },
  'a merge': {
    doc: 'hello\nworld\nnext',
    make: (a) => deleteBackward(sug(a), at(a, 1)),
    accepted: ['helloworld', 'next'],
    rejected: ['hello', 'world', 'next'],
  },
  'a range over three blocks': {
    doc: 'first line\nmiddle\nlast line\nnext',
    make: (a) => deleteRange(sug(a), at(a, 0, 6), at(a, 2, 5)),
    accepted: ['first line', 'next'],
    rejected: ['first line', 'middle', 'last line', 'next'],
  },
  'an added table': {
    doc: 'hello\nnext',
    make: (a) => insertTableAt(sug(a), end(a, 0), 2, 2),
    accepted: ['hello', 'T', '', '', '', '', '', 'next'],
    rejected: ['hello', 'next'],
  },
  'a struck image': {
    doc: `hello\n${IMAGE}\nnext`,
    make: (a) => deleteRange(sug(a), at(a, 1), end(a, 1)),
    accepted: ['hello', 'next'],
    rejected: ['hello', 'IMG', 'next'],
  },
  'a struck table with the text around it': {
    doc: 'above\nbelow\nnext',
    before: (a) => insertTableAt(edit(a), end(a, 0), 1, 2),
    make: (a) => deleteRange(sug(a), at(a, 0, 2), leaves(a).find((r) => r.text === 'below').start + 3),
    accepted: ['abow', 'next'],
    rejected: ['above', 'T', '', '', '', 'below', 'next'],
  },
  'an added row': {
    ...TWO_BY_TWO,
    make: (a) => {
      lines(sug(a), 'insertRow', 1);
      const s = sug(a);
      insertText(s, cellAt(a, 1, 0), cellAt(a, 1, 0), 'new');
    },
    accepted: ['above', 'T', '|a|b', '|new|', '|c|d', '', 'below'],
  },
  'a struck row': {
    ...TWO_BY_TWO,
    make: (a) => lines(sug(a), 'deleteRow', 0),
    accepted: ['above', 'T', '|c|d', '', 'below'],
  },
  'an added column': {
    ...TWO_BY_TWO,
    make: (a) => lines(sug(a), 'insertCol', 1),
    accepted: ['above', 'T', '|a||b', '|c||d', '', 'below'],
  },
  'a struck column': {
    ...TWO_BY_TWO,
    make: (a) => lines(sug(a), 'deleteCol', 1),
    accepted: ['above', 'T', '|a', '|c', '', 'below'],
  },
  'a struck table': {
    ...TWO_BY_TWO,
    make: (a) => lines(sug(a), 'deleteTable', 0),
    accepted: ['above', '', 'below'],
  },
  'text made bold': {
    read: looks,
    doc: 'hello world\nnext',
    make: (a) => toggleMarkRange(sug(a), at(a, 0, 6), end(a, 0), 1),
    accepted: [['0', 'hello ', 'world<1>'], ['0', 'next']],
    rejected: [['0', 'hello world'], ['0', 'next']],
  },
  'mixed text made plain': {
    read: looks,
    doc: 'hello world\nnext',
    before: (a) => {
      toggleMarkRange(edit(a), at(a, 0, 2), at(a, 0, 7), 1);
      setMarkAttrIn(edit(a), at(a, 0, 4), end(a, 1), 'color', 'red');
      setMarkAttrIn(edit(a), at(a, 0, 6), end(a, 0), 'link', 'https://a.example/');
    },
    make: (a) => clearInline(sug(a), at(a, 0), end(a, 1)),
    // A link is no format to clear.
    accepted: [['0', 'hello ', 'world<0 link=https://a.example/>'], ['0', 'next']],
    rejected: [['0', 'he', 'll<1>', 'o <1 color=red>', 'w<1 color=red link=https://a.example/>', 'orld<0 color=red link=https://a.example/>'], ['0', 'next<0 color=red>']],
  },
  'a line made a centred heading': {
    read: looks,
    doc: 'hello world\nnext',
    make: (a) => {
      setKind(sug(a), at(a, 0), at(a, 0), 1);
      setAlignIn(sug(a), at(a, 0), at(a, 0), 'center');
    },
    accepted: [['1 align=center', 'hello world'], ['0', 'next']],
    rejected: [['0', 'hello world'], ['0', 'next']],
  },
  'lines made a list': {
    read: looks,
    doc: 'one\ntwo\nthree',
    make: (a) => toggleList(sug(a), at(a, 0), end(a, 1), 9),
    accepted: [['9', 'one'], ['9', 'two'], ['0', 'three']],
    rejected: [['0', 'one'], ['0', 'two'], ['0', 'three']],
  },
  'an image made smaller': {
    read: looks,
    doc: 'one\n![cat](https://a.example/c.png)\ntwo',
    make: (a) => changeImage(sug(a), leaves(a)[1], { width: 80 }),
    accepted: [['0', 'one'], ['0', '![cat](https://a.example/c.png =80)'], ['0', 'two']],
    rejected: [['0', 'one'], ['0', '![cat](https://a.example/c.png)'], ['0', 'two']],
  },
};

function scenario(kind) {
  const k = KINDS[kind];
  const net = peers(k.doc, 2, k.read);
  const [a, b] = net.es;
  if (k.before) {
    k.before(a);
    net.sync('before');
  }
  k.make(a);
  net.sync('suggested');
  return { k, net, a, b, id: only(a) };
}

for (const kind of Object.keys(KINDS)) {
  for (const accept of [true, false]) {
    const [first, second] = accept ? ['accepted', 'rejected'] : ['rejected', 'accepted'];
    test(`${kind}: ${first} here and ${second} there at the same moment, the first to reach the server stands`, () => {
      const { k, net, a, b, id } = scenario(kind);
      const suggested = (k.read ?? shape)(a);
      const entries = b.undoStep();
      (accept ? acceptSuggestion : rejectSuggestion)(edit(a, 1), id);
      (accept ? rejectSuggestion : acceptSuggestion)(edit(b, 2), id);
      assert.deepEqual(net.sync('opposite answers'), k[first]);
      assert.equal(scanSuggestions(a).length, 0);
      // Whether the second answer is taken back or has nothing left to do,
      // there is nothing of it to undo or redo.
      while (b.undoStep() !== entries) assert.notEqual(b.undo(), -1);
      assert.deepEqual(net.sync('the second answer undone'), k[first]);
      assert.notEqual(a.undo(), -1);
      assert.deepEqual(net.sync('the first answer undone'), suggested);
    });
  }

  test(`${kind}: accepted by two people at once is accepted once`, () => {
    const { k, net, a, b, id } = scenario(kind);
    acceptSuggestion(edit(a, 1), id);
    acceptSuggestion(edit(b, 2), id);
    assert.deepEqual(net.sync('accept twice'), k.accepted);
  });

  test(`${kind}: rejected by two people at once is rejected once`, () => {
    const { k, net, a, b, id } = scenario(kind);
    rejectSuggestion(edit(a, 1), id);
    rejectSuggestion(edit(b, 2), id);
    assert.deepEqual(net.sync('reject twice'), k.rejected);
  });

  test(`${kind}: undo of an accept brings the suggestion back for everyone`, () => {
    const { net, a, b, id } = scenario(kind);
    const suggested = net.sync();
    acceptSuggestion(edit(b, 2), id);
    net.sync('accepted');
    assert.notEqual(b.undo(), -1);
    assert.deepEqual(net.sync('accept undone'), suggested);
    assert.equal(only(a), id);
  });
}

test('suggesting while a peer types in the same paragraph converges, and resolving leaves the peer\'s text alone', () => {
  for (const accept of [true, false]) {
    const net = peers('hello world\nnext');
    const [a, b] = net.es;
    insertText(sug(a, 1), at(a, 0, 5), at(a, 0, 5), ',');
    insertText(edit(b, 2), at(b, 0, 0), at(b, 0, 0), 'Oh ');
    deleteRange(sug(a, 1), at(a, 0, 7), at(a, 0, 12));
    insertText(edit(b, 2), end(b, 0), end(b, 0), '!');
    insertText(edit(b, 2), at(b, 0, 12), at(b, 0, 12), 'big ');
    assert.deepEqual(net.sync('typed beside'), ['Oh hello{+,+} {-wor-}big {-ld-}!', 'next']);
    (accept ? acceptAll : rejectAll)(edit(a, 1));
    insertText(edit(b, 2), end(b, 1), end(b, 1), '?');
    assert.deepEqual(net.sync('resolved'), [accept ? 'Oh hello, big !' : 'Oh hello worbig ld!', 'next?']);
  }
});

test('a peer types inside suggested text while it is accepted or rejected', () => {
  const net = peers('hello world');
  const [a, b] = net.es;
  insertText(sug(a, 1), at(a, 0, 5), at(a, 0, 5), ' big');
  net.sync();
  const id = only(a);
  // Edit mode inside someone's suggestion carries the suggestion on.
  insertText(edit(b, 2), at(b, 0, 7), at(b, 0, 7), 'XY');
  acceptSuggestion(edit(a, 1), id);
  assert.deepEqual(net.sync('typed into an accepted suggestion'), ['hello b{+XY+}ig world']);
  rejectSuggestion(edit(a, 1), id);
  insertText(edit(b, 2), at(b, 0, 8), at(b, 0, 8), 'Z');
  // What arrived after the reject is nobody's suggestion any more, so it
  // stays: a peer's letter is never thrown away unseen.
  assert.deepEqual(net.sync('typed into a rejected suggestion'), ['hello b{+Z+}ig world']);
});

test('two people strike the same words: the later mark wins and the text stays struck', () => {
  const net = peers('hello big world');
  const [a, b] = net.es;
  deleteRange(sug(a, 1), at(a, 0, 6), at(a, 0, 10));
  deleteRange(sug(b, 2), at(b, 0, 4), at(b, 0, 9));
  assert.deepEqual(net.sync('struck twice'), ['hell{-o big -}world']);
  const all = [...summarize(scanSuggestions(a), a).values()];
  assert.deepEqual(all.map((s) => s.del).sort(), [' ', 'o big'].sort());
  rejectAll(edit(a, 1));
  assert.deepEqual(net.sync(), ['hello big world']);
});

test('two people press Enter and Backspace around the same paragraph in suggest mode', () => {
  const net = peers('one\ntwo\nthree');
  const [a, b] = net.es;
  deleteBackward(sug(a, 1), at(a, 1));
  splitBlock(sug(b, 2), at(b, 1, 1), at(b, 1, 1));
  assert.deepEqual(net.sync('join against split'), ['one', 'join:t', 'split:wo', 'three']);
  acceptAll(edit(a, 1));
  rejectAll(edit(b, 2));
  const got = net.sync('all accepted against all rejected');
  assert.equal(scanSuggestions(a).length, 0);
  assert.equal(got.join(''), 'onetwothree');
  assert.ok(got.length >= 2 && got.length <= 3, JSON.stringify(got));
});

test('a peer deletes the block a suggested merge is on, and accepting does not join its neighbours', () => {
  const net = peers('one\ntwo\nthree');
  const [a, b] = net.es;
  deleteBackward(sug(a, 1), at(a, 1));
  net.sync();
  const id = only(a);
  // The whole second paragraph goes, boundary and all, while it is accepted.
  deleteRange(edit(b, 2), end(b, 0), end(b, 1));
  acceptSuggestion(edit(a, 1), id);
  assert.deepEqual(net.sync('deleted under an accept'), ['one', 'three']);
});

test('an "accept all" that meets one rejected suggestion says which others to accept again', () => {
  const net = peers('one\ntwo\nthree');
  const [a, b] = net.es;
  insertText(sug(b, 2), at(b, 0), end(b, 0), 'uno');
  insertText(sug(b, 2), at(b, 1), end(b, 1), 'dos');
  insertText(sug(b, 2), end(b, 2), end(b, 2), '!');
  net.sync();
  const [, second] = summarize(scanSuggestions(a), a).keys();
  rejectSuggestion(edit(a, 1), second);
  acceptAll(edit(b, 2));
  net.sync();
  const left = b.takeUnanswered();
  assert.deepEqual(left.map((x) => x.accept), [true, true]);
  for (const { suggestion } of left) acceptSuggestion(edit(b, 2), suggestion);
  assert.deepEqual(net.sync(), ['uno', 'two', 'three!']);
});

test('two people change the format of the same words at once', () => {
  const [RED, BLUE] = ['red', 'blue'];
  const cards = (e) => [...summarize(scanSuggestions(e), e).values()].map((s) => [s.author, ...s.formats.map((f) => `${f.key} ${f.was} > ${f.now}`)]);
  // Different formats are two suggestions, each answered on its own.
  const net = peers('hello world', 2, looks);
  const [a, b] = net.es;
  toggleMarkRange(sug(a, 1), at(a, 0, 0), at(a, 0, 8), 1);
  setMarkAttrIn(sug(b, 2), at(b, 0, 4), end(b, 0), 'color', RED);
  net.sync('two formats');
  assert.deepEqual(cards(a), [[1, 'bold null > 1'], [2, 'color null > red']]);
  rejectSuggestion(edit(a, 1), [...summarize(scanSuggestions(a), a).keys()][0]);
  net.sync('one rejected');
  assert.deepEqual(cards(b), [[2, 'color null > red']]);
  rejectAll(edit(b, 2));
  assert.deepEqual(net.sync('both rejected'), [['0', 'hello world']]);
  // Of the same format one stands, and rejecting it gives what stood before
  // either of them.
  setMarkAttrIn(edit(a, 1), at(a, 0), end(a, 0), 'color', 'green');
  net.sync('green');
  setMarkAttrIn(sug(a, 1), at(a, 0), end(a, 0), 'color', RED);
  setMarkAttrIn(sug(b, 2), at(b, 0), end(b, 0), 'color', BLUE);
  net.sync('two colours');
  assert.equal(cards(a).length, 1);
  rejectAll(edit(b, 2));
  assert.deepEqual(net.sync('rejected'), [['0', 'hello world<0 color=green>']]);
});

test('a suggestion is answered as someone else changes its format again: what they made it is still to answer', () => {
  const [BOLD, RED, BLUE] = [1, 'red', 'blue'];
  const cards = (e) => [...summarize(scanSuggestions(e), e).values()];
  const image = (e, who, width) => changeImage(sug(e, who), leaves(e)[1], { width });
  for (const accept of [true, false]) {
    const net = peers(`one two\n${IMAGE}`, 3, looks);
    const [a, b, c] = net.es;
    const before = net.sync('loaded');
    toggleMarkRange(sug(c, 3), at(c, 0), end(c, 0), BOLD);
    setMarkAttrIn(sug(c, 3), at(c, 0), end(c, 0), 'color', RED);
    image(c, 3, 120);
    net.sync('suggested');
    setMarkAttrIn(sug(a, 1), at(a, 0), at(a, 0, 3), 'color', BLUE);
    image(a, 1, 80);
    for (const { id } of cards(b)) (accept ? acceptSuggestion : rejectSuggestion)(edit(b, 2), id);
    net.sync('answered');
    // As the view does when it hears of a peer's edits.
    for (const { suggestion } of b.takeUnanswered()) (accept ? acceptSuggestion : rejectSuggestion)(edit(b, 2), suggestion);
    const rest = net.sync('the rest answered');
    assert.deepEqual(new Set(cards(a).map((s) => s.author)), new Set([1]), 'only the new ones are left');
    assert.equal(cards(a).length, 2, `the colour and the size, accept: ${accept}`);
    assert.match(leaves(a)[1].text, / =80\)$/);
    assert.equal(leaves(a)[0].spans[0][2], accept ? BOLD : 0);
    rejectAll(edit(b, 2));
    const left = net.sync('all rejected');
    assert.notDeepEqual(left, rest);
    if (!accept) assert.deepEqual(left, before);
  }
});

// The size of an image is in its text and what it was on its block, so the two
// can part where an edit someone makes at once is about one of them.
for (const [what, theirs] of [
  ['undoes a resize of it', (e) => e.undo()],
  ['puts a line in front of it', (e) => splitBlock(edit(e, 1), leaves(e)[1].start, leaves(e)[1].start)],
  ['suggests a line in front of it', (e) => splitBlock(sug(e, 1), leaves(e)[1].start, leaves(e)[1].start)],
]) {
  test(`an image resized as someone else ${what} still has a card for its size`, () => {
    for (const first of [0, 1]) {
      const net = peers(`one two\n${IMAGE}`, 2, looks);
      const [a, b] = net.es;
      const image = (e) => leaves(e).find((r) => r.atom);
      net.sync('loaded');
      changeImage(sug(a, 1), image(a), { width: 120 });
      net.sync('resized');
      changeImage(sug(b, 2), image(b), { width: 80 });
      theirs(a);
      net.sync('at once', [first, 1 - first]);
      assert.match(image(a).text, / =80\)$/);
      const said = [...summarize(scanSuggestions(a), a).values()].filter((s) => s.formats.length);
      assert.deepEqual(said.map((s) => [s.author, s.formats[0].now]), [[2, '80:pixel']]);
      rejectAll(edit(b, 9));
      net.sync('rejected');
      assert.equal(image(a).text, IMAGE);
    }
  });
}

test('undoing a resize after someone else resized the image keeps their size and its card', () => {
  const net = peers(`one two\n${IMAGE}`, 2, looks);
  const [a, b] = net.es;
  const image = (e) => leaves(e).find((r) => r.atom);
  changeImage(sug(a, 1), image(a), { width: 120 });
  net.sync('resized');
  changeImage(sug(b, 2), image(b), { width: 80 });
  net.sync('resized again');
  a.undo();
  net.sync('undone');
  assert.match(image(a).text, / =80\)$/);
  assert.deepEqual([...summarize(scanSuggestions(a), a).values()].map((s) => [s.author, s.formats[0].now]), [[2, '80:pixel']]);
  rejectAll(edit(b, 9));
  net.sync('rejected');
  assert.equal(image(a).text, IMAGE);
});

test('undoing the line break in front of an image leaves what others did with the image and the line', () => {
  const image = (e) => leaves(e).find((r) => r.atom);
  const resize = ([a]) => changeImage(sug(a, 1), image(a), { width: 120 });
  const split = ([, b]) => splitBlock(sug(b, 2), image(b).start, image(b).start);
  const heading = ([a]) => setKind(edit(a, 1), image(a).start - 1, image(a).start - 1, 1);
  const sync = (es, net) => net.sync('meanwhile');
  const [undo, redo] = [([, b]) => b.undo(), ([, b]) => b.redo()];
  for (const steps of [
    [split, sync, resize, sync, undo], [split, resize, sync, undo], [resize, split, sync, undo], [split, sync, resize, undo],
    [split, resize, sync, undo, sync, redo, sync, undo], [split, resize, sync, undo, redo, undo],
    [split, sync, heading, sync, undo], [split, sync, heading, resize, sync, undo, sync, redo, sync, undo],
  ]) {
    const net = peers(`one\n${IMAGE}\nlast`, 3, looks);
    const before = net.sync('loaded');
    for (const step of steps) step(net.es, net);
    const label = steps.map((s) => s.name).join(' ');
    const now = net.sync(label);
    const [a] = net.es;
    assert.ok(image(a), `${label}: the image is one`);
    if (!steps.includes(resize)) {
      assert.deepEqual(now, before, label);
      continue;
    }
    assert.match(image(a).text, / =120\)$/, label);
    const cards = [...summarize(scanSuggestions(a), a).values()];
    assert.deepEqual(cards.map((s) => [s.author, s.formats[0]?.now]), [[1, '120:pixel']], label);
    rejectAll(edit(a, 9));
    assert.deepEqual(net.sync(`${label} rejected`), before, label);
  }
});

// The redo is an edit of its own at the server, and it is under that one that
// the other's size comes in.
test('an image resized at once with a redo of another resize has a card for the size that is left as they undo', () => {
  const image = (e) => leaves(e).find((r) => r.atom);
  for (const order of [[0, 1], [1, 0]]) {
    for (const who of [[0], [1], [0, 1], [1, 0]]) {
      const label = `sent ${order}, undone ${who}`;
      const net = peers(`one two\n${IMAGE}`, 2, looks);
      const before = net.sync('loaded');
      changeImage(sug(net.es[0], 1), image(net.es[0]), { width: 120 });
      net.sync(label);
      net.es[0].undo();
      net.sync(label);
      net.es[0].redo();
      changeImage(sug(net.es[1], 2), image(net.es[1]), { width: 80 });
      net.sync(label, order);
      for (const i of who) {
        net.es[i].undo();
        net.sync(label, order);
      }
      const e = net.es[0];
      const said = [...summarize(scanSuggestions(e), e).values()].filter((s) => s.formats.length);
      assert.equal(said.length, who.length < 2 ? 1 : 0, label);
      if (who.length < 2) assert.match(image(e).text, new RegExp(` =${said[0].formats[0].now.split(':')[0]}\\)$`), label);
      rejectAll(edit(e, 9));
      assert.deepEqual(net.sync(label, order), before, label);
    }
  }
});

// Both sizes stay in the text, but one record wins, and its author is the one
// who undoes.
test('an image that several people resized at once has a card for the size that is left as they undo', () => {
  const image = (e) => leaves(e).find((r) => r.atom);
  const undoes = [[0], [1], [0, 1], [1, 0], [2, 0], [0, 2], [2, 1], [1, 2]];
  for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
    for (const who of undoes) {
      const n = who.includes(2) ? 3 : 2;
      const label = `sent ${order}, undone ${who}`;
      const net = peers(`one two\n${IMAGE}`, n, looks);
      const before = net.sync('loaded');
      const sizes = [120, 80, 60].slice(0, n);
      sizes.forEach((width, i) => changeImage(sug(net.es[i], i + 1), image(net.es[i]), { width }));
      const sent = order.filter((i) => i < n);
      net.sync(label, sent);
      for (const i of who) {
        net.es[i].undo();
        net.sync(label, sent);
      }
      const e = net.es[0];
      const said = [...summarize(scanSuggestions(e), e).values()].filter((s) => s.formats.length);
      assert.equal(said.length, who.length < n ? 1 : 0, label);
      if (who.length < n) assert.match(image(e).text, new RegExp(` =${said[0].formats[0].now.split(':')[0]}\\)$`), label);
      rejectAll(edit(e, 9));
      assert.deepEqual(net.sync(label, sent), before, label);
    }
  }
});

// Suggestions of three people, at once and over each other, some of them
// undone: rejecting them all must give the document they began with, or a
// change has slipped in that nobody can answer.
test('whatever people suggest at once, rejecting all of it gives the document from before', () => {
  for (const seed of [...Array.from({ length: 120 }, (_, i) => i + 1), 5349]) {
    let state = seed * 7919;
    const rnd = (n) => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return (state >> 8) % n;
    };
    const net = peers('hello wide world\nsecond line\nthird\n![cat](https://a.example/c.png)\nlast one', 4, looks);
    // Nobody else's undo reaches what the document began with.
    const first = net.es[3];
    toggleMarkRange(edit(first, 0), at(first, 0, 3), at(first, 1, 4), 1);
    setMarkAttrIn(edit(first, 0), at(first, 0, 6), end(first, 1), 'color', 'red');
    toggleList(edit(first, 0), at(first, 1), end(first, 2), 10);
    const before = net.sync('before');
    const log = [];
    for (let step = 0; step < 10; step++) {
      const who = rnd(3);
      const e = net.es[who];
      const c = sug(e, who + 1);
      const pos = () => {
        const all = leaves(e);
        const row = all[rnd(all.length)];
        return row.start + (row.atom ? 0 : rnd(row.len + 1));
      };
      const [from, to] = [pos(), pos()].sort((x, y) => x - y);
      const act = rnd(13);
      if (act === 0) toggleMarkRange(c, from, to, [1, 2, 32, 64][rnd(4)]);
      else if (act === 1) setMarkAttrIn(c, from, to, 'color', ['red', 'blue', null][rnd(3)]);
      else if (act === 2) clearInline(c, from, to);
      else if (act === 3) setKind(c, from, to, rnd(3));
      else if (act === 4) setAlignIn(c, from, to, ['left', 'center', 'right'][rnd(3)]);
      else if (act === 5) toggleList(c, from, to, [9, 10, 14][rnd(3)]);
      else if (act === 6) changeIndent(c, from, to, rnd(2) ? 1 : -1);
      else if (act === 7) changeImage(c, leaves(e).find((r) => r.atom), { width: [80, 120, undefined][rnd(3)] });
      else if (act === 8) e.undo();
      else if (act === 9) insertText(c, from, rnd(3) ? from : to, 'xyz'.slice(rnd(3)));
      else if (act === 10) deleteRange(c, from, to);
      else if (act === 11) splitBlock(c, from, from);
      else deleteBackward(c, from);
      log.push(`${who}:${act}:${from}-${to}`);
      if (rnd(3) === 0) net.sync(`seed ${seed}: ${log.join(' ')}`);
    }
    net.sync(`seed ${seed}`);
    rejectAll(edit(net.es[rnd(3)], 9));
    assert.deepEqual(net.sync(`seed ${seed} rejected`), before, `seed ${seed}: ${log.join(' ')}`);
    assert.equal(scanSuggestions(first).length, 0);
  }
});

test('a row that comes in as one suggested column does and another goes takes no column with it when rejected', () => {
  const net = peers('above\nbelow', 2, linesOf);
  const [first, second] = net.es;
  insertTableAt(edit(first, 0), end(first, 0), 2, 3);
  for (const [r, c] of [[1, 2], [1, 1], [1, 0], [0, 2], [0, 1], [0, 0]]) insertText(edit(first, 0), cellAt(first, r, c), cellAt(first, r, c), `${'ab'[r]}${c}`);
  const before = net.sync('before');
  lines(sug(first, 1), 'insertCol', 3);
  net.sync('a column');
  lines(sug(first, 1), 'insertCol', 0);
  lines(sug(first, 1), 'deleteCol', 4);
  lines(sug(second, 2), 'insertRow', 0);
  net.sync('a row');
  rejectAll(edit(second, 9));
  assert.deepEqual(net.sync('rejected'), before);
});

// Every line outside tables and every row, with its cells and their spans.
function linesOf(e) {
  const out = [];
  for (const r of fetchRows(e, 0, e.blockCount())) {
    if (r.kind === 11 || r.kind === 12) out.push([r.kind, r.attrs, []]);
    else if (r.kind === 13) out.at(-1)[2].push([r.attrs, '']);
    else if (r.depth) out.at(-1)[2].at(-1)[1] += `${r.text}\n`;
    else out.push([r.kind, r.attrs, r.text]);
  }
  return out;
}

test('a row or column someone types in while its author takes it back goes when the text is rejected', () => {
  for (const what of ['Row', 'Col']) {
    for (const merged of [false, true]) {
      for (const order of [[0, 1], [1, 0]]) {
        const label = `${what}, merged: ${merged}, first: ${order[0]}`;
        const net = peers('above\nbelow', 2, linesOf);
        const [a, b] = net.es;
        insertTableAt(edit(a, 0), end(a, 0), 2, 2);
        for (const [r, c] of [[1, 1], [1, 0], [0, 1], [0, 0]]) insertText(edit(a, 0), cellAt(a, r, c), cellAt(a, r, c), `${'ab'[r]}${c}`);
        if (merged) a.tableMergeCells(cellAt(a, 0, 0), 0, 0, 0, 1, 0, clock++);
        const before = net.sync('before');
        lines(sug(a, 1), `insert${what}`, 0);
        net.sync('added');
        lines(sug(a, 1), `delete${what}`, 0);
        insertText(sug(b, 2), cellAt(b, 0, 0), cellAt(b, 0, 0), 'new');
        net.sync(label, order);
        // What is left of it is a suggestion of the one who typed.
        const cards = [...summarize(scanSuggestions(a), a).values()].map((s) => [s.author, s.added, s.ins]);
        assert.deepEqual(cards, [[2, [what === 'Row' ? 'row' : 'column'], 'new']], label);
        rejectAll(edit(a, 9));
        assert.deepEqual(net.sync('rejected'), before, label);
      }
    }
  }
});

test('whatever rows and columns people suggest at once, rejecting all of it gives the table from before', () => {
  // In 1374 a cell is typed in as its column goes, beside a merged one.
  for (const seed of [...Array.from({ length: TABLE_SEEDS }, (_, i) => i + 1), 1374]) {
    let state = seed * 7919;
    const rnd = (n) => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return (state >> 8) % n;
    };
    const net = peers('above\nbelow', 4, linesOf);
    const first = net.es[3];
    const [rows, cols] = [2 + rnd(2), 2 + rnd(3)];
    insertTableAt(edit(first, 0), end(first, 0), rows, cols);
    for (let r = rows - 1; r >= 0; r--) for (let c = cols - 1; c >= 0; c--) insertText(edit(first, 0), cellAt(first, r, c), cellAt(first, r, c), `${'abc'[r]}${c}`);
    if (seed % 3 === 0) first.tableMergeCells(cellAt(first, 0, 0), 0, 0, rnd(2), 1, 0, clock++);
    const before = net.sync('before');
    const log = [];
    for (let step = 0; step < 8; step++) {
      const who = rnd(3);
      const e = net.es[who];
      const c = sug(e, who + 1);
      const grid = e.tableAt(leaves(e).find((x) => x.depth).start);
      // A row and a column that come in at once make the repair narrow a
      // merged cell, and so does a cell that someone typed in as its column
      // was taken back, whether they are suggested or not.
      const act = seed % 3 ? rnd(7) : 1 + rnd(5);
      const op = ['insertRow', 'insertCol', 'deleteRow', 'deleteCol'][act];
      const [x, y] = [rnd(64), rnd(64)];
      if (op) {
        const count = op.endsWith('Row') ? grid.rows.length : grid.width;
        const n = act < 2 ? x % (count + 1) : x % count;
        // Merged cells alone in a column change at once.
        const alone = grid.cells.some((q) => q.col === n && q.colspan === 1);
        // Two lines that go through one merged cell at the same moment make it
        // one wider and not two, whether they are suggested or not.
        const through = act < 2 && grid.cells.some((q) => (act ? q.col < n && n < q.col + q.colspan : q.row < n && n < q.row + q.rowspan));
        if (!through && (act < 2 || (count > 1 && (act === 2 || alone)))) changeTable(c, op, grid.cells[0].pos, n);
        log.push(`${who}:${op}:${n}`);
      } else if (act === 6) {
        e.undo();
        log.push(`${who}:undo`);
      } else if (y % 4 === 0) {
        toggleHeaderRow(c, grid);
        log.push(`${who}:header`);
      } else {
        const cell = grid.cells[y % grid.cells.length];
        insertText(c, cell.pos, cell.pos, 'xyz'.slice(rnd(3)));
        log.push(`${who}:type:${cell.row},${cell.col}`);
      }
      if (rnd(3) === 0) {
        net.sync(`seed ${seed}: ${log.join(' ')}`);
        log.push('sync');
      }
    }
    net.sync(`seed ${seed}: ${log.join(' ')}`);
    rejectAll(edit(net.es[rnd(3)], 9));
    assert.deepEqual(net.sync(`seed ${seed} rejected`), before, `seed ${seed}: ${log.join(' ')}`);
    assert.ok(first.tablesValid());
    assert.equal(scanSuggestions(first).length, 0);
  }
});
