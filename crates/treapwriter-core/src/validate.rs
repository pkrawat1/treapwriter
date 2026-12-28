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
//! What it does not prove is that block tokens balance. Honest steps can
//! unbalance them on their own (a structure repair adds a lone close; two
//! rebased deletes can each take half a pair), so a token count per step
//! says nothing, and clients with unconfirmed steps repair whatever
//! nesting a batch leaves (see `Editor::repair_structure`).
//!
//! Two things are checked on the document the whole batch leaves, since an
//! honest batch may pass through them on the way to its own repair, and a
//! client with nothing unconfirmed repairs nothing: blocks nested past
//! [`MAX_DEPTH`], and a block the batch tags ROW or CELL outside the TABLE
//! or ROW that kind needs.
//!
//! An authority can also hold a new batch to [`MAX_FREE_ATTRS`], on the
//! blocks and runs it has (`Editor::check_attr_counts`). That is asked
//! apart, so a batch already in a log still applies when the log is read.

use std::fmt;

use crate::block::{BlockKind, CELL, MAX_KIND, PARAGRAPH, ROW, TABLE};
use crate::block_tree::BlockTree;
use crate::change::{ChangeSet, Section};
use crate::editor::MAX_DEPTH;
use crate::marks::Marks;
use crate::step::Step;
use crate::structure::scan_sentinels;
use crate::text::{Doc, SENTINEL_CLOSE, SENTINEL_OPEN};

/// Longest attribute key a peer may send, in bytes.
const MAX_KEY: usize = 64;
/// Longest attribute value a peer may send, in bytes. Links are the long
/// ones; data URLs are refused anyway.
pub(crate) const MAX_VALUE: usize = 8192;

/// [`MAX_VALUE`] for the block attribute `key`.
pub(crate) fn max_block_value(key: &str) -> usize {
    match key {
        crate::block::attr::PAGE => crate::block::attr::MAX_PAGE,
        _ => MAX_VALUE,
    }
}

/// The most attributes that are not the editor's own on one block, or on one
/// run of text. A host's plugins set a handful; every reading of a block or a
/// run goes through all it has, so thousands are a document nobody can use.
pub(crate) const MAX_FREE_ATTRS: usize = 64;

