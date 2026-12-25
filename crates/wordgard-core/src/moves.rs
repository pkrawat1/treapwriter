//! Text a batch moves, for what is carried over the batch.
//!
//! A merge or a split of cells deletes text and puts it in somewhere else, with
//! the names it was deleted under (see [`crate::names`]). To an undo entry those
//! are two changes, and what the entry is about would be gone with the first:
//! the letters somebody typed in a cell could not be undone any more once a peer
//! has merged that cell, and a letter they had deleted would come back in a cell
//! of its own. So the two are taken together here as one stretch of text that
//! goes elsewhere, and an entry goes along.
//!
//! What a batch comes to is the same either way.

use std::collections::HashMap;

use crate::change::{slice_spans, Assoc, AuthorId, ChangeSet, Section, Source, Swap};
use crate::names::{self, By, Named, Names};
use crate::past::is_token;
use crate::rebase::{inserted_places, insertion_point, text_change, without, Moved, Ranges};
use crate::step::Step;

/// How many times a step may be rewritten for the moves of one batch. One op
/// moves a few cells over a few steps. Thousands of deletes that were each undone
/// before anybody heard of them look like moves too, and would take time by the
/// square.
const MOST_WORK: usize = 1 << 15;

/// A stretch of text that a batch deletes in one step and puts in with a later
/// one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Run {
    /// Which step takes it out, and where it is in the document before that.
    pub taken: usize,
    pub from: usize,
    pub to: usize,
    /// Which step puts it in, and where in all the text that step inserts.
    put: usize,
    put_at: usize,
    /// What it is called in both.
    names: Vec<Named>,
}

impl Run {
    /// Whether the unit at `at`, a place in the document before `steps` take the
    /// stretch out, is no block token.
    fn is_letter(&self, steps: &[Step], at: usize) -> bool {
        let mut pos = 0usize;
        for s in text_change(&steps[self.taken]).map_or(&[][..], |cs| &cs.sections) {
            let len = match s {
                Section::Retain(n) => *n,
                Section::Replace { deleted, del_len_u16, .. } => {
                    if (pos..pos + del_len_u16).contains(&at) {
                        let unit = deleted.encode_utf16().nth(at - pos);
                        return !unit.and_then(|u| char::from_u32(u.into())).is_some_and(is_token);
                    }
                    *del_len_u16
                }
            };
            pos += len;
        }
        false
    }
}

/// One of the parts a batch is carried over in.
#[derive(Clone, Debug)]
pub(crate) enum Part {
    Step(Step),
    Move(Move),
}

/// A stretch of text that changes places with what is between it and where it
/// goes.
#[derive(Clone, Debug)]
pub(crate) struct Move {
    swap: Swap,
    /// Whether the stretch is the first of the two.
    first: bool,
    /// Whether what is put in right before it, or right behind it, goes along:
    /// the batch deletes the text on that side, as the tokens of the cell whose
    /// text it moves.
    grips: (bool, bool),
    /// Takes the stretch out of the document before the move.
    take: ChangeSet,
}

/// The text that `steps`, one after the other, move.
pub(crate) fn runs(steps: &[Step]) -> Vec<Run> {
    let mut taken: HashMap<By, usize> = HashMap::new();
    let mut out: Vec<Run> = Vec::new();
    for (put, cs) in steps.iter().enumerate().filter_map(|(i, s)| Some((i, text_change(s)?))) {
        for back in &cs.names.back {
            let Some((i, from)) = taken.get(&back.by).and_then(|&i| Some((i, text_change(&steps[i])?))) else {
                continue;
            };
            let names: Vec<Named> = from.names.gone.iter().filter(|n| n.by == back.by).copied().collect();
            for (off, at, len) in names::common(&names, &[*back]) {
                let unit = back.unit + at - back.at;
                for (s, e, off) in pieces(from, cs, off, at, len) {
                    let name = |at: usize| Named::new(back.by, unit + off, at, e - s);
                    let joins = |r: &Run| {
                        let next = (r.taken, r.put, r.to, r.put_at + r.to - r.from) == (i, put, s, at + off);
                        next && inserted_places(cs, r.put_at, at + off + e - s).len() == 1
                    };
                    match out.last_mut() {
                        Some(last) if joins(last) => {
                            last.names.push(name(s - last.from));
                            last.to = e;
                        }
                        _ => out.push(Run {
                            taken: i,
                            from: s,
                            to: e,
                            put,
                            put_at: at + off,
                            names: vec![name(0)],
                        }),
                    }
                }
            }
        }
        taken.extend(cs.names.gone.iter().map(|n| (n.by, put)));
    }
    out
}

