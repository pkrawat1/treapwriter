//! Property tests against a naive reference model.
//!
//! Reference model: a `Vec<u16>` of UTF-16 code units plus parallel
//! per-unit authorship, mark bits and valued marks. Every property compares the real
//! implementation (`Editor` / `ChangeSet`) against this model.

use proptest::prelude::*;
use wordgard_core::change::Section;
use wordgard_core::marks::Marks;
use wordgard_core::step::Step;
use wordgard_core::{AuthorId, ChangeSet, Editor};
use wordgard_core::block::{BlockKind, CELL, ROW, TABLE};
use wordgard_core::editor::MAX_DEPTH;
use wordgard_core::text::{SENTINEL_CLOSE, SENTINEL_OPEN};
use std::hash::{Hash, Hasher};

// ---------------------------------------------------------------------------
// Reference model — UTF-16 units, parallel per-unit author + marks bytes.
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Ref {
    u: Vec<u16>,
    a: Vec<AuthorId>,
    m: Vec<u8>,
    v: Vec<BTreeMap<String, String>>,
}

/// The valued mark keys the reference model scripts use, with the values
/// each may take (`None` removes).
const ATTR_KEYS: [&str; 2] = ["link", "color"];

fn attr_value_for(key: &str, pick: u8) -> Option<&'static str> {
    match (key, pick % 3) {
        (_, 0) => None,
        ("link", 1) => Some("https://a.example"),
        ("link", _) => Some("https://b.example"),
        (_, 1) => Some("red"),
        _ => Some("blue"),
    }
}

/// Coalesced `(len, value)` runs of `key` in a per-unit attr list.
fn value_runs(v: &[BTreeMap<String, String>], key: &str) -> Vec<(usize, Option<String>)> {
    let mut out: Vec<(usize, Option<String>)> = Vec::new();
    for m in v {
        let val = m.get(key).cloned();
        match out.last_mut() {
            Some((n, last)) if *last == val => *n += 1,
            _ => out.push((1, val)),
        }
    }
    out
}

/// `key`'s runs over editor `[from, to)` from its styled spans.
fn editor_value_runs(
    e: &Editor,
    from: usize,
    to: usize,
    key: &str,
) -> Vec<(usize, Option<String>)> {
    let mut out: Vec<(usize, Option<String>)> = Vec::new();
    for r in e.styled_spans(from, to) {
        let val = r.attrs.as_ref().and_then(|m| m.get(key)).cloned();
        match out.last_mut() {
            Some((n, last)) if *last == val => *n += r.len,
            _ => out.push((r.len, val)),
        }
    }
    out
}

fn is_high(x: u16) -> bool {
    (0xD800..=0xDBFF).contains(&x)
}
fn is_low(x: u16) -> bool {
    (0xDC00..=0xDFFF).contains(&x)
}

fn coalesce(a: &[AuthorId]) -> Vec<(usize, AuthorId)> {
    let mut out: Vec<(usize, AuthorId)> = Vec::new();
    for &x in a {
        match out.last_mut() {
            Some((n, au)) if *au == x => *n += 1,
            _ => out.push((1, x)),
        }
    }
    out
}

/// Coalesce parallel author + marks bytes into `(len, author, marks)` runs.
fn coalesce3(a: &[AuthorId], m: &[u8]) -> Vec<(usize, AuthorId, u8)> {
    let mut out: Vec<(usize, AuthorId, u8)> = Vec::new();
    for i in 0..a.len() {
        match out.last_mut() {
            Some((n, au, mm)) if *au == a[i] && *mm == m[i] => *n += 1,
            _ => out.push((1, a[i], m[i])),
        }
    }
    out
}

impl Ref {
    fn new(text: &str, author: AuthorId) -> Self {
        let u: Vec<u16> = text.encode_utf16().collect();
        let a = vec![author; u.len()];
        let m = vec![0u8; u.len()];
        let v = vec![BTreeMap::new(); u.len()];
        Ref { u, a, m, v }
    }

    fn len(&self) -> usize {
        self.u.len()
    }

    fn text(&self) -> String {
        String::from_utf16(&self.u).unwrap()
    }

    fn runs(&self) -> Vec<(usize, AuthorId)> {
        coalesce(&self.a)
    }

    fn mark_runs(&self) -> Vec<(usize, AuthorId, u8)> {
        coalesce3(&self.a, &self.m)
    }

    fn attr_runs(&self, key: &str) -> Vec<(usize, Option<String>)> {
        value_runs(&self.v, key)
    }

    /// Valued marks an insert at `[from, to)` inherits: every key of the
    /// left side (the right side at the start), a link only if both sides
    /// carry the same one.
    fn inherit_attrs(&self, from: usize, to: usize) -> BTreeMap<String, String> {
        let left = (from > 0).then(|| &self.v[from - 1]);
        let right = (to < self.u.len()).then(|| &self.v[to]);
        let (main, other) = match (left, right) {
            (Some(l), r) => (l, r),
            (None, Some(r)) => (r, None),
            (None, None) => return BTreeMap::new(),
        };
        main.iter()
            .filter(|(k, v)| *k != "link" || other.and_then(|o| o.get(*k)) == Some(*v))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }

    /// Set one valued mark over `[from, to)` (applying a mapped step).
    fn set_attr(&mut self, from: usize, to: usize, key: &str, value: Option<&str>) {
        let from = from.min(self.u.len());
        let to = to.min(self.u.len()).max(from);
        for slot in self.v[from..to].iter_mut() {
            match value {
                Some(val) => {
                    slot.insert(key.to_string(), val.to_string());
                }
                None => {
                    slot.remove(key);
                }
            }
        }
    }

    /// Insert marks inherited by an insert at `[from, to)` (positions snapped):
    /// char left of `from` (0 -> right; nothing survives -> none).
    fn inherit(&self, from: usize, to: usize) -> u8 {
        if from > 0 {
            self.m[from - 1]
        } else if to < self.u.len() {
            self.m[to]
        } else {
            0
        }
    }

    /// Mirror `Editor::toggle_mark`: set/clear one bit over snapped `[from, to)`.
    fn toggle_mark(&mut self, from: usize, to: usize, mark: u8, on: bool) {
        let from = self.snap(from);
        let to = self.snap(to).max(from);
        let mark = mark & Marks::ALL;
        let excluded = if on {
            Marks::excluded_by(mark).unwrap_or(0)
        } else {
            0
        };
        for slot in self.m[from..to].iter_mut() {
            if on {
                *slot = (*slot & !excluded) | mark;
            } else {
                *slot &= !mark;
            }
        }
    }

    /// Set one bit to `on` uniformly over `[from, to)` (apply a mapped Mark step).
    fn set_bit(&mut self, from: usize, to: usize, mark: u8, on: bool) {
        let from = from.min(self.u.len());
        let to = to.min(self.u.len()).max(from);
        for slot in self.m[from..to].iter_mut() {
            if on {
                *slot |= mark;
            } else {
                *slot &= !mark;
            }
        }
    }

    /// Snap a UTF-16 position down off a surrogate-pair half (mirrors `Doc`).
    fn snap(&self, pos: usize) -> usize {
        let p = pos.min(self.u.len());
        if p > 0 && p < self.u.len() && is_high(self.u[p - 1]) && is_low(self.u[p]) {
            p - 1
        } else {
            p
        }
    }