/// Refuses a batch that could leave a block or a run of text with more than
/// [`MAX_FREE_ATTRS`] attributes outside the editor's own (an `x-` key, or
/// one this version does not know). The editor's own are few and not
/// counted, nor is the page setup: it goes to whichever block is first, and
/// its keys are a fixed few. `doc`, `kinds` and `authors` are the document the batch was built
/// for.
///
/// For a run it counts the most any has now and adds every such key the batch
/// sets, wherever it sets it, so it may refuse a batch that would have stayed
/// under the limit. For blocks that is only the first look: each heading that a
/// link leads to has a key no other block has, and a pasted document sets
/// hundreds at once.
pub(crate) fn check_attr_counts(
    doc: &Doc,
    kinds: &BlockTree,
    authors: &crate::authorship::AuthorTree,
    steps: &[Step],
) -> Result<(), StepError> {
    use crate::{block, marks};
    let free_block =
        |key: &str| !block::attr::KEYS.contains(&key) && block::attr::was(key).is_none() && block::attr::of_document(key).is_none();
    let free_mark = |key: &str| !marks::attr::KEYS.contains(&key) && marks::attr::was(key).is_none();
    let mut on_blocks: Vec<&str> = Vec::new();
    let mut on_runs: Vec<&str> = Vec::new();
    let (mut first_block, mut first_run) = (0, 0);
    for (i, step) in steps.iter().enumerate() {
        match step {
            Step::BlockAttr { key, value: Some(_), .. } if free_block(key) => {
                if on_blocks.is_empty() {
                    first_block = i;
                }
                on_blocks.push(key);
            }
            Step::MarkAttr { key, value: Some(_), .. } if free_mark(key) => {
                if on_runs.is_empty() {
                    first_run = i;
                }
                on_runs.push(key);
            }
            _ => {}
        }
    }
    let distinct = |keys: &mut Vec<&str>| {
        keys.sort_unstable();
        keys.dedup();
        keys.len()
    };
    let refuse = |step: usize, what: &str| StepError {
        step,
        reason: format!("more than {MAX_FREE_ATTRS} attributes of a host's own on one {what}"),
    };
    // Most batches set none, and only one that does pays for the count.
    if !on_blocks.is_empty() {
        let most_on = |kinds: &BlockTree| {
            let mut most = 0;
            kinds.each_in_range(0, usize::MAX, &mut |_, meta| {
                if meta.attrs.len() > most {
                    most = most.max(meta.attrs.keys().filter(|k| free_block(k)).count());
                }
            });
            most
        };
        if most_on(kinds) + distinct(&mut on_blocks) > MAX_FREE_ATTRS {
            // Nobody has checked these steps yet, and only sound ones can be
            // replayed.
            validate_batch_doc(doc, steps)?;
            let mut after = kinds.clone();
            for step in steps {
                match step {
                    Step::Replace(cs) => replay_opens(&mut after, cs),
                    Step::BlockAttr { open_pos, key, value, .. } if free_block(key) => {
                        after.set_attr(*open_pos, key, value.as_deref().map(Into::into));
                    }
                    _ => {}
                }
            }
            if most_on(&after) > MAX_FREE_ATTRS {
                return Err(refuse(first_block, "block"));
            }
        }
    }
    if !on_runs.is_empty() && authors.most_attrs(free_mark) + distinct(&mut on_runs) > MAX_FREE_ATTRS {
        return Err(refuse(first_run, "run of text"));
    }
    Ok(())
}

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
/// to make itself, and the batch does not nest blocks past [`MAX_DEPTH`].
pub fn validate_batch(base: &Doc, steps: &[Step]) -> Result<(), StepError> {
    validate_batch_doc(base, steps).map(|_| ())
}

/// [`validate_batch`] for a caller that also holds `kinds`, the block kinds
/// of `base`: every block the batch tags ROW or CELL must end up directly
/// in a TABLE or ROW. A ROW anywhere else is drawn by no view.
pub fn validate_batch_in(base: &Doc, kinds: &BlockTree, steps: &[Step]) -> Result<(), StepError> {
    let doc = validate_batch_doc(base, steps)?;
    check_parents(&doc, kinds, steps)
}

/// The checks of [`validate_batch`] that need no document: well-formed
/// fields, known kinds and marks, and no single insert that nests blocks
/// past [`MAX_DEPTH`] on its own. For an authority that only keeps the log.
pub fn validate_shape(steps: &[Step]) -> Result<(), StepError> {
    for (i, step) in steps.iter().enumerate() {
        check_shape(step).map_err(|reason| StepError { step: i, reason })?;
    }
    Ok(())
}

fn check_shape(step: &Step) -> Result<(), String> {
    match step {
        Step::Replace(cs) => {
            for s in &cs.sections {
                let Section::Replace {
                    insert,
                    ins_len_u16,
                    deleted,
                    del_len_u16,
                    insert_spans,
                    ..
                } = s
                else {
                    continue;
                };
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
                let deep = nesting(insert);
                if deep > MAX_DEPTH {
                    return Err(format!(
                        "insert nests blocks {deep} deep, past the limit of {MAX_DEPTH}"
                    ));
                }
            }
        }
        Step::Mark {
            from,
            to,
            mark,
            prev,
            ..
        } => {
            if from > to {
                return Err(format!("range {from}..{to} is reversed"));
            }
            if mark.count_ones() != 1 || mark & !Marks::ALL != 0 {
                return Err(format!("mark {mark} is not one known bit"));
            }
            check_runs(prev.iter().map(|r| r.0), to - from)?;
        }
        Step::MarkAttr {
            from,
            to,
            key,
            value,
            prev,
        } => {
            if from > to {
                return Err(format!("range {from}..{to} is reversed"));
            }
            check_attr(
                key,
                value.as_deref(),
                MAX_VALUE,
                crate::marks::attr::known,
                crate::marks::attr::valid,
            )?;
            check_runs(prev.iter().map(|r| r.0), to - from)?;
            if prev.iter().flat_map(|r| &r.1).any(|v| v.len() > MAX_VALUE) {
                return Err("previous value too long".into());
            }
        }
        Step::Block { kind, prev, .. } => {
            if *kind > MAX_KIND || *prev > MAX_KIND {
                return Err(format!("block kind {kind} or {prev} unknown"));
            }
        }
        Step::BlockAttr {
            key, value, prev, ..
        } => {
            let max = max_block_value(key);
            check_attr(
                key,
                value.as_deref(),
                max,
                crate::block::attr::known,
                crate::block::attr::valid,
            )?;
            if prev.as_ref().is_some_and(|v| v.len() > max) {
                return Err("previous value too long".into());
            }
        }
    }
    Ok(())
}

