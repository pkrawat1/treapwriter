//! Native table structure ops: rows, columns, merges, header row, widths.
//!
//! Every op is a short run of ordinary steps (a `Replace` per inserted or
//! removed cell or row, `Block` steps for the new containers' kinds,
//! `BlockAttr` steps for spans and table attributes), recorded as one undo
//! group. Nothing new travels on the wire, so ops converge exactly as text
//! does, and they only touch the cells they change: a peer typing in another
//! cell keeps its text, and a cell's own marks, kinds and attributes never
//! pass through a rebuild. Where an op must move content (a merge, or a
//! deleted row holding the top of a vertically merged cell), it captures the
//! text with its authors, marks, block kinds and attributes and puts them
//! back exactly.
//!
//! Two peers' structural ops can still combine into a broken table: a row
//! one inserted lacks the column the other added, text one typed sits in a
//! row the other deleted, a table one inserted lands inside a paragraph the
//! other joined. `Editor::repair_table` makes a table whole again without
//! losing what anyone wrote:
//!
//! - content left directly in the TABLE or a ROW, which no view draws,
//!   gets a cell around it where it is, and in the TABLE a row around
//!   that (an empty block just goes);
//! - text left directly in a CELL gets a paragraph where it is;
//! - short rows get empty cells, a cell left with nothing a paragraph, and
//!   span attributes are clipped to what fits;
//! - what an earlier repair filled up with (`attr::FILLER`) goes once the table
//!   is whole without it, as it is when both people have undone their part, and
//!   so does a merged cell's span once the cells it took in are back;
//! - a table left with no cell becomes a paragraph;
//! - a table inside a text block moves out, splitting that block around it.
//!
//! It runs after every op and structural edit inside a table, and after
//! every rebase that may have moved block tokens (see
//! `Editor::repair_structure`). A repair travels as ordinary steps from the
//! one peer that made it, so every replica converges on it.

use std::collections::BTreeMap;

use super::*;
use crate::block::attr;
use crate::change::push_span;
use crate::past::Content;

/// One cell of a [`TableGrid`]. Positions are flat doc positions.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TableCell {
    /// Grid row and column of the cell's top-left slot.
    pub row: usize,
    pub col: usize,
    /// Slots the cell covers, after clipping spans that overlap another
    /// cell or run past the last row.
    pub rowspan: usize,
    pub colspan: usize,
    /// The CELL's open and close tokens.
    pub open: usize,
    pub close: usize,
    /// Where a caret goes to start typing in the cell: past its open token
    /// and the open tokens of its first blocks.
    pub pos: usize,
    /// Flat block index of the CELL, as [`Editor::blocks`] numbers it
    /// (filled by [`Editor::table_at`]).
    pub index: usize,
    declared: (usize, usize),
}

/// A ROW and the cells anchored in it, as indexes into [`TableGrid::cells`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TableRow {
    pub open: usize,
    pub close: usize,
    pub cells: Vec<usize>,
}

/// A table's grid, read the way HTML lays out `rowspan`/`colspan`: each
/// cell takes the first free column of its row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TableGrid {
    pub open: usize,
    pub close: usize,
    /// Flat block index of the TABLE (filled by [`Editor::table_at`]).
    pub index: usize,
    pub rows: Vec<TableRow>,
    pub cells: Vec<TableCell>,
    /// Columns: the widest row's slot count.
    pub width: usize,
    pub attrs: BTreeMap<String, String>,
    /// `[row][col]` -> index into `cells`.
    slots: Vec<Vec<Option<usize>>>,
    /// Content sitting directly in the TABLE or a ROW instead of a cell:
    /// each run of text and each whole block, in order.
    strays: Vec<Stray>,
    /// Runs of text sitting directly in a CELL instead of a block in it.
    cell_text: Vec<(usize, usize)>,
    /// CELLs holding no block at all, which leave no place for a caret.
    empty_cells: Vec<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Stray {
    from: usize,
    to: usize,
    block: bool,
    /// Directly in a ROW, not directly in the TABLE.
    in_row: bool,
}

impl TableGrid {
    /// The cell covering slot `(row, col)`.
    pub fn cell_at(&self, row: usize, col: usize) -> Option<&TableCell> {
        let i = (*self.slots.get(row)?.get(col)?)?;
        self.cells.get(i)
    }

    /// The table has a cell, every row has `width` covered slots, every
    /// span is as declared, and nothing sits outside the cells' blocks
    /// where no view would draw it: text or a block directly in the TABLE
    /// or a ROW, or text directly in a CELL. A cell left with nothing in it
    /// does not count, which a plain delete of a cell's only block can
    /// leave; the repair gives it a paragraph when it next runs.
    pub fn is_valid(&self) -> bool {
        self.width > 0
            && self.strays.is_empty()
            && self.cell_text.is_empty()
            && self
                .cells
                .iter()
                .all(|c| (c.rowspan, c.colspan) == c.declared)
            && self.slots.iter().all(|r| self.covered(r) == self.width)
    }

    /// [`Self::is_valid`], with no cell left with nothing in it.
    fn is_tidy(&self) -> bool {
        self.is_valid() && self.empty_cells.is_empty()
    }

    fn covered(&self, row: &[Option<usize>]) -> usize {
        row.iter().filter(|s| s.is_some()).count()
    }

    /// Cell index at `(row, col)`.
    fn slot(&self, row: usize, col: usize) -> Option<usize> {
        *self.slots.get(row)?.get(col)?
    }

    /// Merged cells, and the spans of each, that leave the table fewer holes
    /// than it has now. The cells two people merged may come back while the
    /// merged one still spans their slots, since one of them undid only a
    /// delete. They are then pushed out of the table's side, and blank cells to
    /// make up for that would be a column nobody added.
    fn narrower_spans(&self) -> Vec<(usize, (usize, usize))> {
        // Enough for any two people's merges, and no table takes long.
        const TRIED: usize = 64;
        let mut cells = self.cells.clone();
        let merged = (0..cells.len()).filter(|&i| cells[i].declared != (1, 1));
        let merged: Vec<usize> = merged.take(TRIED).collect();
        let mut left = holes(&self.slots);
        let mut out = Vec::new();
        while left > 0 {
            let mut best: Option<(usize, usize, (usize, usize))> = None;
            for &i in &merged {
                let was = cells[i].declared;
                for less in [(1, was.1), (was.0, 1), (1, 1)] {
                    if less == was {
                        continue;
                    }
                    cells[i].declared = less;
                    let holes = holes(&lay_out(&self.rows, &mut cells));
                    if holes < best.map_or(left, |(fewest, ..)| fewest) {
                        best = Some((holes, i, less));
                    }
                }
                cells[i].declared = was;
            }
            let Some((holes, i, less)) = best else { break };
            cells[i].declared = less;
            left = holes;
            out.retain(|&(cell, _)| cell != i);
            out.push((i, less));
        }
        out
    }

    /// The corners `[r0, c0, r1, c1]`, clamped into the table and widened until
    /// no cell sticks out, as `(top, left, bottom, right)`.
    fn widened(&self, [r0, c0, r1, c1]: [usize; 4]) -> Option<(usize, usize, usize, usize)> {
        let n = self.rows.len().checked_sub(1)?;
        let w = self.width.checked_sub(1)?;
        let (mut top, mut bottom) = (r0.min(r1).min(n), r0.max(r1).min(n));
        let (mut left, mut right) = (c0.min(c1).min(w), c0.max(c1).min(w));
        loop {
            let (mut t, mut b, mut l, mut r) = (top, bottom, left, right);
            for row in top..=bottom {
                for col in left..=right {
                    let Some(cell) = self.cell_at(row, col) else {
                        continue;
                    };
                    t = t.min(cell.row);
                    l = l.min(cell.col);
                    b = b.max(cell.row + cell.rowspan - 1);
                    r = r.max(cell.col + cell.colspan - 1);
                }
            }
            if (t, b, l, r) == (top, bottom, left, right) {
                return Some((top, left, bottom, right));
            }
            (top, bottom, left, right) = (t, b, l, r);
        }
    }

    /// Where a new cell goes in `row` so it lands at grid column `col`:
    /// before the first cell anchored in that row at or past `col`.
    fn insert_pos(&self, row: usize, col: usize) -> usize {
        let r = &self.rows[row];
        r.cells
            .iter()
            .map(|&i| &self.cells[i])
            .find(|c| c.col >= col)
            .map_or(r.close, |c| c.open)
    }

    /// The cell holding content position `pos`, innermost table only.
    fn cell_holding(&self, pos: usize) -> Option<&TableCell> {
        self.cells.iter().find(|c| c.open < pos && pos <= c.close)
    }
}

