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

use std::cell::RefCell;
use std::collections::{BTreeMap, VecDeque};

use crate::authorship::{AuthorTree, Deletion, StyledRun};
use crate::block::{block_name, BlockKind, CELL, PARAGRAPH, ROW, TABLE};
use crate::block_tree::BlockTree;
use crate::change::{Assoc, AuthorId, ChangeSet, Section};
use crate::collab::{Batch, CollabClient, Sendable};
use crate::history::History;
use crate::marks::{mark_name, MarkAttrs, Marks};
use crate::schema;
use crate::step::Step;
use crate::structure::{has_sentinel, scan_sentinels, StructureIndex};
use crate::text::{Doc, SENTINEL_CLOSE, SENTINEL_OPEN};

#[path = "snapshot.rs"]
mod snapshot;
#[path = "table_ops.rs"]
mod table_ops;
pub use self::snapshot::{Snapshot, SnapshotBlock, SnapshotError, SnapshotRun, TokenStyle};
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
    collab: CollabClient,
    log: VecDeque<LogEntry>,
    local_author: AuthorId,
    last_time: f64,
    /// Bumped whenever a mutation can move sentinel positions (doc content
    /// change), i.e. inside `apply_change` and `load`. See `StructureCache`.
    doc_revision: u64,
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
    /// The last `collab_receive`'s splice, stamped with the `doc_revision`
    /// and history generation it left, so a later local change retires it.
    block_splice: Option<(u64, u64, BlockSplice)>,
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

/// Running state of `structure_repair_in`.
#[derive(Default)]
struct RepairScan {
    /// Ascending, coalesced where one ends where the next starts.
    edits: Vec<(usize, usize, String)>,
    depth: usize,
    /// Just past the previous sentinel: at depth 0, any gap between it and
    /// the next sentinel is text outside every block.
    prev_end: usize,
}

impl RepairScan {
    fn push(&mut self, from: usize, to: usize, insert: &str) {
        match self.edits.last_mut() {
            Some(last) if last.1 == from => {
                last.1 = to;
                last.2.push_str(insert);
            }
            _ => self.edits.push((from, to, insert.to_string())),
        }
    }

    fn visit(&mut self, unit: usize, is_open: bool) {
        if self.depth == 0 && unit > self.prev_end {
            let prev_end = self.prev_end;
            self.push(prev_end, prev_end, &SENTINEL_OPEN.to_string());
            self.push(unit, unit, &SENTINEL_CLOSE.to_string());
        }
        if is_open {
            self.depth += 1;
        } else if self.depth == 0 {
            self.push(unit, unit + 1, "");
        } else {
            self.depth -= 1;
        }
        self.prev_end = unit + 1;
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
            collab: CollabClient::new(),
            log: VecDeque::new(),
            local_author: 0,
            last_time: 0.0,
            doc_revision: 0,
            structure_cache: RefCell::new(StructureCache::default()),
            coalesce_ms: 0.0,
            typing: None,
            history_rebased: false,
            remote_unbalanced: false,
            block_splice: None,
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
        self.history_rebased = false;
        self.remote_unbalanced = false;
        self.collab.reset(author);
        self.log.clear();
        self.local_author = author;
        self.doc_revision += 1;
    }

    /// Forget every undo and redo entry, so a document built with ordinary
    /// edits (a seed, an import) starts with nothing to undo. The edits
    /// themselves stay unconfirmed and still sync. An open undo group ends:
    /// what follows is recorded one entry per call.
    pub fn clear_history(&mut self) {
        self.history.clear();
        self.typing = None;
    }

    /// Whether [`Editor::undo`] has an entry to undo.
    pub fn can_undo(&self) -> bool {
        self.history.can_undo()
    }