/// How many blocks deep `text` nests on its own.
fn nesting(text: &str) -> usize {
    let (mut depth, mut deepest) = (0usize, 0usize);
    for ch in text.chars() {
        if ch == SENTINEL_OPEN {
            depth += 1;
            deepest = deepest.max(depth);
        } else if ch == SENTINEL_CLOSE {
            depth = depth.saturating_sub(1);
        }
    }
    deepest
}

/// How many blocks deep `doc` nests, counting as the structure repair
/// does: a close that matches nothing closes nothing.
fn max_depth(doc: &Doc) -> usize {
    let (mut depth, mut deepest) = (0usize, 0usize);
    let mut base = 0usize;
    for chunk in doc.chunks() {
        base = scan_sentinels(chunk, base, |_, is_open| {
            if is_open {
                depth += 1;
                deepest = deepest.max(depth);
            } else {
                depth = depth.saturating_sub(1);
            }
            true
        })
        .unwrap_or(base);
    }
    deepest
}

/// Whether `cs` can put anything deeper than it was: only a new open or a
/// lost close does.
fn can_deepen(cs: &ChangeSet) -> bool {
    cs.sections.iter().any(|s| match s {
        Section::Retain(_) => false,
        Section::Replace {
            insert, deleted, ..
        } => insert.contains(SENTINEL_OPEN) || deleted.contains(SENTINEL_CLOSE),
    })
}

/// [`validate_batch`] that also returns the text the batch leaves, for a
/// caller that must check more than each step alone can show.
pub(crate) fn validate_batch_doc(base: &Doc, steps: &[Step]) -> Result<Doc, StepError> {
    let mut doc = base.clone();
    let mut deepened = None;
    for (i, step) in steps.iter().enumerate() {
        let fail = |reason: String| StepError { step: i, reason };
        check_shape(step).map_err(fail)?;
        match step {
            Step::Replace(cs) => {
                check_replace(&doc, cs).map_err(fail)?;
                apply_text(&mut doc, cs);
                if can_deepen(cs) {
                    deepened = Some(i);
                }
            }
            Step::Mark { from, to, .. } | Step::MarkAttr { from, to, .. } => {
                check_range(&doc, *from, *to).map_err(fail)?;
            }
            Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => {
                check_open(&doc, *open_pos).map_err(fail)?;
            }
        }
    }
    // On the doc the whole batch leaves: a table that lands in a paragraph
    // a peer joined is one level too deep until its sender's own repair,
    // later in the same batch, lifts it out. A doc already past the limit
    // is not held to it, or nothing could ever fix it.
    if let Some(step) = deepened {
        let deep = max_depth(&doc);
        if deep > MAX_DEPTH && deep > max_depth(base) {
            return Err(StepError {
                step,
                reason: format!("nests blocks {deep} deep, past the limit of {MAX_DEPTH}"),
            });
        }
    }
    Ok(doc)
}