/// Lay the cells out, clipping spans that would cover a taken slot. Returns
/// which cell each slot has.
fn lay_out(rows: &[TableRow], cells: &mut [TableCell]) -> Vec<Vec<Option<usize>>> {
    let n = rows.len();
    let mut slots: Vec<Vec<Option<usize>>> = vec![Vec::new(); n];
    let free = |slots: &Vec<Vec<Option<usize>>>, r: usize, c: usize| {
        slots[r].get(c).map_or(true, |s| s.is_none())
    };
    for (r, row) in rows.iter().enumerate() {
        for &i in &row.cells {
            let mut c = 0;
            while !free(&slots, r, c) {
                c += 1;
            }
            let (rs, cs) = cells[i].declared;
            let mut ecs = 1;
            while ecs < cs && free(&slots, r, c + ecs) {
                ecs += 1;
            }
            let mut ers = 1;
            while ers < rs && r + ers < n && (c..c + ecs).all(|cc| free(&slots, r + ers, cc)) {
                ers += 1;
            }
            for row in slots.iter_mut().skip(r).take(ers) {
                if row.len() < c + ecs {
                    row.resize(c + ecs, None);
                }
                for s in &mut row[c..c + ecs] {
                    *s = Some(i);
                }
            }
            let cell = &mut cells[i];
            cell.col = c;
            cell.rowspan = ers;
            cell.colspan = ecs;
        }
    }
    slots
}

/// The most blank cells one repair gives a table. The largest table a paste
/// or an opened file makes has fewer cells than this (500 rows of 64), and
/// two people's edits side by side leave a few rows or columns short, not
/// a table's worth.
const MAX_FILL: usize = 1 << 15;

/// Slots no cell covers.
fn holes(slots: &[Vec<Option<usize>>]) -> usize {
    let width = slots.iter().map(Vec::len).max().unwrap_or(0);
    let covered = slots.iter().flatten().filter(|s| s.is_some()).count();
    width * slots.len() - covered
}

/// Where a table change's steps go. A local op records undo entries and
/// queues its steps for the server; a repair after a rebase only collects
/// them, for `repair_structure` to queue and rebase history over, since a
/// repair is not something the user can undo.
pub(super) enum Rec<'a> {
    Local { author: AuthorId, time: f64 },
    Repair(&'a mut Vec<Step>),
}

/// Content cut out to be put back elsewhere, with everything `apply_change`
/// alone would lose: authors, mark bits, valued marks, block kinds and
/// attributes, all relative to the fragment start.
pub(super) struct Fragment {
    text: String,
    pub(super) len: usize,
    spans: Vec<(usize, AuthorId)>,
    pub(super) bits: Vec<(u8, Vec<(usize, bool)>)>,
    pub(super) attrs: Vec<(String, AttrRuns)>,
    pub(super) blocks: Vec<(usize, BlockKind, BlockAttrs)>,
}

type AttrRuns = Vec<(usize, Option<String>)>;

impl Fragment {
    /// On which units of `[from, to)` it had already what `style` sets.
    pub(super) fn had(&self, style: &Step, from: usize, to: usize) -> Ranges {
        fn like<T>(runs: Option<&Vec<(usize, T)>>, is: impl Fn(&T) -> bool, unset: bool, len: usize) -> Ranges {
            let Some(runs) = runs else {
                return if unset { vec![(0, len)] } else { Ranges::new() };
            };
            let mut at = 0usize;
            let mut out = Ranges::new();
            for (n, value) in runs {
                if is(value) {
                    out.push((at, at + n));
                }
                at += n;
            }
            out
        }
        let all: Ranges = match style {
            Step::Mark { mark, on, .. } => {
                let runs = self.bits.iter().find(|b| b.0 == *mark).map(|b| &b.1);
                like(runs, |is| is == on, !on, self.len)
            }
            Step::MarkAttr { key, value, .. } => {
                let runs = self.attrs.iter().find(|a| a.0 == *key).map(|a| &a.1);
                like(runs, |is| is == value, value.is_none(), self.len)
            }
            Step::Block { kind, .. } => {
                let blocks = self.blocks.iter().filter(|b| b.1 == *kind);
                blocks.map(|b| (b.0, b.0 + 1)).collect()
            }
            Step::BlockAttr { key, value, .. } => {
                let blocks = self.blocks.iter().filter(|b| b.2.get(key).map(|v| &**v) == value.as_deref());
                blocks.map(|b| (b.0, b.0 + 1)).collect()
            }
            Step::Replace(_) => Ranges::new(),
        };
        let part = |r: (usize, usize)| (r.0.max(from), r.1.min(to));
        all.into_iter().map(part).filter(|r| r.0 < r.1).collect()
    }
}

/// `n` empty cells, each `CELL > PARAGRAPH`. CELL opens sit every 4 units.
fn cell_skeleton(n: usize) -> String {
    [SENTINEL_OPEN, SENTINEL_OPEN, SENTINEL_CLOSE, SENTINEL_CLOSE]
        .iter()
        .collect::<String>()
        .repeat(n)
}

fn span_value(n: usize) -> Option<String> {
    (n > 1).then(|| n.to_string())
}

impl Editor {
    // -- reading ------------------------------------------------------------

    /// The innermost table holding `pos` (or opening at `pos`), with its
    /// grid, or `None` outside every table.
    pub fn table_at(&self, pos: usize) -> Option<TableGrid> {
        let open = self.table_open_at(pos)?;
        let mut g = self.table_grid(open)?;
        let cache = self.structure_cache();
        g.index = cache.index.index_of(g.open).unwrap_or(0);
        for c in &mut g.cells {
            c.index = cache.index.index_of(c.open).unwrap_or(0);
        }
        Some(g)
    }

    /// Whether every table in the doc is valid (see [`TableGrid::is_valid`])
    /// and sits at top level or in a cell. Inside a text block a table
    /// hides that block's own text.
    pub fn tables_valid(&self) -> bool {
        self.blocks
            .in_range(0, self.doc.len())
            .into_iter()
            .filter(|&(_, k)| k == TABLE)
            .all(|(open, _)| {
                self.table_grid(open).is_some_and(|g| g.is_valid())
                    && !self.in_text_block(open)
            })
    }

    /// Whether the block opening at `open` sits directly in a text block:
    /// not at top level and not in a table container.
    pub(super) fn in_text_block(&self, open: usize) -> bool {
        self.parent_kind_at(open)
            .is_some_and(|k| !matches!(k, TABLE | ROW | CELL))
    }

    fn table_open_at(&self, pos: usize) -> Option<usize> {
        if self.blocks.kind_at(pos) == Some(TABLE) {
            return Some(pos);
        }
        self.tables_enclosing(pos).first().copied()
    }

    /// Open positions of the tables holding `pos`, innermost first.
    fn tables_enclosing(&self, pos: usize) -> Vec<usize> {
        let cache = self.structure_cache();
        let index = &cache.index;
        let mut out = Vec::new();
        let Some(mut i) = index.owner_from(pos.saturating_sub(1), pos) else {
            return out;
        };
        while let Some(e) = index.get(i) {
            // `owner_from` falls back to a top-level block that may miss `pos`.
            if e.pos < pos && pos <= e.close && self.blocks.kind_at(e.pos) == Some(TABLE) {
                out.push(e.pos);
            }
            if e.up == 0 {
                break;
            }
            i -= e.up;
        }
        out
    }

    /// The innermost CELL with all of `[from, to)` in its content.
    pub(super) fn cell_around(&self, from: usize, to: usize) -> Option<usize> {
        let is_cell = |p| self.blocks.kind_at(p) == Some(CELL);
        let found = self.structure_cache().index.span_within(from, to, is_cell);
        found.map(|(cell, _)| cell.pos)
    }

    /// Whether `[from, to)`, a run of whole blocks, has text between them.
    fn has_bare_text(&self, (from, to): (usize, usize)) -> bool {
        let mut depth = 0usize;
        self.doc.raw(from, to).chars().any(|ch| {
            match ch {
                SENTINEL_OPEN => depth += 1,
                SENTINEL_CLOSE => depth = depth.saturating_sub(1),
                _ => return depth == 0,
            }
            false
        })
    }

    /// The close token matching the open token at `open`, by a forward scan:
    /// the structure index may be stale in the middle of an op, and a table
    /// is small next to the document.
    fn close_of(&self, open: usize) -> Option<usize> {
        const STEP: usize = 1024;
        let len = self.doc.len();
        let mut depth = 0usize;
        let mut at = open;
        while at < len {
            let end = self.doc.snap((at + STEP).min(len)).max(at + 1).min(len);
            let mut unit = at;
            for ch in self.doc.raw(at, end).chars() {
                match ch {
                    SENTINEL_OPEN => depth += 1,
                    SENTINEL_CLOSE => {
                        depth = depth.checked_sub(1)?;
                        if depth == 0 {
                            return Some(unit);
                        }
                    }
                    _ => {}
                }
                unit += ch.len_utf16();
            }
            at = end;
        }
        None
    }