/// Units `off..off + len` of what `taken` deletes, which are units
/// `at..at + len` of what `put` inserts, in stretches that both have in one
/// piece: where each is before `taken`, and how far on in the units it starts.
fn pieces(taken: &ChangeSet, put: &ChangeSet, off: usize, at: usize, len: usize) -> Vec<(usize, usize, usize)> {
    let mut out = Vec::new();
    let mut done = 0usize;
    for (from, to) in inserted_places(put, at, at + len) {
        let (a, b) = (off + done, off + done + to - from);
        let (mut pos, mut seen, mut on) = (0usize, 0usize, done);
        for s in &taken.sections {
            match s {
                Section::Retain(n) => pos += n,
                Section::Replace { del_len_u16, .. } => {
                    let (s, e) = (a.max(seen), b.min(seen + del_len_u16));
                    if s < e {
                        out.push((pos + s - seen, pos + e - seen, on));
                        on += e - s;
                    }
                    pos += del_len_u16;
                    seen += del_len_u16;
                }
            }
        }
        done += to - from;
    }
    out
}

/// `steps`, which have the moves `runs`, for carrying entries over them.
///
/// The moved text is new where it was put in, and the batch gives it back what
/// it looked like. An entry would take that for something the peer did to it.
/// `had` says of a run, by its place in `runs`, on which of the units
/// `[from, to)` a style sets what they had before.
pub(crate) fn without_looks(
    steps: Vec<Step>,
    runs: &[Run],
    had: &dyn Fn(usize, &Step, usize, usize) -> Ranges,
) -> Vec<Step> {
    let mut cuts: Vec<Ranges> = vec![Ranges::new(); steps.len()];
    for (nth, run) in runs.iter().enumerate() {
        let Some(put) = text_change(&steps[run.put]) else { continue };
        let len = run.to - run.from;
        let places = inserted_places(put, run.put_at, run.put_at + len);
        let mut there: Vec<(usize, usize, usize)> = places.iter().map(|p| (0, p.0, p.1 - p.0)).collect();
        for (step, cuts) in steps.iter().zip(&mut cuts).skip(run.put + 1) {
            if let Step::Replace(cs) = step {
                there = kept(&there, cs);
                continue;
            }
            for &(unit, at, len) in &there {
                let back = |r: (usize, usize)| (at + r.0 - unit, at + r.1 - unit);
                cuts.extend(had(nth, step, unit, unit + len).into_iter().map(back));
            }
        }
    }
    let steps = steps.into_iter().zip(cuts);
    steps.flat_map(|(step, cuts)| if cuts.is_empty() { vec![step] } else { outside(&step, &cuts) }).collect()
}

/// `steps` in parts, with the moves `runs` in one part each.
pub(crate) fn parts(steps: Vec<Step>, runs: &[Run]) -> Vec<Part> {
    if runs.is_empty() || !few(runs) {
        return steps.into_iter().map(Part::Step).collect();
    }
    let mut parts: Parts = steps.into_iter().map(Part::Step).enumerate().collect();
    for run in runs {
        if let Some((from, to, moved)) = as_move(&parts, run, true) {
            parts.splice(from..to, moved);
        }
    }
    let empty = |p: &Part| matches!(p, Part::Step(Step::Replace(cs)) if cs.is_empty());
    parts.into_iter().map(|p| p.1).filter(|p| !empty(p)).collect()
}

/// `steps`, which have the moves `runs`, with the text moved and each part with
/// the place among the steps of the one it comes from. A move has that of the
/// step that took the text out. And the runs that did move.
pub(crate) fn whole(steps: Vec<Step>, runs: Vec<Run>) -> (Vec<(usize, Part)>, Vec<Run>) {
    let mut parts: Parts = steps.into_iter().map(Part::Step).enumerate().collect();
    let went = |run: &Run| {
        let Some((from, to, moved)) = as_move(&parts, run, false) else { return false };
        parts.splice(from..to, moved);
        true
    };
    let runs = runs.into_iter().filter(went).collect();
    (parts, runs)
}

