// Browser glue between a DataTransfer (paste or drop) and clipboard IR:
// which flavour to read, plain-text paste, and image files as data URLs.
import { parseClipboardHtml } from './clipboard-parse.js';
import { irToText } from './clipboard-html.js';
import { SOFT_BREAK, safeAlt } from './clipboard-ir.js';

// An image goes into the document itself as a data URL, so every peer
// receives its bytes through the collab channel. 5 MB keeps one paste from
// stalling every client; bigger files are refused and reported.
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

// SVG is left out: it can carry script, and a data: SVG is still a document.
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp|bmp|avif)$/;

// Plain text as IR. Each line is a block with kind undefined, so it takes
// the kind of the block it lands in: lines pasted into a list become list
// items and lines pasted into code stay code (Word's "keep text only").
export function plainTextToIR(text) {
  const clean = String(text ?? '').replace(/\r\n?/g, '\n').replace(new RegExp(SOFT_BREAK, 'g'), '\n');
  if (!clean) return [];
  return clean.split('\n').map((line) => ({ kind: undefined, inlines: line ? [{ text: line, marks: 0 }] : [] }));
}

export function imageFilesOf(dt) {
  const out = [];
  if (!dt) return out;
  const seen = new Set();
  for (const f of dt.files ?? []) {
    if (IMAGE_TYPES.test(f.type)) {
      out.push(f);
      seen.add(f);
    }
  }
  if (!out.length) {
    for (const item of dt.items ?? []) {
      if (item.kind !== 'file' || !IMAGE_TYPES.test(item.type)) continue;
      const f = item.getAsFile();
      if (f && !seen.has(f)) out.push(f);
    }
  }
  return out;
}

// What a paste or drop carries, as IR, plus image files still to read.
// HTML wins over files: Word and web pages put a picture of the selection
// next to the real markup. `plain` reads only text (Mod-Shift-V, code).
export function irFromDataTransfer(dt, { plain = false, fallbackText = '' } = {}) {
  const html = plain ? '' : dt?.getData?.('text/html') ?? '';
  const text = dt?.getData?.('text/plain') || fallbackText || '';
  if (html) {
    const ir = parseClipboardHtml(html);
    if (ir.length) return { ir, files: [] };
  }
  const files = plain ? [] : imageFilesOf(dt);
  if (files.length) return { ir: [], files };
  if (!text && plain && dt?.getData?.('text/html')) {
    return { ir: plainTextToIR(irToText(parseClipboardHtml(dt.getData('text/html')))), files: [] };
  }
  return { ir: plainTextToIR(text), files: [] };
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

// Image files to image blocks. Files over `maxBytes` or of another type
// come back in `rejected` for the caller to report.
export async function readImageFiles(files, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  const ir = [];
  const rejected = [];
  for (const file of files) {
    if (!IMAGE_TYPES.test(file.type)) {
      rejected.push({ name: file.name, size: file.size, reason: 'type' });
      continue;
    }
    if (file.size > maxBytes) {
      rejected.push({ name: file.name, size: file.size, reason: 'size' });
      continue;
    }
    const src = await readAsDataUrl(file);
    const alt = safeAlt(String(file.name ?? '').replace(/\.[A-Za-z0-9]+$/, ''));
    ir.push({ kind: 0, inlines: [], image: { src, alt } });
  }
  return { ir, rejected };
}
