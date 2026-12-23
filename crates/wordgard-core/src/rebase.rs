//! Rebasing a client's unconfirmed steps over a peer's batch, and what the
//! undo stacks have to be told about it.
//!
//! Mapping one step over another ([`Step::map`]) keeps every replica on the
//! same document, but some of what it drops matters later:
//!
//! - text both sides deleted. Our step shrinks by it, and an undo entry that
//!   puts the whole of it back would bring it back beside the peer's undo.
//! - a mark, kind or attribute a peer set on text we deleted. It falls away
//!   with the text, which would then come back without it.
//! - text an op moves, as a merge moves a cell's paragraphs, which travels as
//!   a delete and an insert. A peer's delete of the text (or their own move
//!   of it) meets the first and passes by the second, and the text is there
//!   twice.
//!
//! [`rebase_unconfirmed`] settles these for the steps on the way to the
//! server and reports the rest per `Replace`, for [`crate::history`].

use std::hash::{Hash, Hasher};

use crate::change::{slice_spans, AuthorId, ChangeSet, Section};
use crate::step::{map_over_list, Step};
use crate::text::{SENTINEL_CLOSE, SENTINEL_OPEN};

/// Ascending `(start, end)` ranges in a text.
pub type Ranges = Vec<(usize, usize)>;

/// A stretch of a `Replace`'s text that another `Replace` of the same op
/// takes out or puts in. Unit `unit + i` of the moved text `id` is unit
/// `at + i` of this step's: of what it deletes for the one half, of what it
/// inserts for the other. A step that is half of a move does nothing else.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Moved {
    pub id: u64,
    pub unit: usize,
    pub at: usize,
    pub len: usize,
}

/// Units of moved texts: `(id, from, to)`.
pub(crate) type Units = Vec<(u64, usize, usize)>;

/// Text a peer deleted in one piece around the place a change inserts at:
/// `before` units of it were in front of that place, the rest behind. The
/// text itself is known by its hash, since an undo entry may outlive many deletes
/// of whole documents.
#[derive(Clone, Copy, Debug)]
pub struct Neighbours {
    before: usize,
    text: u64,
}

impl Neighbours {
    /// `text`, deleted from right behind the place.
    pub fn behind(text: &str) -> Self {
        Neighbours {
            before: 0,
            text: text_hash(text),
        }
    }
}

/// Neighbours a change keeps. A peer who holds Delete makes one per unit.
const NEIGHBOURS_KEPT: usize = 256;

/// What a peer's batch did to the text one unconfirmed `Replace` deleted.
/// Ranges are in that text as it was before the rebase, every section's laid
/// end to end.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Lost {
    /// What the peer deleted too.
    pub cut: Ranges,
    /// What the peer restyled.
    pub restyled: Vec<Restyle>,
    /// The peer's batch made the same change to the whole document, and this
    /// step makes none any more.
    pub void: bool,
    /// The peer changed the source of an image this step deletes. The step
    /// deletes what the peer made of it, and whoever undoes it gets the image
    /// as it was here, so the two no longer have the same text.
    pub rewritten: bool,
}

/// `step`, a mark, kind or attribute, set on `[from, to)` of a text.
#[derive(Clone, Debug, PartialEq)]
pub struct Restyle {
    pub from: usize,
    pub to: usize,
    pub step: Step,
}

/// Which way a history step runs: an undo step restores the `prev` it
/// carries, a redo step (like one from a peer) sets its value.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Form {
    Undo,
    Forward,
}

