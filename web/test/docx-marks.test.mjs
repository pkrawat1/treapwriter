// What is suggested and commented, through a Word file and back: the same
// cards, and the same document whichever way they are answered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backends } from './dom-backends.mjs';
import { checkDocx } from './check-docx.mjs';
import { ModelIndex, fetchRows, TABLE } from '../src/dom/model.js';
import { insertText, deleteRange, deleteBackward, splitBlock, insertTableAt, toggleMarkRange, setKind } from '../src/dom/commands.js';
import { setMarkAttrIn, setAlignIn } from '../src/dom/format-commands.js';
import { changeTable } from '../src/dom/table-commands.js';
import { changeImage } from '../src/dom/image-ui.js';
import { acceptAll, rejectAll, scanSuggestions, summarize } from '../src/dom/suggest.js';
import { addAnchor } from '../src/dom/comments-core.js';
import { describeSuggestion } from '../src/dom/suggest-ui.js';
import { fileAuthorName } from '../src/dom/file-authors.js';
import { pasteIR } from '../src/clipboard-paste.js';
import { documentIR, documentPage, importIR } from '../src/export/doc-io.js';
import { irToDocx } from '../src/export/docx.js';
import { docxToIR } from '../src/export/docx-import.js';
import { unzipStore, zipStore } from '../src/export/zip.js';
import { givenName, setAuthorName } from '../src/colors.js';
import { seeds } from './seeds.mjs';

const [H1, CODE, BULLET, TASK] = [1, 8, 9, 14];
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const T = Date.parse('2026-01-01T00:00:00Z');
const picture = (more) => [{ kind: 0, inlines: [], image: { src: PNG, alt: 'cat', ...more } }];
[[1, 'Ada'], [2, 'Bo'], [3, 'Cy']].forEach(([id, name]) => setAuthorName(id, name));

function setup(TpwEditor, text = '') {
  const editor = new TpwEditor();
  editor.load(text, 0);
  const index = new ModelIndex(editor);
  let ids = 0;
  let time = T;
  const edit = (who = 1) => {
    const t = (time += 60000);
    return { editor, index, author: who, now: () => t };
  };
  const sug = (who = 1) => {
    const ctx = edit(who);
    return { ...ctx, suggest: { author: who, time: ctx.now(), newId: () => `t${ids++}` } };
  };
  const rows = () => fetchRows(editor, 0, editor.blockCount());
  const leaves = () => rows().filter((r) => r.leaf);
  const at = (n, off = 0) => leaves()[n].start + off;
  const end = (n) => at(n, leaves()[n].len);
  const image = () => leaves().find((r) => r.atom);
  const cell = (r, c) => editor.tableAt(index.nextLeaf(rows().find((x) => x.kind === TABLE)).start).cells.find((x) => x.row === r && x.col === c).pos;
  const view = { editor, index, readOnly: false, command: (fn) => fn(edit(), 0, 0) };
  const cards = () => [...summarize(scanSuggestions(editor), editor).values()].map((c) => `${givenName(c.author)}: ${describeSuggestion(c)}`).sort();
  return { editor, index, edit, sug, leaves, at, end, image, cell, view, cards };
}

const write = (s, opts) => irToDocx(documentIR(s.index, { suggestions: 'keep', comments: true }), { authorName: givenName, page: documentPage(s.index, []), ...opts });

async function open(TpwEditor, file, opts) {
  const back = await docxToIR(file, opts);
  const to = setup(TpwEditor);
  importIR(to.view, back.ir, { replace: true, page: back.page, names: back.names });
  return { to, back };
}

const bodyOf = (file) => new TextDecoder().decode(unzipStore(file).get('word/document.xml')).replace(/^.*<w:body>/s, '');

// What a reader sees, for after an answer. An empty line looks the same
// whatever it is.
function shown(s) {
  const block = (b) => {
    if (b.table) return b.table.rows.map((row) => row.map((c) => c.blocks.map(block)));
    if (b.image) return [b.image.alt, b.image.width ?? null, b.image.link ?? null];
    if (!b.inlines.length) return [];
    const { checked, ...attrs } = b.attrs ?? {};
    return [b.kind, checked === 'true', attrs, b.inlines.map((r) => [r.text, r.marks, r.attrs ?? {}])];
  };
  return documentIR(s.index).map(block);
}

function answered(s, answer) {
  const did = answer(s.edit());
  const out = shown(s);
  if (did) s.editor.undo();
  return out;
}

function table(s) {
  insertTableAt(s.edit(), s.end(1), 2, 2);
  for (let r = 0; r < 2; r++) for (let c = 0; c < 2; c++) insertText(s.edit(), s.cell(r, c), s.cell(r, c), `${'ab'[r]}${c + 1}`);
}

