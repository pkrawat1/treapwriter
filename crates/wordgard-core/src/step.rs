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

/// Where a `Step::Block` targets: line 0's position-independent scalar (it has
/// no opening newline to ride), or a specific newline character by content
/// position (that line's opening `\n`, the one immediately before it).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlockAt {
    Line0,
    Newline(usize),
}

/// One collaborative step.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    /// A text + authorship edit.
    Replace(ChangeSet),
    /// Toggle a single mark bit over a live range.
    Mark {
        from: usize,
        to: usize,
        /// Exactly one bit (BOLD=1, ITALIC=2, UNDERLINE=4, CODE=8).
        mark: u8,
        /// Set the bit (`true`) or clear it (`false`).
        on: bool,
        /// The bit's runs over `[from, to)` before this step applied — restored
        /// on invert. Each `(len, bit_set)` covers consecutive live units.
        prev: Vec<(usize, bool)>,
    },
    /// Set one line's block kind. `at` names the line: `Line0` is the
    /// position-independent scalar, `Newline(p)` is the opening-newline
    /// character at content position `p`. Riding a real character through
    /// `Replace` (as a point map, see [`map_char_over_replace`]) is what makes
    /// this converge under concurrent line-splits — the same mechanism that
    /// makes `Mark` converge. `prev` is the single prior kind, for local invert.
    Block {
        at: BlockAt,
        kind: BlockKind,
        prev: BlockKind,
    },
}

