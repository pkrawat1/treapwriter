//! Rebasing a client's unconfirmed steps over a peer's batch, and what the
//! undo stacks have to be told about it.
//!
//! Mapping one step over another ([`Step::map`]) keeps every replica on the
//! same document, but some of what it drops matters later:
//!
//! - text both sides deleted. Our step shrinks by it, and then two undo
//!   entries would each put the whole of it back. Both know it by the same
//!   names (see [`crate::names`]), and the one that comes second leaves it.
//! - a mark, kind or attribute a peer set on text we deleted. It falls away
//!   with the text, which would then come back without it.
//! - text an op moves, as a merge moves a cell's paragraphs, which travels as
//!   a delete and an insert. A peer's delete of the text (or their own move
//!   of it) meets the first and passes by the second, and the text is there
//!   twice.
//!
//! [`rebase_unconfirmed`] settles these for the steps on the way to the
//! server and reports the rest per `Replace`, for [`crate::history`].

use crate::change::{inside_image, slice_spans, whole_chars, AuthorId, ChangeSet, Section};
use crate::dead::{Dead, Order, Text};
use crate::moves::{self, Part};
use crate::names::{self, By, Named, Names, Rename, Stood};
use crate::passing::Passing;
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

/// What a peer's batch did to the text one unconfirmed `Replace` deleted.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Lost {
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

/// `step`, a mark, kind or attribute, set on the deleted text named `of`.
#[derive(Clone, Debug, PartialEq)]
pub struct Restyle {
    pub of: Vec<Named>,
    pub step: Step,
}

/// What [`rebase_unconfirmed`] comes to.
pub struct Rebased {
    /// Our steps after the peer's batch.
    pub ours: Vec<Step>,
    /// Which of our steps each of those comes from.
    pub origin: Vec<Origin>,
    /// The peer's batch after our steps.
    pub theirs: Vec<Step>,
    /// Which step of the batch each of those comes from.
    pub origin_theirs: Vec<usize>,
    /// Per `Replace` of ours.
    pub lost: Vec<Lost>,
    /// The new names, in turn, of text our steps deleted.
    pub renames: Vec<Rename>,
    /// The two touched nowhere, so our steps are what they were, further on or
    /// back in the document. `ours`, `origin` and `lost` are left empty then.
    pub apart: bool,
}