const CASES = {
  'an image put in the middle of a line': (s) => pasteIR(s.sug(), s.at(1, 3), s.at(1, 3), picture()),
  'an image on an empty line': (s) => {
    insertText(s.edit(), s.end(2), s.end(2), ' ');
    splitBlock(s.edit(), s.end(2), s.end(2));
    pasteIR(s.sug(), s.at(3), s.at(3), picture());
  },
  'a table put in the middle of a line': (s) => insertTableAt(s.sug(), s.at(1, 3), 2, 2),
  'a line typed below a struck image': (s) => {
    pasteIR(s.edit(), s.at(1), s.at(1), picture());
    insertText(s.sug(3), s.image().start + s.image().len, s.image().start + s.image().len, 'new');
    deleteRange(s.sug(), s.image().start, s.image().start + s.image().len);
  },
  'another size, text and link for an image': (s) => {
    pasteIR(s.edit(), s.at(1), s.at(1), picture({ width: 200, link: 'https://a.example/' }));
    changeImage(s.sug(), s.image(), { width: 100, alt: 'dog' });
  },
  'a link on an image': (s) => {
    pasteIR(s.edit(), s.at(1), s.at(1), picture());
    setMarkAttrIn(s.sug(), s.image().start, s.image().start + s.image().len, 'link', 'https://x.example/');
  },
  'a new link for words in bold': (s) => {
    setMarkAttrIn(s.edit(), s.at(0, 2), s.at(0, 6), 'link', 'https://a.example/');
    toggleMarkRange(s.sug(2), s.at(0, 1), s.at(0, 4), 1);
    setMarkAttrIn(s.sug(), s.at(0), s.at(0, 9), 'link', 'https://b.example/');
  },
  'words struck inside what someone else put in': (s) => {
    insertText(s.sug(), s.at(0, 2), s.at(0, 2), 'hello');
    deleteRange(s.sug(2), s.at(0, 3), s.at(0, 5));
  },
  'one deletion over the cells of a table': (s) => {
    table(s);
    deleteRange(s.sug(), s.cell(0, 0), s.cell(1, 1) + 2);
  },
  'a row that came in with words by someone else': (s) => {
    table(s);
    changeTable(s.sug(), 'insertRow', s.cell(0, 0), 1);
    insertText(s.sug(2), s.cell(1, 1), s.cell(1, 1), 'theirs');
  },
  'a row and a column with words by who put them in': (s) => {
    table(s);
    changeTable(s.sug(), 'insertRow', s.cell(0, 0), 1);
    insertText(s.sug(), s.cell(1, 1), s.cell(1, 1), 'mine');
    changeTable(s.sug(2), 'insertCol', s.cell(0, 0), 2);
    insertText(s.sug(2), s.cell(0, 2), s.cell(0, 2), 'theirs');
  },
  'a new table with words by who put it in': (s) => {
    insertTableAt(s.sug(), s.end(1), 2, 2);
    insertText(s.sug(), s.cell(0, 1), s.cell(0, 1), 'mine');
  },
  'a struck row of words': (s) => {
    table(s);
    changeTable(s.sug(), 'deleteRow', s.cell(0, 0), 0);
  },
  'a new item in a checklist, and one that joins the one above': (s) => {
    for (const n of [0, 1, 2]) s.editor.setBlockKind(s.at(n), s.at(n), TASK, 1, 0);
    splitBlock(s.sug(), s.at(0, 3), s.at(0, 3));
    deleteBackward(s.sug(2), s.at(3));
  },
};

