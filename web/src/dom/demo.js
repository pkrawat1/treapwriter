// Demo wiring for dom.html. ?backend=mock skips the wasm build and runs on
// the JS mock, which the e2e suite uses to cover both backends.
import { DomView } from './dom-view.js';
import { TableToolbar } from './table-ui.js';
import { ModelIndex, fetchRows, PARAGRAPH } from './model.js';
import { buildSeed } from '../seed.js';
import { findFreshTable, emptyCellInsertPos } from '../plugins/table-ops.js';
import { SAMPLE_IMAGE_LINE } from '../plugins/image-widget.js';
import { markdownInputRules } from '../plugins/markdown-input-rules.js';
import { blockInputRules } from '../plugins/block-input-rules.js';
import { generate } from '../bigdoc.js';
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
  return editor;
}

async function main() {
  const { WgEditor, name } = await loadEditorClass();
  $('backend-badge').textContent = `backend: ${name}`;
  $('backend-badge').classList.add(name);

  let editor = seed(new WgEditor());
  let view;
  let tableBar;

  const syncToolbar = () => {
    const marks = view.activeMarks();
    $('mark-b').classList.toggle('active', !!(marks & MARK_BOLD));
    $('mark-i').classList.toggle('active', !!(marks & MARK_ITALIC));
    $('mark-u').classList.toggle('active', !!(marks & MARK_UNDERLINE));
    $('mark-code').classList.toggle('active', !!(marks & MARK_CODE));
    if (document.activeElement !== $('block-select')) $('block-select').value = String(view.activeBlockKind());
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
    if (!tableBar) tableBar = new TableToolbar(view, $('page'));
    tableBar.view = view;
    window.wg = { view, editor: ed, backend: name, ready: true };
    syncToolbar();
  };
  mount(editor);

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
  keepFocus('mark-b', () => view.toggleMark(MARK_BOLD));
  keepFocus('mark-i', () => view.toggleMark(MARK_ITALIC));
  keepFocus('mark-u', () => view.toggleMark(MARK_UNDERLINE));
  keepFocus('mark-code', () => view.toggleMark(MARK_CODE));
  keepFocus('table-btn', () => view.insertTable(3, 3));
  $('block-select').addEventListener('change', () => {
    view.setBlockKind(Number($('block-select').value));
    view.focus();
  });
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
