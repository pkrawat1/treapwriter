// As-you-type typography, as Word's AutoCorrect does it: curly quotes and
// apostrophes, dashes, an ellipsis, symbols, arrows and fractions. Each rule
// replaces only the characters that set it off, so it has its own undo step
// and Backspace right after brings them back. The view already keeps input
// rules out of code blocks and inline code.
import { withUndoGroup } from '../undo-group.js';
import { insertText } from '../dom/commands.js';

// A quote opens at the start of a line, after a space, a bracket, a dash or
// another opening quote, and closes anywhere else.
const OPENS = String.raw`(?<=^|[\s([{<\u2013\u2014\u201c\u2018])`;

const SYMBOLS = { '(c)': '\u00a9', '(r)': '\u00ae', '(tm)': '\u2122' };
const FRACTIONS = { '1/2': '\u00bd', '1/4': '\u00bc', '3/4': '\u00be' };

// The first group of each pattern is what gets replaced.
const RULES = [
  [new RegExp(`${OPENS}(")$`), () => '\u201c'],
  [/(")$/, () => '\u201d'],
  [new RegExp(`${OPENS}(')$`), () => '\u2018'],
  [/(')$/, () => '\u2019'],
  // Hyphens at the start of a line wait for what follows them: three and Enter
  // are a horizontal line (see dom/breaks.js).
  [/(?<!^-*)(--)$/, () => '\u2013'],
  [/^(--)[^->]$/, () => '\u2013'],
  [/^(---)[^->]$/, () => '\u2014'],
  [/^(-->)$/, () => '\u2192'],
  [/(\u2013-)$/, () => '\u2014'],
  [/(\.\.\.)$/, () => '\u2026'],
  [/([-\u2013]>)$/, () => '\u2192'],
  [/(<-)$/, () => '\u2190'],
  [/(\((?:c|r|tm)\))$/i, (typed) => SYMBOLS[typed.toLowerCase()]],
  // A fraction waits for what follows it, or 1/2 would take 11/2 and 1/25.
  [/(?<=^|[\s(])(1\/2|1\/4|3\/4)[\s.,;:!?)]$/, (typed) => FRACTIONS[typed]],
];

// A web address or a code span still being typed keeps its characters.
function literal(before) {
  return /(?:https?:\/\/|www\.)\S*$/i.test(before) || before.split('`').length % 2 === 0;
}

function replace(view, from, to, typed, text) {
  const { editor } = view;
  const leaf = view.index?.leafAt(from);
  if (leaf && literal(leaf.text.slice(0, from - leaf.start))) {
    // Nothing changed, so no history entry may be recorded for it.
    view._ruleBefore = null;
    return;
  }
  view.command((ctx) => withUndoGroup(editor, () => {
    const len = editor.len();
    insertText(ctx, from, from + typed.length, text, editor.marksAt(from + 1), editor.markAttrsAt(from + 1));
    const caret = to + editor.len() - len;
    return { anchor: caret, head: caret };
  }), 'edit');
}

// `enabled` may be flipped at any time, from a settings switch.
export function typographyRules({ enabled = true } = {}) {
  const rules = RULES.map(([regex, replacement]) => ({
    regex,
    suggests: true,
    apply: (view, match, from, to) => replace(view, from, to, match[1], replacement(match[1])),
  }));
  return {
    name: 'typography',
    enabled,
    get inputRules() {
      return this.enabled ? rules : [];
    },
  };
}
