// The entry point for a page that embeds the editor. createEditor builds the
// view and the parts a word processor is expected to have around it inside
// an element of the host's, and its destroy() takes all of it away again.
// Everything it uses is exported below for a host that wants another
// arrangement. The types are in ../index.d.ts.
import { DomView } from './dom/dom-view.js';
import { AtomRegistry } from './dom/atoms.js';
import { ModelIndex } from './dom/model.js';
import { FormatToolbar } from './dom/toolbar.js';
import { TableToolbar } from './dom/table-ui.js';
import { Toast } from './dom/toast.js';
import { LinkUi } from './dom/link-ui.js';
import { imageUi } from './dom/image-ui.js';
import { dragMove } from './dom/drag-move.js';
import { FindBar } from './dom/find.js';
import { WordCount } from './dom/wordcount.js';
import { Comments } from './dom/comments.js';
import { attachSuggestions } from './dom/suggest-ui.js';
import { autoformatRules } from './dom/formatting.js';
import { SymbolPicker } from './dom/symbols.js';
import { addBreakItems, breakRules } from './dom/breaks.js';
import { noteUi } from './dom/note-ui.js';
import { addCaseItem } from './dom/change-case.js';
import { addCopyFormatItem, copyFormatButton } from './dom/copy-format.js';
import { OutlinePanel } from './dom/outline.js';
import { addParagraphItems, paragraphKeymap } from './dom/paragraph-format.js';
import { Versions } from './dom/versions-ui.js';
import { addHook } from './dom/view-hooks.js';
import { setPhrases, t } from './dom/phrases.js';
import { markdownInputRules } from './plugins/markdown-input-rules.js';
import { blockInputRules } from './plugins/block-input-rules.js';
import { typographyRules } from './plugins/typography-rules.js';
import { parseClipboardHtml } from './clipboard-parse.js';
import { irToClipboardHtml } from './clipboard-html.js';
import { pasteIR, rangeToClipIR } from './clipboard-paste.js';
import { PrintPrep } from './export/print.js';
import { authorId } from './author-id.js';

export { DomView, setPhrases };
export { insertPageBreak, insertLine, insertContents } from './dom/breaks.js';
export { getPageSetup, setPageSetup, openPageSetup } from './dom/page-setup-ui.js';
export { insertFootnote, followNote } from './dom/note-marks.js';
export { typeText } from './dom/symbols.js';
export { changeCase } from './dom/change-case.js';
export { copyFormat, applyFormat } from './dom/copy-format.js';
export { insertText } from './dom/commands.js';
export { codeHighlight } from './dom/code-highlight.js';
export { CommentStore } from './dom/comments-core.js';
export { MemoryVersions } from './versions.js';
export { documentIR, importIR } from './export/doc-io.js';
export { attachExport } from './export/index.js';
export { parseClipboardHtml as htmlToIR } from './clipboard-parse.js';
export { irToHtml } from './clipboard-html.js';

const HOOKS = {
  change: 'onChange', transaction: 'onTransaction', selectionChange: 'onSelectionChange', focus: 'onFocus', blur: 'onBlur',
};

let core = null;

// The compiled editor: { TpwEditor, TpwServer }. Fetched once per page. A
// failed fetch is tried again by the next call.
export function loadCore() {
  core ??= import('../pkg/treapwriter_wasm.js')
    .then(async (mod) => {
      await mod.default();
      return mod;
    })
    .catch((err) => {
      core = null;
      throw new Error('treapwriter: the WebAssembly core did not load', { cause: err });
    });
  return core;
}

async function editorClass(backend) {
  // No quiet fallback: the mock is for tests and does not sync with the core.
  return backend === 'mock' ? (await import('./mock-editor.js')).TpwEditor : (await loadCore()).TpwEditor;
}