    /// Whether every slot of every table around or in `[from, to)` would have a
    /// cell, and just one, with `then` in its place.
    pub(super) fn keeps_grids(&self, from: usize, to: usize, then: &Content) -> bool {
        let start = self.tables_enclosing(from).last().copied().unwrap_or(from);
        let mut end = to;
        for open in self.tables_enclosing(to) {
            end = end.max(self.close_of(open).map_or(end, |close| close + 1));
        }
        let parts = [&self.content(start, from), then, &self.content(to, end)];
        // Of each block that is open its kind, and the rows and cells of a table.
        let mut open: Vec<(BlockKind, Vec<TableRow>, Vec<TableCell>)> = Vec::new();
        for part in parts {
            let mut blocks = part.blocks.iter();
            for unit in &part.text {
                match char::from_u32(*unit as u32) {
                    Some(SENTINEL_OPEN) => {
                        let Some((_, block)) = blocks.next() else { return false };
                        let span = |key: &str| {
                            let span = block.attrs.get(key).and_then(|v| v.parse::<usize>().ok());
                            span.unwrap_or(1).max(1)
                        };
                        let row = block.kind == ROW && open.last().is_some_and(|t| t.0 == TABLE);
                        let cell = block.kind == CELL && open.len() > 1 && open[open.len() - 1].0 == ROW;
                        if let Some((TABLE, rows, _)) = open.last_mut().filter(|_| row) {
                            rows.push(TableRow { open: 0, close: 0, cells: Vec::new() });
                        }
                        let table = if cell { open.iter_mut().rev().nth(1) } else { None };
                        if let Some((TABLE, rows, cells)) = table {
                            let Some(row) = rows.last_mut() else { return false };
                            row.cells.push(cells.len());
                            cells.push(TableCell {
                                declared: (span(attr::ROWSPAN), span(attr::COLSPAN)),
                                ..TableCell::default()
                            });
                        }
                        open.push((block.kind, Vec::new(), Vec::new()));
                    }
                    Some(SENTINEL_CLOSE) => {
                        let Some((kind, rows, mut cells)) = open.pop() else { return false };
                        if kind != TABLE {
                            continue;
                        }
                        let holes = holes(&lay_out(&rows, &mut cells));
                        if holes > 0 || cells.iter().any(|c| (c.rowspan, c.colspan) != c.declared) {
                            return false;
                        }
                    }
                    _ => {}
                }
            }
        }
        true
    }

    /// Parse the table whose TABLE token opens at `open`.
    fn table_grid(&self, open: usize) -> Option<TableGrid> {
        if self.blocks.kind_at(open) != Some(TABLE) {
            return None;
        }
        let close = self.close_of(open)?;
        let raw = self.doc.raw(open, close + 1);
        #[cfg(test)]
        crate::structure::work::read(raw.len());
        let mut rows: Vec<TableRow> = Vec::new();
        let mut cells: Vec<TableCell> = Vec::new();
        let mut strays: Vec<Stray> = Vec::new();
        let mut stray = |from: usize, to: usize, block: bool, in_row: bool| match strays.last_mut()
        {
            Some(last) if !block && !last.block && last.to == from => last.to = to,
            _ => strays.push(Stray {
                from,
                to,
                block,
                in_row,
            }),
        };
        let mut cell_text: Vec<(usize, usize)> = Vec::new();
        // (kind, open) of the blocks open inside the table; [0] is the TABLE.
        let mut stack: Vec<(BlockKind, usize)> = Vec::new();
        let in_row = |stack: &[(BlockKind, usize)]| stack.len() == 2 && stack[1].0 == ROW;
        let mut unit = open;
        let mut prev_open = false;
        for ch in raw.chars() {
            let w = ch.len_utf16();
            match ch {
                SENTINEL_OPEN => {
                    let kind = self.blocks.kind_at(unit).unwrap_or(PARAGRAPH);
                    if stack.len() == 1 && kind == ROW {
                        rows.push(TableRow {
                            open: unit,
                            close: unit,
                            cells: Vec::new(),
                        });
                    } else if in_row(&stack) && kind == CELL {
                        let attrs = self.blocks.attrs_at(unit);
                        let span = |key: &str| {
                            attrs
                                .and_then(|a| a.get(key))
                                .and_then(|v| v.parse::<usize>().ok())
                                .unwrap_or(1)
                                .max(1)
                        };
                        rows.last_mut()?.cells.push(cells.len());
                        cells.push(TableCell {
                            row: rows.len() - 1,
                            col: 0,
                            rowspan: 1,
                            colspan: 1,
                            open: unit,
                            close: unit,
                            pos: unit + 1,
                            index: 0,
                            declared: (span(attr::ROWSPAN), span(attr::COLSPAN)),
                        });
                    }
                    // Past the cell's own token and its first blocks' ones.
                    if prev_open {
                        if let Some(c) = cells.last_mut().filter(|c| c.pos == unit) {
                            c.pos = unit + 1;
                        }
                    }
                    stack.push((kind, unit));
                }
                SENTINEL_CLOSE => {
                    let (kind, o) = stack.pop()?;
                    if stack.len() == 1 {
                        match rows.last_mut() {
                            Some(r) if kind == ROW && r.open == o => r.close = unit,
                            _ => stray(o, unit + 1, true, false),
                        }
                    } else if in_row(&stack) {
                        match cells.last_mut() {
                            Some(c) if kind == CELL && c.open == o => c.close = unit,
                            _ => stray(o, unit + 1, true, true),
                        }
                    }
                }
                _ => {
                    if stack.len() == 1 || in_row(&stack) {
                        stray(unit, unit + w, false, stack.len() == 2);
                    } else if stack.len() == 3 && cells.last().is_some_and(|c| c.open == stack[2].1) {
                        match cell_text.last_mut() {
                            Some(last) if last.1 == unit => last.1 = unit + w,
                            _ => cell_text.push((unit, unit + w)),
                        }
                    }
                }
            }
            prev_open = ch == SENTINEL_OPEN;
            unit += w;
        }

        let slots = lay_out(&rows, &mut cells);
        let width = slots.iter().map(Vec::len).max().unwrap_or(0);
        let empty_cells = cells
            .iter()
            .enumerate()
            .filter(|(_, c)| c.close == c.open + 1)
            .map(|(i, _)| i)
            .collect();
        Some(TableGrid {
            open,
            close,
            index: 0,
            rows,
            cells,
            width,
            attrs: told(self.blocks.attrs_at(open)),
            slots,
            strays,
            cell_text,
            empty_cells,
        })
    }

    // -- recording ----------------------------------------------------------

    /// Replace `[from, to)` with `insert` (whose authors are `spans`, or the
    /// acting author), recording per `rec`. A local delete also records what
    /// undo needs to put back beyond the text, as `apply_edit` does.
    fn t_replace(
        &mut self,
        rec: &mut Rec,
        from: usize,
        to: usize,
        insert: &str,
        spans: Option<Vec<(usize, AuthorId)>>,
    ) -> Option<ChangeSet> {
        let local = matches!(rec, Rec::Local { .. });
        let restore = if local {
            self.deletion_restore_steps(from, to)
        } else {
            Vec::new()
        };
        let mut cs = ChangeSet::replace(self.doc.len(), from, to, insert);
        for s in &mut cs.sections {
            if let Section::Replace { insert_spans, .. } = s {
                *insert_spans = spans.clone();
            }
        }
        let author = match rec {
            Rec::Local { author, .. } => *author,
            Rec::Repair(_) => self.local_author,
        };
        if local {
            cs.names.mute = true;
            self.collab.name_deleted(&mut cs);
        }
        let applied = self.apply_change(&cs, author, true);
        if applied.is_empty() {
            return None;
        }
        match rec {
            Rec::Local { author, time } => {
                self.history.clear_redo();
                for step in restore {
                    self.history.push_restore(step, self.collab.next_step());
                }
                let mut inv = applied.invert();
                inv.fill_insert_author(*author);
                let link = self.collab.next_replace_serial();
                self.history
                    .push_undo_linked(Step::Replace(inv), self.collab.next_step(), link);
                self.collab.unconfirmed.push(Step::Replace(applied.clone()));
                self.push_log_replace(&applied, *author, *time);
            }
            Rec::Repair(out) => {
                self.push_log_replace(&applied, self.local_author, self.last_time);
                out.push(Step::Replace(applied.clone()));
            }
        }
        Some(applied)
    }

    fn t_kind(&mut self, rec: &mut Rec, open: usize, kind: BlockKind) {
        let Some(prev) = self.blocks.kind_at(open) else {
            return;
        };
        if prev == kind {
            return;
        }
        self.set_kind_at(open, kind);
        let fwd = Step::Block {
            open_pos: open,
            kind,
            prev,
        };
        match rec {
            Rec::Local { .. } => {
                self.history.push_undo(fwd.invert(), self.collab.next_step());
                self.collab.unconfirmed.push(fwd);
            }
            Rec::Repair(out) => {
                self.push_log_block(open, kind, self.local_author, self.last_time);
                out.push(fwd);
            }
        }
    }

    fn t_attr(&mut self, rec: &mut Rec, open: usize, key: &str, value: Option<String>) {
        if self.blocks.kind_at(open).is_none() {
            return;
        }
        let prev = self.blocks.attr_at(open, key).map(str::to_string);
        if prev == value {
            return;
        }
        match rec {
            Rec::Local { author, time } => {
                self.set_block_attr_inner(open, key, value.as_deref(), *author, *time);
            }
            Rec::Repair(out) => {
                self.put_block_attr(open, key, value.clone());
                let (author, time) = (self.local_author, self.last_time);
                self.push_log_block_attr(open, key, value.as_deref(), author, time);
                out.push(Step::BlockAttr {
                    open_pos: open,
                    key: key.to_string(),
                    value,
                    prev,
                });
            }
        }
    }

    /// Make the block a repair opened at `open` what it was.
    pub(super) fn put_back_block(&mut self, open: usize, block: BlockMeta, out: &mut Vec<Step>) {
        let mut rec = Rec::Repair(out);
        self.t_kind(&mut rec, open, block.kind);
        for (key, value) in block.attrs {
            self.t_attr(&mut rec, open, &key, Some(value.to_string()));
        }
    }