    /// Mirror `Editor::apply_edit`: replace `[from, to)` with `insert` by
    /// `author`; the insert's marks are `Some(m)` exact or `None` inherited.
    fn apply_edit(
        &mut self,
        from: usize,
        to: usize,
        insert: &str,
        author: AuthorId,
        marks: Option<u8>,
    ) {
        let from = self.snap(from);
        let to = self.snap(to).max(from);
        let resolved = match marks {
            Some(m) => m & Marks::ALL,
            None => self.inherit(from, to),
        };
        let attrs = self.inherit_attrs(from, to);
        let ins: Vec<u16> = insert.encode_utf16().collect();
        let mut nu = Vec::new();
        nu.extend_from_slice(&self.u[..from]);
        nu.extend_from_slice(&ins);
        nu.extend_from_slice(&self.u[to..]);
        let mut na = Vec::new();
        na.extend_from_slice(&self.a[..from]);
        na.extend(std::iter::repeat(author).take(ins.len()));
        na.extend_from_slice(&self.a[to..]);
        let mut nm = Vec::new();
        nm.extend_from_slice(&self.m[..from]);
        nm.extend(std::iter::repeat(resolved).take(ins.len()));
        nm.extend_from_slice(&self.m[to..]);
        let mut nv = Vec::new();
        nv.extend_from_slice(&self.v[..from]);
        nv.extend(std::iter::repeat(attrs).take(ins.len()));
        nv.extend_from_slice(&self.v[to..]);
        self.u = nu;
        self.a = na;
        self.m = nm;
        self.v = nv;
    }

    /// Fill an unfilled change (from `ChangeSet::replace`) with deleted text and
    /// authorship taken from this reference doc (mirrors `Editor` fill).
    fn fill(&self, cs: &ChangeSet) -> ChangeSet {
        let mut out = Vec::new();
        let mut pos = 0usize;
        for s in &cs.sections {
            match s {
                Section::Retain(n) => {
                    out.push(Section::Retain(*n));
                    pos += n;
                }
                Section::Replace {
                    insert,
                    ins_len_u16,
                    del_len_u16,
                    insert_spans,
                    ..
                } => {
                    let deleted = String::from_utf16(&self.u[pos..pos + del_len_u16]).unwrap();
                    let deleted_spans = coalesce(&self.a[pos..pos + del_len_u16]);
                    out.push(Section::Replace {
                        insert: insert.clone(),
                        ins_len_u16: *ins_len_u16,
                        deleted,
                        del_len_u16: *del_len_u16,
                        deleted_spans,
                        insert_spans: insert_spans.clone(),
                    });
                    pos += del_len_u16;
                }
            }
        }
        ChangeSet { sections: out }
    }

    /// Apply a filled change, using `insert_spans` (or `default_author`) for the
    /// inserted authorship (mirrors `Editor::apply_change`).
    fn apply_changeset(&mut self, cs: &ChangeSet, default_author: AuthorId) {
        let mut nu = Vec::new();
        let mut na = Vec::new();
        let mut nm = Vec::new();
        let mut nv = Vec::new();
        let mut pos = 0usize;
        for s in &cs.sections {
            match s {
                Section::Retain(n) => {
                    nu.extend_from_slice(&self.u[pos..pos + n]);
                    na.extend_from_slice(&self.a[pos..pos + n]);
                    nm.extend_from_slice(&self.m[pos..pos + n]);
                    nv.extend_from_slice(&self.v[pos..pos + n]);
                    pos += n;
                }
                Section::Replace {
                    insert,
                    ins_len_u16,
                    del_len_u16,
                    insert_spans,
                    ..
                } => {
                    pos += del_len_u16;
                    let ins: Vec<u16> = insert.encode_utf16().collect();
                    nu.extend_from_slice(&ins);
                    match insert_spans {
                        Some(sp) => {
                            for &(l, au) in sp {
                                na.extend(std::iter::repeat(au).take(l));
                            }
                        }
                        None => na.extend(std::iter::repeat(default_author).take(*ins_len_u16)),
                    }
                    // Inserted text carries no marks (they travel as Mark steps).
                    nm.extend(std::iter::repeat(0u8).take(*ins_len_u16));
                    nv.extend(std::iter::repeat(BTreeMap::new()).take(*ins_len_u16));
                }
            }
        }
        self.u = nu;
        self.a = na;
        self.m = nm;
        self.v = nv;
    }
}

// ---------------------------------------------------------------------------
// Strategies
// ---------------------------------------------------------------------------

// `\n` is excluded here: since the sentinel-token migration, `Editor::apply_edit`
// treats it as a block-normalization signal (Enter/paste-split), not literal
// content, which these plain-content/Replace-algebra properties don't model.
// Block-structure convergence (including `\n`-driven splits) has its own
// property test (`block_kinds_match_reference`, below) plus the fuzz in
// `collab_convergence.rs`.
fn token() -> impl Strategy<Value = &'static str> {
    prop::sample::select(vec!["a", "b", "β", "🦀"])
}

fn text_of(max: usize) -> impl Strategy<Value = String> {
    prop::collection::vec(token(), 0..max).prop_map(|v| v.concat())
}

/// (from_raw, to_raw, insert, author) — positions are clamped at apply time.
fn op() -> impl Strategy<Value = (usize, usize, String, AuthorId)> {
    (any::<u16>(), any::<u16>(), text_of(4), 0u16..4)
        .prop_map(|(f, t, ins, a)| (f as usize, t as usize, ins, a))
}

fn script() -> impl Strategy<Value = (String, AuthorId, Vec<(usize, usize, String, AuthorId)>)> {
    (text_of(8), 0u16..4, prop::collection::vec(op(), 0..120))
}

fn clamp_range(from: usize, to: usize, len: usize) -> (usize, usize) {
    let from = from % (len + 1);
    let to = to % (len + 1);
    (from.min(to), from.max(to))
}

/// Clamp *and* snap off surrogate halves, matching what `Doc`/`Editor` do
/// before building a change. Needed for the pure-`ChangeSet` properties, which
/// construct changes directly rather than through `apply_edit`.
fn clamp_snap(r: &Ref, from: usize, to: usize) -> (usize, usize) {
    let (f, t) = clamp_range(from, to, r.len());
    let f = r.snap(f);
    let t = r.snap(t).max(f);
    (f, t)
}

/// A step in a marks-aware editor script: a text edit (with optional explicit
/// marks) or a single-bit mark toggle.
#[derive(Clone, Debug)]
enum Op {
    Edit {
        from: usize,
        to: usize,
        ins: String,
        author: AuthorId,
        marks: Option<u8>,
    },
    Mark {
        from: usize,
        to: usize,
        mark: u8,
        on: bool,
        author: AuthorId,
    },
    Attr {
        from: usize,
        to: usize,
        key: &'static str,
        value: Option<&'static str>,
        author: AuthorId,
    },
}

fn single_bit() -> impl Strategy<Value = u8> {
    prop::sample::select(vec![
        Marks::BOLD,
        Marks::ITALIC,
        Marks::UNDERLINE,
        Marks::CODE,
        Marks::STRIKE,
        Marks::SUB,
        Marks::SUPERSCRIPT,
    ])
}

fn m_op() -> impl Strategy<Value = Op> {
    prop_oneof![
        // Edit inheriting marks from context.
        (any::<u16>(), any::<u16>(), text_of(4), 0u16..4).prop_map(|(f, t, ins, a)| Op::Edit {
            from: f as usize,
            to: t as usize,
            ins,
            author: a,
            marks: None,
        }),
        // Edit with explicit marks (any subset of the defined bits).
        (any::<u16>(), any::<u16>(), text_of(4), 0u16..4, 0u8..=Marks::ALL).prop_map(|(f, t, ins, a, m)| {
            Op::Edit {
                from: f as usize,
                to: t as usize,
                ins,
                author: a,
                marks: Some(m),
            }
        }),
        // Mark toggle of a single bit.
        (
            any::<u16>(),
            any::<u16>(),
            single_bit(),
            any::<bool>(),
            0u16..4
        )
            .prop_map(|(f, t, mk, on, a)| Op::Mark {
                from: f as usize,
                to: t as usize,
                mark: mk,
                on,
                author: a,
            }),
        // Valued mark set or removal.
        (any::<u16>(), any::<u16>(), 0usize..2, any::<u8>(), 0u16..4).prop_map(
            |(f, t, k, pick, a)| Op::Attr {
                from: f as usize,
                to: t as usize,
                key: ATTR_KEYS[k],
                value: attr_value_for(ATTR_KEYS[k], pick),
                author: a,
            }
        ),
    ]
}

