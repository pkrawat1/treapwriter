// The page setup of a document: its paper, margins, header and footer.
//
// The document keeps it in attributes of its first block, beside what a Word
// file has around its text (OF_DOCUMENT in block.rs). The core hands them on
// when that block goes, tells no view of them with the block, and a copy
// leaves them out. Each thing has a key of its own, so that of two people who
// change different things at once both get theirs. The keys are open ones,
// which an editor from before this saves and passes on without a word. A
// document with none of them prints and exports as it always did.
//
//   size     a name of PAPERS, or twips such as "12240x15840", upright
//   turn     "portrait" or "landscape"
//   margins  "top right bottom left" in twips
//   first    "1" when the first page has a header and footer of its own
//   start    the number of the first page
//   hl ... fr1  the left, middle and right of the header and footer, those of
//            the first page with a 1, as page-text.js has them. One space is a
//            part that was emptied, over what a Word file says.
//
// Every value can come from a peer or a file, so nothing here trusts one.
import { PAGE_SETUP_KEYS } from './format-attrs.js';
import { wordPages } from './export/docx-setup.js';
import { cleanText, partsOf, readsFromRight } from './page-text.js';

const KEY = 'x-tpw-page-';
export const PARTS = ['left', 'center', 'right'];
export const LINES = { header: 'h', footer: 'f', firstHeader: 'h', firstFooter: 'f' };
const partKeys = (line) => ['l', 'm', 'r'].map((at) => `${KEY}${LINES[line]}${at}${line.startsWith('first') ? '1' : ''}`);

export const TWIPS_PER_CM = 1440 / 2.54;
export const PAPERS = {
  A4: [11906, 16838],
  Letter: [12240, 15840],
  Legal: [12240, 20160],
  A3: [16838, 23811],
  A5: [8391, 11906],
};
const toMm = (twips) => Math.round((twips * 254) / 1440) / 10;
const cm = (n) => Math.round(n * TWIPS_PER_CM);
const all = (top, side) => ({ top, right: side, bottom: top, left: side });
export const MARGINS = {
  // What a document without a setup prints with.
  default: all(cm(2), cm(1.8)),
  normal: all(1440, 1440),
  narrow: all(720, 720),
  moderate: all(1440, 1080),
  wide: all(1440, 2880),
};
export const SIDES = ['top', 'right', 'bottom', 'left'];

// The sheets Word takes, in twips.
const MIN_SHEET = 1440;
const MAX_SHEET = 31680;
const MAX_NUMBER = 9999;
// The least that margins leave of a sheet. Those that one person sets and the
// paper that another picks at the same time may not go together.
const MIN_TEXT = 1440;

const empty = () => ['', '', ''];
export const defaults = () => ({
  size: PAPERS.A4,
  landscape: false,
  margins: { ...MARGINS.default },
  differentFirst: false,
  firstNumber: 1,
  header: empty(),
  footer: empty(),
  firstHeader: empty(),
  firstFooter: empty(),
});

export const paperName = (size) =>
  Object.keys(PAPERS).find((name) => PAPERS[name].every((n, i) => Math.abs(n - size[i]) <= 20)) ?? null;

function readSize(value) {
  if (Object.hasOwn(PAPERS, value)) return PAPERS[value];
  const m = /^(\d{4,5})x(\d{4,5})$/.exec(value);
  const size = m && [Number(m[1]), Number(m[2])].sort((a, b) => a - b);
  return size && size[0] >= MIN_SHEET && size[1] <= MAX_SHEET ? size : null;
}

function readMargins(value) {
  if (!/^\d{1,5}( \d{1,5}){3}$/.test(value)) return null;
  const n = value.split(' ').map(Number);
  return n.every((v) => v <= MAX_SHEET) ? Object.fromEntries(SIDES.map((side, i) => [side, n[i]])) : null;
}

const readText = (value) => (value.trim() ? cleanText(value) : '');

