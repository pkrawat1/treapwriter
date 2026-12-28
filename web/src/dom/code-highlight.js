// Syntax colours for JavaScript-like code blocks, as a decoration plugin.
// A listing is one block per line, so a comment or template string that runs
// over several lines is only seen by reading the lines together.
import { CODE } from './model.js';
import { tokenizeCode } from '../plugins/code-highlight.js';

const LANGS = new Set(['javascript', 'js', 'mjs', 'cjs', 'jsx', 'typescript', 'ts', 'mts', 'cts', 'tsx', 'json', 'json5', 'jsonc']);
// How far above the window the start of a listing is looked for. Past this
// the first line in reach is taken for one, which at worst colours the rest
// of a very long comment as code.
const LINES_ABOVE = 400;

const NAMES = {
  'tpw-code-kw': 'code-keyword',
  'tpw-code-str': 'code-string',
  'tpw-code-num': 'code-number',
  'tpw-code-com': 'code-comment',
};

const inListing = (row) => row.kind === CODE && LANGS.has(row.attrs.lang?.toLowerCase());

const sameListing = (a, b) => a.kind === CODE && a.attrs.lang === b.attrs.lang && a.depth === b.depth;

export function codeHighlight() {
  return {
    name: 'code-highlight',
    highlights: {
      'code-keyword': 'color:var(--tpw-code-keyword,#cf222e)',
      'code-string': 'color:var(--tpw-code-string,#0a3069)',
      'code-number': 'color:var(--tpw-code-number,#0550ae)',
      'code-comment': 'color:var(--tpw-code-comment,#59636e)',
    },
    decorate(view, { from, to }) {
      const blocks = view.textBlocks(from, to);
      if (!blocks.some(inListing)) return [];
      const out = [];
      for (let i = 0; i < blocks.length; i++) {
        if (!inListing(blocks[i])) continue;
        const lines = i === 0 ? linesAbove(view, blocks[0]) : [];
        const shown = lines.length;
        const first = blocks[i];
        for (; i < blocks.length && sameListing(blocks[i], first); i++) lines.push(blocks[i]);
        i--;
        paint(lines, shown, out);
      }
      return out;
    },
  };
}

// The lines of the listing `block` is in that come before it.
function linesAbove(view, block) {
  const rows = view.index.rowsBetween(Math.max(0, block.idx - LINES_ABOVE), block.idx);
  let i = rows.length;
  while (i > 0 && rows[i - 1].leaf && sameListing(rows[i - 1], block)) i--;
  return rows.slice(i).map((r) => ({ ...r, pos: r.start }));
}

// Colours lines[shown..]. A token over several lines becomes a piece on each.
function paint(lines, shown, out) {
  const starts = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.text.length + 1;
  }
  let i = shown;
  for (const { from, to, cls } of tokenizeCode(lines.map((l) => l.text).join('\n'))) {
    if (to <= starts[shown]) continue;
    while (i + 1 < lines.length && starts[i + 1] <= from) i++;
    for (let k = i; k < lines.length && starts[k] < to; k++) {
      const a = Math.max(from - starts[k], 0);
      const b = Math.min(to - starts[k], lines[k].text.length);
      if (a < b) out.push({ from: lines[k].pos + a, to: lines[k].pos + b, name: NAMES[cls] });
    }
  }
}
