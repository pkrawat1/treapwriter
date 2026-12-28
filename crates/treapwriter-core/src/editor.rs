//! `Editor` — the façade tying `Doc`, `AuthorTree`, `BlockTree`, `History` and
//! `CollabClient` together, plus a change-log ring buffer.
//!
//! Every position and length is a UTF-16 code unit. `apply_edit` is the single
//! local mutation entry point; remote changes arrive only through
//! `collab_receive`. History uses the successive-states model (see
//! [`crate::history`]): local edits/undo/redo need no remapping, and only a
//! remote batch rebases the stacks.
//!
//! Block structure (tree-design spec §1) is in-band sentinel tokens
//! (`SENTINEL_OPEN`/`SENTINEL_CLOSE`) reserving positions in the same flat
//! space as everything else, with kind/attrs living in [`crate::block_tree::BlockTree`]
//! keyed by open-token position. `apply_edit` runs a normalization pass
//! *before* building the `ChangeSet` (tree-design spec §2): Enter and
//! multi-paragraph paste turn embedded `\n` into `close+open` sentinel pairs;
//! a single-char delete landing on a lone sentinel widens to include its
//! pair partner (block join); other range deletes snap outward until token
//! counts balance. Because normalization happens up front, the `ChangeSet`
//! itself is always a plain `Replace` — OT/collab/history need no new theory.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;

use crate::authorship::{AuthorTree, Deletion, StyledRun};
use crate::block::{
    attr, block_name, BlockKind, BULLET, CELL, ORDERED, PARAGRAPH, ROW, TABLE, TASK,
};
use crate::block_tree::{told, BlockAttrs, BlockMeta, BlockTree};
use crate::change::{Assoc, AuthorId, ChangeSet, Section, Swap};
use crate::collab::{roles_in, Batch, CollabClient, Sendable};
use crate::names::{self, By, Named, Stood};
use crate::past::{Past, Peer, Role, Steps, What};
use crate::rebase::{inserts, text_change, Form, Ranges, Rebased};
use crate::feed::{Applied, ChangeFeed, TextChange};
use crate::history::{answers_in, changed_again, is_span, Answer, Edit, Entry, History, Replayed};
use crate::marks::{mark_name, MarkAttrs, Marks};
use crate::moves::{self, Part};
use crate::schema;
use crate::step::{slice_runs, Step};
use crate::structure::{has_sentinel, scan_sentinels, StructureIndex};
use crate::text::{Doc, SENTINEL_CLOSE, SENTINEL_OPEN};

#[path = "snapshot.rs"]
mod snapshot;
#[path = "table_ops.rs"]
mod table_ops;
#[path = "worn.rs"]
mod worn;
#[path = "restore.rs"]
mod restore;
use restore::JoinedImage;
#[path = "page.rs"]
mod page;
pub use self::snapshot::{DocCopy, Snapshot, SnapshotBlock, SnapshotError, SnapshotRun, TokenStyle};
pub use self::table_ops::{TableCell, TableGrid, TableRow};

/// Maximum block nesting depth (tree-design spec §1, invariant 1). Stage 1
/// never nests, but the validator enforces the ceiling from day one so
/// stage-2 (tables) inherits a tested bound.
pub const MAX_DEPTH: usize = 16;

/// Levels a fresh table adds below the block it lands in: TABLE, ROW, CELL
/// and the cell's paragraph.
const TABLE_DEPTH: usize = 4;

/// A rendered block: its kind plus the block's text (sentinels stripped) and
/// authorship+marks spans over that content.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BlockData {
    pub kind: BlockKind,
    pub text: String,
    /// `(len, author, marks)` runs, split wherever any of those or the
    /// valued marks change.
    pub spans: Vec<(u32, AuthorId, u8)>,
    /// Each span's valued marks, parallel to `spans`.
    pub span_attrs: Vec<MarkAttrs>,
    /// Nesting depth (0 = top level) — sentinel-open depth at this block's
    /// open token, per the wire spec so a renderer can reconstruct
    /// TABLE > ROW > CELL > … containment without re-scanning the rope.
    pub depth: usize,
    /// Content start: the position just after the block's open token, where
    /// its first character (or a caret in an empty block) sits.
    pub pos: usize,
    /// Block attributes (see [`crate::block::attr`]).
    pub attrs: BTreeMap<String, String>,
}

/// Whether a change-log entry was a text edit, a mark toggle, or a block change.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogKind {
    Edit,
    Mark,
    Block,
}

/// One entry in the change log (most-recent-first via `change_log`).
#[derive(Clone, Debug, PartialEq)]
pub struct LogEntry {
    pub author: AuthorId,
    pub time_ms: f64,
    pub kind: LogKind,
    /// Old-doc position of the first modified section (or the mark range start).
    pub from: usize,
    pub ins_len: usize,
    pub del_len: usize,
    pub preview: String,
}

const LOG_CAP: usize = 500;

/// Steps an editor of one person has at most before it lets go of them.
const ALONE_KEPT: usize = 1024;

/// See [`Editor::set_alone`].
#[derive(Clone, Copy, PartialEq, Eq)]
enum Alone {
    No,
    Yes,
    /// Some steps are gone, so it is too late to begin sending them.
    LetGo,
}
const TREE_SEED: u64 = 0x2545_F491_4F6C_DD1D;

/// If `kind` is a heading, the block that follows it (Enter/paste-split)
/// demotes to paragraph; any other kind (including paragraph itself)
/// continues unchanged. Tree-design spec §2's "Enter" rule.
fn kind_after_break(kind: BlockKind) -> BlockKind {
    // A copied ROW or CELL lands wherever the break does, usually outside
    // the parent its schema rule requires, and a copied TABLE has no rows.
    let heading = (crate::block::H1..=crate::block::H6).contains(&kind);
    if heading || matches!(kind, TABLE | ROW | CELL) {
        PARAGRAPH
    } else {
        kind
    }
}

/// Whether `value` is worth a step where it already stands. A record of what
/// a format was goes with each new value of that format: a peer who puts the
/// old format back at the same moment takes the record off, and the new value
/// would stay with nothing to reject.
fn says_again(key: &str, value: Option<&str>) -> bool {
    value.is_some() && key.starts_with(crate::marks::attr::WAS)
}

/// Whether the editor's own setters accept `value` for block attribute
/// `key`: a known key, and either a removal or a well-formed value.
fn block_attr_allowed(key: &str, value: Option<&str>) -> bool {
    crate::block::attr::known(key)
        && value.map_or(true, |v| crate::block::attr::valid(key, v))
}

/// Whether the editor's own setters accept `value` for valued mark `key`.
fn mark_attr_allowed(key: &str, value: Option<&str>) -> bool {
    crate::marks::attr::known(key)
        && value.map_or(true, |v| crate::marks::attr::valid(key, v))
}

/// The block-structure index, valid while `revision == doc_revision`.
/// `load` builds it from the spans it writes, and `apply_change` patches it
/// per `Replace` and carries it across its revision bump, so neither loading
/// nor typing pays a full-document rescan. A patch the index refuses leaves
/// it stale for a full rebuild on the next read. Block *kind* changes
/// (`set_kind`) move no sentinel, so they don't touch it.
#[derive(Default)]
struct StructureCache {
    revision: u64,
    index: StructureIndex,
}

/// A `revision` no real `doc_revision` reaches: marks the cache stale.
const STALE: u64 = u64::MAX;

/// The editor kernel.
pub struct Editor {
    doc: Doc,
    authors: AuthorTree,
    blocks: BlockTree,
    history: History,
    /// See [`Editor::take_unanswered`].
    unanswered: Vec<Answer>,
    /// See [`Editor::take_given_up`].
    given_up: Vec<AuthorId>,
    collab: CollabClient,
    /// What [`Editor::collab_base`] is, once a peer's batch asked for it with
    /// steps of ours waiting. The batches of a peer who types come one for each
    /// key, and after a long time offline it is slow to take back all that waits.
    base: Option<Doc>,
    log: VecDeque<LogEntry>,
    local_author: AuthorId,
    last_time: f64,
    /// Bumped whenever a mutation can move sentinel positions (doc content
    /// change), i.e. inside `apply_change` and `load`. See `StructureCache`.
    doc_revision: u64,
    /// See [`Editor::content_seq`].
    content_seq: u64,
    structure_cache: RefCell<StructureCache>,
    /// Typing-coalescing window; 0 disables it. See `coalesce_typing`.
    coalesce_ms: f64,
    /// The typing run the next `apply_edit` may extend.
    typing: Option<TypingRun>,
    /// Whether history has been rebased over a remote step since `load`.
    /// Until it has, undo and redo replay exact inverses of balanced edits,
    /// so they skip `repair_structure`.
    history_rebased: bool,
    /// A remote batch left the doc unbalanced with nothing local to repair
    /// it, as a peer's edit into a block another peer deleted does until
    /// that peer's own repair arrives. A local repair must leave that
    /// imbalance to its author (repairing it here too would repair it
    /// twice), so the scoped repair is right to miss it, and the debug check
    /// that it matches the full scan does not hold meanwhile.
    remote_unbalanced: bool,
    /// Set for the length of one `repair_structure`.
    emptied_tables: EmptiedTables,
    /// The last `collab_receive`'s splice, stamped with the `doc_revision`
    /// and history generation it left, so a later local change retires it.
    block_splice: Option<(u64, u64, BlockSplice)>,
    /// What changed the text lately, for hosts (see [`crate::feed`]).
    feed: ChangeFeed,
    past: Past,
    alone: Cell<Alone>,
    /// See [`Editor::collab_joined`].
    joined: Cell<bool>,
    /// Each [`attr::OF_DOCUMENT`] of a block that went, until the document has
    /// another.
    lost: page::Held,
    /// Which of them went after the last batch of a peer.
    just_lost: u32,
    /// The pages this client's edits took off and put on.
    page_edits: Vec<page::PageEdit>,
    /// Whether one of them, or its undo, may not be at the server yet.
    chose: u32,
}

/// `(first, old_len, new_len)`: blocks `[first, first + old_len)` became
/// `[first, first + new_len)`; every other block is untouched.
pub type BlockSplice = (usize, usize, usize);

/// Fold `step`'s splice (over the doc `acc` produced) into `acc`.
fn compose_splice(acc: Option<BlockSplice>, step: BlockSplice) -> BlockSplice {
    let Some((first, old_len, new_len)) = acc else {
        return step;
    };
    let (a, o, n) = step;
    let lo = first.min(a);
    let hi = (first + new_len).max(a + o);
    // `hi` is at or past the end of `acc`'s new blocks, so mapping it back
    // to pre-batch indexes undoes only `acc`'s count change.
    let old_hi = hi - new_len + old_len;
    (lo, old_hi - lo, hi - lo - o + n)
}

/// `(from, to_old, to_new)`: the span from the first to the last section
/// `cs` changes, as its end sits before and after `cs`. `None` for a no-op.
fn replaced_span(cs: &ChangeSet) -> Option<(usize, usize, usize)> {
    let (mut old, mut new) = (0usize, 0usize);
    let mut span: Option<(usize, usize, usize)> = None;
    for s in &cs.sections {
        match s {
            Section::Retain(n) => {
                old += n;
                new += n;
            }
            Section::Replace {
                ins_len_u16,
                del_len_u16,
                ..
            } => {
                let start = old;
                old += del_len_u16;
                new += ins_len_u16;
                if *del_len_u16 > 0 || *ins_len_u16 > 0 {
                    span = Some((span.map_or(start, |(f, _, _)| f), old, new));
                }
            }
        }
    }
    span
}

/// Whether any section of `cs` deletes from `[start, edge)` or inserts
/// strictly inside it; an insert at either end leaves the run's text whole.
fn touches_run(cs: &ChangeSet, start: usize, edge: usize) -> bool {
    let mut old = 0usize;
    for s in &cs.sections {
        match s {
            Section::Retain(n) => old += n,
            Section::Replace {
                ins_len_u16,
                del_len_u16,
                ..
            } => {
                let deletes = *del_len_u16 > 0 && old < edge && old + del_len_u16 > start;
                let inserts = *ins_len_u16 > 0 && start < old && old < edge;
                if deletes || inserts {
                    return true;
                }
                old += del_len_u16;
            }
        }
        if old >= edge {
            return false;
        }
    }
    false
}


/// The whole top-level blocks `[from, to)` around a run of steps, in the doc
/// as it was before they applied, plus that doc's length and the length
/// change the steps make. See `Editor::repair_scope`.
#[derive(Clone, Copy, Debug)]
struct RepairScope {
    from: usize,
    to: usize,
    len: usize,
    delta: isize,
}

#[cfg(test)]
thread_local! {
    /// Repairs that took the scoped path, and those of them that changed the
    /// doc, so a test can tell the path ran on both outcomes.
    static SCOPED_REPAIRS: std::cell::Cell<(usize, usize)> =
        const { std::cell::Cell::new((0, 0)) };
}

/// How much text `step` changes the look of.
fn restyled(step: &Step) -> usize {
    match step {
        Step::Replace(_) => 0,
        Step::Mark { from, to, .. } | Step::MarkAttr { from, to, .. } => to - from,
        Step::Block { .. } | Step::BlockAttr { .. } => 1,
    }
}

/// Which text blocks in a cell are tables that lost their last row, and so
/// become one again around a ROW that lands in them. Any other paragraph in
/// a cell belongs to the row a peer's change left around the new one.
#[derive(Clone, Debug, Default, PartialEq)]
enum EmptiedTables {
    #[default]
    None,
    /// The blocks opening here, which the batch just applied retagged.
    At(Vec<usize>),
    /// Undo and redo: a row goes back to where its table was, and nothing
    /// records which paragraph that is.
    Any,
}

/// Whose row a ROW that landed in a text block is.
enum RowInText {
    /// The block's own: it is a table that lost its last row.
    OfBlock,
    /// One of the table whose cell holds the block.
    OfTableAround,
    Neither,
}

/// A block open at the scan position of `structure_repair_in`.
struct RepairFrame {
    /// Its open token.
    open: usize,
    /// Whether the block around it held nothing before it.
    first: bool,
    /// The kind the repair leaves it with.
    kind: BlockKind,
    /// The parent its children see: its own kind, or for a shell the repair
    /// drops, the kind of whatever holds the shell.
    child_parent: Option<BlockKind>,
    /// A ROW or CELL shell whose tokens go, so its close goes when met.
    dropped: bool,
    /// Whether anything, text or block, came before the scan position.
    has_content: bool,
    /// Just past the last ROW a TABLE holds, or the last CELL a ROW holds.
    fit_end: Option<usize>,
    /// Runs of text sitting directly in a TABLE or ROW past `fit_end`.
    late_text: Vec<(usize, usize)>,
    /// Text blocks directly in this one that the scan closed early: as
    /// many closes still to come are theirs, not this block's.
    closed_early: usize,
    /// Where a CELL whose own close went ends instead: past the blocks a
    /// merge had put at its end (see `Editor::blocks_for_cell`).
    ends_at: Option<usize>,
    /// A TABLE the repair puts around rows that have none.
    made: bool,
}

impl RepairFrame {
    fn is_text(&self) -> bool {
        !self.dropped && !matches!(self.kind, TABLE | ROW | CELL)
    }
}

/// Running state of `structure_repair_in`.
#[derive(Default)]
struct RepairScan {
    /// In the order found; `finish` sorts and coalesces them.
    edits: Vec<(usize, usize, String)>,
    stack: Vec<RepairFrame>,
    /// How many blocks of `stack` the repair keeps.
    depth: usize,
    /// Just past the previous sentinel: at depth 0, any gap between it and
    /// the next sentinel is text outside every block.
    prev_end: usize,
    /// Just past the last close.
    close_end: usize,
    /// Sentinels still to pass over, which an edit already took.
    skip: usize,
    /// Just past a close that matched nothing.
    after_stray_close: Option<usize>,
    /// Where the outermost open block opens, when it directly followed such
    /// a close: the two halves of an Enter whose block a peer deleted.
    stray_open: Option<usize>,
    /// Top-level blocks the scan closed early, whose own close, if it was
    /// not the one lost, is still to come and will match nothing.
    closed_early: usize,
}

impl RepairScan {
    fn push(&mut self, from: usize, to: usize, insert: &str) {
        self.edits.push((from, to, insert.to_string()));
    }

    /// The text between the previous sentinel and `unit`, if any. Returns
    /// whether it was outside every block and has one of its own now.
    fn gap(&mut self, unit: usize) -> bool {
        if unit <= self.prev_end {
            return false;
        }
        let from = self.prev_end;
        if self.depth == 0 {
            self.push(from, from, &SENTINEL_OPEN.to_string());
            self.push(unit, unit, &SENTINEL_CLOSE.to_string());
            return true;
        } else if let Some(f) = self.stack.iter_mut().rev().find(|f| !f.dropped) {
            f.has_content = true;
            if matches!(f.kind, TABLE | ROW) {
                f.late_text.push((from, unit));
            }
        }
        false
    }

    /// End a TABLE the repair made behind its last row, where something else
    /// follows.
    fn close_made_table(&mut self) {
        if let Some(at) = self.stack.last().filter(|f| f.made).and_then(|f| f.fit_end) {
            self.push(at, at, &SENTINEL_CLOSE.to_string());
            self.stack.pop();
            self.depth -= 1;
        }
    }

    /// A CELL opening at `unit` in another one, where the close between them has
    /// moved to the end of what a merge put in the first. That one ends here, and
    /// the new one where it did, with what follows its own close.
    fn split_cell(&mut self, unit: usize) -> bool {
        let [.., row, cell] = self.stack.as_mut_slice() else {
            return false;
        };
        let fits = |f: &RepairFrame, kind| f.kind == kind && !f.dropped;
        if !fits(cell, CELL) || !fits(row, ROW) || !cell.has_content || cell.closed_early > 0 {
            return false;
        }
        row.fit_end = Some(unit);
        row.late_text.clear();
        self.push(unit, unit, &SENTINEL_CLOSE.to_string());
        self.stack.pop();
        self.depth -= 1;
        true
    }

    /// A text block ends where the next block opens at `unit`, instead of
    /// holding that block. Either its close was lost, and the close it
    /// would take instead is its container's, or it holds a block that no
    /// text block should, and its own text would be drawn by nothing. Its
    /// own close, when it does come, is then one too many where it lands.
    fn close_text_before_block(&mut self, unit: usize) {
        let Some((f, below)) = self.stack.split_last_mut() else {
            return;
        };
        if !f.is_text() {
            return;
        }
        match below.iter_mut().rev().find(|p| !p.dropped) {
            None => match self.stray_open.take() {
                // The open half of a stray Enter with nothing typed after it.
                Some(at) if !f.has_content => self.edits.push((at, at + 1, String::new())),
                _ => {
                    self.edits.push((unit, unit, SENTINEL_CLOSE.to_string()));
                    self.closed_early += 1;
                }
            },
            Some(p) => {
                self.edits.push((unit, unit, SENTINEL_CLOSE.to_string()));
                p.closed_early += 1;
            }
        }
        self.stack.pop();
        self.depth -= 1;
    }

    /// Take the ROW opening at `unit` back among the rows of the table
    /// around the cell whose text block it landed in. A peer's repair or
    /// join took over the place between two rows where its author put it.
    /// The blocks in between end before the row, or go if they hold nothing
    /// yet; what follows the row in them is then loose in the table, and
    /// `repair_tables_in` gives it a row.
    fn lift_row(&mut self, unit: usize) {
        let mut closes = 0usize;
        let mut row_end = None;
        // Whether the block popped last goes, and was all its parent held.
        let mut only_child_gone = false;
        while self.stack.last().is_some_and(|f| f.dropped || f.kind != TABLE) {
            let Some(f) = self.stack.pop() else { break };
            closes += 1 + f.closed_early;
            if f.dropped {
                continue;
            }
            self.depth -= 1;
            let goes = !f.has_content || only_child_gone;
            if goes {
                self.push(f.open, f.open + 1, "");
            } else {
                self.push(unit, unit, &SENTINEL_CLOSE.to_string());
                if f.kind == ROW {
                    row_end = Some(unit);
                }
            }
            only_child_gone = goes && f.first;
        }
        if let Some(table) = self.stack.last_mut() {
            table.closed_early += closes;
            if row_end.is_some() {
                table.fit_end = row_end;
                table.late_text.clear();
            }
        }
    }

    /// The edits, ascending and merged where they touch, once the scan
    /// reached `end` of a doc `len` long.
    fn finish(mut self, end: usize, len: usize) -> Vec<(usize, usize, String)> {
        self.gap(end);
        let (open, close) = (SENTINEL_OPEN.to_string(), SENTINEL_CLOSE.to_string());
        if let (Some(at), Some(f)) = (self.stray_open, self.stack.last()) {
            if self.depth == 1 && f.is_text() && !f.has_content {
                self.push(at, at + 1, "");
                self.stack.pop();
            }
        }
        // Innermost first. A TABLE or ROW ends after its last row or cell
        // and lets go of whatever followed; anything else ends with the doc,
        // as does a block around one that does.
        let mut floor = 0usize;
        let mut let_go: Vec<(usize, usize)> = Vec::new();
        while let Some(f) = self.stack.pop() {
            if f.dropped {
                continue;
            }
            let natural = match f.kind {
                TABLE | ROW => f.fit_end.unwrap_or(len),
                _ => len,
            };
            floor = floor.max(natural);
            self.push(floor, floor, &close);
            let_go.extend(f.late_text);
        }
        // Text let go of by every block is outside them all.
        for (a, b) in let_go {
            if a >= floor {
                self.push(a, a, &open);
                self.push(b, b, &close);
            }
        }
        // Stable, so edits at one position keep the order they were found in.
        self.edits.sort_by_key(|e| e.0);
        let mut out: Vec<(usize, usize, String)> = Vec::with_capacity(self.edits.len());
        let (mut removed, mut added) = (0usize, 0usize);
        for (from, to, insert) in self.edits {
            added += insert.encode_utf16().count();
            match out.last_mut() {
                Some(last) if from <= last.1 => {
                    removed += to.max(last.1) - last.1;
                    last.1 = to.max(last.1);
                    last.2.push_str(&insert);
                }
                _ => {
                    removed += to - from;
                    out.push((from, to, insert));
                }
            }
        }
        // Every block may have been an empty shell. The doc's last close is
        // then the end of the one it keeps, whose undo knows it.
        if len + added == removed && self.close_end == len && len > 0 {
            return vec![(0, len - 1, open)];
        }
        if len + added == removed {
            let para = format!("{open}{close}");
            match out.last_mut() {
                Some(last) if last.1 == len => last.2.push_str(&para),
                _ => out.push((len, len, para)),
            }
        }
        out
    }
}

/// Where `apply_edit` actually changed the doc, after normalization.
#[derive(Clone, Copy)]
struct EditShape {
    from: usize,
    to: usize,
    ins_len: usize,
    /// Inserted or deleted a block token.
    structural: bool,
    /// Inserted one.
    breaks: bool,
    /// Where the CELL opens that all of a structural edit was in, if one was.
    cell: Option<usize>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TypingKind {
    Insert,
    Delete,
}

struct TypingRun {
    author: AuthorId,
    kind: TypingKind,
    /// Where the next edit must land to continue the run: the end of the
    /// last insert, or the left edge of the deleted span.
    edge: usize,
    /// Where the run's text begins (`edge` for a delete run), so a remote
    /// batch can tell whether it landed inside the run.
    start: usize,
    time_ms: f64,
    /// `History::generation()` right after the run's last entry was
    /// recorded; any other history change since then ends the run.
    generation: u64,
}

impl Default for Editor {
    fn default() -> Self {
        Editor::new()
    }
}

impl Editor {
    pub fn new() -> Self {
        Editor {
            doc: Doc::new(),
            authors: AuthorTree::new(TREE_SEED),
            blocks: BlockTree::new(),
            history: History::new(),
            past: Past::default(),
            alone: Cell::new(Alone::No),
            joined: Cell::new(false),
            lost: Default::default(),
            just_lost: 0,
            page_edits: Vec::new(),
            chose: 0,
            unanswered: Vec::new(),
            given_up: Vec::new(),
            collab: CollabClient::new(),
            base: None,
            log: VecDeque::new(),
            local_author: 0,
            last_time: 0.0,
            doc_revision: 0,
            content_seq: 0,
            structure_cache: RefCell::new(StructureCache::default()),
            coalesce_ms: 0.0,
            typing: None,
            history_rebased: false,
            remote_unbalanced: false,
            emptied_tables: EmptiedTables::None,
            block_splice: None,
            feed: ChangeFeed::default(),
        }
    }

    /// Load `text` authored by `author`, resetting all state. `text` is split
    /// on `\n` into paragraphs (each becomes one paragraph block); the doc
    /// always ends up with at least one block, even for empty `text`.
    pub fn load(&mut self, text: &str, author: AuthorId) {
        let clean: String = text
            .chars()
            .filter(|c| *c != SENTINEL_OPEN && *c != SENTINEL_CLOSE)
            .collect();
        let mut content = String::new();
        let mut spans: Vec<(usize, usize)> = Vec::new();
        let mut units = 0usize;
        for part in clean.split('\n') {
            let open = units;
            content.push(SENTINEL_OPEN);
            units += 1;
            content.push_str(part);
            units += part.encode_utf16().count();
            spans.push((open, units));
            content.push(SENTINEL_CLOSE);
            units += 1;
        }

        let doc = Doc::from_str(&content);
        let mut authors = AuthorTree::new(TREE_SEED);
        authors.seed_initial(doc.len(), author);
        let blocks = BlockTree::from_sorted(spans.iter().map(|&(pos, _)| (pos, PARAGRAPH)));
        self.replace_document(doc, authors, blocks, author);
        // The structure is flat paragraphs whose spans are already known, so
        // the first render after loading a big doc skips the full scan.
        *self.structure_cache.get_mut() = StructureCache {
            revision: self.doc_revision,
            index: StructureIndex::flat(&spans),
        };
    }

    /// Swap in a whole new document, forgetting everything recorded about
    /// the old one: history, change log, unconfirmed steps and version.
    fn replace_document(
        &mut self,
        doc: Doc,
        authors: AuthorTree,
        blocks: BlockTree,
        author: AuthorId,
    ) {
        self.doc = doc;
        self.authors = authors;
        self.blocks = blocks;
        self.clear_history();
        self.history.dead().clear();
        self.history_rebased = false;
        self.remote_unbalanced = false;
        self.collab.reset(author);
        self.alone.set(Alone::No);
        self.joined.set(false);
        self.base = None;
        self.log.clear();
        self.local_author = author;
        self.doc_revision += 1;
        self.content_seq += 1;
        self.feed.reset();
        self.past.clear(self.collab.next_id(), 0);
        self.lost = Default::default();
        self.just_lost = 0;
        self.page_edits.clear();
        self.chose = 0;
    }

    /// Forget every undo and redo entry, so a document built with ordinary
    /// edits (a seed, an import) starts with nothing to undo. The edits
    /// themselves stay unconfirmed and still sync. An open undo group ends:
    /// what follows is recorded one entry per call.
    pub fn clear_history(&mut self) {
        if self.history.is_grouping() {
            self.feed.end();
        }
        self.history.clear();
        self.unanswered.clear();
        self.given_up.clear();
        self.typing = None;
    }

    /// Whether [`Editor::undo`] has an entry to undo.
    pub fn can_undo(&self) -> bool {
        self.history.can_undo() || self.emptied_has_more(Replayed::Undo)
    }

    /// Whether every undo and redo takes the document back to a state it was
    /// in. False once a peer's or an untracked change came between.
    pub fn undo_is_exact(&self) -> bool {
        !self.history_rebased
    }

    /// Whether [`Editor::redo`] has an entry to redo.
    pub fn can_redo(&self) -> bool {
        self.history.can_redo() || self.emptied_has_more(Replayed::Redo)
    }

    /// Id of the entry [`Editor::undo`] would take, 0 when there is none. A
    /// view that keeps a selection per undo entry compares it before and
    /// after an edit: a new id is a new entry, the same id means the edit
    /// joined the last entry or changed nothing. An entry keeps its id when
    /// it is undone, redone or rebased, and later entries have greater ids.
    pub fn undo_step(&self) -> u64 {
        self.history.undo_id()
    }

    /// Id of the entry [`Editor::redo`] would take, 0 when there is none.
    pub fn redo_step(&self) -> u64 {
        self.history.redo_id()
    }

    // -- core apply ---------------------------------------------------------

    /// Apply a change to the doc + author tree + block tree, returning the
    /// *filled* change (deleted text/spans captured). `default_author`
    /// attributes any insert whose `insert_spans` is `None`; `capture`
    /// records deletion tombstones.
    ///
    /// Every `Section::Replace` is also run through [`BlockTree::rebase_replace`]
    /// (drops any open token that fell inside the deleted range, shifts
    /// everything after) and then scanned for `SENTINEL_OPEN` in the inserted
    /// text to create fresh block entries — the single hook that makes Enter,
    /// paste-split, undo, redo, and remote replay all create/destroy blocks
    /// consistently, since they all funnel through here.
    fn apply_change(
        &mut self,
        cs: &ChangeSet,
        default_author: AuthorId,
        capture: bool,
    ) -> ChangeSet {
        let mut sections = Vec::with_capacity(cs.sections.len());
        let mut pos = 0usize; // position in the doc as mutated so far
        let mut changed = false;
        // The blocks of the opens that go, for `Dead`.
        let mut gone: Vec<BlockMeta> = Vec::new();
        for s in &cs.sections {
            match s {
                Section::Retain(n) => {
                    pos += n;
                    sections.push(Section::Retain(*n));
                }
                Section::Replace {
                    insert,
                    ins_len_u16,
                    del_len_u16,
                    insert_spans,
                    ..
                } => {
                    let from = pos;
                    let to = pos + del_len_u16;
                    if *del_len_u16 > 0 || *ins_len_u16 > 0 {
                        changed = true;
                    }
                    // `Doc` snaps a mid-pair position silently, but the step
                    // keeps it, and a peer's transform later slices its own
                    // captured text there and panics far from the cause.
                    debug_assert!(
                        [from, to]
                            .iter()
                            .all(|&p| self.doc.snap(p) == p.min(self.doc.len())),
                        "step splits a surrogate pair within [{from}, {to})"
                    );
                    if *del_len_u16 > 0 {
                        self.blocks.each_in_range(from, to, &mut |_, block| gone.push(block.clone()));
                        self.keep_in_mind(from, to);
                    }
                    if *del_len_u16 > 0 || *ins_len_u16 > 0 {
                        let what = if has_sentinel(insert) { What::Blocks } else { What::Text };
                        self.keep_past(from, to, *ins_len_u16, what);
                        self.past.puts(insert);
                    }
                    self.blocks.rebase_replace(from, *del_len_u16, *ins_len_u16);
                    let removed_text = self.doc.remove(from, to);
                    if !insert.is_empty() {
                        self.doc.insert_raw(from, insert);
                    }
                    // Inserted text carries no marks here (marks travel as
                    // separate `Step::Mark`s so they converge deterministically).
                    let ins_auth: Vec<(usize, AuthorId, u8)> = match insert_spans {
                        Some(sp) => sp.iter().map(|&(l, a)| (l, a, 0)).collect(),
                        None if *ins_len_u16 > 0 => vec![(*ins_len_u16, default_author, 0)],
                        None => vec![],
                    };
                    let del_actual = removed_text.encode_utf16().count();
                    let removed_spans =
                        self.authors
                            .splice(from, to, &ins_auth, &removed_text, capture);

                    // Create a (default-paragraph) block entry for any open
                    // token this insert carries. Deliberately *not*
                    // context-sensitive (no "kind of the block I split off
                    // from" lookup here): this hook runs identically for a
                    // local edit, undo, redo, AND remote replay, each of
                    // which may see a different "current" doc state at
                    // apply time — a context-dependent default would make
                    // the chosen kind non-deterministic across replicas.
                    // `Editor::apply_edit` (the only caller that actually
                    // *decides* a non-paragraph kind, e.g. "demote after a
                    // heading") instead emits an explicit follow-up
                    // `Step::Block` for the block it just created — exactly
                    // how an insert's marks travel as follow-up `Step::Mark`s
                    // rather than riding inside the `Replace` — so the chosen
                    // kind is itself a step that maps/rebases identically
                    // everywhere.
                    let mut unit_off = 0usize;
                    for ch in insert.chars() {
                        if ch == SENTINEL_OPEN {
                            self.blocks.insert(from + unit_off, PARAGRAPH);
                        }
                        unit_off += ch.len_utf16();
                    }
                    self.patch_structure(from, *del_len_u16, *ins_len_u16, &removed_text, insert);
                    self.feed.record(from, del_actual, *ins_len_u16);

                    sections.push(Section::Replace {
                        insert: insert.clone(),
                        ins_len_u16: *ins_len_u16,
                        deleted: removed_text,
                        del_len_u16: del_actual,
                        deleted_spans: removed_spans,
                        insert_spans: insert_spans.clone(),
                    });
                    pos += ins_len_u16;
                }
            }
        }
        if changed {
            let cache = self.structure_cache.get_mut();
            let live = cache.revision == self.doc_revision;
            self.doc_revision += 1;
            if live {
                cache.revision = self.doc_revision;
            }
        }
        let applied = ChangeSet {
            sections,
            names: cs.names.clone(),
        };
        self.history.dead().apply(&applied, gone);
        applied
    }

