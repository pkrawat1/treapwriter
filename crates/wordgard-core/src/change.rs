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

use serde::{Deserialize, Serialize};

/// Author identifier. The id→name/color mapping lives on the JS side.
pub type AuthorId = u16;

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
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct ChangeSet {
    pub sections: Vec<Section>,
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
        ChangeSet { sections }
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
        ChangeSet { sections }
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
        let a = flatten_a(self);
        let b = flatten_b(other);
        let mut out = Builder::new();
        let (mut ai, mut aoff) = (0usize, 0usize);
        let (mut bi, mut boff) = (0usize, 0usize);
        loop {
            // Zero-width, emitted as soon as the cursor reaches them.
            if ai < a.len() {
                if let ATok::Del { text, spans } = &a[ai] {
                    out.delete(text, spans);
                    ai += 1;
                    aoff = 0;
                    continue;
                }
            }
            if bi < b.len() {
                if let BTok::Ins { text, spans } = &b[bi] {
                    out.insert(text, spans.as_deref());
                    bi += 1;
                    boff = 0;
                    continue;
                }
            }
            if ai >= a.len() || bi >= b.len() {
                break;
            }
            let arem = atok_width(&a[ai]) - aoff;
            let brem = btok_width(&b[bi]) - boff;
            let l = arem.min(brem);
            match (&a[ai], &b[bi]) {
                (ATok::Keep(_), BTok::Keep(_)) => out.retain(l),
                (ATok::Keep(_), BTok::Del { text, spans }) => {
                    // original text `other` deletes: authorship from `other`.
                    out.delete(&text[boff..boff + l], &slice_spans(spans, boff, boff + l));
                }
                (ATok::Ins { text, spans }, BTok::Keep(_)) => {
                    // `self`-inserted text that survives.
                    let sp = spans.as_ref().map(|s| slice_spans(s, aoff, aoff + l));
                    out.insert(&text[aoff..aoff + l], sp.as_deref());
                }
                (ATok::Ins { .. }, BTok::Del { .. }) => { /* inserted then deleted: cancels */ }
                _ => unreachable!("zero-width tokens handled above"),
            }
            aoff += l;
            if aoff == atok_width(&a[ai]) {
                ai += 1;
                aoff = 0;
            }
            boff += l;
            if boff == btok_width(&b[bi]) {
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
    pub fn map(&self, over: &ChangeSet, before: bool) -> ChangeSet {
        debug_assert_eq!(
            self.len_before(),
            over.len_before(),
            "map: base doc length mismatch"
        );
        let s = flatten_self_map(self);
        let o = flatten_over_map(over);
        let mut out = Builder::new();
        let (mut si, mut soff) = (0usize, 0usize);
        let (mut oi, mut ooff) = (0usize, 0usize);
        loop {
            let s_ins = si < s.len() && matches!(s[si], STok::Ins { .. });
            let o_ins = oi < o.len() && matches!(o[oi], OTok::Ins(_));
            if s_ins && o_ins {
                if before {
                    emit_self_ins(&mut out, &s[si]);
                    si += 1;
                } else {
                    out.retain(otok_ins_len(&o[oi]));
                    oi += 1;
                }
                continue;
            }
            if o_ins {
                out.retain(otok_ins_len(&o[oi]));
                oi += 1;
                continue;
            }
            if s_ins {
                emit_self_ins(&mut out, &s[si]);
                si += 1;
                continue;
            }
            if si >= s.len() || oi >= o.len() {
                break;
            }
            let srem = smap_width(&s[si]) - soff;
            let orem = omap_width(&o[oi]) - ooff;
            let l = srem.min(orem);
            match (&o[oi], &s[si]) {
                (OTok::Keep(_), STok::Keep(_)) => out.retain(l),
                (OTok::Keep(_), STok::Del { text, spans }) => {
                    out.delete(&text[soff..soff + l], &slice_spans(spans, soff, soff + l));
                }
                // over deleted this text: self's op on it vanishes (shrink).
                (OTok::Del(_), _) => {}
                _ => unreachable!("insertions handled above"),
            }
            soff += l;
            if soff == smap_width(&s[si]) {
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

/// Slice a run-length span list to `[start, end)` (UTF-16 units), coalesced.
fn slice_spans(spans: &[(usize, AuthorId)], start: usize, end: usize) -> Vec<(usize, AuthorId)> {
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
}

impl Builder {
    fn new() -> Self {
        Builder {
            out: Vec::new(),
            pend: None,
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

    fn delete(&mut self, text: &[u16], spans: &[(usize, AuthorId)]) {
        if text.is_empty() {
            return;
        }
        let p = self.pend.get_or_insert_with(Pend::new);
        p.del.extend_from_slice(text);
        for &(len, a) in spans {
            push_span(&mut p.del_spans, len, a);
        }
    }

    fn insert(&mut self, text: &[u16], spans: Option<&[(usize, AuthorId)]>) {
        if text.is_empty() {
            return;
        }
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
        ChangeSet { sections: self.out }
    }
}

// ---------------------------------------------------------------------------
// Compose token streams (over the middle document)
// ---------------------------------------------------------------------------

/// `self`-as-producer of the middle doc.
enum ATok {
    Keep(usize),
    Ins {
        text: Vec<u16>,
        spans: Option<Vec<(usize, AuthorId)>>,
    },
    /// Deletion of original text (zero middle-doc width) → straight to output.
    Del {
        text: Vec<u16>,
        spans: Vec<(usize, AuthorId)>,
    },
}

/// `other`-as-consumer of the middle doc.
enum BTok {
    Keep(usize),
    Del {
        text: Vec<u16>,
        spans: Vec<(usize, AuthorId)>,
    },
    /// Insertion into the new doc (zero middle-doc width) → straight to output.
    Ins {
        text: Vec<u16>,
        spans: Option<Vec<(usize, AuthorId)>>,
    },
}

fn atok_width(t: &ATok) -> usize {
    match t {
        ATok::Keep(n) => *n,
        ATok::Ins { text, .. } => text.len(),
        ATok::Del { .. } => 0,
    }
}

fn btok_width(t: &BTok) -> usize {
    match t {
        BTok::Keep(n) => *n,
        BTok::Del { text, .. } => text.len(),
        BTok::Ins { .. } => 0,
    }
}

fn flatten_a(cs: &ChangeSet) -> Vec<ATok> {
    let mut v = Vec::new();
    for s in &cs.sections {
        match s {
            Section::Retain(n) => v.push(ATok::Keep(*n)),
            Section::Replace {
                insert,
                deleted,
                deleted_spans,
                insert_spans,
                del_len_u16,
                ins_len_u16,
            } => {
                if *del_len_u16 > 0 {
                    v.push(ATok::Del {
                        text: deleted.encode_utf16().collect(),
                        spans: deleted_spans.clone(),
                    });
                }
                if *ins_len_u16 > 0 {
                    v.push(ATok::Ins {
                        text: insert.encode_utf16().collect(),
                        spans: insert_spans.clone(),
                    });
                }
            }
        }
    }
    v
}

fn flatten_b(cs: &ChangeSet) -> Vec<BTok> {
    let mut v = Vec::new();
    for s in &cs.sections {
        match s {
            Section::Retain(n) => v.push(BTok::Keep(*n)),
            Section::Replace {
                insert,
                deleted,
                deleted_spans,
                insert_spans,
                del_len_u16,
                ins_len_u16,
            } => {
                if *del_len_u16 > 0 {
                    v.push(BTok::Del {
                        text: deleted.encode_utf16().collect(),
                        spans: deleted_spans.clone(),
                    });
                }
                if *ins_len_u16 > 0 {
                    v.push(BTok::Ins {
                        text: insert.encode_utf16().collect(),
                        spans: insert_spans.clone(),
                    });
                }
            }
        }
    }
    v
}

// ---------------------------------------------------------------------------
// Map token streams (over the base document)
// ---------------------------------------------------------------------------

enum STok {
    Keep(usize),
    Del {
        text: Vec<u16>,
        spans: Vec<(usize, AuthorId)>,
    },
    Ins {
        text: Vec<u16>,
        spans: Option<Vec<(usize, AuthorId)>>,
    },
}

enum OTok {
    Keep(usize),
    Del(usize),
    Ins(usize),
}

fn smap_width(t: &STok) -> usize {
    match t {
        STok::Keep(n) => *n,
        STok::Del { text, .. } => text.len(),
        STok::Ins { .. } => 0,
    }
}

fn omap_width(t: &OTok) -> usize {
    match t {
        OTok::Keep(n) | OTok::Del(n) => *n,
        OTok::Ins(_) => 0,
    }
}

fn otok_ins_len(t: &OTok) -> usize {
    match t {
        OTok::Ins(n) => *n,
        _ => 0,
    }
}

fn emit_self_ins(out: &mut Builder, t: &STok) {
    if let STok::Ins { text, spans } = t {
        out.insert(text, spans.as_deref());
    }
}

fn flatten_self_map(cs: &ChangeSet) -> Vec<STok> {
    let mut v = Vec::new();
    for s in &cs.sections {
        match s {
            Section::Retain(n) => v.push(STok::Keep(*n)),
            Section::Replace {
                insert,
                deleted,
                deleted_spans,
                insert_spans,
                del_len_u16,
                ins_len_u16,
            } => {
                if *ins_len_u16 > 0 {
                    v.push(STok::Ins {
                        text: insert.encode_utf16().collect(),
                        spans: insert_spans.clone(),
                    });
                }
                if *del_len_u16 > 0 {
                    v.push(STok::Del {
                        text: deleted.encode_utf16().collect(),
                        spans: deleted_spans.clone(),
                    });
                }
            }
        }
    }
    v
}

fn flatten_over_map(cs: &ChangeSet) -> Vec<OTok> {
    let mut v = Vec::new();
    for s in &cs.sections {
        match s {
            Section::Retain(n) => v.push(OTok::Keep(*n)),
            Section::Replace {
                del_len_u16,
                ins_len_u16,
                ..
            } => {
                if *ins_len_u16 > 0 {
                    v.push(OTok::Ins(*ins_len_u16));
                }
                if *del_len_u16 > 0 {
                    v.push(OTok::Del(*del_len_u16));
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
// Lengths are recomputed on deserialize, so the wire stays compact.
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
        ChangeSetWire {
            sections: self.sections.iter().map(to_wire).collect(),
        }
        .serialize(s)
    }
}

impl<'de> Deserialize<'de> for ChangeSet {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let w = ChangeSetWire::deserialize(d)?;
        Ok(ChangeSet {
            sections: w.sections.into_iter().map(from_wire).collect(),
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
        ChangeSet { sections }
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
    fn serde_omits_none_insert_spans() {
        let cs = ChangeSet::replace(3, 0, 0, "hi");
        let json = serde_json::to_string(&cs).unwrap();
        assert!(!json.contains("insertSpans"));
    }
}
