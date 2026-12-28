//! PM<->flat position map: translates a ProseMirror document position into
//! this bridge's flat `treapwriter_core::Editor` position, and back. See
//! `docs/superpowers/specs/2026-07-30-pm-bridge-design.md` §PosMap and the
//! worked-example derivation in `.superpowers/sdd/pmb-task-3-report.md`.
//!
//! ## Anchor table
//!
//! `crate::import::build_plan`'s walk pushes one `(pm_pos, flat_pos)` anchor
//! at every PM node boundary it crosses (every node's open *and* close,
//! `doc`'s own boundary excluded per the PM position model — the walk never
//! calls itself on the `doc` node, only on its children). `pm` is strictly
//! increasing (every boundary costs the walk at least 1 PM position); `flat`
//! is non-decreasing (a transparent container's boundary costs 0 flat units,
//! so several consecutive anchors can share one `flat` value — see the
//! "container plateau" anchors, e.g. `(1,0)`/`(2,0)` in the worked example).
//!
//! ## Why interpolation between adjacent anchors is exact
//!
//! Every pair of *adjacent* stored anchors brackets exactly one atomic walk
//! step: a transparent container's single enter/leave (PM+1, flat+0 — no
//! integer position exists strictly between two such adjacent anchors, so
//! there is nothing to interpolate), or a leaf block's open/text-run/close
//! (PM and flat advance in lockstep throughout: entering/leaving a block
//! costs +1 in *both* spaces, and text/inline-atom content is UTF-16-unit
//! compatible by construction — a PM inline atom costs exactly 1 PM position
//! and contributes exactly one `PLACEHOLDER` flat unit, so a leaf's whole
//! `[enter, leave]` span has one constant `flat - pm` offset throughout).
//! Table cells collapse a lossy cell (more than one paragraph, zero
//! paragraphs, or any non-paragraph child — see
//! `crate::import::handle_table`) to the single flat paragraph
//! `insert_table` actually creates: interior positions inside such an
//! already-lossy cell are best-effort, consistent with
//! `ImportReport::lossy`. Every position *at or after* the cell's close
//! stays exact, though — the cell's true PM cost is still charged in full
//! (via extra PM+1/flat+0 anchors whenever it exceeds the one-paragraph
//! assumption, the same idiom as a transparent container's boundary just
//! above — see `crate::import::PlanCtx::push_table`); only the interior is
//! approximated.
//!
//! This means a plain "binary search + linear offset" resolves every
//! position exactly, with no special-casing needed between "real" anchors
//! and interpolated interior positions.
//!
//! ## `Assoc::After`
//!
//! A `pm`/`flat` query past the last anchor (out of range) clamps to the
//! last anchor's counterpart — mirroring `treapwriter_core::Assoc::After`
//! ("stay after insertions made at this point") and guaranteeing
//! `pm_to_flat(doc_size) == editor.len()`. `flat_to_pm` additionally must
//! pick one PM position among several that share a "plateau" `flat` value
//! (e.g. `flat=0` above is reachable from `pm` 0, 1, *or* 2): it picks the
//! largest (latest) `pm` of the tied group, the same "prefer what comes
//! after" spirit. The round-trip property test (below) only requires this
//! choice be *consistent*, not any particular one of the tied candidates.

/// Sorted, deduped anchor table: one `(pm_pos, flat_pos)` pair per PM node
/// boundary. See the module doc comment for the invariants
/// (`pm` strictly increasing, `flat` non-decreasing) and why binary search +
/// offset arithmetic resolves every position exactly.
///
/// No `Default` impl: every `PosMap` must go through [`Self::new`], which
/// guarantees the leading `(0, 0)` anchor `lookup` relies on — an empty
/// `anchors` would violate that invariant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PosMap {
    anchors: Vec<(usize, usize)>,
}

