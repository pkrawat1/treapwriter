//! `ChangeSet` — sorted, non-overlapping sections over the *old* document.
//!
//! This is the mathematical heart of the editor (CodeMirror-6 model). All
//! positions and lengths are **UTF-16 code units**; only `Doc` ever converts
//! to/from ropey char indices.
//!
//! A `ChangeSet` describes a transformation old-doc → new-doc as a sequence of
//! [`Section`]s. `Retain(n)` passes `n` units of the old doc through unchanged;
//! `Replace` deletes a run of the old doc and inserts new text at that point.
//!
//! Deleted text and its per-character authorship are captured *inside* the
//! change (filled at apply time from the doc + `AuthorTree`) so a change is
//! self-inverting: `invert()` needs no external state. `insert_spans` carries
//! per-character authorship for the inserted text and is normally `None`
//! (meaning "attribute the whole insert to the applying/transaction author");
//! it becomes `Some` for inverted (undo) and composed multi-author changes,
//! where the insertion must reproduce specific authorship.

use crate::names::{self, Act, By, Named, Names, Stood};
use crate::rebase::Ranges;
use crate::text::{SENTINEL_CLOSE, SENTINEL_OPEN};
use serde::{Deserialize, Serialize};

/// Author identifier. The id→name/color mapping lives on the JS side.
pub type AuthorId = u16;

pub(crate) const SENTINELS: [char; 2] = [SENTINEL_OPEN, SENTINEL_CLOSE];

/// Which side a mapped position associates with when it sits exactly at an
/// insertion point.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Assoc {
    /// Stay *before* insertions made at this point.
    Before,
    /// Stay *after* insertions made at this point.
    After,
}

/// One section of a [`ChangeSet`], over the old document.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Section {
    /// Pass `n` UTF-16 units of the old doc through unchanged.
    Retain(usize),
    /// Delete `deleted` (with its authorship) and insert `insert`.
    Replace {
        insert: String,
        /// UTF-16 length of `insert` (cached; == `insert.encode_utf16().count()`).
        ins_len_u16: usize,
        deleted: String,
        /// UTF-16 length of `deleted`. On a *filled* change this equals
        /// `deleted.encode_utf16().count()`; on an *unfilled* change (fresh from
        /// [`ChangeSet::replace`]) `deleted` is empty but this is the real length.
        del_len_u16: usize,
        /// Per-character authorship of the deleted text; run lengths (UTF-16)
        /// sum to `del_len_u16` once filled.
        deleted_spans: Vec<(usize, AuthorId)>,
        /// Per-character authorship of the inserted text. `None` ⟺ the whole
        /// insert is attributed to the applying author at apply time.
        insert_spans: Option<Vec<(usize, AuthorId)>>,
    },
}

/// A transformation over the old document: sorted, non-overlapping sections.
#[derive(Clone, Debug, Default)]
pub struct ChangeSet {
    pub sections: Vec<Section>,
    pub names: Names,
}

/// The names say where the text comes from, not what the change does.
impl PartialEq for ChangeSet {
    fn eq(&self, other: &Self) -> bool {
        self.sections == other.sections
    }
}

impl Eq for ChangeSet {}

impl From<Vec<Section>> for ChangeSet {
    fn from(sections: Vec<Section>) -> Self {
        ChangeSet {
            sections,
            names: Names::default(),
        }
    }
}

impl ChangeSet {
    /// Build a single replacement over a document of `doc_len` UTF-16 units,
    /// replacing `[from, to)` with `insert`.
    ///
    /// The result is *unfilled*: `deleted`/`deleted_spans` are empty but
    /// `del_len_u16 == to - from`. The `Editor` fills them at apply time from
    /// the doc + `AuthorTree`.
    pub fn replace(doc_len: usize, from: usize, to: usize, insert: &str) -> Self {
        let from = from.min(doc_len);
        let to = to.min(doc_len).max(from);
        let ins_len_u16 = insert.encode_utf16().count();
        let mut sections = Vec::new();
        if from > 0 {
            sections.push(Section::Retain(from));
        }
        if to > from || ins_len_u16 > 0 {
            sections.push(Section::Replace {
                insert: insert.to_string(),
                ins_len_u16,
                deleted: String::new(),
                del_len_u16: to - from,
                deleted_spans: Vec::new(),
                insert_spans: None,
            });
        }
        if doc_len > to {
            sections.push(Section::Retain(doc_len - to));
        }
        sections.into()
    }

    /// Length of the old document this change applies to (UTF-16 units).
    pub fn len_before(&self) -> usize {
        self.sections
            .iter()
            .map(|s| match s {
                Section::Retain(n) => *n,
                Section::Replace { del_len_u16, .. } => *del_len_u16,
            })
            .sum()
    }

    /// Length of the new document this change produces (UTF-16 units).
    pub fn len_after(&self) -> usize {
        self.sections
            .iter()
            .map(|s| match s {
                Section::Retain(n) => *n,
                Section::Replace { ins_len_u16, .. } => *ins_len_u16,
            })
            .sum()
    }

    /// True if the change makes no modifications (all `Retain`).
    pub fn is_empty(&self) -> bool {
        self.sections
            .iter()
            .all(|s| matches!(s, Section::Retain(_)))
    }

    /// Apply this change to a plain string (text only, ignoring authorship).
    /// Used by the reference model and by callers that don't track spans.
    pub fn apply_to_string(&self, old: &str) -> String {
        let old: Vec<u16> = old.encode_utf16().collect();
        let mut out: Vec<u16> = Vec::with_capacity(self.len_after());
        let mut pos = 0usize;
        for s in &self.sections {
            match s {
                Section::Retain(n) => {
                    out.extend_from_slice(&old[pos..pos + n]);
                    pos += n;
                }
                Section::Replace {
                    insert,
                    del_len_u16,
                    ..
                } => {
                    out.extend(insert.encode_utf16());
                    pos += del_len_u16;
                }
            }
        }
        String::from_utf16(&out).expect("change boundaries are char-aligned")
    }

    /// The inverse change (over the *new* document). Requires a *filled*
    /// change. Swaps insert↔deleted; the deleted text's authorship becomes the
    /// re-insertion authorship (`insert_spans`), so undo restores original
    /// per-character attribution. The inverse's `deleted_spans` come from the
    /// original `insert_spans` when known, else are left empty for the caller
    /// to fill with the applying author (see [`ChangeSet::fill_insert_author`]).
    /// What was deleted comes back under the names it went by.
    pub fn invert(&self) -> ChangeSet {
        let sections = self
            .sections
            .iter()
            .map(|s| match s {
                Section::Retain(n) => Section::Retain(*n),
                Section::Replace {
                    insert,
                    ins_len_u16,
                    deleted,
                    del_len_u16,
                    deleted_spans,
                    insert_spans,
                } => Section::Replace {
                    insert: deleted.clone(),
                    ins_len_u16: *del_len_u16,
                    deleted: insert.clone(),
                    del_len_u16: *ins_len_u16,
                    // deletes the (previously inserted) text: authorship is the
                    // original insert authorship if known, else filled later.
                    deleted_spans: insert_spans.clone().unwrap_or_default(),
                    // re-inserts the deleted text with its original authorship.
                    insert_spans: Some(deleted_spans.clone()),
                },
            })
            .collect();
        ChangeSet {
            sections,
            names: Names {
                back: self.names.gone.clone(),
                mute: self.names.mute,
                ..Names::default()
            },
        }
    }

    /// Fill any `Replace` whose `deleted_spans` is empty (but `del_len_u16 > 0`)
    /// with a single run attributed to `author`. Used after [`invert`] on a
    /// forward change (whose `insert_spans` was `None`) so the resulting undo
    /// entry is fully filled.
    pub fn fill_insert_author(&mut self, author: AuthorId) {
        for s in &mut self.sections {
            if let Section::Replace {
                del_len_u16,
                deleted_spans,
                ..
            } = s
            {
                if *del_len_u16 > 0 && spans_total(deleted_spans) != *del_len_u16 {
                    *deleted_spans = vec![(*del_len_u16, author)];
                }
            }
        }
    }

    /// Concretize `insert_spans`: where it is `None` (and there is an insert),
    /// set it to a single run attributed to `author`. Makes a forward change
    /// fully self-describing for authorship-preserving compose/map tests.
    pub fn with_insert_author(mut self, author: AuthorId) -> ChangeSet {
        for s in &mut self.sections {
            if let Section::Replace {
                ins_len_u16,
                insert_spans,
                ..
            } = s
            {
                if *ins_len_u16 > 0 && insert_spans.is_none() {
                    *insert_spans = Some(vec![(*ins_len_u16, author)]);
                }
            }
        }
        self
    }

