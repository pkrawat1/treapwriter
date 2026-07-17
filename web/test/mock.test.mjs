// node --test suite for web/src/mock-editor.js — no DOM/performance APIs used here,
// so this runs standalone under plain Node and gates UI development on a trustworthy
// mock (per spec §5's frozen JS API).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WgEditor, WgServer } from '../src/mock-editor.js';

function linesText(ed, from, to) {
  return ed.lines(from, to).map((l) => l.text);
}

describe('load / basic queries', () => {
  test('empty editor has one empty line', () => {
    const ed = new WgEditor();
    assert.equal(ed.len(), 0);
    assert.equal(ed.lineCount(), 1);
    assert.deepEqual(ed.lines(0, 1), [{ text: '', spans: [] }]);
  });

  test('load seeds doc, spans, and resets history/collab', () => {
    const ed = new WgEditor();
    ed.applyEdit(0, 0, 'stale', 1, 1);
    ed.load('abc\ndef\nghi', 7);
    assert.equal(ed.len(), 11);
    assert.equal(ed.lineCount(), 3);
    assert.deepEqual(linesText(ed, 0, 3), ['abc', 'def', 'ghi']);
    assert.equal(ed.lines(0, 1)[0].spans[0][1], 7);
    assert.equal(ed.undo(), -1, 'history must be cleared by load');
    assert.equal(ed.collabVersion(), 0);
    assert.equal(ed.collabSendable(), null);
  });

  test('lineOfPos / posOfLine round-trip', () => {
    const ed = new WgEditor();
    ed.load('abc\ndef\nghi', 0);
    assert.equal(ed.lineOfPos(0), 0);
    assert.equal(ed.lineOfPos(3), 0); // the \n itself belongs to its line
    assert.equal(ed.lineOfPos(4), 1);
    assert.equal(ed.lineOfPos(10), 2);
    assert.equal(ed.posOfLine(0), 0);
    assert.equal(ed.posOfLine(1), 4);
    assert.equal(ed.posOfLine(2), 8);
  });

  test('text() slices with clamping', () => {
    const ed = new WgEditor();
    ed.load('hello world', 0);
    assert.equal(ed.text(0, 5), 'hello');
    assert.equal(ed.text(6, 999), 'world');
    assert.equal(ed.text(-5, 3), 'hel');
  });
});

describe('applyEdit + spans', () => {
  test('insert attributes new text to the given author', () => {
    const ed = new WgEditor();
    ed.load('hello world', 0);
    const newLen = ed.applyEdit(5, 5, ' there', 1, 100);
    assert.equal(newLen, 17);
    assert.equal(ed.text(0, ed.len()), 'hello there world');
    const [line] = ed.lines(0, 1);
    assert.equal(line.text, 'hello there world');
    // author 0 run, then author 1 run, then author 0 run
    assert.deepEqual(line.spans, [
      [5, 0],
      [6, 1],
      [6, 0],
    ]);
  });

  test('replacing a selection deletes old span and inserts the new author run', () => {
    const ed = new WgEditor();
    ed.load('aaaa', 1);
    ed.applyEdit(1, 3, 'XY', 2, 100);
    assert.equal(ed.text(0, ed.len()), 'aXYa');
    assert.deepEqual(ed.lines(0, 1)[0].spans, [
      [1, 1],
      [2, 2],
      [1, 1],
    ]);
  });

  test('adjacent same-author runs coalesce', () => {
    const ed = new WgEditor();
    ed.load('', 0);
    ed.applyEdit(0, 0, 'foo', 1, 1);
    ed.applyEdit(3, 3, 'bar', 1, 2);
    assert.deepEqual(ed.lines(0, 1)[0].spans, [[6, 1]]);
  });

  test('multi-line insert updates line index incrementally', () => {
    const ed = new WgEditor();
    ed.load('abc\ndef\nghi', 0);
    // insert "X\nY" inside "def" (between d and e, doc pos 5)
    ed.applyEdit(5, 5, 'X\nY', 3, 1);
    assert.equal(ed.text(0, ed.len()), 'abc\ndX\nYef\nghi');
    assert.equal(ed.lineCount(), 4);
    assert.deepEqual(linesText(ed, 0, 4), ['abc', 'dX', 'Yef', 'ghi']);
  });

  test('deleting across lines merges them and shrinks the line index', () => {
    const ed = new WgEditor();
    ed.load('abc\ndef\nghi', 0);
    ed.applyEdit(3, 8, '', 0, 1); // remove "\ndef\n"
    assert.equal(ed.text(0, ed.len()), 'abcghi');
    assert.equal(ed.lineCount(), 1);
    assert.deepEqual(linesText(ed, 0, 1), ['abcghi']);
  });

  test('trailing newline creates one more empty line, like most editors', () => {
    const ed = new WgEditor();
    ed.load('abc\n', 0);
    assert.equal(ed.lineCount(), 2);
    assert.deepEqual(linesText(ed, 0, 2), ['abc', '']);
  });

  test('lines(from, to) is exclusive of `to`', () => {
    const ed = new WgEditor();
    ed.load('a\nb\nc\nd', 0);
    assert.deepEqual(linesText(ed, 1, 3), ['b', 'c']);
  });

  test('surrogate-pair (emoji) text survives edits and slicing', () => {
    const ed = new WgEditor();
    const grin = '\u{1F600}'; // 😀 - one astral char, two UTF-16 units
    ed.load(`a${grin}b`, 0);
    assert.equal(ed.len(), 4); // 'a' + 2 units + 'b'
    ed.applyEdit(3, 3, 'X', 1, 1); // insert right after the emoji, before 'b'
    assert.equal(ed.text(0, ed.len()), `a${grin}Xb`);
    // deleting the emoji as one unit (positions 1..3) removes it cleanly
    const ed2 = new WgEditor();
    ed2.load(`a${grin}b`, 0);
    ed2.applyEdit(1, 3, '', 0, 1);
    assert.equal(ed2.text(0, ed2.len()), 'ab');
  });
});

