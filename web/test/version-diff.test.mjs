// The comparison of two versions (src/version-diff.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareDocs } from '../src/version-diff.js';
import { DIFF_KEY } from '../src/format-attrs.js';
import { ListNumbering } from '../src/list-numbering.js';
import { drain } from '../src/dom/sliced.js';
import { CELL, H1, IMAGE, ORDERED, P, ROW, TABLE, WORDS, edited, p, random, randomDoc, run, table } from './random-docs.mjs';

const isAtom = (block) => block.kind === IMAGE;
const compare = (was, now, opts) => drain(compareDocs({ blocks: was }, { blocks: now }, { isAtom, ...opts }));

const what = (x) => x.attrs[DIFF_KEY]?.split('-')[0];
// A line for each block of text: [-removed-], {+added+}, <~format~>, and what
// the block itself is marked with in front.
const drawn = ({ doc }) => doc.blocks.filter((b) => ![TABLE, ROW, CELL].includes(b.kind)).map((b) => {
  const text = b.runs.map((r) => ({ ins: `{+${r.text}+}`, mov: `{>${r.text}>}`, del: `[-${r.text}-]`, off: `[<${r.text}<]`, fmt: `<~${r.text}~>` }[what(r)] ?? r.text)).join('');
  return `${what(b) ? `${what(b)} ` : ''}${text}`;
});
const kinds = (result) => result.changes.map((c) => c.type);

test('words in a paragraph', () => {
  const r = compare([p('The quick brown fox jumps over the dog')], [p('The quick red fox jumps over the lazy dog')]);
  assert.deepEqual(drawn(r), ['The quick [-brown-]{+red+} fox jumps over the{+ lazy+} dog']);
  assert.deepEqual(r.changes.map(({ type, block, at, ins, del }) => [type, block, at, ins, del]), [['rep', 0, 10, 'red', 'brown'], ['ins', 0, 37, ' lazy', '']]);
});

test('text that has little in common is shown as replaced', () => {
  const r = compare([p('Same'), p('Our plan for the winter is to stay')], [p('Same'), p('Nobody knows what they will bring to us')]);
  assert.deepEqual(drawn(r), ['Same', 'del [-Our plan for the winter is to stay-]', 'ins {+Nobody knows what they will bring to us+}']);
  assert.deepEqual(kinds(r), ['rep']);
});

test('a paragraph split in two and one merged', () => {
  assert.deepEqual(drawn(compare([p('One sentence here. Another one there.')], [p('One sentence here.'), p('Another one there.')])),
    ['ins {+One sentence here.+}', '[-One sentence here. -]Another one there.']);
  assert.deepEqual(drawn(compare([p('One sentence here.'), p('Another one there.')], [p('One sentence here. Another one there.')])),
    ['One sentence here.{+ Another one there.+}', 'del [-Another one there.-]']);
});

test('who wrote it is on what came, and on what went where that is known', () => {
  const now = [{ ...p(''), runs: [run('Start '), run('of Ann ', { author: 7 }), run('end of it')] }];
  const marks = (goneBy) => compare([p('Start gone end of it')], now, { goneBy }).doc.blocks[0].runs.map((x) => x.attrs[DIFF_KEY]).filter(Boolean);
  assert.deepEqual(marks(7), ['del-7-1', 'ins-7-1']);
  assert.deepEqual(marks(9), ['del-0-1', 'ins-7-1'], 'not only 9 was here');
  assert.deepEqual(compare([p('a b'), p('gone')], [p('a b')]).changes[0].authors, []);
});

test('of two equal spaces the one came that the author of the words wrote', () => {
  const now = [{ ...p(''), runs: [run('each'), run(' and every', { author: 7 }), run(' one')] }];
  const r = compare([p('each one')], now);
  assert.deepEqual(drawn(r), ['each{+ and every+} one']);
  assert.deepEqual(r.changes[0].authors, [7]);
  now[0].runs = [run('each '), run('and every ', { author: 7 }), run('one')];
  assert.deepEqual(drawn(compare([p('each one')], now)), ['each {+and every +}one']);
});

test('formats are said', () => {
  const r = compare([p('Now some words here'), p('Title')], [{ ...p(''), runs: [run('Now '), run('some', { marks: 1 }), run(' '), run('words', { marks: 1, attrs: { color: 'red' } }), run(' here')] }, p('Title', { kind: H1, attrs: { align: 'center' } })]);
  assert.deepEqual(drawn(r), ['Now <~some~> <~words~> here', 'fmt Title']);
  assert.deepEqual(r.changes.map((c) => [c.type, c.formats.map((f) => f.key)]), [['fmt', ['bold', 'color']], ['fmt', ['kind', 'align']]]);
});

