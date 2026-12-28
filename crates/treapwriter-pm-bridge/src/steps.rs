//! Native step ingestion: applies a live ProseMirror step (`Step.toJSON()`
//! shape) directly to the shadow doc, without a full re-import. See
//! `docs/superpowers/specs/2026-07-30-pm-bridge-design.md` §Step ingestion.
//!
//! ## `replace` handling
//!
//! A `replace` step's `slice` is either pure inline content (`content`'s
//! first entry is a `text`/inline-atom node — typing, deleting, or
//! replacing a range with plain text; [`handle_inline_replace`]) or a
//! sequence of block-level nodes (Enter/join splits a block, a paste
//! inserts whole new blocks; [`handle_block_replace`]). `slice.openStart`/
//! `openEnd` say how many of the slice's own outermost node boundaries are
//! *elided* — the corresponding edge instead continues whatever block
//! already exists on that side of the edit, rather than starting/ending a
//! block of its own. Both handlers convert their content into one string
//! and apply it via a single `Editor::apply_edit` call, using `\n` (never a
//! raw sentinel char — `Editor::build_insert` strips those from user text
//! before interpreting embedded `\n`s as block splits) everywhere a fresh
//! block boundary is needed, then fix up kinds via `set_block_kind` for
//! whatever `apply_edit` created.
//!
//! ### Elision, gaps, and `apply_edit`'s auto-wrap
//!
//! For a *non*-elided edge, whether we need to explicitly insert a leading/
//! trailing `\n` ourselves or can rely on `apply_edit`'s own "wrap the whole
//! inserted text in a fresh block if it doesn't already start with an open
//! token and isn't landing inside an existing block" behavior depends on
//! whether the edit's `from`/`to` sits at an existing "gap" between blocks
//! (`at_gap_before`/`at_gap_after`, checked via the one thing the public API
//! exposes for this — the raw sentinel char immediately to that side) or
//! strictly inside one. Both this crate's construction (never emits a
//! string starting with a raw open char) and `apply_edit`'s own internal
//! check reduce, in combination, to: rely on the auto-wrap exactly when
//! `gap_before && !leading_boundary` (`will_auto_wrap` below) — verified by
//! hand for every shape this module's own tests exercise; see
//! `.superpowers/sdd/pmb-task-4-report.md` for the full case-by-case
//! derivation. A piece needing its own fresh block always gets one this
//! way; the only piece exempt is index 0 when `open_start > 0` (it merges
//! into whatever already precedes `from`, keeping that block's existing
//! kind untouched) — every other piece, including the *last* one when
//! `open_end > 0`, still gets a fresh block (elision there only means its
//! *closing* boundary is borrowed from the document's own pre-existing
//! close rather than inserted by us — see `handle_block_replace`'s body).
//! For the last piece under `open_end > 0`, the kind isn't simply "the
//! piece's own slice-declared kind" *or* simply "the original (pre-edit)
//! kind of the block being split" — it's whichever of the two the slice
//! can actually be trusted to declare. Real PM's `Transform.split`
//! sometimes gives that trailing shell a genuinely different type than the
//! block being split (`defaultBlockAt`-driven: Enter at a *heading*'s own
//! end yields a trailing *paragraph*, not a second heading — see the
//! `09_enter_at_end_of_heading` fixture and this crate's README) — and that
//! declared type is real, so it's used. But a slice can *also* look like
//! it's declaring a plain `paragraph` purely because the block being split
//! is itself an *ancestry-derived* re-kind (QUOTE/BULLET/ORDERED) the
//! slice's own JSON never restates for an interior split (a `bulletList`
//! item's or a `blockquote`'s inner paragraph splits as a bare
//! `{"type":"paragraph",...}` shell either way, with no enclosing list/
//! quote wrapper in sight) — there, trusting the piece's own (ancestry-
//! blind) classification would silently kick the new block out of its
//! container. `Bridge::containers` is exactly the signal already
//! established for "this block's kind depends on ancestry a slice can't
//! restate" (see `handle_replace_around`'s container-run gate): the source
//! block being *in* a container run means fall back to `original_kind`;
//! not being in one means the slice's own declared kind is genuine and
//! wins.
//!
//! Mismatched elision (`open_start`/`open_end` disagreeing on a single-piece
//! slice) and a slice containing a `table` node are out of v1's native
//! scope — the latter reports `NeedsResync` (a nested block structure can't
//! be expressed through one `apply_edit` string at all); the former isn't
//! reachable from any step shape this module's tests construct and is left
//! as an accepted approximation.
//!
//! ## Keeping `PosMap`/`containers` in sync
//!
//! There's no PM doc JSON to re-derive positions from after a native step
//! (only the caller's original snapshot has one, and it's now stale), so
//! [`recompute_posmap`] re-derives the position *cost* a hypothetical PM
//! doc shaped like the current one would have, straight from
//! `Editor::blocks()` plus `Bridge::containers` (recomputed first, by
//! [`recompute_containers`], purely from each block's *current* kind).
//! Both are full from-scratch rebuilds, O(doc) per applied `replace` step —
//! the plan's explicitly-accepted v1 trade-off (correctness first; a perf
//! follow-up can make either incremental later). `addMark`/`removeMark`
//! never move a sentinel, so neither is rebuilt after those.
//!
//! Kind-based container regrouping is exact (not merely a v1
//! approximation) for the step vocabulary this module natively applies: the
//! one thing a flat kind-grouping can't recover in general is whether N
//! adjacent same-rekind blocks came from one PM list/quote node or several
//! back-to-back ones, but no native `replace`/mark step can ever turn one
//! of those shapes into the other (it only edits text, splits one block
//! into two same-kinded pieces, or joins two into one) — and `import_doc`'s
//! *own* container-building already collapses that same distinction via
//! identical kind-only grouping (see `crate::import::PlanCtx::record_run`),
//! so this isn't a new approximation relative to Tasks 1-3, just the same
//! one re-derived from blocks instead of JSON.
//!
//! ## `replaceAround` (`setBlockType` fast path)
//!
//! `prosemirror-transform`'s `Transform::setBlockType` (used by editor
//! commands like "turn this paragraph into a heading/code block") emits a
//! `ReplaceAroundStep` per converted block: `{from, to, gapFrom, gapTo,
//! insert, slice, structure}` with `insert == 1`, `structure == true`, and a
//! slice whose sole content node is the *new* block shell with no content
//! of its own (`type.create(attrs, null, marks)` — null content). The
//! shape's one load-bearing detail is `gapFrom == from + 1 && gapTo == to -
//! 1`: the gap is exactly that one block's own interior, with `from`/`to`
//! bracketing the whole block (open+close included).
//! [`recognize_set_block_type`] checks every one of these fields
//! explicitly; anything matching some but not all of them — most notably
//! `Transform::wrap`'s `wrapIn` step, which produces the *same* `insert ==
//! 1`/`structure == true`/single-contentless-slice-node shape but
//! `gapFrom == from && gapTo == to` instead (wrapping inserts a container
//! *around* a range rather than swapping one block's own type) — is
//! `NeedsResync`, never guessed at. See [`handle_replace_around`]'s doc
//! comment for kind resolution (including the heading-level clamp), the
//! container-run gate that keeps this fast path from silently corrupting
//! posmap positions for a target inside a Bullet/Ordered/Quote run, and why
//! `posmap`/`containers` still go through the full [`finish_replace`]
//! rebuild for whatever stays on the fast path even though no sentinel
//! moves.

use serde_json::Value;

use treapwriter_core::block;
use treapwriter_core::marks::Marks;
use treapwriter_core::text::{SENTINEL_CLOSE, SENTINEL_OPEN};
use treapwriter_core::{BlockData, Editor};

use crate::import::{
    flatten_inline, rekind_of_kind, walk_block_sequence, Bridge, BridgeError, ContainerRun,
    ImportReport, PlanCtx, PlanNode,
};
use crate::posmap::PosMap;
use crate::schema_map::{classify_node, map_mark, NodeCategory, Rekind};

