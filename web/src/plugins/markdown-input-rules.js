// Example plugin (spec §10.5): completing `**b**`, `*i*`, or `` `x` `` unwraps the
// delimiters and applies the corresponding mark to the inner text instead.
//
// Rule matching is factored out as a pure, DOM-free function (`matchRule`) so it
// is unit-testable directly against a fake `view` — no EditorView/DOM required,
// only `{ editor, refresh(), setCaret(), notifyChange() }`, which the real
// WgEditor mock already satisfies for `.editor`.
import { withUndoGroup } from '../undo-group.js';

// Marks(u8) bitflags — frozen contract, spec §10.5.
const BOLD = 1;
const ITALIC = 2;
const CODE = 8;

// Order matters: bold's `\*\*...\*\*` is checked before italic's `\*...\*` so a
// just-completed `**b**` is claimed by bold, not misread as italic partway
// through. Italic's `(?<!\*)` lookbehind stops it from firing on the intermediate
// "**b*" state while the user is still typing the second `*` of a bold pair.
const RULES = [
  { mark: BOLD, regex: /\*\*([^*]+)\*\*$/ },
  { mark: ITALIC, regex: /(?<!\*)\*([^*]+)\*$/ },
  { mark: CODE, regex: /`([^`]+)`$/ },
];

// Pure: given the text up to caret (already the current line's substring) and
// that line's absolute start offset, returns the first matching rule as
// { rule, match, from, to } (absolute positions), or null. No view/editor/DOM.
export function matchRule(textUpToCaret, lineStart) {
  for (const rule of RULES) {
    const match = rule.regex.exec(textUpToCaret);
    if (match && match.index + match[0].length === textUpToCaret.length) {
      return { rule, match, from: lineStart + match.index, to: lineStart + match.index + match[0].length };
    }
  }
  return null;
}

// apply(view, match, from, to): [from, to) covers the whole matched text
// including delimiters (spec §10.5). Replaces it with the unwrapped inner text
// (same author, inheriting whatever marks preceded the match — applyEdit's
// default), then toggles the target mark on over just that inner range.
function applyRule(view, rule, match, from, to) {
  const inner = match[1];
  const author = typeof view.authorId === 'function' ? view.authorId() : 0;
  const now = Date.now();
  withUndoGroup(view.editor, () => {
    view.editor.applyEdit(from, to, inner, author, now);
    if (inner.length) view.editor.toggleMark(from, from + inner.length, rule.mark, true, author, now);
  });
  view.setCaret?.(from + inner.length);
  view.refresh();
  view.notifyChange?.('edit');
}

export const markdownInputRules = {
  name: 'markdown-input-rules',
  inputRules: RULES.map((rule) => ({
    regex: rule.regex,
    apply: (view, match, from, to) => applyRule(view, rule, match, from, to),
  })),
};