    /// Name everything it deletes as taken by `by`.
    pub fn name_deleted(&mut self, by: By) {
        let len = self.sections.iter().map(|s| match s {
            Section::Retain(_) => 0,
            Section::Replace { del_len_u16, .. } => *del_len_u16,
        });
        let whole = Named::new(by, 0, 0, len.sum());
        self.names.gone = Some(whole).filter(|n| n.len > 0).into_iter().collect();
    }

    /// Make a peer's change that the server took as step `number` ready to be
    /// rebased over. What it deletes gets its names from that number, and
    /// names it brings along that no client would have sent are dropped.
    pub(crate) fn number(&mut self, number: u64) {
        self.name_deleted(By::Sent(number));
        // No delete is this long, and sums with it cannot overflow.
        const LONGEST: usize = i32::MAX as usize;
        let earlier = |n: &Named| {
            let known = matches!(n.by, By::Sent(step) if step < number);
            known && n.unit.checked_add(n.len).is_some_and(|end| end <= LONGEST)
        };
        self.names.also.retain(|n| n.len > 0 && earlier(n));
        self.names.also.iter_mut().for_each(|n| n.at = 0);
        if self.names.back.is_empty() && self.names.stood.is_empty() {
            return;
        }
        let text = self.inserted_text();
        let mut end = 0usize;
        self.names.stood.retain(|n| {
            let to = n.at.checked_add(n.len).filter(|to| n.len > 0 && *to <= text.len());
            let known = matches!(n.by, By::Sent(step) if step < number) && n.unit < LONGEST;
            let sound = known && n.at >= end && to.is_some_and(|to| whole_chars(&text, n.at, to));
            if sound {
                end = n.at + n.len;
            }
            sound
        });
        end = 0;
        self.names.back.retain(|n| {
            let to = n.at.checked_add(n.len).filter(|to| *to <= text.len());
            let sound = to.is_some_and(|to| {
                n.at >= end && whole_chars(&text, n.at, to) && earlier(n)
            });
            if sound {
                end = n.at + n.len;
            }
            sound
        });
    }

    /// What it inserts, every section's laid end to end.
    pub(crate) fn inserted_text(&self) -> Vec<u16> {
        let texts = self.sections.iter().filter_map(|s| match s {
            Section::Retain(_) => None,
            Section::Replace { insert, .. } => Some(insert),
        });
        texts.flat_map(|t| t.encode_utf16()).collect()
    }

    /// Map a position in the old doc to the new doc after this change.
    /// Clamps `pos` into `[0, len_before]`. `assoc` decides which side an
    /// exactly-on-a-seam position sticks to: `Before` stays left of insertions
    /// at that seam, `After` moves past them.
    pub fn map_pos(&self, pos: usize, assoc: Assoc) -> usize {
        let pos = pos.min(self.len_before());
        let mut old = 0usize;
        let mut new = 0usize;
        for s in &self.sections {
            match s {
                Section::Retain(n) => {
                    if pos < old + n {
                        return new + (pos - old);
                    }
                    if pos == old + n && assoc == Assoc::Before {
                        // Sticks to the end of this kept run; an insertion in the
                        // next section must not pull it right.
                        return new + n;
                    }
                    // pos == old + n with Assoc::After: fall through so a
                    // following insertion can claim it.
                    old += n;
                    new += n;
                }
                Section::Replace {
                    ins_len_u16,
                    del_len_u16,
                    ..
                } => {
                    let end = old + del_len_u16;
                    if pos == old {
                        return match assoc {
                            Assoc::Before => new,
                            Assoc::After => new + ins_len_u16,
                        };
                    }
                    if pos < end {
                        // Interior of the replaced range → collapse to the seam.
                        return match assoc {
                            Assoc::Before => new,
                            Assoc::After => new + ins_len_u16,
                        };
                    }
                    if pos == end && assoc == Assoc::Before {
                        return new + ins_len_u16;
                    }
                    old = end;
                    new += ins_len_u16;
                }
            }
        }
        new
    }

    /// Where the unit at `at` of the document this change leaves is from.
    pub fn source_of(&self, at: usize) -> Source {
        let (mut old, mut new, mut off) = (0usize, 0usize, 0usize);
        for s in &self.sections {
            match s {
                Section::Retain(n) => {
                    if at < new + n {
                        break;
                    }
                    old += n;
                    new += n;
                }
                Section::Replace {
                    ins_len_u16,
                    del_len_u16,
                    ..
                } => {
                    if at < new + ins_len_u16 {
                        return Source::Inserted(off + at - new);
                    }
                    old += del_len_u16;
                    new += ins_len_u16;
                    off += ins_len_u16;
                }
            }
        }
        Source::Kept(old + at - new)
    }

    /// Compose `self` (applied first) with `other` (applied second). Both must
    /// be *filled*. Result maps `self`'s old doc directly to `other`'s new doc.
    ///
    /// Section-walking merge over the middle document: text `self` inserts and
    /// `other` then deletes cancels (appears in neither side); text `self`
    /// retained that `other` deletes surfaces as a deletion with `other`'s
    /// captured authorship; authorship spans compose likewise.
    pub fn compose(&self, other: &ChangeSet) -> ChangeSet {
        debug_assert_eq!(
            self.len_after(),
            other.len_before(),
            "compose: middle doc length mismatch"
        );
        let a = flatten(self, TokOrder::DelFirst);
        let b = flatten(other, TokOrder::DelFirst);
        let mut out = Builder::new();
        out.names = self.names.of_step();
        out.names.also.extend(&other.names.also);
        out.names.mute |= other.names.mute;
        let (mut ai, mut aoff) = (0usize, 0usize);
        let (mut bi, mut boff) = (0usize, 0usize);
        loop {
            // Zero-width, emitted as soon as the cursor reaches them.
            if ai < a.len() {
                if let Tok::Del { text, spans, names } = &a[ai] {
                    out.delete(text, spans, names);
                    ai += 1;
                    aoff = 0;
                    continue;
                }
            }
            if bi < b.len() {
                if let Tok::Ins { text, spans, names, stood } = &b[bi] {
                    out.insert(text, spans.as_deref(), names, stood);
                    bi += 1;
                    boff = 0;
                    continue;
                }
            }
            if ai >= a.len() || bi >= b.len() {
                break;
            }
            let arem = target_width(&a[ai]) - aoff;
            let brem = source_width(&b[bi]) - boff;
            let l = arem.min(brem);
            match (&a[ai], &b[bi]) {
                (Tok::Keep(_), Tok::Keep(_)) => out.retain(l),
                (Tok::Keep(_), Tok::Del { text, spans, names }) => {
                    // original text `other` deletes: authorship from `other`.
                    let to = boff + l;
                    let spans = slice_spans(spans, boff, to);
                    out.delete(&text[boff..to], &spans, &names::slice(names, boff, to));
                }
                (Tok::Ins { text, spans, names, stood }, Tok::Keep(_)) => {
                    // `self`-inserted text that survives.
                    let to = aoff + l;
                    let sp = spans.as_ref().map(|s| slice_spans(s, aoff, to));
                    let names = names::slice(names, aoff, to);
                    let stood = names::slice_stood(stood, aoff, to);
                    out.insert(&text[aoff..to], sp.as_deref(), &names, &stood);
                }
                (Tok::Ins { .. }, Tok::Del { .. }) => { /* inserted then deleted: cancels */ }
                _ => unreachable!("zero-width tokens handled above"),
            }
            aoff += l;
            if aoff == target_width(&a[ai]) {
                ai += 1;
                aoff = 0;
            }
            boff += l;
            if boff == source_width(&b[bi]) {
                bi += 1;
                boff = 0;
            }
        }
        out.finish()
    }

    /// OT transform: map `self` so it can be applied *after* `over` (both were
    /// built over the same old doc). Result is over `over`'s new doc.
    ///
    /// `before` breaks insertion ties at the same position: `before == false`
    /// puts `over`'s insertion first (the authority wins during a rebase);
    /// `before == true` puts `self`'s insertion first. A deletion in `self`
    /// never removes text `over` inserted — it splits around it — and shrinks
    /// where it overlaps text `over` already deleted (the overlapping slice of
    /// `self`'s captured deleted text/spans is dropped).
    ///
    /// The source of an image is the exception: it is one thing to the user,
    /// so what one change puts inside it goes when the other deletes it.
    pub fn map(&self, over: &ChangeSet, before: bool) -> ChangeSet {
        self.map_tied(over, if before { Tie::Before } else { Tie::After })
    }

    /// This change of ours after `theirs`, which the server put first, and
    /// `theirs` after ours. Text both put in at one place goes in the server's
    /// order, unless what [`Names::stood`] says of it asks for ours first (see
    /// [`Beside::goes_ahead`]).
    pub(crate) fn meet(&self, theirs: &ChangeSet) -> (ChangeSet, ChangeSet) {
        (self.map_tied(theirs, Tie::Ours), theirs.map_tied(self, Tie::Theirs))
    }