/// The style `step` sets, over `[from, to)`.
pub(crate) fn styled(step: &Step, from: usize, to: usize, form: Form) -> Step {
    let len = to - from;
    match step {
        Step::Mark { mark, on, .. } => Step::Mark {
            from,
            to,
            mark: *mark,
            on: *on || form == Form::Undo,
            prev: vec![(len, *on == (form == Form::Undo))],
        },
        Step::MarkAttr { key, value, .. } => Step::MarkAttr {
            from,
            to,
            key: key.clone(),
            value: value.clone().filter(|_| form == Form::Forward),
            prev: vec![(len, value.clone().filter(|_| form == Form::Undo))],
        },
        Step::Block { kind, prev, .. } => Step::Block {
            open_pos: from,
            kind: *kind,
            prev: *prev,
        },
        Step::BlockAttr {
            key, value, prev, ..
        } => Step::BlockAttr {
            open_pos: from,
            key: key.clone(),
            value: value.clone(),
            prev: prev.clone(),
        },
        Step::Replace(_) => step.clone(),
    }
}

/// Rebase a client's unconfirmed steps `a` over a peer's batch `b`, which the
/// server put first. Returns `(a', b', lost)`: `a'` applies after `b`, `b'`
/// applies after `a`, and `lost` has one entry per `Replace` of `a`.
///
/// `inverses` pairs a `Replace` of `a` with the earlier one it undoes or
/// redoes, both counted among `a`'s `Replace` steps: its inserted text is
/// the earlier step's deleted text, put back. `moved` says the same of the
/// two halves of a move, per `Replace`, and is brought up to date. Where `b`
/// deleted that text too, the pair is not the nothing it looks like. Mapped
/// as plain steps the earlier one shrinks to what `b` left and the later one
/// puts all of it back, as new text `b`'s author never deleted, and their
/// undo then brings a second copy. So the later step puts back only what the
/// earlier one still deletes, and `b`'s delete of the rest moves onto the
/// copy this side already put back. A mark, kind or attribute `b` set on the
/// text moves onto that copy too, as one more step of `a'`, since at the
/// server the copy is new text.
///
/// `beside` has, for each `Replace` that puts deleted text back, what peers
/// deleted next to it. When `b` puts that back in turn, the two go in the
/// order they had, which the server's order says nothing about.
pub fn rebase_unconfirmed(
    a: &[Step],
    b: &[Step],
    inverses: &[(usize, usize)],
    moved: &mut [Vec<Moved>],
    beside: &mut [Option<Vec<Neighbours>>],
) -> (Vec<Step>, Vec<Step>, Vec<Lost>) {
    let replaces = a.iter().filter(|s| matches!(s, Step::Replace(_))).count();
    debug_assert_eq!(moved.len(), replaces);
    let mut undoes: Vec<Option<usize>> = vec![None; replaces];
    for &(later, earlier) in inverses {
        if earlier < later && later < replaces {
            undoes[later] = Some(earlier);
        }
    }
    let mut lost: Vec<Lost> = vec![Lost::default(); replaces];
    // Per `Replace` that lost any: the length of its deleted text and the
    // ranges of it the step still deletes, which laid end to end are the
    // deleted text of its current form.
    let mut kept: Vec<Option<(usize, Ranges)>> = vec![None; replaces];
    // What a peer took out of an image the step deletes, and so did not
    // delete the image itself.
    let mut spared: Vec<Ranges> = vec![Ranges::new(); replaces];
    let mut a_cur = a.to_vec();
    let mut b_out = Vec::with_capacity(b.len());
    for b_step in b {
        // What the `b` step in hand did to the text of the `Replace` steps
        // it has passed, by step and by moved unit.
        let mut cuts: Vec<(usize, Ranges)> = Vec::new();
        let mut cut_units: Units = Vec::new();
        let mut styles: Vec<(usize, Restyle)> = Vec::new();
        let mut style_units: Vec<(u64, Restyle)> = Vec::new();
        // Styles to set on text just put back, once the steps that restore
        // what it had when it was deleted are through.
        let mut held: Vec<Step> = Vec::new();
        // The step of `a` that `b_step` repeated, and its place in `a_next`.
        let mut repeated: Option<(usize, usize)> = None;
        // One source step stays one `Replace` or a set of the others as it
        // passes the list, so no inner ladder is needed.
        let mut over = vec![b_step.clone()];
        let mut a_next = Vec::with_capacity(a_cur.len());
        let mut ordinal = 0usize;
        for l in &a_cur {
            let Step::Replace(l_cs) = l else {
                a_next.extend(map_over_list(l.clone(), &over, false));
                over = over.iter().flat_map(|o| o.map(l, true)).collect();
                continue;
            };
            a_next.extend(held.iter().cloned());
            over.append(&mut held);
            let n = ordinal;
            ordinal += 1;

            if let [Step::Replace(o_cs)] = over.as_slice() {
                if same_rewrite(l_cs, o_cs) {
                    repeated = Some((n, a_next.len()));
                    lost[n].void = true;
                    a_next.push(unchanged(l_cs.len_after()));
                    over.clear();
                    continue;
                }
                let rewrites = l_cs.rewrites_in_deleted_images(o_cs);
                let both = gone_with(l_cs, o_cs, &rewrites);
                let mut cut: Ranges = undoes[n]
                    .and_then(|earlier| cuts.iter().find(|(i, _)| *i == earlier))
                    .map(|(_, cut)| cut.clone())
                    .unwrap_or_default();
                if inserts(l_cs) {
                    cut = union(cut, places(&moved[n], &cut_units));
                    let swallowed = insertion_point(l_cs).is_some_and(|p| swallows(o_cs, p));
                    cut = whole_if_spent(l_cs, &moved[n], cut, swallowed);
                }
                if !both.is_empty() || !rewrites.is_empty() {
                    let (_, left) = kept[n].get_or_insert_with(|| {
                        let total = deleted_len(l_cs);
                        (total, vec![(0, total)])
                    });
                    for &(from, to, put) in rewrites.iter().rev() {
                        spared[n].extend(unlaid(left, &[(from, to)]));
                        let after = unlaid(left, &[(to, usize::MAX)]);
                        *left = unlaid(left, &[(0, from)]);
                        left.push((NOT_OURS, NOT_OURS + put));
                        left.extend(after);
                    }
                    *left = without_ranges(left, &both_after(&both, &rewrites));
                    cut_units.extend(take_out(&mut moved[n], &both));
                    respace(&mut moved[n], &both, &rewrites);
                    if !rewrites.is_empty() {
                        lost[n].rewritten = true;
                        undoes.iter_mut().filter(|e| **e == Some(n)).for_each(|e| *e = None);
                    }
                    if !both.is_empty() {
                        cuts.push((n, both));
                    }
                }
                if !cut.is_empty() {
                    take_out(&mut moved[n], &cut);
                    let (less, again) = l_cs.without_inserted(&cut);
                    a_next.push(Step::Replace(less.map(o_cs, false)));
                    // Over the document `l` left: the text it should not
                    // have put back goes, then `b` as after the smaller `l`.
                    let after = again.compose(&o_cs.map(&less, true));
                    over = vec![Step::Replace(after)];
                    continue;
                }
            } else if over.is_empty() && undone(repeated, undoes[n], l_cs, b_step, &a_cur) {
                // Both took the same change back out of the picture: `b`'s
                // stands and ours never was.
                let (_, from) = repeated.take().unwrap_or_default();
                let len = l_cs.len_before();
                a_next.push(l.clone());
                let since = a_next.split_off(from);
                a_next.extend(
                    since
                        .iter()
                        .filter(|s| matches!(s, Step::Replace(_)))
                        .map(|_| unchanged(len)),
                );
                lost[n].void = true;
                over = vec![b_step.clone()];
                continue;
            } else {
                let mut back: Vec<Restyle> = Vec::new();
                if let Some(earlier) = undoes[n] {
                    let of = styles.iter().filter(|(i, _)| *i == earlier);
                    back.extend(of.map(|(_, s)| s.clone()));
                }
                if back.is_empty() && inserts(l_cs) {
                    back.extend(style_units.iter().flat_map(|(id, s)| {
                        places(&moved[n], &[(*id, s.from, s.to)])
                            .into_iter()
                            .map(|(from, to)| Restyle { from, to, step: s.step.clone() })
                    }));
                }
                for s in &back {
                    for (from, to) in inserted_places(l_cs, s.from, s.to) {
                        held.push(styled(&s.step, from, to, Form::Forward));
                    }
                }
                for o in &over {
                    let (from, to) = span(o);
                    for (from, to) in deleted_pieces(l_cs, from, to) {
                        let as_found = kept[n]
                            .as_ref()
                            .map_or(vec![(from, to)], |(_, left)| unlaid(left, &[(from, to)]));
                        let ours = as_found.into_iter().filter(|r| r.0 < NOT_OURS);
                        lost[n].restyled.extend(ours.map(|(from, to)| Restyle {
                            from,
                            to,
                            step: o.clone(),
                        }));
                        style_units.extend(units_in(&moved[n], from, to).into_iter().map(
                            |(id, from, to)| (id, Restyle { from, to, step: o.clone() }),
                        ));
                        styles.push((n, Restyle { from, to, step: o.clone() }));
                    }
                }
            }
            if let ([Step::Replace(o_cs)], Some(known)) = (over.as_slice(), &mut beside[n]) {
                let place = insertion_point(l_cs);
                if let Some((section, before)) = place.and_then(|p| returned_at(o_cs, p, known)) {
                    let (first, rest) = split_insert(o_cs, section, before);
                    let between = l_cs.map(&first, false);
                    a_next.push(Step::Replace(between.map(&rest, true)));
                    let after = first.map(l_cs, true).compose(&rest.map(&between, false));
                    over = vec![Step::Replace(after)];
                    continue;
                }
            }
            a_next.extend(map_over_list(l.clone(), &over, false));
            // `l` is authority for `over`.
            over = over.iter().flat_map(|o| o.map(l, true)).collect();
        }
        a_next.extend(held.iter().cloned());
        over.append(&mut held);
        a_cur = a_next;
        b_out.extend(over);
    }
    for ((lost, kept), spared) in lost.iter_mut().zip(kept).zip(spared) {
        if let Some((total, mut left)) = kept {
            left.retain(|r| r.0 < NOT_OURS);
            let cut = complement(&left, total);
            let has = |at: usize| cut.iter().any(|r| r.0 <= at && at < r.1);
            // An image went whole when what is around the spared part did.
            let still = spared.into_iter().filter(|r| {
                r.0 < NOT_OURS && ((r.0 > 0 && !has(r.0 - 1)) || (r.1 < total && !has(r.1)))
            });
            lost.cut = without(&cut, &still.collect::<Vec<_>>());
        }
    }
    (a_cur, b_out, lost)
}

