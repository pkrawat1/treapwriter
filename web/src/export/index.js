// The File menu: export to Markdown, HTML and Word, open or insert a file of
// one of those types, print. `attachExport(getView, button, fileInput)` takes
// a getter because the demo replaces its view when it loads the big document.
// The returned api's destroy() takes the menu and its listeners off the page.
import { irToMarkdown } from './markdown.js';
import { irToHtmlDocument, documentTitle } from './html.js';
import { irToDocx, dataUrlImage } from './docx.js';
import { documentIR, importFileToIR, importIR, IMPORT_EXTENSIONS, extensionOf } from './doc-io.js';
import { DocxError } from './docx-import.js';
import { authorName } from '../colors.js';
import { PrintPrep } from './print.js';
import { t } from '../dom/phrases.js';

const MIME = {
  md: 'text/markdown;charset=utf-8',
  html: 'text/html;charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

function fileStem(title) {
  return (title || 'document').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'document';
}

function remoteImages(blocks, out = new Set()) {
  for (const b of blocks) {
    if (b.image && /^https?:/i.test(b.image.src)) out.add(b.image.src);
    if (b.table) for (const row of b.table.rows) for (const c of row) remoteImages(c.blocks, out);
  }
  return out;
}

// A .docx has to carry its images, and a remote one is only reachable by
// fetching it here. A failed fetch (CORS, offline) leaves alt text in place.
async function fetchImages(blocks) {
  const got = new Map();
  await Promise.all([...remoteImages(blocks)].map(async (src) => {
    try {
      const res = await fetch(src);
      if (res.ok) got.set(src, new Uint8Array(await res.arrayBuffer()));
    } catch {
      // Left out on purpose; the exporter writes the alt text.
    }
  }));
  return got;
}

// What docxToIR counts, in the order the notice names it.
const LEFT_OUT = [
  ['textBoxes', 'docx.textBoxes'],
  ['drawings', 'docx.drawings'],
  ['images', 'docx.images'],
  ['linked', 'docx.linked'],
  ['footnotes', 'docx.footnotes'],
  ['margins', 'docx.margins'],
  ['comments', 'docx.comments'],
  ['equations', 'docx.equations'],
  ['embedded', 'docx.embedded'],
  ['symbols', 'docx.symbols'],
  ['tableRows', 'docx.tableRows'],
  ['tableColumns', 'docx.tableColumns'],
  ['nestedTables', 'docx.nestedTables'],
  ['fields', 'docx.fields'],
  ['changes', 'docx.changes'],
];

// A plugin with an uploadImage(file) hook keeps pictures out of the document;
// it resolves to the address to show one from.
function uploaderOf(view) {
  const plugin = view._plugins?.find((p) => typeof p.uploadImage === 'function');
  return plugin ? (file) => plugin.uploadImage(file) : null;
}

export function attachExport(getView, button, fileInput) {
  const view = () => getView();
  const api = {
    // Word and HTML can say what is suggested. Markdown cannot, so it gets
    // the document as it is until someone accepts.
    ir: (opts) => documentIR(view().index, opts),
    toMarkdown: (opts) => irToMarkdown(api.ir({ suggestions: 'reject' }), opts),
    toHtml: () => irToHtmlDocument(api.ir({ suggestions: 'keep' })),
    async toDocx() {
      const ir = api.ir({ suggestions: 'keep' });
      const fetched = await fetchImages(ir);
      return irToDocx(ir, { resolveImage: (src) => fetched.get(src) ?? dataUrlImage(src), authorName });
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
      else if (kind === 'docx') api.download(`${stem}.docx`, await api.toDocx(), MIME.docx);
    },
    // Reads a File and pastes it as one undo step; `replace` makes it the
    // whole document, which Undo brings back.
    async importFile(file, { replace = true } = {}) {
      if (view().readOnly) return false;
      const ext = extensionOf(file.name);
      if (!IMPORT_EXTENSIONS.includes(ext)) {
        notify(t('export.cannotOpen', ext || t('export.unknownType')));
        return false;
      }
      let read;
      try {
        read = await importFileToIR(file, { uploadImage: uploaderOf(view()) });
      } catch (err) {
        if (!(err instanceof DocxError)) throw err;
        console.warn(`${file.name}:`, err);
        notify(t('export.badDocx'));
        return false;
      }
      // The view can have been locked while the file was read.
      if (view().readOnly) return false;
      if (!importIR(view(), read.ir, { replace })) {
        notify(t('export.empty'));
        return false;
      }
      view().focus();
      const left = LEFT_OUT.filter(([what]) => read.skipped.has(what)).map(([what, phrase]) => t(phrase, read.skipped.get(what)));
      if (left.length) notify(t('export.skipped', left.join(', ')), 12000);
      return true;
    },
    print: () => window.print(),
  };

  const abort = new AbortController();
  const { signal } = abort;

  const toast = document.createElement('div');
  toast.className = 'wg-toast';
  toast.setAttribute('role', 'status');
  toast.hidden = true;
  document.body.appendChild(toast);
  let toastTimer = 0;
  function notify(message, ms = 5000) {
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.hidden = true), ms);
  }
  api.notify = notify;

  // --- menu

  const items = [
    [t('export.markdown'), () => api.exportAs('md')],
    [t('export.html'), () => api.exportAs('html')],
    [t('export.docx'), () => api.exportAs('docx')],
    null,
    [t('export.open'), () => pick(true), true],
    [t('export.insert'), () => pick(false), true],
    null,
    [t('export.print'), () => api.print()],
  ];
  let replaceNext = true;
  function pick(replace) {
    replaceNext = replace;
    fileInput.value = '';
    fileInput.click();
  }
  fileInput.accept = IMPORT_EXTENSIONS.map((e) => `.${e}`).join(',');
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) api.importFile(file, { replace: replaceNext }).catch((e) => notify(String(e.message ?? e)));
  }, { signal });

  const menu = document.createElement('div');
  menu.className = 'wg-file-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', t('export.label'));
  menu.hidden = true;
  const buttons = [];
  // The items that change the document.
  const imports = [];
  for (const item of items) {
    if (!item) {
      const sep = document.createElement('div');
      sep.className = 'wg-file-sep';
      sep.setAttribute('role', 'separator');
      menu.appendChild(sep);
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.textContent = item[0];
    b.tabIndex = -1;
    b.addEventListener('click', () => {
      close(true);
      Promise.resolve(item[1]()).catch((e) => notify(String(e.message ?? e)));
    });
    menu.appendChild(b);
    buttons.push(b);
    if (item[2]) imports.push(b);
  }
  document.body.appendChild(menu);

  function open() {
    for (const b of imports) b.disabled = view().readOnly;
    const r = button.getBoundingClientRect();
    menu.style.left = `${Math.max(4, r.left)}px`;
    menu.style.top = `${r.bottom + 2}px`;
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    buttons[0].focus();
  }
  function close(refocus) {
    if (menu.hidden) return;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (refocus) view().focus();
  }
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  // The editor keeps its selection when the button is pressed, as with the toolbar's.
  button.addEventListener('mousedown', (e) => e.preventDefault(), { signal });
  button.addEventListener('click', () => (menu.hidden ? open() : close(true)), { signal });
  menu.addEventListener('keydown', (e) => {
    const list = buttons.filter((b) => !b.disabled);
    const i = list.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      close(true);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      list[(i + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length].focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      list[e.key === 'Home' ? 0 : list.length - 1].focus();
    } else if (e.key === 'Tab') {
      close(false);
    }
  });
  document.addEventListener('mousedown', (e) => {
    if (!menu.hidden && !menu.contains(e.target) && e.target !== button) close(false);
  }, { signal });

  const printPrep = new PrintPrep(getView);
  api.printPrep = printPrep;
  api.destroy = () => {
    abort.abort();
    clearTimeout(toastTimer);
    printPrep.destroy();
    toast.remove();
    menu.remove();
    button.removeAttribute('aria-haspopup');
    button.removeAttribute('aria-expanded');
  };
  window.wgExport = api;
  return api;
}
