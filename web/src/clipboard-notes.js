// Finds the notes in a parsed HTML page: those of our own files, and what
// Word, LibreOffice, Google Docs, GitHub and Pandoc write. Each has a link from
// the reference to an element that holds the note. A link whose note is not in
// the page, as in a copy of one paragraph, stays the number that it shows.
import { attr, childrenOf, tagOf, textOf } from './clipboard-parse.js';
import { MARK_KEY, NOTE_KEY, markOf, newNoteId, noteId } from './notes.js';
import { placeIn } from './anchors.js';

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

export const NOTE_ATTR = 'data-tpw-note';
export const NOTE_MARK_ATTR = 'data-tpw-note-mark';

const TO_NOTE = /^(?:_(?:ftn|edn)\d+|ftnt\d+|sd(?:foot|end)note\d+sym|(?:user-content-)?(?:fn|en)(?:[-:]\S+|\d+))$/i;
const TO_REFERENCE = /^(?:_(?:ftn|edn)ref\d+|ftnt_ref\d+|sd(?:foot|end)note\d+anc|(?:user-content-)?(?:fn|en)ref\S+)$/i;
const TO_ENDNOTE = /^(?:_edn|sdendnote|en)/i;
const HOLDERS = new Set(['li', 'div', 'aside', 'dd', 'p']);
const HEADING = /^h[1-6]$/;

const has = (node, name, word) => (attr(node, name) ?? '').split(/\s+/).includes(word);

const isReference = (node, place) => (
  has(node, 'role', 'doc-noteref') || has(node, 'epub:type', 'noteref') || (TO_NOTE.test(place) && !has(node, 'role', 'doc-backlink'))
);

const isElement = (node) => node.nodeType === undefined || node.nodeType === ELEMENT_NODE;

// { refs, skip, notes }, or null when there are none. `refs` has { id, mark }
// for the link that each reference is, `skip` what is not text of the document: the
// notes, the links back, and the line and heading above the notes. A note is
// { id, node }.
export function notesInHtml(root) {
  const parent = new Map();
  const ids = new Map();
  const links = [];
  const todo = [root];
  while (todo.length) {
    const node = todo.pop();
    if (node.nodeType === TEXT_NODE) continue;
    const link = tagOf(node) === 'a';
    const place = link && placeIn(attr(node, 'href')?.trim());
    if (place) links.push({ node, place });
    for (const id of [attr(node, 'id'), link ? attr(node, 'name') : null]) if (id && !ids.has(id)) ids.set(id, node);
    for (const c of [...childrenOf(node)].reverse()) {
      parent.set(c, node);
      todo.push(c);
    }
  }
  const found = links.filter(({ node, place }) => ids.has(place) && isReference(node, place));
  if (!found.length) return null;

  // How many references and notes there are in each element.
  const inside = new Map();
  const count = (node, what) => {
    for (let n = node; n; n = parent.get(n)) {
      const now = inside.get(n) ?? { refs: 0, notes: 0 };
      now[what]++;
      inside.set(n, now);
    }
  };
  for (const { node } of found) count(node, 'refs');
  const targets = new Set(found.map(({ place }) => ids.get(place)));
  for (const node of targets) count(node, 'notes');
  const holds = (node) => HOLDERS.has(tagOf(node)) && inside.get(node).refs === 0 && inside.get(node).notes === 1;
  // The number at the start of a note is the target in Word and Google Docs.
  const holderOf = (target) => {
    let node = target;
    while (node && !HOLDERS.has(tagOf(node))) node = parent.get(node);
    if (!node || !holds(node)) return null;
    const above = parent.get(node);
    return tagOf(node) === 'p' && node !== target && above && above !== root && holds(above) ? above : node;
  };

  const refs = new Map();
  const skip = new Set();
  const notes = new Map();
  const used = new Set();
  for (const { node, place } of found) {
    const target = ids.get(place);
    if (!notes.has(target)) {
      const holder = holderOf(target);
      if (!holder) continue;
      const own = noteId({ [NOTE_KEY]: attr(node, NOTE_ATTR) });
      const id = own && !used.has(own) ? own : newNoteId(TO_ENDNOTE.test(place));
      used.add(id);
      notes.set(target, { id, node: holder });
      if (target !== holder && tagOf(target) === 'a') skip.add(target);
    }
    refs.set(node, { id: notes.get(target).id, mark: markOf({ [MARK_KEY]: attr(node, NOTE_MARK_ATTR) }) });
  }
  if (!refs.size) return null;
  for (const { node, place } of links) if (!refs.has(node) && (has(node, 'role', 'doc-backlink') || TO_REFERENCE.test(place))) skip.add(node);
  skipAround([...notes.values()].map((n) => n.node), { root, parent, skip });
  return { refs, skip, notes: [...notes.values()] };
}

const isBlank = (node) => (isElement(node) ? tagOf(node) === 'br' : node.nodeType !== TEXT_NODE || !textOf(node).trim());

// Whether `node` only sets the notes off from the text.
const isRule = (node) => isBlank(node) || tagOf(node) === 'hr'
  || (HEADING.test(tagOf(node)) && /^(?:foot|end)?notes?$/i.test(textOf(node).trim()));

// Has the notes in `skip`, with each element that holds nothing else and what
// stands between them and the text.
function skipAround(nodes, { root, parent, skip }) {
  let level = new Set(nodes);
  while (level.size) {
    const above = new Set();
    for (const node of level) {
      skip.add(node);
      if (parent.get(node)) above.add(parent.get(node));
    }
    level = new Set();
    for (const node of above) {
      const children = [...childrenOf(node)];
      if (node !== root && children.every((c) => skip.has(c) || isRule(c))) {
        level.add(node);
        continue;
      }
      const first = children.findIndex((c) => skip.has(c) && tagOf(c) !== 'a');
      let k = first - 1;
      while (k >= 0 && isBlank(children[k])) k--;
      if (k >= 0 && tagOf(children[k]) === 'hr') for (; k < first; k++) skip.add(children[k]);
    }
  }
}
