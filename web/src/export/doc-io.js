// Whole-document reads and file imports for the File menu. Nothing here
// touches the DOM, so the node tests run it on both backends.
import { rangeToClipIR, withComments, pasteIR } from '../clipboard-paste.js';
import { parseClipboardHtml } from '../clipboard-parse.js';
import { PARAGRAPH, breakOf, parseImageText } from '../clipboard-ir.js';
import { plainTextToIR } from '../clipboard-transfer.js';
import { deleteRange } from '../dom/commands.js';
import { rejectedCopy, setBlockSugs } from '../dom/suggest.js';
import { getPage, setPage } from '../dom/page-attr.js';
import { withNames } from '../dom/file-authors.js';
import { ModelIndex, CODE, atomOf } from '../dom/model.js';
import { ownDirection } from '../text-direction.js';
import { withUndoGroup } from '../undo-group.js';
import { nativeTableOp } from '../table-native.js';
import { markdownToHtml } from './md-import.js';
import { docxToIR, DocxError, FileError, MAX_DOCX_BYTES } from './docx-import.js';

// A line with no letter of its own is drawn as the line before it or its table
// reads (followDirections in dom/render.js), which no other program does. A
// number in a Hebrew list would go over to the left there, so the file says it.
function sayDirections(blocks, table = null) {
  let last = table;
  for (const b of blocks) {
    if (b.table) {
      const inside = b.table.dir === 'rtl' ? 'rtl' : null;
      for (const cell of b.table.rows.flat()) sayDirections(cell.blocks, inside);
      last = table;
      continue;
    }
    const text = (b.inlines ?? []).map((r) => r.text).join('');
    if (b.image || atomOf({ kind: b.kind, text })) continue;
    const own = b.attrs?.dir ?? (b.kind === CODE ? 'ltr' : ownDirection(text));
    if (!own && last === 'rtl') b.attrs = { ...b.attrs, dir: 'rtl' };
    last = own ?? last;
  }
}

// The whole document as clipboard IR, the shape every exporter reads. The
// clipboard reader keeps an image only when its address is safe to paste
// (SVG is not), and turns the rest into a paragraph of its markup. An export
// still wants a picture there, so the exporters get the image block and
// decide for themselves what to write when they cannot embed it.
//
// `suggestions` says what to do with suggested changes (dom/suggest.js):
// 'keep' leaves `ins`, `del` and `was-<format>` on the runs and a `sug` on
// blocks and tables, for a format that can say what is suggested; 'reject'
// reads the document as it is without any of them, for one that cannot; the
// default keeps all the text and drops the marks, as a copy does. `comments`
// leaves the ids of the comments on the runs.
export function documentIR(index, { suggestions = 'strip', comments = false } = {}) {
  if (suggestions === 'reject') {
    const copy = rejectedCopy(index.editor);
    if (copy !== index.editor) {
      try {
        return documentIR(new ModelIndex(copy, index.atoms));
      } finally {
        copy.free?.();
      }
    }
  }
  const read = () => rangeToClipIR(index, 0, index.editor.len(), { keepIndent: true, keepSuggestions: suggestions === 'keep' });
  const ir = comments ? withComments(read) : read();
  for (const b of ir) {
    // A break or the contents is written like a picture and stays a paragraph
    // (see PAGE_BREAK), or a file would have its name in place of it.
    if (b.kind !== 0 || b.image || b.table || b.inlines.length !== 1 || breakOf(b)) continue;
    const img = parseImageText(b.inlines[0].text);
    if (img) {
      const link = b.inlines[0].attrs?.link;
      b.inlines = [];
      b.image = link ? { ...img, link } : img;
    }
  }
  sayDirections(ir);
  return ir;
}

// The headers and footers the document came with, as irToDocx takes them, or
// null. Says on the blocks of `ir`, the whole document, which section starts
// at them.
export const documentPage = (index, ir) => getPage(index.editor, ir);

export const IMPORT_EXTENSIONS = ['md', 'markdown', 'html', 'htm', 'txt', 'docx'];

export function extensionOf(name) {
  const m = /\.([A-Za-z0-9]+)$/.exec(name ?? '');
  return m ? m[1].toLowerCase() : '';
}

// File text to IR. Markdown goes through HTML so the clipboard parser stays
// the one gate for what enters the document. `parse` is injectable for node, and
// `onLostPicture` as parseClipboardHtml has it.
export function importTextToIR(name, text, parse, onLostPicture = null) {
  const ext = extensionOf(name);
  if (ext === 'md' || ext === 'markdown') return parseClipboardHtml(markdownToHtml(text), parse, { onLostPicture });
  if (ext === 'html' || ext === 'htm') return parseClipboardHtml(text, parse, { onLostPicture });
  if (ext === 'txt') return plainTextToIR(text);
  throw new Error(`Unsupported file type: .${ext || '?'}`);
}

const decode = (bytes, encoding, fatal = false) => new TextDecoder(encoding, { fatal }).decode(bytes);

