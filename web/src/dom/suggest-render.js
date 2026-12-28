// How suggestions (see suggest.js) show in the rendered document. Suggested
// text sits in <ins class="tpw-sug-ins"> and struck text in
// <del class="tpw-sug-del">, which assistive technology announces as an
// insertion and a deletion; text with a suggested format sits in
// <span class="tpw-sug-format">; a block someone suggested adding, removing,
// splitting off or merging gets class tpw-sug-block and tpw-sug-<op>, for each
// of those, and one whose format is suggested tpw-sug-block and
// tpw-sug-format. Each carries data-sug=<id> and has its author's colour, its
// own or its block's, as --tpw-sug-color, which web/suggest.css draws with. A
// host with colours of its own has them put on the root as
// --tpw-sug-author-<id> (see suggest-ui.js), so that no block is drawn again
// when one changes.
import { parseSuggestion, blockSuggestions, BLOCK_OPS } from './suggest.js';
import { blockChanges, textChanges } from './format-changes.js';
import { TABLE } from './model.js';
import { authorColor } from '../colors.js';

function tag(el, s) {
  el.dataset.sug = s.id;
  el.dataset.sugAuthor = String(s.author);
}

// `tpwSugAuthor` says whose colour an element has. What is inside inherits it.
function colour(el, author) {
  el.tpwSugAuthor = author;
  if (author === undefined) {
    el.style.removeProperty('--tpw-sug-color');
    return;
  }
  const own = [`--tpw-sug-author-${author}`, authorColor(author)].filter(Boolean);
  el.style.setProperty('--tpw-sug-color', `var(${own.join(', ')})`);
}

// Wraps a run's node for the suggestions in its `marks` and `attrs`. Text both
// added and struck gets both, the deletion outside; each suggestion that
// changed its format gets a span inside those.
//
// `before` is what this returned for the run ahead of it, if the two are side
// by side. When the same suggestions are on both, the node goes in there and
// that is returned again: a change over a whole report would otherwise be
// thousands of elements. For the same reason the colour goes on `leaf`, the
// block element the runs are for, unless that has another author's: each
// element that sets a property for what is in it has the browser work out the
// style of all of that anew.
export function suggestedRun(doc, node, marks, attrs, before, leaf) {
  if (!attrs) return node;
  const around = [...new Map(textChanges(marks, attrs).map((c) => [c.id, c])).values()].map((s) => ['span', s]);
  for (const op of ['ins', 'del']) {
    const s = parseSuggestion(attrs[op]);
    if (s) around.push([op, s]);
  }
  if (!around.length) return node;
  const key = around.map(([name, s]) => `${name} ${s.author} ${s.id}`).join();
  if (before?.tpwSuggested?.key === key) {
    before.tpwSuggested.inner.appendChild(node);
    return before;
  }
  if (leaf.tpwSugAuthor === undefined) colour(leaf, around[0][1].author);
  // Two authors' suggestions on one run are inside each other.
  const own = around.some(([, s]) => s.author !== leaf.tpwSugAuthor);
  let inner = null;
  for (const [name, s] of around) {
    const el = doc.createElement(name);
    el.className = name === 'span' ? 'tpw-sug-format' : `tpw-sug-${name}`;
    tag(el, s);
    if (own) colour(el, s.author);
    el.appendChild(node);
    inner ??= el;
    node = el;
  }
  node.tpwSuggested = { key, inner };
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
  if ((s || el.tpwSugAuthor !== undefined) && el.tpwSugAuthor !== s?.author) colour(el, s?.author);
  if (!s && el.dataset.sug === undefined) return;
  el.classList.toggle('tpw-sug-block', Boolean(s));
  el.classList.toggle('tpw-sug-format', Boolean(format));
  for (const op of BLOCK_OPS) el.classList.toggle(`tpw-sug-${op}`, all.some((x) => x.op === op));
  if (s) tag(el, s);
  else {
    delete el.dataset.sug;
    delete el.dataset.sugAuthor;
  }
}