fn mark_script() -> impl Strategy<Value = (String, AuthorId, Vec<Op>)> {
    (text_of(8), 0u16..4, prop::collection::vec(m_op(), 0..120))
}

// ---------------------------------------------------------------------------
// #1 — Editor matches the reference model after every step
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    #[test]
    fn editor_matches_reference((init, author0, ops) in mark_script()) {
        let mut e = Editor::new();
        e.load(&init, author0);
        let mut r = Ref::new(&init, author0);

        // `Editor`'s position space includes the load's single block's open
        // token at 0 and close token at `e.len() - 1` (neither `token()` nor
        // `ins`/`text_of` ever contain `\n`, so no further blocks are ever
        // created — the sentinel offset stays exactly `+1` for the whole
        // script). Shifting every position by 1 keeps `e`'s content region
        // in lockstep with `r`'s plain content space.
        for op in ops {
            match op {
                Op::Edit { from, to, ins, author, marks } => {
                    let (from, to) = clamp_range(from, to, r.len());
                    e.apply_edit(from + 1, to + 1, &ins, author, 0.0, marks);
                    r.apply_edit(from, to, &ins, author, marks);
                }
                Op::Mark { from, to, mark, on, author } => {
                    let (from, to) = clamp_range(from, to, r.len());
                    e.toggle_mark(from + 1, to + 1, mark, on, author, 0.0);
                    r.toggle_mark(from, to, mark, on);
                }
                Op::Attr { from, to, key, value, author } => {
                    let (from, to) = clamp_range(from, to, r.len());
                    e.set_mark_attr(from + 1, to + 1, key, value, author, 0.0);
                    let (from, to) = (r.snap(from), r.snap(to));
                    r.set_attr(from, to.max(from), key, value);
                }
            }

            prop_assert_eq!(e.text_content(0, e.len()), r.text());
            let content_to = e.len() - 1;
            prop_assert_eq!(e.spans(1, content_to), r.runs());
            // Authorship AND marks must match the reference, run-for-run.
            prop_assert_eq!(e.mark_spans(1, content_to), r.mark_runs());
            prop_assert!(e.check_invariants());
            let span_sum: usize = e.mark_spans(1, content_to).iter().map(|(l, _, _)| l).sum();
            prop_assert_eq!(span_sum, r.len());
            for key in ATTR_KEYS {
                prop_assert_eq!(editor_value_runs(&e, 1, content_to, key), r.attr_runs(key));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// #2 — invert round-trip restores text AND authorship
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn invert_round_trip((init, author0, ops) in (text_of(10), 0u16..4, prop::collection::vec(op(), 1..8))) {
        let mut r = Ref::new(&init, author0);
        for (rf, rt, ins, auth) in ops {
            let (from, to) = clamp_snap(&r, rf, rt);
            let cs = ChangeSet::replace(r.len(), from, to, &ins);
            let filled = r.fill(&cs);
            let before = r.clone();

            r.apply_changeset(&filled, auth);
            let mut inv = filled.invert();
            inv.fill_insert_author(auth);
            r.apply_changeset(&inv, auth);

            prop_assert_eq!(r.text(), before.text());
            prop_assert_eq!(r.runs(), before.runs());
            // continue from the restored state for the next op
            r = before;
        }
    }
}

// ---------------------------------------------------------------------------
// #3 — compose ≡ sequential apply (text + authorship)
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn compose_equals_sequential(
        init in text_of(10),
        a0 in 0u16..4,
        op_a in op(),
        op_b in op(),
    ) {
        let base = Ref::new(&init, a0);
        let (fa, ta, ia, auth_a) = op_a;
        let (fb, tb, ib, auth_b) = op_b;

        let (fa, ta) = clamp_snap(&base, fa, ta);
        let a_cs = base
            .fill(&ChangeSet::replace(base.len(), fa, ta, &ia))
            .with_insert_author(auth_a);

        let mut mid = base.clone();
        mid.apply_changeset(&a_cs, auth_a);

        let (fb, tb) = clamp_snap(&mid, fb, tb);
        let b_cs = mid
            .fill(&ChangeSet::replace(mid.len(), fb, tb, &ib))
            .with_insert_author(auth_b);

        let composed = a_cs.compose(&b_cs);

        let mut seq = base.clone();
        seq.apply_changeset(&a_cs, auth_a);
        seq.apply_changeset(&b_cs, auth_b);

        let mut comp = base.clone();
        comp.apply_changeset(&composed, 0);

        prop_assert_eq!(seq.text(), comp.text());
        prop_assert_eq!(seq.runs(), comp.runs());
    }
}

// ---------------------------------------------------------------------------
// #4 — TP1: concurrent changes converge in text (authority order)
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn tp1_convergence(
        init in text_of(10),
        a0 in 0u16..4,
        op_a in op(),
        op_b in op(),
    ) {
        let base = Ref::new(&init, a0);
        let (fa, ta, ia, auth_a) = op_a;
        let (fb, tb, ib, auth_b) = op_b;
        let (fa, ta) = clamp_snap(&base, fa, ta);
        let (fb, tb) = clamp_snap(&base, fb, tb);

        let a_cs = base
            .fill(&ChangeSet::replace(base.len(), fa, ta, &ia))
            .with_insert_author(auth_a);
        let b_cs = base
            .fill(&ChangeSet::replace(base.len(), fb, tb, &ib))
            .with_insert_author(auth_b);

        // Path 1: a, then b mapped over a (authority = a, before = false).
        let mut p1 = base.clone();
        p1.apply_changeset(&a_cs, auth_a);
        p1.apply_changeset(&b_cs.map(&a_cs, false), auth_b);

        // Path 2: b, then a mapped over b (authority = a, so before = true).
        let mut p2 = base.clone();
        p2.apply_changeset(&b_cs, auth_b);
        p2.apply_changeset(&a_cs.map(&b_cs, true), auth_a);

        prop_assert_eq!(p1.text(), p2.text());
        // Authorship must converge under both application orders too.
        prop_assert_eq!(p1.runs(), p2.runs());
    }
}

// ---------------------------------------------------------------------------
// #4b — what two changes both delete, and an inverse without it
// ---------------------------------------------------------------------------

