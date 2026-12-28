// Going back to an earlier version (src/version-restore.js) in both backends.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { backends } from './dom-backends.mjs';
import { TpwServer as MockServer } from '../src/mock-editor.js';
import { compareDocs } from '../src/version-diff.js';
import { applyRestore, planRestore } from '../src/version-restore.js';
import { withUndoGroup } from '../src/undo-group.js';
import { drain } from '../src/dom/sliced.js';
import { H1, IMAGE, P, TABLE, edited, p, random, randomDoc, run, table } from './random-docs.mjs';

const isAtom = (block) => block.kind === IMAGE;
const open = (TpwEditor, blocks) => {
  const ed = new TpwEditor();
  ed.fromJSON({ v: 1, blocks });
  return ed;
};
const blocksOf = (ed) => {
  const json = ed.toJSON();
  return (typeof json === 'string' ? JSON.parse(json) : json).blocks;
};
const plan = (ed, then, opts) => drain(planRestore(blocksOf(ed), then, { isAtom, ...opts }));
function restore(ed, then, opts) {
  const todo = plan(ed, then, opts);
  if (todo) withUndoGroup(ed, () => applyRestore(ed, todo, 5, 1000));
  return todo;
}
const differs = (was, now) => {
  const { changes, page } = drain(compareDocs({ blocks: was }, { blocks: now }, { isAtom }));
  return changes.length || page ? JSON.stringify([changes, page]) : null;
};
const text = (ed) => ed.blocks(0, ed.blockCount()).map((b) => b.text).join('|');

