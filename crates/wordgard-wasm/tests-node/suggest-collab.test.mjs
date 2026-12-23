// Integration test: suggestions (web/src/dom/suggest.js) between peers,
// through the real WASM build. A suggestion is ordinary attributes and its
// accept and reject are ordinary edits, so the core's rebasing is all that
// keeps two people apart; these scenarios check what that leaves when they
// resolve or edit the same suggestion at the same moment.
//
// Build first:  wasm-pack build crates/wordgard-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/wordgard-wasm/tests-node/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ModelIndex, fetchRows } from '../../../web/src/dom/model.js';
import {
  insertText, deleteRange, deleteBackward, splitBlock, insertTableAt,
} from '../../../web/src/dom/commands.js';
import {
  acceptSuggestion, rejectSuggestion, acceptAll, rejectAll, scanSuggestions, summarize, parseSuggestion, blockSuggestions,
} from '../../../web/src/dom/suggest.js';

const require = createRequire(import.meta.url);
const { WgEditor, WgServer } = require('../pkg-node/wordgard_wasm.js');

const IMAGE = '![pixel](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==)';
let clock = 1000;

// `n` editors on `text` and their server. sync() runs everyone to
// quiescence and fails the test if they end up different.
function peers(text, n = 2) {
  const server = new WgServer();
  const es = [];
  for (let i = 0; i < n; i++) {
    const e = new WgEditor();
    e.load(text, 0);
    e.collabJoin(0);
    es.push(e);
  }
  const pull = (i) => {
    for (const b of server.changesSince(es[i].collabVersion())) es[i].collabReceive(b, false, []);
  };
  const sync = (label = '') => {
    for (let round = 0; round < 20; round++) {
      let any = false;
      for (let i = 0; i < n; i++) {
        pull(i);
        const x = es[i].collabSendable();
        if (!x) continue;
        if (server.tryReceive(x.version, x.batch) >= 0) es[i].collabReceive(x.batch, true, []);
        any = true;
      }
      if (!any) break;
    }
    for (let i = 0; i < n; i++) pull(i);
    assert.equal(new Set(es.map((e) => e.docHash())).size, 1, `diverged ${label}: ${es.map((e) => JSON.stringify(shape(e))).join(' | ')}`);
    for (const e of es) assert.ok(e.tablesValid(), `ragged table ${label}`);
    return shape(es[0]);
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

let ids = 0;
function ctx(e, author, suggesting) {
  const t = clock++;
  const base = { editor: e, index: new ModelIndex(e), author, now: () => t };
  return suggesting ? { ...base, suggest: { author, time: t, newId: () => `s${ids++}` } } : base;
}
const sug = (e, author = 1) => ctx(e, author, true);
const edit = (e, author = 1) => ctx(e, author, false);
const only = (e) => {
  const all = [...summarize(scanSuggestions(e)).keys()];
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
};

function scenario(kind) {
  const k = KINDS[kind];
  const net = peers(k.doc);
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
      const suggested = shape(a);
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
  const all = [...summarize(scanSuggestions(a)).values()];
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
  const [, second] = summarize(scanSuggestions(a)).keys();
  rejectSuggestion(edit(a, 1), second);
  acceptAll(edit(b, 2));
  net.sync();
  const left = b.takeUnanswered();
  assert.deepEqual(left.map((x) => x.accept), [true, true]);
  for (const { suggestion } of left) acceptSuggestion(edit(b, 2), suggestion);
  assert.deepEqual(net.sync(), ['uno', 'two', 'three!']);
});