    /// Insert `n` empty cells at `at`, kinds included.
    fn t_cells(&mut self, rec: &mut Rec, at: usize, n: usize) {
        if n == 0 {
            return;
        }
        self.t_replace(rec, at, at, &cell_skeleton(n), None);
        for i in 0..n {
            self.t_kind(rec, at + 4 * i, CELL);
        }
    }

    pub(super) fn capture(&self, from: usize, to: usize) -> Fragment {
        let mut spans = Vec::new();
        let mut keys: Vec<String> = Vec::new();
        for run in self.authors.project_styled(from, to) {
            push_span(&mut spans, run.len, run.author);
            for key in run.attrs.iter().flat_map(|m| m.keys()) {
                if !keys.contains(key) {
                    keys.push(key.clone());
                }
            }
        }
        let bits = Marks::BITS
            .iter()
            .map(|&bit| (bit, self.authors.bit_runs(from, to, bit)))
            .filter(|(_, runs)| runs.iter().any(|&(_, on)| on))
            .collect();
        let attrs = keys
            .into_iter()
            .map(|k| {
                let runs = self.authors.attr_runs(from, to, &k);
                (k, runs)
            })
            .collect();
        let blocks = self
            .blocks
            .in_range(from, to)
            .into_iter()
            .map(|(p, kind)| {
                let a = self.blocks.attrs_at(p).cloned().unwrap_or_default();
                (p - from, kind, a)
            })
            .collect();
        Fragment {
            text: self.doc.raw(from, to),
            len: to - from,
            spans,
            bits,
            attrs,
            blocks,
        }
    }

    /// Put `frag` at `at` as what the `Replace` with serial `taken`, already
    /// part of this op, deleted at `from` of its text. To a peer that is one
    /// text changing places: deleting it from either place deletes it.
    fn move_fragment(
        &mut self,
        (taken, from): (u64, usize),
        at: usize,
        frag: &Fragment,
        author: AuthorId,
        time: f64,
    ) {
        let put = self.collab.next_replace_serial();
        self.history.put_back_in(Some((taken, from, frag.len)));
        let step = self.collab.next_step();
        self.put_fragment_over(at, at, frag, author, time);
        self.collab.note_edits();
        self.collab.note_looks(step, self.collab.next_step());
        self.history.put_back_in(None);
        let names = self.collab.name_moved(taken, from, put);
        self.history.dead().went_to(&names, at);
        for (serial, half) in self.history.note_move(taken, from, put, frag.len) {
            self.collab.note_moved(serial, half);
        }
    }

    /// Put `frag`, as the acting author would see it was, in place of
    /// `[at, to)`: its own authors, kinds, attributes and marks. Local ops
    /// only.
    pub(super) fn put_fragment_over(
        &mut self,
        at: usize,
        to: usize,
        frag: &Fragment,
        author: AuthorId,
        time: f64,
    ) {
        let mut rec = Rec::Local { author, time };
        if self
            .t_replace(&mut rec, at, to, &frag.text, Some(frag.spans.clone()))
            .is_none()
        {
            return;
        }
        for (off, kind, attrs) in &frag.blocks {
            self.t_kind(&mut rec, at + off, *kind);
            for (k, v) in attrs {
                self.t_attr(&mut rec, at + off, k, Some(v.to_string()));
            }
        }
        for (bit, runs) in &frag.bits {
            let mut off = at;
            for &(len, on) in runs {
                if on {
                    self.apply_mark_internal(off, off + len, *bit, true, author, time, false);
                }
                off += len;
            }
        }
        for (key, runs) in &frag.attrs {
            let mut off = at;
            for (len, value) in runs {
                if let Some(v) = value {
                    self.apply_mark_attr_internal(
                        off,
                        off + len,
                        key,
                        Some(v),
                        author,
                        time,
                        false,
                    );
                }
                off += len;
            }
        }
    }

    /// Whether a cell holds just one empty, plain paragraph.
    fn cell_is_blank(&self, c: &TableCell) -> bool {
        c.close == c.open + 3
            && self.doc.raw(c.open + 1, c.close) == format!("{SENTINEL_OPEN}{SENTINEL_CLOSE}")
            && self.blocks.kind_at(c.open + 1) == Some(PARAGRAPH)
            && self
                .blocks
                .attrs_at(c.open + 1)
                .map_or(true, |a| a.keys().all(|k| k == attr::FILLER))
    }

    /// Whether a repair put in the CELL at `open`, whatever became of it.
    fn holds_filler(&self, open: usize) -> bool {
        self.blocks
            .attrs_at(open)
            .is_some_and(|a| a.contains_key(attr::FILLER))
    }

    /// Whether a repair put in the CELL or paragraph at `open` and nobody has
    /// styled it since.
    fn is_filler(&self, open: usize) -> bool {
        let attrs = self.blocks.attrs_at(open);
        attrs.is_some_and(|a| a.len() == 1 && a.contains_key(attr::FILLER))
    }

    /// End of the last text in `[open, close)`: past every close token
    /// that ends it.
    fn content_end(&self, open: usize, close: usize) -> usize {
        let mut p = close;
        while p > open + 1 && self.char_at(p - 1) == Some(SENTINEL_CLOSE) {
            p -= 1;
        }
        p
    }

    // -- repair -------------------------------------------------------------

    /// Make the table opening at `open` valid (see the module docs).
    pub(super) fn repair_table(&mut self, rec: &mut Rec, open: usize) {
        let open = self.lift_table(rec, open);
        let longer = self.house_strays(rec, open);
        self.take_out_fillers(rec, open);
        let Some(mut g) = self.table_grid(open) else {
            return;
        };
        if g.is_tidy() {
            return;
        }
        if let (Rec::Repair(_), false) = (&rec, longer) {
            let less = g.narrower_spans();
            for &(i, (rows, cols)) in &less {
                self.t_attr(rec, g.cells[i].open, attr::ROWSPAN, span_value(rows));
                self.t_attr(rec, g.cells[i].open, attr::COLSPAN, span_value(cols));
            }
            if !less.is_empty() {
                self.take_out_fillers(rec, open);
                let Some(now) = self.table_grid(open) else {
                    return;
                };
                g = now;
            }
        }
        if g.width == 0 {
            // No cell is left: an empty paragraph keeps a place for the caret.
            let para = format!("{SENTINEL_OPEN}{SENTINEL_CLOSE}");
            self.t_replace(rec, g.open, g.close + 1, &para, None);
            return;
        }
        if holes(&g.slots) > MAX_FILL {
            // A span is a few bytes from anybody, and filling every other row
            // out to it would be a document many times the size for whoever
            // repairs, to keep and to send. No merge is worth that, so the
            // cells go back to one column each. Rows that are still as far
            // apart stay as they are: ragged, and the size they came in.
            let wide = g.cells.iter().filter(|c| c.declared.1 > 1);
            let wide: Vec<usize> = wide.map(|c| c.open).collect();
            for &cell in &wide {
                self.t_attr(rec, cell, attr::COLSPAN, None);
            }
            match self.table_grid(open) {
                Some(now) if !wide.is_empty() && holes(&now.slots) <= MAX_FILL => g = now,
                _ => return,
            }
        }
        for c in &g.cells {
            if c.colspan != c.declared.1 {
                self.t_attr(rec, c.open, attr::COLSPAN, span_value(c.colspan));
            }
            if c.rowspan != c.declared.0 {
                self.t_attr(rec, c.open, attr::ROWSPAN, span_value(c.rowspan));
            }
        }
        enum Fix {
            Para,
            Cells(usize),
            Open,
            Close,
        }
        // Back to front, so each insert leaves the positions before it alone.
        let mut inserts: Vec<(usize, Fix)> = Vec::new();
        for &i in &g.empty_cells {
            inserts.push((g.cells[i].open + 1, Fix::Para));
        }
        for &(from, to) in &g.cell_text {
            inserts.push((from, Fix::Open));
            inserts.push((to, Fix::Close));
        }
        for (r, row) in g.slots.iter().enumerate() {
            let missing = g.width - g.covered(row);
            if missing > 0 {
                inserts.push((g.rows[r].close, Fix::Cells(missing)));
            }
        }
        inserts.sort_by(|a, b| b.0.cmp(&a.0));
        for (at, fix) in inserts {
            match fix {
                Fix::Para => {
                    let para = format!("{SENTINEL_OPEN}{SENTINEL_CLOSE}");
                    self.t_replace(rec, at, at, &para, None);
                    if let Rec::Repair(_) = rec {
                        self.t_attr(rec, at, attr::FILLER, Some("true".into()));
                    }
                }
                Fix::Cells(n) => {
                    self.t_cells(rec, at, n);
                    if let Rec::Repair(_) = rec {
                        let why = if longer { attr::BESIDE_TEXT } else { "true" };
                        for i in 0..n {
                            self.t_attr(rec, at + 4 * i, attr::FILLER, Some(why.into()));
                        }
                    }
                }
                Fix::Open => drop(self.t_replace(rec, at, at, &SENTINEL_OPEN.to_string(), None)),
                Fix::Close => drop(self.t_replace(rec, at, at, &SENTINEL_CLOSE.to_string(), None)),
            }
        }
    }

