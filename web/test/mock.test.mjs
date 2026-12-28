// node --test suite for web/src/mock-editor.js — no DOM/performance APIs used here,
// so this runs standalone under plain Node and gates UI development on a trustworthy
// mock (per spec §5's frozen JS API).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor, TpwServer, BLOCK_KINDS } from '../src/mock-editor.js';
import { tableModel } from '../src/plugins/table-model.js';

function linesText(ed, from, to) {
  return ed.blocks(from, to).map((l) => l.text);
}

describe('load / basic queries', () => {
  test('empty editor has one empty line', () => {
    const ed = new TpwEditor();
    assert.equal(ed.len(), 0);
    assert.equal(ed.blockCount(), 1);
    assert.deepEqual(ed.blocks(0, 1), [{ kind: 0, text: '', spans: [], depth: 0, pos: 0, attrs: {} }]);
  });

  test('load seeds doc, spans, and resets history/collab', () => {
    const ed = new TpwEditor();
    ed.applyEdit(0, 0, 'stale', 1, 1);
    ed.load('abc\ndef\nghi', 7);
    assert.equal(ed.len(), 11);
    assert.equal(ed.blockCount(), 3);
    assert.deepEqual(linesText(ed, 0, 3), ['abc', 'def', 'ghi']);
    assert.equal(ed.blocks(0, 1)[0].spans[0][1], 7);
    assert.equal(ed.undo(), -1, 'history must be cleared by load');
    assert.equal(ed.collabVersion(), 0);
    assert.equal(ed.collabSendable(), null);
  });

  test('blockAt maps a content position to its containing block index', () => {
    const ed = new TpwEditor();
    ed.load('abc\ndef\nghi', 0);
    assert.equal(ed.blockAt(0), 0);
    assert.equal(ed.blockAt(3), 0); // the \n itself belongs to its line
    assert.equal(ed.blockAt(4), 1);
    assert.equal(ed.blockAt(10), 2);
  });

  test('textContent() strips block-boundary sentinels (no newlines at all)', () => {
    const ed = new TpwEditor();
    ed.load('abc\ndef\nghi', 0);
    assert.equal(ed.textContent(0, ed.len()), 'abcdefghi');
    assert.equal(ed.textContent(2, 6), 'cde');
  });

  test('text() slices with clamping', () => {
    const ed = new TpwEditor();
    ed.load('hello world', 0);
    assert.equal(ed.text(0, 5), 'hello');
    assert.equal(ed.text(6, 999), 'world');
    // The wasm binding takes unsigned numbers, where -5 is past the end.
    assert.equal(ed.text(-5, 3), '');
  });
});

describe('applyEdit + spans', () => {
  test('insert attributes new text to the given author', () => {
    const ed = new TpwEditor();
    ed.load('hello world', 0);
    const newLen = ed.applyEdit(5, 5, ' there', 1, 100);
    assert.equal(newLen, 17);
    assert.equal(ed.text(0, ed.len()), 'hello there world');
    const [line] = ed.blocks(0, 1);
    assert.equal(line.text, 'hello there world');
    // author 0 run, then author 1 run, then author 0 run (spans are [len, author, marks] triples)
    assert.deepEqual(line.spans, [
      [5, 0, 0],
      [6, 1, 0],
      [6, 0, 0],
    ]);
  });

  test('replacing a selection deletes old span and inserts the new author run', () => {
    const ed = new TpwEditor();
    ed.load('aaaa', 1);
    ed.applyEdit(1, 3, 'XY', 2, 100);
    assert.equal(ed.text(0, ed.len()), 'aXYa');
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [
      [1, 1, 0],
      [2, 2, 0],
      [1, 1, 0],
    ]);
  });

  test('adjacent same-author runs coalesce', () => {
    const ed = new TpwEditor();
    ed.load('', 0);
    ed.applyEdit(0, 0, 'foo', 1, 1);
    ed.applyEdit(3, 3, 'bar', 1, 2);
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [[6, 1, 0]]);
  });

  test('multi-line insert updates line index incrementally', () => {
    const ed = new TpwEditor();
    ed.load('abc\ndef\nghi', 0);
    // insert "X\nY" inside "def" (between d and e, doc pos 5)
    ed.applyEdit(5, 5, 'X\nY', 3, 1);
    assert.equal(ed.text(0, ed.len()), 'abc\ndX\nYef\nghi');
    assert.equal(ed.blockCount(), 4);
    assert.deepEqual(linesText(ed, 0, 4), ['abc', 'dX', 'Yef', 'ghi']);
  });

  test('deleting across lines merges them and shrinks the line index', () => {
    const ed = new TpwEditor();
    ed.load('abc\ndef\nghi', 0);
    ed.applyEdit(3, 8, '', 0, 1); // remove "\ndef\n"
    assert.equal(ed.text(0, ed.len()), 'abcghi');
    assert.equal(ed.blockCount(), 1);
    assert.deepEqual(linesText(ed, 0, 1), ['abcghi']);
  });

  test('trailing newline creates one more empty line, like most editors', () => {
    const ed = new TpwEditor();
    ed.load('abc\n', 0);
    assert.equal(ed.blockCount(), 2);
    assert.deepEqual(linesText(ed, 0, 2), ['abc', '']);
  });

  test('lines(from, to) is exclusive of `to`', () => {
    const ed = new TpwEditor();
    ed.load('a\nb\nc\nd', 0);
    assert.deepEqual(linesText(ed, 1, 3), ['b', 'c']);
  });

  test('surrogate-pair (emoji) text survives edits and slicing', () => {
    const ed = new TpwEditor();
    const grin = '\u{1F600}'; // 😀 - one astral char, two UTF-16 units
    ed.load(`a${grin}b`, 0);
    assert.equal(ed.len(), 4); // 'a' + 2 units + 'b'
    ed.applyEdit(3, 3, 'X', 1, 1); // insert right after the emoji, before 'b'
    assert.equal(ed.text(0, ed.len()), `a${grin}Xb`);
    // deleting the emoji as one unit (positions 1..3) removes it cleanly
    const ed2 = new TpwEditor();
    ed2.load(`a${grin}b`, 0);
    ed2.applyEdit(1, 3, '', 0, 1);
    assert.equal(ed2.text(0, ed2.len()), 'ab');
  });
});

