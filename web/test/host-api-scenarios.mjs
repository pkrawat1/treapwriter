// Host API scenarios shared by the mock suite (web/test/host-api.test.mjs)
// and the wasm suite (crates/treapwriter-wasm/tests-node/host-api.test.mjs):
// the change feed (lastChanges, mapPositions, mapCarets), untracked edits and
// the setters that say whether they applied. Each runs against one backend's
// { TpwEditor } and returns what a host would read, with positions relative
// to a block's content start, so the core's sentinel tokens and the mock's
// newlines cannot show through and both are held to one `expected`.
import { at } from './formatting-scenarios.mjs';

const editor = (TpwEditor, text) => {
  const e = new TpwEditor();
  e.load(text, 0);
  return e;
};
// Block `i`'s text.
const text = (e, i = 0) => e.blocks(i, i + 1)[0].text;
// `changes` with `from` relative to block 0's content start.
const rel = (e, changes) => changes.map((c) => ({ ...c, from: c.from - at(e, 0) }));
const send = (from, to) => {
  const s = from.collabSendable();
  to.collabReceive(s.batch, false, []);
  from.collabReceive(s.batch, true, []);
};

// People at the end of the paragraph 'x', each doing what is in their script
// when `order` says it is their turn: a letter types it at their caret, '<' is
// Backspace, 'u' undo, 'r' redo, '.' hears what the server has and '>' sends
// after that. Returns everybody's text once all have heard of everything.
function typeTogether(TpwEditor, scripts, order) {
  const log = [];
  const people = scripts.map((script, i) => {
    const e = editor(TpwEditor, 'x');
    return { e, script: [...script], author: i + 1, caret: at(e, 0, 1), heard: 0 };
  });
  const act = (p, what) => {
    const { e, author } = p;
    const edit = (from, to, put) => {
      const was = e.len();
      e.applyEdit(from, to, put, author, 0);
      p.caret = to + e.len() - was;
    };
    if (what === '<') edit(p.caret - 1, p.caret, '');
    else if (what === 'u') p.caret = e.undo();
    else if (what === 'r') p.caret = e.redo();
    else if (what !== '.' && what !== '>') edit(p.caret, p.caret, what);
    else {
      for (; p.heard < log.length; p.heard++) {
        const { by, batch } = log[p.heard];
        const seq = e.changeSeq();
        e.collabReceive(batch, by === p, []);
        [p.caret] = e.mapCarets([p.caret], seq, author);
      }
      const sendable = what === '>' && e.collabSendable();
      if (sendable) log.push({ by: p, batch: sendable.batch });
    }
  };
  for (const i of order) act(people[i], people[i].script.shift());
  for (const what of '>.') for (const p of people) act(p, what);
  return people.map((p) => text(p.e));
}

// Every order in which people with this many turns each can come.
function* orders(left, so = []) {
  if (left.every((n) => n === 0)) yield so;
  for (const [i, n] of left.entries()) if (n) yield* orders(left.with(i, n - 1), [...so, i]);
}

// The orders in which `scripts` do not leave each of `words` in one piece, or
// not everybody with one text, with the texts.
function broken(TpwEditor, scripts, words) {
  const out = [];
  for (const order of orders(scripts.map((s) => s.length))) {
    const texts = typeTogether(TpwEditor, scripts, order);
    const whole = words.every((w) => texts[0].includes(w)) && texts[0].length === 1 + words.join('').length;
    if (!whole || texts.some((t) => t !== texts[0])) out.push([order.join(''), ...texts]);
  }
  return out;
}