    /// Take out the cells repairs filled rows up with where the table is more
    /// whole without them: whoever made the row short has undone it since.
    fn take_out_fillers(&mut self, rec: &mut Rec, open: usize) {
        if !matches!(rec, Rec::Repair(_)) {
            return;
        }
        let Some(end) = self.close_of(open) else {
            return;
        };
        let empty = |p: usize| self.char_at(p + 1) == Some(SENTINEL_CLOSE);
        let beside = |p: usize| {
            self.char_at(p - 1) == Some(SENTINEL_CLOSE) || self.char_at(p + 2) == Some(SENTINEL_OPEN)
        };
        let paras = self.blocks.in_range(open + 1, end).into_iter().map(|(p, _)| p);
        let paras: Vec<usize> = paras.filter(|&p| empty(p) && beside(p) && self.is_filler(p)).collect();
        for &p in paras.iter().rev() {
            self.t_replace(rec, p, p + 2, "", None);
        }
        let Some(g) = self.table_grid(open) else {
            return;
        };
        let filler = |c: &TableCell| self.is_filler(c.open) && self.cell_is_blank(c);
        let fillers: Vec<usize> = (0..g.cells.len()).filter(|&i| filler(&g.cells[i])).collect();
        if fillers.is_empty() {
            return;
        }
        let holes_without = |out: &[usize]| {
            let mut rows = g.rows.clone();
            for r in &mut rows {
                r.cells.retain(|i| !out.contains(i));
            }
            holes(&lay_out(&rows, &mut g.cells.clone()))
        };
        let beside_text = |&i: &usize| {
            self.blocks.attr_at(g.cells[i].open, attr::FILLER) == Some(attr::BESIDE_TEXT)
        };
        let longer = fillers.iter().any(beside_text);
        let mut out = fillers.clone();
        // A span that outlasted its merge can need a filler in the other rows.
        let mut bare = g.clone();
        for r in &mut bare.rows {
            r.cells.retain(|i| !out.contains(i));
        }
        bare.slots = lay_out(&bare.rows, &mut bare.cells);
        let less = bare.narrower_spans();
        for &(i, span) in &less {
            bare.cells[i].declared = span;
        }
        if !longer && fillers.len() < g.cells.len() && holes(&lay_out(&bare.rows, &mut bare.cells)) == 0 {
            for (i, (rows, cols)) in less {
                self.t_attr(rec, g.cells[i].open, attr::ROWSPAN, span_value(rows));
                self.t_attr(rec, g.cells[i].open, attr::COLSPAN, span_value(cols));
            }
        } else {
            out.clear();
            let mut left = holes_without(&out);
            for i in fillers {
                out.push(i);
                let now = holes_without(&out);
                if now < left {
                    left = now;
                } else {
                    out.pop();
                }
            }
        }
        out.sort_unstable();
        for &i in out.iter().rev() {
            self.t_replace(rec, g.cells[i].open, g.cells[i].close + 1, "", None);
        }
    }

    /// Move the table opening at `open` out of the text block it sits in,
    /// if any, and return where it opens now. Two peers get it there: one
    /// inserts the table between two paragraphs while the other joins them.
    /// The block ends before the table, and its text after the table gets
    /// a block of its own, as Enter there would give it.
    fn lift_table(&mut self, rec: &mut Rec, mut open: usize) -> usize {
        while self.in_text_block(open) {
            let (Some((p_open, p_close)), Some(close)) =
                (self.block_holding(open), self.close_of(open))
            else {
                break;
            };
            if close + 1 == p_close {
                self.t_replace(rec, p_close, p_close + 1, "", None);
            } else {
                let at = close + 1;
                let kind = self.blocks.kind_at(p_open).unwrap_or(PARAGRAPH);
                let carried: Vec<(String, String)> = self
                    .blocks
                    .attrs_at(p_open)
                    .into_iter()
                    .flatten()
                    .filter(|(k, _)| attr::carries_on_split(k))
                    .map(|(k, v)| (k.clone(), v.to_string()))
                    .collect();
                self.t_replace(rec, at, at, &SENTINEL_OPEN.to_string(), None);
                self.t_kind(rec, at, kind_after_break(kind));
                for (k, v) in carried {
                    self.t_attr(rec, at, &k, Some(v));
                }
            }
            self.t_replace(rec, open, open, &SENTINEL_CLOSE.to_string(), None);
            open += 1;
        }
        open
    }

    /// Give what sits directly in the TABLE or a ROW of the table at `open`
    /// a cell where it is: a CELL around a run left in a ROW, and a ROW and
    /// CELL around one left in the TABLE. Text typed into a row or cell a
    /// peer deleted ends up there, as do the paragraphs a merge put into a
    /// cell a peer deleted. Wrapping it in place, and not moving it out,
    /// keeps its author's caret in it and their undo able to take it back.
    /// A run with no text is what is left of a row or cell and just goes.
    /// Bare text in the new cell gets its paragraph from the caller.
    ///
    /// A row or cell that only suggested text keeps here is part of that
    /// suggestion, or it would stay behind empty once the text is rejected.
    /// Returns whether a row got a cell more, which a merged cell in it is not
    /// to pay for (see [`TableGrid::narrower_spans`]).
    fn house_strays(&mut self, rec: &mut Rec, open: usize) -> bool {
        let Some(g) = self.table_grid(open) else {
            return false;
        };
        let mut longer = false;
        // Strays that touch, at one level, share a cell.
        let mut runs: Vec<Stray> = Vec::new();
        for &s in &g.strays {
            match runs.last_mut() {
                Some(last) if last.to == s.from && last.in_row == s.in_row => last.to = s.to,
                _ => runs.push(s),
            }
        }
        let (open_token, close_token) = (SENTINEL_OPEN.to_string(), SENTINEL_CLOSE.to_string());
        // Back to front, so each change leaves the runs before it alone.
        for run in runs.iter().rev() {
            if self.doc.text_content(run.from, run.to).is_empty() {
                self.t_replace(rec, run.from, run.to, "", None);
                continue;
            }
            longer |= run.in_row;
            let suggested = self.suggestion_adding(run.from, run.to);
            let levels = if run.in_row { 1 } else { 2 };
            self.t_replace(rec, run.to, run.to, &close_token.repeat(levels), None);
            self.t_replace(rec, run.from, run.from, &open_token.repeat(levels), None);
            if !run.in_row {
                self.t_kind(rec, run.from, ROW);
            }
            self.t_kind(rec, run.from + levels - 1, CELL);
            if suggested.is_some() {
                self.t_attr(rec, run.from, attr::INSERTED, suggested);
            }
        }
        longer
    }

    /// The first suggestion that adds text in `[from, to)`, or `None` when some
    /// of the text there is not suggested.
    fn suggestion_adding(&self, from: usize, to: usize) -> Option<String> {
        let runs = self.authors.attr_runs(from, to, crate::marks::attr::INS);
        let mut first = None;
        let mut at = from;
        for (len, value) in runs {
            let end = at + len;
            if !self.doc.text_content(at, end).is_empty() {
                let value = value?;
                first.get_or_insert(value);
            }
            at = end;
        }
        first
    }

    /// Repair, last first, every table opening in `[from, to]` or holding
    /// either end: whatever a change over that range touched. A repair only
    /// moves what follows the table it fixes, and an enclosing table opens
    /// before what it holds. With `within`, only the tables in the block that
    /// opens there. With `but_tidy`, not those that have a cell for every slot.
    fn repair_tables_over(
        &mut self,
        rec: &mut Rec,
        from: usize,
        to: usize,
        within: Option<usize>,
        but_tidy: bool,
    ) {
        let mut opens: Vec<usize> = self
            .blocks
            .in_range(from, to + 1)
            .into_iter()
            .filter(|&(_, k)| k == TABLE)
            .map(|(p, _)| p)
            .collect();
        opens.extend(self.tables_enclosing(from));
        opens.extend(self.tables_enclosing(to));
        opens.retain(|&open| within.map_or(true, |outer| open > outer));
        opens.sort_unstable();
        opens.dedup();
        for open in opens.into_iter().rev() {
            let tidy = || !self.in_text_block(open) && self.table_grid(open).is_some_and(|g| g.is_tidy());
            if !(but_tidy && tidy()) {
                self.repair_table(rec, open);
            }
        }
    }

    /// [`Self::repair_tables_over`] for a local edit, as part of its undo
    /// entry. A cross-block edit in a table that holds content outside its
    /// cells can also leave a ROW or CELL under the wrong parent, which
    /// only rebases repaired before, so the edit's top-level blocks get the
    /// same retags first.
    ///
    /// `cell` opens a cell the whole edit was in (see [`Self::cell_around`]).
    /// Its table still has every row and cell it had, so only what is in the
    /// cell is looked at: reading the table again for each cell of a paste
    /// makes a long table take seconds.
    pub(super) fn repair_tables_local(
        &mut self,
        from: usize,
        to: usize,
        cell: Option<usize>,
        author: AuthorId,
        time: f64,
    ) {
        let mut rec = Rec::Local { author, time };
        let sent = self.collab.unconfirmed.len();
        let inside = cell.and_then(|open| self.structure_cache().index.span_within(from, to, |p| p == open));
        let window = match inside {
            Some((_, window)) => Some(window),
            None => self.structure_cache().index.top_level_span(from, to),
        };
        if window.is_some() {
            for (open, kind, _) in self.kind_repair_in(window) {
                self.t_kind(&mut rec, open, kind);
            }
        }
        // A cell left empty, or with text in no paragraph, is for the repair
        // of its table, and so is a table in a text block, which old docs have.
        let cell = inside.filter(|(cell, window)| {
            let tables = self.tables_enclosing(cell.pos);
            cell.close > cell.pos + 1
                && !self.has_bare_text(*window)
                && !tables.into_iter().any(|open| self.in_text_block(open))
        });
        self.repair_tables_over(&mut rec, from, to, cell.map(|(cell, _)| cell.pos), false);
        if self.collab.unconfirmed.len() > sent {
            // The edit itself may have changed nothing, and peers credit the
            // tokens the repair inserts to the batch's author.
            self.collab.author = author;
            self.local_author = author;
            self.last_time = time;
        }
    }