/// Where a step comes from that a client has yet to send.
#[derive(Clone, Copy, Debug)]
pub struct Origin {
    /// Its place on the list, or that of the step it was made for.
    pub step: usize,
    /// It gives text of a move what others had set on it, which is not for its
    /// sender to say. What a peer sets on the same text stands.
    pub look: bool,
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
/// server put first and whose steps have their numbers
/// ([`ChangeSet::number`]). `first` is the serial of the first `Replace` of
/// `a`, and `looks` says of each step of it whether it is a look ([`Origin`]).
///
/// Text `a` put back that `b`'s author deleted, not knowing it had been
/// away, goes: their delete stands and the two steps of `a` came to nothing.
/// The other way round, text `b` puts back that `a` had deleted as well is
/// deleted by that step of `a` after all. Text both put back is there once.
///
/// `inverses` pairs a `Replace` of `a` with the earlier one it undoes or
/// redoes, both counted among `a`'s `Replace` steps. `moved` has the halves of
/// the moves each `Replace` makes, and is brought up to date. A mark, kind or
/// attribute `b` set on text that `a` deleted and put back moves onto the copy
/// put back, as one more step of `a`, since at the server the copy is new
/// text.
///
/// Where both put deleted text back in one place, `dead` knows the order it
/// had, which the server's order says nothing about. It gets the new names.
///
/// What `a`, by `author`, put in or set in text that `b` moves goes along with
/// it (see [`crate::moves`]). At the server the moved text is new and has none of
/// that yet, and `b` as it applies here has to move what `a` made of it. What `b`,
/// by `peer`, typed into text that `a` moves goes along with that.
pub fn rebase_unconfirmed(
    (a, looks): (Vec<Step>, &[bool]),
    b: &[Step],
    first: u64,
    inverses: &[(usize, usize)],
    moved: &mut [Vec<Moved>],
    dead: &mut Dead,
    (author, peer): (AuthorId, AuthorId),
) -> Rebased {
    let replaces = a.iter().filter(|s| matches!(s, Step::Replace(_))).count();
    debug_assert_eq!(moved.len(), replaces);
    let mut undoes: Vec<Option<usize>> = vec![None; replaces];
    for &(later, earlier) in inverses {
        if earlier < later && later < replaces {
            undoes[later] = Some(earlier);
        }
    }
    let mut lost: Vec<Lost> = vec![Lost::default(); replaces];
    let mut renames: Vec<Rename> = Vec::new();
    let b = parts_for(&a, moved, b, peer);
    let returned: Vec<(usize, Named)> = b
        .iter()
        .enumerate()
        .filter_map(|(i, (_, part))| match part {
            Part::Step(s) => Some((i, text_change(s)?)),
            Part::Move(_) => None,
        })
        .flat_map(|(i, cs)| cs.names.back.iter().map(move |n| (i, *n)))
        .collect();
    // Where a step of `b` puts back what an earlier one deleted, `dead` does
    // not say how that goes with what `a` puts there, so here it follows `b`.
    let among_dead = |s: &Step| text_change(s).is_some_and(|cs| cs.names.among_dead());
    let mut since = (b.len() > 1 && !returned.is_empty() && a.iter().any(among_dead)).then(|| dead.clone());
    // With the place in `a` of the step each comes from.
    let origins = looks.iter().enumerate().map(|(step, &look)| Origin { step, look });
    let mut a_cur: Vec<(Passing, Origin)> = a.into_iter().map(Passing::from).zip(origins).collect();
    let mut a_next: Vec<(Passing, Origin)> = Vec::with_capacity(a_cur.len());
    let mut b_out = Vec::with_capacity(b.len());
    let mut origin_theirs = Vec::with_capacity(b.len());
    for (at, (b_at, part)) in b.iter().enumerate() {
        let b_at = *b_at;
        let done = b_out.len();
        let b_step = match part {
            Part::Step(step) => step,
            Part::Move(moved) => {
                let mut left = Some(moved.clone());
                // What our steps make the moved text look like.
                let mut looks: Vec<Step> = Vec::new();
                for (l, origin) in a_cur.drain(..) {
                    let l = l.into_step();
                    let Some(over) = left.take() else {
                        a_next.push((l.into(), origin));
                        continue;
                    };
                    let (steps, below) = over.over_own(&l, author);
                    for step in &steps {
                        match step {
                            Step::Replace(_) if looks.is_empty() => {}
                            Step::Replace(_) => looks = looks.iter().flat_map(|s| s.map(step, false)).collect(),
                            style if over.has(style) => looks.push(style.clone()),
                            _ => {}
                        }
                    }
                    a_next.extend(steps.into_iter().map(|s| (s.into(), origin)));
                    left = below;
                }
                std::mem::swap(&mut a_cur, &mut a_next);
                if let Some(mut moved) = left {
                    moved.name_along(at as u64);
                    b_out.extend(moved.steps());
                    b_out.append(&mut looks);
                }
                if let Some(dead) = &mut since {
                    for cs in b_out[done..].iter().filter_map(text_change) {
                        dead.apply(cs, Vec::new());
                        dead.came_ahead(cs);
                    }
                }
                origin_theirs.resize(b_out.len(), b_at);
                continue;
            }
        };
        // Text the same batch puts back, here or somewhere else, was never
        // meant to go.
        let kept: Vec<Named> = returned.iter().filter(|r| r.0 > at).map(|r| r.1).collect();
        // What `b`'s author wanted gone.
        let mut unwanted: Vec<Named> = Vec::new();
        if let Step::Replace(cs) = b_step {
            unwanted.extend(&cs.names.gone);
            names::forget(&mut unwanted, &kept);
            let mut also = cs.names.also.clone();
            names::forget_also(&mut also, &kept);
            unwanted.extend(also);
        }
        let known = renames.len();
        // What the `b` step in hand did to the text of the `Replace` steps
        // it has passed, by moved unit.
        let mut cut_units: Units = Vec::new();
        let mut styles: Vec<Restyle> = Vec::new();
        let mut style_units: Vec<(u64, usize, usize, Step)> = Vec::new();
        // Styles to set on text just put back, once the steps that restore
        // what it had when it was deleted are through.
        let mut held: Vec<Step> = Vec::new();
        let mut repeated: Option<Repeated> = None;
        // Text of `b` inside text of ours on the move, taken up and not put
        // down yet.
        let mut carried: Vec<Rider> = Vec::new();
        // One source step stays one `Replace` or a set of the others as it
        // passes the list, so no inner ladder is needed.
        let mut over = vec![Passing::from(b_step.clone())];
        let mut ordinal = 0usize;
        // What each `Replace` of ours puts back that was deleted.
        let mut put_back: Vec<(usize, Named)> = Vec::new();
        if text_change(b_step).is_some_and(|cs| !cs.names.back.is_empty()) {
            let steps = a_cur.iter().filter(|(l, _)| l.change().is_some()).enumerate();
            put_back.extend(steps.flat_map(|(n, (l, _))| l.names().back.iter().map(move |b| (n, *b))));
        }
        // Whether a step in `a_next` says its author deleted some text too.
        let mut any_also = false;
        for (mut l, origin) in a_cur.drain(..) {
            let quiet = repeated.is_none()
                && held.is_empty()
                && styles.is_empty()
                && style_units.is_empty()
                && (l.change().is_none() || moved[ordinal].is_empty());
            // What the two know of deleted text can concern them wherever they
            // are.
            let strangers = quiet
                && (l.is_bare() || {
                    let Names { back, also, .. } = l.names();
                    let theirs = over.first().map_or(&[][..], |o| &o.names().back);
                    (renames.len() == known || !l.names().among_dead())
                        && (!any_also || back.is_empty())
                        && !names::share(back, &unwanted)
                        && !names::share(back, theirs)
                        && !names::share(also, theirs)
                });
            let passed = strangers
                && match over.as_mut_slice() {
                    [] => true,
                    [o] => o.pass(&mut l),
                    _ => false,
                };
            if passed {
                any_also |= !l.names().also.is_empty();
                ordinal += l.change().is_some() as usize;
                a_next.push((l, origin));
                continue;
            }
            let l = &l.into_step();
            let mut theirs: Vec<Step> = over.drain(..).map(Passing::into_step).collect();
            let mut ours: Vec<Step> = Vec::new();
            let relayed = if l.is_replace() { held.len() } else { 0 };
            over = 'met: {
                let Step::Replace(l_cs) = l else {
                    ours.extend(map_over_list(l.clone(), &theirs, origin.look));
                    break 'met theirs.iter().flat_map(|o| o.map(l, !origin.look)).collect();
                };
                ours.extend(held.iter().cloned());
                theirs.append(&mut held);
                let n = ordinal;
                ordinal += 1;
                let mut l_cs = std::borrow::Cow::Borrowed(l_cs);
                if renames.len() > known && l_cs.names.among_dead() {
                    let names = &mut l_cs.to_mut().names;
                    renames[known..].iter().for_each(|r| names.rename_inserted(r));
                }
                if !l_cs.names.back.is_empty() {
                    for (step, _) in &mut a_next {
                        step.take_back_also(&l_cs.names.back);
                    }
                }
                let l_cs = l_cs.as_ref();

                if let [Step::Replace(o_cs)] = theirs.as_slice() {
                    if same_rewrite(l_cs, o_cs) {
                        repeated = Some(Repeated {
                            nth: n,
                            at: a_next.len(),
                            len_after: l_cs.len_after(),
                        });
                        lost[n].void = true;
                        ours.push(unchanged(l_cs.len_after()));
                        break 'met Vec::new();
                    }
                    let own = By::Own(first + n as u64);
                    let rider = Rider::of(l_cs, &moved[n], (o_cs, peer), &moved[n + 1..], own);
                    if let Some((rider, at)) = rider {
                        let len = rider.len();
                        let (_, mut gone) = rider.text.without_inserted(&[(0, len)]);
                        gone.names.gone = vec![rider.named(0)];
                        make_room(&mut moved[n], at, len);
                        moved[n].push(rider.moved(at));
                        carried.push(rider);
                        ours.push(Step::Replace(gone.compose(l_cs)));
                        break 'met vec![unchanged(l_cs.len_after())];
                    }
                    let rewrites = l_cs.rewrites_in_deleted_images(o_cs);
                    let both = gone_with(l_cs, o_cs, &rewrites);
                    let mut cut = put_back_in_vain(l_cs, &unwanted);
                    if inserts(l_cs) {
                        cut = union(cut, places(&moved[n], &cut_units));
                        let swallowed = insertion_point(l_cs).is_some_and(|p| swallows(o_cs, p));
                        cut = whole_if_spent(l_cs, &moved[n], cut, swallowed);
                    }
                    let also = both_named(l_cs, o_cs, &rewrites);
                    for (own, theirs) in &also {
                        let r = Rename {
                            from: own.by,
                            unit: own.unit,
                            len: own.len,
                            to: theirs.by,
                            to_unit: theirs.unit,
                        };
                        dead.rename(&[r]);
                        since.iter_mut().for_each(|d| d.rename(&[r]));
                        renames.push(r);
                    }
                    if !both.is_empty() || !rewrites.is_empty() {
                        let mut meant = both.clone();
                        if !moved[n].is_empty() && !kept.is_empty() {
                            let on = also.iter().filter(|(_, t)| !names::common(&[*t], &kept).is_empty());
                            let on: Ranges = on.map(|(own, _)| (own.at, own.at + own.len)).collect();
                            meant = without(&both, &on);
                        }
                        cut_units.extend(meant.iter().flat_map(|r| units_in(&moved[n], r.0, r.1)));
                        take_out(&mut moved[n], &both);
                        respace(&mut moved[n], &both, &rewrites);
                        if !rewrites.is_empty() {
                            lost[n].rewritten = true;
                            undoes.iter_mut().filter(|e| **e == Some(n)).for_each(|e| *e = None);
                        }
                    }
                    take_out(&mut moved[n], &cut);

                    let (l_less, l_drop) = l_cs.without_inserted(&cut);
                    let text = o_cs.inserted_text();
                    let mut again = names::common(&o_cs.names.back, &l_cs.names.also);
                    // Once a peer's move of text has met ours of it, one step
                    // takes our copy away and puts theirs in. A delete of the
                    // one is then for the other, but not the first half of
                    // another move, or of an undo that puts the text back.
                    if !o_cs.names.back.is_empty() && !also.is_empty() {
                        let later: Vec<Named> = put_back.iter().filter(|b| b.0 >= n).map(|b| b.1).collect();
                        let stays = |(own, theirs): &&(Named, Named)| names::common(&[*own, *theirs], &later).is_empty();
                        let gone = also.iter().filter(stays).map(|(own, theirs)| Named { at: own.unit, ..*theirs });
                        let copy = names::common(&o_cs.names.back, &gone.collect::<Vec<_>>());
                        again.extend(copy.into_iter().flat_map(|c| letters_of(&text, c)));
                        again.sort_unstable();
                    }
                    again.retain(|&(at, _, len)| whole_chars(&text, at, at + len));
                    // Their copy of an image takes the place of ours, and with ours
                    // goes what this step wrote into it. What it wrote over stays
                    // in theirs, or that would have a hole.
                    if !again.is_empty() && !o_cs.inserts_in_deleted_images(l_cs).is_empty() {
                        let theirs = String::from_utf16_lossy(&text);
                        again.retain(|&(at, _, len)| !inside_image(&theirs, at, at + len));
                    }
                    let ranges: Ranges = again.iter().map(|&(at, _, len)| (at, at + len)).collect();
                    let ranges = glue(union(ranges, Ranges::new()), &text);
                    let (o_less, mut o_drop) = o_cs.without_inserted(&ranges);
                    let mut met = meet(&l_less, &o_less, since.as_ref().unwrap_or(dead));
                    let own = By::Own(first + n as u64);
                    for &(at, unit, len) in &again {
                        for from in names::slice(&o_cs.names.back, at, at + len) {
                            let r = Rename {
                                from: from.by,
                                unit: from.unit,
                                len: from.len,
                                to: own,
                                to_unit: unit + from.at,
                            };
                            names::rename(&mut o_drop.names.gone, &r);
                            dead.rename(&[r]);
                            since.iter_mut().for_each(|d| d.rename(&[r]));
                            renames.push(r);
                        }
                    }
                    if !again.is_empty() {
                        names::forget_also(&mut met.ours.names.also, &o_cs.names.back);
                        met.ours = o_drop.compose(&met.ours);
                    }
                    if !cut.is_empty() {
                        // Over the document `l` left: the text it should not have
                        // put back goes, then `b` as after the smaller `l`.
                        met.theirs = l_drop.compose(&met.theirs);
                    }
                    if o_cs.deletes_images_filled_by(l_cs) {
                        // What it put there went with the image. Should that come
                        // back, its source would have a hole.
                        met.ours.names.also.clear();
                    } else if !l_cs.names.mute {
                        let also = also.into_iter().map(|(own, theirs)| Named { at: own.unit, ..theirs });
                        met.ours.names.also.extend(also);
                        if !again.is_empty() {
                            names::forget_also(&mut met.ours.names.also, &o_cs.names.back);
                        }
                    }
                    if let Some(same) = met.same {
                        take_out(&mut moved[n], &same);
                    }
                    carried.retain(|rider| {
                        let Some(at) = rider.place(&moved[n]).filter(|_| inserts(l_cs)) else { return true };
                        let Some(&(_, to)) = inserted_places(&met.ours, at - 1, at).first() else { return true };
                        let len = met.ours.len_after();
                        make_room(&mut moved[n], at, rider.len());
                        moved[n].push(rider.moved(at));
                        met.theirs = met.theirs.compose(&moves::put_at(&rider.text, to, len));
                        let mut put = moves::put_at(&rider.text, to, len);
                        put.names.back = vec![rider.named(0)];
                        met.ours = met.ours.compose(&put);
                        false
                    });
                    ours.push(Step::Replace(met.ours));
                    break 'met vec![Step::Replace(met.theirs)];
                } else if theirs.is_empty() && undone(&repeated, undoes[n], l_cs, b_step) {
                    // Both took the same change back out of the picture: `b`'s
                    // stands and ours never was.
                    let from = repeated.take().map_or(0, |r| r.at);
                    let len = l_cs.len_before();
                    a_next.push((l.clone().into(), origin));
                    let mut since = a_next.split_off(from);
                    since.retain(|(s, _)| s.change().is_some());
                    a_next.extend(since.into_iter().map(|(_, origin)| (unchanged(len).into(), origin)));
                    lost[n].void = true;
                    break 'met vec![b_step.clone()];
                } else {
                    let mut back: Vec<(Ranges, &Step)> = Vec::new();
                    for s in &styles {
                        let put = names::common(&l_cs.names.back, &s.of);
                        let put: Ranges = put.into_iter().map(|(at, _, len)| (at, at + len)).collect();
                        if !put.is_empty() {
                            back.push((put, &s.step));
                        }
                    }
                    if back.is_empty() && inserts(l_cs) {
                        for (id, from, to, step) in &style_units {
                            back.push((places(&moved[n], &[(*id, *from, *to)]), step));
                        }
                    }
                    for (ranges, step) in back {
                        for (from, to) in ranges {
                            for (from, to) in inserted_places(l_cs, from, to) {
                                held.push(styled(step, from, to, Form::Forward));
                            }
                        }
                    }
                    for o in &theirs {
                        let (from, to) = span(o);
                        for (from, to) in deleted_pieces(l_cs, from, to) {
                            let restyle = Restyle {
                                of: names::slice(&l_cs.names.gone, from, to),
                                step: o.clone(),
                            };
                            for (id, from, to) in units_in(&moved[n], from, to) {
                                style_units.push((id, from, to, o.clone()));
                            }
                            lost[n].restyled.push(restyle.clone());
                            styles.push(restyle);
                        }
                    }
                }
                ours.extend(map_over_list(l.clone(), &theirs, false));
                // `l` is authority for `theirs`.
                theirs.iter().flat_map(|o| o.map(l, true)).collect()
            }
            .into_iter()
            .map(Passing::from)
            .collect();
            let from = |nth: usize| Origin { look: origin.look || nth < relayed, ..origin };
            let ours = ours.into_iter().map(Passing::from);
            let ours = ours.inspect(|l| any_also |= !l.names().also.is_empty());
            a_next.extend(ours.enumerate().map(|(nth, l)| (l, from(nth))));
        }
        let last = a_next.last().map_or(0, |l| l.1.step);
        a_next.extend(held.iter().map(|s| (s.clone().into(), Origin { step: last, look: true })));
        std::mem::swap(&mut a_cur, &mut a_next);
        b_out.extend(over.into_iter().map(Passing::into_step));
        b_out.append(&mut held);
        if let Some(dead) = &mut since {
            for cs in b_out[done..].iter().filter_map(text_change) {
                dead.apply(cs, Vec::new());
                dead.came_ahead(cs);
            }
        }
        origin_theirs.resize(b_out.len(), b_at);
        for r in &renames[known..] {
            let restyled = lost.iter_mut().flat_map(|l| &mut l.restyled);
            restyled.for_each(|s| names::rename(&mut s.of, r));
        }
    }
    let (ours, origin) = a_cur.into_iter().map(|(l, origin)| (l.into_step(), origin)).unzip();
    Rebased {
        ours,
        origin,
        theirs: b_out,
        origin_theirs,
        lost,
        renames,
        apart: false,
    }
}

