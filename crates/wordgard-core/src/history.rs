//! Undo/redo stacks of inverted, filled `ChangeSet`s belonging to the local
//! author.
//!
//! **Invariant: every stored entry is over the *current* document.** The
//! `Editor` maintains this by mapping the relevant stack(s) over *every* change
//! it applies (local edit, remote batch, undo, redo). That is what lets undo
//! keep working mid-collab: a remote batch simply maps every entry through
//! itself (`before = false`, authority-first), and entries that map to nothing
//! (fully superseded) are dropped.

use crate::change::ChangeSet;

/// Undo/redo state. Entries are inverse changes over the current document.
#[derive(Default)]
pub struct History {
    undo: Vec<ChangeSet>,
    redo: Vec<ChangeSet>,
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

    pub fn push_undo(&mut self, c: ChangeSet) {
        if !c.is_empty() {
            self.undo.push(c);
        }
    }

    pub fn push_redo(&mut self, c: ChangeSet) {
        if !c.is_empty() {
            self.redo.push(c);
        }
    }

    pub fn pop_undo(&mut self) -> Option<ChangeSet> {
        self.undo.pop()
    }

    pub fn pop_redo(&mut self) -> Option<ChangeSet> {
        self.redo.pop()
    }

    /// Map the undo stack over `over` (a just-applied change), dropping entries
    /// that become identities.
    pub fn map_undo(&mut self, over: &ChangeSet) {
        map_stack(&mut self.undo, over);
    }

    /// Map both stacks over `over` (used when a remote/undo/redo change is
    /// applied, so surviving entries stay valid over the new document).
    pub fn map_both(&mut self, over: &ChangeSet) {
        map_stack(&mut self.undo, over);
        map_stack(&mut self.redo, over);
    }
}

fn map_stack(stack: &mut Vec<ChangeSet>, over: &ChangeSet) {
    let mut kept = Vec::with_capacity(stack.len());
    for c in stack.drain(..) {
        let mapped = c.map(over, false);
        if !mapped.is_empty() {
            kept.push(mapped);
        }
    }
    *stack = kept;
}