    /// [`Self::repair_tables_over`] over `window` (all of the doc for
    /// `None`) after a rebase, collecting the steps.
    pub(super) fn repair_tables_in(
        &mut self,
        window: Option<(usize, usize)>,
        out: &mut Vec<Step>,
        but_tidy: bool,
    ) {
        let (from, to) = window.unwrap_or((0, self.doc.len()));
        let to = to.min(self.doc.len());
        self.repair_tables_over(&mut Rec::Repair(out), from.min(to), to, None, but_tidy);
    }

    // -- ops ----------------------------------------------------------------

    /// Run `op` on the table at `table_pos` as one undo press, then repair
    /// that table, so even an op that met a table a peer left ragged ends
    /// on a valid one. `op` returns the caret, or `None` to record nothing.
    fn table_op(
        &mut self,
        table_pos: usize,
        author: AuthorId,
        time: f64,
        op: impl FnOnce(&mut Self, &TableGrid, &mut Rec) -> Option<usize>,
    ) -> Option<usize> {
        let open = self.table_open_at(self.doc.snap(table_pos))?;
        let g = self.table_grid(open)?;
        if g.rows.is_empty() || g.width == 0 {
            return None;
        }
        self.typing = None;
        self.collab.author = author;
        self.local_author = author;
        self.last_time = time;
        self.begin_undo_group();
        let mut rec = Rec::Local { author, time };
        let caret = op(self, &g, &mut rec);
        if self.blocks.kind_at(open) == Some(TABLE) {
            self.repair_table(&mut rec, open);
        }
        self.end_undo_group();
        caret.map(|p| self.doc.snap(p))
    }

    /// The caret's cell in `g`, as `(row, col)`.
    fn caret_slot(g: &TableGrid, pos: usize) -> (usize, usize) {
        g.cell_holding(pos).map_or((0, 0), |c| (c.row, c.col))
    }

    /// Content start of the cell covering `(row, col)` of the table at
    /// `open`, clamped into the grid.
    fn cell_pos(&self, open: usize, row: usize, col: usize) -> Option<usize> {
        let g = self.table_grid(open)?;
        let row = row.min(g.rows.len().checked_sub(1)?);
        let col = col.min(g.width.checked_sub(1)?);
        g.cell_at(row, col).map(|c| c.pos)
    }

    /// Insert an empty row above (`below == false`) or below row `index` of
    /// the table holding `table_pos`. A cell spanning the new row's place
    /// grows to span it too, as in Word and Google Docs. Returns where the
    /// caret at `table_pos` is now (the new row's first cell when it was not
    /// in a cell).
    pub fn table_insert_row(
        &mut self,
        table_pos: usize,
        index: usize,
        below: bool,
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        self.table_insert_rows(table_pos, index, below, 1, author, time_ms)
    }

    /// [`Self::table_insert_row`] for `count` rows in one place. Each op reads
    /// its whole table, so growing one row by row for a long paste would take
    /// time with the square of the rows.
    pub fn table_insert_rows(
        &mut self,
        table_pos: usize,
        index: usize,
        below: bool,
        count: usize,
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        if count == 0 {
            return None;
        }
        self.table_op(table_pos, author, time_ms, |e, g, rec| {
            let n = g.rows.len();
            let b = index.min(n - 1) + below as usize;
            let mut grow: Vec<usize> = Vec::new();
            let mut cols = 0;
            for c in 0..g.width {
                let spanned = b > 0 && b < n && {
                    let (up, down) = (g.slot(b - 1, c), g.slot(b, c));
                    up.is_some() && up == down
                };
                if spanned {
                    let x = g.slot(b, c).unwrap_or(0);
                    if !grow.contains(&x) {
                        grow.push(x);
                    }
                } else {
                    cols += 1;
                }
            }
            for x in grow {
                let c = &g.cells[x];
                e.t_attr(rec, c.open, attr::ROWSPAN, span_value(c.rowspan + count));
            }
            let at = if b < n {
                g.rows[b].open
            } else {
                g.rows[n - 1].close + 1
            };
            let row = format!("{SENTINEL_OPEN}{}{SENTINEL_CLOSE}", cell_skeleton(cols));
            let cs = e.t_replace(rec, at, at, &row.repeat(count), None)?;
            for k in 0..count {
                let row = at + k * (4 * cols + 2);
                e.t_kind(rec, row, ROW);
                for i in 0..cols {
                    e.t_kind(rec, row + 1 + 4 * i, CELL);
                }
            }
            Some(if g.cell_holding(table_pos).is_some() {
                cs.map_pos(table_pos, Assoc::After)
            } else {
                at + 3
            })
        })
    }

    /// Delete row `index` of the table holding `table_pos`; the last row
    /// takes the table with it. A cell spanning into the row shrinks; one
    /// whose top is in the row moves, content and all, to the next row.
    /// Returns the content start of the cell now in the caret's column.
    pub fn table_delete_row(
        &mut self,
        table_pos: usize,
        index: usize,
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        self.table_delete_rows(table_pos, index, index, author, time_ms)
    }

    /// [`Self::table_delete_row`] for rows `first..=last`, which costs what
    /// one row does: each op reads its whole table.
    pub fn table_delete_rows(
        &mut self,
        table_pos: usize,
        first: usize,
        last: usize,
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        let open = self.table_open_at(self.doc.snap(table_pos))?;
        let n = self.table_grid(open)?.rows.len();
        let last = last.min(n.saturating_sub(1));
        let first = first.min(last);
        let count = last - first + 1;
        if n <= count {
            return self.table_delete(table_pos, author, time_ms);
        }
        self.table_op(table_pos, author, time_ms, |e, g, rec| {
            let (_, col) = Self::caret_slot(g, table_pos);
            // The last row of a cell.
            let foot = |c: &TableCell| c.row + c.rowspan - 1;
            for c in &g.cells {
                if c.row < first && foot(c) >= first {
                    let gone = foot(c).min(last) + 1 - first;
                    e.t_attr(rec, c.open, attr::ROWSPAN, span_value(c.rowspan - gone));
                }
            }
            // Cells that go on past the rows move into the next one, rightmost
            // first so equal insert points keep column order.
            let mut moves: Vec<&TableCell> = g.rows[first..=last]
                .iter()
                .flat_map(|row| &row.cells)
                .map(|&i| &g.cells[i])
                .filter(|c| foot(c) > last)
                .collect();
            moves.sort_by(|a, b| b.col.cmp(&a.col));
            let (from, to) = (g.rows[first].open, g.rows[last].close + 1);
            let mut moved: Vec<(usize, usize, Fragment)> = Vec::new();
            for c in moves {
                let mut frag = e.capture(c.open, c.close + 1);
                if let Some((_, _, attrs)) = frag.blocks.first_mut() {
                    match span_value(foot(c) - last) {
                        Some(v) => attrs.insert(attr::ROWSPAN.to_string(), v.into()),
                        None => attrs.remove(attr::ROWSPAN),
                    };
                }
                moved.push((c.open - from, g.insert_pos(last + 1, c.col + 1), frag));
            }
            let taken = e.collab.next_replace_serial();
            e.history.take_out(taken, from, to);
            e.t_replace(rec, from, to, "", None)?;
            for (off, at, frag) in moved {
                e.move_fragment((taken, off), at - (to - from), &frag, author, time_ms);
            }
            e.cell_pos(g.open, first.min(n - count - 1), col)
        })
    }

    /// Insert an empty column left (`right == false`) or right of column
    /// `index` of the table holding `table_pos`. A cell spanning the new
    /// column's place grows to span it too. Column widths, when set, gain
    /// a copy of column `index`'s. Returns where the caret at `table_pos`
    /// is now.
    pub fn table_insert_column(
        &mut self,
        table_pos: usize,
        index: usize,
        right: bool,
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        self.table_op(table_pos, author, time_ms, |e, g, rec| {
            let w = g.width;
            let index = index.min(w - 1);
            let b = index + right as usize;
            let mut grow: Vec<usize> = Vec::new();
            let mut inserts: Vec<usize> = Vec::new();
            for r in 0..g.rows.len() {
                let spanning = (b > 0 && b < w)
                    .then(|| (g.slot(r, b - 1), g.slot(r, b)))
                    .and_then(|(l, rr)| (l.is_some() && l == rr).then_some(l))
                    .flatten();
                match spanning {
                    Some(x) => {
                        if !grow.contains(&x) {
                            grow.push(x);
                        }
                    }
                    None => inserts.push(g.insert_pos(r, b)),
                }
            }
            for x in grow {
                let c = &g.cells[x];
                e.t_attr(rec, c.open, attr::COLSPAN, span_value(c.colspan + 1));
            }
            let mut maps: Vec<ChangeSet> = Vec::new();
            for &at in inserts.iter().rev() {
                if let Some(cs) = e.t_replace(rec, at, at, &cell_skeleton(1), None) {
                    maps.push(cs);
                }
                e.t_kind(rec, at, CELL);
            }
            if let Some(widths) = g.attrs.get(attr::COLWIDTHS) {
                let mut ws: Vec<&str> = widths.split(',').collect();
                if ws.len() == w && ws.len() < 64 {
                    ws.insert(b, ws[index]);
                    e.t_attr(rec, g.open, attr::COLWIDTHS, Some(ws.join(",")));
                }
            }
            let first_new = inserts.first().map_or(g.open + 1, |&at| at + 2);
            Some(if g.cell_holding(table_pos).is_some() {
                maps.iter()
                    .fold(table_pos, |p, cs| cs.map_pos(p, Assoc::After))
            } else {
                first_new
            })
        })
    }

