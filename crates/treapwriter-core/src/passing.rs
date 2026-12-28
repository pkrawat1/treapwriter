//! Steps on their way past a list of other people's.
//!
//! Rebasing takes each step of one list past each of the other, which for two
//! people who worked apart for long is millions of pairs. Hardly any two of
//! them touch, and two that do not only move each other. So a [`Passing`] knows
//! where its step is and keeps count of how far it has moved, and the step is
//! rewritten once it meets one it does touch, or at the end.

use crate::change::{AuthorId, ChangeSet, Section};
use crate::names::{self, Named, Names};
use crate::rebase::text_change;
use crate::step::{map_over_list, Step};

/// Behind the end of every document: where a step is that does nothing.
const NOWHERE: i64 = 1 << 60;
const EVERYWHERE: (i64, i64) = (0, 2 * NOWHERE);

static NO_NAMES: Names = Names {
    back: Vec::new(),
    gone: Vec::new(),
    also: Vec::new(),
    stood: Vec::new(),
    mute: false,
    act: None,
};

#[derive(Clone, Debug)]
pub(crate) struct Passing {
    /// As it was before the moves it has not been told of.
    step: Box<Step>,
    place: Place,
}

/// Where a step is.
#[derive(Clone, Copy, Debug)]
struct Place {
    /// The text it touches, in the document before it.
    from: i64,
    to: i64,
    /// How much longer it makes the document.
    grown: i64,
    /// How much the document has grown ahead of it, and behind it, since the step
    /// was last told.
    ahead: i64,
    behind: i64,
    /// Whether it names no deleted text but what it deletes itself.
    bare: bool,
}

fn place(step: &Step) -> Place {
    let (from, to, grown, bare) = match step {
        Step::Replace(cs) => {
            let (from, to) = extent(cs);
            let grown = cs.len_after() as i64 - cs.len_before() as i64;
            let names = &cs.names;
            let bare = !names.among_dead() && names.also.is_empty();
            (from, to, grown, bare)
        }
        Step::Mark { from, to, .. } | Step::MarkAttr { from, to, .. } => {
            (*from as i64, *to as i64, 0, true)
        }
        Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => {
            (*open_pos as i64, *open_pos as i64 + 1, 0, true)
        }
    };
    // One of no length is for `map` to drop.
    let (from, to) = if from < to || grown != 0 || from >= NOWHERE { (from, to) } else { EVERYWHERE };
    Place { from, to, grown, ahead: 0, behind: 0, bare }
}

impl From<Step> for Passing {
    fn from(step: Step) -> Self {
        let place = place(&step);
        Passing { step: Box::new(step), place }
    }
}

/// From the first unit `cs` touches to the last. Everywhere if it is not in the
/// form that [`ChangeSet::map`] gives a change, so that it gets that first.
fn extent(cs: &ChangeSet) -> (i64, i64) {
    let (mut at, mut from, mut to) = (0i64, NOWHERE, NOWHERE);
    let mut last_retains = None;
    if cs.names.in_pieces() {
        return EVERYWHERE;
    }
    for s in &cs.sections {
        let (len, retains, other_form) = match s {
            Section::Retain(n) => (*n, true, *n == 0),
            Section::Replace { ins_len_u16, del_len_u16, insert_spans, deleted_spans, .. } => {
                let in_pieces = |spans: &[(usize, AuthorId)]| spans.windows(2).any(|w| w[0].1 == w[1].1);
                let form = insert_spans.as_ref().map_or(true, |s| !s.is_empty() && !in_pieces(s))
                    && !in_pieces(deleted_spans)
                    && ins_len_u16 + del_len_u16 > 0;
                (*del_len_u16, false, !form)
            }
        };
        if other_form || last_retains.replace(retains) == Some(retains) {
            return EVERYWHERE;
        }
        if !retains {
            from = from.min(at);
            to = at + len as i64;
        }
        at += len as i64;
    }
    (from, to)
}

impl Place {
    /// See [`Passing::pass`].
    fn pass(&mut self, other: &mut Place) -> bool {
        let (first, second) = match () {
            _ if self.to < other.from => (self, other),
            _ if other.to < self.from => (other, self),
            _ => return self.does_nothing() && other.does_nothing(),
        };
        first.behind += second.grown;
        second.ahead += first.grown;
        second.from += first.grown;
        second.to += first.grown;
        true
    }

