//! The undos and redos among the changes that [`crate::past`] keeps, by the steps
//! they are about.
//!
//! Late in a session there can be a thousand of them, and going back past one
//! change asks about many steps, so asking must not go through them all.

use std::collections::{BTreeMap, BinaryHeap, VecDeque};
use std::sync::Arc;

use crate::past::{count, Role, StepId, Steps};

/// Most places in [`Presses::over`]. People do not come near it. A peer that
/// names everything in each of thousands of undos would, and then each question
/// goes through the presses.
const LISTED: usize = 1 << 20;
/// Steps of one press that are listed though nothing is known of them.
const UNKNOWN_LISTED: usize = 64;

/// An undo or redo.
pub(crate) struct Press {
    pub role: Arc<Role>,
    /// Which events are of it, counted with the forgotten ones.
    events: VecDeque<usize>,
    /// How many of those changed something.
    changes: usize,
}

impl Press {
    /// The place of its first event, counted with the forgotten ones.
    pub fn from(&self) -> usize {
        self.events[0]
    }

    /// Whether it changed something here.
    pub fn seen(&self) -> bool {
        self.changes > 0
    }

    fn covers(&self, id: StepId) -> bool {
        self.role.of().is_some_and(|of| of.covers(id))
    }
}

#[derive(Default)]
pub(crate) struct Presses {
    all: VecDeque<Press>,
    /// How many are forgotten.
    gone: usize,
    /// The numbers of the presses that are about a step, counted with the
    /// forgotten ones. It has every step that `Past` knows an edit of and that
    /// some press is about.
    over: BTreeMap<StepId, VecDeque<usize>>,
    listed: usize,
    /// Whether that got too long and is not kept any more.
    crowded: bool,
}

impl Presses {
    pub fn iter(&self) -> impl DoubleEndedIterator<Item = &Press> {
        self.all.iter()
    }

    /// The event at `place` is one of an undo or redo. `known` are the steps of
    /// edits that are known, those among the steps `within` them.
    pub fn enter<'a, I: Iterator<Item = StepId>>(
        &mut self,
        place: usize,
        role: &Arc<Role>,
        changes: bool,
        known: impl FnOnce(std::ops::Range<StepId>) -> I + 'a,
    ) {
        if let Some(last) = self.all.back_mut().filter(|p| Arc::ptr_eq(&p.role, role)) {
            last.events.push_back(place);
            last.changes += usize::from(changes);
            return;
        }
        let number = self.gone + self.all.len();
        let (events, changes) = (VecDeque::from([place]), usize::from(changes));
        self.all.push_back(Press { role: role.clone(), events, changes });
        let Some(of) = role.of().filter(|_| !self.crowded) else { return };
        let Some(within) = of.within() else { return };
        for (_, list) in self.over.range_mut(within.clone()).filter(|(id, _)| of.covers(**id)) {
            list.push_back(number);
            self.listed += 1;
        }
        for id in known(within).filter(|id| of.covers(*id)) {
            // It is the first about that step, or the list has it by now.
            self.over.entry(id).or_insert_with(|| {
                self.listed += 1;
                VecDeque::from([number])
            });
        }
        for id in of.ids().take(UNKNOWN_LISTED) {
            self.list(id);
        }
        if self.listed > LISTED {
            self.crowded = true;
            self.over.clear();
        }
    }

    /// Something is known of the step `id` from here on.
    pub fn list(&mut self, id: StepId) {
        if self.crowded || self.over.contains_key(&id) {
            return;
        }
        count(self.all.len());
        let about = (self.gone..).zip(&self.all).filter(|(_, p)| p.covers(id));
        let list: VecDeque<usize> = about.map(|(number, _)| number).collect();
        if !list.is_empty() {
            self.listed += list.len();
            self.over.insert(id, list);
        }
    }

    /// The first event is forgotten, which is one of an undo or redo.
    pub fn forget_first(&mut self, changed: bool) {
        let Some(first) = self.all.front_mut() else { return };
        first.events.pop_front();
        first.changes -= usize::from(changed);
        if !first.events.is_empty() {
            return;
        }
        let role = first.role.clone();
        self.all.pop_front();
        let number = self.gone;
        self.gone += 1;
        let Some(within) = role.of().and_then(Steps::within) else { return };
        let mut empty = Vec::new();
        for (id, list) in self.over.range_mut(within) {
            if list.front() == Some(&number) {
                list.pop_front();
                self.listed -= 1;
                if list.is_empty() {
                    empty.push(*id);
                }
            }
        }
        for id in empty {
            self.over.remove(&id);
        }
    }

    /// The first undo or redo of step `id` that is known.
    pub fn first(&self, id: StepId) -> Option<&Arc<Role>> {
        if let Some(list) = self.over.get(&id) {
            return list.front().map(|number| &self.all[number - self.gone].role);
        }
        let mut all = self.all.iter().inspect(|_| count(1));
        all.find(|p| p.covers(id)).map(|p| &p.role)
    }

    /// The last undo or redo of step `id` that began ahead of the event at
    /// `before`. `known` tells whether an edit of it is known.
    pub fn last(&self, id: StepId, before: usize, known: impl FnOnce() -> bool) -> Option<&Press> {
        if let Some(list) = self.over.get(&id) {
            let press = |number: &usize| &self.all[number - self.gone];
            let upto = list.partition_point(|n| press(n).from() < before);
            return upto.checked_sub(1).map(|last| press(&list[last]));
        }
        if !self.crowded && known() {
            return None;
        }
        let upto = self.all.partition_point(|p| p.from() < before);
        let mut all = self.all.range(..upto).rev().inspect(|_| count(1));
        all.find(|p| p.covers(id))
    }
}

