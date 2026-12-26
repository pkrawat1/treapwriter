// Browser glue between a DataTransfer (paste or drop) and clipboard IR:
// which flavour to read, plain-text paste, and image files as data URLs.
import { parseClipboardHtml } from './clipboard-parse.js';
import { irToText } from './clipboard-html.js';
import { SOFT_BREAK, safeAlt, safeImageUrl, isLineEnd, imageUrl, cleanText } from './clipboard-ir.js';

// An image goes into the document itself as a data URL, so every peer
// receives its bytes through the collab channel. 5 MB keeps one paste from
// stalling every client; bigger files are refused and reported.
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

// SVG is left out: it can carry script, and a data: SVG is still a document.
const IMAGE_SUBTYPES = ['png', 'jpeg', 'gif', 'webp', 'bmp', 'avif'];
const IMAGE_TYPES = new RegExp(`^image/(${IMAGE_SUBTYPES.join('|')})$`);
// For a file picker's `accept`.
export const IMAGE_ACCEPT = IMAGE_SUBTYPES.map((x) => `image/${x}`).join(',');

// Plain text as IR. Each line is a block with kind undefined, so it takes
// the kind of the block it lands in: lines pasted into a list become list
// items and lines pasted into code stay code (Word's "keep text only").
export function plainTextToIR(text) {
  const clean = cleanText(String(text ?? '')).replace(/\r\n?/g, '\n').replace(new RegExp(SOFT_BREAK, 'g'), '\n');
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

// The language VS Code says its code is in, which only its own flavour has.
function editorLanguage(dt) {
  try {
    const { mode } = JSON.parse(dt.getData('vscode-editor-data') || '{}');
    if (typeof mode !== 'string' || mode === 'plaintext') return null;
    return { javascriptreact: 'jsx', typescriptreact: 'tsx' }[mode] ?? mode;
  } catch {
    return null;
  }
}

const hasContent = (b) => b.image || b.table || isLineEnd(b) || b.inlines.some((r) => r.text.trim());

// The files of a paste or drop that are no picture the document can hold, as
// readImageFiles lists what it refuses.
export const otherFilesOf = (dt) => [...(dt?.files ?? [])]
  .filter((f) => !IMAGE_TYPES.test(f.type))
  .map(({ name, size }) => ({ name, size, reason: 'type' }));

// What a paste or drop carries, as IR, plus image files still to read.
// HTML wins over files: Word and web pages put a picture of the selection
// next to the real markup. HTML that says nothing does not: a picture copied
// in Word is an address on its own disk, and the picture itself is the file. `plain` reads only text (Mod-Shift-V, code).
// `lostPictures` is how many pictures of the HTML could not be had, and `lists`
// how many items of its lists look different here, by what differs.
export function irFromDataTransfer(dt, { plain = false, fallbackText = '' } = {}) {
  const html = plain ? '' : dt?.getData?.('text/html') ?? '';
  const text = dt?.getData?.('text/plain') || fallbackText || '';
  const files = plain ? [] : imageFilesOf(dt);
  let lostPictures = 0;
  const lists = new Map();
  if (html) {
    const ir = parseClipboardHtml(html, undefined, {
      lang: editorLanguage(dt),
      onLostPicture: () => lostPictures++,
      onListChange: (what) => lists.set(what, (lists.get(what) ?? 0) + 1),
    });
    if (ir.some(hasContent) || (ir.length && !files.length)) return { ir, files: [], lostPictures, lists };
  }
  if (files.length) return { ir: [], files, lostPictures: 0 };
  if (!text && plain && dt?.getData?.('text/html')) {
    return { ir: plainTextToIR(irToText(parseClipboardHtml(dt.getData('text/html')))), files: [], lostPictures };
  }
  return { ir: plainTextToIR(text), files: [], lostPictures };
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

const imageBlock = (src, alt) => ({ kind: 0, inlines: [], image: { src, alt } });

// Alt text for an image file: what the user wrote, else its name.
export const altOf = (file, alt) => safeAlt(alt || String(file.name ?? '').replace(/\.[A-Za-z0-9]+$/, ''));

// A file can have the name of a picture and be none, or be damaged. Outside a
// browser there is nothing to ask.
async function checkImage(file) {
  if (typeof createImageBitmap === 'function') (await createImageBitmap(file)).close();
}

// Image files to image blocks. Files over `maxBytes`, of another type or
// unreadable come back in `rejected` for the caller to report. `alt` is for a
// single file.
export async function readImageFiles(files, { maxBytes = MAX_IMAGE_BYTES, alt = '' } = {}) {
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
    try {
      await checkImage(file);
      ir.push(imageBlock(await readAsDataUrl(file), altOf(file, files.length === 1 ? alt : '')));
    } catch {
      rejected.push({ name: file.name, size: file.size, reason: 'read' });
    }
  }
  return { ir, rejected };
}

// Image files to blocks whose address `addressOf(file)` gives, for a host
// that stores the files itself, so no size is too big here.
export function placeImageFiles(files, addressOf, { alt = '' } = {}) {
  const ir = [];
  const rejected = [];
  for (const file of files) {
    if (IMAGE_TYPES.test(file.type)) ir.push(imageBlock(addressOf(file), altOf(file, files.length === 1 ? alt : '')));
    else rejected.push({ name: file.name, size: file.size, reason: 'type' });
  }
  return { ir, rejected };
}

// The File in a data: URL of an image, or null.
export function fileOfDataUrl(src, name) {
  const m = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/i.exec(src);
  const type = m?.[1].toLowerCase();
  if (!m || !IMAGE_TYPES.test(type)) return null;
  try {
    const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
    return new File([bytes], `${name || 'image'}.${type.slice(6)}`, { type });
  } catch {
    return null;
  }
}

// An address for an image as the document can hold it, or null when it is
// not one a browser may load. A relative one is made absolute, since the text
// can be pasted elsewhere, and what would end the `![alt](src)` pattern early
// is escaped.
export function imageAddress(input, base) {
  if (typeof input !== 'string') return null;
  let v = input.trim();
  if (!v) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(v)) {
    try {
      v = new URL(v, base).href;
    } catch {
      return null;
    }
  }
  return safeImageUrl(imageUrl(v));
}
