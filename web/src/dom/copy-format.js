// Copy formatting: takes how the text at the caret or selection looks and puts
// that on other text. With the keys it is two steps, copy and apply. The
// toolbar button puts it on the next selection the writer makes, and after a
// double click on every one until Escape or another press.
import { withUndoGroup } from '../undo-group.js';
import { MARK_BITS } from '../format-attrs.js';
import { internals, selectedBlocks, setLeafKind } from './commands.js';
import { formatting, setBlockFormat, setTextFormat, textFormat } from './format-changes.js';
import { STYLE_KEYS } from './format-commands.js';
import { runFormat } from './formatting.js';
import { imeKey } from './keymap.js';
import { t } from './phrases.js';

// What a link, a comment or a suggestion says is about its own text and not
// how that looks, and so are the direction and the number of a paragraph.
const TEXT_KEYS = [...Object.keys(MARK_BITS), ...STYLE_KEYS];
const BLOCK_KEYS = ['align', 'indent', 'lineheight', 'spacebefore', 'spaceafter'];

const stateOf = new WeakMap();
const state = (view) => stateOf.get(view) ?? stateOf.set(view, { copied: null, armed: null }).get(view);

const lookOf = (marks, attrs) => new Map(TEXT_KEYS.map((key) => [key, textFormat(key, marks, attrs)]));

// The format of the first character in `ranges`, null where there is none.
function firstLook(index, ranges) {
  for (const { from, to } of ranges) {
    for (const row of index.leavesIn(from, to)) {
      let off = row.start;
      for (const [len, , marks, attrs] of row.atom ? [] : row.spans) {
        const [a, b] = [Math.max(off, from), Math.min(off + len, to, row.start + row.len)];
        if (b > a) return lookOf(marks, attrs);
        off += len;
      }
    }
  }
  return null;
}

// { text, block } for what is selected, `block` only where that is whole
// paragraphs. Null where only pictures and the like are.
function take(view) {
  const { anchor, head } = view.getSelection();
  const { index } = view;
  const ranges = view.selectionRanges();
  if (anchor === head && !view.cells.active) {
    const leaf = index.leafAt(head);
    if (!leaf || leaf.atom) return null;
    const { marks, attrs } = internals.caretFormat(leaf, head);
    return { text: lookOf(view.stickyMarks ?? marks, view.stickyAttrs ?? attrs), block: null };
  }
  const blocks = ranges.flatMap((r) => selectedBlocks({ index, whole: r.whole }, r.from, r.to).map((row) => ({ row, r })));
  const first = blocks.find(({ row }) => !row.atom)?.row;
  if (!first) return null;
  const whole = blocks.every(({ row, r }) => r.whole || (r.from <= row.start && r.to >= row.start + row.len));
  const block = whole ? { kind: String(first.kind), ...Object.fromEntries(BLOCK_KEYS.map((key) => [key, first.attrs[key] ?? null])) } : null;
  return { text: firstLook(index, ranges) ?? lookOf(0, null), block };
}

function differs(index, from, to, key, value) {
  return index.leavesIn(from, to).some((row) => {
    let off = row.start;
    return !row.atom && row.spans.some(([len, , marks, attrs]) => {
      const inside = Math.min(off + len, to, row.start + row.len) > Math.max(off, from);
      off += len;
      return inside && textFormat(key, marks, attrs) !== value;
    });
  });
}

function put(ctx, from, to, { text, block }) {
  let changed = false;
  ctx = formatting(ctx, [{ from, to, whole: ctx.whole }]);
  const rows = () => selectedBlocks(ctx, from, to).filter((r) => !r.atom);
  withUndoGroup(ctx.editor, () => {
    for (const r of block ? rows() : []) {
      if (String(r.kind) === block.kind) continue;
      setLeafKind(ctx, r, Number(block.kind));
      changed = true;
    }
    for (const key of block ? BLOCK_KEYS : []) changed = setBlockFormat(ctx, rows(), key, () => block[key]) || changed;
    // Off before on: subscript that goes on takes superscript off.
    for (const [key, value] of [...text].sort(([, a], [, b]) => (a !== null) - (b !== null))) {
      if (from === to || !differs(ctx.index, from, to, key, value)) continue;
      setTextFormat(ctx, from, to, key, value);
      changed = true;
    }
  });
  return changed;
}