/// Where [`rebase_unconfirmed`] puts text a peer wrote among the ranges of
/// the text a step used to delete: past any of that.
const NOT_OURS: usize = usize::MAX / 2;

/// What of the text `l` deletes `o` took away too. An image `o` only gave
/// another address, alt text or size (`rewrites`, see
/// [`ChangeSet::rewrites_in_deleted_images`]) is still there to bring back.
pub(crate) fn gone_with(l: &ChangeSet, o: &ChangeSet, rewrites: &[(usize, usize, usize)]) -> Ranges {
    let spared: Ranges = rewrites.iter().map(|r| (r.0, r.1)).collect();
    without(&l.deleted_by_both(o), &spared)
}

/// `both`, ranges of a deleted text, where they are once `rewrites` are made.
fn both_after(both: &[(usize, usize)], rewrites: &[(usize, usize, usize)]) -> Ranges {
    let at = |p: usize| {
        let before = rewrites.iter().filter(|r| r.1 <= p);
        before.fold(p, |at, r| at + r.2 - (r.1 - r.0))
    };
    both.iter().map(|&(from, to)| (at(from), at(from) + to - from)).collect()
}

/// Move what is noted of a deleted text, `both` already out of it, along with
/// `rewrites` of that text. The units they replace are not `gone`: the half
/// that put them elsewhere keeps them.
pub(crate) fn respace(moved: &mut Vec<Moved>, both: &[(usize, usize)], rewrites: &[(usize, usize, usize)]) {
    for &(from, to, put) in rewrites.iter().rev() {
        let gone: usize = both.iter().filter(|b| b.1 <= from).map(|b| b.1 - b.0).sum();
        let (from, to) = (from - gone, to - gone);
        let mut left = Vec::with_capacity(moved.len() + 1);
        for half in moved.drain(..) {
            let end = half.at + half.len;
            let (front, back) = (from.clamp(half.at, end), to.clamp(half.at, end));
            if front > half.at {
                left.push(Moved {
                    len: front - half.at,
                    ..half.clone()
                });
            }
            if end > back {
                left.push(Moved {
                    unit: half.unit + (back - half.at),
                    at: if back >= to { back - to + from + put } else { back },
                    len: end - back,
                    ..half
                });
            }
        }
        *moved = left;
    }
}

