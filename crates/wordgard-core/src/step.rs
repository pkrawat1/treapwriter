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
use crate::change::{Assoc, ChangeSet};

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
    /// Set the block kind of every line touched by `[from, to)`. `from`/`to` are
    /// content positions (so they rebase through concurrent text edits); the
    /// affected lines are resolved on the current document at apply time. `prev`
    /// captures the touched lines' kinds for exact local inversion; peers apply
    /// the uniform `kind` (kind is what converges).
    Block {
        from: usize,
        to: usize,
        kind: BlockKind,
        prev: Vec<(usize, BlockKind)>,
    },
}

impl Step {
    /// True if this step changes nothing.
    pub fn is_empty(&self) -> bool {
        match self {
            Step::Replace(cs) => cs.is_empty(),
            Step::Mark { from, to, .. } => from >= to,
            // A Block always targets at least the line at `from`.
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
            // Block inversion restores `prev`; the uniform `kind` becomes the
            // first prior kind (best-effort for peers). The `Editor` undo path
            // applies `prev` exactly and does not rely on this uniform kind.
            Step::Block { from, to, prev, .. } => Step::Block {
                from: *from,
                to: *to,
                kind: prev.first().map(|&(_, k)| k).unwrap_or(0),
                prev: prev.clone(),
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
                    from,
                    to,
                    kind,
                    prev,
                },
                Step::Replace(b),
            ) => map_block_over_replace(*from, *to, *kind, prev, b),
            // `over` moves no text (Mark/Block) → self's positions are unchanged.
            (_, Step::Mark { .. }) | (_, Step::Block { .. }) => vec![self.clone()],
        }
    }
}

/// Remap a `Block` step's `[from, to)` range through a concurrent `Replace`.
/// The block set never moves text and never drops (it always resolves to at
/// least one line at apply time); only its endpoints shift.
fn map_block_over_replace(
    from: usize,
    to: usize,
    kind: BlockKind,
    prev: &[(usize, BlockKind)],
    over: &ChangeSet,
) -> Vec<Step> {
    let nf = over.map_pos(from, Assoc::Before);
    let nt = over.map_pos(to, Assoc::After).max(nf);
    vec![Step::Block {
        from: nf,
        to: nt,
        kind,
        prev: prev.to_vec(),
    }]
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
    use crate::change::Section;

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
    from: usize,
    to: usize,
    kind: BlockKind,
    prev: Vec<(usize, BlockKind)>,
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
            Step::Block {
                from,
                to,
                kind,
                prev,
            } => StepWire::Block(BlockWire {
                from: *from,
                to: *to,
                kind: *kind,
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
                from: b.from,
                to: b.to,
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
}
