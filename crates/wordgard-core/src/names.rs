//! Names for deleted text, so that text several people delete at once comes
//! back once.
//!
//! The server takes one of two deletes of the same text first and leaves the
//! other nothing to do. Both people made their delete though, and either may
//! undo it. So the undo entries of both hold the text, each unit of it under
//! the name of the delete that took it: the number the server gave that step,
//! and the unit's place in what the step deleted. An undo sends the names of
//! what it puts back ([`Names::back`]), and every other entry that holds
//! those units gives them up. Text two undos put back at once is one text.
//!
//! The delete that came second sends names as well ([`Names::also`]). Someone
//! who had undone the first before hearing of the second has the text taken
//! out again: their two steps came to nothing between them, and the second
//! delete stands, as it does when the server happens to take it first.
//!
//! Text typed inside a range that somebody else deletes has no name, as it is
//! still there. The step that puts it in says which deleted unit it stood behind
//! ([`Names::stood`]), so it is between the same words once those are back.
//!
//! People also type at one place at one time, and each sends a word in several
//! steps. Of a step still on its way, and of an undo entry, `stood` says
//! whether the text goes right behind text of the same person ([`By::Nobody`]).
//! A peer's text that came to the same place then goes behind it and not
//! between the two (see [`ChangeSet::meet`](crate::ChangeSet)). Only the client
//! whose text it is decides that, and what it sends has its place in numbers,
//! so the others need not know.

use serde::{Deserialize, Serialize};

/// The delete that took a text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum By {
    /// The step with this number at the server.
    Sent(u64),
    /// This client's unconfirmed `Replace` with this serial (see
    /// `CollabClient::next_replace_serial`).
    Own(u64),
    /// Only of a [`Stood`]: the unit before is still there, and whoever put
    /// the text in wrote that unit too. Never sent.
    Nobody,
    /// Nothing did. Text this client put in and has yet to send goes along with
    /// what a peer's batch moves, and this is what the two halves of that move
    /// call it here. Never sent.
    Along(u64),
}

/// Units `at..at + len` of a step's inserted or deleted text, every section's
/// laid end to end, are the units from `unit` on of what `by` deleted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Named {
    pub by: By,
    pub unit: usize,
    pub at: usize,
    pub len: usize,
}

impl Named {
    pub fn new(by: By, unit: usize, at: usize, len: usize) -> Self {
        Named {
            by,
            unit,
            at,
            len,
        }
    }

    /// The part `[from, to)` of its text, still counted from the same place.
    fn part(&self, from: usize, to: usize) -> Option<Named> {
        let (s, e) = (from.max(self.at), to.min(self.at + self.len));
        (s < e).then(|| Named {
            unit: self.unit + s - self.at,
            at: s,
            len: e - s,
            ..*self
        })
    }

    /// The units it has in common with `other`: where they start here, where
    /// they start there, and how many.
    fn meet(&self, other: &Named) -> Option<(usize, usize, usize)> {
        let from = self.unit.max(other.unit);
        let to = (self.unit + self.len).min(other.unit + other.len);
        (self.by == other.by && from < to)
            .then(|| (self.at + from - self.unit, other.at + from - other.unit, to - from))
    }
}

/// What a `ChangeSet` knows of where its text comes from. It never changes
/// what the change does to a document.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Names {
    /// The deleted text among what it inserts.
    pub back: Vec<Named>,
    /// What it deletes.
    pub gone: Vec<Named>,
    /// What its author deleted and an earlier delete had already taken. `at`
    /// is the unit under which the step itself used to delete it.
    pub also: Vec<Named>,
    /// Where text it inserts stood in a text that is gone.
    pub stood: Vec<Stood>,
    /// Part of an op on a table, whose other steps would not follow the text
    /// out again: it never says `also`.
    pub mute: bool,
    /// Only on its way to or from the server.
    pub act: Option<Act>,
}

