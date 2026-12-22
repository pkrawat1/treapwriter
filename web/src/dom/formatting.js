// View-level formatting for the DOM view: the commands a toolbar calls, the
// keyboard shortcuts Word and Google Docs users expect, markdown-style
// autoformat while typing, and the pointer handling for task checkboxes
// and links. Everything here goes through DomView's public surface
// (command, toggleMark, getSelection, stickyMarks/stickyAttrs).
import { withUndoGroup } from '../undo-group.js';
import { BULLET, ORDERED, CODE, isListKind } from './model.js';
import { MARK_STRIKE, MARK_SUB, MARK_SUP, TASK, safeHref, trailingUrl } from './format.js';
import { MARK_CODE } from '../canvas/layout.js';
import {
  setBlockAttrIn, changeIndent, toggleList, allOfKind, toggleChecked, clearInline, setMarkAttrIn, autolinkAt,
} from './format-commands.js';
import { exitCode, overRanges } from './commands.js';
import { isMac } from './keymap.js';

// Runs a ctx-level format command over the selection, cell by cell when
// cells are selected, and keeps the selection where it was.
export function runFormat(view, fn, kind = 'format') {
  const done = view.command((ctx, from, to, sel) => (overRanges(ctx, view.selectionRanges(), fn) ? sel : null), kind);
  if (done) view.cells.rememberAfter();
  return done;
}

const EXCLUSIVE = { [MARK_SUB]: MARK_SUP, [MARK_SUP]: MARK_SUB };

// Bold, italic, strike, sub and sup. At a caret the mark is armed for the
// next typed text, and sub and sup disarm each other as the core's ranges do.
export function toggleMark(view, bit) {
  const done = view.toggleMark(bit);
  const other = EXCLUSIVE[bit];
  const { anchor, head } = view.getSelection();
  if (other && anchor === head && view.stickyMarks !== null && view.stickyMarks & bit) {
    view.stickyMarks &= ~other;
  }
  return done;
}

// Left is the default, so it is stored as no attribute at all.
export function setAlign(view, align) {
  runFormat(view, (ctx, from, to) => setBlockAttrIn(ctx, from, to, 'align', align === 'left' ? null : align), 'block');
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
  view.stickyAttrs = next;
  view.onSelectionChange(view.getSelection());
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
  view.command((ctx, from, to, sel) => (toggleChecked(ctx, head) ? sel : null), 'block');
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

// Docs and Word: Mod-Alt-1 to 3 for headings, Mod-Alt-0 for normal text. The
// digits are the block kinds.
const styleKeys = {};
for (const kind of [0, 1, 2, 3]) styleKeys[`Mod-Alt-${kind}`] = (view) => setBlockStyle(view, kind);

export const formatKeymap = {
  name: 'format-keymap',
  keymap: {
    'Mod-Shift-x': (view) => toggleMark(view, MARK_STRIKE),
    'Mod-.': (view) => toggleMark(view, MARK_SUP),
    'Mod-,': (view) => toggleMark(view, MARK_SUB),
    'Mod-\\': (view) => clearFormatting(view),
    ...alignKeys,
    ...listKeys,
    ...styleKeys,
    'Mod-]': (view) => indent(view, 1),
    'Mod-[': (view) => indent(view, -1),
    Tab: (view) => listTab(view, 1),
    'Shift-Tab': (view) => listTab(view, -1),
    'Mod-Enter': (view) => toggleTaskAtCaret(view) || leaveCode(view),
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
    { regex: /(?:^|[\s(<["'])(?:https?:\/\/|www\.|mailto:)[^\s<>"]+ $/i, apply: autolinkRule },
  ],
};

// --- pointer

// A task's checkbox is drawn in the item's left padding, so a press there
// toggles it without moving the caret, as in Docs.
export function taskMouseDown(view, e) {
  if (e.button !== 0 || view.readOnly) return false;
  const li = e.target?.closest?.('li[data-kind="14"]');
  if (!li || !li.wgRow || !view.root.contains(li)) return false;
  const style = view.doc.defaultView.getComputedStyle(li);
  const box = li.getBoundingClientRect();
  const pad = parseFloat(style.paddingLeft) || 0;
  const line = (parseFloat(style.fontSize) || 16) * 1.7;
  if (e.clientX - box.left >= pad || e.clientY - box.top > line) return false;
  e.preventDefault();
  const pos = li.wgRow.start;
  view.command((ctx, from, to, sel) => (toggleChecked(ctx, pos) ? sel : null), 'block');
  return true;
}

// Mod+click opens a link in a new tab; a plain click edits text as usual.
// In a read-only view a plain click opens it too. Left to the browser, that
// click would replace the page with the link's.
export function linkClick(view, e) {
  const mod = isMac() ? e.metaKey : e.ctrlKey;
  if (e.button !== 0 || !(mod || view.readOnly)) return false;
  const a = e.target?.closest?.('a[href]');
  if (!a || !view.root.contains(a)) return false;
  e.preventDefault();
  // The click that ends a drag over the link's text selects it.
  if (!mod && !view.doc.getSelection().isCollapsed) return true;
  const href = safeHref(a.getAttribute('href'));
  if (href) view.doc.defaultView.open(href, '_blank', 'noopener,noreferrer');
  return true;
}

// Autoformat never fires inside code, where "- " and "**" are content:
// not in a code block, and not when any of the matched text is inline code
// (`marks` is the OR of the mark bits on it).
export function rulesAllowed(leaf, marks = 0) {
  return leaf.kind !== CODE && !(marks & MARK_CODE);
}
