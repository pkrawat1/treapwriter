// Page wiring for canvas.html — the single-editor demo (spec §7).
import { loadBackend } from './backend.js';
import { EditorView, blockContentStart } from './view.js';
import { generate } from './bigdoc.js';
import { renderChangeLog, renderDeletions } from './changelog.js';
import { getAuthor, allAuthors, setAuthorName, setAuthorColor, toHex, randomColor } from './colors.js';
import { markdownInputRules } from './plugins/markdown-input-rules.js';
import { blockInputRules } from './plugins/block-input-rules.js';
import { searchHighlight, findMatches } from './plugins/search-highlight.js';
import { tableWidget } from './plugins/table-widget.js';
import { mathWidget } from './plugins/math-widget.js';
import { imageWidget, SAMPLE_IMAGE_LINE } from './plugins/image-widget.js';
import { codeHighlight } from './plugins/code-highlight.js';
import { findFreshTable, emptyCellInsertPos } from './plugins/table-ops.js';
import { renderToolbarItems } from './toolbar-items.js';
import { buildSeed } from './seed.js';

const MONKEY_ID = 3;
const MONKEY_BITS = [' ', 'oo', 'ah', 'eek', '!', '.', 'banana', '🍌', 'a', 'the', ' ', ' ', '\n'];

// Marks(u8) bitflags — frozen contract, spec §10.5.
const MARK_BOLD = 1;
const MARK_ITALIC = 2;
const MARK_UNDERLINE = 4;
const MARK_CODE = 8;

const SEED_TEXT = `treapwriter demo
==================

This paragraph was loaded as the seed document, attributed to author 0 ("Document"),
which by design renders with no highlight. Everything you type below is attributed to
whichever user is selected in the toolbar above, and colored accordingly.

Try editing this text, switching users, undoing/redoing, and watching the change log
and deletions panel on the right update live. The "Load 10 MB doc" button stress-tests
the virtualized view against a large synthetic document; "Typing monkey" streams random
inserts in from a bot author so you can see concurrent edits land.
`;

const els = {
  backendBadge: document.getElementById('backend-badge'),
  userSelect: document.getElementById('user-select'),
  addUserBtn: document.getElementById('add-user-btn'),
  colorInput: document.getElementById('user-color'),
  randomColorBtn: document.getElementById('random-color-btn'),
  undoBtn: document.getElementById('undo-btn'),
  redoBtn: document.getElementById('redo-btn'),
  pluginToolbar: document.getElementById('plugin-toolbar'),
  loadBigBtn: document.getElementById('load-big-btn'),
  monkeyBtn: document.getElementById('monkey-btn'),
  editor: document.getElementById('editor'),
  legendBody: document.getElementById('legend-body'),
  changelogBody: document.getElementById('changelog-body'),
  deletionsBody: document.getElementById('deletions-body'),
  hudBackend: document.getElementById('hud-backend'),
  hudLen: document.getElementById('hud-len'),
  hudLines: document.getElementById('hud-lines'),
  hudApply: document.getElementById('hud-apply'),
  hudRender: document.getElementById('hud-render'),
  blockSelect: document.getElementById('block-select'),
  markB: document.getElementById('mark-b-btn'),
  markI: document.getElementById('mark-i-btn'),
  markU: document.getElementById('mark-u-btn'),
  markCode: document.getElementById('mark-code-btn'),
  searchBox: document.getElementById('search-box'),
  searchCount: document.getElementById('search-count'),
};

