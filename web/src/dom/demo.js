// Demo wiring for dom.html: the editor in a page with controls of its own
// around it. ?backend=mock runs on the JS mock, which the e2e suite uses to
// cover both backends.
import { createEditor, loadCore, attachExport, codeHighlight } from '../index.js';
import { seed } from './demo-seed.js';
import { generate } from '../bigdoc.js';
import { setAuthorName } from '../colors.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'mock' ? 'mock' : 'wasm';

setAuthorName(1, 'Alice');
setAuthorName(2, 'Bob');

async function main() {
  const { TpwEditor } = backend === 'mock' ? await import('../mock-editor.js') : await loadCore();
  $('backend-badge').textContent = `backend: ${backend}`;
  $('backend-badge').classList.add(backend);

  let ed;
  const syncPage = () => {
    $('table-btn').disabled = ed.view.readOnly;
    const s = ed.view.stats;
    $('stats').textContent = `key ${s.lastInputMs.toFixed(2)} ms | render ${s.lastRenderMs.toFixed(2)} ms | ${ed.editor.blockCount().toLocaleString()} blocks`;
  };

  const mount = async (editor) => {
    ed?.destroy();
    editor.setAlone?.(true);
    ed = await createEditor({
      parent: $('mount'),
      editor,
      toolbar: { host: $('format-toolbar'), undo: $('undo-btn'), redo: $('redo-btn') },
      find: { container: document.body, scope: document, highlightApi: !params.has('findOverlay') },
      comments: { user: { id: 'alice', name: 'Alice' } },
      suggestions: { modeHost: $('mode-host') },
      wordCount: $('wordcount'),
      versions: params.has('versionPause') ? { times: { pause: Number(params.get('versionPause')), breath: 50, first: 50 } } : true,
      // The File menu below prepares the page for print.
      print: false,
      notify: (message) => files.notify(message),
    });
    const { view, ui } = ed;
    const { toolbar: formatBar, linkUi, find, comments, wordCount, suggestions } = ui;
    const offCode = view.use(codeHighlight());
    ed.on('change', syncPage);
    ed.on('selectionChange', syncPage);
    comments.bindButton($('comment-btn'));
    // The ids the tests address.
    for (const [part, id] of [[ui.scroller, 'scroller'], [ui.page, 'page'], [ui.root, 'editor'], [formatBar.styleSelect, 'block-select']]) part.id = id;
    for (const [cmd, id] of [['bold', 'mark-b'], ['italic', 'mark-i'], ['underline', 'mark-u'], ['code', 'mark-code']]) formatBar.buttons[cmd].id = id;
    window.tpw = { ed, offCode, formatBar, linkUi, view, editor, backend, ready: true, find, wordCount, comments, suggestions };
    syncPage();
  };
  await mount(seed(new TpwEditor()));
  const files = attachExport(() => ed.view, $('file-btn'), $('file-input'));
  window.tpwExport = files;

  const keepFocus = (id, fn) => {
    $(id).addEventListener('mousedown', (e) => e.preventDefault());
    $(id).addEventListener('click', () => {
      fn();
      ed.focus();
      syncPage();
    });
  };
  keepFocus('undo-btn', () => ed.view.undo());
  keepFocus('redo-btn', () => ed.view.redo());
  keepFocus('table-btn', () => ed.view.insertTable(3, 3));
  $('find-btn').addEventListener('mousedown', (e) => e.preventDefault());
  $('find-btn').addEventListener('click', () => ed.ui.find.open());
  $('big-btn').addEventListener('click', async () => {
    const t0 = performance.now();
    const editor = new TpwEditor();
    editor.load(generate(10), 0);
    const loadMs = performance.now() - t0;
    await mount(editor);
    window.tpw.bigLoadMs = { load: loadMs, total: performance.now() - t0 };
    ed.focus();
  });
}

main();
