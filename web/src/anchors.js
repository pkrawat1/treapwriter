// Places in the document that a link leads to. A block has one block attribute
// for each name it is known by, `x-tpw-at-<name>`, and a link to it is
// `#<name>`. A key each, so that two people who link to one heading at the same
// time both keep their name for it. An editor from before this keeps an `x-`
// attribute as one of the host's: it stays with the block through edits, copies
// and files. The value is the name the block had in the file it came from, or
// ''.
import { blockText, breakOf, contentsLevels, isHeadingKind, pushInline } from './clipboard-ir.js';
import { wordsOf } from './notes.js';

const KEY = 'x-tpw-at-';
const NAME = /^[a-z0-9][a-z0-9-]{0,24}$/;
// What an id or a bookmark on a block may be called here.
const MAX_FILE_NAME = 200;

// How many names a block gets. The server refuses a block with more than 64
// attributes of this sort (validate.rs), and those of the host count as well.
const MAX_NAMES = 16;

export const anchorKey = (name) => KEY + name;

const isAnchorKey = (key) => key.startsWith(KEY) && NAME.test(key.slice(KEY.length));

// The names in a block's attributes.
export const anchorsOf = (attrs) => (attrs ? Object.keys(attrs).filter(isAnchorKey).map((key) => key.slice(KEY.length)) : []);

export const withoutAnchors = (attrs) => Object.fromEntries(Object.entries(attrs ?? {}).filter(([key]) => !isAnchorKey(key)));

// A name no other block has: peers make them without asking each other.
export function newAnchor() {
  let name = 'h';
  for (const n of crypto.getRandomValues(new Uint8Array(12))) name += (n % 36).toString(36);
  return name;
}