/// Whether `ours`, steps nobody has heard of, put in text or set a style in what
/// `theirs`, a batch over the same document, moves as `runs`: that would stay
/// behind, or go with the text it was set on. Blocks that go in right behind it
/// are not in it: a merge puts them in the cell that it was in, and an undo of
/// `theirs` brings that cell back with them. `moved` has the halves of the moves
/// each `Replace` of ours makes. Of two moves of one text the later one stands,
/// which takes the two halves apart, so then the answer is no.
pub(crate) fn concern(ours: &[Step], moved: &[Vec<Moved>], theirs: &[Step], runs: &[Run]) -> bool {
    let mut there = at_first(theirs, runs.iter());
    let mut ends = at_first(theirs, runs.iter().filter(|r| r.is_letter(theirs, r.to - 1)));
    let mut moved = moved.iter();
    let mut any = false;
    for step in ours {
        let (from, to) = match step {
            Step::Replace(cs) => {
                let mut at = 0usize;
                for s in &cs.sections {
                    let (len, put) = match s {
                        Section::Retain(n) => (*n, ""),
                        Section::Replace { insert, del_len_u16, .. } => (*del_len_u16, insert.as_str()),
                    };
                    let behind = there.partition_point(|t| t.1 + t.2 <= at);
                    let within = there.get(behind).is_some_and(|t| t.1 < at);
                    let beside = !put.chars().any(is_token) && ends.iter().any(|t| t.1 + t.2 == at);
                    any |= !put.is_empty() && (within || beside);
                    at += len;
                }
                let left = kept(&there, cs);
                let units = |of: &[(usize, usize, usize)]| of.iter().map(|t| t.2).sum::<usize>();
                if moved.next().is_some_and(|m| !m.is_empty()) && units(&left) < units(&there) {
                    return false;
                }
                (there, ends) = (left, kept(&ends, cs));
                continue;
            }
            Step::Mark { from, to, .. } | Step::MarkAttr { from, to, .. } => (*from, *to),
            Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => (*open_pos, open_pos + 1),
        };
        any |= there.iter().any(|t| t.1 < to && from < t.1 + t.2);
    }
    any
}

/// Whether `ours`, one after the other, change something in what `theirs`, a batch
/// over the same document, moves as `runs`. What goes in right beside a paragraph
/// is not in it, but letters beside others are.
pub(crate) fn reach<'a>(ours: impl Iterator<Item = &'a Step>, theirs: &[Step], runs: &[Run]) -> bool {
    let mut there = at_first(theirs, runs.iter());
    let mut starts = at_first(theirs, runs.iter().filter(|r| r.is_letter(theirs, r.from)));
    let mut ends = at_first(theirs, runs.iter().filter(|r| r.is_letter(theirs, r.to - 1)));
    for step in ours {
        let (from, to) = match step {
            Step::Replace(cs) => {
                let mut at = 0usize;
                for s in &cs.sections {
                    let (len, insert) = match s {
                        Section::Retain(n) => {
                            at += n;
                            continue;
                        }
                        Section::Replace { del_len_u16, insert, .. } => (*del_len_u16, insert),
                    };
                    let within = |t: &(usize, usize, usize)| {
                        at < t.1 + t.2 && if len > 0 { t.1 < at + len } else { t.1 < at }
                    };
                    let letters = !insert.is_empty() && !insert.chars().any(is_token);
                    let beside = starts.iter().any(|t| t.1 == at) || ends.iter().any(|t| t.1 + t.2 == at);
                    if there.iter().any(within) || letters && beside {
                        return true;
                    }
                    at += len;
                }
                [&mut there, &mut starts, &mut ends].into_iter().for_each(|t| *t = kept(t, cs));
                continue;
            }
            Step::Mark { from, to, .. } | Step::MarkAttr { from, to, .. } => (*from, *to),
            Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => (*open_pos, open_pos + 1),
        };
        if there.iter().any(|t| t.1 < to && from < t.1 + t.2) {
            return true;
        }
    }
    false
}

/// Where the text that `theirs` moves as `runs` is before the first of them.
fn at_first<'a>(theirs: &[Step], runs: impl Iterator<Item = &'a Run>) -> Vec<(usize, usize, usize)> {
    let mut taken: Vec<&Run> = runs.collect();
    taken.sort_unstable_by_key(|r| r.taken);
    // `(unit, position, length)`, ascending. Which text it is does not matter.
    let mut there: Vec<(usize, usize, usize)> = Vec::new();
    let last = taken.last().map_or(0, |r| r.taken + 1);
    for (i, step) in theirs[..last].iter().enumerate().rev() {
        if let Some(cs) = text_change(step).filter(|_| !there.is_empty()) {
            there = kept(&there, &cs.invert());
        }
        while taken.last().is_some_and(|r| r.taken == i) {
            there.extend(taken.pop().map(|r| (0, r.from, r.to - r.from)));
        }
    }
    there.sort_unstable_by_key(|t| t.1);
    there
}

