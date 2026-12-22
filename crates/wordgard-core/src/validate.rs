//! Checks a peer's batch before any of it touches an editor.
//!
//! Every local path builds steps the core can apply, but a batch from the
//! network is arbitrary data: a range past the end, a boundary inside a
//! surrogate pair or captured `deleted` text that is not the document's would
//! panic deep inside a rebase or leave the authorship tree out of step with
//! the text. [`validate_batch`] replays the batch over a cheap rope clone of
//! the document it was built for and refuses it whole on the first bad step,
//! so a rejected batch leaves the editor exactly as it was.
//!
//! What it does not prove is block nesting. Honest steps can unbalance
//! block tokens on their own (a structure repair adds a lone close; two
//! rebased deletes can each take half a pair), so a token count per step
//! says nothing, and clients with unconfirmed steps repair whatever
//! nesting a batch leaves (see `Editor::repair_structure`).

use std::fmt;

use crate::block::MAX_KIND;
use crate::change::{ChangeSet, Section};
use crate::marks::{attr::is_open, Marks};
use crate::step::Step;
use crate::text::{Doc, SENTINEL_OPEN};

/// Longest attribute key a peer may send, in bytes.
const MAX_KEY: usize = 64;
/// Longest attribute value a peer may send, in bytes. Links are the long
/// ones; data URLs are refused anyway.
const MAX_VALUE: usize = 8192;

/// Why a batch was refused: the index of the first bad step and what was
/// wrong with it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StepError {
    pub step: usize,
    pub reason: String,
}

impl fmt::Display for StepError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "step {}: {}", self.step, self.reason)
    }
}

impl std::error::Error for StepError {}

/// Check `steps`, in order, against `base`, the document they were built
/// for. `Ok` means every step applies without splitting a character, reads
/// past the end or carrying a kind, mark or attribute the core would refuse
/// to make itself.
pub fn validate_batch(base: &Doc, steps: &[Step]) -> Result<(), StepError> {
    validate_batch_doc(base, steps).map(|_| ())
}

/// [`validate_batch`] that also returns the text the batch leaves, for a
/// caller that must check more than each step alone can show.
pub(crate) fn validate_batch_doc(base: &Doc, steps: &[Step]) -> Result<Doc, StepError> {
    let mut doc = base.clone();
    for (i, step) in steps.iter().enumerate() {
        let fail = |reason: String| StepError { step: i, reason };
        match step {
            Step::Replace(cs) => {
                check_replace(&doc, cs).map_err(fail)?;
                apply_text(&mut doc, cs);
            }
            Step::Mark {
                from,
                to,
                mark,
                prev,
                ..
            } => {
                check_range(&doc, *from, *to).map_err(fail)?;
                if mark.count_ones() != 1 || mark & !Marks::ALL != 0 {
                    return Err(fail(format!("mark {mark} is not one known bit")));
                }
                check_runs(prev.iter().map(|r| r.0), to - from).map_err(fail)?;
            }
            Step::MarkAttr {
                from,
                to,
                key,
                value,
                prev,
            } => {
                check_range(&doc, *from, *to).map_err(fail)?;
                check_attr(key, value.as_deref(), &crate::marks::attr::KEYS, |k, v| {
                    crate::marks::attr::valid(k, v)
                })
                .map_err(fail)?;
                check_runs(prev.iter().map(|r| r.0), to - from).map_err(fail)?;
                if prev.iter().flat_map(|r| &r.1).any(|v| v.len() > MAX_VALUE) {
                    return Err(fail("previous value too long".into()));
                }
            }
            Step::Block {
                open_pos,
                kind,
                prev,
            } => {
                check_open(&doc, *open_pos).map_err(fail)?;
                if *kind > MAX_KIND || *prev > MAX_KIND {
                    return Err(fail(format!("block kind {kind} or {prev} unknown")));
                }
            }
            Step::BlockAttr {
                open_pos,
                key,
                value,
                prev,
            } => {
                check_open(&doc, *open_pos).map_err(fail)?;
                check_attr(key, value.as_deref(), &crate::block::attr::KEYS, |k, v| {
                    crate::block::attr::valid(k, v)
                })
                .map_err(fail)?;
                if prev.as_ref().is_some_and(|v| v.len() > MAX_VALUE) {
                    return Err(fail("previous value too long".into()));
                }
            }
        }
    }
    Ok(doc)
}

