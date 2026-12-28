//! What is the document's and not a block's ([`attr::OF_DOCUMENT`]), which is
//! what a Word file has around its text and the page setup, stays when the
//! block it is on goes, as in Word, where the pages stay when all the text on
//! them is deleted.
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

const COUNT: usize = attr::OF_DOCUMENT.len();
/// Where [`attr::PAGE`] is among them.
const PAGE: usize = 0;

/// One value for each of [`attr::OF_DOCUMENT`].
pub(super) type Held = [Option<Arc<str>>; COUNT];

/// How many edits of number `which` are kept. A page can be megabytes, and
/// there is one for each file opened over another.
const fn edits_kept(which: usize) -> usize {
    if which == PAGE {
        8
    } else {
        64
    }
}

/// The value of a document that had one before another took its place. Without
/// it the one before would look lost to everybody else.
const fn none_of(which: usize) -> &'static str {
    if which == PAGE {
        "{}"
    } else {
        ""
    }
}

/// `value` of number `which`, or `None` for one that says there is none.
fn said_by(which: usize, value: &Option<Arc<str>>) -> Option<&str> {
    value.as_deref().filter(|value| *value != none_of(which))
}

/// What the edit with the undo entry `id` made of number `which`.
pub(super) struct PageEdit {
    id: u64,
    which: usize,
    was: Option<Arc<str>>,
    now: Option<Arc<str>>,
}

/// What the steps among `steps` say last of each, if they do. One that takes it
/// off a block says nothing of the document while they leave it on another: an
/// undo brings back the first block with it, and then clears the one it was
/// moved to.
fn said(steps: &[Step]) -> [Option<Option<&str>>; COUNT] {
    let mut said = [None; COUNT];
    // Which of them, on what block, and the value.
    let mut on: Vec<(usize, usize, &str)> = Vec::new();
    for step in steps {
        match step {
            Step::Replace(cs) => on.retain_mut(|(_, open, _)| match place_after(cs, *open) {
                Some(at) => {
                    *open = at;
                    true
                }
                None => false,
            }),
            Step::BlockAttr { open_pos, key, value, .. } => {
                let Some(which) = attr::of_document(key) else { continue };
                on.retain(|o| (o.0, o.1) != (which, *open_pos));
                on.extend(value.as_deref().map(|value| (which, *open_pos, value)));
                let left = on.iter().filter(|o| o.0 == which).min_by_key(|o| o.1);
                // Whoever finds it on the first block clears the others and has
                // no step for the first, so that alone is not the document
                // having none.
                if value.is_none() && left.is_none() && *open_pos > 0 {
                    continue;
                }
                said[which] = Some(value.as_deref().or(left.map(|o| o.2)));
            }
            _ => {}
        }
    }
    said
}

