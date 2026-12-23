// Whole-document reads and file imports for the File menu. Nothing here
// touches the DOM, so the node tests run it on both backends.
import { rangeToClipIR, pasteIR } from '../clipboard-paste.js';
import { parseClipboardHtml } from '../clipboard-parse.js';
import { parseImageText } from '../clipboard-ir.js';
import { plainTextToIR } from '../clipboard-transfer.js';
import { deleteRange } from '../dom/commands.js';
import { rejectedCopy, setBlockSugs } from '../dom/suggest.js';
import { ModelIndex } from '../dom/model.js';
import { withUndoGroup } from '../undo-group.js';
import { nativeTableOp } from '../table-native.js';
import { markdownToHtml } from './md-import.js';
import { docxToIR, DocxError, MAX_DOCX_BYTES } from './docx-import.js';

// The whole document as clipboard IR, the shape every exporter reads. The
// clipboard reader keeps an image only when its address is safe to paste
// (SVG is not), and turns the rest into a paragraph of its markup. An export
// still wants a picture there, so the exporters get the image block and
// decide for themselves what to write when they cannot embed it.
//
// `suggestions` says what to do with suggested changes (dom/suggest.js):
// 'keep' leaves `ins` and `del` on the runs and a `sug` on blocks and tables,
// for a format that can say what is suggested; 'reject' reads the document
// as it is without any of them, for one that cannot; the default keeps all
// the text and drops the marks, as a copy does.
export function documentIR(index, { suggestions = 'strip' } = {}) {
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
  const ir = rangeToClipIR(index, 0, index.editor.len(), { keepIndent: true, keepSuggestions: suggestions === 'keep' });
  for (const b of ir) {
    if (b.kind !== 0 || b.image || b.table || b.inlines.length !== 1) continue;
    const img = parseImageText(b.inlines[0].text);
    if (img) {
      b.inlines = [];
      b.image = img;
    }
  }
  return ir;
}

export const IMPORT_EXTENSIONS = ['md', 'markdown', 'html', 'htm', 'txt', 'docx'];

export function extensionOf(name) {
  const m = /\.([A-Za-z0-9]+)$/.exec(name ?? '');
  return m ? m[1].toLowerCase() : '';
}

// File text to IR. Markdown goes through HTML so the clipboard parser stays
// the one gate for what enters the document. `parse` is injectable for node.
export function importTextToIR(name, text, parse) {
  const ext = extensionOf(name);
  if (ext === 'md' || ext === 'markdown') return parseClipboardHtml(markdownToHtml(text), parse);
  if (ext === 'html' || ext === 'htm') return parseClipboardHtml(text, parse);
  if (ext === 'txt') return plainTextToIR(text);
  throw new Error(`Unsupported file type: .${ext || '?'}`);
}

// A File to { ir, skipped }: any type above, `skipped` as docxToIR gives it.
// `uploadImage` is for the pictures stored in a .docx; the other types only
// ever name an address. `authorId(name)` says whose a .docx's tracked change is.
export async function importFileToIR(file, { parse, uploadImage, authorId } = {}) {
  if (extensionOf(file.name) !== 'docx') return { ir: importTextToIR(file.name, await file.text(), parse), skipped: new Map() };
  if (file.size > MAX_DOCX_BYTES) throw new DocxError('the file is too large');
  return docxToIR(new Uint8Array(await file.arrayBuffer()), { uploadImage, authorId });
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
// suggested. A range delete that
// starts inside a table's first cell cannot remove the table (it only
// clears text in it), so tables at the very start go through the table op
// first, as the toolbar's Delete table does.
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
// starts, so there is nothing for Undo to go back to.
export function importIR(view, ir, { replace = false } = {}) {
  if (!ir.length || view.readOnly) return false;
  if (replace && view.applyUntracked && !view.editor.canUndo() && isBlankDocument(view.index)) {
    let caret = null;
    view.applyUntracked((_editor, ctx) => {
      const at = textBounds(ctx.index).from;
      caret = pasteIR(ctx, at, at, ir);
    });
    if (caret) view.setSelection(caret.anchor, caret.head);
    return Boolean(caret);
  }
  return view.command((ctx, from, to) => withUndoGroup(ctx.editor, () => {
    let at = from;
    // Opening a file is no suggestion, whatever mode the view is in.
    if (replace) ctx = { ...ctx, suggest: null };
    if (replace) {
      clearDocument(ctx);
      at = textBounds(ctx.index).from;
    } else if (to > from) {
      deleteRange(ctx, from, to);
      at = Math.min(from, ctx.editor.len());
    }
    return pasteIR(ctx, at, at, ir);
  }), 'paste');
}
