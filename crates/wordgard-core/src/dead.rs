//! Where in the document each deleted text was, in relation to the others.
//!
//! Deletes that touch leave their texts at one position, and when one comes
//! back there and then another, nothing in the two steps says which goes
//! first. This list does: it has the names of what was deleted (see
//! [`crate::names`]) in the order of the text.

use crate::block::CELL;
use crate::block_tree::BlockMeta;
use crate::change::{depth_step, AuthorId, ChangeSet, Section};
use crate::names::{self, By, Named, Rename, Stood};
use crate::text::{SENTINEL_CLOSE, SENTINEL_OPEN};
use crate::typed::Joined;

/// Runs kept. Text of which nothing is known goes behind the other as any two
/// inserts would, so of two deletes that touched, both undone, the letters would
/// be mixed up. See [`Dead::forget`].
const KEPT: usize = 1024;
/// How many of them are for what is next to a text this client deleted.
const KEPT_BY_OURS: usize = KEPT / 4 * 3;

#[derive(Clone, Debug)]
struct Run {
    /// Its `at` is where the text was, or is again.
    name: Named,
    born: u64,
    /// Whether it is in the document again.
    back: bool,
    /// Whether this client deleted it.
    ours: bool,
    /// Who wrote the first of it.
    author: AuthorId,
    tokens: Vec<Token>,
}

/// A block token of a deleted text.
#[derive(Clone, Debug)]
struct Token {
    /// How far into the run it is.
    off: usize,
    /// Of an open, the block it had.
    open: Option<BlockMeta>,
    author: AuthorId,
}

impl Run {
    /// Units `from..to` of it.
    fn part(&self, from: usize, to: usize) -> Run {
        let tokens = self.tokens.iter().filter(|t| (from..to).contains(&t.off));
        Run {
            name: Named {
                unit: self.name.unit + from,
                len: to - from,
                ..self.name
            },
            tokens: tokens.map(|t| Token { off: t.off - from, ..t.clone() }).collect(),
            ..*self
        }
    }
}

/// The deleted texts, in the order of the text. One that came back keeps its
/// place, since an undo may be taken back or have to give way.
#[derive(Clone, Debug, Default)]
pub struct Dead {
    runs: Vec<Run>,
    born: u64,
}

/// A text a change inserts, by what is known of where it belongs.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Text<'a> {
    pub names: &'a [Named],
    pub stood: &'a [Stood],
}

/// Which of two texts at one place goes where.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Order {
    /// All of the other's goes before ours.
    TheirsFirst,
    /// This much of the other's text goes before ours.
    SplitTheirs(usize),
    /// The other's goes behind this much of ours.
    SplitOurs(usize),
}

impl Dead {
    pub fn clear(&mut self) {
        self.runs.clear();
    }