/// Whether one of `positions` is in or right beside what `theirs` moves as `runs`.
pub(crate) fn touch(positions: &[usize], theirs: &[Step], runs: &[Run]) -> bool {
    let there = at_first(theirs, runs.iter());
    positions.iter().any(|&p| there.iter().any(|t| t.1 <= p && p <= t.1 + t.2))
}

/// Where the units `there`, `(unit, position, length)`, are after `cs`.
pub(crate) fn kept(there: &[(usize, usize, usize)], cs: &ChangeSet) -> Vec<(usize, usize, usize)> {
    let mut out = Vec::new();
    let (mut old, mut new) = (0usize, 0usize);
    for s in &cs.sections {
        match s {
            Section::Retain(n) => {
                for &(unit, at, len) in there {
                    let (from, to) = (at.max(old), (at + len).min(old + n));
                    if from < to {
                        out.push((unit + from - at, new + from - old, to - from));
                    }
                }
                (old, new) = (old + n, new + n);
            }
            Section::Replace { ins_len_u16, del_len_u16, .. } => {
                (old, new) = (old + del_len_u16, new + ins_len_u16);
            }
        }
    }
    out
}

/// What of a mark, kind or attribute step is not on `ranges` of the text.
pub(crate) fn outside(step: &Step, ranges: &[(usize, usize)]) -> Vec<Step> {
    let end = match step {
        Step::Mark { to, .. } | Step::MarkAttr { to, .. } => *to,
        Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => open_pos + 1,
        Step::Replace(_) => return vec![step.clone()],
    };
    let len = ranges.iter().map(|r| r.1).fold(end, usize::max);
    let mut steps = vec![step.clone()];
    for &(from, to) in ranges {
        let there = " ".repeat(to - from);
        let gone = Step::Replace(ChangeSet::replace(len, from, to, ""));
        let back = Step::Replace(ChangeSet::replace(len - (to - from), from, from, &there));
        let left = steps.iter().flat_map(|s| s.map(&gone, false));
        steps = left.flat_map(|s| s.map(&back, false)).collect();
    }
    steps
}

/// Whether there is time to have entries go along with `runs`.
pub(crate) fn few(runs: &[Run]) -> bool {
    runs.iter().map(|r| r.put - r.taken).sum::<usize>() <= MOST_WORK
}

/// With the place in the batch of the step each comes from.
type Parts = Vec<(usize, Part)>;

