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

use crate::step::{rebase_list_over_single, Step};

/// Undo/redo state. Each stack is a chain of groups (see module docs).
#[derive(Default)]
pub struct History {
    undo: Vec<Vec<Step>>,
    redo: Vec<Vec<Step>>,
    /// Steps pushed since the last unmatched `begin_group()`, buffered here
    /// instead of going straight onto `undo`. `None` when not grouping.
    pending: Option<Vec<Step>>,
    /// Nesting depth of `begin_group`/`end_group` calls — only the outermost
    /// `end_group()` flushes `pending`, so a grouped call (e.g. `insert_table`)
    /// can itself invoke another already-grouped operation without splitting
    /// the transaction.
    depth: u32,
}

impl History {
    pub fn new() -> Self {
        History::default()
    }

    pub fn clear(&mut self) {
        self.undo.clear();
        self.redo.clear();
        self.pending = None;
        self.depth = 0;
    }

    pub fn clear_redo(&mut self) {
        self.redo.clear();
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    /// Start (or extend, if already grouping) a transaction: steps pushed via
    /// `push_undo` until the matching `end_group()` coalesce into one undo
    /// entry. Nestable — only the outermost pair flushes.
    pub fn begin_group(&mut self) {
        self.depth += 1;
        if self.pending.is_none() {
            self.pending = Some(Vec::new());
        }
    }

    /// Close one `begin_group()`. At depth 0, flushes any buffered steps onto
    /// `undo` as a single group (a group that ended up empty — every step
    /// pushed inside it was itself a no-op — pushes nothing).
    pub fn end_group(&mut self) {
        if self.depth > 0 {
            self.depth -= 1;
        }
        if self.depth == 0 {
            if let Some(g) = self.pending.take() {
                if !g.is_empty() {
                    self.undo.push(g);
                }
            }
        }
    }

    /// Push one forward-application step. While a group is open (between
    /// `begin_group`/`end_group`), buffers into it instead of pushing a new
    /// top-level entry.
    pub fn push_undo(&mut self, s: Step) {
        if s.is_empty() {
            return;
        }
        match &mut self.pending {
            Some(buf) => buf.push(s),
            None => self.undo.push(vec![s]),
        }
    }

    /// Push one step directly as its own top-level redo entry (used by
    /// `Editor::undo`/`redo` for single ungrouped steps).
    pub fn push_redo(&mut self, s: Step) {
        if !s.is_empty() {
            self.redo.push(vec![s]);
        }
    }

    /// Push an already-assembled group of steps as one top-level undo entry
    /// (used by `Editor::redo` when replaying a whole batched group forward).
    pub fn push_undo_group(&mut self, steps: Vec<Step>) {
        if !steps.is_empty() {
            self.undo.push(steps);
        }
    }

    /// Push an already-assembled group of steps as one top-level redo entry
    /// (used by `Editor::undo` when unwinding a whole batched group).
    pub fn push_redo_group(&mut self, steps: Vec<Step>) {
        if !steps.is_empty() {
            self.redo.push(steps);
        }
    }

    /// Pop the most recent undo group, in push (forward-application) order —
    /// the caller replays it back-to-front.
    pub fn pop_undo(&mut self) -> Option<Vec<Step>> {
        self.undo.pop()
    }

    /// Pop the most recent redo group, in forward-application order — the
    /// caller replays it front-to-back.
    pub fn pop_redo(&mut self) -> Option<Vec<Step>> {
        self.redo.pop()
    }

    /// Rebase both chains over a just-applied remote step-list (over the same
    /// document the current top groups are over). Keeps undo working mid-collab.
    pub fn rebase_over(&mut self, remote: &[Step]) {
        rebase_topdown(&mut self.undo, remote);
        rebase_topdown(&mut self.redo, remote);
    }
}

fn rebase_topdown(stack: &mut Vec<Vec<Step>>, remote: &[Step]) {
    let old = std::mem::take(stack);
    let mut r = remote.to_vec();
    let mut rebuilt: Vec<Vec<Step>> = Vec::with_capacity(old.len());
    // Walk top (over the current doc) to bottom, group by group; within each
    // group, walk its own entries top (last pushed) to bottom the same way —
    // `r` carries down through both levels so later groups/entries rebase
    // over everything already unwound above them.
    for group in old.into_iter().rev() {
        let mut rebuilt_group: Vec<Step> = Vec::with_capacity(group.len());
        for entry in group.into_iter().rev() {
            // list_before = true so the remote (list) keeps authority (before=true)
            // and the entry maps over the remote with before=false.
            let (r_down, entry_new) = rebase_list_over_single(&r, &entry, true);
            r = r_down;
            for e in entry_new {
                if !e.is_empty() {
                    rebuilt_group.push(e);
                }
            }
        }
        rebuilt_group.reverse();
        if !rebuilt_group.is_empty() {
            rebuilt.push(rebuilt_group);
        }
    }
    rebuilt.reverse();
    *stack = rebuilt;
}
