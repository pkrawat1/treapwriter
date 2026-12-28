// View-level formatting for the DOM view: the commands a toolbar calls, the
// keyboard shortcuts Word and Google Docs users expect, markdown-style
// autoformat while typing, and the pointer handling for task checkboxes
// and links. Everything here goes through DomView's public surface
// (command, toggleMark, getSelection, stickyMarks/stickyAttrs).
import { withUndoGroup } from '../undo-group.js';
import { BULLET, ORDERED, CODE, isListKind } from './model.js';
import { MARK_STRIKE, MARK_SUB, MARK_SUP, TASK, trailingUrl, URL_STARTS } from './format.js';
import { MARK_CODE } from '../canvas/layout.js';
import {
  setAlignIn, changeIndent, toggleList, allOfKind, toggleChecked, clearInline, setMarkAttrIn, stepSizeIn, autolinkAt,
} from './format-commands.js';
import { insertPageBreak } from './breaks.js';
import { cycleCase } from './change-case.js';
import { applyFormat, copyFormat } from './copy-format.js';
import { exitCode, overRanges } from './commands.js';
import { isMac } from './keymap.js';
import { t } from './phrases.js';
import { followLink } from './places.js';
import { noteClick } from './note-marks.js';
import { SIZES } from './palettes.js';
import { createLeaf } from './render.js';
import { selectionBy } from './tree.js';

// Runs a ctx-level format command over the selection, cell by cell when
// cells are selected, and keeps the selection where it was.
export function runFormat(view, fn, kind = 'format') {
  const done = view.command((ctx, from, to, sel) => (overRanges(ctx, view.selectionRanges(), fn) ? sel : null), kind);
  if (done) view.cells.rememberAfter();
  return done;
}

export const EXCLUSIVE = { [MARK_SUB]: MARK_SUP, [MARK_SUP]: MARK_SUB };


export function setAlign(view, align) {
  runFormat(view, (ctx, from, to) => setAlignIn(ctx, from, to, align), 'block');
  return true;
}

export function indent(view, delta) {
  runFormat(view, (ctx, from, to) => changeIndent(ctx, from, to, delta), 'block');
  return true;
}

export function toggleListKind(view, kind) {
  // On or off for the whole selection, or cells that differ would swap.
  const { index } = view;
  const states = view.selectionRanges().map((r) => allOfKind({ index, whole: r.whole }, r.from, r.to, kind));
  const off = states.includes(true) && !states.includes(false);
  runFormat(view, (ctx, from, to) => toggleList(ctx, from, to, kind, off), 'block');
  return true;
}

export function setBlockStyle(view, kind) {
  view.setBlockKind(kind);
  return true;
}

// Text colour, highlight, font and size. Over a range it applies at once;
// at a caret it waits for the next typed text, as in Docs and Word.
export function setStyle(view, key, value) {
  if (view.readOnly) return false;
  const { anchor, head } = view.getSelection();
  if (anchor !== head) {
    runFormat(view, (ctx, from, to) => setMarkAttrIn(ctx, from, to, key, value));
    return true;
  }
  const next = { ...(view.stickyAttrs ?? view.editor.markAttrsAt(head)) };
  if (value === null) delete next[key];
  else next[key] = value;
  // What a suggestion made of the text here is not what the user chose.
  delete next[`was-${key}`];
  view.stickyAttrs = next;
  view.onSelectionChange(view.getSelection());
  return true;
}

// How large text of a kind of block is where nobody gave it a size, in points.
// The page's CSS says, and a block of that kind may be out of sight.
function sizesOfKinds(view) {
  const known = new Map();
  return (kind) => {
    if (!known.has(kind)) {
      const box = view.root.cloneNode(false);
      box.style.cssText += ';position:absolute;visibility:hidden';
      const leaf = createLeaf(view.doc, { kind, text: '', len: 0, spans: [], attrs: {} }, view);
      box.append(leaf);
      view.root.after(box);
      known.set(kind, parseFloat(view.doc.defaultView.getComputedStyle(leaf.querySelector('code') ?? leaf).fontSize) * 0.75);
      box.remove();
    }
    return known.get(kind);
  };
}

// Text gets the next larger (`by` 1) or smaller (-1) size of the toolbar's
// list, each stretch from the size it has, as in Word and Docs.
export function stepSize(view, by) {
  if (view.readOnly) return false;
  const sizeOf = sizesOfKinds(view);
  const list = by > 0 ? SIZES : [...SIZES].reverse();
  const next = (size, kind) => {
    const now = size === null ? sizeOf(kind) : parseFloat(size) * (size.endsWith('px') ? 0.75 : 1);
    return list.find((s) => (parseFloat(s) - now) * by > 0.01) ?? null;
  };
  const { anchor, head } = view.getSelection();
  if (anchor !== head) {
    runFormat(view, (ctx, from, to) => stepSizeIn(ctx, from, to, next));
    return true;
  }
  const leaf = view.index.leafAt(head);
  const size = leaf && next((view.stickyAttrs ?? view.editor.markAttrsAt(head)).size ?? null, leaf.kind);
  if (size) setStyle(view, 'size', size);
  return true;
}