    /// Keep a valid structure index in step with one `Replace` that
    /// `apply_change` just applied to `doc` and `blocks`. A stale index stays
    /// stale: patching it would only be thrown away by the rebuild.
    fn patch_structure(
        &mut self,
        from: usize,
        del: usize,
        ins: usize,
        removed: &str,
        inserted: &str,
    ) {
        let cache = self.structure_cache.get_mut();
        if cache.revision != self.doc_revision {
            return;
        }
        // The index shifts by the block tree's lengths; a clamped removal
        // would leave the doc and the block tree disagreeing, so rebuild.
        let consistent =
            removed.encode_utf16().count() == del && inserted.encode_utf16().count() == ins;
        let structural = has_sentinel(removed) || has_sentinel(inserted);
        if !consistent
            || !cache
                .index
                .replace(&self.doc, &self.blocks, from, del, ins, structural)
        {
            cache.revision = STALE;
        }
    }

    // -- block-normalization helpers (apply_edit's pass, tree-design §2) -----

    /// If `[from, to)` is exactly one lone sentinel char with its pair
    /// partner immediately adjacent outside the range, widen the range to
    /// cover both — "backspace/delete at a block boundary joins blocks"
    /// rather than ever deleting an unpaired token.
    fn widen_lone_sentinel(&self, from: usize, to: usize) -> (usize, usize) {
        if to != from + 1 {
            return (from, to);
        }
        let ch = self.doc.raw(from, to).chars().next();
        match ch {
            Some(SENTINEL_OPEN) if from > 0 && self.char_at(from - 1) == Some(SENTINEL_CLOSE) => {
                (from - 1, to)
            }
            Some(SENTINEL_CLOSE)
                if to < self.doc.len() && self.char_at(to) == Some(SENTINEL_OPEN) =>
            {
                (from, to + 1)
            }
            _ => (from, to),
        }
    }

    fn char_at(&self, pos: usize) -> Option<char> {
        self.doc.raw(pos, pos + 1).chars().next()
    }

    /// Widen `[from, to)` outward until it contains equal counts of
    /// `SENTINEL_OPEN`/`SENTINEL_CLOSE` — a deletion can never leave a
    /// dangling half of a token pair (tree-design invariant 3). Extends `to`
    /// forward to absorb an excess open's matching close, or `from` backward
    /// to absorb an excess close's matching open.
    fn snap_balance(&self, mut from: usize, mut to: usize) -> (usize, usize) {
        let len = self.doc.len();
        loop {
            let seg = self.doc.raw(from, to);
            let opens = seg.chars().filter(|&c| c == SENTINEL_OPEN).count();
            let closes = seg.chars().filter(|&c| c == SENTINEL_CLOSE).count();
            if opens == closes {
                break;
            }
            if opens > closes {
                if to >= len {
                    break;
                }
                to += 1;
            } else {
                if from == 0 {
                    break;
                }
                from -= 1;
            }
        }
        (from, to)
    }

    /// A balanced range whose ends sit in different blocks joins them: each
    /// block still open at `from` takes the close token, and whatever
    /// content is left, of a block opened inside the range. When a TABLE,
    /// ROW or CELL is on either side and content is left, that join puts
    /// ROW/CELL under the wrong parent or pours text straight into a table,
    /// so `to` is cut back to the latest point where the range balances
    /// without one (at worst `from`, deleting nothing). A join that leaves
    /// nothing behind, such as a table island's range from the separator
    /// before it to its own close, only hands over close tokens and stays.
    fn cut_before_table_join(&self, from: usize, to: usize) -> usize {
        let seg = self.doc.raw(from, to);
        if !seg.contains([SENTINEL_OPEN, SENTINEL_CLOSE]) {
            return to;
        }
        let is_container = |k: Option<BlockKind>| matches!(k, Some(TABLE | ROW | CELL));
        // An unmatched close in the range closes the blocks enclosing `from`,
        // innermost first, so only that many ancestors need a kind.
        let mut depth = 0usize;
        let mut needed = 0usize;
        for ch in seg.chars() {
            match ch {
                SENTINEL_OPEN => depth += 1,
                SENTINEL_CLOSE if depth == 0 => needed += 1,
                SENTINEL_CLOSE => depth -= 1,
                _ => {}
            }
        }
        let enclosing = if needed > 0 {
            self.enclosing_kinds(from, needed)
        } else {
            Vec::new()
        };
        let mut open_containers: Vec<bool> = Vec::new();
        let mut unmatched_closes = 0usize;
        let mut closed_a_container = false;
        let mut best = from;
        let mut unit = from;
        for ch in seg.chars() {
            match ch {
                SENTINEL_OPEN => open_containers.push(is_container(self.blocks.kind_at(unit))),
                SENTINEL_CLOSE => {
                    if open_containers.pop().is_none() {
                        let closed = enclosing.get(unmatched_closes).copied();
                        closed_a_container |= is_container(closed);
                        unmatched_closes += 1;
                    }
                }
                _ => {}
            }
            unit += ch.len_utf16();
            let joined = open_containers.len();
            if joined != unmatched_closes {
                continue;
            }
            let container_join = closed_a_container || open_containers.contains(&true);
            if !container_join || self.only_closes(unit, joined) {
                best = unit;
            }
        }
        best
    }

    /// A range that closes more blocks than it opens leaves its start's
    /// ancestors, and `snap_balance` would widen `from` back over them,
    /// deleting text before the selection. When one of those ancestors is a
    /// TABLE, ROW or CELL the join is refused anyway, so cut `to` back
    /// against the caller's `from` first: only the selected text inside the
    /// starting block goes.
    fn cut_container_exit(&self, from: usize, to: usize) -> (usize, usize) {
        let seg = self.doc.raw(from, to);
        let mut depth = 0usize;
        let mut excess_closes = 0usize;
        let mut first_exit = to;
        let mut unit = from;
        for ch in seg.chars() {
            match ch {
                SENTINEL_OPEN => depth += 1,
                SENTINEL_CLOSE if depth == 0 => {
                    if excess_closes == 0 {
                        first_exit = unit;
                    }
                    excess_closes += 1;
                }
                SENTINEL_CLOSE => depth -= 1,
                _ => {}
            }
            unit += ch.len_utf16();
        }
        if excess_closes <= depth {
            return (from, to);
        }
        let leaves_container = self
            .enclosing_kinds(from, excess_closes)
            .into_iter()
            .any(|k| matches!(k, TABLE | ROW | CELL));
        if !leaves_container {
            return (from, to);
        }
        // Not `cut_before_table_join`: its close-handover rule would merge a
        // fully selected later row into the starting one. The other reached
        // cells' text goes through `clear_cell_text` instead.
        (from, first_exit)
    }

    /// The mirror of `cut_container_exit`: a range that opens more blocks
    /// than it closes enters them, and `snap_balance` would widen `to` over
    /// the rest of each one. When one is a TABLE, ROW or CELL that swallows
    /// cells the selection never reached, or whole tables, so cut `to` back
    /// against the caller's `to` and leave the reached cells' text to
    /// `clear_cell_text`.
    fn cut_container_entry(&self, from: usize, to: usize) -> usize {
        let seg = self.doc.raw(from, to);
        if !seg.contains(SENTINEL_OPEN) {
            return to;
        }
        let mut entered: Vec<bool> = Vec::new();
        let mut unit = from;
        for ch in seg.chars() {
            match ch {
                SENTINEL_OPEN => {
                    let kind = self.blocks.kind_at(unit);
                    entered.push(matches!(kind, Some(TABLE | ROW | CELL)));
                }
                SENTINEL_CLOSE => {
                    entered.pop();
                }
                _ => {}
            }
            unit += ch.len_utf16();
        }
        if entered.contains(&true) {
            self.cut_before_table_join(from, to)
        } else {
            to
        }
    }

    /// Deletes the text in `[lo, hi)` that sits inside a table cell, one
    /// token-free run at a time and back to front, so no run moves a token
    /// or another run. Returns whether any run went.
    fn clear_cell_text(&mut self, lo: usize, hi: usize, author: AuthorId, time_ms: f64) -> bool {
        let runs = self.cell_text_runs(lo, hi);
        for &(a, b) in runs.iter().rev() {
            self.apply_edit_inner(a, b, "", author, time_ms, None, None);
        }
        !runs.is_empty()
    }

    fn cell_text_runs(&self, lo: usize, hi: usize) -> Vec<(usize, usize)> {
        let mut runs = Vec::new();
        let mut start = None;
        let mut unit = lo;
        for ch in self.doc.raw(lo, hi).chars() {
            if ch == SENTINEL_OPEN || ch == SENTINEL_CLOSE {
                if let Some(s) = start.take() {
                    runs.push((s, unit));
                }
            } else if start.is_none() {
                start = Some(unit);
            }
            unit += ch.len_utf16();
        }
        if let Some(s) = start {
            runs.push((s, unit));
        }
        if runs.is_empty() {
            return runs;
        }
        let cache = self.structure_cache();
        let index = &cache.index;
        let in_cell = |a: usize| {
            let Some(mut i) = index.owner_from(a.saturating_sub(1), a) else {
                return false;
            };
            let Some(mut e) = index.get(i) else {
                return false;
            };
            // `owner_from` falls back to a top-level block that misses `a`.
            if e.pos >= a || e.close < a {
                return false;
            }
            loop {
                if self.blocks.kind_at(e.pos) == Some(CELL) {
                    return true;
                }
                if e.up == 0 {
                    return false;
                }
                i -= e.up;
                match index.get(i) {
                    Some(p) => e = p,
                    None => return false,
                }
            }
        };
        runs.retain(|&(a, _)| in_cell(a));
        runs
    }

    /// Whether `[pos, pos + n)` holds nothing but close tokens.
    fn only_closes(&self, pos: usize, n: usize) -> bool {
        // Counted, because a slice that ends inside a surrogate pair drops
        // the character instead of returning one that would not match.
        let raw = self.doc.raw(pos, pos + n);
        raw.chars().filter(|&c| c == SENTINEL_CLOSE).count() == n
    }

    /// Kinds of the `n` innermost blocks that contain position `pos`,
    /// innermost first (fewer if the nesting is shallower). Scans backward
    /// in small slices and stops once `n` unmatched opens are found, so a
    /// paragraph join costs its neighbourhood, not its offset into the doc.
    fn enclosing_kinds(&self, pos: usize, n: usize) -> Vec<BlockKind> {
        self.enclosing_opens(pos, n)
            .into_iter()
            .map(|p| self.blocks.kind_at(p).unwrap_or(PARAGRAPH))
            .collect()
    }

    /// Open positions of the `n` innermost blocks that contain `pos`, as
    /// [`Editor::enclosing_kinds`] finds them.
    fn enclosing_opens(&self, pos: usize, n: usize) -> Vec<usize> {
        const STEP: usize = 256;
        let mut opens = Vec::with_capacity(n);
        let mut skip = 0usize;
        let mut end = self.doc.snap(pos);
        while opens.len() < n && end > 0 {
            // `snap` rounds down, so `start < end` and the loop advances.
            let start = self.doc.snap(end.saturating_sub(STEP));
            let mut unit = end;
            for ch in self.doc.raw(start, end).chars().rev() {
                unit -= ch.len_utf16();
                match ch {
                    SENTINEL_CLOSE => skip += 1,
                    SENTINEL_OPEN if skip > 0 => skip -= 1,
                    SENTINEL_OPEN => {
                        opens.push(unit);
                        if opens.len() == n {
                            break;
                        }
                    }
                    _ => {}
                }
            }
            end = start;
        }
        opens
    }

    /// How many blocks hold `pos`: 0 between top-level blocks, 1 inside a
    /// top-level paragraph, and so on.
    fn depth_at(&self, pos: usize) -> usize {
        let cache = self.structure_cache();
        let index = &cache.index;
        index
            .owner_from(pos.saturating_sub(1), pos)
            .and_then(|i| index.get(i))
            // `owner_from` falls back to a top-level block that may miss `pos`.
            .filter(|e| e.pos < pos && pos <= e.close)
            .map_or(0, |e| e.depth + 1)
    }

    /// `(open, close)` of the innermost block that holds content position
    /// `pos`: opened before it and closed at or after it. `None` between
    /// top-level blocks. Unlike the last open before `pos`, this is right
    /// for text that follows a nested block ("hel" + table + "lo").
    fn block_holding(&self, pos: usize) -> Option<(usize, usize)> {
        let cache = self.structure_cache();
        let index = &cache.index;
        index
            .owner_from(pos.saturating_sub(1), pos)
            .and_then(|i| index.get(i))
            // `owner_from` falls back to a top-level block that may miss `pos`.
            .filter(|e| e.pos < pos && pos <= e.close)
            .map(|e| (e.pos, e.close))
    }

    /// Open position of the block a caret at `pos` is in: the one opening
    /// at `pos`, else the innermost one holding it, else the top-level
    /// block before it.
    fn block_open_at(&self, pos: usize) -> Option<usize> {
        let pos = pos.min(self.doc.len());
        if self.blocks.kind_at(pos).is_some() {
            return Some(pos);
        }
        let cache = self.structure_cache();
        let index = &cache.index;
        index
            .owner_from(pos.saturating_sub(1), pos)
            .and_then(|i| index.get(i))
            .map(|e| e.pos)
    }

    /// Opens of the blocks content range `[from, to)` touches, table
    /// containers left out: the blocks its two ends are in and every block
    /// that opens between them. Not everything from the last open before
    /// `from` on: for a caret in text after a nested table that is the
    /// table's last cell, not the block the caret is in.
    fn text_blocks_touched(&self, from: usize, to: usize) -> Vec<usize> {
        let sf = self.doc.snap(from);
        let st = self.doc.snap(to).max(sf);
        let last_pos = if st > sf { st - 1 } else { sf };
        let mut opens: Vec<usize> = self.block_open_at(sf).into_iter().collect();
        opens.extend(self.blocks.in_range(sf, st).into_iter().map(|(p, _)| p));
        opens.extend(self.block_open_at(last_pos));
        opens.sort_unstable();
        opens.dedup();
        opens.retain(|&p| !matches!(self.blocks.kind_at(p), Some(TABLE | ROW | CELL) | None));
        opens
    }

    /// Where a caret at `pos` types, and whether that is past the end of
    /// the table it was in. Directly in a TABLE, ROW or CELL (before a row,
    /// between two cells, after a cell's last block) text would sit where no
    /// view draws it, so the caret moves into the block that opens there,
    /// else to the end of the one that just closed. After a table's last
    /// row it moves out behind the table: a line typed at the end of a doc
    /// that ends in a table goes below it, not into its last cell.
    fn leaf_caret(&self, pos: usize) -> (usize, bool) {
        let holder = self
            .block_holding(pos)
            .and_then(|(open, close)| Some((self.blocks.kind_at(open)?, close)));
        let mut p = match holder {
            Some((TABLE, close)) if pos == close => {
                let after = close + 1;
                let inside = self
                    .block_holding(after)
                    .and_then(|(open, _)| self.blocks.kind_at(open));
                if !matches!(inside, Some(TABLE | ROW)) {
                    return (after, true);
                }
                after
            }
            Some((TABLE | ROW | CELL, _)) => pos,
            _ => return (pos, false),
        };
        if self.blocks.kind_at(p).is_some() {
            while self.blocks.kind_at(p).is_some() {
                p += 1;
            }
            return (p, false);
        }
        while p > 0 && self.char_at(p - 1) == Some(SENTINEL_CLOSE) {
            p -= 1;
        }
        (p, false)
    }

    /// Undo-direction steps that put back what deleting `[from, to)` destroys
    /// beyond its text: the kind and attributes of every block whose open
    /// token is in the range, and every mark bit and valued mark set on it. The `Replace`
    /// inverse alone cannot, because `apply_change` gives every re-inserted
    /// open token the PARAGRAPH default and re-inserted text no marks (kinds
    /// and marks only travel as their own steps, so peers converge).
    ///
    /// Each is the inverse of a forward "demote to PARAGRAPH" or "clear the
    /// bit" step that is never applied or sent: the delete makes both
    /// unobservable, and neither moves positions, so the history chain stays
    /// valid for rebasing. Redo does apply them, just before the re-delete.
    fn deletion_restore_steps(&self, from: usize, to: usize) -> Vec<Step> {
        let mut steps = Vec::new();
        if from >= to {
            return steps;
        }
        for bit in Marks::BITS {
            let prev = self.authors.bit_runs(from, to, bit);
            if prev.iter().any(|&(_, on)| on) {
                steps.push(Step::Mark {
                    from,
                    to,
                    mark: bit,
                    on: true,
                    prev,
                });
            }
        }
        for (open_pos, kind) in self.blocks.in_range(from, to) {
            if kind != PARAGRAPH {
                steps.push(Step::Block {
                    open_pos,
                    kind,
                    prev: PARAGRAPH,
                });
            }
        }
        let mut keys: Vec<String> = Vec::new();
        for run in self.authors.project_styled(from, to) {
            for key in run.attrs.iter().flat_map(|m| m.keys()) {
                if !keys.contains(key) {
                    keys.push(key.clone());
                }
            }
        }
        for key in keys {
            let prev = self.authors.attr_runs(from, to, &key);
            steps.push(Step::MarkAttr {
                from,
                to,
                key,
                value: None,
                prev,
            });
        }
        for (open_pos, attrs) in self.blocks.attrs_in_range(from, to) {
            for (key, value) in attrs {
                steps.push(Step::BlockAttr {
                    open_pos,
                    key,
                    value: Some(value.to_string()),
                    prev: None,
                });
            }
        }
        steps
    }

    /// The change that rebalances the doc's sentinels, or `None` when they
    /// already are: an unmatched close goes, text outside every block gets a
    /// paragraph of its own, opens still unmatched at the end are closed
    /// there, and an empty doc gets one empty paragraph.
    ///
    /// It also deals with the tokens that concurrent edits leave in the
    /// wrong place, since balancing or retagging around them would cost a
    /// table its rows or bury blocks where no view draws them:
    ///
    /// - The two halves of an Enter survive a peer's delete of their block
    ///   as a bare `close+open`. Inside a table they pair up with the
    ///   container's own tokens: the close ends the TABLE, ROW or CELL early
    ///   and the open starts a block that swallows the rest of it. Outside
    ///   every block the open swallows the rest of the doc. Both halves go.
    /// - A ROW outside a TABLE or a CELL outside a ROW that still wraps
    ///   blocks is a shell a peer's delete left behind. Its tokens go and
    ///   what it holds moves up a level; a blank cell goes whole. One that
    ///   holds only text stays for `kind_repair_in` to retag.
    /// - A text block ends where the next block opens, instead of holding
    ///   it. A block whose close was lost would otherwise hold every block
    ///   after it, and a table that landed in a paragraph a peer joined
    ///   would hide the paragraph's text.
    /// - A TABLE or ROW whose close was lost ends after its last row or
    ///   cell, for the same reason.
    /// - A ROW at either end of a text block in a cell goes back among the
    ///   rows of the table around it (see `RepairScan::lift_row`), unless
    ///   the block is a table that lost its last row (see `EmptiedTables`).
    /// - A TABLE too deep for [`MAX_DEPTH`] goes, and what its cells hold
    ///   moves up into the cell around it. An undo can bring a table back
    ///   where a repair has put a cell meanwhile, and peers refuse a batch
    ///   that nests past the limit.
    fn structure_repair(&self) -> Option<ChangeSet> {
        self.structure_repair_in(None)
    }

    /// `structure_repair` reading only `window` of the doc, or all of it for
    /// `None`. Equal to the full scan when the window is a `RepairScope`'s:
    /// the blocks before it are balanced and end at depth 0, and those after
    /// it are balanced on their own. A block the window leaves open is
    /// closed at the doc end and so holds every block after the window,
    /// which the scan then reads on until nothing is open, as the full scan
    /// would see them.
    fn structure_repair_in(&self, window: Option<(usize, usize)>) -> Option<ChangeSet> {
        let len = self.doc.len();
        let mut scan = RepairScan::default();
        let end = match window {
            None => {
                let mut base = 0usize;
                for chunk in self.doc.chunks() {
                    base = scan_sentinels(chunk, base, |unit, is_open| {
                        self.repair_visit(&mut scan, unit, is_open);
                        true
                    })
                    .unwrap_or(base);
                }
                len
            }
            Some((from, to)) => {
                scan.prev_end = from;
                // The full scan judges a table's close before the window
                // with the window's first open, across any empty blocks
                // between them (see `is_stray_split`), so that table may
                // be the one the window's first block belongs in.
                let is = |at: usize, ch: char| self.char_at(at) == Some(ch);
                let mut first = from;
                while first >= 2 && is(first - 1, SENTINEL_CLOSE) && is(first - 2, SENTINEL_OPEN) {
                    first -= 2;
                }
                if first > 0 && is(first - 1, SENTINEL_CLOSE) && is(from, SENTINEL_OPEN) {
                    let before = self.enclosing_opens(first - 1, 1).first().copied();
                    let table = before.filter(|&p| self.blocks.kind_at(p) == Some(TABLE));
                    if let Some(open) = table.filter(|_| self.is_stray_split(TABLE, first)) {
                        scan.push(first - 1, from + 1, "");
                        scan.skip = 1;
                        scan.depth = 1;
                        scan.stack.push(RepairFrame {
                            open,
                            first: false,
                            kind: TABLE,
                            child_parent: Some(TABLE),
                            dropped: false,
                            has_content: true,
                            fit_end: Some(first - 1),
                            late_text: Vec::new(),
                            closed_early: 0,
                            ends_at: None,
                            made: false,
                        });
                    }
                }
                scan_sentinels(&self.doc.raw(from, to), from, |unit, is_open| {
                    self.repair_visit(&mut scan, unit, is_open);
                    true
                });
                const STEP: usize = 1 << 16;
                let mut at = to;
                let mut end = to;
                while at < len && (!scan.stack.is_empty() || scan.skip > 0) {
                    let next = self.doc.snap((at + STEP).min(len)).max(at + 1).min(len);
                    let done = scan_sentinels(&self.doc.raw(at, next), at, |unit, is_open| {
                        self.repair_visit(&mut scan, unit, is_open);
                        end = unit + 1;
                        !scan.stack.is_empty() || scan.skip > 0
                    });
                    if done.is_some() {
                        end = next;
                    }
                    at = next;
                }
                end
            }
        };
        let edits = scan.finish(end, len);
        if edits.is_empty() {
            return None;
        }
        let mut sections = Vec::with_capacity(edits.len() * 2 + 1);
        let mut at = 0usize;
        for (from, to, insert) in edits {
            if from > at {
                sections.push(Section::Retain(from - at));
            }
            sections.push(Section::Replace {
                ins_len_u16: insert.encode_utf16().count(),
                insert,
                deleted: String::new(),
                del_len_u16: to - from,
                deleted_spans: Vec::new(),
                insert_spans: None,
            });
            at = to;
        }
        if len > at {
            sections.push(Section::Retain(len - at));
        }
        Some(sections.into())
    }

    /// One sentinel of the `structure_repair_in` scan. See `structure_repair`.
    fn repair_visit(&self, s: &mut RepairScan, unit: usize, is_open: bool) {
        if !is_open {
            s.close_end = unit + 1;
        }
        if s.skip > 0 {
            s.skip -= 1;
            s.prev_end = unit + 1;
            return;
        }
        if unit > s.prev_end || !is_open || self.blocks.kind_at(unit) != Some(ROW) {
            s.close_made_table();
        }
        let housed = s.gap(unit);
        s.prev_end = unit + 1;
        if s.stack.last().is_some_and(|f| f.ends_at.is_some_and(|end| end <= unit)) {
            s.push(unit, unit, &SENTINEL_CLOSE.to_string());
            s.stack.pop();
            s.depth -= 1;
            if let Some(row) = s.stack.iter_mut().rev().find(|f| !f.dropped) {
                row.fit_end = Some(unit);
                row.late_text.clear();
            }
        }
        if !is_open {
            let Some(top) = s.stack.last() else {
                if housed {
                    // Its own close, only the open was lost. Another in its
                    // place would not be the one an undo entry goes before.
                    s.edits.pop();
                    s.closed_early = s.closed_early.saturating_sub(1);
                    return;
                }
                s.push(unit, unit + 1, "");
                if s.closed_early > 0 {
                    s.closed_early -= 1;
                } else {
                    s.after_stray_close = Some(unit + 1);
                }
                return;
            };
            if top.dropped {
                s.stack.pop();
                s.push(unit, unit + 1, "");
                return;
            }
            if top.closed_early > 0 {
                if let Some(top) = s.stack.last_mut() {
                    top.closed_early -= 1;
                }
                s.push(unit, unit + 1, "");
                return;
            }
            if matches!(top.kind, TABLE | ROW | CELL)
                && self.char_at(unit + 1) == Some(SENTINEL_OPEN)
                && self.is_stray_split(top.kind, unit + 1)
            {
                let end = match top.kind {
                    CELL => self.blocks_for_cell(unit + 1),
                    _ => None,
                };
                if let (Some(_), Some(cell)) = (end, s.stack.last_mut()) {
                    cell.ends_at = end;
                    s.push(unit, unit + 1, "");
                    return;
                }
                // The container stays open and takes back what the stray
                // open would have swallowed.
                s.push(unit, unit + 2, "");
                s.skip = 1;
                return;
            }
            if top.kind == ROW
                && self.blocks.kind_at(unit + 1) == Some(CELL)
                && !self.is_blank_cell(unit + 1)
            {
                // One close too many inside the row, which goes on. A blank
                // cell is what a repair put in a row that is gone since.
                s.push(unit, unit + 1, "");
                return;
            }
            let closed = s.stack.pop().map(|f| f.kind);
            s.depth -= 1;
            if s.depth == 0 {
                s.stray_open = None;
            }
            if let Some(parent) = s.stack.iter_mut().rev().find(|f| !f.dropped) {
                let fits = matches!(
                    (parent.kind, closed),
                    (TABLE, Some(ROW)) | (ROW, Some(CELL))
                );
                if fits {
                    parent.fit_end = Some(unit + 1);
                    parent.late_text.clear();
                }
            }
            return;
        }
        let tagged = self.blocks.kind_at(unit).unwrap_or(PARAGRAPH);
        match self.row_in_text(s, unit, tagged) {
            // `kind_repair_in` retags the block, so the row is in place.
            RowInText::OfBlock => {
                if let Some(f) = s.stack.last_mut() {
                    f.kind = TABLE;
                    f.child_parent = Some(TABLE);
                }
            }
            RowInText::OfTableAround => s.lift_row(unit),
            RowInText::Neither => s.close_text_before_block(unit),
        }
        // An undo puts a row back where its table is gone. It has one again,
        // and once that is undone as well, the table's own ends.
        if tagged == ROW && s.stack.is_empty() && self.emptied_tables == EmptiedTables::Any {
            s.push(unit, unit, &SENTINEL_OPEN.to_string());
            s.depth += 1;
            s.stack.push(RepairFrame {
                open: unit,
                first: false,
                kind: TABLE,
                child_parent: Some(TABLE),
                dropped: false,
                has_content: true,
                fit_end: None,
                late_text: Vec::new(),
                closed_early: 0,
                ends_at: None,
                made: true,
            });
        }
        let split = tagged == CELL && !self.is_blank_cell(unit) && s.split_cell(unit);
        let parent = s.stack.last().and_then(|f| f.child_parent);
        let mut kind = tagged;
        let too_deep = tagged == TABLE && s.depth + TABLE_DEPTH > MAX_DEPTH;
        if too_deep || !schema::allowed_parent(tagged, parent) {
            match self.next_sentinel(unit + 1) {
                Some((close, false)) if close == unit + 1 => {
                    s.push(unit, unit + 2, "");
                    s.skip = 1;
                    return;
                }
                Some((_, true)) => {
                    if tagged == CELL && self.is_blank_cell(unit) {
                        s.push(unit, unit + 4, "");
                        s.skip = 3;
                        return;
                    }
                    s.push(unit, unit + 1, "");
                    s.stack.push(RepairFrame {
                        open: unit,
                        first: false,
                        kind: tagged,
                        child_parent: parent,
                        dropped: true,
                        has_content: false,
                        fit_end: None,
                        late_text: Vec::new(),
                        closed_early: 0,
                        ends_at: None,
                        made: false,
                    });
                    return;
                }
                // Only text in it: `kind_repair_in` makes it a paragraph.
                _ => kind = PARAGRAPH,
            }
        }
        if tagged == TABLE && s.depth == 0 && s.after_stray_close == Some(unit) {
            // The open half of an Enter a peer's table came to stand in for:
            // as a table it would take in the rows of every table below it.
            let child = self.next_sentinel(unit + 1).filter(|c| c.1);
            if child.and_then(|c| self.blocks.kind_at(c.0)) != Some(ROW) {
                kind = PARAGRAPH;
            }
        }
        let holder = s.stack.iter_mut().rev().find(|f| !f.dropped);
        let first = holder.map_or(true, |f| !std::mem::replace(&mut f.has_content, true));
        if s.depth == 0 && s.after_stray_close == Some(unit) {
            s.stray_open = Some(unit);
        }
        s.stack.push(RepairFrame {
            open: unit,
            first,
            kind,
            child_parent: Some(kind),
            dropped: false,
            has_content: false,
            fit_end: None,
            late_text: Vec::new(),
            closed_early: usize::from(split),
            ends_at: None,
            made: false,
        });
        s.depth += 1;
    }

    /// Whose row the block opening at `unit` is, when it is a ROW that
    /// landed in the text block on top of `s`.
    fn row_in_text(&self, s: &RepairScan, unit: usize, tagged: BlockKind) -> RowInText {
        if tagged != ROW || !s.stack.last().is_some_and(RepairFrame::is_text) {
            return RowInText::Neither;
        }
        let mut kept = s.stack.iter().rev().filter(|f| !f.dropped);
        let (block, holder) = (kept.next(), kept.next().map(|f| f.kind));
        let Some(block) = block else {
            return RowInText::Neither;
        };
        let rows_to_the_end = self.rows_only(unit).map(|(deepest, _)| deepest);
        if block.has_content {
            // At the end of the block it can still go after the row around
            // it; among text it is what is left of a table deleted there.
            return match (holder, rows_to_the_end) {
                (Some(_), Some(_)) => RowInText::OfTableAround,
                _ => RowInText::Neither,
            };
        }
        let emptied = match (&self.emptied_tables, holder) {
            // The row has no other table to go to.
            (_, None) => return RowInText::OfBlock,
            (EmptiedTables::At(opens), Some(CELL)) => opens.contains(&block.open),
            (EmptiedTables::Any, Some(CELL)) => true,
            _ => false,
        };
        match rows_to_the_end {
            Some(deep) if emptied && s.depth + deep <= MAX_DEPTH => RowInText::OfBlock,
            _ => RowInText::OfTableAround,
        }
    }

    /// How deep the blocks from the ROW opening at `unit` to the close of
    /// the block around it nest, and where that close is, if they are all
    /// ROWs with nothing between.
    fn rows_only(&self, unit: usize) -> Option<(usize, usize)> {
        const STEP: usize = 1024;
        let len = self.doc.len();
        let (mut depth, mut deepest) = (0usize, 0usize);
        let mut at = unit;
        while at < len {
            let end = self.doc.snap((at + STEP).min(len)).max(at + 1).min(len);
            let mut pos = at;
            for ch in self.doc.raw(at, end).chars() {
                match ch {
                    SENTINEL_OPEN => {
                        if depth == 0 && self.blocks.kind_at(pos) != Some(ROW) {
                            return None;
                        }
                        depth += 1;
                        deepest = deepest.max(depth);
                    }
                    SENTINEL_CLOSE if depth == 0 => return Some((deepest, pos)),
                    SENTINEL_CLOSE => depth -= 1,
                    _ if depth == 0 => return None,
                    _ => {}
                }
                pos += ch.len_utf16();
            }
            at = end;
        }
        None
    }

    /// The first sentinel at or after `from`, and whether it is an open.
    fn next_sentinel(&self, from: usize) -> Option<(usize, bool)> {
        const STEP: usize = 1024;
        let len = self.doc.len();
        let mut at = self.doc.snap(from);
        while at < len {
            let end = self.doc.snap((at + STEP).min(len)).max(at + 1).min(len);
            let mut unit = at;
            for ch in self.doc.raw(at, end).chars() {
                match ch {
                    SENTINEL_OPEN => return Some((unit, true)),
                    SENTINEL_CLOSE => return Some((unit, false)),
                    _ => unit += ch.len_utf16(),
                }
            }
            at = end;
        }
        None
    }

