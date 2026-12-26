// Text that a suggestion moved, for a .docx. The editor keeps a move as what it
// does to the text, struck here and added there. Word has a name for the two
// together, w:moveFrom and w:moveTo, shows them as moved and answers them as one.
import { suggestionValid } from '../format-attrs.js';

// Words at least this many are the same words, whenever they were put in: a
// sentence that was cut and pasted is a move too, as in Word. Fewer can be by
// chance, unless they went and came in the same moment, as with the mouse.
const WORDS = 3;

const partsOf = (value) => value.split(':');

// The stretches of the document in which every run has one suggestion, as
// { op, value, text, blocks, before }: those of each suggestion that has one
// only. `before` is the stretch right in front of it.
function stretches(all) {
  const byValue = new Map();
  const relinked = new Set();
  const walk = (blocks) => {
    let last = null;
    blocks.forEach((b, i) => {
      if (b.table) for (const row of b.table.rows) for (const cell of row) walk(cell.blocks);
      if (b.table || b.image) last = null;
      for (const { text, attrs } of b.inlines ?? []) {
        if (!text) continue;
        const link = attrs?.['was-link'];
        if (link) relinked.add(partsOf(link).slice(0, 3).join(':'));
        const ops = ['del', 'ins'].filter((op) => attrs?.[op]);
        const [op] = ops;
        const value = attrs?.[op];
        if (last && last.op === op && last.value === value && ops.length === 1) {
          last.text += '\n'.repeat(i - last.at) + text;
          last.at = i;
          last.blocks.add(b);
          continue;
        }
        const before = last?.at === i ? last : null;
        last = ops.length === 1 ? { op, value, text, at: i, blocks: new Set([b]), before } : null;
        for (const o of ops) {
          const key = `${o} ${attrs[o]}`;
          byValue.set(key, byValue.has(key) ? null : last);
        }
      }
    });
  };
  walk(all);
  return [...byValue.values()].filter((s) => s && s.text.trim() && suggestionValid(s.value) && !relinked.has(s.value));
}

// The moves in the document `blocks`, as a Map from `<op> <suggestion>` to
// { name, blocks }: what both ends are called and the blocks one is in. Only
// text that is all there on both sides is one, or an answer to the move would
// bring back or take away something else.
export function findMoves(blocks) {
  const out = new Map();
  const found = stretches(blocks);
  const gone = new Map();
  for (const s of found) if (s.op === 'del') gone.set(s.text, [...(gone.get(s.text) ?? []), s]);
  for (const to of found) {
    if (to.op !== 'ins') continue;
    const [, author, time] = partsOf(to.value);
    const same = to.text.trim().split(/\s+/).length >= WORDS;
    const near = (from) => from.before === to || to.before === from;
    const those = (gone.get(to.text) ?? []).filter((from) => partsOf(from.value)[1] === author && !near(from) && !out.has(`del ${from.value}`));
    const from = those.find((s) => partsOf(s.value)[2] === time) ?? (same ? those[0] : null);
    if (!from) continue;
    const name = `move${out.size / 2 + 1}`;
    for (const { op, value, blocks: its } of [from, to]) out.set(`${op} ${value}`, { name, blocks: its });
  }
  return out;
}
