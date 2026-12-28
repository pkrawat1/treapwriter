// What a .docx has around its text: headers and footers, and the sections and
// pages they are on. The editor shows none of it, so it goes from the file
// that is opened into the `page` attribute of a block (JSON, see `readPage`)
// and from there into the file that is saved. The blocks later sections start
// at have the number of theirs as `section`.
//
// The parts stay as they were written but for what would not hold in the new
// file: references to styles the export has another of, and to document
// properties that would replace the text on opening. The value can come from a
// peer, so the writer checks all of it again.
//
// A part that needs more than itself, a picture or a link has a second text in
// `full`: lists and charts are for the writer here (docx-carry.js), and one
// from before it knew them goes by the first, as does this one when anything
// in the second is not as it should be.
import { MAX_PAGE } from '../format-attrs.js';
import { parseXml, child, children, descendants, valOf } from './docx-xml.js';
import {
  W, OFFICE, base64, bareEdits, bytesIn, cut, edited, editedPart, elementsOf, escape, fromBase64, isW, plainKids, rawOf, relKeys,
  usualPrefixes, withVal, withoutAttr, withoutDecl,
} from './docx-raw.js';
import { withSetup } from './docx-setup.js';
import { CARRIED, HEADER_PARTS, Lists, PACKAGES, UNNAMED, carriedRoot, checkCarried, checkLists, checkRels, isZip } from './docx-carry.js';

const ROOTS = { header: 'hdr', footer: 'ftr' };
const PAGES = ['default', 'first', 'even'];

export const PAGE_RELS = {
  header: `${OFFICE}/header`,
  footer: `${OFFICE}/footer`,
  theme: `${OFFICE}/theme`,
  image: `${OFFICE}/image`,
  hyperlink: `${OFFICE}/hyperlink`,
  hdphoto: 'http://schemas.microsoft.com/office/2007/relationships/hdphoto',
  ...Object.fromEntries(Object.entries(CARRIED).map(([type, { rel }]) => [type, rel])),
};

const MEDIA = {
  png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp',
  tif: 'image/tiff', tiff: 'image/tiff', emf: 'image/x-emf', wmf: 'image/x-wmf', svg: 'image/svg+xml', wdp: 'image/vnd.ms-photo',
};

// Of the properties of a section, those that name nothing outside of it.
const SECTION_PROPS = new Set([
  'type', 'pgSz', 'pgMar', 'paperSrc', 'pgBorders', 'lnNumType', 'pgNumType', 'cols', 'vAlign', 'titlePg', 'textDirection',
  'bidi', 'rtlGutter', 'docGrid',
]);
// What a style says of others, or of its place in Word's menus.
const STYLE_EXTRAS = new Set(['aliases', 'next', 'link', 'autoRedefine', 'locked', 'personal', 'personalCompose', 'personalReply', 'rsid']);
const PICTURES = ['image', 'hdphoto', 'hyperlink'];
// What opens the file behind the picture in a w:object.
const EMBEDS = new Set(['OLEObject', 'control', 'objectEmbed', 'objectLink']);
const STYLE_REFS = { pStyle: 'paragraph', rStyle: 'character', tblStyle: 'table' };

const MAX_SECTIONS = 9999;
// Left for the styles and the theme.
const ROOM_FOR_LOOK = 512 * 1024;

const isOn = (el) => Boolean(el) && !['0', 'false', 'off'].includes(el.attrs.val);
// The properties in the w:sectPr `raw` that hold in any file.
function sectionProps(raw) {
  const sect = child(parseXml(raw, true), 'sectPr');
  return children(sect, 'sectPr').length ? '' : sect.kids
    .filter((el) => el.at && isW(raw, el) && SECTION_PROPS.has(el.name) && !relKeys(el).length)
    .map((el) => rawOf(raw, el)).join('');
}

// A header or footer `src` as [root, its kind], or null for one whose names
// are not those the rest of the file is written with.
function rootOf(src) {
  for (const [kind, name] of Object.entries(ROOTS)) {
    const root = child(parseXml(src, true), name);
    if (!root) continue;
    return usualPrefixes(src) && isW(src, root) && root.attrs['xmlns:w'] === W ? [root, kind] : null;
  }
  return null;
}