for (const { name, TpwEditor } of backends) {
  describe(`going back (${name})`, () => {
    test('any document becomes any other, in one step to undo', () => {
      const opts = { lines: name === 'mock' ? 1 : 2 };
      for (let seed = 1; seed <= 400; seed++) {
        const next = random(seed * 104729);
        // As the editor writes them.
        const then = blocksOf(open(TpwEditor, randomDoc(next, 1 + next(10), opts)));
        const now = blocksOf(open(TpwEditor, next(6) ? edited(then, next, opts) : randomDoc(next, 1 + next(10), opts)));
        const ed = open(TpwEditor, now);
        const hash = ed.docHash();
        const todo = restore(ed, then);
        const said = `seed ${seed}`;
        assert.equal(differs(then, blocksOf(ed)), null, said);
        assert.deepEqual(blocksOf(ed).map((b) => [b.kind, b.depth]), then.map((b) => [b.kind, b.depth]), said);
        assert.equal(ed.undo() !== null || !todo, true, said);
        assert.equal(differs(now, blocksOf(ed)), null, `${said}, undone`);
        if (name === 'wasm') assert.equal(ed.docHash(), hash, `${said}, undone`);
        assert.equal(ed.canUndo(), false, said);
      }
    });

    test('only what differs is touched', () => {
      const long = 'A paragraph with quite a few words in it that stay as they are';
      const then = [p('Title', { kind: H1 }), p(long), p('last')];
      const ed = open(TpwEditor, [p('Title', { kind: H1 }), p(long.replace('quite', 'not')), p('added'), p('last')]);
      const at = (word) => ed.blocks(0, 9).map((b) => (b.text.includes(word) ? b.pos + b.text.indexOf(word) : null)).find((x) => x !== null);
      const [few, last] = [at('few'), at('last')];
      const seq = ed.changeSeq();
      const todo = restore(ed, then);
      assert.equal(todo.ops.length, 2);
      assert.equal(text(ed), `Title|${long}|last`);
      assert.deepEqual([...ed.mapPositions([few, last + 2], seq)], [at('few'), at('last') + 2]);
      assert.equal(restore(ed, then), null, 'nothing is left to do');
    });

    test('thousands of differences are fewer edits', () => {
      const all = (word) => Array.from({ length: name === 'mock' ? 800 : 4000 }, (_, i) => p(i % 3 ? `same ${i}` : `the ${word} of paragraph ${i} here`));
      const ed = open(TpwEditor, all('end'));
      const { ops } = restore(ed, all('start'));
      assert.ok(ops.length <= 600, `${ops.length} edits`);
      assert.equal(differs(all('start'), blocksOf(ed)), null);
    });

    test('comments made since stay, those that come back are the ones still known', () => {
      const marked = (t, id) => run(t, { attrs: { comment: id } });
      const then = [p('stays the same'), { ...p(''), runs: [run('Here '), marked('is', 'old'), run(' and '), marked('was', 'old gone'), run(' a comment')] }];
      const ed = open(TpwEditor, [{ ...p(''), runs: [run('stays '), marked('the', 'new'), run(' same')] }, p('nothing like it')]);
      restore(ed, then, { keeps: (id) => id !== 'gone' });
      const found = blocksOf(ed).flatMap((b) => b.runs).filter((r) => r.attrs?.comment).map((r) => [r.text, r.attrs.comment]);
      assert.deepEqual(found, [['the', 'new'], ['is', 'old'], ['was', 'old']]);
    });

    test('a cell is changed in its table', () => {
      const then = table([['a', 'b'], ['c', 'four words are here']]);
      const ed = open(TpwEditor, table([['a', 'b'], ['c', 'four words were here']]));
      const todo = restore(ed, then);
      assert.ok(todo.ops[0].leaves);
      assert.equal(differs(then, blocksOf(ed)), null);
      assert.equal(blocksOf(ed).filter((b) => b.kind === TABLE).length, 1);
    });

    test('what was suggested is suggested again', () => {
      const then = [{ ...p(''), runs: [run('Some words '), run('put in', { attrs: { ins: 'a:7:k' } }), run(' and '), run('struck', { attrs: { del: 'b:7:k' } })] }, p('split', { attrs: { split: 'c:7:k' } })];
      const ed = open(TpwEditor, [p('Some words put in and '), p('split')]);
      restore(ed, then);
      assert.equal(differs(then, blocksOf(ed)), null);
    });

    test('what a peer types at that moment stays, whoever is heard first', () => {
      const Server = name === 'mock' ? MockServer : createRequire(import.meta.url)('../../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js').TpwServer;
      // The mock does not merge edits of tables.
      const cells = name === 'mock' ? [] : table([['a cell that goes', 'b']]);
      const now = [p('stays'), p('a line that is edited here'), p('goes away'), ...cells, p('end')];
      const then = [p('stays'), p('a line that was edited here'), p('end')];
      for (const first of [0, 1]) {
        const people = [open(TpwEditor, now), open(TpwEditor, now)];
        const server = new Server();
        const sync = (ed) => {
          for (;;) {
            for (const batch of server.changesSince(ed.collabVersion())) ed.collabReceive(batch, false, []);
            const out = ed.collabSendable();
            if (!out) return;
            assert.ok(server.tryReceive(out.version, out.batch) >= 0);
            ed.collabReceive(out.batch, true, []);
          }
        };
        restore(people[0], then);
        const typed = ['stays', 'is edited', 'goes', ...(cells.length ? ['cell'] : []), 'end'];
        typed.forEach((word, i) => {
          const block = people[1].blocks(0, people[1].blockCount()).find((b) => b.kind < TABLE && b.text.includes(word));
          const at = block.pos + block.text.indexOf(word) + 1;
          people[1].applyEdit(at, at, `<${i}>`, 2, 5000 * (i + 1));
        });
        for (const i of [first, 1 - first, first, 1 - first]) sync(people[i]);
        assert.equal(text(people[0]), text(people[1]));
        for (const i of typed.keys()) assert.ok(text(people[0]).includes(`<${i}>`), `${i} of ${text(people[0])}, ${first} first`);
      }
    });

    // The mock has no rule for it (see its noteOnce).
    test('two who go back at the same moment have it once', { skip: name === 'mock' }, () => {
      const Server = createRequire(import.meta.url)('../../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js').TpwServer;
      const now = [p('stays'), p('a line that is edited here'), p('goes away'), ...table([['a', 'b']]), p('end')];
      const then = [p('stays'), p('a line that was edited here'), p('comes back'), ...table([['a', 'b'], ['c', 'd']]), p('end'), p('and more')];
      for (const typing of [false, true]) {
        const people = [open(TpwEditor, now), open(TpwEditor, now), open(TpwEditor, now)];
        const server = new Server();
        const hear = (ed) => server.changesSince(ed.collabVersion()).forEach((batch) => ed.collabReceive(batch, false, []));
        const send = (ed) => {
          const out = ed.collabSendable();
          if (!out || server.tryReceive(out.version, out.batch) < 0) return false;
          ed.collabReceive(out.batch, true, []);
          return true;
        };
        for (const ed of people.slice(0, 2)) {
          const todo = plan(ed, then);
          withUndoGroup(ed, () => {
            applyRestore(ed, todo, 5, 1000);
            ed.noteOnce();
          });
        }
        const said = typing ? 'while a third one types' : 'alone';
        if (typing) {
          people[2].applyEdit(3, 3, '<typed>', 3, 2000);
          assert.ok(send(people[2]));
          people.slice(0, 2).forEach(hear);
        }
        assert.ok(send(people[0]));
        assert.equal(send(people[1]), false, 'both were on their way');
        for (let i = 0; i < 3; i++) people.forEach((ed) => (hear(ed), send(ed)));
        assert.deepEqual(people.map((ed) => ed.takeGivenUp().length), [0, 1, 0], `${said}: the second hears that it is the first one's`);
        const want = then.filter((b) => b.kind < TABLE).map((b) => b.runs[0].text);
        if (typing) want[0] = 'st<typed>ays';
        for (const ed of people) assert.deepEqual(ed.blocks(0, ed.blockCount()).filter((b) => b.kind < TABLE).map((b) => b.text), want, said);
        assert.equal(new Set(people.map((ed) => ed.docHash())).size, 1, said);
        assert.equal(differs(typing ? blocksOf(people[2]) : then, blocksOf(people[0])), null, said);
        people[0].undo();
        for (let i = 0; i < 3; i++) people.forEach((ed) => (hear(ed), send(ed)));
        assert.equal(text(people[1]).replace('<typed>', ''), text(open(TpwEditor, now)), `${said}, undone by the one whose it is`);
      }
    });

    test('two who go back while a third one types in a paragraph that goes leave those letters one paragraph', { skip: name === 'mock' }, () => {
      const Server = createRequire(import.meta.url)('../../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js').TpwServer;
      const now = [p('3.14 '), p('four of'), p('of sat')];
      const then = [p('a the ran of'), p('of sat'), p(''), p('four of')];
      const room = (both) => {
        const people = [open(TpwEditor, now), open(TpwEditor, now), open(TpwEditor, now)];
        const server = new Server();
        const hear = (ed) => server.changesSince(ed.collabVersion()).forEach((batch) => ed.collabReceive(batch, false, []));
        const send = (ed) => {
          const out = ed.collabSendable();
          if (!out || server.tryReceive(out.version, out.batch) < 0) return false;
          ed.collabReceive(out.batch, true, []);
          return true;
        };
        for (const ed of people.slice(0, both ? 2 : 1)) {
          const todo = plan(ed, then);
          withUndoGroup(ed, () => {
            applyRestore(ed, todo, 5, 1000);
            ed.noteOnce();
          });
        }
        // The third one is heard first, by both.
        people[2].applyEdit(3, 3, '<typed>', 3, 2000);
        for (let i = 0; i < 3; i++) [2, 1, 0].forEach((k) => (hear(people[k]), send(people[k])));
        assert.equal(new Set(people.map((ed) => ed.docHash())).size, 1);
        return text(people[0]);
      };
      assert.equal(room(true), 'a the ran of|<typed>|of sat||four of');
      assert.equal(room(true), room(false));
    });

    // Against a room in which only one of them does, with the same typing,
    // undos and redos after it.
    test('two who go back at the same moment are as one who does, whatever comes after', { skip: name === 'mock' }, () => {
      const Server = createRequire(import.meta.url)('../../crates/treapwriter-wasm/pkg-node/treapwriter_wasm.js').TpwServer;
      const room = (now, then, both, seed) => {
        const people = [open(TpwEditor, now), open(TpwEditor, now), open(TpwEditor, now)];
        const server = new Server();
        const hear = (ed) => server.changesSince(ed.collabVersion()).forEach((batch) => ed.collabReceive(batch, false, []));
        const send = (ed) => {
          const out = ed.collabSendable();
          if (!out || server.tryReceive(out.version, out.batch) < 0) return false;
          ed.collabReceive(out.batch, true, []);
          return true;
        };
        const settle = () => {
          for (let i = 0; i < 6; i++) people.forEach((ed) => (hear(ed), send(ed)));
          assert.equal(new Set(people.map((ed) => ed.docHash())).size, 1, `seed ${seed}`);
          return JSON.stringify(blocksOf(people[0]));
        };
        const type = (who, word) => {
          const ed = people[who];
          const b = ed.blocks(0, ed.blockCount()).find((x) => x.kind < TABLE && x.kind !== IMAGE && x.text.length > 1);
          if (b) withUndoGroup(ed, () => ed.applyEdit(b.pos + 2, b.pos + 2, word, 10 + who, 1));
        };
        const back = (ed, author) => {
          const todo = plan(ed, then);
          withUndoGroup(ed, () => {
            applyRestore(ed, todo, author, 1000);
            ed.noteOnce();
          });
        };
        type(1, '[before]');
        settle();
        back(people[0], 10);
        if (both) {
          back(people[1], 11);
          type(1, '[after]');
        }
        assert.ok(send(people[0]));
        hear(people[1]);
        if (!both) type(1, '[after]');
        const states = [settle()];
        const next = random(seed * 31 + 7);
        const does = [() => people[0].undo(), () => people[0].redo(), () => people[1].undo(), () => people[1].redo(), () => type(2, '[c]'), () => type(1, '[b]'), () => type(0, '[a]')];
        for (let i = 0; i < 12; i++) {
          does[next(does.length)]();
          // Now and then two at once.
          if (!next(4)) does[next(does.length)]();
          states.push(settle());
        }
        return states;
      };
      for (let seed = 1; seed <= 30; seed++) {
        const next = random(seed * 7919);
        const then = blocksOf(open(TpwEditor, randomDoc(next, 1 + next(12), { lines: 2 })));
        const now = blocksOf(open(TpwEditor, next(6) ? edited(then, next, { lines: 2 }) : randomDoc(next, 1 + next(10), { lines: 2 })));
        if (seed % 2) now[0].attrs = { ...now[0].attrs, 'x-tpw-page-size': 'A5' };
        if (!plan(open(TpwEditor, now), then)) continue;
        const [two, one] = [room(now, then, true, seed), room(now, then, false, seed)];
        two.forEach((state, i) => assert.equal(state, one[i], `seed ${seed}, after ${i}`));
      }
    });

    test('the page setup comes back, on whatever is first', () => {
      const keys = { 'x-tpw-page-size': 'a4', 'x-tpw-page-hl': 'Draft' };
      const then = [p('old first', { attrs: keys }), p('same')];
      for (const attrs of [{}, { 'x-tpw-page-size': 'letter', 'x-tpw-page-fl': 'x' }, keys]) {
        const ed = open(TpwEditor, [p('unlike anything', { attrs }), p('same')]);
        restore(ed, then);
        assert.deepEqual({ ...ed.pageSetup() }, keys, JSON.stringify(attrs));
        assert.equal(text(ed), 'old first|same');
        ed.undo();
        assert.deepEqual({ ...ed.pageSetup() }, attrs, `${JSON.stringify(attrs)}, undone`);
      }
      const bare = open(TpwEditor, [p('a', { attrs: keys })]);
      restore(bare, [p('a', { attrs: { align: 'center' } })]);
      assert.deepEqual([{ ...bare.pageSetup() }, { ...bare.blockAttrs(0) }], [{}, { align: 'center' }]);
    });

    test('kinds and formats of a paragraph that keeps its words', () => {
      const then = [p('One thing', { kind: H1, attrs: { align: 'center' } }), { ...p(''), runs: [run('Two '), run('bold', { marks: 1 })] }, p('three', { kind: 14, attrs: { checked: 'true', indent: '1' } })];
      const ed = open(TpwEditor, [p('One thing', { kind: P, attrs: { dir: 'rtl' } }), p('Two bold', { kind: 7 }), p('three', { kind: 10, attrs: { start: '4' } })]);
      const todo = restore(ed, then);
      assert.ok(todo.ops.every((op) => op.leaves));
      assert.equal(differs(then, blocksOf(ed)), null);
    });
  });
}