    /// Both lengths of a document are far below this.
    fn does_nothing(&self) -> bool {
        self.from > NOWHERE / 2
    }
}

impl Passing {
    /// Take each of two steps made to the same document past the other, if they
    /// do not touch. Whether they did.
    pub fn pass(&mut self, other: &mut Passing) -> bool {
        self.place.pass(&mut other.place)
    }

    pub fn is_bare(&self) -> bool {
        self.place.bare
    }

    pub fn names(&self) -> &Names {
        match &*self.step {
            Step::Replace(cs) => &cs.names,
            _ => &NO_NAMES,
        }
    }

    /// Take what `back` names, text put back, off what the step says its author
    /// deleted too.
    pub fn take_back_also(&mut self, back: &[Named]) {
        if let (false, Step::Replace(cs)) = (self.place.bare, &mut *self.step) {
            names::forget_also(&mut cs.names.also, back);
        }
    }

    /// Whether both put back some of the same text.
    pub fn puts_back_with(&self, other: &Passing) -> bool {
        !self.place.bare && !other.place.bare && names::share(&self.names().back, &other.names().back)
    }

    /// The change of a `Replace`, its places perhaps out of date.
    pub fn change(&self) -> Option<&ChangeSet> {
        text_change(&self.step)
    }

    pub fn step(&mut self) -> &Step {
        let Place { ahead, behind, .. } = &mut self.place;
        let (ahead, behind) = (std::mem::take(ahead), std::mem::take(behind));
        shift(&mut self.step, ahead, behind);
        &self.step
    }

    pub fn into_step(mut self) -> Step {
        self.step();
        *self.step
    }
}

/// Take the text change `step` past all of `peers`, made to the same document,
/// where it is, if it touches none of them. Otherwise nothing is changed. Every
/// edit of a peer goes past the whole undo history, and hardly ever near it.
pub(crate) fn glide(step: &mut Step, peers: &mut [Passing]) -> bool {
    let Place { from, to, grown, bare, .. } = place(step);
    let Step::Replace(cs) = &*step else { return false };
    if from > NOWHERE / 2 {
        return false;
    }
    let puts_back = |o: &Passing| !bare && !o.place.bare && names::share(&o.names().back, &cs.names.back);
    let (mut ahead, mut behind) = (0, 0);
    for o in peers.iter() {
        let there = &o.place;
        if puts_back(o) {
            return false;
        } else if there.to < from + ahead {
            ahead += there.grown;
        } else if to + ahead < there.from {
            behind += there.grown;
        } else {
            return false;
        }
    }
    let mut at = from;
    for Passing { place: o, .. } in peers {
        if o.to < at {
            at += o.grown;
            o.behind += grown;
        } else {
            o.ahead += grown;
            o.from += grown;
            o.to += grown;
        }
    }
    shift(step, ahead, behind);
    true
}

/// Take a peer's batch `b` past the steps `a` made to the same document, one
/// after the other, if no two of them touch, nor know of the same deleted text.
/// Then all that becomes of `a` is that it moves. Returns the batch after `a`.
/// Otherwise nothing is changed.
///
/// A peer who types is a batch for every key, and whoever comes back from a long
/// time offline has thousands of steps to take past each of them.
pub(crate) fn pass_by(a: &mut [Step], b: &[Step]) -> Option<Vec<Step>> {
    if b.iter().filter_map(text_change).any(|cs| !cs.names.back.is_empty()) {
        return None;
    }
    let mut there: Vec<Place> = a.iter().map(place).collect();
    let mut out = Vec::with_capacity(b.len());
    for step in b {
        let mut over = place(step);
        let mut any_also = false;
        for (l, at) in a.iter().zip(&mut there) {
            if let (false, Some(cs)) = (at.bare, text_change(l)) {
                let of = &cs.names;
                let takes = |gone: &[Named]| names::share(&of.back, gone);
                let known = text_change(step).is_some_and(|cs| takes(&cs.names.gone) || takes(&cs.names.also));
                if known || any_also && !of.back.is_empty() {
                    return None;
                }
                any_also |= !of.also.is_empty();
            }
            if !over.pass(at) {
                return None;
            }
        }
        let mut step = step.clone();
        shift(&mut step, over.ahead, over.behind);
        out.push(step);
    }
    for (step, at) in a.iter_mut().zip(there) {
        shift(step, at.ahead, at.behind);
    }
    Some(out)
}