const says = (root) => [...elementsOf(root)].some((el) => (el.name === 't' && el.kids.length) || ['drawing', 'pict', 'object', 'instrText', 'fldSimple', 'sym'].includes(el.name));

const safeTarget = (href) => typeof href === 'string' && href !== '' && !/^[\s\p{Cc}]*(javascript|vbscript|data):/iu.test(href);

// --- reading

// The styles of a file that its headers and footers need, under names that do
// not take the place of the export's own. `own` has the ids and names of those,
// in lower case.
class Styles {
  constructor(src, own) {
    this.src = src ?? '';
    this.own = own;
    const root = child(src ? parseXml(src, true) : null, 'styles');
    this.byId = new Map(children(root, 'style').filter((s) => isW(this.src, s) && s.attrs.styleId).map((s) => [s.attrs.styleId, s]));
    this.usual = {};
    for (const s of this.byId.values()) if (['1', 'true', 'on'].includes(s.attrs.default)) this.usual[s.attrs.type] ??= s.attrs.styleId;
    this.defaults = child(root, 'docDefaults');
    this.taken = new Map();
  }

  isOwn(style) {
    const name = (valOf(style, 'name') ?? '').toLowerCase();
    return this.own.has(style.attrs.styleId.toLowerCase()) || this.own.has(name) || /^code( ?\(|\d)/.test(name);
  }

  // What the style `id` is called in the new file, or null without one.
  take(id, type) {
    const usual = type === 'paragraph' ? null : this.usual[type];
    if (usual && id === usual) return { character: 'DefaultParagraphFont', table: 'TableNormal' }[type];
    // Those it is based on too, in a loop: a file can have any number of them.
    for (let at = id; at !== usual && !this.taken.has(at);) {
      const style = this.byId.get(at);
      if (style?.attrs.type !== type) break;
      this.taken.set(at, this.isOwn(style) ? `Page${at}` : at);
      at = valOf(style, 'basedOn');
    }
    return this.byId.get(id)?.attrs.type === type ? this.taken.get(id) : null;
  }

  // The style of a paragraph that names none.
  plain() {
    return this.take(this.usual.paragraph, 'paragraph') ?? 'PageNormal';
  }

  // Without what only newer versions of Word know, and in the lists of
  // `lists`, or in none.
  bare(el, lists = null) {
    const { src } = this;
    const numbered = descendants(el, 'numPr').flatMap((x) => (lists && isW(src, x) ? lists.edits(src, x) : [cut(x)]));
    return [...numbered, ...bareEdits(src, el)];
  }

  xml(lists = null) {
    const { src } = this;
    let out = this.usual.paragraph ? '' : '<w:style w:type="paragraph" w:customStyle="1" w:styleId="PageNormal"><w:name w:val="Page Normal"/></w:style>';
    for (const [id, name] of this.taken) {
      const style = this.byId.get(id);
      const { type } = style.attrs;
      const edits = this.bare(style, lists);
      const renamed = name !== id;
      edits.push([style.at[0], style.at[1], `<w:style w:type="${type}"${renamed || style.attrs.customStyle ? ' w:customStyle="1"' : ''} w:styleId="${escape(name)}">`]);
      for (const el of style.kids.filter((k) => k.at)) {
        if (STYLE_EXTRAS.has(el.name)) edits.push(cut(el));
        if (el.name === 'name' && renamed) edits.push(withVal(src, el, `Page ${el.attrs.val}`));
        if (el.name !== 'basedOn') continue;
        const base = this.take(el.attrs.val, type);
        edits.push(base ? withVal(src, el, base) : cut(el));
      }
      const text = editedPart(src, style, edits);
      out += text.endsWith('</w:style>') ? text : `${text}</w:style>`;
    }
    return out;
  }

  defaultsXml() {
    return this.defaults && isW(this.src, this.defaults) ? editedPart(this.src, this.defaults, this.bare(this.defaults)) : '<w:docDefaults/>';
  }
}

class PageReader {
  constructor({ relsOf, text, bytes, styles, lists }) {
    Object.assign(this, { relsOf, text, bytes, styles, lists });
    this.parts = [];
    this.media = [];
    this.mediaAt = new Map();
    this.carried = [];
    this.carriedAt = new Map();
    this.room = MAX_PAGE - ROOM_FOR_LOOK;
  }

