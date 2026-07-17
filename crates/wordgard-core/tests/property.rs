//! Property tests against a naive reference model.
//!
//! Reference model: a `Vec<u16>` of UTF-16 code units plus a parallel
//! `Vec<AuthorId>` of per-unit authorship. Every property compares the real
//! implementation (`Editor` / `ChangeSet`) against this model.

use proptest::prelude::*;
use wordgard_core::change::Section;
use wordgard_core::{AuthorId, ChangeSet, Editor};

// ---------------------------------------------------------------------------
// Reference model
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Ref {
    u: Vec<u16>,
    a: Vec<AuthorId>,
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

impl Ref {
    fn new(text: &str, author: AuthorId) -> Self {
        let u: Vec<u16> = text.encode_utf16().collect();
        let a = vec![author; u.len()];
        Ref { u, a }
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

    /// Snap a UTF-16 position down off a surrogate-pair half (mirrors `Doc`).
    fn snap(&self, pos: usize) -> usize {
        let p = pos.min(self.u.len());
        if p > 0 && p < self.u.len() && is_high(self.u[p - 1]) && is_low(self.u[p]) {
            p - 1
        } else {
            p
        }
    }

    /// Mirror `Editor::apply_edit` at the reference level.
    fn apply_edit(&mut self, from: usize, to: usize, insert: &str, author: AuthorId) {
        let from = self.snap(from);
        let to = self.snap(to).max(from);
        let ins: Vec<u16> = insert.encode_utf16().collect();
        let mut nu = Vec::new();
        nu.extend_from_slice(&self.u[..from]);
        nu.extend_from_slice(&ins);
        nu.extend_from_slice(&self.u[to..]);
        let mut na = Vec::new();
        na.extend_from_slice(&self.a[..from]);
        na.extend(std::iter::repeat(author).take(ins.len()));
        na.extend_from_slice(&self.a[to..]);
        self.u = nu;
        self.a = na;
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
        let mut pos = 0usize;
        for s in &cs.sections {
            match s {
                Section::Retain(n) => {
                    nu.extend_from_slice(&self.u[pos..pos + n]);
                    na.extend_from_slice(&self.a[pos..pos + n]);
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
                }
            }
        }
        self.u = nu;
        self.a = na;
    }
}

// ---------------------------------------------------------------------------
// Strategies
// ---------------------------------------------------------------------------

fn token() -> impl Strategy<Value = &'static str> {
    prop::sample::select(vec!["a", "b", "β", "🦀", "\n"])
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

// ---------------------------------------------------------------------------
// #1 — Editor matches the reference model after every step
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    #[test]
    fn editor_matches_reference((init, author0, ops) in script()) {
        let mut e = Editor::new();
        e.load(&init, author0);
        let mut r = Ref::new(&init, author0);

        for (rf, rt, ins, auth) in ops {
            let (from, to) = clamp_range(rf, rt, r.len());
            e.apply_edit(from, to, &ins, auth, 0.0);
            r.apply_edit(from, to, &ins, auth);

            prop_assert_eq!(e.text(0, e.len()), r.text());
            prop_assert_eq!(e.spans(0, e.len()), r.runs());
            prop_assert!(e.check_invariants());
            let span_sum: usize = e.spans(0, e.len()).iter().map(|(l, _)| l).sum();
            prop_assert_eq!(span_sum, e.len());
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
            e.apply_edit(from, to, &ins, auth, 0.0);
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
