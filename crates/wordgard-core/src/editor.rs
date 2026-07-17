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
use crate::change::{Assoc, AuthorId, ChangeSet, Section};
use crate::collab::{compose_all, Batch, CollabClient, Sendable};
use crate::history::History;
use crate::text::Doc;

/// A rendered line: text plus coalesced authorship spans (UTF-16 run lengths).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LineData {
    pub text: String,
    pub spans: Vec<(u32, AuthorId)>,
}

/// One entry in the change log (most-recent-first via `change_log`).
#[derive(Clone, Debug, PartialEq)]
pub struct LogEntry {
    pub author: AuthorId,
    pub time_ms: f64,
    /// Old-doc position of the first modified section.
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
            history: History::new(),
            collab: CollabClient::new(),
            log: VecDeque::new(),
            local_author: 0,
            last_time: 0.0,
        }
    }

    /// Load `text` authored by `author`, resetting all state (one author piece).
    pub fn load(&mut self, text: &str, author: AuthorId) {
        self.doc = Doc::from_str(text);
        self.authors = AuthorTree::new(TREE_SEED);
        self.authors.seed_initial(self.doc.len(), author);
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
                    let ins_auth: Vec<(usize, AuthorId)> = match insert_spans {
                        Some(sp) => sp.clone(),
                        None if *ins_len_u16 > 0 => vec![(*ins_len_u16, default_author)],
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
        ChangeSet { sections }
    }

    /// Apply a local edit: replace `[from, to)` with `text`, attributed to
    /// `author`. Returns the new document length. Records history + unconfirmed
    /// + log.
    pub fn apply_edit(
        &mut self,
        from: usize,
        to: usize,
        text: &str,
        author: AuthorId,
        time_ms: f64,
    ) -> usize {
        let from = self.doc.snap(from);
        let to = self.doc.snap(to).max(from);
        let cs = ChangeSet::replace(self.doc.len(), from, to, text);
        let applied = self.apply_change(&cs, author, true);

        // Successive-states model: the new inverse is over the current doc, so
        // existing entries need no remapping. A new local edit clears redo.
        self.history.clear_redo();
        let mut inv = applied.invert();
        inv.fill_insert_author(author);
        self.history.push_undo(inv);

        self.collab.author = author;
        self.collab.unconfirmed.push(applied.clone());
        self.local_author = author;
        self.last_time = time_ms;
        self.push_log(&applied, author, time_ms);
        self.doc.len()
    }

    /// Undo the most recent local change. Returns the caret position after undo,
    /// or `None` if nothing to undo. The applied undo also propagates to peers.
    pub fn undo(&mut self) -> Option<usize> {
        let inv = self.history.pop_undo()?;
        let applied = self.apply_change(&inv, self.local_author, true);
        let caret = change_end_pos(&applied);
        let mut redo_entry = applied.invert();
        redo_entry.fill_insert_author(self.local_author);
        self.history.push_redo(redo_entry);
        self.collab.unconfirmed.push(applied.clone());
        self.push_log(&applied, self.local_author, self.last_time);
        Some(caret)
    }

    /// Redo the most recently undone local change. Returns the caret position,
    /// or `None`.
    pub fn redo(&mut self) -> Option<usize> {
        let entry = self.history.pop_redo()?;
        let applied = self.apply_change(&entry, self.local_author, true);
        let caret = change_end_pos(&applied);
        let mut undo_entry = applied.invert();
        undo_entry.fill_insert_author(self.local_author);
        self.history.push_undo(undo_entry);
        self.collab.unconfirmed.push(applied.clone());
        self.push_log(&applied, self.local_author, self.last_time);
        Some(caret)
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

    /// Coalesced authorship runs over `[from, to)` (used by rendering + tests).
    pub fn spans(&self, from: usize, to: usize) -> Vec<(usize, AuthorId)> {
        self.authors.project(from, to)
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
            let mut spans: Vec<(u32, AuthorId)> = Vec::new();
            while llen > 0 && ri < runs.len() {
                let (rlen, author) = runs[ri];
                let take = (rlen - roff).min(llen);
                match spans.last_mut() {
                    Some(last) if last.1 == author => last.0 += take as u32,
                    _ => spans.push((take as u32, author)),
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
        for (len, author) in self.authors.project(0, self.doc.len()) {
            for b in (len as u64).to_le_bytes() {
                h ^= b as u64;
                h = h.wrapping_mul(PRIME);
            }
            for b in author.to_le_bytes() {
                h ^= b as u64;
                h = h.wrapping_mul(PRIME);
            }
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
        let Some(b_all) = compose_all(&batch.changes) else {
            return positions.to_vec();
        };

        // Rebase ladder: map the remote past each unconfirmed local change
        // (authority-first), and each local change past the remote.
        let mut b_cur = b_all;
        let mut new_unconf = Vec::with_capacity(self.collab.unconfirmed.len());
        for u_i in &self.collab.unconfirmed {
            let u_mapped = u_i.map(&b_cur, false);
            let b_next = b_cur.map(u_i, true);
            new_unconf.push(u_mapped);
            b_cur = b_next;
        }
        self.collab.unconfirmed = new_unconf;

        // b_cur is now the remote change over the current document.
        let applied = self.apply_change(&b_cur, batch.author, true);
        self.history.rebase_over(&applied);
        positions
            .iter()
            .map(|&p| applied.map_pos(p, Assoc::After))
            .collect()
    }

    // -- internals ----------------------------------------------------------

    fn push_log(&mut self, cs: &ChangeSet, author: AuthorId, time_ms: f64) {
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
            from: from.unwrap_or(0),
            ins_len: ins,
            del_len: del,
            preview,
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
        e.apply_edit(5, 5, ",", 2, 1.0); // "hello, world"
        assert_eq!(e.text(0, e.len()), "hello, world");
        assert_eq!(e.spans(0, e.len()), vec![(5, 1), (1, 2), (6, 1)]);
        assert!(e.check_invariants());
    }

    #[test]
    fn undo_redo_restores_text_and_authorship() {
        let mut e = Editor::new();
        e.load("abc", 1);
        e.apply_edit(3, 3, "XYZ", 2, 1.0); // "abcXYZ"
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
        e.apply_edit(0, 0, "X", 2, 1.0); // "Xhello": X=2, hello=1
        e.apply_edit(2, 4, "", 3, 2.0); // delete "el" (author 1) → "Xhlo"
        assert_eq!(e.text(0, e.len()), "Xhlo");
        e.undo().unwrap(); // restores "el" with author 1
        assert_eq!(e.text(0, e.len()), "Xhello");
        assert_eq!(e.spans(0, e.len()), vec![(1, 2), (5, 1)]);
    }

    #[test]
    fn lines_split_spans() {
        let mut e = Editor::new();
        e.load("ab\ncd", 1);
        e.apply_edit(3, 3, "Z", 2, 1.0); // "ab\nZcd": line1="Zcd"
        let lines = e.lines(0, e.line_count());
        assert_eq!(lines[0].text, "ab\n");
        assert_eq!(lines[0].spans, vec![(3, 1)]);
        assert_eq!(lines[1].text, "Zcd");
        assert_eq!(lines[1].spans, vec![(1, 2), (2, 1)]);
    }

    #[test]
    fn change_log_newest_first() {
        let mut e = Editor::new();
        e.load("", 1);
        e.apply_edit(0, 0, "a", 1, 1.0);
        e.apply_edit(1, 1, "b", 2, 2.0);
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
        e.apply_edit(1, 3, "", 2, 1.0); // delete "el"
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
        e.apply_edit(2, 2, "X", 2, 1.0);
        assert_eq!(e.text(0, e.len()), "aX🦀b");
    }
}