/// `ranges` without the parts in `cuts`, all of one text.
fn without(ranges: &[(usize, usize)], cuts: &[(usize, usize)]) -> Ranges {
    let mut out = Ranges::new();
    for &(from, to) in ranges {
        let mut at = from;
        for &(s, e) in cuts.iter().filter(|c| c.0 < to && c.1 > from) {
            if s > at {
                out.push((at, s));
            }
            at = at.max(e);
        }
        if at < to {
            out.push((at, to));
        }
    }
    out
}

/// Whether both changes put the same text by the same authors in place of the
/// whole document. Two people who restore the same copy of a lost document
/// do that, and one copy is what both asked for.
pub(crate) fn same_rewrite(a: &ChangeSet, b: &ChangeSet) -> bool {
    match (a.sections.as_slice(), b.sections.as_slice()) {
        (
            [Section::Replace {
                insert,
                del_len_u16,
                insert_spans: Some(spans),
                ..
            }],
            [Section::Replace {
                insert: other,
                insert_spans: Some(other_spans),
                ..
            }],
        ) => *del_len_u16 > 0 && !insert.is_empty() && insert == other && spans == other_spans,
        _ => false,
    }
}

/// Whether `l` takes back the step `b` repeated, whose inserted text is then
/// all it deletes and `b`'s base what it leaves.
fn undone(
    repeated: Option<(usize, usize)>,
    undoes: Option<usize>,
    l: &ChangeSet,
    b: &Step,
    a: &[Step],
) -> bool {
    let (Some((n, _)), Some(earlier), Step::Replace(b)) = (repeated, undoes, b) else {
        return false;
    };
    let mut texts = a.iter().filter(|s| matches!(s, Step::Replace(_)));
    let Some(Step::Replace(first)) = texts.nth(n) else {
        return false;
    };
    n == earlier && l.len_before() == first.len_after() && l.len_after() == b.len_before()
}

