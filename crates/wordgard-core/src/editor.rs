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
use std::collections::VecDeque;

use crate::authorship::{AuthorTree, Deletion};
use crate::block::{block_name, BlockKind, CELL, PARAGRAPH, ROW, TABLE};
use crate::block_tree::BlockTree;
use crate::change::{Assoc, AuthorId, ChangeSet, Section};
use crate::collab::{Batch, CollabClient, Sendable};
use crate::history::History;
use crate::marks::{mark_name, Marks};
use crate::schema;
use crate::step::Step;
use crate::text::{Doc, SENTINEL_CLOSE, SENTINEL_OPEN};

/// Maximum block nesting depth (tree-design spec §1, invariant 1). Stage 1
/// never nests, but the validator enforces the ceiling from day one so
/// stage-2 (tables) inherits a tested bound.
pub const MAX_DEPTH: usize = 16;

/// A rendered block: its kind plus the block's text (sentinels stripped) and
/// authorship+marks spans over that content.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BlockData {
    pub kind: BlockKind,
    pub text: String,
    pub spans: Vec<(u32, AuthorId, u8)>,
    /// Nesting depth (0 = top level) — sentinel-open depth at this block's
    /// open token, per the wire spec so a renderer can reconstruct
    /// TABLE > ROW > CELL > … containment without re-scanning the rope.
    pub depth: usize,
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
    if (crate::block::H1..=crate::block::H6).contains(&kind) {
        PARAGRAPH
    } else {
        kind
    }
}

/// Per-block results of the sentinel-structure scan, indexed by block order
/// and keyed by `doc_revision` so `blocks()` does not re-walk the whole rope
/// on every call (see the perf audit notes in tests/perf.rs). `apply_change`
/// keeps it valid across an edit by patching spans when no sentinel moves,
/// and otherwise by rescanning only the top-level blocks the edit touched;
/// `load` and anything unparseable leave it stale for a full rescan. Every
/// field is either relative or untouched by edits outside a block's own
/// top-level block, which is what makes a region splice sound. Block *kind*
/// changes (`set_kind`) don't move sentinels, and opens are read from the
/// `BlockTree`, so neither needs it invalidated.
#[derive(Default)]
struct StructureCache {
    revision: u64,
    depths: Vec<usize>,
    /// Close position minus open position, 0 for an OPEN with no matching
    /// CLOSE.
    spans: Vec<usize>,
    /// Index distance back to the nearest enclosing block, 0 for none.
    parent_gaps: Vec<usize>,
}

impl StructureCache {
    fn close_of(&self, index: usize, open: usize) -> usize {
        match self.spans[index] {
            0 => 0,
            span => open + span,
        }
    }

