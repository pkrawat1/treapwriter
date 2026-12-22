//! `Step` — the v0.2 unit of change. Replaces the bare `ChangeSet` everywhere a
//! change travels (history, collab batches, wire).
//!
//! Two shapes:
//! - `Replace(ChangeSet)` — text/authorship edit, existing semantics unchanged.
//! - `Mark { from, to, mark, on, prev }` — set/clear ONE mark bit over a live
//!   range, leaving authors and other bits alone. `prev` captures that bit's
//!   runs over `[from, to)` at apply time so the step can be inverted exactly.
//!
//! Marks on *inserted* text do not ride inside a `Replace` (the `ChangeSet` wire
//! stays byte-for-byte v0.1): the `Editor` emits follow-up `Mark` steps for an
//! insert's resolved marks, so every bit of mark information travels as a `Mark`
//! step and converges deterministically under rebasing.

use serde::{Deserialize, Serialize};

use crate::block::BlockKind;
use crate::change::{ChangeSet, Section};

/// One collaborative step.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    /// A text + authorship edit.
    Replace(ChangeSet),
    /// Toggle a single mark bit over a live range.
    Mark {
        from: usize,
        to: usize,
        /// Exactly one bit of [`crate::marks::Marks::BITS`].
        mark: u8,
        /// Set the bit (`true`) or clear it (`false`).
        on: bool,
        /// The bit's runs over `[from, to)` before this step applied — restored
        /// on invert. Each `(len, bit_set)` covers consecutive live units.
        prev: Vec<(usize, bool)>,
    },
    /// Set one block's kind. `open_pos` names the block by its open-token
    /// flat position (see [`crate::block_tree::BlockTree`]). Riding a real
    /// character through `Replace` (as a point map, see
    /// [`map_char_over_replace`]) is what makes this converge under
    /// concurrent block splits/joins — the same mechanism that makes `Mark`
    /// converge. `prev` is the single prior kind, for local invert.
    Block {
        open_pos: usize,
        kind: BlockKind,
        prev: BlockKind,
    },
    /// Set (`Some`) or remove (`None`) one attribute of one block (see
    /// [`crate::block::attr`]). Rides the open token exactly like `Block`,
    /// so it converges the same way; one key per step keeps concurrent
    /// changes to different keys of a block from overwriting each other.
    /// `prev` is the key's prior value, for local invert.
    BlockAttr {
        open_pos: usize,
        key: String,
        value: Option<String>,
        prev: Option<String>,
    },
    /// Set (`Some`) or remove (`None`) one valued inline mark (see
    /// [`crate::marks::attr`]) over a live range. Maps exactly like `Mark`:
    /// it shrinks over deletions, splits around foreign insertions, and one
    /// key resolves last-writer-wins by server order. `prev` is the key's
    /// runs over `[from, to)` before the step, so undo restores exactly.
    ///
    /// Unlike `Mark`'s `on`, a value cannot be flipped, so a `MarkAttr` is
    /// its own inverse record: an undo entry restores `prev` and a redo
    /// entry re-applies `value`, which one depending on the stack it sits on.
    MarkAttr {
        from: usize,
        to: usize,
        key: String,
        value: Option<String>,
        prev: Vec<(usize, Option<String>)>,
    },
}

impl Step {
    /// True if this step changes nothing.
    pub fn is_empty(&self) -> bool {
        match self {
            Step::Replace(cs) => cs.is_empty(),
            Step::Mark { from, to, .. } | Step::MarkAttr { from, to, .. } => from >= to,
            // A Block always targets exactly one line.
            Step::Block { .. } | Step::BlockAttr { .. } => false,
        }
    }

    /// The inverse step. For a `Replace` this is `ChangeSet::invert` (the caller
    /// still fills insert authorship for a forward change). For a `Mark`, the
    /// inverse restores `prev`: it carries the same `prev` runs with `on` flipped
    /// (so change-log previews read `-bold` for an undone `+bold`); the `Editor`
    /// applies an undo-side `Mark` by re-establishing `prev`.
    pub fn invert(&self) -> Step {
        match self {
            Step::Replace(cs) => Step::Replace(cs.invert()),
            Step::Mark {
                from,
                to,
                mark,
                on,
                prev,
            } => Step::Mark {
                from: *from,
                to: *to,
                mark: *mark,
                on: !on,
                prev: prev.clone(),
            },
            // Both directions are single kinds now, so invert is a plain swap.
            Step::Block {
                open_pos,
                kind,
                prev,
            } => Step::Block {
                open_pos: *open_pos,
                kind: *prev,
                prev: *kind,
            },
            Step::BlockAttr {
                open_pos,
                key,
                value,
                prev,
            } => Step::BlockAttr {
                open_pos: *open_pos,
                key: key.clone(),
                value: prev.clone(),
                prev: value.clone(),
            },
            Step::MarkAttr { .. } => self.clone(),
        }
    }