describe('undo / redo with authorship restore', () => {
  test('undo removes an insertion and returns the caret position', () => {
    const ed = new WgEditor();
    ed.load('hello', 0);
    ed.applyEdit(5, 5, ' world', 1, 1);
    const caret = ed.undo();
    assert.equal(ed.text(0, ed.len()), 'hello');
    assert.equal(caret, 5);
  });

  test('undo of a replace restores the ORIGINAL per-author spans, not the undoer', () => {
    const ed = new WgEditor();
    ed.load('aaaa', 1); // all authored by 1
    ed.applyEdit(1, 3, 'ZZ', 9, 1); // author 9 overwrites the middle two chars
    assert.deepEqual(ed.lines(0, 1)[0].spans, [
      [1, 1],
      [2, 9],
      [1, 1],
    ]);
    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'aaaa');
    // restored text must show author 1 again across the whole run (coalesced), not author 9
    assert.deepEqual(ed.lines(0, 1)[0].spans, [[4, 1]]);
  });

  test('undo of a mixed-authorship deletion restores each run to its own author', () => {
    const ed = new WgEditor();
    ed.load('', 0);
    ed.applyEdit(0, 0, 'aaa', 1, 1); // author 1: "aaa"
    ed.applyEdit(3, 3, 'bbb', 2, 2); // author 2: "bbb" -> doc "aaabbb"
    ed.applyEdit(1, 5, '', 3, 3); // author 3 deletes "aabb" spanning both runs -> doc "ab"
    assert.equal(ed.text(0, ed.len()), 'ab');
    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'aaabbb');
    assert.deepEqual(ed.lines(0, 1)[0].spans, [
      [3, 1],
      [3, 2],
    ]);
  });

  test('redo re-applies the original edit and can be undone again', () => {
    const ed = new WgEditor();
    ed.load('hello', 0);
    ed.applyEdit(5, 5, '!', 1, 1);
    ed.undo();
    const caret = ed.redo();
    assert.equal(ed.text(0, ed.len()), 'hello!');
    assert.equal(caret, 6);
    assert.deepEqual(ed.lines(0, 1)[0].spans, [
      [5, 0],
      [1, 1],
    ]);
    ed.undo();
    assert.equal(ed.text(0, ed.len()), 'hello');
  });

  test('a new edit clears the redo stack', () => {
    const ed = new WgEditor();
    ed.load('hello', 0);
    ed.applyEdit(5, 5, '!', 1, 1);
    ed.undo();
    ed.applyEdit(5, 5, '?', 1, 2);
    assert.equal(ed.redo(), -1);
  });

  test('undo on an empty stack returns -1 and is a no-op', () => {
    const ed = new WgEditor();
    ed.load('x', 0);
    assert.equal(ed.undo(), -1);
    assert.equal(ed.text(0, ed.len()), 'x');
  });
});

