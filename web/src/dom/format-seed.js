// A short section at the end of the DOM demo showing the formatting the
// toolbar applies: strike, sub and sup, a link, colours, a checklist,
// nested lists, alignment and a labelled code block.
import { fetchRows } from './model.js';
import { MARK_STRIKE, MARK_SUB, MARK_SUP, TASK } from './format.js';

const LINES = [
  [2, 'Formatting'],
  [0, 'Strike this, write H2O and E = mc2, follow a link, and use red text or a highlight.'],
  [TASK, 'Checked task', { checked: 'true' }],
  [TASK, 'Open task: click the box or press Mod+Enter'],
  [TASK, 'Nested task', { indent: '1' }],
  [10, 'Numbered item'],
  [10, 'Tab nests an item', { indent: '1' }],
  [10, 'Shift+Tab lifts it back', { indent: '1' }],
  [10, 'Back at the first level'],
  [0, 'A centred line', { align: 'center' }],
  [8, 'const answer = 42;', { lang: 'js' }],
  [0, ''],
];

export function seedFormatting(editor) {
  const end = editor.len();
  editor.applyEdit(end, end, `\n${LINES.map(([, t]) => t).join('\n')}`, 0, 0, 0);
  const leaves = fetchRows(editor, 0, editor.blockCount()).filter((r) => r.leaf).slice(-LINES.length);
  LINES.forEach(([kind, , attrs = {}], i) => {
    const at = leaves[i].start;
    if (kind) editor.setBlockKind(at, at, kind, 0, 0);
    for (const [k, v] of Object.entries(attrs)) editor.setBlockAttr(at, at, k, v, 0, 0);
  });
  const p = leaves[1];
  const mark = (word, bit, nth = 0, from = 0, len = word.length) => {
    let i = -1;
    for (let k = 0; k <= nth; k++) i = p.text.indexOf(word, i + 1);
    editor.toggleMark(p.start + i + from, p.start + i + from + len, bit, true, 0, 0);
  };
  mark('Strike this', MARK_STRIKE);
  mark('H2O', MARK_SUB, 0, 1, 1);
  mark('mc2', MARK_SUP, 0, 2, 1);
  const attr = (word, key, value) => {
    const i = p.text.indexOf(word);
    editor.setMarkAttr(p.start + i, p.start + i + word.length, key, value, 0, 0);
  };
  attr('a link', 'link', 'https://example.com');
  attr('red text', 'color', '#cc0000');
  attr('a highlight', 'highlight', '#fff2cc');
}
