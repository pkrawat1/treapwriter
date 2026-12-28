// What headers and footers of a .docx have in other parts of the file: the
// lists they are numbered by, and charts, diagrams and embedded files. As with
// the headers themselves (docx-page.js), the value can come from a peer, so
// what is written is checked as if nobody had read it.
import { child, children, descendants, parseXml, valOf } from './docx-xml.js';
import {
  OFFICE, bareEdits, cut, editedPart, elementsOf, fromBase64, isW, plainKids, relKeys, usualPrefixes, withVal,
} from './docx-raw.js';

const OOXML = 'application/vnd.openxmlformats-officedocument';
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006';
const MS = 'http://schemas.microsoft.com/office';
const PICTURES = ['image', 'hdphoto', 'hyperlink'];
const CHART_PARTS = [...PICTURES, 'package', 'chartStyle', 'chartColorStyle', 'themeOverride'];

// The parts that go along, by the type of the relationship to them: the root
// of each, the type it has in the new file, and the relationships it `may`
// have itself. None leads back to one above it.
export const CARRIED = {
  chart: { rel: `${OFFICE}/chart`, root: ['chartSpace', `${DRAWING}/chart`], type: `${OOXML}.drawingml.chart+xml`, folder: 'charts', may: [...CHART_PARTS, 'chartUserShapes'] },
  chartEx: { rel: `${MS}/2014/relationships/chartEx`, root: ['chartSpace', `${MS}/drawing/2014/chartex`], type: 'application/vnd.ms-office.chartex+xml', folder: 'charts', may: CHART_PARTS },
  chartStyle: { rel: `${MS}/2011/relationships/chartStyle`, root: ['chartStyle', `${MS}/drawing/2012/chartStyle`], type: 'application/vnd.ms-office.chartstyle+xml', folder: 'charts', may: [] },
  chartColorStyle: { rel: `${MS}/2011/relationships/chartColorStyle`, root: ['colorStyle', `${MS}/drawing/2012/chartStyle`], type: 'application/vnd.ms-office.chartcolorstyle+xml', folder: 'charts', may: [] },
  themeOverride: { rel: `${OFFICE}/themeOverride`, root: ['themeOverride', `${DRAWING}/main`], type: `${OOXML}.themeOverride+xml`, folder: 'theme', may: PICTURES },
  chartUserShapes: { rel: `${OFFICE}/chartUserShapes`, root: ['userShapes', `${DRAWING}/chart`], type: `${OOXML}.drawingml.chartshapes+xml`, folder: 'drawings', may: PICTURES },
  diagramData: { rel: `${OFFICE}/diagramData`, root: ['dataModel', `${DRAWING}/diagram`], type: `${OOXML}.drawingml.diagramData+xml`, folder: 'diagrams', may: PICTURES },
  diagramLayout: { rel: `${OFFICE}/diagramLayout`, root: ['layoutDef', `${DRAWING}/diagram`], type: `${OOXML}.drawingml.diagramLayout+xml`, folder: 'diagrams', may: PICTURES },
  diagramQuickStyle: { rel: `${OFFICE}/diagramQuickStyle`, root: ['styleDef', `${DRAWING}/diagram`], type: `${OOXML}.drawingml.diagramStyle+xml`, folder: 'diagrams', may: [] },
  diagramColors: { rel: `${OFFICE}/diagramColors`, root: ['colorsDef', `${DRAWING}/diagram`], type: `${OOXML}.drawingml.diagramColors+xml`, folder: 'diagrams', may: [] },
  diagramDrawing: { rel: `${MS}/2007/relationships/diagramDrawing`, root: ['drawing', `${MS}/drawing/2008/diagram`], type: 'application/vnd.ms-office.drawingml.diagramDrawing+xml', folder: 'diagrams', may: PICTURES },
  package: { rel: `${OFFICE}/package`, folder: 'embeddings' },
};
export const HEADER_PARTS = ['chart', 'chartEx', 'diagramData', 'diagramLayout', 'diagramQuickStyle', 'diagramColors', 'diagramDrawing', 'package'];
// Those that a part has without naming them.
export const UNNAMED = ['chartStyle', 'chartColorStyle', 'themeOverride'];

// Files that hold no macros. Word names the older kinds after a program that
// is to open them, which is not for a peer to say.
export const PACKAGES = {
  xlsx: `${OOXML}.spreadsheetml.sheet`, docx: `${OOXML}.wordprocessingml.document`, pptx: `${OOXML}.presentationml.presentation`,
};
export const isZip = (bytes) => [0x50, 0x4b, 3, 4].every((b, i) => bytes[i] === b);

// The root of the part `src`, or null when it is not one of a `type`.
export function carriedRoot(src, type) {
  if (!usualPrefixes(src)) return null;
  const [name, ns] = CARRIED[type].root;
  const root = child(parseXml(src, true), name);
  const prefix = root && /^<(?:([\w.-]+):)?/.exec(src.slice(root.at[0]))[1];
  return root?.attrs[prefix ? `xmlns:${prefix}` : 'xmlns'] === ns ? root : null;
}

// `rels` of a part, each [id, type, where it goes]: `good(type, to)` says
// whether it can, and every one the elements of `root` name is there.
export function checkRels(root, rels, good) {
  const ids = new Set(rels.map(([id]) => id));
  if (ids.size !== rels.length || !rels.every(([id, type, to]) => /^[\w.-]+$/.test(id) && good(type, to))) throw new Error('a relationship');
  for (const el of elementsOf({ kids: [root] })) if (relKeys(el).some((key) => !ids.has(el.attrs[key]))) throw new Error('a reference');
}