// A tag at the start, or one that ends or stands alone anywhere. Text that
// only mentions "<b>" or "a < b" is text.
const LOOKS_LIKE_HTML = /^\s*<(?:!doctype|!--|[a-z][a-z0-9]*[\s/>])|<\/[a-z][a-z0-9]*\s*>|<(?:br|hr|img)\b[^>]*>/i;

// Any form of `doc` as a snapshot. HTML and text go through an editor of
// their own, so whatever the load took to build leaves nothing to undo or to
// send in the one that shows it.
function toSnapshot(TpwEditor, doc, { atoms, author }) {
  if (typeof doc === 'string') doc = LOOKS_LIKE_HTML.test(doc) ? { html: doc } : { text: doc };
  if (doc === null || typeof doc !== 'object') throw new TypeError('treapwriter: `doc` must be a snapshot, an HTML string or plain text');
  if (typeof doc.html !== 'string' && typeof doc.text !== 'string') return doc;
  const scratch = new TpwEditor();
  try {
    scratch.load(typeof doc.html === 'string' ? '' : doc.text.replace(/\r\n?/g, '\n'), author);
    if (typeof doc.html !== 'string') return scratch.toJSON();
    const index = new ModelIndex(scratch, atoms);
    const at = index.firstLeaf().start;
    const now = Date.now();
    pasteIR({ editor: scratch, index, author, time: now, now: () => now }, at, at, parseClipboardHtml(doc.html));
    return scratch.toJSON();
  } finally {
    scratch.free?.();
  }
}