    fn map_tied(&self, over: &ChangeSet, tie: Tie) -> ChangeSet {
        debug_assert_eq!(
            self.len_before(),
            over.len_before(),
            "map: base doc length mismatch"
        );
        let ours = over.inserts_in_deleted_images(self);
        let theirs = self.inserts_in_deleted_images(over);
        if ours.is_empty() && theirs.is_empty() {
            return self.map_text(over, tie);
        }
        let (less, _) = self.without_inserted(&ours);
        let (over_less, drop) = over.without_inserted(&theirs);
        drop.compose(&less.map_text(&over_less, tie))
    }

    fn map_text(&self, over: &ChangeSet, tie: Tie) -> ChangeSet {
        let s = flatten(self, TokOrder::InsFirst);
        let o = flatten_over_map(over);
        let mut out = Builder::new();
        out.names = self.names.of_step();
        let (mut si, mut soff) = (0usize, 0usize);
        let (mut oi, mut ooff) = (0usize, 0usize);
        loop {
            let s_ins = si < s.len() && matches!(s[si], Tok::Ins { .. });
            let o_ins = match o.get(oi) {
                Some(OTok::Ins(len, beside)) => Some((*len, *beside)),
                _ => None,
            };
            if let Some((len, beside)) = o_ins {
                let first = s_ins
                    && match tie {
                        Tie::Before => true,
                        Tie::After => false,
                        Tie::Ours => s[si].beside().goes_ahead(beside),
                        Tie::Theirs => !beside.goes_ahead(s[si].beside()),
                    };
                if first {
                    emit_self_ins(&mut out, &s[si], behind(&o, oi, ooff));
                    si += 1;
                } else {
                    out.retain(len);
                    oi += 1;
                }
                continue;
            }
            if s_ins {
                emit_self_ins(&mut out, &s[si], behind(&o, oi, ooff));
                si += 1;
                continue;
            }
            if si >= s.len() || oi >= o.len() {
                break;
            }
            let srem = source_width(&s[si]) - soff;
            let orem = omap_width(&o[oi]) - ooff;
            let l = srem.min(orem);
            match (&o[oi], &s[si]) {
                (OTok::Keep(_), Tok::Keep(_)) => out.retain(l),
                (OTok::Keep(_), Tok::Del { text, spans, names }) => {
                    let to = soff + l;
                    let spans = slice_spans(spans, soff, to);
                    out.delete(&text[soff..to], &spans, &names::slice(names, soff, to));
                }
                // over deleted this text: self's op on it vanishes (shrink).
                (OTok::Del(..), _) => {}
                _ => unreachable!("insertions handled above"),
            }
            soff += l;
            if soff == source_width(&s[si]) {
                si += 1;
                soff = 0;
            }
            ooff += l;
            if ooff == omap_width(&o[oi]) {
                oi += 1;
                ooff = 0;
            }
        }
        out.finish()
    }

    /// The parts of this change's deleted text that `over`, built over the
    /// same document, deletes too: ascending `(start, end)` UTF-16 ranges in
    /// the deleted text of every section laid end to end. [`ChangeSet::map`]
    /// drops exactly these, and nothing in its result says which they were.
    pub fn deleted_by_both(&self, over: &ChangeSet) -> Vec<(usize, usize)> {
        let ranges = |cs: &ChangeSet| {
            let mut at = 0usize;
            let mut out: Vec<(usize, usize)> = Vec::new();
            for s in &cs.sections {
                match s {
                    Section::Retain(n) => at += n,
                    Section::Replace { del_len_u16, .. } => {
                        if *del_len_u16 > 0 {
                            out.push((at, at + del_len_u16));
                        }
                        at += del_len_u16;
                    }
                }
            }
            out
        };
        let theirs = ranges(over);
        if theirs.is_empty() {
            return Vec::new();
        }
        let mut both: Vec<(usize, usize)> = Vec::new();
        // `off` is where each of this change's deleted ranges starts in the
        // end-to-end text.
        let (mut off, mut t) = (0usize, 0usize);
        for (from, to) in ranges(self) {
            while t < theirs.len() && theirs[t].1 <= from {
                t += 1;
            }
            let mut i = t;
            while i < theirs.len() && theirs[i].0 < to {
                let (s, e) = (theirs[i].0.max(from), theirs[i].1.min(to));
                match both.last_mut() {
                    Some(last) if last.1 == off + (s - from) => last.1 = off + (e - from),
                    _ => both.push((off + (s - from), off + (e - from))),
                }
                i += 1;
            }
            off += to - from;
        }
        both
    }

    /// [`ChangeSet::deleted_by_both`] with where the same units are in what
    /// `over` deletes, and how many: `(here, there, len)`.
    pub(crate) fn deleted_with(&self, over: &ChangeSet) -> Vec<(usize, usize, usize)> {
        let here = self.deleted_by_both(over).into_iter();
        let there = over.deleted_by_both(self);
        let mut out = Vec::new();
        // Laid end to end the two lists are the same text.
        let (mut i, mut used) = (0usize, 0usize);
        for (mut from, to) in here {
            while from < to {
                let (start, end) = there[i];
                let len = (to - from).min(end - start - used);
                out.push((from, start + used, len));
                from += len;
                used += len;
                if start + used == end {
                    (i, used) = (i + 1, 0);
                }
            }
        }
        out
    }

    /// The parts of `over`'s inserted text that land strictly inside a range
    /// this change deletes, both built over the same document: ascending
    /// ranges for [`ChangeSet::without_inserted`]. [`ChangeSet::map`] keeps
    /// such text and splits around it. The ranges `absent` of the document
    /// do not count as text to be inside of.
    pub fn inserts_inside_deletes(
        &self,
        over: &ChangeSet,
        absent: &[(usize, usize)],
    ) -> Vec<(usize, usize)> {
        let mut deleted: Vec<(usize, usize)> = Vec::new();
        let mut at = 0usize;
        for s in &self.sections {
            match s {
                Section::Retain(n) => at += n,
                Section::Replace { del_len_u16, .. } => {
                    let end = at + del_len_u16;
                    match deleted.last_mut() {
                        Some(last) if last.1 == at => last.1 = end,
                        _ if end > at => deleted.push((at, end)),
                        _ => {}
                    }
                    at = end;
                }
            }
        }
        let present = |from: usize, to: usize| {
            let out = absent.iter().map(|a| a.1.min(to).saturating_sub(a.0.max(from)));
            to > from && out.sum::<usize>() < to - from
        };
        let mut out = Vec::new();
        let (mut at, mut off) = (0usize, 0usize);
        for s in &over.sections {
            match s {
                Section::Retain(n) => at += n,
                Section::Replace {
                    ins_len_u16,
                    del_len_u16,
                    ..
                } => {
                    let end = at + del_len_u16;
                    let within = |d: &(usize, usize)| {
                        d.0 < at && end < d.1 && present(d.0, at) && present(end, d.1)
                    };
                    if *ins_len_u16 > 0 && deleted.iter().any(within) {
                        out.push((off, off + ins_len_u16));
                    }
                    off += ins_len_u16;
                    at = end;
                }
            }
        }
        out
    }

    /// The parts of `over`'s inserted text that land strictly inside the
    /// source of an image, `![alt](address)` as a whole block, which this
    /// change deletes whole. Ranges as for [`ChangeSet::without_inserted`].
    pub(crate) fn inserts_in_deleted_images(&self, over: &ChangeSet) -> Vec<(usize, usize)> {
        let mut out = Vec::new();
        let (mut at, mut off) = (0usize, 0usize);
        for s in &over.sections {
            match s {
                Section::Retain(n) => at += n,
                Section::Replace {
                    ins_len_u16,
                    del_len_u16,
                    ..
                } => {
                    let end = at + del_len_u16;
                    if *ins_len_u16 > 0 && self.deletes_image_around(at, end) {
                        out.push((off, off + ins_len_u16));
                    }
                    off += ins_len_u16;
                    at = end;
                }
            }
        }
        out
    }

    /// Whether all the text `over` puts in goes into the sources of images
    /// this change deletes whole, and so goes with them.
    pub(crate) fn deletes_images_filled_by(&self, over: &ChangeSet) -> bool {
        let gone: usize = self.inserts_in_deleted_images(over).iter().map(|r| r.1 - r.0).sum();
        gone > 0 && gone == over.inserted_text().len()
    }