/// What a `Replace` and the steps around it, `before` ahead of it in the batch
/// and `after` behind, have to do with the edits people made (see
/// `crate::past`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Act {
    /// `undo`, `redo`, `repair` or `edit`.
    pub does: String,
    #[serde(default)]
    pub before: usize,
    #[serde(default)]
    pub after: usize,
    /// The numbers `[from, to)` of the steps an undo takes back or a redo makes
    /// again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub of: Vec<(u64, u64)>,
    /// The same of the author's edits of which others' undos and redos have
    /// left nothing to undo or to redo, so that nobody waits for that.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub done: Vec<(u64, u64)>,
    /// For an edit, how many steps of the server its author had heard of, if
    /// not all that come before it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub knew: Option<u64>,
}

/// Units `at..at + len` of a step's inserted text stood right behind `unit` of
/// what `by` deleted. The delete left them at its edge like all that was in the
/// range, and whoever undoes it puts its text back around them. With
/// [`By::Nobody`] they stand behind text that is there, and `unit` is 0.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stood {
    pub by: By,
    pub unit: usize,
    pub at: usize,
    pub len: usize,
    /// Whether a peer's text is between the two now. If that goes, a unit of
    /// it is the nearer one.
    pub past: bool,
}

impl Names {
    /// Give what it inserts its new name.
    pub(crate) fn rename_inserted(&mut self, r: &Rename) {
        rename(&mut self.back, r);
        for s in &mut self.stood {
            if s.by == r.from && (r.unit..r.unit + r.len).contains(&s.unit) {
                (s.by, s.unit) = (r.to, r.to_unit + s.unit - r.unit);
            }
        }
    }

    /// Have the parts `own` of what it inserts, and no others, follow text of
    /// the same person, but where they stood behind a deleted unit.
    pub(crate) fn follow_own(&mut self, own: Vec<Stood>) {
        self.stood.retain(|s| s.by != By::Nobody);
        let cuts: Vec<_> = self.stood.iter().map(|s| (s.at, s.at + s.len)).collect();
        for s in own.into_iter().filter(|s| s.len > 0) {
            let free = crate::rebase::without(&[(s.at, s.at + s.len)], &cuts).into_iter();
            self.stood.extend(free.map(|(at, to)| Stood { at, len: to - at, ..s }));
        }
        self.stood.sort_by_key(|s| s.at);
    }

    /// Whether they place what it inserts among deleted text.
    pub(crate) fn among_dead(&self) -> bool {
        !self.back.is_empty() || self.stood.iter().any(|s| s.by != By::Nobody)
    }

    /// Whether others are told of `n`, one of [`Names::stood`]. Of text on its
    /// way back older clients expect names and nothing else. And a unit that is
    /// not the nearest would be taken for that.
    pub(crate) fn tells(&self, n: &Stood) -> bool {
        let named = |b: &Named| n.at < b.at + b.len && b.at < n.at + n.len;
        n.by != By::Nobody && !n.past && !self.back.iter().any(named)
    }

    /// What of them is about the step and not about its text.
    pub(crate) fn of_step(&self) -> Names {
        Names {
            also: self.also.clone(),
            mute: self.mute,
            ..Names::default()
        }
    }
}

/// From one name of some units to another.
#[derive(Clone, Copy, Debug)]
pub struct Rename {
    pub from: By,
    pub unit: usize,
    pub len: usize,
    pub to: By,
    pub to_unit: usize,
}

/// Add `n` behind `out`, as one with the last if it goes on where that ends.
pub(crate) fn push(out: &mut Vec<Named>, n: Named) {
    match out.last_mut() {
        Some(last) if last.goes_on_in(&n) => last.len += n.len,
        _ if n.len > 0 => out.push(n),
        _ => {}
    }
}

/// The names in `[from, to)` of the text, counted from `from`.
pub(crate) fn slice(names: &[Named], from: usize, to: usize) -> Vec<Named> {
    let parts = names.iter().filter_map(|n| n.part(from, to));
    parts.map(|n| Named { at: n.at - from, ..n }).collect()
}

/// [`slice`] for [`Names::stood`].
pub(crate) fn slice_stood(stood: &[Stood], from: usize, to: usize) -> Vec<Stood> {
    let parts = stood.iter().filter_map(|n| {
        let (s, e) = (from.max(n.at), to.min(n.at + n.len));
        (s < e).then(|| Stood { at: s - from, len: e - s, ..*n })
    });
    parts.collect()
}