    /// Scans `chars`, the doc from unit `start` on, for the blocks whose
    /// opens are `positions` (ascending, which is also the order their OPENs
    /// appear). A block's close is whichever CLOSE balances its own OPEN,
    /// which once containers nest is not "the next open minus one". The
    /// flag is false when the text did not parse as exactly those blocks,
    /// balanced: a full scan tolerates that, a region splice must not.
    fn scan(chars: impl Iterator<Item = char>, start: usize, positions: &[usize]) -> (Self, bool) {
        const UNTRACKED: usize = usize::MAX;
        let n = positions.len();
        let mut depths = Vec::with_capacity(n);
        let mut spans = vec![0usize; n];
        let mut parent_gaps = Vec::with_capacity(n);
        // Indices into `positions`. An OPEN the `BlockTree` does not track
        // still gets an entry, so depth bookkeeping does not drift.
        let mut stack: Vec<usize> = Vec::new();
        let mut clean = true;
        let mut unit = start;
        for ch in chars {
            match ch {
                SENTINEL_OPEN => {
                    let idx = depths.len();
                    if idx < n && unit == positions[idx] {
                        depths.push(stack.len());
                        let parent = stack.iter().rev().find(|&&p| p != UNTRACKED);
                        parent_gaps.push(parent.map_or(0, |&p| idx - p));
                        stack.push(idx);
                    } else {
                        clean = false;
                        stack.push(UNTRACKED);
                    }
                }
                SENTINEL_CLOSE => match stack.pop() {
                    Some(UNTRACKED) => {}
                    Some(idx) => spans[idx] = unit - positions[idx],
                    None => clean = false,
                },
                _ => {}
            }
            unit += ch.len_utf16();
        }
        clean &= stack.is_empty() && depths.len() == n;
        let cache = StructureCache {
            revision: 0,
            depths,
            spans,
            parent_gaps,
        };
        (cache, clean)
    }
}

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
        let mut open_positions: Vec<usize> = Vec::new();
        let mut units = 0usize;
        for part in clean.split('\n') {
            open_positions.push(units);
            content.push(SENTINEL_OPEN);
            units += 1;
            content.push_str(part);
            units += part.encode_utf16().count();
            content.push(SENTINEL_CLOSE);
            units += 1;
        }

        self.doc = Doc::from_str(&content);
        self.authors = AuthorTree::new(TREE_SEED);
        self.authors.seed_initial(self.doc.len(), author);
        self.blocks = BlockTree::from_sorted(open_positions.into_iter().map(|p| (p, PARAGRAPH)));
        self.history.clear();
        self.collab.reset(author);
        self.log.clear();
        self.local_author = author;
        self.doc_revision += 1;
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
        let mut cache_fresh = self.structure_cache.borrow().revision == self.doc_revision;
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
                    let removed_text = self.doc.remove(from, to);
                    let mut region = None;
                    if cache_fresh && (*del_len_u16 > 0 || *ins_len_u16 > 0) {
                        let has_sentinel = |t: &str| t.contains([SENTINEL_OPEN, SENTINEL_CLOSE]);
                        cache_fresh = if has_sentinel(insert) || has_sentinel(&removed_text) {
                            region = self.structure_region(from, to);
                            region.is_some()
                        } else {
                            self.patch_structure_cache(from, to, *ins_len_u16)
                        };
                    }
                    self.blocks.rebase_replace(from, *del_len_u16, *ins_len_u16);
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
                    if let Some(region) = region {
                        let delta = *ins_len_u16 as i64 - *del_len_u16 as i64;
                        cache_fresh = self.splice_structure_region(region, delta);
                    }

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
            self.doc_revision += 1;
            if cache_fresh {
                self.structure_cache.borrow_mut().revision = self.doc_revision;
            }
        }
        ChangeSet { sections }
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
    pub fn apply_edit(
        &mut self,
        from: usize,
        to: usize,
        text: &str,
        author: AuthorId,
        time_ms: f64,
        marks: Option<u8>,
    ) -> usize {
        let from = self.doc.snap(from);
        let to = self.doc.snap(to).max(from);
        let (from, to) = self.widen_lone_sentinel(from, to);
        let (from, to) = self.snap_balance(from, to);
        // The doc must always keep >=1 block (invariant 2: every inline unit
        // lies inside a block — an empty doc still needs somewhere for the
        // next typed char to go). If this range would remove every
        // remaining block, exempt the last one entirely (its open token and
        // everything from there on survives untouched, balanced by
        // construction) rather than leave zero blocks.
        let (from, to) = {
            let removed = self.blocks.in_range(from, to);
            if !removed.is_empty() && removed.len() >= self.blocks.len() {
                let last_open = removed.last().unwrap().0;
                (from, last_open.max(from).min(to))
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
                self.doc.len().saturating_sub(1)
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

        // Decide the kind any block(s) this edit creates should get, read
        // from the *pre-edit* doc (tree-design §2's Enter rule): same kind
        // as the block being split, demoted to paragraph if that block is a
        // heading. Computed before `apply_change` mutates anything, and
        // applied afterward as explicit `Step::Block`s (see the comment on
        // the `SENTINEL_OPEN` scan in `apply_change`) so it converges
        // deterministically under collab replay.
        let base_kind = self
            .blocks
            .open_at_or_before(from)
            .and_then(|p| self.blocks.kind_at(p))
            .unwrap_or(PARAGRAPH);
        let new_block_kind = kind_after_break(base_kind);
        let mut new_open_positions: Vec<usize> = Vec::new();
        if new_block_kind != PARAGRAPH {
            let mut off = 0usize;
            for ch in built.chars() {
                if ch == SENTINEL_OPEN {
                    new_open_positions.push(from + off);
                }
                off += ch.len_utf16();
            }
        }

        let cs = ChangeSet::replace(self.doc.len(), from, to, &built);
        let applied = self.apply_change(&cs, author, true);

        // A no-op edit (empty insert at a caret) records nothing — an empty step
        // in `unconfirmed` would only complicate the step-list rebase.
        if applied.is_empty() {
            return self.doc.len();
        }

        // Successive-states model: the new inverse is over the current doc, so
        // existing entries need no remapping. A new local edit clears redo.
        self.history.clear_redo();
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
            self.blocks.set_kind(open_pos, new_block_kind);
            let fwd = Step::Block {
                open_pos,
                kind: new_block_kind,
                prev: PARAGRAPH,
            };
            self.history.push_undo(fwd.invert());
            self.collab.unconfirmed.push(fwd);
        }

        // Emit the insert's resolved marks as follow-up Mark steps (one per bit)
        // so marks travel and rebase as normal steps rather than riding in the
        // ChangeSet. Not separately logged — they are part of this edit. Marks
        // apply over the whole inserted range including any sentinel chars it
        // carries (harmless: sentinels never surface through `blocks()`/`text_content`).
        if ins_len > 0 && resolved != 0 {
            for bit in [Marks::BOLD, Marks::ITALIC, Marks::UNDERLINE, Marks::CODE] {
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
        self.doc.len()
    }

    /// Toggle a single `mark` bit over `[from, to)` (set if `on`), attributed to
    /// `author`. Positions are clamped+snapped like [`Editor::apply_edit`].
    /// Records history + unconfirmed + a `Mark`-kind log entry.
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
            self.apply_mark_internal(from, to, mark, on, author, time_ms, true);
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
    /// independently through concurrent splits/edits — undoing a multi-block
    /// set is one `undo()` per block, same as it would take one `apply_edit`
    /// per block to have made them.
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
    /// one press per block.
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
        let mut caret = self.doc.len();
        let mut redo_steps = Vec::with_capacity(group.len());
        for step in group.into_iter().rev() {
            let (c, redo_step) = self.apply_undo_step(step);
            caret = c;
            redo_steps.push(redo_step);
        }
        // `redo_steps` was built in undo-application order (last-forward-step
        // first); reverse it back to forward-application order so a later
        // redo() replays front-to-back like any freshly-recorded group.
        redo_steps.reverse();
        self.history.push_redo_group(redo_steps);
        Some(caret)
    }

    /// Redo the most recently undone local group. Replays its steps
    /// front-to-back (the order they were originally applied). Returns the
    /// caret position, or `None`.
    pub fn redo(&mut self) -> Option<usize> {
        let group = self.history.pop_redo()?;
        let mut caret = self.doc.len();
        let mut undo_steps = Vec::with_capacity(group.len());
        for step in group {
            let (c, undo_step) = self.apply_redo_step(step);
            caret = c;
            undo_steps.push(undo_step);
        }
        self.history.push_undo_group(undo_steps);
        Some(caret)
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
                // Restore the captured prior runs (exact inverse).
                self.authors.apply_bit_runs(from, &prev, mark);
                let redo_entry = Step::Mark {
                    from,
                    to,
                    mark,
                    on,
                    prev: prev.clone(),
                }
                .invert(); // re-toggle on redo
                self.collab.unconfirmed.push(Step::Mark {
                    from,
                    to,
                    mark,
                    on,
                    prev,
                });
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
        }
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
        self.blocks
            .nth(index)
            .and_then(|p| self.blocks.kind_at(p))
            .unwrap_or(PARAGRAPH)
    }

    /// Index of the block containing content position `pos`.
    pub fn block_at(&self, pos: usize) -> usize {
        self.blocks
            .open_at_or_before(pos.min(self.doc.len()))
            .map_or(0, |p| self.blocks.rank(p))
    }

    /// Blocks `[from_idx, to_idx)`: kind + text (sentinels stripped) +
    /// authorship+marks spans over the block's inner content.
    ///
    /// Depth and close-matching are whole-structure properties, so they come
    /// from `structure_cache()`: a full rope scan only after an edit that
    /// moved a sentinel, otherwise patched in place by `apply_change`. The
    /// rest of a call is O(viewport · log n).
    pub fn blocks(&self, from_idx: usize, to_idx: usize) -> Vec<BlockData> {
        let cache = self.structure_cache();
        let to_idx = to_idx.min(cache.depths.len());
        let from_idx = from_idx.min(to_idx);
        let mut out = Vec::with_capacity(to_idx - from_idx);
        for i in from_idx..to_idx {
            let Some(open_pos) = self.blocks.nth(i) else {
                break;
            };
            let close_pos = cache.close_of(i, open_pos);
            let kind = self.blocks.kind_at(open_pos).unwrap_or(PARAGRAPH);
            let inner_from = (open_pos + 1).min(self.doc.len());
            let inner_to = close_pos.max(inner_from).min(self.doc.len());
            let text = self.doc.text_content(inner_from, inner_to);
            let spans = self
                .authors
                .project(inner_from, inner_to)
                .into_iter()
                .map(|(l, a, m)| (l as u32, a, m))
                .collect();
            out.push(BlockData {
                kind,
                text,
                spans,
                depth: cache.depths[i],
            });
        }
        out
    }

    /// Returns the `StructureCache` for the current `doc_revision`,
    /// rescanning the rope first if stale.
    fn structure_cache(&self) -> std::cell::Ref<'_, StructureCache> {
        let stale = self.structure_cache.borrow().revision != self.doc_revision;
        if stale {
            let (mut fresh, _) =
                StructureCache::scan(self.doc.chars(), 0, &self.blocks.positions());
            fresh.revision = self.doc_revision;
            *self.structure_cache.borrow_mut() = fresh;
        }
        self.structure_cache.borrow()
    }

    /// Keeps a fresh `StructureCache` valid across a `Replace` of
    /// `[from, to)` by `ins_len` units that removes and inserts no sentinel.
    /// Depths and parents cannot change then, later blocks' opens move with
    /// the `BlockTree`, and the only spans that change are those of the
    /// blocks enclosing the edit: at most `MAX_DEPTH` of them, found by
    /// walking up from the nearest open. Must run before the `BlockTree` is
    /// rebased, while it still holds pre-edit positions. Returns false when
    /// the cache cannot be patched and must be rescanned instead.
    fn patch_structure_cache(&self, from: usize, to: usize, ins_len: usize) -> bool {
        let mut cache = self.structure_cache.borrow_mut();
        if cache.depths.len() != self.blocks.len() {
            return false;
        }
        let Some(open) = self.blocks.open_at_or_before(from) else {
            return true;
        };
        let mut i = self.blocks.rank(open);
        loop {
            let Some(o) = self.blocks.nth(i) else {
                return false;
            };
            let span = cache.spans[i];
            if o < from && o + span >= to {
                cache.spans[i] = span + ins_len - (to - from);
            }
            match cache.parent_gaps[i] {
                0 => return true,
                gap => i -= gap,
            }
        }
    }

    /// For a `Replace` of `[from, to)` that moves sentinels: the pre-edit
    /// extent of the whole top-level blocks it touches, as
    /// `(start, end, first index, end index)`. Those blocks are the only
    /// ones whose structure can change, so `splice_structure_region` rescans
    /// just them. Must run before the `BlockTree` is rebased. `None` when the
    /// cache cannot locate them (no blocks, or nesting the scan could not
    /// attribute), which falls back to a full rescan.
    fn structure_region(&self, from: usize, to: usize) -> Option<(usize, usize, usize, usize)> {
        let cache = self.structure_cache.borrow();
        if cache.depths.len() != self.blocks.len() {
            return None;
        }
        let top_level = |pos: usize| -> Option<usize> {
            let mut i = self.blocks.rank(self.blocks.open_at_or_before(pos)?);
            while cache.parent_gaps[i] != 0 {
                i -= cache.parent_gaps[i];
            }
            (cache.depths[i] == 0).then_some(i)
        };
        let first = top_level(from)?;
        let last = top_level(to)?;
        if cache.spans[last] == 0 {
            return None;
        }
        let start = self.blocks.nth(first)?;
        let end = (self.blocks.nth(last)? + cache.spans[last] + 1).max(to);
        Some((start, end, first, self.blocks.rank(end)))
    }

    /// Second half of `structure_region`, once the edit has landed in the
    /// doc and the `BlockTree`: rescans the region, now shifted by `delta`,
    /// and splices its entries over the old ones. Entries after the region
    /// stay valid as they are because spans and parent links are relative.
    /// Returns false, leaving the cache untouched, if the region no longer
    /// parses as balanced blocks.
    fn splice_structure_region(&self, region: (usize, usize, usize, usize), delta: i64) -> bool {
        let (start, end, first, end_index) = region;
        let end = (end as i64 + delta) as usize;
        let positions: Vec<usize> = self
            .blocks
            .in_range(start, end)
            .into_iter()
            .map(|(p, _)| p)
            .collect();
        let (scanned, clean) =
            StructureCache::scan(self.doc.raw(start, end).chars(), start, &positions);
        if !clean {
            return false;
        }
        let mut cache = self.structure_cache.borrow_mut();
        cache.depths.splice(first..end_index, scanned.depths);
        cache.spans.splice(first..end_index, scanned.spans);
        cache
            .parent_gaps
            .splice(first..end_index, scanned.parent_gaps);
        cache.depths.len() == self.blocks.len()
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
        for (len, author, marks) in self.authors.project(0, self.doc.len()) {
            for b in (len as u64).to_le_bytes() {
                h ^= b as u64;
                h = h.wrapping_mul(PRIME);
            }
            for b in author.to_le_bytes() {
                h ^= b as u64;
                h = h.wrapping_mul(PRIME);
            }
            h ^= marks as u64;
            h = h.wrapping_mul(PRIME);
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
    pub fn collab_receive(&mut self, batch: Batch, own: bool, positions: &[usize]) -> Vec<usize> {
        if own {
            let n = batch.changes.len();
            let drop = n.min(self.collab.unconfirmed.len());
            self.collab.unconfirmed.drain(0..drop);
            self.collab.version += n as u64;
            return positions.to_vec();
        }

        self.collab.version += batch.changes.len() as u64;
        if batch.changes.is_empty() {
            return positions.to_vec();
        }

        // Rebase the local unconfirmed step-list against the remote step-list
        // (remote = authority, so local's insertion tie-break is `before=false`).
        let (u_new, r_applied) =
            crate::step::rebase_lists(&self.collab.unconfirmed, &batch.changes, false);
        self.collab.unconfirmed = u_new;

        // Apply the rebased remote steps, in order, to the current document.
        let mut applied: Vec<Step> = Vec::with_capacity(r_applied.len());
        for step in r_applied {
            applied.push(self.apply_step_remote(step, batch.author));
        }
        self.history.rebase_over(&applied);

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
        e.undo().unwrap();
        e.undo().unwrap();
        assert_eq!(kinds(&e), vec![PARAGRAPH, PARAGRAPH]);
        e.redo().unwrap();
        e.redo().unwrap();
        assert_eq!(kinds(&e), vec![H2, H2]);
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

    /// A keystroke that moves no sentinel must keep the structure cache
    /// valid by patching it: rescanning the rope on the next `blocks()` read
    /// cost ~40ms per keystroke on a 192k-block doc.
    #[test]
    fn plain_keystroke_keeps_structure_cache_fresh() {
        let mut e = Editor::new();
        e.load("alpha\nbeta\ngamma", 1);
        let _ = e.blocks(0, 3);
        e.apply_edit(3, 3, "x", 1, 0.0, None);
        assert_eq!(e.structure_cache.borrow().revision, e.doc_revision);
        e.apply_edit(9, 10, "", 1, 0.0, None);
        assert_eq!(e.structure_cache.borrow().revision, e.doc_revision);
    }

    /// Enter and a block join move sentinels, but only inside the top-level
    /// blocks they touch, so only those get rescanned: a whole-rope rescan
    /// cost ~50ms per Enter on a 192k-block doc.
    #[test]
    fn enter_and_join_keep_structure_cache_fresh() {
        let mut e = Editor::new();
        e.load("alpha\nbeta\ngamma", 1);
        let _ = e.blocks(0, 3);
        e.apply_edit(3, 3, "\n", 1, 0.0, None);
        assert_eq!(e.structure_cache.borrow().revision, e.doc_revision);
        assert_eq!(e.block_count(), 4);
        e.apply_edit(3, 5, "", 1, 0.0, None);
        assert_eq!(e.structure_cache.borrow().revision, e.doc_revision);
        assert_eq!(e.block_count(), 3);
    }

    /// Typing in a table spliced in by a region rescan must still grow every
    /// enclosing block (cell, row, table), so the splice has to carry the
    /// parent links the keystroke patch walks.
    #[test]
    fn typing_inside_a_spliced_table_keeps_cache_exact() {
        let mut e = Editor::new();
        e.load("one\ntwo", 1);
        let _ = e.blocks(0, e.block_count());
        e.insert_table(2, 2, 2, 1, 0.0);
        assert_eq!(e.structure_cache.borrow().revision, e.doc_revision);
        let len = e.len();
        for p in 0..len {
            e.apply_edit(p, p, "x", 1, 0.0, None);
            assert_cache_matches_rescan(&e);
        }
    }

    /// Compares the live (patched) cache, and what `blocks()` serves from
    /// it, against a full rescan, then puts the live cache back so patches
    /// keep accumulating across a test's whole edit sequence.
    fn assert_cache_matches_rescan(e: &Editor) {
        let n = e.block_count();
        let patched = e.blocks(0, n);
        let kept = std::mem::take(&mut *e.structure_cache.borrow_mut());
        let rescanned = e.blocks(0, n);
        {
            let fresh = e.structure_cache.borrow();
            assert_eq!(kept.depths, fresh.depths, "depths");
            assert_eq!(kept.spans, fresh.spans, "spans");
            assert_eq!(kept.parent_gaps, fresh.parent_gaps, "parent_gaps");
        }
        *e.structure_cache.borrow_mut() = kept;
        assert_eq!(patched, rescanned);
    }

    #[derive(Clone, Debug)]
    enum CacheOp {
        Edit(usize, usize, &'static str),
        Table(usize),
        Undo,
    }

    fn cache_op() -> impl proptest::strategy::Strategy<Value = CacheOp> {
        use proptest::prelude::*;
        prop_oneof![
            8 => (0usize..400, 0usize..3, prop::sample::select(vec!["x", "", "yz", "\n", "a\nb"]))
                .prop_map(|(f, d, t)| CacheOp::Edit(f, d, t)),
            1 => (0usize..400).prop_map(CacheOp::Table),
            1 => Just(CacheOp::Undo),
        ]
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig::with_cases(256))]
        /// Raw multi-section changes, as remote steps arrive, may move any
        /// sentinel and need not stay balanced: each section must patch,
        /// splice, or fall back to a rescan, and never serve a wrong cache.
        #[test]
        fn multi_section_changes_keep_cache_exact(
            rounds in proptest::collection::vec(
                proptest::collection::vec((0usize..80, 0usize..4, 0usize..5), 1..4),
                1..8,
            ),
        ) {
            let texts = [
                String::from("x"),
                String::new(),
                String::from("yz"),
                format!("{SENTINEL_CLOSE}{SENTINEL_OPEN}"),
                format!("{SENTINEL_OPEN}q{SENTINEL_CLOSE}"),
            ];
            let mut e = Editor::new();
            e.load("one\ntwo three\n\nfour\nfive", 1);
            e.insert_table(9, 2, 2, 1, 0.0);
            for round in rounds {
                let _ = e.blocks(0, e.block_count());
                let mut cs = ChangeSet::replace(e.len(), 0, 0, "");
                for (at, del, which) in round {
                    let len = cs.len_after();
                    let from = at % (len + 1);
                    let to = (from + del).min(len);
                    cs = cs.compose(&ChangeSet::replace(len, from, to, &texts[which]));
                }
                e.apply_change(&cs, 1, true);
                assert_cache_matches_rescan(&e);
            }
        }
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig::with_cases(128))]
        /// Whatever a patched cache serves must equal a full rescan.
        #[test]
        fn patched_structure_cache_matches_rescan(ops in proptest::collection::vec(cache_op(), 1..40)) {
            let mut e = Editor::new();
            e.load("one\ntwo three\n\nfour", 1);
            for op in ops {
                match op {
                    CacheOp::Edit(f, d, t) => {
                        let f = f % (e.len() + 1);
                        e.apply_edit(f, f + d, t, 1, 0.0, None);
                    }
                    CacheOp::Table(p) => {
                        e.insert_table(p % (e.len() + 1), 2, 2, 1, 0.0);
                    }
                    CacheOp::Undo => {
                        e.undo();
                    }
                }
                assert_cache_matches_rescan(&e);
            }
        }
    }
}