export function clearFormatting(view) {
  if (view.readOnly) return false;
  const { anchor, head } = view.getSelection();
  if (anchor !== head) {
    runFormat(view, (ctx, from, to) => clearInline(ctx, from, to));
    return true;
  }
  const keep = view.editor.markAttrsAt(head).link;
  view.stickyMarks = 0;
  view.stickyAttrs = keep ? { link: keep } : {};
  view.onSelectionChange(view.getSelection());
  return true;
}

export function toggleTaskAtCaret(view) {
  const { head } = view.getSelection();
  const leaf = view.index.leafAt(head);
  if (!leaf || leaf.kind !== TASK) return false;
  const done = view.command((ctx, from, to, sel) => (toggleChecked(ctx, head) ? sel : null), 'block');
  if (done) view.announce(t(view.index.leafAt(head)?.attrs?.checked === 'true' ? 'editor.ticked' : 'editor.unticked'), { key: 'task' });
  return true;
}

export function leaveCode(view) {
  return view.command((ctx, from, to, sel) => exitCode(ctx, sel.head), 'block');
}

// Tab and Shift-Tab in a list nest and un-nest its items (all four
// editors). Outside lists they fall through to the table and tab handling.
// At level 0 Shift-Tab does nothing, as in Word and Docs, but still keeps
// focus in the editor.
function listTab(view, delta) {
  const { anchor, head } = view.getSelection();
  const from = Math.min(anchor, head);
  const to = Math.max(anchor, head);
  if (!view.index.blocksIn(from, to).some((r) => isListKind(r.kind))) return false;
  runFormat(view, (ctx, a, b) => changeIndent(ctx, a, b, delta, true), 'block');
  return true;
}

// Enter after a URL links it before the paragraph splits. Never consumes
// the key, and runs no command at all unless a URL ends at the caret.
function autolinkOnBreak(view) {
  const { anchor, head } = view.getSelection();
  if (anchor !== head) return false;
  const leaf = view.index.leafAt(head);
  if (!leaf || head <= leaf.start || !trailingUrl(leaf.text.slice(0, head - leaf.start))) return false;
  view.command((ctx, from, to, sel) => (autolinkAt(ctx, head) ? sel : null), 'format');
  return false;
}

const alignKeys = {};
for (const [key, align] of [['l', 'left'], ['e', 'center'], ['r', 'right'], ['j', 'justify']]) {
  // Word binds Mod-L/E/R/J, Docs binds the same with Shift; both work.
  alignKeys[`Mod-${key}`] = (view) => setAlign(view, align);
  alignKeys[`Mod-Shift-${key}`] = (view) => setAlign(view, align);
}

const listKeys = {};
// Docs: Mod-Shift-7 numbered, 8 bulleted, 9 checklist.
for (const [digit, kind] of [[7, ORDERED], [8, BULLET], [9, TASK]]) {
  listKeys[`Mod-Shift-${digit}`] = (view) => toggleListKind(view, kind);
}

// Docs and Word: Mod-Alt-1 to 3 for headings, Mod-Alt-0 for normal text. Docs
// goes on to 6. The digits are the block kinds.
const styleKeys = {};
for (const kind of [0, 1, 2, 3, 4, 5, 6]) styleKeys[`Mod-Alt-${kind}`] = (view) => setBlockStyle(view, kind);

// Docs and Word: Mod-Shift-> and Mod-Shift-<, which are Mod-Shift-. and
// Mod-Shift-, to a layout with other letters.
const sizeKeys = {};
for (const [keys, by] of [['>.', 1], ['<,', -1]]) {
  for (const key of keys) sizeKeys[`Mod-Shift-${key}`] = (view) => stepSize(view, by);
}

export const formatKeymap = {
  name: 'format-keymap',
  keymap: {
    'Mod-Shift-x': (view) => view.toggleMark(MARK_STRIKE),
    // Docs' own on Windows. On a Mac the three keys type a letter.
    'Alt-Shift-5': (view) => !isMac() && view.toggleMark(MARK_STRIKE),
    'Mod-.': (view) => view.toggleMark(MARK_SUP),
    'Mod-,': (view) => view.toggleMark(MARK_SUB),
    'Mod-\\': (view) => clearFormatting(view),
    // Docs' own.
    'Mod-Alt-c': (view) => copyFormat(view),
    'Mod-Alt-v': (view) => applyFormat(view),
    'Shift-F3': (view) => cycleCase(view),
    // Into the links of the table of contents that is selected.
    'Alt-Enter': (view) => view.contents.enter(),
    ...sizeKeys,
    ...alignKeys,
    ...listKeys,
    ...styleKeys,
    'Mod-]': (view) => indent(view, 1),
    'Mod-[': (view) => indent(view, -1),
    Tab: (view) => listTab(view, 1),
    'Shift-Tab': (view) => listTab(view, -1),
    'Mod-Enter': (view) => toggleTaskAtCaret(view) || leaveCode(view) || insertPageBreak(view),
    Enter: (view) => autolinkOnBreak(view),
    'Shift-Enter': (view) => autolinkOnBreak(view),
  },
};

