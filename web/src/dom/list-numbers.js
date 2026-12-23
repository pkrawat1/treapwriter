// Ordered list numbers as the DOM view's commands change them: restart,
// continue and start at from the context menu, and the items below one that
// stops being numbered.
import { ListNumbering } from '../list-numbering.js';
import { ORDERED, isListKind } from './model.js';
import { indentOf } from './format.js';
import { t } from './phrases.js';

const blockAt = (editor, idx) => (idx >= 0 && idx < editor.blockCount() ? editor.blocks(idx, idx + 1)[0] : null);

// The nearest block on one side that is at `level`, if it is an ordered item
// of the same list as block `idx`, as [its index, the block].
function sibling(editor, idx, level, step) {
  const { depth } = blockAt(editor, idx);
  for (let i = idx + step; ; i += step) {
    const block = blockAt(editor, i);
    if (!block || block.depth !== depth || !isListKind(block.kind)) return null;
    const other = indentOf(block.attrs);
    if (other > level) continue;
    return other === level && block.kind === ORDERED ? [i, block] : null;
  }
}

// The count as it stands before block `idx`, ready for an item at `level`.
export function numberingBefore(editor, idx, level) {
  const { depth } = blockAt(editor, idx);
  if (depth === 0) return new ListNumbering(editor.listsBefore(idx, 1 << level));
  // A table cell counts on its own, from where it opens.
  let from = idx;
  while (from > 0 && blockAt(editor, from - 1).depth >= depth) from--;
  const numbering = new ListNumbering();
  for (const b of editor.blocks(from, idx)) {
    if (isListKind(b.kind)) numbering.item(b.kind, indentOf(b.attrs), b.attrs?.start);
    else numbering.end();
  }
  return numbering;
}

// Called before ordered item `leaf` turns into something else: the items
// below keep their place in the count, as in Word and Docs.
export function keepNumbering({ editor, index, author, now }, leaf) {
  const level = indentOf(leaf.attrs);
  const start = blockAt(editor, leaf.idx).attrs?.start ?? null;
  const next = sibling(editor, leaf.idx, level, 1);
  // With no item above, the one below takes over where this one started.
  const carried = sibling(editor, leaf.idx, level, -1) ? 'continue' : start;
  if (next && carried && !next[1].attrs?.start) {
    const at = index.rowAt(next[0]).start;
    editor.setBlockAttr(at, at, 'start', carried, author, now());
  }
  if (start) editor.setBlockAttr(leaf.start, leaf.start, 'start', null, author, now());
}

// The block "Continue numbering" goes on: the last restart at or above item
// `idx` in its list, else the list's first item.
function listStart(editor, idx, level) {
  let at = [idx, blockAt(editor, idx)];
  while (!(Number(at[1].attrs?.start) > 0)) {
    const above = sibling(editor, at[0], level, -1);
    if (!above) break;
    at = above;
  }
  return at;
}

function setStart(view, idx, value) {
  return view.command((ctx, from, to, sel) => {
    const at = ctx.index.rowAt(idx).start;
    ctx.editor.setBlockAttr(at, at, 'start', value, ctx.author, ctx.now());
    return sel;
  }, 'block');
}

// The context menu's numbering entries for the ordered item under the
// caret, none elsewhere. `input` asks for a number before running.
export function listMenuActions(view) {
  view.getSelection();
  const leaf = view.index.leafAt(view.sel.head);
  if (view.readOnly || leaf?.kind !== ORDERED) return [];
  const { editor } = view;
  const level = indentOf(leaf.attrs);
  const number = numberingBefore(editor, leaf.idx, level).next(level, leaf.attrs.start);
  const [first, block] = listStart(editor, leaf.idx, level);
  const before = numberingBefore(editor, first, level);
  const continued = before.next(level, 'continue');
  return [
    {
      id: 'restart-numbering',
      label: t('list.restart'),
      disabled: number === 1,
      run: () => setStart(view, leaf.idx, '1'),
    },
    {
      id: 'continue-numbering',
      label: t('list.continue'),
      disabled: before.next(level, block.attrs?.start) === continued,
      run: () => setStart(view, first, before.startFor(level, continued)),
    },
    {
      id: 'start-at',
      label: t('list.startAt'),
      input: { label: t('list.startAtValue'), value: number, min: 1, max: 99999 },
      run: (value) => setStart(view, leaf.idx, String(value)),
    },
  ];
}