fn unchanged(len: usize) -> Step {
    Step::Replace(ChangeSet {
        sections: if len == 0 { vec![] } else { vec![Section::Retain(len)] },
    })
}

pub(crate) fn inserts(cs: &ChangeSet) -> bool {
    cs.sections
        .iter()
        .any(|s| matches!(s, Section::Replace { ins_len_u16, .. } if *ins_len_u16 > 0))
}

/// Where `cs` inserts, in the document before it, if in just one place.
pub(crate) fn insertion_point(cs: &ChangeSet) -> Option<usize> {
    let (mut at, mut found) = (0usize, None);
    for s in &cs.sections {
        match s {
            Section::Retain(n) => at += n,
            Section::Replace {
                ins_len_u16,
                del_len_u16,
                ..
            } => {
                if *ins_len_u16 > 0 && found.replace(at).is_some() {
                    return None;
                }
                at += del_len_u16;
            }
        }
    }
    found
}

/// Whether `over` deletes the units on both sides of the gap `p`.
pub(crate) fn swallows(over: &ChangeSet, p: usize) -> bool {
    let mut at = 0usize;
    for s in &over.sections {
        match s {
            Section::Retain(n) => at += n,
            Section::Replace { del_len_u16, .. } => {
                if at < p && p < at + del_len_u16 {
                    return true;
                }
                at += del_len_u16;
            }
        }
    }
    false
}

