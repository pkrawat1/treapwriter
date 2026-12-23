//! Where in the document each deleted text was, in relation to the others.
//!
//! Deletes that touch leave their texts at one position, and when one comes
//! back there and then another, nothing in the two steps says which goes
//! first. This list does: it has the names of what was deleted (see
//! [`crate::names`]) in the order of the text.

use crate::change::{ChangeSet, Section};
use crate::names::{self, By, Named, Rename};

/// Runs kept. What went longest ago is forgotten first, and text of which
/// nothing is known goes behind the other as any two inserts would.
const KEPT: usize = 1024;

#[derive(Clone, Copy, Debug)]
struct Run {
    /// Its `at` is where the text was, or is again.
    name: Named,
    born: u64,
}

/// The deleted texts, in the order of the text. One that came back keeps its
/// place, since an undo may be taken back or have to give way.
#[derive(Clone, Debug, Default)]
pub struct Dead {
    runs: Vec<Run>,
    born: u64,
}

/// Which of two texts at one place goes where.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Order {
    /// This much of the other's text goes before ours.
    SplitTheirs(usize),
    /// The other's goes behind this much of ours.
    SplitOurs(usize),
}

impl Dead {
    pub fn clear(&mut self) {
        self.runs.clear();
    }

    /// Follow `cs`, whose names say what goes and what comes back.
    pub fn apply(&mut self, cs: &ChangeSet) {
        if self.runs.is_empty() && cs.names.gone.is_empty() {
            return;
        }
        self.born += 1;
        let old = std::mem::take(&mut self.runs);
        let mut old = old.into_iter().peekable();
        let (mut from, mut to) = (0usize, 0usize);
        let (mut del_at, mut ins_at) = (0usize, 0usize);
        for s in &cs.sections {
            match s {
                Section::Retain(n) => {
                    while let Some(r) = old.next_if(|r| r.name.at < from + n) {
                        self.put(r, r.name.at - from + to);
                    }
                    (from, to) = (from + n, to + n);
                }
                Section::Replace {
                    del_len_u16,
                    ins_len_u16,
                    ..
                } => {
                    let first = self.runs.len();
                    let mut gone = names::slice(&cs.names.gone, del_at, del_at + del_len_u16);
                    gone.reverse();
                    let mut off = 0usize;
                    let end = from + del_len_u16;
                    // What was deleted between two units of what goes now
                    // stays between them.
                    while let Some(r) = old.next_if(|r| r.name.at < end || r.name.at == from) {
                        self.bury(&mut gone, &mut off, r.name.at - from, to);
                        self.put(r, to);
                    }
                    self.bury(&mut gone, &mut off, *del_len_u16, to);
                    let back = names::slice(&cs.names.back, ins_at, ins_at + ins_len_u16);
                    self.raise(first, &back, to, *ins_len_u16);
                    (from, to) = (end, to + ins_len_u16);
                    (del_at, ins_at) = (del_at + del_len_u16, ins_at + ins_len_u16);
                }
            }
        }
        for r in old {
            self.put(r, (r.name.at + to).saturating_sub(from));
        }
        if self.runs.len() > KEPT + KEPT / 4 {
            let mut ages: Vec<u64> = self.runs.iter().map(|r| r.born).collect();
            let (_, &mut oldest, _) = ages.select_nth_unstable(self.runs.len() - KEPT);
            self.runs.retain(|r| r.born >= oldest);
        }
    }

    fn put(&mut self, r: Run, at: usize) {
        self.runs.push(Run {
            name: Named { at, ..r.name },
            ..r
        });
    }

    /// Add the names in `gone` (last first) of the units from `off` to `end`
    /// of what is deleted at `at`.
    fn bury(&mut self, gone: &mut Vec<Named>, off: &mut usize, end: usize, at: usize) {
        while let Some(n) = gone.pop() {
            if n.at >= end {
                gone.push(n);
                break;
            }
            let len = n.len.min(end - n.at);
            self.runs.push(Run {
                name: Named { at, len, ..n },
                born: self.born,
            });
            if len < n.len {
                gone.push(Named {
                    unit: n.unit + len,
                    at: n.at + len,
                    len: n.len - len,
                    ..n
                });
            }
        }
        *off = end;
    }

    /// `len` units, with the names `back`, came in at `at`, where the runs from
    /// `first` on are: those among and behind them move along.
    fn raise(&mut self, first: usize, back: &[Named], at: usize, len: usize) {
        if back.is_empty() {
            return;
        }
        // Where each run is in what came in. One of which only a part came
        // back is several.
        let mut placed: Vec<(Run, Option<usize>)> = Vec::new();
        for r in self.runs.drain(first..) {
            let mut parts = names::common(&[r.name], back);
            parts.sort_unstable_by_key(|c| c.0);
            let part = |from: usize, to: usize| Run {
                name: Named {
                    unit: r.name.unit + from - r.name.at,
                    len: to - from,
                    ..r.name
                },
                ..r
            };
            let mut from = r.name.at;
            for (here, there, len) in parts {
                if from < here {
                    placed.push((part(from, here), None));
                }
                if from <= here {
                    placed.push((part(here, here + len), Some(there)));
                    from = here + len;
                }
            }
            if from < r.name.at + r.name.len {
                placed.push((part(from, r.name.at + r.name.len), None));
            }
        }
        let last = placed.iter().rposition(|p| p.1.is_some());
        let mut off = 0usize;
        for (i, (r, place)) in placed.into_iter().enumerate() {
            let here = match place {
                _ if last.is_some_and(|last| i > last) => len,
                Some(place) => place.max(off),
                None => off,
            };
            self.put(r, at + here);
            if place.is_some() {
                // Runs that came back in another order than theirs still have
                // to be in the order of their places.
                off = (here + r.name.len).min(len);
            }
        }
    }

