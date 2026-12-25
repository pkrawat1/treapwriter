//! What a Word file has around its text ([`attr::PAGE`]) stays with the
//! document when the block it is on goes, as in Word, where the pages stay when
//! all the text on them is deleted.
//!
//! It is on a block because that is all a client from before this knows how to
//! save, undo and send. Two people who each delete a block can then lose it
//! between them: one moves it to the block that the other takes out. Whoever's
//! edit comes second at the server sees both, and puts it on the block that is
//! first now. A client that only looks on keeps it in mind ([`Editor::page`])
//! and puts it back with its own next edit, in case the second one was too old
//! to do so.

use super::*;
use crate::rebase::text_change;

/// Each can be megabytes, and there is one for each file opened over another.
const PAGE_EDITS_KEPT: usize = 8;

/// The page of a document that had one before another took its place. Without
/// it the one before would look lost to everybody else.
const NO_PAGE: &str = "{}";

/// What the edit with the undo entry `id` made of the page.
pub(super) struct PageEdit {
    id: u64,
    was: Option<Arc<str>>,
    now: Option<Arc<str>>,
}

/// What the [`attr::PAGE`] steps among `steps` say last, if there are any.
fn page_said(steps: &[Step]) -> Option<Option<&str>> {
    steps.iter().rev().find_map(|s| match s {
        Step::BlockAttr { key, value, .. } if key == attr::PAGE => Some(value.as_deref()),
        _ => None,
    })
}

/// Whether `doc`, which `steps` apply to, has text, and they take out all of it.
fn takes_all(doc: &Doc, steps: &[Step]) -> bool {
    // What is left of it: each stretch as it was, and where it is.
    let mut left = vec![(0, doc.len(), 0)];
    for cs in steps.iter().filter_map(text_change) {
        let mut next = Vec::new();
        let (mut at, mut new) = (0, 0);
        for s in &cs.sections {
            match s {
                Section::Retain(n) => {
                    for &(from, to, there) in &left {
                        let (a, b) = (there.max(at), (there + to - from).min(at + n));
                        if a < b {
                            next.push((from + a - there, from + b - there, new + a - at));
                        }
                    }
                    (at, new) = (at + n, new + n);
                }
                Section::Replace { del_len_u16, ins_len_u16, .. } => (at, new) = (at + del_len_u16, new + ins_len_u16),
            }
        }
        left = next;
    }
    let is_text = |c: char| c != SENTINEL_OPEN && c != SENTINEL_CLOSE;
    let has_text = |from, to| doc.raw(from, to).contains(is_text);
    has_text(0, doc.len()) && !left.iter().any(|&(from, to, _)| has_text(from, to))
}

impl Editor {
    /// The [`attr::PAGE`] of the document. No other call tells it, but for the
    /// steps and snapshots it goes with: a view reads a block again with each
    /// key typed in it.
    pub fn page(&self) -> Option<&str> {
        let page = self.page_there().or(self.lost_page.as_ref())?;
        (**page != *NO_PAGE).then_some(page)
    }

    fn page_there(&self) -> Option<&Arc<str>> {
        self.blocks.page().map(|(_, page)| page)
    }

    /// Give the document `page` in the place of the one it has. With `None` it
    /// has none, as ahead of another document that comes in the place of this one.
    pub fn set_page(&mut self, page: Option<&str>, author: AuthorId, time_ms: f64) {
        if page.is_some_and(|page| !attr::valid(attr::PAGE, page)) {
            return;
        }
        let was = self.page_there().or(self.lost_page.as_ref()).cloned();
        if was.is_none() && page.is_none() {
            return;
        }
        let top = self.history.undo_id();
        self.begin_undo_group();
        self.put_page(page.unwrap_or(NO_PAGE), author, time_ms);
        let id = self.history.undo_id();
        self.end_undo_group();
        self.chose_page = true;
        let now = self.page_there().cloned();
        match self.page_edits.last_mut().filter(|e| e.id == id) {
            Some(edit) => edit.now = now,
            None if id != top => self.page_edits.push(PageEdit { id, was, now }),
            None => {}
        }
        let old = self.page_edits.len().saturating_sub(PAGE_EDITS_KEPT);
        self.page_edits.drain(..old);
    }