    /// Follow `cs`, whose names say what goes and what comes back. `blocks` are
    /// those of the open tokens it deletes, in turn.
    pub fn apply(&mut self, cs: &ChangeSet, blocks: Vec<BlockMeta>) {
        let mut blocks = blocks.into_iter();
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
                        let at = r.name.at - from + to;
                        self.put(r, at);
                    }
                    (from, to) = (from + n, to + n);
                }
                Section::Replace {
                    deleted,
                    deleted_spans,
                    del_len_u16,
                    ins_len_u16,
                    ..
                } => {
                    let first = self.runs.len();
                    let gone = names::slice(&cs.names.gone, del_at, del_at + del_len_u16);
                    let tokens = tokens(deleted, deleted_spans, &mut blocks);
                    let gone = gone.into_iter().rev().map(|name| Run {
                        name,
                        born: self.born,
                        back: false,
                        ours: matches!(name.by, By::Own(_)),
                        author: author_at(deleted_spans, name.at),
                        tokens: of_run(&tokens, name),
                    });
                    let mut gone: Vec<Run> = gone.collect();
                    let end = from + del_len_u16;
                    // What was deleted between two units of what goes now
                    // stays between them.
                    while let Some(r) = old.next_if(|r| r.name.at < end || r.name.at == from) {
                        self.bury(&mut gone, r.name.at - from, to);
                        self.put(r, to);
                    }
                    self.bury(&mut gone, *del_len_u16, to);
                    let back = names::slice(&cs.names.back, ins_at, ins_at + ins_len_u16);
                    if back.is_empty() {
                        let stood = names::slice_stood(&cs.names.stood, ins_at, ins_at + ins_len_u16);
                        self.part(first, &stood, to);
                    } else {
                        self.raise(first, &back, to, *ins_len_u16);
                    }
                    (from, to) = (end, to + ins_len_u16);
                    (del_at, ins_at) = (del_at + del_len_u16, ins_at + ins_len_u16);
                }
            }
        }
        let back = &cs.names.back;
        for r in old {
            let at = (r.name.at + to).saturating_sub(from);
            self.put(r, at);
        }
        self.came_back(back);
        self.go_along(cs);
        if self.runs.len() > KEPT + KEPT / 4 {
            self.forget();
        }
    }

    /// Forget what went longest ago. It is this client that has to know where its
    /// own text goes when it undoes a delete, or when a peer does whose text was
    /// next to that. So the runs next to one of its own are the last to go: other
    /// people's deletes elsewhere may be many.
    fn forget(&mut self) {
        let mut by_ours = vec![false; self.runs.len()];
        let (mut from, mut end) = (0usize, 0usize);
        for i in 0..=self.runs.len() {
            let next = self.runs.get(i);
            if next.map_or(true, |r| r.name.at > end) {
                let ours = self.runs[from..i].iter().any(|r| r.ours);
                by_ours[from..i].fill(ours);
                from = i;
            }
            if let Some(r) = next {
                end = end.max(r.name.at + if r.back { r.name.len } else { 0 });
            }
        }
        let mut order: Vec<usize> = (0..self.runs.len()).collect();
        order.sort_unstable_by_key(|&i| std::cmp::Reverse(self.runs[i].born));
        let (near, far): (Vec<usize>, Vec<usize>) = order.into_iter().partition(|&i| by_ours[i]);
        let near = &near[..near.len().min(KEPT_BY_OURS.max(KEPT.saturating_sub(far.len())))];
        let mut kept = vec![false; self.runs.len()];
        near.iter().chain(far.iter().take(KEPT - near.len())).for_each(|&i| kept[i] = true);
        let mut kept = kept.into_iter();
        self.runs.retain(|_| kept.next().unwrap_or_default());
    }

    /// The text `back` names was put in at `at`, by a step that has no names.
    pub fn went_to(&mut self, back: &[Named], at: usize) {
        self.came_back(back);
        back.iter().for_each(|n| self.move_along(n, at + n.at, None));
    }

    /// The text `back` names is in the document, here or somewhere else.
    fn came_back(&mut self, back: &[Named]) {
        let gone = |r: &Run| !r.back && !names::common(&[r.name], back).is_empty();
        if back.is_empty() || !self.runs.iter().any(gone) {
            return;
        }
        for r in std::mem::take(&mut self.runs) {
            if !gone(&r) {
                self.runs.push(r);
                continue;
            }
            let mut at = 0usize;
            for (from, _, len) in names::common(&[Named { at: 0, ..r.name }], back) {
                if at < from {
                    self.runs.push(r.part(at, from));
                }
                if at < from + len {
                    self.runs.push(Run { back: true, ..r.part(from.max(at), from + len) });
                    at = from + len;
                }
            }
            if at < r.name.len {
                self.runs.push(r.part(at, r.name.len));
            }
        }
    }

    /// What `cs` puts in may have gone from another place, as when a merge moves
    /// it. Text that was deleted between two units of it is between them there.
    fn go_along(&mut self, cs: &ChangeSet) {
        let (mut at, mut ins_at) = (0usize, 0usize);
        let mut before = None;
        for s in &cs.sections {
            let len = match s {
                Section::Retain(n) => {
                    at += n;
                    continue;
                }
                Section::Replace { ins_len_u16, .. } => *ins_len_u16,
            };
            for n in names::slice(&cs.names.back, ins_at, ins_at + len) {
                let place = at + n.at;
                self.move_along(&n, place, before.filter(|b: &(By, usize)| b.0 == n.by).map(|b| b.1));
                before = Some((n.by, place + n.len));
            }
            (at, ins_at) = (at + len, ins_at + len);
        }
    }

    /// The text that `n` names is at `place` now, with what was deleted between
    /// its units. A text that moved more than once has older runs, which stay.
    ///
    /// `around` is the end of the units before it, which the same change put in.
    /// If it was there as well, it comes back around text that stayed, as the
    /// tokens of a cell do, and what was behind it is behind that text too.
    fn move_along(&mut self, n: &Named, place: usize, around: Option<usize>) {
        let units = n.unit..=n.unit + n.len;
        let names = |r: &Run| {
            let ends = [r.name.unit, r.name.unit + r.name.len];
            r.name.by == n.by && ends.iter().all(|unit| units.contains(unit))
        };
        let Some(born) = self.runs.iter().filter(|r| names(r)).map(|r| r.born).max() else {
            return;
        };
        let is = |r: &Run| r.born == born && names(r);
        let (Some(first), Some(last)) = (self.runs.iter().position(is), self.runs.iter().rposition(is)) else {
            return;
        };
        let from = self.runs[first].name.at;
        let along = |(i, r): (usize, &Run)| {
            (first..=last).contains(&i) || around == Some(from) && i > last && r.name.at == from && !r.back
        };
        let mut next = place;
        let mut moved = Vec::new();
        let mut others = Vec::with_capacity(self.runs.len());
        for (i, r) in self.runs.iter().enumerate() {
            if !along((i, r)) {
                others.push(i);
                continue;
            }
            let (at, len) = if is(r) { (place + r.name.unit - n.unit, r.name.len) } else { (next, 0) };
            next = at + len;
            moved.push(Run { name: Named { at, ..r.name }, ..r.clone() });
        }
        let at = |i: &usize| self.runs[*i].name.at;
        let here = others.partition_point(|i| at(i) <= place);
        let in_order = moved.windows(2).all(|w| w[0].name.at <= w[1].name.at);
        if in_order && others.get(here).map_or(true, |i| at(i) >= next) {
            let mut i = 0..;
            self.runs.retain(|r| !along((i.next().unwrap_or_default(), r)));
            self.runs.splice(here..here, moved);
        }
    }

    fn put(&mut self, r: Run, at: usize) {
        self.runs.push(Run {
            name: Named { at, ..r.name },
            ..r
        });
    }

    /// Add the runs in `gone` (last first), as far as they are before `end` in
    /// the text that is deleted at `at`.
    fn bury(&mut self, gone: &mut Vec<Run>, end: usize, at: usize) {
        while let Some(r) = gone.pop() {
            let (from, len) = (r.name.at, r.name.len);
            if from >= end {
                gone.push(r);
                break;
            }
            let here = len.min(end - from);
            if here < len {
                let mut rest = r.part(here, len);
                rest.name.at = from + here;
                gone.push(rest);
            }
            self.put(r.part(0, here), at);
        }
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
            let part = |from: usize, to: usize| r.part(from - r.name.at, to - r.name.at);
            let mut from = r.name.at;
            for (here, there, len) in parts {
                if from < here {
                    placed.push((part(from, here), None));
                }
                if from <= here {
                    placed.push((Run { back: true, ..part(here, here + len) }, Some(there)));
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
            if place.is_some() {
                // Runs that came back in another order than theirs still have
                // to be in the order of their places.
                off = (here + r.name.len).min(len);
            }
            self.put(r, at + here);
        }
    }

    /// Text that `stood` among the runs from `first` on came in at `at`: what
    /// was behind it is behind it again.
    fn part(&mut self, first: usize, stood: &[Stood], at: usize) {
        for s in stood {
            let of = |r: &Run| {
                let units = r.name.unit..r.name.unit + r.name.len;
                r.name.by == s.by && units.contains(&s.unit)
            };
            let Some(i) = self.runs[first..].iter().position(of).map(|i| first + i) else {
                continue;
            };
            let run = &self.runs[i];
            let (before, len) = (s.unit + 1 - run.name.unit, run.name.len);
            if before < len {
                let (front, rest) = (run.part(0, before), run.part(before, len));
                self.runs.splice(i..=i, [front, rest]);
            }
            for r in &mut self.runs[i + 1..] {
                r.name.at = at + s.at + s.len;
            }
        }
    }

    /// The `len` units that came in at `at` go on what `author` wrote there, so
    /// what others wrote behind that, and has gone since, is behind them too.
    pub fn goes_on(&mut self, at: usize, len: usize, author: AuthorId) {
        let here = self.runs.iter_mut().filter(|r| r.name.at == at);
        here.skip_while(|r| r.author == author).for_each(|r| r.name.at += len);
    }

    /// Have what `cs`, a peer's step that was just followed, put in right
    /// ahead of text of ours be ahead of it here too. The peer had not heard
    /// that we deleted or brought back that text, so unless their own says
    /// that it stood behind some of it, it was in front. And where it stood
    /// behind a unit that only we have deleted, what others had deleted there
    /// was gone when the peer put the text in, which then went behind it.
    pub fn came_ahead(&mut self, cs: &ChangeSet) {
        let ours = |r: &Run| r.back || matches!(r.name.by, By::Own(_));
        let (mut at, mut ins_at) = (0usize, 0usize);
        for s in &cs.sections {
            let len = match s {
                Section::Retain(n) => {
                    at += n;
                    continue;
                }
                Section::Replace { ins_len_u16, .. } => *ins_len_u16,
            };
            let end = ins_at + len;
            let known = |n: &Stood| n.at < end && ins_at < n.at + n.len;
            let names = &cs.names;
            if names::slice(&names.back, ins_at, end).is_empty() {
                if !names.stood.iter().any(known) {
                    let here = self.runs.iter_mut().filter(|r| r.name.at == at);
                    here.skip_while(|r| !ours(r)).for_each(|r| r.name.at += len);
                }
                for s in names::slice_stood(&names.stood, ins_at, end) {
                    let (from, to) = (at + s.at, at + s.at + s.len);
                    let of = |r: &Run| r.name.by == s.by && r.name.unit + r.name.len == s.unit + 1;
                    let Some(i) = self.runs.iter().position(of).filter(|_| matches!(s.by, By::Own(_))) else {
                        continue;
                    };
                    // A unit that a merge took elsewhere has the text not
                    // behind it here, and the runs stay in order.
                    if self.runs[i].name.at > from {
                        continue;
                    }
                    let next = self.runs[i + 1..].iter_mut();
                    next.take_while(|r| !ours(r) && r.name.at == to).for_each(|r| r.name.at = from);
                }
            }
            (at, ins_at) = (at + len, end);
        }
    }

    /// The deleted unit of somebody else's right ahead of what `author` just
    /// put in at `at`. What they type over again of their own goes where that
    /// was.
    pub fn others_before(&self, at: usize, author: AuthorId) -> Option<(By, usize)> {
        let others = |r: &&Run| r.name.at == at && !r.back && r.author != author;
        let last = self.runs.iter().rfind(others)?;
        Some((last.name.by, last.name.unit + last.name.len - 1))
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
                    ..run.part(name.at, name.at + name.len)
                }));
            }
        }
    }

    /// This client's `Replace` steps have the serials `joined` says.
    pub(crate) fn renumber(&mut self, joined: &Joined) {
        self.runs.iter_mut().for_each(|r| r.name.by = joined.by(r.name.by));
    }

    /// Forget what this client's `Replace` steps from serial `next` on took:
    /// they are off the list, and the serials go to other steps.
    pub fn forget_from(&mut self, next: u64) {
        self.runs.retain(|r| !matches!(r.name.by, By::Own(serial) if serial >= next));
    }

    /// Whether the unit `n` names is still gone.
    pub(crate) fn has(&self, n: &Named) -> bool {
        self.runs.iter().any(|r| !r.back && !names::common(&[r.name], &[*n]).is_empty())
    }

    /// Whether a table cell opens in what `n` names.
    pub(crate) fn has_cell(&self, n: &Named) -> bool {
        let units = n.unit..n.unit + n.len;
        self.runs.iter().filter(|r| r.name.by == n.by).any(|r| {
            let cell = |t: &&Token| t.open.as_ref().is_some_and(|b| b.kind == CELL);
            r.tokens.iter().filter(cell).any(|t| units.contains(&(r.name.unit + t.off)))
        })
    }

    /// Say of the block tokens a repair puts in, by itself or for `author`,
    /// which of the deleted ones they are. Where two deletes took both ends of a
    /// block that is still there in part, it has one of them back: the one it
    /// would have with only one delete undone. The undo of either then puts the
    /// text on the right side of it, and does not put another token in. Returns
    /// where that opens blocks, and what those were.
    pub(crate) fn name_repair(&self, cs: &mut ChangeSet, author: AuthorId) -> Vec<(usize, BlockMeta)> {
        let (mut at, mut ins_at, mut after) = (0usize, 0usize, 0usize);
        let mut blocks = Vec::new();
        for s in &mut cs.sections {
            let (insert, len, spans) = match s {
                Section::Retain(n) => {
                    (at, after) = (at + *n, after + *n);
                    continue;
                }
                Section::Replace { insert, ins_len_u16, insert_spans, del_len_u16, .. } => {
                    let place = at..=at + *del_len_u16;
                    at += *del_len_u16;
                    if *ins_len_u16 == 0 {
                        continue;
                    }
                    let found = self.lost_ends(place, insert);
                    ((found, ins_at), *ins_len_u16, insert_spans)
                }
            };
            let (found, from) = insert;
            let start = after;
            (ins_at, after) = (ins_at + len, after + len);
            if found.iter().all(Option::is_none) {
                continue;
            }
            let authors = found.iter().map(|f| f.as_ref().map_or(author, |f| f.1.author));
            *spans = Some(authors.map(|a| (1, a)).collect());
            for (i, (name, token)) in found.into_iter().enumerate().filter_map(|(i, f)| Some((i, f?))) {
                cs.names.back.push(Named { at: from + i, ..name });
                blocks.extend(token.open.map(|b| (start + i, b)));
            }
        }
        blocks
    }

    /// For each of the block tokens `wanted`, a deleted one that belongs at
    /// `place` and has its partner elsewhere.
    fn lost_ends(
        &self,
        place: std::ops::RangeInclusive<usize>,
        wanted: &str,
    ) -> Vec<Option<(Named, Token)>> {
        let mut out = vec![None; wanted.chars().count()];
        let closes = wanted.chars().take_while(|&c| c == SENTINEL_CLOSE).count();
        if wanted.chars().skip(closes).any(|c| c != SENTINEL_OPEN) {
            return out;
        }
        // Closes without an open before them, then opens without a close.
        let mut odd: Vec<(Named, &Token)> = Vec::new();
        for r in self.runs.iter().filter(|r| !r.back && place.contains(&r.name.at)) {
            for t in &r.tokens {
                if t.open.is_none() && odd.last().is_some_and(|last| last.1.open.is_some()) {
                    odd.pop();
                } else {
                    let name = Named { unit: r.name.unit + t.off, len: 1, ..r.name };
                    odd.push((name, t));
                }
            }
        }
        let own = |o: &(Named, &Token)| Some((o.0, o.1.clone()));
        let split = odd.iter().position(|o| o.1.open.is_some()).unwrap_or(odd.len());
        let (ends, starts) = odd.split_at(split);
        for (slot, o) in out[..closes].iter_mut().zip(ends) {
            *slot = own(o);
        }
        for (slot, o) in out[closes..].iter_mut().rev().zip(starts.iter().rev()) {
            *slot = own(o);
        }
        out
    }

    /// The parts of `of` the list knows a place for, each as where that is
    /// (the run, how far into it, and whether it is text of the run or only
    /// stood there) and from where to where it is in the text.
    ///
    /// The list has deleted text ahead of what a peer put in at its place
    /// later. The text's own change may know that it goes behind that, so of
    /// two places the later one is right.
    fn places(&self, of: Text) -> Vec<(Place, usize, usize)> {
        let mut named = Vec::new();
        let mut stood = Vec::new();
        for (i, r) in self.runs.iter().enumerate() {
            for (here, there, len) in names::common(of.names, &[r.name]) {
                named.push(((i, there - r.name.at, true), here, here + len));
            }
            for s in of.stood.iter().filter(|s| s.by == r.name.by) {
                if (r.name.unit..r.name.unit + r.name.len).contains(&s.unit) {
                    let place = (i, s.unit + 1 - r.name.unit, false);
                    stood.push((place, s.at, s.at + s.len));
                }
            }
        }
        for (place, from, to) in &mut named {
            let behind = stood.iter().filter(|s| s.1 < *to && *from < s.2).map(|s| s.0);
            *place = behind.fold(*place, Place::max);
        }
        stood.retain(|s| !named.iter().any(|n| s.1 < n.2 && n.1 < s.2));
        named.extend(stood);
        named
    }

    /// Two changes put in text at one place, ours and the other's: how they
    /// go together, if that is known.
    pub(crate) fn order(&self, ours: Text, theirs: Text) -> Option<Order> {
        let (ours, theirs) = (self.places(ours), self.places(theirs));
        if ours.is_empty() || theirs.is_empty() {
            return None;
        }
        // In the order of the text. Where one text has a place inside a piece
        // of the other, that is two pieces.
        let mut pieces: Vec<(Place, bool, usize, usize)> = Vec::new();
        for (mine, own, other) in [(true, &ours, &theirs), (false, &theirs, &ours)] {
            for &((run, off, named), from, to) in own {
                let end = off + to - from;
                let mut cuts: Vec<usize> = other.iter().filter(|o| named && o.0 .0 == run).map(|o| o.0 .1).collect();
                cuts.retain(|&c| off < c && c < end);
                cuts.sort_unstable();
                cuts.dedup();
                let mut at = off;
                for cut in cuts.into_iter().chain([end]) {
                    pieces.push(((run, at, named), mine, from + at - off, from + cut - off));
                    at = cut;
                }
            }
        }
        pieces.sort_unstable();
        let first = pieces.iter().position(|p| p.1)?;
        let last = pieces.iter().rposition(|p| p.1)?;
        if let Some(behind) = pieces[last..].iter().find(|p| !p.1) {
            // Behind all of ours: from there on, whatever is before.
            return Some(Order::SplitTheirs(behind.2));
        }
        if pieces[first..last].iter().all(|p| p.1) {
            return Some(Order::TheirsFirst);
        }
        let before = pieces[first..last].iter().take_while(|p| p.1).map(|p| p.3).max()?;
        Some(Order::SplitOurs(before))
    }
}