/// True when `[from, to)` of `doc` (all of it for `None`) is a run of whole,
/// balanced blocks with no text outside them, and the doc is not empty: what
/// `Editor::structure_repair_in` would leave alone. `from` must sit at depth 0.
pub(crate) fn balanced_in(doc: &Doc, window: Option<(usize, usize)>) -> bool {
    if doc.is_empty() {
        return false;
    }
    let (from, to) = window.unwrap_or((0, doc.len()));
    if from > to || to > doc.len() {
        return false;
    }
    let mut depth = 0usize;
    for ch in doc.raw(from, to).chars() {
        if ch == crate::text::SENTINEL_OPEN {
            depth += 1;
        } else if ch == crate::text::SENTINEL_CLOSE {
            let Some(d) = depth.checked_sub(1) else { return false };
            depth = d;
        } else if depth == 0 {
            return false;
        }
    }
    depth == 0
}

fn aligned(doc: &Doc, pos: usize) -> bool {
    pos <= doc.len() && doc.snap(pos) == pos
}

fn check_range(doc: &Doc, from: usize, to: usize) -> Result<(), String> {
    if from > to || to > doc.len() {
        return Err(format!("range {from}..{to} outside 0..{}", doc.len()));
    }
    if !aligned(doc, from) || !aligned(doc, to) {
        return Err(format!("range {from}..{to} splits a character"));
    }
    Ok(())
}

fn check_open(doc: &Doc, pos: usize) -> Result<(), String> {
    if pos >= doc.len() || doc.raw(pos, pos + 1) != SENTINEL_OPEN.to_string() {
        return Err(format!("no block opens at {pos}"));
    }
    Ok(())
}

/// Run lengths must cover exactly `len` units.
fn check_runs(runs: impl Iterator<Item = usize>, len: usize) -> Result<(), String> {
    let mut total = 0usize;
    for n in runs {
        total = total.checked_add(n).ok_or("run lengths overflow")?;
    }
    if total != len {
        return Err(format!("runs cover {total} units, range has {len}"));
    }
    Ok(())
}

/// A key the editor knows must carry a value its own setter would accept,
/// which is what keeps a `javascript:` link from a peer out of the doc. An
/// unknown key may come from a newer client, so it only has to be small.
pub(crate) fn check_attr(
    key: &str,
    value: Option<&str>,
    known: &[&str],
    valid: impl Fn(&str, &str) -> bool,
) -> Result<(), String> {
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    if key.is_empty() || key.len() > MAX_KEY || !key.chars().all(plain) {
        return Err(format!("attribute key {key:?} is malformed"));
    }
    match value {
        Some(v) if v.len() > MAX_VALUE => Err(format!("value for {key} too long")),
        Some(v) if (known.contains(&key) || is_open(key)) && !valid(key, v) => {
            Err(format!("value {v:?} not allowed for {key}"))
        }
        _ => Ok(()),
    }
}

fn check_replace(doc: &Doc, cs: &ChangeSet) -> Result<(), String> {
    let len = doc.len();
    let mut pos = 0usize;
    for s in &cs.sections {
        match s {
            Section::Retain(n) => {
                pos = pos.checked_add(*n).ok_or("length overflow")?;
                if pos > len {
                    return Err(format!("retains past the end ({pos} > {len})"));
                }
            }
            Section::Replace {
                insert,
                ins_len_u16,
                deleted,
                del_len_u16,
                insert_spans,
                ..
            } => {
                if insert.encode_utf16().count() != *ins_len_u16
                    || deleted.encode_utf16().count() != *del_len_u16
                {
                    return Err("section lengths disagree with its text".into());
                }
                if insert.contains('\n') {
                    return Err("insert carries a raw newline".into());
                }
                if let Some(spans) = insert_spans {
                    if spans.iter().any(|&(n, _)| n == 0) {
                        return Err("empty authorship run".into());
                    }
                    check_runs(spans.iter().map(|r| r.0), *ins_len_u16)?;
                }
                let end = pos.checked_add(*del_len_u16).ok_or("length overflow")?;
                if end > len {
                    return Err(format!("deletes past the end ({end} > {len})"));
                }
                if !aligned(doc, pos) || !aligned(doc, end) {
                    return Err(format!("replace at {pos}..{end} splits a character"));
                }
                // A rebase slices this text where local edits cut it, so it
                // has to be the document's own text there.
                if doc.raw(pos, end) != *deleted {
                    return Err(format!("deleted text at {pos}..{end} is not the document's"));
                }
                pos = end;
            }
        }
    }
    if pos != len {
        return Err(format!("spans {pos} units, document has {len}"));
    }
    Ok(())
}