// The text of a file, which does not say what encoding it is in unless it is
// HTML or starts with a byte order mark. What is not UTF-8 is most often from
// an older Windows program, in the encoding of western Europe. There an
// accented letter is the exception, and in any other nearly every letter is.
export function decodeText(bytes, name = '') {
  const [a, b] = bytes;
  if (a === 0xff && b === 0xfe) return decode(bytes, 'utf-16le');
  if (a === 0xfe && b === 0xff) return decode(bytes, 'utf-16be');
  if (/\.html?$/i.test(name)) {
    const label = /<meta\b[^>]*charset\s*=\s*["']?([\w:-]+)/i.exec(decode(bytes.subarray(0, 4096), 'latin1'))?.[1];
    try {
      if (label && !/^utf-?16/i.test(label)) return decode(bytes, label);
    } catch {
      // Not the name of an encoding.
    }
  }
  if (!bytes.includes(0)) {
    try {
      return decode(bytes, 'utf-8', true);
    } catch {
      const high = bytes.reduce((n, c) => n + (c > 0x7f), 0);
      const undefinedByte = [0x81, 0x8d, 0x8f, 0x90, 0x9d].some((c) => bytes.includes(c));
      if (!undefinedByte && high < bytes.length / 3) return decode(bytes, 'windows-1252');
    }
  }
  throw new FileError('no known encoding', { why: 'encoding' });
}

// A File to { ir, skipped, comments, page, kept, names }: any type above, all but the
// first as docxToIR gives them. `uploadImage` is for the pictures stored in a .docx; the other
// types only ever name an address. `authorId(name)` says whose a .docx's
// tracked change is, and `comments` that the caller has a place for those.
export async function importFileToIR(file, { parse, uploadImage, authorId, comments } = {}) {
  if (extensionOf(file.name) !== 'docx') {
    const skipped = new Map();
    const lost = () => skipped.set('linked', (skipped.get('linked') ?? 0) + 1);
    const ir = importTextToIR(file.name, decodeText(new Uint8Array(await file.arrayBuffer()), file.name), parse, lost);
    return { ir, skipped, comments: [], page: null, kept: 0, names: {} };
  }
  if (file.size > MAX_DOCX_BYTES) throw new DocxError('the file is too large', { why: 'tooLarge' });
  return docxToIR(new Uint8Array(await file.arrayBuffer()), { uploadImage, authorId, comments });
}

// Start of the first leaf to end of the last: what Select All selects.
// The core's own bounds (0 and len) include sentinels that an edit cannot
// remove, so deleting through them leaves the old text behind.
function textBounds(index) {
  const first = index.firstLeaf();
  const last = index.lastLeaf();
  return first && last ? { from: first.start, to: last.start + last.len } : { from: 0, to: 0 };
}

// Empties the document down to one empty paragraph, about which nothing is
// suggested and which has no format a file of one line would take on. A
// range delete that starts inside a table's first cell cannot remove the
// table (it only clears text in it), so tables at the very start go through
// the table op first, as the toolbar's Delete table does.
function clearDocument(ctx) {
  const { editor, index } = ctx;
  for (let guard = 0; guard < 1000; guard++) {
    const first = index.firstLeaf();
    if (!first || first.depth === 0) break;
    if (nativeTableOp(editor, 'deleteTable', first.start, 0, 0, ctx.author, ctx.now()) === null) break;
  }
  const { from, to } = textBounds(index);
  if (to > from) deleteRange(ctx, from, to);
  setBlockSugs(ctx, index.firstLeaf().start, {});
  makePlain(ctx);
}

// What a file begins with goes into the line that is left, and a paragraph
// takes over the bullet or heading of an empty line it is pasted into.
function makePlain({ editor, index, author, now }) {
  const at = index.firstLeaf().start;
  const { kind, attrs } = editor.blocks(0, 1)[0];
  if (kind !== PARAGRAPH) editor.setBlockKind(at, at, PARAGRAPH, author, now());
  for (const key of Object.keys(attrs ?? {})) editor.setBlockAttr(at, at, key, null, author, now());
}

function isBlankDocument(index) {
  const first = index.firstLeaf();
  return Boolean(first) && first.idx === index.lastLeaf().idx && first.depth === 0 && first.len === 0;
}

// Pastes `ir` as one undo step: over the selection, or over the whole
// document when `replace` is set. Replacing deletes first, because a paste
// whose range starts inside a table cell would flatten into that cell.
//
// On a page nobody has written on, opening a file is where the document
// starts, so there is nothing for Undo to go back to. An opened document is
// read from its start; one that was put in leaves the caret behind it.
//
// `page` is that of the file, which goes with a whole document only: text that
// is put in goes on the pages that are there. `names` are of the authors that
// came with the file.
export function importIR(view, ir, { replace = false, page = null, names = {} } = {}) {
  if (replace) page = withNames(page, names);
  if (!ir.length || view.readOnly) return false;
  if (replace && view.applyUntracked && !view.editor.canUndo() && isBlankDocument(view.index)) {
    let done = null;
    view.applyUntracked((_editor, ctx) => {
      ctx.editor.setPage(null, ctx.author, ctx.now());
      makePlain(ctx);
      const at = textBounds(ctx.index).from;
      done = pasteIR(ctx, at, at, ir);
      if (done) setPage(ctx, page, ir);
    });
    if (done) view.setCaret(textBounds(view.index).from);
    return Boolean(done);
  }
  if (replace) view._plugins?.find((p) => p.versions)?.versions.before('file');
  return view.command((ctx, from, to) => withUndoGroup(ctx.editor, () => {
    let at = from;
    if (replace) ctx.dropPage?.();
    // Opening a file is no suggestion, whatever mode the view is in.
    if (replace) ctx = { ...ctx, suggest: null };
    if (replace) {
      clearDocument(ctx);
      at = textBounds(ctx.index).from;
    } else if (to > from) {
      deleteRange(ctx, from, to);
      at = Math.min(from, ctx.editor.len());
    }
    const caret = pasteIR(ctx, at, at, ir);
    if (!replace && caret && Object.keys(names).length) ctx.editor.setPage(withNames(ctx.editor.page() ?? null, names), ctx.author, ctx.now());
    if (!replace || !caret) return caret;
    setPage(ctx, page, ir);
    const top = textBounds(ctx.index).from;
    return { anchor: top, head: top };
  }), 'paste');
}