/// [`take_out`] for [`Names::stood`].
pub(crate) fn take_out_stood(stood: &[Stood], cuts: &[(usize, usize)]) -> Vec<Stood> {
    let (mut out, mut at, mut gone) = (Vec::new(), 0usize, 0usize);
    if stood.is_empty() {
        return out;
    }
    for &(from, to) in cuts.iter().chain(&[(usize::MAX, usize::MAX)]) {
        for n in slice_stood(stood, at, from.max(at)) {
            push_stood(&mut out, Stood { at: n.at + at - gone, ..n });
        }
        gone = gone.saturating_add(to - from.max(at).min(to));
        at = at.max(to);
    }
    out
}

impl Named {
    fn goes_on_in(&self, next: &Named) -> bool {
        self.by == next.by
            && self.at + self.len == next.at
            && self.unit + self.len == next.unit
    }
}

impl Stood {
    /// Units `at..at + len` behind text of the same person.
    pub(crate) fn behind_own(at: usize, len: usize) -> Stood {
        Stood { by: By::Nobody, unit: 0, at, len, past: false }
    }

    fn goes_on_in(&self, next: &Stood) -> bool {
        (self.by, self.unit, self.past, self.at + self.len) == (next.by, next.unit, next.past, next.at)
    }
}

impl Names {
    /// Whether [`push`] would leave any name one with the next.
    pub(crate) fn in_pieces(&self) -> bool {
        let pieces = |names: &[Named]| names.windows(2).any(|w| w[0].goes_on_in(&w[1]));
        pieces(&self.back)
            || pieces(&self.gone)
            || self.stood.windows(2).any(|w| w[0].goes_on_in(&w[1]))
    }
}

/// [`push`] for [`Names::stood`].
pub(crate) fn push_stood(out: &mut Vec<Stood>, n: Stood) {
    match out.last_mut() {
        Some(last) if last.goes_on_in(&n) => last.len += n.len,
        _ if n.len > 0 => out.push(n),
        _ => {}
    }
}

/// `names` once the ascending ranges `cuts` are out of the text.
pub(crate) fn take_out(names: &[Named], cuts: &[(usize, usize)]) -> Vec<Named> {
    if names.is_empty() || cuts.is_empty() {
        return names.to_vec();
    }
    let mut out = Vec::with_capacity(names.len());
    let (mut at, mut gone) = (0usize, 0usize);
    for &(from, to) in cuts.iter().chain(&[(usize::MAX, usize::MAX)]) {
        for n in names.iter().filter_map(|n| n.part(at, from)) {
            push(&mut out, Named { at: n.at - gone, ..n });
        }
        gone = gone.saturating_add(to - from.max(at).min(to));
        at = at.max(to);
    }
    out.sort_by_key(|n| n.at);
    out
}

/// Put `over` in place of what `names` has for the same text.
pub(crate) fn overlay(names: &mut Vec<Named>, over: Vec<Named>) {
    if over.is_empty() {
        return;
    }
    let mut out = Vec::with_capacity(names.len() + over.len());
    let mut at = 0usize;
    for (from, to) in over.iter().map(|n| (n.at, n.at + n.len)).chain([(usize::MAX, usize::MAX)]) {
        out.extend(names.iter().filter_map(|n| n.part(at, from)));
        at = to;
    }
    out.extend(over);
    out.sort_by_key(|n| n.at);
    *names = out;
}

/// The units `a` and `b` both name: where in the one text, where in the
/// other, and how many. In the order of `a`'s text.
pub(crate) fn common(a: &[Named], b: &[Named]) -> Vec<(usize, usize, usize)> {
    let mut out: Vec<_> = a
        .iter()
        .flat_map(|x| b.iter().filter_map(move |y| x.meet(y)))
        .collect();
    out.sort_unstable();
    out
}

