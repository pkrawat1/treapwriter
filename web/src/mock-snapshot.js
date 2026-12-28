// The mock's side of toJSON/fromJSON: the core's snapshot format
// (crates/treapwriter-core/src/snapshot.rs) read into and written from the flat
// line model of mock-editor.js. Refusals mirror the core's. What the core
// accepts but one line per block cannot hold (merged cells, several blocks
// in a cell, any other nesting) is refused too, rather than flattened.
import {
  markAttrKnown, blockAttrKnown, markAttrValid, blockAttrValid, MAX_PAGE,
} from './format-attrs.js';

const TABLE = 11;
const ROW = 12;
const CELL = 13;
const MAX_KIND = 14;
const MAX_DEPTH = 16;
const ALL_MARKS = 127;
const MAX_AUTHOR = 0xffff;
const MAX_VALUE = 8192;

const utf8 = new TextEncoder();

function fail(block, reason) {
  throw new Error(block === null ? `snapshot: ${reason}` : `snapshot block ${block}: ${reason}`);
}

const natural = (n, max = Number.MAX_SAFE_INTEGER) => Number.isInteger(n) && n >= 0 && n <= max;

// A known key must hold a value the editor's setters take; an unknown one
// may come from a newer client, so it only has to be small.
function checkAttrs(i, attrs, known, valid) {
  if (attrs === undefined) return;
  if (attrs === null || typeof attrs !== 'object') fail(i, 'attrs are not an object');
  for (const [key, value] of Object.entries(attrs)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) fail(i, `attribute key ${JSON.stringify(key)} is malformed`);
    const max = key === 'page' && known === blockAttrKnown ? MAX_PAGE : MAX_VALUE;
    if (typeof value !== 'string' || utf8.encode(value).length > max) fail(i, `value for ${key} is not a short string`);
    if (known(key) && !valid(key, value)) fail(i, `value ${JSON.stringify(value.slice(0, 80))} not allowed for ${key}`);
  }
}

function checkStyle(i, s) {
  if (!natural(s?.author, MAX_AUTHOR)) fail(i, 'author is not an author id');
  if (!natural(s.marks ?? 0, 255)) fail(i, 'marks are not a bit set');
  if (s.marks & ~ALL_MARKS) fail(i, `marks ${s.marks} hold an unknown bit`);
  checkAttrs(i, s.attrs, markAttrKnown, markAttrValid);
}

// Whether cells of `[rowspan, colspan]`, laid out row by row the way HTML
// does, cover every slot of a rectangle once.
function fillsGrid(rows) {
  const taken = rows.map(() => []);
  for (let r = 0; r < rows.length; r++) {
    let c = 0;
    for (const [rowspan, colspan] of rows[r]) {
      while (taken[r][c]) c++;
      if (r + rowspan > rows.length) return false;
      for (let i = r; i < r + rowspan; i++) {
        for (let j = c; j < c + colspan; j++) {
          if (taken[i][j]) return false;
          taken[i][j] = true;
        }
      }
    }
  }
  const width = Math.max(0, ...taken.map((t) => t.length));
  return taken.every((t) => t.length === width && !t.includes(undefined));
}

// Throws unless `snap` is a snapshot the core would load. Returns each
// table's rows as `[rowspan, colspan]` cells, by the table's block index.
function check(snap) {
  if (snap === null || typeof snap !== 'object' || !Array.isArray(snap.blocks)) fail(null, 'expected a snapshot');
  if (snap.v !== 1) fail(null, `version ${snap.v} is not 1`);
  const tables = new Map();
  const open = []; // block index and kind of the blocks around this one
  snap.blocks.forEach((b, i) => {
    if (b === null || typeof b !== 'object') fail(i, 'not a block');
    if (!natural(b.kind, MAX_KIND)) fail(i, `kind ${b.kind} unknown`);
    if (!natural(b.depth)) fail(i, `depth ${b.depth} is not a depth`);
    if (b.depth > open.length) fail(i, `depth ${b.depth} skips a level`);
    if (b.depth >= MAX_DEPTH) fail(i, `depth ${b.depth} is past the limit`);
    open.length = b.depth;
    const parent = open[open.length - 1];
    const wants = { [ROW]: TABLE, [CELL]: ROW }[b.kind];
    if (wants !== undefined && parent?.kind !== wants) fail(i, `kind ${b.kind} does not go there`);
    if (!parent && b.tail?.length) fail(i, 'text outside every block');
    checkAttrs(i, b.attrs, blockAttrKnown, blockAttrValid);
    for (const token of [b.open, b.close]) if (token) checkStyle(i, token);
    for (const run of [...(b.runs ?? []), ...(b.tail ?? [])]) {
      checkStyle(i, run);
      if (typeof run.text !== 'string') fail(i, 'run without text');
      if (/[\n\ufdd0\ufdd1]/.test(run.text)) fail(i, 'text holds a line break or a block token');
    }
    if (b.kind === TABLE) tables.set(i, []);
    else if (b.kind === ROW) tables.get(parent.i).push([]);
    else if (b.kind === CELL) {
      const span = (key) => Math.max(1, Number(b.attrs?.[key] ?? 1));
      tables.get(open[open.length - 2].i).at(-1).push([span('rowspan'), span('colspan')]);
    }
    open.push({ kind: b.kind, i });
  });
  for (const [i, rows] of tables) {
    if (!rows.length) fail(i, 'a table without rows');
  }
  for (const [i, rows] of tables) {
    if (!fillsGrid(rows)) fail(i, "the table's rows or spans do not line up");
  }
  return tables;
}