// --- autoformat while typing

function convertLine(view, from, to, kind, attrs = {}) {
  const editor = view.editor;
  const author = view.authorId();
  const now = Date.now();
  withUndoGroup(editor, () => {
    editor.applyEdit(from, to, '', author, now);
    editor.setBlockKind(from, from, kind, author, now);
    for (const [k, v] of Object.entries(attrs)) editor.setBlockAttr(from, from, k, v, author, now);
  });
  view.setCaret(from);
  view.refresh();
  view.notifyChange('block');
}

function autolinkRule(view, match, from, to) {
  const ctx = { editor: view.editor, index: view.index, author: view.authorId(), now: () => Date.now() };
  if (autolinkAt(ctx, to - 1)) {
    view.refresh();
    view.notifyChange('format');
  } else {
    // Nothing changed, so no history entry may be recorded for it.
    view._ruleBefore = null;
  }
}

// Line-start shortcuts beyond block-input-rules.js ("- ", "1. ", "# ",
// "> "): "* " bullets and "[] " / "[x] " checklists as in Docs and
// Notion, plus linking a URL when a space follows it.
export const autoformatRules = {
  name: 'autoformat',
  inputRules: [
    { regex: /^\* $/, apply: (view, m, from, to) => convertLine(view, from, to, BULLET) },
    { regex: /^\[ ?\] $/, apply: (view, m, from, to) => convertLine(view, from, to, TASK) },
    { regex: /^\[[xX]\] $/, apply: (view, m, from, to) => convertLine(view, from, to, TASK, { checked: 'true' }) },
    { regex: new RegExp(`${URL_STARTS}[^\\s<>"]+ $`, 'iu'), apply: autolinkRule },
  ],
};

// --- pointer

// A task's checkbox is drawn in the item's left padding, so a press there
// toggles it without moving the caret, as in Docs.
export function taskMouseDown(view, e) {
  if (e.button !== 0 || view.readOnly) return false;
  const li = e.target?.closest?.('li[data-kind="14"]');
  if (!li || !li.tpwRow || !view.root.contains(li)) return false;
  const style = view.doc.defaultView.getComputedStyle(li);
  const box = li.getBoundingClientRect();
  const rtl = style.direction === 'rtl';
  const pad = parseFloat(rtl ? style.paddingRight : style.paddingLeft) || 0;
  const line = (parseFloat(style.fontSize) || 16) * 1.7;
  if ((rtl ? box.right - e.clientX : e.clientX - box.left) >= pad || e.clientY - box.top > line) return false;
  e.preventDefault();
  const pos = li.tpwRow.start;
  view.command((ctx, from, to, sel) => (toggleChecked(ctx, pos) ? sel : null), 'block');
  return true;
}

// Mod+click opens a link in a new tab; a plain click edits text as usual.
// In a read-only view a plain click opens it too. Left to the browser, that
// click would replace the page with the link's.
export function linkClick(view, e) {
  const mod = isMac() ? e.metaKey : e.ctrlKey;
  // The words of a table of contents cannot be edited, so any click is for the
  // link. The press selected the block, for a drag.
  if (noteClick(view, e)) {
    e.preventDefault();
    return true;
  }
  const entry = e.button === 0 && !e.shiftKey && e.target?.closest?.('.tpw-toc-link');
  if (entry) {
    e.preventDefault();
    view.contents.follow(entry);
    return true;
  }
  if (e.button !== 0 || !(mod || view.readOnly)) return false;
  const a = e.target?.closest?.('a[href]');
  if (!a || !view.root.contains(a)) return false;
  e.preventDefault();
  // The click that ends a drag over the link's text selects it. Any click on
  // a picture does.
  if (!mod && !selectionBy(view.root).isCollapsed && !a.querySelector('[data-tpw-atom]')) return true;
  followLink(view, a.getAttribute('href'));
  return true;
}

// Autoformat never fires inside code, where "- " and "**" are content:
// not in a code block, and not when any of the matched text is inline code
// (`marks` is the OR of the mark bits on it).
export function rulesAllowed(leaf, marks = 0) {
  return leaf.kind !== CODE && !(marks & MARK_CODE);
}