export const scenarios = [
  {
    name: "typing 'ab' at 3 is reported as one change",
    run({ TpwEditor }) {
      const e = editor(TpwEditor, 'hello world');
      const seq = e.changeSeq();
      const fresh = e.lastChanges();
      e.applyEdit(at(e, 0, 3), at(e, 0, 3), 'ab', 1, 0);
      const typed = e.lastChanges();
      // Marks and kinds move no position, so they are no application.
      e.toggleMark(at(e, 0, 1), at(e, 0, 4), 1, true, 1, 1);
      e.setBlockKind(at(e, 0), at(e, 0), 1, 1, 2);
      const after = e.lastChanges();
      e.applyEdit(at(e, 0, 1), at(e, 0, 3), '\u{1F600}', 1, 3);
      return {
        fresh: [fresh.seq - seq, fresh.remote, fresh.changes],
        typed: [typed.seq - seq, typed.remote, rel(e, typed.changes)],
        unchanged: after.seq - seq,
        astral: rel(e, e.lastChanges().changes),
        seq: e.changeSeq() - seq,
      };
    },
    expected: {
      fresh: [0, false, []],
      typed: [1, false, [{ from: 3, delLen: 0, insLen: 2 }]],
      unchanged: 1,
      astral: [{ from: 1, delLen: 2, insLen: 2 }],
      seq: 2,
    },
  },
  {
    name: 'mapPositions carries a range over an insert, a delete, an undo and a redo',
    run({ TpwEditor }) {
      const e = editor(TpwEditor, 'hello brave world');
      const seq = e.changeSeq();
      const range = [at(e, 0, 7), at(e, 0, 12)];
      const map = (since = seq, assoc) => {
        const out = e.mapPositions(range, since, assoc);
        return out && Array.from(out, (p) => p - at(e, 0));
      };
      e.applyEdit(at(e, 0), at(e, 0), 'abcd', 1, 0);
      const inserted = map();
      e.applyEdit(at(e, 0, 9), at(e, 0, 13), '', 1, 1);
      const deleted = map();
      e.undo();
      e.undo();
      const undone = map();
      e.redo();
      const redone = map();
      const now = e.changeSeq();
      // An insert exactly on the range's end: after it, or before when asked.
      e.applyEdit(at(e, 0, redone[1]), at(e, 0, redone[1]), 'xy', 1, 2);
      return {
        inserted,
        deleted,
        undone,
        redone,
        same: map(e.changeSeq()),
        onInsert: [map()[1] - redone[1], map(seq, -1)[1] - redone[1], now - seq],
        never: [map(e.changeSeq() + 1), map(-1), map(1.5)],
      };
    },
    expected: {
      inserted: [11, 16],
      deleted: [9, 12],
      // The first position sat in the deleted text, so it stays where that
      // collapsed to when the undo brings the text back.
      undone: [9, 12],
      redone: [13, 16],
      same: [7, 12],
      onInsert: [2, 0, 5],
      never: [null, null, null],
    },
  },
  {
    name: 'changesSince lists every change of several applications, in order',
    run({ TpwEditor }) {
      const e = editor(TpwEditor, 'hello world');
      const seq = e.changeSeq();
      const none = e.changesSince(seq);
      e.applyEdit(at(e, 0, 5), at(e, 0, 5), ' \u{1F600}', 1, 0);
      e.beginUndoGroup();
      e.applyEdit(at(e, 0), at(e, 0, 2), '', 1, 1);
      e.applyEdit(at(e, 0), at(e, 0), 'J', 1, 2);
      e.endUndoGroup();
      e.toggleMark(at(e, 0), at(e, 0, 2), 1, true, 1, 3);
      e.undo();
      const all = rel(e, e.changesSince(seq));
      // Applied to the old text they give the new one.
      let doc = 'hello world';
      for (const c of all) doc = doc.slice(0, c.from) + '?'.repeat(c.insLen) + doc.slice(c.from + c.delLen);
      const len = [doc.length, text(e).length];
      const last = rel(e, e.changesSince(e.changeSeq() - 1));
      const never = [e.changesSince(e.changeSeq() + 1), e.changesSince(-1), e.changesSince(0.5)];
      e.load('other', 0);
      return { none, count: all.length, len, first: all[0], last: last.length, never, loaded: e.changesSince(seq) };
    },
    expected: {
      none: [], count: 3, len: [13, 13], first: { from: 5, delLen: 0, insLen: 3 }, last: 2, never: [null, null, null], loaded: null,
    },
  },
  {
    name: 'a remote batch is one application marked remote',
    run({ TpwEditor }) {
      const a = editor(TpwEditor, 'one\ntwo');
      const b = editor(TpwEditor, 'one\ntwo');
      b.applyEdit(at(b, 0), at(b, 0), 'X', 2, 0);
      b.applyEdit(at(b, 1), at(b, 1, 1), '\u{1F600}', 2, 1);
      const seq = a.changeSeq();
      const anchor = at(a, 1, 1);
      send(b, a);
      const last = a.lastChanges();
      const moved = a.mapPositions([anchor], seq)[0] - at(a, 1);
      // Our own batch coming back changes nothing here.
      a.applyEdit(at(a, 0), at(a, 0), 'Y', 1, 2);
      const local = a.changeSeq();
      const s = a.collabSendable();
      a.collabReceive(s.batch, true, []);
      return {
        remote: [last.seq - seq, last.remote, last.changes.length],
        moved,
        own: [a.changeSeq() - local, a.lastChanges().remote],
        text: [text(a, 0), text(a, 1)],
      };
    },
    expected: { remote: [1, true, 2], moved: 2, own: [0, false], text: ['YXone', '\u{1F600}wo'] },
  },
  {
    name: 'an undo group, an undo and a redo are one application each, closed once read',
    run({ TpwEditor }) {
      const e = editor(TpwEditor, 'abcdef');
      const seq = e.changeSeq();
      e.beginUndoGroup();
      e.applyEdit(at(e, 0, 1), at(e, 0, 1), 'X', 1, 0);
      e.applyEdit(at(e, 0, 4), at(e, 0, 4), 'YY', 1, 1);
      e.endUndoGroup();
      const group = [e.changeSeq() - seq, rel(e, e.lastChanges().changes)];
      e.undo();
      const undo = [e.changeSeq() - seq, rel(e, e.lastChanges().changes)];
      e.redo();
      const redo = [e.changeSeq() - seq, rel(e, e.lastChanges().changes)];
      e.beginUndoGroup();
      e.applyEdit(at(e, 0, 1), at(e, 0, 1), 'a', 1, 2);
      const seen = e.lastChanges().seq;
      e.applyEdit(at(e, 0, 1), at(e, 0, 1), 'b', 1, 3);
      e.applyEdit(at(e, 0, 1), at(e, 0, 1), 'c', 1, 4);
      e.endUndoGroup();
      const rest = e.lastChanges();
      return {
        group,
        undo,
        redo,
        rest: [rest.seq - seen, rest.changes.length],
        mapped: e.mapPositions([at(e, 0, 2)], seen)[0] - at(e, 0),
      };
    },
    expected: {
      group: [1, [{ from: 1, delLen: 0, insLen: 1 }, { from: 4, delLen: 0, insLen: 2 }]],
      undo: [2, [{ from: 4, delLen: 2, insLen: 0 }, { from: 1, delLen: 1, insLen: 0 }]],
      redo: [3, [{ from: 1, delLen: 0, insLen: 1 }, { from: 4, delLen: 0, insLen: 2 }]],
      rest: [1, 2],
      mapped: 4,
    },
  },
  {
    name: 'a seq from before a load, or older than the window, maps to null',
    run({ TpwEditor }) {
      const e = editor(TpwEditor, 'hello');
      e.applyEdit(at(e, 0, 1), at(e, 0, 1), 'a', 1, 0);
      const before = e.changeSeq();
      e.load('other', 0);
      const loaded = [e.mapPositions([2], before), e.lastChanges().changes, e.changeSeq() > before];
      const seq = e.changeSeq();
      for (let i = 0; i < 1100; i++) e.applyEdit(at(e, 0, 1), at(e, 0, 1), 'a', 1, i);
      const p = at(e, 0, 1);
      return {
        loaded,
        old: e.mapPositions([p], seq),
        kept: e.mapPositions([p], e.changeSeq() - 1000)[0] - p,
      };
    },
    expected: { loaded: [null, [], true], old: null, kept: 1000 },
  },
  {
    name: 'undo skips an untracked edit and takes the user\'s edit before it',
    run({ TpwEditor }) {
      const e = editor(TpwEditor, 'hello world');
      e.applyEdit(at(e, 0, 11), at(e, 0, 11), ' again', 1, 0);
      const step = e.undoStep();
      e.beginUntracked();
      e.applyEdit(at(e, 0), at(e, 0), '\u{1F600}[auto] ', 1, 1);
      e.endUntracked();
      const both = text(e);
      const entry = e.undoStep() === step;
      const caret = e.undo() - at(e, 0);
      const undone = text(e);
      const more = e.canUndo();
      e.redo();
      return { both, entry, caret, undone, more, redone: text(e) };
    },
    expected: {
      both: '\u{1F600}[auto] hello world again',
      entry: true,
      caret: 20,
      undone: '\u{1F600}[auto] hello world',
      more: false,
      redone: '\u{1F600}[auto] hello world again',
    },
  },
  {
    name: 'an untracked edit keeps redo, reaches peers and takes typed text out of its entry',
    run({ TpwEditor }) {
      const a = editor(TpwEditor, 'hello world');
      const b = editor(TpwEditor, 'hello world');
      a.applyEdit(at(a, 0, 11), at(a, 0, 11), '!', 1, 0);
      a.undo();
      a.beginUntracked();
      a.beginUntracked();
      a.applyEdit(at(a, 0), at(a, 0), '>> ', 1, 1);
      a.endUntracked();
      a.applyEdit(at(a, 0, 3), at(a, 0, 4), '', 1, 2);
      a.endUntracked();
      const can = [a.canUndo(), a.canRedo()];
      a.redo();
      const redone = text(a);
      send(a, b);
      const peer = [text(b), a.docHash() === b.docHash()];
      // The host deletes half of what the user typed: one undo takes the rest.
      a.applyEdit(at(a, 0, 3), at(a, 0, 3), 'XY', 1, 3);
      a.beginUntracked();
      a.applyEdit(at(a, 0, 4), at(a, 0, 5), '', 1, 4);
      a.endUntracked();
      const cut = text(a);
      a.undo();
      return { can, redone, peer, cut, undone: text(a) };
    },
    expected: {
      can: [false, true],
      redone: '>> ello world!',
      peer: ['>> ello world!', true],
      cut: '>> Xello world!',
      undone: '>> ello world!',
    },
  },
  {
    name: 'an untracked edit inside what the user put in goes with it on undo and comes back on redo',
    run({ TpwEditor }) {
      const e = editor(TpwEditor, 'one');
      e.applyEdit(at(e, 0, 3), at(e, 0, 3), ' ![\u{1F600}](wait) two', 1, 0);
      e.applyEdit(at(e, 0), at(e, 0), 'zero ', 1, 1);
      const p = at(e, 0, text(e).indexOf('wait'));
      e.beginUntracked();
      e.applyEdit(p, p + 4, 'https://x.test/a.png', 1, 2);
      e.endUntracked();
      const steps = [text(e)];
      for (const key of ['undo', 'undo', 'redo', 'redo']) {
        e[key]();
        steps.push(text(e));
      }
      return steps;
    },
    expected: [
      'zero one ![\u{1F600}](https://x.test/a.png) two',
      'one ![\u{1F600}](https://x.test/a.png) two',
      'one',
      'one ![\u{1F600}](https://x.test/a.png) two',
      'zero one ![\u{1F600}](https://x.test/a.png) two',
    ],
  },
  {
    name: 'setters say whether they applied, and applyEdit clamps instead of refusing',
    run({ TpwEditor }) {
      const e = editor(TpwEditor, 'hello');
      const [from, to] = [at(e, 0), at(e, 0, 5)];
      const steps = () => e.collabSendable()?.batch.changes.length ?? 0;
      const refused = [
        e.setMarkAttr(from, to, 'nope', 'x', 1, 0),
        e.setMarkAttr(from, to, 'link', 'javascript:alert(1)', 1, 0),
        e.toggleMark(from, to, 128, true, 1, 0),
        e.toggleMark(from, to, 0, true, 1, 0),
        e.toggleMark(from, to, 1 | 128, true, 1, 0),
        e.setBlockAttrAt(0, 'nope', 'x', 1, 0),
        e.setBlockAttrAt(0, 'align', 'sideways', 1, 0),
        e.setBlockAttrAt(99, 'align', 'center', 1, 0),
      ];
      const nothing = [steps(), e.canUndo(), e.marksAt(from + 1), e.blockAttrs(0)];
      const applied = [
        e.setMarkAttr(from, to, 'color', 'red', 1, 1),
        e.setMarkAttr(from, to, 'color', 'red', 1, 2),
        e.setMarkAttr(from, to, 'color', null, 1, 3),
        e.setMarkAttr(to, to, 'color', 'red', 1, 4),
        e.toggleMark(from, to, 1, true, 1, 5),
        e.toggleMark(from, to, 1, true, 1, 6),
        e.toggleMark(to, to, 2, true, 1, 7),
        e.setBlockAttrAt(0, 'align', 'center', 1, 8),
        e.setBlockAttrAt(0, 'align', 'center', 1, 9),
        e.setBlockAttrAt(0, 'align', null, 1, 10),
      ];
      // Past the end and back to front: clamped, never refused.
      const len = e.len();
      const grew = e.applyEdit(len + 50, len + 90, 'x', 1, 11) - len;
      const clamped = e.lastChanges().changes.length;
      return { refused, nothing, applied, grew, clamped, text: text(e).replace('x', '') };
    },
    expected: {
      refused: [false, false, false, false, false, false, false, false],
      nothing: [0, false, 0, {}],
      applied: [true, true, true, true, true, true, true, true, true, true],
      grew: 1,
      clamped: 1,
      text: 'hello',
    },
  },
  {
    name: 'an undo takes a change that was never sent off the list, and sends one of its own otherwise',
    run({ TpwEditor }) {
      const e = editor(TpwEditor, 'hello big world');
      const count = () => e.collabPending()?.batch.changes.length ?? 0;
      const seen = [];
      const big = at(e, 0) + 6;
      e.beginUndoGroup();
      e.applyEdit(big, big + 4, '', 1, 1);
      e.toggleMark(big, big + 2, 1, true, 1, 2);
      e.endUndoGroup();
      seen.push(count());
      e.undo();
      seen.push(count());
      e.redo();
      seen.push(count());
      const sent = e.collabSendable().batch;
      e.undo();
      seen.push(count() > sent.changes.length);
      e.collabReceive(sent, true, []);
      seen.push(count() > 0);
      return { seen, text: text(e) };
    },
    expected: { seen: [2, 0, 2, true, true], text: 'hello big world' },
  },
  {
    name: 'words typed at one spot stay whole, whoever is heard when',
    run: ({ TpwEditor }) => [
      ...broken(TpwEditor, ['1>2>3>', 'a>b>'], ['123', 'ab']),
      ...broken(TpwEditor, ['1>.2>', 'a>.b'], ['12', 'ab']),
      ...broken(TpwEditor, ['1>2', 'a>b', 'A>B'], ['12', 'ab', 'AB']),
    ],
    expected: [],
  },
  {
    name: 'a word corrected, undone and redone at a spot where another person types stays whole',
    run: ({ TpwEditor }) => [
      ...broken(TpwEditor, ['1>2><>3>', 'a>b>'], ['13', 'ab']),
      ...broken(TpwEditor, ['1>2>u>r>3', 'a>b>'], ['123', 'ab']),
      ...broken(TpwEditor, ['12>u.r>', 'a>.b>'], ['12', 'ab']),
    ],
    expected: [],
  },
  {
    name: 'an editor says whether a server has its document, also at version 0',
    run({ TpwEditor }) {
      const own = editor(TpwEditor, 'ab');
      const told = [own.collabJoined()];
      own.applyEdit(at(own, 0, 1), at(own, 0, 1), '1', 1, 0);
      told.push(own.collabJoined());
      const sent = own.collabSendable();
      told.push(own.collabJoined());
      const peer = editor(TpwEditor, 'ab');
      peer.collabJoin(0);
      told.push(peer.collabJoined(), peer.collabVersion());
      peer.load('other', 0);
      told.push(peer.collabJoined());
      peer.load('ab', 0);
      peer.collabReceive(sent.batch, false, []);
      told.push(peer.collabJoined());
      return told;
    },
    expected: [false, false, true, true, 0, false, true],
  },
  {
    name: 'mapCarets keeps a caret behind its own text and no other',
    run({ TpwEditor }) {
      const e = editor(TpwEditor, 'ab');
      e.applyEdit(at(e, 0, 1), at(e, 0, 1), '1', 1, 0);
      const peer = editor(TpwEditor, 'ab');
      send(e, peer);
      const seq = e.changeSeq();
      // 'a1b' with an 'X' after each letter.
      for (const offset of [3, 2, 1]) peer.applyEdit(at(peer, 0, offset), at(peer, 0, offset), 'X', 2, 0);
      e.collabReceive(peer.collabSendable().batch, false, []);
      const carets = [1, 2, 3].map((offset) => at(e, 0, offset));
      const moved = (author) => Array.from(e.mapCarets(carets, seq, author), (p) => p - at(e, 0));
      return { text: text(e), own: moved(1), other: moved(7), never: e.mapCarets(carets, seq + 9, 1) };
    },
    expected: { text: 'aX1XbX', own: [2, 3, 6], other: [2, 4, 6], never: null },
  },
];
