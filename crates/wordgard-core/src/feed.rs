//! What changed the text, for a host that keeps positions of its own.
//!
//! An edit call returns a length and `collab_receive` maps only the positions
//! handed to it, so a host holding a range (a comment anchor, a search hit, a
//! lint mark) had no way to move it over a local edit, an undo or a repair.
//! The feed numbers every *application* that changed the text and keeps the
//! last ones, so the host reads [`Applied::seq`] when it takes a position and
//! later maps it through everything applied since.
//!
//! One application is one undo group, one undo, one redo or one remote
//! batch. It is closed for good once the host has seen it: a host that looks
//! while an undo group is still open gets what the group changed so far, and
//! the rest of the group becomes the next application. Otherwise mapping
//! from a seq the host was given could miss changes added under that seq.
//!
//! Only text moves positions, so marks, kinds and attributes are not here.

use std::cell::Cell;
use std::collections::VecDeque;

use crate::change::Assoc;

/// Applications kept by default. A host that maps on every change needs one;
/// this covers one that maps once per frame or per idle callback.
const KEEP_APPLICATIONS: usize = 1024;
/// Changes kept across those applications, so one huge remote batch does not
/// pin megabytes for as long as the window takes to roll past it.
const KEEP_CHANGES: usize = 1 << 16;

/// Positions from which on `map_many` is worth its setup.
const MANY: usize = 16;

/// One replaced range, over the document as the change before it left it:
/// `del_len` units at `from` became `ins_len` units.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TextChange {
    pub from: usize,
    pub del_len: usize,
    pub ins_len: usize,
}

impl TextChange {
    /// Where `pos` is after this change, exactly as [`crate::ChangeSet::map_pos`]
    /// places it: a position inside the replaced range collapses onto the
    /// new text, on the side `assoc` names.
    pub fn map_pos(&self, pos: usize, assoc: Assoc) -> usize {
        let end = self.from + self.del_len;
        if pos < self.from {
            pos
        } else if pos > end {
            pos - self.del_len + self.ins_len
        } else if pos == end && (self.del_len > 0 || assoc == Assoc::After) {
            self.from + self.ins_len
        } else {
            match assoc {
                Assoc::Before => self.from,
                Assoc::After => self.from + self.ins_len,
            }
        }
    }
}

/// One application: what it changed, in order.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Applied {
    /// One more than the application before it; 0 before the first.
    pub seq: u64,
    /// A peer's batch, with the repair it needed here, rather than a local
    /// edit, undo or redo.
    pub remote: bool,
    pub changes: Vec<TextChange>,
}

/// The last applications (see the module docs).
#[derive(Debug)]
pub struct ChangeFeed {
    seq: u64,
    kept: VecDeque<Applied>,
    kept_changes: usize,
    /// Open scopes: a change inside one joins the newest application, a
    /// change outside every scope is an application of its own.
    scopes: u32,
    /// Whether the open scope is a remote batch.
    remote: bool,
    /// The newest application takes no more changes.
    closed: Cell<bool>,
}

impl Default for ChangeFeed {
    fn default() -> Self {
        ChangeFeed {
            seq: 0,
            kept: VecDeque::new(),
            kept_changes: 0,
            scopes: 0,
            remote: false,
            closed: Cell::new(true),
        }
    }
}

impl ChangeFeed {
    /// Seq of the newest application.
    pub fn seq(&self) -> u64 {
        self.closed.set(true);
        self.seq
    }

    /// The newest application, empty when the window no longer holds it
    /// (nothing applied yet, or the document was replaced).
    pub fn last(&self) -> Applied {
        self.closed.set(true);
        match self.kept.back() {
            Some(a) if a.seq == self.seq => a.clone(),
            _ => Applied {
                seq: self.seq,
                ..Applied::default()
            },
        }
    }

    /// `positions` as they are now, given as they were once the application
    /// `since` had applied. `None` when the window no longer reaches back
    /// to `since`, or `since` is a seq this feed never gave out.
    pub fn map(&self, positions: &[usize], since: u64, assoc: Assoc) -> Option<Vec<usize>> {
        let changes = self.after(since)?;
        let mut out = positions.to_vec();
        // The view asks for every block it draws, and one paste or undo of a
        // long table is thousands of changes.
        if out.len() > MANY {
            map_many(&mut out, changes, assoc);
            return Some(out);
        }
        for change in changes {
            for p in &mut out {
                *p = change.map_pos(*p, assoc);
            }
        }
        Some(out)
    }

    /// The changes of the open scope so far.
    pub(crate) fn open(&self) -> &[TextChange] {
        match self.kept.back() {
            Some(newest) if self.scopes > 0 && !self.closed.get() => &newest.changes,
            _ => &[],
        }
    }

    /// Every change applied after the application `since`, in order. `None`
    /// under the same conditions as [`ChangeFeed::map`].
    pub fn since(&self, since: u64) -> Option<Vec<TextChange>> {
        Some(self.after(since)?.copied().collect())
    }