describe('undo / redo with authorship restore', () => {
  test('undo removes an insertion and returns the caret position', () => {
    const ed = new TpwEditor();
    ed.load('hello', 0);
    ed.applyEdit(5, 5, ' world', 1, 1);
    const caret = ed.undo();
    assert.equal(ed.text(0, ed.len()), 'hello');
    assert.equal(caret, 5);
  });

  test('undo of a replace restores the ORIGINAL per-author spans, not the undoer', () => {
    const ed = new TpwEditor();
    ed.load('aaaa', 1); // all authored by 1
    ed.applyEdit(1, 3, 'ZZ', 9, 1); // author 9 overwrites the middle two chars
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [
      [1, 1, 0],
      [2, 9, 0],
      [1, 1, 0],
    ]);
    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'aaaa');
    // restored text must show author 1 again across the whole run (coalesced), not author 9
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [[4, 1, 0]]);
  });

  test('undo of a mixed-authorship deletion restores each run to its own author', () => {
    const ed = new TpwEditor();
    ed.load('', 0);
    ed.applyEdit(0, 0, 'aaa', 1, 1); // author 1: "aaa"
    ed.applyEdit(3, 3, 'bbb', 2, 2); // author 2: "bbb" -> doc "aaabbb"
    ed.applyEdit(1, 5, '', 3, 3); // author 3 deletes "aabb" spanning both runs -> doc "ab"
    assert.equal(ed.text(0, ed.len()), 'ab');
    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'aaabbb');
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [
      [3, 1, 0],
      [3, 2, 0],
    ]);
  });

  test('redo re-applies the original edit and can be undone again', () => {
    const ed = new TpwEditor();
    ed.load('hello', 0);
    ed.applyEdit(5, 5, '!', 1, 1);
    ed.undo();
    const caret = ed.redo();
    assert.equal(ed.text(0, ed.len()), 'hello!');
    assert.equal(caret, 6);
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [
      [5, 0, 0],
      [1, 1, 0],
    ]);
    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'hello');
  });

  test('a new edit clears the redo stack', () => {
    const ed = new TpwEditor();
    ed.load('hello', 0);
    ed.applyEdit(5, 5, '!', 1, 1);
    ed.undo();
    ed.applyEdit(5, 5, '?', 1, 2);
    assert.equal(ed.redo(), -1);
  });

  test('undo on an empty stack returns -1 and is a no-op', () => {
    const ed = new TpwEditor();
    ed.load('x', 0);
    assert.equal(ed.undo(), -1);
    assert.equal(ed.text(0, ed.len()), 'x');
  });
});

describe('changeLog', () => {
  test('newest first, with author/time/position/counts/preview', () => {
    const ed = new TpwEditor();
    ed.load('', 0);
    ed.applyEdit(0, 0, 'hello', 1, 111);
    ed.applyEdit(5, 5, ' world', 2, 222);
    const log = ed.changeLog(10);
    assert.equal(log.length, 2);
    assert.equal(log[0].author, 2);
    assert.equal(log[0].timeMs, 222);
    assert.equal(log[0].from, 5);
    assert.equal(log[0].insLen, 6);
    assert.equal(log[0].delLen, 0);
    assert.equal(log[0].preview, ' world');
    assert.equal(log[1].author, 1);
  });

  test('respects the max parameter', () => {
    const ed = new TpwEditor();
    ed.load('', 0);
    for (let i = 0; i < 5; i++) ed.applyEdit(ed.len(), ed.len(), 'x', 1, i);
    assert.equal(ed.changeLog(2).length, 2);
  });

  test('long inserts are truncated and newlines rendered visibly', () => {
    const ed = new TpwEditor();
    ed.load('', 0);
    ed.applyEdit(0, 0, `line one\nline two ${'x'.repeat(40)}`, 1, 1);
    const [entry] = ed.changeLog(1);
    assert.ok(entry.preview.length <= 40);
    assert.ok(entry.preview.includes('⏎'));
  });
});

describe('deletions (tombstones)', () => {
  test('tombstone keeps the ORIGINAL author of the deleted text, not the deleter', () => {
    const ed = new TpwEditor();
    ed.load('hello world', 7); // all of it authored by 7
    ed.applyEdit(5, 11, '', 1, 1); // author 1 performs the delete of " world"
    const dels = ed.deletions(0, ed.len());
    assert.equal(dels.length, 1);
    assert.equal(dels[0].pos, 5);
    assert.equal(dels[0].text, ' world');
    assert.equal(dels[0].author, 7, 'attributed to who wrote it, not who deleted it');
  });

  test('window filtering excludes tombstones outside [from, to]', () => {
    const ed = new TpwEditor();
    ed.load('abcdefghij', 0);
    ed.applyEdit(0, 1, '', 1, 1); // delete 'a' at pos 0 (deleter is author 1, text was author 0's)
    ed.applyEdit(ed.len() - 1, ed.len(), '', 2, 2); // delete last char near doc end
    const all = ed.deletions(0, ed.len());
    assert.equal(all.length, 2);
    const onlyFirst = ed.deletions(0, 2);
    assert.equal(onlyFirst.length, 1);
    assert.equal(onlyFirst[0].author, 0);
  });

  test('a mixed-author deletion produces one tombstone per original author run', () => {
    const ed = new TpwEditor();
    ed.load('', 0);
    ed.applyEdit(0, 0, 'aaa', 1, 1);
    ed.applyEdit(3, 3, 'bbb', 2, 2);
    ed.applyEdit(0, 6, '', 3, 3);
    const dels = ed.deletions(0, ed.len());
    assert.equal(dels.length, 2);
    assert.equal(dels[0].author, 1);
    assert.equal(dels[0].text, 'aaa');
    assert.equal(dels[1].author, 2);
    assert.equal(dels[1].text, 'bbb');
  });
});

describe('docHash', () => {
  test('identical (text, spans) hash identically', () => {
    const a = new TpwEditor();
    a.load('same text', 3);
    const b = new TpwEditor();
    b.load('same text', 3);
    assert.equal(a.docHash(), b.docHash());
  });

  test('differing authorship changes the hash even with identical text', () => {
    const a = new TpwEditor();
    a.load('same text', 1);
    const b = new TpwEditor();
    b.load('same text', 2);
    assert.notEqual(a.docHash(), b.docHash());
  });

  test('differing text changes the hash', () => {
    const a = new TpwEditor();
    a.load('abc', 0);
    const b = new TpwEditor();
    b.load('abd', 0);
    assert.notEqual(a.docHash(), b.docHash());
  });
});

describe('collab: server + non-overlapping rebase (simplified OT)', () => {
  test('tryReceive rejects a stale version and accepts a current one', () => {
    const server = new TpwServer();
    assert.equal(server.version(), 0);
    const bad = server.tryReceive(1, { author: 1, changes: [{ from: 0, delLen: 0, ins: 'x', timeMs: 1 }] });
    assert.equal(bad, -1);
    const ok = server.tryReceive(0, { author: 1, changes: [{ from: 0, delLen: 0, ins: 'x', timeMs: 1 }] });
    assert.equal(ok, 1);
    assert.equal(server.version(), 1);
  });

  test('changesSince returns whole batches from the requested version onward', () => {
    const server = new TpwServer();
    server.tryReceive(0, { author: 1, changes: [{ from: 0, delLen: 0, ins: 'a', timeMs: 1 }] });
    server.tryReceive(1, { author: 2, changes: [{ from: 1, delLen: 0, ins: 'bb', timeMs: 2 }] });
    assert.equal(server.changesSince(0).length, 2);
    assert.equal(server.changesSince(1).length, 1);
    assert.equal(server.changesSince(3).length, 0);
  });

  test('two clients editing non-overlapping regions converge to the same doc', () => {
    const server = new TpwServer();
    const alice = new TpwEditor();
    const bob = new TpwEditor();
    alice.load('0123456789', 0);
    bob.load('0123456789', 0);

    alice.applyEdit(0, 0, 'A', 1, 1); // alice types at the start
    bob.applyEdit(10, 10, 'B', 2, 2); // bob types at the end

    // alice submits first
    const aSend = alice.collabSendable();
    const aResult = server.tryReceive(aSend.version, aSend.batch);
    assert.equal(aResult, 1);
    alice.collabReceive(aSend.batch, true, []);

    // bob submits — stale (server moved on), must catch up then resubmit
    const bSend = bob.collabSendable();
    let bResult = server.tryReceive(bSend.version, bSend.batch);
    assert.equal(bResult, -1);
    for (const batch of server.changesSince(bob.collabVersion())) {
      bob.collabReceive(batch, false, []);
    }
    const bSend2 = bob.collabSendable();
    bResult = server.tryReceive(bSend2.version, bSend2.batch);
    assert.equal(bResult, 2);
    bob.collabReceive(bSend2.batch, true, []);

    // alice catches up on bob's batch
    for (const batch of server.changesSince(alice.collabVersion())) {
      alice.collabReceive(batch, false, []);
    }

    assert.equal(alice.text(0, alice.len()), bob.text(0, bob.len()));
    assert.equal(alice.text(0, alice.len()), 'A0123456789B');
    assert.equal(alice.docHash(), bob.docHash());
    assert.equal(alice.collabVersion(), server.version());
    assert.equal(bob.collabVersion(), server.version());
  });

  test('collabReceive with own=true just confirms and leaves positions untouched', () => {
    const ed = new TpwEditor();
    ed.load('hi', 0);
    ed.applyEdit(2, 2, '!', 1, 1);
    const sendable = ed.collabSendable();
    assert.ok(sendable);
    const mapped = ed.collabReceive(sendable.batch, true, [3]);
    assert.deepEqual(mapped, [3]);
    assert.equal(ed.collabSendable(), null, 'confirmed changes leave unconfirmed empty');
    assert.equal(ed.collabVersion(), 1);
  });

  test('collabReceive with own=false maps supplied positions across the remote edit', () => {
    const ed = new TpwEditor();
    ed.load('hello world', 0);
    // caret sitting right after "hello" (pos 5); a remote insert at pos 0 should push it right
    const remoteBatch = { author: 9, changes: [{ from: 0, delLen: 0, ins: 'XXX', timeMs: 1 }] };
    const mapped = ed.collabReceive(remoteBatch, false, [5]);
    assert.equal(ed.text(0, ed.len()), 'XXXhello world');
    assert.deepEqual(mapped, [8]);
  });
});

