//! [`Past::same_edits`] and [`Past::taken`] as they read best, for tests to
//! compare the others with. They go through all undos and redos for every step
//! they ask about, and through all events ahead of each that the walk stops at,
//! which takes a second late in a long session.

use super::*;

// Whether every answer is compared. The tests that count work leave it out.
thread_local!(pub static COMPARES: std::cell::Cell<bool> = const { std::cell::Cell::new(true) });

pub fn compare_same_edits(past: &Past, role: &Arc<Role>, own: &dyn Own, whose: Whose, found: &Option<Before>) {
    if COMPARES.with(|c| c.get()) {
        assert_eq!(found, &Plain(past).same_edits(role, own, whose), "for {role:?}");
        // Redos of deletes that ask for this are rare.
        found.iter().for_each(|b| drop(past.taken(role, own, (b.from, b.to))));
    }
}

pub fn compare_taken(past: &Past, role: &Arc<Role>, own: &dyn Own, at: (usize, usize), taken: &[u16]) {
    if COMPARES.with(|c| c.get()) {
        assert_eq!(taken, Plain(past).taken(role, own, at), "for {role:?} at {at:?}");
    }
}

struct Plain<'p>(&'p Past);

impl std::ops::Deref for Plain<'_> {
    type Target = Past;

    fn deref(&self) -> &Past {
        self.0
    }
}

/// An undo or redo.
struct Toggle<'a> {
    /// The place of its first event.
    from: usize,
    role: &'a Arc<Role>,
    /// Whether it changed something here.
    seen: bool,
}

/// Which edits stand, and which stood.
struct Standing<'a> {
    past: &'a Past,
    toggles: Vec<Toggle<'a>>,
    /// `Past::done`.
    done: &'a [(u64, u64)],
    own: &'a dyn Own,
}

impl<'a> Standing<'a> {
    /// The last undo or redo of it ahead of event `before`.
    fn last(&self, id: StepId, before: usize) -> Option<&'a Arc<Role>> {
        self.toggle(id, before).map(|t| t.role)
    }

    fn toggle(&self, id: StepId, before: usize) -> Option<&Toggle<'a>> {
        let upto = &self.toggles[..self.toggles.partition_point(|t| t.from < before)];
        upto.iter().rev().find(|t| t.role.of().is_some_and(|of| of.covers(id)))
    }

    /// Whether it stood ahead of event `at` and does not now, or the other way
    /// round, and what did that found nothing here to change. The page is the
    /// same with a settled one and without it, so that one never counts.
    fn changed_unseen(&self, id: StepId, at: usize) -> bool {
        !self.settled(id)
            && self.toggle(id, usize::MAX).is_some_and(|t| t.from >= at && !t.seen)
            && self.stood(id, at) != self.stood(id, usize::MAX)
    }

    fn stood(&self, id: StepId, before: usize) -> bool {
        let covers = |t: &&Toggle| t.role.of().is_some_and(|of| of.covers(id));
        match self.last(id, before) {
            Some(role) => !matches!(**role, Role::Undo(_)),
            None if self.past.edits.contains_key(&id) => true,
            // Ahead of a redo it was undone, if that is known or not.
            None => !matches!(self.toggles.iter().find(covers).map(|t| &**t.role), Some(Role::Redo(_))),
        }
    }

    /// See [`Own::settled`].
    fn settled(&self, id: StepId) -> bool {
        match id {
            StepId::Own(n) => self.own.settled(n),
            StepId::Sent(n) => self.done.iter().any(|r| (r.0..r.1).contains(&n)),
        }
    }

    fn stands(&self, id: StepId) -> bool {
        self.stood(id, usize::MAX) && !self.settled(id)
    }
}