// What a link to a place in the document names, or null for any other link.
export const placeIn = (href) => (typeof href === 'string' && /^#\S+$/.test(href) ? href.slice(1) : null);

// --- blocks on their way in and out (the IR of clipboard-ir.js)

export function* eachBlock(blocks) {
  for (const b of blocks) {
    if (!b.table) yield b;
    else for (const row of b.table.rows) for (const cell of row) yield* eachBlock(cell.blocks);
  }
}

// The words of a heading on one line, without what is suggested to go.
export const headingText = (block) => block.inlines.filter((r) => !r.attrs?.del).map((r) => wordsOf(r.text, r.attrs)).join('').replace(/\s+/g, ' ').trim();

// The headings of a document as { block, level, text }. An empty one is a line
// somebody left there.
export function headingsIn(blocks) {
  const out = [];
  for (const block of eachBlock(blocks)) {
    if (block.image || !isHeadingKind(block.kind)) continue;
    const text = headingText(block);
    if (text) out.push({ block, level: block.kind, text });
  }
  return out;
}

// What somebody suggested changing a link from: the suggestion, and the link.
const WAS = /^((?:[^:]*:){2}[^:]*:)(#\S+)$/;

const linkRuns = (block) => (block.image ? [block.image] : (block.inlines ?? []).map((r) => r.attrs).filter(Boolean));

// Every place that something in `blocks` links to.
export function linkedPlaces(blocks) {
  const out = new Set();
  for (const block of eachBlock(blocks)) {
    for (const holder of linkRuns(block)) {
      for (const link of [holder.link, WAS.exec(holder['was-link'])?.[2]]) if (placeIn(link)) out.add(placeIn(link));
    }
  }
  return out;
}

// `block` with each link changed by `to(place)`, which returns the new name, or
// null for the words without a link.
function relink(block, to) {
  const change = (holder) => {
    const [, by, was] = WAS.exec(holder?.['was-link']) ?? [];
    if (was) {
      const name = to(placeIn(was));
      holder = { ...holder, 'was-link': name ? `${by}#${name}` : by.slice(0, -1) };
    }
    const place = placeIn(holder?.link);
    const name = place && to(place);
    if (!place || name === place) return holder;
    const { link, ...rest } = holder;
    return name ? { ...rest, link: `#${name}` } : rest;
  };
  if (block.image) return { ...block, image: change(block.image) };
  if (!block.inlines?.some((r) => placeIn(r.attrs?.link) || WAS.test(r.attrs?.['was-link']))) return block;
  const inlines = [];
  for (const r of block.inlines) {
    const attrs = change(r.attrs);
    pushInline(inlines, r.text, r.marks, attrs && Object.keys(attrs).length ? attrs : null);
  }
  return { ...block, inlines };
}

function mapBlocks(blocks, fn) {
  return blocks.map((b) => (b.table
    ? { ...b, table: { ...b.table, rows: b.table.rows.map((row) => row.map((cell) => ({ ...cell, blocks: mapBlocks(cell.blocks, fn) }))) } }
    : fn(b)));
}

// Blocks a file was read into, whose `places` are the ids or bookmarks at them,
// with names of this editor for those that something links to. A link to a place
// that the file does not have is only words, unless `own` says that the file is
// one of ours, whose links may lead out of the part that was copied.
export function settlePlaces(blocks, { own = false } = {}) {
  const wanted = linkedPlaces(blocks);
  const names = new Map();
  let any = wanted.size > 0;
  for (const b of eachBlock(blocks)) {
    any ||= Boolean(b.places);
    for (const place of b.places ?? []) {
      if (!wanted.has(place) || names.has(place)) continue;
      const has = anchorsOf(b.attrs);
      const mine = has.find((name) => place === htmlId(name) || place === name) ?? (has.length < MAX_NAMES ? undefined : has[0]);
      names.set(place, mine ?? newAnchor());
      if (!mine) b.attrs = { ...b.attrs, [anchorKey(names.get(place))]: cleanPlace(place) };
    }
  }
  if (!any) return blocks;
  const to = (place) => names.get(place) ?? (own ? nameOfId(place) ?? place : null);
  return mapBlocks(blocks, ({ places, ...b }) => relink(b, to));
}

const cleanPlace = (place) => (place.length <= MAX_FILE_NAME && /^[\w:.=-]+$/.test(place) ? place : '');

// `blocks` for a document that has the names in `taken` already. A name leads
// to one place, so what is pasted beside the block it was copied from does not
// have it too; where a link came along, both get a new one.
export function freshAnchors(blocks, taken) {
  const wanted = linkedPlaces(blocks);
  const names = new Map();
  for (const b of eachBlock(blocks)) {
    for (const name of anchorsOf(b.attrs)) if (taken.has(name) && !names.has(name)) names.set(name, wanted.has(name) ? newAnchor() : null);
  }
  if (!names.size) return blocks;
  const seen = new Set();
  return mapBlocks(blocks, (b) => {
    const mine = anchorsOf(b.attrs).filter((name) => names.has(name));
    if (mine.length) {
      const attrs = { ...b.attrs };
      for (const name of mine) {
        const value = attrs[anchorKey(name)];
        delete attrs[anchorKey(name)];
        if (names.get(name) && !seen.has(name)) attrs[anchorKey(names.get(name))] = value;
        seen.add(name);
      }
      b = { ...b, attrs };
    }
    return relink(b, (place) => names.get(place) ?? place);
  });
}

// Gives the block at `pos` the names in `attrs` that it does not have. `have`
// are its attributes, for who knows them.
export function addAnchors({ editor, author, now }, pos, attrs, have = null) {
  const names = anchorsOf(attrs);
  if (!names.length) return;
  have ??= editor.blocks(editor.blockAt(pos), editor.blockAt(pos) + 1)[0].attrs;
  const fresh = names.map(anchorKey).filter((key) => have?.[key] == null);
  for (const key of fresh.slice(0, Math.max(0, MAX_NAMES - anchorsOf(have).length))) editor.setBlockAttr(pos, pos, key, attrs[key], author, now());
}

export function hasAnchors(blocks) {
  for (const b of eachBlock(blocks)) if (anchorsOf(b.attrs).length) return true;
  return false;
}

const CHUNK = 1024;

// Where the names in `editor`'s document are: `live` those of blocks that
// somebody can be led to, and `empty`, name to positions, those left on a line
// whose words were cut. What is suggested to go is neither.
export function anchorsInUse(editor) {
  const live = new Set();
  const empty = new Map();
  const count = editor.blockCount();
  for (let i = 0; i < count; i += CHUNK) {
    for (const b of editor.blocks(i, Math.min(count, i + CHUNK))) {
      for (const name of anchorsOf(b.attrs)) {
        if (!b.text) empty.set(name, [...(empty.get(name) ?? []), b.pos]);
        else if (!isStruck(b)) live.add(name);
      }
    }
  }
  return { live, empty };
}

function isStruck({ text, spans, attrs }) {
  if (attrs.del) return true;
  let off = 0;
  // The mock's last span of a line has the '\n' behind it.
  return spans.every(([len, , , own]) => (off += len) - len >= text.length || Boolean(own?.del));
}

// --- HTML

// An id of ours on a page that has ids of its own.
const ID = 'tpw-';
export const htmlId = (name) => ID + name;
const nameOfId = (id) => (id.startsWith(ID) && NAME.test(id.slice(ID.length)) ? id.slice(ID.length) : null);

// `blocks` for the writers of HTML and Markdown: an `id` on each block that
// something can lead to, links that go to those, and `entries` on a table of
// contents. In a document where headings have addresses by themselves, `slugs`
// has those by block, and a link to what is gone is only words.
export function withIds(blocks, slugs = null) {
  const all = [...eachBlock(blocks)];
  const wanted = linkedPlaces(all);
  const ids = new Map();
  const idOf = new Map(slugs);
  for (const b of all) {
    const fresh = anchorsOf(b.attrs).filter((name) => !ids.has(name) && (!slugs || wanted.has(name)));
    if (!fresh.length) continue;
    if (!idOf.has(b)) idOf.set(b, htmlId(fresh[0]));
    for (const name of fresh) ids.set(name, idOf.get(b));
  }
  let entries = null;
  if (all.some((b) => breakOf(b) === 'toc')) {
    let n = 0;
    // No name starts with a hyphen.
    entries = headingsIn(blocks).map(({ block, level, text }) => {
      if (!idOf.has(block)) idOf.set(block, htmlId(`-${++n}`));
      return { level, text, id: idOf.get(block) };
    });
  }
  if (!entries && !idOf.size && !wanted.size) return blocks;
  const lost = (place) => (slugs ? null : NAME.test(place) ? htmlId(place) : place);
  return mapBlocks(blocks, (b) => {
    const out = { ...relink(b, (place) => ids.get(place) ?? lost(place)) };
    if (idOf.has(b) && !slugs?.has(b)) out.id = idOf.get(b);
    if (breakOf(b) === 'toc') out.entries = contentsOf(b, entries);
    return out;
  });
}

// What a table of contents in `blocks` lists, `entries` being those of all the
// headings there. A copy of a part of a document says it itself, and then the
// headings are not there to lead to.
export function contentsOf(block, entries) {
  const levels = contentsLevels(blockText(block));
  const list = block.contents && block.contents.length !== entries.length ? block.contents : entries;
  return list.filter((e) => e.level <= levels);
}

// `entries` with a `depth` from 0, no more than one deeper than the one before,
// for formats whose lists nest.
export function nested(entries) {
  const open = [];
  return entries.map((e) => {
    while (open.length && open[open.length - 1] >= e.level) open.pop();
    open.push(e.level);
    return { ...e, depth: open.length - 1 };
  });
}

// --- Markdown

// The part of an address that GitHub gives a heading: small letters, a hyphen
// for a space, and no punctuation but hyphens and underscores. `seen` counts
// those of the document, since a second one of a name gets a number.
export function githubSlug(text, seen) {
  const base = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '').replace(/ /g, '-');
  let slug = base;
  while (seen.has(slug)) {
    const n = seen.get(base) + 1;
    seen.set(base, n);
    slug = `${base}-${n}`;
  }
  seen.set(slug, 0);
  return slug;
}
