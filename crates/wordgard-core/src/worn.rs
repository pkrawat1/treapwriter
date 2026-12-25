//! What text looks like that an undo or redo moves.
//!
//! A merge or a split takes text out and puts it in somewhere else. Its entry
//! knows what the text looked like then. Somebody else may since have commented on
//! it, or made it bold or a heading, and that is not for the entry to take away. So
//! the text goes back as it looks by now, and what the entry has on its look is
//! left out.

use super::*;
use crate::history::is_look;
use crate::moves::{kept, outside};
use crate::rebase::{inserted_places, styled, Form, Moved};

#[derive(Default)]
pub(super) struct Worn {
    /// By move ([`Moved::id`]), how many of the entries to come take out text of it.
    coming: BTreeMap<u64, usize>,
    /// By move, text that was taken out: its first unit and what it looked like.
    taken: BTreeMap<u64, Vec<(usize, table_ops::Fragment)>>,
    /// Text that is back and has its look, `(0, position, length)`.
    back: Vec<(usize, usize, usize)>,
    /// The numbers (`CollabClient::next_step`) of the steps that gave it that.
    steps: Vec<(u64, u64)>,
}

impl Worn {
    /// `None` if `group`, about to be replayed, does not move text.
    pub(super) fn of(group: &[Entry]) -> Option<Worn> {
        let mut worn = Worn::default();
        for entry in group.iter().filter(|e| takes_out(&e.step)) {
            for half in &entry.moved {
                *worn.coming.entry(half.id).or_default() += 1;
            }
        }
        (!worn.coming.is_empty()).then_some(worn)
    }

    /// What of `entry`, the next one, is left to do, if that is not all of it.
    pub(super) fn less(&self, entry: &Entry) -> Option<Vec<Entry>> {
        if !is_look(entry) {
            return None;
        }
        let moves = |id: u64| self.coming.get(&id).is_some_and(|n| *n > 0);
        if entry.strips || entry.look.is_some_and(moves) {
            return Some(Vec::new());
        }
        if self.back.is_empty() {
            return None;
        }
        let back: Ranges = self.back.iter().map(|b| (b.1, b.1 + b.2)).collect();
        let left = outside(&entry.step, &back).into_iter().filter(|s| !s.is_empty());
        let own = |step| Entry { step, look: None, restores: false, ..entry.clone() };
        Some(left.map(own).collect())
    }
}

fn takes_out(step: &Step) -> bool {
    text_change(step).is_some_and(|cs| !inserts(cs))
}

/// Where two lists of runs over the same text differ, and what each has there.
fn differing<'a, T: PartialEq>(a: &'a [(usize, T)], b: &'a [(usize, T)]) -> Vec<(usize, usize, &'a T, &'a T)> {
    let mut out = Vec::new();
    let (mut i, mut j, mut at) = (0usize, 0usize, 0usize);
    let (mut a_end, mut b_end) = (a.first().map_or(0, |r| r.0), b.first().map_or(0, |r| r.0));
    while let (Some((_, was)), Some((_, is))) = (a.get(i), b.get(j)) {
        let end = a_end.min(b_end);
        if at < end && was != is {
            out.push((at, end, was, is));
        }
        at = end;
        if a_end == end {
            i += 1;
            a_end += a.get(i).map_or(0, |r| r.0);
        }
        if b_end == end {
            j += 1;
            b_end += b.get(j).map_or(0, |r| r.0);
        }
    }
    out
}

impl Editor {
    /// For the replay of `group`, if it moves text that somebody else may have
    /// styled. Steps nobody has heard of, from `unsent` on, are taken back as they
    /// were made.
    pub(super) fn looks_kept(&self, group: &[Entry], unsent: Option<u64>) -> Option<Worn> {
        (self.history_rebased && unsent.is_none()).then(|| Worn::of(group)).flatten()
    }

    /// [`Editor::put_look`] for the step that `inverse` takes back.
    pub(super) fn looks_put(
        &mut self,
        worn: &mut Option<Worn>,
        moved: &[Moved],
        inverse: &Step,
        form: Form,
    ) -> Vec<Entry> {
        match (worn, inverse) {
            (Some(worn), Step::Replace(inverse)) => self.put_look(worn, moved, &inverse.invert(), form),
            _ => Vec::new(),
        }
    }

    /// `entry`, about to be replayed, may take out text to move.
    pub(super) fn take_look(&self, worn: &mut Worn, entry: &Entry) {
        let Some(cs) = text_change(&entry.step).filter(|cs| !inserts(cs) && !entry.moved.is_empty()) else {
            return;
        };
        let before = cs.invert();
        for half in &entry.moved {
            if let Some(coming) = worn.coming.get_mut(&half.id) {
                *coming = coming.saturating_sub(1);
            }
            let mut unit = half.unit;
            for (from, to) in inserted_places(&before, half.at, half.at + half.len) {
                worn.taken.entry(half.id).or_default().push((unit, self.capture(from, to)));
                unit += to - from;
            }
        }
    }

