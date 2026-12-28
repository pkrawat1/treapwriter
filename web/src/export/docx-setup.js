// The page setup that a Word file has, out of the `page` attribute it is kept
// in (docx-page.js), and one that was set here for the file that is written. Of a file with several sections it is
// that of the first.
import { parseXml, child, children, descendants, valOf } from './docx-xml.js';
import { escape, rawOf, W } from './docx-raw.js';
import { directedPieces } from './docx-rtl.js';
import { cleanText, literal, partsOf, readsFromRight } from '../page-text.js';

const isOn = (el) => Boolean(el) && !['0', 'false', 'off'].includes(el.attrs.val);
const twips = (el, name) => (/^-?\d{1,6}$/.test(el?.attrs[name] ?? '') ? Math.abs(Number(el.attrs[name])) : null);

const FIELD_OF = { PAGE: 'page', NUMPAGES: 'pages', TITLE: 'title', DATE: 'date' };
const fieldIn = (code) => {
  const name = /^\s*(\w+)/.exec(code)?.[1].toUpperCase();
  return Object.hasOwn(FIELD_OF, name ?? '') ? `{${FIELD_OF[name]}}` : null;
};

// The text of a paragraph, tabs in it, and whether it has a picture. What
// Word worked out for a field that is not one of ours is its text.
function textOf(p, more) {
  const out = [];
  let text = ''; // since the last field: Word cuts a word up as it likes
  const open = []; // the fields that are not at their end: { code, field, shown }
  const shows = () => open.every((f) => f.shown && !f.field);
  const put = (s) => {
    if (shows()) text += s;
  };
  const putField = (field) => {
    if (!shows()) return;
    out.push(literal(text), field);
    text = '';
  };
  const walk = (el) => {
    for (const k of el.kids) {
      if (typeof k === 'string') continue;
      if (k.name === 't') put(k.kids.join(''));
      else if (k.name === 'tab' || k.name === 'ptab') put('\t');
      else if (k.name === 'br' || k.name === 'cr') put(' ');
      else if (k.name === 'noBreakHyphen') put('-');
      else if (k.name === 'instrText') {
        if (open.length && !open.at(-1).shown) open.at(-1).code += k.kids.join('');
      } else if (k.name === 'fldChar') {
        const top = open.at(-1);
        if (k.attrs.fldCharType === 'begin') open.push({ code: '', field: null, shown: false });
        else if (k.attrs.fldCharType === 'separate' && top) Object.assign(top, { shown: true, field: fieldIn(top.code) });
        else if (k.attrs.fldCharType === 'end' && top) {
          open.pop();
          const field = top.shown ? top.field : fieldIn(top.code);
          if (field) putField(field);
        }
      } else if (k.name === 'fldSimple') {
        const field = fieldIn(k.attrs.instr ?? '');
        if (field) putField(field);
        else walk(k);
      } else if (['drawing', 'pict', 'object', 'AlternateContent'].includes(k.name)) {
        const boxes = descendants(k.name === 'AlternateContent' ? child(k, 'Choice') ?? k : k, 'txbxContent');
        more.boxes.push(...boxes);
        if (!boxes.length) more.rich = true;
      } else if (!['pPr', 'rPr', 'del', 'moveFrom'].includes(k.name)) walk(k);
    }
  };
  walk(p);
  return out.join('') + literal(text);
}

// Where in a line the text behind each tab is. The styles of Word's own
// headers have a stop in the middle and one at the right.
function stopsOf(p) {
  const tabs = children(child(child(p, 'pPr'), 'tabs'), 'tab').filter((t) => t.attrs.val !== 'clear');
  const stops = tabs.sort((a, b) => (twips(a, 'pos') ?? 0) - (twips(b, 'pos') ?? 0)).map((t) => ({ center: 1, right: 2, end: 2 })[t.attrs.val] ?? 0);
  return stops.length ? stops : [1, 2];
}

