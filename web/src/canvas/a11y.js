// Semantic HTML for the off-screen screen-reader mirror (spec §6): canvas
// pixels are invisible to AT, so the visible window is mirrored as real
// elements. This replaces canvas-editor's announcer-only approach with actual
// structure. Table entries are linearized (label-annotated <p>s) rather than
// rebuilt as a real <table> — matching the stacked-parity rendering; a proper
// table mirror rides the future 2D-grid lane.
import { H1, H6, QUOTE, CODE, BULLET, ORDERED, TABLE, ROW, CELL, isCellDuplicate } from './layout.js';

function esc(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function mirrorMarkup(entries) {
  let out = '';
  let openList = null; // 'ul' | 'ol' | null
  let prev = null;
  for (const entry of entries) {
    const skip = isCellDuplicate(prev, entry);
    prev = entry;
    if (skip) continue;
    const wantList = entry.kind === BULLET ? 'ul' : entry.kind === ORDERED ? 'ol' : null;
    if (openList && openList !== wantList) {
      out += `</${openList}>`;
      openList = null;
    }
    if (wantList) {
      if (!openList) {
        out += `<${wantList}>`;
        openList = wantList;
      }
      out += `<li>${esc(entry.text)}</li>`;
    } else if (entry.kind >= H1 && entry.kind <= H6) {
      out += `<h${entry.kind}>${esc(entry.text)}</h${entry.kind}>`;
    } else if (entry.kind === QUOTE) {
      out += `<blockquote>${esc(entry.text)}</blockquote>`;
    } else if (entry.kind === CODE) {
      out += `<pre>${esc(entry.text)}</pre>`;
    } else if (entry.kind === TABLE) {
      out += '<p aria-label="table">table</p>';
    } else if (entry.kind === ROW) {
      out += '<p aria-label="table row">row</p>';
    } else if (entry.kind === CELL) {
      out += `<p aria-label="table cell">${esc(entry.text)}</p>`;
    } else {
      out += `<p>${esc(entry.text)}</p>`;
    }
  }
  if (openList) out += `</${openList}>`;
  return out;
}