  // The stored picture `part` as an index into `media`, or -1.
  async picture(part) {
    if (this.mediaAt.has(part)) return this.mediaAt.get(part);
    const ext = /\.(\w+)$/.exec(part)?.[1].toLowerCase();
    const max = Math.floor((this.room * 3) / 4);
    const bytes = MEDIA[ext] && max > 0 ? await this.bytes(part, max) : null;
    if (!bytes) return -1;
    const data = base64(bytes);
    this.room -= data.length;
    this.mediaAt.set(part, this.media.length);
    this.media.push([ext, data]);
    return this.media.length - 1;
  }

  // The part `target` of a `type` as an index into `carried`, or -1.
  async carry(type, target) {
    const key = `${type} ${target}`;
    if (!this.carriedAt.has(key)) {
      const part = await (type === 'package' ? this.embedded(target) : this.carriedPart(type, target)).catch(() => null);
      this.carriedAt.set(key, part ? this.carried.push({ type, ...part }) - 1 : -1);
    }
    return this.carriedAt.get(key);
  }

  async embedded(target) {
    const ext = /\.(\w+)$/.exec(target)?.[1].toLowerCase();
    const max = Math.floor((this.room * 3) / 4);
    const bytes = Object.hasOwn(PACKAGES, ext) && max > 0 ? await this.bytes(target, max) : null;
    if (!bytes || !isZip(bytes)) return null;
    const data = base64(bytes);
    this.room -= data.length;
    return { ext, data };
  }

  async carriedPart(type, target) {
    const src = withoutDecl(await this.text(target));
    const root = carriedRoot(src, type);
    if (!root) return null;
    const { may } = CARRIED[type];
    const own = await this.relsOf(target);
    const [edits, rels] = [[], new Map()];
    for (const el of elementsOf({ kids: [root] })) if (!await this.links(src, el, own, may, edits, rels)) return null;
    for (const [id, rel] of own) {
      if (!UNNAMED.includes(rel.type) || !may.includes(rel.type) || rel.external) continue;
      const at = await this.carry(rel.type, rel.target);
      if (at >= 0) rels.set(id, [id, rel.type, at]);
    }
    const xml = edited(src, edits);
    this.room -= bytesIn(xml);
    return this.room > 0 ? { xml, rels: [...rels.values()] } : null;
  }

  // Where the relationship `rel` goes in the new file: its address, or an
  // index into `media` or `carried`. Null where it cannot.
  async placeOf(rel, may) {
    if (!rel || !may.includes(rel.type)) return null;
    if (rel.type === 'hyperlink') return rel.external && safeTarget(rel.target) ? rel.target : null;
    if (rel.external) return null;
    const at = await (CARRIED[rel.type] ? this.carry(rel.type, rel.target) : this.picture(rel.target));
    return at < 0 ? null : at;
  }

  // Adds what `el` names of the relationships `own` of its part to `rels`, and
  // to `edits` what has to change for it. False when the part cannot do
  // without one that is missing.
  async links(src, el, own, may, edits, rels) {
    const tag = src.slice(el.at[0], el.at[1]);
    let left = tag;
    for (const key of relKeys(el)) {
      const id = el.attrs[key];
      const rel = own.get(id);
      const place = await this.placeOf(rel, may);
      if (place !== null) rels.set(id, [id, rel.type, place]);
      // A chart shows the numbers it has without the table they are from.
      else if (el.name === 'externalData') edits.push(cut(el));
      // A picture kept elsewhere would tell its server who opens the file.
      else if (!rel || (rel.external && rel.type === 'image')) left = withoutAttr(left, key);
      else return false;
    }
    if (left !== tag) edits.push([el.at[0], el.at[1], left]);
    return true;
  }

  // An embedded file that does not go along leaves the picture of it, as Word
  // has for one that is no longer there. False without one.
  async object(src, el, own, may, edits, gone) {
    const file = el.kids.find((k) => EMBEDS.has(k.name));
    if (file && await this.placeOf(own.get(file.attrs['r:id']), may.filter((type) => type === 'package')) !== null) return true;
    if (!descendants(el, 'imagedata').some((x) => x.attrs['r:id'])) return false;
    if (file) {
      gone.add(file);
      edits.push(cut(file));
    }
    edits.push([el.at[0], el.at[1], '<w:pict>'], [el.at[2], el.at[3], '</w:pict>']);
    return true;
  }