export async function createEditor({
  parent, doc, editor, backend, author = 1, readOnly = false, mode, label, plugins = [], atoms, phrases, keymap,
  toolbar = true, find = true, comments = false, suggestions = false, wordCount = false, outline = true, versions = null, inputRules = true, print = true, notify = null,
  onChange, onTransaction, onSelectionChange, onFocus, onBlur,
} = {}) {
  if (!parent?.ownerDocument) throw new TypeError('treapwriter: createEditor needs a `parent` element');
  if (phrases) setPhrases(phrases);
  const TpwEditor = editor ? editor.constructor : await editorClass(backend);
  const who = typeof author === 'function' ? author : () => author;
  const convert = { atoms: new AtomRegistry(atoms), author: authorId(who()) };
  // An editor of the host's may be waiting for its text from a server. One made
  // here has nobody else to give it the line that everything goes into.
  const alone = !editor;
  if (alone) doc ??= '';
  editor ??= new TpwEditor();
  if (doc !== undefined) editor.fromJSON(toSnapshot(TpwEditor, doc, convert));
  // Else it would keep every change of the day for a server to ask for. Each
  // load takes this back.
  if (alone) editor.setAlone?.(true);

  const page = parent.ownerDocument;
  const el = (tag, className, into) => {
    const node = page.createElement(tag);
    if (className) node.className = className;
    into?.append(node);
    return node;
  };
  const box = el('div', 'tpw-editor');
  const cleanups = [() => box.remove()];
  const destroy = () => {
    // Last built, first gone.
    for (const undo of cleanups.splice(0).reverse()) undo();
  };
  // Keeps an add-on until destroy().
  const keep = (part) => {
    cleanups.push(() => part.destroy());
    return part;
  };

  // An object holds the host's own keys. The view takes the other forms, which
  // leave built-in ones out.
  const ownKeys = keymap && typeof keymap === 'object' && !Array.isArray(keymap) ? keymap : null;
  let bar = null;
  if (toolbar === true || toolbar?.nodeType === 1) bar = buildToolbar(toolbar === true ? box : toolbar, el, cleanups);
  else if (toolbar) bar = toolbar;
  // What an earlier version is shown in, over the text.
  const stage = versions ? el('div', 'tpw-stage', box) : box;
  const scroller = el('div', 'tpw-scroller', stage);
  const sheet = el('div', 'tpw-page', scroller);
  const root = el('div', '', sheet);
  root.setAttribute('aria-label', label ?? t('editor.label'));
  // Spaces at a line's end are lost without this, and typing with them, so it
  // does not wait for the stylesheet.
  root.style.whiteSpace = 'pre-wrap';
  parent.append(box);

  const ui = { box, scroller, page: sheet, root, toolbar: null, linkUi: null, table: null, find: null, comments: null, suggestions: null, wordCount: null, outline: null, versions: null };
  try {
    const view = new DomView(root, editor, {
      authorId: who, readOnly, mode, keymap: ownKeys ? undefined : keymap, atoms, scroller, onChange, onTransaction, onSelectionChange, onFocus, onBlur,
    });
    cleanups.push(() => view.destroy());
    const typography = inputRules ? typographyRules() : null;
    if (inputRules) for (const rules of [markdownInputRules, blockInputRules, autoformatRules, breakRules, typography]) view.use(rules);
    if (keymap !== false && !(Array.isArray(keymap) && keymap.includes(paragraphKeymap.name))) view.use(paragraphKeymap);
    // One for all parts, so that no message covers another's.
    const toast = notify ? null : keep(new Toast(sheet, (message) => view.announce(message)));
    const say = notify ?? ((message) => toast.show(message));
    ui.linkUi = keep(new LinkUi(sheet, { notify: say }));
    ui.linkUi.attach(view);
    ui.symbols = keep(new SymbolPicker(sheet));
    ui.symbols.attach(view);
    ui.table = keep(new TableToolbar(view, sheet, { notify: say }));
    if (outline) {
      ui.outline = keep(new OutlinePanel(scroller));
      ui.outline.attach(view);
    }
    if (versions) {
      const parts = (v) => {
        for (const part of [ui.outline, ui.find, ui.wordCount]) part?.attach(v);
      };
      ui.versions = keep(new Versions({ stage, atoms, parts, authors: suggestions?.authors, ...(versions === true ? {} : versions) }));
    }
    if (bar) {
      ui.toolbar = keep(new FormatToolbar(bar.host, { linkUi: ui.linkUi, undo: bar.undo, redo: bar.redo }));
      addParagraphItems(ui.toolbar, typography);
      addBreakItems(ui.toolbar, ui);
      addCopyFormatItem(ui.toolbar);
      addCaseItem(ui.toolbar);
      view.use(copyFormatButton);
      ui.toolbar.attach(view);
    }
    view.use(imageUi({ host: sheet, toolbar: ui.toolbar, notify: say }));
    view.use(dragMove());
    view.use(noteUi({ host: sheet, notify: say }));
    if (find) {
      ui.find = keep(new FindBar({ container: box, scope: box, ...(find === true ? {} : find) }));
      ui.find.attach(view);
    }
    if (comments) {
      ui.comments = keep(new Comments(comments === true ? {} : comments));
      ui.comments.attach(view);
    }
    if (suggestions) {
      ui.suggestions = attachSuggestions(view, { modeHost: bar?.modeHost ?? null, ...(suggestions === true ? {} : suggestions) });
    }
    if (wordCount) {
      ui.wordCount = keep(new WordCount(wordCount === true ? el('span', '', el('div', 'tpw-statusbar', box)) : wordCount));
      ui.wordCount.attach(view);
    }
    // After the comments, to have them still when the view goes.
    ui.versions?.attach(view);
    if (bar?.wire) bar.wire(view, ui);
    if (print) keep(new PrintPrep(() => ui.versions?.shown ?? view, {
      notify: notify ?? ((message) => toast.show(message, 20000)),
      parts: () => (bar?.host ? [box, bar.host] : [box]),
    }));

    const refresh = () => {
      ui.toolbar?.update();
      ui.linkUi.update();
      ui.table.update();
    };
    addHook(view, 'onChange', refresh);
    addHook(view, 'onSelectionChange', refresh);
    addHook(view, 'onRender', () => ui.table.update());
    if (ownKeys) view.use({ name: 'host-keymap', keymap: ownKeys }, { priority: 'high' });
    for (const plugin of plugins) view.use(plugin);
    refresh();
    return handle(view, ui, convert, destroy, alone);
  } catch (err) {
    destroy();
    throw err;
  }
}

