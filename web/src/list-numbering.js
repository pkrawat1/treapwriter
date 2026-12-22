// What number each ordered list item shows. The view, the exports, the
// clipboard and the mock all count with this, and `Editor::lists_before`
// walks the same rules backwards.
//
// A list ends at a block that is not a list item, at an item less deep than
// its own and at one of another kind on its level. An ordered item starts a
// list at 1 or counts on from the one above it, unless its start attribute
// says otherwise: a number sets it, and 'continue' goes on from the last
// ordered item at its level wherever that is. A table's cells are numbered on
// their own, each with a fresh ListNumbering.

const BULLET = 9;
const ORDERED = 10;
const TASK = 14;

export class ListNumbering {
  // `lists` is what listsBefore returns, [kind, number, …] by level.
  constructor(lists = []) {
    this.open = [];
    this.last = [];
    for (let level = 0; 2 * level < lists.length; level++) {
      if (lists[2 * level]) this.open[level] = lists[2 * level];
      if (lists[2 * level + 1]) this.last[level] = lists[2 * level + 1];
    }
  }

  // A block that is not a list item.
  end() {
    this.open.length = 0;
  }

  // Counts the next list item and returns its number, null if it is not
  // ordered.
  item(kind, level, start) {
    const number = kind === ORDERED ? this.next(level, start) : null;
    this.open.length = level;
    this.open[level] = kind;
    if (number !== null) this.last[level] = number;
    return number;
  }

  // The number an ordered item at `level` would get, without counting it.
  next(level, start) {
    if (start === 'continue') return (this.last[level] ?? 0) + 1;
    if (Number(start) > 0) return Number(start);
    return this.open[level] === ORDERED ? this.last[level] + 1 : 1;
  }

  // The start attribute that makes the next ordered item at `level` show
  // `number`: none when it would anyway, so that it keeps counting along.
  startFor(level, number) {
    if (this.next(level, null) === number) return null;
    return this.next(level, 'continue') === number ? 'continue' : String(number);
  }
}

// The numbers of the ordered items among clipboard or export blocks (see
// clipboard-ir.js), null for every other block. A block's `number` overrides
// the count: copying part of a list keeps the numbers it showed.
export function numberBlocks(blocks) {
  const numbering = new ListNumbering();
  return blocks.map((b) => {
    if (b.image || b.table || !(b.kind === BULLET || b.kind === ORDERED || b.kind === TASK)) {
      numbering.end();
      return null;
    }
    const level = Math.min(Math.max(Number(b.attrs?.indent ?? 0) | 0, 0), 8);
    return numbering.item(b.kind, level, b.number ?? b.attrs?.start);
  });
}
