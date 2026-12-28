// lastBlockSplice over the wasm boundary: the block range a collabReceive
// changed, which the view splices into its HeightMap instead of resetting it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { EditorView } from '../../../web/src/view.js';
import { HeightMap } from '../../../web/src/canvas/heightmap.js';

const require = createRequire(import.meta.url);
const { TpwEditor } = require('../pkg-node/treapwriter_wasm.js');

const DOC = 'p0\np1\np2\np3\np4';
// Each block is an open token, two chars and a close token.
const content = (i) => 4 * i + 1;

function editor() {
  const e = new TpwEditor();
  e.load(DOC, 1);
  return e;
}

function receive(local, edit) {
  const peer = editor();
  edit(peer);
  local.collabReceive(peer.collabSendable().batch, false, []);
  return local.lastBlockSplice();
}

test('a remote keystroke reports only its block', () => {
  const e = editor();
  assert.deepEqual(receive(e, (p) => p.applyEdit(content(2) + 1, content(2) + 1, 'X', 2, 0, -1)), [2, 1, 1]);
});

test('a remote Enter and join report their block count change', () => {
  const e = editor();
  assert.deepEqual(receive(e, (p) => p.applyEdit(content(2) + 1, content(2) + 1, '\n', 2, 0, -1)), [2, 1, 2]);
  const f = editor();
  assert.deepEqual(receive(f, (p) => p.applyEdit(content(3) - 2, content(3), '', 2, 0, -1)), [2, 2, 1]);
  assert.equal(f.blockCount(), 4);
});

test('own receives report nothing changed; a local edit retires the splice', () => {
  const e = editor();
  assert.equal(e.lastBlockSplice(), null);
  e.applyEdit(content(1), content(1), 'X', 1, 0, -1);
  e.collabReceive(e.collabSendable().batch, true, []);
  assert.deepEqual(e.lastBlockSplice(), [0, 0, 0]);
  e.applyEdit(content(1), content(1), 'Y', 1, 0, -1);
  assert.equal(e.lastBlockSplice(), null);
});

// "he" + a 1x2 table + "llo": the table nests inside the paragraph, so the
// text after it belongs to block 0 while `blockAt` there names the last cell.
// `insertTable` splits the paragraph instead now, so the batch of an editor
// from before that is made by hand.
function splitByTable() {
  const [open, close] = ['\ufdd0', '\ufdd1'];
  const cell = open + open + close + close;
  const nested = {
    author: 1,
    changes: [
      {
        replace: {
          sections: [
            { retain: 3 },
            { replace: { insert: open + open + cell + cell + close + close, deleted: '', deletedSpans: [] } },
            { retain: 4 },
          ],
        },
      },
      ...[[3, 11], [4, 12], [5, 13], [9, 13]].map(([openPos, kind]) => ({ block: { openPos, kind, prev: 0 } })),
    ],
  };
  return [0, 1].map(() => {
    const e = new TpwEditor();
    e.load('hello', 1);
    e.collabReceive(nested, false, []);
    return e;
  });
}

function fakeView(ed) {
  const v = {
    editor: ed,
    heightMap: new HeightMap(ed.blockCount(), 20),
    _layoutCache: new Map(),
    _docRev: 0,
    _editSeq: 0,
    _theme: { lineHeight: 20 },
    sel: { anchor: 0, head: 0 },
    stickyMarks: null,
    _visibleFirst: 0,
    _visibleLineData: [],
    authorId: () => 1,
    _scrollCaretIntoView() {},
    _restartBlink() {},
    _runInputRules() {},
    refresh() {},
    _fireTransaction() {},
    onCaret() {},
  };
  for (const m of [
    '_invalidateAll',
    '_invalidateEditedBlocks',
    '_invalidateRemoteEdit',
    'applyRemote',
    '_commitEdit',
    '_pastBlockAt',
    '_lineDataFor',
  ]) {
    v[m] = EditorView.prototype[m].bind(v);
  }
  for (let i = 0; i < ed.blockCount(); i++) v._layoutCache.set(i, { rev: 0 });
  return v;
}

test('text after a nested table reports and relayouts the block that owns it', () => {
  const [local, peer] = splitByTable();
  assert.equal(local.blocks(0, 1)[0].text, 'hello');
  const v = fakeView(local);
  // Between the "l" and the "o", before the root's close.
  const pos = peer.len() - 2;
  peer.applyEdit(pos, pos, 'X', 2, 0, -1);
  v.applyRemote(local.collabReceive(peer.collabSendable().batch, false, [0, 0]));
  assert.equal(local.blocks(0, 1)[0].text, 'hellXo');
  assert.equal(local.lastBlockSplice()[0], 0);
  assert.ok(!v._layoutCache.has(0), 'remote');

  for (let i = 0; i < local.blockCount(); i++) v._layoutCache.set(i, { rev: 0 });
  v._commitEdit(pos + 1, pos + 1, 'Y');
  assert.equal(local.blocks(0, 1)[0].text, 'hellXYo');
  assert.ok(!v._layoutCache.has(0), 'local');
});

test('touchedSince names the text that changed since it was last asked', () => {
  const e = new TpwEditor();
  e.load('one\ntwo', 0);
  const [seq, ...unknown] = e.touchedSince(0);
  assert.equal(unknown.length, 0);
  e.applyEdit(2, 2, '\u{1F600}', 1, 0);
  e.setMarkAttr(4, 5, 'comment', 'c1', 1, 0);
  const [now, ...splice] = e.touchedSince(seq);
  assert.deepEqual(splice, [2, 1, 3]);
  e.undo();
  assert.deepEqual([...e.touchedSince(now)].slice(1), [4, 1, 1]);
});