// What the attributes `keys` say, over `from`.
function readKeys(keys, from) {
  const out = { ...from };
  const take = (name, read, into) => {
    const value = keys[KEY + name];
    const got = typeof value === 'string' && value !== '' ? read(value) : null;
    if (got !== null) out[into] = got;
  };
  take('size', readSize, 'size');
  take('turn', (v) => (v === 'landscape' || v === 'portrait' ? v === 'landscape' : null), 'landscape');
  take('margins', readMargins, 'margins');
  take('first', (v) => (v === '1' || v === '0' ? v === '1' : null), 'differentFirst');
  take('start', (v) => (/^\d{1,4}$/.test(v) ? Number(v) : null), 'firstNumber');
  for (const line of Object.keys(LINES)) {
    out[line] = partKeys(line).map((key, i) => (typeof keys[key] === 'string' && keys[key] !== '' ? readText(keys[key]) : from[line][i]));
  }
  return out;
}

export function toKeys(setup) {
  const out = {
    [`${KEY}size`]: paperName(setup.size) ?? setup.size.join('x'),
    [`${KEY}turn`]: setup.landscape ? 'landscape' : 'portrait',
    [`${KEY}margins`]: SIDES.map((side) => setup.margins[side]).join(' '),
    [`${KEY}first`]: setup.differentFirst ? '1' : '0',
    [`${KEY}start`]: String(setup.firstNumber),
  };
  for (const line of Object.keys(LINES)) partKeys(line).forEach((key, i) => (out[key] = readText(setup[line][i]) || ' '));
  return out;
}

// The attributes that make `now` of `was`, and no others: writing the paper
// again with the margins would undo what someone else just made of it.
export function changedKeys(was, now) {
  const before = toKeys(was);
  return Object.entries(toKeys(now)).filter(([key, value]) => before[key] !== value);
}

// The setup of the document in `editor`, or null when it has none. What a
// person set here is over what its Word file says.
export function setupOf(editor) {
  const own = editor.pageSetup?.() ?? {};
  const word = wordPages(editor.page?.())?.setup;
  if (!word && !PAGE_SETUP_KEYS.some((key) => own[key])) return null;
  return readKeys(own, { ...defaults(), ...word });
}

// The width, height and margins of the sheet as it lies, with room for text
// whatever the margins say.
export function sheetOf({ size, landscape, margins }) {
  const [width, height] = landscape ? [size[1], size[0]] : size;
  const fit = (a, b, room) => {
    const over = (a + b) / Math.max(room - MIN_TEXT, 1);
    return over > 1 ? [Math.floor(a / over), Math.floor(b / over)] : [a, b];
  };
  const [left, right] = fit(margins.left, margins.right, width);
  const [top, bottom] = fit(margins.top, margins.bottom, height);
  return { width, height, margins: { top, right, bottom, left } };
}

export const hasLines = (setup) =>
  [setup.header, setup.footer, ...(setup.differentFirst ? [setup.firstHeader, setup.firstFooter] : [])].some((line) => line.some(Boolean));

// --- paper

// Any character but the plainest as its number, so that no text ends the
// string it is in, the rule or the <style> element around that.
export const cssString = (text) => `"${text.replace(/[^A-Za-z0-9 ]/gu, (c) => `\\${c.codePointAt(0).toString(16)} `)}"`;

const BOX = { header: 'top', footer: 'bottom' };
const FONT = "font:10pt/1.3 Georgia,'Times New Roman',serif;color:#000";

function boxes(edge, line, says) {
  // An edge with no box at all gets the browser's own line, over the other
  // one that is ours.
  if (!line.some(Boolean)) return `@${edge}-left{content:""}${['center', 'right'].map((at) => `@${edge}-${at}{content:none}`).join('')}`;
  return line.map((text, i) => {
    if (!text) return `@${edge}-${PARTS[i]}{content:none}`;
    const content = partsOf(text).map((p) => {
      if (p.field === 'page' || p.field === 'pages') return `counter(${p.field})`;
      return cssString(p.field ? says[p.field] : p.text);
    });
    const words = partsOf(text).map((p) => p.text ?? says[p.field] ?? '').join('');
    const from = readsFromRight(words) ? ';direction:rtl' : '';
    return `@${edge}-${PARTS[i]}{content:${content.join(' ')};${FONT}${from}}`;
  }).join('');
}