// The parts of a `page` value, for the file that is written. `good` is that of
// checkRels, for all but the parts here.
export function checkCarried(list, good) {
  return list.map(({ type, ext, data, xml, rels }, n) => {
    if (!Object.hasOwn(CARRIED, type)) throw new Error('a part');
    const { folder, may, type: contentType } = CARRIED[type];
    if (type === 'package') {
      const bytes = Object.hasOwn(PACKAGES, ext) ? fromBase64(data) : [];
      if (!isZip(bytes)) throw new Error('an embedded file');
      return { type, name: `${folder}/page${n + 1}.${ext}`, bytes };
    }
    const root = carriedRoot(xml, type);
    if (!root) throw new Error(`a ${type}`);
    checkRels(root, rels, (kind, to) => may.includes(kind) && (list[to]?.type === kind || good(kind, to)));
    return { type, name: `${folder}/page${n + 1}.xml`, contentType, xml, rels };
  });
}

// The lists of a file that its headers and footers are in, numbered from 1,
// each with a definition numbered from 2, after the two of the export.
export class Lists {
  constructor(src, styles) {
    this.src = src ?? '';
    this.styles = styles;
    const root = child(src ? parseXml(src, true) : null, 'numbering');
    const byId = (name, id) => new Map(children(root, name).filter((el) => isW(this.src, el)).map((el) => [el.attrs[id], el]));
    this.nums = byId('num', 'numId');
    this.abstracts = byId('abstractNum', 'abstractNumId');
    this.taken = new Map();
    this.defs = [];
  }

  // The definition of the list `numId`, which can be that of a list style.
  defOf(numId, hop = true) {
    const def = this.abstracts.get(valOf(this.nums.get(numId), 'abstractNumId'));
    const link = hop && valOf(def, 'numStyleLink');
    if (!link) return def;
    const pPr = child(this.styles.byId.get(link), 'pPr');
    return this.defOf(valOf(child(pPr, 'numPr'), 'numId'), false);
  }

  // The number of the list `numId` in the new file, or null without one.
  take(numId) {
    if (!this.taken.has(numId)) {
      const def = this.defOf(numId);
      if (!def) return null;
      if (!this.defs.includes(def)) this.defs.push(def);
      this.taken.set(numId, { id: this.taken.size + 1, def });
    }
    return this.taken.get(numId).id;
  }

  // The edits that put the paragraph or style with `numPr` in its list.
  edits(src, numPr) {
    const numId = child(numPr, 'numId');
    // With 0 it is in none, whatever its style says.
    if (!numId || numId.attrs.val === '0') return [];
    const id = this.take(numId.attrs.val);
    return [id === null ? cut(numPr) : withVal(src, numId, id)];
  }

  // Asked for once the styles are all taken, as levels name some.
  xml() {
    const { src } = this;
    const bare = (el) => {
      const edits = bareEdits(src, el);
      for (const x of elementsOf(el)) {
        if (['styleLink', 'numStyleLink', 'lvlPicBulletId'].includes(x.name)) edits.push(cut(x));
        if (x.name !== 'pStyle') continue;
        const style = this.styles.taken.get(x.attrs.val);
        edits.push(style ? withVal(src, x, style) : cut(x));
      }
      return edits;
    };
    let out = '';
    this.defs.forEach((def, i) => (out += editedPart(src, def, [...bare(def), [def.at[0], def.at[1], `<w:abstractNum w:abstractNumId="${i + 2}">`]])));
    for (const [numId, { id, def }] of this.taken) {
      const num = this.nums.get(numId);
      out += editedPart(src, num, [...bare(num), [num.at[0], num.at[1], `<w:num w:numId="${id}">`], withVal(src, child(num, 'abstractNumId'), this.defs.indexOf(def) + 2)]);
    }
    return out;
  }
}

// The definitions and the lists in `xml`, as Lists writes them, and how many
// lists there are for `parts` (text) to be in.
export function checkLists(xml, parts) {
  const kids = plainKids(xml, ['abstractNum', 'num']);
  if (!kids) throw new Error('the lists');
  const defs = kids.filter((el) => el.name === 'abstractNum');
  const nums = kids.slice(defs.length);
  const good = kids.slice(0, defs.length).every((el, i) => el.name === 'abstractNum' && el.attrs['w:abstractNumId'] === String(i + 2) && !descendants(el, 'lvlPicBulletId').length)
    && nums.every((el, i) => {
      const def = Number(valOf(el, 'abstractNumId'));
      return el.attrs['w:numId'] === String(i + 1) && Number.isInteger(def) && def >= 2 && def < defs.length + 2 && !descendants(el, 'lvlPicBulletId').length;
    });
  const inLists = (src) => [...src.matchAll(/<w:numId\s[^>]*>/g)].every(([tag]) => Number(/\sw:val\s*=\s*["'](\d+)["']/.exec(tag)?.[1] ?? NaN) <= nums.length);
  if (!good || !parts.every(inLists)) throw new Error('a list');
  const at = nums.length ? nums[0].at[0] - '<x>'.length : xml.length;
  return { defs: xml.slice(0, at), nums: xml.slice(at), count: nums.length };
}