    /// `cs`, with the halves `moved`, was just replayed. Have the text it put in
    /// look like it did where it was. Returns the entries, for a replay as `form`
    /// says, that would take that back.
    pub(super) fn put_look(&mut self, worn: &mut Worn, moved: &[Moved], cs: &ChangeSet, form: Form) -> Vec<Entry> {
        worn.back = kept(&worn.back, cs);
        let mut out = Vec::new();
        let step = self.collab.next_step();
        for half in moved.iter().filter(|_| inserts(cs)) {
            for (unit, look) in worn.taken.get(&half.id).into_iter().flatten() {
                let (from, to) = (half.unit.max(*unit), (half.unit + half.len).min(unit + look.len));
                if from >= to {
                    continue;
                }
                let mut off = from - unit;
                for (from, to) in inserted_places(cs, half.at + from - half.unit, half.at + to - half.unit) {
                    out.extend(self.wear(from, to, look, off, half.id, form));
                    worn.back.push((0, from, to - from));
                    off += to - from;
                }
            }
        }
        worn.steps.push((step, self.collab.next_step()));
        out
    }

    /// The replay is over, and its steps have their role.
    pub(super) fn looks_are_put(&mut self, worn: Option<Worn>) {
        for (from, to) in worn.into_iter().flat_map(|w| w.steps) {
            self.collab.note_looks(from, to);
        }
    }

    /// Have `[from, to)` look like `look` from its unit `off` on.
    fn wear(
        &mut self,
        from: usize,
        to: usize,
        look: &table_ops::Fragment,
        off: usize,
        id: u64,
        form: Form,
    ) -> Vec<Entry> {
        let now = self.capture(from, to);
        let len = to - from;
        // What to set, and what is there.
        let mut set: Vec<(Step, Step)> = Vec::new();
        for bit in Marks::BITS {
            let runs = |of: &table_ops::Fragment, off: usize| {
                let runs = of.bits.iter().find(|b| b.0 == bit).map_or(&[][..], |b| &b.1);
                slice_runs(runs, off, off + len, false)
            };
            for (a, b, was, is) in differing(&runs(&now, 0), &runs(look, off)) {
                let step = |on: bool| {
                    Step::Mark { from: from + a, to: from + b, mark: bit, on, prev: vec![(b - a, !on)] }
                };
                set.push((step(*is), step(*was)));
            }
        }
        let mut keys: Vec<&String> = now.attrs.iter().chain(&look.attrs).map(|a| &a.0).collect();
        keys.sort();
        keys.dedup();
        for key in keys {
            let runs = |of: &table_ops::Fragment, off: usize| {
                let runs = of.attrs.iter().find(|a| a.0 == *key).map_or(&[][..], |a| &a.1);
                slice_runs(runs, off, off + len, None)
            };
            for (a, b, was, is) in differing(&runs(&now, 0), &runs(look, off)) {
                let step = |value: &Option<String>, prev: &Option<String>| Step::MarkAttr {
                    from: from + a,
                    to: from + b,
                    key: key.clone(),
                    value: value.clone(),
                    prev: vec![(b - a, prev.clone())],
                };
                set.push((step(is, was), step(was, is)));
            }
        }
        for (at, was, was_attrs) in &now.blocks {
            let Some((_, is, is_attrs)) = look.blocks.iter().find(|b| b.0 == at + off) else { continue };
            let open_pos = from + at;
            if was != is {
                let step = |kind, prev| Step::Block { open_pos, kind, prev };
                set.push((step(*is, *was), step(*was, *is)));
            }
            let mut keys: Vec<&String> = was_attrs.keys().chain(is_attrs.keys()).collect();
            keys.sort();
            keys.dedup();
            for key in keys {
                let [was, is] = [was_attrs, is_attrs].map(|a| a.get(key).map(|v| v.to_string()));
                if was != is {
                    let step = |value: &Option<String>, prev: &Option<String>| Step::BlockAttr {
                        open_pos,
                        key: key.clone(),
                        value: value.clone(),
                        prev: prev.clone(),
                    };
                    set.push((step(&is, &was), step(&was, &is)));
                }
            }
        }
        let mut out = Vec::with_capacity(set.len());
        for (step, was) in set {
            let (from, to) = match &step {
                Step::Mark { from, to, .. } | Step::MarkAttr { from, to, .. } => (*from, *to),
                Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => (*open_pos, open_pos + 1),
                Step::Replace(_) => continue,
            };
            let n = self.collab.next_step();
            self.apply_redo_step(step, Vec::new());
            let back = Entry::from(styled(&was, from, to, form)).taking_back(n, self.collab.next_step());
            out.push(Entry { look: Some(id), ..back });
        }
        out
    }
}
