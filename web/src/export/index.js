// The File menu: export to Markdown, HTML and Word, open or insert a file of
// one of those types, print. `attachExport(getView, button, fileInput)` takes
// a getter because the demo replaces its view when it loads the big document.
// `authors.name(id)` says who a suggestion is by in a Word file, as it does
// for the cards (dom/suggest-ui.js).
// The returned api's destroy() takes the menu and its listeners off the page.
import { irToMarkdown } from './markdown.js';
import { irToHtmlDocument, documentTitle, titleOf } from './html.js';
import { irToDocx, dataUrlImage } from './docx.js';
import { fetchImages } from './fetch-images.js';
import { documentIR, documentPage, importFileToIR, importIR, IMPORT_EXTENSIONS, extensionOf } from './doc-io.js';
import { FileError } from './docx-import.js';
import { isImported } from '../colors.js';
import { fileAuthorName } from '../dom/file-authors.js';
import { wordPages } from './docx-setup.js';
import { dateNow, printFrom, PrintPrep, rulesFor } from './print.js';
import { setupOf } from '../page-setup.js';
import { versionsOf } from '../dom/versions-ui.js';
import { openPageSetup } from '../dom/page-setup-ui.js';
import { popupMenu } from '../dom/popup-menu.js';
import { Toast } from '../dom/toast.js';
import { t } from '../dom/phrases.js';
import { parentOf } from '../dom/tree.js';

