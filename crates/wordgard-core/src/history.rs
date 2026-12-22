//! Undo/redo stacks of inverse `Step`s belonging to the local author.
//!
//! **Model: successive states.** Each stack is a chain of *groups* — the top
//! group is over the current document, the one below it is over the state
//! applying the top group would produce, and so on. Within a group, entries
//! are stored in push (= forward-application) order; undoing a group replays
//! its entries back-to-front (last-applied first), mirroring plain LIFO
//! semantics one level up. A group is the transaction/undo-batching unit
//! (`begin_group`/`end_group`): every step pushed between the two coalesces
//! into one undo/redo press instead of one per step.
//!
//! Local undo/redo is pure push/pop with no remapping: LIFO order guarantees
//! the popped group is always over the current document.
//!
//! Only a **remote** batch requires rebasing, done *top-down*: each entry is
//! mapped through the remote step-list (remote = authority) to stay aligned
//! with its state, and the remote is carried down past each entry (`before =
//! true`, the commuting partner). Entries that map to nothing are dropped; a
//! `Mark` entry may split into several (disjoint ranges commute, so the chain
//! stays valid). Groups are rebased as nested sub-chains so their internal
//! step order is preserved; a group that rebases down to zero surviving steps
//! is dropped from the stack entirely.
//!
//! One thing the mapping cannot see: text a peer deleted while our own delete
//! of it was still unconfirmed. Our step shrank by that text when it was
//! rebased, so the remote list that reaches the history no longer mentions
//! it, and an entry that re-inserts it would bring back text the peer's undo
//! brings back as well. The editor names those parts per `Replace` it sent
//! (see [`crate::step::rebase_lists_cuts`]); an entry linked to such a step
//! loses them from what it re-inserts, and the remote carried further down
//! deletes them again, as it did before our step hid that.

use crate::step::{rebase_list_over_single, Step};

/// Undo entries kept by default. Every remote batch rebases every entry on
/// both stacks, so an unbounded stack makes each remote edit slower the
/// longer a session runs. With typing coalescing on, 500 presses reach back
/// well past a typical editing session's useful history.
pub const DEFAULT_UNDO_LIMIT: usize = 500;

/// One entry of a stack. The id is new for every recorded entry and goes with
/// it through undo, redo and rebasing, and the later of two is the greater.
struct Group {
    id: u64,
    steps: Vec<Item>,
}

/// One step of an entry. `link` is the serial of the `Replace` this step
/// inverts (see `CollabClient::next_replace_serial`), kept so a rebase can
/// ask what a peer deleted of the same text while that step was unconfirmed.
struct Item {
    step: Step,
    link: Option<u64>,
}

/// A step with its link, as it goes into and comes out of an entry.
pub type LinkedStep = (Step, Option<u64>);

/// The parts of the text a linked step deleted that a peer deleted too, by
/// the step's serial: ascending ranges in the text its inverse re-inserts.
pub type Cuts<'a> = &'a dyn Fn(u64) -> Option<&'a [(usize, usize)]>;

/// Undo/redo state. Each stack is a chain of groups (see module docs).
pub struct History {
    undo: Vec<Group>,
    redo: Vec<Group>,
    /// Id of the next recorded entry.
    next_id: u64,
    /// Steps pushed since the last unmatched `begin_group()`, buffered here
    /// instead of going straight onto `undo`. `None` when not grouping.
    pending: Option<Vec<Item>>,
    /// Nesting depth of `begin_group`/`end_group` calls — only the outermost
    /// `end_group()` flushes `pending`, so a grouped call (e.g. `insert_table`)
    /// can itself invoke another already-grouped operation without splitting
    /// the transaction.
    depth: u32,
    /// Bumped by every change to the stacks, so a caller can tell whether
    /// anything was recorded, undone or rebased since it last looked.
    generation: u64,
    /// Most entries `undo` keeps; 0 keeps every one.
    limit: usize,
    /// Depth of `begin_untracked` calls. While above 0 a pushed step makes
    /// no entry: the stacks are carried over it as over a peer's step.
    untracked: u32,
}

impl Default for History {
    fn default() -> Self {
        History {
            undo: Vec::new(),
            redo: Vec::new(),
            next_id: 1,
            pending: None,
            depth: 0,
            generation: 0,
            limit: DEFAULT_UNDO_LIMIT,
            untracked: 0,
        }
    }
}

impl History {
    pub fn new() -> Self {
        History::default()
    }

    /// Keep at most `limit` undo entries (0 keeps all), dropping the oldest
    /// now if there are more. Dropping from the bottom of the chain is safe:
    /// every entry above it is still over the state below it.
    pub fn set_limit(&mut self, limit: usize) {
        self.generation += 1;
        self.limit = limit;
        self.trim();
    }