// The toolbar row createEditor builds when the host brings none of its own:
// undo and redo, the formatting controls and what can be inserted.
function buildToolbar(into, el, cleanups) {
  const row = el('div', 'tpw-toolbar tpw-fmt-row', into);
  cleanups.push(() => row.remove());
  const button = (label) => {
    const b = el('button', '', row);
    b.type = 'button';
    b.textContent = label;
    return b;
  };
  const undo = button(t('toolbar.undo'));
  const redo = button(t('toolbar.redo'));
  el('div', 'sep', row);
  return {
    host: el('div', '', row),
    modeHost: el('span', '', row),
    undo,
    redo,
    wire(view, { toolbar, comments }) {
      for (const [b, run] of [[undo, () => view.undo()], [redo, () => view.redo()]]) {
        b.addEventListener('mousedown', (e) => e.preventDefault());
        b.addEventListener('click', () => {
          run();
          view.focus();
        });
      }
      toolbar.addItem({ id: 'table', group: 'insert', label: t('toolbar.table'), icon: TABLE_ICON, run: () => view.insertTable(3, 3) });
      if (comments) {
        toolbar.addItem({
          id: 'comment', group: 'insert', label: t('comments.comment'), icon: COMMENT_ICON,
          run: () => comments.beginComment(),
          isEnabled: ({ sel }) => sel.anchor !== sel.head,
        });
      }
    },
  };
}

const svg = (d) => `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="${d}"/></svg>`;
const TABLE_ICON = svg('M2 3h12v10H2zM2 6.5h12M2 9.8h12M6 3v10M10 3v10');
const COMMENT_ICON = svg('M2 3h12v8H7l-3 2.5V11H2z');

function handle(view, ui, convert, destroy, alone) {
  const { editor } = view;
  const offs = {};
  const off = (type, fn) => {
    offs[type]?.get(fn)?.();
    offs[type]?.delete(fn);
  };
  const on = (type, fn) => {
    if (!Object.hasOwn(HOOKS, type)) throw new TypeError(`treapwriter: no event "${type}", only ${Object.keys(HOOKS).join(', ')}`);
    off(type, fn);
    (offs[type] ??= new Map()).set(fn, addHook(view, HOOKS[type], fn));
    return () => off(type, fn);
  };
  // A document opened over this one: never undoable, the caret at its start.
  const load = (doc) => {
    // It would replace this copy and tell no one, so peers would be left
    // editing another document.
    if (editor.collabJoined()) throw new Error('treapwriter: this editor is in a collaboration session, so its document is not replaced but edited; see importIR and restoreJSON');
    const snapshot = toSnapshot(editor.constructor, doc, convert);
    ui.versions?.leave({ focus: false });
    ui.versions?.beforeLoad();
    view.applyUntracked((e) => e.fromJSON(snapshot), 'load');
    if (alone) editor.setAlone?.(true);
    ui.scroller.scrollTop = 0;
  };
  return {
    view,
    editor,
    ui,
    getJSON: () => editor.toJSON(),
    setJSON: (snapshot) => load(snapshot),
    // Suggested changes stay marked, or the text would read as if each had
    // been both accepted and rejected. The marker in front makes setHTML and a paste keep the fonts and sizes
    // that they drop from any other page.
    getHTML: () => irToClipboardHtml(rangeToClipIR(view.index, 0, editor.len(), { keepIndent: true, keepSuggestions: true })),
    setHTML: (html) => load({ html: String(html) }),
    setReadOnly: (on) => view.setReadOnly(on),
    on,
    off,
    focus: () => view.focus(),
    destroy,
  };
}