function readLine(root) {
  const line = [[], [], []];
  const more = { rich: false, boxes: [] };
  const paragraph = (p) => {
    const parts = textOf(p, more).split('\t');
    const start = { center: 1, right: 2, end: 2 }[valOf(child(p, 'pPr'), 'jc')] ?? 0;
    const stops = stopsOf(p);
    parts.forEach((text, i) => {
      if (text.trim()) line[i ? Math.max(start, stops[Math.min(i, stops.length) - 1]) : start].push(text.trim());
    });
  };
  const blocks = (el) => {
    for (const k of el.kids) {
      if (k.name === 'p') paragraph(k);
      else if (k.name === 'tbl') {
        more.rich = true;
        for (const row of descendants(k, 'tr')) {
          const cells = children(row, 'tc').map((c) => descendants(c, 'p').map((p) => textOf(p, more).replace(/\t/g, ' ').trim()).filter(Boolean).join(' '));
          const last = cells.length - 1;
          cells.forEach((text, i) => text && line[i === 0 ? 0 : i === last ? 2 : 1].push(text));
        }
      } else if (k.kids) blocks(k);
    }
  };
  blocks(root);
  for (let i = 0; i < more.boxes.length && i < 100; i++) blocks(more.boxes[i]);
  return { line: line.map((texts) => cleanText(texts.join(' ')).trim()), rich: more.rich };
}

function read(value) {
  const { sections, parts } = JSON.parse(value);
  if (!sections?.length) return null;
  const sect = child(parseXml(`<w:sectPr>${sections[0].props}</w:sectPr>`), 'sectPr');
  const out = {};
  const size = child(sect, 'pgSz');
  const [w, h] = [twips(size, 'w'), twips(size, 'h')];
  if (w >= 1440 && h >= 1440 && Math.max(w, h) <= 31680) {
    out.size = [Math.min(w, h), Math.max(w, h)];
    out.landscape = w > h;
  }
  const margins = child(sect, 'pgMar');
  const [top, right, bottom, left] = ['top', 'right', 'bottom', 'left'].map((side) => twips(margins, side));
  if ([top, right, bottom, left].every((n) => n !== null && n <= 31680)) out.margins = { top, right, bottom, left: left + (twips(margins, 'gutter') ?? 0) };
  const start = twips(child(sect, 'pgNumType'), 'start');
  if (start !== null && start <= 9999) out.firstNumber = start;
  if (isOn(child(sect, 'titlePg'))) out.differentFirst = true;
  const rich = [];
  for (const [kind, pages, at] of sections[0].refs ?? []) {
    const name = { default: kind, first: kind === 'header' ? 'firstHeader' : 'firstFooter' }[pages];
    if (!name || !parts[at]) continue;
    const got = readLine(parseXml((parts[at].full ?? parts[at]).xml));
    out[name] = got.line;
    if (got.rich) rich.push(name);
  }
  if (!Object.keys(out).length) return null;
  return { setup: out, rich, sections: sections.length };
}

// It is asked for each time a document is printed or its dialog opens, and the
// value can hold megabytes of pictures.
let last = { value: null, got: null };

// What `value` says of the pages as { setup, rich, sections }, or null: `setup`
// in the form page-setup.js has it, `rich` the headers and footers that have
// more than text, `sections` how many there are.
export function wordPages(value) {
  if (!value) return null;
  if (last.value !== value) {
    let got = null;
    try {
      got = read(value);
    } catch {
      // A peer can put anything there.
    }
    last = { value, got };
  }
  return last.got;
}

// --- writing

// The properties of a section in the order the schema has them.
const ORDER = [
  'type', 'pgSz', 'pgMar', 'paperSrc', 'pgBorders', 'lnNumType', 'pgNumType', 'cols', 'vAlign', 'titlePg', 'textDirection',
  'bidi', 'rtlGutter', 'docGrid',
];

// `props` with the elements that `put` has by name, each given the one that is
// there and returning its own text, or '' for none.
function withProps(props, put) {
  const raw = `<w:sectPr>${props}</w:sectPr>`;
  const there = new Map(child(parseXml(raw, true), 'sectPr').kids.filter((k) => k.at).map((el) => [el.name, el]));
  return ORDER.map((name) => (put[name] ? put[name](there.get(name)) : there.has(name) ? rawOf(raw, there.get(name)) : '')).join('');
}

const DISTANCE = 708; // from the edge of the sheet to a header, as Word has it

const LINES = [['header', 'header', 'default', 'h'], ['footer', 'footer', 'default', 'f'], ['firstHeader', 'header', 'first', 'h'], ['firstFooter', 'footer', 'first', 'f']];
const FIELD_CODE = { page: 'PAGE', pages: 'NUMPAGES', title: 'TITLE', date: 'DATE \\@ "d MMMM yyyy"' };