/// Binary-search-and-interpolate core shared by both directions: `table`
/// must be sorted, strictly increasing in its first coordinate. Returns the
/// second coordinate for `key`: exact when `key` matches an entry exactly;
/// linearly interpolated off the preceding entry when `key` falls strictly
/// between two entries (safe — see the module doc comment); clamped to the
/// nearest end otherwise (`Assoc::After`: past the last entry resolves to
/// the last entry's value; at-or-before the first resolves to the first's —
/// the latter can only trigger for `key < table[0].0`, which never happens
/// in practice since `table[0].0` is always `0` and `key` is a `usize`, but
/// is handled explicitly rather than assumed unreachable).
fn lookup(table: &[(usize, usize)], key: usize) -> usize {
    debug_assert!(
        !table.is_empty(),
        "lookup table must have at least one entry"
    );
    match table.binary_search_by_key(&key, |&(k, _)| k) {
        Ok(i) => table[i].1,
        Err(0) => table[0].1,
        Err(i) if i >= table.len() => table[table.len() - 1].1,
        Err(i) => {
            let (lo_key, lo_val) = table[i - 1];
            lo_val + (key - lo_key)
        }
    }
}

impl PosMap {
    /// Builds a `PosMap` from the walk's raw anchor list (already in `pm`
    /// order, since the walk only ever moves forward). Guarantees an
    /// initial `(0, 0)` anchor (the walk pushes this too in the normal case,
    /// but an empty doc — no nodes at all — pushes nothing, and position 0
    /// must still resolve) and removes consecutive exact-duplicate pairs
    /// (e.g. an empty-text leaf's content-start and content-end anchors
    /// coincide).
    pub(crate) fn new(mut anchors: Vec<(usize, usize)>) -> Self {
        if anchors.first() != Some(&(0, 0)) {
            anchors.insert(0, (0, 0));
        }
        anchors.dedup();
        debug_assert!(
            anchors.windows(2).all(|w| w[0].0 < w[1].0),
            "PosMap anchors must be strictly increasing in pm: {anchors:?}"
        );
        debug_assert!(
            anchors.windows(2).all(|w| w[0].1 <= w[1].1),
            "PosMap anchors must be non-decreasing in flat: {anchors:?}"
        );
        PosMap { anchors }
    }

    /// Maps a PM position to its flat equivalent. Exact when `pm` lands on a
    /// stored anchor or inside a bracketed, uniformly-costed span (offset
    /// arithmetic); otherwise the nearest *following* flat position
    /// (`Assoc::After`) — see the module doc comment.
    pub fn pm_to_flat(&self, pm: usize) -> usize {
        lookup(&self.anchors, pm)
    }

    /// Inverse of [`Self::pm_to_flat`]: maps a flat position back to PM,
    /// same `Assoc::After` semantics. Where several PM positions share one
    /// "plateau" flat value (a transparent container's boundary costs 0
    /// flat units), the largest/latest of them is preferred.
    pub fn flat_to_pm(&self, flat: usize) -> usize {
        lookup(&self.by_flat(), flat)
    }

    /// The document's own total PM size — the last anchor's `pm`
    /// coordinate (`Self::new` guarantees at least one anchor, `(0, 0)`, so
    /// this is always well-defined). A step-supplied position beyond this
    /// is out of range for this document and must be rejected outright,
    /// not resolved via [`Self::pm_to_flat`]'s own `Assoc::After` clamp —
    /// that clamp exists for legitimate positions inside a best-effort-
    /// approximated span, not for silently absorbing a position that was
    /// never in this document at all (see `crate::steps::step_pos`, the
    /// one caller of this).
    pub(crate) fn pm_len(&self) -> usize {
        self.anchors.last().map(|&(pm, _)| pm).unwrap_or(0)
    }

