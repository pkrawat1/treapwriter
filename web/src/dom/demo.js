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
import { seed } from './demo-seed.js';
import { markdownInputRules } from '../plugins/markdown-input-rules.js';
import { blockInputRules } from '../plugins/block-input-rules.js';
import { generate } from '../bigdoc.js';
import { addParagraphItems, paragraphKeymap } from './paragraph-format.js';
import { typographyRules } from '../plugins/typography-rules.js';
import { attachExport } from '../export/index.js';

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

async function main() {
  const { WgEditor, name } = await loadEditorClass();
  $('backend-badge').textContent = `backend: ${name}`;
  $('backend-badge').classList.add(name);

  let editor = seed(new WgEditor());
  let view;
  let tableBar;
  const linkUi = new LinkUi($('page'));
  const formatBar = new FormatToolbar($('format-toolbar'), { linkUi, undo: $('undo-btn'), redo: $('redo-btn') });
  const find = new FindBar({ highlightApi: !new URLSearchParams(location.search).has('findOverlay') });
  const wordCount = new WordCount($('wordcount'));
  const comments = new Comments({ user: { id: 'you', name: 'You' } });
  comments.bindButton($('comment-btn'));
  // The ids the demo's earlier toolbar had, which tests still address.
  for (const [cmd, id] of [['bold', 'mark-b'], ['italic', 'mark-i'], ['underline', 'mark-u'], ['code', 'mark-code']]) {
    formatBar.buttons[cmd].id = id;
  }
  formatBar.styleSelect.id = 'block-select';
  const typography = typographyRules();
  addParagraphItems(formatBar, typography);

  const syncToolbar = () => {
    formatBar.update();
    $('table-btn').disabled = view.readOnly;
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
    view.use(paragraphKeymap);
    view.use(typography);
    linkUi.attach(view);
    formatBar.attach(view);
    find.attach(view);
    wordCount.attach(view);
    comments.attach(view);
    if (tableBar) tableBar.attach(view);
    else tableBar = new TableToolbar(view, $('page'));
    window.wg = { formatBar, view, editor: ed, backend: name, ready: true, find, wordCount, comments };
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
