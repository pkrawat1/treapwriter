// Three people do everything an editor offers at once, some of them offline
// for a while: typing, lists, tables, comments, suggestions and their answers,
// pictures on their way to the storage, undo and redo. After every step each
// document must hold together, and after every pull they must be the same.
//
// TPW_MIX_SEEDS and TPW_MIX_FROM choose more or other runs, TPW_MIX_STEPS how
// long each is. The mock is left out: its undo and block kinds are simpler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { backends } from './dom-backends.mjs';
import { ModelIndex, fetchRows } from '../src/dom/model.js';
import {
  insertText, deleteRange, deleteBackward, deleteForward, splitBlock, insertTableAt,
} from '../src/dom/commands.js';
import { toggleList, changeIndent, setAlignIn } from '../src/dom/format-commands.js';
import { mergeRect, splitCell } from '../src/dom/table-commands.js';
import { rewriteComments, removeAnchor, scanAnchors, withId } from '../src/dom/comments-core.js';
import {
  acceptAll, rejectAll, acceptSuggestion, rejectSuggestion, scanSuggestions, summarize,
} from '../src/dom/suggest.js';
import { pasteIR } from '../src/clipboard-paste.js';
import { ImageUploads } from '../src/dom/image-upload.js';
import { WholeAtoms } from '../src/dom/whole-atoms.js';

const SEEDS = Number(process.env.TPW_MIX_SEEDS ?? 8);
const FROM = Number(process.env.TPW_MIX_FROM ?? 1);
const STEPS = Number(process.env.TPW_MIX_STEPS ?? 50);
const PEOPLE = 3;

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const rowsOf = (editor) => fetchRows(editor, 0, editor.blockCount());
const leavesOf = (editor) => rowsOf(editor).filter((r) => r.leaf);
const show = (p) => rowsOf(p.editor).map((r) => (r.leaf ? `${r.kind}:${r.text}` : `<${r.kind}>`)).join(' ');