function putOn(view, format) {
  const { anchor, head } = view.getSelection();
  const done = runFormat(view, (ctx, from, to) => put(ctx, from, to, format), format.block ? 'block' : 'format');
  if (anchor !== head || view.cells.active) return done;
  // At a caret it waits for the next typed text, as a colour picked there does.
  const { link } = view.editor.markAttrsAt(view.sel.head);
  let marks = 0;
  const attrs = link ? { link } : {};
  for (const [key, value] of format.text) {
    if (value !== null && MARK_BITS[key]) marks |= MARK_BITS[key];
    else if (value !== null) attrs[key] = value;
  }
  view.stickyMarks = marks;
  view.stickyAttrs = attrs;
  view.onSelectionChange(view.getSelection());
  return true;
}

// Takes the format at the caret or selection for applyFormat().
export function copyFormat(view) {
  if (view.readOnly) return false;
  const format = take(view);
  if (!format) return false;
  state(view).copied = format;
  view.announce(t('format.copied'), { key: 'copy-format' });
  return true;
}

// Puts the format copyFormat() took on the selection. False where none was.
export function applyFormat(view) {
  const { copied } = state(view);
  if (view.readOnly || !copied) return false;
  putOn(view, copied);
  view.announce(t('format.applied'), { key: 'copy-format' });
  return true;
}

// --- the button

function disarm(view) {
  const s = state(view);
  s.armed?.abort.abort();
  s.armed = null;
}

function stop(view) {
  disarm(view);
  view.announce(t('format.stopped'), { key: 'copy-format' });
  view.onSelectionChange(view.getSelection());
}

function arm(view, stays) {
  const format = take(view);
  disarm(view);
  if (!format) return;
  const abort = new AbortController();
  const { signal } = abort;
  const armed = { abort };
  state(view).armed = armed;
  state(view).copied = format;
  const at = () => {
    const { anchor, head } = view.getSelection();
    return `${anchor} ${head} ${view.cells.active}`;
  };
  let was = at();
  let step = view.editor.undoStep();
  let pressed = false;
  // Undo selects what it changed, and the writer did not choose that text.
  const edited = () => {
    const now = view.editor.undoStep();
    if (now === step) return false;
    step = now;
    was = at();
    return true;
  };
  const finish = () => {
    if (state(view).armed !== armed) return;
    const { anchor, head } = view.getSelection();
    if (at() === was || (anchor === head && !view.cells.active)) return;
    if (!stays) disarm(view);
    putOn(view, format);
    was = at();
    step = view.editor.undoStep();
    view.announce(t('format.applied'), { key: 'copy-format' });
    if (!stays) view.onSelectionChange(view.getSelection());
  };
  const { doc, root } = view;
  root.classList.add('tpw-copying-format');
  signal.addEventListener('abort', () => root.classList.remove('tpw-copying-format'));
  root.addEventListener('mousedown', (e) => {
    pressed = e.button === 0;
    // The same text pressed on again is a new selection.
    was = null;
  }, { capture: true, signal });
  doc.addEventListener('mouseup', () => {
    // The browser settles what a click selects after this event.
    if (pressed) setTimeout(finish);
    pressed = false;
  }, { signal });
  // A selection made with the keys is done when the hand lets go of Shift, or
  // of Mod after Mod+A.
  doc.addEventListener('keyup', (e) => {
    if (['Shift', 'Control', 'Meta'].includes(e.key) && !e.shiftKey && view.hasFocus() && !edited()) finish();
  }, { signal });
  doc.addEventListener('keydown', (e) => {
    edited();
    if (e.key !== 'Escape' || imeKey(e)) return;
    e.preventDefault();
    e.stopPropagation();
    stop(view);
  }, { capture: true, signal });
  view.announce(t(stays ? 'format.armedOn' : 'format.armed'), { key: 'copy-format' });
}

const ICON = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2.5h8.5v3.5H3zM11.5 4.2h2v3.6H8v2M6.8 9.8h2.4v4H6.8z"/></svg>';

export function addCopyFormatItem(toolbar) {
  const id = 'copy-format';
  toolbar.addItem({
    id,
    group: 'reuse',
    label: t('format.copy'),
    title: t('format.copyTitle'),
    icon: ICON,
    pressedTwice: true,
    isActive: (view) => Boolean(state(view).armed),
    isEnabled: (view, now) => now.text || Boolean(state(view).armed),
    run: (view) => (state(view).armed ? stop(view) : arm(view, false)),
  });
  // Its two clicks have switched it on and off again.
  toolbar.buttons[id].addEventListener('dblclick', () => {
    const { view } = toolbar;
    if (!view || view.readOnly) return;
    arm(view, true);
    toolbar.update();
  });
}

// Nothing of it may outlive the view or work in a locked one.
export const copyFormatButton = {
  name: 'copy-format',
  readOnlyChanged: (view, on) => on && disarm(view),
  destroy: disarm,
};