// Same contract as treapwriter-core's history: remote changes never join a local
// group, but an open group's entries are the top of the undo chain.
describe('undo groups: remote batches and undo while a group is open', () => {
  test('a remote batch landing inside an open group is rebased under it', () => {
    const ed = new TpwEditor();
    ed.load('hello', 1);
    ed.beginUndoGroup();
    ed.applyEdit(5, 5, '!', 1, 1);
    ed.collabReceive({ author: 9, changes: [{ from: 0, delLen: 0, ins: 'XYZ', timeMs: 1 }] }, false, []);
    ed.applyEdit(0, 0, '<', 1, 2);
    ed.endUndoGroup();
    assert.equal(ed.text(0, ed.len()), '<XYZhello!');

    assert.notEqual(ed.undo(), -1);
    assert.equal(ed.text(0, ed.len()), 'XYZhello');
    assert.notEqual(ed.redo(), -1);
    assert.equal(ed.text(0, ed.len()), '<XYZhello!');
  });

  test('undo inside an open group undoes the group so far', () => {
    const ed = new TpwEditor();
    ed.load('', 1);
    ed.applyEdit(0, 0, 'x', 1, 1);
    ed.beginUndoGroup();
    ed.applyEdit(0, 0, 'a', 1, 2);
    assert.notEqual(ed.undo(), -1);
    assert.equal(ed.text(0, ed.len()), 'x');
    ed.applyEdit(1, 1, 'b', 1, 3);
    ed.endUndoGroup();
    assert.equal(ed.text(0, ed.len()), 'xb');

    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'x');
    ed.undo();
    assert.equal(ed.text(0, ed.len()), '');
    assert.equal(ed.undo(), -1);
  });

  test('end without begin and an empty group record nothing', () => {
    const ed = new TpwEditor();
    ed.load('ab', 1);
    ed.endUndoGroup();
    ed.beginUndoGroup();
    ed.endUndoGroup();
    assert.equal(ed.undo(), -1);
  });
});

// --- v0.2 marks (spec §10.5) -------------------------------------------------

describe('marks: toggleMark / marksAt', () => {
  test('toggleMark sets a bit over a range; spans carry it as a [len, author, marks] triple', () => {
    const ed = new TpwEditor();
    ed.load('hello world', 1);
    ed.toggleMark(0, 5, 1, true, 9, 100); // bold "hello"
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [
      [5, 1, 1],
      [6, 1, 0],
    ]);
    assert.equal(ed.marksAt(3), 1); // inside "hello"
    assert.equal(ed.marksAt(6), 0); // char left of pos 6 is the space, not bold
  });

  test('toggleMark(on=false) clears only that bit, other bits and authors untouched', () => {
    const ed = new TpwEditor();
    ed.load('abcdef', 1);
    ed.toggleMark(0, 6, 1, true, 1, 1); // bold everything
    ed.toggleMark(2, 4, 2, true, 1, 2); // italic "cd" too
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [
      [2, 1, 1],
      [2, 1, 3],
      [2, 1, 1],
    ]);
    ed.toggleMark(0, 6, 1, false, 1, 3); // un-bold everything; italic on "cd" must survive
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [
      [2, 1, 0],
      [2, 1, 2],
      [2, 1, 0],
    ]);
  });

  test('toggleMark on an empty range is a no-op', () => {
    const ed = new TpwEditor();
    ed.load('abc', 1);
    ed.toggleMark(1, 1, 1, true, 1, 1);
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [[3, 1, 0]]);
    assert.equal(ed.changeLog(1).length, 0);
  });

  test('marksAt on an empty document is 0', () => {
    const ed = new TpwEditor();
    assert.equal(ed.marksAt(0), 0);
  });
});

describe('marks: applyEdit inherit vs explicit', () => {
  test('applyEdit with no marks arg inherits from the char LEFT of the insertion point', () => {
    const ed = new TpwEditor();
    ed.load('ab', 1);
    ed.toggleMark(0, 1, 1, true, 1, 1); // bold "a"
    ed.applyEdit(1, 1, 'X', 1, 2); // inserted between bold "a" and plain "b"
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [
      [2, 1, 1], // "aX" bold
      [1, 1, 0], // "b" plain
    ]);
  });

  test('applyEdit at position 0 inherits from the RIGHT (spec §10.5)', () => {
    const ed = new TpwEditor();
    ed.load('ab', 1);
    ed.toggleMark(0, 2, 4, true, 1, 1); // underline everything
    ed.applyEdit(0, 0, 'X', 1, 2);
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [[3, 1, 4]]); // "Xab" all underlined, coalesced
  });

  test('marks=-1 is equivalent to omitting the argument (explicit inherit sentinel)', () => {
    const ed = new TpwEditor();
    ed.load('a', 1);
    ed.toggleMark(0, 1, 8, true, 1, 1); // code "a"
    ed.applyEdit(1, 1, 'b', 1, 2, -1);
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [[2, 1, 8]]);
  });

  test('an explicit marks value overrides inheritance entirely', () => {
    const ed = new TpwEditor();
    ed.load('a', 1);
    ed.toggleMark(0, 1, 1, true, 1, 1); // bold "a"
    ed.applyEdit(1, 1, 'b', 1, 2, 0); // explicit "no marks" even though the left char is bold
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [
      [1, 1, 1],
      [1, 1, 0],
    ]);
  });
});