    /// `anchors` re-keyed by `flat`, ties (several `pm`s sharing one `flat`)
    /// collapsed to the *last* — i.e. largest — `pm` of each tied run. Safe
    /// to collapse: consecutive anchors only ever tie in `flat` across a
    /// run of transparent-container boundary events, each spanning exactly
    /// one PM position (see the module doc comment), so nothing of
    /// interpolation value is lost by keeping only the run's last member.
    /// Recomputed on every call rather than cached on the struct: v1 keeps
    /// `PosMap`'s shape exactly as specified (a single `anchors` field);
    /// same "correctness first, O(doc) is fine for v1" tradeoff the plan
    /// already accepts for resync (see Task 4).
    fn by_flat(&self) -> Vec<(usize, usize)> {
        let mut out: Vec<(usize, usize)> = Vec::with_capacity(self.anchors.len());
        for &(pm, flat) in &self.anchors {
            match out.last_mut() {
                Some((last_flat, last_pm)) if *last_flat == flat => *last_pm = pm,
                _ => out.push((flat, pm)),
            }
        }
        out
    }
}

// ---------------------------------------------------------------------------
// Property test's independent PM-size oracle (test-only — see
// `pm_doc_size`'s own doc comment for why this re-derives the cost model
// from scratch rather than reusing anything from `crate::import`).
// ---------------------------------------------------------------------------

#[cfg(test)]
use serde_json::Value;

/// True for the PM node type names classified as [`crate::schema_map::NodeCategory::InlineAtom`]
/// by name alone (`image`/`math`/`hardBreak`); used only by the property
/// test's independent PM-size oracle, which re-derives the cost model from
/// scratch against the spec rather than calling into `schema_map`.
#[cfg(test)]
fn is_known_inline_atom_type(type_name: &str) -> bool {
    matches!(type_name, "image" | "math" | "hardBreak")
}

#[cfg(test)]
fn is_known_container_or_block_type(type_name: &str) -> bool {
    matches!(
        type_name,
        "bulletList"
            | "orderedList"
            | "listItem"
            | "blockquote"
            | "paragraph"
            | "heading"
            | "codeBlock"
            | "table"
            | "tableRow"
            | "tableCell"
            | "tableHeader"
    )
}