impl Plain<'_> {
    fn same_edits(&self, role: &Arc<Role>, own: &dyn Own, whose: Whose) -> Option<Before> {
        let of = role.of()?;
        let changed = self.reach(0, |e| Arc::ptr_eq(&e.role, role));
        let (mut from, mut to) = changed.or_else(|| self.reach(0, |e| e.is_about(of)))?;
        let standing = self.standing(role, own);
        for _ in 0..64 {
            let (a, b) = match self.walk(from, to, &standing, whose) {
                Walk::Found(before, (a, b)) if from <= a && b <= to => return Some(before),
                Walk::Found(_, reach) => reach,
                Walk::Wider(a, b) => (a, b),
                Walk::None => return None,
            };
            (from, to) = (from.min(a), to.max(b));
        }
        None
    }

    fn reach(&self, since: usize, of: impl Fn(&Event) -> bool) -> Option<(usize, usize)> {
        let mut hull: Option<(usize, usize)> = None;
        for e in self.events.range(since..) {
            hull = hull.map(|h| e.forward(h));
            if let Some(at) = e.at.filter(|_| of(e)) {
                let (from, to) = hull.unwrap_or((at, at));
                hull = Some((from.min(at), to.max(at + e.new)));
            }
        }
        hull
    }

    fn taken(&self, role: &Arc<Role>, own: &dyn Own, (mut a, mut b): (usize, usize)) -> Vec<u16> {
        let standing = self.standing(role, own);
        let mut taken = Vec::new();
        for e in self.events.iter().rev() {
            let Some(from) = e.at else { continue };
            let (to, old) = (from + e.new, e.old.text.len());
            if from > b {
                continue;
            }
            if to < a {
                (a, b) = (a - e.new + old, b - e.new + old);
                continue;
            }
            (a, b) = (a.min(from), b.max(to) - e.new + old);
            // What only changed its look is in `old` as well.
            if *e.role == Role::Edit && e.what != What::Look && self.takes_again(e.id, &standing) {
                taken.extend(&e.old.text);
            }
        }
        taken
    }

    /// The place of the first event of a step, counted with the forgotten ones,
    /// also if it changed nothing.
    fn made(&self, id: StepId) -> Option<usize> {
        let changed = self.edits.get(&id)?.changed;
        changed.or_else(|| Some(self.events.iter().position(|e| e.id == id)? + self.gone))
    }

    /// Whether what an edit took away is to go again with a redo. If its author
    /// redid it, it is. If they never pressed anything, the text is there because
    /// of somebody else's undo. That can have left nothing to undo of the edit, so
    /// that nobody could bring the text back, and only its author knows.
    fn takes_again(&self, id: StepId, standing: &Standing) -> bool {
        match self.last_press(id, standing) {
            Some(redone) => redone,
            None => matches!(id, StepId::Own(_)) && !standing.settled(id),
        }
    }

    /// Whether the last press of its author that went over an edit was a redo.
    /// That need not have been for the edit: a press passes by those before it of
    /// which other people's undos and redos have left nothing.
    fn last_press(&self, id: StepId, standing: &Standing) -> Option<bool> {
        let author = |id: StepId| self.edits.get(&id).map(|e| e.peer.map(|p| p.author));
        let mut redone = None;
        // The place of the undo, if it is undone.
        let mut undone: Option<usize> = None;
        for t in &standing.toggles {
            let Some(of) = t.role.of() else { continue };
            let Some(first) = of.ids().next() else { continue };
            let undo = matches!(&**t.role, Role::Undo(_));
            let at = t.from + self.gone;
            // An edit made after an undo has left no redo of what was undone.
            let along = |id: StepId, upto: usize| self.made(id).is_some_and(|made| made < upto);
            let passed = || match undone {
                Some(undone) => !undo && first > id && along(first, undone),
                None => undo && first < id && along(id, at),
            };
            if of.covers(id) || author(first) == author(id) && passed() {
                undone = undo.then(|| undone.unwrap_or(at));
                redone = Some(!undo);
            }
        }
        redone
    }

    fn standing<'a>(&'a self, latest: &'a Arc<Role>, own: &'a dyn Own) -> Standing<'a> {
        let mut toggles: Vec<Toggle> = Vec::new();
        for (from, e) in self.events.iter().enumerate().filter(|(_, e)| e.role.of().is_some()) {
            let seen = e.at.is_some();
            match toggles.last_mut().filter(|t| Arc::ptr_eq(t.role, &e.role)) {
                Some(t) => t.seen |= seen,
                None => toggles.push(Toggle { from, role: &e.role, seen }),
            }
        }
        if !toggles.iter().any(|t| Arc::ptr_eq(t.role, latest)) {
            toggles.push(Toggle { from: self.events.len(), role: latest, seen: false });
        }
        Standing { past: self.0, toggles, done: &self.done, own }
    }

    /// The place of the first event of the steps `of`, `None` if one may have
    /// been forgotten. `peers` gets whose they are.
    fn first_of(&self, of: &Steps, peers: &mut Vec<Peer>) -> Option<usize> {
        let known = if of.sent { self.known_sent } else { self.known_own };
        if !of.ranges.first().is_some_and(|r| r.0 >= known) {
            return None;
        }
        let mut first = usize::MAX;
        for r in of.ranges.iter().filter(|r| r.0 < r.1) {
            for &Known { peer, changed: at, .. } in self.edits.range(of.id(r.0)..of.id(r.1)).map(|e| e.1) {
                first = at.map_or(first, |at| first.min(at - self.gone));
                peers.extend(peer.filter(|p| !peers.contains(p)));
            }
        }
        Some(first)
    }

    /// Go back from the text `[a, b)` of the document as it is, event by event.
    fn walk(&self, a: usize, b: usize, standing: &Standing, whose: Whose) -> Walk {
        let (now_from, now_to) = (a, b);
        let (mut a, mut b) = (a, b);
        let mut back = Vec::new();
        // What others changed in the stretch and stays: its place, how long the
        // text was before, and how long it is now.
        let mut kept: Vec<(usize, usize, usize)> = Vec::new();
        // The undos and redos passed, and the place of the first event of what
        // they are about.
        let mut passed: Vec<&Arc<Role>> = Vec::new();
        let mut first = Some(usize::MAX);
        let mut peers: Vec<Peer> = Vec::new();
        // Whether all, and whether some, of what they are about stands.
        let (mut all_stand, mut some_stand) = (true, false);
        let mut edits = false;
        for (i, e) in self.events.iter().enumerate().rev() {
            let grown = e.old.text.len() as isize - e.new as isize;
            let shift = |p: usize| (p as isize + grown) as usize;
            let mut pass = |role| {
                if !passed.iter().any(|p| Arc::ptr_eq(p, role)) {
                    passed.push(role);
                    for id in role.of().into_iter().flat_map(Steps::ids) {
                        let stands = standing.stands(id);
                        some_stand |= stands;
                        all_stand &= stands || standing.settled(id);
                    }
                    first = role.of().and_then(|of| Some(self.first_of(of, &mut peers)?.min(first?)));
                }
            };
            if e.unseen && *e.role == Role::Edit && standing.stands(e.id) {
                // That text may be back by now, and looks as the edit has it.
                return Walk::None;
            }
            if let Some(at) = e.at {
                let end = at + e.new;
                let edit = *e.role == Role::Edit;
                // Most are clear of the stretch, and whether those stand takes
                // long to find out.
                if end < a {
                    (a, b) = (shift(a), shift(b));
                    kept.iter_mut().for_each(|k| k.0 = shift(k.0));
                } else if at <= b && edit && standing.stands(e.id) {
                    if at < b && end > a {
                        // Whether an undo has put some of what it took away back
                        // is not to tell.
                        let clear = e.what == What::Look || (e.what == What::Text && e.old.text.is_empty());
                        let inside = clear && a <= at && end <= b;
                        if !inside || kept.iter().any(|k| k.0 < end && k.0 + k.1 > at) {
                            return Walk::None;
                        }
                        let behind = kept.partition_point(|k| k.0 < end);
                        kept[behind..].iter_mut().for_each(|k| k.0 = shift(k.0));
                        kept.insert(behind, (at, e.old.text.len(), e.new));
                        b = shift(b);
                    } else if e.new == 0 && a <= at && at <= b {
                        return Walk::None;
                    } else if end <= a {
                        (a, b) = (shift(a), shift(b));
                        kept.iter_mut().for_each(|k| k.0 = shift(k.0));
                    }
                } else if at <= b {
                    if at < a || end > b {
                        let wide = (a.min(at), b.max(end));
                        let later = self.events.range(i + 1..);
                        let (from, to) = later.fold(wide, |h, e| e.forward(h));
                        return Walk::Wider(from.min(now_from), to.max(now_to));
                    }
                    if kept.iter().any(|k| k.0 <= end && k.0 + k.1 >= at) {
                        return Walk::None;
                    }
                    let behind = kept.partition_point(|k| k.0 < at);
                    let more: isize = kept[..behind].iter().map(|k| k.2 as isize - k.1 as isize).sum();
                    back.push((((at - a) as isize + more) as usize, e.new, i));
                    kept[behind..].iter_mut().for_each(|k| k.0 = shift(k.0));
                    b = shift(b);
                    if edit {
                        edits = true;
                        standing.last(e.id, usize::MAX).into_iter().for_each(&mut pass);
                    } else if e.role.of().is_some() {
                        pass(&e.role);
                    }
                }
            }
            // What it was ahead of an edit or undo of which the first steps are
            // forgotten is not known: they had begun by then.
            let before = if i > 0 { Some(self.events[i - 1].op) } else { self.gone_op };
            if before == Some(e.op) {
                continue;
            }
            // Either the edits were all made since then and are undone now, or
            // none was, and all of them stood then and stand now. With some of
            // each, whose text it is that two of them took depends on the way
            // there.
            let clear = whose == Whose::Clear;
            let same = if !clear {
                if first.is_none() {
                    return Walk::None;
                }
                let made = |id| self.edits.get(&id).map_or(0, |e| e.made.saturating_sub(self.gone));
                let mut ids = passed.iter().filter_map(|r| r.of()).flat_map(Steps::ids);
                !passed.is_empty()
                    && ids.all(|id| {
                        standing.settled(id) || standing.stands(id) == (made(id) < i && standing.stood(id, i))
                    })
            } else if edits {
                let Some(first) = first else { return Walk::None };
                if passed.is_empty() || some_stand {
                    return Walk::None;
                }
                first >= i
            } else {
                !passed.is_empty() && all_stand && e.role.of().is_some() && {
                    let mut ids = passed.iter().filter_map(|r| r.of()).flat_map(Steps::ids);
                    ids.all(|id| standing.stood(id, i) || standing.settled(id))
                }
            };
            if same {
                let undone = edits || !clear && !all_stand;
                if self.disputed((a, b), i, undone.then_some(&peers), !clear, standing) {
                    continue;
                }
                if !clear && !self.only_merged(&back, (a, b), i) {
                    return Walk::None;
                }
                let mut ours = None;
                if whose == Whose::Ours {
                    ours = self.ours((a, b), i, &peers, standing);
                    if ours.is_none() {
                        return Walk::None;
                    }
                }
                let reach = self.reach(i, |e| {
                    *e.role == Role::Repair
                        || passed.iter().filter_map(|r| r.of()).any(|of| e.is_about(of))
                });
                let before = Before { from: now_from, to: now_to, back, ours };
                return Walk::Found(before, reach.unwrap_or((now_from, now_to)));
            }
        }
        Walk::None
    }

    /// The places of the events ahead of event `at` that changed what was at
    /// `[a, b)` there, the last first.
    fn changed_ahead(&self, (mut a, mut b): (usize, usize), at: usize) -> Vec<usize> {
        let mut places = Vec::new();
        for (place, e) in self.events.range(..at).enumerate().rev() {
            let Some(from) = e.at else { continue };
            let (to, old) = (from + e.new, e.old.text.len());
            if from > b {
                continue;
            }
            if to < a {
                (a, b) = (a - e.new + old, b - e.new + old);
                continue;
            }
            (a, b) = (a.min(from), b.max(to) - e.new + old);
            places.push(place);
        }
        places
    }

    /// Whether one of `peers` had not heard of the step of `e` when they made theirs.
    fn unknown(&self, e: &Event, peers: &[Peer], own: &dyn Own) -> bool {
        peers.iter().filter(|p| !e.peer.is_some_and(|by| by.author == p.author)).any(|p| match e.id {
            StepId::Sent(n) => n >= p.knew,
            StepId::Own(n) => !own.number(n).is_some_and(|n| n < p.knew),
        })
    }

    /// See [`Past::ours_if_last`].
    fn ours(&self, stretch: (usize, usize), at: usize, peers: &[Peer], standing: &Standing) -> Option<u64> {
        let own = standing.own;
        let edits = self.changed_ahead(stretch, at).into_iter().map(|place| &self.events[place]);
        let edits = edits.filter(|e| *e.role == Role::Edit && standing.stood(e.id, at) && self.unknown(e, peers, own));
        let last = edits.max_by_key(|e| match e.id {
            StepId::Sent(n) => (n, 0),
            StepId::Own(n) => (own.number(n).unwrap_or(u64::MAX), n + 1),
        });
        match last?.id {
            StepId::Own(n) => (!own.settled(n) || own.waits(n).is_some()).then_some(n),
            StepId::Sent(_) => None,
        }
    }

    /// Whether the text that was at `[a, b)` ahead of event `at` may have been
    /// taken by two edits of which only one stood then. Whose it is depends on
    /// the way there. `made_by` has whoever made the edits since then, if there
    /// were any. Or whether an edit from before stands now that did not then, or
    /// the other way round. With `merges`, two merges may have taken it.
    fn disputed(
        &self,
        stretch: (usize, usize),
        at: usize,
        made_by: Option<&Vec<Peer>>,
        merges: bool,
        standing: &Standing,
    ) -> bool {
        self.changed_ahead(stretch, at).into_iter().any(|place| {
            let e = &self.events[place];
            match (&*e.role, made_by) {
                // Others' undos had done its work, so the walk passed it by.
                (Role::Edit, _) if standing.changed_unseen(e.id, at) => true,
                // Their author never saw what this one had taken.
                (Role::Edit, Some(peers)) => {
                    standing.stood(e.id, at)
                        && (standing.settled(e.id) || self.unknown(e, peers, standing.own))
                        && !(merges && self.merges(place))
                }
                (Role::Undo(of), None) => !merges && of.ids().any(|id| !standing.stood(id, at)),
                _ => false,
            }
        })
    }
}