    /// Delete column `index` of the table holding `table_pos`; the last
    /// column takes the table with it. A cell spanning the column narrows.
    /// Returns the content start of the cell now at the caret's row in
    /// that column.
    pub fn table_delete_column(
        &mut self,
        table_pos: usize,
        index: usize,
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        let open = self.table_open_at(self.doc.snap(table_pos))?;
        if self.table_grid(open)?.width <= 1 {
            return self.table_delete(table_pos, author, time_ms);
        }
        self.table_op(table_pos, author, time_ms, |e, g, rec| {
            let w = g.width;
            let index = index.min(w - 1);
            let (row, _) = Self::caret_slot(g, table_pos);
            let mut dels: Vec<&TableCell> = Vec::new();
            for c in &g.cells {
                if c.col <= index && index < c.col + c.colspan {
                    if c.colspan > 1 {
                        e.t_attr(rec, c.open, attr::COLSPAN, span_value(c.colspan - 1));
                    } else {
                        dels.push(c);
                    }
                }
            }
            for c in dels.iter().rev() {
                e.t_replace(rec, c.open, c.close + 1, "", None);
            }
            if let Some(widths) = g.attrs.get(attr::COLWIDTHS) {
                let mut ws: Vec<&str> = widths.split(',').collect();
                if ws.len() == w {
                    ws.remove(index);
                    e.t_attr(rec, g.open, attr::COLWIDTHS, Some(ws.join(",")));
                }
            }
            e.cell_pos(g.open, row, index.min(w - 2))
        })
    }

    /// Delete the cells that open at `opens` in the table holding
    /// `table_pos`, and with them the columns they are in: a cell of another
    /// row there goes too, and one that spans such a column narrows. This is
    /// how a suggested column goes, whose cells were marked when it was
    /// suggested: rows and columns may have come and gone since, so an index
    /// would not find it. The last column takes the table with it. Returns
    /// the content start of the cell nearest to the caret's, or `None` when
    /// no cell opens there.
    pub fn table_delete_cells(
        &mut self,
        table_pos: usize,
        opens: &[usize],
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        let open = self.table_open_at(self.doc.snap(table_pos))?;
        let g = self.table_grid(open)?;
        // A row a peer put in while a column was new to them has no cell of
        // it, and a repair gave it one at its end instead. The cells after
        // the gap are not in the columns they were made in, so the other rows
        // say which columns these are.
        let ragged: Vec<bool> = g
            .rows
            .iter()
            .map(|r| r.cells.iter().any(|&i| self.holds_filler(g.cells[i].open)))
            .collect();
        let listed = || g.cells.iter().filter(|c| opens.contains(&c.open));
        let told = listed().any(|c| !ragged[c.row]);
        let mut goes = vec![false; g.width];
        for c in listed().filter(|c| !told || !ragged[c.row]) {
            let end = (c.col + c.colspan).min(g.width);
            goes[c.col.min(end)..end].fill(true);
        }
        let lost = goes.iter().filter(|&&x| x).count();
        if lost == 0 {
            return None;
        }
        if lost == g.width {
            return self.table_delete(table_pos, author, time_ms);
        }
        self.table_op(table_pos, author, time_ms, |e, g, rec| {
            let (row, col) = Self::caret_slot(g, table_pos);
            let under = |c: &TableCell| {
                let span = c.col..(c.col + c.colspan).min(g.width);
                span.filter(|&k| goes[k]).count()
            };
            let mut dels: Vec<(usize, usize)> = Vec::new();
            for (at, r) in g.rows.iter().enumerate() {
                let cells: Vec<&TableCell> = r.cells.iter().map(|&i| &g.cells[i]).collect();
                let mut less: Vec<(&TableCell, usize)> = Vec::new();
                if ragged[at] {
                    let above = (0..g.width)
                        .filter(|&k| goes[k] && g.cell_at(at, k).is_some_and(|c| c.row < at));
                    let mut need = lost - above.count();
                    let (own, mut rest): (Vec<&TableCell>, Vec<&TableCell>) =
                        cells.iter().partition(|c| opens.contains(&c.open));
                    for c in own {
                        need = need.saturating_sub(c.colspan);
                        less.push((c, c.colspan));
                    }
                    // Empty cells before any that someone wrote in.
                    rest.sort_by_key(|c| {
                        let blank = c.colspan == 1 && e.cell_is_blank(c);
                        (!blank, !(blank && e.holds_filler(c.open)), under(c) == 0)
                    });
                    for c in rest {
                        let n = c.colspan.min(need);
                        less.push((c, n));
                        need -= n;
                    }
                } else {
                    // Only ragged rows have the column when it was taken back
                    // as someone wrote in it: whole ones keep what they hold.
                    let goes = |c: &TableCell| told || e.cell_is_blank(c);
                    less.extend(cells.iter().filter(|c| goes(c)).map(|c| (*c, under(c))));
                }
                for (c, n) in less {
                    if n == c.colspan {
                        dels.push((c.open, c.close + 1));
                    } else if n > 0 {
                        e.t_attr(rec, c.open, attr::COLSPAN, span_value(c.colspan - n));
                    }
                }
            }
            dels.sort_unstable();
            for &(from, to) in dels.iter().rev() {
                e.t_replace(rec, from, to, "", None);
            }
            if let Some(widths) = g.attrs.get(attr::COLWIDTHS) {
                let ws: Vec<&str> = widths.split(',').collect();
                if ws.len() == g.width {
                    let left: Vec<&str> =
                        ws.iter().zip(&goes).filter(|(_, &out)| !out).map(|(w, _)| *w).collect();
                    e.t_attr(rec, g.open, attr::COLWIDTHS, Some(left.join(",")));
                }
            }
            let col = goes[..col.min(g.width)].iter().filter(|&&out| !out).count();
            e.cell_pos(g.open, row, col)
        })
    }

    /// Delete the table holding `table_pos`. One left as the only block of
    /// its cell or of the doc becomes an empty paragraph, so the caret has
    /// somewhere to go. Returns the caret: the start of what followed the
    /// table, else the end of what preceded it.
    pub fn table_delete(
        &mut self,
        table_pos: usize,
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        let open = self.table_open_at(self.doc.snap(table_pos))?;
        let close = self.close_of(open)?;
        self.typing = None;
        self.collab.author = author;
        self.local_author = author;
        self.last_time = time_ms;
        let alone = (open == 0 || self.char_at(open - 1) == Some(SENTINEL_OPEN))
            && (close + 1 >= self.doc.len() || self.char_at(close + 1) == Some(SENTINEL_CLOSE));
        let mut rec = Rec::Local {
            author,
            time: time_ms,
        };
        self.begin_undo_group();
        if alone {
            let para = format!("{SENTINEL_OPEN}{SENTINEL_CLOSE}");
            self.t_replace(&mut rec, open, close + 1, &para, None);
        } else {
            self.t_replace(&mut rec, open, close + 1, "", None);
        }
        self.end_undo_group();
        let mut p = open.min(self.doc.len());
        if alone {
            return Some(open + 1);
        }
        if self.char_at(p) == Some(SENTINEL_OPEN) {
            while self.char_at(p) == Some(SENTINEL_OPEN) {
                p += 1;
            }
            return Some(p);
        }
        while p > 0 && self.char_at(p - 1) == Some(SENTINEL_CLOSE) {
            p -= 1;
        }
        Some(p)
    }

    /// Turn the header row of the table holding `table_pos` on or off.
    /// Returns whether anything changed.
    pub fn table_set_header_row(
        &mut self,
        table_pos: usize,
        on: bool,
        author: AuthorId,
        time_ms: f64,
    ) -> bool {
        let Some(open) = self.table_open_at(self.doc.snap(table_pos)) else {
            return false;
        };
        let value = on.then(|| "true".to_string());
        if self.blocks.attr_at(open, attr::HEADER_ROW) == value.as_deref() {
            return false;
        }
        self.set_block_attr_inner(open, attr::HEADER_ROW, value.as_deref(), author, time_ms);
        true
    }

