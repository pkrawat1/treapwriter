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

use std::collections::VecDeque;

use crate::authorship::{AuthorTree, Deletion};
use crate::block::{block_name, BlockKind, PARAGRAPH};
use crate::block_tree::BlockTree;
use crate::change::{Assoc, AuthorId, ChangeSet, Section};
use crate::collab::{Batch, CollabClient, Sendable};
use crate::history::History;
use crate::marks::{mark_name, Marks};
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
        self.blocks = BlockTree::new();
        for pos in open_positions {
            self.blocks.insert(pos, PARAGRAPH);
        }
        self.history.clear();
        self.collab.reset(author);
        self.log.clear();
        self.local_author = author;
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
            let removed: Vec<usize> = self
                .blocks
                .positions()
                .into_iter()
                .filter(|&p| p >= from && p < to)
                .collect();
            if !removed.is_empty() && removed.len() >= self.blocks.len() {
                let last_open = *removed.last().unwrap();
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

    /// Set the block `kind` for every block touched by content range
    /// `[from, to)`, attributed to `author`. Emits one `Step::Block` per
    /// touched block (skipping any already at `kind`) so each rebases
    /// independently through concurrent splits/edits — undoing a multi-block
    /// set is one `undo()` per block, same as it would take one `apply_edit`
    /// per block to have made them.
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
            .positions()
            .into_iter()
            .filter(|&p| p >= first_open && p <= last_open)
            .collect();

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

    /// Undo the most recent local step. Returns the caret position after undo,
    /// or `None` if nothing to undo. The applied undo also propagates to peers.
    pub fn undo(&mut self) -> Option<usize> {
        match self.history.pop_undo()? {
            Step::Replace(inv) => {
                let applied = self.apply_change(&inv, self.local_author, true);
                let caret = change_end_pos(&applied);
                let mut redo_entry = applied.invert();
                redo_entry.fill_insert_author(self.local_author);
                self.history.push_redo(Step::Replace(redo_entry));
                self.collab.unconfirmed.push(Step::Replace(applied.clone()));
                self.push_log_replace(&applied, self.local_author, self.last_time);
                Some(caret)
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
                self.history.push_redo(redo_entry);
                self.collab.unconfirmed.push(Step::Mark {
                    from,
                    to,
                    mark,
                    on,
                    prev,
                });
                self.push_log_mark(from, to, mark, on, self.local_author, self.last_time);
                Some(to.min(self.doc.len()))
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
                self.history.push_redo(
                    Step::Block {
                        open_pos,
                        kind,
                        prev,
                    }
                    .invert(),
                );
                self.collab.unconfirmed.push(Step::Block {
                    open_pos,
                    kind,
                    prev,
                });
                self.push_log_block(open_pos, kind, self.local_author, self.last_time);
                Some(open_pos.min(self.doc.len()))
            }
        }
    }

    /// Redo the most recently undone local step. Returns the caret position, or
    /// `None`.
    pub fn redo(&mut self) -> Option<usize> {
        match self.history.pop_redo()? {
            Step::Replace(entry) => {
                let applied = self.apply_change(&entry, self.local_author, true);
                let caret = change_end_pos(&applied);
                let mut undo_entry = applied.invert();
                undo_entry.fill_insert_author(self.local_author);
                self.history.push_undo(Step::Replace(undo_entry));
                self.collab.unconfirmed.push(Step::Replace(applied.clone()));
                self.push_log_replace(&applied, self.local_author, self.last_time);
                Some(caret)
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
                self.history.push_undo(
                    Step::Mark {
                        from,
                        to,
                        mark,
                        on,
                        prev: prev.clone(),
                    }
                    .invert(),
                );
                self.collab.unconfirmed.push(Step::Mark {
                    from,
                    to,
                    mark,
                    on,
                    prev,
                });
                self.push_log_mark(from, to, mark, on, self.local_author, self.last_time);
                Some(to.min(self.doc.len()))
            }
            Step::Block {
                open_pos,
                kind,
                prev,
            } => {
                // This popped entry is the original forward step; re-apply
                // `kind` and push its inverse back onto undo.
                self.blocks.set_kind(open_pos, kind);
                self.history.push_undo(
                    Step::Block {
                        open_pos,
                        kind,
                        prev,
                    }
                    .invert(),
                );
                self.collab.unconfirmed.push(Step::Block {
                    open_pos,
                    kind,
                    prev,
                });
                self.push_log_block(open_pos, kind, self.local_author, self.last_time);
                Some(open_pos.min(self.doc.len()))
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
            .positions()
            .get(index)
            .and_then(|&p| self.blocks.kind_at(p))
            .unwrap_or(PARAGRAPH)
    }

    /// Index of the block containing content position `pos`.
    pub fn block_at(&self, pos: usize) -> usize {
        let positions = self.blocks.positions();
        let open = self.blocks.open_at_or_before(pos.min(self.doc.len()));
        match open {
            Some(p) => positions.iter().position(|&q| q == p).unwrap_or(0),
            None => 0,
        }
    }

    /// Blocks `[from_idx, to_idx)`: kind + text (sentinels stripped) +
    /// authorship+marks spans over the block's inner content.
    pub fn blocks(&self, from_idx: usize, to_idx: usize) -> Vec<BlockData> {
        let positions = self.blocks.positions();
        let to_idx = to_idx.min(positions.len());
        let from_idx = from_idx.min(to_idx);
        let mut out = Vec::with_capacity(to_idx - from_idx);
        for i in from_idx..to_idx {
            let open_pos = positions[i];
            let close_pos = positions
                .get(i + 1)
                .map(|&p| p.saturating_sub(1))
                .unwrap_or_else(|| self.doc.len().saturating_sub(1));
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
            out.push(BlockData { kind, text, spans });
        }
        out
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
        for ch in text.chars() {
            match ch {
                SENTINEL_OPEN => {
                    opens += 1;
                    depth += 1;
                    if depth > MAX_DEPTH {
                        return false;
                    }
                    block_positions.push(unit);
                }
                SENTINEL_CLOSE => {
                    closes += 1;
                    if depth == 0 {
                        return false; // close without a matching open
                    }
                    depth -= 1;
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
}