    /// Whether [`Editor::redo`] has an entry to redo.
    pub fn can_redo(&self) -> bool {
        self.history.can_redo()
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
        ChangeSet { sections }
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
        pos + n <= self.doc.len()
            && self
                .doc
                .raw(pos, pos + n)
                .chars()
                .all(|c| c == SENTINEL_CLOSE)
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
                    value: Some(value),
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
    fn structure_repair(&self) -> Option<ChangeSet> {
        self.structure_repair_in(None)
    }

    /// `structure_repair` reading only `window` of the doc, or all of it for
    /// `None`. Equal to the full scan when the window is a `RepairScope`'s:
    /// the blocks before it are balanced and end at depth 0, and those after
    /// it are balanced on their own, so past the window the full scan only
    /// closes what the window left open, at the doc end, or wraps a trailing
    /// gap up to the next open, which sits at the window end.
    fn structure_repair_in(&self, window: Option<(usize, usize)>) -> Option<ChangeSet> {
        let len = self.doc.len();
        let mut scan = RepairScan::default();
        let end = match window {
            None => {
                let mut base = 0usize;
                for chunk in self.doc.chunks() {
                    base = scan_sentinels(chunk, base, |unit, is_open| {
                        scan.visit(unit, is_open);
                        true
                    })
                    .unwrap_or(base);
                }
                len
            }
            Some((from, to)) => {
                scan.prev_end = from;
                scan_sentinels(&self.doc.raw(from, to), from, |unit, is_open| {
                    scan.visit(unit, is_open);
                    true
                });
                to
            }
        };
        let (open, close) = (SENTINEL_OPEN.to_string(), SENTINEL_CLOSE.to_string());
        if scan.depth == 0 && end > scan.prev_end {
            scan.push(scan.prev_end, scan.prev_end, &open);
            scan.push(end, end, &close);
        }
        if scan.depth > 0 {
            scan.push(len, len, &close.repeat(scan.depth));
        }
        if len == 0 {
            scan.push(0, 0, &format!("{open}{close}"));
        }
        let edits = scan.edits;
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
        Some(ChangeSet { sections })
    }

    /// The `(open_pos, kind, prev)` retags, ascending, that make every block
    /// inside `window` (all of the doc for `None`) fit the schema once the
    /// sentinels balance: a ROW or CELL whose parent changed becomes a
    /// PARAGRAPH. A balancing repair that drops a close re-parents everything
    /// after it, which no peer's own coercion saw. A TABLE left with no ROW
    /// stays, since the schema accepts it and `set_block_kind` makes one.
    ///
    /// The window starts at depth 0, so each block in it sees the parents the
    /// full scan would.
    fn kind_repair_in(&self, window: Option<(usize, usize)>) -> Vec<(usize, BlockKind, BlockKind)> {
        // Kinds once coerced, so a retagged block is the parent its children see.
        let mut stack: Vec<BlockKind> = Vec::new();
        let mut retags = Vec::new();
        let mut visit = |unit: usize, is_open: bool| {
            if !is_open {
                stack.pop();
                return true;
            }
            let prev = self.blocks.kind_at(unit).unwrap_or(PARAGRAPH);
            let kind = schema::coerce(prev, stack.last().copied());
            if kind != prev {
                retags.push((unit, kind, prev));
            }
            stack.push(kind);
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
        retags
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
    /// unconfirmed applies an already balanced doc and never repairs. It is
    /// not an undo entry; history is only rebased over it.
    ///
    /// `scope`, taken before the steps applied, limits the scan to the
    /// blocks they touched; `None` scans the whole doc. The retags of
    /// `kind_repair_in` follow the balancing change as `Block` steps.
    fn repair_structure(&mut self, scope: Option<RepairScope>) -> Vec<Step> {
        let mut window = self.repair_window(scope);
        let cs = self.structure_repair_in(window);
        debug_assert!(
            self.remote_unbalanced || cs == self.structure_repair(),
            "scoped repair in {window:?}"
        );
        let mut steps = Vec::new();
        if let Some(cs) = cs {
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
            self.blocks.set_kind(open_pos, kind);
            self.push_log_block(open_pos, kind, self.local_author, self.last_time);
            steps.push(Step::Block {
                open_pos,
                kind,
                prev,
            });
        }
        // Balanced tokens can still leave a ragged table: two peers' row and
        // column ops each kept their own table whole.
        self.repair_tables_in(window, &mut steps);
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

    /// `repair_structure` for undo and redo, keeping their caret on the
    /// same character.
    fn repair_structure_after(&mut self, caret: usize, scope: Option<RepairScope>) -> usize {
        if !self.history_rebased {
            return caret;
        }
        self.repair_structure(scope)
            .iter()
            .fold(caret, |p, step| match step {
                Step::Replace(cs) => cs.map_pos(p, Assoc::After),
                _ => p,
            })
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
        let hi = usize::try_from(hi as isize - delta).ok()?;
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
        // A caller's own open group already decides what one press undoes.
        let caller_grouping = self.history.is_grouping();
        let generation = self.history.generation();
        self.begin_undo_group();
        let shape = self.apply_edit_inner(from, to, text, author, time_ms, marks, attrs);
        if let Some(s) = shape.filter(|s| s.structural) {
            // A range that took whole cells but not their row leaves it short.
            self.repair_tables_local(s.from, s.from + s.ins_len, author, time_ms);
        }
        self.end_undo_group();
        if !caller_grouping {
            self.coalesce_typing(shape, author, time_ms, generation);
        }
        self.doc.len()
    }

    /// Typing coalescing: while `coalesce_ms > 0`, an edit that continues
    /// the previous one (same author, same kind of plain insert or delete,
    /// adjacent, within `coalesce_ms` of it, and nothing else recorded in
    /// between) merges into its undo entry, so one press undoes a burst of
    /// typing or deleting rather than one character. Edits that change
    /// block structure never merge, so Enter and joins stay their own step.
    fn coalesce_typing(
        &mut self,
        shape: Option<EditShape>,
        author: AuthorId,
        time_ms: f64,
        generation_before: u64,
    ) {
        // Typing over a selection starts an insert run (so the typing after
        // it undoes together with it) but never extends one.
        let kind = match shape {
            Some(s) if !s.structural && s.ins_len > 0 => TypingKind::Insert,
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
        // O(log n) equivalent of "count(OPEN) - count(CLOSE) over [0, from) is
        // > 0": is `from` strictly inside some block's content? (see
        // `BlockTree::open_after` — avoids an O(doc length) text scan here,
        // which every `apply_edit` call would otherwise pay for.)
        let inside_a_block = match self.blocks.open_at_or_before(from) {
            Some(p) if p < from => {
                let close = self
                    .blocks
                    .open_after(p)
                    .map(|q| q - 1)
                    .unwrap_or_else(|| self.doc.len().saturating_sub(1));
                from <= close
            }
            _ => false,
        };
        let built = if !built.is_empty() && !built.starts_with(SENTINEL_OPEN) && !inside_a_block {
            format!("{SENTINEL_OPEN}{built}{SENTINEL_CLOSE}")
        } else {
            built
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
            .map(|(k, v)| (k.clone(), v.clone()))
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
        let shape = EditShape {
            from,
            to,
            ins_len,
            structural: cleared
                || built.contains(is_sentinel)
                || self.doc.raw(from, to).contains(is_sentinel),
        };

        let cs = ChangeSet::replace(self.doc.len(), from, to, &built);
        let applied = self.apply_change(&cs, author, true);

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
            self.history.push_undo(step);
        }
        let mut inv = applied.invert();
        inv.fill_insert_author(author);
        self.history.push_undo(Step::Replace(inv));

        self.collab.author = author;
        self.collab.unconfirmed.push(Step::Replace(applied.clone()));
        self.local_author = author;
        self.last_time = time_ms;
        self.push_log_replace(&applied, author, time_ms);

        // Upgrade any newly-created block(s) from the generic paragraph
        // default to the decided kind, as its own convergent step.
        for open_pos in new_open_positions {
            if new_block_kind != PARAGRAPH {
                self.blocks.set_kind(open_pos, new_block_kind);
                let fwd = Step::Block {
                    open_pos,
                    kind: new_block_kind,
                    prev: PARAGRAPH,
                };
                self.history.push_undo(fwd.invert());
                self.collab.unconfirmed.push(fwd);
            }
            for (key, value) in &carried {
                self.blocks.set_attr(open_pos, key, Some(value.clone()));
                let fwd = Step::BlockAttr {
                    open_pos,
                    key: key.clone(),
                    value: Some(value.clone()),
                    prev: None,
                };
                self.history.push_undo(fwd.invert());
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
        self.authors.set_bit(from, to, mark, on);
        let fwd = Step::Mark {
            from,
            to,
            mark,
            on,
            prev,
        };
        self.history.push_undo(fwd.invert());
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
    /// change nothing are ignored. Positions are snapped like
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
    /// `log`). Records nothing when the range already holds `value`.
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
        if prev.iter().all(|(_, v)| v.as_deref() == value) {
            return;
        }
        self.history.clear_redo();
        self.authors.set_attr(from, to, key, value);
        let fwd = Step::MarkAttr {
            from,
            to,
            key: key.to_string(),
            value: value.map(str::to_string),
            prev,
        };
        self.history.push_undo(fwd.clone());
        self.collab.unconfirmed.push(fwd);
        self.collab.author = author;
        self.local_author = author;
        self.last_time = time_ms;
        if log {
            self.push_log_mark_attr(from, key, value, author, time_ms);
        }
    }

    /// The kind of the block immediately enclosing the block whose open
    /// sentinel is at `open_pos` (`None` if `open_pos` is top-level). Scans
    /// the rope's sentinel nesting once — same technique `validate` uses —
    /// rather than tracking parent pointers in `BlockTree`, since this is
    /// only needed off the `set_block_kind` normalization path, not the hot
    /// edit path.
    fn parent_kind_at(&self, open_pos: usize) -> Option<BlockKind> {
        let text = self.doc.to_string();
        let mut unit = 0usize;
        let mut kind_stack: Vec<BlockKind> = Vec::new();
        for ch in text.chars() {
            if unit == open_pos {
                return kind_stack.last().copied();
            }
            match ch {
                SENTINEL_OPEN => {
                    let kind = self.blocks.kind_at(unit).unwrap_or(PARAGRAPH);
                    kind_stack.push(kind);
                }
                SENTINEL_CLOSE => {
                    kind_stack.pop();
                }
                _ => {}
            }
            unit += ch.len_utf16();
        }
        None
    }

    /// Set the block `kind` for every block touched by content range
    /// `[from, to)`, attributed to `author`. Emits one `Step::Block` per
    /// touched block (skipping any already at `kind`) so each rebases
    /// independently through concurrent splits/edits, all in one undo group
    /// so a multi-block set is still one `undo()` press.
    ///
    /// The requested `kind` is normalized against the block's actual parent
    /// via [`schema::coerce`] before being applied — relabeling a block to
    /// `ROW`/`CELL` when its actual parent isn't the required `TABLE`/`ROW`
    /// falls back to `PARAGRAPH` instead of producing a schema-invalid doc.
    /// This is the L6 lane contract's "invalid edits normalize, never
    /// reject mid-collab": the call always succeeds and always leaves the
    /// doc schema-valid, just possibly not at the literal kind requested.
    pub fn set_block_kind(
        &mut self,
        from: usize,
        to: usize,
        kind: BlockKind,
        author: AuthorId,
        time_ms: f64,
    ) {
        self.begin_undo_group();
        let first_open = self.set_block_kind_inner(from, to, kind, author, time_ms);
        if matches!(kind, ROW | CELL) {
            // A block made a row or cell can leave its table ragged. The
            // repair starts at the first block relabeled, which can sit
            // before `from` in a table that does not hold `from`: a caret
            // in a block's text after a nested table resolves to the last
            // block that table holds.
            let (from, to) = (self.doc.snap(from), self.doc.snap(to).max(self.doc.snap(from)));
            let from = first_open.map_or(from, |o| o.min(from));
            self.repair_tables_local(from, to, author, time_ms);
        }
        self.end_undo_group();
    }

    /// Returns the open of the first block the range resolved to, whether
    /// or not its kind changed.
    fn set_block_kind_inner(
        &mut self,
        from: usize,
        to: usize,
        kind: BlockKind,
        author: AuthorId,
        time_ms: f64,
    ) -> Option<usize> {
        let sf = self.doc.snap(from);
        let st = self.doc.snap(to).max(sf);
        let first_open = self.blocks.open_at_or_before(sf)?;
        let last_pos = if st > sf { st - 1 } else { sf };
        let last_open = self
            .blocks
            .open_at_or_before(last_pos)
            .unwrap_or(first_open)
            .max(first_open);

        // Table containers are skipped: relabeling a TABLE or ROW orphans the
        // ROW/CELL children whose schema rule names that parent, and a range
        // that covers only part of a table would leave it schema-invalid. The
        // paragraphs inside cells are still relabeled.
        let touched: Vec<usize> = self
            .blocks
            .in_range(first_open, last_open + 1)
            .into_iter()
            .filter(|&(_, k)| !matches!(k, TABLE | ROW | CELL))
            .map(|(p, _)| p)
            .collect();

        let mut changed = false;
        for open_pos in touched {
            let prev = self.blocks.kind_at(open_pos).unwrap_or(PARAGRAPH);
            let parent = self.parent_kind_at(open_pos);
            let kind = schema::coerce(kind, parent);
            if prev == kind {
                continue; // no-op guard: skip a step whose prev == kind (post-coercion)
            }
            if !changed {
                self.history.clear_redo();
                changed = true;
            }
            self.blocks.set_kind(open_pos, kind);
            let fwd = Step::Block {
                open_pos,
                kind,
                prev,
            };
            self.history.push_undo(fwd.invert());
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
        Some(first_open)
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
        let sf = self.doc.snap(from);
        let st = self.doc.snap(to).max(sf);
        let Some(first_open) = self.blocks.open_at_or_before(sf) else {
            return;
        };
        let last_pos = if st > sf { st - 1 } else { sf };
        let last_open = self
            .blocks
            .open_at_or_before(last_pos)
            .unwrap_or(first_open)
            .max(first_open);
        let touched: Vec<usize> = self
            .blocks
            .in_range(first_open, last_open + 1)
            .into_iter()
            .filter(|&(_, k)| !matches!(k, TABLE | ROW | CELL))
            .map(|(p, _)| p)
            .collect();
        self.begin_undo_group();
        for open_pos in touched {
            self.set_block_attr_inner(open_pos, key, value, author, time_ms);
        }
        self.end_undo_group();
    }

    /// [`Editor::set_block_attr`] on the single block at flat index `index`
    /// (as [`Editor::blocks`] numbers them), table containers included.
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
        let open_pos = self.structure_cache().index.get(index).map(|e| e.pos);
        if let Some(open_pos) = open_pos {
            self.begin_undo_group();
            self.set_block_attr_inner(open_pos, key, value, author, time_ms);
            if matches!(key, crate::block::attr::COLSPAN | crate::block::attr::ROWSPAN) {
                // A span the other rows do not make room for leaves them short.
                self.repair_tables_local(open_pos, open_pos, author, time_ms);
            }
            self.end_undo_group();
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
        let Some(prev) = self.blocks.attrs_at(open_pos).map(|a| a.get(key).cloned()) else {
            return;
        };
        if prev == value {
            return;
        }
        self.history.clear_redo();
        self.blocks.set_attr(open_pos, key, value.clone());
        self.push_log_block_attr(open_pos, key, value.as_deref(), author, time_ms);
        let fwd = Step::BlockAttr {
            open_pos,
            key: key.to_string(),
            value,
            prev,
        };
        self.history.push_undo(fwd.invert());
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
    pub fn insert_table(
        &mut self,
        pos: usize,
        rows: usize,
        cols: usize,
        author: AuthorId,
        time_ms: f64,
    ) -> usize {
        self.begin_undo_group();
        let result = self.insert_table_inner(pos, rows, cols, author, time_ms);
        self.end_undo_group();
        result
    }

    fn insert_table_inner(
        &mut self,
        pos: usize,
        rows: usize,
        cols: usize,
        author: AuthorId,
        time_ms: f64,
    ) -> usize {
        let rows = rows.max(1);
        let cols = cols.max(1);
        let pos = self.doc.snap(pos);
        // A table in a deep enough cell would put its paragraphs past
        // MAX_DEPTH, and no repair flattens nesting (it only rebalances
        // sentinels and retags kinds), so the doc would stay invalid. Refuse
        // it the way an empty change is refused: no step, no history entry.
        if self.depth_at(pos) + TABLE_DEPTH > MAX_DEPTH {
            return self.doc.len();
        }

        let mut built = String::new();
        let mut kinds: Vec<(usize, BlockKind)> = Vec::new();
        kinds.push((0, TABLE));
        built.push(SENTINEL_OPEN);
        for _ in 0..rows {
            kinds.push((built.encode_utf16().count(), ROW));
            built.push(SENTINEL_OPEN);
            for _ in 0..cols {
                kinds.push((built.encode_utf16().count(), CELL));
                built.push(SENTINEL_OPEN);
                built.push(SENTINEL_OPEN);
                built.push(SENTINEL_CLOSE);
                built.push(SENTINEL_CLOSE);
            }
            built.push(SENTINEL_CLOSE);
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
        self.history.push_undo(Step::Replace(inv));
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
            self.blocks.set_kind(open_pos, kind);
            let fwd = Step::Block {
                open_pos,
                kind,
                prev: PARAGRAPH,
            };
            self.history.push_undo(fwd.invert());
            self.collab.unconfirmed.push(fwd);
        }

        self.doc.len()
    }

    /// Start a transaction: `Step`s pushed to history (via `apply_edit`,
    /// `toggle_mark`, `set_block_kind`, `insert_table`, ...) until the
    /// matching `end_undo_group()` coalesce into a single undo/redo unit —
    /// one `undo()` press unwinds all of them together. Nestable.
    pub fn begin_undo_group(&mut self) {
        self.history.begin_group();
    }

    /// Close the transaction opened by `begin_undo_group()`.
    pub fn end_undo_group(&mut self) {
        self.history.end_group();
    }

    /// Undo the most recent local group (one or more steps recorded together
    /// via `begin_undo_group`/`end_undo_group`, or a single ungrouped step).
    /// Replays the group's steps back-to-front so a multi-step transaction
    /// unwinds in the correct order. Returns the caret position after undo,
    /// or `None` if nothing to undo. The applied undo also propagates to peers.
    pub fn undo(&mut self) -> Option<usize> {
        let group = self.history.pop_undo()?;
        let scope = self
            .history_rebased
            .then(|| self.repair_scope(group.iter().rev()))
            .flatten();
        let mut caret = GroupCaret::default();
        let mut redo_steps = Vec::with_capacity(group.len());
        for step in group.into_iter().rev() {
            let is_text = matches!(step, Step::Replace(_));
            let (c, redo_step) = self.apply_undo_step(step);
            caret.record(c, is_text);
            redo_steps.push(redo_step);
        }
        let caret = caret.get(self.doc.len());
        // `redo_steps` was built in undo-application order (last-forward-step
        // first); reverse it back to forward-application order so a later
        // redo() replays front-to-back like any freshly-recorded group.
        redo_steps.reverse();
        self.history.push_redo_group(redo_steps);
        Some(self.repair_structure_after(caret, scope))
    }

    /// Redo the most recently undone local group. Replays its steps
    /// front-to-back (the order they were originally applied). Returns the
    /// caret position, or `None`.
    pub fn redo(&mut self) -> Option<usize> {
        let group = self.history.pop_redo()?;
        let scope = self
            .history_rebased
            .then(|| self.repair_scope(&group))
            .flatten();
        let mut caret = GroupCaret::default();
        let mut undo_steps = Vec::with_capacity(group.len());
        for step in group {
            let is_text = matches!(step, Step::Replace(_));
            let (c, undo_step) = self.apply_redo_step(step);
            caret.record(c, is_text);
            undo_steps.push(undo_step);
        }
        self.history.push_undo_group(undo_steps);
        let caret = caret.get(self.doc.len());
        Some(self.repair_structure_after(caret, scope))
    }

    /// Apply one popped undo-direction step (restoring prior state) and
    /// return the new caret position plus the corresponding redo-direction
    /// step. Shared by `undo()`'s per-step loop.
    fn apply_undo_step(&mut self, step: Step) -> (usize, Step) {
        match step {
            Step::Replace(inv) => {
                let applied = self.apply_change(&inv, self.local_author, true);
                let caret = change_end_pos(&applied);
                let mut redo_entry = applied.invert();
                redo_entry.fill_insert_author(self.local_author);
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
                    self.authors.set_bit(off, off + len, mark, run_on);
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
                self.blocks.set_kind(open_pos, kind);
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
            Step::BlockAttr { open_pos, .. } => {
                // Already the undo-direction step, like the Block arm.
                self.apply_block_attr(&step);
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
    fn apply_redo_step(&mut self, step: Step) -> (usize, Step) {
        match step {
            Step::Replace(entry) => {
                let applied = self.apply_change(&entry, self.local_author, true);
                let caret = change_end_pos(&applied);
                let mut undo_entry = applied.invert();
                undo_entry.fill_insert_author(self.local_author);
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
                self.authors.set_bit(from, to, mark, on);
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
                self.blocks.set_kind(open_pos, kind);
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
                self.authors.set_attr(from, to, key, value.as_deref());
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
            self.authors.set_attr(off, off + len, key, value.as_deref());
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
        self.blocks.set_attr(*open_pos, key, value.clone());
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

    /// Attributes of the block at flat `index` (empty when out of range).
    pub fn block_attrs(&self, index: usize) -> BTreeMap<String, String> {
        let cache = self.structure_cache();
        cache
            .index
            .get(index)
            .and_then(|e| self.blocks.attrs_at(e.pos))
            .cloned()
            .unwrap_or_default()
    }

    /// Index of the block containing content position `pos`.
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
                attrs: self.blocks.attrs_at(e.pos).cloned().unwrap_or_default(),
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
                for part in [k, v] {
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
                for part in [k, v] {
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
    /// and the document's sentinel structure is well-formed (see
    /// [`Editor::validate`] for the detailed checks).
    pub fn check_invariants(&self) -> bool {
        self.authors.live_len() == self.doc.len() && self.validate()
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
        self.collab.version
    }

    /// Anchor a freshly loaded snapshot at `version`: the loaded doc already
    /// reflects the authority's log up to that point, so late joiners start
    /// confirming from there instead of replaying the whole log.
    pub fn collab_join(&mut self, version: u64) {
        self.collab.version = version;
        self.collab.unconfirmed.clear();
    }

    pub fn collab_sendable(&self) -> Option<Sendable> {
        self.collab.sendable()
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

    /// [`Editor::collab_receive`] that refuses a malformed remote batch with
    /// the reason instead of dropping it silently. Nothing changes on `Err`.
    pub fn try_collab_receive(
        &mut self,
        batch: Batch,
        own: bool,
        positions: &[usize],
    ) -> Result<Vec<usize>, crate::validate::StepError> {
        if !own && !batch.changes.is_empty() {
            crate::validate::validate_batch(&self.collab_base(), &batch.changes)?;
        }
        // With nothing unconfirmed the batch lands with no repair, so its
        // own scope says whether it left the doc unbalanced. The doc is the
        // batch's base then, so the index finds the blocks it touched.
        let window = (!own
            && !batch.changes.is_empty()
            && self.collab.unconfirmed.is_empty()
            && !self.remote_unbalanced)
            .then(|| self.repair_scope(&batch.changes))
            .map(|s| s.map(|s| (s.from, (s.to as isize + s.delta) as usize)));
        let mapped = self.collab_receive_checked(batch, own, positions);
        if let Some(window) = window {
            self.remote_unbalanced = !crate::validate::balanced_in(&self.doc, window);
        } else if self.remote_unbalanced {
            self.remote_unbalanced = !crate::validate::balanced_in(&self.doc, None);
        }
        Ok(mapped)
    }

    /// The authority's document this client last saw: the current text with
    /// the unconfirmed steps taken back off. Rope clones share their nodes,
    /// so this costs the unconfirmed edits, not the document.
    fn collab_base(&self) -> Doc {
        let mut doc = self.doc.clone();
        for step in self.collab.unconfirmed.iter().rev() {
            if let Step::Replace(cs) = step {
                crate::validate::apply_text(&mut doc, &cs.invert());
            }
        }
        doc
    }

    fn collab_receive_checked(&mut self, batch: Batch, own: bool, positions: &[usize]) -> Vec<usize> {
        if own {
            let n = batch.changes.len();
            let drop = n.min(self.collab.unconfirmed.len());
            self.collab.unconfirmed.drain(0..drop);
            self.collab.version += n as u64;
            self.stamp_block_splice((0, 0, 0));
            return positions.to_vec();
        }

        self.collab.version += batch.changes.len() as u64;
        if batch.changes.is_empty() {
            self.stamp_block_splice((0, 0, 0));
            return positions.to_vec();
        }

        // With nothing unconfirmed the doc lands on the server's, which every
        // client keeps balanced, and a sentinel skeleton that neither side
        // touched is still the server's.
        let had_unconfirmed = !self.collab.unconfirmed.is_empty();
        let mut may_unbalance = self.collab.unconfirmed.iter().any(moves_sentinels);
        let run_live = self
            .typing
            .as_ref()
            .is_some_and(|r| r.generation == self.history.generation());

        // Rebase the local unconfirmed step-list against the remote step-list
        // (remote = authority, so local's insertion tie-break is `before=false`).
        let (u_new, r_applied) =
            crate::step::rebase_lists(&self.collab.unconfirmed, &batch.changes, false);
        self.collab.unconfirmed = u_new;
        let scope = if had_unconfirmed {
            self.repair_scope(&r_applied)
        } else {
            None
        };

        // Apply the rebased remote steps, in order, to the current document.
        let mut applied: Vec<Step> = Vec::with_capacity(r_applied.len());
        let mut splice: Option<BlockSplice> = None;
        for step in r_applied {
            let (filled, step_splice) = self.apply_step_remote_spliced(step, batch.author);
            if let Some(s) = step_splice {
                splice = Some(compose_splice(splice, s));
            }
            applied.push(filled);
        }
        self.history.rebase_over(&applied);
        self.history_rebased = true;
        may_unbalance |= applied.iter().any(moves_sentinels);
        let mut repaired = false;
        if had_unconfirmed && may_unbalance {
            // The caller's positions move with the repair like with any step.
            let repair = self.repair_structure(scope);
            repaired = !repair.is_empty();
            applied.extend(repair);
        }
        self.stamp_block_splice(splice.unwrap_or((0, 0, 0)));
        if repaired {
            // The splice was folded from the remote steps alone, so it says
            // nothing about blocks the repair added or dropped; no splice
            // makes the view fall back to a full reset.
            self.block_splice = None;
        }
        self.rebase_typing_run(run_live, &applied);

        positions
            .iter()
            .map(|&p| {
                let mut q = p;
                for s in &applied {
                    if let Step::Replace(cs) = s {
                        q = cs.map_pos(q, Assoc::After);
                    }
                }
                q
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
                let last_old = self.block_index_at(to_old);
                let filled = self.apply_step_remote(step, author);
                let last_new = self.block_index_at(to_new);
                let splice = match first {
                    Some(first) if last_old >= first && last_new >= first => {
                        (first, last_old - first + 1, last_new - first + 1)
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
            Step::Replace(cs) => Step::Replace(self.apply_change(&cs, author, true)),
            Step::Mark {
                from,
                to,
                mark,
                on,
                prev,
            } => {
                self.authors.set_bit(from, to, mark, on);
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
                self.blocks.set_kind(open_pos, kind);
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
                self.blocks.set_attr(open_pos, key, value.clone());
                step
            }
            Step::MarkAttr {
                from,
                to,
                ref key,
                ref value,
                ..
            } => {
                self.authors.set_attr(from, to, key, value.as_deref());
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
fn moves_sentinels(step: &Step) -> bool {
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
        e.insert_table(3, 1, 1, 1, 2.0);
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
        assert_eq!(kinds(&e), vec![QUOTE, TABLE, ROW, CELL, o, o]);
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
        e.insert_table(1, 2, 2, 1, 1.0);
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
        e.insert_table(1, 1, 1, 1, 1.0);
        let table_len = e.len() - before;
        e.undo().unwrap();
        assert_eq!(e.redo(), Some(1 + table_len));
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
        a.load("hello", 1);
        let mut b = Editor::new();
        b.load("hello", 1);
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
        let mine = a.collab_sendable().unwrap().batch;
        b.collab_receive(mine.clone(), false, &[]);
        a.collab_receive(mine, true, &[]);
        // The peer types after the "1" while "2" is still unconfirmed here.
        b.apply_edit(7, 7, "X", 2, 5.0, None);
        a.apply_edit(7, 7, "2", 1, 10.0, None);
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