    fn after(&self, since: u64) -> Option<impl Iterator<Item = &TextChange>> {
        self.closed.set(true);
        if since > self.seq {
            return None;
        }
        let missing = (self.seq - since) as usize;
        if missing > self.kept.len() {
            return None;
        }
        let later = self.kept.range(self.kept.len() - missing..);
        // The window is contiguous unless the document was replaced.
        if later.clone().next().is_some_and(|a| a.seq != since + 1) {
            return None;
        }
        Some(later.flat_map(|a| &a.changes))
    }

    /// Start a scope: the changes until the matching [`ChangeFeed::end`]
    /// are one application. Nested scopes join the outer one.
    pub fn begin(&mut self) {
        if self.scopes == 0 {
            self.closed.set(true);
        }
        self.scopes += 1;
    }

    pub fn end(&mut self) {
        self.scopes = self.scopes.saturating_sub(1);
        if self.scopes == 0 {
            self.closed.set(true);
        }
    }

    /// Start a remote batch. It never joins a local scope that happens to
    /// be open around it, nor that scope's later changes it.
    pub fn begin_remote(&mut self) {
        self.closed.set(true);
        self.remote = true;
        self.scopes += 1;
    }

    pub fn end_remote(&mut self) {
        self.closed.set(true);
        self.remote = false;
        self.scopes = self.scopes.saturating_sub(1);
    }

    /// Record one replaced range, just applied.
    pub fn record(&mut self, from: usize, del_len: usize, ins_len: usize) {
        if del_len == 0 && ins_len == 0 {
            return;
        }
        if self.scopes == 0 || self.closed.get() {
            self.seq += 1;
            self.kept.push_back(Applied {
                seq: self.seq,
                remote: self.remote,
                changes: Vec::new(),
            });
            self.closed.set(self.scopes == 0);
        }
        let newest = self.kept.back_mut().expect("pushed above or still open");
        newest.changes.push(TextChange {
            from,
            del_len,
            ins_len,
        });
        self.kept_changes += 1;
        while self.kept.len() > 1
            && (self.kept.len() > KEEP_APPLICATIONS || self.kept_changes > KEEP_CHANGES)
        {
            let old = self.kept.pop_front().expect("more than one");
            self.kept_changes -= old.changes.len();
        }
    }

    /// The document was replaced: no position from before means anything,
    /// so every seq given out so far is now too old to map from.
    pub fn reset(&mut self) {
        self.seq += 1;
        self.kept.clear();
        self.kept_changes = 0;
        self.closed.set(true);
    }
}

/// [`TextChange::map_pos`] of all `positions` through all `changes`, in time
/// that grows with the sum of the two and not with their product.
///
/// No change puts two positions in another order. So only the gaps between
/// them, in order, are kept, as a Fenwick tree: everything behind a change
/// moves by changing one gap. The positions a change touches fall together on
/// two places at most and stay together, so each is passed only once.
fn map_many<'a>(positions: &mut [usize], changes: impl Iterator<Item = &'a TextChange>, assoc: Assoc) {
    let mut order: Vec<usize> = (0..positions.len()).collect();
    order.sort_unstable_by_key(|&i| positions[i]);
    let mut gaps = Gaps::new(order.len());
    let mut before = 0;
    for (k, &i) in order.iter().enumerate() {
        gaps.widen(k, (positions[i] - before) as isize);
        before = positions[i];
    }
    for change in changes {
        // How far everything from the last touched position on has moved.
        let mut moved = 0isize;
        let mut from = change.from;
        while let Some((k, at)) = gaps.first_from(from) {
            let was = (at as isize - moved) as usize;
            let now = change.map_pos(was, assoc);
            let by = now as isize - was as isize;
            gaps.widen(k, by - moved);
            moved = by;
            if was > change.from + change.del_len {
                break;
            }
            from = now + 1;
        }
    }
    let mut at = 0;
    for (k, gap) in gaps.into_gaps().into_iter().enumerate() {
        at += gap;
        positions[order[k]] = at;
    }
}

/// Distances between neighbours of a sorted list, none negative, as a Fenwick
/// tree, so that a place in the list and the sum up to it are found together.
struct Gaps(Vec<usize>);

impl Gaps {
    fn new(len: usize) -> Self {
        Gaps(vec![0; len + 1])
    }

    fn widen(&mut self, k: usize, by: isize) {
        let mut i = k + 1;
        while by != 0 && i < self.0.len() {
            self.0[i] = (self.0[i] as isize + by) as usize;
            i += i & i.wrapping_neg();
        }
    }

    /// The first place whose position is `min` or more, and that position.
    fn first_from(&self, min: usize) -> Option<(usize, usize)> {
        let len = self.0.len() - 1;
        let (mut i, mut sum) = (0, 0);
        let mut step = (len + 1).next_power_of_two();
        while step > 0 {
            if i + step <= len && sum + self.0[i + step] < min {
                i += step;
                sum += self.0[i];
            }
            step /= 2;
        }
        (i < len).then(|| (i, self.sum(i + 1)))
    }

