//! Property tests against a naive reference model.
//!
//! Reference model: a `Vec<u16>` of UTF-16 code units plus a parallel
//! `Vec<AuthorId>` of per-unit authorship. Every property compares the real
//! implementation (`Editor` / `ChangeSet`) against this model.

use proptest::prelude::*;
use wordgard_core::change::Section;
use wordgard_core::marks::Marks;
use wordgard_core::step::Step;
use wordgard_core::{AuthorId, ChangeSet, Editor};

// ---------------------------------------------------------------------------
// Reference model — UTF-16 units, parallel per-unit author + marks bytes.
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Ref {
    u: Vec<u16>,
    a: Vec<AuthorId>,
    m: Vec<u8>,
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
        Ref { u, a, m }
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
        for slot in self.m[from..to].iter_mut() {
            if on {
                *slot |= mark;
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
        self.u = nu;
        self.a = na;
        self.m = nm;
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
        let mut pos = 0usize;
        for s in &cs.sections {
            match s {
                Section::Retain(n) => {
                    nu.extend_from_slice(&self.u[pos..pos + n]);
                    na.extend_from_slice(&self.a[pos..pos + n]);
                    nm.extend_from_slice(&self.m[pos..pos + n]);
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
                }
            }
        }
        self.u = nu;
        self.a = na;
        self.m = nm;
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
}

fn single_bit() -> impl Strategy<Value = u8> {
    prop::sample::select(vec![
        Marks::BOLD,
        Marks::ITALIC,
        Marks::UNDERLINE,
        Marks::CODE,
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
        // Edit with explicit marks (any subset of the four bits).
        (any::<u16>(), any::<u16>(), text_of(4), 0u16..4, 0u8..16).prop_map(|(f, t, ins, a, m)| {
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

        for op in ops {
            match op {
                Op::Edit { from, to, ins, author, marks } => {
                    let (from, to) = clamp_range(from, to, r.len());
                    e.apply_edit(from, to, &ins, author, 0.0, marks);
                    r.apply_edit(from, to, &ins, author, marks);
                }
                Op::Mark { from, to, mark, on, author } => {
                    let (from, to) = clamp_range(from, to, r.len());
                    e.toggle_mark(from, to, mark, on, author, 0.0);
                    r.toggle_mark(from, to, mark, on);
                }
            }

            prop_assert_eq!(e.text(0, e.len()), r.text());
            prop_assert_eq!(e.spans(0, e.len()), r.runs());
            // Authorship AND marks must match the reference, run-for-run.
            prop_assert_eq!(e.mark_spans(0, e.len()), r.mark_runs());
            prop_assert!(e.check_invariants());
            let span_sum: usize = e.mark_spans(0, e.len()).iter().map(|(l, _, _)| l).sum();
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
        // This reference model tracks text/authorship/marks only; the tests using
        // it never generate Block steps (block collab is covered separately).
        Step::Block { .. } => {}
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

// ---------------------------------------------------------------------------
// Block kinds: the editor's per-line kinds match an independent UTF-16 oracle
// under random text edits + block-kind sets. The oracle states the
// opening-newline rule directly: line L's kind is the kind of the character
// immediately before it (line 0 has no such character, so it's a scalar).
// Tracking a per-unit kind byte in lockstep with the text — inserted units
// always 0, deleted units' kind simply dropped along with them — is what
// encodes "split inserts a paragraph break" and "merge drops the opening
// newline" with no special-case splice code, exactly mirroring how the real
// `AuthorTree` carries `kind` beside `marks`.
// ---------------------------------------------------------------------------

fn nl_before(u: &[u16], pos: usize) -> usize {
    u[..pos.min(u.len())].iter().filter(|&&c| c == 10).count()
}

fn snap_u16(u: &[u16], pos: usize) -> usize {
    let p = pos.min(u.len());
    if p > 0 && p < u.len() && is_high(u[p - 1]) && is_low(u[p]) {
        p - 1
    } else {
        p
    }
}

/// Position right after the `line`-th newline (mirrors `Doc::pos_of_line`);
/// line 0 is always position 0. Only ever called with a `line` known to exist.
fn pos_of_line_u16(u: &[u16], line: usize) -> usize {
    if line == 0 {
        return 0;
    }
    let mut seen = 0usize;
    for (i, &c) in u.iter().enumerate() {
        if c == 10 {
            seen += 1;
            if seen == line {
                return i + 1;
            }
        }
    }
    u.len()
}

/// Lines touched by half-open content range `[f, t)` (mirrors
/// `Editor::block_lines`): the range excludes `t` itself, so the last touched
/// position is `t - 1`, not `t`.
fn block_lines_u16(u: &[u16], f: usize, t: usize) -> (usize, usize) {
    let l0 = nl_before(u, f);
    let l1 = nl_before(u, t.saturating_sub(1).max(f)).max(l0);
    (l0, l1)
}

/// Read every line's kind off the oracle's per-unit `kd` array + `first_line`
/// scalar (the independent equivalent of `Editor::block_kind` over `0..line_count`).
fn oracle_kinds(u: &[u16], kd: &[u8], first_line: u8) -> Vec<u8> {
    let lines = nl_before(u, u.len()) + 1;
    (0..lines)
        .map(|l| {
            if l == 0 {
                first_line
            } else {
                kd[pos_of_line_u16(u, l) - 1]
            }
        })
        .collect()
}

#[derive(Clone, Debug)]
enum BOp {
    Edit(usize, usize, String, AuthorId),
    Set(usize, usize, u8, AuthorId),
}

fn block_op() -> impl Strategy<Value = BOp> {
    prop_oneof![
        op().prop_map(|(f, t, ins, a)| BOp::Edit(f, t, ins, a)),
        (any::<u16>(), any::<u16>(), 0u8..11, 0u16..4)
            .prop_map(|(f, t, k, a)| BOp::Set(f as usize, t as usize, k, a)),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    #[test]
    fn block_kinds_match_reference(
        init in text_of(10),
        a0 in 0u16..4,
        ops in prop::collection::vec(block_op(), 0..40),
    ) {
        let mut e = Editor::new();
        e.load(&init, a0);
        let mut u: Vec<u16> = init.encode_utf16().collect();
        // Per-unit kind, parallel to `u` (mirrors the treap's `marks`-like
        // `kind` field). Loaded text is always kind 0, same as `Node::live`.
        let mut kd: Vec<u8> = vec![0u8; u.len()];
        let mut first_line = 0u8;

        for opv in ops {
            match opv {
                BOp::Edit(f, t, ins, au) => {
                    let (f, t) = clamp_range(f, t, u.len());
                    let f = snap_u16(&u, f);
                    let t = snap_u16(&u, t).max(f);
                    let ins_u: Vec<u16> = ins.encode_utf16().collect();
                    // Oracle kind splice: retained units keep their kind,
                    // deleted units' kind is dropped with them, inserted
                    // units are always kind 0.
                    let mut nkd = Vec::with_capacity(kd.len() + ins_u.len());
                    nkd.extend_from_slice(&kd[..f]);
                    nkd.extend(std::iter::repeat(0u8).take(ins_u.len()));
                    nkd.extend_from_slice(&kd[t..]);
                    kd = nkd;
                    // Oracle text splice.
                    let mut nu = Vec::with_capacity(u.len() + ins_u.len());
                    nu.extend_from_slice(&u[..f]);
                    nu.extend_from_slice(&ins_u);
                    nu.extend_from_slice(&u[t..]);
                    u = nu;
                    e.apply_edit(f, t, &ins, au, 0.0, None);
                }
                BOp::Set(f, t, kind, au) => {
                    let (f, t) = clamp_range(f, t, u.len());
                    let f = snap_u16(&u, f);
                    let t = snap_u16(&u, t).max(f);
                    let (l0, l1) = block_lines_u16(&u, f, t);
                    for line in l0..=l1 {
                        if line == 0 {
                            first_line = kind;
                        } else {
                            kd[pos_of_line_u16(&u, line) - 1] = kind;
                        }
                    }
                    e.set_block_kind(f, t, kind, au, 0.0);
                }
            }

            let ek: Vec<u8> = (0..e.line_count()).map(|l| e.block_kind(l)).collect();
            prop_assert_eq!(&ek, &oracle_kinds(&u, &kd, first_line));
            prop_assert_eq!(e.text(0, e.len()), String::from_utf16(&u).unwrap());
            prop_assert!(e.check_invariants());
        }
    }
}