test('a format that begins in the middle of a word leaves the word whole', () => {
  const now = [{ ...p(''), runs: [run('Some w'), run('ords an', { marks: 1 }), run('d more')] }];
  assert.deepEqual(drawn(compare([p('Some words and more')], now)), ['Some w<~ords an~>d more']);
});

test('one note is not another', () => {
  const note = (id) => [{ ...p(''), runs: [run('Text'), run('\u2020', { attrs: { 'x-tpw-note': id } }), run(' that goes on')] }];
  assert.deepEqual(drawn(compare(note('fa'), note('fb'))), ['Text<~\u2020~> that goes on']);
});

test('comments and authors are no change, a suggestion is one', () => {
  const was = [p('Some text that is long')];
  const now = [{ ...p(''), runs: [run('Some '), run('text', { attrs: { comment: 'c1' }, author: 5 }), run(' that is long', { author: 6 })] }];
  assert.deepEqual(kinds(compare(was, now)), []);
  now[0].runs[1].attrs = { del: 'a:5:b' };
  assert.deepEqual(compare(was, now).changes.map((c) => c.formats[0].key), ['suggestion']);
});

test('a moved paragraph is both places of one move', () => {
  const long = 'A paragraph that goes to the end';
  const r = compare([p(long), p('b'), p('c'), p('d')], [p('b'), p('c'), p('d'), p(long)]);
  assert.deepEqual(drawn(r), [`off [<${long}<]`, 'b', 'c', 'd', `mov {>${long}>}`]);
  // Too short to say that it is the same.
  assert.deepEqual(drawn(compare([p('x'), p('b'), p('c')], [p('b'), p('c'), p('x')])), ['del [-x-]', 'b', 'c', 'ins {+x+}']);
});

test('pictures are never compared in parts', () => {
  const image = (src) => ({ ...p(`![A cat](https://a.test/${src})`), kind: IMAGE });
  const r = compare([p('a'), image('1.png'), p('b')], [p('a'), image('2.png'), p('b')]);
  assert.deepEqual(r.doc.blocks.map(what), [undefined, 'del', 'ins', undefined]);
  assert.deepEqual([r.changes.length, r.changes[0].atoms, r.changes[0].ins], [1, 2, '']);
  assert.equal(r.doc.blocks[1].runs[0].text, '![A cat](https://a.test/1.png)');
});

test('tables by cell, row and column, and whole when neither lines up', () => {
  const was = table([['name', 'town'], ['Ann Smith', 'Rome'], ['Bob Jones', 'Oslo']]);
  assert.deepEqual(drawn(compare(was, table([['name', 'town'], ['Ann Smith', 'Paris'], ['Bob Jones', 'Oslo']]))),
    ['name', 'town', 'Ann Smith', 'del [-Rome-]', 'ins {+Paris+}', 'Bob Jones', 'Oslo']);
  const row = compare(was, table([['name', 'town'], ['Eve Black', 'Bonn'], ['Ann Smith', 'Rome'], ['Bob Jones', 'Oslo']]));
  assert.deepEqual(drawn(row), ['name', 'town', 'ins {+Eve Black+}', 'ins {+Bonn+}', 'Ann Smith', 'Rome', 'Bob Jones', 'Oslo']);
  assert.equal(row.changes.length, 1);
  const column = compare(was, table([['name', 'age', 'town'], ['Ann Smith', '30', 'Rome'], ['Bob Jones', '40', 'Oslo']]));
  assert.deepEqual(drawn(column), ['name', 'ins {+age+}', 'town', 'Ann Smith', 'ins {+30+}', 'Rome', 'Bob Jones', 'ins {+40+}', 'Oslo']);
  assert.equal(column.changes.length, 1);
  const both = compare(was, table([['name', 'age', 'town'], ['Eve', '5', 'Bonn'], ['Ann Smith', '30', 'Rome'], ['Bob Jones', '40', 'Oslo']]));
  assert.deepEqual([both.changes.length, both.changes[0].tables], [1, 2]);
  assert.equal(both.doc.blocks.filter((b) => b.kind === TABLE).length, 2);
});

test('a table with joined cells is only compared as a whole', () => {
  const joined = table([['a', 'b'], ['c', 'd']]);
  joined[2].attrs = { colspan: '2' };
  const now = structuredClone(joined);
  now.at(-1).runs = [run('changed')];
  assert.equal(compare(joined, now).doc.blocks.filter((b) => b.kind === TABLE).length, 2);
  assert.deepEqual(kinds(compare(joined, structuredClone(joined))), []);
});

test('every item keeps the number it has in its own version', () => {
  const li = (text, attrs = {}) => p(text, { kind: ORDERED, attrs });
  const r = compare([li('first item'), li('second item'), li('third item')], [li('first item'), li('third item'), li('fourth item')]);
  const count = new ListNumbering();
  assert.deepEqual(r.doc.blocks.map((b) => [drawn({ doc: { blocks: [b] } })[0], count.item(b.kind, 0, b.attrs.start)]),
    [['first item', 1], ['del [-second item-]', 2], ['third item', 2], ['ins {+fourth item+}', 3]]);
});

