//! `Editor` — the façade tying `Doc`, `AuthorTree`, `History` and `CollabClient`
//! together, plus a change-log ring buffer.
//!
//! Every position and length is a UTF-16 code unit. `apply_edit` is the single
//! local mutation entry point; remote changes arrive only through
//! `collab_receive`. History uses the successive-states model (see
//! [`crate::history`]): local edits/undo/redo need no remapping, and only a
//! remote batch rebases the stacks.

use std::collections::VecDeque;

use crate::authorship::{AuthorTree, Deletion};
use crate::block::{block_name, BlockKind, BlockKinds, PARAGRAPH};
use crate::change::{Assoc, AuthorId, ChangeSet, Section};
use crate::collab::{Batch, CollabClient, Sendable};
use crate::history::History;
use crate::marks::{mark_name, Marks};
use crate::step::{rebase_lists, Step};
use crate::text::Doc;

/// A rendered line: text plus coalesced authorship+marks spans. Each span is
/// `(len_utf16, author, marks)`; adjacent spans differ in author or marks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LineData {
    pub text: String,
    pub spans: Vec<(u32, AuthorId, u8)>,
}

/// A rendered block: its kind plus the line's text and authorship+marks spans.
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

/// The editor kernel.
pub struct Editor {
    doc: Doc,
    authors: AuthorTree,
    /// Per-line block kinds; kept exactly `doc.line_count()` long (see
    /// [`Editor::recompute_kinds`]).
    block_kinds: BlockKinds,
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
            block_kinds: BlockKinds::new(),
            history: History::new(),
            collab: CollabClient::new(),
            log: VecDeque::new(),
            local_author: 0,
            last_time: 0.0,
        }
    }

    /// Load `text` authored by `author`, resetting all state (one author piece;
    /// every line a paragraph).
    pub fn load(&mut self, text: &str, author: AuthorId) {
        self.doc = Doc::from_str(text);
        self.authors = AuthorTree::new(TREE_SEED);
        self.authors.seed_initial(self.doc.len(), author);
        self.block_kinds = BlockKinds::from_len(self.doc.line_count());
        self.history.clear();
        self.collab.reset(author);
        self.log.clear();
        self.local_author = author;
    }

    // -- core apply ---------------------------------------------------------

    /// Apply a change to the doc + author tree, returning the *filled* change
    /// (deleted text/spans captured). `default_author` attributes any insert
    /// whose `insert_spans` is `None`; `capture` records deletion tombstones.
    fn apply_change(
        &mut self,
        cs: &ChangeSet,
        default_author: AuthorId,
        capture: bool,
    ) -> ChangeSet {
        // Recompute per-line kinds against the pre-edit doc BEFORE mutating.
        let new_kinds = self.recompute_kinds(cs);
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
                    let removed_text = self.doc.remove(from, to);
                    if !insert.is_empty() {
                        self.doc.insert(from, insert);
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
        self.block_kinds.set_all(new_kinds);
        ChangeSet { sections }
    }

    /// Lines covered by a `Block` step's half-open content range `[from, to)`:
    /// `line_of(from) ..= line_of(to-1)`. Resolving on the current doc keeps all
    /// clients in agreement (the range already mapped through concurrent edits).
    fn block_lines(&self, from: usize, to: usize) -> (usize, usize) {
        let l0 = self.doc.line_of_pos(from);
        let l1 = self.doc.line_of_pos(to.saturating_sub(1).max(from)).max(l0);
        (l0, l1)
    }

    /// New per-line kinds after applying `cs` to the current (pre-edit) doc.
    ///
    /// A text edit adds/removes lines; unaffected lines keep their kind, lines
    /// created by an inserted newline inherit the kind of the block they split
    /// from, and a deletion that merges lines keeps the head line's kind. The
    /// result has exactly the new document's line count. (View-level rules like
    /// "Enter in a heading starts a paragraph" are layered on top by callers.)
    fn recompute_kinds(&self, cs: &ChangeSet) -> Vec<BlockKind> {
        let old = &self.block_kinds;
        let mut out: Vec<BlockKind> = Vec::new();
        let mut old_pos = 0usize;
        // Kind of the new line currently being built.
        let mut cur = old.get(0);
        out.push(cur);
        for s in &cs.sections {
            match s {
                Section::Retain(n) => {
                    let la = self.doc.line_of_pos(old_pos);
                    let lb = self.doc.line_of_pos(old_pos + n);
                    // Each retained newline ends a line; the next new line takes
                    // the corresponding next old line's kind.
                    for k in la..lb {
                        cur = old.get(k + 1);
                        out.push(cur);
                    }
                    old_pos += n;
                }
                Section::Replace {
                    del_len_u16,
                    insert,
                    ..
                } => {
                    // Inserted newlines each open a new line inheriting `cur`.
                    for _ in 0..insert.matches('\n').count() {
                        out.push(cur);
                    }
                    // Deleted newlines merge lines away; `cur` (head kind) stays.
                    old_pos += del_len_u16;
                }
            }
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
        let ins_len = text.encode_utf16().count();
        // Resolve insert marks against the *pre-edit* doc.
        let resolved = match marks {
            Some(m) => m & Marks::ALL,
            None => self.inherit_marks(from, to),
        };

        let cs = ChangeSet::replace(self.doc.len(), from, to, text);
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

        // Emit the insert's resolved marks as follow-up Mark steps (one per bit)
        // so marks travel and rebase as normal steps rather than riding in the
        // ChangeSet. Not separately logged — they are part of this edit.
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

    /// Set the block `kind` for every line touched by `[from, to)`, attributed
    /// to `author`. Records history + unconfirmed + a `Block`-kind log entry.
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
        let l0 = self.doc.line_of_pos(sf);
        let l1 = self.doc.line_of_pos(st);
        // Span WHOLE lines as a half-open content range: a concurrent newline
        // split inside these lines then expands the range through `map_pos`
        // (see `map_block_over_replace`), so the split-off line is styled the
        // same on every client regardless of apply order. A point range would
        // make the set order-dependent (it would miss the split-off half).
        let from = self.doc.pos_of_line(l0);
        let to = if l1 + 1 < self.doc.line_count() {
            self.doc.pos_of_line(l1 + 1)
        } else {
            self.doc.len()
        };
        let prev = self.block_kinds.runs(l0, l1 + 1);
        // No-op set records nothing (keeps unconfirmed/history clean).
        if prev.len() == 1 && prev[0].1 == kind {
            return;
        }
        self.block_kinds.set_range(l0, l1, kind);
        // Store the forward step: undo restores `prev` exactly, redo re-applies
        // `kind`. (Unlike Mark, the two directions can't share one struct via
        // invert, so the forward step lives on the stack and the handlers below
        // decide direction — mirroring Mark's local-exact / peer-uniform split.)
        let fwd = Step::Block {
            from,
            to,
            kind,
            prev,
        };
        self.history.clear_redo();
        self.history.push_undo(fwd.clone());
        self.collab.author = author;
        self.collab.unconfirmed.push(fwd);
        self.local_author = author;
        self.last_time = time_ms;
        self.push_log_block(from, kind, author, time_ms);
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
                from,
                to,
                kind,
                prev,
            } => {
                // `prev` = kinds before the original set; restore them exactly.
                let (l0, l1) = self.block_lines(from, to);
                self.block_kinds.apply_runs(l0, &prev);
                let restore_kind = prev.first().map(|&(_, k)| k).unwrap_or(PARAGRAPH);
                let now = self.block_kinds.runs(l0, l1 + 1);
                self.history.push_redo(Step::Block {
                    from,
                    to,
                    kind,
                    prev: now,
                });
                // Peers: uniform restore (exact for the common single-kind case).
                self.collab.unconfirmed.push(Step::Block {
                    from,
                    to,
                    kind: restore_kind,
                    prev: Vec::new(),
                });
                self.push_log_block(from, restore_kind, self.local_author, self.last_time);
                Some(to.min(self.doc.len()))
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
            Step::Block { from, to, kind, .. } => {
                // Re-apply `kind`; capture the pre-redo runs for the next undo.
                let (l0, l1) = self.block_lines(from, to);
                let before = self.block_kinds.runs(l0, l1 + 1);
                self.block_kinds.set_range(l0, l1, kind);
                self.history.push_undo(Step::Block {
                    from,
                    to,
                    kind,
                    prev: before,
                });
                self.collab.unconfirmed.push(Step::Block {
                    from,
                    to,
                    kind,
                    prev: Vec::new(),
                });
                self.push_log_block(from, kind, self.local_author, self.last_time);
                Some(to.min(self.doc.len()))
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

    pub fn line_count(&self) -> usize {
        self.doc.line_count()
    }

    pub fn line_of_pos(&self, pos: usize) -> usize {
        self.doc.line_of_pos(pos)
    }

    pub fn pos_of_line(&self, line: usize) -> usize {
        self.doc.pos_of_line(line)
    }

    pub fn text(&self, from: usize, to: usize) -> String {
        self.doc.slice(from, to)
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
        if pos > 0 {
            self.marks_at_unit(pos - 1)
        } else {
            self.marks_at_unit(0)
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
    /// nothing survives -> none).
    fn inherit_marks(&self, from: usize, to: usize) -> u8 {
        let len = self.doc.len();
        if from > 0 {
            self.marks_at_unit(from - 1)
        } else if to < len {
            self.marks_at_unit(to)
        } else {
            0
        }
    }

    /// Viewport lines `[from_line, to_line)`: text + authorship spans. Computed
    /// with a single window projection split by line boundaries.
    pub fn lines(&self, from_line: usize, to_line: usize) -> Vec<LineData> {
        let lc = self.line_count();
        let to_line = to_line.min(lc);
        let from_line = from_line.min(to_line);
        let start = self.doc.pos_of_line(from_line);
        let end = self.doc.pos_of_line(to_line);
        let runs = self.authors.project(start, end);

        let mut out = Vec::with_capacity(to_line - from_line);
        let mut ri = 0usize;
        let mut roff = 0usize;
        for line in from_line..to_line {
            let text = self.doc.line_text(line);
            let mut llen = self.doc.line_len(line);
            let mut spans: Vec<(u32, AuthorId, u8)> = Vec::new();
            while llen > 0 && ri < runs.len() {
                let (rlen, author, marks) = runs[ri];
                let take = (rlen - roff).min(llen);
                match spans.last_mut() {
                    Some(last) if last.1 == author && last.2 == marks => last.0 += take as u32,
                    _ => spans.push((take as u32, author, marks)),
                }
                roff += take;
                llen -= take;
                if roff == rlen {
                    ri += 1;
                    roff = 0;
                }
            }
            out.push(LineData { text, spans });
        }
        out
    }

    /// Block kind of `line` (clamped).
    pub fn block_kind(&self, line: usize) -> BlockKind {
        self.block_kinds.get(line)
    }

    /// Viewport blocks `[from_line, to_line)`: kind + text + authorship spans.
    /// (A block is a line in the content-view model.)
    pub fn blocks(&self, from_line: usize, to_line: usize) -> Vec<BlockData> {
        let to_line = to_line.min(self.line_count());
        let from_line = from_line.min(to_line);
        self.lines(from_line, to_line)
            .into_iter()
            .enumerate()
            .map(|(i, l)| BlockData {
                kind: self.block_kinds.get(from_line + i),
                text: l.text,
                spans: l.spans,
            })
            .collect()
    }

    /// Tombstones (deleted-text anchors) within `[from, to]`.
    pub fn deletions(&self, from: usize, to: usize) -> Vec<Deletion> {
        self.authors.deletions(from, to)
    }

    /// Recent change-log entries, most recent first, up to `max`.
    pub fn change_log(&self, max: usize) -> Vec<LogEntry> {
        self.log.iter().take(max).cloned().collect()
    }

    /// FNV-1a hash over the document text and its live authorship runs. Cheap
    /// and deterministic — used for convergence checks.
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
        for k in self.block_kinds.iter() {
            h ^= k as u64;
            h = h.wrapping_mul(PRIME);
        }
        h
    }

    /// Debug invariant: live authorship length equals the document length.
    pub fn check_invariants(&self) -> bool {
        self.authors.live_len() == self.doc.len()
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
        let (u_new, r_applied) = rebase_lists(&self.collab.unconfirmed, &batch.changes, false);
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

    /// Apply one rebased remote step (`Replace` -> doc/authors; `Mark` -> one
    /// bit set uniformly), returning the filled step for history rebasing.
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
                from,
                to,
                kind,
                prev,
            } => {
                // Resolve the range to lines on the current (converged) doc and
                // set the uniform kind — deterministic across all clients.
                let (l0, l1) = self.block_lines(from, to);
                self.block_kinds.set_range(l0, l1, kind);
                Step::Block {
                    from,
                    to,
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
        assert_eq!(e.len(), 11);
        e.apply_edit(5, 5, ",", 2, 1.0, None); // "hello, world"
        assert_eq!(e.text(0, e.len()), "hello, world");
        assert_eq!(e.spans(0, e.len()), vec![(5, 1), (1, 2), (6, 1)]);
        assert!(e.check_invariants());
    }

    #[test]
    fn undo_redo_restores_text_and_authorship() {
        let mut e = Editor::new();
        e.load("abc", 1);
        e.apply_edit(3, 3, "XYZ", 2, 1.0, None); // "abcXYZ"
        assert_eq!(e.text(0, e.len()), "abcXYZ");
        assert_eq!(e.spans(0, e.len()), vec![(3, 1), (3, 2)]);
        let caret = e.undo().unwrap();
        assert_eq!(e.text(0, e.len()), "abc");
        assert_eq!(e.spans(0, e.len()), vec![(3, 1)]);
        assert_eq!(caret, 3);
        e.redo().unwrap();
        assert_eq!(e.text(0, e.len()), "abcXYZ");
        assert_eq!(e.spans(0, e.len()), vec![(3, 1), (3, 2)]);
        assert!(e.check_invariants());
    }

    #[test]
    fn undo_restores_deleted_authorship() {
        let mut e = Editor::new();
        e.load("hello", 1);
        e.apply_edit(0, 0, "X", 2, 1.0, None); // "Xhello": X=2, hello=1
        e.apply_edit(2, 4, "", 3, 2.0, None); // delete "el" (author 1) → "Xhlo"
        assert_eq!(e.text(0, e.len()), "Xhlo");
        e.undo().unwrap(); // restores "el" with author 1
        assert_eq!(e.text(0, e.len()), "Xhello");
        assert_eq!(e.spans(0, e.len()), vec![(1, 2), (5, 1)]);
    }

    #[test]
    fn lines_split_spans() {
        let mut e = Editor::new();
        e.load("ab\ncd", 1);
        e.apply_edit(3, 3, "Z", 2, 1.0, None); // "ab\nZcd": line1="Zcd"
        let lines = e.lines(0, e.line_count());
        assert_eq!(lines[0].text, "ab\n");
        assert_eq!(lines[0].spans, vec![(3, 1, 0)]);
        assert_eq!(lines[1].text, "Zcd");
        assert_eq!(lines[1].spans, vec![(1, 2, 0), (2, 1, 0)]);
    }

    #[test]
    fn change_log_newest_first() {
        let mut e = Editor::new();
        e.load("", 1);
        e.apply_edit(0, 0, "a", 1, 1.0, None);
        e.apply_edit(1, 1, "b", 2, 2.0, None);
        let log = e.change_log(10);
        assert_eq!(log.len(), 2);
        assert_eq!(log[0].author, 2);
        assert_eq!(log[0].from, 1);
        assert_eq!(log[0].preview, "b");
        assert_eq!(log[1].author, 1);
    }

    #[test]
    fn deletions_tracked() {
        let mut e = Editor::new();
        e.load("hello", 1);
        e.apply_edit(1, 3, "", 2, 1.0, None); // delete "el"
        let dels = e.deletions(0, e.len());
        assert_eq!(dels.len(), 1);
        assert_eq!(dels[0].text, "el");
        assert_eq!(dels[0].author, 1);
    }

    #[test]
    fn emoji_edit_snaps() {
        let mut e = Editor::new();
        e.load("a🦀b", 1);
        assert_eq!(e.len(), 4);
        // Insert at the middle of the surrogate (pos 2) → snaps to 1.
        e.apply_edit(2, 2, "X", 2, 1.0, None);
        assert_eq!(e.text(0, e.len()), "aX🦀b");
    }

    // -- blocks -------------------------------------------------------------

    use crate::block::{H1, H2, PARAGRAPH, QUOTE};

    fn kinds(e: &Editor) -> Vec<u8> {
        (0..e.line_count()).map(|l| e.block_kind(l)).collect()
    }

    #[test]
    fn set_block_kind_and_query() {
        let mut e = Editor::new();
        e.load("title\nbody\n", 1); // 3 lines: "title", "body", ""
        e.set_block_kind(0, 0, H1, 1, 1.0);
        assert_eq!(kinds(&e), vec![H1, PARAGRAPH, PARAGRAPH]);
        let blocks = e.blocks(0, e.line_count());
        assert_eq!(blocks[0].kind, H1);
        assert_eq!(blocks[0].text, "title\n");
        assert_eq!(blocks[1].kind, PARAGRAPH);
    }

    #[test]
    fn block_kinds_follow_line_splits_and_merges() {
        let mut e = Editor::new();
        e.load("aaa\nbbb\nccc", 1);
        e.set_block_kind(0, 0, H1, 1, 1.0); // line0=H1
        e.set_block_kind(8, 8, QUOTE, 1, 2.0); // line2=quote
        assert_eq!(kinds(&e), vec![H1, PARAGRAPH, QUOTE]);
        // Enter inside line0 ("aaa" -> "a\naa"): new line inherits H1.
        e.apply_edit(1, 1, "\n", 1, 3.0, None);
        assert_eq!(kinds(&e), vec![H1, H1, PARAGRAPH, QUOTE]);
        // Delete the newline joining the two H1 lines back: merge keeps head H1.
        e.apply_edit(1, 2, "", 1, 4.0, None);
        assert_eq!(kinds(&e), vec![H1, PARAGRAPH, QUOTE]);
    }

    #[test]
    fn block_undo_redo_restores_kinds() {
        let mut e = Editor::new();
        e.load("one\ntwo", 1);
        e.set_block_kind(0, e.len(), H2, 1, 1.0); // both lines H2
        assert_eq!(kinds(&e), vec![H2, H2]);
        e.undo().unwrap();
        assert_eq!(kinds(&e), vec![PARAGRAPH, PARAGRAPH]);
        e.redo().unwrap();
        assert_eq!(kinds(&e), vec![H2, H2]);
        assert!(e.check_invariants());
    }

    #[test]
    fn block_kind_count_matches_lines_after_multi_line_insert() {
        let mut e = Editor::new();
        e.load("x", 1);
        e.set_block_kind(0, 0, H1, 1, 1.0);
        e.apply_edit(1, 1, "\ny\nz", 1, 2.0, None); // "x\ny\nz": 3 lines
        assert_eq!(e.line_count(), 3);
        assert_eq!(kinds(&e).len(), 3);
        assert_eq!(e.block_kind(0), H1); // head kept; new lines inherit H1
    }
}