/// What to have in the place of `parts[from..to]`, `(from, to, instead)`, to
/// move the text of `run` right before the step that took it out. `None` if the
/// two do not have the same text.
///
/// Text that goes back to where it was stays there if `stay`. Otherwise it is new
/// text, as it is at the server, which moves nowhere. That is an op on a table,
/// where only the cells around the text change. Of a delete that was undone it is
/// `None`: others know that text as deleted.
fn as_move(parts: &Parts, run: &Run, stay: bool) -> Option<(usize, usize, Parts)> {
    let len = run.to - run.from;
    let find = |nth: usize| {
        parts.iter().enumerate().find_map(|(i, (of, part))| match part {
            Part::Step(Step::Replace(cs)) if *of == nth => Some((i, cs)),
            _ => None,
        })
    };
    let ((d, taken), (p, put)) = (find(run.taken)?, find(run.put)?);
    let whole = |names: &[Named]| {
        let there = names::common(names, &run.names);
        let first = there.first()?.0;
        let mut end = 0usize;
        for (at, off, n) in there {
            if (at, off) != (first + end, end) {
                return None;
            }
            end += n;
        }
        (end == len).then_some(first)
    };
    let (gone_at, back_at) = (whole(&taken.names.gone)?, whole(&put.names.back)?);
    let (from, before, behind) = place_of(taken, gone_at, len)?;

    // Have it put in earlier and earlier, until that is right behind the step
    // that takes it out, or behind text moved before that it cannot go ahead of.
    let (less, cut) = put.without(&[(back_at, back_at + len)], &[]);
    let mut ins = cut.invert();
    let less = (parts[p].0, Part::Step(Step::Replace(less)));
    let mut behind_it: Parts = Vec::with_capacity(p - d);
    let mut on = p + 1;
    for (nth, part) in std::iter::once(&less).chain(parts[d + 1..p].iter().rev()) {
        let Some((earlier, after)) = part.behind_insert(&ins) else { break };
        on -= 1;
        ins = earlier;
        behind_it.extend(after.into_iter().rev().map(|part| (*nth, part)));
    }
    behind_it.reverse();

    let (less, mut again) = taken.without(&[], &[(gone_at, gone_at + len)]);
    if again.inserted_text() != ins.inserted_text() {
        return None;
    }
    // Only the insert has to say who wrote the text, and only the delete what it
    // is called.
    let gone = names::slice(&taken.names.gone, gone_at, gone_at + len);
    let mute = taken.names.mute;
    let take_from = |at: usize, rest: usize| {
        let mut take = put_at(&ins, at, rest).invert();
        take.names = Names { gone: gone.clone(), mute, ..Names::default() };
        take
    };
    let to = insertion_point(&ins)?;
    let mut instead = Parts::new();
    if on > d + 1 {
        // Then the text stays for as long as that takes.
        instead.push((run.taken, Part::Step(Step::Replace(less))));
        for (nth, part) in &parts[d + 1..on] {
            let (later, kept) = part.over_insert(&again)?;
            instead.extend(kept.into_iter().map(|part| (*nth, part)));
            again = later;
        }
        // What is put inside the source of an image goes when a step deletes that.
        if again.inserted_text() != ins.inserted_text() {
            return None;
        }
        let at = insertion_point(&again)?;
        if to == at && !stay && !mute {
            return None;
        }
        if to != at || !stay {
            let take = take_from(at, again.len_before());
            let moved = Move { swap: swap_to(at, len, to), first: to > at, grips: (false, false), take };
            instead.push((run.taken, Part::Move(moved)));
        }
        instead.append(&mut behind_it);
        return Some((d, p + 1, instead));
    }
    // Then the two are one move, of what the rest of that step leaves. The rest
    // can as well come after it.
    let at = less.map_pos(from, Assoc::After);
    if to == at && !stay && !mute {
        return None;
    }
    if to == at && stay {
        instead.push((run.taken, Part::Step(Step::Replace(less))));
    } else {
        let goal = swap_to(at, len, to);
        let undo = less.invert();
        let mut found = [Assoc::After, Assoc::Before].into_iter().filter_map(|side| {
            let to = undo.map_pos(if to < at { to } else { to + len }, side);
            let to = if to <= from { to } else { to.checked_sub(len).filter(|to| *to > from)? };
            let moved = Move {
                swap: swap_to(from, len, to),
                first: to > from,
                grips: (before, behind),
                take: take_from(from, taken.len_before() - len),
            };
            let (over, after, _) = less.over_swap_joining(moved.swap, moved.joins((false, false)));
            (after == goal).then_some((moved, over))
        });
        match found.next() {
            Some((moved, over)) => {
                instead.push((run.taken, Part::Move(moved)));
                instead.push((run.taken, Part::Step(Step::Replace(over))));
            }
            // It goes into what that step puts in.
            None => {
                let (first, grips) = (to > at, (false, false));
                let take = take_from(at, less.len_after() - len);
                instead.push((run.taken, Part::Step(Step::Replace(less))));
                instead.push((run.taken, Part::Move(Move { swap: goal, first, grips, take })));
            }
        }
    }
    instead.append(&mut behind_it);
    Some((d, p + 1, instead))
}

/// The stretch of `len` units at `from` goes to `to`, a place in the document
/// without it.
fn swap_to(from: usize, len: usize, to: usize) -> Swap {
    if to <= from {
        Swap { from: to, mid: from, to: from + len }
    } else {
        Swap { from, mid: from + len, to: to + len }
    }
}