/// Apply `cs`'s text to `doc` (positions already checked).
pub(crate) fn apply_text(doc: &mut Doc, cs: &ChangeSet) {
    let mut at = 0usize;
    for s in &cs.sections {
        match s {
            Section::Retain(n) => at += n,
            Section::Replace {
                insert,
                ins_len_u16,
                del_len_u16,
                ..
            } => {
                doc.remove(at, at + del_len_u16);
                doc.insert_raw(at, insert);
                at += ins_len_u16;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(s: &str) -> Doc {
        Doc::from_str(s)
    }

    #[test]
    fn a_fitting_replace_passes_and_a_bogus_deleted_text_fails() {
        let d = doc("\u{FDD0}ab\u{FDD1}");
        let mut cs = ChangeSet::replace(4, 1, 2, "x");
        assert!(check_replace(&d, &cs).is_err(), "unfilled deleted text");
        if let Section::Replace { deleted, .. } = &mut cs.sections[1] {
            *deleted = "a".into();
        }
        assert!(check_replace(&d, &cs).is_ok());
    }

    #[test]
    fn splitting_a_surrogate_pair_fails() {
        let d = doc("\u{FDD0}😀\u{FDD1}");
        let err = validate_batch(
            &d,
            &[Step::Mark {
                from: 2,
                to: 3,
                mark: 1,
                on: true,
                prev: vec![(1, false)],
            }],
        );
        assert!(err.unwrap_err().reason.contains("splits"));
    }

    #[test]
    fn a_javascript_link_from_a_peer_fails() {
        let d = doc("\u{FDD0}ab\u{FDD1}");
        let step = Step::MarkAttr {
            from: 1,
            to: 3,
            key: "link".into(),
            value: Some("javascript:alert(1)".into()),
            prev: vec![(2, None)],
        };
        assert!(validate_batch(&d, &[step]).is_err());
        let newer = Step::MarkAttr {
            from: 1,
            to: 3,
            key: "future-key".into(),
            value: Some("anything".into()),
            prev: vec![(2, None)],
        };
        assert!(validate_batch(&d, &[newer]).is_ok());
    }

    #[test]
    fn a_malformed_open_value_from_a_peer_fails() {
        let d = doc("\u{FDD0}ab\u{FDD1}");
        for (value, ok) in [("a b", true), ("a\nb", false)] {
            let mark = Step::MarkAttr {
                from: 1,
                to: 3,
                key: "x-ref".into(),
                value: Some(value.into()),
                prev: vec![(2, None)],
            };
            let block = Step::BlockAttr {
                open_pos: 0,
                key: "x-ref".into(),
                value: Some(value.into()),
                prev: None,
            };
            assert_eq!(validate_batch(&d, &[mark]).is_ok(), ok);
            assert_eq!(validate_batch(&d, &[block]).is_ok(), ok);
        }
    }

    #[test]
    fn later_steps_see_earlier_ones() {
        let d = doc("\u{FDD0}\u{FDD1}");
        let mut cs = ChangeSet::replace(2, 2, 2, "\u{FDD0}\u{FDD1}");
        cs = cs.with_insert_author(1);
        let block = Step::Block {
            open_pos: 2,
            kind: crate::block::H1,
            prev: 0,
        };
        assert!(validate_batch(&d, &[block.clone()]).is_err());
        assert!(validate_batch(&d, &[Step::Replace(cs), block]).is_ok());
    }
}