/// Where the unit at `pos` is after `cs`, or `None` if that deletes it.
fn place_after(cs: &ChangeSet, pos: usize) -> Option<usize> {
    let (mut old, mut new) = (0usize, 0usize);
    for s in &cs.sections {
        match s {
            Section::Retain(n) if pos < old + n => break,
            Section::Retain(n) => (old, new) = (old + n, new + n),
            Section::Replace { del_len_u16, .. } if pos < old + del_len_u16 => return None,
            Section::Replace { ins_len_u16, del_len_u16, .. } => (old, new) = (old + del_len_u16, new + ins_len_u16),
        }
    }
    Some(new + pos - old)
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
        self.of_document(PAGE)
    }

    /// The page setup of the document: those of [`attr::OF_DOCUMENT`] it has,
    /// but for [`attr::PAGE`].
    pub fn page_setup(&self) -> Vec<(&'static str, &str)> {
        let all = attr::OF_DOCUMENT.iter().enumerate().skip(PAGE + 1);
        all.filter_map(|(which, key)| Some((*key, self.of_document(which)?))).collect()
    }

    fn of_document(&self, which: usize) -> Option<&str> {
        let value = self.held(which)?;
        (**value != *none_of(which)).then_some(value)
    }

    /// What went with a block just now is ahead of what another block has from
    /// before that.
    fn held(&self, which: usize) -> Option<&Arc<str>> {
        let (lost, there) = (self.lost[which].as_ref(), self.there(which));
        if self.just_lost & 1 << which != 0 {
            lost.or(there)
        } else {
            there.or(lost)
        }
    }

    fn there(&self, which: usize) -> Option<&Arc<str>> {
        self.blocks.of_document(which).map(|(_, value)| value)
    }

    /// Give the document `page` in the place of the one it has. With `None` it
    /// has none, and no page setup, as ahead of another document that comes in
    /// the place of this one.
    pub fn set_page(&mut self, page: Option<&str>, author: AuthorId, time_ms: f64) {
        if page.is_some_and(|page| !attr::valid(attr::PAGE, page)) {
            return;
        }
        if page.is_some() {
            return self.set_of_document(PAGE, page, author, time_ms);
        }
        self.begin_undo_group();
        (0..COUNT).for_each(|which| self.set_of_document(which, None, author, time_ms));
        self.end_undo_group();
    }

    /// Give the document `value`, a valid one, for number `which`. A document
    /// that never had one says nothing of having none.
    pub(super) fn set_of_document(&mut self, which: usize, value: Option<&str>, author: AuthorId, time_ms: f64) {
        let was = self.held(which).cloned();
        if was.is_none() && value.is_none() {
            return;
        }
        self.begin_undo_group();
        self.put_of_document(which, value.unwrap_or(none_of(which)), author, time_ms);
        let id = self.history.undo_id();
        self.end_undo_group();
        self.chose |= 1 << which;
        let now = self.there(which).cloned();
        if now == was || self.history.is_untracked() {
            return;
        }
        match self.page_edits.iter_mut().rev().find(|e| e.which == which).filter(|e| e.id == id) {
            Some(edit) => edit.now = now,
            None => self.page_edits.push(PageEdit { id, which, was, now }),
        }
        let mut old = self.page_edits.iter().filter(|e| e.which == which).count().saturating_sub(edits_kept(which));
        self.page_edits.retain(|e| {
            let goes = e.which == which && old > 0;
            old -= usize::from(goes);
            !goes
        });
    }

    /// Put what is the document's back on the first block if the one that had
    /// it is gone. A host calls this after each edit of the user's. It is no
    /// undo entry: an undo of the edit brings back the block with what it had.
    pub fn keep_page(&mut self, author: AuthorId, time_ms: f64) {
        for which in 0..COUNT {
            let gone = self.just_lost & 1 << which != 0 || self.there(which).is_none();
            let Some(value) = self.lost[which].clone().filter(|_| gone) else { continue };
            self.begin_untracked();
            self.put_of_document(which, &value, author, time_ms);
            self.end_untracked();
        }
    }

    /// The blocks that open in `[from, to)` are about to go.
    pub(super) fn keep_in_mind(&mut self, from: usize, to: usize) {
        for which in (0..COUNT).filter(|which| self.blocks.has_of_document(*which)) {
            let first = self.blocks.of_document(which).filter(|(open, _)| (from..to).contains(open));
            if let Some(value) = first.map(|(_, value)| value.clone()) {
                if self.just_lost & 1 << which == 0 {
                    self.lost[which] = Some(value);
                    self.just_lost |= 1 << which;
                }
            }
        }
    }

    /// Another block can have one too, from an undo that brought that back. It
    /// gets the value as well, so that no step says there is none: once a peer
    /// has deleted the first block that would be all that is left to hear. A
    /// page is too large for that.
    fn put_of_document(&mut self, which: usize, value: &str, author: AuthorId, time_ms: f64) {
        let others = Some(value).filter(|_| which != PAGE);
        for open in self.blocks.all_of_document(which).into_iter().filter(|open| *open > 0) {
            self.set_block_attr_inner(open, attr::OF_DOCUMENT[which], others, author, time_ms);
        }
        self.set_block_attr_inner(0, attr::OF_DOCUMENT[which], Some(value), author, time_ms);
        self.forget_lost(which);
    }

    pub(super) fn forget_lost(&mut self, which: usize) {
        self.lost[which] = None;
        self.just_lost &= !(1 << which);
    }

    /// Whether the blocks have `value` for number `which` and no other.
    fn agrees(&self, which: usize, value: Option<&str>) -> bool {
        let has = |open: usize| self.blocks.attr_at(open, attr::OF_DOCUMENT[which]);
        let same = self.there(which).map(|v| &**v) == value;
        same && (which == PAGE || self.blocks.all_of_document(which).into_iter().all(|open| has(open) == value))
    }

    /// The undo entry `id` is no more.
    pub(super) fn forget_page_edits(&mut self, id: u64) {
        self.page_edits.retain(|e| e.id != id);
    }

    /// Whether the undo entry `id` changes number `which`.
    pub(super) fn changes_page(&self, id: u64, which: usize) -> bool {
        self.page_edits.iter().any(|e| e.id == id && e.which == which)
    }

    /// The edits of the entry `id`, each as its number, the value it replaces
    /// when it is `replayed`, and the one it puts there.
    fn page_replays(&self, id: u64, replayed: Replayed) -> impl Iterator<Item = (usize, &Option<Arc<str>>, &Option<Arc<str>>)> {
        self.page_edits.iter().filter(move |e| e.id == id).map(move |e| match replayed {
            Replayed::Undo => (e.which, &e.now, &e.was),
            Replayed::Redo => (e.which, &e.was, &e.now),
        })
    }

    /// Whether an undo or redo of the entry `id` has something to do to what is
    /// the document's, though a peer took out the block this was on.
    pub(super) fn page_has_more(&self, id: u64, replayed: Replayed) -> bool {
        let mut edits = self.page_replays(id, replayed);
        edits.any(|(which, from, to)| said_by(which, from) != said_by(which, to) && self.of_document(which) == said_by(which, from))
    }

    /// What is the document's now.
    pub(super) fn held_now(&self) -> Held {
        std::array::from_fn(|which| self.held(which).cloned())
    }

    /// The entry `id` has been undone or redone in a document that had `held`.
    /// What it changes of the document's own is another value now, unless a peer
    /// has changed that since, and what it does not change is as it was. The
    /// steps alone may miss that: a peer may have moved it to another block, and
    /// a block that is back has what the document had when it went.
    pub(super) fn page_replayed(&mut self, id: Option<u64>, replayed: Replayed, held: Held) {
        let Some(id) = id else {
            return;
        };
        for (which, held) in held.into_iter().enumerate() {
            let edit = self.page_replays(id, replayed).find(|e| e.0 == which);
            let changed = edit.filter(|(_, from, _)| said_by(which, &held) == said_by(which, from)).map(|e| e.2.clone());
            if edit.is_some() {
                self.chose |= 1 << which;
            }
            let value = changed.unwrap_or(held);
            if !self.agrees(which, value.as_deref()) {
                self.begin_untracked();
                self.put_of_document(which, value.as_deref().unwrap_or(none_of(which)), self.local_author, self.last_time);
                self.end_untracked();
            }
            self.forget_lost(which);
        }
    }

    /// What this client's unconfirmed steps give the document, of that which
    /// they do more with than move it to another block.
    pub(super) fn page_waiting(&mut self) -> Held {
        let mut waiting = Held::default();
        if self.chose == 0 {
            return waiting;
        }
        for (which, said) in said(&self.collab.unconfirmed).into_iter().enumerate() {
            if said.is_none() {
                self.chose &= !(1 << which);
            }
            waiting[which] = said.flatten().filter(|_| self.chose & 1 << which != 0).map(Arc::from);
        }
        waiting
    }

    /// See to what is the document's after a peer's `batch`, which they made on
    /// the document `base`. `ours` is what [`Editor::page_waiting`] was ahead of
    /// it, `had` what [`Editor::held_now`] was, and `waits` says that edits of
    /// ours are still to go to the server behind the batch. Returns the steps.
    pub(super) fn page_after(&mut self, batch: &[Step], base: &Doc, ours: &Held, had: &Held, waits: bool) -> Vec<Step> {
        let theirs = said(batch);
        self.just_lost = 0;
        let mut takes_all_of_it = None;
        for which in 0..COUNT {
            match ours[which].as_deref().or(theirs[which].flatten()) {
                Some(value) if self.there(which).map(|v| &**v) != Some(value) => self.lost[which] = Some(value.into()),
                Some(_) => self.lost[which] = None,
                None if self.there(which).is_some() => {}
                // Taken off the last block that had it here, by a peer who has
                // it on their first one, which an edit of ours took out.
                None if self.lost[which].is_none() && theirs[which].is_none() => self.lost[which] = had[which].clone(),
                None if self.lost[which].is_none() => {}
                None if theirs[which].is_some() => self.lost[which] = None,
                // The undo of the first file with a page. A client from before this
                // says nothing when it opens a file without one. That can only be
                // told from a delete while the page is where the batch found it.
                None if !waits && *takes_all_of_it.get_or_insert_with(|| takes_all(base, batch)) => self.lost[which] = None,
                None => {}
            }
        }
        if !waits {
            return Vec::new();
        }
        let mut steps = Vec::new();
        for which in 0..COUNT {
            let Some(value) = self.lost[which].clone() else { continue };
            if ours[which].is_none() && theirs[which].flatten().is_none() && self.there(which).is_some() {
                continue;
            }
            let others = Some(&*value).filter(|_| which != PAGE);
            for open in self.blocks.all_of_document(which).into_iter().filter(|open| *open > 0) {
                self.move_of_document(which, open, others, &mut steps);
            }
            self.move_of_document(which, 0, Some(&value), &mut steps);
        }
        if !steps.is_empty() {
            self.history.rebase_over(&steps);
        }
        steps
    }

    fn move_of_document(&mut self, which: usize, open_pos: usize, value: Option<&str>, steps: &mut Vec<Step>) {
        let key = attr::OF_DOCUMENT[which];
        let step = Step::BlockAttr {
            open_pos,
            key: key.to_string(),
            value: value.map(str::to_string),
            prev: self.blocks.attr_at(open_pos, key).map(str::to_string),
        };
        self.apply_block_attr(&step);
        steps.push(step);
    }
}
