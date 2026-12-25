// The `page` and `section` attributes in a document: what a Word file had
// around its text, which export/docx-page.js reads and writes.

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
  const tops = topBlocks(editor);
  editor.setBlockAttrAt(tops[0].idx, 'page', page, author, now());
  blocks.forEach(({ section }, i) => {
    if (section && tops[i]) editor.setBlockAttrAt(tops[i].idx, 'section', String(section), author, now());
  });
}

// The page the document came with, or null, and the section each of its
// `blocks` starts, on them.
export function getPage(editor, blocks) {
  const tops = topBlocks(editor);
  const page = tops.find((b) => b.attrs.page)?.attrs.page ?? null;
  if (page) tops.forEach(({ attrs }, i) => attrs.section && blocks[i] && (blocks[i].section = Number(attrs.section)));
  return page;
}

// Runs `edit(dropPage)`, which may take the document's first block out, and
// gives the page to the one that is first after it: in Word the pages stay
// when all the text is deleted. An edit that brings another document calls
// `dropPage`. Undo brings the first block back with what it had, so this is no
// step of its own.
export function keepingPage(editor, author, edit) {
  const pageOf = () => editor.blocks(0, 1)[0]?.attrs?.page;
  let page = pageOf();
  const result = edit(() => (page = null));
  if (page && !pageOf()) {
    editor.beginUntracked();
    try {
      editor.setBlockAttrAt(0, 'page', page, author, Date.now());
    } finally {
      editor.endUntracked();
    }
  }
  return result;
}
