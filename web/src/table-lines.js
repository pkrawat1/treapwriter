// A table where there can be none comes in as its text. What is suggested
// about its rows and columns is then about that text, or it would read as if
// nobody had doubted it.
const OPS = ['ins', 'del'];

// `runs` with what `sug` ({ ins, del }) says, where a run says nothing itself.
export const suggestedRuns = (runs, sug) => (OPS.some((op) => sug?.[op])
  ? runs.map((run) => ({ ...run, attrs: { ...pick(sug), ...run.attrs } }))
  : runs);

// The same of whole blocks.
export const suggestedBlocks = (blocks, sug) => (OPS.some((op) => sug?.[op])
  ? blocks.map((b) => {
    if (b.table) return { ...b, table: { ...b.table, sug: { ...pick(sug), ...b.table.sug } } };
    if (b.image) return { ...b, sug: { ...pick(sug), ...b.sug } };
    // A struck paragraph goes by its text and a break (see joinStruck).
    return { ...b, inlines: suggestedRuns(b.inlines, sug), ...((sug.ins || b.sug) && { sug: { ...(sug.ins && { ins: sug.ins }), ...b.sug } }) };
  })
  : blocks);

// What is suggested about the tab before cell `i` of a row that becomes a
// line: it goes with that cell, or with those before it if they all go.
export function tabBefore(cells, i) {
  const out = {};
  for (const op of OPS) {
    const before = cells.slice(0, i).every((c) => c.sug?.[op]) ? cells[0].sug[op] : null;
    const value = cells[i].sug?.[op] ?? before;
    if (value) out[op] = value;
  }
  return OPS.some((op) => out[op]) ? out : null;
}

// Strikes the breaks that go with struck lines. `struck` has, for each of
// `blocks`, the suggestion that takes it out, or null. The break after a line
// goes with it, and before the last ones, which have none after, the one above.
export function joinStruck(blocks, struck) {
  let tail = blocks.length;
  while (tail > 0 && struck[tail - 1]) tail--;
  return blocks.map((b, i) => {
    const join = i > 0 && !b.image && (i >= tail ? struck[i] : struck[i - 1]);
    return join ? { ...b, sug: { join, ...b.sug } } : b;
  });
}

const pick = (sug) => Object.fromEntries(OPS.filter((op) => sug?.[op]).map((op) => [op, sug[op]]));
