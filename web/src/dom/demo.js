// Demo wiring for dom.html. ?backend=mock skips the wasm build and runs on
// the JS mock, which the e2e suite uses to cover both backends.
import { DomView } from './dom-view.js';
import { TableToolbar } from './table-ui.js';
import { FormatToolbar } from './toolbar.js';
import { LinkUi } from './link-ui.js';
import { FindBar } from './find.js';
import { WordCount } from './wordcount.js';
import { Comments } from './comments.js';
import { autoformatRules } from './formatting.js';
import { seedFormatting } from './format-seed.js';
import { ModelIndex, fetchRows, PARAGRAPH } from './model.js';
import { buildSeed } from '../seed.js';
import { findFreshTable, emptyCellInsertPos } from '../plugins/table-ops.js';
import { SAMPLE_IMAGE_LINE } from '../plugins/image-widget.js';
import { markdownInputRules } from '../plugins/markdown-input-rules.js';
import { blockInputRules } from '../plugins/block-input-rules.js';
import { generate } from '../bigdoc.js';
import { attachExport } from '../export/index.js';
import { MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE } from '../canvas/layout.js';

const $ = (id) => document.getElementById(id);
const AUTHOR = 1;

async function loadEditorClass() {
  if (new URLSearchParams(location.search).get('backend') === 'mock') {
    const mock = await import('../mock-editor.js');
    return { WgEditor: mock.WgEditor, name: 'mock' };
  }
  const { loadBackend } = await import('../backend.js');
  return loadBackend();
}

const SEED_LINES = [
  [1, 'Wordgard DOM view'],
  [0, 'This page edits real DOM text over the Rust core. Some words are bold, some italic, some underlined and some are code.'],
  [2, 'Lists'],
  [9, 'Bullets group into one list'],
  [9, 'Enter continues the list, Enter on an empty item leaves it'],
  [10, 'Numbered items count themselves'],
  [10, 'Backspace at the start of an item lifts it out'],
  [7, 'A quote line. Spellcheck, IME and find-in-page are the browser\'s own.'],
  [0, ''],
];

// Seeds headings, marks and lists, then seed.js adds the table, math,
// image and code samples the canvas demo shows.
export function seed(editor) {
  editor.load(SEED_LINES.map(([, t]) => t).join('\n'), 0);
  const index = new ModelIndex(editor);
  const leaves = fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf);
  SEED_LINES.forEach(([kind], i) => {
    if (kind !== PARAGRAPH) editor.setBlockKind(leaves[i].start, leaves[i].start, kind, 0, 0);
  });
  const p = leaves[1];
  for (const [word, bit] of [['bold', MARK_BOLD], ['italic', MARK_ITALIC], ['underlined', MARK_UNDERLINE], ['code', MARK_CODE]]) {
    const at = p.text.indexOf(word);
    editor.toggleMark(p.start + at, p.start + at + word.length, bit, true, 0, 0);
  }
  buildSeed(editor, { findFreshTable, emptyCellInsertPos, imageLine: SAMPLE_IMAGE_LINE });
  const end = editor.len();
  editor.applyEdit(end, end, '\nType anywhere. Tab and Shift+Tab move between table cells.', 0, 0, 0);
  const last = index.lastLeaf();
  if (last.kind !== PARAGRAPH) editor.setBlockKind(last.start, last.start, PARAGRAPH, 0, 0);
  // Opt-in, so tests that count the seed's headings and lists stay put.
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('sample') === 'formatting') seedFormatting(editor);
  return editor;
}

async function main() {
  const { WgEditor, name } = await loadEditorClass();
  $('backend-badge').textContent = `backend: ${name}`;
  $('backend-badge').classList.add(name);

  let editor = seed(new WgEditor());
  let view;
  let tableBar;
  const linkUi = new LinkUi($('page'));
  const formatBar = new FormatToolbar($('format-toolbar'), { linkUi });
  const find = new FindBar({ highlightApi: !new URLSearchParams(location.search).has('findOverlay') });
  const wordCount = new WordCount($('wordcount'));
  const comments = new Comments({ user: { id: 'you', name: 'You' } });
  comments.bindButton($('comment-btn'));
  // The ids the demo's earlier toolbar had, which tests still address.
  for (const [cmd, id] of [['bold', 'mark-b'], ['italic', 'mark-i'], ['underline', 'mark-u'], ['code', 'mark-code']]) {
    formatBar.buttons[cmd].id = id;
  }
  formatBar.styleSelect.id = 'block-select';

  const syncToolbar = () => {
    formatBar.update();
    linkUi.update();
    const s = view.stats;
    $('stats').textContent = `key ${s.lastInputMs.toFixed(2)} ms | render ${s.lastRenderMs.toFixed(2)} ms | ${editor.blockCount().toLocaleString()} blocks`;
    tableBar?.update();
  };

  const mount = (ed) => {
    view?.destroy();
    $('editor').textContent = '';
    view = new DomView($('editor'), ed, {
      authorId: () => AUTHOR,
      scroller: $('scroller'),
      onChange: syncToolbar,
      onSelectionChange: syncToolbar,
      onRender: () => tableBar?.update(),
    });
    view.use(markdownInputRules);
    view.use(blockInputRules);
    view.use(autoformatRules);
    linkUi.attach(view);
    formatBar.attach(view);
    find.attach(view);
    wordCount.attach(view);
    comments.attach(view);
    if (!tableBar) tableBar = new TableToolbar(view, $('page'));
    tableBar.view = view;
    window.wg = { view, editor: ed, backend: name, ready: true, find, wordCount, comments };
    syncToolbar();
  };
  mount(editor);
  attachExport(() => view, $('file-btn'), $('file-input'));

  const keepFocus = (id, fn) => {
    $(id).addEventListener('mousedown', (e) => e.preventDefault());
    $(id).addEventListener('click', () => {
      fn();
      view.focus();
      syncToolbar();
    });
  };
  keepFocus('undo-btn', () => view.undo());
  keepFocus('redo-btn', () => view.redo());
  keepFocus('table-btn', () => view.insertTable(3, 3));
  $('find-btn').addEventListener('mousedown', (e) => e.preventDefault());
  $('find-btn').addEventListener('click', () => find.open());
  $('big-btn').addEventListener('click', () => {
    const t0 = performance.now();
    editor = new WgEditor();
    editor.load(generate(10), 0);
    const loadMs = performance.now() - t0;
    mount(editor);
    window.wg.bigLoadMs = { load: loadMs, total: performance.now() - t0 };
    view.focus();
  });
}

main();