// What has to be true of one person's document at any time.
function check({ editor, index }, what) {
  assert.ok(editor.tablesValid(), `tables, ${what}`);
  const rows = rowsOf(editor);
  assert.ok(rows.some((r) => r.leaf) && !rows.some((r) => r.loose), `every text in a block, ${what}`);
  const seen = (list) => list.map((r) => [r.kind, r.depth, r.start, r.leaf && r.text, r.attrs]);
  assert.deepEqual(seen(index.rowsBetween(0, editor.blockCount())), seen(rows), `the index is up to date, ${what}`);
  for (const r of rows) assert.ok(!r.leaf || r.atom || !/!\[|\]\(/.test(r.text), `an image shows its source, ${what}: ${r.text}`);
  // Everything typed is a character of its own, so text that doubled shows.
  const typed = [...editor.text(0, editor.len())].filter((ch) => ch >= '\u4e00' && ch < '\ud800');
  assert.equal(new Set(typed).size, typed.length, `no text twice, ${what}`);
}

function world(lib, seed) {
  const rand = mulberry(seed);
  const int = (n) => Math.floor(rand() * n);
  const pick = (list) => list[int(list.length)];
  let time = 1e6;
  let glyph = 0x4e00;
  let ids = 0;
  const now = () => (time += 5000);
  const fresh = () => String.fromCharCode(glyph++);
  const server = new lib.TpwServer();

  const ctx = (p, suggesting = false) => {
    const t = now();
    const { editor, index, author } = p;
    const suggest = { author, time: t, newId: () => `s${ids++}` };
    return { editor, index, author, now: () => t, ...(suggesting ? { suggest } : {}) };
  };
  const people = Array.from({ length: PEOPLE }, (_, i) => {
    const editor = new lib.TpwEditor();
    editor.load('', 0);
    editor.setUndoCoalesceMs(0);
    const p = { name: `person ${i}`, author: i + 1, editor, index: new ModelIndex(editor), offline: 0, jobs: [] };
    // The parts of a view that uploads and WholeAtoms use.
    const view = {
      editor,
      index: p.index,
      readOnly: false,
      _listeners: [],
      _plugins: [{ uploadImage: () => new Promise(() => {}) }],
      doc: { baseURI: 'https://x.test/', defaultView: { addEventListener() {} } },
      root: { dispatchEvent() {} },
      authorId: () => p.author,
      onChange() {},
      get leaves() {
        return leavesOf(editor);
      },
      applyUntracked(edit) {
        editor.beginUntracked();
        try {
          edit(editor, ctx(p));
        } finally {
          editor.endUntracked();
        }
      },
    };
    p.uploads = new ImageUploads(view);
    p.uploads._lookSoon = () => {};
    p.uploads.connected = true;
    p.whole = new WholeAtoms(view);
    return p;
  });

  const replay = (p, which) => {
    p.whole.note();
    p.editor[which]();
    p.whole.settle();
  };
  const pull = (p) => {
    for (const batch of server.changesSince(p.editor.collabVersion())) {
      p.whole.note({ remote: true });
      p.editor.collabReceive(batch, false, []);
    }
    p.whole.settle();
  };
  const push = (p) => {
    pull(p);
    for (let out; (out = p.editor.collabSendable()); ) {
      assert.ok(server.tryReceive(out.version, out.batch) >= 0);
      p.editor.collabReceive(out.batch, true, []);
    }
  };
  const settle = (what) => {
    for (const p of [...people, ...people]) push(p);
    people.forEach(pull);
    for (const p of people) {
      check(p, what);
      assert.equal(show(p), show(people[0]), what);
      assert.equal(p.editor.docHash(), people[0].editor.docHash(), what);
    }
  };

  const spot = (p) => {
    const leaf = pick(leavesOf(p.editor));
    return leaf.start + (leaf.atom ? int(2) * leaf.len : int(leaf.len + 1));
  };
  // Mostly within one block.
  const span = (p) => {
    const a = spot(p);
    const leaf = p.index.leafAt(a);
    const b = rand() < 0.6 && !leaf.atom ? leaf.start + int(leaf.len + 1) : spot(p);
    return a < b ? [a, b] : [b, a];
  };
  const caretOrSpan = (p) => {
    const a = spot(p);
    return rand() < 0.75 ? [a, a] : span(p);
  };
  const tables = (p) => {
    const found = new Map();
    for (const leaf of leavesOf(p.editor)) {
      const t = p.editor.tableAt(leaf.start);
      if (t) found.set(t.index, t);
    }
    return [...found.values()];
  };
  const inTable = (edit) => (p) => {
    const t = pick(tables(p));
    if (t) edit(p, t, t.cells[0].pos);
  };
  const done = { merges: 0, splits: 0 };
  const range = (n) => [int(n), int(n)].sort();

  const ops = {
    type(p, s) {
      const [a, b] = caretOrSpan(p);
      insertText(ctx(p, s), a, b, fresh() + (rand() < 0.3 ? fresh() : ''));
    },
    cut: (p, s) => deleteRange(ctx(p, s), ...span(p)),
    backspace: (p, s) => deleteBackward(ctx(p, s), rand() < 0.5 ? pick(leavesOf(p.editor)).start : spot(p)),
    delete(p, s) {
      const leaf = pick(leavesOf(p.editor));
      deleteForward(ctx(p, s), rand() < 0.5 ? leaf.start + leaf.len : spot(p));
    },
    enter: (p, s) => splitBlock(ctx(p, s), ...caretOrSpan(p)),
    list: (p) => toggleList(ctx(p), ...span(p), pick([9, 10, 14])),
    indent: (p) => changeIndent(ctx(p), ...span(p), pick([1, -1])),
    align: (p) => setAlignIn(ctx(p), ...span(p), pick(['center', 'right', 'left'])),
    kind(p) {
      const at = spot(p);
      const leaf = p.index.leafAt(at);
      if (!leaf.atom && p.index.cellOf(leaf) === -1) p.editor.setBlockKind(at, at, pick([0, 1, 2, 7, 8]), p.author, now());
    },
    bold(p) {
      const [a, b] = span(p);
      if (a < b) p.editor.toggleMark(a, b, 1, rand() < 0.6, p.author, now());
    },
    table(p, s) {
      if (tables(p).length < 3) insertTableAt(ctx(p, s), spot(p), 1 + int(2), 1 + int(3));
    },
    addRow: inTable((p, t, at) => p.editor.tableInsertRow(at, int(t.rows.length), rand() < 0.5, p.author, now())),
    addColumn: inTable((p, t, at) => p.editor.tableInsertColumn(at, int(t.width), rand() < 0.5, p.author, now())),
    dropRow: inTable((p, t, at) => p.editor.tableDeleteRow(at, int(t.rows.length), p.author, now())),
    dropColumn: inTable((p, t, at) => p.editor.tableDeleteColumn(at, int(t.width), p.author, now())),
    merge: inTable((p, t) => {
      const [top, bottom] = range(t.rows.length);
      const [left, right] = range(t.width);
      if (top === bottom && left === right) return;
      const { length } = t.cells;
      mergeRect(ctx(p), t, { top, left, bottom, right });
      if (p.editor.tableAt(t.cells[0].pos).cells.length < length) done.merges++;
    }),
    unmerge: inTable((p, t) => {
      const cell = t.cells.find((c) => c.rowspan > 1 || c.colspan > 1);
      if (!cell) return;
      const { length } = t.cells;
      splitCell(ctx(p), t, cell);
      if (p.editor.tableAt(t.cells[0].pos).cells.length > length) done.splits++;
    }),
    comment(p) {
      const [a, b] = span(p);
      const leaf = p.index.leafAt(a);
      if (a < b && !leaf.atom) rewriteComments(ctx(p), a, Math.min(b, leaf.start + leaf.len), (v) => withId(v, `c${ids++}`));
    },
    uncomment(p) {
      const id = pick([...scanAnchors(p.editor).keys()]);
      if (id) removeAnchor(ctx(p), id);
    },
    paste(p, s) {
      const blocks = [
        { kind: 0, inlines: [{ text: fresh() + fresh(), marks: 0 }] },
        { kind: 9, inlines: [{ text: fresh(), marks: 1 }] },
      ];
      pasteIR(ctx(p, s), ...caretOrSpan(p), blocks.slice(0, 1 + int(2)));
    },
    image(p, s) {
      const at = spot(p);
      const { ir, jobs } = p.uploads.place([{ name: 'p.png', type: 'image/png', size: 3 }]);
      const paste = p.uploads.around(at, at, ir);
      if (!pasteIR(ctx(p, s), at, at, ir)) return;
      p.uploads.start(jobs, paste);
      p.jobs.push(...jobs.filter((j) => j.pos !== undefined));
    },
    uploaded(p) {
      if (p.jobs.length) land(p, p.jobs.splice(int(p.jobs.length), 1)[0]);
    },
    renew: (p) => p.uploads._renew(),
    answer(p) {
      const one = pick([...summarize(scanSuggestions(p.editor), p.editor).values()]);
      if (one) (rand() < 0.5 ? acceptSuggestion : rejectSuggestion)(ctx(p), one.id);
    },
    undo: (p) => replay(p, 'undo'),
    undoMore: (p) => replay(p, 'undo'),
    redo: (p) => replay(p, 'redo'),
  };
  // Some uploads fail.
  const land = (p, job) => {
    job.url = rand() < 0.7 ? `https://cdn.test/${job.id}.png` : null;
    p.uploads._settle(job);
  };
  const free = () => {
    for (const p of people) {
      p.uploads.giveUp();
      clearInterval(p.uploads._renewing);
      clearInterval(p.uploads._counting);
      p.editor.free();
    }
    server.free();
  };
  return { rand, int, pick, now, ctx, server, people, ops, replay, pull, push, settle, land, free, done };
}

function run(lib, seed) {
  const w = world(lib, seed);
  const { rand, int, pick, people, ops, replay, push, settle, server } = w;
  try {
    const [first] = people;
    // Through the server, so that a late comer gets it too.
    first.editor.applyEdit(1, 1, 'Head\nalpha\nbeta\ngamma\n\ndelta', 1, w.now());
    const lines = leavesOf(first.editor);
    first.editor.setBlockKind(lines[0].start, lines[0].start, 1, 1, 0);
    first.editor.setBlockKind(lines[1].start, lines[2].start, 9, 1, 0);
    insertTableAt(w.ctx(first), lines[4].start, 2, 2);
    settle('the start');
    first.editor.clearHistory();

    for (let k = 0; k < STEPS; k++) {
      const p = pick(people);
      const op = pick(Object.keys(ops));
      const suggesting = rand() < 0.35;
      const what = `step ${k}, ${p.name}: ${op}${suggesting ? ' as a suggestion' : ''}`;
      const [before, hash] = [show(p), p.editor.docHash()];
      ops[op](p, suggesting);
      p.whole.see(leavesOf(p.editor));
      check(p, what);
      if (!/undo|redo|uploaded|renew/.test(op) && p.editor.docHash() !== hash && rand() < 0.25) {
        replay(p, 'undo');
        assert.equal(show(p), before, `undo of ${what}`);
        replay(p, 'redo');
        check(p, `redo of ${what}`);
      }
      for (const q of people) {
        if (q.offline > 0) q.offline--;
        else if (rand() < 0.04) q.offline = 8 + int(15);
        else if (rand() < 0.35) {
          push(q);
          q.whole.see(leavesOf(q.editor));
          check(q, `${q.name} in touch after ${what}`);
        }
      }
    }
    settle('all in touch');
    for (const p of people) for (const job of p.jobs.splice(0)) w.land(p, job);
    settle('all uploads over');
    if (rand() < 0.67) {
      (rand() < 0.5 ? acceptAll : rejectAll)(w.ctx(pick(people)));
      settle('all suggestions answered');
      assert.equal(scanSuggestions(first.editor).length, 0);
    }
    for (const which of ['undo', 'redo']) {
      const can = (p) => (which === 'undo' ? p.editor.canUndo() : p.editor.canRedo());
      for (let left; (left = people.filter(can)).length; ) {
        const p = pick(left);
        replay(p, which);
        check(p, `${which} to the end`);
        if (rand() < 0.2) push(p);
      }
      settle(`after the last ${which}`);
    }
    const late = new lib.TpwEditor();
    late.load('', 0);
    for (const batch of server.changesSince(0)) late.collabReceive(batch, false, []);
    assert.equal(late.docHash(), first.editor.docHash(), 'whoever comes late has the same');
    late.free();
    return w.done;
  } finally {
    w.free();
  }
}

for (const { name, TpwEditor } of backends) {
  if (name === 'mock') continue;
  const { TpwServer } = createRequire(import.meta.url)('../../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js');
  test(`${name}: three people doing everything at once keep one sound document`, () => {
    const total = { merges: 0, splits: 0 };
    for (let seed = FROM; seed < FROM + SEEDS; seed++) {
      try {
        const done = run({ TpwEditor, TpwServer }, seed);
        total.merges += done.merges;
        total.splits += done.splits;
      } catch (err) {
        err.message = `TPW_MIX_FROM=${seed}: ${err.message}`;
        throw err;
      }
    }
    // An op that gets its arguments wrong does nothing, and nothing fails.
    if (SEEDS >= 8) assert.ok(total.merges && total.splits, `cells merged and split: ${JSON.stringify(total)}`);
  });
}