    /// Map `self` to apply after `over` (both over the same base). Returns a
    /// *list* because a `Mark` over a `Replace` can split around foreign
    /// insertions. `before` is the insertion tie-break for `Replace`/`Replace`
    /// (see [`ChangeSet::map`]); it is irrelevant to the other combinations.
    ///
    /// - `Replace` over `Replace` → mapped `ChangeSet` (one step).
    /// - `Replace` over `Mark`    → clone (a mark never moves text).
    /// - `Mark` over `Mark`       → clone (marks do not shift positions).
    /// - `Mark` over `Replace`    → range remapped: shrinks over deletions,
    ///   splits around insertions (foreign text is never restyled), `prev`
    ///   sliced per surviving segment; a fully-annihilated range drops out.
    /// - `Block` over `Replace` → `open_pos` remapped as a *point* (see
    ///   [`map_char_over_replace`]); drops if that open token was deleted.
    /// - `Block` over `Block` targeting the same slot → same overlap handling
    ///   as `Mark`/`Mark` (see [`map_block_over_block`]): a "set" doesn't
    ///   commute the way a `Replace` does, so this drop is what keeps a
    ///   client's own pending Block step from being clobbered by a same-slot
    ///   remote one before it confirms.
    /// - `Block` over `Mark`, `Mark` over `Block` → clone (orthogonal fields
    ///   of the same node; neither moves text nor conflicts with the other).
    /// - `BlockAttr` maps like `Block`, its same-slot rule keyed by open
    ///   token and attribute key; every other pairing with it is a clone.
    /// - `MarkAttr` maps like `Mark`, its overlap rule keyed by attribute
    ///   key; every other pairing with it is a clone.
    pub fn map(&self, over: &Step, before: bool) -> Vec<Step> {
        match (self, over) {
            (Step::Replace(a), Step::Replace(b)) => vec![Step::Replace(a.map(b, before))],
            (
                Step::Mark {
                    from,
                    to,
                    mark,
                    on,
                    prev,
                },
                Step::Replace(b),
            ) => map_range_over_replace(*from, *to, prev, false, b)
                .into_iter()
                .map(|(from, to, prev)| Step::Mark {
                    from,
                    to,
                    mark: *mark,
                    on: *on,
                    prev,
                })
                .collect(),
            (
                Step::Mark {
                    from,
                    to,
                    mark,
                    on,
                    prev,
                },
                Step::Mark {
                    from: ofrom,
                    to: oto,
                    mark: omark,
                    ..
                },
            ) => map_mark_over_mark(*from, *to, *mark, *on, prev, *ofrom, *oto, *omark, before),
            (
                Step::Block {
                    open_pos,
                    kind,
                    prev,
                },
                Step::Replace(b),
            ) => match map_char_over_replace(*open_pos, b) {
                Some(np) => vec![Step::Block {
                    open_pos: np,
                    kind: *kind,
                    prev: *prev,
                }],
                None => vec![],
            },
            (
                Step::Block {
                    open_pos,
                    kind,
                    prev,
                },
                Step::Block {
                    open_pos: oopen_pos,
                    ..
                },
            ) => map_block_over_block(*open_pos, *kind, *prev, *oopen_pos, before),
            (Step::BlockAttr { open_pos, .. }, Step::Replace(b)) => {
                match map_char_over_replace(*open_pos, b) {
                    Some(np) => {
                        let mut s = self.clone();
                        if let Step::BlockAttr { open_pos, .. } = &mut s {
                            *open_pos = np;
                        }
                        vec![s]
                    }
                    None => vec![],
                }
            }
            (
                Step::MarkAttr {
                    from,
                    to,
                    key,
                    value,
                    prev,
                },
                Step::Replace(b),
            ) => map_range_over_replace(*from, *to, prev, None, b)
                .into_iter()
                .map(|(from, to, prev)| Step::MarkAttr {
                    from,
                    to,
                    key: key.clone(),
                    value: value.clone(),
                    prev,
                })
                .collect(),
            // Same last-writer-wins rule as `map_mark_over_mark`, per key.
            (
                Step::MarkAttr {
                    from,
                    to,
                    key,
                    value,
                    prev,
                },
                Step::MarkAttr {
                    from: ofrom,
                    to: oto,
                    key: okey,
                    ..
                },
            ) if before && key == okey => subtract_range(*from, *to, *ofrom, *oto)
                .into_iter()
                .map(|(s, e)| Step::MarkAttr {
                    from: s,
                    to: e,
                    key: key.clone(),
                    value: value.clone(),
                    prev: slice_runs(prev, s - from, e - from, None),
                })
                .collect(),
            // Same last-writer-wins rule as `map_block_over_block`, per key.
            (
                Step::BlockAttr { open_pos, key, .. },
                Step::BlockAttr {
                    open_pos: oopen_pos,
                    key: okey,
                    ..
                },
            ) if before && open_pos == oopen_pos && key == okey => vec![],
            // `over` moves no text → self's positions are unchanged.
            (_, Step::Mark { .. })
            | (_, Step::Block { .. })
            | (_, Step::BlockAttr { .. })
            | (_, Step::MarkAttr { .. }) => vec![self.clone()],
        }
    }
}

