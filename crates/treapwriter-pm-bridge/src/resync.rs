//! `resync`: the fallback the design's step-ingestion table calls for
//! whenever `crate::steps::apply_step` returns `NeedsResync` (or the caller
//! independently detects a `crate::verify::verify` divergence) — a full,
//! fresh re-import of the current PM doc JSON, replacing `Bridge`'s internal
//! state (`editor`, `posmap`, `containers`, `lossy_cells`, `needs_resync`) in
//! place — the last of these means a successful resync always clears the
//! `needs_resync` latch (`crate::steps::apply_step`'s doc comment) as a
//! side effect of the wholesale replacement below, with no special-casing
//! needed for it here. See
//! `docs/superpowers/specs/2026-07-30-pm-bridge-design.md` §Step ingestion
//! ("`NeedsResync` is a *normal* result... the caller (the authority
//! service, which holds the current doc) calls `resync(doc_json)` — full
//! re-import").
//!
//! ## Attribution loss (documented, accepted v1 behavior)
//!
//! Every unit of the rebuilt document is attributed to `author` (the
//! resync caller's own id), exactly as a fresh [`crate::import_doc`] call
//! would — whatever fine-grained per-author attribution the *previous*
//! `bridge.editor` had built up (over however many native steps were
//! applied before whatever forced this resync) is discarded, not merged
//! forward. This is the design's own explicitly accepted tradeoff
//! ("structural ops are rare next to typing"; see the design doc's §4
//! step-ingestion table), not an oversight: there's no general way to
//! attribute *rearranged* content back to whoever's text it used to be —
//! the very step that forced the resync (an unrecognized `replaceAround`
//! shape, an `attr` step, or anything else this crate doesn't ingest
//! natively) is exactly the kind of structural change a flat before/after
//! diff can't safely attribute per-span.
//!
//! ## Why a full replace, not an incremental merge
//!
//! `import_doc` already builds a complete, self-consistent `(editor,
//! posmap, containers, lossy_cells)` from scratch — reusing it here rather
//! than writing a second "patch the existing bridge" code path keeps this
//! crate's only import logic in one place (the same reasoning
//! `crate::verify` already relies on: one JSON-walking implementation,
//! reused everywhere it's needed). A resync's success/failure is exactly
//! `import_doc`'s own: the only failure modes are `BridgeError::InvalidDoc`
//! (malformed root node) and `BridgeError::AuthorOutOfRange` (an `author`
//! above `u16::MAX`), in which case `bridge` is left completely untouched —
//! the `?` below short-circuits before anything is written back, so a
//! failed resync never leaves `bridge` half-rebuilt.
//!
//! A previously `lossy_cells`-gated `Bridge` (see
//! `crate::steps::apply_step`'s doc comment) accepts native steps again
//! exactly when the *new* `doc_json` has no lossy table cells — this isn't
//! special-cased here at all, it falls straight out of `import_doc`
//! recomputing `lossy_cells` from `doc_json` alone, with no memory of the
//! old `Bridge`'s own value.

use serde_json::Value;

use crate::import::{import_doc, Bridge, BridgeError, ImportReport};