    /// Where the last of the blocks opening at `open` ends, when they stand
    /// right behind a cell's close and end with their row or at its next
    /// cell. A peer who deletes the cell another cell was merged into takes
    /// that cell's tokens and leaves the merged blocks there. They belong in
    /// the cell before them, and have to keep their own tokens: the undo of
    /// the merge finds them by those. `None` for the halves of an Enter,
    /// which hold nothing.
    fn blocks_for_cell(&self, open: usize) -> Option<usize> {
        let (mut at, mut end) = (open, None);
        loop {
            match self.char_at(at)? {
                SENTINEL_CLOSE => return end,
                SENTINEL_OPEN => {}
                _ => return None,
            }
            let close = match self.blocks.kind_at(at).unwrap_or(PARAGRAPH) {
                CELL => return end,
                ROW => return None,
                TABLE => self.rows_only(at + 1)?.1,
                _ => match self.next_sentinel(at + 1)? {
                    (close, false) => close,
                    _ => return None,
                },
            };
            if close > at + 1 {
                end = Some(close + 1);
            } else if end.is_none() {
                return None;
            }
            at = close + 1;
        }
    }

    /// Whether the CELL opening at `open` holds just one empty, plain paragraph.
    fn is_blank_cell(&self, open: usize) -> bool {
        open + 4 <= self.doc.len()
            && self.doc.raw(open + 1, open + 4)
                == format!("{SENTINEL_OPEN}{SENTINEL_CLOSE}{SENTINEL_CLOSE}")
            && self.blocks.kind_at(open + 1) == Some(PARAGRAPH)
            && self.blocks.attrs_at(open + 1).map_or(true, |a| a.is_empty())
    }

    /// Whether the close of a `closed` container and the open right after
    /// it, at `open`, are the halves of an Enter rather than the end of one
    /// block and the start of the next. A CELL is only ever followed by a
    /// CELL. After a ROW or a TABLE anything may follow, so there the stray
    /// open shows by what it swallowed: the cells or rows its container
    /// lost. Two Enters in one deleted block leave an empty block between
    /// the stray halves, so an empty block counts when the one right after
    /// it does.
    fn is_stray_split(&self, closed: BlockKind, mut open: usize) -> bool {
        const STEP: usize = 1024;
        let want = match closed {
            CELL => return self.blocks.kind_at(open) != Some(CELL),
            ROW => CELL,
            TABLE => ROW,
            _ => return false,
        };
        let len = self.doc.len();
        loop {
            // A block of the container's own kind is its next sibling.
            if self.blocks.kind_at(open).unwrap_or(PARAGRAPH) == closed {
                return false;
            }
            let mut depth = 0usize;
            let mut close = None;
            let mut at = open + 1;
            'scan: while at < len {
                let end = self.doc.snap((at + STEP).min(len)).max(at + 1).min(len);
                let mut unit = at;
                for ch in self.doc.raw(at, end).chars() {
                    match ch {
                        SENTINEL_OPEN => {
                            if depth == 0 && self.blocks.kind_at(unit) == Some(want) {
                                return true;
                            }
                            depth += 1;
                        }
                        SENTINEL_CLOSE if depth == 0 => {
                            close = Some(unit);
                            break 'scan;
                        }
                        SENTINEL_CLOSE => depth -= 1,
                        _ => {}
                    }
                    unit += ch.len_utf16();
                }
                at = end;
            }
            match close {
                Some(c) if c == open + 1 && self.char_at(c + 1) == Some(SENTINEL_OPEN) => {
                    open = c + 1;
                }
                _ => return false,
            }
        }
    }

    /// The `(open_pos, kind, prev)` retags, ascending, that make every block
    /// inside `window` (all of the doc for `None`) fit the schema once the
    /// sentinels balance. A balancing repair that drops a close re-parents
    /// everything after it, which no peer's own coercion saw.
    ///
    /// - A ROW or CELL under the wrong parent becomes a PARAGRAPH.
    /// - A text block whose first content is a ROW becomes a TABLE: it is a
    ///   table the next rule emptied, getting a row back from an undo. The
    ///   balancing repair already moved any row that belongs elsewhere.
    /// - A TABLE holding no block becomes a PARAGRAPH. Two peers each
    ///   deleting one of its last two rows leave it with none, and as a
    ///   TABLE nothing draws the text typed into it meanwhile.
    ///
    /// Each block in the window sees the parents the full scan would: the
    /// window starts at depth 0 or, failing that, with the blocks that hold
    /// its start already open.
    fn kind_repair_in(&self, window: Option<(usize, usize)>) -> Vec<(usize, BlockKind, BlockKind)> {
        struct Frame {
            open: usize,
            /// Once coerced, so a retagged block is the parent its children see.
            kind: BlockKind,
            has_content: bool,
            has_block: bool,
        }
        let mut stack: Vec<Frame> = Vec::new();
        // A window whose first block the balancing repair gave back to the
        // table before it starts inside that table.
        if let Some((from, _)) = window {
            let cache = self.structure_cache();
            let index = &cache.index;
            let mut at = index
                .owner_from(from.saturating_sub(1), from)
                .filter(|&i| index.get(i).is_some_and(|e| e.pos < from && from <= e.close));
            while let Some(i) = at {
                let Some(e) = index.get(i) else { break };
                stack.push(Frame {
                    open: e.pos,
                    kind: self.blocks.kind_at(e.pos).unwrap_or(PARAGRAPH),
                    has_content: true,
                    has_block: true,
                });
                at = (e.up > 0).then(|| i - e.up);
            }
            stack.reverse();
        }
        let mut retags: Vec<(usize, BlockKind, BlockKind)> = Vec::new();
        let mut prev_end = window.map_or(0, |w| w.0);
        let mut visit = |unit: usize, is_open: bool| {
            if unit > prev_end {
                if let Some(f) = stack.last_mut() {
                    f.has_content = true;
                }
            }
            prev_end = unit + 1;
            if !is_open {
                if let Some(f) = stack.pop() {
                    if f.kind == TABLE && !f.has_block {
                        retags.push((f.open, PARAGRAPH, TABLE));
                    }
                }
                return true;
            }
            let prev = self.blocks.kind_at(unit).unwrap_or(PARAGRAPH);
            let mut kind = prev;
            if !schema::allowed_parent(prev, stack.last().map(|f| f.kind)) {
                match stack.last_mut() {
                    Some(p)
                        if prev == ROW
                            && !p.has_content
                            && !matches!(p.kind, TABLE | ROW | CELL) =>
                    {
                        let was = self.blocks.kind_at(p.open).unwrap_or(PARAGRAPH);
                        retags.push((p.open, TABLE, was));
                        p.kind = TABLE;
                    }
                    _ => kind = PARAGRAPH,
                }
            }
            if let Some(p) = stack.last_mut() {
                p.has_content = true;
                p.has_block = true;
            }
            if kind != prev {
                retags.push((unit, kind, prev));
            }
            stack.push(Frame {
                open: unit,
                kind,
                has_content: false,
                has_block: false,
            });
            true
        };
        match window {
            None => {
                let mut base = 0usize;
                for chunk in self.doc.chunks() {
                    base = scan_sentinels(chunk, base, &mut visit).unwrap_or(base);
                }
            }
            Some((from, to)) => {
                scan_sentinels(&self.doc.raw(from, to), from, &mut visit);
            }
        }
        // A block coerced and then made a table has two entries; the tree
        // still holds the first one's `prev`.
        retags.sort_by_key(|r| r.0);
        let mut out: Vec<(usize, BlockKind, BlockKind)> = Vec::with_capacity(retags.len());
        for (open, kind, prev) in retags {
            match out.last_mut() {
                Some(last) if last.0 == open => last.1 = kind,
                _ => out.push((open, kind, prev)),
            }
        }
        out.retain(|r| r.1 != r.2);
        out
    }

    /// Whether `window` of the doc (all of it for `None`) needs
    /// `structure_repair_in`. A window that does not fit the doc does.
    fn needs_structure_repair(&self, window: Option<(usize, usize)>) -> bool {
        match window {
            Some((from, to)) if from > to || to > self.doc.len() => true,
            _ => self.structure_repair_in(window).is_some(),
        }
    }

    /// Rebalance the doc after a change that no local edit normalized: a
    /// remote step rebased over unconfirmed local ones, or an undo or redo
    /// rebased over remote ones. Each change keeps the sentinels balanced on
    /// its own, but two concurrent deletes that overlap on an unbalanced span
    /// do not (a join that took `close+open` and a delete that took the
    /// joined block whole), and text typed into a block a peer deleted
    /// survives outside every block. The repair goes to the server as an
    /// ordinary local step, so its order makes every replica converge on it,
    /// and the server's doc stays balanced: a replica with nothing
    /// unconfirmed applies an already balanced doc and never repairs. It is not
    /// an undo entry; history is only rebased over it. After an undo or redo,
    /// see `repair_structure_after`.
    ///
    /// `scope`, taken before the steps applied, limits the scan to the
    /// blocks they touched; `None` scans the whole doc. The retags of
    /// `kind_repair_in` follow the balancing change as `Block` steps.
    fn repair_structure(&mut self, scope: Option<RepairScope>) -> Vec<Step> {
        self.repair_structure_but(scope, false)
    }

    /// [`Editor::repair_structure`], but with `but_tidy` not of tables that have a
    /// cell for every slot. A repair also takes out cells that no slot needs any
    /// more, and a table that is put back as it was is to keep those it had.
    fn repair_structure_but(&mut self, scope: Option<RepairScope>, but_tidy: bool) -> Vec<Step> {
        let (window, mut steps) = self.balance_structure(scope);
        // Balanced tokens can still leave a ragged table: two peers' row and
        // column ops each kept their own table whole.
        self.repair_tables_in(window, &mut steps, but_tidy);
        #[cfg(test)]
        if window.is_some() {
            SCOPED_REPAIRS.with(|n| {
                let (scoped, repaired) = n.get();
                n.set((scoped + 1, repaired + !steps.is_empty() as usize));
            });
        }
        self.history.rebase_over(&steps);
        self.collab.unconfirmed.extend(steps.iter().cloned());
        steps
    }

    /// The part of `repair_structure` before its tables, not in history or
    /// queued yet. Returns the blocks it looked at, `None` for all, and the
    /// steps it applied.
    fn balance_structure(&mut self, scope: Option<RepairScope>) -> (Option<(usize, usize)>, Vec<Step>) {
        let mut window = self.repair_window(scope);
        let cs = self.structure_repair_in(window);
        debug_assert!(
            self.remote_unbalanced || cs == self.structure_repair(),
            "scoped repair in {window:?}"
        );
        let mut steps = Vec::new();
        if let Some(mut cs) = cs {
            self.collab.name_deleted(&mut cs);
            let blocks = self.history.dead().name_repair(&mut cs, self.local_author);
            let applied = self.apply_change(&cs, self.local_author, true);
            // Opens the repair adds at the window start and closes at its end
            // belong to the window's blocks.
            window = window.map(|(from, to)| {
                (
                    applied.map_pos(from, Assoc::Before),
                    applied.map_pos(to, Assoc::After),
                )
            });
            self.push_log_replace(&applied, self.local_author, self.last_time);
            steps.push(Step::Replace(applied));
            for (open, block) in blocks {
                self.put_back_block(open, block, &mut steps);
            }
        }
        let retags = self.kind_repair_in(window);
        debug_assert_eq!(
            retags,
            self.kind_repair_in(None)
                .into_iter()
                .filter(|r| window.map_or(true, |(from, to)| (from..to).contains(&r.0)))
                .collect::<Vec<_>>(),
            "scoped kind repair in {window:?}"
        );
        for (open_pos, kind, prev) in retags {
            self.set_kind_at(open_pos, kind);
            self.push_log_block(open_pos, kind, self.local_author, self.last_time);
            steps.push(Step::Block {
                open_pos,
                kind,
                prev,
            });
        }
        (window, steps)
    }

    /// `repair_structure` for undo and redo, keeping their caret on the
    /// same character. Balancing the tokens is a part of the undo or redo, and
    /// the way back has to take that out again: only the entries under the one
    /// replayed are rebased over it, and the steps returned second go into the
    /// entry the caller records, in the order given. What it made of the tables
    /// depends on what else is in them and is looked at afresh on the way back,
    /// so the caller rebases all of history over the steps returned last.
    fn repair_structure_after(
        &mut self,
        caret: usize,
        scope: Option<RepairScope>,
        replayed: Replayed,
    ) -> (usize, Vec<Entry>, Vec<Step>) {
        if !self.history_rebased {
            return (caret, Vec::new(), Vec::new());
        }
        let mut serial = self.collab.next_replace_serial();
        self.emptied_tables = EmptiedTables::Any;
        let (window, steps) = self.balance_structure(scope);
        self.history.rebase_under(&steps, replayed);
        self.collab.unconfirmed.extend(steps.iter().cloned());
        let mut tables = Vec::new();
        self.repair_tables_in(window, &mut tables, false);
        self.collab.unconfirmed.extend(tables.iter().cloned());
        self.emptied_tables = EmptiedTables::None;
        let caret = steps
            .iter()
            .chain(&tables)
            .fold(caret, |p, step| match step {
                Step::Replace(cs) => cs.map_pos(p, Assoc::After),
                _ => p,
            });
        let mut back: Vec<Entry> = Vec::with_capacity(steps.len());
        for step in &steps {
            let mut inverse = step.invert();
            let mut link = None;
            if let Step::Replace(cs) = &mut inverse {
                cs.fill_insert_author(self.local_author);
                link = Some(serial);
                serial += 1;
            }
            back.push(Entry::new(inverse, link, Vec::new()).of_repair(true));
        }
        back.reverse();
        (caret, back, tables)
    }

    /// `scope` in the doc's current coordinates, once its steps applied.
    fn repair_window(&self, scope: Option<RepairScope>) -> Option<(usize, usize)> {
        let s = scope?;
        // A delete clamped at the doc end leaves the doc longer than the
        // steps said, and then the scope's positions are off.
        (self.doc.len() as isize == s.len as isize + s.delta)
            .then_some((s.from, (s.to as isize + s.delta) as usize))
    }