  // One header or footer, or null where the new file could not hold it whole.
  // With `lists` it is in them, and can have the parts of HEADER_PARTS.
  async part(target, lists = null) {
    const src = withoutDecl(await this.text(target));
    const [root, kind] = rootOf(src) ?? [];
    if (!root) return null;
    const own = await this.relsOf(target);
    const may = lists ? [...PICTURES, ...HEADER_PARTS] : PICTURES;
    const [edits, rels, gone] = [[], new Map(), new Set()];
    for (const el of elementsOf({ kids: [root] })) {
      if (gone.has(el)) continue;
      if (el.name === 'control' && isW(src, el)) {
        edits.push(cut(el));
        continue;
      }
      if (!await this.links(src, el, own, may, edits, rels)) return null;
      if (!isW(src, el)) continue;
      const type = STYLE_REFS[el.name];
      if (el.name === 'object') {
        if (!await this.object(src, el, own, may, edits, gone)) return null;
      } else if (el.name === 'numPr') edits.push(...(lists ? lists.edits(src, el) : [cut(el)]));
      // A property Word fills in from the file would become that of the new one.
      else if (el.name === 'dataBinding') edits.push(cut(el));
      else if (type) {
        const name = this.styles.take(el.attrs.val, type) ?? (type === 'paragraph' ? this.styles.plain() : null);
        edits.push(name ? withVal(src, el, name) : cut(el));
      } else if (el.name === 'p') {
        const pPr = child(el, 'pPr');
        if (child(pPr, 'pStyle')) continue;
        const style = `<w:pStyle w:val="${escape(this.styles.plain())}"/>`;
        const alone = (x) => x.at[1] === x.at[3];
        if (pPr && !alone(pPr)) edits.push([pPr.at[1], pPr.at[1], style]);
        else if (pPr) edits.push([pPr.at[0], pPr.at[3], `<w:pPr>${style}</w:pPr>`]);
        else if (!alone(el)) edits.push([el.at[1], el.at[1], `<w:pPr>${style}</w:pPr>`]);
        else edits.push([el.at[0], el.at[3], `<w:p><w:pPr>${style}</w:pPr></w:p>`]);
      }
    }
    await this.drawnDiagrams(own, may, rels);
    const xml = edited(src, edits);
    this.room -= bytesIn(xml);
    return this.room > 0 ? { kind, says: says(root), xml, rels: [...rels.values()] } : null;
  }

  // A diagram names the drawing of itself, for programs that cannot lay it
  // out, among its data and not in the header.
  async drawnDiagrams(own, may, rels) {
    for (const [, type, at] of [...rels.values()]) {
      if (type !== 'diagramData') continue;
      for (const [, id] of this.carried[at].xml.matchAll(/\srelId="([^"]+)"/g)) {
        const rel = own.get(id);
        const place = rel?.type === 'diagramDrawing' ? await this.placeOf(rel, may) : null;
        if (place !== null) rels.set(id, [id, rel.type, place]);
      }
    }
  }

  // The index into `parts` for a reference. One that is lost leaves an empty
  // one, or the pages would show that of the section before.
  async ref(kind, target) {
    const found = this.parts.findIndex((p) => p.target === target && p.kind === kind);
    if (found >= 0) return found;
    const read = async (lists) => {
      const part = await this.part(target, lists).catch(() => null);
      return part?.kind === kind ? part : null;
    };
    const plain = await read(null);
    const full = await read(this.lists);
    return this.parts.push({ kind, target, plain, full: full && full.xml !== plain?.xml ? full : null }) - 1;
  }
}

