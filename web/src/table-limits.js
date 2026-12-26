// How large a table comes in. Nothing is lost past it: pasteIR makes further
// tables of the rest, and a paste into the cells of a table says what it left
// out.
//
// A long table is drawn whole, and the browser lays all of it out again for
// each letter typed in it. At 16,000 cells that and our own part take about a
// frame. The document is drawn as far as it is on screen, but only by whole
// tables, so three of 2000 rows are quicker than one of 6000.
const MAX_CELLS = 16_000;
const MAX_ROWS = 2000;
// Word has no more, and what is written here should open there.
export const MAX_COLS = 63;

export const maxRows = (cols) => Math.max(1, Math.min(MAX_ROWS, Math.floor(MAX_CELLS / Math.max(1, cols))));

// A cell can say that it spans a million slots, and each takes memory.
const MAX_SPANNED = 1_000_000;
// As far as a colspan goes in HTML.
export const MAX_COLSPAN = 1000;

// Returns a function that tells whether a merged cell of `n` slots still goes
// into the table being read. Its text does either way.
export function spanRoom() {
  let left = MAX_SPANNED;
  return (n) => {
    if (n > left) return false;
    left -= n;
    return true;
  };
}

// Whether `grid` is hardly a table: one row of ten thousand cells over as many
// rows of one takes a hundred million, and no page anybody reads has that. A row
// can also start a thousand columns in, so its length says little.
export function mostlyHoles(grid) {
  let cols = 0;
  let cells = 0;
  for (const row of grid) {
    cols = Math.max(cols, row.length);
    row.forEach(() => cells++);
  }
  return grid.length * cols > MAX_SPANNED && cells * 10 < grid.length * cols;
}

// The rows of cells in `grid`, which has a hole where a row ended early, all
// as long as the longest. Pages write a colspan of 100 for "all of them", so
// past the limit only columns that a cell begins in count.
export function squareRows(grid) {
  let cols = 0;
  let used = 0;
  for (const row of grid) {
    cols = Math.max(cols, row.length);
    let c = row.length;
    while (c > 0 && (!row[c - 1] || row[c - 1].covered)) c--;
    used = Math.max(used, c);
  }
  cols = Math.min(cols, Math.max(used, MAX_COLS));
  return grid.map((row) => Array.from({ length: cols }, (_, c) => (row[c] ? clipped(row[c], Infinity, cols - c) : { blocks: [] })));
}

const spanOf = (cell, key) => Math.max(1, Number.parseInt(cell.attrs?.[key], 10) || 1);

// `cell` with its spans cut to `rows` and `cols`.
function clipped(cell, rows, cols) {
  if (spanOf(cell, 'rowspan') <= rows && spanOf(cell, 'colspan') <= cols) return cell;
  const { rowspan, colspan, ...attrs } = cell.attrs;
  const [rs, cs] = [Math.min(spanOf(cell, 'rowspan'), rows), Math.min(spanOf(cell, 'colspan'), cols)];
  if (cs > 1) attrs.colspan = String(cs);
  if (rs > 1) attrs.rowspan = String(rs);
  return { ...cell, attrs };
}

// `table` of the clipboard IR as tables within the limits: down first and then
// across, as a spreadsheet prints. One that is within them stays itself.
export function splitTable(table) {
  const height = table.rows.length;
  const width = table.rows[0].length;
  if (width <= MAX_COLS && height <= maxRows(width)) return [table];
  const out = [];
  for (let left = 0; left < width; left += MAX_COLS) {
    const cols = Math.min(MAX_COLS, width - left);
    for (let top = 0; top < height;) {
      const rows = cutBefore(table.rows, top, maxRows(cols)) - top;
      const part = partOf(table, top, left, rows, cols);
      // The page a spreadsheet writes can have thousands of empty columns.
      if (!left || part.rows.some((row) => row.some((cell) => cell.blocks.length))) out.push(part);
      top += rows;
    }
  }
  return out;
}

// The row to end a table before that begins at `top` and has at most `limit`
// rows: a little earlier where no merged cell goes on past it.
function cutBefore(rows, top, limit) {
  const last = top + limit;
  if (last >= rows.length) return rows.length;
  for (let r = last; r > top && r > last - 50; r--) {
    // Cells merged across only are covered too, by one in their own row.
    let from = -1;
    const whole = rows[r].every((cell, c) => {
      if (!cell.covered) from = c + spanOf(cell, 'colspan');
      return !cell.covered || c < from;
    });
    if (whole) return r;
  }
  return last;
}

function partOf(table, top, left, height, width) {
  const { rows, headerrow, colwidths, sug, rowSug, ...rest } = table;
  const taken = Array.from({ length: height }, () => []);
  const cells = rows.slice(top, top + height).map((row, r) => row.slice(left, left + width).map((cell, c) => {
    // One whose merged cell is in another part is a cell of its own here.
    if (cell.covered) return taken[r][c] ? cell : { blocks: [] };
    const own = clipped(cell, height - r, width - c);
    const [rs, cs] = [spanOf(own, 'rowspan'), spanOf(own, 'colspan')];
    for (let y = r; rs * cs > 1 && y < r + rs; y++) for (let x = c; x < c + cs; x++) taken[y][x] = true;
    return own;
  }));
  const part = { ...rest, rows: cells };
  if (headerrow && !top) part.headerrow = headerrow;
  if (colwidths) part.colwidths = colwidths.split(',').slice(left, left + width).join(',');
  if (sug) {
    const { 'was-headerrow': _, ...both } = sug;
    part.sug = top ? both : sug;
  }
  if (rowSug) part.rowSug = rowSug.slice(top, top + height);
  return part;
}