    /// What `over` does inside the sources of images this change deletes
    /// whole: which ranges of this change's deleted text, laid end to end,
    /// it takes out, and how many units it puts there. [`ChangeSet::map`]
    /// has this change delete those too.
    pub(crate) fn rewrites_in_deleted_images(&self, over: &ChangeSet) -> Vec<(usize, usize, usize)> {
        let mut out = Vec::new();
        let mut at = 0usize;
        for s in &over.sections {
            match s {
                Section::Retain(n) => at += n,
                Section::Replace {
                    ins_len_u16,
                    del_len_u16,
                    ..
                } => {
                    let end = at + del_len_u16;
                    if self.deletes_image_around(at, end) {
                        let from = self.deleted_before(at);
                        out.push((from, from + del_len_u16, *ins_len_u16));
                    }
                    at = end;
                }
            }
        }
        out
    }

    /// How much this change deletes in front of `pos`.
    fn deleted_before(&self, pos: usize) -> usize {
        let (mut at, mut deleted) = (0usize, 0usize);
        for s in &self.sections {
            if at >= pos {
                break;
            }
            match s {
                Section::Retain(n) => at += n,
                Section::Replace { del_len_u16, .. } => {
                    deleted += (*del_len_u16).min(pos - at);
                    at += del_len_u16;
                }
            }
        }
        deleted
    }

    /// Whether this change deletes whole an image that `[from, to)` is a part
    /// of, or a place inside of.
    fn deletes_image_around(&self, from: usize, to: usize) -> bool {
        let mut at = 0usize;
        for s in &self.sections {
            match s {
                Section::Retain(n) => at += n,
                Section::Replace {
                    deleted,
                    del_len_u16,
                    ..
                } => {
                    if at <= from && to <= at + del_len_u16 {
                        return inside_image(deleted, from - at, to - at);
                    }
                    at += del_len_u16;
                }
            }
            if at > from {
                break;
            }
        }
        false
    }

    /// Where the kept units of `ranges` of the document before this change
    /// are after it, and with them, if `inserted`, what it inserts.
    pub fn map_ranges(&self, ranges: &[(usize, usize)], inserted: bool) -> Vec<(usize, usize)> {
        let mut out: Vec<(usize, usize)> = Vec::new();
        let mut push = |from: usize, to: usize| match out.last_mut() {
            Some(last) if last.1 == from => last.1 = to,
            _ if to > from => out.push((from, to)),
            _ => {}
        };
        let (mut old, mut new) = (0usize, 0usize);
        for s in &self.sections {
            match s {
                Section::Retain(n) => {
                    for r in ranges {
                        let (from, to) = (r.0.max(old), r.1.min(old + n));
                        if from < to {
                            push(new + from - old, new + to - old);
                        }
                    }
                    old += n;
                    new += n;
                }
                Section::Replace {
                    ins_len_u16,
                    del_len_u16,
                    ..
                } => {
                    if inserted {
                        push(new, new + ins_len_u16);
                    }
                    old += del_len_u16;
                    new += ins_len_u16;
                }
            }
        }
        out
    }

    /// This change without the parts `cuts` of its inserted text (ascending
    /// ranges in the inserted text of every section laid end to end), and
    /// the change that deletes those parts from the document this one
    /// leaves. Applying this change and then the second gives the document
    /// the first result gives.
    pub fn without_inserted(&self, cuts: &[(usize, usize)]) -> (ChangeSet, ChangeSet) {
        fn retain(out: &mut Vec<Section>, n: usize) {
            if n == 0 {
                return;
            }
            if let Some(Section::Retain(last)) = out.last_mut() {
                *last += n;
            } else {
                out.push(Section::Retain(n));
            }
        }
        let mut kept: Vec<Section> = Vec::new();
        let mut cut: Vec<Section> = Vec::new();
        // `off` is where each section's insert starts in the end-to-end text.
        let (mut off, mut c) = (0usize, 0usize);
        for s in &self.sections {
            let Section::Replace {
                insert,
                ins_len_u16,
                deleted,
                del_len_u16,
                deleted_spans,
                insert_spans,
            } = s
            else {
                let Section::Retain(n) = s else { unreachable!() };
                retain(&mut kept, *n);
                retain(&mut cut, *n);
                continue;
            };
            let end = off + ins_len_u16;
            while c < cuts.len() && cuts[c].1 <= off {
                c += 1;
            }
            if c >= cuts.len() || cuts[c].0 >= end {
                kept.push(s.clone());
                retain(&mut cut, *ins_len_u16);
                off = end;
                continue;
            }
            let units: Vec<u16> = insert.encode_utf16().collect();
            let mut left: Vec<u16> = Vec::with_capacity(units.len());
            let mut left_spans: Vec<(usize, AuthorId)> = Vec::new();
            let mut at = 0usize;
            let mut keep = |from: usize, to: usize, cut: &mut Vec<Section>| {
                if to > from {
                    left.extend_from_slice(&units[from..to]);
                    if let Some(spans) = insert_spans {
                        for (len, a) in slice_spans(spans, from, to) {
                            push_span(&mut left_spans, len, a);
                        }
                    }
                    retain(cut, to - from);
                }
            };
            let mut i = c;
            while i < cuts.len() && cuts[i].0 < end {
                let from = cuts[i].0.max(off) - off;
                let to = cuts[i].1.min(end) - off;
                keep(at, from, &mut cut);
                if to > from {
                    cut.push(Section::Replace {
                        insert: String::new(),
                        ins_len_u16: 0,
                        deleted: String::from_utf16_lossy(&units[from..to]),
                        del_len_u16: to - from,
                        deleted_spans: insert_spans
                            .as_ref()
                            .map(|spans| slice_spans(spans, from, to))
                            .unwrap_or_default(),
                        insert_spans: None,
                    });
                }
                at = to;
                i += 1;
            }
            keep(at, units.len(), &mut cut);
            if !left.is_empty() || *del_len_u16 > 0 {
                kept.push(Section::Replace {
                    ins_len_u16: left.len(),
                    insert: String::from_utf16_lossy(&left),
                    deleted: deleted.clone(),
                    del_len_u16: *del_len_u16,
                    deleted_spans: deleted_spans.clone(),
                    insert_spans: insert_spans.as_ref().map(|_| left_spans),
                });
            }
            off = end;
        }
        let taken = cut_out(&self.names.back, cuts);
        let kept = ChangeSet {
            sections: kept,
            names: Names {
                back: names::take_out(&self.names.back, cuts),
                stood: names::take_out_stood(&self.names.stood, cuts),
                ..self.names.clone()
            },
        };
        let mut cut = ChangeSet::from(cut);
        cut.names.gone = taken;
        (kept, cut)
    }

    /// This change as two in turn: one that only puts in the parts `ranges`
    /// (ascending) of its inserted text, and one that does all the rest.
    pub(crate) fn split_off(&self, ranges: &[(usize, usize)]) -> (ChangeSet, ChangeSet) {
        let (mut first, mut rest) = (Builder::new(), Builder::new());
        rest.names = self.names.of_step();
        let mut off = 0usize;
        for t in flatten(self, TokOrder::InsFirst) {
            match &t {
                Tok::Keep(n) => {
                    first.retain(*n);
                    rest.retain(*n);
                }
                Tok::Ins { text, spans, names, stood } => {
                    for (from, to, apart) in cut_up(off, text.len(), ranges) {
                        let spans = spans.as_ref().map(|s| slice_spans(s, from, to));
                        let names = names::slice(names, from, to);
                        let stood = names::slice_stood(stood, from, to);
                        if apart {
                            first.insert(&text[from..to], spans.as_deref(), &names, &stood);
                            rest.retain(to - from);
                        } else {
                            rest.insert(&text[from..to], spans.as_deref(), &names, &stood);
                        }
                    }
                    off += text.len();
                }
                Tok::Del { text, spans, names } => {
                    first.retain(text.len());
                    rest.delete(text, spans, names);
                }
            }
        }
        (first.finish(), rest.finish())
    }

    /// The block tokens this change puts in or takes out that have no partner
    /// in it, when it leaves more opens than closes or the other way round:
    /// the parts of its inserted and of its deleted text, as ascending ranges
    /// in the text of every section laid end to end.
    pub fn odd_tokens(&self) -> (Ranges, Ranges) {
        // What each token does to the depth of what follows it, and whether
        // it is inserted. An up and a down next to each other cancel, and
        // the partners of what is left are elsewhere in the document.
        let mut odd: Vec<(isize, bool, usize)> = Vec::new();
        let (mut ins, mut del) = (0usize, 0usize);
        for s in &self.sections {
            let Section::Replace {
                insert,
                ins_len_u16,
                deleted,
                del_len_u16,
                ..
            } = s
            else {
                continue;
            };
            for (text, inserted, off) in [(insert, true, ins), (deleted, false, del)] {
                let mut unit = off;
                for ch in text.chars() {
                    let way = if inserted { depth_step(ch) } else { -depth_step(ch) };
                    if way != 0 && odd.last().is_some_and(|last| last.0 == -way) {
                        odd.pop();
                    } else if way != 0 {
                        odd.push((way, inserted, unit));
                    }
                    unit += ch.len_utf16();
                }
            }
            ins += ins_len_u16;
            del += del_len_u16;
        }
        let of = |inserted: bool| {
            let mine = odd.iter().filter(|o| o.1 == inserted);
            mine.map(|o| (o.2, o.2 + 1)).collect()
        };
        (of(true), of(false))
    }