/// What of the text `cs` puts back is in `dead`, as ranges in what it inserts.
fn put_back_in_vain(cs: &ChangeSet, dead: &[Named]) -> Ranges {
    let found = names::common(&cs.names.back, dead);
    if found.is_empty() {
        return Ranges::new();
    }
    let text = cs.inserted_text();
    let ranges = found.into_iter().map(|(at, _, len)| (at, at + len));
    let ranges = ranges.filter(|&(from, to)| whole_chars(&text, from, to)).collect();
    glue(union(ranges, Ranges::new()), &text)
}

/// What `(at, unit, len)`, a stretch of `text`, has between block tokens. Those
/// come in pairs, and taking one of a pair out would undo the table around it.
fn letters_of(text: &[u16], (at, unit, len): (usize, usize, usize)) -> Vec<(usize, usize, usize)> {
    let is_token = |u: &u16| [SENTINEL_OPEN as u16, SENTINEL_CLOSE as u16].contains(u);
    let mut out = Vec::new();
    let mut from = 0usize;
    for run in text[at..at + len].split(is_token) {
        if !run.is_empty() {
            out.push((at + from, unit + from, run.len()));
        }
        from += run.len() + 1;
    }
    out
}

/// `ranges` of `text`, and what is between two of them in the source of an
/// image.
fn glue(ranges: Ranges, text: &[u16]) -> Ranges {
    if ranges.len() < 2 {
        return ranges;
    }
    let text = String::from_utf16_lossy(text);
    names::glued(ranges, |from, to| inside_image(&text, from, to))
}