/// Every section's deleted text, end to end.
fn deleted_units(cs: &ChangeSet) -> Vec<u16> {
    let mut out = Vec::new();
    for s in &cs.sections {
        if let Section::Replace { deleted, .. } = s {
            out.extend(deleted.encode_utf16());
        }
    }
    out
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn deleted_by_both_names_what_map_drops(
        init in text_of(12),
        a0 in 0u16..4,
        op_a in op(),
        op_a2 in op(),
        op_b in op(),
    ) {
        let base = Ref::new(&init, a0);
        // Two edits composed, so `a` deletes in more than one place.
        let (f, t, ins, auth_a) = op_a;
        let (f, t) = clamp_snap(&base, f, t);
        let a1 = base.fill(&ChangeSet::replace(base.len(), f, t, &ins)).with_insert_author(auth_a);
        let mut mid = base.clone();
        mid.apply_changeset(&a1, auth_a);
        let (f, t, ins, _) = op_a2;
        let (f, t) = clamp_snap(&mid, f, t);
        let a2 = mid.fill(&ChangeSet::replace(mid.len(), f, t, &ins)).with_insert_author(auth_a);
        let a = a1.compose(&a2);
        let (f, t, ins, auth_b) = op_b;
        let (f, t) = clamp_snap(&base, f, t);
        let b = base.fill(&ChangeSet::replace(base.len(), f, t, &ins)).with_insert_author(auth_b);

        let both = a.deleted_by_both(&b);
        let mut left = deleted_units(&a);
        for &(from, to) in both.iter().rev() {
            left.drain(from..to);
        }
        prop_assert_eq!(deleted_units(&a.map(&b, false)), left, "{:?}", both);

        // The inverse minus those parts is the inverse followed by their
        // deletion, text and authorship alike.
        let mut after = base.clone();
        after.apply_changeset(&a, auth_a);
        let inv = a.invert();
        let (kept, cut) = inv.without_inserted(&both);
        prop_assert_eq!(kept.len_before(), inv.len_before());
        prop_assert_eq!(cut.len_before(), inv.len_after());
        let mut whole = after.clone();
        whole.apply_changeset(&inv, auth_a);
        whole.apply_changeset(&cut, auth_a);
        let mut less = after.clone();
        less.apply_changeset(&kept, auth_a);
        prop_assert_eq!(whole.text(), less.text());
        prop_assert_eq!(whole.runs(), less.runs());
    }
}

// ---------------------------------------------------------------------------
// #5 — map_pos is monotone and clamped
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn map_pos_monotone_and_clamped(init in text_of(10), a0 in 0u16..4, op_a in op()) {
        use wordgard_core::Assoc;
        let base = Ref::new(&init, a0);
        let (fa, ta, ia, _) = op_a;
        let (fa, ta) = clamp_snap(&base, fa, ta);
        let cs = ChangeSet::replace(base.len(), fa, ta, &ia);
        let len_before = cs.len_before();
        let len_after = cs.len_after();

        for assoc in [Assoc::Before, Assoc::After] {
            let mut prev = 0usize;
            for p in 0..=len_before + 2 {
                let m = cs.map_pos(p, assoc);
                prop_assert!(m <= len_after, "mapped {} > len_after {}", m, len_after);
                if p > 0 {
                    prop_assert!(m >= prev, "not monotone at {}: {} < {}", p, m, prev);
                }
                prev = m;
            }
        }
        // After-association pushes an out-of-range position to the very end;
        // Before may legitimately stop short of a trailing insertion.
        prop_assert_eq!(cs.map_pos(usize::MAX / 2, Assoc::After), len_after);
        prop_assert!(cs.map_pos(usize::MAX / 2, Assoc::Before) <= len_after);
    }
}

// ---------------------------------------------------------------------------
// #6 — undo-all restores original; redo-all restores final
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    #[test]
    fn undo_redo_full((init, author0, ops) in script()) {
        let mut e = Editor::new();
        e.load(&init, author0);
        let orig_text = e.text(0, e.len());
        let orig_spans = e.spans(0, e.len());

        for (rf, rt, ins, auth) in ops {
            let (from, to) = clamp_range(rf, rt, e.len());
            e.apply_edit(from, to, &ins, auth, 0.0, None);
        }
        let final_text = e.text(0, e.len());
        let final_spans = e.spans(0, e.len());

        while e.undo().is_some() {}
        prop_assert_eq!(e.text(0, e.len()), orig_text);
        prop_assert_eq!(e.spans(0, e.len()), orig_spans);

        while e.redo().is_some() {}
        prop_assert_eq!(e.text(0, e.len()), final_text);
        prop_assert_eq!(e.spans(0, e.len()), final_spans);
        prop_assert!(e.check_invariants());
    }
}

// ---------------------------------------------------------------------------
// #7 — a mark toggle's undo restores the exact prior bit-runs (incl. mixed)
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn mark_toggle_undo_restores(
        // ASCII-only, non-empty: integer [from, to) is never collapsed by
        // surrogate snapping, so the final toggle is a real (undoable) step.
        init in prop::collection::vec(prop::sample::select(vec!["a", "b", "c", "\n"]), 1..12)
            .prop_map(|v| v.concat()),
        a0 in 0u16..4,
        setup in prop::collection::vec(
            (any::<u16>(), any::<u16>(), single_bit(), any::<bool>()), 0..8),
        (tf, tt, tbit, ton) in (any::<u16>(), any::<u16>(), single_bit(), any::<bool>()),
    ) {
        let mut e = Editor::new();
        e.load(&init, a0);
        // Build an arbitrary (possibly mixed) mark state.
        for (f, t, bit, on) in setup {
            let from = (f as usize) % (e.len() + 1);
            let to = (t as usize) % (e.len() + 1);
            let (from, to) = (from.min(to), from.max(to));
            e.toggle_mark(from, to, bit, on, 1, 0.0);
        }
        let before = e.mark_spans(0, e.len());

        // A guaranteed non-empty range: from in [0, len), to in (from, len].
        let len = e.len();
        let from = (tf as usize) % len;
        let to = from + 1 + (tt as usize) % (len - from);
        e.toggle_mark(from, to, tbit, ton, 2, 0.0);
        // Undo the toggle only (the setup toggles stay applied).
        e.undo();

        prop_assert_eq!(e.mark_spans(0, e.len()), before);
        prop_assert!(e.check_invariants());
    }
}

// ---------------------------------------------------------------------------
// #8 — Mark-over-Replace mapping: a Mark and a Replace converge under both
// application orders (text + authorship + marks).
// ---------------------------------------------------------------------------

