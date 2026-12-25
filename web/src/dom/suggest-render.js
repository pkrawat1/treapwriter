// How suggestions (see suggest.js) show in the rendered document. Suggested
// text sits in <ins class="wg-sug-ins"> and struck text in
// <del class="wg-sug-del">, which assistive technology announces as an
// insertion and a deletion; text with a suggested format sits in
// <span class="wg-sug-format">; a block someone suggested adding, removing,
// splitting off or merging gets class wg-sug-block and wg-sug-<op>, for each
// of those, and one whose format is suggested wg-sug-block and
// wg-sug-format. Each carries data-sug=<id> and its author's colour as
// --wg-sug-color, which web/suggest.css draws with. A host with colours of
// its own has them put on the root as --wg-sug-author-<id> (see suggest-ui.js),
// so that no block is drawn again when one changes.
import { parseSuggestion, blockSuggestions, BLOCK_OPS } from './suggest.js';
import { blockChanges, textChanges } from './format-changes.js';
import { TABLE } from './model.js';
import { authorColor } from '../colors.js';

function paint(el, s) {
  el.dataset.sug = s.id;
  el.dataset.sugAuthor = String(s.author);
  const own = [`--wg-sug-author-${s.author}`, authorColor(s.author)].filter(Boolean);
  el.style.setProperty('--wg-sug-color', `var(${own.join(', ')})`);
}

// Wraps a run's node for the suggestions in its `marks` and `attrs`. Text both
// added and struck gets both, the deletion outside; each suggestion that
// changed its format gets a span inside those.
//
// `before` is what this returned for the run ahead of it, if the two are side
// by side. When the same suggestions are on both, the node goes in there and
// that is returned again: a change over a whole report would otherwise be
// thousands of elements, each with a colour for the browser to work out.
export function suggestedRun(doc, node, marks, attrs, before = null) {
  if (!attrs) return node;
  const around = [...new Map(textChanges(marks, attrs).map((c) => [c.id, c])).values()].map((s) => ['span', s]);
  for (const op of ['ins', 'del']) {
    const s = parseSuggestion(attrs[op]);
    if (s) around.push([op, s]);
  }
  if (!around.length) return node;
  const key = around.map(([tag, s]) => `${tag} ${s.author} ${s.id}`).join();
  if (before?.wgSuggested?.key === key) {
    before.wgSuggested.inner.appendChild(node);
    return before;
  }
  let inner = null;
  for (const [tag, s] of around) {
    const el = doc.createElement(tag);
    el.className = tag === 'span' ? 'wg-sug-format' : `wg-sug-${tag}`;
    paint(el, s);
    el.appendChild(node);
    inner ??= el;
    node = el;
  }
  node.wgSuggested = { key, inner };
  return node;
}

// Sets or clears what a block element shows of the suggestions about it. A
// reused element keeps whatever the previous render left on it. It has room
// for one colour and one card: of what would go before what came, and that
// before a change of format.
export function suggestedBlock(el, row) {
  const all = blockSuggestions(row.attrs);
  const [format] = row.leaf || row.kind === TABLE ? blockChanges(row) : [];
  const s = ['del', 'join', 'ins', 'split'].map((op) => all.find((x) => x.op === op)).find(Boolean) ?? format;
  if (!s && el.dataset.sug === undefined) return;
  el.classList.toggle('wg-sug-block', Boolean(s));
  el.classList.toggle('wg-sug-format', Boolean(format));
  for (const op of BLOCK_OPS) el.classList.toggle(`wg-sug-${op}`, all.some((x) => x.op === op));
  if (s) paint(el, s);
  else {
    delete el.dataset.sug;
    delete el.dataset.sugAuthor;
    el.style.removeProperty('--wg-sug-color');
  }
}