/// The names in `l`'s deleted text, where they are in it, and in `o`'s of
/// each unit both delete.
fn both_named(l: &ChangeSet, o: &ChangeSet, rewrites: &[(usize, usize, usize)]) -> Vec<(Named, Named)> {
    let mut out = Vec::new();
    if l.names.gone.is_empty() || o.names.gone.is_empty() {
        return out;
    }
    let spared: Ranges = rewrites.iter().map(|r| (r.0, r.1)).collect();
    for (here, there, len) in l.deleted_with(o) {
        for (from, to) in without(&[(here, here + len)], &spared) {
            for own in names::slice(&l.names.gone, from, to) {
                let at = there + from - here + own.at;
                for theirs in names::slice(&o.names.gone, at, at + own.len) {
                    let own = Named {
                        unit: own.unit + theirs.at,
                        at: from + own.at + theirs.at,
                        len: theirs.len,
                        ..own
                    };
                    out.push((own, theirs));
                }
            }
        }
    }
    out
}

/// Two changes to one document, each as it is after the other.
pub(crate) struct Met {
    pub ours: ChangeSet,
    pub theirs: ChangeSet,
    /// What of the text `ours` put back the other did too, as ranges in what
    /// it used to insert.
    pub same: Option<Ranges>,
}

/// `l` after `o` and `o` after `l`, where `o` counts as first. Text both put
/// back is there once, and text they put in one place goes in the order it
/// had, as far as `dead` knows it.
pub(crate) fn meet(l: &ChangeSet, o: &ChangeSet, dead: &Dead) -> Met {
    let (here, there) = put_back_by_both(l, o);
    if here.is_empty() {
        let (ours, theirs) = meet_apart(l, o, dead);
        return Met {
            ours,
            theirs,
            same: None,
        };
    }
    let (both, l_rest) = l.split_off(&here);
    let (too, o_rest) = o.split_off(&there);
    // The same text in the same place: it stays, and what names a place
    // inside it goes on doing so.
    if both == too {
        let (ours, theirs) = meet_apart(&l_rest, &o_rest, dead);
        return Met {
            ours,
            theirs,
            same: Some(here),
        };
    }
    let (less, drop) = l.without_inserted(&here);
    let (ours, theirs) = meet_apart(&less, o, dead);
    Met {
        ours,
        theirs: drop.compose(&theirs),
        same: Some(here),
    }
}

