//! Divergence verifier: walks ProseMirror doc JSON the same way the importer
//! does and compares it, block by block, against the shadow editor's
//! `blocks()` output. An empty result means the shadow is faithful. See
//! `docs/superpowers/specs/2026-07-30-pm-bridge-design.md` §Verifier.
//!
//! `blocks()` reports TABLE/ROW wrapper entries and a CELL's own child
//! paragraph as separate entries (see `web/src/view.js`'s `isWrapperEntry`
//! and `web/src/canvas/layout.js`'s `isCellDuplicate`, which this module
//! mirrors in Rust) — both are skipped so the comparable sequence lines up
//! 1:1 with PM's own content nodes (one entry per paragraph/heading/cell).

use serde_json::Value;

use treapwriter_core::block::{CELL, PARAGRAPH, ROW, TABLE};
use treapwriter_core::BlockData;

use crate::import::{build_plan, flatten_plan, Bridge, FlatBlock};

/// A single detected difference between the shadow editor's current state
/// and a reference ProseMirror doc. An empty `Vec<Divergence>` means the
/// shadow is faithful — see the module doc comment.
///
/// `block` (on every variant that carries one) indexes the *filtered*,
/// PM-comparable block sequence built by [`flatten_blocks`]/[`flatten_plan`]
/// — wrapper TABLE/ROW entries and a CELL's duplicate child paragraph are
/// already skipped, so index `0` is the first entry that actually
/// corresponds to a PM content node. This is **not** the same space as
/// `crate::import::ContainerRun`'s `first_block`/`last_block`, which index
/// the *raw*, unfiltered `Editor::blocks()` sequence (see that struct's doc
/// comment) — the two only coincide when the document has no tables.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Divergence {
    TextMismatch {
        block: usize,
        expected: String,
        got: String,
    },
    KindMismatch {
        block: usize,
        expected: u8,
        got: u8,
    },
    MarkMismatch {
        block: usize,
    },
    BlockCountMismatch {
        expected: usize,
        got: usize,
    },
}

/// True for `blocks()` entries that are pure structural wrappers with no
/// content of their own worth comparing — mirrors `web/src/view.js`'s
/// `isWrapperEntry` (`entry.kind === TABLE || entry.kind === ROW`).
fn is_wrapper(kind: u8) -> bool {
    kind == TABLE || kind == ROW
}

/// True when `entry` is a CELL's own child paragraph, reported by
/// `blocks()` as a separate entry one depth deeper immediately after its
/// CELL — mirrors `web/src/canvas/layout.js`'s `isCellDuplicate`. Structural
/// (relative-depth) detection, not an absolute depth check, exactly as that
/// function's own doc comment requires (a table nested inside an open block
/// reports every depth one deeper).
fn is_cell_duplicate(prev: Option<&BlockData>, entry: &BlockData) -> bool {
    matches!(prev, Some(p) if p.kind == CELL && entry.kind == PARAGRAPH && entry.depth == p.depth + 1)
}

/// Flattens `blocks()`'s raw output into the same comparable shape
/// [`flatten_plan`] produces from PM JSON: one `(kind, text, mark_runs)`
/// entry per real content block, skipping TABLE/ROW wrappers and
/// cell-duplicate paragraphs (`prev` is always the raw, unfiltered
/// predecessor — matching `web/src/view.js`'s own `isCellDuplicate(prevEntry,
/// entry); prevEntry = entry;` loop shape, not the previous *surviving*
/// entry).
fn flatten_blocks(raw: &[BlockData]) -> Vec<FlatBlock> {
    let mut out = Vec::new();
    for (i, entry) in raw.iter().enumerate() {
        let prev = if i > 0 { Some(&raw[i - 1]) } else { None };
        if is_wrapper(entry.kind) || is_cell_duplicate(prev, entry) {
            continue;
        }
        let mut runs = Vec::new();
        let mut pos = 0usize;
        for &(len, _author, mask) in &entry.spans {
            let len = len as usize;
            if mask != 0 {
                runs.push((pos, pos + len, mask));
            }
            pos += len;
        }
        out.push((entry.kind, entry.text.clone(), runs));
    }
    out
}

