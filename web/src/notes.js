// Footnotes and endnotes, as they are kept in the document.
//
// A note is text like any other: ordinary blocks at the end of the document
// with the block attribute `x-tpw-note=<id>`. So it takes formatting, links,
// comments, suggestions, undo and several writers at once as the rest does. Its
// reference is one character of the text, a dagger with the mark attribute
// `x-tpw-note=<id>`. An editor from before notes shows a dagger there and the
// text at the end, and passes both on, since it does so with any `x-` key.
//
// The id starts with `f` for a footnote and `e` for an endnote. Numbers are
// never kept: the order of the references gives them, so writers who add notes
// at once have nothing to agree on. What else carries the key (letters beside a
// dagger, a block in a table, a value that is no id, a dagger in a note) is
// text like any other.

export const NOTE_KEY = 'x-tpw-note';
export const MARK_KEY = 'x-tpw-mark';
export const REF = '\u2020';
const ID = /^[fe][a-z0-9]{1,40}$/;

// The id in the attributes of a block or of text, or null.
export function noteId(attrs) {
  const id = attrs?.[NOTE_KEY];
  return typeof id === 'string' && ID.test(id) ? id : null;
}

export const isEndnote = (id) => id[0] === 'e';

export function newNoteId(endnote = false) {
  let id = endnote ? 'e' : 'f';
  for (const n of crypto.getRandomValues(new Uint8Array(11))) id += (n % 36).toString(36);
  return id;
}

// What a Word file had its author write in place of the number, such as an
// asterisk, or null.
export const markOf = (attrs) => (/^[^\s\p{C}]{1,10}$/u.test(attrs?.[MARK_KEY] ?? '') ? attrs[MARK_KEY] : null);

// The references in the text of a block: { at, id, mark, ins, struck }, `at`
// from its start and `ins` the suggestion it came with.
export function refsIn(text, spans) {
  const refs = [];
  if (!text.includes(REF)) return refs;
  let off = 0;
  for (const [len, , , attrs] of spans) {
    const id = noteId(attrs);
    for (let i = off; id && i < Math.min(off + len, text.length); i++) if (text[i] === REF) refs.push({ at: i, id, mark: markOf(attrs), ins: attrs.ins ?? null, struck: Boolean(attrs.del) });
    off += len;
  }
  return refs;
}

// The words of a run without the references in it.
export const wordsOf = (text, attrs) => (text.includes(REF) && noteId(attrs) ? text.replaceAll(REF, '') : text);

const ROMAN = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];

function roman(n) {
  let out = '';
  for (const [value, letters] of ROMAN) for (; n >= value; n -= value) out += letters;
  return out;
}

// id -> what is shown for it: 1, 2, 3 for footnotes and i, ii, iii for endnotes,
// as in Word, where one with a mark of its own does not count. `refs` are the
// references in order, as { id, mark }.
export function noteLabels(refs) {
  const labels = new Map();
  let [feet, ends] = [0, 0];
  for (const { id, mark } of refs) if (!labels.has(id)) labels.set(id, mark ?? (isEndnote(id) ? roman(++ends) : String(++feet)));
  return labels;
}

// --- in clipboard IR (clipboard-ir.js), where they look the same

function* allRuns(blocks) {
  for (const b of blocks) {
    if (b.table) for (const row of b.table.rows) for (const cell of row) yield* allRuns(cell.blocks);
    else yield* b.inlines ?? [];
  }
}

// The ids of the references in `ir`, in order, each once. Those in a note do not
// count.
export const refIds = (ir) => [...firstRefs(ir).keys()];

function firstRefs(ir) {
  const refs = new Map();
  for (const run of allRuns(ir.filter((b) => !noteId(b.attrs)))) {
    const id = noteId(run.attrs);
    if (id && run.text.includes(REF) && !refs.has(id)) refs.set(id, { id, mark: markOf(run.attrs) });
  }
  return refs;
}

export const hasNotes = (ir) => ir.some((b) => noteId(b.attrs)) || refIds(ir).length > 0;

const without = ({ [NOTE_KEY]: id, [MARK_KEY]: mark, ...attrs }) => (Object.keys(attrs).length ? attrs : undefined);

// A block or a run without the key.
export function withoutNote(of) {
  if (of.attrs?.[NOTE_KEY] === undefined) return of;
  const { attrs, ...rest } = of;
  const left = without(attrs);
  return left ? { ...rest, attrs: left } : rest;
}

// `blocks` with `fn(run, id)`, a list of runs, for each reference in them.
export function mapRefs(blocks, fn) {
  return blocks.map((b) => {
    if (b.table) return { ...b, table: { ...b.table, rows: b.table.rows.map((row) => row.map((cell) => ({ ...cell, blocks: mapRefs(cell.blocks, fn) }))) } };
    if (!b.inlines?.some((run) => run.attrs?.[NOTE_KEY] !== undefined)) return b;
    return { ...b, inlines: b.inlines.flatMap((run) => {
      const id = noteId(run.attrs);
      if (!id) return [withoutNote(run)];
      return run.text.split(REF).flatMap((text, i) => [
        ...(i ? fn({ ...run, text: REF }, id) : []), ...(text ? [withoutNote({ ...run, text })] : []),
      ]);
    }) };
  });
}

// `ir` taken apart for a format that has notes of its own: { body, notes }, with
// `notes` as { id, label, endnote, blocks } in the order of the references and
// the footnotes first. A reference whose note is gone has an empty one. A note
// without a reference is part of the body, so that nobody's text is lost.
export function splitNotes(ir) {
  const labels = noteLabels(firstRefs(ir).values());
  const blocks = new Map([...labels.keys()].map((id) => [id, []]));
  const body = [];
  for (const b of ir) {
    const id = noteId(b.attrs);
    const own = id ? blocks.get(id) : null;
    (own ?? body).push(withoutNote(own ? mapRefs([b], (run) => [withoutNote(run)])[0] : b));
  }
  const notes = [...labels].map(([id, label]) => ({ id, label, endnote: isEndnote(id), blocks: blocks.get(id) }));
  return { body, notes: [...notes.filter((n) => !n.endnote), ...notes.filter((n) => n.endnote)] };
}

// `body` and `notes` as splitNotes gives them, put together.
export function joinNotes(body, notes) {
  const own = ({ id, blocks }) => (blocks.length ? blocks : [{ kind: 0, inlines: [] }]).map((b) => ({ ...b, attrs: { ...b.attrs, [NOTE_KEY]: id } }));
  return [...body, ...notes.flatMap(own)];
}

export const refRun = (id, attrs = null) => ({ text: REF, marks: 0, attrs: { ...attrs, [NOTE_KEY]: id } });

export const plainText = (blocks) => blocks.map((b) => (b.inlines ?? []).map((run) => run.text).join('')).join('\n');