// What a file has around its text as { value, kept, lost }: the `page` to keep,
// and how many headers and footers that say something are in it and are not.
// `sections` are the w:sectPr of the file as text, in order. `rels` are the
// relationships of the document; relsOf(part), text(part) and bytes(part, max)
// read the others. `styles` is the text of the styles part and `own` the
// export's own ids and names of styles.
export async function readPage({ sections, rels, relsOf, text, bytes, styles: stylesText, own }) {
  const part = (type) => [...rels.values()].find((r) => r.type === type && !r.external)?.target;
  const read = async (type) => (part(type) ? withoutDecl(await text(part(type)).catch(() => '')) : '');
  const styles = new Styles(stylesText, own);
  let lists = new Lists('', styles);
  try {
    lists = new Lists(await read('numbering'), styles);
  } catch {
    // The headers are still there without their lists.
  }
  const reader = new PageReader({ relsOf, text, bytes, styles, lists });
  const out = [];
  // A file can say nothing of its pages. Word has its own size for them then,
  // which is not that of the export.
  for (const raw of sections.length ? sections.slice(0, MAX_SECTIONS + 1) : ['<w:sectPr/>']) {
    const sect = child(parseXml(raw, true), 'sectPr');
    const refs = [];
    for (const kind of Object.keys(ROOTS)) {
      for (const el of children(sect, `${kind}Reference`)) {
        const rel = rels.get(el.attrs['r:id'] ?? el.attrs.id);
        const pages = el.attrs.type ?? 'default';
        if (!rel || rel.external || !PAGES.includes(pages) || refs.some((r) => r[0] === kind && r[1] === pages)) continue;
        refs.push([kind, pages, await reader.ref(kind, rel.target)]);
      }
    }
    out.push({ props: sectionProps(raw), refs });
  }
  const settings = await read('settings');
  let evenAndOdd = false;
  try {
    evenAndOdd = isOn(child(child(parseXml(settings), 'settings'), 'evenAndOddHeaders'));
  } catch {
    // The text does not need them.
  }
  const theme = await read('theme');

  const pagesOnly = { v: 1, sections: out.map(({ props }) => ({ props, refs: [] })), parts: [], media: [], styles: '', defaults: '' };
  const result = (full) => {
    const { parts } = reader;
    const held = (p) => (full && p.full) || p.plain;
    const kept = parts.filter((p) => held(p)?.says).length;
    const lost = parts.filter((p) => !held(p)).length;
    if (!kept) return { page: pagesOnly, kept, lost };
    const page = {
      v: 1,
      sections: out,
      parts: parts.map(({ kind, plain, full: more }) => ({
        ...(plain ? { xml: plain.xml, rels: plain.rels } : { xml: `<w:${ROOTS[kind]} xmlns:w="${W}"><w:p/></w:${ROOTS[kind]}>`, rels: [] }),
        ...(full && more ? { full: { xml: more.xml, rels: more.rels } } : {}),
      })),
      media: reader.media,
      styles: styles.xml(),
      defaults: styles.defaultsXml(),
    };
    if (full) page.full = { styles: styles.xml(lists), lists: lists.xml(), carried: reader.carried };
    if (evenAndOdd) page.evenAndOdd = true;
    const themed = /Theme="|theme(Color|Fill)=|:schemeClr\b|"\+m[nj]-/;
    const texts = [page.styles, page.defaults, page.full?.styles, ...[...page.parts, ...page.parts.map((p) => p.full), ...(page.full?.carried ?? [])].map((p) => p?.xml)];
    if (theme && texts.some((s) => s && themed.test(s)) && isTheme(theme)) page.theme = theme;
    return { page, kept, lost };
  };
  // A style can be in a list when no header says so itself.
  const more = reader.parts.some((p) => p.full) || styles.xml(lists) !== styles.xml();
  const none = { page: pagesOnly, kept: 0, lost: reader.parts.filter((p) => (p.plain ?? p.full)?.says ?? true).length };
  // As much as the attribute has room for.
  for (const attempt of [...(more ? [() => result(true)] : []), () => result(false), () => none]) {
    const { page, kept, lost } = attempt();
    // The attribute takes no control characters, and JSON only escapes some.
    const value = JSON.stringify(page).replace(/[\x7f-\x9f]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`);
    if (bytesIn(value) <= MAX_PAGE) return { value, kept, lost };
  }
  return { value: null, kept: 0, lost: reader.parts.length };
}

function isTheme(src) {
  let root;
  try {
    root = child(parseXml(src, true), 'theme');
  } catch {
    return false;
  }
  return Boolean(root) && ![...elementsOf(root)].some((el) => relKeys(el).length);
}

// --- writing

// What a `page` value adds to the file that is written, or null when it is not
// one that this can write. `set` is the page setup of the document (`withSetup`
// in docx-setup.js), and what a person chose in it goes over the value.
export function pageWriter(value, set = null) {
  const page = fromFile(value);
  if (!set || !Object.keys(set.keys).length) return page;
  return withSetup(page ?? new PageWriter({
    sections: [{ props: '', refs: [] }], parts: [], media: [], carried: [], lists: null, styles: '', defaults: '', theme: null, evenAndOdd: false,
  }), set);
}

function fromFile(value) {
  if (!value) return null;
  for (const full of [true, false]) {
    try {
      const page = JSON.parse(value);
      // It can have the names of authors only (dom/file-authors.js).
      if (!page.parts && page.names) return null;
      if (full && !page.full) continue;
      return checked(page, full ? page.full : null);
    } catch (err) {
      console.warn('The headers and footers could not be saved:', err);
    }
  }
  return null;
}

function checked(page, full) {
  const media = page.media.map(([ext, data]) => {
    if (!Object.hasOwn(MEDIA, ext)) throw new Error('a picture');
    return { ext, type: MEDIA[ext], bytes: fromBase64(data) };
  });
  const simple = (type, to) => (type === 'hyperlink' ? safeTarget(to) : ['image', 'hdphoto'].includes(type) && Boolean(media[to]));
  const carried = full ? checkCarried(full.carried, simple) : [];
  const parts = page.parts.map((part) => {
    const { xml, rels } = (full && part.full) || part;
    const [root, kind] = rootOf(xml);
    checkRels(root, rels, (type, to) => simple(type, to) || (HEADER_PARTS.includes(type) && carried[to]?.type === type));
    return { kind, xml, rels };
  });
  const styles = full ? full.styles : page.styles;
  if (!plainKids(styles, ['style']) || !plainKids(page.defaults, ['docDefaults']) || (page.theme && !isTheme(page.theme))) throw new Error('the look');
  const lists = full ? checkLists(full.lists, [styles, ...parts.map((p) => p.xml)]) : null;
  const sections = page.sections.map(({ props, refs }) => {
    const good = refs.every(([kind, pages, at]) => parts[at]?.kind === kind && PAGES.includes(pages));
    if (!good) throw new Error('a section');
    return { props: sectionProps(`<w:sectPr>${props}</w:sectPr>`), refs };
  });
  if (!sections.length) return null;
  return new PageWriter({ sections, parts, media, carried, lists, styles, defaults: page.defaults, theme: page.theme, evenAndOdd: page.evenAndOdd === true });
}

class PageWriter {
  constructor(page) {
    Object.assign(this, page);
    // The section last written, and the relationship of each part.
    this.last = -1;
    this.ids = new Map();
  }

  // How wide the text of section `n` is, in twips, or null.
  width(n) {
    const sect = child(parseXml(`<w:sectPr>${this.sections[n].props}</w:sectPr>`), 'sectPr');
    const num = (el, name) => Number(el?.attrs[name]) || 0;
    const [size, margin, cols] = ['pgSz', 'pgMar', 'cols'].map((name) => child(sect, name));
    const count = Math.max(1, num(cols, 'num'));
    const gaps = (count - 1) * (cols?.attrs.space === undefined ? 720 : num(cols, 'space'));
    const width = Math.floor((num(size, 'w') - num(margin, 'left') - num(margin, 'right') - num(margin, 'gutter') - gaps) / count);
    return width >= 720 ? width : null;
  }

  // The w:sectPr that ends section `n`. A header the section does not have is
  // that of the one before, which may be gone with its text. relOf(kind, part)
  // is the relationship to a part, by its index.
  xml(n, relOf) {
    const from = this.last === n - 1 ? n : 0;
    this.last = n;
    const refs = new Map();
    for (const { refs: own } of this.sections.slice(from, n + 1)) for (const [kind, pages, at] of own) refs.set(`${kind} ${pages}`, [kind, pages, at]);
    let out = '';
    for (const [kind, pages, at] of refs.values()) {
      if (!this.ids.has(at)) this.ids.set(at, relOf(kind, at));
      out += `<w:${kind}Reference w:type="${pages}" r:id="${this.ids.get(at)}"/>`;
    }
    return `<w:sectPr>${out}${this.sections[n].props}</w:sectPr>`;
  }
}
