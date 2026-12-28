// Example plugin (v0.2 blocks): completing a recognized line-start markdown
// prefix converts the current line to the matching block kind and removes the
// prefix text — e.g. "# " -> heading 1 on an now-empty line.
//
// Structured exactly like markdown-input-rules.js: rule matching is factored
// out as a pure, DOM-free function (matchBlockRule) so it is unit-testable
// directly against a fake `view` — no EditorView/DOM required, only
// `{ editor, refresh(), setCaret(), notifyChange(), authorId() }`, which the
// real TpwEditor mock already satisfies for `.editor`.
import { withUndoGroup } from '../undo-group.js';
import { numberingBefore } from '../dom/list-numbers.js';

// Block kinds (u8) — frozen contract, mirrors crates/treapwriter-core/src/block.rs.
// Duplicated (not imported from mock-editor.js) for the same backend-agnostic
// reason view.js duplicates the Marks bitflags: this plugin must work
// whichever backend (mock or real wasm) is active.
const H1 = 1;
const H2 = 2;
const H3 = 3;
const H4 = 4;
const H5 = 5;
const H6 = 6;
const QUOTE = 7;
const CODE = 8;
const BULLET = 9;
const ORDERED = 10;

// Each pattern is anchored at BOTH ends (^...$), so it only matches once the
// typed text up to the caret is EXACTLY the prefix — never mid-line (the "^"),
// and never a still-ambiguous partial state like "#" before its trailing
// space, or "##" on the way to "### " (the "$"). That full-string anchoring
// also makes the patterns mutually exclusive by construction, so unlike
// markdown-input-rules.js's bold-vs-italic pair, rule order doesn't matter here.
const RULES = [
  { kind: H1, regex: /^# $/ },
  { kind: H2, regex: /^## $/ },
  { kind: H3, regex: /^### $/ },
  { kind: H4, regex: /^#### $/ },
  { kind: H5, regex: /^##### $/ },
  { kind: H6, regex: /^###### $/ },
  { kind: QUOTE, regex: /^> $/ },
  { kind: BULLET, regex: /^[-+] $/ },
  { kind: ORDERED, regex: /^([1-9]\d{0,4})[.)] $/ },
  { kind: CODE, regex: /^```$/ },
];

// Pure: given the text up to caret (already the current line's substring,
// starting at column 0) and that line's absolute start offset, returns the
// first matching rule as { rule, match, from, to } (absolute positions), or
// null. No view/editor/DOM.
export function matchBlockRule(textUpToCaret, lineStart) {
  for (const rule of RULES) {
    const match = rule.regex.exec(textUpToCaret);
    if (match && match.index + match[0].length === textUpToCaret.length) {
      return { rule, match, from: lineStart + match.index, to: lineStart + match.index + match[0].length };
    }
  }
  return null;
}

// The list shows the number that was typed. It is left to count on where
// that gives the same one, so later edits above still renumber it.
function startAt(editor, pos, number, author, now) {
  const idx = editor.blockAt(pos);
  const [block] = editor.blocks(idx, idx + 1);
  const level = Number(block.attrs?.indent ?? 0);
  const start = numberingBefore(editor, idx, level).startFor(level, number);
  editor.setBlockAttr(pos, pos, 'start', start, author, now);
}

// apply(view, match, from, to): [from, to) covers the whole matched prefix
// (spec: "consume the prefix text via applyEdit then setBlockKind"). No-op if
// the active backend doesn't have setBlockKind yet (capability-detected, same
// as view.js's renderer/setBlockKind) — leaves the typed prefix as plain text
// rather than deleting it with nothing to show for it.
function applyRule(view, rule, match, from, to) {
  if (typeof view.editor.setBlockKind !== 'function') return;
  const author = typeof view.authorId === 'function' ? view.authorId() : 0;
  const now = Date.now();
  withUndoGroup(view.editor, () => {
    view.editor.applyEdit(from, to, '', author, now);
    view.editor.setBlockKind(from, from, rule.kind, author, now); // from === to: still resolves to this (now-empty) line
    const number = rule.kind === ORDERED ? Number(match[1]) : 1;
    if (number !== 1) startAt(view.editor, from, number, author, now);
  });
  view.setCaret?.(from);
  view.refresh();
  view.notifyChange?.('block');
}

export const blockInputRules = {
  name: 'block-input-rules',
  inputRules: RULES.map((rule) => ({
    regex: rule.regex,
    apply: (view, match, from, to) => applyRule(view, rule, match, from, to),
  })),
};
