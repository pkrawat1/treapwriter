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

// The text of `leaf` before `off` without what is suggested for deletion.
function liveText(leaf, off) {
  let text = '';
  let end = 0;
  for (const [len, , , attrs] of leaf.spans) {
    if (end >= off) break;
    if (!attrs?.del) text += leaf.text.slice(end, Math.min(off, end + len));
    end += len;
  }
  return text;
}

// The first rule, in plugin order, whose match ends exactly at offset `off`
// of `leaf`, as {rule, match, from, to} in model positions, or null. A match
// that rulesAllowed refuses is passed over, so a shorter match of a later
// rule can still win. In suggest mode only a rule that says it `suggests`
// what it changes runs. Such a rule reads the line without what is struck in
// it: a quote typed over a word opens as it would with the word gone. A rule
// with `enter` waits for that key.
export function findInputRule(plugins, leaf, off, suggesting = false, enter = false) {
  if (!rulesAllowed(leaf)) return null;
  const all = leaf.text.slice(0, off);
  const live = liveText(leaf, off);
  for (const plugin of plugins) {
    for (const rule of plugin.inputRules ?? []) {
      if (Boolean(rule.enter) !== enter || (suggesting && !rule.suggests)) continue;
      const text = rule.suggests ? live : all;
      const match = rule.regex.exec(text);
      if (!match || match.index + match[0].length !== text.length) continue;
      const at = off - match[0].length;
      if (text !== all && !all.endsWith(match[0])) continue;
      if (!rulesAllowed(leaf, marksIn(leaf, at, off))) continue;
      return { rule, match, from: leaf.start + at, to: leaf.start + off };
    }
  }
  return null;
}