describe('marks: undo/redo restore mark state', () => {
  test('undo of toggleMark restores the exact prior MIXED per-position bit state', () => {
    const ed = new TpwEditor();
    ed.load('abcdef', 1);
    ed.toggleMark(2, 4, 1, true, 1, 1); // bold "cd" only -> off,off,on,on,off,off
    ed.toggleMark(0, 6, 1, true, 1, 2); // bold everything
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [[6, 1, 1]]);
    ed.undo();
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [
      [2, 1, 0],
      [2, 1, 1],
      [2, 1, 0],
    ]);
  });

  test('redo of toggleMark re-applies the original uniform toggle', () => {
    const ed = new TpwEditor();
    ed.load('abcdef', 1);
    ed.toggleMark(0, 6, 2, true, 1, 1);
    ed.undo();
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [[6, 1, 0]]);
    const pos = ed.redo();
    assert.equal(pos, 6);
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [[6, 1, 2]]);
  });

  test('undoing a mark toggle does not touch other bits or authorship', () => {
    const ed = new TpwEditor();
    ed.load('', 0);
    ed.applyEdit(0, 0, 'hello', 1, 1);
    ed.toggleMark(0, 5, 4, true, 1, 2); // underline all
    ed.toggleMark(1, 3, 1, true, 1, 3); // bold "el" too
    ed.undo(); // undoes only the bold toggle
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [[5, 1, 4]]);
  });

  test('a new edit after a mark undo still clears the redo stack', () => {
    const ed = new TpwEditor();
    ed.load('abc', 1);
    ed.toggleMark(0, 3, 1, true, 1, 1);
    ed.undo();
    ed.applyEdit(3, 3, 'd', 1, 2);
    assert.equal(ed.redo(), -1);
  });
});

describe('marks: docHash covers marks', () => {
  test('toggling a mark changes docHash even though text/author are identical, and reverts back', () => {
    const a = new TpwEditor();
    a.load('same text', 1);
    const b = new TpwEditor();
    b.load('same text', 1);
    assert.equal(a.docHash(), b.docHash());
    a.toggleMark(0, 4, 1, true, 1, 1);
    assert.notEqual(a.docHash(), b.docHash());
    a.toggleMark(0, 4, 1, false, 1, 2);
    assert.equal(a.docHash(), b.docHash(), 'hash matches again once marks match again');
  });
});

describe('changeLog: kind field distinguishes edit vs mark entries', () => {
  test('edit entries are kind "edit", mark entries are kind "mark" with a +/- preview', () => {
    const ed = new TpwEditor();
    ed.load('hello', 1);
    ed.applyEdit(5, 5, '!', 1, 1);
    ed.toggleMark(0, 5, 1, true, 1, 2);
    const log = ed.changeLog(2);
    assert.equal(log[0].kind, 'mark');
    assert.equal(log[0].preview, '+bold');
    assert.equal(log[0].from, 0);
    assert.equal(log[0].to, 5);
    assert.equal(log[1].kind, 'edit');
  });
});

describe('collab: mark steps (position-shift approximation, documented mock limitation)', () => {
  test('a mark toggle round-trips through collabSendable/collabReceive and both sides converge', () => {
    const server = new TpwServer();
    const alice = new TpwEditor();
    const bob = new TpwEditor();
    alice.load('hello world', 0);
    bob.load('hello world', 0);

    alice.toggleMark(0, 5, 1, true, 1, 1); // alice bolds "hello"
    const aSend = alice.collabSendable();
    assert.equal(aSend.batch.changes[0].kind, 'mark');
    server.tryReceive(aSend.version, aSend.batch);
    alice.collabReceive(aSend.batch, true, []);

    for (const batch of server.changesSince(bob.collabVersion())) {
      bob.collabReceive(batch, false, []);
    }
    assert.deepEqual(bob.blocks(0, 1)[0].spans, alice.blocks(0, 1)[0].spans);
    assert.equal(alice.docHash(), bob.docHash());
  });

  // The core sends one uniform Mark step per prior run; the mock used to
  // restore the runs locally and send nothing, so peers kept the toggle.
  test('undo of a toggle over mixed marks reaches the peer and both sides converge', () => {
    const server = new TpwServer();
    const alice = new TpwEditor();
    const bob = new TpwEditor();
    alice.load('hello world', 0);
    bob.load('hello world', 0);
    const sync = (from, to) => {
      const s = from.collabSendable();
      if (!s) return;
      server.tryReceive(s.version, s.batch);
      from.collabReceive(s.batch, true, []);
      for (const batch of server.changesSince(to.collabVersion())) to.collabReceive(batch, false, []);
    };

    alice.toggleMark(0, 3, 1, true, 1, 1); // "hel" bold
    alice.toggleMark(0, 8, 1, true, 1, 2); // "hello wo" bold over mixed runs
    sync(alice, bob);
    alice.undo();
    sync(alice, bob);

    assert.equal(alice.docHash(), bob.docHash());
    assert.deepEqual(bob.blocks(0, 1)[0].spans, alice.blocks(0, 1)[0].spans);
  });

  test('a remote mark op is position-shifted through a local unconfirmed insert', () => {
    const ed = new TpwEditor();
    ed.load('hello world', 0);
    ed.applyEdit(0, 0, 'XXX', 1, 1); // local unconfirmed insert at the very start
    // remote author bolds "world" using THEIR pre-insert coordinates [6, 11)
    const remoteBatch = { author: 9, changes: [{ kind: 'mark', from: 6, to: 11, mark: 1, on: true, timeMs: 2 }] };
    ed.collabReceive(remoteBatch, false, []);
    assert.equal(ed.text(0, ed.len()), 'XXXhello world');
    // "world" must have shifted right by the local insert's length (3), to [9, 14)
    assert.equal(ed.text(9, 14), 'world');
    assert.deepEqual(ed.blocks(0, 1)[0].spans, [
      [3, 1, 0], // "XXX", unaffected
      [6, 0, 0], // "hello " (original author 0, not bold)
      [5, 0, 1], // "world" (original author 0, now bold)
    ]);
  });
});

// --- v0.2 blocks (mirrors crates/treapwriter-core/src/block.rs) ----------------

describe('blocks: blockKind / setBlockKind / blocks', () => {
  test('a fresh doc is all paragraphs (kind 0), including the empty-doc single line', () => {
    const ed = new TpwEditor();
    assert.equal(ed.blockKind(0), 0);
    ed.load('title\nbody\n', 1); // 3 lines: "title", "body", ""
    assert.equal(ed.blockKind(0), 0);
    assert.equal(ed.blockKind(1), 0);
    assert.equal(ed.blockKind(2), 0);
  });

  test('blockKind is clamped-to-paragraph (not clamped-to-nearest-line) out of range', () => {
    const ed = new TpwEditor();
    ed.load('a\nb', 0);
    assert.equal(ed.blockKind(-1), 0);
    assert.equal(ed.blockKind(99), 0);
  });

  test('setBlockKind sets whole lines touched by [from, to); blocks() reports kind+text+spans', () => {
    const ed = new TpwEditor();
    ed.load('title\nbody\n', 1); // "title"=[0,6) "body"=[6,11) ""=[11,11)
    ed.setBlockKind(0, 0, 1, 1, 1.0); // H1, point range inside line 0
    assert.equal(ed.blockKind(0), 1);
    assert.equal(ed.blockKind(1), 0);
    const blocks = ed.blocks(0, ed.blockCount());
    assert.equal(blocks.length, 3);
    assert.deepEqual(blocks[0], { kind: 1, text: 'title', spans: [[5, 1, 0]], depth: 0, pos: 0, attrs: {} });
    assert.equal(blocks[1].kind, 0);
    assert.equal(blocks[1].text, 'body');
  });

  test('setBlockKind spanning multiple lines sets all of them', () => {
    const ed = new TpwEditor();
    ed.load('one\ntwo', 1);
    ed.setBlockKind(0, ed.len(), 2, 1, 1.0); // H2, whole doc
    assert.deepEqual(ed.blocks(0, 2).map((b) => b.kind), [2, 2]);
  });

  test('blocks(from, to) is viewport-scoped like lines(), exclusive of `to`', () => {
    const ed = new TpwEditor();
    ed.load('a\nb\nc\nd', 0);
    ed.setBlockKind(2, 2, 7, 1, 1.0); // quote line 1 ("b"), pos 2 = start of "b\nc\nd"
    const blocks = ed.blocks(1, 3);
    assert.deepEqual(blocks.map((b) => b.kind), [7, 0]);
    assert.deepEqual(blocks.map((b) => b.text), ['b', 'c']);
  });

  test('a no-selection (point) setBlockKind targets just the caret line, matching the real core', () => {
    const ed = new TpwEditor();
    ed.load('aaa\nbbb\nccc', 1);
    ed.setBlockKind(8, 8, 8, 1, 1.0); // pos 8 is inside "ccc" (line 2); CODE
    assert.deepEqual(ed.blocks(0, 3).map((b) => b.kind), [0, 0, 8]);
  });
});

