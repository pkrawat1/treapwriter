// Formatting scenarios shared by the mock suite (web/test/formatting.test.mjs)
// and the wasm suite (crates/treapwriter-wasm/tests-node/formatting.test.mjs).
// Each runs against one backend's { TpwEditor, TpwServer } and returns only
// what a renderer reads, in block-relative terms, so the two backends'
// different position models (the core's sentinel tokens, the mock's
// newlines) cannot show through and both are held to one `expected`.

export const LINK = 'https://a.example';
export const STRIKE = 16;
export const SUB = 32;
export const SUPERSCRIPT = 64;
export const TASK = 14;
export const TABLE = 11;
export const CELL = 13;

// Content start of block `i`, plus `offset`.
export function at(ed, i, offset = 0) {
  return ed.blocks(i, i + 1)[0].pos + offset;
}

// One entry per character of block `i`'s text: its span's `pick`ed field.
// The mock's spans also cover a line's trailing newline, so stop at the text.
function perChar(ed, i, pick) {
  const b = ed.blocks(i, i + 1)[0];
  const out = [];
  for (const span of b.spans) {
    for (let k = 0; k < span[0] && out.length < b.text.length; k++) out.push(pick(span));
  }
  return out;
}

function runs(values) {
  const out = [];
  for (const v of values) {
    const last = out[out.length - 1];
    if (last && last[1] === v) last[0]++;
    else out.push([1, v]);
  }
  return out;
}

// `[len, value]` runs of valued mark `key` over block `i`'s text.
export function keyRuns(ed, i, key) {
  return runs(perChar(ed, i, (s) => s[3]?.[key] ?? null));
}

export function charMarks(ed, i) {
  return perChar(ed, i, (s) => s[2]);
}

export function view(ed) {
  return ed.blocks(0, ed.blockCount()).map((b) => ({ kind: b.kind, text: b.text, attrs: b.attrs }));
}

// Submit-or-catch-up round trip against the authority.
function sync(ed, server) {
  for (const batch of server.changesSince(ed.collabVersion())) ed.collabReceive(batch, false, []);
  const s = ed.collabSendable();
  if (s && server.tryReceive(s.version, s.batch) >= 0) ed.collabReceive(s.batch, true, []);
}