// A token the snapshot says nothing about is unstyled, by the author of the
// block's first run.
const impliedToken = (block) => ({ marks: 0, attrs: {}, author: block.runs?.[0]?.author ?? 0 });

const plainStyle = (s, author) => s.author === author && !s.marks && !Object.keys(s.attrs).length;

// `entries` is the mock's block walk: `{ entry, target }` in document order,
// where a leaf's spans run on over its line's newline. That newline stands
// for the tokens between two lines, so its style goes on both of them.
export function toSnapshot(entries) {
  const blocks = [];
  let newline = null; // style of the newline in front of the next line
  for (const { entry, target } of entries) {
    const block = { kind: entry.kind, depth: entry.depth, attrs: { ...entry.attrs }, runs: [] };
    blocks.push(block);
    if (target.line === undefined) continue;
    const before = newline;
    newline = null;
    let from = 0;
    for (const [len, author, marks, attrs] of entry.spans) {
      const style = { marks, attrs: { ...attrs }, author };
      const text = entry.text.slice(from, from + len);
      if (text) block.runs.push({ text, ...style });
      if (from + len > entry.text.length) newline = style;
      from += len;
    }
    const { author } = impliedToken(block);
    if (before && !plainStyle(before, author)) block.open = before;
    if (newline && !plainStyle(newline, author)) block.close = newline;
  }
  const snap = { v: 1, blocks };
  check(snap);
  return snap;
}

// The snapshot as the mock keeps a document: its text, runs of one style
// (newlines included), and per-line kinds and attributes, plus the tables
// laid over the lines. Takes the object or its JSON text.
export function fromSnapshot(json) {
  const snap = typeof json === 'string' ? JSON.parse(json) : json;
  const grids = check(snap);
  const out = { text: '', runs: [], kinds: [], lineAttrs: [], tables: [] };
  const line = (block, kind) => {
    if (out.kinds.length) {
      out.text += '\n';
      out.runs.push({ ...(block.open ?? impliedToken(block)), len: 1 });
    }
    for (const { text, marks, attrs, author } of block.runs ?? []) {
      out.text += text;
      out.runs.push({ marks, attrs, author, len: text.length });
    }
    out.kinds.push(kind);
    out.lineAttrs.push(block.attrs ?? {});
  };
  let table = null;
  snap.blocks.forEach((b, i) => {
    const next = snap.blocks[i + 1];
    const holds = (kind) => next?.depth === b.depth + 1 && next.kind === kind;
    if (b.tail?.length) fail(i, 'the mock has no text around nested blocks');
    if (b.kind === TABLE && b.depth === 0) {
      const rows = grids.get(i);
      const cols = rows[0].length;
      if (!cols || rows.some((r) => r.length !== cols || r.some(([rs, cs]) => rs * cs !== 1))) {
        fail(i, 'the mock has no merged cells');
      }
      table = { startLine: out.kinds.length, rows: rows.length, cols, attrs: b.attrs ?? {}, rowAttrs: [], cellAttrs: [] };
      out.tables.push(table);
    } else if (b.kind === ROW && b.depth === 1) {
      table.rowAttrs.push(b.attrs ?? {});
    } else if (b.kind === CELL && b.depth === 2) {
      table.cellAttrs.push(b.attrs ?? {});
      if (next?.depth !== 3 || next.kind === TABLE || snap.blocks[i + 2]?.depth >= 3) fail(i, 'the mock holds one paragraph per cell');
    } else if (b.depth === 0 || (b.depth === 3 && snap.blocks[i - 1].kind === CELL)) {
      line(b, b.depth && !b.kind ? CELL : b.kind);
      return;
    } else {
      fail(i, 'the mock has no nested blocks');
    }
    if (b.runs?.length) fail(i, 'the mock has no text directly in a table');
  });
  if (!out.kinds.length) line({}, 0);
  return out;
}