function lineXml(kind, line, width, says) {
  const run = (text, rtl) => `<w:r>${rtl ? '<w:rPr><w:rtl/></w:rPr>' : ''}<w:t xml:space="preserve">${escape(text)}</w:t></w:r>`;
  const parts = line.map((text) => {
    // The numbers in a part that reads from the right go with its words.
    const rtl = readsFromRight(partsOf(text).map((p) => p.text ?? says[p.field] ?? '').join(''));
    return partsOf(text).map((p) => {
      if (!p.field) return directedPieces(p.text, rtl).map(([piece, right]) => run(piece, right)).join('');
      return `<w:fldSimple w:instr=" ${escape(FIELD_CODE[p.field])} ">${run(says[p.field] ?? '1', rtl)}</w:fldSimple>`;
    }).join('');
  });
  while (parts.length > 1 && !parts.at(-1)) parts.pop();
  const root = kind === 'header' ? 'hdr' : 'ftr';
  const tabs = `<w:tabs><w:tab w:val="center" w:pos="${Math.round(width / 2)}"/><w:tab w:val="right" w:pos="${width}"/></w:tabs>`;
  return `<w:${root} xmlns:w="${W}"><w:p><w:pPr>${tabs}<w:spacing w:before="0" w:after="0"/></w:pPr>${parts.join('<w:r><w:tab/></w:r>')}</w:p></w:${root}>`;
}

// `writer` (a PageWriter) with what was set in the document over what the file
// had. `keys` are the attributes of page-setup.js that were set and `setup` all
// that is so with them, `title` and `date` what those fields say now. What
// nobody touched stays as the file had it, a header with its pictures too. It
// holds for every section, but each keeps the way its sheets lie, and where its
// numbers start, unless that was set.
export function withSetup(writer, { keys, setup, title = '', date = '' }) {
  const has = (name) => Boolean(keys[`x-tpw-page-${name}`]);
  const says = { title: cleanText(title), date };
  writer.sections = writer.sections.map(({ props, refs }, n) => ({
    refs,
    props: withProps(props, {
      ...((has('size') || has('turn') || !props.includes('<w:pgSz')) && {
        pgSz(el) {
          const [w, h] = [twips(el, 'w'), twips(el, 'h')];
          const [short, long] = has('size') || !w || !h ? setup.size : [Math.min(w, h), Math.max(w, h)];
          const wide = has('turn') || !w || !h ? setup.landscape : w > h;
          return wide ? `<w:pgSz w:w="${long}" w:h="${short}" w:orient="landscape"/>` : `<w:pgSz w:w="${short}" w:h="${long}"/>`;
        },
      }),
      ...((has('margins') || !props.includes('<w:pgMar')) && {
        pgMar(el) {
          const { top, right, bottom, left } = setup.margins;
          // Behind a narrow margin a header at the usual place pushes the text down.
          const from = (name, room) => Math.min(twips(el, name) ?? DISTANCE, Math.floor(room / 2));
          return `<w:pgMar w:top="${top}" w:right="${right}" w:bottom="${bottom}" w:left="${left}" w:header="${from('header', top)}" w:footer="${from('footer', bottom)}" w:gutter="0"/>`;
        },
      }),
      ...(has('first') && { titlePg: () => (setup.differentFirst ? '<w:titlePg/>' : '') }),
      ...(has('start') && n === 0 && {
        pgNumType: (el) => `<w:pgNumType${el?.attrs['w:fmt'] ? ` w:fmt="${escape(el.attrs['w:fmt'])}"` : ''} w:start="${setup.firstNumber}"/>`,
      }),
    }),
  }));
  const width = twips(child(child(parseXml(`<w:sectPr>${writer.sections[0].props}</w:sectPr>`), 'sectPr'), 'pgSz'), 'w');
  const room = Math.max(1440, width - setup.margins.left - setup.margins.right);
  for (const [name, kind, pages, letter] of LINES) {
    if (!['l', 'm', 'r'].some((at) => has(`${letter}${at}${pages === 'first' ? '1' : ''}`))) continue;
    // Word has the pages with even numbers show one of their own, where a file
    // asks for it. What is set here is for all of them.
    const mine = (ref) => ref[0] === kind && (ref[1] === pages || (pages === 'default' && ref[1] === 'even'));
    for (const section of writer.sections) section.refs = section.refs.filter((ref) => !mine(ref));
    if (!setup[name].some(Boolean)) continue;
    const at = writer.parts.push({ kind, xml: lineXml(kind, setup[name], room, says), rels: [] }) - 1;
    writer.sections[0].refs.push([kind, pages, at], ...(pages === 'default' && writer.evenAndOdd ? [[kind, 'even', at]] : []));
  }
  return writer;
}