fn meet_apart(l: &ChangeSet, o: &ChangeSet, dead: &Dead) -> (ChangeSet, ChangeSet) {
    match order_at(l, o, dead) {
        None | Some((_, Order::TheirsFirst)) if placed(l, o, dead) => {
            (l.map(o, false), o.map(l, true))
        }
        None | Some((_, Order::TheirsFirst)) => l.meet(o),
        Some((at, Order::SplitTheirs(before))) => {
            let (first, rest) = split_insert(o, at.1, before);
            let (ours, theirs) = meet_apart(l, &first, dead);
            let after = rest.map(&ours, false);
            (ours.map(&rest, true), theirs.compose(&after))
        }
        Some((at, Order::SplitOurs(before))) => {
            let (first, rest) = split_insert(l, at.0, before);
            let (ours, theirs) = meet_apart(&first, o, dead);
            let (after, theirs) = meet_apart(&rest, &theirs, dead);
            (ours.compose(&after), theirs)
        }
    }
}

/// The deleted text both put back, as ranges in what each inserts.
fn put_back_by_both(l: &ChangeSet, o: &ChangeSet) -> (Ranges, Ranges) {
    let found = names::common(&l.names.back, &o.names.back);
    if found.is_empty() {
        return Default::default();
    }
    let (ours, theirs) = (l.inserted_text(), o.inserted_text());
    let same: Vec<_> = found
        .into_iter()
        .filter(|&(here, there, len)| {
            let there = theirs.get(there..there + len);
            whole_chars(&ours, here, here + len) && there == ours.get(here..here + len)
        })
        .collect();
    let here = same.iter().map(|&(here, _, len)| (here, here + len)).collect();
    let there = same.iter().map(|&(_, there, len)| (there, there + len)).collect();
    let end = Ranges::new;
    (
        glue(union(here, end()), &ours),
        glue(union(there, end()), &theirs),
    )
}