// Less than this is no room for a line.
const LINE_ROOM = 567;
// To a tenth, or a sheet of A4 is one of 210.01 mm that no printer has.
const mm = (twips) => `${toMm(twips)}mm`;

// The @page rules for `setup`, for the pages called `name` or all of them.
// `title` and `date` are what those fields say.
export function pageCss(setup, { name = '', title = '', date = '' } = {}) {
  const { width, height, margins } = sheetOf(setup);
  const says = { title: cleanText(title), date: cleanText(date) };
  const lines = hasLines(setup);
  const has = (line) => setup[line].some(Boolean) || (setup.differentFirst && setup[line === 'header' ? 'firstHeader' : 'firstFooter'].some(Boolean));
  const top = has('header') ? Math.max(margins.top, LINE_ROOM) : margins.top;
  const bottom = has('footer') ? Math.max(margins.bottom, LINE_ROOM) : margins.bottom;
  const put = (header, footer) => (lines ? boxes(BOX.header, header, says) + boxes(BOX.footer, footer, says) : '');
  const sheet = `size:${mm(width)} ${mm(height)};margin:${[top, margins.right, bottom, margins.left].map(mm).join(' ')};`;
  let css = `@page ${name}{${sheet}${put(setup.header, setup.footer)}}`;
  const number = setup.firstNumber === 1 ? '' : `counter-set:page ${setup.firstNumber};`;
  if (number || (lines && setup.differentFirst)) {
    css += `@page ${name}:first{${number}${setup.differentFirst ? put(setup.firstHeader, setup.firstFooter) : ''}}`;
  }
  return css;
}

// --- for a host, in millimetres

const toTwips = (n) => Math.round((n * 1440) / 25.4);
const toLine = (line) => Object.fromEntries(PARTS.map((part, i) => [part, line[i]]));

export function describe(setup) {
  const [width, height] = setup.size.map(toMm);
  return {
    paper: paperName(setup.size) ?? { width, height },
    landscape: setup.landscape,
    margins: Object.fromEntries(SIDES.map((side) => [side, toMm(setup.margins[side])])),
    header: toLine(setup.header),
    footer: toLine(setup.footer),
    differentFirst: setup.differentFirst,
    firstHeader: toLine(setup.firstHeader),
    firstFooter: toLine(setup.firstFooter),
    firstNumber: setup.firstNumber,
  };
}

// `setup` with what `changes`, in the form of describe(), says of it. Throws
// for what is no setup.
export function changed(setup, changes) {
  const out = { ...setup };
  const bad = (what) => {
    throw new RangeError(`treapwriter: not a page setup, by its ${what}`);
  };
  const { paper, margins, firstNumber } = changes;
  if (paper !== undefined) {
    const size = typeof paper === 'string' ? paper : `${toTwips(paper?.width)}x${toTwips(paper?.height)}`;
    out.size = readSize(size) ?? bad('paper');
  }
  if (changes.landscape !== undefined) out.landscape = Boolean(changes.landscape);
  if (changes.differentFirst !== undefined) out.differentFirst = Boolean(changes.differentFirst);
  if (margins !== undefined) {
    out.margins = { ...setup.margins };
    for (const side of SIDES) if (margins?.[side] !== undefined) out.margins[side] = toTwips(margins[side]);
    if (!marginsFit(out)) bad('margins');
  }
  if (firstNumber !== undefined) out.firstNumber = Number.isInteger(firstNumber) && firstNumber >= 0 && firstNumber <= MAX_NUMBER ? firstNumber : bad('firstNumber');
  for (const line of Object.keys(LINES)) {
    if (changes[line] !== undefined) out[line] = PARTS.map((part, i) => (changes[line]?.[part] === undefined ? setup[line][i] : readText(String(changes[line][part]))));
  }
  return out;
}

export function marginsFit(setup) {
  const { width, height } = sheetOf(setup);
  const { top, right, bottom, left } = setup.margins;
  return [top, right, bottom, left].every((n) => Number.isInteger(n) && n >= 0) && left + right <= width - MIN_TEXT && top + bottom <= height - MIN_TEXT;
}