/// See how `o` changes what is around the gap `p` a change inserts
/// at. When it puts
/// back text an earlier delete took from both sides of `p`, or from behind
/// it, returns the section that does and how much of its text belongs in
/// front of the change's. When it deletes there, remembers that.
pub(crate) fn returned_at(o: &ChangeSet, p: usize, beside: &mut Vec<Neighbours>) -> Option<(usize, usize)> {
    let mut at = 0usize;
    for (i, s) in o.sections.iter().enumerate() {
        if at > p {
            break;
        }
        match s {
            Section::Retain(n) => at += n,
            Section::Replace {
                insert,
                ins_len_u16,
                deleted,
                del_len_u16,
                ..
            } => {
                if at == p && *ins_len_u16 > 0 {
                    let text = text_hash(insert);
                    if let Some(known) = beside.iter().rposition(|n| n.text == text) {
                        return Some((i, beside.remove(known).before.min(*ins_len_u16)));
                    }
                }
                // Text that ended at the gap comes back in front of it anyway.
                if p < at + del_len_u16 {
                    if beside.len() >= NEIGHBOURS_KEPT {
                        beside.remove(0);
                    }
                    beside.push(Neighbours {
                        before: p - at,
                        text: text_hash(deleted),
                    });
                }
                at += del_len_u16;
            }
        }
    }
    None
}

fn text_hash(text: &str) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut h);
    h.finish()
}

/// `cs` as two changes in turn: all of it but the inserted text of `section`
/// after its first `before` units, and then the rest of that text.
pub(crate) fn split_insert(cs: &ChangeSet, section: usize, before: usize) -> (ChangeSet, ChangeSet) {
    let mut first = cs.clone();
    let mut rest_text = (String::new(), None);
    if let Section::Replace {
        insert,
        ins_len_u16,
        insert_spans,
        ..
    } = &mut first.sections[section]
    {
        let units: Vec<u16> = insert.encode_utf16().collect();
        rest_text.0 = String::from_utf16_lossy(&units[before..]);
        rest_text.1 = insert_spans
            .as_ref()
            .map(|s| slice_spans(s, before, units.len()));
        *insert = String::from_utf16_lossy(&units[..before]);
        *insert_spans = insert_spans
            .as_ref()
            .map(|s: &Vec<(usize, AuthorId)>| slice_spans(s, 0, before));
        *ins_len_u16 = before;
    }
    let at = ChangeSet {
        sections: first.sections[..=section].to_vec(),
    }
    .len_after();
    let mut rest = ChangeSet::replace(first.len_after(), at, at, &rest_text.0);
    for s in &mut rest.sections {
        if let Section::Replace { insert_spans, .. } = s {
            *insert_spans = rest_text.1.clone();
        }
    }
    (first, rest)
}

/// `cut`, or all of the text `cs` inserts when `cut` takes the last of what
/// it moves, only block tokens are left, and the block they belong in is gone
/// as well: a merged cell's own tokens have no place outside its table.
pub(crate) fn whole_if_spent(
    cs: &ChangeSet,
    moved: &[Moved],
    cut: Ranges,
    swallowed: bool,
) -> Ranges {
    if !swallowed || cut.is_empty() || moved.is_empty() {
        return cut;
    }
    let mut left = moved.to_vec();
    take_out(&mut left, &cut);
    let (kept, _) = cs.without_inserted(&cut);
    let bare = kept.sections.iter().all(|s| match s {
        Section::Retain(_) => true,
        Section::Replace { insert, .. } => insert
            .chars()
            .all(|c| c == SENTINEL_OPEN || c == SENTINEL_CLOSE),
    });
    if left.is_empty() && bare {
        vec![(0, inserted_len(cs))]
    } else {
        cut
    }
}