/// Where the open token at `pos` sits once `cs` applied, `None` if `cs`
/// deletes it.
pub(crate) fn map_open(pos: usize, cs: &ChangeSet) -> Option<usize> {
    let (mut old, mut new) = (0usize, 0usize);
    for s in &cs.sections {
        match s {
            Section::Retain(n) => {
                if pos < old + n {
                    return Some(new + (pos - old));
                }
                old += n;
                new += n;
            }
            Section::Replace {
                ins_len_u16,
                del_len_u16,
                ..
            } => {
                if pos < old + del_len_u16 {
                    return None;
                }
                old += del_len_u16;
                new += ins_len_u16;
            }
        }
    }
    None
}

/// Marks a block the batch tagged ROW or CELL in the replayed kinds, with
/// the index of the first step that did. No attribute key has a NUL (see
/// [`check_attr`]), so it cannot meet a real one.
const TAGGED: &str = "\0tagged";

/// Keeps `kinds` through `cs` as `Editor::apply_change` does: a deleted open
/// loses its entry and an inserted one starts as a paragraph.
fn replay_opens(kinds: &mut BlockTree, cs: &ChangeSet) {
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
                kinds.rebase_replace(at, *del_len_u16, *ins_len_u16);
                let mut unit = at;
                for ch in insert.chars() {
                    if ch == SENTINEL_OPEN {
                        kinds.insert(unit, PARAGRAPH);
                    }
                    unit += ch.len_utf16();
                }
                at += ins_len_u16;
            }
        }
    }
}