test('the page setup is that of the later one, and said when it is another', () => {
  const was = [p('a', { attrs: { 'x-tpw-page-size': 'a4' } }), p('b')];
  const now = [p('new'), p('a'), p('b')];
  now[0].attrs = { 'x-tpw-page-size': 'letter' };
  const r = compare(was, now);
  assert.equal(r.page, true);
  assert.equal(r.doc.blocks[0].attrs['x-tpw-page-size'], 'letter');
  assert.equal(r.doc.blocks.filter((b) => b.attrs['x-tpw-page-size']).length, 1);
  assert.equal(compare(was, was).page, false);
});

test('what went leaves no names, notes or comments behind', () => {
  const was = [p('stays'), { ...p('', { attrs: { 'x-tpw-note': 'fabc', 'x-tpw-anchor-a': '' } }), runs: [run('a note', { attrs: { comment: 'c1', 'x-tpw-note': 'fabd' } })] }];
  const [, gone] = compare(was, [p('stays')]).doc.blocks;
  assert.match(gone.attrs['x-tpw-note'], /^fgone\d+$/);
  assert.deepEqual(Object.keys(gone.attrs), ['x-tpw-note', DIFF_KEY]);
  assert.deepEqual(Object.keys(gone.runs[0].attrs), [DIFF_KEY]);
});

// --- against any two documents

// The leaves of one side of a comparison.
const side = (doc, left) => doc.blocks.filter((b) => b.kind < TABLE && !left.includes(what(b))).map((b) => b.runs.filter((r) => !left.includes(what(r))).map((r) => r.text).join(''));
const leaves = (doc) => doc.filter((b) => b.kind < TABLE).map((b) => b.runs.map((r) => r.text).join(''));

test('either version can be read out of the comparison', () => {
  for (let seed = 1; seed <= 1500; seed++) {
    const next = random(seed * 7919);
    const was = randomDoc(next, 1 + next(12));
    const now = next(5) ? edited(was, next) : randomDoc(next, 1 + next(12));
    const r = compare(was, now);
    const said = `seed ${seed}`;
    const sorted = (list) => list.filter(Boolean).sort();
    assert.deepEqual(side(r.doc, ['del', 'off']).filter(Boolean), leaves(now).filter(Boolean), said);
    assert.deepEqual(side(r.doc, ['ins', 'mov']).filter(Boolean), leaves(was).filter(Boolean), said);
    assert.deepEqual(sorted(side(r.doc, ['del', 'mov'])), sorted(side(r.doc, ['del', 'off'])), said);
    // Each change can be found in the document, and each mark is of a change.
    const marks = new Map();
    r.doc.blocks.forEach((b, i) => {
      for (const x of [b, ...b.runs]) if (x.attrs[DIFF_KEY]) marks.set(Number(x.attrs[DIFF_KEY].split('-')[2]), marks.get(Number(x.attrs[DIFF_KEY].split('-')[2])) ?? i);
    });
    assert.deepEqual([...marks].sort((x, y) => x[0] - y[0]), r.changes.map((c) => [c.n, c.block]).sort((x, y) => x[0] - y[0]), said);
    if (JSON.stringify(leaves(was)) === JSON.stringify(leaves(now))) assert.ok(r.changes.every((c) => c.type === 'fmt' || c.tables), said);
    let depth = -1;
    for (const b of r.doc.blocks) {
      assert.ok(b.depth <= depth + 1, said);
      depth = b.kind >= TABLE && b.kind <= CELL ? b.depth : b.depth - 1;
    }
  }
});

test('a hundred pages with a few hundred changes', () => {
  const next = random(5);
  const long = () => Array.from({ length: 60 }, () => WORDS[next(WORDS.length)] + next(40)).join(' ');
  const was = Array.from({ length: 900 }, () => p(long()));
  const now = structuredClone(was);
  for (let i = 0; i < 400; i++) {
    const b = now[next(now.length)];
    const words = b.runs[0].text.split(' ');
    words.splice(next(words.length), 1, 'changed');
    b.runs = [run(words.join(' '))];
  }
  let [longest, start] = [0, performance.now()];
  const began = start;
  const slice = { due() { return performance.now() - start > 8; } };
  const gen = compareDocs({ blocks: was }, { blocks: now }, { pacer: slice });
  let r;
  do {
    start = performance.now();
    r = gen.next();
    longest = Math.max(longest, performance.now() - start);
  } while (!r.done);
  assert.ok(r.value.changes.length > 300);
  assert.ok(performance.now() - began < 1000 && longest < 100, `${Math.round(performance.now() - began)} ms, ${Math.round(longest)} ms at a time`);
});
