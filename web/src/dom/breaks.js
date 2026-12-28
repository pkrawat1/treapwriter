// Page breaks, horizontal lines and tables of contents: the commands, the toolbar menu and the
// line that three hyphens make. How the document keeps them is in
// clipboard-ir.js.
import { breakOf, cleanBlockAttrs, PAGE_BREAK, RULE, contentsText } from '../clipboard-ir.js';
import { pasteIR } from '../clipboard-paste.js';
import { PARAGRAPH, noteOf } from './model.js';
import { canInsertFootnote, insertFootnote } from './note-marks.js';
import { openPageSetup } from './page-setup-ui.js';
import { t } from './phrases.js';

const asBlock = (text) => ({ kind: PARAGRAPH, inlines: [{ text, marks: 0 }] });

// A page does not end inside a table or a note, as in Word, and a cell of the mock core
// has room for one line of text and nothing else.
const fits = (index, leaf, text) => leaf && !noteOf(leaf) && (index.cellOf(leaf) === -1 || (text !== PAGE_BREAK && index.model !== 'newline'));

// Whether the block `b` of a copy may go into the block `leaf`.
export const breakFits = (index, leaf, b) => !breakOf(b) || fits(index, leaf, breakOf(b) === 'page-break' ? PAGE_BREAK : RULE);

const canInsert = (view, text) => !view.cells.active && fits(view.index, view.index.leafAt(view.sel.head), text);

// Puts the break `text` over [from, to) and the caret behind it: in the block
// that follows, or a new one where none can be typed in or `fresh` asks for it.
function insertAt(ctx, from, to, text, fresh = false) {
  const { index } = ctx;
  let leaf = index.leafAt(to);
  // A selected picture stays, and the break goes behind it.
  if (leaf?.atom && from === leaf.start && to >= leaf.start + leaf.len) from = to;
  leaf = index.leafAt(to);
  if (!leaf) return null;
  const next = index.nextLeaf(leaf);
  const open = next && !next.atom && index.together(next, leaf);
  const ends = to >= leaf.start + leaf.len;
  const ir = [asBlock(text)];
  if (ends && (fresh || !open)) {
    const { align, dir, lineheight } = (leaf.kind === PARAGRAPH && !leaf.atom && cleanBlockAttrs(leaf.attrs)) || {};
    ir.push({ kind: PARAGRAPH, inlines: [], attrs: { ...(align && { align }), ...(dir && { dir }), ...(lineheight && { lineheight }) } });
  }
  const sel = pasteIR(ctx, from, to, ir);
  if (!sel) return null;
  const at = index.leafAt(sel.head);
  const after = at?.atom ? index.nextLeaf(at) : null;
  return after && !after.atom ? { anchor: after.start, head: after.start } : sel;
}

function insertBreak(view, text, said) {
  view.getSelection();
  if (!canInsert(view, text)) return false;
  const done = view.command((ctx, from, to) => insertAt(ctx, from, to, text), 'block');
  if (done) view.announce(t(said), { key: 'break' });
  return done;
}

export const insertPageBreak = (view) => insertBreak(view, PAGE_BREAK, 'break.pageAdded');
export const insertLine = (view) => insertBreak(view, RULE, 'break.lineAdded');
export const insertContents = (view) => insertBreak(view, contentsText(), 'toc.added');

export const breakRules = {
  name: 'break-rules',
  inputRules: [{
    regex: /^---$/,
    enter: true,
    suggests: true,
    apply(view, match, from, to) {
      const leaf = view.index.leafAt(from);
      if (leaf.kind !== PARAGRAPH || leaf.len !== to - leaf.start || !fits(view.index, leaf, RULE)) return;
      view.command((ctx) => insertAt(ctx, from, to, RULE, true), 'block');
    },
  }],
};

const ICON = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 5V2h9v3M3.5 11v3h9v-3M1.5 8h2M6.8 8h2.4M12.5 8h2"/></svg>';

// `symbols` is the picker of special characters and `outline` the panel, for a
// page that has them. The outline has no button of its own, since the row is
// full, and it opens in a locked text too.
export function addBreakItems(toolbar, { symbols = null, outline = null, versions = null } = {}) {
  const puts = (id, label, run, text) => ({ id, label, run, isEnabled: (view) => !view.readOnly && canInsert(view, text) });
  toolbar.addItem({
    id: 'break',
    group: 'break',
    label: t(versions ? 'break.menuVersions' : outline ? 'break.menuOutline' : 'break.menu'),
    icon: ICON,
    whenLocked: Boolean(outline || versions),
    menu: () => [
      puts('page-break', t('break.page'), insertPageBreak, PAGE_BREAK),
      puts('line', t('break.line'), insertLine, RULE),
      puts('contents', t('toc.label'), insertContents, contentsText()),
      { id: 'footnote', label: t('note.insert'), run: insertFootnote, isEnabled: canInsertFootnote },
      { id: 'page-setup', label: t('page.menu'), run: openPageSetup, isEnabled: (view) => !view.readOnly },
      ...(symbols ? [{ id: 'symbol', label: t('symbols.menu'), run: () => symbols.open(), isEnabled: (view) => !view.readOnly }] : []),
      ...(outline ? [{ id: 'outline', label: t('outline.label'), run: () => outline.toggle({ focus: true }), isActive: () => outline.isOpen }] : []),
      ...(versions ? [{ id: 'versions', label: t('versions.menu'), run: () => versions.toggle({ focus: true }), isActive: () => versions.isOpen }] : []),
    ],
  });
}
