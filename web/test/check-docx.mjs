// What a .docx has to hold to be a valid one, for the tests that write them.
import assert from 'node:assert/strict';
import { unzipStore } from '../src/export/zip.js';
import { parseXml, child, children } from '../src/export/docx-xml.js';

const SECT_ORDER = ('headerReference footerReference footnotePr endnotePr type pgSz pgMar paperSrc pgBorders lnNumType pgNumType cols formProt vAlign noEndnote titlePg '
  + 'textDirection bidi rtlGutter docGrid printerSettings sectPrChange').split(' ');
const dec = new TextDecoder();
const attrOf = (el, name) => el.attrs[name];

function* all(node) {
  for (const el of node.kids) {
    if (typeof el === 'string') continue;
    yield el;
    yield* all(el);
  }
}

// Every prefix in `xml` is declared where it is used.
function checkPrefixes(xml, name) {
  const open = [new Set(['xml', 'xmlns'])];
  for (const [, close, tag, attrs, alone] of xml.replace(/<\?[^>]*\?>/g, '').matchAll(/<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g)) {
    if (close) {
      open.pop();
      continue;
    }
    const known = new Set([...open.at(-1), ...[...attrs.matchAll(/\sxmlns:([\w.-]+)=/g)].map((m) => m[1])]);
    for (const [, prefix] of `${tag}${attrs.replace(/"[^"]*"|'[^']*'/g, '')}`.matchAll(/([\w.-]+):[\w.-]/g)) assert.ok(known.has(prefix), `${name}: the prefix ${prefix} is not declared`);
    if (!alone) open.push(known);
  }
  assert.equal(open.length, 1, `${name}: tags do not match`);
}

