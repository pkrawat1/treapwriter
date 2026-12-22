// Which input rule the text before a caret has just completed. Apart from
// DomView so node tests can type through the rules without a DOM.
import { rulesAllowed } from './formatting.js';

// OR of the mark bits on the leaf's text in [a, b).
function marksIn(leaf, a, b) {
  let bits = 0;
  let off = 0;
  for (const [len, , marks] of leaf.spans) {
    if (off >= b) break;
    if (off + len > a) bits |= marks;
    off += len;
  }
  return bits;
}

// The first rule, in plugin order, whose match ends exactly at offset `off`
// of `leaf`, as {rule, match, from, to} in model positions, or null. A match
// that rulesAllowed refuses is passed over, so a shorter match of a later
// rule can still win.
export function findInputRule(plugins, leaf, off) {
  if (!rulesAllowed(leaf)) return null;
  const text = leaf.text.slice(0, off);
  for (const plugin of plugins) {
    for (const rule of plugin.inputRules ?? []) {
      const match = rule.regex.exec(text);
      if (!match || match.index + match[0].length !== text.length) continue;
      if (!rulesAllowed(leaf, marksIn(leaf, match.index, text.length))) continue;
      return { rule, match, from: leaf.start + match.index, to: leaf.start + text.length };
    }
  }
  return null;
}