describe('blocks: kinds stay in sync across line splits and merges (mirrors editor.rs)', () => {
  test('a newline inserted inside a line splits it in two; the head keeps the kind, the split-off half becomes a paragraph', () => {
    const ed = new TpwEditor();
    ed.load('aaa\nbbb\nccc', 1);
    ed.setBlockKind(0, 0, 1, 1, 1.0); // line0 = H1
    ed.setBlockKind(8, 8, 7, 1, 2.0); // line2 = quote
    assert.deepEqual(ed.blocks(0, 3).map((b) => b.kind), [1, 0, 7]);
    // Enter inside line0 ("aaa" -> "a" / "aa"): the head ("a") keeps H1; the
    // split-off tail ("aa") opens on the freshly inserted newline, a paragraph
    // (opening-token semantics).
    ed.applyEdit(1, 1, '\n', 1, 3.0);
    assert.equal(ed.blockCount(), 4);
    assert.deepEqual(ed.blocks(0, 4).map((b) => b.kind), [1, 0, 0, 7]);
  });

  test('deleting the newline merges the two split lines back, keeping the head kind', () => {
    const ed = new TpwEditor();
    ed.load('aaa\nbbb\nccc', 1);
    ed.setBlockKind(0, 0, 1, 1, 1.0); // line0 = H1
    ed.setBlockKind(8, 8, 7, 1, 2.0); // line2 = quote
    ed.applyEdit(1, 1, '\n', 1, 3.0); // split -> [H1, paragraph, paragraph, quote]
    ed.applyEdit(1, 2, '', 1, 4.0); // delete that newline -> merge back
    assert.equal(ed.blockCount(), 3);
    assert.deepEqual(ed.blocks(0, 3).map((b) => b.kind), [1, 0, 7]);
  });

  test('a multi-newline insert splits one line into several; only the head keeps the kind', () => {
    const ed = new TpwEditor();
    ed.load('x', 1);
    ed.setBlockKind(0, 0, 1, 1, 1.0); // H1
    ed.applyEdit(1, 1, '\ny\nz', 1, 2.0); // "x\ny\nz": 3 lines
    assert.equal(ed.blockCount(), 3);
    assert.deepEqual(ed.blocks(0, 3).map((b) => b.kind), [1, 0, 0]); // head kept; the two new lines are fresh paragraphs
  });

  test('deleting across a multi-line region merges everything into the head kind', () => {
    const ed = new TpwEditor();
    ed.load('aaa\nbbb\nccc\nddd', 1);
    ed.setBlockKind(0, 0, 1, 1, 1.0); // line0 ("aaa") = H1
    ed.setBlockKind(4, 4, 2, 1, 2.0); // line1 ("bbb") = H2
    ed.setBlockKind(8, 8, 7, 1, 3.0); // line2 ("ccc") = quote
    assert.deepEqual(ed.blocks(0, 4).map((b) => b.kind), [1, 2, 7, 0]);
    // delete "\nbbb\nccc\n" (positions 3..12): merges lines 0-2 into one, head (H1) wins
    ed.applyEdit(3, 12, '', 1, 4.0);
    assert.equal(ed.text(0, ed.len()), 'aaaddd');
    assert.equal(ed.blockCount(), 1);
    assert.deepEqual(ed.blocks(0, 1).map((b) => b.kind), [1]);
  });

  test('load() resets every line back to paragraph', () => {
    const ed = new TpwEditor();
    ed.load('a\nb', 0);
    ed.setBlockKind(0, ed.len(), 1, 1, 1.0);
    assert.deepEqual(ed.blocks(0, 2).map((b) => b.kind), [1, 1]);
    ed.load('x\ny\nz', 0);
    assert.deepEqual(ed.blocks(0, 3).map((b) => b.kind), [0, 0, 0]);
  });
});

describe('tables (insertTable)', () => {
  test('insertTable synthesizes a balanced TABLE > ROW > CELL > PARAGRAPH tree', () => {
    const ed = new TpwEditor();
    ed.insertTable(0, 2, 3, 1, 1.0);

    // 1 table + 2 rows + 6 cells (already counted as lines) + 6 duplicate
    // child paragraphs = 1 + 2 + 6 + 6 = 15 flat blocks.
    assert.equal(ed.blockCount(), 15);

    const blocks = ed.blocks(0, ed.blockCount());
    const tables = blocks.filter((b) => b.kind === BLOCK_KINDS.TABLE);
    const rows = blocks.filter((b) => b.kind === BLOCK_KINDS.ROW);
    const cells = blocks.filter((b) => b.kind === BLOCK_KINDS.CELL);

    assert.equal(tables.length, 1);
    assert.equal(tables[0].depth, 0);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.depth === 1));
    assert.equal(cells.length, 6);
    assert.ok(cells.every((c) => c.depth === 2));
    assert.ok(cells.every((c) => c.text === ''), 'freshly-inserted cells start empty');
  });

  test('typing into one cell does not leak into sibling cells', () => {
    const ed = new TpwEditor();
    ed.insertTable(0, 2, 2, 1, 1.0);

    // Cell (0,0)'s content starts at line 0 -> doc position 0.
    ed.applyEdit(0, 0, 'AAA', 1, 2.0);
    // Cell (1,1) is the 4th line (r=1,c=1 of a 2x2 table): line index 3.
    const cell11Start = ed.lineStarts[3];
    ed.applyEdit(cell11Start, cell11Start, 'BBB', 1, 3.0);

    const cellTexts = ed.blocks(0, ed.blockCount())
      .filter((b) => b.kind === BLOCK_KINDS.CELL)
      .map((b) => b.text);
    assert.deepEqual(cellTexts, ['AAA', '', '', 'BBB']);
  });

  test('blockAt resolves a position inside a cell to that cell own entry index', () => {
    const ed = new TpwEditor();
    ed.insertTable(0, 1, 2, 1, 1.0);
    // Flat order: TABLE(0) ROW(1) CELL(2) PARA(3) CELL(4) PARA(5).
    ed.applyEdit(0, 0, 'x', 1, 2.0);
    assert.equal(ed.blockAt(0), 2, 'position inside cell (0,0) resolves to its CELL entry');
  });

  test('an unrelated edit before the table shifts its registered startLine', () => {
    const ed = new TpwEditor();
    ed.load('a\nb', 1);
    ed.insertTable(ed.len(), 1, 2, 1, 1.0); // table's first cell lands on line 1 ("b")
    assert.equal(ed.tables[0].startLine, 1);
    // Insert a new line before the table.
    ed.applyEdit(0, 0, 'z\n', 1, 2.0);
    assert.equal(ed.tables[0].startLine, 2, 'table start shifts by the inserted line count');
  });
});