/// `cs` where the document before it has `len` units more, which are at `at` of
/// the one after it, and where they are before it. What `cs` puts in around them
/// goes in before them and behind them.
fn keeping(cs: &ChangeSet, at: usize, len: usize) -> (usize, ChangeSet) {
    let mut sections: Vec<Section> = Vec::with_capacity(cs.sections.len() + 2);
    let retain = |sections: &mut Vec<Section>, n: usize| match sections.last_mut() {
        Some(Section::Retain(last)) => *last += n,
        _ if n > 0 => sections.push(Section::Retain(n)),
        _ => {}
    };
    let (mut old, mut new, mut found) = (0usize, 0usize, None);
    for s in &cs.sections {
        match s {
            Section::Retain(n) => {
                let off = at.wrapping_sub(new);
                if found.is_none() && off <= *n {
                    found = Some(old + off);
                    retain(&mut sections, len);
                }
                retain(&mut sections, *n);
                (old, new) = (old + n, new + n);
            }
            Section::Replace { insert, ins_len_u16, deleted, del_len_u16, deleted_spans, insert_spans } => {
                let off = at.wrapping_sub(new);
                if found.is_none() && off < *ins_len_u16 {
                    found = Some(old);
                    let units: Vec<u16> = insert.encode_utf16().collect();
                    let part = |from: usize, to: usize| {
                        let spans = insert_spans.as_ref().map(|s| slice_spans(s, from, to));
                        (String::from_utf16_lossy(&units[from..to]), to - from, spans)
                    };
                    let ((before, n, spans), (behind, m, rest)) = (part(0, off), part(off, units.len()));
                    if off > 0 {
                        sections.push(Section::Replace {
                            insert: before,
                            ins_len_u16: n,
                            deleted: String::new(),
                            del_len_u16: 0,
                            deleted_spans: Vec::new(),
                            insert_spans: spans,
                        });
                    }
                    retain(&mut sections, len);
                    sections.push(Section::Replace {
                        insert: behind,
                        ins_len_u16: m,
                        deleted: deleted.clone(),
                        del_len_u16: *del_len_u16,
                        deleted_spans: deleted_spans.clone(),
                        insert_spans: rest,
                    });
                } else {
                    sections.push(s.clone());
                }
                (old, new) = (old + del_len_u16, new + ins_len_u16);
            }
        }
    }
    let at = found.unwrap_or_else(|| {
        retain(&mut sections, len);
        old
    });
    (at, ChangeSet { sections, names: cs.names.clone() })
}

/// `ins`, which only puts in text, at `at` of a document of `len` units.
pub(crate) fn put_at(ins: &ChangeSet, at: usize, len: usize) -> ChangeSet {
    let put = ins.sections.iter().filter(|s| matches!(s, Section::Replace { .. }));
    let sections = std::iter::once(Section::Retain(at)).chain(put.cloned()).chain([Section::Retain(len - at)]);
    let sections = sections.filter(|s| !matches!(s, Section::Retain(0))).collect();
    ChangeSet { sections, names: ins.names.clone() }
}

impl Part {
    /// `ins`, which puts in text after this part, as a change from before it, and
    /// this part after that.
    fn behind_insert(&self, ins: &ChangeSet) -> Option<(ChangeSet, Vec<Part>)> {
        match self {
            Part::Step(Step::Replace(cs)) => {
                let len = ins.len_after() - ins.len_before();
                let (at, after) = keeping(cs, insertion_point(ins)?, len);
                Some((put_at(ins, at, cs.len_before()), vec![Part::Step(Step::Replace(after))]))
            }
            Part::Step(style) => {
                let after = style.map(&Step::Replace(ins.clone()), false);
                Some((ins.clone(), after.into_iter().map(Part::Step).collect()))
            }
            Part::Move(moved) => {
                let Swap { from, mid, to } = moved.swap;
                let back = Swap { from, mid: from + to - mid, to };
                let (earlier, _, _) = ins.over_swap(back);
                let (later, _, after) = moved.past(&earlier);
                (later == *ins).then(|| (earlier, after.into_iter().map(Part::Move).collect()))
            }
        }
    }

    /// `ins`, which puts in text before this part, as a change from after it, and
    /// this part after `ins`.
    fn over_insert(&self, ins: &ChangeSet) -> Option<(ChangeSet, Vec<Part>)> {
        if let Part::Move(moved) = self {
            let (later, _, after) = moved.past(ins);
            return Some((later, after.into_iter().map(Part::Move).collect()));
        }
        let Part::Step(step) = self else { return None };
        let put = Step::Replace(ins.clone());
        let after = step.map(&put, false).into_iter().map(Part::Step).collect();
        let Step::Replace(_) = step else { return Some((ins.clone(), after)) };
        match put.map(step, true).pop()? {
            Step::Replace(later) => Some((later, after)),
            _ => None,
        }
    }
}

impl Move {
    /// With which of the parts of the document goes what is put in at each of the
    /// three places of the swap (see [`ChangeSet::over_swap_joining`]).
    fn joins(&self, grips: (bool, bool)) -> [usize; 3] {
        match (self.first, grips) {
            (true, (start, end)) => [start as usize, if end { 1 } else { 2 }, 3],
            (false, (start, end)) => [0, if start { 2 } else { 1 }, if end { 2 } else { 3 }],
        }
    }