    fn trim(&mut self) {
        if self.limit > 0 && self.undo.len() > self.limit {
            let excess = self.undo.len() - self.limit;
            self.undo.drain(..excess);
        }
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn is_grouping(&self) -> bool {
        self.depth > 0
    }

    pub fn clear(&mut self) {
        self.generation += 1;
        self.undo.clear();
        self.redo.clear();
        self.pending = None;
        self.depth = 0;
    }

    /// Fold the top undo entry into the one below it, so one press undoes
    /// both. The two stay a valid chain: the top entry's steps are over the
    /// state the lower entry's steps produce, and undo replays the merged
    /// entry back to front.
    pub fn merge_top_two(&mut self) {
        if self.undo.len() < 2 {
            return;
        }
        self.generation += 1;
        let top = self.undo.pop().unwrap();
        self.undo.last_mut().unwrap().steps.extend(top.steps);
    }

    /// A new local edit drops what could be redone, unless the edit is
    /// untracked: then redo is carried over it like undo.
    pub fn clear_redo(&mut self) {
        if self.untracked == 0 {
            self.redo.clear();
        }
    }

    /// Until the matching [`History::end_untracked`], steps pushed for undo
    /// make no entry and clear no redo. Each one is a change the user did
    /// not make (a host's automatic edit), so undo must skip it and still
    /// find the entries around it in the right place: they are rebased over
    /// the step as they are over a remote one. Nestable.
    pub fn begin_untracked(&mut self) {
        self.untracked += 1;
    }

    pub fn end_untracked(&mut self) {
        self.untracked = self.untracked.saturating_sub(1);
    }

    pub fn is_untracked(&self) -> bool {
        self.untracked > 0
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty() || self.pending.as_ref().is_some_and(|p| !p.is_empty())
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    /// Id of the entry the next undo takes, 0 when there is none.
    pub fn undo_id(&self) -> u64 {
        match &self.pending {
            Some(p) if !p.is_empty() => self.next_id,
            _ => self.undo.last().map_or(0, |g| g.id),
        }
    }

    /// Id of the entry the next redo takes, 0 when there is none.
    pub fn redo_id(&self) -> u64 {
        self.redo.last().map_or(0, |g| g.id)
    }

    /// Record `steps` as a new undo entry.
    fn push_new(&mut self, steps: Vec<Item>) {
        let id = self.next_id;
        self.next_id += 1;
        self.undo.push(Group { id, steps });
        self.trim();
    }

    /// Start (or extend, if already grouping) a transaction: steps pushed via
    /// `push_undo` until the matching `end_group()` coalesce into one undo
    /// entry. Nestable — only the outermost pair flushes.
    pub fn begin_group(&mut self) {
        self.generation += 1;
        self.depth += 1;
        if self.pending.is_none() {
            self.pending = Some(Vec::new());
        }
    }

    /// Close one `begin_group()`. At depth 0, flushes any buffered steps onto
    /// `undo` as a single group (a group that ended up empty — every step
    /// pushed inside it was itself a no-op — pushes nothing).
    pub fn end_group(&mut self) {
        self.generation += 1;
        if self.depth > 0 {
            self.depth -= 1;
        }
        if self.depth == 0 {
            if let Some(g) = self.pending.take() {
                if !g.is_empty() {
                    self.push_new(g);
                }
            }
        }
    }

    /// Push one forward-application step. While a group is open (between
    /// `begin_group`/`end_group`), buffers into it instead of pushing a new
    /// top-level entry.
    pub fn push_undo(&mut self, s: Step) {
        self.push_item(Item { step: s, link: None });
    }

    /// [`History::push_undo`] for the inverse of a `Replace` going onto the
    /// unconfirmed list with serial `link`.
    pub fn push_undo_linked(&mut self, s: Step, link: u64) {
        self.push_item(Item {
            step: s,
            link: Some(link),
        });
    }

    fn push_item(&mut self, item: Item) {
        if item.step.is_empty() {
            return;
        }
        if self.untracked > 0 {
            // The pushed step inverts the one just applied, and the stacks
            // are still over the document from before it.
            self.rebase_over(&[item.step.invert()]);
            return;
        }
        self.generation += 1;
        match &mut self.pending {
            Some(buf) => buf.push(item),
            None => self.push_new(vec![item]),
        }
    }

    /// Push an already-assembled group of steps, each with its link if it
    /// has one, as one top-level undo entry (used by `Editor::redo` when
    /// replaying a whole batched group forward).
    pub fn push_undo_group(&mut self, id: u64, steps: Vec<LinkedStep>) {
        self.generation += 1;
        if !steps.is_empty() {
            self.undo.push(Group {
                id,
                steps: items(steps),
            });
            self.trim();
        }
    }

    /// Push an already-assembled group of steps as one top-level redo entry
    /// (used by `Editor::undo` when unwinding a whole batched group).
    pub fn push_redo_group(&mut self, id: u64, steps: Vec<LinkedStep>) {
        self.generation += 1;
        if !steps.is_empty() {
            self.redo.push(Group {
                id,
                steps: items(steps),
            });
        }
    }

    /// Pop the most recent undo group and its id, in push (forward-application)
    /// order, each step with its link if it has one. The caller replays it
    /// back-to-front.
    pub fn pop_undo(&mut self) -> Option<(u64, Vec<LinkedStep>)> {
        self.generation += 1;
        self.seal_pending();
        self.undo.pop().map(|g| (g.id, linked(g.steps)))
    }

    /// Pop the most recent redo group and its id, in forward-application
    /// order. The caller replays it front-to-back.
    pub fn pop_redo(&mut self) -> Option<(u64, Vec<LinkedStep>)> {
        self.generation += 1;
        self.seal_pending();
        self.redo.pop().map(|g| (g.id, linked(g.steps)))
    }

    /// An open group's buffered steps sit above the top of `undo`, so an
    /// undo or redo inside the group must see them there first. Moves them
    /// onto `undo` as their own entry and leaves the group open, so steps
    /// pushed before the matching `end_group()` form the next entry. Without
    /// this, an undo mid-group (or after a `begin_group` whose `end_group`
    /// never came) pops an older entry that is not over the current doc.
    fn seal_pending(&mut self) {
        if let Some(buf) = self.pending.as_mut().filter(|b| !b.is_empty()) {
            let steps = std::mem::take(buf);
            self.push_new(steps);
        }
    }

    /// Rebase both chains over a just-applied remote step-list (over the same
    /// document the current top groups are over). Keeps undo working mid-collab.
    ///
    /// Remote steps never join an open group (they are not ours to undo),
    /// but the group's buffered steps are the top of the undo chain, so they
    /// rebase first and the remote carries down from them into `undo`. The
    /// group stays open even if every buffered step rebases away.
    pub fn rebase_over(&mut self, remote: &[Step]) {
        self.rebase_over_cut(remote, &|_| None);
    }

    /// [`History::rebase_over`] for a peer's batch: `cuts` names what the
    /// batch deleted of the text each still unconfirmed `Replace` deleted
    /// (see the module docs).
    pub fn rebase_over_cut(&mut self, remote: &[Step], cuts: Cuts) {
        self.generation += 1;
        let mut r = remote.to_vec();
        if let Some(buf) = self.pending.take() {
            let (rebuilt, r_down) = rebase_group(buf, r, Replay::BackToFront, cuts);
            self.pending = Some(rebuilt);
            r = r_down;
        }
        rebase_topdown(&mut self.undo, r, Replay::BackToFront, cuts);
        rebase_topdown(&mut self.redo, remote.to_vec(), Replay::FrontToBack, cuts);
    }
}

fn items(steps: Vec<LinkedStep>) -> Vec<Item> {
    let item = |(step, link)| Item { step, link };
    steps.into_iter().map(item).collect()
}

fn linked(items: Vec<Item>) -> Vec<LinkedStep> {
    items.into_iter().map(|i| (i.step, i.link)).collect()
}

/// Which end of a group is over the newest doc state: the entry its replay
/// applies first. Undo replays back to front, so an undo group's last entry
/// is; redo replays front to back, so a redo group's first entry is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Replay {
    BackToFront,
    FrontToBack,
}

/// Rebase one group's entries over `r` (over the doc the group's
/// first-replayed entry is over), walking them in replay order. Returns the
/// rebuilt group in its stored order and `r` carried down below it.
fn rebase_group(
    group: Vec<Item>,
    mut r: Vec<Step>,
    replay: Replay,
    cuts: Cuts,
) -> (Vec<Item>, Vec<Step>) {
    let mut entries = group;
    if replay == Replay::BackToFront {
        entries.reverse();
    }
    let mut rebuilt_group: Vec<Item> = Vec::with_capacity(entries.len());
    for Item { step, link } in entries {
        // What a peer deleted of the text this entry re-inserts comes off
        // the entry, and goes back into the remote below it: the state
        // under the entry has that text again, and the entries there were
        // recorded against it.
        let (entry, again) = match (&step, link.and_then(cuts)) {
            (Step::Replace(cs), Some(cut)) => {
                let (kept, again) = cs.without_inserted(cut);
                (Step::Replace(kept), Some(Step::Replace(again)))
            }
            _ => (step, None),
        };
        // list_before = true so the remote (list) keeps authority (before=true)
        // and the entry maps over the remote with before=false.
        let (mut r_down, entry_new) = rebase_list_over_single(&r, &entry, true);
        if let Some(again) = again {
            r_down.insert(0, again);
        }
        r = r_down;
        for e in entry_new {
            if !e.is_empty() {
                // Only a `Replace` is linked, and it maps to one step.
                rebuilt_group.push(Item { step: e, link });
            }
        }
    }
    if replay == Replay::BackToFront {
        rebuilt_group.reverse();
    }
    (rebuilt_group, r)
}

fn rebase_topdown(stack: &mut Vec<Group>, remote: Vec<Step>, replay: Replay, cuts: Cuts) {
    let old = std::mem::take(stack);
    let mut r = remote;
    let mut rebuilt: Vec<Group> = Vec::with_capacity(old.len());
    // Walk top (over the current doc) to bottom, group by group, so `r`
    // carries down past everything already unwound above each group.
    for Group { id, steps } in old.into_iter().rev() {
        let (steps, r_down) = rebase_group(steps, r, replay, cuts);
        r = r_down;
        if !steps.is_empty() {
            rebuilt.push(Group { id, steps });
        }
    }
    rebuilt.reverse();
    *stack = rebuilt;
}