// --- Task 6 hand-off: _entryIndexOfLine monotonicity + tables registry -----

describe('blockAt monotonicity past a table (Task 6 hand-off: _entryIndexOfLine fix)', () => {
  test('blockAt is monotonically non-decreasing across every position of a doc with a table plus trailing content', () => {
    // Before this fix, _entryIndexOfLine advanced `idx` by `1 + rows +
    // rows*cols` when skipping past a registered table, forgetting the
    // per-cell duplicate PARAGRAPH _flatEntries also emits (rows*cols of
    // them) — undercounting by exactly that amount, so blockAt() for
    // content after a table PEAKED at the table's last cell then DROPPED
    // for whatever followed (see widget-caret.test.mjs's case 4, pre-fix).
    // Fixed to `1 + rows + 2*rows*cols`.
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    let prev = -1;
    for (let pos = 0; pos <= ed.len(); pos++) {
      const idx = ed.blockAt(pos);
      assert.ok(idx >= prev, `blockAt(${pos})=${idx} must be >= blockAt(${pos - 1})=${prev}`);
      prev = idx;
    }
    // Sanity: 'y' (the doc's last block) resolves to the last flat entry.
    assert.equal(ed.blockAt(ed.len()), ed.blockCount() - 1);
  });
});

describe('tables registry: dropped (not ghosted) when fully deleted (Task 6 hand-off)', () => {
  // Probe step from the brief, kept as a permanent regression test: insert a
  // 2x2 table into "x\ny", delete its full islandCharRange, and confirm no
  // TABLE/ROW/CELL entries survive — and, crucially, that the registry
  // stays clean under a LATER, unrelated edit too (a stale `tables` entry
  // would otherwise "ghost" a wrapper back onto whatever line ends up at
  // its old startLine — see mock-editor.js's file header).
  test('probe: full-table delete drops the registration; blocks() stays clean after a further unrelated edit', () => {
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    assert.equal(ed.blockCount(), 13);
    assert.deepEqual(ed.tables, [{ startLine: 1, rows: 2, cols: 2 }]);

    // islandCharRange(firstIdx:1, span:11) for this exact fixture is
    // {from:1,to:5} post-fix (derived and cross-checked directly against
    // computeIslandCharRange in widget-caret.test.mjs's case 4).
    ed.applyEdit(1, 5, '', 1, Date.now());

    assert.deepEqual(ed.text(0, ed.len()), 'x\ny');
    assert.equal(ed.blockCount(), 2);
    assert.deepEqual(
      ed.blocks(0, 2).map((b) => b.kind),
      [BLOCK_KINDS.PARAGRAPH, BLOCK_KINDS.PARAGRAPH],
      'no TABLE/ROW/CELL entries survive the delete',
    );
    assert.deepEqual(ed.tables, [], 'the stale registration is dropped, not left to ghost');

    // A later, unrelated edit must not resurrect anything.
    ed.applyEdit(ed.len(), ed.len(), 'Z', 1, Date.now());
    assert.equal(ed.blockCount(), 2, 'still exactly 2 blocks, not corrupted by a ghost wrapper');
    assert.deepEqual(ed.text(0, ed.len()), 'x\nyZ');
  });

  test('a table entirely BEFORE the edited region is neither dropped nor shifted (containment check does not over-trigger)', () => {
    const ed = new TpwEditor();
    ed.insertTable(0, 1, 2, 1, 0); // table occupies line 0-1
    ed.applyEdit(ed.len(), ed.len(), '\nz\nw', 1, 0); // unrelated content well after it
    assert.deepEqual(ed.tables, [{ startLine: 0, rows: 1, cols: 2 }]);
    // Delete part of the trailing "z\nw" — entirely after the table.
    const zLine = ed.lineStarts[2];
    ed.applyEdit(zLine, zLine + 1, '', 1, Date.now());
    assert.deepEqual(ed.tables, [{ startLine: 0, rows: 1, cols: 2 }], 'untouched: neither dropped nor shifted');
  });

  test('undo/redo of a grouped delete-old-table + insertTable-new-table stays consistent via public API', () => {
    // Mirrors the shape of a Task 6 table-ops.js rebuild: delete the whole
    // old table (bridging the leading separator back in, same trick
    // table-ops.js's rebuild() uses — see its doc comment) then insertTable
    // a differently-shaped new one, all in one group.
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);
    const preGroupText = ed.text(0, ed.len());

    ed.beginUndoGroup();
    ed.applyEdit(1, 5, '\n', 2, Date.now()); // delete the old 2x2 table, bridge the separator back in
    ed.insertTable(2, 3, 3, 2, Date.now()); // insert a new 3x3 table right after the bridge
    ed.endUndoGroup();
    const postGroupText = ed.text(0, ed.len());
    assert.deepEqual(ed.tables, [{ startLine: 1, rows: 3, cols: 3 }]);

    // One undo() call reverses the WHOLE group (it was pushed as a single
    // group) — verified by the doc being back to preGroupText below, not by
    // the exact caret value (that's just whatever the first-applied entry's
    // own reversal returns: entry.from(1) + entry.deletedText.length(4) = 5).
    ed.undo();
    assert.deepEqual(ed.text(0, ed.len()), preGroupText, 'undo restores the exact prior text');
    assert.deepEqual(ed.tables, [], 'no ghost registration left behind');
    assert.deepEqual(
      ed.blocks(0, ed.blockCount()).map((b) => b.kind),
      new Array(ed.blockCount()).fill(BLOCK_KINDS.PARAGRAPH),
      'no TABLE/ROW/CELL entries survive the undo (documented residual: structural markup does not round-trip through undo — see file header — only text/authorship do)',
    );

    ed.redo();
    assert.deepEqual(ed.text(0, ed.len()), postGroupText, 'redo reapplies the exact post-group text');
    assert.deepEqual(ed.tables.map(({ startLine, rows, cols }) => ({ startLine, rows, cols })), [{ startLine: 1, rows: 3, cols: 3 }], 'redo puts the new table back');
    assert.equal(ed.blocks(0, ed.blockCount()).filter((b) => b.kind === BLOCK_KINDS.CELL).length, 9);
  });

  test('deleting a table from its own first character leaves a paragraph, not a lone cell', () => {
    const ed = new TpwEditor();
    ed.load('\nafter', 1);
    ed.insertTable(0, 2, 2, 1, 0);
    ed.applyEdit(0, ed.lineStarts[4], '', 1, 0);
    assert.deepEqual(ed.toJSON().blocks.map((b) => b.kind), [BLOCK_KINDS.PARAGRAPH]);
  });

  test('undoing a table inserted on an empty line brings the line back as it was, and redo the table', () => {
    const ed = new TpwEditor();
    ed.load('Top\n\nafter', 1);
    ed.setBlockKind(4, 4, BLOCK_KINDS.BULLET, 1, 0);
    ed.setBlockAttr(4, 4, 'indent', '2', 1, 0);
    const before = JSON.stringify(ed.toJSON());
    ed.insertTable(4, 2, 2, 1, 0);
    const after = JSON.stringify(ed.toJSON());
    for (let i = 0; i < 2; i++) {
      ed.undo();
      assert.equal(JSON.stringify(ed.toJSON()), before);
      ed.redo();
      assert.equal(JSON.stringify(ed.toJSON()), after);
    }
  });
});