    /// How many more opens than closes this change leaves.
    pub fn depth_change(&self) -> isize {
        let of = |text: &str| text.chars().map(depth_step).sum::<isize>();
        self.sections
            .iter()
            .map(|s| match s {
                Section::Retain(_) => 0,
                Section::Replace { insert, deleted, .. } => of(insert) - of(deleted),
            })
            .sum()
    }

    /// This change without the parts `not_inserted` of its inserted text and
    /// `not_deleted` of its deleted text (ranges as in
    /// [`ChangeSet::odd_tokens`]), and the change from the document this one
    /// leaves to the one that does.
    pub fn without(
        &self,
        not_inserted: &[(usize, usize)],
        not_deleted: &[(usize, usize)],
    ) -> (ChangeSet, ChangeSet) {
        let (mut change, mut rest) = (Builder::new(), Builder::new());
        change.names = self.names.of_step();
        let (mut ins, mut del) = (0usize, 0usize);
        for t in flatten(self, TokOrder::InsFirst) {
            match &t {
                Tok::Keep(n) => {
                    change.retain(*n);
                    rest.retain(*n);
                }
                Tok::Ins { text, spans, names, stood } => {
                    for (from, to, out) in cut_up(ins, text.len(), not_inserted) {
                        let spans = spans.as_ref().map(|s| slice_spans(s, from, to));
                        let names = names::slice(names, from, to);
                        if out {
                            let spans = spans.as_deref().unwrap_or_default();
                            rest.delete(&text[from..to], spans, &names);
                        } else {
                            let stood = names::slice_stood(stood, from, to);
                            change.insert(&text[from..to], spans.as_deref(), &names, &stood);
                            rest.retain(to - from);
                        }
                    }
                    ins += text.len();
                }
                Tok::Del { text, spans, names } => {
                    for (from, to, out) in cut_up(del, text.len(), not_deleted) {
                        let spans = slice_spans(spans, from, to);
                        let names = names::slice(names, from, to);
                        if out {
                            change.retain(to - from);
                            rest.insert(&text[from..to], Some(&spans), &names, &[]);
                        } else {
                            change.delete(&text[from..to], &spans, &names);
                        }
                    }
                    del += text.len();
                }
            }
        }
        (change.finish(), rest.finish())
    }

    /// This change over the document `swap` leaves, and `swap` over the
    /// document this change leaves; doing either pair in turn gives the same
    /// text. An insert at `swap.from` stays before both stretches and one at
    /// `swap.mid` stays with the first. The flag says whether the change's
    /// own deleted or inserted text now runs in another order.
    pub fn over_swap(&self, swap: Swap) -> (ChangeSet, Swap, bool) {
        self.over_swap_joining(swap, [0, 1, 3])
    }

    /// [`ChangeSet::over_swap`] where inserts at `swap.from`, `swap.mid` and
    /// `swap.to` go with the parts `joins` of the document: 0 is before both
    /// stretches, 1 and 2 are the stretches as they come before the swap, and 3 is
    /// behind both.
    pub(crate) fn over_swap_joining(&self, swap: Swap, joins: [usize; 3]) -> (ChangeSet, Swap, bool) {
        let ends = [swap.from, swap.mid, swap.to, usize::MAX];
        let mut parts: [Vec<Tok>; 4] = Default::default();
        let mut at = 0usize;
        for t in flatten(self, TokOrder::InsFirst) {
            if let Tok::Ins { .. } = t {
                let part = match at {
                    p if p < swap.from => 0,
                    p if p == swap.from => joins[0],
                    p if p < swap.mid => 1,
                    p if p == swap.mid => joins[1],
                    p if p < swap.to => 2,
                    p if p == swap.to => joins[2],
                    _ => 3,
                };
                parts[part].push(t);
                continue;
            }
            let (end, mut off) = (at + source_width(&t), 0usize);
            for (part, &stop) in ends.iter().enumerate() {
                let n = stop.min(end).saturating_sub(at);
                if n == 0 {
                    continue;
                }
                parts[part].push(match &t {
                    Tok::Del { text, spans, names } => Tok::Del {
                        text: text[off..off + n].to_vec(),
                        spans: slice_spans(spans, off, off + n),
                        names: names::slice(names, off, off + n),
                    },
                    _ => Tok::Keep(n),
                });
                at += n;
                off += n;
            }
        }
        let has = |part: usize, ins: bool| {
            parts[part].iter().any(|t| match t {
                Tok::Ins { .. } => ins,
                Tok::Del { .. } => !ins,
                Tok::Keep(_) => false,
            })
        };
        let reordered = [true, false].into_iter().any(|ins| has(1, ins) && has(2, ins));
        let len = |part: usize| parts[part].iter().map(target_width).sum::<usize>();
        let from = len(0);
        let mid = from + len(1);
        let after = Swap {
            from,
            mid,
            to: mid + len(2),
        };
        let mut out = Builder::new();
        out.names = self.names.of_step();
        for t in [0, 2, 1, 3].into_iter().flat_map(|part| &parts[part]) {
            match t {
                Tok::Keep(n) => out.retain(*n),
                Tok::Del { text, spans, names } => out.delete(text, spans, names),
                Tok::Ins { text, spans, names, stood } => {
                    out.insert(text, spans.as_deref(), names, stood);
                }
            }
        }
        (out.finish(), after, reordered)
    }
}

/// Whether `[from, to)` of `text` is a part of the source of an image that is
/// a whole block of it, or a place inside of one.
pub(crate) fn inside_image(text: &str, from: usize, to: usize) -> bool {
    let mut start = 0usize;
    text.contains("![")
        && text.split(SENTINELS).any(|block| {
            let end = start + block.encode_utf16().count();
            let part = start <= from && to <= end && to - from < end - start;
            let inside = part && (from < to || (start < from && to < end));
            start = end + 1;
            inside && is_image(block)
        })
}

/// Where `cs` first changes anything.
pub(crate) fn first_change(cs: &ChangeSet) -> usize {
    let kept = cs.sections.iter().map_while(|s| match s {
        Section::Retain(n) => Some(*n),
        Section::Replace { .. } => None,
    });
    kept.sum()
}

/// Whether the text of a block is the source of an image.
pub(crate) fn is_image(block: &str) -> bool {
    block.starts_with("![") && block.contains("](") && block.ends_with(')')
}

/// `[from, mid)` and `[mid, to)`, two stretches of a document that change
/// places.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Swap {
    pub from: usize,
    pub mid: usize,
    pub to: usize,
}

impl Swap {
    /// Where the unit at `p` goes.
    pub fn unit(&self, p: usize) -> usize {
        if p < self.from || p >= self.to {
            p
        } else if p < self.mid {
            p + (self.to - self.mid)
        } else {
            p - (self.mid - self.from)
        }
    }

    /// The parts of `[from, to)` that stay in one piece, each with where it
    /// starts afterwards.
    pub fn pieces(&self, from: usize, to: usize) -> Vec<(usize, usize, usize)> {
        let mut out = Vec::new();
        let mut at = from;
        for stop in [self.from, self.mid, self.to, usize::MAX] {
            let end = stop.min(to);
            if at < end {
                out.push((at, end, self.unit(at)));
                at = end;
            }
        }
        out
    }
}

/// Where a unit of a changed document is from (see [`ChangeSet::source_of`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    /// This unit of the inserted text of every section laid end to end.
    Inserted(usize),
    /// This unit of the document before the change.
    Kept(usize),
}

/// Whether `[from, to)` is not empty and cuts no surrogate pair of `text`.
pub(crate) fn whole_chars(text: &[u16], from: usize, to: usize) -> bool {
    let low = |u: Option<&u16>| u.is_some_and(|u| (0xdc00..0xe000).contains(u));
    from < to && !low(text.get(from)) && !low(text.get(to))
}

pub(crate) fn depth_step(ch: char) -> isize {
    match ch {
        SENTINEL_OPEN => 1,
        SENTINEL_CLOSE => -1,
        _ => 0,
    }
}

/// `[0, len)` cut where `cuts`, counted from `len` starting at `off`, begin
/// and end, with whether each piece is in one of them.
fn cut_up(off: usize, len: usize, cuts: &[(usize, usize)]) -> Vec<(usize, usize, bool)> {
    let mut out = Vec::new();
    let mut at = 0usize;
    for &(from, to) in cuts {
        let (from, to) = (from.max(off) - off, to.max(off) - off);
        let (from, to) = (from.min(len), to.min(len));
        if from >= to {
            continue;
        }
        if from > at {
            out.push((at, from, false));
        }
        out.push((from, to, true));
        at = to;
    }
    if at < len {
        out.push((at, len, false));
    }
    out
}