    /// `cs`, a change to the document before the move, after it, whether its own
    /// text now runs in another order, and the move after `cs`, if that leaves
    /// anything to move.
    fn past(&self, cs: &ChangeSet) -> (ChangeSet, bool, Option<Move>) {
        let (over, swap, reordered) = cs.over_swap_joining(self.swap, self.joins(self.grips));
        let (from, to) = if self.first { (swap.from, swap.mid) } else { (swap.mid, swap.to) };
        if from == to {
            return (over, reordered, None);
        }
        // Into the document without the stretch, the two put in what it is now.
        let whole = self.take.invert().compose(cs);
        let after = match whole.source_of(from) {
            Source::Inserted(unit) => {
                let (_, take) = whole.without(&[(unit, unit + to - from)], &[]);
                Some(Move { swap, take, ..*self })
            }
            Source::Kept(_) => None,
        };
        (over, reordered, after)
    }

    /// A step to the document before the move, after it, and the move after the
    /// step.
    pub fn over(&self, step: &Step) -> (Vec<Step>, bool, Option<Move>) {
        match step {
            Step::Replace(cs) => {
                let (cs, reordered, after) = self.past(cs);
                (vec![Step::Replace(cs)], reordered, after)
            }
            _ => (step.over_swap(self.swap).0, false, Some(self.clone())),
        }
    }

    /// [`Move::over`] for a step of `author` nobody has heard of, which does not
    /// say yet who wrote what it puts in.
    pub fn over_own(&self, step: &Step, author: AuthorId) -> (Vec<Step>, Option<Move>) {
        let below = match step {
            Step::Replace(cs) => self.past(&cs.clone().with_insert_author(author)).2,
            _ => Some(self.clone()),
        };
        (self.over(step).0, below)
    }

    /// Have the text in the stretch that no delete took go by `Along(n)`.
    pub fn name_along(&mut self, n: u64) {
        let len = self.take.len_before() - self.take.len_after();
        let named: Ranges = self.take.names.gone.iter().map(|n| (n.at, n.at + n.len)).collect();
        for (from, to) in without(&[(0, len)], &named) {
            self.take.names.gone.push(Named::new(By::Along(n), from, from, to - from));
        }
        self.take.names.gone.sort_by_key(|n| n.at);
    }

    /// Whether `style`, a step to the document after the move, is about the
    /// stretch, if it is about nothing that is only partly in it.
    pub fn has(&self, style: &Step) -> bool {
        let Swap { from, mid, to } = self.swap;
        let (start, end) = if self.first { (from + to - mid, to) } else { (from, from + to - mid) };
        match style {
            Step::Mark { from, .. } | Step::MarkAttr { from, .. } => (start..end).contains(from),
            Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => (start..end).contains(open_pos),
            Step::Replace(_) => false,
        }
    }

    /// The move as the delete and the insert that it was.
    pub fn steps(&self) -> [Step; 2] {
        let len = self.take.len_after();
        let run = self.take.len_before() - len;
        let to = if self.first { self.swap.to - run } else { self.swap.from };
        let back = self.take.invert();
        let mut put = ChangeSet::replace(len, to, to, "");
        for s in &back.sections {
            if let Section::Replace { insert, insert_spans: spans, .. } = s {
                put = ChangeSet::replace(len, to, to, insert);
                for s in &mut put.sections {
                    if let Section::Replace { insert_spans, .. } = s {
                        *insert_spans = spans.clone();
                    }
                }
            }
        }
        put.names.back = back.names.back;
        [Step::Replace(self.take.clone()), Step::Replace(put)]
    }

    /// Where the place `p` of the document before the move is after it. One
    /// inside the stretch goes along.
    pub fn place(&self, p: usize) -> usize {
        let Swap { from, mid, to } = self.swap;
        let (start, end) = if self.first { (from, mid) } else { (mid, to) };
        let inside = (start < p || (start == p && self.grips.0)) && (p < end || (end == p && self.grips.1));
        let len = end - start;
        match (self.first, inside) {
            (true, true) => p + to - mid,
            (false, true) => p - (mid - from),
            (true, false) if p >= end && p < to => p - len,
            (false, false) if p > from && p <= start => p + len,
            _ => p,
        }
    }
}