/// The block tokens in a deleted text. `blocks` are those of its opens and of
/// the ones after it.
fn tokens(
    deleted: &str,
    spans: &[(usize, AuthorId)],
    blocks: &mut impl Iterator<Item = BlockMeta>,
) -> Vec<Token> {
    let mut out = Vec::new();
    let mut ends = spans.iter().scan(0usize, |end, &(len, author)| {
        *end += len;
        Some((*end, author))
    });
    let mut span = ends.next();
    let mut off = 0usize;
    for c in deleted.chars() {
        if depth_step(c) != 0 {
            while span.is_some_and(|s| s.0 <= off) {
                span = ends.next();
            }
            let author = span.map_or(0, |s| s.1);
            let open = (c == SENTINEL_OPEN).then(|| blocks.next().unwrap_or_default());
            out.push(Token { off, open, author });
        }
        off += c.len_utf16();
    }
    out
}

fn author_at(spans: &[(usize, AuthorId)], at: usize) -> AuthorId {
    let ends = spans.iter().scan(0usize, |end, &(len, author)| {
        *end += len;
        Some((*end, author))
    });
    ends.skip_while(|s| s.0 <= at).map(|s| s.1).next().unwrap_or(0)
}

/// Those of `tokens`, all of one text, in the run of it that is `name`.
fn of_run(tokens: &[Token], name: Named) -> Vec<Token> {
    let from = tokens.partition_point(|t| t.off < name.at);
    let own = tokens[from..].iter().take_while(|t| t.off < name.at + name.len);
    own.map(|t| Token { off: t.off - name.at, ..t.clone() }).collect()
}