async function main() {
  const { TpwEditor, name: backendName } = await loadBackend();
  els.backendBadge.textContent = `backend: ${backendName}`;
  els.backendBadge.classList.add(backendName);
  els.hudBackend.textContent = backendName;

  // Force these into the color registry up front (rather than relying on the
  // first render to lazily create them) so the user-select and legend have
  // stable entries before anything is typed. Author 0 needs this explicitly:
  // authorColor(0) short-circuits to null (no highlight) without ever touching
  // the registry, so it would otherwise never appear in allAuthors().
  getAuthor(0);
  getAuthor(1);
  getAuthor(2);
  getAuthor(3);

  const editor = new TpwEditor();
  editor.load(SEED_TEXT, 0);

  let currentUserId = 1;

  const view = new EditorView(els.editor, editor, {
    authorId: () => currentUserId,
    onChange,
    onCaret: () => {
      syncMarkButtons();
      syncBlockSelect();
    },
  });

  const searchPlugin = searchHighlight();
  view.use(markdownInputRules);
  view.use(blockInputRules);
  view.use(searchPlugin);

  // Widget plugins (Tasks 7-11): table/math/image claim islands over the
  // canvas; codeHighlight only decorates (Task 4's seam) so it additionally
  // needs register(view) for its colors, not just view.use(...).
  const tableP = tableWidget();
  const mathP = mathWidget();
  const imageP = imageWidget();
  for (const p of [tableP, mathP, imageP]) view.use(p);
  const ch = codeHighlight();
  ch.register(view);
  view.use(ch);

  renderToolbarItems(els.pluginToolbar, view, [tableP, mathP, imageP]);

  function syncMarkButtons() {
    const active = view.activeMarks();
    els.markB.classList.toggle('active', !!(active & MARK_BOLD));
    els.markI.classList.toggle('active', !!(active & MARK_ITALIC));
    els.markU.classList.toggle('active', !!(active & MARK_UNDERLINE));
    els.markCode.classList.toggle('active', !!(active & MARK_CODE));
  }

  function syncBlockSelect() {
    els.blockSelect.value = String(view.activeBlockKind());
  }

  function updateSearchCount() {
    const q = searchPlugin.getQuery();
    if (!q) {
      els.searchCount.textContent = '';
      return;
    }
    let count = 0;
    for (const line of view.getVisibleLines()) count += findMatches(line.text, q).length;
    els.searchCount.textContent = `${count} in view`;
  }

  els.blockSelect.addEventListener('change', () => {
    view.setBlockKind(Number(els.blockSelect.value));
    view.focus();
  });
  els.markB.addEventListener('click', () => {
    view.toggleMark(MARK_BOLD);
    syncMarkButtons();
    view.focus();
  });
  els.markI.addEventListener('click', () => {
    view.toggleMark(MARK_ITALIC);
    syncMarkButtons();
    view.focus();
  });
  els.markU.addEventListener('click', () => {
    view.toggleMark(MARK_UNDERLINE);
    syncMarkButtons();
    view.focus();
  });
  els.markCode.addEventListener('click', () => {
    view.toggleMark(MARK_CODE);
    syncMarkButtons();
    view.focus();
  });
  els.searchBox.addEventListener('input', () => {
    searchPlugin.setQuery(els.searchBox.value);
    view.refresh();
    updateSearchCount();
  });

  // Scripted intro: type a sentence as Alice then Bob directly through
  // applyEdit (not the view's caret-tracked commit path) so colors are visible
  // immediately, then leave the shared caret at the end of it for the visitor.
  function appendAs(text, authorId) {
    const at = editor.len();
    editor.applyEdit(at, at, text, authorId, Date.now());
    return at + text.length;
  }
  appendAs('\nAlice says: the colors work great! ', 1);
  const introEnd = appendAs('Bob agrees, and adds a sentence of his own.\n', 2);
  // Plugin sample content (Task 12): one of each widget, author 0 so it
  // renders unhighlighted like the rest of the seed above. Pulled into its
  // own module (seed.js) so it's independently node-testable -- see that
  // file's own header for why.
  buildSeed(editor, { findFreshTable, emptyCellInsertPos, imageLine: SAMPLE_IMAGE_LINE });
  view.refresh();
  view.setCaret(introEnd);
  view.focus();

  // `onChange` fires synchronously from inside `new EditorView(...)`'s own
  // initial refresh(), before that assignment has finished — so it takes the
  // view as a parameter (`viewRef`) rather than closing over the outer `view`
  // binding, which would still be in its TDZ on that first call.
  function onChange(stats, viewRef) {
    els.hudLen.textContent = stats.len.toLocaleString();
    els.hudLines.textContent = stats.blockCount.toLocaleString();
    els.hudApply.textContent = stats.lastApplyMicros.toFixed(1);
    els.hudRender.textContent = stats.lastRenderMs.toFixed(2);
    renderChangeLog(els.changelogBody, editor, 50);
    const [firstLine, lastLine] = viewRef.getVisibleRange();
    const from = blockContentStart(editor, firstLine);
    const to = lastLine >= editor.blockCount() ? editor.len() : blockContentStart(editor, lastLine);
    renderDeletions(els.deletionsBody, editor, from, to, 50);
    renderLegend(viewRef);
  }

  function renderLegend(viewRef) {
    // Per-author counts are viewport-scoped, not document-wide: the frozen API
    // has no cheap way to total authorship across a 10 MB document, only over a
    // line window, so we're honest about what's being counted.
    const counts = new Map();
    for (const line of viewRef.getVisibleLines()) {
      for (const [len, author] of line.spans) counts.set(author, (counts.get(author) || 0) + len);
    }
    els.legendBody.innerHTML = '';
    for (const a of allAuthors()) {
      const row = document.createElement('div');
      row.className = 'legend-row';
      const swatch = document.createElement('span');
      swatch.className = 'legend-swatch';
      swatch.style.background = a.id === 0 ? 'transparent' : a.color;
      row.appendChild(swatch);
      const name = document.createElement('span');
      name.className = 'legend-name';
      name.textContent = a.name;
      row.appendChild(name);
      const count = document.createElement('span');
      count.className = 'legend-count';
      count.textContent = counts.has(a.id) ? `${counts.get(a.id)} vis.` : '';
      row.appendChild(count);
      els.legendBody.appendChild(row);
    }
  }

  function populateUserSelect() {
    els.userSelect.innerHTML = '';
    for (const a of allAuthors()) {
      if (a.id === MONKEY_ID) continue; // the monkey isn't a selectable "current user"
      const opt = document.createElement('option');
      opt.value = String(a.id);
      opt.textContent = a.name;
      els.userSelect.appendChild(opt);
    }
    els.userSelect.value = String(currentUserId);
    syncColorPicker();
  }

  function syncColorPicker() {
    els.colorInput.value = toHex(getAuthor(currentUserId).color);
  }

  els.userSelect.addEventListener('change', () => {
    currentUserId = Number(els.userSelect.value);
    syncColorPicker();
    view.focus();
  });

  els.addUserBtn.addEventListener('click', () => {
    const name = prompt('New user name:');
    if (!name) return;
    const nextId = Math.max(0, ...allAuthors().map((a) => a.id)) + 1;
    setAuthorName(nextId, name);
    currentUserId = nextId;
    populateUserSelect();
    view.focus();
  });

  els.colorInput.addEventListener('input', () => {
    setAuthorColor(currentUserId, els.colorInput.value);
    view.refresh();
    view.focus();
  });

  els.randomColorBtn.addEventListener('click', () => {
    setAuthorColor(currentUserId, randomColor());
    els.colorInput.value = toHex(getAuthor(currentUserId).color);
    view.refresh();
    view.focus();
  });

  els.undoBtn.addEventListener('click', () => {
    view.undo();
    view.focus();
  });
  els.redoBtn.addEventListener('click', () => {
    view.redo();
    view.focus();
  });

  els.loadBigBtn.addEventListener('click', () => {
    els.loadBigBtn.disabled = true;
    const prevLabel = els.loadBigBtn.textContent;
    els.loadBigBtn.textContent = 'Generating…';
    // yield one frame so the label above actually paints before the
    // synchronous generate+load work blocks the main thread
    setTimeout(() => {
      const t0 = performance.now();
      const text = generate(10);
      editor.load(text, 0);
      view.refresh();
      view.setCaret(0);
      console.log(`[treapwriter] loaded 10 MB doc in ${(performance.now() - t0).toFixed(0)}ms`);
      els.loadBigBtn.disabled = false;
      els.loadBigBtn.textContent = prevLabel;
      view.focus();
    }, 20);
  });

  let monkeyTimer = null;
  els.monkeyBtn.addEventListener('click', () => {
    if (monkeyTimer) {
      clearInterval(monkeyTimer);
      monkeyTimer = null;
      els.monkeyBtn.classList.remove('active');
      return;
    }
    els.monkeyBtn.classList.add('active');
    monkeyTimer = setInterval(() => {
      const len = editor.len();
      const at = Math.floor(Math.random() * (len + 1));
      const text = MONKEY_BITS[Math.floor(Math.random() * MONKEY_BITS.length)];
      editor.applyEdit(at, at, text, MONKEY_ID, Date.now());
      // The monkey mutates the doc outside the view's own commit path, so the
      // local caret needs the same treatment as a remote edit: shift anything
      // at/after the insertion point, same idea as applyRemote() for collab.
      const sel = view.getSelection();
      const shift = (p) => (p >= at ? p + text.length : p);
      view.applyRemote([shift(sel.anchor), shift(sel.head)]);
    }, 1000 / 30);
  });

  populateUserSelect();
}

main().catch((err) => {
  console.error('[treapwriter] failed to start:', err);
  document.body.innerHTML = `<pre style="color:#e5534b;padding:20px">Failed to start: ${String(err?.stack ?? err)}</pre>`;
});
