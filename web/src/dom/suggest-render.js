// How suggestions (see suggest.js) show in the rendered document. Suggested
// text sits in <ins class="wg-sug-ins"> and struck text in
// <del class="wg-sug-del">, which assistive technology announces as an
// insertion and a deletion; a block someone suggested adding, removing,
// splitting off or merging gets class wg-sug-block and wg-sug-<op>. Each
// carries data-sug=<id> and its author's colour as --wg-sug-color, which
// web/suggest.css draws with.
import { parseSuggestion, parseBlockSuggestion } from './suggest.js';
import { authorColor } from '../colors.js';

const OPS = ['ins', 'del', 'split', 'join'];

function paint(el, s) {
  el.dataset.sug = s.id;
  el.dataset.sugAuthor = String(s.author);
  const color = authorColor(s.author);
  if (color) el.style.setProperty('--wg-sug-color', color);
  else el.style.removeProperty('--wg-sug-color');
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

// Sets or clears what a block element shows of its `sug` attribute. A
// reused element keeps whatever the previous render left on it.
export function suggestedBlock(el, attrs) {
  const s = parseBlockSuggestion(attrs?.sug);
  if (!s && el.dataset.sug === undefined) return;
  el.classList.toggle('wg-sug-block', Boolean(s));
  for (const op of OPS) el.classList.toggle(`wg-sug-${op}`, s?.op === op);
  if (s) paint(el, s);
  else {
    delete el.dataset.sug;
    delete el.dataset.sugAuthor;
    el.style.removeProperty('--wg-sug-color');
  }
}
