// What a .docx has around its text: headers and footers, and the sections and
// pages they are on. The editor shows none of it, so it goes from the file
// that is opened into the `page` attribute of the first block (JSON, see
// `readPage`) and from there into the file that is saved. The blocks later
// sections start at have the number of theirs as `section`.
//
// The parts stay as they were written but for what would not hold in the new
// file: references to styles the export has another of, to lists, and to
// document properties that would replace the text on opening. The value can
// come from a peer, so the writer checks all of it again.
import { MAX_PAGE } from '../format-attrs.js';
import { parseXml, child, children, descendants, valOf } from './docx-xml.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const ROOTS = { header: 'hdr', footer: 'ftr' };
const PAGES = ['default', 'first', 'even'];

export const PAGE_RELS = {
  header: `${OFFICE}/header`,
  footer: `${OFFICE}/footer`,
  theme: `${OFFICE}/theme`,
  image: `${OFFICE}/image`,
  hyperlink: `${OFFICE}/hyperlink`,
  hdphoto: 'http://schemas.microsoft.com/office/2007/relationships/hdphoto',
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
const STYLE_REFS = { pStyle: 'paragraph', rStyle: 'character', tblStyle: 'table' };

const MAX_SECTIONS = 9999;
// Left for the styles and the theme.
const ROOM_FOR_LOOK = 512 * 1024;

const isOn = (el) => Boolean(el) && !['0', 'false', 'off'].includes(el.attrs.val);
const bytesIn = (s) => new TextEncoder().encode(s).length;
const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const isW = (src, el) => src.startsWith('<w:', el.at[0]);
const rawOf = (src, el) => src.slice(el.at[0], el.at[3]);
const cut = (el) => [el.at[0], el.at[3], ''];

function* elementsOf(node) {
  for (const el of node.kids) {
    if (typeof el === 'string') continue;
    yield el;
    yield* elementsOf(el);
  }
}

// `src` with each [from, to, text] put in place, those inside another left out.
function edited(src, edits) {
  let out = '';
  let i = 0;
  for (const [from, to, text] of edits.sort((a, b) => a[0] - b[0])) {
    if (from < i) continue;
    out += src.slice(i, from) + text;
    i = to;
  }
  return out + src.slice(i);
}

// The edit that gives `el` another w:val.
const withVal = (src, el, val) => [el.at[0], el.at[1], src.slice(el.at[0], el.at[1]).replace(/(\sw:val\s*=\s*)(?:"[^"]*"|'[^']*')/, (_, name) => `${name}"${escape(val)}"`)];
const withoutAttr = (tag, name) => tag.replace(new RegExp(`\\s${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`), '');

// The attributes of `el` that name a relationship of its part.
const relKeys = (el) => Object.keys(el.attrs).filter((key) => (key.startsWith('r:') || key === 'o:relid') && el.attrs[key]);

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
    const prefixes = [...src.matchAll(/\sxmlns:([\w.-]+)\s*=\s*["']([^"']*)["']/g)];
    const usual = prefixes.every(([, prefix, uri]) => (prefix === 'w') === (uri === W) && (prefix === 'r') === (uri === OFFICE));
    return usual && isW(src, root) && root.attrs['xmlns:w'] === W ? [root, kind] : null;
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
    if (type !== 'paragraph' && id === this.usual[type]) return { character: 'DefaultParagraphFont', table: 'TableNormal' }[type];
    const style = this.byId.get(id);
    if (!style || style.attrs.type !== type) return null;
    if (!this.taken.has(id)) {
      this.taken.set(id, this.isOwn(style) ? `Page${id}` : id);
      this.take(valOf(style, 'basedOn'), type);
    }
    return this.taken.get(id);
  }

  // The style of a paragraph that names none.
  plain() {
    return this.take(this.usual.paragraph, 'paragraph') ?? 'PageNormal';
  }

  // Without lists, which are in a part of their own, and without what only
  // newer versions of Word know, which would have to be declared.
  bare(el) {
    const { src } = this;
    return [...elementsOf(el)].filter((x) => x.name === 'numPr' || !isW(src, x)).map(cut);
  }

  xml() {
    const { src } = this;
    let out = this.usual.paragraph ? '' : '<w:style w:type="paragraph" w:customStyle="1" w:styleId="PageNormal"><w:name w:val="Page Normal"/></w:style>';
    for (const [id, name] of this.taken) {
      const style = this.byId.get(id);
      const { type } = style.attrs;
      const edits = this.bare(style);
      const renamed = name !== id;
      edits.push([style.at[0], style.at[1], `<w:style w:type="${type}"${renamed || style.attrs.customStyle ? ' w:customStyle="1"' : ''} w:styleId="${escape(name)}">`]);
      for (const el of style.kids.filter((k) => k.at)) {
        if (STYLE_EXTRAS.has(el.name)) edits.push(cut(el));
        if (el.name === 'name' && renamed) edits.push(withVal(src, el, `Page ${el.attrs.val}`));
        if (el.name !== 'basedOn') continue;
        const base = this.take(el.attrs.val, type);
        edits.push(base ? withVal(src, el, base) : cut(el));
      }
      const [from, , , to] = style.at;
      const text = edited(src.slice(0, to), [[0, from, ''], ...edits]);
      out += text.endsWith('</w:style>') ? text : `${text}</w:style>`;
    }
    return out;
  }

  defaultsXml() {
    return this.defaults && isW(this.src, this.defaults) ? edited(this.src.slice(0, this.defaults.at[3]), [[0, this.defaults.at[0], ''], ...this.bare(this.defaults)]) : '<w:docDefaults/>';
  }
}

const base64 = (bytes) => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

class PageReader {
  constructor({ rels, relsOf, text, bytes, styles }) {
    Object.assign(this, { rels, relsOf, text, bytes, styles });
    this.parts = [];
    this.media = [];
    this.mediaAt = new Map();
    this.kept = 0;
    this.lost = 0;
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

  // One header or footer, or null where the new file could not hold it whole.
  async part(target) {
    const src = (await this.text(target)).replace(/^\s*<\?xml[^>]*\?>\s*/, '');
    const [root, kind] = rootOf(src) ?? [];
    if (!root) return null;
    const own = await this.relsOf(target);
    const edits = [];
    const rels = new Map();
    for (const el of elementsOf({ kids: [root] })) {
      const tag = src.slice(el.at[0], el.at[1]);
      let left = tag;
      for (const key of relKeys(el)) {
        const id = el.attrs[key];
        const rel = own.get(id);
        // A picture kept elsewhere would tell its server who opens the file.
        if (!rel || (rel.external && rel.type === 'image')) left = withoutAttr(left, key);
        else if (rel.type === 'hyperlink' && rel.external && safeTarget(rel.target)) rels.set(id, [id, 'hyperlink', rel.target]);
        else if (['image', 'hdphoto'].includes(rel.type) && !rel.external) {
          const at = await this.picture(rel.target);
          if (at < 0) return null;
          rels.set(id, [id, rel.type, at]);
        } else return null;
      }
      if (left !== tag) edits.push([el.at[0], el.at[1], left]);
      if (!isW(src, el)) continue;
      const type = STYLE_REFS[el.name];
      // A property Word fills in from the file would become that of the new one.
      if (['numPr', 'dataBinding'].includes(el.name)) edits.push(cut(el));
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
    const xml = edited(src, edits);
    this.room -= bytesIn(xml);
    return this.room > 0 ? { kind, says: says(root), xml, rels: [...rels.values()] } : null;
  }

  // The index into `parts` for a reference. One that is lost leaves an empty
  // one, or the pages would show that of the section before.
  async ref(kind, target) {
    let found = this.parts.findIndex((p) => p.target === target && p.kind === kind);
    if (found >= 0) return found;
    let part = await this.part(target).catch(() => null);
    if (part?.kind !== kind) part = null;
    if (!part) this.lost++;
    else if (part.says) this.kept++;
    part ??= { xml: `<w:${ROOTS[kind]} xmlns:w="${W}"><w:p/></w:${ROOTS[kind]}>`, rels: [] };
    found = this.parts.push({ ...part, kind, target }) - 1;
    return found;
  }
}

// The headers and footers of a file as { value, kept, lost }: the `page` to
// keep, or null when there is nothing in them, and how many that say something
// are in it and are not. `sections` are the w:sectPr of the file as text, in
// order. `rels` are the relationships of the document; relsOf(part), text(part)
// and bytes(part, max) read the others. `styles` is the text of the styles part
// and `own` the export's own ids and names of styles.
export async function readPage({ sections, rels, relsOf, text, bytes, styles, own }) {
  const reader = new PageReader({ rels, relsOf, text, bytes, styles: new Styles(styles, own) });
  const out = [];
  for (const raw of sections.slice(0, MAX_SECTIONS + 1)) {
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
  const { kept, lost } = reader;
  if (!kept) return { value: null, kept, lost };

  const page = {
    v: 1,
    sections: out,
    parts: reader.parts.map(({ xml, rels: own }) => ({ xml, rels: own })),
    media: reader.media,
    styles: reader.styles.xml(),
    defaults: reader.styles.defaultsXml(),
  };
  const part = (type) => [...rels.values()].find((r) => r.type === type && !r.external)?.target;
  const settings = part('settings') && await text(part('settings')).catch(() => null);
  if (settings && isOn(child(child(parseXml(settings), 'settings'), 'evenAndOddHeaders'))) page.evenAndOdd = true;
  const themed = /Theme="|theme(Color|Fill)=|:schemeClr\b|"\+m[nj]-/;
  if (part('theme') && [page.styles, page.defaults, ...page.parts.map((p) => p.xml)].some((s) => themed.test(s))) {
    const theme = await text(part('theme')).then((s) => s.replace(/^\s*<\?xml[^>]*\?>\s*/, '')).catch(() => null);
    if (theme && isTheme(theme)) page.theme = theme;
  }
  // The attribute takes no control characters, and JSON only escapes some.
  const value = JSON.stringify(page).replace(/[\x7f-\x9f]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`);
  return bytesIn(value) <= MAX_PAGE ? { value, kept, lost } : { value: null, kept: 0, lost: kept + lost };
}

function isTheme(src) {
  const root = child(parseXml(src, true), 'theme');
  return Boolean(root) && ![...elementsOf(root)].some((el) => relKeys(el).length);
}

// --- writing

// Whether `src` is only `name` elements of w, naming nothing in other parts.
function isPlain(src, name) {
  if (typeof src !== 'string') return false;
  const kids = parseXml(`<x>${src}</x>`, true).kids[0].kids;
  return kids.every((el) => el.name === name) && [...elementsOf({ kids })].every((el) => isW(`<x>${src}</x>`, el) && !relKeys(el).length);
}

// Every relationship a part names is there and is of a kind the reader keeps.
function checkedPart({ xml, rels }, media) {
  const [root, kind] = rootOf(xml);
  const ids = new Set(rels.map(([id]) => id));
  const good = rels.every(([id, type, to]) => /^[\w.-]+$/.test(id) && (type === 'hyperlink' ? safeTarget(to) : ['image', 'hdphoto'].includes(type) && media[to]));
  if (!good || ids.size !== rels.length) throw new Error('a relationship');
  for (const el of elementsOf({ kids: [root] })) if (relKeys(el).some((key) => !ids.has(el.attrs[key]))) throw new Error('a reference');
  return { kind, xml, rels };
}

// What a `page` value adds to the file that is written, or null when it is not
// one that this can write.
export function pageWriter(value) {
  if (!value) return null;
  try {
    const page = JSON.parse(value);
    const media = page.media.map(([ext, data]) => {
      if (!Object.hasOwn(MEDIA, ext)) throw new Error('a picture');
      return { ext, type: MEDIA[ext], bytes: Uint8Array.from(atob(data), (c) => c.charCodeAt(0)) };
    });
    const parts = page.parts.map((part) => checkedPart(part, media));
    if (!isPlain(page.styles, 'style') || !isPlain(page.defaults, 'docDefaults') || (page.theme && !isTheme(page.theme))) throw new Error('the look');
    const sections = page.sections.map(({ props, refs }) => {
      const good = refs.every(([kind, pages, at]) => parts[at]?.kind === kind && PAGES.includes(pages));
      if (!good) throw new Error('a section');
      return { props: sectionProps(`<w:sectPr>${props}</w:sectPr>`), refs };
    });
    if (!sections.length) return null;
    return new PageWriter({ sections, parts, media, styles: page.styles, defaults: page.defaults, theme: page.theme, evenAndOdd: page.evenAndOdd === true });
  } catch (err) {
    console.warn('The headers and footers could not be saved:', err);
    return null;
  }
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