describe('blockModel capability marker (Task 6 review fix wave)', () => {
  test("TpwEditor exposes blockModel === 'newline' (the real wasm editor has no such property)", () => {
    const ed = new TpwEditor();
    assert.equal(ed.blockModel, 'newline');
  });
});

// Task 6 review fix wave, HIGH-2: the registry drop condition was line-index
// based and blind to whether anything was actually DELETED, so a zero-width
// edit (typing) that merely landed on a table's one-and-only line (a 1x1
// table's sole cell) dropped the registration outright — and table-ops.js's
// OWN deleteRow-on-2x1/deleteCol-on-1x2 rebuilds tripped it (their surviving
// cell became an unrecognized 1x1 "table"). Fixed to a char-range,
// deletion-only containment check (`_spliceDocAndPieces`): drop only when
// `to > from` (something was actually removed) AND the removed range fully
// covers the table's own [start, end].
describe('tables registry: char-range (not line-index) containment (Task 6 review fix wave, HIGH-2)', () => {
  test('(a) typing into a 1x1 cell (zero-width insert) keeps the registration', () => {
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 1, 1, 1, 0);
    const cellPos = ed.lineStarts[ed.tables[0].startLine];

    ed.applyEdit(cellPos, cellPos, 'Q', 1, Date.now());

    assert.deepEqual(ed.tables, [{ startLine: 1, rows: 1, cols: 1 }]);
    assert.equal(ed.text(0, ed.len()), 'x\nQ');
  });

  test('(b) a single-char delete inside a 1x1 cell whose text survives keeps the registration', () => {
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 1, 1, 1, 0);
    const cellPos = ed.lineStarts[ed.tables[0].startLine];
    ed.applyEdit(cellPos, cellPos, 'ab', 1, 0);
    assert.deepEqual(ed.tables, [{ startLine: 1, rows: 1, cols: 1 }], 'sanity: filling a cell must not itself drop it (this IS the HIGH-2 bug otherwise)');

    ed.applyEdit(cellPos, cellPos + 1, '', 1, Date.now()); // delete just 'a'; 'b' survives

    assert.deepEqual(ed.tables, [{ startLine: 1, rows: 1, cols: 1 }]);
    assert.equal(ed.text(0, ed.len()), 'x\nb');
  });

  test('(c) deleteRow-style rebuild on a 2x1 with text in the surviving cell yields a working 1x1 (tableModel non-null)', () => {
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 1, 1, 0);
    ed.applyEdit(ed.lineStarts[ed.tables[0].startLine + 1], ed.lineStarts[ed.tables[0].startLine + 1], 'z', 1, 0);
    const t = ed.tables[0];
    const from = t.startLine === 0 ? 0 : ed.lineStarts[t.startLine] - 1;
    const afterLine = t.startLine + t.rows * t.cols;
    const to = afterLine < ed.lineStarts.length ? ed.lineStarts[afterLine] - 1 : ed.len();

    // The same delete(+bridge)/insertTable/refill sequence table-ops.js's
    // rebuild() performs for deleteRow(at=0) on this exact 2x1 shape.
    ed.applyEdit(from, to, '\n', 1, Date.now());
    const insertAt = from + 1;
    ed.insertTable(insertAt, 1, 1, 1, Date.now());
    ed.applyEdit(insertAt, insertAt, 'z', 1, Date.now());

    assert.equal(ed.text(0, ed.len()), 'x\nz');
    assert.deepEqual(ed.tables, [{ startLine: 1, rows: 1, cols: 1 }]);
    const model = tableModel(ed.blocks(0, ed.blockCount()), ed.blockAt(insertAt) - 2);
    assert.ok(model, 'tableModel must resolve a real table, not null, for the surviving 1x1');
    assert.equal(model.grid[0][0].text, 'z');
  });

  test('(d) a full-range delete of the whole table still drops the registration (no regression)', () => {
    // Same canonical fixture/scenario as the "probe" test above — restated
    // explicitly here as the 4th of the review's 4 required (a)-(d) cases.
    const ed = new TpwEditor();
    ed.load('x\n', 1);
    ed.insertTable(ed.len(), 2, 2, 1, 0);
    ed.applyEdit(ed.len(), ed.len(), '\ny', 1, 0);

    ed.applyEdit(1, 5, '', 1, Date.now());

    assert.deepEqual(ed.tables, []);
    assert.equal(ed.text(0, ed.len()), 'x\ny');
  });
});