/// What of the text `l` deletes `o` took away too. An image `o` only gave
/// another address, alt text or size (`rewrites`, see
/// [`ChangeSet::rewrites_in_deleted_images`]) is still there to bring back.
pub(crate) fn gone_with(l: &ChangeSet, o: &ChangeSet, rewrites: &[(usize, usize, usize)]) -> Ranges {
    let spared: Ranges = rewrites.iter().map(|r| (r.0, r.1)).collect();
    without(&l.deleted_by_both(o), &spared)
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

/// The steps of `b`, by `peer`, each with its place among them. What it moves is
/// a part of its own if that matters to `a`.
fn parts_for(a: &[Step], moved: &[Vec<Moved>], b: &[Step], peer: AuthorId) -> Vec<(usize, Part)> {
    let runs = if a.is_empty() { Vec::new() } else { moves::runs(b) };
    if moves::few(&runs) && moves::concern(a, moved, b, &runs) {
        // A move says who wrote the text.
        let by_peer = |step: &Step| match step {
            Step::Replace(cs) => Step::Replace(cs.clone().with_insert_author(peer)),
            style => style.clone(),
        };
        let (parts, runs) = moves::whole(b.iter().map(by_peer).collect(), runs);
        if moves::concern(a, moved, b, &runs) {
            return parts;
        }
    }
    b.iter().cloned().map(Part::Step).enumerate().collect()
}

/// Units of moved text that a peer typed into it have their numbers from here
/// on, past any that the text had when it was moved.
const RIDERS: usize = 1 << 29;

/// Text a peer typed into text that a step of ours takes out to put in somewhere
/// else. It stands in the middle of that text and goes where that goes. What it
/// stood in is gone, and in a table it would get a cell of its own.
struct Rider {
    /// The peer's insert.
    text: ChangeSet,
    /// Which moved text, the unit it stands behind, and what its first unit is
    /// called as a part of that text.
    id: u64,
    behind: usize,
    unit: usize,
    /// The step of ours that takes it out.
    taken: By,
}

impl Rider {
    /// What `theirs`, by `peer`, types into the text `moved` of what `ours` deletes, if it does
    /// nothing else and one of the steps after it, whose moved text is `later`,
    /// puts that text in. And where in all that `ours` deletes.
    fn of(
        ours: &ChangeSet,
        moved: &[Moved],
        (theirs, peer): (&ChangeSet, AuthorId),
        later: &[Vec<Moved>],
        taken: By,
    ) -> Option<(Rider, usize)> {
        let deletes = |s: &Section| matches!(s, Section::Replace { del_len_u16, .. } if *del_len_u16 > 0);
        if moved.is_empty() || inserts(ours) || theirs.names.among_dead() || theirs.sections.iter().any(deletes) {
            return None;
        }
        let gap = insertion_point(theirs)?;
        if !swallows(ours, gap) {
            return None;
        }
        let at = deleted_pieces(ours, gap - 1, gap).first()?.1;
        let ends = |m: &&Moved| m.at < at && at <= m.at + m.len;
        let before = moved.iter().find(ends)?;
        moved.iter().find(|m| m.id == before.id && m.at <= at && at < m.at + m.len)?;
        let behind = before.unit + at - 1 - before.at;
        let has = |m: &Moved| m.id == before.id && (m.unit..m.unit + m.len).contains(&behind);
        later.iter().flatten().find(|m| has(m))?;
        let known = moved.iter().chain(later.iter().flatten()).filter(|m| m.id == before.id);
        let unit = known.map(|m| m.unit + m.len).fold(RIDERS, usize::max);
        Some((Rider { text: theirs.clone().with_insert_author(peer), id: before.id, behind, unit, taken }, at))
    }

    fn len(&self) -> usize {
        inserted_len(&self.text)
    }

    /// Where it goes in a text of which `moved` is on the move.
    fn place(&self, moved: &[Moved]) -> Option<usize> {
        let has = |m: &&Moved| m.id == self.id && (m.unit..m.unit + m.len).contains(&self.behind);
        moved.iter().find(has).map(|m| m.at + self.behind - m.unit + 1)
    }

    fn moved(&self, at: usize) -> Moved {
        Moved { id: self.id, unit: self.unit, at, len: self.len() }
    }

    fn named(&self, at: usize) -> Named {
        Named::new(self.taken, self.unit, at, self.len())
    }
}

/// `moved` of a text that gets `len` more units at `at`.
fn make_room(moved: &mut Vec<Moved>, at: usize, len: usize) {
    let mut out = Vec::with_capacity(moved.len() + 2);
    for m in moved.drain(..) {
        if m.at >= at {
            out.push(Moved { at: m.at + len, ..m });
        } else if m.at + m.len > at {
            let n = at - m.at;
            out.push(Moved { len: n, ..m.clone() });
            out.push(Moved { unit: m.unit + n, at: at + len, len: m.len - n, ..m });
        } else {
            out.push(m);
        }
    }
    *moved = out;
}

/// `ranges` without the parts in `cuts`, all of one text.
pub(crate) fn without(ranges: &[(usize, usize)], cuts: &[(usize, usize)]) -> Ranges {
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

/// The step of ours that a peer's step repeated.
struct Repeated {
    /// Which of the `Replace` steps.
    nth: usize,
    /// Its place among those the peer's step has passed.
    at: usize,
    len_after: usize,
}

/// Whether `l` takes back the step `b` repeated, whose inserted text is then
/// all it deletes and `b`'s base what it leaves.
fn undone(repeated: &Option<Repeated>, undoes: Option<usize>, l: &ChangeSet, b: &Step) -> bool {
    let (Some(first), Some(earlier), Step::Replace(b)) = (repeated, undoes, b) else {
        return false;
    };
    first.nth == earlier && l.len_before() == first.len_after && l.len_after() == b.len_before()
}

fn unchanged(len: usize) -> Step {
    let sections = if len == 0 { vec![] } else { vec![Section::Retain(len)] };
    Step::Replace(sections.into())
}

pub(crate) fn text_change(step: &Step) -> Option<&ChangeSet> {
    match step {
        Step::Replace(cs) => Some(cs),
        _ => None,
    }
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

/// Whether `dead` knows how text goes that `l` and `o` both put in one place.
fn placed(l: &ChangeSet, o: &ChangeSet, dead: &Dead) -> bool {
    if !l.names.among_dead() || !o.names.among_dead() {
        return false;
    }
    let theirs = put_in(o);
    put_in(l).iter().any(|ours| {
        let mut there = theirs.iter().filter(|theirs| theirs.at == ours.at);
        there.any(|theirs| dead.order(ours.of(), theirs.of()).is_some())
    })
}

/// Where `l` and `o` put text in one place, the section of each that does and
/// how the two texts go together, if `dead` knows better than that `o`'s is
/// first. One place at a time: with the text split there, what is left has no
/// such place or a next one.
///
/// Text put in place of other text is before that in a change, and the other
/// side's may have come to stand behind it. What then belongs behind the other's
/// is split off too.
pub(crate) fn order_at(
    l: &ChangeSet,
    o: &ChangeSet,
    dead: &Dead,
) -> Option<((usize, usize), Order)> {
    if !l.names.among_dead() || !o.names.among_dead() {
        return None;
    }
    let theirs = put_in(o);
    put_in(l).into_iter().find_map(|ours| {
        theirs.iter().find_map(|theirs| {
            let one_place = theirs.at == ours.at;
            if !one_place && theirs.at != ours.end && ours.at != theirs.end {
                return None;
            }
            let order = match dead.order(ours.of(), theirs.of())? {
                Order::TheirsFirst if one_place || theirs.at != ours.end => return None,
                Order::TheirsFirst => Order::SplitOurs(0),
                order if one_place => order,
                order @ Order::SplitOurs(_) if theirs.at == ours.end => order,
                order @ Order::SplitTheirs(_) if ours.at == theirs.end => order,
                _ => return None,
            };
            let (text, at) = match order {
                Order::SplitOurs(at) => (ours.text, at),
                Order::SplitTheirs(at) => (theirs.text, at),
                Order::TheirsFirst => return None,
            };
            let text: Vec<u16> = text.encode_utf16().collect();
            let splits = at < text.len() && !(at == 0 && one_place && matches!(order, Order::SplitOurs(_)));
            let whole = splits && (at == 0 || whole_chars(&text, 0, at));
            whole.then_some(((ours.section, theirs.section), order))
        })
    })
}

/// Text a section of a change inserts.
struct PutIn<'a> {
    section: usize,
    at: usize,
    /// Behind what the section deletes.
    end: usize,
    text: &'a str,
    names: Vec<Named>,
    stood: Vec<Stood>,
}

impl PutIn<'_> {
    fn of(&self) -> Text<'_> {
        Text {
            names: &self.names,
            stood: &self.stood,
        }
    }
}