fn deleted_len(cs: &ChangeSet) -> usize {
    cs.sections
        .iter()
        .map(|s| match s {
            Section::Retain(_) => 0,
            Section::Replace { del_len_u16, .. } => *del_len_u16,
        })
        .sum()
}

fn inserted_len(cs: &ChangeSet) -> usize {
    cs.sections
        .iter()
        .map(|s| match s {
            Section::Retain(_) => 0,
            Section::Replace { ins_len_u16, .. } => *ins_len_u16,
        })
        .sum()
}

/// `[from, to)` of a mark step, or the open token of a block step.
fn span(step: &Step) -> (usize, usize) {
    match step {
        Step::Mark { from, to, .. } | Step::MarkAttr { from, to, .. } => (*from, *to),
        Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => {
            (*open_pos, open_pos + 1)
        }
        Step::Replace(_) => (0, 0),
    }
}

/// The parts of `[from, to)`, in the document before `cs`, that `cs`
/// deletes, as ranges in its deleted text laid end to end.
fn deleted_pieces(cs: &ChangeSet, from: usize, to: usize) -> Ranges {
    let mut out = Vec::new();
    let (mut at, mut off) = (0usize, 0usize);
    for s in &cs.sections {
        match s {
            Section::Retain(n) => at += n,
            Section::Replace { del_len_u16, .. } => {
                let (s, e) = (from.max(at), to.min(at + del_len_u16));
                if s < e {
                    out.push((off + s - at, off + e - at));
                }
                at += del_len_u16;
                off += del_len_u16;
            }
        }
    }
    out
}

/// Where `cs` leaves `[from, to)` of its inserted text laid end to end.
pub(crate) fn inserted_places(cs: &ChangeSet, from: usize, to: usize) -> Ranges {
    let mut out = Vec::new();
    let (mut at, mut off) = (0usize, 0usize);
    for s in &cs.sections {
        match s {
            Section::Retain(n) => at += n,
            Section::Replace { ins_len_u16, .. } => {
                let (s, e) = (from.max(off), to.min(off + ins_len_u16));
                if s < e {
                    out.push((at + s - off, at + e - off));
                }
                at += ins_len_u16;
                off += ins_len_u16;
            }
        }
    }
    out
}

/// Take `cuts` out of a step's text: `moved` then describes what is left,
/// and the moved units that went are returned.
pub(crate) fn take_out(moved: &mut Vec<Moved>, cuts: &[(usize, usize)]) -> Units {
    let mut gone = Units::new();
    if moved.is_empty() {
        return gone;
    }
    let mut left = Vec::with_capacity(moved.len());
    for m in moved.iter() {
        gone.extend(cuts.iter().filter_map(|&(from, to)| {
            let (s, e) = (from.max(m.at), to.min(m.at + m.len));
            (s < e).then(|| (m.id, m.unit + s - m.at, m.unit + e - m.at))
        }));
        for (s, e) in without_ranges(&[(m.at, m.at + m.len)], &shifted(cuts, m.at)) {
            let before: usize = cuts
                .iter()
                .map(|&(from, to)| to.min(s).saturating_sub(from))
                .sum();
            left.push(Moved {
                id: m.id,
                unit: m.unit + s - m.at,
                at: s - before,
                len: e - s,
            });
        }
    }
    *moved = left;
    gone
}

/// `ranges` with positions counted from `at` on; what is before it goes.
fn shifted(ranges: &[(usize, usize)], at: usize) -> Ranges {
    ranges
        .iter()
        .filter(|r| r.1 > at)
        .map(|r| (r.0.saturating_sub(at), r.1 - at))
        .collect()
}

