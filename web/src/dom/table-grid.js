// Table geometry for the DOM view's table UI, read from the editor's own
// grid (editor.tableAt) so the cell selection, the toolbar, the context
// menu and column resizing agree with the core on which slot a merged cell
// covers. The core lays spans out as HTML does; the mock keeps a full grid
// with every span 1, so the same code serves both.
import { blockModelOf } from './model.js';

// The cell of `grid` whose tokens hold `pos`, or null.
export function cellHolding(grid, pos) {
  for (const c of grid.cells) if (pos >= c.open && pos <= c.close) return c;
  return null;
}

// Keeps track of tables or cells while other people edit: given where they
// open now, returns a function that says where they open whenever it is
// called, null for those that are gone. The mock has no tokens, so there a
// cell is only as good as its place.
export function follow(editor, opens) {
  const seq = editor.changeSeq();
  const tokens = blockModelOf(editor) === 'sentinel';
  return () => {
    const at = editor.mapPositions(opens, seq);
    const past = editor.mapPositions(opens.map((p) => p + 1), seq, -1);
    if (!at || !past) return opens.map(() => null);
    return opens.map((_, i) => (tokens && past[i] !== at[i] + 1 ? null : at[i]));
  };
}

// The cell covering slot (r, c), or null outside the grid.
export function cellAtSlot(grid, r, c) {
  for (const cell of grid.cells) {
    if (r >= cell.row && r < cell.row + cell.rowspan && c >= cell.col && c < cell.col + cell.colspan) return cell;
  }
  return null;
}

// The rectangle spanned by cells `a` and `b`, widened until no merged cell
// sticks out of it, the way the core widens a merge and ProseMirror's
// CellSelection widens its rectangle.
export function cellRect(grid, a, b) {
  let top = Math.min(a.row, b.row);
  let left = Math.min(a.col, b.col);
  let bottom = Math.max(a.row + a.rowspan, b.row + b.rowspan) - 1;
  let right = Math.max(a.col + a.colspan, b.col + b.colspan) - 1;
  for (;;) {
    let [t, l, bo, r] = [top, left, bottom, right];
    for (const c of grid.cells) {
      const inside = c.row <= bottom && c.row + c.rowspan - 1 >= top && c.col <= right && c.col + c.colspan - 1 >= left;
      if (!inside) continue;
      t = Math.min(t, c.row);
      l = Math.min(l, c.col);
      bo = Math.max(bo, c.row + c.rowspan - 1);
      r = Math.max(r, c.col + c.colspan - 1);
    }
    if (t === top && l === left && bo === bottom && r === right) return { top, left, bottom, right };
    [top, left, bottom, right] = [t, l, bo, r];
  }
}

// Cells whose top-left slot lies in `rect`, in document order.
export function cellsInRect(grid, rect) {
  return grid.cells
    .filter((c) => c.row >= rect.top && c.row <= rect.bottom && c.col >= rect.left && c.col <= rect.right)
    .sort((x, y) => x.open - y.open);
}

// Whether the table's first column is its rightmost.
export const columnsFromRight = (grid) => grid.attrs?.dir === 'rtl';

const MIRROR = { left: 'right', right: 'left' };

// The cell one step from `cell` in `dir` on screen, or null at the table's
// edge.
export function stepCell(grid, cell, dir) {
  switch ((columnsFromRight(grid) && MIRROR[dir]) || dir) {
    case 'left': return cellAtSlot(grid, cell.row, cell.col - 1);
    case 'right': return cellAtSlot(grid, cell.row, cell.col + cell.colspan);
    case 'up': return cellAtSlot(grid, cell.row - 1, cell.col);
    case 'down': return cellAtSlot(grid, cell.row + cell.rowspan, cell.col);
    default: return null;
  }
}

// The text range of a cell's content, first leaf start to last leaf end,
// read through the view's ModelIndex so both block models agree: the core
// closes a cell with sentinels and the mock does not.
export function cellContent(index, cell) {
  const editor = index.editor;
  const count = editor.blockCount();
  const [head] = editor.blocks(cell.index, cell.index + 1);
  const depth = head ? head.depth : 0;
  let first = null;
  let last = null;
  // Most cells hold one block, and a paste reads each cell it fills.
  let step = 2;
  for (let at = cell.index + 1; at < count; step = 32) {
    const rows = index.rowsBetween(at, Math.min(count, at + step));
    let done = false;
    for (const r of rows) {
      if (r.depth <= depth) {
        done = true;
        break;
      }
      if (r.leaf) {
        first ??= r;
        last = r;
      }
    }
    if (done) break;
    at += step;
  }
  if (!first) return { from: cell.pos, to: cell.pos };
  return { from: first.start, to: last.start + last.len };
}