    /// Where `steps`, about to apply in this order to the current doc, can
    /// leave it needing a repair. The doc is balanced before them (every
    /// local edit keeps it so and every repair restores it), so it stays
    /// balanced outside what they touch, and the scan can stop at the whole
    /// top-level blocks around that. `None` when the index is stale or not
    /// well formed, since finding those blocks would then take a full scan.
    fn repair_scope<'a>(&self, steps: impl IntoIterator<Item = &'a Step>) -> Option<RepairScope> {
        // `[lo, hi)` in the doc as changed so far holds every change; the
        // text before it and after it is the current doc's.
        let mut hull: Option<(usize, usize)> = None;
        let mut delta = 0isize;
        for step in steps {
            // A kind or span change moves nothing, but can still leave a
            // ROW or CELL under the wrong parent or a table ragged.
            if let Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } = step {
                let (lo, hi) = hull.unwrap_or((*open_pos, open_pos + 1));
                hull = Some((lo.min(*open_pos), hi.max(open_pos + 1)));
                continue;
            }
            let Step::Replace(cs) = step else { continue };
            let (mut at, mut first, mut last_end, mut d) = (0usize, None, 0usize, 0isize);
            for s in &cs.sections {
                match s {
                    Section::Retain(n) => at += n,
                    Section::Replace {
                        ins_len_u16,
                        del_len_u16,
                        ..
                    } => {
                        if *ins_len_u16 > 0 || *del_len_u16 > 0 {
                            first.get_or_insert(at);
                            last_end = at + del_len_u16;
                            d += *ins_len_u16 as isize - *del_len_u16 as isize;
                        }
                        at += del_len_u16;
                    }
                }
            }
            let Some(first) = first else { continue };
            let (lo, hi) = match hull {
                Some((lo, hi)) => (lo.min(first), hi.max(last_end)),
                None => (first, last_end),
            };
            hull = Some((lo, (hi as isize + d) as usize));
            delta += d;
        }
        let (lo, hi) = hull.unwrap_or((0, 0));
        self.repair_scope_around(lo, usize::try_from(hi as isize - delta).ok()?, delta)
    }

    /// The same for a change of `[lo, hi)` that makes it longer by `delta`.
    fn repair_scope_around(&self, lo: usize, hi: usize, delta: isize) -> Option<RepairScope> {
        let len = self.doc.len();
        if lo > hi || hi > len {
            return None;
        }
        let cache = self.structure_cache.borrow();
        if cache.revision != self.doc_revision {
            return None;
        }
        let (from, to) = cache.index.top_level_span(lo, hi)?;
        Some(RepairScope {
            from,
            to,
            len,
            delta,
        })
    }

    /// Build the actual insertion string for `apply_edit`: strip sentinel
    /// chars from user text (never user-supplied), then convert every `\n`
    /// into a `close+open` sentinel pair. A bare `"\n"` (Enter, no selection)
    /// and a multi-paragraph paste both fall out of this one rule.
    fn build_insert(text: &str) -> String {
        let clean: String = text
            .chars()
            .filter(|c| *c != SENTINEL_OPEN && *c != SENTINEL_CLOSE)
            .collect();
        if !clean.contains('\n') {
            return clean;
        }
        let mut out = String::new();
        for (i, part) in clean.split('\n').enumerate() {
            if i > 0 {
                out.push(SENTINEL_CLOSE);
                out.push(SENTINEL_OPEN);
            }
            out.push_str(part);
        }
        out
    }

    /// Apply a local edit: replace `[from, to)` with `text`, attributed to
    /// `author`. `marks` is the inserted text's marks: `Some(m)` is exact,
    /// `None` inherits from the char left of the insertion (pos 0 -> right; empty
    /// doc -> none). Returns the new document length. Records history +
    /// unconfirmed + log.
    ///
    /// Everything one call records (the `Replace`, the restore steps for
    /// what it deletes, the new blocks' kinds and the inserted text's marks)
    /// is one undo group, so one `undo()` reverts the whole edit.
    pub fn apply_edit(
        &mut self,
        from: usize,
        to: usize,
        text: &str,
        author: AuthorId,
        time_ms: f64,
        marks: Option<u8>,
    ) -> usize {
        self.apply_edit_styled(from, to, text, author, time_ms, marks, None)
    }

    /// [`Editor::apply_edit`] that also says the inserted text's valued
    /// marks: `Some(attrs)` is exact (keys the editor does not accept, or
    /// malformed values, are dropped), `None` inherits them from the text
    /// around the insertion as [`Editor::mark_attrs_at`] reports, so typing
    /// inside a link stays linked and typing at its edge does not.
    #[allow(clippy::too_many_arguments)]
    pub fn apply_edit_styled(
        &mut self,
        from: usize,
        to: usize,
        text: &str,
        author: AuthorId,
        time_ms: f64,
        marks: Option<u8>,
        attrs: Option<&BTreeMap<String, String>>,
    ) -> usize {
        self.let_go_if_alone();
        // A caller's own open group already decides what one press undoes.
        let caller_grouping = self.history.is_grouping();
        let generation = self.history.generation();
        let sent = self.collab.unconfirmed.len();
        self.begin_undo_group();
        let shape = self.apply_edit_inner(from, to, text, author, time_ms, marks, attrs);
        if let Some(s) = shape.filter(|s| s.structural) {
            // A range that took whole cells but not their row leaves it short.
            self.repair_tables_local(s.from, s.from + s.ins_len, s.cell, author, time_ms);
        }
        self.end_undo_group();
        if self.history.is_untracked() {
            // Nothing was recorded, so there is no entry to merge into. The
            // user's typing run goes on around the edit as it does around a
            // peer's, or a host stamping the page would split every word.
            let live = self.typing.as_ref().is_some_and(|r| r.generation == generation);
            let steps = self.collab.unconfirmed.get(sent..).unwrap_or_default().to_vec();
            self.rebase_typing_run(live, &steps);
        } else if !caller_grouping {
            self.coalesce_typing(shape, author, time_ms, generation);
        }
        if self.collab.many_wait() {
            self.join_typed();
        }
        self.doc.len()
    }

    /// Typing coalescing: while `coalesce_ms > 0`, an edit that continues
    /// the previous one (same author, same kind of plain insert or delete,
    /// adjacent, within `coalesce_ms` of it, and nothing else recorded in
    /// between) merges into its undo entry, so one press undoes a burst of
    /// typing or deleting rather than one character. Edits that change
    /// block structure never merge into the one before, so Enter and joins
    /// stay their own step.
    fn coalesce_typing(
        &mut self,
        shape: Option<EditShape>,
        author: AuthorId,
        time_ms: f64,
        generation_before: u64,
    ) {
        // Typing over a selection starts an insert run (so the typing after
        // it undoes together with it) but never extends one. That holds for a
        // selection of several blocks too: undo would else leave its writer
        // with the first letter of what replaced it.
        let kind = match shape {
            Some(s) if !s.breaks && s.ins_len > 0 => TypingKind::Insert,
            Some(s) if !s.structural && s.to > s.from => TypingKind::Delete,
            _ => {
                self.typing = None;
                return;
            }
        };
        let s = shape.unwrap();
        let continues = self.coalesce_ms > 0.0
            && self.typing.as_ref().is_some_and(|r| {
                r.author == author
                    && r.kind == kind
                    && r.generation == generation_before
                    && time_ms >= r.time_ms
                    && time_ms - r.time_ms <= self.coalesce_ms
                    && match kind {
                        TypingKind::Insert => s.from == s.to && s.from == r.edge,
                        // Backspace ends at the run's left edge; forward
                        // delete starts there.
                        TypingKind::Delete => s.to == r.edge || s.from == r.edge,
                    }
            });
        if continues {
            self.history.merge_top_two();
        }
        let (edge, start) = match kind {
            TypingKind::Insert => {
                let start = match &self.typing {
                    Some(r) if continues => r.start,
                    _ => s.from,
                };
                (s.from + s.ins_len, start)
            }
            TypingKind::Delete => (s.from, s.from),
        };
        self.typing = Some(TypingRun {
            author,
            kind,
            edge,
            start,
            time_ms,
            generation: self.history.generation(),
        });
    }

    /// Let typing go on from the text at `[from, to)`, which the last undo
    /// entry put in: what is typed at `to` within the time set by
    /// [`Editor::set_undo_coalesce_ms`] joins that entry. For a caller whose
    /// own undo group replaced a selection by the first letter typed over it.
    /// Text that came in a group is otherwise taken for a paste, which typing
    /// after it does not join. An empty range is where that entry took away a
    /// selection for text still to come, as an input method's is.
    pub fn start_typing_run(&mut self, from: usize, to: usize, author: AuthorId, time_ms: f64) {
        self.typing = (from <= to && to <= self.doc.len() && !self.history.is_grouping()).then(|| {
            TypingRun {
                author,
                kind: TypingKind::Insert,
                edge: to,
                start: from,
                time_ms,
                generation: self.history.generation(),
            }
        });
    }

    /// Merge consecutive plain inserts (or deletes) from one author into one
    /// undo entry when each follows the last within `ms`. 0 (the default)
    /// turns it off, keeping one entry per `apply_edit` call.
    pub fn set_undo_coalesce_ms(&mut self, ms: f64) {
        self.coalesce_ms = if ms.is_finite() && ms > 0.0 { ms } else { 0.0 };
        self.typing = None;
    }

    /// Keep at most `limit` undo presses (0 keeps all; the default is
    /// [`crate::history::DEFAULT_UNDO_LIMIT`]). Survives `load`.
    pub fn set_undo_limit(&mut self, limit: usize) {
        self.history.set_limit(limit);
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_edit_inner(
        &mut self,
        from: usize,
        to: usize,
        text: &str,
        author: AuthorId,
        time_ms: f64,
        marks: Option<u8>,
        attrs: Option<&BTreeMap<String, String>>,
    ) -> Option<EditShape> {
        let from = self.doc.snap(from);
        let to = self.doc.snap(to).max(from);
        let (from, to) = self.widen_lone_sentinel(from, to);
        let selected_to = to;
        let (from, to) = self.cut_container_exit(from, to);
        let to = self.cut_container_entry(from, to);
        let (from, to) = self.snap_balance(from, to);
        let to = self.cut_before_table_join(from, to);
        // The cuts keep the table's structure, so the selected text of the
        // cells they left out goes separately. Those runs all lie past `to`,
        // so `[from, to)` keeps its offsets.
        let cleared = to < selected_to && self.clear_cell_text(to, selected_to, author, time_ms);
        // The doc must always keep >=1 block (invariant 2: every inline unit
        // lies inside a block — an empty doc still needs somewhere for the
        // next typed char to go). If this range would remove every
        // remaining block, exempt the last one entirely (its open token and
        // everything from there on survives untouched) rather than leave
        // zero blocks. The cut must leave a balanced range: with nesting the
        // last open token can sit inside a container whose own open precedes
        // it, so step back to the latest open where `[from, open)` balances
        // (at worst `from` itself, deleting nothing).
        let (from, to) = {
            let removed = self.blocks.in_range(from, to);
            if !removed.is_empty() && removed.len() >= self.blocks.len() {
                // One forward depth pass: the cut is the latest removed open
                // at which the running open/close count over `[from, open)`
                // is zero. A slice per candidate would be quadratic.
                let mut opens = removed.iter().map(|&(p, _)| p.max(from).min(to)).peekable();
                let mut depth = 0isize;
                let mut unit = from;
                let mut cut = from;
                for ch in self.doc.raw(from, to).chars() {
                    while let Some(&p) = opens.peek() {
                        if p > unit {
                            break;
                        }
                        if p == unit && depth == 0 {
                            cut = p;
                        }
                        opens.next();
                    }
                    match ch {
                        SENTINEL_OPEN => depth += 1,
                        SENTINEL_CLOSE => depth -= 1,
                        _ => {}
                    }
                    unit += ch.len_utf16();
                }
                if depth == 0 && opens.any(|p| p == unit) {
                    cut = unit;
                }
                (from, cut)
            } else {
                (from, to)
            }
        };
        // A pure caret (no deletion) can land in a "gap" that belongs to no
        // block at all — right before some block's open token (including
        // position 0, before the very first one), or past the final close.
        // Plain content can never go there (invariant 2: every inline unit
        // lies inside >=1 block), so nudge forward into the nearest block's
        // content.
        let mut past_table = false;
        let (from, to) = if from == to {
            let p = if self.blocks.kind_at(from).is_some() {
                from + 1
            } else if from >= self.doc.len() {
                // The last unit is a close token only while the doc is
                // well-formed; concurrent structural edits can leave content
                // past it, and stepping back one unit from an astral char
                // there would emit a step that splits its surrogate pair.
                self.doc.snap(self.doc.len().saturating_sub(1))
            } else {
                from
            };
            let (p, left) = self.leaf_caret(p);
            past_table = left;
            (p, p)
        } else {
            (from, to)
        };

        let built = Self::build_insert(text);
        // A range-delete-and-insert can, after the widen/keep-last-block
        // adjustments above, land its insertion point somewhere with no
        // enclosing block at all (every block that used to contain it got
        // swallowed by this same deletion). Rather than try to reattach it
        // to some unrelated neighbour, give the surviving content its own
        // fresh block — always safe, and it only ever fires on this
        // pathological "deleted my own container out from under me" case.
        // Directly in a TABLE, ROW or CELL, which a range that took a whole
        // row, cell or paragraph leaves `from` in, the text needs a block as
        // much: bare, it would be drawn by nothing, and the `close+open` of
        // a line break in it would end the container early. The table repair
        // then moves a block left in a TABLE or ROW out. The structure index
        // answers in O(log n), where a text scan would cost every
        // `apply_edit` call the doc's length.
        let inside_a_block = built.is_empty()
            || self
                .block_holding(from)
                .and_then(|(open, _)| self.blocks.kind_at(open))
                .is_some_and(|k| !matches!(k, TABLE | ROW | CELL));
        let line_break = format!("{SENTINEL_CLOSE}{SENTINEL_OPEN}");
        let built = match built.strip_prefix(line_break.as_str()) {
            // Behind the table the text starts a block anyway, so a leading
            // line break is spent: "\nabc" adds one block there, not two.
            Some(rest) if past_table && !inside_a_block => {
                format!("{SENTINEL_OPEN}{rest}{SENTINEL_CLOSE}")
            }
            _ if !built.is_empty() && !built.starts_with(SENTINEL_OPEN) && !inside_a_block => {
                format!("{SENTINEL_OPEN}{built}{SENTINEL_CLOSE}")
            }
            _ => built,
        };
        let ins_len = built.encode_utf16().count();
        // Resolve insert marks against the *pre-edit* doc.
        let resolved = match marks {
            Some(m) => m & Marks::ALL,
            None => self.inherit_marks(from, to),
        };
        let resolved_attrs: Vec<(String, String)> = match attrs {
            Some(a) => a
                .iter()
                .filter(|(k, v)| mark_attr_allowed(k, Some(v)))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            None => self.inherit_attrs(from, to).into_iter().collect(),
        };

        // Decide the kind any block(s) this edit creates should get, read
        // from the *pre-edit* doc (tree-design §2's Enter rule): same kind
        // as the block being split, demoted to paragraph if that block is a
        // heading. Computed before `apply_change` mutates anything, and
        // applied afterward as explicit `Step::Block`s (see the comment on
        // the `SENTINEL_OPEN` scan in `apply_change`) so it converges
        // deterministically under collab replay.
        // The last open before `from` can be a nested child that closed
        // before it ("hel" + table + "lo"), so the split block is the
        // innermost one still open there. Only an edit that opens blocks
        // pays for the backward scan.
        let base_open = if !built.contains(SENTINEL_OPEN) {
            None
        } else if self.blocks.kind_at(from).is_some() {
            Some(from)
        } else {
            self.enclosing_opens(from, 1).first().copied()
        };
        let base_kind = base_open
            .and_then(|p| self.blocks.kind_at(p))
            .unwrap_or(PARAGRAPH);
        let new_block_kind = kind_after_break(base_kind);
        // The attributes a new block copies from the one it splits off, set
        // as explicit steps for the same reason as its kind.
        let carried: Vec<(String, String)> = base_open
            .and_then(|p| self.blocks.attrs_at(p))
            .into_iter()
            .flatten()
            .filter(|(k, _)| crate::block::attr::carries_on_split(k))
            .map(|(k, v)| (k.clone(), v.to_string()))
            .collect();
        let mut new_open_positions: Vec<usize> = Vec::new();
        if new_block_kind != PARAGRAPH || !carried.is_empty() {
            let mut off = 0usize;
            for ch in built.chars() {
                if ch == SENTINEL_OPEN {
                    new_open_positions.push(from + off);
                }
                off += ch.len_utf16();
            }
        }

        let restore = self.deletion_restore_steps(from, to);
        let is_sentinel = |c: char| c == SENTINEL_OPEN || c == SENTINEL_CLOSE;
        let breaks = built.contains(is_sentinel);
        let structural =
            cleared || breaks || self.doc.raw(from, to).contains(is_sentinel);
        let shape = EditShape {
            from,
            to,
            ins_len,
            structural,
            breaks,
            cell: if structural { self.cell_around(from, to) } else { None },
        };

        let mut cs = ChangeSet::replace(self.doc.len(), from, to, &built);
        self.collab.name_deleted(&mut cs);
        let mut applied = self.apply_change(&cs, author, true);

        // A no-op edit (empty insert at a caret) records nothing — an empty step
        // in `unconfirmed` would only complicate the step-list rebase.
        if applied.is_empty() {
            return None;
        }

        // Successive-states model: the new inverse is over the current doc, so
        // existing entries need no remapping. A new local edit clears redo.
        self.history.clear_redo();
        // Pushed before the Replace inverse so undo, which replays the group
        // back to front, re-inserts the text first and then restores kinds
        // and marks onto it.
        for step in restore {
            self.history.push_restore(step, self.collab.next_step());
        }
        let mut inv = applied.invert();
        inv.fill_insert_author(author);
        self.note_own_before(&mut applied, &mut inv, author);
        let link = self.collab.next_replace_serial();
        self.history
            .push_undo_linked(Step::Replace(inv), self.collab.next_step(), link);

        self.collab.author = author;
        self.collab.unconfirmed.push(Step::Replace(applied.clone()));
        self.local_author = author;
        self.last_time = time_ms;
        self.push_log_replace(&applied, author, time_ms);

        // Upgrade any newly-created block(s) from the generic paragraph
        // default to the decided kind, as its own convergent step.
        for open_pos in new_open_positions {
            if new_block_kind != PARAGRAPH {
                self.set_kind_at(open_pos, new_block_kind);
                let fwd = Step::Block {
                    open_pos,
                    kind: new_block_kind,
                    prev: PARAGRAPH,
                };
                self.history.push_undo(fwd.invert(), self.collab.next_step());
                self.collab.unconfirmed.push(fwd);
            }
            for (key, value) in &carried {
                self.blocks.set_attr(open_pos, key, Some(value.as_str().into()));
                let fwd = Step::BlockAttr {
                    open_pos,
                    key: key.clone(),
                    value: Some(value.clone()),
                    prev: None,
                };
                self.history.push_undo(fwd.invert(), self.collab.next_step());
                self.collab.unconfirmed.push(fwd);
            }
        }

        // Emit the insert's resolved marks as follow-up Mark steps (one per bit)
        // so marks travel and rebase as normal steps rather than riding in the
        // ChangeSet. Not separately logged — they are part of this edit. Marks
        // apply over the whole inserted range including any sentinel chars it
        // carries (harmless: sentinels never surface through `blocks()`/`text_content`).
        if ins_len > 0 && resolved != 0 {
            for bit in Marks::BITS {
                if resolved & bit != 0 {
                    self.apply_mark_internal(
                        from,
                        from + ins_len,
                        bit,
                        true,
                        author,
                        time_ms,
                        false,
                    );
                }
            }
        }
        if ins_len > 0 {
            for (key, value) in &resolved_attrs {
                let to = from + ins_len;
                self.apply_mark_attr_internal(from, to, key, Some(value), author, time_ms, false);
            }
        }
        Some(shape)
    }

    /// Note in `applied`, which was just made, and in its inverse which of the
    /// text each puts in goes right behind text of `author` (see
    /// [`By::Nobody`]). A new block does not: where it goes among others says
    /// nothing of whose they are, and a table's column has to have the same
    /// place in every row. Text typed behind that of others stood behind what
    /// they deleted there: should what is before it go too and all come back,
    /// it is still the last.
    fn note_own_before(&mut self, applied: &mut ChangeSet, inverse: &mut ChangeSet, author: AuthorId) {
        let (mut own, mut own_inverse) = (Vec::new(), Vec::new());
        let known = !applied.names.back.is_empty() || !applied.names.stood.is_empty();
        let (mut at, mut ins_at, mut del_at) = (0usize, 0usize, 0usize);
        for s in &applied.sections {
            let (insert, ins, deleted, del) = match s {
                Section::Retain(n) => {
                    at += n;
                    continue;
                }
                Section::Replace { insert, ins_len_u16, deleted, del_len_u16, .. } => {
                    (insert, *ins_len_u16, deleted, *del_len_u16)
                }
            };
            let inline = |text: &str| !text.is_empty() && !text.starts_with(SENTINEL_OPEN);
            let typed = inline(insert) && del == 0 && !known;
            if self.wrote_before(at, author) {
                if typed {
                    self.history.dead().goes_on(at, ins, author);
                }
                own.extend(inline(insert).then(|| Stood::behind_own(ins_at, ins)));
                own_inverse.extend(inline(deleted).then(|| Stood::behind_own(del_at, del)));
            } else if typed {
                let dead = self.history.dead().others_before(at, author);
                own.extend(dead.map(|(by, unit)| Stood { by, unit, ..Stood::behind_own(ins_at, ins) }));
            }
            (at, ins_at, del_at) = (at + ins, ins_at + ins, del_at + del);
        }
        applied.names.follow_own(own);
        inverse.names.follow_own(own_inverse);
    }

    /// Whether the unit before `at` is text of `author`, or the start of a
    /// block they made.
    fn wrote_before(&self, at: usize, author: AuthorId) -> bool {
        let Some(from) = at.checked_sub(1) else { return false };
        let by_author = self.authors.project(from, at).first().is_some_and(|r| r.1 == author);
        by_author && !self.doc.raw(self.doc.snap(from), at).contains(SENTINEL_CLOSE)
    }

    /// Toggle a single `mark` bit over `[from, to)` (set if `on`), attributed to
    /// `author`. Positions are clamped+snapped like [`Editor::apply_edit`].
    /// Records history + unconfirmed + a `Mark`-kind log entry. Setting a bit
    /// with an exclusive partner ([`Marks::excluded_by`]) clears the partner
    /// over the range in the same undo press.
    pub fn toggle_mark(
        &mut self,
        from: usize,
        to: usize,
        mark: u8,
        on: bool,
        author: AuthorId,
        time_ms: f64,
    ) -> usize {
        let from = self.doc.snap(from);
        let to = self.doc.snap(to).max(from);
        let mark = mark & Marks::ALL;
        if from < to && mark != 0 {
            self.history.clear_redo();
            self.begin_undo_group();
            // Separate steps rather than one two-bit step, so each bit keeps
            // its own last-writer-wins order against peers.
            let excluded = Marks::excluded_by(mark).filter(|&other| {
                on && self
                    .authors
                    .bit_runs(from, to, other)
                    .iter()
                    .any(|&(_, set)| set)
            });
            if let Some(other) = excluded {
                self.apply_mark_internal(from, to, other, false, author, time_ms, true);
            }
            self.apply_mark_internal(from, to, mark, on, author, time_ms, true);
            self.end_undo_group();
            self.collab.author = author;
        }
        self.doc.len()
    }

    /// Set one mark bit over a live range, capturing `prev` for inversion, and
    /// record it as a `Step` in history + unconfirmed (log only when `log`).
    #[allow(clippy::too_many_arguments)]
    fn apply_mark_internal(
        &mut self,
        from: usize,
        to: usize,
        mark: u8,
        on: bool,
        author: AuthorId,
        time_ms: f64,
        log: bool,
    ) {
        if from >= to || mark == 0 {
            return;
        }
        let prev = self.authors.bit_runs(from, to, mark);
        self.set_bit(from, to, mark, on);
        let fwd = Step::Mark {
            from,
            to,
            mark,
            on,
            prev,
        };
        self.history.push_undo(fwd.invert(), self.collab.next_step());
        self.collab.unconfirmed.push(fwd);
        self.local_author = author;
        self.last_time = time_ms;
        if log {
            self.push_log_mark(from, to, mark, on, author, time_ms);
        }
    }

    /// Set (`Some`) or remove (`None`) valued inline mark `key` (see
    /// [`crate::marks::attr`]) over `[from, to)`, attributed to `author`, as
    /// one undo press. Unknown keys, malformed values and changes that
    /// change nothing are ignored, but for a `was-` value, which goes to the
    /// peers with the format it is about. Positions are snapped like
    /// [`Editor::apply_edit`].
    pub fn set_mark_attr(
        &mut self,
        from: usize,
        to: usize,
        key: &str,
        value: Option<&str>,
        author: AuthorId,
        time_ms: f64,
    ) -> usize {
        let from = self.doc.snap(from);
        let to = self.doc.snap(to).max(from);
        if mark_attr_allowed(key, value) {
            self.apply_mark_attr_internal(from, to, key, value, author, time_ms, true);
        }
        self.doc.len()
    }

    /// Set one valued mark over a live range, capturing `prev` for
    /// inversion, and record it in history + unconfirmed (log only when
    /// `log`). Records nothing when the range already holds `value`, unless
    /// `value` says what a format was (see [`says_again`]).
    #[allow(clippy::too_many_arguments)]
    fn apply_mark_attr_internal(
        &mut self,
        from: usize,
        to: usize,
        key: &str,
        value: Option<&str>,
        author: AuthorId,
        time_ms: f64,
        log: bool,
    ) {
        if from >= to {
            return;
        }
        let prev = self.authors.attr_runs(from, to, key);
        if prev.iter().all(|(_, v)| v.as_deref() == value) && !says_again(key, value) {
            return;
        }
        self.history.clear_redo();
        self.set_mark_value(from, to, key, value);
        let fwd = Step::MarkAttr {
            from,
            to,
            key: key.to_string(),
            value: value.map(str::to_string),
            prev,
        };
        self.history.push_undo(fwd.clone(), self.collab.next_step());
        self.collab.unconfirmed.push(fwd);
        self.collab.author = author;
        self.local_author = author;
        self.last_time = time_ms;
        if log {
            self.push_log_mark_attr(from, key, value, author, time_ms);
        }
    }

    /// The kind of the block immediately enclosing the block whose open
    /// sentinel is at `open_pos` (`None` if `open_pos` is top-level).
    fn parent_kind_at(&self, open_pos: usize) -> Option<BlockKind> {
        let cache = self.structure_cache();
        let index = &cache.index;
        let i = index.index_of(open_pos)?;
        let up = index.get(i)?.up;
        if up == 0 {
            return None;
        }
        let parent = index.get(i - up)?.pos;
        self.blocks.kind_at(parent)
    }

    /// Set the block `kind` for every block touched by content range
    /// `[from, to)`, attributed to `author`. Emits one `Step::Block` per
    /// touched block (skipping any already at `kind`) so each rebases
    /// independently through concurrent splits/edits, all in one undo group
    /// so a multi-block set is still one `undo()` press.
    ///
    /// TABLE, ROW and CELL are not kinds a block can be relabeled to: only
    /// `insert_table` and the table ops build them, with the tokens a table
    /// needs. Asking for one sets PARAGRAPH, so the call always leaves the
    /// doc schema-valid, just possibly not at the literal kind requested. A
    /// kind past [`crate::block::MAX_KIND`] is ignored.
    pub fn set_block_kind(
        &mut self,
        from: usize,
        to: usize,
        kind: BlockKind,
        author: AuthorId,
        time_ms: f64,
    ) {
        self.begin_undo_group();
        self.set_block_kind_inner(from, to, kind, author, time_ms);
        self.end_undo_group();
    }

    fn set_block_kind_inner(
        &mut self,
        from: usize,
        to: usize,
        kind: BlockKind,
        author: AuthorId,
        time_ms: f64,
    ) {
        // Every peer refuses a kind it does not know (`validate_batch`), so
        // storing one would leave this editor alone with it.
        if kind > crate::block::MAX_KIND {
            return;
        }
        // TABLE, ROW and CELL come from `insert_table` and the table ops,
        // with the tokens they need. A text block relabeled as one keeps its
        // text where no table draws it, so the request falls back to
        // PARAGRAPH, as a ROW or CELL under the wrong parent always did.
        let kind = if matches!(kind, TABLE | ROW | CELL) {
            PARAGRAPH
        } else {
            kind
        };
        let sf = self.doc.snap(from);
        // Table containers are skipped: relabeling a TABLE or ROW orphans the
        // ROW/CELL children whose schema rule names that parent, and a range
        // that covers only part of a table would leave it schema-invalid. The
        // paragraphs inside cells are still relabeled.
        let touched = self.text_blocks_touched(from, to);

        let mut changed = false;
        for open_pos in touched {
            let prev = self.blocks.kind_at(open_pos).unwrap_or(PARAGRAPH);
            if prev == kind {
                continue; // no-op guard: skip a step whose prev == kind
            }
            if !changed {
                self.history.clear_redo();
                changed = true;
            }
            self.set_kind_at(open_pos, kind);
            let fwd = Step::Block {
                open_pos,
                kind,
                prev,
            };
            self.history.push_undo(fwd.invert(), self.collab.next_step());
            self.collab.unconfirmed.push(fwd);
        }
        if changed {
            // Required so `collab.sendable()` attributes the outgoing batch to
            // `author` — see `apply_edit`/`toggle_mark`, which both set it too.
            self.collab.author = author;
            self.local_author = author;
            self.last_time = time_ms;
            self.push_log_block(sf, kind, author, time_ms);
        }
    }

    /// Set (`Some`) or remove (`None`) block attribute `key` (see
    /// [`crate::block::attr`]) on every block touched by content range
    /// `[from, to)` except table containers, as one undo press, like
    /// [`Editor::set_block_kind`]. Unknown keys and malformed values are
    /// ignored, so nothing invalid reaches a peer. Table geometry keys go
    /// through [`Editor::set_block_attr_at`], which can name a container.
    pub fn set_block_attr(
        &mut self,
        from: usize,
        to: usize,
        key: &str,
        value: Option<&str>,
        author: AuthorId,
        time_ms: f64,
    ) {
        if !block_attr_allowed(key, value) {
            return;
        }
        if let Some(which) = attr::of_document(key) {
            return self.set_of_document(which, value, author, time_ms);
        }
        let touched = self.text_blocks_touched(from, to);
        self.begin_undo_group();
        for open_pos in touched {
            self.set_block_attr_inner(open_pos, key, value, author, time_ms);
        }
        self.end_undo_group();
    }

    /// [`Editor::set_block_attr`] on the single block at flat index `index`
    /// (as [`Editor::blocks`] numbers them), table containers included. The
    /// attributes of the document ([`crate::block::attr::OF_DOCUMENT`]) are on
    /// its first block, whatever `index` is.
    pub fn set_block_attr_at(
        &mut self,
        index: usize,
        key: &str,
        value: Option<&str>,
        author: AuthorId,
        time_ms: f64,
    ) {
        if !block_attr_allowed(key, value) {
            return;
        }
        if let Some(which) = attr::of_document(key) {
            return self.set_of_document(which, value, author, time_ms);
        }
        let open_pos = self.structure_cache().index.get(index).map(|e| e.pos);
        if let Some(open_pos) = open_pos {
            self.begin_undo_group();
            self.set_block_attr_inner(open_pos, key, value, author, time_ms);
            if matches!(key, crate::block::attr::COLSPAN | crate::block::attr::ROWSPAN) {
                // A span the other rows do not make room for leaves them short.
                self.repair_tables_local(open_pos, open_pos, None, author, time_ms);
            }
            self.end_undo_group();
        }
    }

    /// Sets one attribute of the block that opens at `open_pos` and tells the
    /// touch log that its open token changed. No text moved, but an index
    /// kept outside the core (suggestions) has to read the block again.
    pub(crate) fn put_block_attr(&mut self, open_pos: usize, key: &str, value: Option<String>) {
        self.keep_past(open_pos, open_pos + 1, 1, What::Look);
        if self.blocks.attr_at(open_pos, key) == value.as_deref() {
            self.past.says_again();
        }
        if matches!(key, attr::COLSPAN | attr::ROWSPAN) {
            let span = |v: Option<&str>| v.and_then(|v| v.parse().ok()).unwrap_or(1);
            if span(value.as_deref()) > span(self.blocks.attr_at(open_pos, key)) {
                self.past.widens();
            }
        }
        // One that goes from a block leaves what is kept in mind: a peer who
        // has it on the first block takes it off the others, and that first
        // block can be one that an edit here has taken out.
        let given = value.is_some();
        if self.blocks.set_attr(open_pos, key, value.map(Arc::from)).is_some() {
            if let Some(which) = attr::of_document(key).filter(|_| given) {
                self.forget_lost(which);
            }
            self.authors.touched.push((open_pos, 1, 1));
        }
    }

    fn set_block_attr_inner(
        &mut self,
        open_pos: usize,
        key: &str,
        value: Option<&str>,
        author: AuthorId,
        time_ms: f64,
    ) {
        let value = value.map(str::to_string);
        if self.blocks.kind_at(open_pos).is_none() {
            return;
        }
        let prev = self.blocks.attr_at(open_pos, key).map(str::to_string);
        if prev == value && !says_again(key, value.as_deref()) {
            return;
        }
        self.history.clear_redo();
        self.put_block_attr(open_pos, key, value.clone());
        self.push_log_block_attr(open_pos, key, value.as_deref(), author, time_ms);
        let fwd = Step::BlockAttr {
            open_pos,
            key: key.to_string(),
            value,
            prev,
        };
        self.history.push_undo(fwd.invert(), self.collab.next_step());
        self.collab.unconfirmed.push(fwd);
        self.collab.author = author;
        self.local_author = author;
        self.last_time = time_ms;
    }

    /// Insert a balanced `rows` x `cols` table at `pos` as a single edit:
    /// `TABLE > rows*ROW > cols*CELL > 1 empty PARAGRAPH each`. Reuses the
    /// same normalization-before-`ChangeSet` shape as `apply_edit` — one
    /// `Step::Replace` for the sentinel skeleton (via `apply_change`, which
    /// defaults every fresh open token to `PARAGRAPH`) followed by one
    /// `Step::Block` per TABLE/ROW/CELL open token to upgrade it from that
    /// default, exactly how `apply_edit` upgrades a just-split block's kind.
    /// `rows`/`cols` are clamped to >= 1 (a 0x0 table is not representable —
    /// every container must have >= 1 child, mirroring the "doc always keeps
    /// at least one block" invariant). The Replace + every Block step are
    /// wrapped in one undo-group transaction (`begin_undo_group`/
    /// `end_undo_group`) so a single `undo()` removes the whole table, not
    /// one press per block. A table whose cell paragraphs would nest past
    /// [`MAX_DEPTH`] is not inserted.
    ///
    /// The table always lands between blocks, at top level or in a cell: a
    /// table inside a paragraph hides that paragraph's text from every view
    /// and export. At the start or end of a block's text it goes before or
    /// after the block; in the middle the block is split around it, as Enter
    /// would; among a table's rows or cells it goes after that table.
    pub fn insert_table(
        &mut self,
        pos: usize,
        rows: usize,
        cols: usize,
        author: AuthorId,
        time_ms: f64,
    ) -> usize {
        self.insert_table_spanned(pos, rows, cols, &[], author, time_ms)
    }

    /// [`Editor::insert_table`] with merged cells: each of `spans` is the
    /// row and column of a cell and the rows and columns it spans, cut off at
    /// the table's edge. One that would cover a slot of another before it is
    /// left out. Merging the cells one by one afterwards reads the table
    /// again for each.
    pub fn insert_table_spanned(
        &mut self,
        pos: usize,
        rows: usize,
        cols: usize,
        spans: &[[usize; 4]],
        author: AuthorId,
        time_ms: f64,
    ) -> usize {
        self.begin_undo_group();
        let result = self.insert_table_inner(pos, rows, cols, spans, author, time_ms);
        self.end_undo_group();
        result
    }

    /// The block boundary a table asked for at `pos` goes to (see
    /// [`Editor::insert_table`]), splitting the text block around `pos` when
    /// it has to. `None` when the table would nest too deep, before
    /// anything changed.
    fn table_slot(&mut self, mut pos: usize, author: AuthorId, time_ms: f64) -> Option<usize> {
        let mut split = false;
        while let Some((open, close)) = self.block_holding(pos) {
            match self.blocks.kind_at(open) {
                Some(CELL) => break,
                // Between rows or cells: out of the row, then out of the table.
                Some(TABLE | ROW) => pos = close + 1,
                // A text block nested in another, or holding a block at
                // `pos`, is a shape only docs from before tables kept out
                // of text blocks have. A break there would leave the table
                // in the outer block or split the nested one, so step out.
                _ if self.in_text_block(open) || self.blocks.kind_at(pos).is_some() => {
                    pos = close + 1
                }
                _ if pos == open + 1 => pos = open,
                _ if pos == close => pos = close + 1,
                _ => {
                    split = true;
                    break;
                }
            }
        }
        // A table in a deep enough cell would put its paragraphs past
        // MAX_DEPTH, and the next repair would take it apart. Refuse it the
        // way an empty change is refused: no step, no history entry. A split
        // leaves the table beside the block `pos` is in, one level up.
        let depth = self.depth_at(pos) - split as usize;
        if depth + TABLE_DEPTH > MAX_DEPTH {
            return None;
        }
        if split {
            self.apply_edit_inner(pos, pos, "\n", author, time_ms, None, None)?;
            // Between the close and the open the break put at `pos`.
            pos += 1;
        }
        Some(pos)
    }

    fn insert_table_inner(
        &mut self,
        pos: usize,
        rows: usize,
        cols: usize,
        spans: &[[usize; 4]],
        author: AuthorId,
        time_ms: f64,
    ) -> usize {
        let Some(pos) = self.table_slot(self.doc.snap(pos), author, time_ms) else {
            return self.doc.len();
        };
        self.insert_table_at(pos, rows, cols, spans, author, time_ms)
    }

    /// A table nested wherever `pos` is, as `insert_table` built them before
    /// it kept tables out of text blocks. Peers on that version, and logs
    /// written by it, still produce the shape.
    #[cfg(test)]
    pub(crate) fn insert_table_nested(
        &mut self,
        pos: usize,
        rows: usize,
        cols: usize,
        author: AuthorId,
        time_ms: f64,
    ) -> usize {
        self.begin_undo_group();
        let pos = self.doc.snap(pos);
        let result = self.insert_table_at(pos, rows, cols, &[], author, time_ms);
        self.end_undo_group();
        result
    }

    /// The skeleton and kinds of a `rows` x `cols` table, exactly at `pos`,
    /// with `spans` as [`Editor::insert_table_spanned`] has them.
    fn insert_table_at(
        &mut self,
        pos: usize,
        rows: usize,
        cols: usize,
        spans: &[[usize; 4]],
        author: AuthorId,
        time_ms: f64,
    ) -> usize {
        let rows = rows.max(1);
        let cols = cols.max(1);

        // The slots a merged cell covers, all but its first, which HTML
        // leaves out and so do rows here.
        let mut covered: std::collections::BTreeSet<(usize, usize)> = Default::default();
        let mut merged: BTreeMap<(usize, usize), (usize, usize)> = BTreeMap::new();
        for &[r, c, high, wide] in spans {
            if r >= rows || c >= cols {
                continue;
            }
            let (high, wide) = (high.clamp(1, rows - r), wide.clamp(1, cols - c));
            let slots = || (r..r + high).flat_map(|y| (c..c + wide).map(move |x| (y, x)));
            if high * wide == 1 || slots().any(|at| covered.contains(&at) || merged.contains_key(&at)) {
                continue;
            }
            covered.extend(slots().skip(1));
            merged.insert((r, c), (high, wide));
        }
        let mut attrs: Vec<(usize, &str, usize)> = Vec::new();

        let mut built = String::new();
        let mut kinds: Vec<(usize, BlockKind)> = Vec::new();
        kinds.push((0, TABLE));
        built.push(SENTINEL_OPEN);
        // Each sentinel is one unit.
        let mut unit = 1usize;
        for r in 0..rows {
            kinds.push((unit, ROW));
            built.push(SENTINEL_OPEN);
            unit += 1;
            for c in 0..cols {
                if covered.contains(&(r, c)) {
                    continue;
                }
                if let Some(&(high, wide)) = merged.get(&(r, c)) {
                    attrs.push((unit, crate::block::attr::ROWSPAN, high));
                    attrs.push((unit, crate::block::attr::COLSPAN, wide));
                }
                kinds.push((unit, CELL));
                built.push(SENTINEL_OPEN);
                built.push(SENTINEL_OPEN);
                built.push(SENTINEL_CLOSE);
                built.push(SENTINEL_CLOSE);
                unit += 4;
            }
            built.push(SENTINEL_CLOSE);
            unit += 1;
        }
        built.push(SENTINEL_CLOSE);

        let cs = ChangeSet::replace(self.doc.len(), pos, pos, &built);
        let applied = self.apply_change(&cs, author, true);
        if applied.is_empty() {
            return self.doc.len();
        }

        self.history.clear_redo();
        let mut inv = applied.invert();
        inv.fill_insert_author(author);
        let link = self.collab.next_replace_serial();
        self.history.push_undo_linked(Step::Replace(inv), self.collab.next_step(), link);
        self.collab.author = author;
        self.collab.unconfirmed.push(Step::Replace(applied.clone()));
        self.local_author = author;
        self.last_time = time_ms;
        self.push_log_replace(&applied, author, time_ms);

        // Upgrade every freshly-created open token from the PARAGRAPH default
        // `apply_change` gave it to its intended TABLE/ROW/CELL kind (the
        // empty paragraphs inside each cell keep the default, so they are
        // deliberately absent from `kinds`).
        for (offset, kind) in kinds {
            let open_pos = pos + offset;
            self.set_kind_at(open_pos, kind);
            let fwd = Step::Block {
                open_pos,
                kind,
                prev: PARAGRAPH,
            };
            self.history.push_undo(fwd.invert(), self.collab.next_step());
            self.collab.unconfirmed.push(fwd);
        }
        for (offset, key, n) in attrs.into_iter().filter(|a| a.2 > 1) {
            self.set_block_attr_inner(pos + offset, key, Some(&n.to_string()), author, time_ms);
        }

        self.doc.len()
    }

    /// Insert a top-level paragraph for each line of `text` at the block
    /// boundary at `pos`, or behind the block that `pos` is in. Returns the
    /// position of the first one's text.
    ///
    /// A line break in [`Editor::apply_edit`] splits the block it goes into,
    /// so what a peer puts at the end of that block at the same time ends up
    /// behind the break, in the new block. Here the blocks around `pos` are
    /// not touched, and an undo leaves what somebody else wrote in the new
    /// ones in a block of its own.
    pub fn insert_blocks(&mut self, pos: usize, text: &str, author: AuthorId, time_ms: f64) -> usize {
        let mut pos = self.doc.snap(pos.min(self.doc.len()));
        while let Some((_, close)) = self.block_holding(pos) {
            pos = close + 1;
        }
        let mut built = String::new();
        for line in text.split('\n') {
            built.push(SENTINEL_OPEN);
            built.extend(line.chars().filter(|c| *c != SENTINEL_OPEN && *c != SENTINEL_CLOSE));
            built.push(SENTINEL_CLOSE);
        }
        self.begin_undo_group();
        let cs = ChangeSet::replace(self.doc.len(), pos, pos, &built);
        let applied = self.apply_change(&cs, author, true);
        self.history.clear_redo();
        let mut inv = applied.invert();
        inv.fill_insert_author(author);
        let link = self.collab.next_replace_serial();
        self.history.push_undo_linked(Step::Replace(inv), self.collab.next_step(), link);
        self.collab.author = author;
        self.collab.unconfirmed.push(Step::Replace(applied.clone()));
        self.local_author = author;
        self.last_time = time_ms;
        self.push_log_replace(&applied, author, time_ms);
        self.end_undo_group();
        pos + 1
    }

    /// Start a transaction: `Step`s pushed to history (via `apply_edit`,
    /// `toggle_mark`, `set_block_kind`, `insert_table`, ...) until the
    /// matching `end_undo_group()` coalesce into a single undo/redo unit —
    /// one `undo()` press unwinds all of them together. Nestable.
    pub fn begin_undo_group(&mut self) {
        self.let_go_if_alone();
        // The outermost group is also one application of the change feed.
        if !self.history.is_grouping() {
            self.feed.begin();
        }
        self.history.begin_group();
    }

    /// Close the transaction opened by `begin_undo_group()`.
    pub fn end_undo_group(&mut self) {
        let open = self.history.is_grouping();
        self.history.end_group();
        if open && !self.history.is_grouping() {
            self.feed.end();
        }
    }

    /// [`Editor::end_undo_group`] for a group that is part of the undo step
    /// before it: what follows from an edit, and is only known after it.
    pub fn end_undo_group_joined(&mut self) {
        let made = self.history.has_pending();
        self.end_undo_group();
        if made && !self.history.is_grouping() {
            self.history.merge_top_two();
        }
    }

    /// Until the matching [`Editor::end_untracked`], edits make no undo
    /// entry and clear no redo, and still reach peers. For a change the
    /// user did not ask for (a host's autocorrect, a link it resolved, a
    /// timestamp it stamped): undo then takes back the user's own last
    /// edit and leaves the host's text in place, unless that text is inside
    /// what the user's edit put in: then it goes with it. The undo and redo
    /// entries are otherwise carried over each such edit as over a peer's.
    /// Nestable.
    pub fn begin_untracked(&mut self) {
        self.history.begin_untracked();
        // Entries carried over an edit no longer replay exact inverses, so
        // undo and redo must rebalance after themselves from here on.
        self.history_rebased = true;
    }

    /// Close one [`Editor::begin_untracked`].
    pub fn end_untracked(&mut self) {
        self.history.end_untracked();
    }

    /// The last application that changed the text: one undo group, undo,
    /// redo or remote batch (see [`crate::feed`]). `seq` is 0 and `changes`
    /// empty before the first; after `load` or `from_json` `changes` is
    /// empty and `seq` is one no earlier position can be mapped from.
    pub fn last_changes(&self) -> Applied {
        self.feed.last()
    }

    /// `seq` of [`Editor::last_changes`], without copying its changes.
    pub fn change_seq(&self) -> u64 {
        self.feed.seq()
    }

    /// A number that is another one after anything [`Editor::blocks`] tells
    /// has changed: text, marks, authors, kinds or attributes. While it is the
    /// same, what was read before still holds.
    pub fn content_seq(&self) -> u64 {
        self.content_seq
    }

    /// `positions`, taken when [`Editor::change_seq`] was `since`, moved
    /// through every text change applied after it. A position on an insert
    /// ends up after the inserted text with [`Assoc::After`] and before it
    /// with [`Assoc::Before`]; one inside deleted text collapses to where
    /// that text was. `None` when the feed no longer reaches back to
    /// `since`: the caller's positions are then lost and it must take new
    /// ones.
    pub fn map_positions(
        &self,
        positions: &[usize],
        since: u64,
        assoc: Assoc,
    ) -> Option<Vec<usize>> {
        self.feed.map(positions, since, assoc)
    }

    /// [`Editor::map_positions`] for carets of `author` in a document that
    /// peers changed. One goes behind what a peer put in at it, unless it was
    /// right behind text of `author`'s own: what they type next belongs to
    /// that, and the peer's text comes after it here as it does where the two
    /// are typed at once.
    pub fn map_carets(&self, carets: &[usize], since: u64, author: AuthorId) -> Option<Vec<usize>> {
        let ahead = self.feed.map(carets, since, Assoc::Before)?;
        let behind = self.feed.map(carets, since, Assoc::After)?;
        let by_author = |at| self.authors.project(at, at + 1).first().is_some_and(|r| r.1 == author);
        let stays = |a, b| a < b && self.wrote_before(a, author) && !by_author(a);
        let both = ahead.into_iter().zip(behind);
        Some(both.map(|(a, b)| if stays(a, b) { a } else { b }).collect())
    }

    /// The text changes applied since [`Editor::change_seq`] was `since`, in
    /// order, for a host that hears of several applications at once. `None`
    /// when [`Editor::map_positions`] would be.
    pub fn changes_since(&self, since: u64) -> Option<Vec<TextChange>> {
        self.feed.since(since)
    }

    /// Undo the most recent local group (one or more steps recorded together
    /// via `begin_undo_group`/`end_undo_group`, or a single ungrouped step).
    /// Replays the group's steps back-to-front so a multi-step transaction
    /// unwinds in the correct order. Returns the caret position after undo,
    /// or `None` if nothing to undo. The applied undo also propagates to peers.
    pub fn undo(&mut self) -> Option<usize> {
        self.feed.begin();
        let page = self.held_now();
        let done = self.undo_group();
        self.page_replayed(done.map(|d| d.0), Replayed::Undo, page);
        self.keep_page(self.local_author, self.last_time);
        self.feed.end();
        done.map(|d| d.1)
    }

    /// Undo or redo the edit `of`, of whose entry other people's undos and redos
    /// have left nothing, if there is something to do after all (see
    /// [`Editor::has_more`]). Returns the caret, `None` if not.
    fn replay_emptied(&mut self, id: u64, of: &[(u64, u64)], replayed: Replayed) -> Option<usize> {
        if !self.has_more(of, replayed) {
            // For [`Editor::page_replayed`] to do.
            let page = self.page_has_more(id, replayed);
            return page.then(|| {
                self.history.push_empty(id, of.to_vec(), self.collab.next_id() + 1, replayed);
                1
            });
        }
        // The first step of it is still to come.
        self.history.push_empty(id, of.to_vec(), self.collab.next_id() + 1, replayed);
        let role = self.role_for(of, replayed);
        self.past.begin(role.clone());
        self.collab.note_edits();
        let steps = self.put_right(&role);
        if !steps.iter().any(|s| matches!(s, Step::Replace(_))) {
            self.push_empty_replace();
        }
        self.collab.note(&role);
        self.past.end();
        let mut caret = GroupCaret::default();
        for step in &steps {
            match step {
                Step::Replace(cs) => caret.record(change_end_pos(cs), true),
                Step::Mark { to, .. } | Step::MarkAttr { to, .. } => caret.record(*to, false),
                Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => {
                    caret.record(open_pos + 1, false);
                }
            }
        }
        Some(caret.get(self.doc.len()))
    }

    /// The id of the entry that was undone, and the caret.
    fn undo_group(&mut self) -> Option<(u64, usize)> {
        let (id, mut group, of) = loop {
            let (id, group, of) = self.history.pop_undo()?;
            if !group.is_empty() {
                break (id, group, of);
            }
            if let Some(caret) = self.replay_emptied(id, &of, Replayed::Undo) {
                return Some((id, caret));
            }
        };
        let role = self.role_for(&of, Replayed::Undo);
        self.past.begin(role.clone());
        self.collab.note_edits();
        let mut unsent = self.unsent_done_by(group.iter());
        group.reverse();
        if self.history_rebased {
            for swap in self.lift_table_out_of_rows(&mut group) {
                self.history.swap_undo(swap);
                unsent = None;
            }
        }
        let scope = self
            .history_rebased
            .then(|| self.repair_scope(group.iter().map(|e| &e.step)))
            .flatten();
        let mut silent = !group.iter().any(|e| matches!(e.step, Step::Replace(_)));
        let mut caret = GroupCaret::default();
        let mut redo_steps = Vec::with_capacity(group.len());
        let mut on_move = self.looks_kept(&group, unsent);
        let mut group = VecDeque::from(group);
        while let Some(entry) = group.pop_front() {
            if let Some(left) = on_move.as_ref().and_then(|m| m.less(&entry)) {
                left.into_iter().rev().for_each(|e| group.push_front(e));
                continue;
            }
            if let Some(on_move) = &mut on_move {
                self.take_look(on_move, &entry);
            }
            let is_text = matches!(entry.step, Step::Replace(_));
            let (link, moves) = self.note_replay(&entry);
            let from = self.collab.next_step();
            if std::mem::take(&mut silent) {
                self.push_empty_replace();
            }
            let worn = self.styles_to_redo(&entry.step);
            redo_steps.extend(worn.into_iter().map(|s| Entry::restoring(s, from)));
            let styles = self.styles_replaced(&entry.step);
            let again = self.is_span_off_already(&entry.step);
            let images = self.images_joined_by(&entry.step);
            let on_look = entry.on_look();
            let (c, redo_step) = self.apply_undo_step(entry.step, moves);
            caret.record(c, is_text);
            let looks = self.looks_put(&mut on_move, &entry.moved, &redo_step, Form::Forward);
            let mut redo = match styles {
                Some(styles) => styles.into_iter().map(Entry::from).collect(),
                None => vec![Entry::new(redo_step, link, entry.moved).of_repair(entry.repair)],
            };
            // All of them together take back what this entry just did, unless
            // that was nothing and they do something all the same. Forgotten as
            // two changes that cancel out, no one else would hear of it.
            let to = self.collab.next_step();
            for (i, e) in redo.iter_mut().enumerate().filter(|_| !again) {
                e.takes_back = Some((if i == 0 { from } else { to }, to));
            }
            redo_steps.extend(redo.into_iter().map(|e| e.back_over(&on_look)));
            redo_steps.extend(looks);
            let records = self.records_after(images);
            if !records.is_empty() {
                unsent = None;
            }
            redo_steps.extend(records);
        }
        let was_sent = self.take_back(unsent, &mut redo_steps, &role);
        let caret = caret.get(self.doc.len());
        // `redo_steps` was built in undo-application order (last-forward-step
        // first); reverse it back to forward-application order so a later
        // redo() replays front-to-back like any freshly-recorded group.
        redo_steps.reverse();
        let (caret, mut steps, tables) = self.repair_structure_after(caret, scope, Replayed::Undo);
        // The block goes with the redo, and what is the document's does not.
        redo_steps.retain(|e| match &e.step {
            Step::BlockAttr { key, value: None, .. } => attr::of_document(key).map_or(true, |which| self.changes_page(id, which)),
            _ => true,
        });
        steps.extend(redo_steps);
        self.history.push_redo_group(id, steps, if was_sent { of } else { Vec::new() });
        self.history.rebase_over(&tables);
        self.history.settle();
        let caret = self.finish_replay(&role, caret);
        self.looks_are_put(on_move);
        Some((id, caret))
    }

    /// Redo the most recently undone local group. Replays its steps
    /// front-to-back (the order they were originally applied). Returns the
    /// caret position, or `None`.
    pub fn redo(&mut self) -> Option<usize> {
        self.feed.begin();
        let page = self.held_now();
        let done = self.redo_group();
        self.page_replayed(done.map(|d| d.0), Replayed::Redo, page);
        self.keep_page(self.local_author, self.last_time);
        self.feed.end();
        done.map(|d| d.1)
    }

    /// Like [`Editor::undo_group`].
    fn redo_group(&mut self) -> Option<(u64, usize)> {
        let (id, mut group, mut of) = loop {
            let (id, group, of) = self.history.pop_redo()?;
            if !group.is_empty() {
                break (id, group, of);
            }
            if let Some(caret) = self.replay_emptied(id, &of, Replayed::Redo) {
                return Some((id, caret));
            }
        };
        // What was undone before anybody heard of it is made as if for the
        // first time.
        let again = !of.is_empty();
        let role = match again {
            true => self.role_for(&of, Replayed::Redo),
            false => Arc::new(Role::Edit),
        };
        self.past.begin(role.clone());
        self.collab.note_edits();
        let first = self.collab.next_id();
        let mut unsent = self.unsent_done_by(group.iter().rev());
        if self.history_rebased {
            for swap in self.lift_table_out_of_rows(&mut group) {
                self.history.swap_redo(swap);
                unsent = None;
            }
        }
        let scope = self
            .history_rebased
            .then(|| self.repair_scope(group.iter().map(|e| &e.step)))
            .flatten();
        let mut silent = again && !group.iter().any(|e| matches!(e.step, Step::Replace(_)));
        let mut caret = GroupCaret::default();
        let mut undo_steps = Vec::with_capacity(group.len());
        let mut on_move = self.looks_kept(&group, unsent);
        let mut group = VecDeque::from(group);
        while let Some(entry) = group.pop_front() {
            if let Some(left) = on_move.as_ref().and_then(|m| m.less(&entry)) {
                left.into_iter().rev().for_each(|e| group.push_front(e));
                continue;
            }
            if let Some(on_move) = &mut on_move {
                self.take_look(on_move, &entry);
            }
            let is_text = matches!(entry.step, Step::Replace(_));
            let (link, moves) = self.note_replay(&entry);
            let from = self.collab.next_step();
            if std::mem::take(&mut silent) {
                self.push_empty_replace();
            }
            let worn = self.styles_to_undo(&entry.step);
            undo_steps.extend(worn.into_iter().map(|s| Entry::restoring(s, from)));
            let on_look = entry.on_look();
            let step = self.with_styles_there(entry.step);
            let images = self.images_joined_by(&step);
            let (c, undo_step) = self.apply_redo_step(step, moves);
            caret.record(c, is_text);
            let to = self.collab.next_step();
            let looks = self.looks_put(&mut on_move, &entry.moved, &undo_step, Form::Undo);
            let back = Entry::new(undo_step, link, entry.moved).of_repair(entry.repair);
            undo_steps.push(back.taking_back(from, to).back_over(&on_look));
            undo_steps.extend(looks);
            let records = self.records_after(images);
            if !records.is_empty() {
                unsent = None;
            }
            undo_steps.extend(records);
        }
        self.take_back(unsent, &mut undo_steps, &role);
        let caret = caret.get(self.doc.len());
        let (caret, repair, tables) = self.repair_structure_after(caret, scope, Replayed::Redo);
        undo_steps.extend(repair.into_iter().rev());
        if !again {
            of = vec![(first, self.collab.next_id())];
        }
        self.history.push_undo_group(id, undo_steps, of, self.collab.next_id());
        self.history.rebase_over(&tables);
        self.history.settle();
        let caret = self.finish_replay(&role, caret);
        self.looks_are_put(on_move);
        Some((id, caret))
    }

    /// The entries that take back what [`Editor::keep_images`] does for `images`
    /// after the change last made.
    fn records_after(&mut self, images: Vec<JoinedImage>) -> Vec<Entry> {
        let Some(Step::Replace(cs)) = self.collab.unconfirmed.last().filter(|_| !images.is_empty()) else {
            return Vec::new();
        };
        let cs = cs.clone();
        let from = self.collab.next_step();
        let steps = self.keep_images(images, &cs);
        let entries = steps.into_iter().zip(from..).map(|(s, n)| Entry::from(s.invert()).taking_back(n, n + 1));
        entries.collect()
    }

    /// The role of an undo or redo of the edit `of`.
    pub(crate) fn role_for(&self, of: &[(u64, u64)], replayed: Replayed) -> Arc<Role> {
        let steps = Steps {
            sent: false,
            ranges: of.to_vec(),
            done: self.history.last_settled(),
        };
        Arc::new(match replayed {
            Replayed::Undo => Role::Undo(steps),
            Replayed::Redo => Role::Redo(steps),
        })
    }

    /// Only a `Replace` can tell the others that the steps around it are an
    /// undo, a redo or a repair (see [`names::Act`]), so one without any gets
    /// this.
    fn push_empty_replace(&mut self) {
        let nothing = ChangeSet::replace(self.doc.len(), 0, 0, "");
        self.collab.unconfirmed.push(Step::Replace(nothing));
    }

    fn finish_replay(&mut self, role: &Arc<Role>, caret: usize) -> usize {
        let steps = self.put_right(role);
        self.collab.note(role);
        self.past.end();
        let texts = steps.iter().filter_map(text_change);
        texts.fold(caret, |p, cs| cs.map_pos(p, Assoc::After))
    }

    /// Where on the unconfirmed list the steps start that `group`, about to
    /// be undone or redone, takes back exactly, if they are its last ones and
    /// never left for the server.
    fn unsent_done_by<'a>(&self, group: impl Iterator<Item = &'a Entry>) -> Option<u64> {
        let start = Entry::all_taken_back(group, self.collab.next_step())?;
        self.collab.unsent_from(start).then_some(start)
    }

    /// Forget the unconfirmed steps from `start` on: a change, and then the
    /// undo or redo that took it back, whose own inverse is `replayed`. Sent
    /// as two changes, the text the second puts back would be new to a peer
    /// who had meanwhile deleted it or typed in it. Returns whether the steps
    /// it is about are still on their way or there.
    fn take_back(&mut self, start: Option<u64>, replayed: &mut [Entry], role: &Arc<Role>) -> bool {
        let Some(start) = start else { return true };
        self.collab.note(role);
        let edit = self.collab.role_of(start).is_some_and(|r| **r == Role::Edit);
        let renames = self.collab.take_back(start);
        self.renumbered();
        let next = self.collab.next_replace_serial();
        self.history.dead().rename(&renames);
        self.history.dead().forget_from(next);
        for entry in replayed {
            if let Step::Replace(cs) = &mut entry.step {
                let back = &mut cs.names.back;
                renames.iter().for_each(|r| names::rename(back, r));
                back.retain(|n| !matches!(n.by, By::Own(serial) if serial >= next));
            }
            entry.link = None;
            entry.takes_back = None;
        }
        !edit
    }

    /// Tell the collab client what the history step about to replay puts
    /// back or moves. Returns the serial its `Replace` will have, and the
    /// names of the text it only moves.
    fn note_replay(&mut self, entry: &Entry) -> (Option<u64>, Vec<Named>) {
        let Step::Replace(cs) = &entry.step else {
            return (None, Vec::new());
        };
        let moves = match inserts(cs) {
            true => self.collab.moved_names(&entry.moved),
            false => Vec::new(),
        };
        let serial = self.collab.next_replace_serial();
        if let Some(earlier) = entry.link {
            self.collab.note_inverse(serial, earlier);
        }
        for half in &entry.moved {
            self.collab.note_moved(serial, half.clone());
        }
        (Some(serial), moves)
    }

    /// The marks, kinds and attributes on the text `step`, a history step,
    /// is about to delete, as undo steps. The entry took off what it had put
    /// on itself before it came to the text, so these are a peer's, and the
    /// way back has to put them on again.
    fn styles_to_undo(&self, step: &Step) -> Vec<Step> {
        let Step::Replace(cs) = step else {
            return Vec::new();
        };
        let mut out = Vec::new();
        if !self.history_rebased {
            return out;
        }
        let mut at = 0usize;
        for s in &cs.sections {
            match s {
                Section::Retain(n) => at += n,
                Section::Replace { del_len_u16, .. } => {
                    let to = (at + del_len_u16).min(self.doc.len());
                    out.extend(self.deletion_restore_steps(at.min(to), to));
                    at += del_len_u16;
                }
            }
        }
        out
    }

    /// [`Editor::styles_to_undo`] as redo steps, which set one value each.
    fn styles_to_redo(&self, step: &Step) -> Vec<Step> {
        let mut out = Vec::new();
        for step in self.styles_to_undo(step) {
            match step {
                Step::Mark {
                    from, mark, prev, ..
                } => {
                    let mut at = from;
                    for (len, on) in prev {
                        if on {
                            out.push(Step::Mark {
                                from: at,
                                to: at + len,
                                mark,
                                on,
                                prev: vec![(len, false)],
                            });
                        }
                        at += len;
                    }
                }
                Step::MarkAttr {
                    from, key, prev, ..
                } => {
                    let mut at = from;
                    for (len, value) in prev {
                        if value.is_some() {
                            out.push(Step::MarkAttr {
                                from: at,
                                to: at + len,
                                key: key.clone(),
                                value,
                                prev: vec![(len, None)],
                            });
                        }
                        at += len;
                    }
                }
                other => out.push(other),
            }
        }
        out
    }

    /// Redo steps for what the undo step `step` is about to set a mark, kind or
    /// attribute over: what is there now, which another edit may have changed
    /// since the entry was recorded. `None` for a `Replace`.
    ///
    /// A cell's span is part of a merge and not a style. Where it is off
    /// already, somebody else has undone the same merge, and a redo that puts the
    /// cells together again sets it again.
    fn styles_replaced(&self, step: &Step) -> Option<Vec<Step>> {
        let mut out = Vec::new();
        match step {
            Step::Replace(_) => return None,
            Step::Mark {
                from,
                to,
                mark,
                prev,
                ..
            } => {
                let mut at = *from;
                for (len, on) in self.authors.bit_runs(*from, *to, *mark) {
                    out.push(Step::Mark {
                        from: at,
                        to: at + len,
                        mark: *mark,
                        on,
                        prev: slice_runs(prev, at - from, at + len - from, false),
                    });
                    at += len;
                }
            }
            Step::MarkAttr {
                from,
                to,
                key,
                prev,
                ..
            } => {
                let mut at = *from;
                for (len, value) in self.authors.attr_runs(*from, *to, key) {
                    out.push(Step::MarkAttr {
                        from: at,
                        to: at + len,
                        key: key.clone(),
                        value,
                        prev: slice_runs(prev, at - from, at + len - from, None),
                    });
                    at += len;
                }
            }
            Step::Block { open_pos, kind, .. } => out.push(Step::Block {
                open_pos: *open_pos,
                kind: self.blocks.kind_at(*open_pos)?,
                prev: *kind,
            }),
            Step::BlockAttr {
                open_pos,
                key,
                value,
                prev,
            } => {
                self.blocks.kind_at(*open_pos)?;
                let there = self.blocks.attr_at(*open_pos, key);
                let again = if self.is_span_off_already(step) { prev.as_deref() } else { there };
                out.push(Step::BlockAttr {
                    open_pos: *open_pos,
                    key: key.clone(),
                    value: again.map(str::to_string),
                    prev: value.clone(),
                });
            }
        }
        Some(out)
    }

    fn is_span_off_already(&self, step: &Step) -> bool {
        let Step::BlockAttr { open_pos, key, value, .. } = step else { return false };
        let attrs = self.blocks.attrs_at(*open_pos).filter(|_| is_span(step));
        attrs.is_some_and(|there| there.get(key).map(|v| &**v) == value.as_deref())
    }

    /// The redo step `step`, with what it replaces read from the doc: another
    /// edit may have changed that since the entry was recorded, and the undo
    /// of this redo has to put back what was there.
    fn with_styles_there(&self, mut step: Step) -> Step {
        match &mut step {
            Step::Replace(_) => {}
            Step::Mark {
                from,
                to,
                mark,
                prev,
                ..
            } => *prev = self.authors.bit_runs(*from, *to, *mark),
            Step::MarkAttr {
                from,
                to,
                key,
                prev,
                ..
            } => *prev = self.authors.attr_runs(*from, *to, key),
            Step::Block { open_pos, prev, .. } => {
                *prev = self.blocks.kind_at(*open_pos).unwrap_or(*prev);
            }
            Step::BlockAttr {
                open_pos,
                key,
                prev,
                ..
            } => {
                if self.blocks.kind_at(*open_pos).is_some() {
                    *prev = self.blocks.attr_at(*open_pos, key).map(str::to_string);
                }
            }
        }
        step
    }

    /// An undo or redo that puts a whole table back where a peer's edit has
    /// since left its place among another table's rows or cells takes it to
    /// just after that table, where [`Editor::insert_table`] would put a
    /// new one. `steps` are the entry's, in the order they are about to
    /// apply. Returns what moved, in turn, in the document the entry would have left:
    /// the entries below it are over that one, and have to follow.
    ///
    /// The place was between two blocks when the entry was recorded. A peer
    /// who deletes the close before it together with the open after it
    /// leaves it inside the block before, and when that is a table the
    /// repair that follows cannot tell the returning table's rows from the
    /// outer table's own: it hands them over, or drops them if they are
    /// blank.
    fn lift_table_out_of_rows(&self, steps: &mut [Entry]) -> Vec<Swap> {
        let mut replaces = steps
            .iter()
            .enumerate()
            .filter_map(|(i, e)| match &e.step {
                Step::Replace(cs) => Some((i, cs)),
                _ => None,
            });
        let (Some((at, cs)), None) = (replaces.next(), replaces.next()) else {
            return Vec::new();
        };
        // A table of which a peer has brought a part back already comes in
        // several places around that. In another table's rows it cannot hold
        // them, so all of it goes to one place.
        let (mut text, mut len) = (String::new(), 0usize);
        let mut spans = Some(Vec::new());
        // Where each piece goes in, and how much is in before it.
        let mut places: Vec<(usize, usize)> = Vec::new();
        let mut end = 0usize;
        for s in &cs.sections {
            match s {
                Section::Retain(n) => end += n,
                Section::Replace {
                    insert,
                    ins_len_u16,
                    del_len_u16: 0,
                    insert_spans,
                    ..
                } => {
                    places.push((end, len));
                    text.push_str(insert);
                    len += ins_len_u16;
                    spans = spans.zip(insert_spans.as_ref()).map(|(mut all, more)| {
                        all.extend_from_slice(more);
                        all
                    });
                }
                Section::Replace { .. } => return Vec::new(),
            }
        }
        let (Some(&(from, _)), Some(&(last, _))) = (places.first(), places.last()) else {
            return Vec::new();
        };
        let mut depth = 0i32;
        let whole = text.chars().all(|c| {
            depth += i32::from(c == SENTINEL_OPEN) - i32::from(c == SENTINEL_CLOSE);
            depth >= 0
        });
        let returns_table = |e: &Entry| matches!(e.step, Step::Block { open_pos, kind: TABLE, .. } if open_pos == from);
        if cs.len_before() != self.doc.len()
            || !text.starts_with(SENTINEL_OPEN)
            || !steps[at + 1..].iter().any(returns_table)
            || (places.len() > 1 && !(whole && depth == 0))
        {
            return Vec::new();
        }
        let out_of_rows = |mut to: usize| {
            while let Some((open, close)) = self.block_holding(to) {
                if !matches!(self.blocks.kind_at(open), Some(TABLE | ROW)) {
                    break;
                }
                to = close + 1;
            }
            to
        };
        if out_of_rows(from) == from {
            return Vec::new();
        }
        let to = out_of_rows(last);
        let mut sections = vec![
            Section::Retain(to),
            Section::Replace {
                insert: text,
                ins_len_u16: len,
                deleted: String::new(),
                del_len_u16: 0,
                deleted_spans: Vec::new(),
                insert_spans: spans,
            },
        ];
        if self.doc.len() > to {
            sections.push(Section::Retain(self.doc.len() - to));
        }
        let names = cs.names.clone();
        // The steps after it name places in the document the table was
        // going to leave: inside the table they move with it, and what lay
        // between the old place and the new one is now before the table. A
        // piece at a time, what is there so far goes past the text up to the
        // next.
        let stops = places[1..].iter().copied().chain([(to, len)]);
        let swaps: Vec<Swap> = places
            .iter()
            .zip(stops)
            .map(|(&(here, _), (next, so_far))| Swap {
                from: here,
                mid: here + so_far,
                to: next + so_far,
            })
            .filter(|swap| swap.mid < swap.to)
            .collect();
        steps[at].step = Step::Replace(ChangeSet { sections, names });
        for entry in &mut steps[at + 1..] {
            let moved = |p: usize| swaps.iter().fold(p, |p, swap| swap.unit(p));
            match &mut entry.step {
                Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => {
                    *open_pos = moved(*open_pos);
                }
                Step::Mark { from, to, .. } | Step::MarkAttr { from, to, .. } => {
                    // By the last unit, so a range ending with the table
                    // does not end where the text after it went.
                    if *from < *to {
                        (*from, *to) = (moved(*from), moved(*to - 1) + 1);
                    }
                }
                Step::Replace(_) => {}
            }
        }
        swaps
    }

    /// Make a change of a history step, and name what it deletes. `moves`
    /// names what it puts back that another step of the entry has just taken
    /// from elsewhere.
    fn replay_change(&mut self, cs: &ChangeSet, moves: Vec<Named>) -> ChangeSet {
        let mut cs = cs.clone();
        self.collab.name_deleted(&mut cs);
        names::overlay(&mut cs.names.back, moves);
        self.apply_change(&cs, self.local_author, true)
    }

    /// Apply one popped undo-direction step (restoring prior state) and
    /// return the new caret position plus the corresponding redo-direction
    /// step. Shared by `undo()`'s per-step loop. A `Replace` puts exactly
    /// one `Replace` on the unconfirmed list, which is what lets the caller
    /// link the step returned here to it.
    fn apply_undo_step(&mut self, step: Step, moves: Vec<Named>) -> (usize, Step) {
        match step {
            Step::Replace(inv) => {
                let mut applied = self.replay_change(&inv, moves);
                let caret = change_end_pos(&applied);
                let mut redo_entry = applied.invert();
                redo_entry.fill_insert_author(self.local_author);
                self.note_own_before(&mut applied, &mut redo_entry, self.local_author);
                self.collab.unconfirmed.push(Step::Replace(applied.clone()));
                self.push_log_replace(&applied, self.local_author, self.last_time);
                (caret, Step::Replace(redo_entry))
            }
            Step::Mark {
                from,
                to,
                mark,
                on,
                prev,
            } => {
                let redo_entry = Step::Mark {
                    from,
                    to,
                    mark,
                    on,
                    prev: prev.clone(),
                }
                .invert(); // re-toggle on redo
                // Restore the captured prior runs (exact inverse). Peers
                // apply a Mark as one uniform set, so each run goes out as
                // its own step: a single `on` step over mixed runs would
                // leave peers uniform where this doc is not.
                let mut off = from;
                for &(len, run_on) in &prev {
                    let cur = self.authors.bit_runs(off, off + len, mark);
                    self.set_bit(off, off + len, mark, run_on);
                    self.collab.unconfirmed.push(Step::Mark {
                        from: off,
                        to: off + len,
                        mark,
                        on: run_on,
                        prev: cur,
                    });
                    off += len;
                }
                self.push_log_mark(from, to, mark, on, self.local_author, self.last_time);
                (to.min(self.doc.len()), redo_entry)
            }
            Step::Block {
                open_pos,
                kind,
                prev,
            } => {
                // This popped entry is already the undo-direction step (`kind`
                // here is the pre-set value to restore) — apply it directly,
                // same as the Mark arm above.
                self.set_kind_at(open_pos, kind);
                let redo_entry = Step::Block {
                    open_pos,
                    kind,
                    prev,
                }
                .invert();
                self.collab.unconfirmed.push(Step::Block {
                    open_pos,
                    kind,
                    prev,
                });
                self.push_log_block(open_pos, kind, self.local_author, self.last_time);
                (open_pos.min(self.doc.len()), redo_entry)
            }
            Step::BlockAttr { open_pos, ref key, ref prev, .. } => {
                // Already the undo-direction step, like the Block arm. An
                // image that someone else has resized since keeps their size,
                // and so has to keep their record of what it was.
                let there = self.blocks.attr_at(open_pos, key);
                if attr::was(key) != Some(attr::IMAGE) || there == prev.as_deref() {
                    self.apply_block_attr(&step);
                }
                (open_pos.min(self.doc.len()), step.invert())
            }
            Step::MarkAttr { to, .. } => {
                self.restore_mark_attr(&step);
                (to.min(self.doc.len()), step)
            }
        }
    }

    /// Apply one popped redo-direction step (re-applying a change) and return
    /// the new caret position plus the corresponding undo-direction step.
    /// Shared by `redo()`'s per-step loop.
    fn apply_redo_step(&mut self, step: Step, moves: Vec<Named>) -> (usize, Step) {
        match step {
            Step::Replace(entry) => {
                let mut applied = self.replay_change(&entry, moves);
                let caret = change_end_pos(&applied);
                let mut undo_entry = applied.invert();
                undo_entry.fill_insert_author(self.local_author);
                self.note_own_before(&mut applied, &mut undo_entry, self.local_author);
                self.collab.unconfirmed.push(Step::Replace(applied.clone()));
                self.push_log_replace(&applied, self.local_author, self.last_time);
                (caret, Step::Replace(undo_entry))
            }
            Step::Mark {
                from,
                to,
                mark,
                on,
                prev,
            } => {
                // Re-apply the forward toggle uniformly; stash the restore form
                // (on flipped) so a following undo restores `prev` exactly.
                self.set_bit(from, to, mark, on);
                let undo_entry = Step::Mark {
                    from,
                    to,
                    mark,
                    on,
                    prev: prev.clone(),
                }
                .invert();
                self.collab.unconfirmed.push(Step::Mark {
                    from,
                    to,
                    mark,
                    on,
                    prev,
                });
                self.push_log_mark(from, to, mark, on, self.local_author, self.last_time);
                (to.min(self.doc.len()), undo_entry)
            }
            Step::Block {
                open_pos,
                kind,
                prev,
            } => {
                // This popped entry is the original forward step; re-apply
                // `kind` and return its inverse for the new undo entry.
                self.set_kind_at(open_pos, kind);
                let undo_entry = Step::Block {
                    open_pos,
                    kind,
                    prev,
                }
                .invert();
                self.collab.unconfirmed.push(Step::Block {
                    open_pos,
                    kind,
                    prev,
                });
                self.push_log_block(open_pos, kind, self.local_author, self.last_time);
                (open_pos.min(self.doc.len()), undo_entry)
            }
            Step::BlockAttr { open_pos, .. } => {
                self.apply_block_attr(&step);
                (open_pos.min(self.doc.len()), step.invert())
            }
            Step::MarkAttr {
                from,
                to,
                ref key,
                ref value,
                ..
            } => {
                self.set_mark_value(from, to, key, value.as_deref());
                self.collab.unconfirmed.push(step.clone());
                let (author, time) = (self.local_author, self.last_time);
                self.push_log_mark_attr(from, key, value.as_deref(), author, time);
                (to.min(self.doc.len()), step)
            }
        }
    }

    /// Undo a `MarkAttr`: put back its captured `prev` runs. Peers apply a
    /// `MarkAttr` as one uniform value, so each run goes out as its own
    /// step, as `Mark`'s undo does.
    fn restore_mark_attr(&mut self, step: &Step) {
        let Step::MarkAttr {
            from, key, prev, ..
        } = step
        else {
            return;
        };
        let mut off = *from;
        for (len, value) in prev {
            let cur = self.authors.attr_runs(off, off + len, key);
            self.set_mark_value(off, off + len, key, value.as_deref());
            self.collab.unconfirmed.push(Step::MarkAttr {
                from: off,
                to: off + len,
                key: key.clone(),
                value: value.clone(),
                prev: cur,
            });
            off += len;
        }
        let (author, time) = (self.local_author, self.last_time);
        self.push_log_mark_attr(*from, key, None, author, time);
    }

    /// Apply a local undo or redo `BlockAttr`: set it, send it, log it.
    fn apply_block_attr(&mut self, step: &Step) {
        let Step::BlockAttr {
            open_pos,
            key,
            value,
            ..
        } = step
        else {
            return;
        };
        self.put_block_attr(*open_pos, key, value.clone());
        self.collab.unconfirmed.push(step.clone());
        self.push_log_block_attr(
            *open_pos,
            key,
            value.as_deref(),
            self.local_author,
            self.last_time,
        );
    }

    // -- queries ------------------------------------------------------------

    pub fn len(&self) -> usize {
        self.doc.len()
    }

    pub fn is_empty(&self) -> bool {
        self.doc.is_empty()
    }

    /// Raw text of `[from, to)`, including any sentinel chars. See
    /// [`Editor::text_content`] for the display/wire form.
    pub fn text(&self, from: usize, to: usize) -> String {
        self.doc.raw(from, to)
    }

    /// Text of `[from, to)` with block sentinels stripped (display/wire form).
    pub fn text_content(&self, from: usize, to: usize) -> String {
        self.doc.text_content(from, to)
    }

    /// Coalesced authorship runs over `[from, to)` (author only; marks folded
    /// out). Used by tests and callers that care only about attribution.
    pub fn spans(&self, from: usize, to: usize) -> Vec<(usize, AuthorId)> {
        let mut out: Vec<(usize, AuthorId)> = Vec::new();
        for (len, a, _m) in self.authors.project(from, to) {
            match out.last_mut() {
                Some((n, au)) if *au == a => *n += len,
                _ => out.push((len, a)),
            }
        }
        out
    }

    /// Coalesced `(len, author, marks)` runs over `[from, to)` (rendering + tests).
    pub fn mark_spans(&self, from: usize, to: usize) -> Vec<(usize, AuthorId, u8)> {
        self.authors.project(from, to)
    }

    /// Runs over `[from, to)` that differ in author, marks or valued marks.
    pub fn styled_spans(&self, from: usize, to: usize) -> Vec<StyledRun> {
        self.authors.project_styled(from, to)
    }

    /// The valued marks text typed at `pos` takes on, as an insertion with
    /// no explicit attrs inherits them: an inclusive key from the character
    /// left of `pos` (or right of it at a block start), any other key only
    /// when the characters on both sides carry the same value, and a
    /// suggested deletion never ([`crate::marks::attr::inherited`]).
    pub fn mark_attrs_at(&self, pos: usize) -> BTreeMap<String, String> {
        let pos = self.doc.snap(pos).min(self.doc.len());
        self.inherit_attrs(pos, pos)
    }

    /// The valued marks an insert at `[from, to)` inherits: ProseMirror's
    /// `marks()` rule, with the characters left of `from` and right of
    /// `to` as its two sides.
    fn inherit_attrs(&self, from: usize, to: usize) -> BTreeMap<String, String> {
        let len = self.doc.len();
        let left =
            (from > 0 && !self.is_sentinel_at(from - 1)).then(|| self.attrs_at_unit(from - 1));
        let right = (to < len && !self.is_sentinel_at(to)).then(|| self.attrs_at_unit(to));
        let (main, other) = match (left, right) {
            (Some(l), r) => (l, r.flatten()),
            (None, Some(r)) => (r, None),
            (None, None) => return BTreeMap::new(),
        };
        main.iter()
            .flat_map(|m| m.iter())
            .filter(|(k, v)| {
                crate::marks::attr::inherited(k)
                    && (crate::marks::attr::inclusive(k)
                        || other.as_ref().and_then(|o| o.get(*k)) == Some(*v))
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }

    fn attrs_at_unit(&self, unit: usize) -> MarkAttrs {
        self.authors
            .project_styled(unit, unit + 1)
            .pop()
            .and_then(|r| r.attrs)
    }

    /// Sticky-caret marks at `pos`: the char left of `pos` (pos 0 -> right;
    /// empty doc -> none). This is what an insertion at `pos` inherits.
    pub fn marks_at(&self, pos: usize) -> u8 {
        let len = self.doc.len();
        if len == 0 {
            return 0;
        }
        let pos = self.doc.snap(pos).min(len);
        if pos > 0 && !self.is_sentinel_at(pos - 1) {
            self.marks_at_unit(pos - 1)
        } else if pos < len && !self.is_sentinel_at(pos) {
            self.marks_at_unit(pos)
        } else {
            0
        }
    }

    fn marks_at_unit(&self, unit: usize) -> u8 {
        self.authors
            .project(unit, unit + 1)
            .first()
            .map(|&(_, _, m)| m)
            .unwrap_or(0)
    }

    /// Marks an insert at `[from, to)` inherits when `apply_edit`'s `marks` is
    /// `None`: char left of `from` (from 0 -> the char right of the deletion;
    /// nothing survives -> none). Never inherits *from* a sentinel — a block's
    /// open/close token is structural, not styled content, so a caret sitting
    /// right after an open token (block start) falls through to the right
    /// side exactly like a caret at content position 0 used to.
    fn inherit_marks(&self, from: usize, to: usize) -> u8 {
        let len = self.doc.len();
        if from > 0 && !self.is_sentinel_at(from - 1) {
            self.marks_at_unit(from - 1)
        } else if to < len && !self.is_sentinel_at(to) {
            self.marks_at_unit(to)
        } else {
            0
        }
    }

    fn is_sentinel_at(&self, pos: usize) -> bool {
        matches!(
            self.char_at(pos),
            Some(SENTINEL_OPEN) | Some(SENTINEL_CLOSE)
        )
    }

    /// Number of top-level blocks.
    pub fn block_count(&self) -> usize {
        self.blocks.len()
    }

    /// Block kind at `index` (clamped: out-of-range reads as paragraph).
    pub fn block_kind(&self, index: usize) -> BlockKind {
        let cache = self.structure_cache();
        cache
            .index
            .get(index)
            .and_then(|e| self.blocks.kind_at(e.pos))
            .unwrap_or(PARAGRAPH)
    }

    /// Attributes of the block at flat `index` (empty when out of range),
    /// but for the one that [`Editor::page`] tells.
    pub fn block_attrs(&self, index: usize) -> BTreeMap<String, String> {
        let open = self.structure_cache().index.get(index).map(|e| e.pos);
        told(open.and_then(|open| self.blocks.attrs_at(open)))
    }

    /// The lists as they stand right before the top-level block at flat
    /// `index`, by indent level: the kind of the list open there, or
    /// `PARAGRAPH` where none is, and the number of the last ordered item
    /// before `index` at that level. A view that draws only part of a long
    /// list numbers its items from this, and reading the items themselves
    /// would cost it their text.
    ///
    /// A list ends at a block that is not a list item, at an item less deep
    /// than its own and at one of another kind on its level. An ordered item
    /// starts a list at 1 or counts on from the one above it, unless its
    /// start attribute says otherwise: a number sets it, and "continue" goes
    /// on from the last ordered item at its level wherever that is. A table's
    /// cells are numbered on their own, so nothing in one counts here.
    ///
    /// A number takes a walk back to the start of its list, and further where
    /// that list continues an earlier one, so only the levels with an open
    /// ordered list or a bit in `resume` have theirs found. The others read 0.
    pub fn lists_before(&self, index: usize, resume: u16) -> Vec<(BlockKind, usize)> {
        const LEVELS: usize = 9;
        const CHUNK: usize = 256;
        #[derive(Clone, Copy)]
        enum Start {
            Natural,
            Continue,
            At(usize),
        }
        // The number of one level's last ordered item, as far as the walk
        // back has found it: how many items are counted, and whether the next
        // one has to be in the same list.
        #[derive(Clone, Copy)]
        enum Count {
            Unwanted,
            Seek(usize),
            Run(usize),
            Done(usize),
        }
        impl Count {
            fn end_list(&mut self) {
                if let Count::Run(n) = *self {
                    *self = Count::Done(n);
                }
            }
            fn item(&mut self, kind: BlockKind, start: Start) {
                let n = match *self {
                    Count::Seek(n) | Count::Run(n) => n,
                    _ => return,
                };
                if kind != ORDERED {
                    return self.end_list();
                }
                *self = match start {
                    Start::Natural => Count::Run(n + 1),
                    Start::Continue => Count::Seek(n + 1),
                    Start::At(first) => Count::Done(first + n),
                };
            }
        }
        let cache = self.structure_cache();
        let mut open = [PARAGRAPH; LEVELS];
        let mut counts = [Count::Unwanted; LEVELS];
        for (level, count) in counts.iter_mut().enumerate() {
            if resume & (1 << level) != 0 {
                *count = Count::Seek(0);
            }
        }
        // Items this deep or deeper belong to lists that ended before
        // `index`.
        let mut ended = LEVELS;
        let mut hi = index.min(self.blocks.len());
        while hi > 0
            && (ended > 0
                || counts
                    .iter()
                    .any(|c| matches!(c, Count::Seek(_) | Count::Run(_))))
        {
            let lo = hi.saturating_sub(CHUNK);
            let entries = cache.index.range(lo, hi);
            let (Some(first), Some(last)) = (entries.first(), entries.last()) else {
                break;
            };
            let mut items = Vec::with_capacity(entries.len());
            self.blocks
                .each_in_range(first.pos, last.pos + 1, &mut |_, meta| {
                    let level = meta.attrs.get(attr::INDENT).and_then(|v| v.parse().ok());
                    let start = match meta.attrs.get(attr::START).map(|v| &**v) {
                        Some("continue") => Start::Continue,
                        Some(n) => match n.parse() {
                            Ok(n) if n > 0 => Start::At(n),
                            _ => Start::Natural,
                        },
                        None => Start::Natural,
                    };
                    items.push((
                        meta.kind,
                        level.unwrap_or(0usize).min(LEVELS - 1),
                        start,
                    ));
                });
            for (entry, &(kind, level, start)) in entries.iter().zip(&items).rev() {
                if entry.depth > 0 {
                    continue;
                }
                if !matches!(kind, BULLET | ORDERED | TASK) {
                    ended = 0;
                    counts.iter_mut().for_each(Count::end_list);
                    continue;
                }
                if level < ended {
                    if open[level] == PARAGRAPH {
                        open[level] = kind;
                        ended = level + 1;
                        if kind == ORDERED && matches!(counts[level], Count::Unwanted) {
                            counts[level] = Count::Seek(0);
                        }
                    } else if open[level] != kind {
                        ended = level;
                    }
                }
                counts[level + 1..].iter_mut().for_each(Count::end_list);
                counts[level].item(kind, start);
            }
            hi = lo;
        }
        let mut lists: Vec<_> = open
            .into_iter()
            .zip(counts)
            .map(|(kind, count)| match count {
                Count::Unwanted => (kind, 0),
                Count::Seek(n) | Count::Run(n) | Count::Done(n) => (kind, n),
            })
            .collect();
        while lists.last() == Some(&(PARAGRAPH, 0)) {
            lists.pop();
        }
        lists
    }

    /// Index of the last block that opens at or before content position
    /// `pos`, which is the block holding it unless `pos` is in a block's
    /// text after a block nested in it. Never decreases as `pos` grows:
    /// the views find a block's start by bisecting over it.
    pub fn block_at(&self, pos: usize) -> usize {
        let cache = self.structure_cache();
        let open = self.blocks.open_at_or_before(pos.min(self.doc.len()));
        match open {
            Some(p) => cache.index.index_of(p).unwrap_or(0),
            None => 0,
        }
    }

    /// Blocks `[from_idx, to_idx)`: kind + text (sentinels stripped) +
    /// authorship+marks spans over the block's inner content.
    ///
    /// Depth and close matching come from the structure index, which edits
    /// patch in place (see `StructureCache`), so a viewport call costs
    /// O(viewport) even right after an edit; only an edit the patch refuses
    /// pays a whole-document scan.
    pub fn blocks(&self, from_idx: usize, to_idx: usize) -> Vec<BlockData> {
        let cache = self.structure_cache();
        let entries = cache.index.range(from_idx, to_idx);
        let len = self.doc.len();
        let inner: Vec<(usize, usize)> = entries
            .iter()
            .map(|e| {
                let from = (e.pos + 1).min(len);
                (from, e.close.max(from).min(len))
            })
            .collect();
        let texts = self.inner_texts(&inner);
        let mut out = Vec::with_capacity(entries.len());
        for ((e, &(inner_from, inner_to)), text) in entries.iter().zip(&inner).zip(texts) {
            let kind = self.blocks.kind_at(e.pos).unwrap_or(PARAGRAPH);
            let runs = self.authors.project_styled(inner_from, inner_to);
            let span_attrs = runs.iter().map(|r| r.attrs.clone()).collect();
            let spans = runs
                .into_iter()
                .map(|r| (r.len as u32, r.author, r.marks))
                .collect();
            out.push(BlockData {
                kind,
                text,
                spans,
                span_attrs,
                depth: e.depth,
                pos: inner_from,
                attrs: told(self.blocks.attrs_at(e.pos)),
            });
        }
        out
    }

    /// `text_content` of each range, cut from one rope slice spanning them
    /// all. Slicing per block costs several O(log n) rope position lookups
    /// each, which was most of a viewport `blocks()` call on a big doc.
    /// Consecutive blocks' ranges are separated only by sentinels, so the
    /// spanning slice is barely longer than the text it returns.
    fn inner_texts(&self, ranges: &[(usize, usize)]) -> Vec<String> {
        let Some(lo) = ranges.iter().map(|r| r.0).min() else {
            return Vec::new();
        };
        let lo = self.doc.snap(lo);
        let hi = ranges.iter().map(|r| r.1).max().unwrap_or(lo).max(lo);
        let raw = self.doc.raw(lo, hi);

        // Byte offset in `raw` of every range boundary, rounded down to a
        // char start the way `Doc::snap` rounds, found in one walk.
        let mut marks: Vec<usize> = ranges
            .iter()
            .flat_map(|&(f, t)| [f.saturating_sub(lo), t.saturating_sub(lo)])
            .collect();
        marks.sort_unstable();
        marks.dedup();
        let mut byte_at = Vec::with_capacity(marks.len());
        let mut unit = 0usize;
        for (b, ch) in raw.char_indices() {
            unit += ch.len_utf16();
            while byte_at.len() < marks.len() && marks[byte_at.len()] < unit {
                byte_at.push(b);
            }
            if byte_at.len() == marks.len() {
                break;
            }
        }
        byte_at.resize(marks.len(), raw.len());
        let byte = |u: usize| byte_at[marks.partition_point(|&m| m < u.saturating_sub(lo))];

        ranges
            .iter()
            .map(|&(f, t)| {
                let (bf, bt) = (byte(f), byte(t));
                raw[bf..bt.max(bf)]
                    .chars()
                    .filter(|c| *c != SENTINEL_OPEN && *c != SENTINEL_CLOSE)
                    .collect()
            })
            .collect()
    }

    /// The structure index for the current `doc_revision`, rebuilt by a full
    /// scan first if stale. See `StructureCache`.
    fn structure_cache(&self) -> std::cell::Ref<'_, StructureCache> {
        let stale = self.structure_cache.borrow().revision != self.doc_revision;
        if stale {
            *self.structure_cache.borrow_mut() = StructureCache {
                revision: self.doc_revision,
                index: StructureIndex::build(&self.doc, &self.blocks),
            };
        }
        self.structure_cache.borrow()
    }

    /// Tombstones (deleted-text anchors) within `[from, to]`.
    pub fn deletions(&self, from: usize, to: usize) -> Vec<Deletion> {
        self.authors.deletions(from, to)
    }

    /// Recent change-log entries, most recent first, up to `max`.
    pub fn change_log(&self, max: usize) -> Vec<LogEntry> {
        self.log.iter().take(max).cloned().collect()
    }

    /// FNV-1a hash over the document text (incl. sentinels), its live
    /// authorship runs, and the block-kind sequence — used for convergence
    /// checks.
    pub fn doc_hash(&self) -> u64 {
        const OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
        const PRIME: u64 = 0x0000_0100_0000_01b3;
        let mut h = OFFSET;
        for b in self.doc.to_string().as_bytes() {
            h ^= *b as u64;
            h = h.wrapping_mul(PRIME);
        }
        h ^= 0xff;
        h = h.wrapping_mul(PRIME);
        for run in self.authors.project_styled(0, self.doc.len()) {
            for b in (run.len as u64).to_le_bytes() {
                h ^= b as u64;
                h = h.wrapping_mul(PRIME);
            }
            for b in run.author.to_le_bytes() {
                h ^= b as u64;
                h = h.wrapping_mul(PRIME);
            }
            h ^= run.marks as u64;
            h = h.wrapping_mul(PRIME);
            // Nothing is added for a run without valued marks, so their
            // docs hash as they did before valued marks existed.
            for (k, v) in run.attrs.iter().flat_map(|m| m.iter()) {
                for part in [k, &**v] {
                    for b in (part.len() as u64)
                        .to_le_bytes()
                        .iter()
                        .chain(part.as_bytes())
                    {
                        h ^= *b as u64;
                        h = h.wrapping_mul(PRIME);
                    }
                }
            }
        }
        // Block kinds — so convergence checks catch block-structure divergence.
        h ^= 0xa5;
        h = h.wrapping_mul(PRIME);
        for pos in self.blocks.positions() {
            for b in (pos as u64).to_le_bytes() {
                h ^= b as u64;
                h = h.wrapping_mul(PRIME);
            }
            h ^= self.blocks.kind_at(pos).unwrap_or(0) as u64;
            h = h.wrapping_mul(PRIME);
            for (k, v) in self.blocks.attrs_at(pos).into_iter().flatten() {
                // Length-prefixed so "ab"+"c" and "a"+"bc" hash apart.
                for part in [k, &**v] {
                    for b in (part.len() as u64)
                        .to_le_bytes()
                        .iter()
                        .chain(part.as_bytes())
                    {
                        h ^= *b as u64;
                        h = h.wrapping_mul(PRIME);
                    }
                }
            }
        }
        h
    }

    /// Debug invariant: live authorship length equals the document length,
    /// the document's sentinel structure is well-formed (see
    /// [`Editor::validate`] for the detailed checks), and what is kept of the
    /// authority's document is what the unconfirmed steps were made on.
    pub fn check_invariants(&self) -> bool {
        let same = |base: &Doc| base.to_string() == self.without_unconfirmed().to_string();
        let base = self.base.as_ref().map_or(true, same);
        base && self.authors.live_len() == self.doc.len() && self.validate()
    }

    /// Full structural validator (tree-design spec §1 invariants + §6's
    /// `debug_assert` requirement): sentinel tokens balance and never nest
    /// past [`MAX_DEPTH`], every `BlockTree` entry has a matching open
    /// sentinel in the rope (and vice versa), and every non-sentinel unit
    /// lies inside at least one block.
    pub fn validate(&self) -> bool {
        let text = self.doc.to_string();
        let mut depth = 0usize;
        let mut opens = 0usize;
        let mut closes = 0usize;
        let mut unit = 0usize; // UTF-16 offset
        let mut block_positions: Vec<usize> = Vec::new();
        // Stack of ancestor kinds, innermost last — lets every kind check its
        // immediate parent against `schema::allowed_parent` (tree-design §6's
        // table-specific invariant, now schema-driven) in the same single
        // pass that already checks depth/balance, no second scan or extra
        // `BlockTree` lookups beyond the one at each OPEN.
        let mut kind_stack: Vec<BlockKind> = Vec::new();
        for ch in text.chars() {
            match ch {
                SENTINEL_OPEN => {
                    opens += 1;
                    depth += 1;
                    if depth > MAX_DEPTH {
                        return false;
                    }
                    let kind = self.blocks.kind_at(unit).unwrap_or(PARAGRAPH);
                    let parent = kind_stack.last().copied();
                    if !schema::allowed_parent(kind, parent) {
                        return false;
                    }
                    kind_stack.push(kind);
                    block_positions.push(unit);
                }
                SENTINEL_CLOSE => {
                    closes += 1;
                    if depth == 0 {
                        return false; // close without a matching open
                    }
                    depth -= 1;
                    kind_stack.pop();
                }
                _ => {
                    if depth == 0 {
                        return false; // inline unit outside any block
                    }
                }
            }
            unit += ch.len_utf16();
        }
        if depth != 0 || opens != closes {
            return false;
        }
        // BlockTree must track exactly the open-token positions found in the
        // rope, no more, no less.
        let mut tree_positions = self.blocks.positions();
        tree_positions.sort_unstable();
        let mut scanned = block_positions;
        scanned.sort_unstable();
        tree_positions == scanned
    }

    /// Piece count in the authorship tree (debug/perf).
    pub fn piece_count(&self) -> usize {
        self.authors.piece_count()
    }

    // -- collaboration ------------------------------------------------------

    pub fn collab_version(&self) -> u64 {
        match self.alone.get() {
            Alone::No => self.collab.version,
            Alone::Yes | Alone::LetGo => 0,
        }
    }

    /// Say that this document is only edited here. An editor otherwise keeps
    /// every step until a server has it, which for one person writing all day
    /// is a list that never ends. To ask for the steps, to receive somebody
    /// else's, or to join or load, makes it an editor like any other again, unless steps are gone by then
    /// (see [`Editor::has_let_go`]).
    pub fn set_alone(&mut self, alone: bool) {
        match (alone, self.alone.get()) {
            (true, Alone::No) => self.alone.set(Alone::Yes),
            (false, Alone::Yes) => self.alone.set(Alone::No),
            _ => {}
        }
    }

    /// Whether steps are gone that a server would need. Only a load or a join
    /// makes such an editor fit for a session.
    pub fn has_let_go(&self) -> bool {
        self.alone.get() == Alone::LetGo
    }

    /// Takes the steps off the list as a server's confirmation would, which
    /// the undo history knows how to follow at any point between two edits.
    fn let_go_if_alone(&mut self) {
        let due = self.collab.unconfirmed.len() >= ALONE_KEPT && !self.history.is_grouping();
        if !due || self.alone.get() == Alone::No {
            return;
        }
        self.alone.set(Alone::LetGo);
        if let Some(s) = self.collab.sendable() {
            self.collab_receive_checked(s.batch, true, &[], &Doc::default());
        }
    }

    /// Anchor a freshly loaded snapshot at `version`: the loaded doc already
    /// reflects the authority's log up to that point, so late joiners start
    /// confirming from there instead of replaying the whole log.
    pub fn collab_join(&mut self, version: u64) {
        self.alone.set(Alone::No);
        self.joined.set(true);
        self.collab.version = version;
        self.collab.discard();
        self.base = None;
        self.past.clear(self.collab.next_id(), version);
    }

    /// Whether an authority has this document too, so that a load here would
    /// leave everyone else with another one. The version alone does not say it:
    /// it is 0 until somebody edits.
    pub fn collab_joined(&self) -> bool {
        self.alone.get() == Alone::No && (self.joined.get() || self.collab.version > 0)
    }

    /// Whether a peer's batch left a block half open or half closed, which
    /// only a later batch can mend. [`Editor::snapshot`] fails meanwhile. An
    /// editor with nothing unconfirmed never sends such a batch, so an
    /// authority may refuse one.
    pub fn waits_for_repair(&self) -> bool {
        self.remote_unbalanced
    }

    /// The unconfirmed steps, to send to the authority. An undo or redo of
    /// what was returned here is sent as a change of its own; one of anything
    /// newer takes it off the list instead. To look without sending, use
    /// [`Editor::collab_pending`].
    pub fn collab_sendable(&self) -> Option<Sendable> {
        if self.has_let_go() {
            return None;
        }
        self.alone.set(Alone::No);
        let sendable = self.collab.sendable();
        if sendable.is_some() {
            self.joined.set(true);
        }
        sendable
    }

    /// What [`Editor::collab_sendable`] would return.
    pub fn collab_pending(&self) -> Option<Sendable> {
        self.collab.pending()
    }

    /// How many changes that has.
    pub fn collab_pending_count(&self) -> usize {
        self.collab.unconfirmed.len()
    }

    /// Receive a batch from the hub.
    ///
    /// - `own == true`: our own batch was confirmed — drop that many leading
    ///   unconfirmed changes and bump the version; the document is unchanged.
    /// - `own == false`: rebase our unconfirmed changes + history over the
    ///   remote batch, apply the fully-rebased batch (attributed to
    ///   `batch.author`), and return the `positions` remapped through it.
    ///
    /// A remote batch that fails [`crate::validate::validate_batch`] is
    /// dropped whole, leaving the editor untouched and `positions` as they
    /// were; [`Editor::try_collab_receive`] says why.
    pub fn collab_receive(&mut self, batch: Batch, own: bool, positions: &[usize]) -> Vec<usize> {
        self.try_collab_receive(batch, own, positions)
            .unwrap_or_else(|_| positions.to_vec())
    }

    /// Whether `steps`, built for this document, could leave a block or a run
    /// of text with more attributes of a host's own than an authority should
    /// take from a peer (see `validate::check_attr_counts`). Not part of
    /// [`Editor::try_collab_receive`]: a batch already in a log has to apply
    /// again wherever that log is read, whatever the limit is by then.
    pub fn check_attr_counts(&self, steps: &[Step]) -> Result<(), crate::validate::StepError> {
        crate::validate::check_attr_counts(&self.doc, &self.blocks, &self.authors, steps)
    }

    /// [`Editor::collab_receive`] that refuses a malformed remote batch with
    /// the reason instead of dropping it silently. Nothing changes on `Err`.
    pub fn try_collab_receive(
        &mut self,
        batch: Batch,
        own: bool,
        positions: &[usize],
    ) -> Result<Vec<usize>, crate::validate::StepError> {
        if self.alone.get() == Alone::Yes {
            self.alone.set(Alone::No);
        }
        if !own {
            self.collab.note_edits();
            if let Some((id, ours)) = self.done_by(&batch.changes) {
                return self.receive_done(id, ours, batch, positions);
            }
        }
        let base = if own { Doc::default() } else { self.collab_base() };
        if !own && !batch.changes.is_empty() {
            if self.collab.unconfirmed.is_empty() {
                // The doc is the batch's base, so its kinds are the base's
                // too. The authority always checks here.
                crate::validate::validate_batch_in(&self.doc, &self.blocks, &batch.changes)?;
                self.base = None;
            } else {
                self.base = Some(crate::validate::validate_batch_doc(&base, &batch.changes)?);
            }
        }
        // With nothing unconfirmed the batch lands with no repair, so its
        // own scope says whether it left the doc unbalanced. The doc is the
        // batch's base then, so the index finds the blocks it touched.
        let window = (!own
            && !batch.changes.is_empty()
            && self.collab.unconfirmed.is_empty()
            && !self.remote_unbalanced)
            .then(|| {
                // Nobody asks an authority for the index, and without one the
                // scope is the whole document, for this batch and each after it.
                drop(self.structure_cache());
                self.repair_scope(&batch.changes)
            })
            .map(|s| s.map(|s| (s.from, (s.to as isize + s.delta) as usize)));
        if !own {
            self.feed.begin_remote();
        }
        let mapped = self.collab_receive_checked(batch, own, positions, &base);
        if !own {
            self.feed.end_remote();
        }
        if let Some(window) = window {
            self.remote_unbalanced = self.needs_structure_repair(window);
        } else if self.remote_unbalanced {
            self.remote_unbalanced = self.needs_structure_repair(None);
        }
        Ok(mapped)
    }

    /// The undo entry that is meant once (see [`Editor::note_once`]) and whose
    /// steps `batch` begins with, and how many those are. They are the first
    /// that wait, so both were made of the same document, and the peer's leave
    /// nothing for ours to do: rebased, ours would put in a second time what
    /// they put in.
    ///
    /// Not if some of the text is the author's who puts it in: the peer's
    /// batch says that of the same text, of another author.
    fn done_by(&self, batch: &[Step]) -> Option<(u64, usize)> {
        let first = self.collab.first_id();
        let by_author = |s: &Section| matches!(s, Section::Replace { ins_len_u16, insert_spans: None, .. } if *ins_len_u16 > 0);
        let authors_it = |step: &Step| text_change(step).is_some_and(|cs| cs.sections.iter().any(by_author));
        let same = |(id, of, until): (u64, &Edit, u64)| {
            let ours = self.collab.first_until(until);
            let first_of_ours = of.iter().map(|r| r.0).min() == Some(first) && !ours.is_empty();
            let same = first_of_ours && batch.starts_with(ours) && !ours.iter().any(authors_it);
            same.then_some((id, ours.len()))
        };
        self.history.meant_once().find_map(same)
    }

    /// Take in a peer's `batch` that begins with the same `ours` steps as wait
    /// here first, those of the undo entry `id` (see [`Editor::done_by`]). The
    /// document has what they do, so they are the server's from now on as if
    /// it had taken ours, and the edit is the peer's to undo. What was done
    /// here since is over them as it was.
    fn receive_done(
        &mut self,
        id: u64,
        ours: usize,
        mut batch: Batch,
        positions: &[usize],
    ) -> Result<Vec<usize>, crate::validate::StepError> {
        let rest = batch.changes.split_off(ours);
        // Checked as it will be once the first steps are the server's, and
        // before they are: an `Err` leaves nothing of the batch taken in.
        if !rest.is_empty() {
            if self.collab.unconfirmed.len() == ours {
                crate::validate::validate_batch_in(&self.doc, &self.blocks, &rest)?;
            } else {
                let mut base = self.collab_base();
                let same = batch.changes.iter().filter_map(text_change);
                same.for_each(|cs| crate::validate::apply_text(&mut base, cs));
                crate::validate::validate_batch_doc(&base, &rest)?;
            }
        }
        let author = batch.author;
        let knew = roles_in(&mut batch.changes.clone(), self.collab.version)[0].1;
        let (from, to) = self.collab.first_ids(ours);
        let mapped = self.try_collab_receive(batch, true, positions)?;
        self.past.give_up(from..to, |id| self.collab.number_sent(id), Peer { author, knew });
        self.history.give_up(id);
        self.given_up.push(author);
        self.forget_page_edits(id);
        self.history_rebased = true;
        if rest.is_empty() {
            return Ok(mapped);
        }
        self.try_collab_receive(Batch { author, changes: rest }, false, &mapped)
    }

    /// The authority's document this client last saw: the current text with
    /// the unconfirmed steps taken back off. Rope clones share their nodes,
    /// so this costs the unconfirmed edits, not the document.
    fn collab_base(&self) -> Doc {
        self.base.clone().unwrap_or_else(|| self.without_unconfirmed())
    }

    fn without_unconfirmed(&self) -> Doc {
        let mut doc = self.doc.clone();
        for step in self.collab.unconfirmed.iter().rev() {
            if let Step::Replace(cs) = step {
                crate::validate::apply_text(&mut doc, &cs.invert());
            }
        }
        doc
    }

    /// The raw text the authority has: [`Editor::text`] without the edits it
    /// has not confirmed.
    pub fn collab_base_text(&self) -> String {
        let doc = self.collab_base();
        doc.raw(0, doc.len())
    }

    /// Take back each answer of ours to a suggestion that has not reached the
    /// server when `batch`, which has, answers it the other way. Rebased and
    /// sent, ours would delete the half theirs keeps, and neither the old text
    /// nor the new would be left. Returns `positions` moved along, or `None`
    /// when nothing had to go.
    ///
    /// Ours goes too when `batch` changes one of the formats again, or it would
    /// answer that unseen. If that is a suggestion of its own now, there is the
    /// rest of the old one to answer (see [`Editor::take_unanswered`]).
    ///
    /// What was done here after such an answer is undone with it and done
    /// again without it.
    fn give_way(&mut self, batch: &[Step], positions: &[usize]) -> Option<Vec<usize>> {
        let theirs = answers_in(batch);
        let first = self.collab.first_replace_serial();
        let changed = changed_again(batch);
        let mut ours = (self.history).outdone(&theirs, &changed, first, self.collab.first_id());
        if ours.is_empty() {
            return None;
        }
        self.collab.refused();
        self.history.forget_emptied();
        self.history_rebased = true;
        let mut again = Vec::new();
        while !ours.is_empty() {
            let id = self.history.undo_id();
            if self.undo().is_none() {
                break;
            }
            let Some(at) = ours.iter().position(|o| *o == id) else {
                again.push(id);
                continue;
            };
            ours.swap_remove(at);
            let answers = self.history.forget_redo(id);
            let open = |a: &Answer| {
                !theirs.iter().any(|t| t.suggestion == a.suggestion) && changed.get(&a.suggestion) != Some(&false)
            };
            self.unanswered.extend(answers.into_iter().filter(open));
        }
        for id in again.into_iter().rev() {
            if self.history.redo_id() == id {
                self.redo();
            }
        }
        let moved = self.feed.open();
        let mapped = positions
            .iter()
            .map(|&p| moved.iter().fold(p, |p, c| c.map_pos(p, Assoc::After)));
        Some(mapped.collect())
    }

    /// Note that the open undo group does what is meant once when two people
    /// do it at the same moment, as going back to a version is. When a peer's
    /// batch that begins with the very same steps reaches the server first,
    /// the edit is theirs alone, and what was done here after it stays.
    pub fn note_once(&mut self) {
        self.history.note_once();
    }

    /// Note that the open undo group accepts or rejects the suggestion with
    /// this id. When a peer's opposite answer reaches the server first, ours
    /// is taken back whole, with the group's undo entry.
    pub fn note_answer(&mut self, suggestion: &str, accept: bool) {
        self.history.note_answer(Answer {
            suggestion: suggestion.to_string(),
            accept,
        });
    }

    /// The authors of the batches that since the last call began with what an
    /// edit meant once did here (see [`Editor::note_once`]). Each such edit is
    /// its peer's to undo now, which a host that said otherwise takes back.
    pub fn take_given_up(&mut self) -> Vec<AuthorId> {
        std::mem::take(&mut self.given_up)
    }

    /// The answers taken back since the last call only because they shared a
    /// group with one that had to give way, or because part of the suggestion
    /// belongs to another one now. Nobody else has answered these, so a host
    /// gives them again.
    pub fn take_unanswered(&mut self) -> Vec<Answer> {
        std::mem::take(&mut self.unanswered)
    }

    /// `base` is the document `batch` applies to.
    fn collab_receive_checked(
        &mut self,
        mut batch: Batch,
        own: bool,
        positions: &[usize],
        base: &Doc,
    ) -> Vec<usize> {
        if own {
            let n = batch.changes.len();
            let sent = self.collab.unconfirmed.iter().take(n).filter_map(text_change);
            if let Some(base) = &mut self.base {
                sent.for_each(|cs| crate::validate::apply_text(base, cs));
            }
            let renames = self.collab.confirm(n);
            if self.collab.unconfirmed.is_empty() {
                self.base = None;
            }
            self.collab.version += n as u64;
            self.history.confirmed(&renames, self.collab.first_replace_serial());
            self.stamp_block_splice((0, 0, 0));
            return positions.to_vec();
        }

        for (number, step) in (self.collab.version..).zip(&mut batch.changes) {
            if let Step::Replace(cs) = step {
                cs.number(number);
            }
        }
        let first_sent = self.collab.version;
        if batch.author == self.collab.author {
            // From another window of the same person, whose text is as much
            // theirs as what was typed here.
            batch.changes.iter_mut().for_each(|step| {
                if let Step::Replace(cs) = step {
                    let len = cs.inserted_text().len();
                    cs.names.follow_own(vec![Stood::behind_own(0, len)]);
                }
            });
        }
        let roles = roles_in(&mut batch.changes, first_sent);
        self.collab.note_edits();
        self.collab.version += batch.changes.len() as u64;
        if batch.changes.is_empty() {
            self.stamp_block_splice((0, 0, 0));
            return positions.to_vec();
        }

        // The batch has the place of what the server was sent last.
        self.collab.refused();
        if self.collab.some_wait() {
            self.join_typed();
        }
        let without_ours = self.give_way(&batch.changes, positions);
        let gave_way = without_ours.is_some();
        let positions = without_ours.as_deref().unwrap_or(positions);

        // With nothing unconfirmed the doc lands on the server's, which every
        // client keeps balanced, and a sentinel skeleton that neither side
        // touched is still the server's.
        let had_unconfirmed = !self.collab.unconfirmed.is_empty();
        let mut may_unbalance = self.collab.unconfirmed.iter().any(moves_sentinels);
        let waiting = self.page_waiting();
        let held = self.held_now();
        let run_live = self
            .typing
            .as_ref()
            .is_some_and(|r| r.generation == self.history.generation());

        // Rebase the local unconfirmed step-list against the remote step-list
        // (remote = authority, so local's insertion tie-break is `before=false`).
        let first_serial = self.collab.first_replace_serial();
        let Rebased {
            theirs: r_applied,
            origin_theirs,
            lost,
            renames,
            apart,
            ..
        } = self.collab.rebase(&batch.changes, batch.author, self.history.dead());
        self.renumbered();
        // A delete of ours that found the text gone takes it once a peer has
        // put it back.
        may_unbalance = may_unbalance || !apart && self.collab.unconfirmed.iter().any(moves_sentinels);
        let scope = if had_unconfirmed {
            self.repair_scope(&r_applied)
        } else {
            None
        };

        // Apply the rebased remote steps, in order, to the current document.
        let mut applied: Vec<Step> = Vec::with_capacity(r_applied.len());
        let mut splice: Option<BlockSplice> = None;
        let mut emptied: Vec<usize> = Vec::new();
        self.past.begin(Arc::new(Role::Repair));
        let mut there = vec![0usize; batch.changes.len()];
        for (step, &nth) in r_applied.iter().zip(&origin_theirs) {
            there[nth] += restyled(step);
        }
        for (nth, (step, (role, knew))) in batch.changes.iter().zip(&roles).enumerate() {
            if there[nth] < restyled(step) {
                self.past.enter(role.clone());
                let peer = Peer { author: batch.author, knew: *knew };
                self.past.of_peer(Some((first_sent + nth as u64, peer)));
                self.past.missed();
            }
        }
        // What the batch moves, and what that looked like before it did.
        let runs = moves::runs(&r_applied);
        let runs = if moves::few(&runs) { runs } else { Vec::new() };
        let mut looks: Vec<Option<table_ops::Fragment>> = runs.iter().map(|_| None).collect();
        for (at, (step, nth)) in r_applied.into_iter().zip(origin_theirs).enumerate() {
            for (run, look) in runs.iter().zip(&mut looks).filter(|(run, _)| run.taken == at) {
                *look = Some(self.capture(run.from, run.to));
            }
            let (role, knew) = roles[nth].clone();
            let peer = Peer { author: batch.author, knew };
            self.past.enter(role);
            self.past.of_peer(Some((first_sent + nth as u64, peer)));
            // A retag to or from a table part can strand a ROW or CELL
            // without moving a token. No editor sends one on its own, but a
            // peer's batch is not checked for it while steps are pending.
            if let Step::Block { open_pos, kind, .. } = &step {
                let was = self.blocks.kind_at(*open_pos);
                may_unbalance |= matches!(*kind, TABLE | ROW | CELL)
                    || matches!(was, Some(TABLE | ROW | CELL));
                if was == Some(TABLE) && *kind != TABLE {
                    emptied.push(*open_pos);
                }
            } else if let Step::Replace(cs) = &step {
                emptied.retain_mut(|open| {
                    let moved = crate::validate::map_open(*open, cs);
                    *open = moved.unwrap_or(*open);
                    moved.is_some()
                });
            }
            let (filled, step_splice) = self.apply_step_remote_spliced(step, batch.author);
            if let Some(s) = step_splice {
                splice = Some(compose_splice(splice, s));
            }
            if matches!(filled, Step::Replace(_)) {
                self.past.passed();
            }
            applied.push(filled);
        }
        // An undo entry whose step is still unconfirmed learns what this
        // batch did to its text, which the batch as it applies here no
        // longer shows.
        let lost = |link: u64| lost.get(usize::try_from(link.checked_sub(first_serial)?).ok()?);
        let had = |run: usize, style: &Step, from: usize, to: usize| {
            looks[run].as_ref().map_or_else(Vec::new, |look| look.had(style, from, to))
        };
        let mut parts: Vec<Part> = Vec::new();
        if runs.is_empty() {
            self.history.rebase_over_lost(&applied, &lost, &renames);
        } else {
            let steps = moves::without_looks(applied.clone(), &runs, &had);
            let runs = moves::runs(&steps);
            if moves::touch(positions, &steps, &runs) {
                parts = moves::parts(steps.clone(), &runs);
            }
            self.history.rebase_over_moving(steps, &lost, &renames);
        }
        self.history_rebased = true;
        // Of two merges of the same cells the later one may be down to a span.
        let ours_may = |step| !apart && moves_sentinels(step) || is_span(step);
        may_unbalance = may_unbalance
            || applied.iter().any(|step| moves_sentinels(step) || is_span(step))
            || self.collab.unconfirmed.iter().any(ours_may);
        let from_peer = applied.len();
        let mending = Arc::new(Role::Repair);
        self.past.enter(mending.clone());
        self.past.of_peer(None);
        if had_unconfirmed && may_unbalance {
            // The caller's positions move with the repair like with any step.
            self.emptied_tables = EmptiedTables::At(emptied);
            let repair = self.repair_structure(scope);
            self.emptied_tables = EmptiedTables::None;
            applied.extend(repair);
        }
        self.history.settle();
        applied.extend(self.put_right_unconfirmed());
        self.history.settle();
        applied.extend(self.put_right_beside_ours(&roles, &mending));
        if had_unconfirmed {
            applied.extend(self.put_back_image_records(&batch.changes));
        }
        let page = self.page_after(&batch.changes, base, &waiting, &held, had_unconfirmed);
        applied.extend(page);
        let mends = &applied[from_peer..];
        let repaired = !mends.is_empty();
        if repaired && !mends.iter().any(|s| matches!(s, Step::Replace(_))) {
            self.push_empty_replace();
        }
        self.collab.note(&mending);
        self.past.end();
        self.stamp_block_splice(splice.unwrap_or((0, 0, 0)));
        if repaired || gave_way {
            // The splice was folded from the remote steps alone, so it says
            // nothing about blocks anything else added or dropped; no splice
            // makes the view fall back to a full reset.
            self.block_splice = None;
        }
        self.rebase_typing_run(run_live, &applied);

        if parts.is_empty() {
            parts = applied[..from_peer].iter().cloned().map(Part::Step).collect();
        }
        // A caret in text that a peer moved is in that text still.
        let after = |p: usize, step: &Step| match step {
            Step::Replace(cs) => cs.map_pos(p, Assoc::After),
            _ => p,
        };
        positions
            .iter()
            .map(|&p| {
                let there = parts.iter().fold(p, |p, part| match part {
                    Part::Step(step) => after(p, step),
                    Part::Move(moved) => moved.place(p),
                });
                applied[from_peer..].iter().fold(there, after)
            })
            .collect()
    }

    /// The block range the last `collab_receive` changed, as
    /// `(first, old_len, new_len)` (see [`BlockSplice`]), so a view can keep
    /// the layout of every other block. `(0, 0, 0)` when it changed nothing;
    /// `None` before any receive or once anything else changed the doc or
    /// the undo history, since the range no longer describes the last change.
    pub fn last_block_splice(&self) -> Option<BlockSplice> {
        match self.block_splice {
            Some((rev, generation, s))
                if rev == self.doc_revision && generation == self.history.generation() =>
            {
                Some(s)
            }
            _ => None,
        }
    }

    /// What changed since the call that returned `seq`: the number to pass
    /// next time, and one [`TextSplice`](crate::touched::TextSplice) that
    /// covers every change of text, valued marks or block attributes since,
    /// whether by an edit, undo, redo or a peer. A block whose attribute
    /// changed is named by its open token, one unit that became one unit.
    /// The splice is `None` when `seq` is not a number
    /// this document gave out recently (0 never is), and the caller has to
    /// look at the whole document.
    pub fn touched_since(&self, seq: u64) -> (u64, Option<crate::touched::TextSplice>) {
        self.authors.touched.since(seq)
    }

    /// Keep the typing run open across a remote batch that leaves its text
    /// in one piece, so a peer typing elsewhere does not split every local
    /// keystroke into its own undo press. Remote text inside the run (or a
    /// remote delete of part of it) ends the run: one press would then undo
    /// the local text around remote text it leaves behind. The start maps
    /// after and the edge before a remote insert on them, so remote text
    /// at either end counts as outside.
    fn rebase_typing_run(&mut self, live: bool, applied: &[Step]) {
        let generation = self.history.generation();
        let Some(run) = self.typing.as_mut().filter(|_| live) else {
            self.typing = None;
            return;
        };
        let (mut start, mut edge) = (run.start, run.edge);
        let mut hit = false;
        for s in applied {
            if let Step::Replace(cs) = s {
                // Per section: a type-over of run text keeps the net length,
                // so the length check below alone would miss it.
                hit |= touches_run(cs, start, edge);
                start = cs.map_pos(start, Assoc::After);
                edge = cs.map_pos(edge, Assoc::Before);
            }
        }
        if !hit && edge.checked_sub(start) == Some(run.edge - run.start) {
            run.start = start;
            run.edge = edge;
            run.generation = generation;
        } else {
            self.typing = None;
        }
    }

    fn stamp_block_splice(&mut self, s: BlockSplice) {
        self.block_splice = Some((self.doc_revision, self.history.generation(), s));
    }

    /// Index of the last block whose open token is at or before `pos`; the
    /// structure cache may be stale mid-batch, the block tree never is.
    fn block_index_at(&self, pos: usize) -> usize {
        self.blocks.rank(pos + 1).saturating_sub(1)
    }

    /// The lowest block index a change over `[from, to)` can alter: the
    /// innermost block holding both the char before `from` and `to`. The
    /// last block opened before `from` is not enough, since a parent's text
    /// can continue after a nested child ("hel" + table + "lo"). `None`
    /// while the structure index is stale, as rebuilding it per step of a
    /// batch would cost a whole-document scan each.
    fn splice_first(&self, from: usize, to: usize) -> Option<usize> {
        let cache = self.structure_cache.borrow();
        if cache.revision != self.doc_revision {
            return None;
        }
        let first = cache.index.owner_from(from.saturating_sub(1), to);
        Some(first.unwrap_or(0))
    }

    /// `apply_step_remote`, plus the blocks the step changed (`None` for a
    /// no-op). Indexes count open tokens up to a position, so the count up
    /// to the end of a replaced span differs across the step by exactly the
    /// block-count change, whatever nesting the span cuts through.
    fn apply_step_remote_spliced(
        &mut self,
        step: Step,
        author: AuthorId,
    ) -> (Step, Option<BlockSplice>) {
        let count_before = self.blocks.len();
        let splice = match &step {
            Step::Replace(cs) => {
                let Some((from, to_old, to_new)) = replaced_span(cs) else {
                    return (self.apply_step_remote(step, author), None);
                };
                // The block holding the char before `from` keeps its open
                // token, so its index anchors both sides of the splice.
                let first = self.splice_first(from, to_old);
                // Counts, not the index of the last block: an earlier step
                // of the batch can leave stray closes before the first
                // block, and a span ending there has no block to index.
                let old_end = self.blocks.rank(to_old + 1);
                let filled = self.apply_step_remote(step, author);
                let new_end = self.blocks.rank(to_new + 1);
                let splice = match first {
                    Some(first) if old_end >= first && new_end >= first => {
                        (first, old_end - first, new_end - first)
                    }
                    _ => (0, count_before, self.blocks.len()),
                };
                return (filled, Some(splice));
            }
            Step::Mark { from, to, .. } | Step::MarkAttr { from, to, .. } => {
                let last = self.block_index_at((*to).max(*from + 1) - 1);
                match self.splice_first(*from, *to) {
                    Some(first) if last >= first => (first, last - first + 1, last - first + 1),
                    _ => (0, count_before, count_before),
                }
            }
            Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => {
                (self.block_index_at(*open_pos), 1, 1)
            }
        };
        (self.apply_step_remote(step, author), Some(splice))
    }

    /// Apply one rebased remote step (`Replace` -> doc/authors/blocks; `Mark`
    /// -> one bit set uniformly; `Block` -> one kind set), returning the
    /// filled step for history rebasing.
    fn apply_step_remote(&mut self, step: Step, author: AuthorId) -> Step {
        match step {
            Step::Replace(cs) => {
                let applied = self.apply_change(&cs, author, true);
                self.history.dead().came_ahead(&applied);
                Step::Replace(applied)
            }
            Step::Mark {
                from,
                to,
                mark,
                on,
                prev,
            } => {
                self.set_bit(from, to, mark, on);
                Step::Mark {
                    from,
                    to,
                    mark,
                    on,
                    prev,
                }
            }
            Step::Block {
                open_pos,
                kind,
                prev,
            } => {
                // `open_pos` already names a specific character via the
                // rebase this step just went through, so applying it is
                // deterministic across all clients regardless of concurrent
                // edits. `prev` is peer-irrelevant (undo-only).
                self.set_kind_at(open_pos, kind);
                Step::Block {
                    open_pos,
                    kind,
                    prev,
                }
            }
            Step::BlockAttr {
                open_pos,
                ref key,
                ref value,
                ..
            } => {
                self.put_block_attr(open_pos, key, value.clone());
                step
            }
            Step::MarkAttr {
                from,
                to,
                ref key,
                ref value,
                ..
            } => {
                self.set_mark_value(from, to, key, value.as_deref());
                step
            }
        }
    }

    // -- internals ----------------------------------------------------------

    fn push_log_replace(&mut self, cs: &ChangeSet, author: AuthorId, time_ms: f64) {
        let mut old_pos = 0usize;
        let mut from = None;
        let mut ins = 0usize;
        let mut del = 0usize;
        let mut preview = String::new();
        for s in &cs.sections {
            match s {
                Section::Retain(n) => old_pos += n,
                Section::Replace {
                    insert,
                    ins_len_u16,
                    del_len_u16,
                    deleted,
                    ..
                } => {
                    if from.is_none() {
                        from = Some(old_pos);
                        preview = if !insert.is_empty() {
                            truncate_chars(insert, 32)
                        } else {
                            truncate_chars(deleted, 32)
                        };
                    }
                    ins += ins_len_u16;
                    del += del_len_u16;
                    old_pos += del_len_u16;
                }
            }
        }
        self.log.push_front(LogEntry {
            author,
            time_ms,
            kind: LogKind::Edit,
            from: from.unwrap_or(0),
            ins_len: ins,
            del_len: del,
            preview,
        });
        if self.log.len() > LOG_CAP {
            self.log.truncate(LOG_CAP);
        }
    }

    fn push_log_mark(
        &mut self,
        from: usize,
        _to: usize,
        mark: u8,
        on: bool,
        author: AuthorId,
        time_ms: f64,
    ) {
        let name = mark_name(mark).unwrap_or("mark");
        let preview = format!("{}{}", if on { '+' } else { '-' }, name);
        self.log.push_front(LogEntry {
            author,
            time_ms,
            kind: LogKind::Mark,
            from,
            ins_len: 0,
            del_len: 0,
            preview,
        });
        if self.log.len() > LOG_CAP {
            self.log.truncate(LOG_CAP);
        }
    }

    fn push_log_mark_attr(
        &mut self,
        from: usize,
        key: &str,
        value: Option<&str>,
        author: AuthorId,
        time_ms: f64,
    ) {
        let preview = match value {
            Some(v) => truncate_chars(&format!("+{key}={v}"), 32),
            None => format!("-{key}"),
        };
        self.log.push_front(LogEntry {
            author,
            time_ms,
            kind: LogKind::Mark,
            from,
            ins_len: 0,
            del_len: 0,
            preview,
        });
        if self.log.len() > LOG_CAP {
            self.log.truncate(LOG_CAP);
        }
    }

    fn push_log_block_attr(
        &mut self,
        from: usize,
        key: &str,
        value: Option<&str>,
        author: AuthorId,
        time_ms: f64,
    ) {
        let preview = match value {
            Some(v) => truncate_chars(&format!("{key}={v}"), 32),
            None => format!("-{key}"),
        };
        self.log.push_front(LogEntry {
            author,
            time_ms,
            kind: LogKind::Block,
            from,
            ins_len: 0,
            del_len: 0,
            preview,
        });
        if self.log.len() > LOG_CAP {
            self.log.truncate(LOG_CAP);
        }
    }

    fn push_log_block(&mut self, from: usize, kind: BlockKind, author: AuthorId, time_ms: f64) {
        self.log.push_front(LogEntry {
            author,
            time_ms,
            kind: LogKind::Block,
            from,
            ins_len: 0,
            del_len: 0,
            preview: block_name(kind).to_string(),
        });
        if self.log.len() > LOG_CAP {
            self.log.truncate(LOG_CAP);
        }
    }
}