    /// Set the column widths (CSS px) of the table holding `table_pos`; an
    /// empty list removes them. Returns whether anything changed.
    pub fn table_set_column_widths(
        &mut self,
        table_pos: usize,
        widths: &[u32],
        author: AuthorId,
        time_ms: f64,
    ) -> bool {
        let Some(open) = self.table_open_at(self.doc.snap(table_pos)) else {
            return false;
        };
        let value = (!widths.is_empty()).then(|| {
            widths
                .iter()
                .map(|w| w.min(&99_999).to_string())
                .collect::<Vec<_>>()
                .join(",")
        });
        if value
            .as_deref()
            .is_some_and(|v| !attr::valid(attr::COLWIDTHS, v))
        {
            return false;
        }
        if self.blocks.attr_at(open, attr::COLWIDTHS) == value.as_deref() {
            return false;
        }
        self.set_block_attr_inner(open, attr::COLWIDTHS, value.as_deref(), author, time_ms);
        true
    }

    /// Merge the cells of the table holding `table_pos` whose slots fall in
    /// rows `r0..=r1` and columns `c0..=c1`, widened until no cell sticks
    /// out of it. The top-left cell takes the others' content after its
    /// own, as in Google Docs, each blank cell adding nothing, and spans
    /// the rectangle. Returns the end of the merged content, or `None` when
    /// the rectangle holds one cell.
    #[allow(clippy::too_many_arguments)]
    pub fn table_merge_cells(
        &mut self,
        table_pos: usize,
        r0: usize,
        c0: usize,
        r1: usize,
        c1: usize,
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        self.table_merge_rects(table_pos, &[[r0, c0, r1, c1]], author, time_ms)
    }

    /// [`Self::table_merge_cells`] for each `[r0, c0, r1, c1]`, all as the
    /// table is now, in the time of one: each op reads its whole table. One
    /// that takes in a cell of another before it is left out. Returns the end
    /// of the merged content that comes first.
    pub fn table_merge_rects(
        &mut self,
        table_pos: usize,
        rects: &[[usize; 4]],
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        let open = self.table_open_at(self.doc.snap(table_pos))?;
        let g = self.table_grid(open)?;
        /// What becomes of a cell.
        enum Part {
            Goes,
            /// Takes in these cells, and spans so many rows and columns.
            Takes(Vec<usize>, (usize, usize)),
        }
        let mut parts: BTreeMap<usize, Part> = BTreeMap::new();
        for &rect in rects {
            let Some((top, left, bottom, right)) = g.widened(rect) else {
                continue;
            };
            let slots = (top..=bottom).flat_map(|r| (left..=right).map(move |c| (r, c)));
            let mut members: Vec<usize> = slots.filter_map(|(r, c)| g.slot(r, c)).collect();
            members.sort_unstable();
            members.dedup();
            let Some(anchor) = g.slot(top, left) else {
                continue;
            };
            if members.len() < 2 || members.iter().any(|i| parts.contains_key(i)) {
                continue;
            }
            members.retain(|&i| i != anchor);
            for &i in &members {
                parts.insert(i, Part::Goes);
            }
            let spans = (bottom - top + 1, right - left + 1);
            parts.insert(anchor, Part::Takes(members, spans));
        }
        if parts.is_empty() {
            return None;
        }
        self.table_op(table_pos, author, time_ms, |e, g, rec| {
            let frags: BTreeMap<usize, Fragment> = parts
                .iter()
                .filter(|(&i, part)| matches!(part, Part::Goes) && !e.cell_is_blank(&g.cells[i]))
                .map(|(&i, _)| (i, e.capture(g.cells[i].open + 1, g.cells[i].close)))
                .collect();
            let mut taken: BTreeMap<usize, u64> = BTreeMap::new();
            let mut caret = None;
            // Cells are numbered as they come in the text, so from the last to
            // the first every cell still to change is where it was, and the
            // cells one takes in are out before it takes them.
            for (&i, part) in parts.iter().rev() {
                let c = &g.cells[i];
                let Part::Takes(others, (rows, cols)) = part else {
                    let serial = e.collab.next_replace_serial();
                    taken.insert(i, serial);
                    e.history.take_out(serial, c.open, c.close + 1);
                    e.t_replace(rec, c.open, c.close + 1, "", None);
                    continue;
                };
                let was_blank = e.cell_is_blank(c);
                let mut at = c.close;
                for other in others {
                    let Some(frag) = frags.get(other) else {
                        continue;
                    };
                    // Past the cell's own open token.
                    e.move_fragment((taken[other], 1), at, frag, author, time_ms);
                    at += frag.len;
                }
                if was_blank && at > c.close {
                    e.t_replace(rec, c.open + 1, c.open + 3, "", None);
                    at -= 2;
                }
                e.t_attr(rec, c.open, attr::COLSPAN, span_value(*cols));
                e.t_attr(rec, c.open, attr::ROWSPAN, span_value(*rows));
                caret = Some(e.content_end(c.open, at));
            }
            caret
        })
    }

    /// Split every merged cell of the table holding `table_pos` that has a
    /// slot in rows `r0..=r1` and columns `c0..=c1`, each as
    /// [`Self::table_split_cell`] does, in the time of one. Returns whether
    /// there was any.
    #[allow(clippy::too_many_arguments)]
    pub fn table_split_cells(
        &mut self,
        table_pos: usize,
        r0: usize,
        c0: usize,
        r1: usize,
        c1: usize,
        author: AuthorId,
        time_ms: f64,
    ) -> bool {
        let done = self.table_op(table_pos, author, time_ms, |e, g, rec| {
            let merged = |c: &&TableCell| {
                (c.rowspan, c.colspan) != (1, 1)
                    && (c.row <= r1 && c.row + c.rowspan > r0)
                    && (c.col <= c1 && c.col + c.colspan > c0)
            };
            // Where new cells go, the column of the first, and how many.
            let mut inserts: Vec<(usize, usize, usize)> = Vec::new();
            for c in g.cells.iter().filter(merged) {
                e.t_attr(rec, c.open, attr::COLSPAN, None);
                e.t_attr(rec, c.open, attr::ROWSPAN, None);
                inserts.push((c.close + 1, c.col + 1, c.colspan - 1));
                for r in c.row + 1..c.row + c.rowspan {
                    inserts.push((g.insert_pos(r, c.col + 1), c.col, c.colspan));
                }
            }
            // Of those for one place, the ones on the right go in first and the
            // others push them along.
            inserts.sort_unstable();
            for &(at, _, n) in inserts.iter().rev() {
                e.t_cells(rec, at, n);
            }
            (!inserts.is_empty()).then_some(g.open)
        });
        done.is_some()
    }

    /// Split the merged cell covering `(row, col)` of the table holding
    /// `table_pos` back into single cells. Its content stays in the
    /// top-left one, as in Google Docs. Returns where the caret at
    /// `table_pos` is now, or `None` when the cell spans one slot.
    pub fn table_split_cell(
        &mut self,
        table_pos: usize,
        row: usize,
        col: usize,
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        self.table_split_cell_to(table_pos, (row, col), (0, 0), author, time_ms)
    }

    /// [`Self::table_split_cell`] with the content in the slot that is `to`
    /// rows and columns from the top-left one. There may be a reason for it not
    /// to be in that one: the row or column can be one that is about to go.
    pub fn table_split_cell_to(
        &mut self,
        table_pos: usize,
        (row, col): (usize, usize),
        to: (usize, usize),
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        let open = self.table_open_at(self.doc.snap(table_pos))?;
        let g = self.table_grid(open)?;
        let x = g.slot(row, col)?;
        if (g.cells[x].rowspan, g.cells[x].colspan) == (1, 1) {
            return None;
        }
        self.table_op(table_pos, author, time_ms, |e, g, rec| {
            let c = &g.cells[x];
            let (down, right) = (to.0.min(c.rowspan - 1), to.1.min(c.colspan - 1));
            if down > 0 {
                let mut frag = e.capture(c.open, c.close + 1);
                if let Some((_, _, attrs)) = frag.blocks.first_mut() {
                    attrs.remove(attr::COLSPAN);
                    attrs.remove(attr::ROWSPAN);
                }
                let taken = e.collab.next_replace_serial();
                e.t_replace(rec, c.open, c.close + 1, "", None)?;
                for r in (c.row + 1..c.row + c.rowspan).rev() {
                    let at = g.insert_pos(r, c.col + 1) - (c.close + 1 - c.open);
                    let here = r == c.row + down;
                    e.t_cells(rec, at, c.colspan - here as usize);
                    if here {
                        e.move_fragment((taken, 0), at + 4 * right, &frag, author, time_ms);
                    }
                }
                e.t_cells(rec, c.open, c.colspan);
                return e.cell_pos(g.open, c.row + down, c.col + right);
            }
            let mut inserts: Vec<(usize, usize)> = vec![(c.open, right), (c.close + 1, c.colspan - 1 - right)];
            for r in c.row + 1..c.row + c.rowspan {
                inserts.push((g.insert_pos(r, c.col + 1), c.colspan));
            }
            e.t_attr(rec, c.open, attr::COLSPAN, None);
            e.t_attr(rec, c.open, attr::ROWSPAN, None);
            let mut caret = table_pos;
            for &(at, k) in inserts.iter().rev() {
                if k > 0 && at <= caret {
                    caret += 4 * k;
                }
                e.t_cells(rec, at, k);
            }
            Some(if g.cell_holding(table_pos).is_some() {
                caret
            } else {
                c.pos + 4 * right
            })
        })
    }
}