/// Where units `at..at + len` of what `cs` deletes are before it, if in one
/// piece, and whether it deletes the unit before them and the one behind.
fn place_of(cs: &ChangeSet, at: usize, len: usize) -> Option<(usize, bool, bool)> {
    let (mut pos, mut off) = (0usize, 0usize);
    for s in &cs.sections {
        match s {
            Section::Retain(n) => pos += n,
            Section::Replace { del_len_u16: n, .. } => {
                if at < off + n {
                    let whole = at >= off && at + len <= off + n;
                    return whole.then_some((pos + at - off, at > off, at + len < off + n));
                }
                pos += n;
                off += n;
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::block::TABLE;
    use crate::collab::{Batch, CollabServer};
    use crate::Editor;
    use proptest::prelude::*;

    /// A table of nine cells with text, and what `acts` make of it as one batch.
    fn batch(acts: &[(u8, u8, u8)]) -> (Editor, Vec<Step>) {
        let mut e = Editor::new();
        e.load("bef\naft", 7);
        e.insert_table(5, 3, 3, 1, 1.0);
        let table = |e: &Editor| e.blocks(0, e.block_count()).iter().find(|b| b.kind == TABLE).map(|b| b.pos - 1);
        let cells = |e: &Editor| e.table_at(table(e)?).map(|g| (g.open, g.cells));
        let (_, all) = cells(&e).unwrap();
        for (i, cell) in all.iter().enumerate().rev() {
            let word = ["one", "two", "three"][i % 3];
            e.apply_edit(cell.open + 2, cell.open + 2, word, 1, 1.0, None);
        }
        let mut server = CollabServer::new();
        let send = |e: &mut Editor, server: &mut CollabServer| {
            let Some(out) = e.collab_sendable() else { return Vec::new() };
            server.try_receive(out.version, out.batch.clone()).unwrap();
            e.collab_receive(out.batch, true, &[]);
            server.changes_since(0).pop().unwrap().changes
        };
        send(&mut e, &mut server);
        let mut peer = Editor::new();
        peer.load("bef\naft", 7);
        for b in server.changes_since(0) {
            peer.try_collab_receive(b, false, &[]).unwrap();
        }
        for (i, &(act, x, y)) in acts.iter().enumerate() {
            let time = 1e5 * (i + 1) as f64;
            let Some((open, all)) = cells(&e) else { break };
            let cell = &all[x as usize % all.len()];
            match act {
                0 | 1 => {
                    let other = &all[y as usize % all.len()];
                    let (rows, cols) = ((cell.row, other.row), (cell.col, other.col));
                    let (top, left) = (rows.0.min(rows.1), cols.0.min(cols.1));
                    e.table_merge_cells(open, top, left, rows.0.max(rows.1), cols.0.max(cols.1), 1, time);
                }
                2 => {
                    e.table_split_cell(open, cell.row, cell.col, 1, time);
                }
                3 => {
                    e.apply_edit(cell.open + 2, cell.open + 2, "x", 1, time, None);
                }
                4 => {
                    let last = e.len() - 2;
                    let from = cell.open + 2 + usize::from(y % 4);
                    e.apply_edit(from.min(last), (from + usize::from(y)).min(last), "", 1, time, None);
                }
                5 => {
                    e.undo();
                }
                _ => {
                    e.redo();
                }
            }
        }
        (peer, send(&mut e, &mut server))
    }

    fn with(peer: &Editor, changes: Vec<Step>) -> Editor {
        let mut e = Editor::new();
        e.load_snapshot(&peer.snapshot().unwrap()).unwrap();
        e.try_collab_receive(Batch { author: 1, changes }, false, &[]).expect("sound");
        e
    }

    fn steps(parts: impl Iterator<Item = Part>) -> Vec<Step> {
        let steps = parts.flat_map(|part| match part {
            Part::Step(step) => vec![step],
            Part::Move(moved) => moved.steps().to_vec(),
        });
        steps.collect()
    }

    proptest! {
        #[test]
        fn a_batch_taken_apart_comes_to_the_same(
            acts in prop::collection::vec((0u8..7, any::<u8>(), any::<u8>()), 1..8),
        ) {
            let (peer, mut changes) = batch(&acts);
            let is = with(&peer, changes.clone());
            // Without its names, which it gets as it arrives, no step is known
            // to put in what another took.
            for (number, step) in (peer.collab_version()..).zip(&mut changes) {
                if let Step::Replace(cs) = step {
                    cs.number(number);
                }
            }
            let found = runs(&changes);
            let of_entries = parts(changes.clone(), &found);
            let there = with(&peer, steps(of_entries.into_iter()));
            prop_assert_eq!(there.text(0, there.len()), is.text(0, is.len()));
            let by_peer = changes.into_iter().map(|s| match s {
                Step::Replace(mut cs) => {
                    cs.fill_insert_author(1);
                    Step::Replace(cs)
                }
                step => step,
            });
            let (of_steps, _) = whole(by_peer.collect(), found);
            let there = with(&peer, steps(of_steps.into_iter().map(|p| p.1)));
            prop_assert_eq!(there.doc_hash(), is.doc_hash());
        }
    }
}