// Mirrors treapwriter-core's opt-in typing coalescing and undo limit, so the
// view's undo granularity is the same on either backend.
describe('undo coalescing and limit (core parity)', () => {
  function typeAt(ed, pos, chars, t0, gapMs, author = 1) {
    let t = t0;
    for (const ch of chars) {
      ed.applyEdit(pos, pos, ch, author, t);
      pos += ch.length;
      t += gapMs;
    }
    return pos;
  }

  test('off by default: every applyEdit is its own undo press', () => {
    const ed = new TpwEditor();
    ed.load('', 1);
    typeAt(ed, 0, 'ab', 0, 10);
    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'a');
  });

  test('a burst within the window is one press; a pause starts the next', () => {
    const ed = new TpwEditor();
    ed.load('', 1);
    ed.setUndoCoalesceMs(500);
    const end = typeAt(ed, 0, 'hello', 0, 80);
    typeAt(ed, end, ' world', 2000, 80);
    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'hello');
    ed.undo();
    assert.equal(ed.text(0, ed.len()), '');
    assert.equal(ed.undo(), -1);
    ed.redo();
    assert.equal(ed.text(0, ed.len()), 'hello');
  });

  test('typing over several lines and on is one press', () => {
    const ed = new TpwEditor();
    ed.load('one\ntwo\nthree', 1);
    ed.setUndoCoalesceMs(500);
    const before = ed.text(0, ed.len());
    ed.applyEdit(1, 9, 'x', 1, 0);
    ed.applyEdit(2, 2, 'y', 1, 80);
    ed.undo();
    assert.equal(ed.text(0, ed.len()), before);
    assert.equal(ed.undo(), -1);
  });

  test('typing goes on from an undo group when told so', () => {
    for (const told of [false, true]) {
      const ed = new TpwEditor();
      ed.load('abc', 1);
      ed.setUndoCoalesceMs(500);
      ed.beginUndoGroup();
      ed.applyEdit(0, 3, '', 1, 0);
      ed.applyEdit(0, 0, 'x', 1, 0);
      ed.endUndoGroup();
      if (told) ed.startTypingRun(0, 1, 1, 0);
      ed.applyEdit(1, 1, 'y', 1, 80);
      ed.undo();
      assert.equal(ed.text(0, ed.len()), told ? 'abc' : 'x');
    }
  });

  test('text put where a group took a selection away joins its undo entry when told so', () => {
    for (const told of [false, true]) {
      const ed = new TpwEditor();
      ed.load('abc', 1);
      ed.setUndoCoalesceMs(500);
      ed.beginUndoGroup();
      ed.applyEdit(0, 2, '', 1, 0);
      ed.endUndoGroup();
      if (told) ed.startTypingRun(0, 0, 1, 9000);
      ed.applyEdit(0, 0, 'x', 1, 9000);
      ed.undo();
      assert.equal(ed.text(0, ed.len()), told ? 'abc' : 'c');
    }
  });

  test('backspacing is one press, and never merges with the typing before it', () => {
    const ed = new TpwEditor();
    ed.load('', 1);
    ed.setUndoCoalesceMs(500);
    typeAt(ed, 0, 'abcd', 0, 10);
    ed.applyEdit(3, 4, '', 1, 50);
    ed.applyEdit(2, 3, '', 1, 60);
    assert.equal(ed.text(0, ed.len()), 'ab');
    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'abcd');
    ed.undo();
    assert.equal(ed.text(0, ed.len()), '');
  });

  test('a newline, another author, a mark, or an undo breaks the run', () => {
    const cases = {
      newline: (ed) => ed.applyEdit(2, 2, '\n', 1, 20),
      author: (ed) => ed.applyEdit(2, 2, 'z', 2, 20),
      mark: (ed) => ed.toggleMark(0, 1, 1, true, 1, 20),
      undo: (ed) => {
        ed.undo();
        ed.redo();
      },
    };
    for (const [name, breakRun] of Object.entries(cases)) {
      const ed = new TpwEditor();
      ed.load('', 1);
      ed.setUndoCoalesceMs(500);
      typeAt(ed, 0, 'ab', 0, 10);
      breakRun(ed);
      const before = ed.text(0, ed.len());
      ed.applyEdit(ed.len(), ed.len(), 'c', 1, 30);
      ed.undo();
      assert.equal(ed.text(0, ed.len()), before, name);
    }
  });

  function peers(text) {
    const a = new TpwEditor();
    const b = new TpwEditor();
    a.load(text, 1);
    b.load(text, 1);
    a.setUndoCoalesceMs(500);
    return [a, b];
  }

  test('a remote batch outside the run keeps it open', () => {
    const server = new TpwServer();
    const [a, b] = peers('');
    typeAt(a, 0, 'ab', 0, 10);
    b.applyEdit(0, 0, 'Z', 2, 5);
    const sent = b.collabSendable();
    assert.equal(server.tryReceive(sent.version, sent.batch), 1);
    let caret = 2;
    for (const batch of server.changesSince(a.collabVersion())) {
      [caret] = a.collabReceive(batch, false, [caret]);
    }
    a.applyEdit(caret, caret, 'c', 1, 30);
    assert.equal(a.text(0, a.len()), 'Zabc');
    a.undo();
    assert.equal(a.text(0, a.len()), 'Z');
    assert.equal(a.undo(), -1);
  });

  test('a remote batch keeps a backspace run open', () => {
    const [a, b] = peers('hello');
    b.applyEdit(0, 0, 'X', 2, 0);
    a.applyEdit(4, 5, '', 1, 0);
    a.collabReceive(b.collabSendable().batch, false, []);
    a.applyEdit(4, 5, '', 1, 10);
    assert.equal(a.text(0, a.len()), 'Xhel');
    a.undo();
    assert.equal(a.text(0, a.len()), 'Xhello');
  });

  test('remote text inside the run ends it', () => {
    const [a, b] = peers('hello');
    a.applyEdit(5, 5, '1', 1, 0);
    a.applyEdit(6, 6, '2', 1, 5);
    const mine = a.collabSendable().batch;
    b.collabReceive(mine, false, []);
    a.collabReceive(mine, true, []);
    // The peer types between the two.
    b.applyEdit(6, 6, 'X', 2, 10);
    const [caret] = a.collabReceive(b.collabSendable().batch, false, [7]);
    assert.equal(a.text(0, a.len()), 'hello1X2');
    a.applyEdit(caret, caret, '3', 1, 20);
    a.undo();
    assert.equal(a.text(0, a.len()), 'hello1X2');
    a.undo();
    assert.equal(a.text(0, a.len()), 'helloX');
  });

  test('a remote type-over inside the run ends it', () => {
    const [a, b] = peers('hello');
    typeAt(a, 5, 'abc', 0, 1);
    const mine = a.collabSendable().batch;
    b.collabReceive(mine, false, []);
    a.collabReceive(mine, true, []);
    // Same length as the run's text, so only a per-change check sees it.
    b.applyEdit(6, 7, 'X', 2, 3);
    a.collabReceive(b.collabSendable().batch, false, []);
    assert.equal(a.text(0, a.len()), 'helloaXc');
    a.applyEdit(8, 8, 'd', 1, 4);
    a.undo();
    assert.equal(a.text(0, a.len()), 'helloaXc');
  });

  test('an explicit group never merges with the typing before it', () => {
    const ed = new TpwEditor();
    ed.load('', 1);
    ed.setUndoCoalesceMs(500);
    typeAt(ed, 0, 'ab', 0, 10);
    ed.beginUndoGroup();
    ed.applyEdit(2, 2, 'c', 1, 20);
    ed.endUndoGroup();
    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'ab');
  });

  test('undo of a range delete restores the kinds of the lines it merged away', () => {
    const ed = new TpwEditor();
    ed.load('a\nb\nc', 1);
    ed.setBlockKind(2, 2, BLOCK_KINDS.H1, 1, 0);
    ed.setBlockKind(4, 4, BLOCK_KINDS.BULLET, 1, 0);
    const kinds = () => [0, 1, 2].slice(0, ed.blockCount()).map((i) => ed.blockKind(i));
    assert.deepEqual(kinds(), [BLOCK_KINDS.PARAGRAPH, BLOCK_KINDS.H1, BLOCK_KINDS.BULLET]);

    ed.applyEdit(1, 4, '', 1, 10);
    assert.equal(ed.text(0, ed.len()), 'ac');
    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'a\nb\nc');
    assert.deepEqual(kinds(), [BLOCK_KINDS.PARAGRAPH, BLOCK_KINDS.H1, BLOCK_KINDS.BULLET]);
  });

  test('setUndoLimit keeps only the newest presses', () => {
    const ed = new TpwEditor();
    ed.load('', 1);
    typeAt(ed, 0, 'abcde', 0, 1000);
    ed.setUndoLimit(2);
    while (ed.undo() !== -1) {}
    assert.equal(ed.text(0, ed.len()), 'abc');
  });
});

describe('the place a piece search stopped at', () => {
  test('is right after any edit, so searching from the top finds the same pieces', () => {
    let seed = 11;
    const rand = (n) => (seed = (seed * 48271) % 0x7fffffff) % n;
    const kept = new TpwEditor();
    const fresh = new TpwEditor();
    for (const ed of [kept, fresh]) ed.load('abcdefghij'.repeat(6), 0);
    for (let step = 0; step < 3000; step++) {
      const len = kept.len();
      const from = rand(len + 1);
      const to = Math.min(len, from + rand(9));
      const [op, bit, value, author] = [rand(8), 1 << rand(3), ['a', 'b', null][rand(3)], rand(3)];
      for (const ed of [kept, fresh]) {
        // A new array has no place kept for it.
        if (ed === fresh) ed.pieces = [...ed.pieces];
        if (op < 2) ed.applyEdit(from, len > 80 ? to : from, 'xyz\n', author, step, 0);
        else if (op < 4) ed.toggleMark(from, to, bit, op === 2, author, step);
        else if (op < 7) ed.setMarkAttr(from, to, bit & 1 ? 'color' : 'font', value, author, step);
        else ed.undo();
      }
      assert.deepEqual(kept.pieces, fresh.pieces, `step ${step}`);
    }
  });
});