/// Map a single character position `p` through a concurrent `Replace`,
/// treating `p` as a *point naming that character* rather than a gap: a
/// `Retain` carries it through 1:1; a `Replace` that deletes it drops it
/// (`None`); a `Replace` that only inserts (at or before `p`) shifts `p` right
/// by the insert without ever "capturing" it, since insertions can't contain a
/// pre-existing character. This is what lets a kinded newline survive a
/// concurrent split/edit elsewhere on its line and land on the correct new
/// position — the same character, wherever it now sits.
fn map_char_over_replace(p: usize, over: &ChangeSet) -> Option<usize> {
    let mut old_pos = 0usize;
    let mut new_pos = 0usize;
    for section in &over.sections {
        match section {
            Section::Retain(n) => {
                if p < old_pos + n {
                    return Some(new_pos + (p - old_pos));
                }
                old_pos += n;
                new_pos += n;
            }
            Section::Replace {
                del_len_u16,
                ins_len_u16,
                ..
            } => {
                if p < old_pos + del_len_u16 {
                    return None; // p's character was deleted.
                }
                old_pos += del_len_u16;
                new_pos += ins_len_u16;
            }
        }
    }
    None // p >= len_before: no such character.
}

/// Map a `Block` over a concurrent `Block`. Different targets, or the
/// `before == false` direction (self keeps its value) -> clone. In the
/// `before == true` direction — computing what the *incoming* step becomes
/// once a pending same-target change is accounted for, exactly what
/// `collab_receive` applies to the local doc — self is dropped when `at`
/// matches, so the pending change's value isn't clobbered before it confirms.
///
/// This mirrors [`map_mark_over_mark`]'s overlap handling, and for the same
/// reason: a uniform "set" is not a true OT transform (unlike `Replace`,
/// which composes so that local-then-remote and remote-then-local-rebased
/// always agree). Without this drop, a client's own unconfirmed Block step
/// and a same-target remote Block step would apply in whatever order they
/// happen to arrive locally, and the client's `own == true` batch-confirm
/// path — which trusts the doc already reflects its own step and never
/// re-applies it — would leave that client's doc showing the wrong one.
fn map_block_over_block(
    open_pos: usize,
    kind: BlockKind,
    prev: BlockKind,
    other_open_pos: usize,
    before: bool,
) -> Vec<Step> {
    if before && open_pos == other_open_pos {
        vec![]
    } else {
        vec![Step::Block {
            open_pos,
            kind,
            prev,
        }]
    }
}

/// Map a `Mark` over a concurrent `Mark`. Different bit, non-overlapping, or the
/// `before == false` direction (self keeps its value) -> clone. In the
/// `before == true` direction — the commuting partner, i.e. the step that will be
/// applied on top of a doc already carrying the other same-bit toggle — self is
/// dropped on the overlap so the already-applied toggle wins there. Since the
/// remote (authority) is always mapped with `before == true` over the local
/// unconfirmed, the local (later in server order) wins same-bit conflicts —
/// deterministic across all clients.
#[allow(clippy::too_many_arguments)]
fn map_mark_over_mark(
    from: usize,
    to: usize,
    mark: u8,
    on: bool,
    prev: &[(usize, bool)],
    ofrom: usize,
    oto: usize,
    omark: u8,
    before: bool,
) -> Vec<Step> {
    if !before || mark != omark {
        return vec![Step::Mark {
            from,
            to,
            mark,
            on,
            prev: prev.to_vec(),
        }];
    }
    subtract_range(from, to, ofrom, oto)
        .into_iter()
        .map(|(s, e)| Step::Mark {
            from: s,
            to: e,
            mark,
            on,
            prev: slice_runs(prev, s - from, e - from, false),
        })
        .collect()
}

/// `[from, to)` minus `[ofrom, oto)`: the 0 to 2 non-empty pieces left.
fn subtract_range(from: usize, to: usize, ofrom: usize, oto: usize) -> Vec<(usize, usize)> {
    let overlap_s = from.max(ofrom);
    let overlap_e = to.min(oto);
    if overlap_s >= overlap_e {
        return if from < to { vec![(from, to)] } else { vec![] };
    }
    [(from, overlap_s), (overlap_e, to)]
        .into_iter()
        .filter(|(s, e)| s < e)
        .collect()
}

/// Map `step` to apply after the successive list `overs` (each is authority in
/// turn). Returns a list because a `Mark` can split over a `Replace`.
pub fn map_over_list(step: Step, overs: &[Step], before: bool) -> Vec<Step> {
    let mut cur = vec![step];
    for o in overs {
        let mut next = Vec::new();
        for s in &cur {
            next.extend(s.map(o, before));
        }
        cur = next;
    }
    cur
}

