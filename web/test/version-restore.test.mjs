// Going back to an earlier version (src/version-restore.js) in both backends.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { backends } from './dom-backends.mjs';
import { WgServer as MockServer } from '../src/mock-editor.js';
import { compareDocs } from '../src/version-diff.js';
import { applyRestore, planRestore } from '../src/version-restore.js';
import { withUndoGroup } from '../src/undo-group.js';
import { drain } from '../src/dom/sliced.js';
import { H1, IMAGE, P, TABLE, edited, p, random, randomDoc, run, table } from './random-docs.mjs';

const isAtom = (block) => block.kind === IMAGE;
const open = (WgEditor, blocks) => {
  const ed = new WgEditor();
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

for (const { name, WgEditor } of backends) {
  describe(`going back (${name})`, () => {
    test('any document becomes any other, in one step to undo', () => {
      const opts = { lines: name === 'mock' ? 1 : 2 };
      for (let seed = 1; seed <= 400; seed++) {
        const next = random(seed * 104729);
        // As the editor writes them.
        const then = blocksOf(open(WgEditor, randomDoc(next, 1 + next(10), opts)));
        const now = blocksOf(open(WgEditor, next(6) ? edited(then, next, opts) : randomDoc(next, 1 + next(10), opts)));
        const ed = open(WgEditor, now);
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
      const ed = open(WgEditor, [p('Title', { kind: H1 }), p(long.replace('quite', 'not')), p('added'), p('last')]);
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
      const ed = open(WgEditor, all('end'));
      const { ops } = restore(ed, all('start'));
      assert.ok(ops.length <= 600, `${ops.length} edits`);
      assert.equal(differs(all('start'), blocksOf(ed)), null);
    });

    test('comments made since stay, those that come back are the ones still known', () => {
      const marked = (t, id) => run(t, { attrs: { comment: id } });
      const then = [p('stays the same'), { ...p(''), runs: [run('Here '), marked('is', 'old'), run(' and '), marked('was', 'old gone'), run(' a comment')] }];
      const ed = open(WgEditor, [{ ...p(''), runs: [run('stays '), marked('the', 'new'), run(' same')] }, p('nothing like it')]);
      restore(ed, then, { keeps: (id) => id !== 'gone' });
      const found = blocksOf(ed).flatMap((b) => b.runs).filter((r) => r.attrs?.comment).map((r) => [r.text, r.attrs.comment]);
      assert.deepEqual(found, [['the', 'new'], ['is', 'old'], ['was', 'old']]);
    });

    test('a cell is changed in its table', () => {
      const then = table([['a', 'b'], ['c', 'four words are here']]);
      const ed = open(WgEditor, table([['a', 'b'], ['c', 'four words were here']]));
      const todo = restore(ed, then);
      assert.ok(todo.ops[0].leaves);
      assert.equal(differs(then, blocksOf(ed)), null);
      assert.equal(blocksOf(ed).filter((b) => b.kind === TABLE).length, 1);
    });

    test('what was suggested is suggested again', () => {
      const then = [{ ...p(''), runs: [run('Some words '), run('put in', { attrs: { ins: 'a:7:k' } }), run(' and '), run('struck', { attrs: { del: 'b:7:k' } })] }, p('split', { attrs: { split: 'c:7:k' } })];
      const ed = open(WgEditor, [p('Some words put in and '), p('split')]);
      restore(ed, then);
      assert.equal(differs(then, blocksOf(ed)), null);
    });

    test('what a peer types at that moment stays, whoever is heard first', () => {
      const Server = name === 'mock' ? MockServer : createRequire(import.meta.url)('../../crates/wordgard-wasm/pkg-node/wordgard_wasm.js').WgServer;
      // The mock does not merge edits of tables.
      const cells = name === 'mock' ? [] : table([['a cell that goes', 'b']]);
      const now = [p('stays'), p('a line that is edited here'), p('goes away'), ...cells, p('end')];
      const then = [p('stays'), p('a line that was edited here'), p('end')];
      for (const first of [0, 1]) {
        const people = [open(WgEditor, now), open(WgEditor, now)];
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

    test('the page setup comes back, on whatever is first', () => {
      const keys = { 'x-wg-page-size': 'a4', 'x-wg-page-hl': 'Draft' };
      const then = [p('old first', { attrs: keys }), p('same')];
      for (const attrs of [{}, { 'x-wg-page-size': 'letter', 'x-wg-page-fl': 'x' }, keys]) {
        const ed = open(WgEditor, [p('unlike anything', { attrs }), p('same')]);
        restore(ed, then);
        assert.deepEqual({ ...ed.pageSetup() }, keys, JSON.stringify(attrs));
        assert.equal(text(ed), 'old first|same');
        ed.undo();
        assert.deepEqual({ ...ed.pageSetup() }, attrs, `${JSON.stringify(attrs)}, undone`);
      }
      const bare = open(WgEditor, [p('a', { attrs: keys })]);
      restore(bare, [p('a', { attrs: { align: 'center' } })]);
      assert.deepEqual([{ ...bare.pageSetup() }, { ...bare.blockAttrs(0) }], [{}, { align: 'center' }]);
    });

    test('kinds and formats of a paragraph that keeps its words', () => {
      const then = [p('One thing', { kind: H1, attrs: { align: 'center' } }), { ...p(''), runs: [run('Two '), run('bold', { marks: 1 })] }, p('three', { kind: 14, attrs: { checked: 'true', indent: '1' } })];
      const ed = open(WgEditor, [p('One thing', { kind: P, attrs: { dir: 'rtl' } }), p('Two bold', { kind: 7 }), p('three', { kind: 10, attrs: { start: '4' } })]);
      const todo = restore(ed, then);
      assert.ok(todo.ops.every((op) => op.leaves));
      assert.equal(differs(then, blocksOf(ed)), null);
    });
  });
}