/// Rebuilds `bridge`'s entire internal state (`editor`, `posmap`,
/// `containers`, `lossy_cells`, `needs_resync`) from `doc_json`, attributing
/// every resulting unit to `author` — see this module's doc comment for why
/// this is a full replace (not an incremental merge) and the attribution
/// tradeoff that implies.
///
/// Returns `import_doc`'s own [`ImportReport`] (dropped marks / unknown
/// nodes / lossy cells encountered on *this* import) so the caller can
/// log/telemetry it the same way a normal import's report is used.
///
/// # Errors
///
/// Propagates `import_doc`'s own errors ([`BridgeError::InvalidDoc`] for a
/// malformed root node, [`BridgeError::AuthorOutOfRange`] for an `author`
/// above `u16::MAX`) without touching `bridge` at all — a failed resync
/// leaves the caller free to retry (e.g. with a corrected `author`) against
/// the still-intact previous state.
pub fn resync(
    bridge: &mut Bridge,
    doc_json: &Value,
    author: u32,
    time_ms: u64,
) -> Result<ImportReport, BridgeError> {
    let (fresh, report) = import_doc(doc_json, author, time_ms)?;
    *bridge = fresh;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use treapwriter_core::block;

    use crate::steps::{apply_step, StepOutcome};
    use crate::verify::verify;

    fn doc(children: Value) -> Value {
        json!({"type": "doc", "content": children})
    }

    // Basic rebuild: a resync onto a structurally different doc replaces
    // block count/kinds/text and verifies clean, with every rebuilt span
    // attributed to the resync's own author (not whatever authored the
    // pre-resync doc).
    #[test]
    fn resync_rebuilds_bridge_from_new_doc() {
        let pm1 = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm1, 1, 1000).unwrap();
        assert_eq!(bridge.editor.block_count(), 1);

        let pm2 = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]},
            {"type":"heading","attrs":{"level":3},"content":[{"type":"text","text":"bb"}]}
        ]));
        let report = resync(&mut bridge, &pm2, 7, 5000).unwrap();
        assert!(report.dropped_marks.is_empty());
        assert!(report.unknown_nodes.is_empty());
        assert!(report.lossy.is_empty());
        assert!(!bridge.lossy_cells);

        assert_eq!(bridge.editor.block_count(), 2);
        let blocks = bridge.editor.blocks(0, 2);
        assert_eq!(blocks[0].text, "aa");
        assert_eq!(blocks[0].kind, block::PARAGRAPH);
        assert_eq!(blocks[1].text, "bb");
        assert_eq!(blocks[1].kind, block::H3);
        assert_eq!(verify(&bridge, &pm2), vec![]);

        // Attribution resets to the resync author for every rebuilt span.
        assert!(blocks
            .iter()
            .flat_map(|b| b.spans.iter())
            .all(|&(_, author, _)| author == 7));
    }

    // A failed resync (malformed root node) must leave `bridge` completely
    // untouched, not partially rebuilt.
    #[test]
    fn resync_propagates_invalid_doc_error_without_mutating_bridge() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let before = bridge.editor.text_content(0, bridge.editor.len());

        let bad_doc = json!({"type": "notADoc"});
        let err = resync(&mut bridge, &bad_doc, 1, 2000).unwrap_err();
        assert!(matches!(err, BridgeError::InvalidDoc(_)));
        assert_eq!(bridge.editor.text_content(0, bridge.editor.len()), before);
    }

    // Mirrors `import_doc`'s own author-range contract (Task 1-4 tests) --
    // resync doesn't get its own separate validation, it just propagates
    // `import_doc`'s.
    #[test]
    fn resync_rejects_author_out_of_range() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hi"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let err = resync(&mut bridge, &pm, 70_000, 1000).unwrap_err();
        assert_eq!(err, BridgeError::AuthorOutOfRange(70_000));
    }

    // Full cycle (brief requirement): lossy import -> a step gated to
    // NeedsResync -> resync with a clean doc -> a step now Applied -> clean
    // verify. Exercises the exact handoff `crate::steps::apply_step`'s
    // `lossy_cells` gate and this module's doc comment both describe: once
    // the *new* doc has no lossy cells, native steps work again, with no
    // special-casing needed beyond a plain `import_doc` rebuild.
    #[test]
    fn full_cycle_lossy_import_needs_resync_then_resync_then_applied() {
        // 1. Import a doc with a lossy table cell (two paragraphs in one
        // cell -- v1's accepted lossy-import behavior, see
        // `crate::import::handle_table`) -- this sets `Bridge::lossy_cells`.
        let lossy_pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]},
            {"type":"table","content":[
                {"type":"tableRow","content":[
                    {"type":"tableCell","content":[
                        {"type":"paragraph","content":[{"type":"text","text":"foo"}]},
                        {"type":"paragraph","content":[{"type":"text","text":"bar"}]}
                    ]}
                ]}
            ]}
        ]));
        let (mut bridge, report) = import_doc(&lossy_pm, 1, 1000).unwrap();
        assert!(bridge.lossy_cells);
        assert!(!report.lossy.is_empty());

        // 2. Any native step -- even one nowhere near the lossy cell -- is
        // gated to NeedsResync (never mutating).
        let step = json!({
            "stepType": "replace", "from": 2, "to": 2,
            "slice": {"content": [{"type":"text","text":"!"}]}
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(
            outcome,
            StepOutcome::NeedsResync("import had lossy table cells")
        );

        // 3. Resync with a "clean" doc (the cell's content collapsed to one
        // plain paragraph) -- the fresh import has no lossy cells at all.
        let clean_pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]},
            {"type":"table","content":[
                {"type":"tableRow","content":[
                    {"type":"tableCell","content":[
                        {"type":"paragraph","content":[{"type":"text","text":"foobar"}]}
                    ]}
                ]}
            ]}
        ]));
        let resync_report = resync(&mut bridge, &clean_pm, 2, 3000).unwrap();
        assert!(resync_report.lossy.is_empty());
        assert!(
            !bridge.lossy_cells,
            "a clean resync doc must clear the lossy_cells gate"
        );
        assert_eq!(verify(&bridge, &clean_pm), vec![]);

        // 4. A native step now succeeds again (the gate cleared) ...
        let step2 = json!({
            "stepType": "replace", "from": 2, "to": 2,
            "slice": {"content": [{"type":"text","text":"!"}]}
        });
        let outcome2 = apply_step(&mut bridge, &step2, 2, 4000).unwrap();
        assert_eq!(outcome2, StepOutcome::Applied);
        assert!(bridge.editor.validate());

        // 5. ... and verifies clean against the doc that step actually
        // produces.
        let expected = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"a!a"}]},
            {"type":"table","content":[
                {"type":"tableRow","content":[
                    {"type":"tableCell","content":[
                        {"type":"paragraph","content":[{"type":"text","text":"foobar"}]}
                    ]}
                ]}
            ]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }
}