for (const { name, TpwEditor } of backends) {
  for (const [what, change] of Object.entries(CASES)) {
    test(`${name}: ${what} is the same suggestion after a Word file`, async () => {
      const s = setup(TpwEditor, 'The quick brown\nfox jumps over\nthe lazy dog');
      change(s);
      const lost = [];
      const file = write(s, { onLost: (x) => lost.push(x) });
      checkDocx(file);
      const { to, back } = await open(TpwEditor, file);
      assert.deepEqual([lost, [...back.skipped]], [[], []]);
      assert.deepEqual(to.cards(), s.cards());
      for (const answer of [acceptAll, rejectAll]) assert.deepEqual(answered(to, answer), answered(s, answer), answer.name);
    });
  }

  test(`${name}: a file put into the document it came from has suggestions of its own`, async () => {
    const s = setup(TpwEditor, 'one two');
    insertText(s.sug(), s.at(0, 3), s.at(0, 3), ' new');
    const [id] = documentIR(s.index, { suggestions: 'keep' })[0].inlines[1].attrs.ins.split(':');
    const { ir } = await docxToIR(write(s));
    assert.notEqual(ir[0].inlines[1].attrs.ins.split(':')[0], id);
  });

  test(`${name}: what Word would answer in a table or a checklist takes the text with it`, () => {
    const s = setup(TpwEditor, 'one\ntwo');
    table(s);
    changeTable(s.sug(2), 'deleteRow', s.cell(0, 0), 1);
    const row = bodyOf(write(s)).split('<w:tr>')[2];
    assert.match(row, /^<w:trPr><w:del w:id="\d+" w:author="Bo"/);
    for (const text of ['b1', 'b2']) assert.match(row, new RegExp(`<w:p><w:pPr><w:rPr><w:del [^>]*/></w:rPr></w:pPr><w:del [^>]*><w:r><w:delText xml:space="preserve">${text}</w:delText>`));

    const list = setup(TpwEditor, 'one two');
    list.editor.setBlockKind(list.at(0), list.at(0), TASK, 1, 0);
    splitBlock(list.sug(), list.at(0, 3), list.at(0, 3));
    const boxes = [...bodyOf(write(list)).matchAll(/(<w:ins [^>]*>)?<w:r><w:rPr>(?:(?!<\/w:rPr>).)*<\/w:rPr><w:t xml:space="preserve">\u2610 /g)];
    assert.deepEqual(boxes.map((m) => Boolean(m[1])), [false, true], 'the new box goes when the new line does');
  });

  test(`${name}: what Word cannot track is told`, async () => {
    const told = (change) => {
      const s = setup(TpwEditor, 'The quick brown\nfox jumps over\nthe lazy dog');
      change(s);
      const lost = [];
      checkDocx(write(s, { onLost: (what) => lost.push(what) }));
      return lost;
    };
    assert.deepEqual(told((s) => {
      toggleMarkRange(s.sug(), s.at(0), s.at(0, 5), 1);
      toggleMarkRange(s.sug(2), s.at(0, 3), s.at(0, 8), 2);
    }), ['mergedFormats']);
    assert.deepEqual(told((s) => {
      setKind(s.sug(), s.at(0), s.at(0), H1);
      setAlignIn(s.sug(2), s.at(0), s.at(0), 'center');
    }), ['mergedFormats']);
    assert.deepEqual(told((s) => {
      table(s);
      changeTable(s.sug(), 'insertCol', s.cell(0, 0), 1);
      changeTable(s.sug(2), 'deleteCol', s.cell(0, 0), 1);
    }), ['mergedCells']);
    assert.deepEqual(told((s) => {
      pasteIR(s.sug(), s.at(1), s.at(1), picture());
      changeImage(s.sug(2), s.image(), { width: 50 });
    }), ['pictureChanges']);
    assert.deepEqual(told((s) => {
      toggleMarkRange(s.sug(), s.at(0), s.at(0, 5), 1);
      insertText(s.sug(2), s.at(1), s.at(1), 'x');
    }), []);
  });

  test(`${name}: the author of a suggestion has a name when the document is opened another day`, async () => {
    const teacher = `Teacher ${name}`;
    const s = setup(TpwEditor, 'one two');
    insertText(s.sug(), s.at(0, 3), s.at(0, 3), ' new');
    const { to, back } = await open(TpwEditor, write(s, { authorName: () => teacher }));
    const [id] = Object.keys(back.names).map(Number);
    assert.equal(back.names[id], teacher);

    // Another session knows the document and nothing of the file.
    const { fileAuthorName: later } = await import(`../src/dom/file-authors.js?${name}`);
    assert.equal(later(to.editor, id), teacher);
    const file = write(to, { authorName: (x) => fileAuthorName(to.editor, x) });
    assert.match(bodyOf(file), new RegExp(`<w:ins [^>]*w:author="${teacher}"`));

    // Put into a document, it adds to the names there and takes no header away.
    const host = setup(TpwEditor, 'host');
    host.editor.setPage('{"parts":[],"names":{"4000000000":"Old"}}', 1, 0);
    importIR(host.view, back.ir, { names: back.names });
    assert.deepEqual(JSON.parse(host.editor.page()), { parts: [], names: { 4000000000: 'Old', [id]: teacher } });
  });

  test(`${name}: a comment on some of the words with a new link stays on those`, async () => {
    const s = setup(TpwEditor, 'cat and dog');
    addAnchor(s.edit(), s.at(0, 1), s.at(0, 3), 'c1');
    setMarkAttrIn(s.sug(), s.at(0), s.at(0, 3), 'link', 'https://x.example/');
    const thread = { id: 'c1', author: { name: 'Ada' }, text: 'why', time: T, resolved: false, replies: [] };
    const { back } = await open(TpwEditor, write(s, { comments: () => thread }), { comments: true });
    assert.deepEqual(back.ir[0].inlines.filter((r) => r.attrs?.comment).map((r) => r.text), ['at']);
  });

  // TPW_SEED=n runs one script of each test here.
  test(`${name}: random suggestions by three people come back from a Word file with the same answers`, async () => {
    for (const seed of seeds(1, 150)) await runScript(TpwEditor, seed);
  });
}