/// Result of natively applying one PM step. `NeedsResync` is a normal,
/// expected outcome (never an error) for any step shape this crate doesn't
/// ingest natively — see this module's doc comment and the design's
/// step-ingestion table. The caller (the authority service, which holds
/// the current PM doc) is expected to call `resync` (a later task) with
/// the current doc JSON when it sees this.
///
/// `#[must_use]`: a discarded `NeedsResync` is exactly the "ignored resync"
/// hazard `Bridge::needs_resync`'s latch now catches at runtime (see
/// [`apply_step`]'s doc comment) — the lint catches the same mistake at
/// compile time, one layer further out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use = "a NeedsResync outcome means the caller must resync before applying further steps — see `apply_step`'s doc comment"]
pub enum StepOutcome {
    Applied,
    NeedsResync(&'static str),
}

/// Applies one ProseMirror step (`Step.toJSON()` shape) to `bridge`'s
/// shadow doc, attributing any resulting change to `author`. Natively
/// handles `replace` (see this module's doc comment), `addMark`/
/// `removeMark`, and the single-block `setBlockType` shape of
/// `replaceAround` (see [`handle_replace_around`]'s doc comment); any other
/// `replaceAround` shape (e.g. `wrapIn`/`lift`) and any unrecognized/missing
/// `stepType` is `NeedsResync`.
///
/// `author` is validated exactly like `crate::import::import_doc`: an id
/// above `u16::MAX` (the range `treapwriter_core::Editor`'s `AuthorId` can
/// represent) is rejected rather than silently wrapped, since wrapping
/// would misattribute the step's content to whatever author id `author as
/// u16` happened to collide with.
///
/// A `bridge` imported from a doc with any lossy table cell
/// (`Bridge::lossy_cells`) short-circuits to `NeedsResync` before any
/// dispatch at all, regardless of `stepType` — see `recompute_posmap`'s
/// doc comment for why even one native `replace` step on such a doc can't
/// be trusted (its post-step rebuild can't recover the lossy cell's true
/// PM cost, silently drifting every position after it for whatever step
/// comes next). `resync` (Task 5) is the intended way forward once a doc
/// trips this; this gate just refuses to let native steps run ahead of it.
///
/// ## The `needs_resync` latch (Task 6)
///
/// The same "don't let native steps run ahead of a resync" reasoning
/// applies to *every* `NeedsResync`, not just the import-time
/// `lossy_cells` case above: once any call returns `NeedsResync` for any
/// reason, `Bridge::needs_resync` latches, and every subsequent call
/// short-circuits to `NeedsResync("bridge awaiting resync")` before any
/// dispatch — even for a step that would, in isolation, be perfectly
/// well-formed and in-range. Review-probed hazard this closes: a caller
/// that "skips" a `NeedsResync` (doesn't call `resync`, just keeps sending
/// steps) previously had its next step natively applied against a
/// `posmap`/`containers` pair that's stale relative to the real document
/// (the structural change behind the first `NeedsResync` was never
/// reflected), silently diverging the shadow — recoverable only if the
/// caller happens to run `verify` and notices. The latch makes that
/// unreachable through this function at all; only a successful `resync`
/// (which replaces the whole `Bridge`, clearing the latch as a side
/// effect — see `crate::resync::resync`) allows native steps to resume.
pub fn apply_step(
    bridge: &mut Bridge,
    step_json: &Value,
    author: u32,
    time_ms: u64,
) -> Result<StepOutcome, BridgeError> {
    if author > u16::MAX as u32 {
        return Err(BridgeError::AuthorOutOfRange(author));
    }
    let author16 = author as u16;
    let time = time_ms as f64;

    if bridge.needs_resync {
        return Ok(StepOutcome::NeedsResync("bridge awaiting resync"));
    }
    if bridge.lossy_cells {
        bridge.needs_resync = true;
        return Ok(StepOutcome::NeedsResync("import had lossy table cells"));
    }

    let step_type = step_json
        .get("stepType")
        .and_then(Value::as_str)
        .unwrap_or("");
    let outcome = match step_type {
        "replace" => handle_replace(bridge, step_json, author16, time),
        "addMark" => handle_mark(bridge, step_json, author16, time, true),
        "removeMark" => handle_mark(bridge, step_json, author16, time, false),
        "replaceAround" => handle_replace_around(bridge, step_json, author16, time),
        _ => StepOutcome::NeedsResync("unsupported step type"),
    };
    if matches!(outcome, StepOutcome::NeedsResync(_)) {
        bridge.needs_resync = true;
    }
    Ok(outcome)
}

// ---------------------------------------------------------------------------
// addMark / removeMark
// ---------------------------------------------------------------------------

/// `addMark`/`removeMark`: maps `from`/`to` through the `PosMap` and toggles
/// the mapped mark bit. An unknown mark type (e.g. `strike`, not in this
/// crate's kit subset) is applied as a no-op — mirrors the importer's own
/// "drop unknown marks, never reject" rule (`crate::schema_map::map_mark`).
/// Never moves a sentinel, so `posmap`/`containers` are left untouched.
fn handle_mark(
    bridge: &mut Bridge,
    step_json: &Value,
    author16: u16,
    time: f64,
    on: bool,
) -> StepOutcome {
    let Some(from_pm) = step_pos(bridge, step_json, "from") else {
        return StepOutcome::NeedsResync("malformed step position");
    };
    let Some(to_pm) = step_pos(bridge, step_json, "to") else {
        return StepOutcome::NeedsResync("malformed step position");
    };
    let mark_type = step_json
        .get("mark")
        .and_then(|m| m.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let Some(bit) = map_mark(mark_type) else {
        return StepOutcome::Applied;
    };
    let (flat_from, flat_to) = mapped_range(bridge, from_pm, to_pm);
    bridge
        .editor
        .toggle_mark(flat_from, flat_to, bit, on, author16, time);
    StepOutcome::Applied
}

// ---------------------------------------------------------------------------
// replace
// ---------------------------------------------------------------------------

fn handle_replace(bridge: &mut Bridge, step_json: &Value, author16: u16, time: f64) -> StepOutcome {
    let Some(from_pm) = step_pos(bridge, step_json, "from") else {
        return StepOutcome::NeedsResync("malformed step position");
    };
    let Some(to_pm) = step_pos(bridge, step_json, "to") else {
        return StepOutcome::NeedsResync("malformed step position");
    };
    let (flat_from, flat_to) = mapped_range(bridge, from_pm, to_pm);

    let null = Value::Null;
    let slice = step_json.get("slice").unwrap_or(&null);
    let content: Vec<Value> = slice
        .get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    // Unlike `from`/`to` above, a missing or malformed `openStart`/
    // `openEnd` defaults to 0 rather than gating to `NeedsResync`: a
    // legitimate empty-slice deletion (the `content.is_empty()` branch
    // below) never carries either field at all, and this default has
    // always been what let that case through — see `json_usize`'s doc
    // comment for why only *position* fields (`from`/`to`/`gapFrom`/
    // `gapTo`) got the stricter treatment in review.
    let open_start = json_usize(slice, "openStart").unwrap_or(0);
    let open_end = json_usize(slice, "openEnd").unwrap_or(0);

    if content.is_empty() {
        // Pure deletion (a cross-boundary delete with empty slice is a
        // join; a same-block delete is a plain range delete) —
        // `apply_edit`'s own normalization (widen_lone_sentinel/
        // snap_balance, see `editor.rs`) already gives sentinel-pair
        // discipline for free; nothing to construct here.
        bridge
            .editor
            .apply_edit(flat_from, flat_to, "", author16, time, None);
        finish_replace(bridge);
        return StepOutcome::Applied;
    }

    if slice_contains_table(&content) {
        return StepOutcome::NeedsResync("replace slice contains an unsupported table node");
    }

    if is_inline_node(&content[0]) {
        handle_inline_replace(bridge, flat_from, flat_to, &content, author16, time);
    } else {
        let outcome = handle_block_replace(
            bridge, flat_from, flat_to, &content, open_start, open_end, author16, time,
        );
        if matches!(outcome, StepOutcome::NeedsResync(_)) {
            // Nothing was mutated (see `handle_block_replace`'s own doc
            // comment for the case this guards) — skip `finish_replace`
            // entirely rather than rebuild from an unchanged doc.
            return outcome;
        }
    }
    finish_replace(bridge);
    StepOutcome::Applied
}

/// Rebuilds `bridge.containers` then `bridge.posmap` from scratch — every
/// `replace` path that actually mutates the doc ends with this. See this
/// module's doc comment for why both are full rebuilds in v1, and why
/// that's exact (not approximate) for the step vocabulary handled here.
fn finish_replace(bridge: &mut Bridge) {
    bridge.containers = recompute_containers(&bridge.editor);
    bridge.posmap = recompute_posmap(&bridge.editor, &bridge.containers);
}

/// Maps a step's `from_pm`/`to_pm` through the current `PosMap`, ordering
/// the result (defensive — a well-formed step always has `from <= to`, but
/// nothing upstream guarantees it once fed through this crate's own
/// possibly-approximate `PosMap`).
fn mapped_range(bridge: &Bridge, from_pm: usize, to_pm: usize) -> (usize, usize) {
    let a = bridge.posmap.pm_to_flat(from_pm);
    let b = bridge.posmap.pm_to_flat(to_pm);
    (a.min(b), a.max(b))
}

/// Strictly parses `value[key]` as a JSON number that's exactly a
/// non-negative integer: `None` for a missing field, a negative number, a
/// float (including a whole-valued one like `2.0` — `serde_json`'s parser
/// picks its `Number` representation from the token's own lexical shape at
/// parse time, so a literal written with a `.` is stored as a float
/// variant regardless of its mathematical value, and `as_u64` only ever
/// succeeds off the integer variant), or any non-number JSON type.
///
/// Review-found Important #4 (task 6): the previous version silently
/// coerced every one of those cases to `0` via `.unwrap_or(0)` — probed:
/// `{"from":-5,"to":99999,"slice":{}}` against a single-paragraph doc
/// mapped `from` to flat 0 (the coerced default) and, combined with
/// `to`'s own out-of-range clamp (see [`step_pos`]), spanned and deleted
/// the entire document, yet still returned `Applied`. There is no safe
/// default for a step's own position — every caller of this for a
/// position field goes through [`step_pos`], which turns `None` into
/// `NeedsResync` before any mutation; the couple of non-position fields
/// that still want a lenient zero default (`replace`'s own `openStart`/
/// `openEnd`, legitimately absent on a pure-deletion step) apply
/// `.unwrap_or(0)` explicitly at their own call site instead.
fn json_usize(value: &Value, key: &str) -> Option<usize> {
    let n = value.get(key)?.as_u64()?;
    Some(n as usize)
}

/// Parses and range-checks one of a step's own PM position fields
/// (`from`/`to`/`gapFrom`/`gapTo`): `None` for anything [`json_usize`]
/// itself already rejects, *or* for a syntactically valid position beyond
/// this document's own PM size (`PosMap::pm_len`). The latter half is the
/// out-of-doc-range guard review found missing: `PosMap::pm_to_flat`'s own
/// `Assoc::After` clamp exists for legitimate queries that land inside a
/// best-effort-approximated span, not for silently absorbing a step whose
/// claimed position was never in this document to begin with (the
/// `to: 99999` half of the probe in [`json_usize`]'s doc comment — a
/// syntactically fine `u64`, but nowhere near this doc's actual size —
/// clamped straight to the document's own end rather than being rejected).
/// Every caller treats `None` as `NeedsResync("malformed step position")`,
/// before any mutation.
fn step_pos(bridge: &Bridge, value: &Value, key: &str) -> Option<usize> {
    let pos = json_usize(value, key)?;
    (pos <= bridge.posmap.pm_len()).then_some(pos)
}

/// True when `node` (a top-level entry of a `replace` step's slice content)
/// is inline content (a text run or an inline atom) rather than a
/// block-level/transparent-container node — decides whether the slice goes
/// through [`handle_inline_replace`] or [`handle_block_replace`]. A PM
/// slice's top-level `content` array is always homogeneous in this respect
/// (the schema never mixes inline and block nodes at one array level), so
/// checking only the first entry is sufficient.
fn is_inline_node(node: &Value) -> bool {
    let type_name = node.get("type").and_then(Value::as_str).unwrap_or("");
    if type_name == "text" {
        return true;
    }
    let attrs = node.get("attrs").cloned().unwrap_or(Value::Null);
    let has_content = node.get("content").is_some();
    matches!(
        classify_node(type_name, &attrs, &[], has_content),
        NodeCategory::InlineAtom
    )
}

/// Recursively scans slice content for a `table` node at any depth — see
/// this module's doc comment for why a table anywhere in a `replace` slice
/// is out of v1's native scope (`NeedsResync`, never mis-inserted).
fn slice_contains_table(nodes: &[Value]) -> bool {
    nodes.iter().any(|node| {
        if node.get("type").and_then(Value::as_str) == Some("table") {
            return true;
        }
        match node.get("content").and_then(Value::as_array) {
            Some(children) => slice_contains_table(children),
            None => false,
        }
    })
}

/// Case A: the slice's content is pure inline (typing, deleting, or
/// replacing a range with plain — possibly marked — text; no block
/// boundary is ever touched). Reuses `crate::import::flatten_inline`
/// directly.
fn handle_inline_replace(
    bridge: &mut Bridge,
    flat_from: usize,
    flat_to: usize,
    content: &[Value],
    author16: u16,
    time: f64,
) {
    let mut report = ImportReport::default();
    let (text, mark_runs) = flatten_inline(content, &mut report);
    bridge
        .editor
        .apply_edit(flat_from, flat_to, &text, author16, time, Some(0));
    apply_mark_runs(&mut bridge.editor, flat_from, &mark_runs, author16, time);
}

/// One flattened top-level piece of a `replace` step's block-level slice
/// content — `crate::import::PlanNode::Leaf`'s shape, produced by
/// [`flatten_slice_pieces`].
struct Piece {
    kind: u8,
    text: String,
    mark_runs: Vec<(usize, usize, u8)>,
}

/// Case B: the slice's content is a sequence of block-level nodes (Enter/
/// join splits a block into two; a paste inserts one or more whole new
/// blocks). See this module's doc comment for the full derivation of the
/// gap/elision/kind-touch rules implemented here. Returns `NeedsResync`
/// (never mutating) for the absolute-document-edge case described below;
/// `Applied` otherwise.
#[allow(clippy::too_many_arguments)]
fn handle_block_replace(
    bridge: &mut Bridge,
    flat_from: usize,
    flat_to: usize,
    content: &[Value],
    open_start: usize,
    open_end: usize,
    author16: u16,
    time: f64,
) -> StepOutcome {
    let pieces = flatten_slice_pieces(content);
    let n = pieces.len();
    if n == 0 {
        // Defensive: every top-level node classified as Block/Transparent
        // by `is_inline_node`'s complement, yet the walk produced no
        // leaves at all (e.g. a slice consisting solely of an empty
        // `bulletList`) — not reachable by any of this module's own
        // constructions, but a plain delete is a safe fallback rather than
        // panicking on the empty-`pieces` indexing below.
        bridge
            .editor
            .apply_edit(flat_from, flat_to, "", author16, time, None);
        return StepOutcome::Applied;
    }

    let elide_first = open_start > 0;
    let elide_last = open_end > 0;
    let pure_caret = flat_from == flat_to;

    // `Editor::apply_edit`'s pure-caret nudge (see the `widen_both`
    // comment below) still relocates the insertion *inside* the one
    // adjacent block at the absolute document start/end, same as it does
    // at an interior gap — but there's no second sentinel on the far side
    // to widen across there (`\n`-encoding's inherently *paired*
    // close+open can't reconstruct an unbalanced single-sentinel
    // removal), so `widen_both` below deliberately excludes this case via
    // its own `flat_from > 0`/`flat_to < len` guards. Left unhandled,
    // that silently defeats `will_auto_wrap`'s prediction (computed
    // below) and splices every piece straight into the neighboring block
    // instead of giving each its own (review-measured: pasting
    // `["cc","dd"]` at the very start of a single-paragraph "aa" doc gives
    // blocks `["cc","ddaa"]`, not `["cc","dd","aa"]`; at the doc end,
    // `["aacc","dd"]` instead of `["aa","cc","dd"]` — yet still `Applied`.
    // See `.superpowers/sdd/pmb-task-4-report.md`). Caught here instead,
    // before any mutation.
    if pure_caret
        && !elide_first
        && !elide_last
        && (flat_from == 0 || flat_to == bridge.editor.len())
    {
        return StepOutcome::NeedsResync(
            "replace slice would insert a new block at the absolute document start/end",
        );
    }

    let gap_before = at_gap_before(&bridge.editor, flat_from);
    let gap_after = at_gap_after(&bridge.editor, flat_to);

    // `Editor::apply_edit`'s pure-caret nudge (a `from == to` landing
    // exactly on an existing block's own open token relocates the
    // insertion *inside* that block, before its own auto-wrap check ever
    // runs — see `editor.rs`'s "pure caret ... in a gap" comment) breaks
    // the plain gap/auto-wrap reasoning below for a between-blocks paste
    // (this module's tests caught it: a naive from==to insert at such a
    // gap silently merged the pasted content into the following block).
    // Fix: when both edges are non-elided and share one gap position that
    // isn't the absolute document start/end (where only one adjacent
    // sentinel exists, and `\n`-encoding's inherently *paired* close+open
    // can't reconstruct an unbalanced single-sentinel removal — see the
    // `NeedsResync` guard above, which handles that case instead), widen
    // the edit to explicitly consume and rebuild BOTH adjacent sentinels —
    // which also makes `from != to`, sidestepping the nudge entirely (it
    // only ever fires for a pure caret). Mismatched elision at an interior
    // gap remains an accepted v1 gap (not reachable by any of this
    // module's own tests) — see `.superpowers/sdd/pmb-task-4-report.md`.
    let widen_both = pure_caret
        && !elide_first
        && !elide_last
        && gap_before
        && gap_after
        && flat_from > 0
        && flat_to < bridge.editor.len();
    let (edit_from, edit_to) = if widen_both {
        (flat_from - 1, flat_to + 1)
    } else {
        (flat_from, flat_to)
    };
    let leading_boundary = widen_both || (!elide_first && !gap_before);
    let trailing_boundary = widen_both || (!elide_last && !gap_after);

    let mut text_for_edit = String::new();
    if leading_boundary {
        text_for_edit.push('\n');
    }
    for (i, piece) in pieces.iter().enumerate() {
        if i > 0 {
            text_for_edit.push('\n');
        }
        text_for_edit.push_str(&piece.text);
    }
    if trailing_boundary {
        text_for_edit.push('\n');
    }

    // The block being split, pre-edit — both `original_kind`/
    // `original_in_container_run` here and `trailing_kind` below read it.
    // Unused (but harmless to compute) when `elide_last` is false, e.g.
    // under `widen_both`.
    let original_block = bridge.editor.block_at(flat_from);
    let original_kind = bridge.editor.block_kind(original_block);
    // See this module's doc comment for why container-run membership (not
    // a fixed rule) decides whether the LAST elided piece trusts its own
    // slice-declared kind or falls back to `original_kind`.
    let original_in_container_run = bridge
        .containers
        .iter()
        .any(|run| run.first_block <= original_block && original_block <= run.last_block);

    // Under `widen_both`, the edit's own reconstructed trailing boundary
    // also recreates block B's OPEN token (see the `widen_both` comment
    // above) — `Editor::apply_edit` then defaults/upgrades *every* fresh
    // OPEN it finds in the built text to `kind_after_break(A's kind)`
    // (or, when that's `PARAGRAPH`, `apply_change`'s own default for any
    // fresh OPEN), clobbering B's real kind right along with the pieces'
    // own. Captured here, pre-edit, since B's own open moves once the
    // edit lands below — restored explicitly after the piece loop.
    // Unused (but harmless to compute, like `original_kind` above) when
    // `widen_both` is false. Review-found Important #1: previously
    // nothing ever restored this, so a paste that triggered `widen_both`
    // silently demoted/reassigned the *following* block's kind to
    // whatever the pieces' own kind resolved to (see this function's
    // tests for the two measured shapes).
    let trailing_kind = bridge.editor.block_kind(bridge.editor.block_at(flat_to));

    // Predicts whether `Editor::apply_edit`'s own auto-wrap will fire (see
    // its `inside_a_block` check): exactly when we relied on it instead of
    // supplying an explicit leading boundary ourselves — never true
    // whenever `leading_boundary` already is, so this and the
    // `leading_boundary` branch below are mutually exclusive. See this
    // module's doc comment for the full derivation.
    let will_auto_wrap = gap_before && !leading_boundary;
    let leading_open_chars = if will_auto_wrap {
        1
    } else if leading_boundary {
        2
    } else {
        0
    };

    bridge
        .editor
        .apply_edit(edit_from, edit_to, &text_for_edit, author16, time, Some(0));

    let mut pos = edit_from + leading_open_chars;
    for (i, piece) in pieces.iter().enumerate() {
        let content_start = pos;
        let is_first = i == 0;
        let is_last = i == n - 1;
        if !(is_first && elide_first) {
            let kind = if is_last && elide_last && original_in_container_run {
                original_kind
            } else {
                piece.kind
            };
            bridge
                .editor
                .set_block_kind(content_start, content_start, kind, author16, time);
        }
        apply_mark_runs(
            &mut bridge.editor,
            content_start,
            &piece.mark_runs,
            author16,
            time,
        );
        pos += piece.text.encode_utf16().count();
        if i + 1 < n {
            pos += 2; // interior CLOSE+OPEN separating this piece from the next
        }
    }

    // Restore B's kind (see `trailing_kind`'s doc comment above): `pos`
    // now sits right at the trailing boundary's own reconstructed CLOSE
    // (the one closing the last piece's block); skipping over it plus the
    // OPEN right after it (the `+ 2`) lands exactly on B's own
    // content-start, post-edit.
    if widen_both {
        let trailing_content_start = pos + 2;
        bridge.editor.set_block_kind(
            trailing_content_start,
            trailing_content_start,
            trailing_kind,
            author16,
            time,
        );
    }

    StepOutcome::Applied
}

/// Flattens a `replace` step's block-level slice content into an ordered
/// list of leaf pieces, reusing the exact same classifier/flattening walk
/// the importer uses for a whole document
/// (`crate::import::walk_block_sequence` on a fresh `PlanCtx`) — see
/// `PlanCtx`'s and `walk_block_sequence`'s own doc comments for why this
/// reuse is safe (a slice's `content` array is exactly the same shape as a
/// `doc`'s or `listItem`'s own children sequence).
///
/// `ancestry` starts empty: a piece's own classified kind is only used by
/// `handle_block_replace` when *not* overridden by its elided-edge rule, so
/// no "ambient list/quote" seeding is needed here even for a piece like
/// `{"type":"listItem",...}` with no enclosing `bulletList` in the slice's
/// own JSON — see this module's doc comment.
///
/// A `PlanNode::Table` is impossible here: callers check
/// [`slice_contains_table`] first and route to `NeedsResync` instead of
/// calling this.
fn flatten_slice_pieces(content: &[Value]) -> Vec<Piece> {
    let mut ctx = PlanCtx::default();
    let mut report = ImportReport::default();
    let mut ancestry: Vec<String> = Vec::new();
    walk_block_sequence(content, &mut ancestry, &mut ctx, &mut report);
    ctx.plan
        .into_iter()
        .filter_map(|node| match node {
            PlanNode::Leaf {
                kind,
                text,
                mark_runs,
            } => Some(Piece {
                kind,
                text,
                mark_runs,
            }),
            PlanNode::Table { .. } => None, // unreachable: see doc comment above
        })
        .collect()
}

/// Applies each `(start, end, mask)` run (local UTF-16 offsets within an
/// inserted piece's text) as one `toggle_mark` call per set bit — the same
/// one-`Step::Mark`-per-bit shape `Editor::apply_edit` itself emits for an
/// insert's own marks. A tiny (3-line) duplicate of
/// `crate::import`'s private `apply_marks` rather than a further
/// visibility widening for it.
fn apply_mark_runs(
    editor: &mut Editor,
    content_start: usize,
    runs: &[(usize, usize, u8)],
    author16: u16,
    time: f64,
) {
    for &(start, end, mask) in runs {
        for bit in [Marks::BOLD, Marks::ITALIC, Marks::UNDERLINE, Marks::CODE] {
            if mask & bit != 0 {
                editor.toggle_mark(
                    content_start + start,
                    content_start + end,
                    bit,
                    true,
                    author16,
                    time,
                );
            }
        }
    }
}

/// True when `pos` sits at a "gap" between two existing blocks (or at the
/// very start of the document) rather than strictly inside one — mirrors
/// `Editor::apply_edit`'s own private `inside_a_block` check via the one
/// thing the public API exposes for it: the raw character immediately to
/// the left. See this module's doc comment for why predicting this exactly
/// matters.
fn at_gap_before(editor: &Editor, pos: usize) -> bool {
    if pos == 0 {
        return true;
    }
    editor.text(pos - 1, pos).starts_with(SENTINEL_CLOSE)
}

/// Symmetric counterpart of [`at_gap_before`] for the trailing edge: true
/// at the very end of the document, or when immediately followed by an
/// existing block's own open sentinel (nothing to merge into on that
/// side).
fn at_gap_after(editor: &Editor, pos: usize) -> bool {
    if pos >= editor.len() {
        return true;
    }
    editor.text(pos, pos + 1).starts_with(SENTINEL_OPEN)
}

// ---------------------------------------------------------------------------
// replaceAround (setBlockType fast path)
// ---------------------------------------------------------------------------

/// Recognizes the single-block `setBlockType` shape a real `ReplaceAroundStep`
/// takes for one converted textblock (`prosemirror-transform`'s
/// `Transform::setBlockType`, used by editor commands that turn a paragraph
/// into a heading/code block or back — never `blockquote`/list types, which
/// aren't textblocks and go through `wrap`/`lift` instead). See this
/// module's doc comment for the full shape and how it's distinguished from
/// `wrapIn`'s `ReplaceAroundStep`, which can otherwise look identical
/// (`insert == 1`, `structure: true`, one contentless slice node) apart from
/// the gap.
///
/// Returns the gap's PM `(from, to)` (the converted block's own content
/// range) and the slice's sole content node (still raw JSON — kind
/// resolution, including the heading-level clamp, is
/// [`handle_replace_around`]'s job) on a match; `None` for anything that
/// doesn't satisfy *every* check — the caller turns that into `NeedsResync`,
/// never a guess.
///
/// `from`/`to`/`gap_from`/`gap_to` arrive already parsed and range-checked
/// ([`step_pos`], called by [`handle_replace_around`] before this) — this
/// function is purely the shape test (do these four positions, plus
/// `insert`/`structure`/`slice`, describe a `setBlockType`?), not position
/// parsing; a malformed field gets its own distinct
/// `NeedsResync("malformed step position")` one layer out, rather than
/// being folded into this function's generic "doesn't match the shape"
/// `None`.
fn recognize_set_block_type(
    step_json: &Value,
    from: usize,
    to: usize,
    gap_from: usize,
    gap_to: usize,
) -> Option<(usize, usize, Value)> {
    let insert_is_one = step_json.get("insert").and_then(Value::as_u64) == Some(1);
    let structure = step_json
        .get("structure")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !insert_is_one || !structure {
        return None;
    }

    // A real PM block costs at least 2 positions (open+close), guarding the
    // `to - 1` below; the equality checks are the actual shape test (see
    // this function's doc comment) — `wrapIn`'s `gapFrom == from && gapTo
    // == to` fails the first, and any other off-by-one shape fails one or
    // the other, both falling through to `None` rather than being
    // misapplied to the wrong range.
    if to < from + 2 || gap_from != from + 1 || gap_to != to - 1 {
        return None;
    }

    let null = Value::Null;
    let slice = step_json.get("slice").unwrap_or(&null);
    let content = slice.get("content").and_then(Value::as_array)?;
    if content.len() != 1 {
        return None;
    }
    let node = &content[0];
    if node.get("content").is_some() {
        return None; // must be a single *contentless* block node
    }
    Some((gap_from, gap_to, node.clone()))
}

/// `replaceAround`'s only natively-handled shape: [`recognize_set_block_type`]'s
/// single-block `setBlockType`. On a match, maps the gap (the converted
/// block's own PM content range) through the `PosMap` to find which block
/// it targets.
///
/// **Container-run gate** (post-Task-5 review finding): if that block is
/// currently part of *any* `Bridge::containers` run (Bullet/Ordered/Quote),
/// this returns `NeedsResync("setBlockType inside a container run")` before
/// touching anything. Real `Transform::setBlockType` only ever swaps the
/// target block's own node type in place — a surrounding `listItem`/
/// `blockquote` is untouched — but this crate has no "parent" concept of
/// its own; container membership is inferred entirely from adjacent
/// same-kind blocks (`recompute_containers`). A kind change *inside* a run
/// breaks that same-kind adjacency, and the post-edit rebuild (still run
/// via [`finish_replace`] below for whatever stays on the fast path) then
/// diverges from real PM structure:
/// - **Quote**: reviewer-measured on a 3-paragraph blockquote with the
///   middle item retyped — the run splits into two single-block Quote runs
///   straddling it, each contributing its own spurious `blockquote` enter/
///   leave anchor. The next item's content anchors land at flat 10/14
///   instead of the correct 11/16 — silent corruption, not a rounding
///   quirk.
/// - **Bullet/Ordered**: every item also costs a per-block `listItem` wrap
///   (`per_block_wrap` in `recompute_posmap`). Retyping an *interior* item
///   drops that wrap's cost (-2) but the split-run rebuild's spurious
///   enter/leave straddling it happens to add the same cost back (+2), so
///   posmap positions after the run come out correct *by coincidence* —
///   not a property this gate relies on. Retyping an *edge* item (first/
///   last of the run) only gets one side of that cancellation: real PM
///   keeps the block inside its `listItem`, but the derived run
///   permanently drops 2 PM units from every anchor after it. Both shapes
///   reach this same function, and only one of them happens to cancel —
///   so the gate doesn't special-case "interior Bullet/Ordered" as safe;
///   one rule, no silent corruption either way.
///
/// `QUOTE` specifically can never dodge this gate: `recompute_containers`
/// never leaves a `QUOTE`-kind block outside some run (a lone one still
/// gets its own single-block `ContainerRun`), so there's no "bare quote
/// block" case left on the fast path, unlike bare paragraph/heading/code.
///
/// The new kind (for whatever stays on the fast path) comes from the same
/// [`classify_node`] the importer's whole-document walk uses (so a
/// `heading`'s `level` attr clamps identically — the brief's explicit
/// requirement — and `paragraph`/`codeBlock` map the same way), called with
/// an *empty* ancestry chain — safe now specifically because the gate above
/// already excludes every target that could otherwise have been re-kinded
/// by ancestry.
///
/// A kind change that reaches [`Editor::set_block_kind`] here can never
/// move a sentinel and, post-gate, can never add or remove the block from a
/// container run either (its old kind wasn't Bullet/Ordered/Quote, and
/// `classify_node` with empty ancestry can't produce one of those for a
/// real `setBlockType` target) — so [`finish_replace`]'s rebuild is
/// provably a no-op on this path now. Kept anyway rather than special-cased
/// away: it's cheap relative to the rest of the step, and matches every
/// other kind-mutating path's "recompute, don't patch" discipline.
fn handle_replace_around(
    bridge: &mut Bridge,
    step_json: &Value,
    author16: u16,
    time: f64,
) -> StepOutcome {
    let (Some(from), Some(to), Some(gap_from), Some(gap_to)) = (
        step_pos(bridge, step_json, "from"),
        step_pos(bridge, step_json, "to"),
        step_pos(bridge, step_json, "gapFrom"),
        step_pos(bridge, step_json, "gapTo"),
    ) else {
        return StepOutcome::NeedsResync("malformed step position");
    };
    let Some((gap_from_pm, gap_to_pm, node)) =
        recognize_set_block_type(step_json, from, to, gap_from, gap_to)
    else {
        return StepOutcome::NeedsResync("unrecognized replaceAround shape");
    };

    let type_name = node.get("type").and_then(Value::as_str).unwrap_or("");
    let attrs = node.get("attrs").cloned().unwrap_or(Value::Null);
    let category = classify_node(type_name, &attrs, &[], false);
    let NodeCategory::Block(kind) = category else {
        // Not reachable via any real `setBlockType` target (paragraph/
        // heading/codeBlock all classify as `Block`) — defensive: a
        // malformed or unanticipated node type never gets silently
        // mis-applied under some other category's kind.
        return StepOutcome::NeedsResync("replaceAround slice node isn't a block-level type");
    };

    let (flat_from, flat_to) = mapped_range(bridge, gap_from_pm, gap_to_pm);

    let target_block = bridge.editor.block_at(flat_from);
    if bridge
        .containers
        .iter()
        .any(|run| run.first_block <= target_block && target_block <= run.last_block)
    {
        return StepOutcome::NeedsResync("setBlockType inside a container run");
    }

    bridge
        .editor
        .set_block_kind(flat_from, flat_to, kind, author16, time);
    finish_replace(bridge);
    StepOutcome::Applied
}

// ---------------------------------------------------------------------------
// PosMap / containers rebuild (see this module's doc comment)
// ---------------------------------------------------------------------------

/// Recomputes `Bridge::containers` from scratch by grouping consecutive
/// blocks that share the same non-`None` re-kind — mirrors
/// `crate::import::PlanCtx::record_run`'s grouping rule exactly, just
/// driven by each block's *current* kind rather than a JSON walk. See this
/// module's doc comment for why this is exact for the step vocabulary
/// `apply_step` natively applies.
fn recompute_containers(editor: &Editor) -> Vec<ContainerRun> {
    let mut out = Vec::new();
    let mut current: Option<(Rekind, usize, usize)> = None;
    for i in 0..editor.block_count() {
        let rekind = rekind_of_kind(editor.block_kind(i));
        let extends = matches!(&current, Some((r, _, _)) if *r == rekind && rekind != Rekind::None);
        if extends {
            if let Some((_, _, last)) = current.as_mut() {
                *last = i;
            }
        } else {
            if let Some((rekind, first_block, last_block)) = current.take() {
                out.push(ContainerRun {
                    first_block,
                    last_block,
                    rekind,
                });
            }
            if rekind != Rekind::None {
                current = Some((rekind, i, i));
            }
        }
    }
    if let Some((rekind, first_block, last_block)) = current {
        out.push(ContainerRun {
            first_block,
            last_block,
            rekind,
        });
    }
    out
}

/// Recomputes `Bridge::posmap` from scratch, re-deriving the PM-side
/// position cost a hypothetical PM doc shaped like the editor's *current*
/// `blocks()` (plus `containers`, for the transparent-wrapper cost
/// `blocks()` alone can't recover) would have. Mirrors
/// `crate::import::PlanCtx`'s own per-node-type cost arithmetic (its
/// `push_leaf`/`push_table`/`enter_or_leave_transparent`) exactly — the
/// anchor sequence this produces for a freshly-imported document is
/// verified identical to the original JSON-driven walk's own anchors (see
/// `.superpowers/sdd/pmb-task-4-report.md`), just driven by
/// `(blocks, containers)` instead of a PM JSON walk.
///
/// Known v1 limitation: a table cell that was *imported* lossy (more than
/// one source paragraph, flattened into one flat paragraph — see
/// `crate::import::handle_table`/`ImportReport::lossy`) would lose its
/// extra true-PM-cost bookkeeping here, since `Editor::blocks()` can't
/// distinguish a lossy cell from a plain one after the fact
/// (`insert_table` always creates exactly one flat paragraph per cell
/// either way): every anchor from such a cell's close onward would then be
/// short by the same amount Task 3's `push_table` fix corrected for at
/// import time. Review-found Important #2: this isn't just a documented
/// gap anymore — `apply_step` gates on `Bridge::lossy_cells` before
/// dispatching to any handler at all, so this function can no longer
/// actually run against a doc containing such a cell via a native step;
/// the limitation stays true of the *algorithm* (still no cheaper fix than
/// full resync), just no longer reachable in practice.
fn recompute_posmap(editor: &Editor, containers: &[ContainerRun]) -> PosMap {
    let raw = editor.blocks(0, editor.block_count());
    let mut pm_pos = 0usize;
    let mut flat_pos = 0usize;
    let mut anchors: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;
    while i < raw.len() {
        if raw[i].kind == block::TABLE {
            i = walk_table_for_posmap(&raw, i, &mut pm_pos, &mut flat_pos, &mut anchors);
            continue;
        }

        let run = containers
            .iter()
            .find(|r| r.first_block <= i && i <= r.last_block);
        let per_block_wrap = matches!(
            run.map(|r| r.rekind),
            Some(Rekind::Bullet) | Some(Rekind::Ordered)
        );
        if run.is_some_and(|r| r.first_block == i) {
            pm_pos += 1;
            anchors.push((pm_pos, flat_pos)); // bulletList/orderedList/blockquote enter
        }
        if per_block_wrap {
            pm_pos += 1;
            anchors.push((pm_pos, flat_pos)); // listItem enter
        }

        pm_pos += 1;
        flat_pos += 1;
        anchors.push((pm_pos, flat_pos)); // block open
        let len = raw[i].text.encode_utf16().count();
        pm_pos += len;
        flat_pos += len;
        anchors.push((pm_pos, flat_pos)); // block content
        pm_pos += 1;
        flat_pos += 1;
        anchors.push((pm_pos, flat_pos)); // block close

        if per_block_wrap {
            pm_pos += 1;
            anchors.push((pm_pos, flat_pos)); // listItem leave
        }
        if run.is_some_and(|r| r.last_block == i) {
            pm_pos += 1;
            anchors.push((pm_pos, flat_pos)); // bulletList/orderedList/blockquote leave
        }
        i += 1;
    }
    PosMap::new(anchors)
}

/// Walks one `TABLE`'s whole subtree (starting at `raw[table_idx]`) for
/// [`recompute_posmap`], mirroring `crate::import::PlanCtx::push_table`'s
/// layout exactly under the assumption every cell is a single plain
/// paragraph (see [`recompute_posmap`]'s doc comment for the accepted
/// lossy-cell gap this entails). Returns the raw-block index just past the
/// table's subtree, so the caller can skip over it in one step.
fn walk_table_for_posmap(
    raw: &[BlockData],
    table_idx: usize,
    pm_pos: &mut usize,
    flat_pos: &mut usize,
    anchors: &mut Vec<(usize, usize)>,
) -> usize {
    let table_depth = raw[table_idx].depth;
    let mut end = table_idx + 1;
    while end < raw.len() && raw[end].depth > table_depth {
        end += 1;
    }

    *pm_pos += 1;
    *flat_pos += 1;
    anchors.push((*pm_pos, *flat_pos)); // TABLE enter

    let mut r = table_idx + 1;
    while r < end && raw[r].kind == block::ROW {
        let row_depth = raw[r].depth;
        let mut row_end = r + 1;
        while row_end < end && raw[row_end].depth > row_depth {
            row_end += 1;
        }
        *pm_pos += 1;
        *flat_pos += 1;
        anchors.push((*pm_pos, *flat_pos)); // ROW enter

        let mut c = r + 1;
        while c < row_end && raw[c].kind == block::CELL {
            *pm_pos += 1;
            *flat_pos += 1;
            anchors.push((*pm_pos, *flat_pos)); // CELL enter
            *pm_pos += 1;
            *flat_pos += 1;
            anchors.push((*pm_pos, *flat_pos)); // synthetic PARAGRAPH enter
            let len = raw
                .get(c + 1)
                .map(|b| b.text.encode_utf16().count())
                .unwrap_or(0);
            *pm_pos += len;
            *flat_pos += len;
            anchors.push((*pm_pos, *flat_pos)); // cell text
            *pm_pos += 1;
            *flat_pos += 1;
            anchors.push((*pm_pos, *flat_pos)); // synthetic PARAGRAPH leave
            *pm_pos += 1;
            *flat_pos += 1;
            anchors.push((*pm_pos, *flat_pos)); // CELL leave
            c += 2; // this cell + its inner paragraph entry
        }
        *pm_pos += 1;
        *flat_pos += 1;
        anchors.push((*pm_pos, *flat_pos)); // ROW leave
        r = row_end;
    }

    *pm_pos += 1;
    *flat_pos += 1;
    anchors.push((*pm_pos, *flat_pos)); // TABLE leave
    end
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::import_doc;
    use crate::resync::resync;
    use crate::verify::verify;
    use serde_json::json;
    use treapwriter_core::block::PARAGRAPH;

    fn doc(children: Value) -> Value {
        json!({"type": "doc", "content": children})
    }

    // Brief test case 1: typing "x" mid-paragraph (replace from==to, slice
    // one text node).
    #[test]
    fn typing_inserts_mid_paragraph() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"ab"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let step = json!({
            "stepType": "replace",
            "from": 2,
            "to": 2,
            "slice": {"content": [{"type":"text","text":"x"}]}
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert!(bridge.editor.validate());
        let blocks = bridge.editor.blocks(0, 1);
        assert_eq!(blocks[0].text, "axb");

        let expected = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"axb"}]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // Brief test case 2: deletion of a 2-char range within one block.
    #[test]
    fn deletion_within_one_block() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        // Delete "el" (content chars 1..3 -> PM 2..4).
        let step = json!({"stepType": "replace", "from": 2, "to": 4});
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert!(bridge.editor.validate());
        let blocks = bridge.editor.blocks(0, 1);
        assert_eq!(blocks[0].text, "hlo");

        let expected = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hlo"}]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // Brief test case 3: Enter mid-paragraph (openStart=1/openEnd=1
    // two-para slice, from==to) -> block splits, kinds [k,k].
    #[test]
    fn enter_splits_block_mid_paragraph() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        // Split after "hel" (content pos 3 -> PM 4).
        let step = json!({
            "stepType": "replace",
            "from": 4,
            "to": 4,
            "slice": {
                "content": [
                    {"type":"paragraph","content":[]},
                    {"type":"paragraph","content":[]}
                ],
                "openStart": 1,
                "openEnd": 1
            }
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert!(bridge.editor.validate());
        assert_eq!(bridge.editor.block_count(), 2);
        let blocks = bridge.editor.blocks(0, 2);
        assert_eq!(blocks[0].text, "hel");
        assert_eq!(blocks[1].text, "lo");
        assert_eq!(blocks[0].kind, PARAGRAPH);
        assert_eq!(blocks[1].kind, PARAGRAPH);

        let expected = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hel"}]},
            {"type":"paragraph","content":[{"type":"text","text":"lo"}]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // Brief test case 4: backspace join (replace spanning the boundary
    // with an empty slice) -> two paragraphs join into one.
    #[test]
    fn backspace_joins_two_paragraphs() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]},
            {"type":"paragraph","content":[{"type":"text","text":"world"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert_eq!(bridge.editor.len(), 14);
        // No containers in this doc, so PM == flat throughout; (7,8) is the
        // same boundary editor.rs's own
        // `backspace_at_block_start_joins_blocks` test exercises directly.
        let step = json!({"stepType": "replace", "from": 7, "to": 8});
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert!(bridge.editor.validate());
        assert_eq!(bridge.editor.block_count(), 1);
        let blocks = bridge.editor.blocks(0, 1);
        assert_eq!(blocks[0].text, "helloworld");

        let expected = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"helloworld"}]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // Brief test case 5: Enter inside a bullet item splits into two bullet
    // blocks and EXTENDS the containing Bullet run (containers assertion).
    #[test]
    fn enter_inside_bullet_extends_run() {
        let item = |t: &str| json!({"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":t}]}]});
        let pm = doc(json!([
            {"type":"bulletList","content":[item("aa"), item("hello")]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert_eq!(
            bridge.containers,
            vec![ContainerRun {
                first_block: 0,
                last_block: 1,
                rekind: Rekind::Bullet
            }]
        );
        // Split the second item's "hello" after "hel" (PM 12, hand-derived
        // in .superpowers/sdd/pmb-task-4-report.md). Note: no enclosing
        // "bulletList" in the slice's own JSON -- it continues the
        // *existing* list, so the resulting kind must come from the
        // original block being split, not from this slice's own ancestry.
        let step = json!({
            "stepType": "replace",
            "from": 12,
            "to": 12,
            "slice": {
                "content": [
                    {"type":"listItem","content":[{"type":"paragraph","content":[]}]},
                    {"type":"listItem","content":[{"type":"paragraph","content":[]}]}
                ],
                "openStart": 2,
                "openEnd": 2
            }
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert!(bridge.editor.validate());
        assert_eq!(bridge.editor.block_count(), 3);
        let blocks = bridge.editor.blocks(0, 3);
        assert_eq!(blocks[0].text, "aa");
        assert_eq!(blocks[1].text, "hel");
        assert_eq!(blocks[2].text, "lo");
        assert!(blocks.iter().all(|b| b.kind == block::BULLET));
        assert_eq!(
            bridge.containers,
            vec![ContainerRun {
                first_block: 0,
                last_block: 2,
                rekind: Rekind::Bullet
            }]
        );

        let expected = doc(json!([
            {"type":"bulletList","content":[item("aa"), item("hel"), item("lo")]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // Brief test case 6: addMark bold over a 3-char range; removeMark over
    // half of it; unknown mark `strike` addMark -> Applied, no-op.
    #[test]
    fn add_and_remove_mark_and_unknown_mark_is_noop() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();

        // addMark bold over "hel" (content 0..3 -> PM 1..4).
        let add = json!({
            "stepType": "addMark", "from": 1, "to": 4, "mark": {"type": "bold"}
        });
        assert_eq!(
            apply_step(&mut bridge, &add, 1, 2000).unwrap(),
            StepOutcome::Applied
        );

        // removeMark over half of it: "he" (content 0..2 -> PM 1..3).
        let remove = json!({
            "stepType": "removeMark", "from": 1, "to": 3, "mark": {"type": "bold"}
        });
        assert_eq!(
            apply_step(&mut bridge, &remove, 1, 3000).unwrap(),
            StepOutcome::Applied
        );

        // Unknown mark: Applied, no-op.
        let strike = json!({
            "stepType": "addMark", "from": 1, "to": 4, "mark": {"type": "strike"}
        });
        assert_eq!(
            apply_step(&mut bridge, &strike, 1, 4000).unwrap(),
            StepOutcome::Applied
        );

        assert!(bridge.editor.validate());
        let blocks = bridge.editor.blocks(0, 1);
        assert_eq!(blocks[0].text, "hello");
        // Only "l" (index 2..3) should still be bold.
        let bold_ranges: Vec<(usize, usize)> = {
            let mut out = Vec::new();
            let mut pos = 0usize;
            for &(len, _author, mask) in &blocks[0].spans {
                let len = len as usize;
                if mask & Marks::BOLD != 0 {
                    out.push((pos, pos + len));
                }
                pos += len;
            }
            out
        };
        assert_eq!(bold_ranges, vec![(2, 3)]);

        let expected = doc(json!([
            {"type":"paragraph","content":[
                {"type":"text","text":"he"},
                {"type":"text","text":"l","marks":[{"type":"bold"}]},
                {"type":"text","text":"lo"}
            ]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // Brief test case 7: multi-block paste -- replace with a slice of two
    // full paragraphs (openStart=0/openEnd=0) between blocks.
    #[test]
    fn multi_block_paste_between_blocks() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]},
            {"type":"paragraph","content":[{"type":"text","text":"bb"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        // Gap between the two paragraphs; no containers, so PM == flat (4).
        let step = json!({
            "stepType": "replace",
            "from": 4,
            "to": 4,
            "slice": {
                "content": [
                    {"type":"paragraph","content":[{"type":"text","text":"cc"}]},
                    {"type":"paragraph","content":[{"type":"text","text":"dd"}]}
                ],
                "openStart": 0,
                "openEnd": 0
            }
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert!(bridge.editor.validate());
        assert_eq!(bridge.editor.block_count(), 4);
        let blocks = bridge.editor.blocks(0, 4);
        assert_eq!(blocks[0].text, "aa");
        assert_eq!(blocks[1].text, "cc");
        assert_eq!(blocks[2].text, "dd");
        assert_eq!(blocks[3].text, "bb");
        assert!(blocks.iter().all(|b| b.kind == PARAGRAPH));

        let expected = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]},
            {"type":"paragraph","content":[{"type":"text","text":"cc"}]},
            {"type":"paragraph","content":[{"type":"text","text":"dd"}]},
            {"type":"paragraph","content":[{"type":"text","text":"bb"}]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // Brief test case 8: attribution -- steps applied with author 42 carry
    // author 42 over the affected text (query via blocks()).
    #[test]
    fn attribution_carries_step_author() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"ab"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let step = json!({
            "stepType": "replace",
            "from": 2,
            "to": 2,
            "slice": {"content": [{"type":"text","text":"Z"}]}
        });
        assert_eq!(
            apply_step(&mut bridge, &step, 42, 2000).unwrap(),
            StepOutcome::Applied
        );
        assert!(bridge.editor.validate());
        let blocks = bridge.editor.blocks(0, 1);
        assert_eq!(blocks[0].text, "aZb");
        // spans: (len, author, marks) runs over the block's content.
        let authors: Vec<(u32, u16)> = blocks[0]
            .spans
            .iter()
            .map(|&(len, author, _mask)| (len, author))
            .collect();
        assert_eq!(authors, vec![(1, 1), (1, 42), (1, 1)]);
    }

    // Author id above u16::MAX must be rejected, mirroring import_doc.
    #[test]
    fn author_out_of_range_rejected() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hi"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let step = json!({"stepType": "addMark", "from": 1, "to": 2, "mark": {"type": "bold"}});
        let err = apply_step(&mut bridge, &step, 70_000, 1000).err().unwrap();
        assert_eq!(err, BridgeError::AuthorOutOfRange(70_000));
    }

    // An unrecognized/unsupported step type is NeedsResync, never an error
    // and never mis-applied.
    #[test]
    fn unsupported_step_type_needs_resync() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hi"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        for step in [
            json!({"stepType": "replaceAround", "from": 0, "to": 1, "gapFrom": 0, "gapTo": 1, "insert": 1}),
            json!({"stepType": "attr", "attr": "level", "value": 2}),
            json!({}),
        ] {
            let outcome = apply_step(&mut bridge, &step, 1, 1000).unwrap();
            assert!(matches!(outcome, StepOutcome::NeedsResync(_)));
        }
        // Untouched: NeedsResync must never mutate the doc.
        assert_eq!(bridge.editor.text_content(0, bridge.editor.len()), "hi");
    }

    // A slice containing a table node is out of v1's native scope.
    #[test]
    fn replace_slice_with_table_needs_resync() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let step = json!({
            "stepType": "replace",
            "from": 4,
            "to": 4,
            "slice": {
                "content": [{"type":"table","content":[
                    {"type":"tableRow","content":[
                        {"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"text","text":"x"}]}]}
                    ]}
                ]}],
                "openStart": 0,
                "openEnd": 0
            }
        });
        let outcome = apply_step(&mut bridge, &step, 1, 1000).unwrap();
        assert!(matches!(outcome, StepOutcome::NeedsResync(_)));
        assert_eq!(bridge.editor.text_content(0, bridge.editor.len()), "aa");
    }

    // Sequential steps: the second step's PM coordinates are only valid if
    // `recompute_posmap`/`recompute_containers` correctly rebuilt state
    // after the first -- exercises that rebuild end-to-end (the 8 brief
    // tests above each apply exactly one step, so none alone proves the
    // rebuild is fed forward correctly into a *second* step).
    #[test]
    fn sequential_steps_rely_on_rebuilt_posmap() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"ac"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        // Step 1: insert "b" between "a"/"c" -> "abc" (PM 2).
        let step1 = json!({
            "stepType": "replace", "from": 2, "to": 2,
            "slice": {"content": [{"type":"text","text":"b"}]}
        });
        assert_eq!(
            apply_step(&mut bridge, &step1, 1, 2000).unwrap(),
            StepOutcome::Applied
        );
        assert_eq!(bridge.editor.blocks(0, 1)[0].text, "abc");

        // Step 2: PM position computed against the *post-step-1* doc
        // ("abc"): insert "d" after "abc" (PM content-start 1 + len 3 = 4).
        let step2 = json!({
            "stepType": "replace", "from": 4, "to": 4,
            "slice": {"content": [{"type":"text","text":"d"}]}
        });
        assert_eq!(
            apply_step(&mut bridge, &step2, 1, 3000).unwrap(),
            StepOutcome::Applied
        );
        assert!(bridge.editor.validate());
        assert_eq!(bridge.editor.blocks(0, 1)[0].text, "abcd");

        let expected = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"abcd"}]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // `recompute_posmap`'s table-walking branch (`walk_table_for_posmap`)
    // isn't exercised by any of the 8 brief tests (none apply a step to a
    // doc containing a table) -- exercise it directly: a step edits a
    // paragraph *before* a table, forcing a posmap rebuild that must walk
    // straight through the table's own subtree to keep everything *after*
    // it (a second paragraph) correctly addressable by a following step.
    #[test]
    fn posmap_rebuild_walks_past_a_table() {
        let cell = |t: &str| json!({"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"text","text":t}]}]});
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]},
            {"type":"table","content":[
                {"type":"tableRow","content":[cell("X")]}
            ]},
            {"type":"paragraph","content":[{"type":"text","text":"bb"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();

        // Step 1: append "!" to "aa" (PM content-start 1 + len 2 = 3) ->
        // forces containers/posmap to rebuild across the table.
        let step1 = json!({
            "stepType": "replace", "from": 3, "to": 3,
            "slice": {"content": [{"type":"text","text":"!"}]}
        });
        assert_eq!(
            apply_step(&mut bridge, &step1, 1, 2000).unwrap(),
            StepOutcome::Applied
        );

        // Step 2: PM position computed against the *post-step-1* doc --
        // para1(open+"aa!"+close = 5) + table(TABLE+ROW+CELL+PARA opens(4)
        // + "X"(1) + PARA+CELL+ROW+TABLE closes(4) = 9) + para2 open(1) =
        // 15, the content-start of "bb". Only correct if the rebuilt
        // `PosMap` walked the table's true PM cost, not skipped/miscounted
        // it.
        let step2 = json!({
            "stepType": "replace", "from": 15, "to": 15,
            "slice": {"content": [{"type":"text","text":"Z"}]}
        });
        assert_eq!(
            apply_step(&mut bridge, &step2, 1, 3000).unwrap(),
            StepOutcome::Applied
        );
        assert!(bridge.editor.validate());

        let all = bridge.editor.blocks(0, bridge.editor.block_count());
        assert_eq!(all.first().unwrap().text, "aa!");
        assert_eq!(all.last().unwrap().text, "Zbb");
        let cell_texts: Vec<&str> = all
            .iter()
            .filter(|b| b.kind == block::CELL)
            .map(|b| b.text.as_str())
            .collect();
        assert_eq!(cell_texts, vec!["X"]);

        let expected = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa!"}]},
            {"type":"table","content":[
                {"type":"tableRow","content":[cell("X")]}
            ]},
            {"type":"paragraph","content":[{"type":"text","text":"Zbb"}]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // ------------------------------------------------------------------
    // Review-found Important defects (post-Task-4 review; see
    // .superpowers/sdd/pmb-task-4-report.md's appended fix section).
    // ------------------------------------------------------------------

    // Important #1a: `widen_both` must restore the *trailing* block's own
    // kind. Widening consumes block B's OPEN token; `apply_edit` then
    // reinserts every new OPEN it finds in the built text (including B's
    // reconstructed one) with a kind derived from the *leading* block A --
    // and nothing re-sets B afterward. Measured pre-fix: kinds [0,1]
    // (paragraph, H1) -> [0,0,0,0] after the paste below (the H1 gets
    // silently demoted to a paragraph).
    #[test]
    fn widen_both_preserves_trailing_heading_kind() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]},
            {"type":"heading","attrs":{"level":1},"content":[{"type":"text","text":"bb"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        // Gap between the two blocks; no containers (headings aren't a
        // re-kind target), so PM == flat (4) -- same shape as
        // `multi_block_paste_between_blocks` above but with a trailing
        // heading instead of a second paragraph.
        let step = json!({
            "stepType": "replace",
            "from": 4,
            "to": 4,
            "slice": {
                "content": [
                    {"type":"paragraph","content":[{"type":"text","text":"cc"}]},
                    {"type":"paragraph","content":[{"type":"text","text":"dd"}]}
                ],
                "openStart": 0,
                "openEnd": 0
            }
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert!(bridge.editor.validate());
        assert_eq!(bridge.editor.block_count(), 4);
        let blocks = bridge.editor.blocks(0, 4);
        assert_eq!(blocks[0].text, "aa");
        assert_eq!(blocks[1].text, "cc");
        assert_eq!(blocks[2].text, "dd");
        assert_eq!(blocks[3].text, "bb");
        assert_eq!(
            blocks.iter().map(|b| b.kind).collect::<Vec<_>>(),
            vec![PARAGRAPH, PARAGRAPH, PARAGRAPH, block::H1],
            "the trailing heading must keep its own kind, not the leading paragraph's"
        );
        assert!(bridge.containers.is_empty());

        let expected = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]},
            {"type":"paragraph","content":[{"type":"text","text":"cc"}]},
            {"type":"paragraph","content":[{"type":"text","text":"dd"}]},
            {"type":"heading","attrs":{"level":1},"content":[{"type":"text","text":"bb"}]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // Important #1b: same defect, second measured shape -- the trailing
    // block need not be a heading. Pasting between a Bullet run and a
    // following paragraph forces the paragraph's kind to BULLET too (since
    // `kind_after_break(BULLET) == BULLET`, unlike a heading's demotion to
    // paragraph), producing a spurious extra single-block Bullet
    // `ContainerRun` for it. Measured pre-fix: kinds [9,0] -> [9,0,0,9]
    // plus that spurious run.
    #[test]
    fn widen_both_preserves_trailing_paragraph_kind_after_bullet() {
        let item = |t: &str| json!({"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":t}]}]});
        let pm = doc(json!([
            {"type":"bulletList","content":[item("aa")]},
            {"type":"paragraph","content":[{"type":"text","text":"bb"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert_eq!(
            bridge.containers,
            vec![ContainerRun {
                first_block: 0,
                last_block: 0,
                rekind: Rekind::Bullet
            }]
        );
        // Gap between the bullet item and the following paragraph: PM 8
        // (bulletList enter 0->1, listItem enter 1->2, leaf para "aa"
        // 2->6, listItem leave 6->7, bulletList leave 7->8 -- same
        // per-node cost model as `enter_inside_bullet_extends_run`'s PM 12
        // above), flat 4 (only the leaf block itself costs flat units;
        // both transparent wrappers cost 0).
        let step = json!({
            "stepType": "replace",
            "from": 8,
            "to": 8,
            "slice": {
                "content": [
                    {"type":"paragraph","content":[{"type":"text","text":"cc"}]},
                    {"type":"paragraph","content":[{"type":"text","text":"dd"}]}
                ],
                "openStart": 0,
                "openEnd": 0
            }
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert!(bridge.editor.validate());
        assert_eq!(bridge.editor.block_count(), 4);
        let blocks = bridge.editor.blocks(0, 4);
        assert_eq!(blocks[0].text, "aa");
        assert_eq!(blocks[1].text, "cc");
        assert_eq!(blocks[2].text, "dd");
        assert_eq!(blocks[3].text, "bb");
        assert_eq!(
            blocks.iter().map(|b| b.kind).collect::<Vec<_>>(),
            vec![block::BULLET, PARAGRAPH, PARAGRAPH, PARAGRAPH],
            "the trailing paragraph must not inherit the leading Bullet's kind"
        );
        assert_eq!(
            bridge.containers,
            vec![ContainerRun {
                first_block: 0,
                last_block: 0,
                rekind: Rekind::Bullet
            }],
            "no spurious second Bullet run for the (correctly plain) trailing paragraph"
        );

        let expected = doc(json!([
            {"type":"bulletList","content":[item("aa")]},
            {"type":"paragraph","content":[{"type":"text","text":"cc"}]},
            {"type":"paragraph","content":[{"type":"text","text":"dd"}]},
            {"type":"paragraph","content":[{"type":"text","text":"bb"}]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // Important #2: a doc imported with a lossy table cell (more than one
    // paragraph, flattened -- see `crate::import::handle_table`/
    // `ImportReport::lossy`) must never let a native step reach
    // `finish_replace`'s `recompute_posmap` rebuild: that rebuild can't
    // recover the cell's true PM cost, silently drifting every position
    // after it for whatever step comes next. Measured pre-fix (2-step
    // repro): a first typing step returns Applied and looks fine in
    // isolation, but a *second* step at the true PM position then writes
    // to the wrong flat offset ("abcd!xyZ" instead of "abcd!Zxy"). The fix
    // gates every step -- including the very first, and regardless of
    // stepType -- on such a doc to `NeedsResync` before any mutation.
    #[test]
    fn lossy_cell_import_gates_replace_to_needs_resync() {
        let pm = doc(json!([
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
        let (mut bridge, report) = import_doc(&pm, 1, 1000).unwrap();
        assert!(
            !report.lossy.is_empty(),
            "the 2-paragraph cell must be reported lossy"
        );
        let before = bridge.editor.text_content(0, bridge.editor.len());

        // An ordinary, otherwise-clean typing step mid the *leading*
        // paragraph -- nowhere near the lossy cell itself, yet still
        // unsafe, since it's this step's own `finish_replace` that would
        // drift the map for whatever comes after it.
        let step = json!({
            "stepType": "replace",
            "from": 2,
            "to": 2,
            "slice": {"content": [{"type":"text","text":"!"}]}
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(
            outcome,
            StepOutcome::NeedsResync("import had lossy table cells")
        );
        assert_eq!(
            bridge.editor.text_content(0, bridge.editor.len()),
            before,
            "NeedsResync must never mutate the doc"
        );
    }

    // Important #3a: `widen_both` deliberately excludes the absolute
    // document start/end (`flat_from > 0`/`flat_to < len`), but nothing
    // reroutes those cases -- `apply_edit`'s pure-caret nudge still
    // relocates the insertion *inside* the one adjacent block (there's no
    // second sentinel on the far side to widen across, unlike the
    // interior-gap case), which silently defeats this module's
    // `will_auto_wrap` prediction and splices every pasted piece straight
    // into that block. Measured pre-fix: pasting ["cc","dd"] at the very
    // start of a single-paragraph "aa" doc gives blocks ["cc","ddaa"], not
    // ["cc","dd","aa"] -- yet still `Applied`.
    #[test]
    fn block_paste_at_absolute_doc_start_needs_resync() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let before = bridge.editor.text_content(0, bridge.editor.len());
        let step = json!({
            "stepType": "replace",
            "from": 0,
            "to": 0,
            "slice": {
                "content": [
                    {"type":"paragraph","content":[{"type":"text","text":"cc"}]},
                    {"type":"paragraph","content":[{"type":"text","text":"dd"}]}
                ],
                "openStart": 0,
                "openEnd": 0
            }
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert!(matches!(outcome, StepOutcome::NeedsResync(_)));
        assert_eq!(
            bridge.editor.text_content(0, bridge.editor.len()),
            before,
            "NeedsResync must never mutate the doc"
        );
    }

    // Important #3b: symmetric counterpart at the trailing edge -- pasting
    // at the very end of the same doc measured pre-fix as blocks
    // ["aacc","dd"], not ["aa","cc","dd"].
    #[test]
    fn block_paste_at_absolute_doc_end_needs_resync() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let doc_end = bridge.editor.len();
        let before = bridge.editor.text_content(0, doc_end);
        let step = json!({
            "stepType": "replace",
            "from": doc_end,
            "to": doc_end,
            "slice": {
                "content": [
                    {"type":"paragraph","content":[{"type":"text","text":"cc"}]},
                    {"type":"paragraph","content":[{"type":"text","text":"dd"}]}
                ],
                "openStart": 0,
                "openEnd": 0
            }
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert!(matches!(outcome, StepOutcome::NeedsResync(_)));
        assert_eq!(
            bridge.editor.text_content(0, bridge.editor.len()),
            before,
            "NeedsResync must never mutate the doc"
        );
    }

    // ------------------------------------------------------------------
    // Task 5: replaceAround setBlockType recognition (see this module's
    // doc comment's "`replaceAround` (`setBlockType` fast path)" section).
    // ------------------------------------------------------------------

    // Brief test 1: setBlockType para->h2 is recognized, kinds update, and
    // the result verifies clean. Exercised on the *second* of two
    // paragraphs (not just a lone block at the document start) so the gap
    // mapping is checked against a non-trivial PM range too.
    #[test]
    fn set_block_type_para_to_heading_recognized_and_applied() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]},
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert_eq!(bridge.editor.len(), 11); // (1+2+1) + (1+5+1)

        // The second paragraph spans PM [4, 11): open at 4, "hello" content
        // [5, 10), close at 10. Its interior gap == [from+1, to-1) == [5, 10).
        let step = json!({
            "stepType": "replaceAround",
            "from": 4,
            "to": 11,
            "gapFrom": 5,
            "gapTo": 10,
            "insert": 1,
            "slice": {"content": [{"type":"heading","attrs":{"level":2}}]},
            "structure": true
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert!(bridge.editor.validate());

        let blocks = bridge.editor.blocks(0, 2);
        assert_eq!(blocks[0].kind, PARAGRAPH);
        assert_eq!(blocks[0].text, "aa");
        assert_eq!(blocks[1].kind, block::H2);
        assert_eq!(blocks[1].text, "hello");
        assert!(
            bridge.containers.is_empty(),
            "a heading is never a container re-kind target"
        );

        let expected = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]},
            {"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"hello"}]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // "Heading attrs {level} must map through the same clamp as import":
    // level 9 (out of PM's 1..=6 schema range) clamps to 6, exactly
    // matching `schema_map::heading_kind`'s own clamp via the *same*
    // `classify_node` call this module reuses.
    #[test]
    fn set_block_type_heading_level_clamps_like_import() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hi"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let step = json!({
            "stepType": "replaceAround",
            "from": 0,
            "to": 4,
            "gapFrom": 1,
            "gapTo": 3,
            "insert": 1,
            "slice": {"content": [{"type":"heading","attrs":{"level":9}}]},
            "structure": true
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert_eq!(bridge.editor.block_kind(0), block::H6);
    }

    // Brief test 2: wrapIn(blockquote) is a *different* `replaceAround`
    // shape (`Transform::wrap`'s gapFrom == from && gapTo == to, the entire
    // wrapped range rather than one block's own interior) -- must not be
    // misrecognized as setBlockType.
    #[test]
    fn replace_around_wrap_in_blockquote_shape_needs_resync() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let before = bridge.editor.text_content(0, bridge.editor.len());
        let step = json!({
            "stepType": "replaceAround",
            "from": 0,
            "to": 7,
            "gapFrom": 0,
            "gapTo": 7,
            "insert": 1,
            "slice": {"content": [{"type":"blockquote"}]},
            "structure": true
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert!(matches!(outcome, StepOutcome::NeedsResync(_)));
        assert_eq!(bridge.editor.text_content(0, bridge.editor.len()), before);
        assert_eq!(bridge.editor.block_kind(0), PARAGRAPH);
    }

    // Brief test 4 ("sneaky"): otherwise indistinguishable from a real
    // setBlockType shape (insert==1, structure:true, one contentless slice
    // node) but `gapTo == to` instead of `to - 1` -- a gap that is neither
    // the interior nor `wrapIn`'s own symmetric shape. Must still be
    // NeedsResync, never misapplied to the wrong (off-by-one) range.
    #[test]
    fn replace_around_sneaky_non_interior_gap_needs_resync() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let before = bridge.editor.text_content(0, bridge.editor.len());
        let step = json!({
            "stepType": "replaceAround",
            "from": 0,
            "to": 7,
            "gapFrom": 1,
            "gapTo": 7,
            "insert": 1,
            "slice": {"content": [{"type":"heading","attrs":{"level":2}}]},
            "structure": true
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert!(matches!(outcome, StepOutcome::NeedsResync(_)));
        assert_eq!(bridge.editor.text_content(0, bridge.editor.len()), before);
        assert_eq!(bridge.editor.block_kind(0), PARAGRAPH);
    }

    // Defensive: an otherwise-matching shape missing (or false) `structure`
    // is not `setBlockType` (every real `ReplaceAroundStep.toJSON()` for
    // this shape sets it) -- NeedsResync, not misapplied.
    #[test]
    fn replace_around_missing_structure_flag_needs_resync() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let before = bridge.editor.text_content(0, bridge.editor.len());
        let step = json!({
            "stepType": "replaceAround",
            "from": 0,
            "to": 7,
            "gapFrom": 1,
            "gapTo": 6,
            "insert": 1,
            "slice": {"content": [{"type":"heading","attrs":{"level":2}}]}
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert!(matches!(outcome, StepOutcome::NeedsResync(_)));
        assert_eq!(bridge.editor.text_content(0, bridge.editor.len()), before);
    }

    // Defensive: a slice with more than one content node, or whose sole
    // node itself carries a `content` array, isn't the single-block
    // setBlockType shape -- NeedsResync either way, never misapplied.
    #[test]
    fn replace_around_non_single_contentless_node_needs_resync() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let before = bridge.editor.text_content(0, bridge.editor.len());

        let multi_node = json!({
            "stepType": "replaceAround", "from": 0, "to": 7, "gapFrom": 1, "gapTo": 6,
            "insert": 1, "structure": true,
            "slice": {"content": [
                {"type":"heading","attrs":{"level":2}},
                {"type":"paragraph"}
            ]}
        });
        assert!(matches!(
            apply_step(&mut bridge, &multi_node, 1, 2000).unwrap(),
            StepOutcome::NeedsResync(_)
        ));

        let node_with_content = json!({
            "stepType": "replaceAround", "from": 0, "to": 7, "gapFrom": 1, "gapTo": 6,
            "insert": 1, "structure": true,
            "slice": {"content": [
                {"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"x"}]}
            ]}
        });
        assert!(matches!(
            apply_step(&mut bridge, &node_with_content, 1, 2000).unwrap(),
            StepOutcome::NeedsResync(_)
        ));

        assert_eq!(bridge.editor.text_content(0, bridge.editor.len()), before);
    }

    // ------------------------------------------------------------------
    // Post-Task-5 review: setBlockType targeting a block inside an active
    // Bullet/Ordered/Quote `ContainerRun` must gate to `NeedsResync` before
    // any mutation -- see `handle_replace_around`'s doc comment for the full
    // derivation of why the post-edit kind-adjacency rebuild otherwise
    // silently diverges from real PM structure.
    // ------------------------------------------------------------------

    // Reviewer's repro: a 3-paragraph blockquote, setBlockType on the
    // MIDDLE item ("two" -> heading). Pre-fix this returned `Applied` and
    // silently corrupted posmap for everything after the run (measured:
    // the third item's content anchors landed at flat 10/14 instead of the
    // correct 11/16). Must now be `NeedsResync`, the editor must stay
    // completely unmutated, and the posmap must still map the third item's
    // real PM content range to the correct flat range (proving the never-
    // reached `finish_replace` rebuild left it untouched).
    #[test]
    fn set_block_type_quote_interior_item_needs_resync() {
        let pm = doc(json!([
            {"type":"blockquote","content":[
                {"type":"paragraph","content":[{"type":"text","text":"one"}]},
                {"type":"paragraph","content":[{"type":"text","text":"two"}]},
                {"type":"paragraph","content":[{"type":"text","text":"three"}]}
            ]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert_eq!(
            bridge.containers,
            vec![ContainerRun {
                first_block: 0,
                last_block: 2,
                rekind: Rekind::Quote
            }]
        );
        let before_text = bridge.editor.text_content(0, bridge.editor.len());
        let before_kinds: Vec<u8> = (0..bridge.editor.block_count())
            .map(|i| bridge.editor.block_kind(i))
            .collect();
        let before_containers = bridge.containers.clone();

        // PM layout: blockquote-open(0->1), para1(open1->2,"one"2->5,
        // close5->6), para2(open6->7,"two"7->10,close10->11), para3
        // (open11->12,"three"12->17,close17->18), blockquote-close(18->19).
        // The middle item's own interior is [7,10), bracketed by from=6/
        // to=11.
        let step = json!({
            "stepType": "replaceAround",
            "from": 6,
            "to": 11,
            "gapFrom": 7,
            "gapTo": 10,
            "insert": 1,
            "slice": {"content": [{"type":"heading","attrs":{"level":2}}]},
            "structure": true
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(
            outcome,
            StepOutcome::NeedsResync("setBlockType inside a container run")
        );

        assert_eq!(
            bridge.editor.text_content(0, bridge.editor.len()),
            before_text,
            "NeedsResync must never mutate the doc"
        );
        let after_kinds: Vec<u8> = (0..bridge.editor.block_count())
            .map(|i| bridge.editor.block_kind(i))
            .collect();
        assert_eq!(after_kinds, before_kinds);
        assert_eq!(bridge.containers, before_containers);

        // Third item's real PM content range [12,17) must still map to the
        // correct flat range [11,16) -- finish_replace was never reached,
        // so posmap is exactly what import_doc produced.
        assert_eq!(bridge.posmap.pm_to_flat(12), 11);
        assert_eq!(bridge.posmap.pm_to_flat(17), 16);

        assert_eq!(verify(&bridge, &pm), vec![]);
    }

    // Bullet 3-item list, setBlockType on the MIDDLE item: gated to
    // NeedsResync (not Applied), even though this exact interior-item shape
    // happens to leave posmap positions numerically correct after the run
    // (the missing per-item `listItem` cost and the spurious split-run
    // enter/leave cancel exactly for an interior item -- see
    // `handle_replace_around`'s doc comment). That cancellation is a
    // coincidence of this one shape, not a property the gate should
    // special-case around: the edge-item test right below proves it
    // doesn't generalize.
    #[test]
    fn set_block_type_bullet_interior_item_needs_resync() {
        let item = |t: &str| json!({"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":t}]}]});
        let pm = doc(json!([
            {"type":"bulletList","content":[item("aa"), item("bb"), item("cc")]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert_eq!(
            bridge.containers,
            vec![ContainerRun {
                first_block: 0,
                last_block: 2,
                rekind: Rekind::Bullet
            }]
        );
        let before_text = bridge.editor.text_content(0, bridge.editor.len());
        let before_kinds: Vec<u8> = (0..bridge.editor.block_count())
            .map(|i| bridge.editor.block_kind(i))
            .collect();
        let before_containers = bridge.containers.clone();

        // PM layout: bulletList-open(0->1), item0(listItem1->2,para2->3,
        // "aa"3->5,paraClose5->6,listItemClose6->7), item1(listItem7->8,
        // para8->9,"bb"9->11,paraClose11->12,listItemClose12->13), item2
        // (listItem13->14,para14->15,"cc"15->17,paraClose17->18,
        // listItemClose18->19), bulletList-close(19->20). Item1's own
        // paragraph interior is [9,11), bracketed by from=8/to=12.
        let step = json!({
            "stepType": "replaceAround",
            "from": 8,
            "to": 12,
            "gapFrom": 9,
            "gapTo": 11,
            "insert": 1,
            "slice": {"content": [{"type":"heading","attrs":{"level":2}}]},
            "structure": true
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(
            outcome,
            StepOutcome::NeedsResync("setBlockType inside a container run")
        );

        assert_eq!(
            bridge.editor.text_content(0, bridge.editor.len()),
            before_text
        );
        let after_kinds: Vec<u8> = (0..bridge.editor.block_count())
            .map(|i| bridge.editor.block_kind(i))
            .collect();
        assert_eq!(after_kinds, before_kinds);
        assert_eq!(bridge.containers, before_containers);
        assert_eq!(verify(&bridge, &pm), vec![]);
    }

    // Edge case: the FIRST item of the same 3-item bullet list. Unlike the
    // interior item above, retyping an edge item does NOT numerically
    // cancel out (real PM keeps the block inside its `listItem`; the
    // derived run permanently drops 2 PM units from every anchor after it)
    // -- but the gate doesn't need to know that distinction: it catches
    // every in-run target uniformly, edge or interior alike.
    #[test]
    fn set_block_type_bullet_edge_item_needs_resync() {
        let item = |t: &str| json!({"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":t}]}]});
        let pm = doc(json!([
            {"type":"bulletList","content":[item("aa"), item("bb"), item("cc")]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let before_text = bridge.editor.text_content(0, bridge.editor.len());
        let before_kinds: Vec<u8> = (0..bridge.editor.block_count())
            .map(|i| bridge.editor.block_kind(i))
            .collect();
        let before_containers = bridge.containers.clone();

        // Item0's own paragraph interior is [3,5) (bulletList-open(0->1),
        // listItem-open(1->2), para-open(2->3), "aa"(3->5), para-close
        // (5->6)), bracketed by from=2/to=6.
        let step = json!({
            "stepType": "replaceAround",
            "from": 2,
            "to": 6,
            "gapFrom": 3,
            "gapTo": 5,
            "insert": 1,
            "slice": {"content": [{"type":"heading","attrs":{"level":2}}]},
            "structure": true
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(
            outcome,
            StepOutcome::NeedsResync("setBlockType inside a container run")
        );

        assert_eq!(
            bridge.editor.text_content(0, bridge.editor.len()),
            before_text
        );
        let after_kinds: Vec<u8> = (0..bridge.editor.block_count())
            .map(|i| bridge.editor.block_kind(i))
            .collect();
        assert_eq!(after_kinds, before_kinds);
        assert_eq!(bridge.containers, before_containers);
        assert_eq!(verify(&bridge, &pm), vec![]);
    }

    // Settle-question fixture (Task 4 review / ledger note), grounded in
    // `tests/fixtures/09_enter_at_end_of_heading.json`'s real PM step:
    // real `Transform.split` at a heading's own end gives the trailing
    // piece a genuinely different type (`defaultBlockAt` -> paragraph),
    // not a second heading. The un-fixed `elide_last` rule (always
    // `original_kind`) would have produced kinds [H2, H2] here; see this
    // module's doc comment for the container-run-aware rule that fixes it.
    #[test]
    fn enter_at_end_of_heading_yields_trailing_paragraph_not_heading() {
        let pm = doc(json!([
            {"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Title"}]},
            {"type":"paragraph","content":[{"type":"text","text":"Body text"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        // PM 6 == right after "Title" (heading content.size == 5), the
        // exact `from`/`to` real PM emits for this split (see the fixture).
        let step = json!({
            "stepType": "replace",
            "from": 6,
            "to": 6,
            "slice": {
                "content": [
                    {"type":"heading","attrs":{"level":2}},
                    {"type":"paragraph"}
                ],
                "openStart": 1,
                "openEnd": 1
            }
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert!(bridge.editor.validate());
        assert_eq!(bridge.editor.block_count(), 3);
        let blocks = bridge.editor.blocks(0, 3);
        assert_eq!(blocks[0].text, "Title");
        assert_eq!(blocks[0].kind, block::H2);
        assert_eq!(blocks[1].text, "");
        assert_eq!(blocks[1].kind, PARAGRAPH, "trailing split of a heading must demote to paragraph, matching real PM");
        assert_eq!(blocks[2].text, "Body text");
        assert_eq!(blocks[2].kind, PARAGRAPH);

        let expected = doc(json!([
            {"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Title"}]},
            {"type":"paragraph","content":[]},
            {"type":"paragraph","content":[{"type":"text","text":"Body text"}]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // Defensive counterpart: unlike a bare heading, a paragraph inside a
    // blockquote (QUOTE kind, only ever produced via container-run
    // ancestry — see `handle_replace_around`'s doc comment) has NO genuine
    // PM node type of its own named "quote"; a plain (non-`atEnd`) interior
    // split's slice is indistinguishable in shape from a bare paragraph
    // split (`{"type":"paragraph",...}` shells, no `blockquote` wrapper —
    // the edit never touches the blockquote's own boundary). Trusting the
    // slice's own (ancestry-blind) classification here would silently
    // demote the new trailing block to plain PARAGRAPH, kicking it out of
    // the quote. The container-run gate must keep both halves QUOTE.
    #[test]
    fn enter_mid_blockquote_paragraph_preserves_quote_kind_on_both_sides() {
        let pm = doc(json!([
            {"type":"blockquote","content":[
                {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
            ]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert_eq!(
            bridge.containers,
            vec![ContainerRun {
                first_block: 0,
                last_block: 0,
                rekind: Rekind::Quote
            }]
        );
        // PM 5 == after "hel" (blockquote-open(0->1) + para-open(1->2) +
        // "hel"(2->5)): a plain mid-word split, not at the paragraph's own
        // end, so real PM's `typesAfter` is unset (same type both sides) —
        // both shells are bare `{"type":"paragraph",...}`, exactly the
        // "slice looks like it's declaring plain paragraph" shape this
        // module's doc comment describes.
        let step = json!({
            "stepType": "replace",
            "from": 5,
            "to": 5,
            "slice": {
                "content": [
                    {"type":"paragraph","content":[]},
                    {"type":"paragraph","content":[]}
                ],
                "openStart": 1,
                "openEnd": 1
            }
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert!(bridge.editor.validate());
        assert_eq!(bridge.editor.block_count(), 2);
        let blocks = bridge.editor.blocks(0, 2);
        assert_eq!(blocks[0].text, "hel");
        assert_eq!(blocks[1].text, "lo");
        assert_eq!(blocks[0].kind, block::QUOTE);
        assert_eq!(
            blocks[1].kind,
            block::QUOTE,
            "trailing split of a blockquote paragraph must stay QUOTE, not demote to plain paragraph"
        );
        assert_eq!(
            bridge.containers,
            vec![ContainerRun {
                first_block: 0,
                last_block: 1,
                rekind: Rekind::Quote
            }]
        );

        let expected = doc(json!([
            {"type":"blockquote","content":[
                {"type":"paragraph","content":[{"type":"text","text":"hel"}]},
                {"type":"paragraph","content":[{"type":"text","text":"lo"}]}
            ]}
        ]));
        assert_eq!(verify(&bridge, &expected), vec![]);
    }

    // ------------------------------------------------------------------
    // Task 6 (whole-branch review, final fix wave): `json_usize` no longer
    // silently coerces a malformed/out-of-range step position to `0` (or,
    // for `to`, lets `PosMap`'s own `Assoc::After` clamp absorb it); a
    // `needs_resync` latch blocks every `apply_step` call once any one has
    // returned `NeedsResync`; `Bridge`'s internal fields are read-only
    // outside this crate.
    // ------------------------------------------------------------------

    // The reviewer's exact probe: pre-fix, `from: -5` coerced to flat 0 and
    // `to: 99999` clamped (via `PosMap::pm_to_flat`'s `Assoc::After`) to
    // this one-paragraph doc's own flat end -- an empty slice over that
    // full range then deleted the entire document (its only block) and
    // still returned `Applied`. Every other variant here (missing field,
    // float, string) hits the same `json_usize` strictness from a
    // different angle. Each gets its own fresh `bridge` since the new
    // `needs_resync` latch (below) would otherwise mask the *specific*
    // `"malformed step position"` reason behind `"bridge awaiting resync"`
    // starting with the second iteration.
    #[test]
    fn malformed_replace_positions_need_resync_not_silent_corruption() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]}
        ]));
        let malformed = [
            json!({"stepType":"replace","from":-5,"to":99999,"slice":{}}), // the reviewer's own probe
            json!({"stepType":"replace","from":-1,"to":2,"slice":{"content":[{"type":"text","text":"x"}]}}),
            json!({"stepType":"replace","to":2,"slice":{"content":[{"type":"text","text":"x"}]}}), // "from" missing
            json!({"stepType":"replace","from":1.5,"to":2,"slice":{"content":[{"type":"text","text":"x"}]}}),
            json!({"stepType":"replace","from":"1","to":2,"slice":{"content":[{"type":"text","text":"x"}]}}),
        ];
        for step in malformed {
            let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
            let before = bridge.editor.text_content(0, bridge.editor.len());
            let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
            assert_eq!(
                outcome,
                StepOutcome::NeedsResync("malformed step position"),
                "step {step:?} must be rejected before any mutation"
            );
            assert_eq!(
                bridge.editor.text_content(0, bridge.editor.len()),
                before,
                "NeedsResync must never mutate the doc (step {step:?})"
            );
        }
    }

    // The `to: 99999` half of the probe in isolation, with an otherwise
    // well-formed `from`/slice: a syntactically valid (non-negative
    // integer) position that simply exceeds this document's own PM size
    // (`PosMap::pm_len`) must be rejected outright, not resolved via
    // `pm_to_flat`'s `Assoc::After` clamp -- that clamp is for legitimate
    // queries landing inside an approximated span, not for absorbing a
    // step whose claimed range was never in this document at all.
    #[test]
    fn replace_position_beyond_document_end_needs_resync() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let before = bridge.editor.text_content(0, bridge.editor.len());
        // This doc's own PM size is 4 (open + "aa" + close); 99999 is
        // nowhere close.
        let step = json!({
            "stepType": "replace", "from": 0, "to": 99999,
            "slice": {"content": [{"type":"text","text":"x"}]}
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::NeedsResync("malformed step position"));
        assert_eq!(bridge.editor.text_content(0, bridge.editor.len()), before);
    }

    // Symmetric confirmation that a position at the document's own real PM
    // boundary is legitimate, not "out of range" -- the guard above rejects
    // positions *beyond* the doc, not positions *at* its edge.
    #[test]
    fn replace_position_at_content_end_boundary_is_not_out_of_range() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"aa"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        // PM 3 == right after "aa"'s own text (open costs 1, "aa" costs 2).
        let step = json!({
            "stepType": "replace", "from": 3, "to": 3,
            "slice": {"content": [{"type":"text","text":"x"}]}
        });
        let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
        assert_eq!(outcome, StepOutcome::Applied);
        assert_eq!(bridge.editor.blocks(0, 1)[0].text, "aax");
    }

    // Same strictness for `addMark`/`removeMark`'s own `from`/`to`.
    #[test]
    fn mark_step_rejects_malformed_or_out_of_range_position_fields() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let malformed = [
            json!({"stepType":"addMark","from":-1,"to":3,"mark":{"type":"bold"}}),
            json!({"stepType":"addMark","to":3,"mark":{"type":"bold"}}), // "from" missing
            json!({"stepType":"addMark","from":1.5,"to":3,"mark":{"type":"bold"}}),
            json!({"stepType":"addMark","from":"1","to":3,"mark":{"type":"bold"}}),
            json!({"stepType":"addMark","from":0,"to":9999,"mark":{"type":"bold"}}), // out of range
        ];
        for step in malformed {
            let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
            let before = bridge.editor.text_content(0, bridge.editor.len());
            let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
            assert_eq!(
                outcome,
                StepOutcome::NeedsResync("malformed step position"),
                "step {step:?} must be rejected before any mutation"
            );
            assert_eq!(bridge.editor.text_content(0, bridge.editor.len()), before);
        }
    }

    // Same strictness for `replaceAround`'s four position fields
    // (`from`/`to`/`gapFrom`/`gapTo`) -- checked before `recognize_set_
    // block_type`'s own shape test ever runs, so a malformed position gets
    // its own distinct `"malformed step position"` reason rather than
    // being folded into that function's generic "doesn't match the shape"
    // `NeedsResync("unrecognized replaceAround shape")`.
    #[test]
    fn replace_around_rejects_malformed_or_out_of_range_position_fields() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let heading_slice = || json!({"content": [{"type":"heading","attrs":{"level":2}}]});
        let malformed = [
            json!({"stepType":"replaceAround","from":-1,"to":7,"gapFrom":1,"gapTo":6,"insert":1,"structure":true,"slice":heading_slice()}),
            json!({"stepType":"replaceAround","to":7,"gapFrom":1,"gapTo":6,"insert":1,"structure":true,"slice":heading_slice()}), // "from" missing
            json!({"stepType":"replaceAround","from":0,"to":7,"gapFrom":1.5,"gapTo":6,"insert":1,"structure":true,"slice":heading_slice()}),
            json!({"stepType":"replaceAround","from":0,"to":7,"gapFrom":1,"gapTo":"6","insert":1,"structure":true,"slice":heading_slice()}),
            json!({"stepType":"replaceAround","from":0,"to":99999,"gapFrom":1,"gapTo":6,"insert":1,"structure":true,"slice":heading_slice()}), // out of range
        ];
        for step in malformed {
            let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
            let before = bridge.editor.text_content(0, bridge.editor.len());
            let outcome = apply_step(&mut bridge, &step, 1, 2000).unwrap();
            assert_eq!(
                outcome,
                StepOutcome::NeedsResync("malformed step position"),
                "step {step:?} must be rejected before any mutation"
            );
            assert_eq!(bridge.editor.text_content(0, bridge.editor.len()), before);
            assert_eq!(bridge.editor.block_kind(0), PARAGRAPH);
        }
    }

    // Requirement 2: once `apply_step` returns *any* `NeedsResync`, the
    // `needs_resync` latch blocks every further call -- even an otherwise
    // well-formed, in-range one -- until `resync` clears it. Pre-latch,
    // review-probed: a caller that "ignored" a `NeedsResync` (never
    // resynced) and kept sending steps could have a later, otherwise-valid
    // step silently misapplied against a stale `posmap`/`containers`
    // (computed for a document shape the shadow was never told about),
    // diverging from the real doc with no error at all.
    #[test]
    fn needs_resync_latch_blocks_further_steps_until_resync() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert!(!bridge.needs_resync());

        // wrapIn(blockquote): a real `replaceAround` shape this crate never
        // recognizes natively (see `replace_around_wrap_in_blockquote_
        // shape_needs_resync` above) -- first NeedsResync, sets the latch.
        let wrap_in = json!({
            "stepType": "replaceAround",
            "from": 0, "to": 7, "gapFrom": 0, "gapTo": 7,
            "insert": 1, "structure": true,
            "slice": {"content": [{"type":"blockquote"}]}
        });
        let outcome1 = apply_step(&mut bridge, &wrap_in, 1, 2000).unwrap();
        assert_eq!(
            outcome1,
            StepOutcome::NeedsResync("unrecognized replaceAround shape")
        );
        assert!(bridge.needs_resync());

        // A perfectly well-formed, in-range typing step next -- pre-latch
        // this was the silent-divergence hazard; now the latch alone
        // blocks it, before dispatch to `handle_replace` ever runs.
        let typing = json!({
            "stepType": "replace", "from": 1, "to": 1,
            "slice": {"content": [{"type":"text","text":"X"}]}
        });
        let outcome2 = apply_step(&mut bridge, &typing, 1, 3000).unwrap();
        assert_eq!(
            outcome2,
            StepOutcome::NeedsResync("bridge awaiting resync")
        );
        assert_eq!(
            bridge.editor.text_content(0, bridge.editor.len()),
            "hello",
            "the latch must block the typing step's mutation entirely"
        );

        // `resync` clears the latch; native steps work again.
        resync(&mut bridge, &pm, 2, 4000).unwrap();
        assert!(!bridge.needs_resync());
        let outcome3 = apply_step(&mut bridge, &typing, 1, 5000).unwrap();
        assert_eq!(outcome3, StepOutcome::Applied);
        assert!(!bridge.needs_resync());
        assert_eq!(bridge.editor.blocks(0, 1)[0].text, "Xhello");
    }

    // Contract-test gap (a) from the review's gap list: before the latch
    // above existed, "ignoring" a `NeedsResync` and continuing to apply
    // steps could silently diverge the shadow from the real doc --
    // catchable only via an explicit `verify()` call nothing forces a
    // caller to make. With the latch, that whole scenario is no longer
    // constructible through `apply_step` at all, for *any* step shape, once
    // one `NeedsResync` has been seen: this is the same contract as the
    // test above, general-formed with a different pair of step shapes
    // (an unsupported step type, then a mark step) and closing on `verify`
    // staying clean rather than on the editor's raw text.
    #[test]
    fn ignored_needs_resync_can_no_longer_reach_apply_step_at_all() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]},
            {"type":"paragraph","content":[{"type":"text","text":"world"}]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();

        // First: an unsupported step type -- NeedsResync, latch set.
        let unsupported = json!({"stepType": "attr", "attr": "level", "value": 2});
        assert_eq!(
            apply_step(&mut bridge, &unsupported, 1, 2000).unwrap(),
            StepOutcome::NeedsResync("unsupported step type")
        );
        assert!(bridge.needs_resync());

        // "Ignore" it: apply a mark step next -- exactly the kind of step
        // that would have run natively (and silently) before this fix.
        let mark_step = json!({
            "stepType": "addMark", "from": 1, "to": 6, "mark": {"type": "bold"}
        });
        let outcome = apply_step(&mut bridge, &mark_step, 1, 3000).unwrap();
        assert_eq!(outcome, StepOutcome::NeedsResync("bridge awaiting resync"));

        // Because nothing ran, the shadow is still exactly the freshly
        // imported doc -- verify against it stays clean. The only way
        // `verify` can see a divergence now is a caller failing to resync
        // before comparing against a *changed* real doc, never because
        // `apply_step` let a stale step corrupt the shadow.
        assert_eq!(verify(&bridge, &pm), vec![]);
    }

    // Contract-test gap (b): a mark step's own doc comment claims it "never
    // moves a sentinel, so posmap/containers are left untouched" -- assert
    // that literally, comparing both before and after by value.
    #[test]
    fn mark_step_leaves_posmap_and_containers_byte_identical() {
        let item = |t: &str| json!({"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":t}]}]});
        let pm = doc(json!([
            {"type":"bulletList","content":[item("aa"), item("bb")]}
        ]));
        let (mut bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        let posmap_before = bridge.posmap().clone();
        let containers_before = bridge.containers().to_vec();

        // addMark bold over the first item's "aa".
        let step = json!({
            "stepType": "addMark", "from": 2, "to": 4, "mark": {"type": "bold"}
        });
        assert_eq!(
            apply_step(&mut bridge, &step, 1, 2000).unwrap(),
            StepOutcome::Applied
        );

        assert_eq!(
            bridge.posmap(),
            &posmap_before,
            "a mark step must never move a PosMap anchor"
        );
        assert_eq!(
            bridge.containers(),
            containers_before.as_slice(),
            "a mark step must never touch container runs"
        );
    }
}
