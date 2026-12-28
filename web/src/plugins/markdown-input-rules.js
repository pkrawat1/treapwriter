// Example plugin (spec §10.5): completing `**b**`, `__b__`, `*i*`, `_i_`,
// `~~s~~` or `` `x` `` unwraps the delimiters and applies the corresponding mark
// to the inner text instead.
//
// Rule matching is factored out as a pure, DOM-free function (`matchRule`) so it
// is unit-testable directly against a fake `view` — no EditorView/DOM required,
// only `{ editor, refresh(), setCaret(), notifyChange() }`, which the real
// TpwEditor mock already satisfies for `.editor`.
import { withUndoGroup } from '../undo-group.js';

// Marks(u8) bitflags — frozen contract, spec §10.5.
const BOLD = 1;
const ITALIC = 2;
const CODE = 8;
const STRIKE = 16;

// A delimiter opens emphasis only at the start of the text or after
// whitespace or an opening bracket, and a non-space character has to sit
// just inside both delimiters. Without that, arithmetic ("5 * 3 * 2"),
// ratings ("4* hotel, 5* service"), powers ("x**2 + y**2") and call
// signatures ("f(*args, **kwargs)") lost their asterisks. The opening test
// is a lookbehind, so match.index is still the opening delimiter. It also
// keeps italic off the intermediate "**b*" while a bold pair is being typed.
// `delim` is the delimiter's length.
const RULES = [
  { mark: BOLD, delim: 2, regex: /(?<=^|[\s([{])\*\*(?!\s)([^*]+)(?<!\s)\*\*$/ },
  { mark: ITALIC, delim: 1, regex: /(?<=^|[\s([{])\*(?!\s)([^*]+)(?<!\s)\*$/ },
  { mark: BOLD, delim: 2, regex: /(?<=^|[\s([{])__(?!\s)([^_]+)(?<!\s)__$/ },
  { mark: ITALIC, delim: 1, regex: /(?<=^|[\s([{])_(?!\s)([^_]+)(?<!\s)_$/ },
  { mark: STRIKE, delim: 2, regex: /(?<=^|[\s([{])~~(?!\s)([^~]+)(?<!\s)~~$/ },
  { mark: CODE, delim: 1, regex: /`([^`]+)`$/ },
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
// including delimiters (spec §10.5). The two delimiters are deleted as
// separate edits and the mark is toggled on over what lies between them.
// Replacing the whole match with its inner text instead would retype that
// text, and an italic word, a colour or a link inside it would be lost.
function applyRule(view, rule, match, from, to) {
  const d = rule.delim;
  const end = to - 2 * d;
  const author = typeof view.authorId === 'function' ? view.authorId() : 0;
  const now = Date.now();
  withUndoGroup(view.editor, () => {
    // Closing delimiter first, so `from` still names the opening one.
    view.editor.applyEdit(to - d, to, '', author, now);
    view.editor.applyEdit(from, from + d, '', author, now);
    if (end > from) view.editor.toggleMark(from, end, rule.mark, true, author, now);
  });
  view.setCaret?.(end);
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