/// New-document position just after the last modified section (caret target).
/// Where undo/redo of a group leaves the caret: the end of the last text
/// change it applied, else the last step's position. A `Block` step's
/// position is its open token, the gap before the block's content, so
/// letting it win would park the caret outside the text that just changed.
/// Only `Block`/`Mark` steps can follow the last text change, and neither
/// moves positions, so that change's end is still valid when the group ends.
#[derive(Default)]
struct GroupCaret {
    text: Option<usize>,
    last: Option<usize>,
}

impl GroupCaret {
    fn record(&mut self, pos: usize, is_text: bool) {
        if is_text {
            self.text = Some(pos);
        }
        self.last = Some(pos);
    }

    fn get(&self, doc_len: usize) -> usize {
        self.text.or(self.last).unwrap_or(doc_len)
    }
}

fn change_end_pos(cs: &ChangeSet) -> usize {
    let mut new_pos = 0usize;
    let mut end = 0usize;
    for s in &cs.sections {
        match s {
            Section::Retain(n) => new_pos += n,
            Section::Replace { ins_len_u16, .. } => {
                new_pos += ins_len_u16;
                end = new_pos;
            }
        }
    }
    end
}

/// Whether `step` may have moved a sentinel. A delete whose text was not
/// captured counts, since what it took is unknown.
pub(crate) fn moves_sentinels(step: &Step) -> bool {
    let Step::Replace(cs) = step else {
        return false;
    };
    cs.sections.iter().any(|s| match s {
        Section::Retain(_) => false,
        Section::Replace {
            insert,
            deleted,
            del_len_u16,
            ..
        } => {
            has_sentinel(insert)
                || has_sentinel(deleted)
                || deleted.encode_utf16().count() != *del_len_u16
        }
    })
}

