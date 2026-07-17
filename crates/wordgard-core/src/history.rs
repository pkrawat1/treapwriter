//! Undo/redo stacks of inverse `Step`s belonging to the local author.
//!
//! **Model: successive states.** Each stack is a *chain* — the top entry is over
//! the current document, the one below it is over the state applying the top
//! would produce, and so on. Local undo/redo is pure push/pop with no remapping:
//! LIFO order guarantees the popped entry is always over the current document.
//!
//! Only a **remote** batch requires rebasing, done *top-down*: each entry is
//! mapped through the remote step-list (remote = authority) to stay aligned with
//! its state, and the remote is carried down past each entry (`before = true`,
//! the commuting partner). Entries that map to nothing are dropped; a `Mark`
//! entry may split into several (disjoint ranges commute, so the chain stays
//! valid).

use crate::step::{rebase_list_over_single, Step};

/// Undo/redo state. Each stack is a chain of inverse steps (see module docs).
#[derive(Default)]
pub struct History {
    undo: Vec<Step>,
    redo: Vec<Step>,
}

impl History {
    pub fn new() -> Self {
        History::default()
    }

    pub fn clear(&mut self) {
        self.undo.clear();
        self.redo.clear();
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

    pub fn push_undo(&mut self, s: Step) {
        if !s.is_empty() {
            self.undo.push(s);
        }
    }

    pub fn push_redo(&mut self, s: Step) {
        if !s.is_empty() {
            self.redo.push(s);
        }
    }

    pub fn pop_undo(&mut self) -> Option<Step> {
        self.undo.pop()
    }

    pub fn pop_redo(&mut self) -> Option<Step> {
        self.redo.pop()
    }

    /// Rebase both chains over a just-applied remote step-list (over the same
    /// document the current top entries are over). Keeps undo working mid-collab.
    pub fn rebase_over(&mut self, remote: &[Step]) {
        rebase_topdown(&mut self.undo, remote);
        rebase_topdown(&mut self.redo, remote);
    }
}

fn rebase_topdown(stack: &mut Vec<Step>, remote: &[Step]) {
    let old = std::mem::take(stack);
    let mut r = remote.to_vec();
    let mut rebuilt: Vec<Step> = Vec::with_capacity(old.len());
    // Walk top (over the current doc) to bottom. `r` is a successive list, so
    // carrying it down past an entry needs the ladder (each remote step has its
    // own base) — `rebase_list_over_single` maps the whole list over the entry
    // and returns the entry mapped past the whole list in one pass.
    for entry in old.into_iter().rev() {
        // list_before = true so the remote (list) keeps authority (before=true)
        // and the entry maps over the remote with before=false.
        let (r_down, entry_new) = rebase_list_over_single(&r, &entry, true);
        r = r_down;
        for e in entry_new {
            if !e.is_empty() {
                rebuilt.push(e);
            }
        }
    }
    rebuilt.reverse();
    *stack = rebuilt;
}