// ---------------------------------------------------------------------------
// Span helpers (run-length authorship, coalesced)
// ---------------------------------------------------------------------------

fn spans_total(spans: &[(usize, AuthorId)]) -> usize {
    spans.iter().map(|(n, _)| *n).sum()
}

/// Append a run, coalescing with the previous run of the same author.
pub(crate) fn push_span(out: &mut Vec<(usize, AuthorId)>, len: usize, author: AuthorId) {
    if len == 0 {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last.1 == author {
            last.0 += len;
            return;
        }
    }
    out.push((len, author));
}

/// The names of the parts `cuts` of a text, laid end to end.
fn cut_out(of: &[Named], cuts: &[(usize, usize)]) -> Vec<Named> {
    let mut out = Vec::new();
    let mut off = 0usize;
    for &(from, to) in cuts.iter().filter(|_| !of.is_empty()) {
        for n in names::slice(of, from, to) {
            names::push(&mut out, Named { at: off + n.at, ..n });
        }
        off += to - from;
    }
    out
}

/// Slice a run-length span list to `[start, end)` (UTF-16 units), coalesced.
pub(crate) fn slice_spans(spans: &[(usize, AuthorId)], start: usize, end: usize) -> Vec<(usize, AuthorId)> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    for &(len, a) in spans {
        if pos >= end {
            break;
        }
        let s = pos.max(start);
        let e = (pos + len).min(end);
        if e > s {
            push_span(&mut out, e - s, a);
        }
        pos += len;
    }
    out
}

// ---------------------------------------------------------------------------
// Builder — accumulates sections, coalescing retains and folding contiguous
// delete/insert ops into a single Replace.
// ---------------------------------------------------------------------------

struct Pend {
    ins: Vec<u16>,
    ins_spans: Option<Vec<(usize, AuthorId)>>,
    /// None = no insert yet, Some(true) = attributed, Some(false) = default.
    ins_kind: Option<bool>,
    del: Vec<u16>,
    del_spans: Vec<(usize, AuthorId)>,
}

impl Pend {
    fn new() -> Self {
        Pend {
            ins: Vec::new(),
            ins_spans: None,
            ins_kind: None,
            del: Vec::new(),
            del_spans: Vec::new(),
        }
    }
}

struct Builder {
    out: Vec<Section>,
    pend: Option<Pend>,
    names: Names,
    /// Units inserted and deleted so far.
    ins: usize,
    del: usize,
}

impl Builder {
    fn new() -> Self {
        Builder {
            out: Vec::new(),
            pend: None,
            names: Names::default(),
            ins: 0,
            del: 0,
        }
    }

    fn flush(&mut self) {
        if let Some(p) = self.pend.take() {
            if p.ins.is_empty() && p.del.is_empty() {
                return;
            }
            let insert = String::from_utf16(&p.ins).expect("char-aligned");
            let deleted = String::from_utf16(&p.del).expect("char-aligned");
            self.out.push(Section::Replace {
                ins_len_u16: p.ins.len(),
                insert,
                del_len_u16: p.del.len(),
                deleted,
                deleted_spans: p.del_spans,
                insert_spans: p.ins_spans,
            });
        }
    }

    fn retain(&mut self, n: usize) {
        if n == 0 {
            return;
        }
        self.flush();
        if let Some(Section::Retain(last)) = self.out.last_mut() {
            *last += n;
        } else {
            self.out.push(Section::Retain(n));
        }
    }

    fn delete(&mut self, text: &[u16], spans: &[(usize, AuthorId)], names: &[Named]) {
        if text.is_empty() {
            return;
        }
        for &n in names {
            names::push(&mut self.names.gone, Named { at: self.del + n.at, ..n });
        }
        self.del += text.len();
        let p = self.pend.get_or_insert_with(Pend::new);
        p.del.extend_from_slice(text);
        for &(len, a) in spans {
            push_span(&mut p.del_spans, len, a);
        }
    }

    fn insert(
        &mut self,
        text: &[u16],
        spans: Option<&[(usize, AuthorId)]>,
        names: &[Named],
        stood: &[Stood],
    ) {
        if text.is_empty() {
            return;
        }
        for &n in names {
            names::push(&mut self.names.back, Named { at: self.ins + n.at, ..n });
        }
        for &n in stood {
            names::push_stood(&mut self.names.stood, Stood { at: self.ins + n.at, ..n });
        }
        self.ins += text.len();
        let attributed = spans.is_some();
        // Avoid mixing attributed and default-attributed inserts in one Replace;
        // split into adjacent Replace sections instead (both correct on apply).
        if let Some(p) = &self.pend {
            if !p.ins.is_empty() && p.ins_kind == Some(!attributed) {
                self.flush();
            }
        }
        let p = self.pend.get_or_insert_with(Pend::new);
        p.ins.extend_from_slice(text);
        if attributed {
            let sp = p.ins_spans.get_or_insert_with(Vec::new);
            for &(len, a) in spans.unwrap() {
                push_span(sp, len, a);
            }
        }
        p.ins_kind = Some(attributed);
    }

    fn finish(mut self) -> ChangeSet {
        self.flush();
        ChangeSet {
            sections: self.out,
            names: self.names,
        }
    }
}

// ---------------------------------------------------------------------------
// Flatten token streams — `compose` and `map` both section-walk two
// changesets in lockstep, and both first explode each `ChangeSet` into a
// linear Keep/Ins/Del event stream: a `Replace` is really two independent
// events (an old-doc deletion, a new-doc insertion) that must interleave with
// the other stream individually rather than as one atomic unit.
//
// The token shape is shared (`Tok`), but two properties vary per caller and
// are threaded through explicitly since neither reduces to a single rule:
//
//   - Push order (`TokOrder`). `compose`'s two streams (`self`→mid,
//     `other`→mid) both walk the *middle* doc and push delete-before-insert,
//     mirroring a Replace's own del-then-ins halves. `map`'s self-stream
//     walks the *base* doc (shared with `over`) and pushes
//     insert-before-delete: the insertion is a zero-base-width point event
//     that must resolve position ties against `over` before the
//     (base-width) deletion is matched against it. (Verified empirically,
//     not just by inspection: `compose_equals_sequential` and
//     `tp1_convergence` in tests/property.rs generate random
//     insert+delete-in-one-Replace sections and would catch a swapped order.)
//
//   - Width rule (`target_width` vs `source_width`). Which is "zero-width"
//     depends on whether the anchor document is this changeset's own source
//     or target: `compose`'s `self`-stream is anchored over its own target
//     (mid is what `self` produces), so `Ins` carries the width there;
//     `compose`'s `other`-stream and `map`'s self-stream are anchored over
//     their own source (mid, base respectively — what they consume), so
//     `Del` carries the width for both.
// ---------------------------------------------------------------------------

enum TokOrder {
    DelFirst,
    InsFirst,
}

enum Tok {
    Keep(usize),
    Ins {
        text: Vec<u16>,
        spans: Option<Vec<(usize, AuthorId)>>,
        names: Vec<Named>,
        stood: Vec<Stood>,
    },
    Del {
        text: Vec<u16>,
        spans: Vec<(usize, AuthorId)>,
        names: Vec<Named>,
    },
}

impl Tok {
    fn beside(&self) -> Beside {
        match self {
            Tok::Ins { names, stood, .. } => Beside::of(names, stood),
            _ => Beside::Other(false),
        }
    }
}

/// Width counting `Ins` as this changeset's own real (target-doc) content.
fn target_width(t: &Tok) -> usize {
    match t {
        Tok::Keep(n) => *n,
        Tok::Ins { text, .. } => text.len(),
        Tok::Del { .. } => 0,
    }
}

/// Width counting `Del` as this changeset's own real (source-doc) content.
fn source_width(t: &Tok) -> usize {
    match t {
        Tok::Keep(n) => *n,
        Tok::Del { text, .. } => text.len(),
        Tok::Ins { .. } => 0,
    }
}