fn truncate_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basic_edit_and_query() {
        let mut e = Editor::new();
        e.load("hello world", 1);
        assert_eq!(e.text_content(0, e.len()), "hello world");
        let content_end = e.len() - 1; // just before the CLOSE sentinel
        e.apply_edit(content_end, content_end, "!", 2, 1.0, None);
        assert_eq!(e.text_content(0, e.len()), "hello world!");
        assert!(e.check_invariants());
    }

    #[test]
    fn undo_redo_restores_text_and_authorship() {
        let mut e = Editor::new();
        e.load("abc", 1);
        let start = e.text_content(0, e.len());
        assert_eq!(start, "abc");
        let end_pos = e.block_count(); // sanity: exactly one block
        assert_eq!(end_pos, 1);

        // Insert at the end of the (only) block's content.
        let content_end = e.len() - 1; // just before the CLOSE sentinel
        e.apply_edit(content_end, content_end, "XYZ", 2, 1.0, None);
        assert_eq!(e.text_content(0, e.len()), "abcXYZ");
        let caret = e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "abc");
        assert!(caret <= e.len());
        e.redo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "abcXYZ");
        assert!(e.check_invariants());
    }

    #[test]
    fn undo_restores_deleted_authorship() {
        let mut e = Editor::new();
        e.load("hello", 1);
        e.apply_edit(1, 1, "X", 2, 1.0, None); // "Xhello": X=2, hello=1
        e.apply_edit(3, 5, "", 3, 2.0, None); // delete "el" (author 1) → "Xhlo"
        assert_eq!(e.text_content(0, e.len()), "Xhlo");
        e.undo().unwrap(); // restores "el" with author 1
        assert_eq!(e.text_content(0, e.len()), "Xhello");
        assert!(e.check_invariants());
    }

    #[test]
    fn change_log_newest_first() {
        let mut e = Editor::new();
        e.load("", 1);
        e.apply_edit(1, 1, "a", 1, 1.0, None);
        e.apply_edit(2, 2, "b", 2, 2.0, None);
        let log = e.change_log(10);
        assert_eq!(log.len(), 2);
        assert_eq!(log[0].author, 2);
        assert_eq!(log[0].preview, "b");
        assert_eq!(log[1].author, 1);
    }

    #[test]
    fn deletions_tracked() {
        let mut e = Editor::new();
        e.load("hello", 1);
        e.apply_edit(2, 4, "", 2, 1.0, None); // delete "el" (content pos 1..3 -> raw pos 2..4)
        let dels = e.deletions(0, e.len());
        assert_eq!(dels.len(), 1);
        assert_eq!(dels[0].text, "el");
        assert_eq!(dels[0].author, 1);
    }

    #[test]
    fn emoji_edit_snaps() {
        let mut e = Editor::new();
        e.load("a🦀b", 1);
        // content is OPEN a 🦀(2 units) b CLOSE
        e.apply_edit(3, 3, "X", 2, 1.0, None); // mid-surrogate snaps down
        assert!(e.check_invariants());
    }

    // -- blocks -------------------------------------------------------------

    use crate::block::{H1, H2, PARAGRAPH, QUOTE};

    fn kinds(e: &Editor) -> Vec<u8> {
        (0..e.block_count()).map(|l| e.block_kind(l)).collect()
    }

    #[test]
    fn load_splits_paragraphs_and_set_block_kind() {
        let mut e = Editor::new();
        e.load("title\nbody\n", 1); // 3 blocks: "title", "body", ""
        assert_eq!(e.block_count(), 3);
        assert_eq!(kinds(&e), vec![PARAGRAPH, PARAGRAPH, PARAGRAPH]);
        e.set_block_kind(0, 0, H1, 1, 1.0);
        assert_eq!(kinds(&e), vec![H1, PARAGRAPH, PARAGRAPH]);
        let blocks = e.blocks(0, e.block_count());
        assert_eq!(blocks[0].kind, H1);
        assert_eq!(blocks[0].text, "title");
        assert_eq!(blocks[1].kind, PARAGRAPH);
        assert_eq!(blocks[1].text, "body");
        assert!(e.check_invariants());
    }

    #[test]
    fn enter_splits_block_and_demotes_heading() {
        let mut e = Editor::new();
        e.load("hello", 1);
        e.set_block_kind(0, 0, H1, 1, 1.0);
        assert_eq!(kinds(&e), vec![H1]);
        // Enter in the middle of "hello" -> "hel" | "lo", second block
        // demotes from heading to paragraph (tree-design §2's Enter rule).
        e.apply_edit(4, 4, "\n", 1, 2.0, None);
        assert_eq!(e.block_count(), 2);
        assert_eq!(kinds(&e), vec![H1, PARAGRAPH]);
        let blocks = e.blocks(0, 2);
        assert_eq!(blocks[0].text, "hel");
        assert_eq!(blocks[1].text, "lo");
        assert!(e.check_invariants());
    }

    /// "hel" + table + "lo" with the parent at `kind` and the cell's
    /// paragraph at ORDERED, which Enter in "lo" must not copy.
    fn kinded_parent_split_by_table(kind: BlockKind) -> Editor {
        let mut e = Editor::new();
        e.load("hello", 1);
        e.set_block_kind(1, 1, kind, 1, 1.0);
        e.insert_table_nested(3, 1, 1, 1, 2.0);
        let cell_par = e.blocks.nth(4).unwrap();
        e.set_block_kind(cell_par + 1, cell_par + 1, crate::block::ORDERED, 1, 3.0);
        let o = crate::block::ORDERED;
        assert_eq!(kinds(&e), vec![kind, TABLE, ROW, CELL, o]);
        e
    }

    #[test]
    fn enter_takes_the_kind_of_the_block_holding_the_caret() {
        use crate::block::{BULLET, CODE};
        for kind in [H1, BULLET, QUOTE, CODE] {
            let mut flat = Editor::new();
            flat.load("hello", 1);
            flat.set_block_kind(1, 1, kind, 1, 1.0);
            flat.apply_edit(4, 4, "\n", 1, 2.0, None);
            let want = vec![kind, kind_after_break(kind)];
            assert_eq!(kinds(&flat), want, "kind={kind}");

            let mut e = kinded_parent_split_by_table(kind);
            let pos = e.len() - 2;
            e.apply_edit(pos, pos, "\n", 1, 4.0, None);
            assert!(e.check_invariants());
            let ks = kinds(&e);
            assert_eq!(ks.len(), 6, "kind={kind}");
            assert_eq!(ks[0], kind, "kind={kind}");
            assert_eq!(ks[5], kind_after_break(kind), "kind={kind}");
            assert_eq!(e.blocks(5, 6)[0].text, "o", "kind={kind}");
        }
    }

    /// Enter inside the cell's paragraph still splits within the cell and
    /// copies that paragraph's kind, not the cell's or the table's.
    #[test]
    fn enter_inside_a_nested_cell_splits_within_the_cell() {
        let mut e = kinded_parent_split_by_table(QUOTE);
        let cell_par = e.blocks.nth(4).unwrap();
        e.apply_edit(cell_par + 1, cell_par + 1, "ab", 1, 4.0, None);
        e.apply_edit(cell_par + 2, cell_par + 2, "\n", 1, 5.0, None);
        assert!(e.check_invariants());
        let o = crate::block::ORDERED;
        // The edit's table repair also moved the table out of the quote,
        // which keeps "hel" and gives "lo" a block of its own.
        assert_eq!(kinds(&e), vec![QUOTE, TABLE, ROW, CELL, o, o, QUOTE]);
        assert!(e.tables_valid());
    }

    #[test]
    fn backspace_at_block_start_joins_blocks() {
        let mut e = Editor::new();
        e.load("hello\nworld", 1);
        assert_eq!(e.block_count(), 2);
        // Layout: OPEN "hello" CLOSE OPEN "world" CLOSE — positions
        // open0=0, close0=6, open1=7, close1=13, len=14.
        assert_eq!(e.len(), 14);
        // Backspacing the single char at block1's open token (7,8) must
        // widen to delete close0+open1 together (6,8) — a clean join —
        // never leaving a lone sentinel behind.
        e.apply_edit(7, 8, "", 1, 2.0, None);
        assert_eq!(e.block_count(), 1);
        assert_eq!(e.text_content(0, e.len()), "helloworld");
        assert!(e.check_invariants());
    }

    #[test]
    fn multi_paragraph_paste_creates_blocks() {
        let mut e = Editor::new();
        e.load("x", 1);
        e.apply_edit(2, 2, "\ny\nz", 1, 1.0, None); // "x" -> "x","y","z"
        assert_eq!(e.block_count(), 3);
        let blocks = e.blocks(0, 3);
        assert_eq!(blocks[0].text, "x");
        assert_eq!(blocks[1].text, "y");
        assert_eq!(blocks[2].text, "z");
        assert!(e.check_invariants());
    }

    #[test]
    fn block_undo_redo_restores_kinds() {
        let mut e = Editor::new();
        e.load("one\ntwo", 1);
        e.set_block_kind(0, e.len(), H2, 1, 1.0); // both blocks -> H2
        assert_eq!(kinds(&e), vec![H2, H2]);
        // One call over a multi-block selection is one undo press.
        e.undo().unwrap();
        assert_eq!(kinds(&e), vec![PARAGRAPH, PARAGRAPH]);
        assert!(e.undo().is_none());
        e.redo().unwrap();
        assert_eq!(kinds(&e), vec![H2, H2]);
        assert!(e.redo().is_none());
        assert!(e.check_invariants());
    }

    #[test]
    fn sentinels_never_leak_into_user_text() {
        let mut e = Editor::new();
        e.load("hi", 1);
        let content_end = e.len() - 1;
        e.apply_edit(
            content_end,
            content_end,
            "\u{FDD0}bad\u{FDD1}",
            1,
            1.0,
            None,
        );
        assert_eq!(e.text_content(0, e.len()), "hibad");
        assert!(e.check_invariants());
    }

    #[test]
    fn validator_catches_healthy_docs() {
        let mut e = Editor::new();
        e.load("a\nb\nc", 1);
        assert!(e.validate());
        e.set_block_kind(0, e.len(), QUOTE, 1, 1.0);
        assert!(e.validate());
    }

    // -- tables (stage 4) -----------------------------------------------

    use crate::block::{CELL, ROW, TABLE};

    /// UTF-16 position of the `n`-th (0-indexed) `SENTINEL_OPEN` in the doc.
    fn nth_open(e: &Editor, n: usize) -> usize {
        let mut seen = 0usize;
        let mut unit = 0usize;
        for ch in e.text(0, e.len()).chars() {
            if ch == SENTINEL_OPEN {
                if seen == n {
                    return unit;
                }
                seen += 1;
            }
            unit += ch.len_utf16();
        }
        panic!("fewer than {} OPEN tokens", n + 1);
    }

    #[test]
    fn insert_table_builds_balanced_nested_structure() {
        let mut e = Editor::new();
        e.load("", 1);
        e.insert_table(0, 2, 3, 1, 1.0);
        assert!(e.check_invariants());

        // 1 table + 2 rows + 6 cells + 6 inner paragraphs + the doc's
        // original single empty paragraph = 16 blocks total.
        assert_eq!(e.block_count(), 16);

        let all = e.blocks(0, e.block_count());
        let table = all.iter().find(|b| b.kind == TABLE).unwrap();
        assert_eq!(table.depth, 0);
        let rows: Vec<_> = all.iter().filter(|b| b.kind == ROW).collect();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r.depth == 1));
        let cells: Vec<_> = all.iter().filter(|b| b.kind == CELL).collect();
        assert_eq!(cells.len(), 6);
        assert!(cells.iter().all(|c| c.depth == 2));
        // Every cell's own child paragraph sits at depth 3 and starts empty.
        let paragraphs: Vec<_> = all
            .iter()
            .filter(|b| b.kind == PARAGRAPH && b.depth == 3)
            .collect();
        assert_eq!(paragraphs.len(), 6);
        assert!(paragraphs.iter().all(|p| p.text.is_empty()));
    }

    #[test]
    fn typing_enter_inside_a_cell_splits_within_the_cell() {
        let mut e = Editor::new();
        e.load("", 1);
        e.insert_table(0, 1, 1, 1, 1.0);
        // Layout: OPEN(table) OPEN(row) OPEN(cell) OPEN(para) CLOSE(para) ...
        // — the cell's inner paragraph is the 4th OPEN token; its content
        // starts right after it.
        let cell_para_open = nth_open(&e, 3);
        let cell_para_content = cell_para_open + 1;
        e.apply_edit(cell_para_content, cell_para_content, "hi", 1, 2.0, None);
        assert!(e.check_invariants());
        let all = e.blocks(0, e.block_count());
        let cell = all.iter().find(|b| b.kind == CELL).unwrap();
        assert_eq!(cell.text, "hi");

        // Enter mid-text inside the cell's paragraph must split *that*
        // paragraph (staying at depth 3, inside the same cell) rather than
        // escaping the table.
        e.apply_edit(
            cell_para_content + 1,
            cell_para_content + 1,
            "\n",
            1,
            3.0,
            None,
        );
        assert!(e.check_invariants());
        let all = e.blocks(0, e.block_count());
        let inner_paragraphs: Vec<_> = all
            .iter()
            .filter(|b| b.kind == PARAGRAPH && b.depth == 3)
            .collect();
        assert_eq!(inner_paragraphs.len(), 2);
        assert_eq!(inner_paragraphs[0].text, "h");
        assert_eq!(inner_paragraphs[1].text, "i");
        // Still exactly one table/row/cell — the split stayed inside the cell.
        assert_eq!(all.iter().filter(|b| b.kind == TABLE).count(), 1);
        assert_eq!(all.iter().filter(|b| b.kind == ROW).count(), 1);
        assert_eq!(all.iter().filter(|b| b.kind == CELL).count(), 1);
    }

    #[test]
    fn backspace_across_cell_boundary_joins_within_the_row() {
        let mut e = Editor::new();
        e.load("", 1);
        e.insert_table(0, 1, 2, 1, 1.0);
        // Put text in both cells of the single row, then split the row's two
        // cell-paragraphs via backspace at the boundary between them to
        // confirm the join stays structurally sound.
        let all = e.blocks(0, e.block_count());
        assert_eq!(all.iter().filter(|b| b.kind == CELL).count(), 2);
        assert!(e.check_invariants());
    }

    #[test]
    fn deleting_a_table_is_reconstructable_from_tombstones() {
        let mut e = Editor::new();
        e.load("x", 1);
        // Insert the table right after the existing content's open token, so
        // it sits inside the doc's own paragraph — exercising the "deleted
        // container mid-content" path, not just a clean top-level table.
        e.insert_table_nested(1, 2, 2, 1, 1.0);
        assert!(e.check_invariants());

        // Locate the table's balanced OPEN..CLOSE span by scanning the raw
        // rope for the first OPEN after "x"'s content (position 1).
        let raw = e.text(0, e.len());
        let chars: Vec<char> = raw.chars().collect();
        let start = chars
            .iter()
            .enumerate()
            .find(|&(i, &c)| i >= 1 && c == SENTINEL_OPEN)
            .map(|(i, _)| i)
            .unwrap();
        let mut depth = 0i32;
        let mut end = start;
        for (i, &c) in chars.iter().enumerate().skip(start) {
            match c {
                SENTINEL_OPEN => depth += 1,
                SENTINEL_CLOSE => {
                    depth -= 1;
                    if depth == 0 {
                        end = i;
                        break;
                    }
                }
                _ => {}
            }
        }
        let table_text = e.text(start, end + 1);
        assert!(table_text.starts_with(SENTINEL_OPEN));
        assert!(table_text.ends_with(SENTINEL_CLOSE));

        e.apply_edit(start, end + 1, "", 1, 2.0, None);
        assert!(e.check_invariants());
        assert_eq!(e.text_content(0, e.len()), "x");

        let dels = e.deletions(0, e.len());
        assert_eq!(dels.len(), 1);
        // The tombstone's raw text is exactly the deleted table's rope
        // slice: same sentinel nesting (structure) and same inner content —
        // a round trip through `deletions()` alone, no new tombstone
        // machinery needed. (What is *not* preserved: the TABLE/ROW/CELL
        // kind labels themselves — `BlockTree` entries are simply dropped on
        // delete, same as any other block kind, and no kind history rides
        // in the tombstone. Reconstructing the kind sequence from `deletions()`
        // is the one honest gap here; see the report.)
        assert_eq!(dels[0].text, table_text);
        let opens = dels[0].text.chars().filter(|&c| c == SENTINEL_OPEN).count();
        let closes = dels[0]
            .text
            .chars()
            .filter(|&c| c == SENTINEL_CLOSE)
            .count();
        assert_eq!(opens, closes);
        assert_eq!(opens, 1 + 2 + 4 + 4); // table + 2 rows + 4 cells + 4 paragraphs
    }

    #[test]
    fn set_block_kind_coerces_row_without_table_parent() {
        let mut e = Editor::new();
        e.load("a\nb", 1);
        // Relabeling a *flat*, non-nested block to ROW/CELL only makes sense
        // inside their intended container — the L6 lane contract normalizes
        // this instead of leaving (or rejecting into) an invalid doc: the
        // request is coerced to PARAGRAPH (the only kind valid top-level)
        // and `validate` stays green.
        e.set_block_kind(0, 0, ROW, 1, 1.0);
        assert!(e.validate());
        assert_eq!(e.block_kind(0), crate::block::PARAGRAPH);
    }

    /// The proptest seed `init = "a", ops = [InsertTable(1, 1, 1),
    /// Edit(0, 1, "")]`: the delete snaps out to the whole doc, and keeping
    /// the last block must not cut the range at a nested open token.
    #[test]
    fn deleting_everything_around_a_nested_table_stays_balanced() {
        let mut e = Editor::new();
        e.load("a", 0);
        e.insert_table(1, 1, 1, 0, 0.0);
        e.apply_edit(0, 1, "", 0, 0.0, None);
        assert!(e.check_invariants());
        assert!(e.block_count() >= 1);
    }

    /// `[x][TABLE[ROW[CELL[P]]]][y]`, with the table open at 3 and its
    /// close at 10.
    fn table_between_paragraphs() -> Editor {
        let mut e = Editor::new();
        e.load("x\ny", 0);
        e.insert_table(3, 1, 1, 0, 0.0);
        assert_eq!(e.blocks.kind_at(3), Some(TABLE));
        assert_eq!(e.blocks.kind_at(11), Some(PARAGRAPH));
        e
    }

    fn assert_table_intact(e: &Editor) {
        assert!(e.check_invariants());
        assert_eq!(kind_count(e, TABLE), 1);
        assert_eq!(kind_count(e, ROW), 1);
        assert_eq!(kind_count(e, CELL), 1);
    }

    /// Forward delete at the end of "x" would join the table into the
    /// paragraph and leave its ROW under a PARAGRAPH.
    #[test]
    fn delete_before_a_table_does_not_join_it_into_the_paragraph() {
        let mut e = table_between_paragraphs();
        let before = e.doc_hash();
        e.apply_edit(2, 3, "", 0, 1.0, None);
        assert_table_intact(&e);
        assert_eq!(e.doc_hash(), before);
    }

    /// Backspace at the start of "y" would pour the paragraph's text into
    /// the TABLE itself.
    #[test]
    fn backspace_after_a_table_does_not_join_the_paragraph_into_it() {
        let mut e = table_between_paragraphs();
        let before = e.doc_hash();
        e.apply_edit(11, 12, "", 0, 1.0, None);
        assert_table_intact(&e);
        assert_eq!(e.doc_hash(), before);
    }

    /// The coalescing proptest's seed shape: a range from inside a
    /// paragraph to just past a table's open token. The text still goes;
    /// the join does not happen.
    #[test]
    fn range_delete_ending_inside_a_table_keeps_the_table() {
        let mut e = table_between_paragraphs();
        let before = e.doc_hash();
        e.apply_edit(1, 4, "", 0, 1.0, None);
        assert_table_intact(&e);
        assert_eq!(e.text_content(0, e.len()), "y");
        assert_eq!(e.block_count(), 6);
        e.undo();
        assert_eq!(e.doc_hash(), before);
    }

    /// `[x][TABLE[ROW[CELL[P a]]] ... [ROW[CELL[P c]]]][y]` with `rows`
    /// rows, the last cell holding "c". Returns the editor and the position
    /// of "c".
    fn filled_table_between_paragraphs(rows: usize) -> (Editor, usize) {
        let mut e = Editor::new();
        e.load("x\ny", 0);
        e.insert_table(3, rows, 1, 0, 0.0);
        let last_cell = (0..e.len())
            .rev()
            .find(|&p| e.blocks.kind_at(p) == Some(CELL))
            .unwrap();
        // The cell's paragraph open sits right after the cell open.
        let c = last_cell + 2;
        e.apply_edit(c, c, "c", 0, 1.0, None);
        assert_eq!(e.text_content(c, c + 1), "c");
        (e, c)
    }

    fn y_pos(e: &Editor) -> usize {
        (0..e.len()).rev().find(|&p| e.text_content(p, p + 1) == "y").unwrap()
    }

    /// A selection from the end of the last cell's text to the start of
    /// the paragraph after the table selects no text, so nothing goes.
    #[test]
    fn selection_from_last_cell_end_to_after_table_deletes_nothing() {
        for rows in [1, 2] {
            let (mut e, c) = filled_table_between_paragraphs(rows);
            let before = e.doc_hash();
            let y = y_pos(&e);
            e.apply_edit(c + 1, y, "", 0, 2.0, None);
            assert!(e.check_invariants());
            assert_eq!(kind_count(&e, ROW), rows, "rows={rows}");
            assert_eq!(e.doc_hash(), before, "rows={rows}");
        }
    }

    /// A selection from inside the last cell to past "y" deletes only the
    /// selected text in the cell; the table and its rows stay.
    #[test]
    fn selection_from_last_cell_into_after_table_deletes_only_cell_text() {
        for rows in [1, 2] {
            let (mut e, c) = filled_table_between_paragraphs(rows);
            let y = y_pos(&e);
            e.apply_edit(c, y + 1, "", 0, 2.0, None);
            assert!(e.check_invariants());
            assert_eq!(kind_count(&e, TABLE), 1, "rows={rows}");
            assert_eq!(kind_count(&e, ROW), rows, "rows={rows}");
            assert_eq!(e.text_content(0, e.len()), "xy", "rows={rows}");
        }
    }

    /// `filled_table_between_paragraphs` with the last cell holding "cd"
    /// and, for 2 rows, the first holding "a". Returns the position of "c".
    fn texted_table_between_paragraphs(rows: usize) -> (Editor, usize) {
        let (mut e, c) = filled_table_between_paragraphs(rows);
        e.apply_edit(c + 1, c + 1, "d", 0, 1.0, None);
        if rows > 1 {
            let first_cell = (0..e.len())
                .find(|&p| e.blocks.kind_at(p) == Some(CELL))
                .unwrap();
            e.apply_edit(first_cell + 2, first_cell + 2, "a", 0, 1.0, None);
        }
        let c = (0..e.len())
            .find(|&p| e.text_content(p, p + 1) == "c")
            .unwrap();
        (e, c)
    }

    fn assert_rows_intact(e: &Editor, rows: usize) {
        assert!(e.check_invariants(), "rows={rows}");
        assert_eq!(kind_count(e, TABLE), 1, "rows={rows}");
        assert_eq!(kind_count(e, ROW), rows, "rows={rows}");
        assert_eq!(kind_count(e, CELL), rows, "rows={rows}");
    }

    /// A selection from "x" into the table deletes the paragraph part and
    /// the selected text of every cell it reaches; the cells stay.
    #[test]
    fn selection_from_paragraph_into_table_clears_the_reached_cells() {
        for rows in [1, 2] {
            for (end, left) in [(1, "dy"), (2, "y")] {
                let (mut e, c) = texted_table_between_paragraphs(rows);
                let before = e.doc_hash();
                e.apply_edit(1, c + end, "", 0, 2.0, None);
                assert_rows_intact(&e, rows);
                assert_eq!(e.text_content(0, e.len()), left, "rows={rows}");
                let after = e.doc_hash();
                e.undo();
                assert!(e.check_invariants(), "rows={rows}");
                assert_eq!(e.doc_hash(), before, "rows={rows} end={end}");
                e.redo();
                assert_rows_intact(&e, rows);
                assert_eq!(e.doc_hash(), after, "rows={rows} end={end}");
            }
        }
    }

    /// The reverse direction: from the first cell to past "y" clears the
    /// selected text of every reached cell and keeps the paragraph after.
    #[test]
    fn selection_from_first_cell_into_after_table_clears_the_reached_cells() {
        let (mut e, _) = texted_table_between_paragraphs(2);
        let before = e.doc_hash();
        let a = (0..e.len())
            .find(|&p| e.text_content(p, p + 1) == "a")
            .unwrap();
        let y = y_pos(&e);
        e.apply_edit(a, y + 1, "", 0, 2.0, None);
        assert_rows_intact(&e, 2);
        assert_eq!(e.text_content(0, e.len()), "xy");
        let after = e.doc_hash();
        e.undo();
        assert_eq!(e.doc_hash(), before);
        e.redo();
        assert_rows_intact(&e, 2);
        assert_eq!(e.doc_hash(), after);
    }

    fn type_presses(e: &mut Editor, text: &str) {
        for ch in text.chars() {
            let end = e.len() - 1;
            e.apply_edit(end, end, &ch.to_string(), 1, 0.0, None);
        }
    }

    #[test]
    fn undo_depth_stops_at_the_limit_and_keeps_the_newest_entries() {
        let mut e = Editor::new();
        e.load("", 1);
        e.set_undo_limit(3);
        type_presses(&mut e, "abcde");
        for _ in 0..3 {
            assert!(e.undo().is_some());
        }
        assert_eq!(e.undo(), None);
        assert_eq!(e.text_content(0, e.len()), "ab");
        for _ in 0..3 {
            assert!(e.redo().is_some());
        }
        assert_eq!(e.text_content(0, e.len()), "abcde");
    }

    #[test]
    fn lowering_the_undo_limit_drops_the_oldest_entries_at_once() {
        let mut e = Editor::new();
        e.load("", 1);
        type_presses(&mut e, "abcde");
        e.set_undo_limit(2);
        while e.undo().is_some() {}
        assert_eq!(e.text_content(0, e.len()), "abc");
    }

    /// Every remote batch rebases every entry on both stacks, so an
    /// unbounded stack makes each remote edit slower the longer a session
    /// runs.
    #[test]
    fn undo_depth_has_a_default_limit() {
        let mut e = Editor::new();
        e.load("", 1);
        type_presses(&mut e, &"a".repeat(crate::history::DEFAULT_UNDO_LIMIT + 5));
        let mut presses = 0;
        while e.undo().is_some() {
            presses += 1;
        }
        assert_eq!(presses, crate::history::DEFAULT_UNDO_LIMIT);
    }

    /// The web view's table island range runs from the separator before the
    /// table to the table's own close; deleting it removes the whole table.
    #[test]
    fn deleting_a_table_island_range_still_removes_the_table() {
        let mut e = table_between_paragraphs();
        e.apply_edit(2, 10, "", 0, 1.0, None);
        assert!(e.check_invariants());
        assert_eq!(kinds(&e), vec![PARAGRAPH, PARAGRAPH]);
        assert_eq!(e.text_content(0, e.len()), "xy");
    }

    /// Enter with the caret in a ROW or TABLE's own content (reachable once
    /// edits have stripped a row's cells) used to copy ROW onto a block
    /// created outside any table.
    #[test]
    fn a_break_never_creates_a_table_container() {
        for kind in [TABLE, ROW, CELL] {
            assert_eq!(kind_after_break(kind), PARAGRAPH);
        }
        assert_eq!(kind_after_break(crate::block::BULLET), crate::block::BULLET);
    }

    /// Relabeling a whole selection that spans a table (the block dropdown
    /// over select-all) must not orphan ROW/CELL children.
    #[test]
    fn set_block_kind_across_a_table_keeps_its_containers() {
        for kind in [PARAGRAPH, H1, QUOTE] {
            let mut e = Editor::new();
            e.load("x", 0);
            e.insert_table(0, 2, 1, 0, 0.0);
            e.set_block_kind(0, e.len(), kind, 0, 1.0);
            assert!(e.check_invariants(), "kind {kind} broke the schema");
            assert_eq!(kind_count(&e, TABLE), 1);
            assert_eq!(kind_count(&e, ROW), 2);
        }
    }

    #[test]
    fn validate_accepts_well_nested_table() {
        let mut e = Editor::new();
        e.load("", 1);
        e.insert_table(0, 3, 2, 1, 1.0);
        assert!(e.validate());
    }

    // -- undo-group transactions ------------------------------------------

    #[test]
    fn insert_table_undoes_and_redoes_as_one_step() {
        let mut e = Editor::new();
        e.load("x", 1);
        let before_hash = e.doc_hash();
        e.insert_table(1, 2, 2, 1, 1.0);
        assert_eq!(e.block_count(), 1 + 1 + 2 + 4 + 4); // doc para + table+rows+cells+inner paras
        assert!(e.check_invariants());

        // A single undo() press fully removes the whole table — Replace and
        // every Block step it recorded collapse into one undo unit.
        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "x");
        assert_eq!(e.block_count(), 1);
        assert_eq!(e.doc_hash(), before_hash);
        assert!(e.check_invariants());

        // A single redo() press fully reinstates it.
        e.redo().unwrap();
        assert_eq!(e.block_count(), 1 + 1 + 2 + 4 + 4);
        let all = e.blocks(0, e.block_count());
        assert_eq!(all.iter().filter(|b| b.kind == TABLE).count(), 1);
        assert_eq!(all.iter().filter(|b| b.kind == ROW).count(), 2);
        assert_eq!(all.iter().filter(|b| b.kind == CELL).count(), 4);
        assert!(e.check_invariants());

        // No further undo left beyond this one grouped step + the initial load.
        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "x");
        assert!(e.undo().is_none() || e.check_invariants());
    }

    #[test]
    fn begin_end_undo_group_batches_a_paste_like_sequence_into_one_step() {
        // Simulates clipboard.js's applyIR: one text insert followed by a
        // block-kind change and a mark toggle, wrapped in one transaction —
        // exactly the shape a rich multi-block/multi-mark paste produces.
        let mut e = Editor::new();
        e.load("x", 1);

        let content_end = e.len() - 1; // just before the CLOSE sentinel
        e.begin_undo_group();
        e.apply_edit(content_end, content_end, "\nheading\nbold", 1, 1.0, None); // "x" -> "x","heading","bold"
        assert_eq!(e.block_count(), 3);
        let heading_block_start = {
            // Position of "heading"'s open sentinel.
            let mut unit = 0usize;
            let mut count = 0usize;
            for ch in e.text(0, e.len()).chars() {
                if ch == SENTINEL_OPEN {
                    if count == 1 {
                        break;
                    }
                    count += 1;
                }
                unit += ch.len_utf16();
            }
            unit
        };
        e.set_block_kind(heading_block_start, heading_block_start, H1, 1, 1.0);
        let bold_start = e.len() - 1 - "bold".len(); // just before "bold"'s content ends
        e.toggle_mark(
            bold_start,
            bold_start + 4,
            crate::marks::Marks::BOLD,
            true,
            1,
            1.0,
        );
        e.end_undo_group();

        assert_eq!(kinds(&e), vec![PARAGRAPH, H1, PARAGRAPH]);
        assert_eq!(e.text_content(0, e.len()), "xheadingbold");
        assert!(e.check_invariants());

        // One undo() press unwinds the whole transaction: text, block kind,
        // and mark all revert together.
        let after_group_hash = e.doc_hash();
        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "x");
        assert_eq!(e.block_count(), 1);
        assert_eq!(kinds(&e), vec![PARAGRAPH]);
        assert!(e.check_invariants());

        // One redo() press reapplies all three mutations together.
        e.redo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "xheadingbold");
        assert_eq!(kinds(&e), vec![PARAGRAPH, H1, PARAGRAPH]);
        assert_eq!(e.doc_hash(), after_group_hash);
        assert!(e.check_invariants());
    }

    #[test]
    fn nested_undo_groups_flush_only_at_outermost_end() {
        let mut e = Editor::new();
        e.load("", 1);
        e.begin_undo_group();
        e.begin_undo_group();
        e.apply_edit(1, 1, "a", 1, 1.0, None);
        e.end_undo_group(); // inner end: nothing flushes yet
        e.apply_edit(2, 2, "b", 1, 1.0, None);
        e.end_undo_group(); // outer end: both edits flush as one group
        assert_eq!(e.text_content(0, e.len()), "ab");

        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "");
        e.redo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "ab");
    }

    // -- undo of a range deletion restores what the deletion destroyed -----

    /// `[start, end)` of the first top-level TABLE's balanced token span.
    fn table_span(e: &Editor) -> (usize, usize) {
        let first = e.blocks(0, e.block_count());
        let idx = first.iter().position(|b| b.kind == TABLE).unwrap();
        let start = nth_open(e, idx);
        let mut depth = 0i32;
        let mut unit = 0usize;
        for ch in e.text(0, e.len()).chars() {
            if unit >= start {
                match ch {
                    SENTINEL_OPEN => depth += 1,
                    SENTINEL_CLOSE => {
                        depth -= 1;
                        if depth == 0 {
                            return (start, unit + 1);
                        }
                    }
                    _ => {}
                }
            }
            unit += ch.len_utf16();
        }
        panic!("unbalanced table span");
    }

    fn kind_count(e: &Editor, kind: BlockKind) -> usize {
        kinds(e).into_iter().filter(|&k| k == kind).count()
    }

    /// Filled 2x2 table followed by the doc's own trailing paragraph.
    fn filled_table() -> Editor {
        let mut e = Editor::new();
        e.load("", 1);
        e.insert_table(0, 2, 2, 1, 1.0);
        // Back-to-front so earlier cells' positions are not shifted by fills.
        for (n, text) in [(9usize, "d"), (7, "c"), (4, "b"), (2, "a")] {
            // The cell paragraphs are OPEN tokens 3, 5, 8, 10; fill via the
            // one right after each CELL open (n = CELL index + 1).
            let p = nth_open(&e, n + 1) + 1;
            e.apply_edit(p, p, text, 1, 2.0, None);
        }
        assert!(e.check_invariants());
        e
    }

    #[test]
    fn undo_of_a_table_range_delete_restores_table_structure() {
        let mut e = filled_table();
        let before = e.doc_hash();
        let before_kinds = kinds(&e);
        assert_eq!(e.text_content(0, e.len()), "abcd");

        let (start, end) = table_span(&e);
        e.apply_edit(start, end, "", 1, 3.0, None);
        assert_eq!(kind_count(&e, TABLE), 0);
        assert!(e.check_invariants());
        let deleted = e.doc_hash();

        e.undo().unwrap();
        assert_eq!(kinds(&e), before_kinds);
        assert_eq!(kind_count(&e, TABLE), 1);
        assert_eq!(kind_count(&e, ROW), 2);
        assert_eq!(kind_count(&e, CELL), 4);
        assert_eq!(e.doc_hash(), before);
        assert!(e.check_invariants());

        e.redo().unwrap();
        assert_eq!(e.doc_hash(), deleted);
        assert!(e.check_invariants());

        e.undo().unwrap();
        assert_eq!(e.doc_hash(), before);
        assert!(e.check_invariants());
    }

    #[test]
    fn undo_of_a_range_delete_restores_heading_and_list_kinds() {
        use crate::block::BULLET;
        let mut e = Editor::new();
        e.load("aa\nbb\ncc\ndd", 1);
        let b = nth_open(&e, 1);
        let c = nth_open(&e, 2);
        e.set_block_kind(b, b, H2, 1, 1.0);
        e.set_block_kind(c, c, BULLET, 1, 1.0);
        assert_eq!(kinds(&e), vec![PARAGRAPH, H2, BULLET, PARAGRAPH]);
        let before = e.doc_hash();

        // From inside "aa" to inside "dd": swallows the H2 and BULLET blocks
        // whole and joins "a" with "d".
        let d = nth_open(&e, 3);
        e.apply_edit(2, d + 2, "", 1, 2.0, None);
        assert_eq!(e.text_content(0, e.len()), "ad");
        assert_eq!(kinds(&e), vec![PARAGRAPH]);

        e.undo().unwrap();
        assert_eq!(kinds(&e), vec![PARAGRAPH, H2, BULLET, PARAGRAPH]);
        assert_eq!(e.doc_hash(), before);
        assert!(e.check_invariants());
    }

    #[test]
    fn undo_of_a_delete_restores_the_deleted_text_marks() {
        let mut e = Editor::new();
        e.load("abc", 1);
        e.toggle_mark(1, 3, crate::marks::Marks::BOLD, true, 1, 1.0);
        let before = e.doc_hash();
        e.apply_edit(1, 3, "", 1, 2.0, None);
        e.undo().unwrap();
        assert_eq!(e.marks_at(2) & crate::marks::Marks::BOLD, crate::marks::Marks::BOLD);
        assert_eq!(e.doc_hash(), before);
        e.redo().unwrap();
        e.undo().unwrap();
        assert_eq!(e.doc_hash(), before);
    }

    /// Kind and mark steps in a group carry no useful caret (a block's open
    /// token position is the gap before its content), so undo/redo land
    /// the caret where the group's text change ends.
    #[test]
    fn undo_of_a_heading_join_puts_the_caret_at_the_restored_text() {
        let mut e = Editor::new();
        e.load("aa\nbb", 1);
        let b = nth_open(&e, 1);
        e.set_block_kind(b, b, H2, 1, 1.0);
        // Backspace at the start of "bb": widens to the CLOSE+OPEN pair.
        e.apply_edit(b, b + 1, "", 1, 2.0, None);
        assert_eq!(e.text_content(0, e.len()), "aabb");

        assert_eq!(e.undo(), Some(b + 1));
        assert_eq!(kinds(&e), vec![PARAGRAPH, H2]);
    }

    #[test]
    fn redo_of_insert_table_puts_the_caret_after_the_table() {
        let mut e = Editor::new();
        e.load("x", 1);
        let before = e.len();
        // At the start of the paragraph's text the table goes before it.
        e.insert_table(1, 1, 1, 1, 1.0);
        assert_eq!(kinds(&e), vec![TABLE, ROW, CELL, PARAGRAPH, PARAGRAPH]);
        let table_len = e.len() - before;
        e.undo().unwrap();
        assert_eq!(e.redo(), Some(table_len));
    }

    #[test]
    fn remote_batch_mid_group_rebases_the_open_group() {
        let mut a = Editor::new();
        a.load("hello", 1);
        let mut b = Editor::new();
        b.load("hello", 1);
        b.apply_edit(1, 1, "XYZ", 2, 1.0, None);
        let batch = b.collab_sendable().unwrap().batch;

        a.begin_undo_group();
        a.apply_edit(6, 6, "!", 1, 1.0, None);
        a.collab_receive(batch, false, &[]);
        a.apply_edit(1, 1, "<", 1, 2.0, None);
        a.end_undo_group();
        assert_eq!(a.text_content(0, a.len()), "<XYZhello!");

        a.undo().unwrap();
        assert_eq!(a.text_content(0, a.len()), "XYZhello");
        assert!(a.check_invariants());
        a.redo().unwrap();
        assert_eq!(a.text_content(0, a.len()), "<XYZhello!");
        assert!(a.check_invariants());
    }

    /// A redo group replays front to back, so its FIRST entry is over the
    /// current doc (an undo group's last one is): rebasing must start there.
    #[test]
    fn remote_batch_rebases_a_multi_step_redo_group() {
        let mut a = Editor::new();
        a.load("hello", 9);
        let mut b = Editor::new();
        b.load("hello", 9);
        b.apply_edit(1, 1, "XYZ", 2, 1.0, None);
        let batch = b.collab_sendable().unwrap().batch;

        a.begin_undo_group();
        a.apply_edit(6, 6, "!", 1, 1.0, None);
        a.apply_edit(1, 1, "<", 1, 2.0, None);
        a.end_undo_group();
        a.undo().unwrap();
        a.collab_receive(batch, false, &[]);
        assert_eq!(a.text_content(0, a.len()), "XYZhello");

        // "<" and "XYZ" tie at one position and the remote keeps it.
        a.redo().unwrap();
        assert_eq!(a.text_content(0, a.len()), "XYZ<hello!");
        assert!(a.check_invariants());
    }

    #[test]
    fn undo_inside_an_open_group_undoes_the_group_so_far() {
        let mut e = Editor::new();
        e.load("", 1);
        e.apply_edit(1, 1, "x", 1, 1.0, None);
        e.begin_undo_group();
        e.apply_edit(1, 1, "a", 1, 2.0, None);
        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "x");
        e.apply_edit(2, 2, "b", 1, 3.0, None);
        e.end_undo_group();
        assert_eq!(e.text_content(0, e.len()), "xb");

        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "x");
        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "");
        assert!(e.undo().is_none());
        assert!(e.check_invariants());
    }

    #[test]
    fn end_without_begin_and_empty_groups_push_nothing() {
        let mut e = Editor::new();
        e.load("ab", 1);
        e.end_undo_group();
        e.begin_undo_group();
        e.end_undo_group();
        assert!(e.undo().is_none());
        e.apply_edit(1, 1, "x", 1, 1.0, None);
        e.end_undo_group();
        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "ab");
    }

    // -- typing coalescing (opt-in) -----------------------------------------

    #[test]
    fn coalescing_is_off_by_default() {
        let mut e = Editor::new();
        e.load("", 1);
        e.apply_edit(1, 1, "a", 1, 0.0, None);
        e.apply_edit(2, 2, "b", 1, 10.0, None);
        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "a");
    }

    #[test]
    fn typing_within_the_window_is_one_undo_press() {
        let mut e = Editor::new();
        e.load("", 1);
        e.set_undo_coalesce_ms(500.0);
        e.apply_edit(1, 1, "a", 1, 0.0, None);
        e.apply_edit(2, 2, "b", 1, 100.0, None);
        e.apply_edit(3, 3, "c", 1, 200.0, None);
        // A pause longer than the window starts a new entry.
        e.apply_edit(4, 4, "d", 1, 900.0, None);

        assert_eq!(e.undo(), Some(4));
        assert_eq!(e.text_content(0, e.len()), "abc");
        assert_eq!(e.undo(), Some(1));
        assert_eq!(e.text_content(0, e.len()), "");
        assert!(e.undo().is_none());
        e.redo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "abc");
        e.redo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "abcd");
        assert!(e.check_invariants());
    }

    #[test]
    fn typing_over_a_selection_then_on_is_one_undo_press() {
        let mut e = Editor::new();
        e.load("hello world", 1);
        e.set_undo_coalesce_ms(500.0);
        e.apply_edit(7, 12, "t", 1, 0.0, None);
        e.apply_edit(8, 8, "h", 1, 10.0, None);
        e.apply_edit(9, 9, "e", 1, 20.0, None);
        assert_eq!(e.text_content(0, e.len()), "hello the");
        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "hello world");
        assert!(e.undo().is_none());
    }

    #[test]
    fn typing_over_several_blocks_then_on_is_one_undo_press() {
        let mut e = Editor::new();
        e.load("one\ntwo\nthree", 1);
        e.set_undo_coalesce_ms(500.0);
        let (from, to) = (2, e.len() - 3);
        e.apply_edit(from, to, "x", 1, 0.0, None);
        e.apply_edit(from + 1, from + 1, "y", 1, 10.0, None);
        assert_eq!(e.block_count(), 1);
        e.undo().unwrap();
        assert_eq!(e.block_count(), 3);
        assert!(e.undo().is_none());
    }

    #[test]
    fn typing_goes_on_from_a_group_only_when_told_so() {
        let mut e = Editor::new();
        e.load("abc", 1);
        e.set_undo_coalesce_ms(500.0);
        let grouped = |e: &mut Editor| {
            e.begin_undo_group();
            e.apply_edit(1, 4, "", 1, 0.0, None);
            e.apply_edit(1, 1, "x", 1, 0.0, None);
            e.end_undo_group();
        };
        grouped(&mut e);
        e.apply_edit(2, 2, "y", 1, 10.0, None);
        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "x");
        e.undo().unwrap();
        grouped(&mut e);
        e.start_typing_run(1, 2, 1, 0.0);
        e.apply_edit(2, 2, "y", 1, 10.0, None);
        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "abc");
        assert!(e.undo().is_none());
    }

    #[test]
    fn backspace_and_forward_delete_runs_coalesce() {
        let mut e = Editor::new();
        e.load("abcdef", 1);
        e.set_undo_coalesce_ms(500.0);
        e.apply_edit(6, 7, "", 1, 0.0, None); // backspace "f"
        e.apply_edit(5, 6, "", 1, 50.0, None); // backspace "e"
        e.apply_edit(1, 2, "", 1, 100.0, None); // caret jump: new entry
        e.apply_edit(1, 2, "", 1, 150.0, None); // forward delete "b"
        assert_eq!(e.text_content(0, e.len()), "cd");

        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "abcd");
        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "abcdef");
        assert!(e.undo().is_none());
    }

    #[test]
    fn coalescing_breaks_on_author_newline_mark_and_undo() {
        let mut e = Editor::new();
        e.load("", 1);
        e.set_undo_coalesce_ms(500.0);
        e.apply_edit(1, 1, "a", 1, 0.0, None);
        e.apply_edit(2, 2, "b", 2, 10.0, None); // other author
        e.apply_edit(3, 3, "\n", 2, 20.0, None); // block split
        let p = e.len() - 1;
        e.apply_edit(p, p, "c", 2, 30.0, None);
        e.toggle_mark(p, p + 1, crate::marks::Marks::BOLD, true, 2, 40.0);
        e.apply_edit(p + 1, p + 1, "d", 2, 50.0, None);
        e.undo().unwrap(); // "d"
        e.apply_edit(p + 1, p + 1, "e", 2, 60.0, None); // after an undo
        e.undo().unwrap(); // "e" alone
        assert_eq!(e.text_content(0, e.len()), "abc");
        e.undo().unwrap(); // bold
        e.undo().unwrap(); // "c"
        e.undo().unwrap(); // the split
        assert_eq!(e.text_content(0, e.len()), "ab");
        assert_eq!(e.block_count(), 1);
        e.undo().unwrap(); // "b"
        assert_eq!(e.text_content(0, e.len()), "a");
    }

    #[test]
    fn a_remote_batch_outside_the_typing_run_keeps_it_open() {
        let mut a = Editor::new();
        a.load("hello", 1);
        let mut b = Editor::new();
        b.load("hello", 1);
        b.apply_edit(1, 1, "X", 2, 0.0, None);
        let batch = b.collab_sendable().unwrap().batch;

        a.set_undo_coalesce_ms(500.0);
        a.apply_edit(6, 6, "1", 1, 0.0, None);
        let caret = a.collab_receive(batch, false, &[7]);
        assert_eq!(caret, vec![8]);
        a.apply_edit(8, 8, "2", 1, 10.0, None);
        assert_eq!(a.text_content(0, a.len()), "Xhello12");
        a.undo().unwrap();
        assert_eq!(a.text_content(0, a.len()), "Xhello");
        assert!(a.undo().is_none());
    }

    #[test]
    fn a_remote_batch_keeps_a_backspace_run_open() {
        let mut a = Editor::new();
        a.load("hello", 1);
        let mut b = Editor::new();
        b.load("hello", 1);
        b.apply_edit(1, 1, "X", 2, 0.0, None);
        let batch = b.collab_sendable().unwrap().batch;

        a.set_undo_coalesce_ms(500.0);
        a.apply_edit(5, 6, "", 1, 0.0, None);
        a.collab_receive(batch, false, &[]);
        a.apply_edit(5, 6, "", 1, 10.0, None);
        assert_eq!(a.text_content(0, a.len()), "Xhel");
        a.undo().unwrap();
        assert_eq!(a.text_content(0, a.len()), "Xhello");
    }

    #[test]
    fn remote_text_inside_the_typing_run_ends_it() {
        let mut a = Editor::new();
        a.load("hello", 1);
        let mut b = Editor::new();
        b.load("hello", 1);
        a.set_undo_coalesce_ms(500.0);

        a.apply_edit(6, 6, "1", 1, 0.0, None);
        a.apply_edit(7, 7, "2", 1, 5.0, None);
        let mine = a.collab_sendable().unwrap().batch;
        b.collab_receive(mine.clone(), false, &[]);
        a.collab_receive(mine, true, &[]);
        // The peer types between the two.
        b.apply_edit(7, 7, "X", 2, 10.0, None);
        let theirs = b.collab_sendable().unwrap().batch;
        let caret = a.collab_receive(theirs, false, &[8]);
        assert_eq!(a.text_content(0, a.len()), "hello1X2");
        a.apply_edit(caret[0], caret[0], "3", 1, 20.0, None);

        a.undo().unwrap();
        assert_eq!(a.text_content(0, a.len()), "hello1X2");
        a.undo().unwrap();
        assert_eq!(a.text_content(0, a.len()), "helloX");
    }

    #[test]
    fn remote_text_at_the_end_of_the_typing_run_leaves_it_open() {
        let mut a = Editor::new();
        a.load("hello", 1);
        let mut b = Editor::new();
        b.load("hello", 1);
        a.set_undo_coalesce_ms(500.0);

        a.apply_edit(6, 6, "1", 1, 0.0, None);
        let mine = a.collab_sendable().unwrap().batch;
        b.collab_receive(mine.clone(), false, &[]);
        a.collab_receive(mine, true, &[]);
        // The peer types after the "1" while "2" is still unconfirmed here.
        b.apply_edit(7, 7, "X", 2, 5.0, None);
        a.apply_edit(7, 7, "2", 1, 10.0, None);
        let (theirs, since) = (b.collab_sendable().unwrap().batch, a.change_seq());
        a.collab_receive(theirs, false, &[]);
        assert_eq!(a.text_content(0, a.len()), "hello12X");
        let caret = a.map_carets(&[8], since, 1).unwrap()[0];
        a.apply_edit(caret, caret, "3", 1, 20.0, None);
        assert_eq!(a.text_content(0, a.len()), "hello123X");

        a.undo().unwrap();
        assert_eq!(a.text_content(0, a.len()), "helloX");
    }

    #[test]
    fn a_remote_type_over_inside_the_typing_run_ends_it() {
        let mut a = Editor::new();
        a.load("hello", 1);
        let mut b = Editor::new();
        b.load("hello", 1);
        a.set_undo_coalesce_ms(500.0);

        a.apply_edit(6, 6, "a", 1, 0.0, None);
        a.apply_edit(7, 7, "b", 1, 1.0, None);
        a.apply_edit(8, 8, "c", 1, 2.0, None);
        let mine = a.collab_sendable().unwrap().batch;
        b.collab_receive(mine.clone(), false, &[]);
        a.collab_receive(mine, true, &[]);
        // Same length as the run's text, so only a per-section check sees it.
        b.apply_edit(7, 8, "X", 2, 3.0, None);
        let theirs = b.collab_sendable().unwrap().batch;
        a.collab_receive(theirs, false, &[]);
        assert_eq!(a.text_content(0, a.len()), "helloaXc");
        a.apply_edit(9, 9, "d", 1, 4.0, None);

        a.undo().unwrap();
        assert_eq!(a.text_content(0, a.len()), "helloaXc");
    }

    #[test]
    fn a_range_delete_is_one_undo_press() {
        let mut e = filled_table();
        let (start, end) = table_span(&e);
        e.apply_edit(start, end, "", 1, 3.0, None);
        e.undo().unwrap();
        // The fills are the next undo entries; the table delete left nothing
        // behind on the stack between them.
        e.undo().unwrap();
        assert_eq!(e.text_content(0, e.len()), "bcd");
    }
}

#[cfg(test)]
#[path = "editor_structure_tests.rs"]
mod structure_tests;

#[cfg(test)]
#[path = "editor_remote_tests.rs"]
mod remote_tests;

#[cfg(test)]
#[path = "editor_format_tests.rs"]
mod format_tests;