/// See [`Dead::places`].
type Place = (usize, usize, bool);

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

    fn order(dead: &Dead, ours: &[Named], theirs: &[Named]) -> Option<Order> {
        let text = |names| Text { names, stood: &[] };
        dead.order(text(ours), text(theirs))
    }

    #[test]
    fn texts_that_went_in_any_order_are_in_the_order_they_had() {
        // "abcdef": "e", then "bc", then "d" and what is around it.
        let mut dead = Dead::default();
        dead.apply(&delete(6, 4, 5, 1), vec![]);
        dead.apply(&delete(5, 1, 3, 2), vec![]);
        dead.apply(&delete(3, 1, 2, 3), vec![]);
        let split = |a: &[Named], b: &[Named]| order(&dead, a, b);
        let first = Some(Order::TheirsFirst);
        assert_eq!(split(&name(1, 0, 1), &name(2, 0, 2)), first, "bc before e");
        assert_eq!(split(&name(2, 0, 2), &name(1, 0, 1)), Some(Order::SplitTheirs(0)));
        assert_eq!(split(&name(2, 0, 2), &name(3, 0, 1)), Some(Order::SplitTheirs(0)));
        assert_eq!(split(&name(1, 0, 1), &name(3, 0, 1)), first, "d before e");
    }

    #[test]
    fn text_that_went_from_inside_another_goes_back_inside() {
        let mut dead = Dead::default();
        dead.apply(&delete(6, 2, 3, 1), vec![]);
        dead.apply(&delete(5, 0, 4, 2), vec![]);
        assert_eq!(order(&dead, &name(2, 0, 4), &name(1, 0, 1)), Some(Order::SplitOurs(2)));
    }

    #[test]
    fn what_came_back_keeps_the_rest_on_its_sides() {
        let mut dead = Dead::default();
        dead.apply(&delete(6, 1, 5, 1), vec![]);
        let mut back = ChangeSet::replace(2, 1, 1, "cd");
        back.names.back = vec![Named::new(By::Sent(1), 1, 0, 2)];
        dead.apply(&back, vec![]);
        dead.apply(&delete(4, 1, 3, 2), vec![]);
        assert_eq!(order(&dead, &name(2, 0, 2), &name(1, 3, 1)), Some(Order::SplitTheirs(0)));
        let first = Some(Order::TheirsFirst);
        assert_eq!(order(&dead, &name(2, 0, 2), &name(1, 0, 1)), first, "b before cd");
    }
}
