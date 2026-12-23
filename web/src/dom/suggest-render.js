// How suggestions (see suggest.js) show in the rendered document. Suggested
// text sits in <ins class="wg-sug-ins"> and struck text in
// <del class="wg-sug-del">, which assistive technology announces as an
// insertion and a deletion; a block someone suggested adding, removing,
// splitting off or merging gets class wg-sug-block and wg-sug-<op>, for each
// of those. Each carries data-sug=<id> and its author's colour as
// --wg-sug-color, which web/suggest.css draws with. A host with colours of
// its own has them put on the root as --wg-sug-author-<id> (see suggest-ui.js),
// so that no block is drawn again when one changes.
import { parseSuggestion, blockSuggestions, BLOCK_OPS } from './suggest.js';
import { authorColor } from '../colors.js';

function paint(el, s) {
  el.dataset.sug = s.id;
  el.dataset.sugAuthor = String(s.author);
  const own = [`--wg-sug-author-${s.author}`, authorColor(s.author)].filter(Boolean);
  el.style.setProperty('--wg-sug-color', `var(${own.join(', ')})`);
}

// Wraps a run's node for the suggestion marks in `attrs`. Text both added
// and struck gets both, the deletion outside.
export function suggestedRun(doc, node, attrs) {
  if (!attrs || (attrs.ins == null && attrs.del == null)) return node;
  for (const key of ['ins', 'del']) {
    const s = parseSuggestion(attrs[key]);
    if (!s) continue;
    const el = doc.createElement(key);
    el.className = `wg-sug-${key}`;
    paint(el, s);
    el.appendChild(node);
    node = el;
  }
  return node;
}

// Sets or clears what a block element shows of the suggestions about it. A
// reused element keeps whatever the previous render left on it. It has room
// for one colour and one card: of what would go before what came.
export function suggestedBlock(el, attrs) {
  const all = blockSuggestions(attrs);
  const s = ['del', 'join', 'ins', 'split'].map((op) => all.find((x) => x.op === op)).find(Boolean);
  if (!s && el.dataset.sug === undefined) return;
  el.classList.toggle('wg-sug-block', Boolean(s));
  for (const op of BLOCK_OPS) el.classList.toggle(`wg-sug-${op}`, all.some((x) => x.op === op));
  if (s) paint(el, s);
  else {
    delete el.dataset.sug;
    delete el.dataset.sugAuthor;
    el.style.removeProperty('--wg-sug-color');
  }
}