// Checks the archive as a program that opens it would, and gives its parts as
// text by name, pictures as bytes.
export function checkDocx(bytes) {
  const zip = unzipStore(bytes);
  const names = [...zip.keys()];
  assert.equal(new Set(names.map((n) => n.toLowerCase())).size, names.length, 'two parts of one name');
  const isXml = (name) => /\.(xml|rels)$/.test(name);
  const files = new Map(names.map((name) => [name, isXml(name) ? dec.decode(zip.get(name)) : zip.get(name)]));
  const trees = new Map();
  for (const [name, data] of files) {
    if (!isXml(name)) continue;
    trees.set(name, parseXml(data));
    checkPrefixes(data, name);
    for (const el of all(trees.get(name))) assert.ok(el.name, name);
  }

  const types = child(trees.get('[Content_Types].xml'), 'Types');
  const byExt = new Map(children(types, 'Default').map((d) => [d.attrs.Extension, d.attrs.ContentType]));
  const byName = new Map(children(types, 'Override').map((o) => [o.attrs.PartName.slice(1), o.attrs.ContentType]));
  assert.equal(byName.size, children(types, 'Override').length, 'one content type per part');
  for (const name of byName.keys()) assert.ok(files.has(name), `a content type for ${name}, which is not there`);
  const typeOf = (name) => byName.get(name) ?? byExt.get(name.split('.').pop());

  const styles = children(child(trees.get('word/styles.xml'), 'styles'), 'style');
  const ids = styles.map((s) => s.attrs.styleId);
  const titles = styles.map((s) => attrOf(child(s, 'name'), 'val').toLowerCase());
  assert.equal(new Set(ids).size, ids.length, 'style ids are unique');
  assert.equal(new Set(titles).size, titles.length, 'style names are unique');
  for (const s of styles) if (child(s, 'basedOn')) assert.ok(ids.includes(child(s, 'basedOn').attrs.val), `${s.attrs.styleId} is based on a style`);

  // What a list is numbered by is there, and definitions come before lists.
  const numbering = child(trees.get('word/numbering.xml'), 'numbering')?.kids.filter((k) => k.name) ?? [];
  const lists = new Set(children({ kids: numbering }, 'num').map((n) => n.attrs.numId));
  const defs = new Set(children({ kids: numbering }, 'abstractNum').map((n) => n.attrs.abstractNumId));
  assert.equal(lists.size + defs.size, numbering.length, 'list ids are unique');
  assert.ok(numbering.slice(0, defs.size).every((n) => n.name === 'abstractNum'), 'the order in w:numbering');
  for (const n of numbering.slice(defs.size)) assert.ok(defs.has(child(n, 'abstractNumId').attrs.val), `the list ${n.attrs.numId} has a definition`);

  const reached = new Set(['[Content_Types].xml']);
  for (const name of files.keys()) {
    if (name === '[Content_Types].xml') continue;
    assert.ok(typeOf(name), `${name} has a content type`);
    if (name.endsWith('.rels') || !isXml(name)) continue;
    const relsName = name.replace(/[^/]*$/, (last) => `_rels/${last}.rels`);
    const rels = new Map(children(child(trees.get(relsName) ?? { kids: [] }, 'Relationships'), 'Relationship').map((r) => [r.attrs.Id, r.attrs]));
    for (const { Target, Type, TargetMode } of rels.values()) {
      if (TargetMode === 'External') continue;
      const target = new URL(Target, `file:///${name}`).pathname.slice(1);
      assert.ok(files.has(target), `${name} refers to ${target}`);
      reached.add(target);
      const kind = Type.split('/').pop();
      const want = { image: /^image\//, hdphoto: /^image\//, theme: /\.theme\+xml$/, package: /\.(sheet|document|presentation)$/, diagramQuickStyle: /\.diagramStyle\+xml$/ }[kind] ?? new RegExp(`\\.${{ chartUserShapes: 'chartshapes' }[kind] ?? kind}\\+xml$`, 'i');
      assert.match(typeOf(target), want, `${target} is a ${kind}`);
    }
    for (const el of all(trees.get(name))) {
      for (const [key, value] of Object.entries(el.attrs)) if (/^r:(id|embed|link|pict)$/.test(key) && value) assert.ok(rels.has(value), `${name}: ${el.name} refers to ${value}`);
      if (el.name === 'numId') assert.ok(el.attrs.val === '0' || lists.has(el.attrs.val), `${name}: the list ${el.attrs.val}`);
      if (['pStyle', 'rStyle', 'tblStyle'].includes(el.name)) assert.ok(ids.includes(el.attrs.val), `${name}: the style ${el.attrs.val}`);
      if (el.name !== 'sectPr') continue;
      const order = el.kids.map((k) => SECT_ORDER.indexOf(k.name === 'footerReference' ? 'headerReference' : k.name));
      assert.ok(order.every((n, i) => n >= 0 && (i === 0 || n >= order[i - 1])), `${name}: the order in w:sectPr`);
      const refs = el.kids.filter((k) => /Reference$/.test(k.name)).map((k) => `${k.name} ${k.attrs.type}`);
      assert.equal(new Set(refs).size, refs.length, 'one header of a kind per section');
    }
  }
  for (const kind of ['footnote', 'endnote']) {
    const refs = [...all(trees.get('word/document.xml'))].filter((el) => el.name === `${kind}Reference`).map((el) => el.attrs.id);
    const notes = children(child(trees.get(`word/${kind}s.xml`) ?? { kids: [] }, `${kind}s`), kind);
    assert.deepEqual(notes.filter((n) => !n.attrs.type).map((n) => n.attrs.id), refs, `every ${kind} has one reference`);
    if (refs.length) assert.deepEqual(notes.slice(0, 2).map((n) => [n.attrs.type, n.attrs.id]), [['separator', '-1'], ['continuationSeparator', '0']]);
    for (const n of notes) assert.equal(n.kids.at(-1)?.name, 'p', `a ${kind} ends in a paragraph`);
  }
  for (const name of files.keys()) if (/^word\/(header|footer|theme|media|charts|diagrams|drawings|embeddings)[^_]*$/.test(name)) assert.ok(reached.has(name), `nothing refers to ${name}`);
  return files;
}