async function runScript(TpwEditor, seed) {
  let state = seed * 7919;
  const pick = (n) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >>> 8) % n;
  };
  const s = setup(TpwEditor, Array.from({ length: 3 + pick(3) }, () => ['cat dog', 'owl', 'fox bee owl', 'bee'][pick(4)]).join('\n'));
  s.leaves().forEach((_, i) => s.editor.setBlockKind(s.at(i), s.at(i), [0, 0, H1, CODE, BULLET, TASK][pick(6)], 1, 0));
  if (pick(2)) table(s);
  if (pick(2)) pasteIR(s.edit(), s.at(0), s.at(0), picture());
  const text = () => {
    const all = s.leaves().filter((r) => !r.atom);
    return all[pick(all.length)];
  };
  const log = [];
  for (let n = 2 + pick(5); n > 0; n--) {
    const ctx = s.sug(1 + pick(3));
    const row = text();
    const [from, to] = [pick(row.len + 1), pick(row.len + 1)].sort((a, b) => a - b).map((x) => row.start + x);
    const op = pick(9);
    log.push(`${op}@${from}-${to} by ${ctx.author}`);
    if (op < 2) insertText(ctx, from, from, ['new', 'x y'][op]);
    else if (op === 2) deleteRange(ctx, from, to);
    else if (op === 3) deleteRange(ctx, ...[from, text().start + 1].sort((a, b) => a - b));
    else if (op === 4) splitBlock(ctx, from, from);
    else if (op === 5) deleteBackward(ctx, row.start);
    else if (op === 6) toggleMarkRange(ctx, from, to, 1);
    else if (op === 7) setMarkAttrIn(ctx, from, to, 'link', 'https://x.example/');
    else if (row.depth) changeTable(ctx, ['insertRow', 'deleteRow', 'insertCol', 'deleteCol'][pick(4)], row.start, 0);
  }
  const lost = [];
  const file = write(s, { onLost: (what) => lost.push(what) });
  checkDocx(file);
  if (lost.includes('mergedCells')) return;
  const { to, back } = await open(TpwEditor, file);
  assert.equal(back.skipped.size, 0);
  for (const answer of [acceptAll, rejectAll]) assert.deepEqual(answered(to, answer), answered(s, answer), `seed ${seed}, ${answer.name}: ${log.join(', ')}`);
}

// A file as Word writes it, `when` being the attributes of a change in it.
const fromWord = (when, app = 'Microsoft Office Word') => zipStore([
  { name: 'word/document.xml', data: `<w:document xmlns:w="w" xmlns:w16du="d"><w:body><w:p><w:ins w:id="1" w:author="Ada" ${when}><w:r><w:t>x</w:t></w:r></w:ins></w:p></w:body></w:document>` },
  { name: 'docProps/app.xml', data: `<Properties><Application>${app}</Application></Properties>` },
]);

test('the time of a tracked change is right on both sides, wherever the reader is', async () => {
  const zone = process.env.TZ;
  process.env.TZ = 'Asia/Kolkata';
  try {
    const { TpwEditor } = backends[0];
    const s = setup(TpwEditor, 'one');
    insertText(s.sug(), s.at(0), s.at(0), 'new');
    const file = write(s);
    assert.match(bodyOf(file), /<w:ins [^>]*w:date="2026-01-01T05:31:00Z" w16du:dateUtc="2026-01-01T00:01:00Z"/, 'Word shows the first as it is');
    const timeOf = async (bytes) => parseInt((await docxToIR(bytes)).ir[0].inlines[0].attrs.ins.split(':')[2], 36);
    assert.equal(await timeOf(file), T + 60000);
    assert.equal(await timeOf(fromWord('w:date="2026-01-01T05:30:00Z"')), T);
    assert.equal(await timeOf(fromWord('w:date="2026-01-01T05:30:00Z" w16du:dateUtc="2026-01-01T00:00:00Z"')), T);
    assert.equal(await timeOf(fromWord('w:date="2026-01-01T00:00:00Z"', 'Another program')), T);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test('Word opens the file in its own mode, where a comment can be resolved', () => {
  const settings = new TextDecoder().decode(unzipStore(irToDocx([])).get('word/settings.xml'));
  assert.match(settings, /<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http:\/\/schemas\.microsoft\.com\/office\/word" w:val="15"\/><\/w:compat><\/w:settings>$/);
});