describe('changeLog', () => {
  test('newest first, with author/time/position/counts/preview', () => {
    const ed = new WgEditor();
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
    const ed = new WgEditor();
    ed.load('', 0);
    for (let i = 0; i < 5; i++) ed.applyEdit(ed.len(), ed.len(), 'x', 1, i);
    assert.equal(ed.changeLog(2).length, 2);
  });

  test('long inserts are truncated and newlines rendered visibly', () => {
    const ed = new WgEditor();
    ed.load('', 0);
    ed.applyEdit(0, 0, `line one\nline two ${'x'.repeat(40)}`, 1, 1);
    const [entry] = ed.changeLog(1);
    assert.ok(entry.preview.length <= 40);
    assert.ok(entry.preview.includes('⏎'));
  });
});

describe('deletions (tombstones)', () => {
  test('tombstone keeps the ORIGINAL author of the deleted text, not the deleter', () => {
    const ed = new WgEditor();
    ed.load('hello world', 7); // all of it authored by 7
    ed.applyEdit(5, 11, '', 1, 1); // author 1 performs the delete of " world"
    const dels = ed.deletions(0, ed.len());
    assert.equal(dels.length, 1);
    assert.equal(dels[0].pos, 5);
    assert.equal(dels[0].text, ' world');
    assert.equal(dels[0].author, 7, 'attributed to who wrote it, not who deleted it');
  });

  test('window filtering excludes tombstones outside [from, to]', () => {
    const ed = new WgEditor();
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
    const ed = new WgEditor();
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
    const a = new WgEditor();
    a.load('same text', 3);
    const b = new WgEditor();
    b.load('same text', 3);
    assert.equal(a.docHash(), b.docHash());
  });

  test('differing authorship changes the hash even with identical text', () => {
    const a = new WgEditor();
    a.load('same text', 1);
    const b = new WgEditor();
    b.load('same text', 2);
    assert.notEqual(a.docHash(), b.docHash());
  });

  test('differing text changes the hash', () => {
    const a = new WgEditor();
    a.load('abc', 0);
    const b = new WgEditor();
    b.load('abd', 0);
    assert.notEqual(a.docHash(), b.docHash());
  });
});

describe('collab: server + non-overlapping rebase (simplified OT)', () => {
  test('tryReceive rejects a stale version and accepts a current one', () => {
    const server = new WgServer();
    assert.equal(server.version(), 0);
    const bad = server.tryReceive(1, { author: 1, changes: [{ from: 0, delLen: 0, ins: 'x', timeMs: 1 }] });
    assert.equal(bad, -1);
    const ok = server.tryReceive(0, { author: 1, changes: [{ from: 0, delLen: 0, ins: 'x', timeMs: 1 }] });
    assert.equal(ok, 1);
    assert.equal(server.version(), 1);
  });

  test('changesSince returns whole batches from the requested version onward', () => {
    const server = new WgServer();
    server.tryReceive(0, { author: 1, changes: [{ from: 0, delLen: 0, ins: 'a', timeMs: 1 }] });
    server.tryReceive(1, { author: 2, changes: [{ from: 1, delLen: 0, ins: 'bb', timeMs: 2 }] });
    assert.equal(server.changesSince(0).length, 2);
    assert.equal(server.changesSince(1).length, 1);
    assert.equal(server.changesSince(3).length, 0);
  });

  test('two clients editing non-overlapping regions converge to the same doc', () => {
    const server = new WgServer();
    const alice = new WgEditor();
    const bob = new WgEditor();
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
    const ed = new WgEditor();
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
    const ed = new WgEditor();
    ed.load('hello world', 0);
    // caret sitting right after "hello" (pos 5); a remote insert at pos 0 should push it right
    const remoteBatch = { author: 9, changes: [{ from: 0, delLen: 0, ins: 'XXX', timeMs: 1 }] };
    const mapped = ed.collabReceive(remoteBatch, false, [5]);
    assert.equal(ed.text(0, ed.len()), 'XXXhello world');
    assert.deepEqual(mapped, [8]);
  });
});
