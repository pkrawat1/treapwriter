//! Text typed key by key, as the steps of one insertion.
//!
//! Every key makes a step, and one more for each format it is typed in. What
//! was typed without a connection then takes everybody as many steps to go
//! through: its author for each batch of the others, the server, and all of
//! them again once it is there. So steps that wait are joined where nothing
//! tells them apart any more: the text follows on, looks the same, and no undo
//! takes back a part of it. The result is what one insertion of all of the text
//! would have made, so whoever gets it need not know.
//!
//! Joining gives the steps behind other numbers, both their own
//! (`CollabClient::next_step`) and that of a `Replace` among the others
//! (`CollabClient::next_replace_serial`). [`Joined`] has those for whoever
//! holds the old ones.

use crate::change::{push_span, ChangeSet, Section};
use crate::names::{By, Names, Stood};
use crate::step::Step;
use crate::text::{SENTINEL_CLOSE, SENTINEL_OPEN};

/// Units one step gets at most. A step has to fit in one message to the
/// server.
const LONGEST: usize = 1 << 16;

/// Steps `from..to` of a list became the `len` steps from `at` on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Run {
    pub from: u64,
    pub to: u64,
    pub at: u64,
    pub len: u64,
}

/// The new numbers of steps some of which were joined.
#[derive(Clone, Debug, Default)]
pub(crate) struct Joined {
    /// The number of the first step that may have another one, and what each
    /// has from there on, up to that of the next step to be made.
    pub first_step: u64,
    pub steps: Vec<u64>,
    /// The same of the serials of `Replace` steps.
    pub first_serial: u64,
    pub serials: Vec<u64>,
    /// In turn.
    pub runs: Vec<Run>,
}

impl Joined {
    pub fn step(&self, n: u64) -> u64 {
        renumbered(self.first_step, &self.steps, n)
    }

    pub fn serial(&self, n: u64) -> u64 {
        renumbered(self.first_serial, &self.serials, n)
    }

    pub fn by(&self, by: By) -> By {
        match by {
            By::Own(serial) => By::Own(self.serial(serial)),
            By::Sent(_) | By::Nobody | By::Along(_) => by,
        }
    }

    pub fn names(&self, names: &mut Names) {
        let Names { back, gone, also, stood, .. } = names;
        let named = back.iter_mut().chain(gone).chain(also).map(|n| &mut n.by);
        named.chain(stood.iter_mut().map(|s| &mut s.by)).for_each(|by| *by = self.by(*by));
    }

    /// The run that the step with the old number `n` went into.
    pub fn run_of(&self, n: u64) -> Option<&Run> {
        let at = self.runs.partition_point(|r| r.to <= n);
        self.runs.get(at).filter(|r| r.from <= n)
    }
}

fn renumbered(first: u64, new: &[u64], n: u64) -> u64 {
    let at = n.checked_sub(first).and_then(|i| usize::try_from(i).ok());
    at.and_then(|i| new.get(i)).copied().unwrap_or(n)
}

/// What one key made: a `Replace` that only inserts, and steps that each give
/// all of its text one format.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Key {
    /// How many steps.
    pub steps: usize,
    at: usize,
    len: usize,
}

/// The key that the first of `steps` belongs to, if they start with one.
pub(crate) fn key(steps: &[Step]) -> Option<Key> {
    let Some(Step::Replace(cs)) = steps.first() else { return None };
    let (at, len) = typed(cs)?;
    let formats = steps[1..].iter().take_while(|s| formats(s, at, at + len));
    Some(Key { steps: 1 + formats.count(), at, len })
}

/// Where `cs` puts in text and how much, if that is all it does and it is text
/// that was never there before.
fn typed(cs: &ChangeSet) -> Option<(usize, usize)> {
    let Names { back, gone, also, mute, act, .. } = &cs.names;
    if !back.is_empty() || !gone.is_empty() || !also.is_empty() || *mute || act.is_some() {
        return None;
    }
    let (at, change) = match cs.sections.as_slice() {
        [Section::Retain(at), change, Section::Retain(_)] => (*at, change),
        _ => return None,
    };
    match change {
        Section::Replace { insert, ins_len_u16, del_len_u16: 0, .. }
            if *ins_len_u16 > 0 && !insert.contains([SENTINEL_OPEN, SENTINEL_CLOSE]) =>
        {
            Some((at, *ins_len_u16))
        }
        _ => None,
    }
}

fn formats(step: &Step, start: usize, end: usize) -> bool {
    match step {
        Step::Mark { from, to, prev, .. } => (*from, *to) == (start, end) && prev.len() == 1,
        Step::MarkAttr { from, to, prev, .. } => (*from, *to) == (start, end) && prev.len() == 1,
        _ => false,
    }
}

/// Make `next`, the steps of the key `b`, a part of `last`, those of the key
/// `a` right before them, if one key could have made both. Whether it did.
pub(crate) fn join(last: &mut [Step], a: &mut Key, next: &[Step], b: Key) -> bool {
    let follows = a.at + a.len == b.at && a.steps == b.steps && a.len + b.len <= LONGEST;
    if !follows || !last[1..].iter().zip(&next[1..]).all(|(a, b)| same_format(a, b)) {
        return false;
    }
    let (Step::Replace(cs), Step::Replace(more)) = (&mut last[0], &next[0]) else { return false };
    if more.names.stood != [Stood::behind_own(0, b.len)] || !join_text(cs, more, a.len, b.len) {
        return false;
    }
    a.len += b.len;
    for step in &mut last[1..] {
        match step {
            Step::Mark { to, prev, .. } => (*to, prev[0].0) = (a.at + a.len, a.len),
            Step::MarkAttr { to, prev, .. } => (*to, prev[0].0) = (a.at + a.len, a.len),
            _ => {}
        }
    }
    true
}

fn same_format(a: &Step, b: &Step) -> bool {
    match (a, b) {
        (Step::Mark { mark, on, prev, .. }, Step::Mark { mark: m, on: o, prev: p, .. }) => {
            (mark, on, prev[0].1) == (m, o, p[0].1)
        }
        (Step::MarkAttr { key, value, prev, .. }, Step::MarkAttr { key: k, value: v, prev: p, .. }) => {
            (key, value, &prev[0].1) == (k, v, &p[0].1)
        }
        _ => false,
    }
}

/// Put the `more_len` units that `more` inserts behind the `len` that `cs` does.
fn join_text(cs: &mut ChangeSet, more: &ChangeSet, len: usize, more_len: usize) -> bool {
    let stood = match cs.names.stood.as_mut_slice() {
        [] => None,
        [one] if (one.at, one.len) == (0, len) => Some(one),
        _ => return false,
    };
    let (
        Some(Section::Replace { insert, ins_len_u16, insert_spans, .. }),
        Some(Section::Replace { insert: more, insert_spans: more_spans, .. }),
    ) = (cs.sections.get_mut(1), more.sections.get(1))
    else {
        return false;
    };
    match (insert_spans, more_spans) {
        (None, None) => {}
        (Some(spans), Some(more)) => more.iter().for_each(|&(len, author)| push_span(spans, len, author)),
        _ => return false,
    }
    insert.push_str(more);
    *ins_len_u16 += more_len;
    if let Some(stood) = stood {
        stood.len += more_len;
    }
    true
}
