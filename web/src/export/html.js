// IR to a standalone HTML document. The body is the clipboard serializer's
// markup, so a file opened in a browser and a paste into Word or Docs read
// the same structure; the head adds the page chrome and our generator marker,
// which makes a re-import keep fonts and sizes. It prints by the rules that
// export.css has for the editor, so a change there belongs here too.
import { irToHtml, escapeHtml, escapeAttr, TPW_MARKER } from '../clipboard-html.js';
import { isHeadingKind, H1, safeImageUrl, safeAlt } from '../clipboard-ir.js';
import { wordsOf } from '../notes.js';

const PAPER = '@page{margin:20mm 18mm}';
const CSS = `body{max-width:46rem;margin:2rem auto;padding:0 1rem;font:16px/1.55 Georgia,'Times New Roman',serif;color:#111}
pre{background:#f4f4f4;padding:.6rem .8rem;overflow:auto;font:14px/1.4 ui-monospace,Menlo,Consolas,monospace}
code{font-family:ui-monospace,Menlo,Consolas,monospace}
blockquote{margin:1em 0;padding-inline-start:1em;border-inline-start:3px solid #ccc;color:#444}
table{border-collapse:collapse;margin:1em 0}td p,th p,td ul,td ol{margin:0}th{background:#f1f3f4}img{max-width:100%}
ul[data-type=taskList]{list-style:none;padding-inline-start:1.5em}
li[data-type=taskItem]::before{content:'\\2610';display:inline-block;width:1.4em;margin-inline-start:-1.4em}
li[data-checked=true]::before{content:'\\2611'}
[role=doc-endnotes]{font-size:.86em}[role=doc-endnotes]>hr{width:33%;margin:2em auto .8em 0}[role=doc-endnotes] p{margin:.3em 0}
a[role=doc-noteref],a[role=doc-backlink]{text-decoration:none}
nav[data-tpw-toc] ul{list-style:none;margin:0;padding-inline-start:1.5em}nav[data-tpw-toc]>ul{margin:1em 0;padding:0}
@media print{body{max-width:none;margin:0;padding:0;font-size:11pt;color:#000;print-color-adjust:exact;-webkit-print-color-adjust:exact}
h1,h2,h3,h4,h5,h6{break-after:avoid}p,li{orphans:2;widows:2}img,tr,blockquote{break-inside:avoid}
img{max-height:96vh;object-fit:contain}pre{white-space:pre-wrap;overflow:visible;overflow-wrap:anywhere}td,th{overflow-wrap:anywhere}
tr:has(>[rowspan]){break-inside:auto}tr:has(>[rowspan])>:not([rowspan]){break-inside:avoid}
table:has(tr>:nth-child(16)) :is(td,th){padding-inline:2px!important}table:has(tr>:nth-child(32)) :is(td,th){padding-inline:1px!important;font-size:6pt}}`;

export const documentTitle = (blocks) => titleOf(blocks) || 'Document';

export function titleOf(blocks) {
  for (const b of blocks) {
    if (b.image || !isHeadingKind(b.kind) || b.kind > H1 + 1) continue;
    const t = b.inlines.map((r) => wordsOf(r.text, r.attrs)).join('').replace(/\s+/g, ' ').trim();
    if (t) return t;
  }
  return '';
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

// `lang` is the language of the text, for the voice that reads it out, the
// fonts of Chinese and Japanese and the offer to translate. Without one the
// page says nothing: a wrong one is worse than none. `paper` are the @page rules
// of its page setup (page-setup.js), in the place of the usual ones.
export function irToHtmlDocument(rawBlocks, { title = documentTitle(rawBlocks), lang = '', paper = PAPER } = {}) {
  const blocks = withAltForUnsafeImages(rawBlocks);
  return `<!doctype html>\n<html${lang ? ` lang="${escapeAttr(lang)}"` : ''}><head><meta charset="utf-8">${TPW_MARKER}<title>${escapeHtml(title)}</title><style>${CSS}
${paper}</style></head><body>\n${irToHtml(blocks)}\n</body></html>\n`;
}