/// Independent PM `doc_size` oracle for the property test below: walks the
/// PM JSON tree re-deriving the Global Constraints cost model from scratch
/// (doc's own boundary uncounted; every other non-leaf costs +1 enter/+1
/// leave; text costs its UTF-16 length; leaf atoms cost 1) — written against
/// the spec directly, never calling into `crate::import`/`crate::schema_map`,
/// so comparing a real `PosMap`'s anchors against it is a genuine check
/// rather than a tautology.
#[cfg(test)]
fn pm_doc_size(doc_json: &Value) -> usize {
    fn walk(nodes: &[Value]) -> usize {
        let mut cost = 0usize;
        for node in nodes {
            let type_name = node.get("type").and_then(Value::as_str).unwrap_or("");
            let children: Vec<Value> = node
                .get("content")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if type_name == "text" {
                let text = node.get("text").and_then(Value::as_str).unwrap_or("");
                cost += text.encode_utf16().count();
            } else if is_known_container_or_block_type(type_name) {
                // Every non-leaf costs +1 to enter and +1 to leave
                // (Global Constraints cost model).
                cost += 2 + walk(&children);
            } else if is_known_inline_atom_type(type_name) {
                cost += 1;
            } else if node.get("content").is_some() {
                // Unknown block-level (has content): a non-leaf like any other.
                cost += 2 + walk(&children);
            } else {
                // Unknown inline (no content): a leaf atom.
                cost += 1;
            }
        }
        cost
    }
    let root_children: Vec<Value> = doc_json
        .get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    walk(&root_children)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::import_doc;
    use serde_json::json;

    fn doc(children: Value) -> Value {
        json!({"type": "doc", "content": children})
    }

    /// Worked example from the task brief (re-derived independently in
    /// `.superpowers/sdd/pmb-task-3-report.md`; the coordinator confirmed
    /// the derivation and corrected the brief's one off-by-one):
    /// `bulletList[ listItem[ para "ab" ], listItem[ para "c" ] ]`.
    ///
    /// PM walk: 0 (before bulletList) | 1 (in bulletList, before li1) | 2
    /// (in li1, before para1) | 3 (in para1, start of "ab") | 5 (end of
    /// "ab") | 6 (after para1) | 7 (after li1) | 8 (in li2, before para2) |
    /// 9 (start of "c") | 10 (end of "c") | 11 (after para2) | 12 (after
    /// li2) | 13 (after bulletList = doc end).
    ///
    /// Flat: blocks are BULLET paragraphs, containers cost 0:
    /// `<open>ab<close><open>c<close>` = 7 units, valid positions 0..=7.
    #[test]
    fn worked_example_bullet_list_two_items() {
        let pm = doc(json!([
            {"type":"bulletList","content":[
                {"type":"listItem","content":[
                    {"type":"paragraph","content":[{"type":"text","text":"ab"}]}
                ]},
                {"type":"listItem","content":[
                    {"type":"paragraph","content":[{"type":"text","text":"c"}]}
                ]}
            ]}
        ]));
        let (bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert_eq!(bridge.editor.len(), 7);
        let pm_size = pm_doc_size(&pm);
        assert_eq!(pm_size, 13);

        let posmap = &bridge.posmap;

        // Required assertions (verbatim from the corrected brief).
        assert_eq!(posmap.pm_to_flat(3), 1, "start of \"ab\"");
        assert_eq!(posmap.pm_to_flat(5), 3, "end of \"ab\"");
        assert_eq!(posmap.pm_to_flat(9), 5, "start of \"c\"");
        assert_eq!(posmap.pm_to_flat(10), 6, "end of \"c\"");
        assert_eq!(posmap.flat_to_pm(1), 3);
        assert_eq!(posmap.flat_to_pm(6), 10);

        // Boundary/Assoc cases.
        assert_eq!(posmap.pm_to_flat(0), 0);
        assert_eq!(posmap.pm_to_flat(1), 0);
        assert_eq!(posmap.pm_to_flat(2), 0);
        assert_eq!(posmap.pm_to_flat(6), 4, "para1 close");
        assert_eq!(
            posmap.pm_to_flat(13),
            7,
            "doc end == editor.len() (corrected: an earlier draft said 8)"
        );
        assert_eq!(posmap.pm_to_flat(pm_size), bridge.editor.len());

        // Full anchor table, exactly as independently derived.
        assert_eq!(
            posmap.anchors,
            vec![
                (0, 0),
                (1, 0),
                (2, 0),
                (3, 1),
                (5, 3),
                (6, 4),
                (7, 4),
                (8, 4),
                (9, 5),
                (10, 6),
                (11, 7),
                (12, 7),
                (13, 7),
            ]
        );
    }

    /// Two plain top-level paragraphs (no transparent container at all): PM
    /// and flat should be *identical* throughout, since nothing here ever
    /// costs PM without also costing flat.
    #[test]
    fn two_paragraphs_pm_equals_flat_throughout() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]},
            {"type":"paragraph","content":[{"type":"text","text":"world"}]}
        ]));
        let (bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let pm_size = pm_doc_size(&pm);
        assert_eq!(pm_size, 14); // 2*(1+5+1) = 14
        assert_eq!(bridge.editor.len(), 14);
        for p in 0..=pm_size {
            assert_eq!(bridge.posmap.pm_to_flat(p), p);
        }
    }

    /// An empty doc (no children at all): the single `(0, 0)` anchor must
    /// still resolve every query.
    #[test]
    fn empty_doc_resolves_to_zero() {
        let pm = doc(json!([]));
        let (bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert_eq!(bridge.editor.len(), 0);
        assert_eq!(bridge.posmap.anchors, vec![(0, 0)]);
        assert_eq!(bridge.posmap.pm_to_flat(0), 0);
        assert_eq!(bridge.posmap.pm_to_flat(100), 0);
        assert_eq!(bridge.posmap.flat_to_pm(0), 0);
    }

    /// LOW gap: a query past the last anchor must clamp to the last
    /// anchor's counterpart in *both* directions (`Assoc::After`) — for a
    /// document with several real anchors, not just the trivial
    /// single-`(0,0)`-anchor empty doc `empty_doc_resolves_to_zero` above
    /// already covers. Reuses `worked_example_bullet_list_two_items`'s
    /// already-verified doc (`doc_size == 13`, `editor.len() == 7`) rather
    /// than re-deriving a new one.
    #[test]
    fn query_past_last_anchor_clamps_both_directions() {
        let pm = doc(json!([
            {"type":"bulletList","content":[
                {"type":"listItem","content":[
                    {"type":"paragraph","content":[{"type":"text","text":"ab"}]}
                ]},
                {"type":"listItem","content":[
                    {"type":"paragraph","content":[{"type":"text","text":"c"}]}
                ]}
            ]}
        ]));
        let (bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let doc_size = pm_doc_size(&pm);
        let flat_len = bridge.editor.len();
        assert_eq!(doc_size, 13);
        assert_eq!(flat_len, 7);

        let posmap = &bridge.posmap;
        // Exactly at the end: still exact (repeated from the worked example
        // so the "past the end" values below read as a clear continuation
        // of the same sequence).
        assert_eq!(posmap.pm_to_flat(doc_size), flat_len);
        assert_eq!(posmap.flat_to_pm(flat_len), doc_size);

        for query in [doc_size + 1, doc_size + 2, doc_size + 100, usize::MAX] {
            assert_eq!(
                posmap.pm_to_flat(query),
                flat_len,
                "pm_to_flat({query}) past the last anchor must clamp to editor.len()"
            );
        }
        for query in [flat_len + 1, flat_len + 2, flat_len + 100, usize::MAX] {
            assert_eq!(
                posmap.flat_to_pm(query),
                doc_size,
                "flat_to_pm({query}) past the last anchor must clamp to the doc's last pm anchor"
            );
        }
    }

    /// Review-found MEDIUM regression: a lossy table cell (more than one
    /// paragraph) must still charge its *true* PM cost, so every anchor at
    /// and after the cell's close stays exact — not just the cell's own
    /// interior (which stays best-effort, per the module doc comment).
    ///
    /// Doc: a 1x1 table whose only cell holds two paragraphs ("ab", "cd" —
    /// concatenated to "abcd" by `handle_table`'s existing v1 lossy
    /// behavior), followed by a top-level paragraph "xy".
    ///
    /// ## PM-position derivation (Global Constraints model: doc's own
    /// boundary uncounted; every other non-leaf costs +1 enter/+1 leave;
    /// text costs its UTF-16 length):
    ///
    /// | Event | PM before -> after |
    /// |---|---|
    /// | enter table | 0 -> 1 |
    /// | enter tableRow | 1 -> 2 |
    /// | enter tableCell | 2 -> 3 |
    /// | enter paragraph("ab") | 3 -> 4 |
    /// | text "ab" (+2) | 4 -> 6 |
    /// | leave paragraph("ab") | 6 -> 7 |
    /// | enter paragraph("cd") | 7 -> 8 |
    /// | text "cd" (+2) | 8 -> 10 |
    /// | leave paragraph("cd") | 10 -> 11 |
    /// | leave tableCell | 11 -> 12 |
    /// | leave tableRow | 12 -> 13 |
    /// | leave table | 13 -> 14 |
    /// | enter paragraph("xy") | 14 -> 15 |
    /// | text "xy" (+2; "x" occupies [15,16), "y" occupies [16,17)) | 15 -> 17 |
    /// | leave paragraph("xy") | 17 -> 18 = doc end |
    ///
    /// Cross-check by direct per-node summation (order-independent of the
    /// walk): table(2) + tableRow(2) + tableCell(2) + para_ab(2+2) +
    /// para_cd(2+2) + para_xy(2+2) = 18. Matches.
    ///
    /// So the real PM position of "x" is **15**, of "y" is **16**, and
    /// `doc_size == 18`.
    ///
    /// ## Flat-position derivation (unaffected by this fix: `insert_table`
    /// always gives a cell exactly one flat paragraph, and this cell's
    /// concatenated text is "ab"+"cd" = "abcd", 4 units):
    ///
    /// TABLE(open 0->1) ROW(open 1->2) CELL(open 2->3) synthetic-PARAGRAPH
    /// (open 3->4) "abcd"(4->8) PARAGRAPH(close 8->9) CELL(close 9->10)
    /// ROW(close 10->11) TABLE(close 11->12) paragraph-xy(open 12->13)
    /// "xy"(13->15) paragraph-xy(close 15->16) => `editor.len() == 16`.
    ///
    /// So "x" is at flat **13**, "y" at flat **14** — confirmed below via
    /// `text_content` directly on this derived range, independent of the PM
    /// side entirely.
    ///
    /// Before the fix, `push_table` charged this cell only `2 +
    /// "abcd".len() == 6` PM units (assuming a single synthetic paragraph)
    /// instead of the true `(2+2) + (2+2) == 8` (two real paragraphs) —
    /// every anchor from the cell's close onward was 2 PM units short, so
    /// `pm_to_flat(15)` (real "x") resolved to flat 15 ("end of xy" in the
    /// *correct* table, per the derivation above) instead of 13.
    #[test]
    fn lossy_table_cell_then_paragraph_exact_positions_after_cell() {
        let pm = doc(json!([
            {"type":"table","content":[
                {"type":"tableRow","content":[
                    {"type":"tableCell","content":[
                        {"type":"paragraph","content":[{"type":"text","text":"ab"}]},
                        {"type":"paragraph","content":[{"type":"text","text":"cd"}]}
                    ]}
                ]}
            ]},
            {"type":"paragraph","content":[{"type":"text","text":"xy"}]}
        ]));
        let (bridge, report) = import_doc(&pm, 1, 1000).unwrap();
        assert!(bridge.editor.validate());
        assert_eq!(
            report.lossy.len(),
            1,
            "the 2-paragraph cell must still be reported lossy (text fidelity unaffected by this fix)"
        );

        let doc_size = pm_doc_size(&pm);
        assert_eq!(doc_size, 18, "hand-derived above");
        assert_eq!(bridge.editor.len(), 16, "hand-derived above");

        // Locate "x"/"y" via `text_content` directly on the hand-derived
        // flat range, independent of the PM-side derivation entirely.
        assert_eq!(bridge.editor.text_content(13, 15), "xy");
        assert_eq!(bridge.editor.text_content(13, 14), "x");
        assert_eq!(bridge.editor.text_content(14, 15), "y");
        assert_eq!(
            bridge.editor.text_content(0, bridge.editor.len()),
            "abcdxy",
            "the lossy cell's own concatenation composes with the trailing paragraph"
        );

        let posmap = &bridge.posmap;
        assert_eq!(posmap.pm_to_flat(15), 13, "real PM start of \"x\"");
        assert_eq!(posmap.pm_to_flat(16), 14, "real PM start of \"y\"");
        assert_eq!(posmap.pm_to_flat(doc_size), bridge.editor.len());
    }

    // -----------------------------------------------------------------
    // Property test: deterministic hand-rolled LCG (no true LCG precedent
    // exists in treapwriter-core; the closest is `tests/perf.rs`'s hand-rolled
    // xorshift — this is the same "no proptest dependency" spirit, just a
    // literal LCG per the task brief), >=300 iterations, random kit-subset
    // docs depth <=3 including lists/quotes/tables/atoms/marked text.
    // -----------------------------------------------------------------

    /// Classic 64-bit linear congruential generator (Knuth/PCG multiplier):
    /// `x_{n+1} = a*x_n + c (mod 2^64)`. Deterministic from a fixed seed —
    /// no external RNG dependency, matching the plan's "hand-rolled
    /// deterministic RNG, proptest NOT required" constraint.
    struct Lcg(u64);

    impl Lcg {
        fn new(seed: u64) -> Self {
            Lcg(seed)
        }

        fn next_u64(&mut self) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            self.0
        }

        /// Uniform-ish `0..n` (n > 0). Fine for test-generation purposes;
        /// not claiming cryptographic/statistical rigor.
        fn range(&mut self, n: usize) -> usize {
            (self.next_u64() % (n as u64)) as usize
        }
    }

    const WORDS: [&str; 8] = ["a", "bb", "ccc", "world", "x", "hi", "dogs", "🦀"];

    fn gen_word(rng: &mut Lcg) -> String {
        WORDS[rng.range(WORDS.len())].to_string()
    }

    fn gen_marks(rng: &mut Lcg) -> Vec<Value> {
        const MARKS: [&str; 4] = ["bold", "italic", "underline", "code"];
        let n = rng.range(3); // 0, 1, or 2 marks
        (0..n)
            .map(|_| json!({"type": MARKS[rng.range(MARKS.len())]}))
            .collect()
    }

    /// One inline run: plain text (optionally marked) or an inline atom.
    fn gen_inline_node(rng: &mut Lcg) -> Value {
        if rng.range(6) == 0 {
            match rng.range(3) {
                0 => json!({"type":"image","attrs":{"src":"x.png"}}),
                1 => json!({"type":"math","attrs":{"latex":"x^2"}}),
                _ => json!({"type":"hardBreak"}),
            }
        } else {
            let text = gen_word(rng);
            let marks = gen_marks(rng);
            if marks.is_empty() {
                json!({"type":"text","text":text})
            } else {
                json!({"type":"text","text":text,"marks":marks})
            }
        }
    }

    fn gen_inline(rng: &mut Lcg) -> Vec<Value> {
        let n = 1 + rng.range(3);
        (0..n).map(|_| gen_inline_node(rng)).collect()
    }

    /// A single leaf content block: paragraph, heading, or codeBlock.
    fn gen_leaf_block(rng: &mut Lcg) -> Value {
        let content = gen_inline(rng);
        match rng.range(3) {
            0 => {
                let level = 1 + rng.range(6);
                json!({"type":"heading","attrs":{"level":level},"content":content})
            }
            1 => json!({"type":"codeBlock","content":content}),
            _ => json!({"type":"paragraph","content":content}),
        }
    }

    /// One table cell's `content`: a plain single paragraph (3-in-4), or
    /// (1-in-4) a lossy 2-paragraph cell — exercising the review-found
    /// PM-cost accounting fix (`pm_nodes_cost`/`push_table`) without this
    /// fuzzer ever asserting anything about a lossy cell's own (best-effort)
    /// interior positions; see `posmap_roundtrip_and_anchor_invariants_fuzz`'s
    /// own assertions below, which only cover monotonicity and doc-end/
    /// round-trip — invariants that hold regardless of cell interior shape.
    fn gen_table_cell(rng: &mut Lcg) -> Value {
        let para = |rng: &mut Lcg| {
            json!({"type":"paragraph","content":[{"type":"text","text":gen_word(rng)}]})
        };
        let content = if rng.range(4) == 0 {
            vec![para(rng), para(rng)]
        } else {
            vec![para(rng)]
        };
        json!({"type":"tableCell","content":content})
    }

    fn gen_table(rng: &mut Lcg) -> Value {
        let rows = 1 + rng.range(2);
        let cols = 1 + rng.range(2);
        let mut row_nodes = Vec::with_capacity(rows);
        for _ in 0..rows {
            let cells: Vec<Value> = (0..cols).map(|_| gen_table_cell(rng)).collect();
            row_nodes.push(json!({"type":"tableRow","content":cells}));
        }
        json!({"type":"table","content":row_nodes})
    }

    fn gen_list_item(rng: &mut Lcg, depth: usize) -> Value {
        let n = 1 + rng.range(2);
        let content: Vec<Value> = (0..n).map(|_| gen_block(rng, depth)).collect();
        json!({"type":"listItem","content":content})
    }

    fn gen_list(rng: &mut Lcg, depth: usize, ordered: bool) -> Value {
        let n = 1 + rng.range(3);
        let items: Vec<Value> = (0..n).map(|_| gen_list_item(rng, depth + 1)).collect();
        let type_name = if ordered { "orderedList" } else { "bulletList" };
        json!({"type": type_name, "content": items})
    }

    fn gen_blockquote(rng: &mut Lcg, depth: usize) -> Value {
        let n = 1 + rng.range(2);
        let content: Vec<Value> = (0..n).map(|_| gen_block(rng, depth + 1)).collect();
        json!({"type":"blockquote","content":content})
    }

    /// One block-level node at `depth` (capped at 3: past that, only leaf
    /// blocks are generated so the walk always terminates).
    fn gen_block(rng: &mut Lcg, depth: usize) -> Value {
        if depth >= 3 {
            return gen_leaf_block(rng);
        }
        match rng.range(5) {
            0 => gen_list(rng, depth, false),
            1 => gen_list(rng, depth, true),
            2 => gen_blockquote(rng, depth),
            3 => gen_table(rng),
            _ => gen_leaf_block(rng),
        }
    }

    fn gen_doc(rng: &mut Lcg) -> Value {
        let n = 1 + rng.range(4);
        let children: Vec<Value> = (0..n).map(|_| gen_block(rng, 0)).collect();
        doc(json!(children))
    }

    #[test]
    fn posmap_roundtrip_and_anchor_invariants_fuzz() {
        let mut rng = Lcg::new(0xC0FF_EE15_D00D_F00D);
        let iterations = 320;
        for iter in 0..iterations {
            let pm = gen_doc(&mut rng);
            let (bridge, _report) = import_doc(&pm, 1, 1000)
                .unwrap_or_else(|e| panic!("iter {iter}: import failed: {e}\ndoc={pm}"));
            let posmap = &bridge.posmap;
            let doc_size = pm_doc_size(&pm);

            // Anchors: pm strictly increasing, flat non-decreasing.
            assert!(
                posmap.anchors.windows(2).all(|w| w[0].0 < w[1].0),
                "iter {iter}: anchors not strictly increasing in pm: {:?}",
                posmap.anchors
            );
            assert!(
                posmap.anchors.windows(2).all(|w| w[0].1 <= w[1].1),
                "iter {iter}: anchors not non-decreasing in flat: {:?}",
                posmap.anchors
            );

            // doc_size (independent oracle) must match the walk's own last
            // anchor, and pm_to_flat there must land exactly on doc's end.
            assert_eq!(
                posmap.anchors.last().unwrap().0,
                doc_size,
                "iter {iter}: PosMap's last anchor pm != independent doc_size oracle"
            );
            assert_eq!(
                posmap.pm_to_flat(doc_size),
                bridge.editor.len(),
                "iter {iter}: pm_to_flat(doc_size) != editor.len()"
            );

            // Idempotent round-trip under Assoc::After for every PM position.
            for p in 0..=doc_size {
                let flat = posmap.pm_to_flat(p);
                let back = posmap.flat_to_pm(flat);
                let flat2 = posmap.pm_to_flat(back);
                assert_eq!(
                    flat, flat2,
                    "iter {iter}: round-trip mismatch at p={p} (flat={flat}, back={back}, flat2={flat2})"
                );
            }
        }
    }
}
