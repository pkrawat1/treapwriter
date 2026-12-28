// Blanks for a letter or a form: [[name]] in the text, painted, put in with a
// key or a button, and filled in all at once. docs/plugins.md goes through it.
import { insertText } from '../../web/src/index.js';

const BLANK = /\[\[([^[\]]+)\]\]/g;
const ICON = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M5 3H2.5v10H5M11 3h2.5v10H11M5.5 10.5h5"/></svg>';

// Text that a suggestion deletes is still in the document, marked `del`.
function isStruck(view, idx, offset) {
  let end = 0;
  for (const [len, , , attrs] of view.editor.blocks(idx, idx + 1)[0].spans) {
    end += len;
    if (offset < end) return Boolean(attrs?.del);
  }
  return false;
}

function blanksIn(view, from, to) {
  return view.textBlocks(from, to).flatMap(({ idx, text, pos }) =>
    [...text.matchAll(BLANK)]
      .filter((m) => !isStruck(view, idx, m.index))
      .map((m) => ({ from: pos + m.index, to: pos + m.index + m[0].length, name: m[1] })));
}

// Makes the selected words the name of a blank, and selects the name.
export function insertBlank(view) {
  return view.command((ctx, from, to) => {
    const blocks = view.textBlocks(from, to);
    if (blocks.length !== 1) return false;
    const [{ text, pos }] = blocks;
    const name = text.slice(from - pos, to - pos).replace(/[[\]]/g, '') || 'name';
    const typed = insertText(ctx, from, to, `[[${name}]]`);
    if (!typed) return false;
    return { anchor: typed.head - 2 - name.length, head: typed.head - 2 };
  });
}

// Puts `values[name]` in the place of each [[name]], as one undo step.
export function fillBlanks(view, values) {
  return view.command((ctx) => {
    // From the last to the first, so that no edit moves the ones still to come.
    for (const { from, to, name } of blanksIn(view, 0, ctx.editor.len()).reverse()) {
      if (Object.hasOwn(values, name)) insertText(ctx, from, to, values[name]);
    }
  });
}

// Adds all of it to what createEditor returned. Returns what takes it out.
export function addBlanks(ed, { label = 'Insert a blank' } = {}) {
  const removePlugin = ed.view.use({
    name: 'blanks',
    keymap: { 'Mod-Shift-Alt-b': insertBlank },
    highlights: { blank: 'background-color: #ffe08a; color: #3d2c00' },
    decorate: (view, { from, to }) => blanksIn(view, from, to).map((b) => ({ from: b.from, to: b.to, name: 'blank' })),
  });
  const removeButton = ed.ui.toolbar?.addItem({ id: 'blank', group: 'insert', label, icon: ICON, run: insertBlank });
  return () => {
    removeButton?.();
    removePlugin();
  };
}