fn apply_step_ref(r: &mut Ref, step: &Step, author: AuthorId) {
    match step {
        Step::Replace(cs) => r.apply_changeset(cs, author),
        Step::Mark {
            from, to, mark, on, ..
        } => r.set_bit(*from, *to, *mark, *on),
        Step::MarkAttr {
            from,
            to,
            key,
            value,
            ..
        } => r.set_attr(*from, *to, key, value.as_deref()),
        // This reference model tracks no block structure; the tests using
        // it never generate Block steps (block collab is covered separately).
        Step::Block { .. } | Step::BlockAttr { .. } => {}
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn mark_over_replace_converges(
        init in text_of(12),
        a0 in 0u16..4,
        (mf, mt, mbit, mon, ma) in (any::<u16>(), any::<u16>(), single_bit(), any::<bool>(), 0u16..4),
        (rf, rt, ins, ra) in op(),
    ) {
        let base = Ref::new(&init, a0);

        // A = a Mark step over the base; B = a Replace step over the base.
        let (mf, mt) = clamp_snap(&base, mf as usize, mt as usize);
        let a_step = Step::Mark {
            from: mf, to: mt, mark: mbit, on: mon,
            prev: if mt > mf { vec![(mt - mf, false)] } else { vec![] },
        };
        let (rf, rt) = clamp_snap(&base, rf, rt);
        let b_cs = base
            .fill(&ChangeSet::replace(base.len(), rf, rt, &ins))
            .with_insert_author(ra);
        let b_step = Step::Replace(b_cs);

        // Path 1: apply A, then B mapped over A (A authority, before = false).
        let mut p1 = base.clone();
        apply_step_ref(&mut p1, &a_step, ma);
        for s in b_step.map(&a_step, false) {
            apply_step_ref(&mut p1, &s, ra);
        }

        // Path 2: apply B, then A mapped over B (A authority, so before = true).
        let mut p2 = base.clone();
        apply_step_ref(&mut p2, &b_step, ra);
        for s in a_step.map(&b_step, true) {
            apply_step_ref(&mut p2, &s, ma);
        }

        prop_assert_eq!(p1.text(), p2.text());
        prop_assert_eq!(p1.runs(), p2.runs());
        prop_assert_eq!(p1.mark_runs(), p2.mark_runs());
    }
}

/// A `MarkAttr` step over `r` with its `prev` captured from `r`.
fn mark_attr_step(r: &Ref, from: usize, to: usize, key: &str, value: Option<&str>) -> Step {
    let prev = if to > from {
        value_runs(&r.v[from..to], key)
    } else {
        vec![]
    };
    Step::MarkAttr {
        from,
        to,
        key: key.to_string(),
        value: value.map(str::to_string),
        prev,
    }
}

// #8b — the same convergence for a valued mark over a Replace, and for two
// concurrent valued marks: per key, the authority's value wins the overlap
// under both application orders.
proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn mark_attr_over_replace_converges(
        init in text_of(12),
        a0 in 0u16..4,
        (mf, mt, k, pick, ma) in (any::<u16>(), any::<u16>(), 0usize..2, any::<u8>(), 0u16..4),
        (rf, rt, ins, ra) in op(),
        (sf, st, sk, spick) in (any::<u16>(), any::<u16>(), 0usize..2, any::<u8>()),
    ) {
        let mut base = Ref::new(&init, a0);
        // Some pre-existing values, so `prev` is not uniform.
        let (sf, st) = clamp_snap(&base, sf as usize, st as usize);
        base.set_attr(sf, st, ATTR_KEYS[sk], attr_value_for(ATTR_KEYS[sk], spick));

        let (mf, mt) = clamp_snap(&base, mf as usize, mt as usize);
        let key = ATTR_KEYS[k];
        let a_step = mark_attr_step(&base, mf, mt, key, attr_value_for(key, pick));
        let (rf, rt) = clamp_snap(&base, rf, rt);
        let b_cs = base
            .fill(&ChangeSet::replace(base.len(), rf, rt, &ins))
            .with_insert_author(ra);
        let b_step = Step::Replace(b_cs);

        let mut p1 = base.clone();
        apply_step_ref(&mut p1, &a_step, ma);
        for s in b_step.map(&a_step, false) {
            apply_step_ref(&mut p1, &s, ra);
        }
        let mut p2 = base.clone();
        apply_step_ref(&mut p2, &b_step, ra);
        for s in a_step.map(&b_step, true) {
            apply_step_ref(&mut p2, &s, ma);
        }

        prop_assert_eq!(p1.text(), p2.text());
        prop_assert_eq!(p1.runs(), p2.runs());
        for key in ATTR_KEYS {
            prop_assert_eq!(p1.attr_runs(key), p2.attr_runs(key));
        }
    }

    #[test]
    fn concurrent_mark_attrs_converge(
        init in text_of(12),
        (af, at, ak, apick) in (any::<u16>(), any::<u16>(), 0usize..2, any::<u8>()),
        (bf, bt, bk, bpick) in (any::<u16>(), any::<u16>(), 0usize..2, any::<u8>()),
    ) {
        let base = Ref::new(&init, 1);
        let (af, at) = clamp_snap(&base, af as usize, at as usize);
        let (bf, bt) = clamp_snap(&base, bf as usize, bt as usize);
        let a = mark_attr_step(&base, af, at, ATTR_KEYS[ak], attr_value_for(ATTR_KEYS[ak], apick));
        let b = mark_attr_step(&base, bf, bt, ATTR_KEYS[bk], attr_value_for(ATTR_KEYS[bk], bpick));

        // a is the authority: b maps over it with before = false, a over b
        // with before = true.
        let mut p1 = base.clone();
        apply_step_ref(&mut p1, &a, 1);
        for s in b.map(&a, false) {
            apply_step_ref(&mut p1, &s, 2);
        }
        let mut p2 = base.clone();
        apply_step_ref(&mut p2, &b, 2);
        for s in a.map(&b, true) {
            apply_step_ref(&mut p2, &s, 1);
        }
        for key in ATTR_KEYS {
            prop_assert_eq!(p1.attr_runs(key), p2.attr_runs(key));
        }
    }

    // A valued mark change's undo restores the exact prior runs, mixed
    // values included, and redo lands on the changed state again.
    #[test]
    fn mark_attr_undo_restores(
        init in prop::collection::vec(prop::sample::select(vec!["a", "b", "c", "\n"]), 1..12)
            .prop_map(|v| v.concat()),
        setup in prop::collection::vec(
            (any::<u16>(), any::<u16>(), 0usize..2, any::<u8>()), 0..8),
        (tf, tt, tk, tpick) in (any::<u16>(), any::<u16>(), 0usize..2, any::<u8>()),
    ) {
        let mut e = Editor::new();
        e.load(&init, 1);
        for (f, t, k, pick) in setup {
            let (from, to) = clamp_range(f as usize, t as usize, e.len());
            e.set_mark_attr(from, to, ATTR_KEYS[k], attr_value_for(ATTR_KEYS[k], pick), 1, 0.0);
        }
        let before = e.doc_hash();
        let before_runs = e.styled_spans(0, e.len());
        let (from, to) = clamp_range(tf as usize, tt as usize, e.len());
        e.set_mark_attr(from, to, ATTR_KEYS[tk], attr_value_for(ATTR_KEYS[tk], tpick), 2, 0.0);
        let after = e.doc_hash();
        if after != before {
            e.undo();
            prop_assert_eq!(e.styled_spans(0, e.len()), before_runs);
            prop_assert_eq!(e.doc_hash(), before);
            e.redo();
            prop_assert_eq!(e.doc_hash(), after);
        }
        prop_assert!(e.check_invariants());
    }
}

// ---------------------------------------------------------------------------
// Block kinds: the editor's block structure matches an independent
// sentinel-token oracle under random text edits (including `\n`, i.e. block
// splits/joins) + block-kind sets. The oracle is a `Vec<u16>` carrying
// explicit `SENTINEL_OPEN`/`SENTINEL_CLOSE` unit values (mirroring
// `Editor`'s in-band tokens) plus a `BTreeMap<open_pos, kind>` (mirroring
// `BlockTree`), independently re-deriving the same normalization rules
// (`Editor::apply_edit`'s widen/snap-balance/build_insert, and the
// heading-demote rule for freshly split blocks) rather than calling into the
// implementation under test.
// ---------------------------------------------------------------------------

use std::collections::BTreeMap;
use wordgard_core::block::{H1, H6};

const OPEN_U: u16 = 0xFDD0;
const CLOSE_U: u16 = 0xFDD1;

struct Oracle {
    u: Vec<u16>,
    kind: BTreeMap<usize, u8>,
}

impl Oracle {
    fn new(init: &str) -> Self {
        let mut u = Vec::new();
        let mut kind = BTreeMap::new();
        for part in init.split('\n') {
            kind.insert(u.len(), 0u8);
            u.push(OPEN_U);
            u.extend(part.encode_utf16());
            u.push(CLOSE_U);
        }
        Oracle { u, kind }
    }

    fn len(&self) -> usize {
        self.u.len()
    }

    fn snap(&self, pos: usize) -> usize {
        // Our restricted alphabet (ascii + sentinels) has no surrogate
        // pairs, so snapping is just clamping.
        pos.min(self.len())
    }

    fn char_at(&self, pos: usize) -> Option<u16> {
        self.u.get(pos).copied()
    }

    fn open_at_or_before(&self, pos: usize) -> Option<usize> {
        self.kind.range(..=pos).next_back().map(|(&k, _)| k)
    }

    fn kind_after_break(k: u8) -> u8 {
        if (H1..=H6).contains(&k) {
            0
        } else {
            k
        }
    }