/// Rebase a successive `list` over one concurrent `over`. Returns `(list', over')`
/// where `list'` applies after `over` (tie-break `list_before`) and `over'`
/// applies after the whole `list`. `over_cur` stays homogeneous (a single source
/// step maps to either one `Replace` or a set of `Mark`s), so no inner ladder is
/// needed as it passes the list.
pub fn rebase_list_over_single(
    list: &[Step],
    over: &Step,
    list_before: bool,
) -> (Vec<Step>, Vec<Step>) {
    let mut over_cur = vec![over.clone()];
    let mut list_out = Vec::with_capacity(list.len());
    for l in list {
        let l_mapped = map_over_list(l.clone(), &over_cur, list_before);
        let mut next_over = Vec::new();
        for o in &over_cur {
            next_over.extend(o.map(l, !list_before)); // l is authority for over
        }
        over_cur = next_over;
        list_out.extend(l_mapped);
    }
    (list_out, over_cur)
}

/// Rebase two successive step-lists sharing a base. Returns `(a', b')`: `a'`
/// applies after `b`, `b'` applies after `a`. `a_before` is `a`'s insertion
/// tie-break against `b` (collab: local=`a`, authority=`b`, so `false`).
pub fn rebase_lists(a: &[Step], b: &[Step], a_before: bool) -> (Vec<Step>, Vec<Step>) {
    let mut a_cur = a.to_vec();
    let mut b_out = Vec::with_capacity(b.len());
    for b_step in b {
        let (a_next, b_mapped) = rebase_list_over_single(&a_cur, b_step, a_before);
        a_cur = a_next;
        b_out.extend(b_mapped);
    }
    (a_cur, b_out)
}

/// Ascending `(start, end)` ranges in a text.
type Ranges = Vec<(usize, usize)>;

/// For each `Replace` of a rebased list, in order: the parts of its deleted
/// text the other list deleted as well, as ascending ranges in that text as
/// it was before the rebase, every section's laid end to end.
pub type DoubleDeletes = Vec<Ranges>;