    fn sum(&self, mut i: usize) -> usize {
        let mut sum = 0;
        while i > 0 {
            sum += self.0[i];
            i &= i - 1;
        }
        sum
    }

    fn into_gaps(self) -> Vec<usize> {
        let sums: Vec<usize> = (0..self.0.len()).map(|i| self.sum(i)).collect();
        sums.windows(2).map(|w| w[1] - w[0]).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        #[test]
        fn many_positions_map_as_each_would_alone(
            positions in proptest::collection::vec(0usize..60, 1..80),
            changes in proptest::collection::vec((0usize..60, 0usize..12, 0usize..6), 0..40),
        ) {
            let changes: Vec<TextChange> = changes
                .into_iter()
                .map(|(from, del_len, ins_len)| TextChange { from, del_len, ins_len })
                .collect();
            for assoc in [Assoc::Before, Assoc::After] {
                let mut many = positions.clone();
                map_many(&mut many, changes.iter(), assoc);
                let alone = |&p: &usize| changes.iter().fold(p, |p, c| c.map_pos(p, assoc));
                prop_assert_eq!(&many, &positions.iter().map(alone).collect::<Vec<_>>());
            }
        }
    }
    use crate::ChangeSet;

    #[test]
    fn a_change_maps_positions_as_the_changeset_it_came_from() {
        for (from, to, ins) in [(3, 3, "ab"), (2, 6, ""), (2, 6, "xyz"), (0, 0, "q"), (8, 8, "z")] {
            let cs = ChangeSet::replace(8, from, to, ins);
            let change = TextChange {
                from,
                del_len: to - from,
                ins_len: ins.len(),
            };
            for pos in 0..=8 {
                for assoc in [Assoc::Before, Assoc::After] {
                    assert_eq!(
                        change.map_pos(pos, assoc),
                        cs.map_pos(pos, assoc),
                        "{pos} {assoc:?} over {from}..{to} -> {ins:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_scope_is_one_application_and_looking_closes_it() {
        let mut f = ChangeFeed::default();
        assert_eq!(f.last(), Applied::default());
        f.record(3, 0, 2);
        f.record(0, 0, 4);
        assert_eq!((f.seq(), f.last().changes.len()), (2, 1));

        f.begin();
        f.record(1, 0, 1);
        f.begin();
        f.record(2, 0, 1);
        f.end();
        assert_eq!((f.seq(), f.last().changes.len()), (3, 2));
        // Seen, so the rest of the scope is a new application.
        f.record(9, 1, 0);
        f.end();
        assert_eq!((f.seq(), f.last().changes.len()), (4, 1));
        assert_eq!(f.map(&[10], 2, Assoc::After), Some(vec![11]));
        assert_eq!(f.map(&[10], 3, Assoc::After), Some(vec![9]));
        assert_eq!(f.map(&[10], 4, Assoc::After), Some(vec![10]));
        assert_eq!(f.map(&[10], 5, Assoc::After), None);
    }

    #[test]
    fn a_remote_batch_inside_an_open_scope_is_its_own_application() {
        let mut f = ChangeFeed::default();
        f.begin();
        f.record(0, 0, 1);
        f.begin_remote();
        f.record(5, 0, 3);
        f.record(0, 2, 0);
        f.end_remote();
        f.record(1, 0, 1);
        f.end();
        assert_eq!(f.seq(), 3);
        assert_eq!(f.map(&[6], 0, Assoc::After), Some(vec![9]));
        let kinds: Vec<(bool, usize)> = f.kept.iter().map(|a| (a.remote, a.changes.len())).collect();
        assert_eq!(kinds, [(false, 1), (true, 2), (false, 1)]);
    }

    #[test]
    fn the_window_is_bounded_and_a_reset_forgets_it() {
        let mut f = ChangeFeed::default();
        for _ in 0..KEEP_APPLICATIONS + 10 {
            f.record(0, 0, 1);
        }
        let seq = f.seq();
        assert_eq!(f.map(&[0], seq - KEEP_APPLICATIONS as u64, Assoc::Before), Some(vec![0]));
        assert_eq!(f.map(&[0], seq - KEEP_APPLICATIONS as u64 - 1, Assoc::Before), None);
        f.reset();
        assert_eq!(f.map(&[0], seq, Assoc::Before), None);
        assert_eq!(f.last().changes, []);
        f.record(0, 0, 1);
        assert_eq!(f.map(&[0], seq + 1, Assoc::After), Some(vec![1]));
        assert_eq!(f.map(&[0], seq, Assoc::After), None);

        // One application larger than the change budget is still kept whole.
        f.begin();
        for _ in 0..KEEP_CHANGES + 5 {
            f.record(0, 0, 1);
        }
        f.end();
        assert_eq!(f.last().changes.len(), KEEP_CHANGES + 5);
        assert_eq!(f.kept.len(), 1);
    }
}