    fn widen_lone_sentinel(&self, from: usize, to: usize) -> (usize, usize) {
        if to != from + 1 {
            return (from, to);
        }
        match self.char_at(from) {
            Some(OPEN_U) if from > 0 && self.char_at(from - 1) == Some(CLOSE_U) => (from - 1, to),
            Some(CLOSE_U) if to < self.len() && self.char_at(to) == Some(OPEN_U) => (from, to + 1),
            _ => (from, to),
        }
    }

    fn snap_balance(&self, mut from: usize, mut to: usize) -> (usize, usize) {
        let len = self.len();
        loop {
            let opens = self.u[from..to].iter().filter(|&&c| c == OPEN_U).count();
            let closes = self.u[from..to].iter().filter(|&&c| c == CLOSE_U).count();
            if opens == closes {
                break;
            }
            if opens > closes {
                if to >= len {
                    break;
                }
                to += 1;
            } else {
                if from == 0 {
                    break;
                }
                from -= 1;
            }
        }
        (from, to)
    }

    /// Mirrors `Editor::build_insert`: strip sentinel chars, then convert
    /// every `\n` into a `close+open` pair.
    fn build_insert(text: &str) -> Vec<u16> {
        let clean: Vec<u16> = text
            .encode_utf16()
            .filter(|&c| c != OPEN_U && c != CLOSE_U)
            .collect();
        let mut out = Vec::new();
        let mut seg = Vec::new();
        for &c in &clean {
            if c == 10 {
                out.extend_from_slice(&seg);
                seg.clear();
                out.push(CLOSE_U);
                out.push(OPEN_U);
            } else {
                seg.push(c);
            }
        }
        out.extend_from_slice(&seg);
        out
    }

    fn rebase_replace(&mut self, from: usize, del_len: usize, ins_len: usize) {
        let to = from + del_len;
        let delta = ins_len as i64 - del_len as i64;
        let mut next = BTreeMap::new();
        for (&p, &k) in self.kind.iter() {
            if p < from {
                next.insert(p, k);
            } else if p >= to {
                next.insert((p as i64 + delta).max(0) as usize, k);
            }
        }
        self.kind = next;
    }

    fn apply_edit(&mut self, from: usize, to: usize, text: &str) {
        let from = self.snap(from);
        let to = self.snap(to).max(from);
        let (from, to) = self.widen_lone_sentinel(from, to);
        let (from, to) = self.snap_balance(from, to);
        // Mirrors `Editor::apply_edit`'s "removed every block" and
        // "caret in a no-block gap" nudges.
        let (from, to) = {
            let removed: Vec<usize> = self
                .kind
                .keys()
                .copied()
                .filter(|&p| p >= from && p < to)
                .collect();
            if !removed.is_empty() && removed.len() >= self.kind.len() {
                let last_open = *removed.last().unwrap();
                (from, last_open.max(from).min(to))
            } else {
                (from, to)
            }
        };
        let (from, to) = if from == to {
            let p = if self.kind.contains_key(&from) {
                from + 1
            } else if from >= self.len() {
                self.len().saturating_sub(1)
            } else {
                from
            };
            (p, p)
        } else {
            (from, to)
        };

        let base_kind = self
            .open_at_or_before(from)
            .and_then(|p| self.kind.get(&p).copied())
            .unwrap_or(0);
        let new_kind = Self::kind_after_break(base_kind);

        let mut built = Self::build_insert(text);
        let depth_before_from = {
            let opens = self.u[..from].iter().filter(|&&c| c == OPEN_U).count() as i64;
            let closes = self.u[..from].iter().filter(|&&c| c == CLOSE_U).count() as i64;
            opens - closes
        };
        if !built.is_empty() && built.first() != Some(&OPEN_U) && depth_before_from <= 0 {
            let mut wrapped = vec![OPEN_U];
            wrapped.extend_from_slice(&built);
            wrapped.push(CLOSE_U);
            built = wrapped;
        }

        self.rebase_replace(from, to - from, built.len());

        let mut nu = Vec::with_capacity(self.u.len() + built.len());
        nu.extend_from_slice(&self.u[..from]);
        nu.extend_from_slice(&built);
        nu.extend_from_slice(&self.u[to..]);
        self.u = nu;

        for (i, &c) in built.iter().enumerate() {
            if c == OPEN_U {
                self.kind
                    .insert(from + i, if new_kind != 0 { new_kind } else { 0 });
            }
        }
    }

    fn set_block_kind(&mut self, from: usize, to: usize, kind: u8) {
        let sf = self.snap(from);
        let st = self.snap(to).max(sf);
        let Some(first_open) = self.open_at_or_before(sf) else {
            return;
        };
        let last_pos = if st > sf { st - 1 } else { sf };
        let last_open = self
            .open_at_or_before(last_pos)
            .unwrap_or(first_open)
            .max(first_open);
        for (&p, k) in self.kind.iter_mut() {
            if p >= first_open && p <= last_open {
                *k = kind;
            }
        }
    }

    fn kinds(&self) -> Vec<u8> {
        self.kind.values().copied().collect()
    }

    fn text(&self) -> String {
        String::from_utf16(&self.u).unwrap()
    }
}

#[derive(Clone, Debug)]
enum BOp {
    Edit(usize, usize, String),
    Set(usize, usize, u8),
}

fn block_token() -> impl Strategy<Value = &'static str> {
    prop::sample::select(vec!["a", "b", "\n"])
}

fn block_text() -> impl Strategy<Value = String> {
    prop::collection::vec(block_token(), 0..4).prop_map(|v| v.concat())
}

