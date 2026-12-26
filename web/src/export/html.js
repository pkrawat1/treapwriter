// IR to a standalone HTML document. The body is the clipboard serializer's
// markup, so a file opened in a browser and a paste into Word or Docs read
// the same structure; the head adds the page chrome and our generator marker,
// which makes a re-import keep fonts and sizes.
import { irToHtml, escapeHtml, WG_MARKER } from '../clipboard-html.js';
import { isHeadingKind, H1, safeImageUrl, safeAlt } from '../clipboard-ir.js';

const CSS = `body{max-width:46rem;margin:2rem auto;padding:0 1rem;font:16px/1.55 Georgia,'Times New Roman',serif;color:#111}
pre{background:#f4f4f4;padding:.6rem .8rem;overflow:auto;font:14px/1.4 ui-monospace,Menlo,Consolas,monospace}
code{font-family:ui-monospace,Menlo,Consolas,monospace}
blockquote{margin:1em 0;padding-inline-start:1em;border-inline-start:3px solid #ccc;color:#444}
table{border-collapse:collapse;margin:1em 0}td p,th p,td ul,td ol{margin:0}th{background:#f1f3f4}img{max-width:100%}
ul[data-type=taskList]{list-style:none;padding-inline-start:1.5em}
li[data-type=taskItem]::before{content:'\\2610';display:inline-block;width:1.4em;margin-inline-start:-1.4em}
li[data-checked=true]::before{content:'\\2611'}
@media print{h1,h2,h3,h4,h5,h6{break-after:avoid}img,tr{break-inside:avoid}}`;

export function documentTitle(blocks) {
  for (const b of blocks) {
    if (b.image || !isHeadingKind(b.kind) || b.kind > H1 + 1) continue;
    const t = b.inlines.map((r) => r.text).join('').replace(/\s+/g, ' ').trim();
    if (t) return t;
  }
  return 'Document';
}

// The serializer drops an image whose address is not safe to paste (SVG, a
// file: path). A document should say a picture was there, so those become a
// line of alt text.
function withAltForUnsafeImages(blocks) {
  return blocks.map((b) => {
    if (b.table) {
      return { ...b, table: { ...b.table, rows: b.table.rows.map((row) => row.map((c) => ({ ...c, blocks: withAltForUnsafeImages(c.blocks) }))) } };
    }
    if (!b.image || safeImageUrl(b.image.src)) return b;
    const alt = safeAlt(b.image.alt);
    const { link } = b.image;
    return { kind: 0, inlines: [{ text: alt ? `[image: ${alt}]` : '[image]', marks: 2, ...(link && { attrs: { link } }) }] };
  });
}

export function irToHtmlDocument(rawBlocks, { title = documentTitle(rawBlocks) } = {}) {
  const blocks = withAltForUnsafeImages(rawBlocks);
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8">${WG_MARKER}<title>${escapeHtml(title)}</title><style>${CSS}</style></head><body>\n${irToHtml(blocks)}\n</body></html>\n`;
}