/// Things that are so or not ahead of an event, for going back event by event.
/// Each stays as it is until a place that is known, so that only those are asked
/// again whose place has come.
pub(crate) struct Watch<T> {
    due: BinaryHeap<(usize, T, bool)>,
    /// How many are so.
    pub held: usize,
}

impl<T: Ord> Default for Watch<T> {
    fn default() -> Self {
        Watch { due: BinaryHeap::new(), held: 0 }
    }
}

impl<T: Copy + Ord> Watch<T> {
    /// `thing` is so or not, ahead of all events behind the place `until`, or of
    /// all there are.
    pub fn put(&mut self, thing: T, (until, so): (Option<usize>, bool)) {
        self.held += usize::from(so);
        self.due.extend(until.map(|until| (until, thing, so)));
    }

    /// Going back has come to ahead of event `at`. `ask` tells how a thing is
    /// there and until where, `None` if that does not matter any more.
    pub fn turn(&mut self, at: usize, ask: impl Fn(T) -> Option<(Option<usize>, bool)>) {
        while self.due.peek().is_some_and(|d| d.0 >= at) {
            let Some((_, thing, so)) = self.due.pop() else { return };
            self.held -= usize::from(so);
            if let Some(now) = ask(thing) {
                self.put(thing, now);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use proptest::prelude::*;

    use super::*;

    #[derive(Clone, Debug)]
    enum Do {
        /// Steps of an edit are made, this many.
        Edit(u64),
        /// Steps are undone, or made again, in this many events.
        Press(Vec<(u64, u64)>, usize),
        /// The first events are forgotten, this many.
        Forget(usize),
        Crowd,
    }

    fn act() -> impl Strategy<Value = Do> {
        // The steps come from what is made by then and a bit more, as a peer can
        // name what is not there.
        let ranges = prop::collection::vec((0u64..40, 1u64..5), 1..4);
        prop_oneof![
            30 => (1u64..4).prop_map(Do::Edit),
            30 => (ranges, 1usize..4).prop_map(|(r, n)| Do::Press(r, n)),
            20 => (1usize..5).prop_map(Do::Forget),
            1 => Just(Do::Crowd),
        ]
    }

    proptest! {
        #[test]
        fn the_last_press_of_a_step_is_the_one_that_going_through_them_all_finds(
            acts in prop::collection::vec(act(), 1..60),
        ) {
            let mut presses = Presses::default();
            // What `Past` has: each event with its step, or the number of its press and
            // whether it changed something, and the steps it knows.
            let mut events: VecDeque<Result<StepId, (usize, bool)>> = VecDeque::new();
            let mut known: BTreeSet<StepId> = BTreeSet::new();
            let (mut gone, mut made, mut pressed) = (0, 0, 0);
            for act in acts {
                match act {
                    Do::Edit(steps) => {
                        for n in made..made + steps {
                            known.insert(StepId::Sent(n));
                            presses.list(StepId::Sent(n));
                            events.push_back(Ok(StepId::Sent(n)));
                        }
                        made += steps;
                    }
                    Do::Press(ranges, count) => {
                        let from = made.saturating_sub(30);
                        let ranges = crate::past::in_order(ranges.iter().map(|r| (from + r.0, from + r.0 + r.1)));
                        let role = Arc::new(Role::Undo(Steps { sent: true, ranges, done: Vec::new() }));
                        for n in 0..count {
                            let within = |ids| known.range::<StepId, std::ops::Range<StepId>>(ids).copied();
                            presses.enter(gone + events.len(), &role, n % 2 == 1, within);
                            events.push_back(Err((pressed, n % 2 == 1)));
                        }
                        pressed += 1;
                    }
                    Do::Forget(count) => {
                        for _ in 0..count {
                            match events.pop_front() {
                                Some(Ok(id)) => drop(known.remove(&id)),
                                Some(Err((_, changed))) => presses.forget_first(changed),
                                None => break,
                            }
                            gone += 1;
                        }
                    }
                    Do::Crowd => {
                        presses.crowded = true;
                        presses.over.clear();
                    }
                }
                for (number, press) in (presses.gone..).zip(&presses.all) {
                    let of_it = |e: &Result<_, (usize, bool)>| e.as_ref().is_err_and(|p| p.0 == number);
                    let first = events.iter().position(of_it).map(|at| gone + at);
                    prop_assert_eq!(first, Some(press.from()));
                    prop_assert_eq!(press.seen(), events.contains(&Err((number, true))));
                }
                for id in (0..made + 20).map(StepId::Sent) {
                    for before in [gone, gone + events.len() / 2, usize::MAX] {
                        let mut all = presses.all.iter().filter(|p| p.from() < before);
                        let want = all.rfind(|p| p.covers(id)).map(Press::from);
                        let got = presses.last(id, before, || known.contains(&id)).map(Press::from);
                        prop_assert_eq!(got, want, "{:?} ahead of {}", id, before);
                    }
                }
            }
        }
    }
}
