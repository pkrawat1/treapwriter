// The names of the authors that came with a Word file. A suggestion has only
// an id for who made it, and the registry (colors.js) is of this session: a
// peer, or the same person the next day, would see "Another author" and save
// the file back without the name. So the document keeps them, in its `page`
// value (page-attr.js), which goes with it to every peer.
import { givenName, isImported, setAuthorName } from '../colors.js';
import { MAX_PAGE } from '../format-attrs.js';

const MAX_NAME = 200;

// What is in a `page` value, or null for one a peer broke.
function parse(page) {
  try {
    return JSON.parse(page ?? '{}');
  } catch {
    return null;
  }
}

const namesIn = (page) => parse(page)?.names ?? {};

// The name of author `id`, or null.
export function fileAuthorName(editor, id) {
  const known = givenName(id);
  if (known !== null || !isImported(id)) return known;
  const name = namesIn(editor.page?.())[id];
  if (typeof name !== 'string' || !name) return null;
  setAuthorName(id, name.slice(0, MAX_NAME));
  return givenName(id);
}

// The `page` value with `names`, an object of names by id, added to those in it.
export function withNames(page, names) {
  const ids = Object.keys(names ?? {});
  const had = parse(page);
  if (!ids.length || !had) return page;
  const added = Object.fromEntries(ids.map((id) => [id, names[id].replace(/\p{Cc}/gu, ' ').slice(0, MAX_NAME)]));
  const value = JSON.stringify({ ...had, names: { ...had.names, ...added } });
  return new TextEncoder().encode(value).length > MAX_PAGE ? page : value;
}