export const scenarios = [
  {
    name: 'typing at either edge of a link stays plain, typing inside stays linked',
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      ed.load('go here now', 1);
      ed.setMarkAttr(at(ed, 0, 3), at(ed, 0, 7), 'link', LINK, 1, 1);
      const caret = [3, 5, 7].map((o) => ed.markAttrsAt(at(ed, 0, o)));
      ed.applyEdit(at(ed, 0, 7), at(ed, 0, 7), '!', 1, 2);
      ed.applyEdit(at(ed, 0, 3), at(ed, 0, 3), '<', 1, 3);
      ed.applyEdit(at(ed, 0, 6), at(ed, 0, 6), '-', 1, 4);
      return { caret, text: ed.blocks(0, 1)[0].text, link: keyRuns(ed, 0, 'link') };
    },
    expected: {
      caret: [{}, { link: LINK }, {}],
      text: 'go <he-re! now',
      link: [[4, null], [5, LINK], [5, null]],
    },
  },
  {
    name: 'at a block start the text to the right decides, except for a link',
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      ed.load('ab', 1);
      ed.setMarkAttr(at(ed, 0), at(ed, 0, 2), 'link', LINK, 1, 1);
      ed.setMarkAttr(at(ed, 0), at(ed, 0, 2), 'color', 'red', 1, 2);
      return [0, 1, 2].map((o) => ed.markAttrsAt(at(ed, 0, o)));
    },
    expected: [{ color: 'red' }, { color: 'red', link: LINK }, { color: 'red' }],
  },
  {
    name: 'colours extend like bold; a delete drops values and undo restores them',
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      ed.load('abcdef', 1);
      ed.setMarkAttr(at(ed, 0), at(ed, 0, 3), 'color', 'red', 1, 1);
      ed.setMarkAttr(at(ed, 0, 2), at(ed, 0, 5), 'highlight', 'yellow', 1, 2);
      ed.applyEdit(at(ed, 0, 3), at(ed, 0, 3), 'X', 1, 3);
      const read = () => ({
        text: ed.blocks(0, 1)[0].text,
        color: keyRuns(ed, 0, 'color'),
        highlight: keyRuns(ed, 0, 'highlight'),
      });
      const typed = read();
      ed.applyEdit(at(ed, 0, 1), at(ed, 0, 5), '', 1, 4);
      const deleted = read();
      ed.undo();
      const undone = read();
      ed.redo();
      return { typed, deleted, undone, redone: read() };
    },
    expected: {
      typed: {
        text: 'abcXdef',
        color: [[4, 'red'], [3, null]],
        highlight: [[2, null], [4, 'yellow'], [1, null]],
      },
      deleted: { text: 'aef', color: [[1, 'red'], [2, null]], highlight: [[1, null], [1, 'yellow'], [1, null]] },
      undone: {
        text: 'abcXdef',
        color: [[4, 'red'], [3, null]],
        highlight: [[2, null], [4, 'yellow'], [1, null]],
      },
      redone: { text: 'aef', color: [[1, 'red'], [2, null]], highlight: [[1, null], [1, 'yellow'], [1, null]] },
    },
  },
  {
    name: 'undo restores the mixed values a change replaced, redo puts it back',
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      ed.load('abcdefgh', 1);
      ed.setMarkAttr(at(ed, 0, 1), at(ed, 0, 4), 'color', 'red', 1, 1);
      ed.setMarkAttr(at(ed, 0, 5), at(ed, 0, 6), 'color', 'green', 1, 2);
      ed.setMarkAttr(at(ed, 0, 2), at(ed, 0, 7), 'color', 'blue', 1, 3);
      const set = keyRuns(ed, 0, 'color');
      ed.undo();
      const undone = keyRuns(ed, 0, 'color');
      ed.redo();
      return { set, undone, redone: keyRuns(ed, 0, 'color') };
    },
    expected: {
      set: [[1, null], [1, 'red'], [5, 'blue'], [1, null]],
      undone: [[1, null], [3, 'red'], [1, null], [1, 'green'], [2, null]],
      redone: [[1, null], [1, 'red'], [5, 'blue'], [1, null]],
    },
  },
  {
    name: 'explicit attrs on an insert replace the inherited ones; unknown keys, bad values and unsafe links are dropped',
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      ed.load('ab', 1);
      ed.setMarkAttr(at(ed, 0), at(ed, 0, 2), 'color', 'red', 1, 1);
      const attrs = { link: 'https://b.example', weight: 'bold', highlight: 'x;y' };
      ed.applyEdit(at(ed, 0, 2), at(ed, 0, 2), 'cd', 1, 2, -1, attrs);
      ed.setMarkAttr(at(ed, 0), at(ed, 0, 4), 'link', ' JavaScript:alert(1)', 1, 3);
      ed.setMarkAttr(at(ed, 0), at(ed, 0, 4), 'size', '0pt', 1, 4);
      return {
        color: keyRuns(ed, 0, 'color'),
        link: keyRuns(ed, 0, 'link'),
        others: ['weight', 'highlight', 'size'].map((k) => keyRuns(ed, 0, k)),
      };
    },
    expected: {
      color: [[2, 'red'], [2, null]],
      link: [[2, null], [2, 'https://b.example']],
      others: [[[4, null]], [[4, null]], [[4, null]]],
    },
  },
  {
    name: 'strike, subscript and superscript; superscript clears subscript in the same undo press',
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      ed.load('abcd', 1);
      ed.toggleMark(at(ed, 0), at(ed, 0, 4), STRIKE, true, 1, 1);
      ed.toggleMark(at(ed, 0, 1), at(ed, 0, 3), SUB, true, 1, 2);
      ed.toggleMark(at(ed, 0), at(ed, 0, 2), SUPERSCRIPT, true, 1, 3);
      const set = charMarks(ed, 0);
      ed.undo();
      return { set, undone: charMarks(ed, 0), typedAt: ed.marksAt(at(ed, 0, 2)) };
    },
    expected: {
      set: [STRIKE | SUPERSCRIPT, STRIKE | SUPERSCRIPT, STRIKE | SUB, STRIKE],
      undone: [STRIKE, STRIKE | SUB, STRIKE | SUB, STRIKE],
      typedAt: STRIKE | SUB,
    },
  },
  {
    name: 'Enter carries indent and alignment; a new task item starts unchecked',
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      ed.load('task', 1);
      ed.setBlockKind(at(ed, 0), at(ed, 0), TASK, 1, 1);
      ed.setBlockAttr(at(ed, 0), at(ed, 0), 'indent', '2', 1, 2);
      ed.setBlockAttr(at(ed, 0), at(ed, 0), 'align', 'center', 1, 3);
      ed.setBlockAttr(at(ed, 0), at(ed, 0), 'checked', 'true', 1, 4);
      ed.applyEdit(at(ed, 0, 4), at(ed, 0, 4), '\n', 1, 5);
      const split = view(ed);
      ed.undo();
      return { split, undone: view(ed) };
    },
    expected: {
      split: [
        { kind: TASK, text: 'task', attrs: { indent: '2', align: 'center', checked: 'true' } },
        { kind: TASK, text: '', attrs: { indent: '2', align: 'center' } },
      ],
      undone: [{ kind: TASK, text: 'task', attrs: { indent: '2', align: 'center', checked: 'true' } }],
    },
  },
  {
    name: "a join keeps the first block's attrs and undo brings the second's back",
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      ed.load('one\ntwo', 1);
      ed.setBlockAttr(at(ed, 0), at(ed, 0), 'align', 'right', 1, 1);
      ed.setBlockAttr(at(ed, 1), at(ed, 1), 'indent', '3', 1, 2);
      ed.applyEdit(at(ed, 0, 3), at(ed, 1), '', 1, 3);
      const joined = view(ed);
      ed.undo();
      return { joined, undone: view(ed) };
    },
    expected: {
      joined: [{ kind: 0, text: 'onetwo', attrs: { align: 'right' } }],
      undone: [
        { kind: 0, text: 'one', attrs: { align: 'right' } },
        { kind: 0, text: 'two', attrs: { indent: '3' } },
      ],
    },
  },
  {
    name: 'setBlockAttr over several blocks is one undo press; unknown keys and bad values are ignored',
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      ed.load('a\nb\nc', 1);
      ed.setBlockAttr(at(ed, 0), at(ed, 2), 'indent', '1', 1, 1);
      ed.setBlockAttr(at(ed, 0), at(ed, 2), 'indent', '9', 1, 2);
      ed.setBlockAttr(at(ed, 0), at(ed, 2), 'colour', 'red', 1, 3);
      const set = [0, 1, 2].map((i) => ed.blockAttrs(i));
      const log = ed.changeLog(1).map((e) => [e.kind, e.preview]);
      ed.undo();
      return { set, log, undone: [0, 1, 2].map((i) => ed.blockAttrs(i)) };
    },
    expected: {
      set: [{ indent: '1' }, { indent: '1' }, { indent: '1' }],
      log: [['block', 'indent=1']],
      undone: [{}, {}, {}],
    },
  },
  {
    name: 'table geometry goes on the containers, by index',
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      ed.load('', 1);
      ed.insertTable(at(ed, 0), 2, 2, 1, 1);
      const kinds = () => ed.blocks(0, ed.blockCount()).map((b) => b.kind);
      const table = kinds().indexOf(TABLE);
      const cell = kinds().indexOf(CELL);
      ed.setBlockAttrAt(table, 'colwidths', '120,80', 1, 2);
      ed.setBlockAttrAt(cell, 'colspan', '2', 1, 3);
      const read = () => ({
        table: ed.blockAttrs(table),
        cell: ed.blockAttrs(cell),
        listed: ed.blocks(table, cell + 1).map((b) => b.attrs),
      });
      const set = read();
      ed.undo();
      return { set, undone: read() };
    },
    expected: {
      set: { table: { colwidths: '120,80' }, cell: { colspan: '2' }, listed: [{ colwidths: '120,80' }, {}, { colspan: '2' }] },
      undone: { table: { colwidths: '120,80' }, cell: {}, listed: [{ colwidths: '120,80' }, {}, {}] },
    },
  },
  {
    name: 'blocks() spans carry valued marks as a fourth element only where present',
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      ed.load('ab\ncd', 1);
      ed.setMarkAttr(at(ed, 1), at(ed, 1, 1), 'link', LINK, 1, 1);
      const blocks = ed.blocks(0, 2);
      return {
        second: blocks[1].spans,
        firstWidths: blocks[0].spans.map((s) => s.length),
        posReadsText: blocks.map((b) => ed.textContent(b.pos, b.pos + b.text.length) === b.text),
        log: ed.changeLog(1).map((e) => [e.kind, e.preview]),
      };
    },
    expected: {
      second: [[1, 1, 0, { link: LINK }], [1, 1, 0]],
      firstWidths: [3],
      posReadsText: [true, true],
      log: [['mark', `+link=${LINK}`]],
    },
  },
  {
    name: 'concurrent valued marks and block attrs converge, the later writer winning an overlap',
    run({ TpwEditor, TpwServer }) {
      const server = new TpwServer();
      const [a, b] = [1, 2].map(() => {
        const ed = new TpwEditor();
        ed.load('abcdef\nline two', 0);
        return ed;
      });
      a.setMarkAttr(at(a, 0), at(a, 0, 4), 'color', 'red', 1, 1);
      a.setBlockAttr(at(a, 1), at(a, 1), 'align', 'center', 1, 2);
      b.setMarkAttr(at(b, 0, 2), at(b, 0, 6), 'color', 'blue', 2, 1);
      b.setMarkAttr(at(b, 1, 5), at(b, 1, 8), 'link', LINK, 2, 2);
      b.setBlockAttr(at(b, 1), at(b, 1), 'indent', '1', 2, 3);
      sync(a, server);
      sync(b, server);
      sync(a, server);
      const read = (ed) => ({
        blocks: view(ed),
        color: keyRuns(ed, 0, 'color'),
        link: keyRuns(ed, 1, 'link'),
      });
      return { a: read(a), b: read(b), sameHash: a.docHash() === b.docHash() };
    },
    expected: {
      a: {
        blocks: [
          { kind: 0, text: 'abcdef', attrs: {} },
          { kind: 0, text: 'line two', attrs: { align: 'center', indent: '1' } },
        ],
        color: [[2, 'red'], [4, 'blue']],
        link: [[5, null], [3, LINK]],
      },
      b: {
        blocks: [
          { kind: 0, text: 'abcdef', attrs: {} },
          { kind: 0, text: 'line two', attrs: { align: 'center', indent: '1' } },
        ],
        color: [[2, 'red'], [4, 'blue']],
        link: [[5, null], [3, LINK]],
      },
      sameHash: true,
    },
  },
  {
    name: 'every new key takes its well-formed values and refuses the rest',
    run({ TpwEditor }) {
      const long = 'x'.repeat(256);
      const marks = {
        ins: [['a:0:0', 's1:4294967295:mb2k3j4f', 'q9:7:z'], ['a:1', 'A:1:0', 'a:4294967296:0', 'a:1:MB', '']],
        del: [['a:0:0', 's1:4294967295:mb2k3j4f', 'q9:7:z'], ['a:1:2:3', 'a:-1:0', `${'a'.repeat(25)}:1:0`]],
        'x-ref': [['', 'any; <text>', long], [`${long}x`, 'a\nb', '\u0085']],
        'x-': [[], ['a']],
        'X-ref': [[], ['a']],
        [`x-${'k'.repeat(33)}`]: [[], ['a']],
      };
      const blocks = {
        start: [['1', '99999', 'continue'], ['0', '100000', '1.5', '']],
        lineheight: [['1', '1.15', '3.00'], ['0.9', '3.01', '1.155', '1.', '']],
        spacebefore: [['0', '12', '96'], ['97', '-1', '6pt']],
        spaceafter: [['0', '12', '96'], ['97', '1.5', '']],
        dir: [['ltr', 'rtl', 'auto'], ['LTR', 'left', '']],
        ...Object.fromEntries(['ins', 'del', 'split', 'join'].map((op) => [op, [['a:1:0'], ['ins:a:1:0', 'a:1', 'a:1:0\n']]])),
        'x-ref': [['', 'any; <text>', long], [`${long}x`, 'a\nb', '\u0085']],
        'x_ref': [[], ['a']],
      };
      const ed = new TpwEditor();
      ed.load('ab', 1);
      const wrong = [];
      const probe = (set, read, cases) => {
        for (const [key, [good, bad]] of Object.entries(cases)) {
          for (const v of good) {
            set(key, v);
            if (read(key) !== v) wrong.push([key, v, 'refused']);
            set(key, null);
            if (read(key) !== null) wrong.push([key, v, 'not removed']);
          }
          for (const v of bad) {
            set(key, v);
            if (read(key) !== null) wrong.push([key, v, 'accepted']);
          }
        }
      };
      probe((k, v) => ed.setMarkAttr(at(ed, 0), at(ed, 0, 2), k, v, 1, 1), (k) => keyRuns(ed, 0, k)[0][1], marks);
      probe((k, v) => ed.setBlockAttr(at(ed, 0), at(ed, 0), k, v, 1, 1), (k) => ed.blockAttrs(0)[k] ?? null, blocks);
      return wrong;
    },
    expected: [],
  },
  {
    name: 'the lists open before a block are numbered by level',
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      const items = [[10, 0], [0, 0], [10, 0], [10, 1], [10, 1], [10, 0], [9, 2], [10, 1], [14, 1], [10, 0]];
      ed.load(items.map(() => 'x').join('\n'), 1);
      items.forEach(([kind, level], i) => {
        ed.setBlockKind(at(ed, i), at(ed, i), kind, 1, 1);
        if (level) ed.setBlockAttr(at(ed, i), at(ed, i), 'indent', String(level), 1, 1);
      });
      return [0, 1, 2, 5, 6, 7, 8, 9, 10].map((i) => Array.from(ed.listsBefore(i)));
    },
    expected: [
      [], [10, 1], [], [10, 1, 10, 2], [10, 2], [10, 2, 0, 0, 9, 0], [10, 2, 10, 1], [10, 2, 14, 0], [10, 3],
    ],
  },
  {
    name: 'a start attribute sets or continues the number, across the blocks between lists',
    run({ TpwEditor }) {
      const ed = new TpwEditor();
      const items = [[10, '5'], [10], [0], [10, 'continue'], [0], [9], [0]];
      ed.load(items.map(() => 'x').join('\n'), 1);
      items.forEach(([kind, start], i) => {
        ed.setBlockKind(at(ed, i), at(ed, i), kind, 1, 1);
        if (start) ed.setBlockAttr(at(ed, i), at(ed, i), 'start', start, 1, 1);
      });
      // Level 0's number is only asked for where no ordered list is open.
      return [2, 3, 4, 6, 7].map((i) => [Array.from(ed.listsBefore(i, 0)), Array.from(ed.listsBefore(i, 1))]);
    },
    expected: [
      [[10, 6], [10, 6]], [[], [0, 6]], [[10, 7], [10, 7]], [[9, 0], [9, 7]], [[], [0, 7]],
    ],
  },
  {
    name: 'suggestions and open keys stay on their text, and new text inside a suggested deletion is not deleted',
    run({ TpwEditor }) {
      const out = {};
      for (const [key, value] of [['ins', 'i:2:0'], ['del', 'd:2:0'], ['x-ref', 'r']]) {
        const ed = new TpwEditor();
        ed.load('one two three', 1);
        ed.setMarkAttr(at(ed, 0, 4), at(ed, 0, 7), key, value, 2, 1);
        ed.applyEdit(at(ed, 0, 7), at(ed, 0, 7), '>', 1, 2);
        ed.applyEdit(at(ed, 0, 4), at(ed, 0, 4), '<', 1, 3);
        const inside = Object.keys(ed.markAttrsAt(at(ed, 0, 6)));
        ed.applyEdit(at(ed, 0, 6), at(ed, 0, 6), 'NEW', 1, 4);
        out[key] = { inside, runs: keyRuns(ed, 0, key), text: ed.blocks(0, 1)[0].text };
      }
      return out;
    },
    expected: {
      ins: { inside: ['ins'], runs: [[5, null], [6, 'i:2:0'], [7, null]], text: 'one <tNEWwo> three' },
      del: { inside: [], runs: [[5, null], [1, 'd:2:0'], [3, null], [2, 'd:2:0'], [7, null]], text: 'one <tNEWwo> three' },
      'x-ref': { inside: ['x-ref'], runs: [[5, null], [6, 'r'], [7, null]], text: 'one <tNEWwo> three' },
    },
  },
];