/// Whether some unit has a name in both.
pub(crate) fn share(a: &[Named], b: &[Named]) -> bool {
    let meet = |x: &Named, y: &Named| {
        x.by == y.by && x.unit < y.unit + y.len && y.unit < x.unit + x.len
    };
    a.iter().any(|x| b.iter().any(|y| meet(x, y)))
}

/// Take the names `of` has off `names`. Their text stays.
pub(crate) fn forget(names: &mut Vec<Named>, of: &[Named]) {
    if names.is_empty() || of.is_empty() {
        return;
    }
    let mut cuts: Vec<_> = common(names, of).iter().map(|&(at, _, len)| (at, at + len)).collect();
    cuts.dedup();
    let mut out = Vec::with_capacity(names.len());
    let mut at = 0usize;
    for (from, to) in cuts.into_iter().chain([(usize::MAX, usize::MAX)]) {
        out.extend(names.iter().filter_map(|n| n.part(at, from)));
        at = at.max(to);
    }
    out.sort_by_key(|n| n.at);
    *names = out;
}

/// [`forget`] for the notes in [`Names::also`], whose `at` may repeat.
pub(crate) fn forget_also(also: &mut Vec<Named>, of: &[Named]) {
    if also.is_empty() || of.is_empty() {
        return;
    }
    let old = std::mem::take(also);
    for note in old {
        let mut one = vec![note];
        forget(&mut one, of);
        also.extend(one);
    }
}

pub(crate) fn rename(names: &mut Vec<Named>, r: &Rename) {
    if !names.iter().any(|n| n.by == r.from) {
        return;
    }
    let new = [Named::new(r.from, r.unit, 0, r.len)];
    let moved: Vec<Named> = common(names, &new)
        .into_iter()
        .map(|(at, off, len)| Named {
            by: r.to,
            unit: r.to_unit + off,
            at,
            len,
        })
        .collect();
    forget(names, &new);
    names.extend(moved);
    names.sort_by_key(|n| n.at);
}

/// `cuts`, parts of a text that somebody else put back or took, with what is
/// left between two of them where that is `inside` the source of one image.
/// An image whose address a peer changed while it was being deleted comes
/// back with one address or the other, not with both.
pub(crate) fn glued(
    cuts: Vec<(usize, usize)>,
    inside: impl Fn(usize, usize) -> bool,
) -> Vec<(usize, usize)> {
    let mut out: Vec<(usize, usize)> = Vec::with_capacity(cuts.len());
    for (from, to) in cuts {
        match out.last_mut() {
            Some(last) if from <= last.1 || inside(last.1, from) => last.1 = last.1.max(to),
            _ => out.push((from, to)),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sent(step: u64, unit: usize, at: usize, len: usize) -> Named {
        Named::new(By::Sent(step), unit, at, len)
    }

    #[test]
    fn taking_text_out_splits_and_shifts_the_names() {
        let names = [sent(1, 10, 0, 6), sent(2, 0, 8, 4)];
        let left = take_out(&names, &[(1, 3), (7, 9)]);
        assert_eq!(left, [sent(1, 10, 0, 1), sent(1, 13, 1, 3), sent(2, 1, 5, 3)]);
    }

    #[test]
    fn common_units_are_found_by_name_not_by_place() {
        let a = [sent(1, 0, 4, 5)];
        let b = [sent(1, 3, 0, 9), sent(2, 0, 9, 5)];
        assert_eq!(common(&a, &b), [(7, 0, 2)]);
    }

    #[test]
    fn renaming_there_and_back_leaves_the_names_as_they_were() {
        let mut names = vec![Named::new(By::Own(3), 0, 0, 8)];
        let there = Rename { from: By::Own(3), unit: 2, len: 3, to: By::Sent(9), to_unit: 40 };
        rename(&mut names, &there);
        assert_eq!(names[1], sent(9, 40, 2, 3));
        let back = Rename { from: By::Sent(9), unit: 40, len: 3, to: By::Own(3), to_unit: 2 };
        rename(&mut names, &back);
        let mut whole = Vec::new();
        names.into_iter().for_each(|n| push(&mut whole, n));
        assert_eq!(whole, [Named::new(By::Own(3), 0, 0, 8)]);
    }
}
