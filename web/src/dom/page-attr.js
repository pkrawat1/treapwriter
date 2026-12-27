// The `page` and `section` attributes in a document: what a Word file had
// around its text, which export/docx-page.js reads and writes.

import { noteId } from '../notes.js';

// The blocks next to each other at the top level, by their index.
function topBlocks(editor) {
  const out = [];
  const count = editor.blockCount();
  for (let from = 0; from < count; from += 1024) {
    editor.blocks(from, Math.min(count, from + 1024)).forEach((b, i) => b.depth === 0 && out.push({ idx: from + i, attrs: b.attrs ?? {} }));
  }
  return out;
}

// Keeps `page` with the document, whose blocks came from `blocks`.
export function setPage({ editor, author, now }, page, blocks) {
  if (!page) return;
  editor.setPage(page, author, now());
  const tops = topBlocks(editor);
  blocks.forEach(({ section }, i) => {
    if (section && tops[i]) editor.setBlockAttrAt(tops[i].idx, 'section', String(section), author, now());
  });
}

// The page the document came with, or null, and the section each of its
// `blocks` starts, on them.
export function getPage(editor, blocks) {
  const page = editor.page() ?? null;
  if (page) {
    // The notes are at the end of `blocks`, wherever they are in the document.
    const ids = new Set(blocks.map((b) => noteId(b.attrs)).filter(Boolean));
    const body = blocks.filter((b) => !noteId(b.attrs));
    topBlocks(editor).filter(({ attrs }) => !ids.has(noteId(attrs))).forEach(({ attrs }, i) => attrs.section && body[i] && (body[i].section = Number(attrs.section)));
  }
  return page;
}

// Runs `edit(dropPage)`, which may take out the block that the page is on. In
// Word the pages stay when all the text is deleted, so another block has it
// then. An edit that brings another document calls `dropPage` first.
export function keepingPage(editor, author, edit) {
  try {
    return edit(() => editor.setPage(null, author, Date.now()));
  } finally {
    editor.keepPage(author, Date.now());
  }
}
