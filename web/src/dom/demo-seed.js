// The document dom.html opens with. On its own, away from the page's wiring,
// so node tests can build the same document.
import { seedFormatting } from './format-seed.js';
import { ModelIndex, fetchRows, PARAGRAPH } from './model.js';
import { buildSeed } from '../seed.js';
import { findFreshTable, emptyCellInsertPos } from '../plugins/table-ops.js';
import { SAMPLE_IMAGE_LINE } from '../plugins/image-widget.js';
import { MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE, MARK_CODE } from '../canvas/layout.js';

const SEED_LINES = [
  [1, 'Treapwriter DOM view'],
  [0, 'This page edits real DOM text over the Rust core. Some words are bold, some italic, some underlined and some are code.'],
  [2, 'Lists'],
  [9, 'Bullets group into one list'],
  [9, 'Enter continues the list, Enter on an empty item leaves it'],
  [10, 'Numbered items count themselves'],
  [10, 'Backspace at the start of an item lifts it out'],
  [7, 'A quote line. Spellcheck, IME and find-in-page are the browser\'s own.'],
  [0, ''],
];

// Seeds headings, marks and lists, then seed.js adds the table, math,
// image and code samples the canvas demo shows.
export function seed(editor) {
  editor.load(SEED_LINES.map(([, t]) => t).join('\n'), 0);
  const index = new ModelIndex(editor);
  const leaves = fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf);
  SEED_LINES.forEach(([kind], i) => {
    if (kind !== PARAGRAPH) editor.setBlockKind(leaves[i].start, leaves[i].start, kind, 0, 0);
  });
  const p = leaves[1];
  for (const [word, bit] of [['bold', MARK_BOLD], ['italic', MARK_ITALIC], ['underlined', MARK_UNDERLINE], ['code', MARK_CODE]]) {
    const at = p.text.indexOf(word);
    editor.toggleMark(p.start + at, p.start + at + word.length, bit, true, 0, 0);
  }
  buildSeed(editor, { findFreshTable, emptyCellInsertPos, imageLine: SAMPLE_IMAGE_LINE });
  const end = editor.len();
  editor.applyEdit(end, end, '\nType anywhere. Tab and Shift+Tab move between table cells.', 0, 0, 0);
  const last = index.lastLeaf();
  if (last.kind !== PARAGRAPH) editor.setBlockKind(last.start, last.start, PARAGRAPH, 0, 0);
  // Opt-in, so tests that count the seed's headings and lists stay put.
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('sample') === 'formatting') seedFormatting(editor);
  // The seed is built with ordinary edits, and undo must not take it apart.
  editor.clearHistory();
  return editor;
}