// cellContent of each of `cells`, read together: the toolbar asks for all of a
// selection after every change of it, which can be a long table.
export function cellContents(index, cells) {
  if (cells.length < 2) return cells.map((c) => cellContent(index, c));
  const found = new Map(cells.map((c) => [c.index, { from: c.pos, to: c.pos }]));
  const inOrder = [...found.keys()].sort((a, b) => a - b);
  const last = inOrder[inOrder.length - 1];
  let cell = null;
  let first = true;
  for (const r of index.rowsBetween(inOrder[0], last)) {
    if (cell && r.depth <= cell.depth) cell = null;
    if (!cell && !r.loose && found.has(r.idx)) {
      cell = { depth: r.depth, range: found.get(r.idx) };
      first = true;
    } else if (cell && r.leaf) {
      if (first) cell.range.from = r.start;
      first = false;
      cell.range.to = r.start + r.len;
    }
  }
  found.set(last, cellContent(index, cells.find((c) => c.index === last)));
  return cells.map((c) => found.get(c.index));
}

// Slot coordinates of the cell holding `pos` in the table there, with the
// grid, or null outside every table.
export function tableHere(editor, pos) {
  if (typeof editor.tableAt !== 'function') return null;
  const grid = editor.tableAt(pos);
  if (!grid) return null;
  const cell = cellHolding(grid, pos);
  return cell ? { grid, cell } : null;
}

// The narrowest, in pixels, that a drag makes a column.
export const MIN_COLUMN = 24;

// Column widths after dragging the border right of column `i` by `dx`
// pixels. Only the two columns beside the border change and their sum
// stays put, as in Google Docs and Word, so the table keeps its width.
export function resizeColumns(widths, i, dx, min = MIN_COLUMN) {
  const out = widths.slice();
  if (i < 0 || i + 1 >= out.length) return out;
  const pair = out[i] + out[i + 1];
  const left = Math.max(min, Math.min(pair - min, out[i] + dx));
  out[i] = Math.round(left);
  out[i + 1] = Math.round(pair - left);
  return out;
}

// CSS widths for a table's <col>s: its colwidths attribute as shares of
// the table when it names one width per column, else equal shares. Shares
// rather than pixels, so a table resized on a wide screen keeps its
// proportions on a narrow one.
export function columnPercents(colwidths, width) {
  const ws = storedWidths(colwidths, width);
  if (!ws) return Array.from({ length: width }, () => 100 / width);
  const sum = ws.reduce((a, b) => a + b, 0);
  return ws.map((w) => (w / sum) * 100);
}

// The numbers in a colwidths attribute, or null unless it names one width for
// each of `width` columns.
export function storedWidths(colwidths, width) {
  const ws = typeof colwidths === 'string' && colwidths ? colwidths.split(',').map(Number) : null;
  if (!ws || ws.length !== width || ws.some((w) => !(w >= 0)) || !ws.some((w) => w > 0)) return null;
  return ws;
}

// Lays rows of cells out as HTML does from their colspan and rowspan
// attributes. Returns the column count, or null when they do not tile a
// rectangle, which is how the mock's full grid with span attributes reads:
// its cells must render one slot each.
export function spanWidth(rows) {
  const filled = rows.map(() => []);
  for (let r = 0; r < rows.length; r++) {
    let c = 0;
    for (const attrs of rows[r]) {
      while (filled[r][c]) c++;
      const cs = Math.max(1, Number(attrs?.colspan ?? 1) | 0);
      const rs = Math.max(1, Number(attrs?.rowspan ?? 1) | 0);
      if (r + rs > rows.length) return null;
      for (let dr = 0; dr < rs; dr++) {
        for (let dc = 0; dc < cs; dc++) {
          if (filled[r + dr][c + dc]) return null;
          filled[r + dr][c + dc] = true;
        }
      }
      c += cs;
    }
  }
  const width = filled[0]?.length ?? 0;
  for (const row of filled) {
    if (row.length !== width) return null;
    for (let c = 0; c < width; c++) if (!row[c]) return null;
  }
  return width;
}