/// Tell `step` that the document has grown by so much before and after it.
fn shift(step: &mut Step, ahead: i64, behind: i64) {
    let moved = |p: &mut usize| *p = (*p as i64 + ahead) as usize;
    match step {
        Step::Replace(cs) => {
            if ahead != 0 {
                if !matches!(cs.sections.first(), Some(Section::Retain(_))) {
                    cs.sections.insert(0, Section::Retain(0));
                }
                retain_more(&mut cs.sections, 0, ahead);
            }
            if behind != 0 {
                if !matches!(cs.sections.last(), Some(Section::Retain(_))) {
                    cs.sections.push(Section::Retain(0));
                }
                let last = cs.sections.len() - 1;
                retain_more(&mut cs.sections, last, behind);
            }
        }
        Step::Mark { from, to, .. } | Step::MarkAttr { from, to, .. } => {
            moved(from);
            moved(to);
        }
        Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => moved(open_pos),
    }
}

fn retain_more(sections: &mut Vec<Section>, at: usize, by: i64) {
    if let Section::Retain(n) = &mut sections[at] {
        *n = (*n as i64 + by) as usize;
        if *n == 0 {
            sections.remove(at);
        }
    }
}

/// [`crate::step::rebase_list_over_single`] for a list of steps underway and a
/// mark, kind or attribute. The list stays where it is: a format given to a
/// whole document can be thousands of steps, and so can the answer to it.
pub(crate) fn past_style(mut list: Vec<Passing>, style: &Step, list_before: bool) -> (Vec<Passing>, Vec<Step>) {
    let mut styles = vec![Passing::from(style.clone())];
    let mut at = 0;
    while at < list.len() && !styles.is_empty() {
        if let [style] = styles.as_mut_slice() {
            if style.pass(&mut list[at]) {
                at += 1;
                continue;
            }
        }
        let l = list[at].clone().into_step();
        let over: Vec<Step> = styles.drain(..).map(Passing::into_step).collect();
        styles = over.iter().flat_map(|o| o.map(&l, !list_before)).map(Passing::from).collect();
        let past = map_over_list(l, &over, list_before);
        let next = at + past.len();
        list.splice(at..=at, past.into_iter().map(Passing::from));
        at = next;
    }
    (list, styles.into_iter().map(Passing::into_step).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::names::By;
    use crate::step::rebase_lists;
    use proptest::prelude::*;

    const LEN: usize = 60;

    /// `(what, place, width)` as steps in turn, the first on a document of
    /// `LEN` units.
    fn steps(raw: &[(u8, usize, usize)], author: AuthorId) -> Vec<Step> {
        let mut len = LEN;
        let step = |(n, &(what, at, width)): (usize, &(u8, usize, usize))| {
            let from = at % len;
            let to = (from + width).min(len);
            let prev = vec![(to - from, false)];
            match what {
                0 => Step::Mark { from, to, mark: 1, on: true, prev },
                1 => Step::Block { open_pos: from, kind: width as u8, prev: 0 },
                _ => {
                    let (gone, put) = if what < 5 { (to - from, 0) } else { (0, width) };
                    let mut sections = vec![Section::Replace {
                        insert: "x".repeat(put),
                        ins_len_u16: put,
                        deleted: "o".repeat(gone),
                        del_len_u16: gone,
                        deleted_spans: vec![(gone, 0); (gone > 0) as usize],
                        insert_spans: (put > 0).then(|| vec![(put, author)]),
                    }];
                    if from > 0 {
                        sections.insert(0, Section::Retain(from));
                    }
                    if from + gone < len {
                        sections.push(Section::Retain(len - from - gone));
                    }
                    let mut cs = ChangeSet::from(sections);
                    let by = By::Own(author as u64 * 1000 + n as u64);
                    if gone > 0 {
                        cs.names.gone = vec![Named { by, unit: 0, at: 0, len: gone }];
                    }
                    if what == 7 {
                        cs.names.back = vec![Named { by, unit: 0, at: 0, len: put }];
                    }
                    len = cs.len_after();
                    Step::Replace(cs)
                }
            }
        };
        raw.iter().enumerate().map(step).collect()
    }

    proptest! {
        /// Told of its moves late or at each step, a step comes out the same.
        #[test]
        fn passing_by_is_mapping(
            a in prop::collection::vec((0u8..8, 0usize..200, 1usize..5), 0..12),
            b in prop::collection::vec((0u8..8, 0usize..200, 1usize..5), 0..12),
        ) {
            let (a, b) = (steps(&a, 1), steps(&b, 2));
            let mut ours: Vec<Passing> = a.iter().cloned().map(Passing::from).collect();
            let mut theirs = Vec::new();
            for step in &b {
                let mut over = vec![Passing::from(step.clone())];
                let mut next = Vec::new();
                for mut l in ours {
                    if let [o] = over.as_mut_slice() {
                        if o.pass(&mut l) {
                            next.push(l);
                            continue;
                        }
                    }
                    let l = l.into_step();
                    let met: Vec<Step> = over.into_iter().map(Passing::into_step).collect();
                    next.extend(map_over_list(l.clone(), &met, false).into_iter().map(Passing::from));
                    over = met.iter().flat_map(|o| o.map(&l, true)).map(Passing::from).collect();
                }
                ours = next;
                theirs.extend(over.into_iter().map(Passing::into_step));
            }
            let ours: Vec<Step> = ours.into_iter().map(Passing::into_step).collect();
            // Changes are equal whatever they know of deleted text.
            let told = |steps: (Vec<Step>, Vec<Step>)| format!("{steps:?}");
            prop_assert_eq!(told((ours, theirs)), told(rebase_lists(&a, &b, false)));
        }

        /// A batch goes past steps in one go as it does one at a time, or it is
        /// refused and has moved nothing.
        #[test]
        fn a_batch_passes_by_as_it_is_rebased(
            a in prop::collection::vec((0u8..8, 0usize..200, 1usize..5), 0..6),
            b in prop::collection::vec((0u8..8, 0usize..200, 1usize..5), 0..3),
        ) {
            let (a, b) = (steps(&a, 1), steps(&b, 2));
            let mut ours = a.clone();
            let told = |steps: (Vec<Step>, Vec<Step>)| format!("{steps:?}");
            match pass_by(&mut ours, &b) {
                Some(theirs) => prop_assert_eq!(told((ours, theirs)), told(rebase_lists(&a, &b, false))),
                None => prop_assert_eq!(format!("{ours:?}"), format!("{a:?}")),
            }
        }
    }

    #[test]
    fn a_batch_passes_by_steps_it_does_not_touch_and_no_others() {
        let ours = || vec![change(30, 2, 0, "ab"), change(32, 20, 3, "")];
        for (at, apart) in [(2, false), (10, true), (17, true), (18, false), (20, false), (21, false), (25, true)] {
            assert_eq!(pass_by(&mut ours(), &[change(30, at, 0, "x")]).is_some(), apart, "at {at}");
        }
        let mut moved = ours();
        assert_eq!(pass_by(&mut moved, &[change(30, 10, 0, "x")]), Some(vec![change(29, 12, 0, "x")]));
        assert_eq!(moved, vec![change(31, 2, 0, "ab"), change(33, 21, 3, "")]);
    }

    fn change(doc: usize, at: usize, del: usize, ins: &str) -> Step {
        Step::Replace(ChangeSet::replace(doc, at, at + del, ins))
    }

    #[test]
    fn gliding_is_passing_in_place() {
        let peers = |p: usize| vec![change(30, p, 0, "xy"), change(32, 3, 2, ""), change(30, 25, 1, "abc")];
        let mut far = 0;
        for p in 0..30 {
            for at in 0..28 {
                for (del, ins) in [(0, "q"), (2, ""), (1, "long")] {
                    let ours = change(30, at, del, ins);
                    let mut slow: Vec<Passing> = peers(p).into_iter().map(Passing::from).collect();
                    let mut fast = slow.clone();
                    let mut entry = Passing::from(ours.clone());
                    let all = slow.iter_mut().all(|o| o.pass(&mut entry));
                    let mut step = ours.clone();
                    assert_eq!(glide(&mut step, &mut fast), all, "{p} {at} {del}");
                    let done = |l: Vec<Passing>| l.into_iter().map(Passing::into_step).collect::<Vec<_>>();
                    if all {
                        far += 1;
                        assert_eq!(step, entry.into_step());
                        assert_eq!(done(fast), done(slow));
                    } else {
                        assert_eq!(step, ours);
                        assert_eq!(done(fast), peers(p));
                    }
                }
            }
        }
        assert!(far > 500, "{far}");
    }
}