fn flatten(cs: &ChangeSet, order: TokOrder) -> Vec<Tok> {
    let mut v = Vec::new();
    // Where each section's text starts in all of it laid end to end.
    let (mut ins_at, mut del_at) = (0usize, 0usize);
    for s in &cs.sections {
        match s {
            Section::Retain(n) => v.push(Tok::Keep(*n)),
            Section::Replace {
                insert,
                deleted,
                deleted_spans,
                insert_spans,
                del_len_u16,
                ins_len_u16,
            } => {
                let del = (*del_len_u16 > 0).then(|| Tok::Del {
                    text: deleted.encode_utf16().collect(),
                    spans: deleted_spans.clone(),
                    names: names::slice(&cs.names.gone, del_at, del_at + del_len_u16),
                });
                let ins = (*ins_len_u16 > 0).then(|| Tok::Ins {
                    text: insert.encode_utf16().collect(),
                    spans: insert_spans.clone(),
                    names: names::slice(&cs.names.back, ins_at, ins_at + ins_len_u16),
                    stood: names::slice_stood(&cs.names.stood, ins_at, ins_at + ins_len_u16),
                });
                ins_at += ins_len_u16;
                del_at += del_len_u16;
                match order {
                    TokOrder::DelFirst => {
                        v.extend(del);
                        v.extend(ins);
                    }
                    TokOrder::InsFirst => {
                        v.extend(ins);
                        v.extend(del);
                    }
                }
            }
        }
    }
    v
}

// ---------------------------------------------------------------------------
// `over`-side stream for `map`: widths, and the names of what goes (its
// deleted text never reaches `self`'s output, so it doesn't need to carry
// text/spans like `Tok` does);
// anchored over the base doc same as `map`'s self-stream, so `Ins` is the
// zero-width variant here too.
// ---------------------------------------------------------------------------

enum OTok {
    Keep(usize),
    Del(usize, Vec<Named>),
    Ins(usize, Beside),
}

fn omap_width(t: &OTok) -> usize {
    match t {
        OTok::Keep(n) | OTok::Del(n, _) => *n,
        OTok::Ins(..) => 0,
    }
}

/// What is right before a text that a change puts in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Beside {
    /// Text of the same person ([`By::Nobody`]).
    Own,
    /// A unit that has gone.
    Dead,
    /// Nothing that is known. `true` for deleted text on its way back, whose
    /// place is what [`crate::dead::Dead`] has it for.
    Other(bool),
}

impl Beside {
    /// Whether our text goes ahead of theirs at one place, though the server
    /// has theirs first. What a person goes on typing belongs to what they
    /// typed. And text with nothing gone before it was ahead of all that had
    /// gone from the place, so also of what stands behind a part of that.
    fn goes_ahead(self, theirs: Beside) -> bool {
        match self {
            Beside::Own => theirs != Beside::Own,
            Beside::Other(false) => theirs == Beside::Dead,
            _ => false,
        }
    }

    fn of(names: &[Named], stood: &[Stood]) -> Beside {
        match stood.iter().find(|s| s.at == 0) {
            Some(s) if s.by == By::Nobody => Beside::Own,
            Some(s) if !s.past => Beside::Dead,
            _ => Beside::Other(!names.is_empty()),
        }
    }
}

/// Who is first where two changes put text in at one place.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Tie {
    Before,
    After,
    /// The change that is mapped is ours in [`ChangeSet::meet`].
    Ours,
    Theirs,
}

/// What came to be right before a text as it was mapped, if not what was.
#[derive(Clone, Copy)]
enum Behind {
    Same,
    /// Text of the other change, by the same person or not.
    Text { own: bool },
    /// A unit that went, by its name.
    Gone(Option<(By, usize)>),
}

/// Where the text stood before an earlier delete is nearer than a unit that
/// goes now, unless other text has come between.
fn emit_self_ins(out: &mut Builder, t: &Tok, behind: Behind) {
    let Tok::Ins { text, spans, names, stood } = t else { return };
    let now = |mut s: Stood| {
        let own = s.by == By::Nobody;
        match behind {
            Behind::Same => {}
            Behind::Text { own: true } if own => {}
            Behind::Text { .. } if !own => s.past = true,
            Behind::Text { .. } => return None,
            Behind::Gone(unit) if own || s.past && unit.is_some() => return None,
            Behind::Gone(_) => {}
        }
        Some(s)
    };
    let mut stood: Vec<Stood> = stood.iter().copied().filter_map(now).collect();
    if let (Behind::Gone(Some((by, unit))), true) = (behind, stood.is_empty()) {
        stood.push(Stood { by, unit, at: 0, len: text.len(), past: false });
    }
    out.insert(text, spans.as_deref(), names, &stood);
}

/// What is before the place `off` into `o[i]`.
fn behind(o: &[OTok], i: usize, off: usize) -> Behind {
    let (tok, off) = if off > 0 { (o.get(i), Some(off)) } else { (o[..i].last(), None) };
    match tok {
        None | Some(OTok::Keep(_)) => Behind::Same,
        Some(OTok::Ins(_, beside)) => Behind::Text { own: *beside == Beside::Own },
        Some(OTok::Del(len, names)) => {
            let last = off.unwrap_or(*len) - 1;
            let n = names.iter().find(|n| (n.at..n.at + n.len).contains(&last));
            Behind::Gone(n.map(|n| (n.by, n.unit + last - n.at)))
        }
    }
}

fn flatten_over_map(cs: &ChangeSet) -> Vec<OTok> {
    let mut v = Vec::new();
    let (mut ins_at, mut del_at) = (0usize, 0usize);
    for s in &cs.sections {
        match s {
            Section::Retain(n) => v.push(OTok::Keep(*n)),
            Section::Replace {
                del_len_u16,
                ins_len_u16,
                ..
            } => {
                if *ins_len_u16 > 0 {
                    let end = ins_at + ins_len_u16;
                    let back = names::slice(&cs.names.back, ins_at, end);
                    let stood = names::slice_stood(&cs.names.stood, ins_at, end);
                    v.push(OTok::Ins(*ins_len_u16, Beside::of(&back, &stood)));
                    ins_at = end;
                }
                if *del_len_u16 > 0 {
                    let names = names::slice(&cs.names.gone, del_at, del_at + del_len_u16);
                    v.push(OTok::Del(*del_len_u16, names));
                    del_at += del_len_u16;
                }
            }
        }
    }
    v
}

// ---------------------------------------------------------------------------
// serde wire format:
//   {"sections":[{"retain":n}|{"replace":{"insert":s,"deleted":s,
//                 "deletedSpans":[[n,a],…],"insertSpans":[[n,a],…]?}}]}
// Lengths are recomputed on deserialize, so the wire stays compact. A change
// that puts deleted text back adds "back":[[step,unit,at,len],…], and one
// whose text an earlier delete had taken "also":[[step,unit,len],…], and one
// that inserts where a delete had taken the text around
// "stood":[[step,unit,at,len],…] (see `crate::names`). What an undo, a redo or a
// repair is made of has "act":{"does":…,"before":n,"after":n,"of":[[from,to],…]}.
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplaceWire {
    insert: String,
    deleted: String,
    deleted_spans: Vec<(usize, AuthorId)>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    insert_spans: Option<Vec<(usize, AuthorId)>>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum SectionWire {
    Retain(usize),
    Replace(ReplaceWire),
}

#[derive(Serialize, Deserialize)]
struct ChangeSetWire {
    sections: Vec<SectionWire>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    back: Vec<(u64, usize, usize, usize)>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    also: Vec<(u64, usize, usize)>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    stood: Vec<(u64, usize, usize, usize)>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    act: Option<Act>,
}

fn to_wire(s: &Section) -> SectionWire {
    match s {
        Section::Retain(n) => SectionWire::Retain(*n),
        Section::Replace {
            insert,
            deleted,
            deleted_spans,
            insert_spans,
            ..
        } => SectionWire::Replace(ReplaceWire {
            insert: insert.clone(),
            deleted: deleted.clone(),
            deleted_spans: deleted_spans.clone(),
            insert_spans: insert_spans.clone(),
        }),
    }
}

fn from_wire(s: SectionWire) -> Section {
    match s {
        SectionWire::Retain(n) => Section::Retain(n),
        SectionWire::Replace(r) => Section::Replace {
            ins_len_u16: r.insert.encode_utf16().count(),
            insert: r.insert,
            del_len_u16: r.deleted.encode_utf16().count(),
            deleted: r.deleted,
            deleted_spans: r.deleted_spans,
            insert_spans: r.insert_spans,
        },
    }
}

impl Serialize for ChangeSet {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let sent = |n: &Named| match n.by {
            By::Sent(step) => Some((step, *n)),
            By::Own(_) | By::Nobody | By::Along(_) => None,
        };
        let (back, also) = (&self.names.back, &self.names.also);
        let stood = self.names.stood.iter().filter_map(|n| match n.by {
            By::Sent(step) if self.names.tells(n) => Some((step, n.unit, n.at, n.len)),
            _ => None,
        });
        ChangeSetWire {
            sections: self.sections.iter().map(to_wire).collect(),
            back: back.iter().filter_map(sent).map(|(s, n)| (s, n.unit, n.at, n.len)).collect(),
            also: also.iter().filter_map(sent).map(|(s, n)| (s, n.unit, n.len)).collect(),
            stood: stood.collect(),
            act: self.names.act.clone(),
        }
        .serialize(s)
    }
}