fn put_in(cs: &ChangeSet) -> Vec<PutIn<'_>> {
    let (mut at, mut ins_at) = (0usize, 0usize);
    let mut out = Vec::new();
    for (section, s) in cs.sections.iter().enumerate() {
        match s {
            Section::Retain(n) => at += n,
            Section::Replace {
                insert: text,
                ins_len_u16,
                del_len_u16,
                ..
            } => {
                let end = at + del_len_u16;
                if *ins_len_u16 > 0 {
                    let names = names::slice(&cs.names.back, ins_at, ins_at + ins_len_u16);
                    let stood = names::slice_stood(&cs.names.stood, ins_at, ins_at + ins_len_u16);
                    out.push(PutIn { section, at, end, text, names, stood });
                }
                at = end;
                ins_at += ins_len_u16;
            }
        }
    }
    out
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
    let at = ChangeSet::from(first.sections[..=section].to_vec()).len_after();
    let mut rest = ChangeSet::replace(first.len_after(), at, at, &rest_text.0);
    for s in &mut rest.sections {
        if let Section::Replace { insert_spans, .. } = s {
            *insert_spans = rest_text.1.clone();
        }
    }
    let whole = |s: &Section| match s {
        Section::Retain(_) => 0,
        Section::Replace { ins_len_u16, .. } => *ins_len_u16,
    };
    let from = cs.sections[..section].iter().map(whole).sum::<usize>() + before;
    let to = from + rest_text.0.encode_utf16().count();
    rest.names.back = names::slice(&cs.names.back, from, to);
    rest.names.stood = names::slice_stood(&cs.names.stood, from, to);
    first.names.back = names::take_out(&cs.names.back, &[(from, to)]);
    first.names.stood = names::take_out_stood(&cs.names.stood, &[(from, to)]);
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