    /// Put the page back on the first block if the one that had it is gone. A
    /// host calls this after each edit of the user's. It is no undo entry: an
    /// undo of the edit brings back the block with what it had.
    pub fn keep_page(&mut self, author: AuthorId, time_ms: f64) {
        let Some(page) = self.lost_page.clone().filter(|_| self.blocks.page().is_none()) else {
            return;
        };
        self.begin_untracked();
        self.set_block_attr_inner(0, attr::PAGE, Some(&page), author, time_ms);
        self.end_untracked();
    }

    fn put_page(&mut self, page: &str, author: AuthorId, time_ms: f64) {
        while let Some((open, _)) = self.blocks.page().filter(|p| p.0 > 0) {
            self.set_block_attr_inner(open, attr::PAGE, None, author, time_ms);
        }
        self.set_block_attr_inner(0, attr::PAGE, Some(page), author, time_ms);
    }

    /// Whether the undo entry `id` changes the page.
    pub(super) fn changes_page(&self, id: u64) -> bool {
        self.page_edits.iter().any(|e| e.id == id)
    }

    /// The entry `id` has been undone or redone. If it changes the page, and a
    /// peer has moved that to another block since, this is still to be done.
    pub(super) fn page_replayed(&mut self, id: u64, replayed: Replayed) {
        let Some(edit) = self.page_edits.iter().find(|e| e.id == id) else {
            return;
        };
        self.chose_page = true;
        let (from, to) = match replayed {
            Replayed::Undo => (&edit.now, edit.was.clone()),
            Replayed::Redo => (&edit.was, edit.now.clone()),
        };
        let now = self.page_there();
        if now == to.as_ref() {
            self.lost_page = None;
        } else if now.is_none() || now == from.as_ref() {
            self.begin_untracked();
            self.put_page(to.as_deref().unwrap_or(NO_PAGE), self.local_author, self.last_time);
            self.end_untracked();
        }
    }

    /// The page this client's unconfirmed steps give the document, if they do
    /// more than move the one it has to another block.
    pub(super) fn page_waiting(&mut self) -> Option<Arc<str>> {
        let said = page_said(&self.collab.unconfirmed);
        self.chose_page &= said.is_some();
        said.flatten().filter(|_| self.chose_page).map(Arc::from)
    }

    /// See to the page after a peer's `batch`, which they made on the document
    /// `base`. `ours` is what [`Editor::page_waiting`] was ahead of it, and
    /// `waits` says that edits of ours are still to go to the server behind the
    /// batch. Returns the steps.
    pub(super) fn page_after(
        &mut self,
        batch: &[Step],
        base: &Doc,
        ours: Option<Arc<str>>,
        waits: bool,
    ) -> Vec<Step> {
        let theirs = page_said(batch);
        match ours.as_deref().or(theirs.flatten()) {
            Some(page) if self.page_there().map(|p| &**p) != Some(page) => self.lost_page = Some(page.into()),
            Some(_) => self.lost_page = None,
            None if self.page_there().is_some() || self.lost_page.is_none() => return Vec::new(),
            // The undo of the first file with a page. A client from before this
            // says nothing when it opens a file without one. That can only be
            // told from a delete while the page is where the batch found it.
            None if theirs.is_some() || (!waits && takes_all(base, batch)) => self.lost_page = None,
            None => {}
        }
        let Some(page) = self.lost_page.clone().filter(|_| waits) else {
            return Vec::new();
        };
        let mut steps = Vec::new();
        let mut set = |e: &mut Self, open_pos: usize, value: Option<&str>| {
            let step = Step::BlockAttr {
                open_pos,
                key: attr::PAGE.to_string(),
                value: value.map(str::to_string),
                prev: e.blocks.attr_at(open_pos, attr::PAGE).map(str::to_string),
            };
            e.apply_block_attr(&step);
            steps.push(step);
        };
        while let Some((open, _)) = self.blocks.page().filter(|p| p.0 > 0) {
            set(self, open, None);
        }
        set(self, 0, Some(&page));
        self.history.rebase_over(&steps);
        steps
    }
}