impl Step {
    /// True if this step changes nothing.
    pub fn is_empty(&self) -> bool {
        match self {
            Step::Replace(cs) => cs.is_empty(),
            Step::Mark { from, to, .. } => from >= to,
            // A Block always targets exactly one line.
            Step::Block { .. } => false,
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
            Step::Block { at, kind, prev } => Step::Block {
                at: *at,
                kind: *prev,
                prev: *kind,
            },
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
    /// - `Block{Line0,..}` over `Replace`    → clone (position-independent).
    /// - `Block{Newline(p),..}` over `Replace` → `p` remapped as a *point*
    ///   (see [`map_char_over_replace`]); drops if that newline was deleted.
    /// - `Block` over `Block` targeting the same slot → same overlap handling
    ///   as `Mark`/`Mark` (see [`map_block_over_block`]): a "set" doesn't
    ///   commute the way a `Replace` does, so this drop is what keeps a
    ///   client's own pending Block step from being clobbered by a same-slot
    ///   remote one before it confirms.
    /// - `Block` over `Mark`, `Mark` over `Block` → clone (orthogonal fields
    ///   of the same node; neither moves text nor conflicts with the other).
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
            ) => map_mark_over_replace(*from, *to, *mark, *on, prev, b),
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
                    at: BlockAt::Line0,
                    kind,
                    prev,
                },
                Step::Replace(_),
            ) => vec![Step::Block {
                at: BlockAt::Line0,
                kind: *kind,
                prev: *prev,
            }],
            (
                Step::Block {
                    at: BlockAt::Newline(p),
                    kind,
                    prev,
                },
                Step::Replace(b),
            ) => match map_char_over_replace(*p, b) {
                Some(np) => vec![Step::Block {
                    at: BlockAt::Newline(np),
                    kind: *kind,
                    prev: *prev,
                }],
                None => vec![],
            },
            (Step::Block { at, kind, prev }, Step::Block { at: oat, .. }) => {
                map_block_over_block(*at, *kind, *prev, *oat, before)
            }
            // `over` moves no text (Mark/Block) → self's positions are unchanged.
            (_, Step::Mark { .. }) | (_, Step::Block { .. }) => vec![self.clone()],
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
    at: BlockAt,
    kind: BlockKind,
    prev: BlockKind,
    oat: BlockAt,
    before: bool,
) -> Vec<Step> {
    if before && at == oat {
        vec![]
    } else {
        vec![Step::Block { at, kind, prev }]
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
    let overlap_s = from.max(ofrom);
    let overlap_e = to.min(oto);
    if !before || mark != omark || overlap_s >= overlap_e {
        return vec![Step::Mark {
            from,
            to,
            mark,
            on,
            prev: prev.to_vec(),
        }];
    }
    // Subtract [ofrom, oto) from [from, to): 0..2 surviving segments.
    let mut out = Vec::new();
    let mut emit = |s: usize, e: usize| {
        if s < e {
            out.push(Step::Mark {
                from: s,
                to: e,
                mark,
                on,
                prev: slice_bits(prev, s - from, e - from),
            });
        }
    };
    emit(from, overlap_s);
    emit(overlap_e, to);
    out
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

/// Remap a `Mark` step's range through a `Replace` change, emitting one `Mark`
/// step per surviving contiguous segment (see [`Step::map`]).
fn map_mark_over_replace(
    from: usize,
    to: usize,
    mark: u8,
    on: bool,
    prev: &[(usize, bool)],
    over: &ChangeSet,
) -> Vec<Step> {
    let mut out: Vec<Step> = Vec::new();
    let mut old_pos = 0usize; // position in over's base doc
    let mut new_pos = 0usize; // position in over's result doc
    let mut seg_start: Option<usize> = None; // new-doc start of the open segment
    let mut seg_end = 0usize; // new-doc end (exclusive) of the open segment
    let mut seg_prev: Vec<(usize, bool)> = Vec::new();

    macro_rules! close_segment {
        () => {
            if let Some(s) = seg_start.take() {
                if seg_end > s && !seg_prev.is_empty() {
                    out.push(Step::Mark {
                        from: s,
                        to: seg_end,
                        mark,
                        on,
                        prev: std::mem::take(&mut seg_prev),
                    });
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
                    let slice = slice_bits(prev, s - from, e - from);
                    for (len, bit) in slice {
                        push_bit(&mut seg_prev, len, bit);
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

/// Slice a bit-run list to `[start, end)`, coalesced; pads missing tail with
/// `false` (a range never styled falls outside recorded runs).
fn slice_bits(runs: &[(usize, bool)], start: usize, end: usize) -> Vec<(usize, bool)> {
    let mut out: Vec<(usize, bool)> = Vec::new();
    if end <= start {
        return out;
    }
    let mut pos = 0usize;
    for &(len, bit) in runs {
        if pos >= end {
            break;
        }
        let s = pos.max(start);
        let e = (pos + len).min(end);
        if e > s {
            push_bit(&mut out, e - s, bit);
        }
        pos += len;
    }
    if pos < end {
        push_bit(&mut out, end - pos.max(start), false);
    }
    out
}

fn push_bit(out: &mut Vec<(usize, bool)>, len: usize, on: bool) {
    if len == 0 {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last.1 == on {
            last.0 += len;
            return;
        }
    }
    out.push((len, on));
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
    at: BlockAt,
    kind: BlockKind,
    prev: BlockKind,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum StepWire {
    Replace(ChangeSet),
    Mark(MarkWire),
    Block(BlockWire),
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
            Step::Block { at, kind, prev } => StepWire::Block(BlockWire {
                at: *at,
                kind: *kind,
                prev: *prev,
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
                at: b.at,
                kind: b.kind,
                prev: b.prev,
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
            at: BlockAt::Newline(4),
            kind: 2,
            prev: 0,
        };
        assert_eq!(
            s.invert(),
            Step::Block {
                at: BlockAt::Newline(4),
                kind: 0,
                prev: 2,
            }
        );
    }

    #[test]
    fn block_line0_over_replace_is_clone() {
        // Line0 is position-independent: any concurrent edit leaves it alone.
        let over = Step::Replace(ChangeSet::replace(6, 0, 6, "anything"));
        let b = Step::Block {
            at: BlockAt::Line0,
            kind: 1,
            prev: 0,
        };
        assert_eq!(b.map(&over, false), vec![b.clone()]);
        assert_eq!(b.map(&over, true), vec![b]);
    }

    #[test]
    fn block_newline_over_replace_shifts_with_a_preceding_insert() {
        // over inserts "XY" at 0 in a 6-unit doc; the Block targets the
        // newline that was at position 3 — it's the same character, now 2
        // units further right.
        let over = Step::Replace(ChangeSet::replace(6, 0, 0, "XY"));
        let b = Step::Block {
            at: BlockAt::Newline(3),
            kind: 1,
            prev: 0,
        };
        assert_eq!(
            b.map(&over, false),
            vec![Step::Block {
                at: BlockAt::Newline(5),
                kind: 1,
                prev: 0,
            }]
        );
    }

    #[test]
    fn block_newline_over_replace_drops_when_newline_deleted() {
        // over deletes [2,5) of a 6-unit doc, which swallows the newline at 3.
        let over = Step::Replace(ChangeSet::replace(6, 2, 5, ""));
        let b = Step::Block {
            at: BlockAt::Newline(3),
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
            at: BlockAt::Line0,
            kind: 2,
            prev: 0,
        };
        let local = Step::Block {
            at: BlockAt::Line0,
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
            at: BlockAt::Line0,
            kind: 2,
            prev: 0,
        };
        let b = Step::Block {
            at: BlockAt::Newline(4),
            kind: 10,
            prev: 0,
        };
        assert_eq!(a.map(&b, true), vec![a.clone()]);
        assert_eq!(a.map(&b, false), vec![a]);
    }

    #[test]
    fn block_newline_over_replace_survives_a_later_edit() {
        // over edits after the targeted newline (position 3) — unaffected.
        let over = Step::Replace(ChangeSet::replace(6, 4, 6, "Z"));
        let b = Step::Block {
            at: BlockAt::Newline(3),
            kind: 1,
            prev: 0,
        };
        assert_eq!(
            b.map(&over, false),
            vec![Step::Block {
                at: BlockAt::Newline(3),
                kind: 1,
                prev: 0,
            }]
        );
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
                at: BlockAt::Line0,
                kind: 3,
                prev: 0,
            },
            Step::Block {
                at: BlockAt::Newline(7),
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