fn block_op() -> impl Strategy<Value = BOp> {
    prop_oneof![
        (any::<u16>(), any::<u16>(), block_text())
            .prop_map(|(f, t, ins)| BOp::Edit(f as usize, t as usize, ins)),
        (any::<u16>(), any::<u16>(), 0u8..11)
            .prop_map(|(f, t, k)| BOp::Set(f as usize, t as usize, k)),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    #[test]
    fn block_kinds_match_reference(
        init in block_text(),
        a0 in 0u16..4,
        ops in prop::collection::vec(block_op(), 0..40),
    ) {
        let mut e = Editor::new();
        e.load(&init, a0);
        let mut oracle = Oracle::new(&init);
        prop_assert_eq!(e.text(0, e.len()), oracle.text());

        for opv in ops {
            match opv {
                BOp::Edit(f, t, ins) => {
                    e.apply_edit(f, t, &ins, a0, 0.0, None);
                    oracle.apply_edit(f, t, &ins);
                }
                BOp::Set(f, t, kind) => {
                    e.set_block_kind(f, t, kind, a0, 0.0);
                    oracle.set_block_kind(f, t, kind);
                }
            }

            prop_assert_eq!(e.text(0, e.len()), oracle.text());
            prop_assert_eq!(e.block_count(), oracle.kinds().len());
            let ek: Vec<u8> = (0..e.block_count()).map(|i| e.block_kind(i)).collect();
            prop_assert_eq!(ek, oracle.kinds());
            prop_assert!(e.check_invariants());
        }
    }
}

// -- table property test (stage 4) -----------------------------------------
//
// Unlike `block_kinds_match_reference` above, this does *not* run a second,
// independent reference model of nested containers alongside `Editor` —
// building a full nesting-aware oracle is out of proportion to this pass's
// scope. Instead it uses `Editor::validate`/`check_invariants` itself as the
// ground truth (same role `Oracle` plays elsewhere, minus the second
// implementation) and asserts the invariants a table op must never break:
// sentinel balance, `MAX_DEPTH`, the ROW-under-TABLE/CELL-under-ROW parent
// rule, and that every `insert_table` call actually grew the block count by
// the expected balanced amount.

#[derive(Clone, Debug)]
enum TableOp {
    Edit(usize, usize, String),
    InsertTable(usize, usize, usize),
}

fn table_op() -> impl Strategy<Value = TableOp> {
    prop_oneof![
        (any::<u16>(), any::<u16>(), block_text())
            .prop_map(|(f, t, ins)| TableOp::Edit(f as usize, t as usize, ins)),
        (any::<u16>(), 1usize..4, 1usize..4)
            .prop_map(|(p, r, c)| TableOp::InsertTable(p as usize, r, c)),
    ]
}

/// What a table asked for at `pos` meets: whether it splits the line around
/// `pos` in two, and whether it would nest past the depth limit. The second
/// is `None` at a position in no line, where only a deep document may refuse.
fn table_meets(e: &Editor, pos: usize) -> (bool, Option<bool>) {
    const TABLE_DEPTH: usize = 4;
    for b in e.blocks(0, e.block_count()) {
        if matches!(b.kind, TABLE | ROW | CELL) {
            continue;
        }
        let units: Vec<u16> = b.text.encode_utf16().collect();
        if pos < b.pos || pos > b.pos + units.len() {
            continue;
        }
        let off = pos - b.pos;
        let mid_pair = units.get(off).is_some_and(|u| (0xDC00..0xE000).contains(u));
        let off = off - mid_pair as usize;
        return (off > 0 && off < units.len(), Some(b.depth + TABLE_DEPTH > MAX_DEPTH));
    }
    (false, None)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    #[test]
    fn table_ops_preserve_balance_and_depth_invariants(
        init in block_text(),
        a0 in 0u16..4,
        ops in prop::collection::vec(table_op(), 0..30),
    ) {
        let mut e = Editor::new();
        e.load(&init, a0);
        prop_assert!(e.check_invariants());

        for opv in ops {
            match opv {
                TableOp::Edit(f, t, ins) => {
                    e.apply_edit(f, t, &ins, a0, 0.0, None);
                }
                TableOp::InsertTable(p, rows, cols) => {
                    // Positions past the end only ever meet the last block.
                    let p = p % (e.len() + 1);
                    let (splits, too_deep) = table_meets(&e, p);
                    let deepest = e.blocks(0, e.block_count()).iter().map(|b| b.depth).max();
                    let before = (e.block_count(), e.doc_hash());
                    e.insert_table(p, rows, cols, a0, 0.0);
                    let refused = (e.block_count(), e.doc_hash()) == before;
                    match too_deep {
                        Some(deep) => prop_assert_eq!(refused, deep),
                        None => prop_assert!(!refused || deepest > Some(MAX_DEPTH - 4)),
                    }
                    if !refused {
                        // table + rows + cells + one paragraph per cell, and
                        // the second half of a line it split.
                        let expected_new = 1 + rows + 2 * rows * cols + splits as usize;
                        prop_assert_eq!(e.block_count(), before.0 + expected_new);
                    }
                }
            }
            prop_assert!(e.check_invariants());
            prop_assert!(e.validate());
        }
    }
}

// ---------------------------------------------------------------------------
// Each undo press lands exactly on the `doc_hash` (text, authorship, marks
// and block kinds) from before its op, and each redo press on the one after.
// Stepwise on purpose: a range delete destroys kinds and marks that only
// separate steps put back, and undoing everything also undoes the ops that
// set them, which would hide a lost restore.
// ---------------------------------------------------------------------------

/// Walk undo (or redo) to the end, checking it visits `states` in order.
/// Consecutive duplicates are dropped first, and a press that leaves the
/// hash unchanged is allowed: an op that changed nothing (a mark toggle
/// over an already-set range) may still leave its own undo entry.
fn walks_through(
    e: &mut Editor,
    states: &[u64],
    mut press: impl FnMut(&mut Editor) -> bool,
) -> Result<(), TestCaseError> {
    walk(e, states, false, Editor::doc_hash, &mut press)
}

/// As `walks_through`, but a press may skip recorded states, as long as it
/// lands on a later one: with typing coalescing one press spans several ops.
fn walks_forward_through(
    e: &mut Editor,
    states: &[u64],
    mut press: impl FnMut(&mut Editor) -> bool,
) -> Result<(), TestCaseError> {
    walk(e, states, true, Editor::doc_hash, &mut press)
}

/// As `walks_forward_through`, comparing states by `hash`.
fn walks_forward_through_by(
    e: &mut Editor,
    states: &[u64],
    hash: fn(&Editor) -> u64,
    mut press: impl FnMut(&mut Editor) -> bool,
) -> Result<(), TestCaseError> {
    walk(e, states, true, hash, &mut press)
}

fn walk(
    e: &mut Editor,
    states: &[u64],
    may_skip: bool,
    hash: fn(&Editor) -> u64,
    press: &mut impl FnMut(&mut Editor) -> bool,
) -> Result<(), TestCaseError> {
    let mut hs: Vec<u64> = states.to_vec();
    hs.dedup();
    let mut i = 0usize;
    prop_assert_eq!(hash(e), hs[0]);
    while press(e) {
        let h = hash(e);
        if h == hs[i] {
            continue;
        }
        let next = if may_skip {
            hs[i + 1..].iter().position(|&x| x == h).map(|k| i + 1 + k)
        } else {
            (hs.get(i + 1) == Some(&h)).then_some(i + 1)
        };
        prop_assert!(
            next.is_some(),
            "press after state {} landed on an unrecorded state",
            i
        );
        i = next.unwrap();
    }
    prop_assert_eq!(
        hs[i],
        hs[hs.len() - 1],
        "stopped before the last recorded state"
    );
    Ok(())
}

#[derive(Clone, Debug)]
enum HOp {
    Edit(usize, usize, String, AuthorId, Option<u8>),
    Set(usize, usize, u8),
    Mark(usize, usize, u8, bool),
    InsertTable(usize, usize, usize),
}

fn history_op() -> impl Strategy<Value = HOp> {
    prop_oneof![
        4 => (any::<u16>(), any::<u16>(), block_text(), 0u16..3, prop::option::of(0u8..16))
            .prop_map(|(f, t, ins, a, m)| HOp::Edit(f as usize, t as usize, ins, a, m)),
        2 => (any::<u16>(), any::<u16>(), 0u8..11)
            .prop_map(|(f, t, k)| HOp::Set(f as usize, t as usize, k)),
        2 => (any::<u16>(), any::<u16>(), prop::sample::select(vec![1u8, 2, 4, 8]), any::<bool>())
            .prop_map(|(f, t, m, on)| HOp::Mark(f as usize, t as usize, m, on)),
        1 => (any::<u16>(), 1usize..3, 1usize..3)
            .prop_map(|(p, r, c)| HOp::InsertTable(p as usize, r, c)),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    #[test]
    fn undo_and_redo_step_through_every_prior_doc_hash(
        init in block_text(),
        ops in prop::collection::vec(history_op(), 0..25),
    ) {
        let mut e = Editor::new();
        e.load(&init, 0);
        let mut states = vec![e.doc_hash()];

        for op in ops {
            let len = e.len();
            match op {
                HOp::Edit(f, t, ins, a, m) => {
                    let (from, to) = clamp_range(f, t, len);
                    e.apply_edit(from, to, &ins, a, 0.0, m);
                }
                HOp::Set(f, t, k) => {
                    let (from, to) = clamp_range(f, t, len);
                    e.set_block_kind(from, to, k, 0, 0.0);
                }
                HOp::Mark(f, t, m, on) => {
                    let (from, to) = clamp_range(f, t, len);
                    e.toggle_mark(from, to, m, on, 0, 0.0);
                }
                HOp::InsertTable(p, r, c) => {
                    e.insert_table(p % (len + 1), r, c, 0, 0.0);
                }
            }
            states.push(e.doc_hash());
        }

        let backwards: Vec<u64> = states.iter().rev().copied().collect();
        walks_through(&mut e, &backwards, |e| e.undo().is_some())?;
        walks_through(&mut e, &states, |e| e.redo().is_some())?;
    }
}

/// Typing at the caret, backspacing, or anything else; `gap` is the ms
/// since the previous op, so some runs coalesce and some time out.
#[derive(Clone, Debug)]
enum TOp {
    Type(String, u8),
    Backspace(u8),
    Other(HOp, u8),
}

fn typing_op() -> impl Strategy<Value = TOp> {
    prop_oneof![
        5 => (prop::sample::select(vec!["a", "b", "β", "🦀", "\n"]), 0u8..8)
            .prop_map(|(s, g)| TOp::Type(s.to_string(), g)),
        2 => (0u8..8).prop_map(TOp::Backspace),
        1 => (history_op(), 0u8..8).prop_map(|(o, g)| TOp::Other(o, g)),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    #[test]
    fn coalesced_undo_and_redo_land_only_on_prior_doc_hashes(
        init in block_text(),
        ops in prop::collection::vec(typing_op(), 0..40),
    ) {
        let mut e = Editor::new();
        e.load(&init, 0);
        e.set_undo_coalesce_ms(4.0);
        let mut states = vec![e.doc_hash()];
        let mut caret = 1usize.min(e.len());
        let mut t = 0.0;

        for op in ops {
            apply_typing_op(&mut e, op, &mut caret, &mut t);
            prop_assert!(e.check_invariants(), "forward op broke invariants");
            states.push(e.doc_hash());
        }

        let backwards: Vec<u64> = states.iter().rev().copied().collect();
        walks_forward_through(&mut e, &backwards, |e| e.undo().is_some())?;
        walks_forward_through(&mut e, &states, |e| e.redo().is_some())?;
        prop_assert!(e.check_invariants());
    }
}

/// Apply one local op at `caret` as author 1, advancing the clock `t`.
fn apply_typing_op(e: &mut Editor, op: TOp, caret: &mut usize, t: &mut f64) {
    match op {
        TOp::Type(s, gap) => {
            *t += gap as f64;
            let before = e.len();
            e.apply_edit(*caret, *caret, &s, 1, *t, None);
            *caret = (*caret + (e.len() - before)).min(e.len());
        }
        TOp::Backspace(gap) => {
            *t += gap as f64;
            if *caret > 0 {
                let before = e.len();
                e.apply_edit(*caret - 1, *caret, "", 1, *t, None);
                *caret = caret.saturating_sub(before - e.len());
            }
        }
        TOp::Other(op, gap) => {
            *t += gap as f64;
            let len = e.len();
            match op {
                HOp::Edit(f, to, ins, a, m) => {
                    let (from, to) = clamp_range(f, to, len);
                    e.apply_edit(from, to, &ins, a, *t, m);
                }
                HOp::Set(f, to, k) => {
                    let (from, to) = clamp_range(f, to, len);
                    e.set_block_kind(from, to, k, 1, *t);
                }
                HOp::Mark(f, to, m, on) => {
                    let (from, to) = clamp_range(f, to, len);
                    e.toggle_mark(from, to, m, on, 1, *t);
                }
                HOp::InsertTable(p, r, c) => {
                    e.insert_table(p % (len + 1), r, c, 1, *t);
                }
            }
            *caret = (*caret).min(e.len());
        }
    }
}

const PEER: AuthorId = 9;

/// The doc with the peer's text left out. Local undo never removes remote
/// text, so this is what it must step back through.
fn local_hash(e: &Editor) -> u64 {
    type Unit = (u16, AuthorId, u8);
    let mut units: Vec<(BlockKind, usize, Vec<Unit>)> = Vec::new();
    for b in e.blocks(0, e.block_count()) {
        let text: Vec<u16> = b.text.encode_utf16().collect();
        let mut kept = Vec::new();
        let mut at = 0usize;
        for (len, author, marks) in b.spans {
            let end = (at + len as usize).min(text.len());
            if author != PEER {
                kept.extend(text[at.min(end)..end].iter().map(|&u| (u, author, marks)));
            }
            at = end;
        }
        units.push((b.kind, b.depth, kept));
    }
    let mut h = std::collections::hash_map::DefaultHasher::new();
    units.hash(&mut h);
    h.finish()
}

/// Just past the open token of a block that holds text directly.
fn peer_insert_pos(p: &Editor, k: usize) -> Option<usize> {
    let mut spots = Vec::new();
    let mut unit = 0usize;
    let mut after_open = false;
    for ch in p.text(0, p.len()).chars() {
        if after_open && ch != SENTINEL_OPEN && !matches!(p.block_kind(p.block_at(unit)), TABLE | ROW | CELL) {
            spots.push(unit);
        }
        after_open = ch == SENTINEL_OPEN;
        unit += ch.len_utf16();
    }
    (!spots.is_empty()).then(|| spots[k % spots.len()])
}

/// Local deletes of a block token are left out next to remote batches: a
/// remote insert into a block deleted here lands outside every block, a
/// rebase gap separate from the undo behaviour this property checks.
fn deletes_a_token(e: &Editor, op: &TOp, caret: usize) -> bool {
    let (from, to) = match op {
        TOp::Backspace(_) if caret > 0 => (caret - 1, caret),
        TOp::Other(HOp::Edit(f, t, ..), _) => clamp_range(*f, *t, e.len()),
        _ => return false,
    };
    e.text(from, to)
        .chars()
        .any(|c| c == SENTINEL_OPEN || c == SENTINEL_CLOSE)
}

#[derive(Clone, Debug)]
enum ROp {
    Local(TOp),
    /// The peer inserts text and its batch arrives here.
    Remote(u16),
}

fn remote_typing_op() -> impl Strategy<Value = ROp> {
    prop_oneof![
        4 => typing_op().prop_map(ROp::Local),
        1 => any::<u16>().prop_map(ROp::Remote),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    #[test]
    fn coalesced_undo_and_redo_with_remote_batches_land_only_on_prior_local_states(
        init in block_text(),
        ops in prop::collection::vec(remote_typing_op(), 0..40),
    ) {
        let mut e = Editor::new();
        e.load(&init, 0);
        e.set_undo_coalesce_ms(4.0);
        let mut peer = Editor::new();
        peer.load(&init, 0);
        let mut states = vec![local_hash(&e)];
        let mut caret = 1usize.min(e.len());
        let mut t = 0.0;

        for op in ops {
            match op {
                ROp::Local(op) if deletes_a_token(&e, &op, caret) => continue,
                ROp::Local(op) => apply_typing_op(&mut e, op, &mut caret, &mut t),
                ROp::Remote(k) => {
                    let Some(pos) = peer_insert_pos(&peer, k as usize) else {
                        continue;
                    };
                    peer.apply_edit(pos, pos, "xy", PEER, 0.0, None);
                    let batch = peer.collab_sendable().unwrap().batch;
                    peer.collab_receive(batch.clone(), true, &[]);
                    caret = e.collab_receive(batch, false, &[caret])[0];
                }
            }
            prop_assert!(e.check_invariants(), "forward op broke invariants");
            states.push(local_hash(&e));
        }

        let backwards: Vec<u64> = states.iter().rev().copied().collect();
        walks_forward_through_by(&mut e, &backwards, local_hash, |e| e.undo().is_some())?;
        walks_forward_through_by(&mut e, &states, local_hash, |e| e.redo().is_some())?;
        prop_assert!(e.check_invariants());
    }
}