/// Every block `steps` tag ROW or CELL, and that is still one in `doc`,
/// the text they leave, sits directly in a TABLE or ROW. `kinds` are the
/// kinds of the doc the steps were built for.
fn check_parents(doc: &Doc, kinds: &BlockTree, steps: &[Step]) -> Result<(), StepError> {
    let tags_container = |s: &Step| matches!(s, Step::Block { kind: ROW | CELL, .. });
    if !steps.iter().any(tags_container) {
        return Ok(());
    }
    // A tag rides its block's entry through the later steps, which moves it in
    // O(log n) per step; a list of tagged positions mapped through every
    // later `Replace` made a batch that builds one big table quadratic.
    let mut kinds = kinds.clone();
    for (i, step) in steps.iter().enumerate() {
        match step {
            Step::Replace(cs) => replay_opens(&mut kinds, cs),
            Step::Block { open_pos, kind, .. } => {
                kinds.set_kind(*open_pos, *kind);
                let tagged = |a: &crate::block_tree::BlockAttrs| a.contains_key(TAGGED);
                // The first tag stays: it is the step a refusal names.
                if matches!(*kind, ROW | CELL) && !kinds.attrs_at(*open_pos).is_some_and(tagged) {
                    kinds.set_attr(*open_pos, TAGGED, Some(i.to_string().into()));
                }
            }
            _ => {}
        }
    }
    // `(step, open)` of each block tagged and still a ROW or CELL, in
    // document order.
    let tagged: Vec<(usize, usize)> = kinds
        .attrs_in_range(0, usize::MAX)
        .into_iter()
        .filter_map(|(open, attrs)| Some((attrs.get(TAGGED)?.parse().ok()?, open)))
        .filter(|&(_, open)| matches!(kinds.kind_at(open), Some(ROW | CELL)))
        .collect();
    if tagged.is_empty() {
        return Ok(());
    }
    // One pass over the text up to the last tagged block finds each one's
    // parent; a backward search per block would rescan a big table per row.
    let last = tagged.last().map_or(0, |t| t.1);
    let mut stack: Vec<usize> = Vec::new();
    let mut next = 0usize;
    let mut bad: Option<StepError> = None;
    let mut visit = |unit: usize, is_open: bool| {
        if !is_open {
            stack.pop();
            return true;
        }
        if tagged.get(next).is_some_and(|t| t.1 == unit) {
            let kind = kinds.kind_at(unit).unwrap_or(PARAGRAPH);
            let parent: Option<BlockKind> = stack.last().and_then(|&p| kinds.kind_at(p));
            let wanted = if kind == ROW { TABLE } else { ROW };
            if parent != Some(wanted) && bad.is_none() {
                let name = crate::block::block_name;
                bad = Some(StepError {
                    step: tagged[next].0,
                    reason: format!(
                        "{} at {unit} is not directly in a {}",
                        name(kind),
                        name(wanted)
                    ),
                });
            }
            next += 1;
        }
        stack.push(unit);
        unit < last
    };
    let mut base = 0usize;
    for chunk in doc.chunks() {
        match scan_sentinels(chunk, base, &mut visit) {
            Some(end) => base = end,
            None => break,
        }
    }
    bad.map_or(Ok(()), Err)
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
    max: usize,
    known: impl Fn(&str) -> bool,
    valid: impl Fn(&str, &str) -> bool,
) -> Result<(), String> {
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    if key.is_empty() || key.len() > MAX_KEY || !key.chars().all(plain) {
        return Err(format!("attribute key {key:?} is malformed"));
    }
    match value {
        Some(v) if v.len() > max => Err(format!("value for {key} too long")),
        Some(v) if known(key) && !valid(key, v) => {
            let start: String = v.chars().take(80).collect();
            Err(format!("value {start:?} not allowed for {key}"))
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
                deleted,
                del_len_u16,
                ..
            } => {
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
    fn a_page_may_be_long_and_nothing_else_may() {
        let d = doc("\u{FDD0}\u{FDD1}");
        let long = format!("{{{}}}", " ".repeat(100_000));
        for (key, ok) in [("page", true), ("a-newer-key", false)] {
            let set = |value, prev| Step::BlockAttr {
                open_pos: 0,
                key: key.into(),
                value,
                prev,
            };
            let there = validate_batch(&d, &[set(Some(long.clone()), None)]);
            assert_eq!(there.is_ok(), ok, "{key}");
            let gone = validate_batch(&d, &[set(None, Some(long.clone()))]);
            assert_eq!(gone.is_ok(), ok, "{key}");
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
    // -- check_parents against the version it replaced -----------------------

    /// `check_parents` as it was: every tag is a `(step, open)` pair mapped
    /// through every later `Replace`. Quadratic in a batch of many tags, and
    /// kept here as the reference the faster one must agree with.
    fn check_parents_by_list(doc: &Doc, kinds: &BlockTree, steps: &[Step]) -> Result<(), StepError> {
        let tags_container = |s: &Step| matches!(s, Step::Block { kind: ROW | CELL, .. });
        if !steps.iter().any(tags_container) {
            return Ok(());
        }
        // Replay kinds as `Editor::apply_change` keeps them: a deleted open
        // loses its entry and an inserted one starts as a paragraph.
        let mut kinds = kinds.clone();
        // `(step, open)` of each tag, moved along with the later steps.
        let mut tagged: Vec<(usize, usize)> = Vec::new();
        for (i, step) in steps.iter().enumerate() {
            match step {
                Step::Replace(cs) => {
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
                                kinds.rebase_replace(at, *del_len_u16, *ins_len_u16);
                                let mut unit = at;
                                for ch in insert.chars() {
                                    if ch == SENTINEL_OPEN {
                                        kinds.insert(unit, PARAGRAPH);
                                    }
                                    unit += ch.len_utf16();
                                }
                                at += ins_len_u16;
                            }
                        }
                    }
                    tagged = tagged
                        .into_iter()
                        .filter_map(|(step, open)| Some((step, map_open(open, cs)?)))
                        .collect();
                }
                Step::Block { open_pos, kind, .. } => {
                    kinds.set_kind(*open_pos, *kind);
                    if matches!(*kind, ROW | CELL) {
                        tagged.push((i, *open_pos));
                    }
                }
                _ => {}
            }
        }
        tagged.retain(|&(_, open)| matches!(kinds.kind_at(open), Some(ROW | CELL)));
        if tagged.is_empty() {
            return Ok(());
        }
        tagged.sort_by_key(|t| t.1);
        tagged.dedup_by_key(|t| t.1);
        // One pass over the text up to the last tagged block finds each one's
        // parent; a backward search per block would rescan a big table per row.
        let last = tagged.last().map_or(0, |t| t.1);
        let mut stack: Vec<usize> = Vec::new();
        let mut next = 0usize;
        let mut bad: Option<StepError> = None;
        let mut visit = |unit: usize, is_open: bool| {
            if !is_open {
                stack.pop();
                return true;
            }
            if tagged.get(next).is_some_and(|t| t.1 == unit) {
                let kind = kinds.kind_at(unit).unwrap_or(PARAGRAPH);
                let parent: Option<BlockKind> = stack.last().and_then(|&p| kinds.kind_at(p));
                let wanted = if kind == ROW { TABLE } else { ROW };
                if parent != Some(wanted) && bad.is_none() {
                    let name = crate::block::block_name;
                    bad = Some(StepError {
                        step: tagged[next].0,
                        reason: format!(
                            "{} at {unit} is not directly in a {}",
                            name(kind),
                            name(wanted)
                        ),
                    });
                }
                next += 1;
            }
            stack.push(unit);
            unit < last
        };
        let mut base = 0usize;
        for chunk in doc.chunks() {
            match scan_sentinels(chunk, base, &mut visit) {
                Some(end) => base = end,
                None => break,
            }
        }
        bad.map_or(Ok(()), Err)
    }

    /// One filled `Replace` of `[from, to)` with `insert` over `d`.
    fn replace(d: &Doc, from: usize, to: usize, insert: &str) -> Step {
        let mut sections = Vec::new();
        if from > 0 {
            sections.push(Section::Retain(from));
        }
        sections.push(Section::Replace {
            insert: insert.to_string(),
            ins_len_u16: insert.encode_utf16().count(),
            deleted: d.raw(from, to),
            del_len_u16: to - from,
            deleted_spans: if to > from { vec![(to - from, 1)] } else { vec![] },
            insert_spans: None,
        });
        if d.len() > to {
            sections.push(Section::Retain(d.len() - to));
        }
        Step::Replace(sections.into())
    }

    fn opens(d: &Doc) -> Vec<usize> {
        let mut out = Vec::new();
        let mut unit = 0usize;
        for ch in d.to_string().chars() {
            if ch == SENTINEL_OPEN {
                out.push(unit);
            }
            unit += ch.len_utf16();
        }
        out
    }

    /// A document out of whole pieces, and a kind for each of its blocks: a
    /// paragraph, one with an astral character, a 1x2 table, a table whose
    /// second row is covered by a cell merged down from the first (so the
    /// row is empty), and a row and a cell on their own.
    fn base(pieces: &[u8], kind_noise: &[u8]) -> (Doc, BlockTree) {
        const O: char = SENTINEL_OPEN;
        const C: char = SENTINEL_CLOSE;
        let mut text = String::new();
        let mut kinds: Vec<BlockKind> = Vec::new();
        for p in pieces {
            let (shape, ks): (String, &[BlockKind]) = match p % 5 {
                0 => (format!("{O}ab{C}"), &[PARAGRAPH]),
                1 => (format!("{O}\u{1F600}c{C}"), &[PARAGRAPH]),
                2 => (
                    format!("{O}{O}{O}{O}x{C}{C}{O}{O}\u{1F680}{C}{C}{C}{C}"),
                    &[TABLE, ROW, CELL, PARAGRAPH, CELL, PARAGRAPH],
                ),
                3 => (
                    format!("{O}{O}{O}{O}m{C}{C}{C}{O}{C}{C}"),
                    &[TABLE, ROW, CELL, PARAGRAPH, ROW],
                ),
                _ => (format!("{O}{O}z{C}{C}"), &[ROW, CELL]),
            };
            text.push_str(&shape);
            kinds.extend_from_slice(ks);
        }
        // Some blocks start out with a kind their place does not allow.
        for (i, n) in kind_noise.iter().enumerate() {
            if !kinds.is_empty() && n % 4 == 0 {
                let at = (i * 7 + *n as usize) % kinds.len();
                kinds[at] = [PARAGRAPH, TABLE, ROW, CELL][(*n as usize / 4) % 4];
            }
        }
        let d = doc(&text);
        let tree = BlockTree::from_sorted(opens(&d).into_iter().zip(kinds));
        (d, tree)
    }

    /// A batch of tags, inserts and deletes, each valid over the document
    /// the ones before it leave.
    fn batch(base: &Doc, ops: &[(u8, u16, u8)]) -> Vec<Step> {
        const O: char = SENTINEL_OPEN;
        const C: char = SENTINEL_CLOSE;
        let inserts = [
            "x".to_string(),
            "\u{1F600}".to_string(),
            format!("{O}y{C}"),
            format!("{O}{O}w{C}{C}"),
            format!("{C}{O}"),
            format!("{O}"),
            format!("{C}"),
        ];
        let mut d = base.clone();
        let mut steps = Vec::new();
        for &(op, raw, pick) in ops {
            let step = match op % 8 {
                // Most steps tag, as a table being built does.
                0..=4 => {
                    let all = opens(&d);
                    if all.is_empty() {
                        continue;
                    }
                    let kind = [ROW, CELL, ROW, CELL, PARAGRAPH, TABLE][pick as usize % 6];
                    Step::Block {
                        open_pos: all[raw as usize % all.len()],
                        kind,
                        prev: PARAGRAPH,
                    }
                }
                5 => {
                    let at = d.snap(raw as usize % (d.len() + 1));
                    replace(&d, at, at, &inserts[pick as usize % inserts.len()])
                }
                _ => {
                    let from = d.snap(raw as usize % (d.len() + 1));
                    let to = d.snap((from + pick as usize % 7).min(d.len())).max(from);
                    if op % 8 == 7 {
                        replace(&d, from, to, &inserts[pick as usize % inserts.len()])
                    } else {
                        replace(&d, from, to, "")
                    }
                }
            };
            if let Step::Replace(cs) = &step {
                apply_text(&mut d, cs);
            }
            steps.push(step);
        }
        steps
    }

    proptest::proptest! {
        #![proptest_config({
            use proptest::prelude::ProptestConfig;
            ProptestConfig::with_cases(ProptestConfig::default().cases * 2)
        })]

        #[test]
        fn check_parents_agrees_with_the_list_version(
            pieces in proptest::collection::vec(proptest::prelude::any::<u8>(), 0..8),
            noise in proptest::collection::vec(proptest::prelude::any::<u8>(), 0..6),
            ops in proptest::collection::vec(
                (proptest::prelude::any::<u8>(), proptest::prelude::any::<u16>(), proptest::prelude::any::<u8>()),
                0..40,
            ),
        ) {
            let (base, kinds) = base(&pieces, &noise);
            let steps = batch(&base, &ops);
            // Only a batch every step of which applies reaches the check.
            let after = validate_batch_doc(&base, &steps);
            proptest::prop_assume!(after.is_ok());
            let after = after.unwrap();
            let was = check_parents_by_list(&after, &kinds, &steps);
            proptest::prop_assert_eq!(check_parents(&after, &kinds, &steps), was);
        }
    }

    /// Both verdicts turn up in the property test above often enough to
    /// mean something: counted here over a fixed spread of inputs.
    #[test]
    fn the_generated_batches_reach_both_verdicts() {
        let (mut ok, mut refused, mut seed) = (0, 0, 0x2545_f491_4f6c_dd1du64);
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for _ in 0..400 {
            let pieces: Vec<u8> = (0..next() % 8).map(|_| next() as u8).collect();
            let noise: Vec<u8> = (0..next() % 6).map(|_| next() as u8).collect();
            let ops: Vec<(u8, u16, u8)> = (0..next() % 40)
                .map(|_| (next() as u8, next() as u16, next() as u8))
                .collect();
            let (base, kinds) = base(&pieces, &noise);
            let steps = batch(&base, &ops);
            let Ok(after) = validate_batch_doc(&base, &steps) else {
                continue;
            };
            let verdict = check_parents(&after, &kinds, &steps);
            assert_eq!(verdict, check_parents_by_list(&after, &kinds, &steps));
            match verdict {
                Ok(()) => ok += 1,
                Err(_) => refused += 1,
            }
        }
        assert!(ok > 40 && refused > 40, "{ok} passed, {refused} refused");
    }

    /// The steps that build one `rows` x 2 table cell by cell, as an editor
    /// sends them: each insert followed by the tags of what it inserted.
    fn table_batch(rows: usize) -> (Doc, BlockTree, Vec<Step>) {
        const O: char = SENTINEL_OPEN;
        const C: char = SENTINEL_CLOSE;
        let base = doc(&format!("{O}{C}"));
        let kinds = BlockTree::from_sorted([(0, PARAGRAPH)]);
        let mut d = base.clone();
        let mut steps = Vec::new();
        let mut push = |d: &mut Doc, step: Step| {
            if let Step::Replace(cs) = &step {
                apply_text(d, cs);
            }
            steps.push(step);
        };
        let tag = |open_pos: usize, kind: BlockKind| Step::Block {
            open_pos,
            kind,
            prev: PARAGRAPH,
        };
        // An empty table after the first paragraph, then one row at a time
        // at its front, so every earlier tag moves on every insert.
        let table = d.len();
        let step = replace(&d, table, table, &format!("{O}{C}"));
        push(&mut d, step);
        push(&mut d, tag(table, TABLE));
        for _ in 0..rows {
            let row = format!("{O}{O}{O}{C}{C}{O}{O}\u{1F600}{C}{C}{C}");
            let step = replace(&d, table + 1, table + 1, &row);
            push(&mut d, step);
            push(&mut d, tag(table + 1, ROW));
            push(&mut d, tag(table + 2, CELL));
            push(&mut d, tag(table + 6, CELL));
        }
        (base, kinds, steps)
    }

    #[test]
    fn a_batch_that_builds_one_big_table_is_checked_in_near_linear_time() {
        // Timings wobble; operation counts do not. The list version maps
        // every earlier tag through every later insert, so doubling the
        // batch quadruples its work, while this one touches each step once.
        // Compare the two on the same batch instead of timing one alone.
        let (base, kinds, steps) = table_batch(600);
        assert_eq!(steps.len(), 2 + 600 * 4);
        let after = validate_batch_doc(&base, &steps).unwrap();
        assert_eq!(check_parents(&after, &kinds, &steps), Ok(()));
        assert_eq!(check_parents_by_list(&after, &kinds, &steps), Ok(()));

        let time = |f: &dyn Fn()| {
            let start = std::time::Instant::now();
            f();
            start.elapsed().as_secs_f64()
        };
        // An optimized build runs the list so much faster than the tree that 6000
        // rows leave only a factor of 8 between them. It grows with the rows.
        let rows = if cfg!(debug_assertions) { 6000 } else { 24_000 };
        let (base, kinds, steps) = table_batch(rows);
        let after = validate_batch_doc(&base, &steps).unwrap();
        // The best of three, as it is so short that one pause of a busy computer
        // can double it.
        let fast = (0..3)
            .map(|_| time(&|| assert_eq!(check_parents(&after, &kinds, &steps), Ok(()))))
            .fold(f64::INFINITY, f64::min);
        let slow = time(&|| assert_eq!(check_parents_by_list(&after, &kinds, &steps), Ok(())));
        // 18,000 tags for 6000 rows: the list version does about 160 million
        // position maps here, this one about 24,000 tree operations.
        assert!(fast * 10.0 < slow, "tree {fast:.4}s, list {slow:.4}s");

        // A row tagged outside the table is still found, and named by the
        // step that tagged it.
        let mut steps = steps;
        let stray = steps.len();
        steps.push(Step::Block {
            open_pos: 0,
            kind: ROW,
            prev: PARAGRAPH,
        });
        let verdict = check_parents(&after, &kinds, &steps);
        assert_eq!(verdict.as_ref().map_err(|e| e.step), Err(stray));
        assert_eq!(verdict, check_parents_by_list(&after, &kinds, &steps));
    }
}