impl<'de> Deserialize<'de> for ChangeSet {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let w = ChangeSetWire::deserialize(d)?;
        let named = |step, unit, at, len| Named::new(By::Sent(step), unit, at, len);
        let stood = |(step, unit, at, len)| Stood { by: By::Sent(step), unit, at, len, past: false };
        Ok(ChangeSet {
            sections: w.sections.into_iter().map(from_wire).collect(),
            names: Names {
                back: w.back.into_iter().map(|(s, unit, at, len)| named(s, unit, at, len)).collect(),
                gone: Vec::new(),
                mute: false,
                also: w.also.into_iter().map(|(s, unit, len)| named(s, unit, 0, len)).collect(),
                stood: w.stood.into_iter().map(stood).collect(),
                act: w.act,
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build a *filled* replace change directly (for unit tests). `deleted` is
    /// attributed to `del_author`, `insert` (if `ins_author` is `Some`) too.
    fn filled(
        doc_len: usize,
        from: usize,
        to: usize,
        deleted: &str,
        del_author: AuthorId,
        insert: &str,
        ins_author: Option<AuthorId>,
    ) -> ChangeSet {
        let del_len = deleted.encode_utf16().count();
        assert_eq!(del_len, to - from);
        let ins_len = insert.encode_utf16().count();
        let mut sections = Vec::new();
        if from > 0 {
            sections.push(Section::Retain(from));
        }
        sections.push(Section::Replace {
            insert: insert.to_string(),
            ins_len_u16: ins_len,
            deleted: deleted.to_string(),
            del_len_u16: del_len,
            deleted_spans: if del_len > 0 {
                vec![(del_len, del_author)]
            } else {
                vec![]
            },
            insert_spans: ins_author.map(|a| vec![(ins_len, a)]),
        });
        if doc_len > to {
            sections.push(Section::Retain(doc_len - to));
        }
        sections.into()
    }

    #[test]
    fn replace_basic_lengths() {
        let cs = ChangeSet::replace(10, 3, 6, "XY");
        assert_eq!(cs.len_before(), 10);
        assert_eq!(cs.len_after(), 9); // 10 - 3 + 2
        assert_eq!(cs.apply_to_string("abcdefghij"), "abcXYghij");
    }

    #[test]
    fn insert_at_zero_and_end() {
        assert_eq!(
            ChangeSet::replace(3, 0, 0, "Z").apply_to_string("abc"),
            "Zabc"
        );
        assert_eq!(
            ChangeSet::replace(3, 3, 3, "Z").apply_to_string("abc"),
            "abcZ"
        );
    }

    #[test]
    fn empty_doc_insert() {
        let cs = ChangeSet::replace(0, 0, 0, "hi");
        assert_eq!(cs.apply_to_string(""), "hi");
        assert_eq!(cs.len_before(), 0);
        assert_eq!(cs.len_after(), 2);
    }

    #[test]
    fn invert_round_trip_text() {
        let cs = filled(10, 3, 6, "def", 1, "XY", Some(2));
        let s1 = cs.apply_to_string("abcdefghij");
        assert_eq!(s1, "abcXYghij");
        let inv = cs.invert();
        assert_eq!(inv.apply_to_string(&s1), "abcdefghij");
    }

    #[test]
    fn invert_moves_spans() {
        let cs = filled(5, 1, 3, "bc", 7, "Z", Some(9));
        let inv = cs.invert();
        // inverse re-inserts "bc" with original author 7, deletes "Z" authored 9.
        if let Section::Replace {
            insert,
            insert_spans,
            deleted,
            deleted_spans,
            ..
        } = &inv.sections[1]
        {
            assert_eq!(insert, "bc");
            assert_eq!(insert_spans.as_deref(), Some(&[(2usize, 7u16)][..]));
            assert_eq!(deleted, "Z");
            assert_eq!(deleted_spans, &vec![(1usize, 9u16)]);
        } else {
            panic!("expected replace");
        }
    }

    #[test]
    fn compose_sequential_equiv() {
        // a: insert "XY" at 3; b: insert "Z" at 0.
        let a = filled(10, 3, 3, "", 0, "XY", Some(1));
        let mid = a.apply_to_string("abcdefghij");
        let b = filled(12, 0, 0, "", 0, "Z", Some(2));
        let composed = a.compose(&b);
        assert_eq!(
            composed.apply_to_string("abcdefghij"),
            b.apply_to_string(&mid)
        );
        assert_eq!(composed.apply_to_string("abcdefghij"), "ZabcXYdefghij");
    }

    #[test]
    fn compose_insert_then_delete_cancels() {
        // a inserts "XY" at 3, b deletes those same 2 units → net no-op there.
        let a = filled(3, 3, 3, "", 0, "XY", Some(1));
        assert_eq!(a.apply_to_string("abc"), "abcXY");
        let b = filled(5, 3, 5, "XY", 1, "", None);
        let composed = a.compose(&b);
        assert_eq!(composed.apply_to_string("abc"), "abc");
        assert!(composed.is_empty());
    }

    #[test]
    fn map_insertion_tie_break() {
        // Two inserts at position 2 on "abcd".
        let mine = filled(4, 2, 2, "", 0, "M", Some(1));
        let over = filled(4, 2, 2, "", 0, "O", Some(2));
        // before=false: authority (over) first.
        let after = mine.map(&over, false);
        let doc_after_over = over.apply_to_string("abcd");
        assert_eq!(after.apply_to_string(&doc_after_over), "abOMcd");
        // before=true: mine first.
        let after_b = mine.map(&over, true);
        assert_eq!(after_b.apply_to_string(&doc_after_over), "abMOcd");
    }

    #[test]
    fn map_deletion_splits_around_insertion() {
        // self deletes [1,4) of "abcde"; over inserts "XY" at 2 (inside range).
        let del = filled(5, 1, 4, "bcd", 3, "", None);
        let over = filled(5, 2, 2, "", 0, "XY", Some(9));
        let mapped = del.map(&over, false);
        let doc = over.apply_to_string("abcde"); // "abXYcde"
        assert_eq!(mapped.apply_to_string(&doc), "aXYe");
    }

    #[test]
    fn map_deletion_shrinks_on_overlap() {
        // self deletes [1,4) of "abcde"; over deletes [2,3) ("c").
        let del = filled(5, 1, 4, "bcd", 3, "", None);
        let over = filled(5, 2, 3, "c", 4, "", None);
        let mapped = del.map(&over, false);
        let doc = over.apply_to_string("abcde"); // "abde"
        assert_eq!(mapped.apply_to_string(&doc), "ae");
    }

    #[test]
    fn map_pos_clamps_and_monotone() {
        let cs = ChangeSet::replace(10, 3, 6, "XY");
        assert_eq!(cs.map_pos(0, Assoc::After), 0);
        assert_eq!(cs.map_pos(3, Assoc::Before), 3);
        assert_eq!(cs.map_pos(3, Assoc::After), 5); // after inserted XY
        assert_eq!(cs.map_pos(5, Assoc::Before), 3); // inside deleted → collapse
        assert_eq!(cs.map_pos(6, Assoc::After), 5);
        assert_eq!(cs.map_pos(100, Assoc::After), 9); // clamp to len_after
    }

    #[test]
    fn serde_round_trip() {
        let cs = filled(10, 3, 6, "def", 1, "XY", Some(2));
        let json = serde_json::to_string(&cs).unwrap();
        assert!(json.contains("\"deletedSpans\""));
        let back: ChangeSet = serde_json::from_str(&json).unwrap();
        assert_eq!(back, cs);
    }

    #[test]
    fn what_an_undo_is_about_goes_over_the_wire_and_may_be_missing() {
        let mut cs = ChangeSet::replace(3, 0, 0, "hi");
        let plain = serde_json::to_string(&cs).unwrap();
        assert!(!plain.contains("act"), "{plain}");
        cs.names.act = Some(Act {
            does: "undo".to_string(),
            before: 1,
            after: 2,
            of: vec![(3, 5)],
            done: vec![(1, 2)],
            knew: None,
        });
        let json = serde_json::to_string(&cs).unwrap();
        assert_eq!(serde_json::from_str::<ChangeSet>(&json).unwrap(), cs);
        let least = json.replace(r#","before":1,"after":2,"of":[[3,5]],"done":[[1,2]]"#, "");
        let back: ChangeSet = serde_json::from_str(&least).unwrap();
        let act = back.names.act.unwrap();
        assert_eq!((act.does.as_str(), act.before, act.of.len()), ("undo", 0, 0), "{least}");
    }

    #[test]
    fn serde_omits_none_insert_spans() {
        let cs = ChangeSet::replace(3, 0, 0, "hi");
        let json = serde_json::to_string(&cs).unwrap();
        assert!(!json.contains("insertSpans"));
    }
}
