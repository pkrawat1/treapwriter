//! Undo/redo stacks of inverted, filled `ChangeSet`s belonging to the local
//! author.
//!
//! **Model: successive states.** Each stack is a *chain* — the top entry is
//! over the current document, the one below it is over the state that applying
//! the top would produce, and so on. Local undo/redo is therefore pure
//! push/pop with no remapping: LIFO order guarantees the popped entry is always
//! over the current document. This preserves insertion order exactly (mapping
//! local entries with a fixed tie-break would not).
//!
//! Only a **remote** change requires rebasing, and it must be done *top-down*:
//! the remote is mapped through each entry to stay dimensionally aligned with
//! that entry's state (`entry' = entry.map(remote, false)` with the remote as
//! authority; `remote_down = remote.map(entry, true)` — the commuting partner —
//! carries the remote to the next state down). Entries that map to identity are
//! dropped.

use crate::change::ChangeSet;

/// Undo/redo state. Each stack is a chain of inverse changes (see module docs).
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

    /// Rebase both chains over a just-applied remote change `c` (over the same
    /// document the current top entries are over). Keeps undo working mid-collab.
    pub fn rebase_over(&mut self, c: &ChangeSet) {
        rebase_topdown(&mut self.undo, c);
        rebase_topdown(&mut self.redo, c);
    }
}

fn rebase_topdown(stack: &mut Vec<ChangeSet>, c: &ChangeSet) {
    let old = std::mem::take(stack);
    let mut r = c.clone();
    let mut rebuilt: Vec<ChangeSet> = Vec::with_capacity(old.len());
    // Walk top (most recent, over the current doc) to bottom.
    for entry in old.into_iter().rev() {
        let entry_new = entry.map(&r, false); // remote is authority
        let r_down = r.map(&entry, true); // commuting partner → next state down
        r = r_down;
        if !entry_new.is_empty() {
            rebuilt.push(entry_new);
        }
    }
    rebuilt.reverse();
    *stack = rebuilt;
}