const MIME = {
  md: 'text/markdown;charset=utf-8',
  html: 'text/html;charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

function fileStem(title) {
  return (title || 'document').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'document';
}

// What docxToIR counts, in the order the notice names it.
const LEFT_OUT = [
  ['damaged', 'docx.damaged'],
  ['textBoxes', 'docx.textBoxes'],
  ['drawings', 'docx.drawings'],
  ['images', 'docx.images'],
  ['linked', 'docx.linked'],
  ['footnotes', 'docx.footnotes'],
  ['noteNumbers', 'docx.noteNumbers'],
  ['margins', 'docx.margins'],
  ['comments', 'docx.comments'],
  ['equations', 'docx.equations'],
  ['embedded', 'docx.embedded'],
  ['symbols', 'docx.symbols'],
  ['nestedTables', 'docx.nestedTables'],
  ['holedTables', 'docx.holedTables'],
  ['headingNumbers', 'docx.headingNumbers'],
  ['listNumbers', 'docx.listNumbers'],
  ['bullets', 'docx.bullets'],
  ['caps', 'docx.caps'],
  ['fields', 'docx.fields'],
  ['changes', 'docx.changes'],
];

// What irToDocx tells of suggestions that Word has no way to track.
const NOT_TRACKED = { mergedFormats: 'docx.mergedFormats', mergedCells: 'docx.mergedCells', pictureChanges: 'docx.pictureChanges' };

// A plugin with an uploadImage(file) hook keeps pictures out of the document;
// it resolves to the address to show one from.
function uploaderOf(view) {
  const plugin = view._plugins?.find((p) => typeof p.uploadImage === 'function');
  return plugin ? (file) => plugin.uploadImage(file) : null;
}

// The add-on with the comments on the document (dom/comments.js), if any.
const commentsOf = (view) => view._plugins?.find((p) => p.comments)?.comments ?? null;

// What to say of a file that cannot be opened, by a FileError's `why`.
const WHY = {
  badDocx: 'export.badDocx', oldWord: 'export.oldWord', notWord: 'export.notWord', tooLarge: 'export.tooLarge',
  encoding: 'export.encoding', empty: 'export.empty',
};

// What the page says the text of the editor is written in, which is also what
// the browser checks its spelling by.
function languageAt(el) {
  while (el && !el.lang) el = parentOf(el);
  return el?.lang;
}

export function attachExport(getView, button, fileInput, { authors = null } = {}) {
  // An earlier version that is looked at is what gets saved and printed.
  const view = () => versionsOf(getView())?.shown ?? getView();
  const authorName = (id) => (authors && !isImported(id) ? authors.name(id) : fileAuthorName(view().editor, id));
  const authorId = (name) => (authorName(view().authorId()) === name ? view().authorId() : null);
  // Who a comment is by. Someone who gave no name is "You" here, which in a
  // file would be whoever reads it.
  const inFile = (author) => (author.name === t('comments.you') ? { ...author, name: authorName(view().authorId()) ?? author.name } : author);
  const fromFile = (name) => {
    const { user } = commentsOf(view());
    return [user.name, inFile(user).name].includes(name) ? user : { id: '', name };
  };
  const threadOf = (id) => {
    const thread = commentsOf(view())?.store.get(id);
    if (!thread || thread.deleted) return null;
    return { ...thread, author: inFile(thread.author), replies: thread.replies.map((r) => ({ ...r, author: inFile(r.author) })) };
  };
  // The anchors are in the document by now: a peer gets them with it.
  const addComments = (threads) => {
    const { store } = commentsOf(view());
    for (const { id, author, text, time, resolved, replies } of threads) {
      store.addThread({ id, author: fromFile(author), text, time });
      for (const r of replies) store.reply(id, { ...r, author: fromFile(r.author) });
      if (resolved) store.setResolved(id, true);
    }
  };
  const api = {
    // Word and HTML can say what is suggested. Markdown cannot, so it gets
    // the document as it is until someone accepts. Comments go to Word only:
    // the others would have to put them in the text.
    ir: (opts) => documentIR((versionsOf(getView())?.whole() ?? getView()).index, opts),
    toMarkdown: (opts) => irToMarkdown(api.ir({ suggestions: 'reject' }), opts),
    toHtml() {
      const ir = api.ir({ suggestions: 'keep' });
      const setup = setupOf(view().editor);
      return irToHtmlDocument(ir, { lang: languageAt(view().root), ...(setup && { paper: rulesFor(setup, () => ir) }) });
    },
    async toDocx({ onLost } = {}) {
      const ir = api.ir({ suggestions: 'keep', comments: true });
      const page = documentPage(view().index, ir);
      const fetched = await fetchImages(ir);
      const { editor } = view();
      const setup = { keys: editor.pageSetup?.() ?? {}, setup: setupOf(editor), title: titleOf(ir), date: dateNow() };
      return irToDocx(ir, { page, setup, resolveImage: (src) => fetched.get(src) ?? dataUrlImage(src), authorName, comments: threadOf, onLost });
    },
    download(name, data, type) {
      const url = URL.createObjectURL(new Blob([data], { type }));
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    },
    async exportAs(kind) {
      const stem = fileStem(documentTitle(api.ir()));
      if (kind === 'md') api.download(`${stem}.md`, api.toMarkdown(), MIME.md);
      else if (kind === 'html') api.download(`${stem}.html`, api.toHtml(), MIME.html);
      else if (kind === 'docx') {
        const lost = new Map();
        api.download(`${stem}.docx`, await api.toDocx({ onLost: (what) => lost.set(what, (lost.get(what) ?? 0) + 1) }), MIME.docx);
        if (lost.size) notify(t('export.lost', [...lost].map(([what, n]) => t(NOT_TRACKED[what], n)).join(', ')), 12000);
      }
    },
    // Reads a File and pastes it as one undo step; `replace` makes it the
    // whole document, which Undo brings back.
    async importFile(file, { replace = true } = {}) {
      if (view().readOnly) return false;
      const ext = extensionOf(file.name);
      if (!IMPORT_EXTENSIONS.includes(ext)) {
        notify(ext ? t('export.cannotOpen', ext) : t('export.noType'));
        return false;
      }
      const later = view()._forLater();
      let read;
      try {
        read = await importFileToIR(file, { uploadImage: uploaderOf(view()), authorId, comments: Boolean(commentsOf(view())) });
      } catch (err) {
        if (!(err instanceof FileError)) throw err;
        console.warn(`${file.name}:`, err);
        notify(t(WHY[err.why]));
        return false;
      }
      // The view can have been locked while the file was read.
      if (view().readOnly) return false;
      let done = false;
      later((left) => {
        done = importIR(view(), read.ir, { replace, page: read.page, names: read.names });
        if (!done) return;
        if (commentsOf(view())) addComments(read.comments);
        if (!left) view().focus();
      });
      if (!done) {
        notify(t('export.empty'));
        return false;
      }
      // The pages of the file are those of a whole document.
      if (read.kept && !replace) read.skipped.set('margins', read.kept + (read.skipped.get('margins') ?? 0));
      const left = LEFT_OUT.filter(([what]) => read.skipped.has(what)).map(([what, phrase]) => t(phrase, read.skipped.get(what)));
      const said = [];
      if (left.length) said.push(t('export.skipped', left.join(', ')));
      if (read.kept && replace) said.push(t('export.kept', read.kept));
      const pages = replace ? wordPages(read.page) : null;
      if (pages?.rich.length) said.push(t('export.richHeader'));
      if (pages?.sections > 1) said.push(t('export.sections', pages.sections));
      if (said.length) notify(said.join(' '), 12000);
      return true;
    },
    print: () => printFrom(view()),
  };

  const abort = new AbortController();
  const { signal } = abort;

  const toast = new Toast(button, (message) => view()?.announce(message));
  const notify = (message, ms) => toast.show(message, ms);
  api.notify = notify;

  // --- menu

  const failed = (e) => notify(String(e.message ?? e));
  const item = (key, run, enabled) => ({ label: t(key), enabled, run: () => Promise.resolve(run()).catch(failed) });
  // What changes the document is off where nobody can type.
  const editable = () => !view().readOnly;
  const menu = popupMenu(button, [
    item('export.markdown', () => api.exportAs('md')),
    item('export.html', () => api.exportAs('html')),
    item('export.docx', () => api.exportAs('docx')),
    null,
    item('export.open', () => pick(true), editable),
    item('export.insert', () => pick(false), editable),
    null,
    { ...item('page.menu', () => {}, editable), run: () => openPageSetup(view()) },
    { label: t('versions.menu'), run: () => versionsOf(getView()).open({ focus: true }), shown: () => Boolean(versionsOf(getView())) },
    item('export.print', () => api.print()),
  ], { label: t('export.label'), className: 'tpw-file-menu', done: () => view().focus() });
  let replaceNext = true;
  function pick(replace) {
    replaceNext = replace;
    fileInput.value = '';
    fileInput.click();
  }
  fileInput.accept = IMPORT_EXTENSIONS.map((e) => `.${e}`).join(',');
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) api.importFile(file, { replace: replaceNext }).catch(failed);
  }, { signal });

  const printPrep = new PrintPrep(view, { notify: (message) => notify(message, 20000), parts: () => [button] });
  api.printPrep = printPrep;
  api.destroy = () => {
    abort.abort();
    printPrep.destroy();
    toast.destroy();
    menu.destroy();
  };
  return api;
}