    pub fn rename(&mut self, renames: &[Rename]) {
        for r in renames {
            if !self.runs.iter().any(|run| run.name.by == r.from) {
                continue;
            }
            let old = std::mem::take(&mut self.runs);
            for run in old {
                // `rename` keeps units in order only by their place.
                let mut parts = vec![Named { at: 0, ..run.name }];
                names::rename(&mut parts, r);
                self.runs.extend(parts.into_iter().map(|name| Run {
                    name: Named {
                        at: run.name.at,
                        ..name
                    },
                    ..run
                }));
            }
        }
    }

    /// Forget what this client's `Replace` steps from serial `next` on took:
    /// they are off the list, and the serials go to other steps.
    pub fn forget_from(&mut self, next: u64) {
        self.runs.retain(|r| !matches!(r.name.by, By::Own(serial) if serial >= next));
    }

    /// Two changes put in text at one place, ours with the names `ours` and
    /// the other's with `theirs`: how they go together, if that is known.
    pub(crate) fn order(&self, ours: &[Named], theirs: &[Named]) -> Option<Order> {
        // Where the run's part of each text starts, and where it ends.
        let span = |of: &[Named], r: &Run| {
            let found = names::common(of, &[r.name]);
            let from = found.first()?.0;
            Some((from, found.last().map_or(from, |c| c.0 + c.2)))
        };
        let pieces: Vec<(bool, usize, usize)> = self
            .runs
            .iter()
            .flat_map(|r| {
                let (mine, other) = (span(ours, r), span(theirs, r));
                let mine = mine.map(|(from, to)| (true, from, to));
                mine.into_iter().chain(other.map(|(from, to)| (false, from, to)))
            })
            .collect();
        let first = pieces.iter().position(|p| p.0)?;
        let last = pieces.iter().rposition(|p| p.0)?;
        if let Some(behind) = pieces[last..].iter().find(|p| !p.0) {
            // Behind all of ours: from there on, whatever is before.
            return Some(Order::SplitTheirs(behind.1));
        }
        let inside = pieces[first..last].iter().find(|p| !p.0)?;
        debug_assert!(!inside.0);
        if pieces[..first].iter().any(|p| !p.0) {
            return None;
        }
        let before = pieces[first..last].iter().take_while(|p| p.0).map(|p| p.2).max()?;
        Some(Order::SplitOurs(before))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delete(len: usize, from: usize, to: usize, by: u64) -> ChangeSet {
        let mut cs = ChangeSet::replace(len, from, to, "");
        cs.name_deleted(By::Sent(by));
        cs
    }

    fn name(by: u64, unit: usize, len: usize) -> Vec<Named> {
        vec![Named::new(By::Sent(by), unit, 0, len)]
    }

    #[test]
    fn texts_that_went_in_any_order_are_in_the_order_they_had() {
        // "abcdef": "e", then "bc", then "d" and what is around it.
        let mut dead = Dead::default();
        dead.apply(&delete(6, 4, 5, 1));
        dead.apply(&delete(5, 1, 3, 2));
        dead.apply(&delete(3, 1, 2, 3));
        let split = |a: &[Named], b: &[Named]| dead.order(a, b);
        assert_eq!(split(&name(1, 0, 1), &name(2, 0, 2)), None, "bc before e");
        assert_eq!(split(&name(2, 0, 2), &name(1, 0, 1)), Some(Order::SplitTheirs(0)));
        assert_eq!(split(&name(2, 0, 2), &name(3, 0, 1)), Some(Order::SplitTheirs(0)));
        assert_eq!(split(&name(1, 0, 1), &name(3, 0, 1)), None, "d before e");
    }

    #[test]
    fn text_that_went_from_inside_another_goes_back_inside() {
        let mut dead = Dead::default();
        dead.apply(&delete(6, 2, 3, 1));
        dead.apply(&delete(5, 0, 4, 2));
        assert_eq!(dead.order(&name(2, 0, 4), &name(1, 0, 1)), Some(Order::SplitOurs(2)));
    }

    #[test]
    fn what_came_back_keeps_the_rest_on_its_sides() {
        let mut dead = Dead::default();
        dead.apply(&delete(6, 1, 5, 1));
        let mut back = ChangeSet::replace(2, 1, 1, "cd");
        back.names.back = vec![Named::new(By::Sent(1), 1, 0, 2)];
        dead.apply(&back);
        dead.apply(&delete(4, 1, 3, 2));
        assert_eq!(dead.order(&name(2, 0, 2), &name(1, 3, 1)), Some(Order::SplitTheirs(0)));
        assert_eq!(dead.order(&name(2, 0, 2), &name(1, 0, 1)), None, "b before cd");
    }
}