/// Expands `(start, end, mask)` runs into a per-UTF-16-unit mask array, so
/// two run lists that describe the same marks but split their runs
/// differently (e.g. one BOLD run of 6 vs. two adjacent BOLD runs of 3+3)
/// still compare equal.
fn mask_array(len: usize, runs: &[(usize, usize, u8)]) -> Vec<u8> {
    let mut out = vec![0u8; len];
    for &(start, end, mask) in runs {
        let start = start.min(len);
        let end = end.min(len);
        if start < end {
            for slot in &mut out[start..end] {
                *slot |= mask;
            }
        }
    }
    out
}

/// Walks `doc_json` the same way the importer does ([`build_plan`] +
/// [`flatten_plan`]) and compares it against `bridge.editor`'s current
/// `blocks()`, block by block. A malformed `doc_json` (missing/wrong root
/// type) compares as zero expected blocks, surfacing as a
/// `BlockCountMismatch` rather than a panic — `verify` never errors,
/// matching the design's "authority calls this periodically" usage (a bad
/// snapshot is itself a divergence to react to, not a crash).
///
/// When the two sides' block counts differ, only `BlockCountMismatch` is
/// returned — a per-block walk isn't meaningful once indices can't line up
/// 1:1 (see brief test case 8, which expects *exactly one* divergence for a
/// pure text edit that keeps counts equal).
pub fn verify(bridge: &Bridge, doc_json: &Value) -> Vec<Divergence> {
    let expected = build_plan(doc_json)
        .map(|r| flatten_plan(&r.plan))
        .unwrap_or_default();

    let block_count = bridge.editor.block_count();
    let raw = bridge.editor.blocks(0, block_count);
    let got = flatten_blocks(&raw);

    if expected.len() != got.len() {
        return vec![Divergence::BlockCountMismatch {
            expected: expected.len(),
            got: got.len(),
        }];
    }

    let mut divergences = Vec::new();
    for (i, ((ek, etext, eruns), (gk, gtext, gruns))) in
        expected.iter().zip(got.iter()).enumerate()
    {
        if ek != gk {
            divergences.push(Divergence::KindMismatch {
                block: i,
                expected: *ek,
                got: *gk,
            });
        }
        if etext != gtext {
            divergences.push(Divergence::TextMismatch {
                block: i,
                expected: etext.clone(),
                got: gtext.clone(),
            });
        }
        let elen = etext.encode_utf16().count();
        let glen = gtext.encode_utf16().count();
        if mask_array(elen, eruns) != mask_array(glen, gruns) {
            divergences.push(Divergence::MarkMismatch { block: i });
        }
    }
    divergences
}

#[cfg(test)]
mod tests {
    use super::super::*;
    use serde_json::json;

    fn doc(children: serde_json::Value) -> serde_json::Value {
        json!({"type": "doc", "content": children})
    }

    // Brief test case 8: verify() detects a planted divergence.
    #[test]
    fn verify_detects_planted_text_divergence() {
        let doc_a = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]},
            {"type":"paragraph","content":[{"type":"text","text":"world"}]}
        ]));
        let doc_b = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]},
            {"type":"paragraph","content":[{"type":"text","text":"worle"}]}
        ]));
        let (bridge, _report) = import_doc(&doc_a, 1, 1000).unwrap();
        assert!(bridge.editor.validate());

        let divergences = verify(&bridge, &doc_b);
        assert_eq!(
            divergences,
            vec![Divergence::TextMismatch {
                block: 1,
                expected: "worle".to_string(),
                got: "world".to_string(),
            }]
        );
    }

    // A doc identical to what was imported has zero divergences.
    #[test]
    fn verify_clean_against_identical_doc() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"same"}]}
        ]));
        let (bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert_eq!(verify(&bridge, &pm), Vec::<Divergence>::new());
    }
}