/// [`rebase_lists`] that also says what both lists deleted. A rebased
/// `Replace` only shows that it deletes less than it did; an undo entry
/// that re-inserts the text needs to know which part a peer's undo now
/// owns (see [`crate::history`]).
///
/// `inverses` pairs a `Replace` of `a` with the earlier one it undoes or
/// redoes, both counted among `a`'s `Replace` steps: its inserted text is
/// the earlier step's deleted text, put back. Where `b` deleted that text
/// too, the pair is not the nothing it looks like. Mapped as plain steps
/// the earlier one shrinks to what `b` left and the later one puts all of
/// it back, as new text `b`'s author never deleted, and their undo then
/// brings a second copy. So the later step puts back only what the earlier
/// one still deletes, and `b`'s delete of the rest moves onto the copy this
/// side already put back.
pub fn rebase_lists_cuts(
    a: &[Step],
    b: &[Step],
    a_before: bool,
    inverses: &[(usize, usize)],
) -> (Vec<Step>, Vec<Step>, DoubleDeletes) {
    let replaces = a.iter().filter(|s| matches!(s, Step::Replace(_))).count();
    let mut undoes: Vec<Option<usize>> = vec![None; if inverses.is_empty() { 0 } else { replaces }];
    for &(later, earlier) in inverses {
        if earlier < later && later < replaces {
            undoes[later] = Some(earlier);
        }
    }
    // Per `Replace` that lost any: the length of its deleted text and the
    // ranges of it the step still deletes, which laid end to end are the
    // deleted text of its current form.
    let mut kept: Vec<Option<(usize, Ranges)>> = vec![None; replaces];
    // What the `b` step in hand deleted of each `Replace` it has passed.
    let mut passed: Vec<(usize, Ranges)> = Vec::new();
    let mut a_cur = a.to_vec();
    let mut b_out = Vec::with_capacity(b.len());
    for b_step in b {
        passed.clear();
        // One source step stays one `Replace` or a set of `Mark`s as it
        // passes the list, so no inner ladder is needed.
        let mut over_cur = vec![b_step.clone()];
        let mut a_next = Vec::with_capacity(a_cur.len());
        let mut ordinal = 0usize;
        for l in &a_cur {
            if let (Step::Replace(l_cs), [Step::Replace(o_cs)]) = (l, over_cur.as_slice()) {
                let cut = undoes
                    .get(ordinal)
                    .copied()
                    .flatten()
                    .and_then(|earlier| passed.iter().find(|(i, _)| *i == earlier))
                    .map(|(_, cut)| cut.clone());
                let both = l_cs.deleted_by_both(o_cs);
                if !both.is_empty() {
                    let (_, left) = kept[ordinal].get_or_insert_with(|| {
                        let total = deleted_len(l_cs);
                        (total, vec![(0, total)])
                    });
                    *left = without_ranges(left, &both);
                    passed.push((ordinal, both));
                }
                ordinal += 1;
                if let Some(cut) = cut {
                    let (less, again) = l_cs.without_inserted(&cut);
                    a_next.push(Step::Replace(less.map(o_cs, a_before)));
                    // Over the document `l` left: the text it should not
                    // have put back goes, then `b` as after the smaller `l`.
                    let after = again.compose(&o_cs.map(&less, !a_before));
                    over_cur = vec![Step::Replace(after)];
                    continue;
                }
            } else if matches!(l, Step::Replace(_)) {
                ordinal += 1;
            }
            let l_mapped = map_over_list(l.clone(), &over_cur, a_before);
            let mut next_over = Vec::new();
            for o in &over_cur {
                next_over.extend(o.map(l, !a_before)); // l is authority for over
            }
            over_cur = next_over;
            a_next.extend(l_mapped);
        }
        a_cur = a_next;
        b_out.extend(over_cur);
    }
    let cuts = kept
        .into_iter()
        .map(|k| {
            let Some((total, left)) = k else {
                return Vec::new();
            };
            let mut gone = Vec::new();
            let mut at = 0usize;
            for (from, to) in left {
                if from > at {
                    gone.push((at, from));
                }
                at = to;
            }
            if total > at {
                gone.push((at, total));
            }
            gone
        })
        .collect();
    (a_cur, b_out, cuts)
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

/// `kept` without `cuts`, where `cuts` are ascending ranges in the text
/// the `kept` ranges make laid end to end.
fn without_ranges(kept: &[(usize, usize)], cuts: &[(usize, usize)]) -> Vec<(usize, usize)> {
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

/// `(from, to, prev)`: one surviving piece of a mapped range step.
type Segment<T> = (usize, usize, Vec<(usize, T)>);

/// Remap a range step's `[from, to)` through a `Replace` change, returning
/// each surviving contiguous segment with its slice of `prev` (see
/// [`Step::map`]). `pad` fills `prev` where it was recorded short.
fn map_range_over_replace<T: Clone + PartialEq>(
    from: usize,
    to: usize,
    prev: &[(usize, T)],
    pad: T,
    over: &ChangeSet,
) -> Vec<Segment<T>> {
    let mut out = Vec::new();
    let mut old_pos = 0usize; // position in over's base doc
    let mut new_pos = 0usize; // position in over's result doc
    let mut seg_start: Option<usize> = None; // new-doc start of the open segment
    let mut seg_end = 0usize; // new-doc end (exclusive) of the open segment
    let mut seg_prev: Vec<(usize, T)> = Vec::new();

    macro_rules! close_segment {
        () => {
            if let Some(s) = seg_start.take() {
                if seg_end > s && !seg_prev.is_empty() {
                    out.push((s, seg_end, std::mem::take(&mut seg_prev)));
                } else {
                    seg_prev.clear();
                }
            }
        };
    }

    for section in &over.sections {
        match section {
            Section::Retain(n) => {
                // Old units [old_pos, old_pos+n) survive, mapping 1:1 to new.
                let block_s = old_pos;
                let block_e = old_pos + n;
                let s = block_s.max(from);
                let e = block_e.min(to);
                if s < e {
                    let ns = new_pos + (s - old_pos);
                    let ne = new_pos + (e - old_pos);
                    match seg_start {
                        Some(_) if seg_end == ns => {} // contiguous — extend
                        _ => {
                            close_segment!();
                            seg_start = Some(ns);
                        }
                    }
                    // prev slice for old offsets [s-from, e-from).
                    for (len, v) in slice_runs(prev, s - from, e - from, pad.clone()) {
                        push_run(&mut seg_prev, len, v);
                    }
                    seg_end = ne;
                }
                old_pos += n;
                new_pos += n;
            }
            Section::Replace {
                del_len_u16,
                ins_len_u16,
                ..
            } => {
                // A deletion breaks contiguity; the inserted (foreign) text must
                // never be restyled — either way, split the segment here.
                close_segment!();
                old_pos += del_len_u16;
                new_pos += ins_len_u16;
            }
        }
    }
    close_segment!();
    out
}

/// Slice a run list to `[start, end)`, coalesced; pads a missing tail with
/// `pad` (a range never styled falls outside recorded runs).
fn slice_runs<T: Clone + PartialEq>(
    runs: &[(usize, T)],
    start: usize,
    end: usize,
    pad: T,
) -> Vec<(usize, T)> {
    let mut out: Vec<(usize, T)> = Vec::new();
    if end <= start {
        return out;
    }
    let mut pos = 0usize;
    for (len, v) in runs {
        if pos >= end {
            break;
        }
        let s = pos.max(start);
        let e = (pos + len).min(end);
        if e > s {
            push_run(&mut out, e - s, v.clone());
        }
        pos += len;
    }
    if pos < end {
        push_run(&mut out, end - pos.max(start), pad);
    }
    out
}

fn push_run<T: PartialEq>(out: &mut Vec<(usize, T)>, len: usize, v: T) {
    if len == 0 {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last.1 == v {
            last.0 += len;
            return;
        }
    }
    out.push((len, v));
}

// ---------------------------------------------------------------------------
// serde wire: externally-tagged so a Replace payload is exactly the v0.1
// ChangeSet JSON under "replace", and a Mark under "mark".
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MarkWire {
    from: usize,
    to: usize,
    mark: u8,
    on: bool,
    prev: Vec<(usize, bool)>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BlockWire {
    open_pos: usize,
    kind: BlockKind,
    prev: BlockKind,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BlockAttrWire {
    open_pos: usize,
    key: String,
    value: Option<String>,
    prev: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MarkAttrWire {
    from: usize,
    to: usize,
    key: String,
    value: Option<String>,
    prev: Vec<(usize, Option<String>)>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum StepWire {
    Replace(ChangeSet),
    Mark(MarkWire),
    Block(BlockWire),
    BlockAttr(BlockAttrWire),
    MarkAttr(MarkAttrWire),
}

impl Serialize for Step {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let w = match self {
            Step::Replace(cs) => StepWire::Replace(cs.clone()),
            Step::Mark {
                from,
                to,
                mark,
                on,
                prev,
            } => StepWire::Mark(MarkWire {
                from: *from,
                to: *to,
                mark: *mark,
                on: *on,
                prev: prev.clone(),
            }),
            Step::Block {
                open_pos,
                kind,
                prev,
            } => StepWire::Block(BlockWire {
                open_pos: *open_pos,
                kind: *kind,
                prev: *prev,
            }),
            Step::BlockAttr {
                open_pos,
                key,
                value,
                prev,
            } => StepWire::BlockAttr(BlockAttrWire {
                open_pos: *open_pos,
                key: key.clone(),
                value: value.clone(),
                prev: prev.clone(),
            }),
            Step::MarkAttr {
                from,
                to,
                key,
                value,
                prev,
            } => StepWire::MarkAttr(MarkAttrWire {
                from: *from,
                to: *to,
                key: key.clone(),
                value: value.clone(),
                prev: prev.clone(),
            }),
        };
        w.serialize(s)
    }
}

impl<'de> Deserialize<'de> for Step {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(match StepWire::deserialize(d)? {
            StepWire::Replace(cs) => Step::Replace(cs),
            StepWire::Mark(m) => Step::Mark {
                from: m.from,
                to: m.to,
                mark: m.mark,
                on: m.on,
                prev: m.prev,
            },
            StepWire::Block(b) => Step::Block {
                open_pos: b.open_pos,
                kind: b.kind,
                prev: b.prev,
            },
            StepWire::BlockAttr(b) => Step::BlockAttr {
                open_pos: b.open_pos,
                key: b.key,
                value: b.value,
                prev: b.prev,
            },
            StepWire::MarkAttr(m) => Step::MarkAttr {
                from: m.from,
                to: m.to,
                key: m.key,
                value: m.value,
                prev: m.prev,
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::marks::Marks;

    #[test]
    fn mark_invert_flips_on_keeps_prev() {
        let s = Step::Mark {
            from: 2,
            to: 5,
            mark: Marks::BOLD,
            on: true,
            prev: vec![(1, false), (2, true)],
        };
        let inv = s.invert();
        if let Step::Mark {
            on,
            prev,
            from,
            to,
            mark,
        } = inv
        {
            assert!(!on);
            assert_eq!((from, to, mark), (2, 5, Marks::BOLD));
            assert_eq!(prev, vec![(1, false), (2, true)]);
        } else {
            panic!("expected Mark");
        }
    }

    #[test]
    fn replace_over_mark_is_clone() {
        let r = Step::Replace(ChangeSet::replace(5, 1, 2, "X"));
        let m = Step::Mark {
            from: 0,
            to: 3,
            mark: Marks::ITALIC,
            on: true,
            prev: vec![(3, false)],
        };
        assert_eq!(r.map(&m, false), vec![r.clone()]);
        assert_eq!(m.map(&m, false), vec![m.clone()]);
    }

    #[test]
    fn mark_over_replace_shrinks_on_deletion() {
        // over deletes [2,4) of a 6-unit doc; mark covers [1,5).
        let over = Step::Replace(ChangeSet::replace(6, 2, 4, ""));
        let m = Step::Mark {
            from: 1,
            to: 5,
            mark: Marks::BOLD,
            on: true,
            prev: vec![(4, false)],
        };
        let mapped = m.map(&over, false);
        // Surviving: old [1,2)->new[1,2) and old[4,5)->new[2,3); deletion breaks
        // contiguity, so two segments.
        assert_eq!(
            mapped,
            vec![
                Step::Mark {
                    from: 1,
                    to: 2,
                    mark: Marks::BOLD,
                    on: true,
                    prev: vec![(1, false)]
                },
                Step::Mark {
                    from: 2,
                    to: 3,
                    mark: Marks::BOLD,
                    on: true,
                    prev: vec![(1, false)]
                },
            ]
        );
    }

    #[test]
    fn mark_over_replace_splits_around_insertion() {
        // over inserts "XY" at 3 in a 6-unit doc; mark covers [1,5).
        let over = Step::Replace(ChangeSet::replace(6, 3, 3, "XY"));
        let m = Step::Mark {
            from: 1,
            to: 5,
            mark: Marks::BOLD,
            on: true,
            prev: vec![(4, true)],
        };
        let mapped = m.map(&over, false);
        // old[1,3)->new[1,3); insertion of 2 splits; old[3,5)->new[5,7).
        assert_eq!(
            mapped,
            vec![
                Step::Mark {
                    from: 1,
                    to: 3,
                    mark: Marks::BOLD,
                    on: true,
                    prev: vec![(2, true)]
                },
                Step::Mark {
                    from: 5,
                    to: 7,
                    mark: Marks::BOLD,
                    on: true,
                    prev: vec![(2, true)]
                },
            ]
        );
    }

    #[test]
    fn mark_over_replace_annihilated_drops() {
        let over = Step::Replace(ChangeSet::replace(6, 0, 6, ""));
        let m = Step::Mark {
            from: 1,
            to: 5,
            mark: Marks::BOLD,
            on: true,
            prev: vec![(4, false)],
        };
        assert!(m.map(&over, false).is_empty());
    }

    #[test]
    fn block_invert_swaps_kind_and_prev() {
        let s = Step::Block {
            open_pos: 4,
            kind: 2,
            prev: 0,
        };
        assert_eq!(
            s.invert(),
            Step::Block {
                open_pos: 4,
                kind: 0,
                prev: 2,
            }
        );
    }

    #[test]
    fn block_over_replace_shifts_with_a_preceding_insert() {
        // over inserts "XY" at 0 in a 6-unit doc; the Block targets the open
        // token that was at position 3 — it's the same character, now 2
        // units further right.
        let over = Step::Replace(ChangeSet::replace(6, 0, 0, "XY"));
        let b = Step::Block {
            open_pos: 3,
            kind: 1,
            prev: 0,
        };
        assert_eq!(
            b.map(&over, false),
            vec![Step::Block {
                open_pos: 5,
                kind: 1,
                prev: 0,
            }]
        );
    }

    #[test]
    fn block_over_replace_drops_when_open_token_deleted() {
        // over deletes [2,5) of a 6-unit doc, which swallows the open token at 3.
        let over = Step::Replace(ChangeSet::replace(6, 2, 5, ""));
        let b = Step::Block {
            open_pos: 3,
            kind: 1,
            prev: 0,
        };
        assert!(b.map(&over, false).is_empty());
    }

    #[test]
    fn block_over_block_same_target_drops_when_before() {
        // `before == true`: computing what a remote step becomes on top of a
        // pending same-target local one — the remote is dropped so it doesn't
        // clobber the local doc before the local step confirms (see
        // `map_block_over_block`'s doc comment for why this matters).
        let remote = Step::Block {
            open_pos: 0,
            kind: 2,
            prev: 0,
        };
        let local = Step::Block {
            open_pos: 0,
            kind: 10,
            prev: 0,
        };
        assert!(remote.map(&local, true).is_empty());
        // The other direction (local kept as-is so it can be resubmitted)
        // stays a clone.
        assert_eq!(remote.map(&local, false), vec![remote.clone()]);
    }

    #[test]
    fn block_over_block_different_target_is_clone() {
        let a = Step::Block {
            open_pos: 0,
            kind: 2,
            prev: 0,
        };
        let b = Step::Block {
            open_pos: 4,
            kind: 10,
            prev: 0,
        };
        assert_eq!(a.map(&b, true), vec![a.clone()]);
        assert_eq!(a.map(&b, false), vec![a]);
    }

    #[test]
    fn block_over_replace_survives_a_later_edit() {
        // over edits after the targeted open token (position 3) — unaffected.
        let over = Step::Replace(ChangeSet::replace(6, 4, 6, "Z"));
        let b = Step::Block {
            open_pos: 3,
            kind: 1,
            prev: 0,
        };
        assert_eq!(
            b.map(&over, false),
            vec![Step::Block {
                open_pos: 3,
                kind: 1,
                prev: 0,
            }]
        );
    }

    fn block_attr(open_pos: usize, key: &str, value: Option<&str>, prev: Option<&str>) -> Step {
        Step::BlockAttr {
            open_pos,
            key: key.into(),
            value: value.map(Into::into),
            prev: prev.map(Into::into),
        }
    }

    #[test]
    fn block_attr_invert_swaps_value_and_prev() {
        let s = block_attr(3, "align", Some("center"), None);
        assert_eq!(s.invert(), block_attr(3, "align", None, Some("center")));
        assert_eq!(s.invert().invert(), s);
        assert!(!s.is_empty());
    }

    #[test]
    fn block_attr_rides_its_open_token_over_replace() {
        let s = block_attr(3, "indent", Some("1"), None);
        let before = Step::Replace(ChangeSet::replace(6, 1, 1, "xy"));
        assert_eq!(
            s.map(&before, false),
            vec![block_attr(5, "indent", Some("1"), None)]
        );
        let kills = Step::Replace(ChangeSet::replace(6, 2, 4, ""));
        assert_eq!(s.map(&kills, false), vec![]);
    }

    #[test]
    fn block_attr_same_slot_and_key_drops_only_when_before() {
        let a = block_attr(3, "align", Some("left"), None);
        let same = block_attr(3, "align", Some("right"), None);
        let other_key = block_attr(3, "indent", Some("2"), None);
        let other_block = block_attr(4, "align", Some("right"), None);
        assert_eq!(a.map(&same, true), vec![]);
        assert_eq!(a.map(&same, false), vec![a.clone()]);
        assert_eq!(a.map(&other_key, true), vec![a.clone()]);
        assert_eq!(a.map(&other_block, true), vec![a.clone()]);
        let kind = Step::Block {
            open_pos: 3,
            kind: 9,
            prev: 0,
        };
        assert_eq!(a.map(&kind, true), vec![a.clone()]);
        assert_eq!(kind.map(&a, true), vec![kind.clone()]);
    }

    #[test]
    fn serde_block_attr_round_trip() {
        let step = block_attr(7, "checked", Some("true"), None);
        let json = serde_json::to_string(&step).unwrap();
        assert_eq!(
            json,
            r#"{"blockAttr":{"openPos":7,"key":"checked","value":"true","prev":null}}"#
        );
        let back: Step = serde_json::from_str(&json).unwrap();
        assert_eq!(back, step);
    }

    fn mark_attr(
        from: usize,
        to: usize,
        value: Option<&str>,
        prev: &[(usize, Option<&str>)],
    ) -> Step {
        Step::MarkAttr {
            from,
            to,
            key: "link".into(),
            value: value.map(Into::into),
            prev: prev.iter().map(|&(l, v)| (l, v.map(Into::into))).collect(),
        }
    }

    #[test]
    fn mark_attr_is_its_own_inverse_record() {
        let s = mark_attr(1, 4, Some("x"), &[(3, None)]);
        assert_eq!(s.invert(), s);
        assert!(mark_attr(2, 2, None, &[]).is_empty());
    }

    #[test]
    fn mark_attr_over_replace_splits_around_an_insert_and_slices_prev() {
        // "abcdef": link [1, 5) over prev [None, None, Some(y), Some(y)].
        let s = mark_attr(1, 5, Some("x"), &[(2, None), (2, Some("y"))]);
        let over = Step::Replace(ChangeSet::replace(6, 3, 3, "QQ"));
        assert_eq!(
            s.map(&over, false),
            vec![
                mark_attr(1, 3, Some("x"), &[(2, None)]),
                mark_attr(5, 7, Some("x"), &[(2, Some("y"))]),
            ]
        );
    }

    #[test]
    fn mark_attr_same_key_overlap_drops_only_when_before() {
        let a = mark_attr(0, 6, Some("x"), &[(6, None)]);
        let b = mark_attr(2, 4, Some("y"), &[(2, None)]);
        assert_eq!(
            a.map(&b, true),
            vec![
                mark_attr(0, 2, Some("x"), &[(2, None)]),
                mark_attr(4, 6, Some("x"), &[(2, None)]),
            ]
        );
        assert_eq!(a.map(&b, false), vec![a.clone()]);
        let mut other_key = b.clone();
        if let Step::MarkAttr { key, .. } = &mut other_key {
            *key = "color".into();
        }
        assert_eq!(a.map(&other_key, true), vec![a.clone()]);
        let bold = Step::Mark {
            from: 0,
            to: 6,
            mark: 1,
            on: true,
            prev: vec![(6, false)],
        };
        assert_eq!(a.map(&bold, true), vec![a.clone()]);
        assert_eq!(bold.map(&a, true), vec![bold.clone()]);
    }

    #[test]
    fn serde_mark_attr_round_trip() {
        let step = mark_attr(2, 5, Some("https://x"), &[(1, None), (2, Some("y"))]);
        let json = serde_json::to_string(&step).unwrap();
        assert_eq!(
            json,
            r#"{"markAttr":{"from":2,"to":5,"key":"link","value":"https://x","prev":[[1,null],[2,"y"]]}}"#
        );
        let back: Step = serde_json::from_str(&json).unwrap();
        assert_eq!(back, step);
    }

    #[test]
    fn serde_replace_is_plain_changeset() {
        let step = Step::Replace(ChangeSet::replace(3, 0, 0, "hi"));
        let json = serde_json::to_string(&step).unwrap();
        assert!(json.contains("\"replace\""));
        assert!(json.contains("\"sections\""));
        let back: Step = serde_json::from_str(&json).unwrap();
        assert_eq!(back, step);
    }

    #[test]
    fn serde_mark_round_trip() {
        let step = Step::Mark {
            from: 1,
            to: 4,
            mark: Marks::CODE,
            on: false,
            prev: vec![(2, true), (1, false)],
        };
        let json = serde_json::to_string(&step).unwrap();
        assert!(json.contains("\"mark\""));
        let back: Step = serde_json::from_str(&json).unwrap();
        assert_eq!(back, step);
    }

    #[test]
    fn serde_block_round_trip() {
        for step in [
            Step::Block {
                open_pos: 0,
                kind: 3,
                prev: 0,
            },
            Step::Block {
                open_pos: 7,
                kind: 0,
                prev: 3,
            },
        ] {
            let json = serde_json::to_string(&step).unwrap();
            assert!(json.contains("\"block\""));
            let back: Step = serde_json::from_str(&json).unwrap();
            assert_eq!(back, step);
        }
    }
}