/// The moved units in `[from, to)` of a step's text.
fn units_in(moved: &[Moved], from: usize, to: usize) -> Units {
    moved
        .iter()
        .filter_map(|m| {
            let (s, e) = (from.max(m.at), to.min(m.at + m.len));
            (s < e).then(|| (m.id, m.unit + s - m.at, m.unit + e - m.at))
        })
        .collect()
}

/// Where `units` are in a step's text.
pub(crate) fn places(moved: &[Moved], units: &[(u64, usize, usize)]) -> Ranges {
    let mut out: Ranges = moved
        .iter()
        .flat_map(|m| {
            units.iter().filter_map(move |&(id, from, to)| {
                let (s, e) = (from.max(m.unit), to.min(m.unit + m.len));
                (id == m.id && s < e).then(|| (m.at + s - m.unit, m.at + e - m.unit))
            })
        })
        .collect();
    out.sort_unstable();
    union(out, Vec::new())
}

/// The ranges covering what `a` or `b` covers, both sorted by start.
pub(crate) fn union(a: Ranges, b: Ranges) -> Ranges {
    let mut all = a;
    all.extend(b);
    all.sort_unstable();
    let mut out: Ranges = Vec::with_capacity(all.len());
    for (from, to) in all {
        match out.last_mut() {
            Some(last) if from <= last.1 => last.1 = last.1.max(to),
            _ => out.push((from, to)),
        }
    }
    out
}

/// What `[0, total)` has besides `ranges`.
pub(crate) fn complement(ranges: &[(usize, usize)], total: usize) -> Ranges {
    let mut out = Vec::new();
    let mut at = 0usize;
    for &(from, to) in ranges {
        if from > at {
            out.push((at, from));
        }
        at = to;
    }
    if total > at {
        out.push((at, total));
    }
    out
}

/// `ranges` of the text the `kept` ranges make laid end to end, as ranges
/// where they were taken from.
pub(crate) fn unlaid(kept: &[(usize, usize)], ranges: &[(usize, usize)]) -> Ranges {
    let mut out = Vec::new();
    for &(from, to) in ranges {
        let mut start = 0usize;
        for &(k_from, k_to) in kept {
            let len = k_to - k_from;
            let (s, e) = (from.max(start), to.min(start + len));
            if s < e {
                out.push((k_from + s - start, k_from + e - start));
            }
            start += len;
        }
    }
    out
}

/// The parts of `ranges` outside `gone`, where the text without `gone` has
/// them. Both ascending.
pub(crate) fn squeezed(ranges: &[(usize, usize)], gone: &[(usize, usize)]) -> Ranges {
    let mut out = Ranges::new();
    for &(from, to) in ranges {
        for (s, e) in without_ranges(&[(from, to)], &shifted(gone, from)) {
            let before: usize = gone.iter().map(|g| g.1.min(s).saturating_sub(g.0)).sum();
            out.push((s - before, e - before));
        }
    }
    union(out, Ranges::new())
}

/// `kept` without `cuts`, where `cuts` are ascending ranges in the text
/// the `kept` ranges make laid end to end.
fn without_ranges(kept: &[(usize, usize)], cuts: &[(usize, usize)]) -> Ranges {
    let mut out = Vec::new();
    // `start` is where the current piece begins in the end-to-end text.
    let (mut start, mut c) = (0usize, 0usize);
    for &(from, to) in kept {
        let len = to - from;
        let mut at = 0usize;
        while c < cuts.len() && cuts[c].0 < start + len {
            let s = cuts[c].0.max(start) - start;
            let e = cuts[c].1.min(start + len) - start;
            if s > at {
                out.push((from + at, from + s));
            }
            at = e;
            if cuts[c].1 > start + len {
                break;
            }
            c += 1;
        }
        if at < len {
            out.push((from + at, to));
        }
        start += len;
    }
    out
}
