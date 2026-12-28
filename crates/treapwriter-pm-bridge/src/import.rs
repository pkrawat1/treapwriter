//! Importer: walks ProseMirror doc JSON and builds an equivalent
//! treapwriter-core document (a "shadow"), attributing all imported text/marks
//! to a caller-supplied author. See
//! `docs/superpowers/specs/2026-07-30-pm-bridge-design.md` §Importer and
//! the schema mapping table in `schema_map.rs`.
//!
//! Import is a two-pass process: [`build_plan`] walks the PM JSON tree
//! (pure — no `Editor` calls) into a flat `Vec<PlanNode>` plus container
//! runs and an [`ImportReport`]; [`realize`] then replays that plan through
//! `Editor`'s public API. Splitting it this way lets [`crate::verify`] reuse
//! the exact same JSON-walking/flattening logic to build its "expected"
//! side without touching an `Editor` at all.

use serde_json::Value;

use treapwriter_core::block;
use treapwriter_core::marks::Marks;
use treapwriter_core::Editor;

use crate::posmap::PosMap;
use crate::schema_map::{classify_node, map_mark, NodeCategory, Rekind, PLACEHOLDER};

/// Errors from [`import_doc`]. Two cases: a malformed root node
/// (`InvalidDoc`) and an `author` id that doesn't fit `treapwriter_core`'s
/// `AuthorId = u16` (`AuthorOutOfRange`). The rest of the walk is
/// deliberately infallible (unknown/missing shapes degrade to best-effort
/// defaults + an [`ImportReport`] entry, mirroring treapwriter-core's own
/// "coerce, never reject mid-collab" philosophy — see `schema.rs::coerce`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeError {
    InvalidDoc(String),
    /// The `author` passed to [`import_doc`] exceeds `u16::MAX`, the range
    /// `treapwriter_core::Editor`'s `AuthorId` can represent. Rejected rather
    /// than silently wrapped: wrapping would misattribute imported content
    /// to the wrong author id, a mistake no downstream check could catch.
    AuthorOutOfRange(u32),
}

impl std::fmt::Display for BridgeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            BridgeError::InvalidDoc(msg) => write!(f, "invalid PM doc JSON: {msg}"),
            BridgeError::AuthorOutOfRange(author) => {
                write!(f, "author id {author} exceeds u16::MAX")
            }
        }
    }
}

impl std::error::Error for BridgeError {}

/// The shadow document plus the side structure `blocks()` alone can't
/// reconstruct: `posmap` translates PM JSON positions to/from this editor's
/// flat positions (see `crate::posmap`); `containers` records list/quote
/// run structure (below).
///
/// `posmap`/`containers`/`lossy_cells`/`needs_resync` are `pub(crate)`, not
/// `pub`: they're load-bearing invariants this crate alone keeps in
/// lockstep with `editor` (every legitimate transition goes through
/// `import_doc`/`resync`/`crate::steps::apply_step`'s own rebuild logic,
/// never a hand-edit), not configuration a caller should reach in and
/// mutate directly — see the read-only accessors below. `editor` itself
/// stays `pub`: reading attribution/content off it is this crate's whole
/// product.
pub struct Bridge {
    pub editor: Editor,
    pub(crate) posmap: PosMap,
    pub(crate) containers: Vec<ContainerRun>,
    /// True when import recorded any [`ImportReport::lossy`] entry (a
    /// table cell whose content was anything other than exactly one plain
    /// paragraph). `crate::steps::apply_step` gates on this: `recompute_posmap`'s
    /// post-step rebuild can't recover a lossy cell's true PM cost (see
    /// that function's doc comment), so once this is set no native step
    /// can be trusted not to silently drift `posmap` for whatever step
    /// comes next — every one is routed to `NeedsResync` instead, before
    /// any mutation.
    pub(crate) lossy_cells: bool,
    /// True once `crate::steps::apply_step` has returned `StepOutcome::
    /// NeedsResync` for any reason at all, until the next successful
    /// `resync`. Mirrors `lossy_cells`'s gate but is set dynamically
    /// (rather than only at import time): a caller that "skips" a
    /// `NeedsResync` and keeps sending steps — instead of resyncing first,
    /// as every `NeedsResync` requires — must never have a later,
    /// otherwise well-formed step silently misapplied against a `posmap`/
    /// `containers` pair that's now stale relative to the real document
    /// (the exact shape the structural change behind the *first*
    /// `NeedsResync` invalidated). Once set, every `apply_step` call
    /// short-circuits to `NeedsResync("bridge awaiting resync")` before
    /// any dispatch; a successful `resync` clears it as a side effect of
    /// replacing this whole struct with a freshly imported one (see
    /// `crate::resync::resync`), with no special-casing needed there.
    pub(crate) needs_resync: bool,
}

impl Bridge {
    /// Read-only view of the PM<->flat position map — see `crate::posmap`.
    pub fn posmap(&self) -> &PosMap {
        &self.posmap
    }

    /// Read-only view of the current list/quote container runs — see
    /// [`ContainerRun`].
    pub fn containers(&self) -> &[ContainerRun] {
        &self.containers
    }

    /// True when the imported doc had any lossy table cell — see this
    /// struct's `lossy_cells` field doc comment for what that gates.
    pub fn lossy_cells(&self) -> bool {
        self.lossy_cells
    }

    /// True when this bridge is latched awaiting a `resync` call — see
    /// this struct's `needs_resync` field doc comment.
    pub fn needs_resync(&self) -> bool {
        self.needs_resync
    }
}

/// One run of consecutive blocks re-kinded by the same transparent PM
/// container — the flat doc alone can't tell "one list of 3 items" from
/// "3 adjacent lists of 1"; this does. `first_block`/`last_block` are block
/// *indices* (as in `Editor::block_at`/`blocks()`), inclusive.
///
/// These index the *raw*, unfiltered `Editor::blocks()` sequence — unlike
/// `crate::verify::Divergence`'s `block` field, which indexes the
/// *filtered*, PM-comparable sequence (TABLE/ROW wrappers and CELL-duplicate
/// paragraphs skipped; see that enum's doc comment). The two spaces only
/// coincide when the document has no tables — don't compare them directly.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContainerRun {
    pub first_block: usize,
    pub last_block: usize,
    pub rekind: Rekind,
}

/// What the importer had to approximate: marks it dropped (unmapped PM mark
/// type names, one entry per occurrence), node types it didn't recognize
/// (one entry per occurrence, block-level or inline), and table-cell
/// content that got flattened without preserving its original structure.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ImportReport {
    pub dropped_marks: Vec<String>,
    pub unknown_nodes: Vec<String>,
    /// One descriptive entry per table cell whose content was anything
    /// other than exactly one plain paragraph (multiple paragraphs, zero,
    /// or some other node type). The cell is still imported via
    /// concatenation — v1 behavior unchanged, see [`handle_table`] — but
    /// the cell's internal block structure is lost, and unlike
    /// `dropped_marks`/`unknown_nodes` this shape is otherwise invisible:
    /// `verify()` can't catch it because both the "expected" and "got"
    /// sides of that comparison are derived from the same plan. This is a
    /// *text*-fidelity limitation only — the cell's PM position cost is
    /// still charged exactly regardless (see `PlanCtx::push_table`), so a
    /// `lossy` entry never implies drift in `PosMap` positions at or after
    /// the cell.
    pub lossy: Vec<String>,
}

/// One planned unit of the flat document, in document order. Transparent
/// containers (`doc`/list/quote) never appear here — they're inlined into
/// this same flat sequence by [`walk_block_sequence`]; only `Leaf` (a
/// paragraph/heading/codeBlock/unknown-block-level node, flattened to its
/// own text+marks) and `Table` (which realizes to many `Editor` blocks at
/// once) do.
#[derive(Debug, Clone)]
pub(crate) enum PlanNode {
    Leaf {
        kind: u8,
        text: String,
        /// `(start, end, mask)` in UTF-16 units local to `text`.
        mark_runs: Vec<(usize, usize, u8)>,
    },
    Table {
        rows: usize,
        cols: usize,
        /// Row-major, `rows * cols` entries.
        cells: Vec<CellPlan>,
    },
}

#[derive(Debug, Clone)]
pub(crate) struct CellPlan {
    pub(crate) text: String,
    pub(crate) mark_runs: Vec<(usize, usize, u8)>,
    /// True PM position cost of this cell's own `content` array (see
    /// [`pm_nodes_cost`]) — equals `2 + text`'s UTF-16 length for the
    /// common single-plain-paragraph case, but exceeds it whenever the
    /// cell held anything else (extra paragraphs, a non-paragraph child, or
    /// deeper nesting): `handle_table` already concatenates all of that
    /// into one `text` run (v1's accepted lossy behavior, unchanged by
    /// this), but the PM side must still charge the source's real cost so
    /// every anchor at and after this cell's close stays exact — see
    /// [`PlanCtx::push_table`].
    pub(crate) pm_content_cost: usize,
}

/// One flattened, comparable content block: `(kind, text, mark_runs)` where
/// `mark_runs` is `(start, end, mask)` triples in UTF-16 units local to
/// `text`. Shared shape between [`flatten_plan`] (PM JSON side) and
/// `crate::verify`'s `flatten_blocks` (`Editor::blocks()` side) so the two
/// are directly comparable.
pub(crate) type FlatBlock = (u8, String, Vec<(usize, usize, u8)>);

/// Output of the pure PM-JSON walk: [`import_doc`] uses all four fields;
/// [`crate::verify::verify`] only needs `plan` (via [`flatten_plan`]).
pub(crate) struct PlanResult {
    pub(crate) plan: Vec<PlanNode>,
    pub(crate) containers: Vec<ContainerRun>,
    pub(crate) report: ImportReport,
    /// Raw `(pm_pos, flat_pos)` anchor list, in walk order — handed to
    /// [`PosMap::new`] by [`import_doc`]. See `crate::posmap`.
    pub(crate) anchors: Vec<(usize, usize)>,
}

/// Tracks block-creation order, the active re-kind run, and the running
/// PM/flat anchor walk (see `crate::posmap`) while walking.
///
/// `pub(crate)` (struct + `plan` field only): `crate::steps` reuses
/// [`walk_block_sequence`] to flatten a `replace` step's slice content with
/// the exact same classifier/flattening logic import uses for a whole doc
/// (see that module's doc comment), starting from a fresh
/// `PlanCtx::default()` and reading back only `ctx.plan` — the position/
/// container-run bookkeeping in the other fields is meaningless for a
/// slice walked in isolation (it isn't anchored to any real document
/// position), so those fields stay private and are simply discarded by
/// that caller.
#[derive(Default)]
pub(crate) struct PlanCtx {
    pub(crate) plan: Vec<PlanNode>,
    containers: Vec<ContainerRun>,
    next_block_idx: usize,
    current_run: Option<(Rekind, usize, usize)>,
    /// Running PM position (Global Constraints cost model: `doc`'s own
    /// boundary uncounted — never touched here since nothing in this walk
    /// represents `doc` itself; every other non-leaf costs +1 to enter/+1
    /// to leave; text costs its UTF-16 length; leaf atoms cost 1, already
    /// folded into a leaf's flattened `text` length by
    /// [`flatten_inline`]'s `PLACEHOLDER` substitution).
    pm_pos: usize,
    /// Running flat position (schema mapping cost table: a block's open/
    /// close sentinel pair costs +1/+1, same as its PM enter/leave; a
    /// transparent container costs 0; text/atoms are unit-compatible with
    /// their PM cost, so a leaf's whole span keeps one constant `flat - pm`
    /// offset — see `crate::posmap`'s module doc comment).
    flat_pos: usize,
    /// One `(pm_pos, flat_pos)` per node boundary crossed so far, in walk
    /// (hence `pm`) order. Handed to [`PosMap::new`] once the walk finishes.
    anchors: Vec<(usize, usize)>,
}

impl PlanCtx {
    fn push_anchor(&mut self) {
        self.anchors.push((self.pm_pos, self.flat_pos));
    }

    /// Crosses a transparent container's boundary (`bulletList`/
    /// `orderedList`/`listItem`/`blockquote` open or close): PM +1, flat
    /// unchanged.
    fn enter_or_leave_transparent(&mut self) {
        self.pm_pos += 1;
        self.push_anchor();
    }

    fn push_leaf(&mut self, kind: u8, text: String, mark_runs: Vec<(usize, usize, u8)>) {
        let idx = self.next_block_idx;
        self.next_block_idx += 1;
        self.record_run(idx, rekind_of_kind(kind));

        // Enter (open sentinel): PM +1, flat +1.
        self.pm_pos += 1;
        self.flat_pos += 1;
        self.push_anchor();
        // Content: unit-compatible in both spaces (inline atoms already
        // folded into `text` as one PLACEHOLDER unit each).
        let content_len = text.encode_utf16().count();
        self.pm_pos += content_len;
        self.flat_pos += content_len;
        self.push_anchor();
        // Leave (close sentinel): PM +1, flat +1.
        self.pm_pos += 1;
        self.flat_pos += 1;
        self.push_anchor();

        self.plan.push(PlanNode::Leaf {
            kind,
            text,
            mark_runs,
        });
    }

    /// A table contributes `1 (TABLE) + rows (ROW) + 2*rows*cols (CELL +
    /// its inner PARAGRAPH each)` block indices — see
    /// `Editor::insert_table`'s doc comment for that exact shape. None of
    /// them participate in a bullet/ordered/quote run (a table is never a
    /// re-kind target), so this just closes whatever run was active.
    ///
    /// Anchor walk mirrors that same layout exactly, row-major: TABLE
    /// enter, then per row (ROW enter, then per cell: CELL enter, a
    /// synthetic single PARAGRAPH enter/content/leave — `insert_table`
    /// always creates exactly one, even for an already-lossy multi-
    /// paragraph cell (see `handle_table`'s own concatenation) — CELL
    /// leave, ROW leave), TABLE leave.
    ///
    /// A lossy cell's *flat* interior is always exactly this one synthetic
    /// paragraph (`2 + text.len()`) — `insert_table` never creates more
    /// than one. Its *PM* interior charges more than that whenever
    /// `CellPlan::pm_content_cost` (the cell's true recursive cost, see
    /// [`pm_nodes_cost`]) exceeds the one-paragraph assumption: the excess
    /// is charged as that many dedicated (PM+1, flat+0) anchor steps, right
    /// after the synthetic paragraph closes — the same idiom
    /// [`PlanCtx::enter_or_leave_transparent`] uses for a transparent
    /// container's boundary, and for the same reason: a single
    /// interpolation interval must keep equal PM/flat width for `lookup`'s
    /// unit-slope arithmetic to stay exact (see `posmap`'s module doc
    /// comment) — lumping the excess into one of the wider steps above
    /// instead would desync the round-trip property for any query landing
    /// inside it. This keeps every anchor from the cell's close onward
    /// exact, even though the cell's own interior positions stay
    /// best-effort (consistent with `ImportReport::lossy`).
    fn push_table(&mut self, rows: usize, cols: usize, cells: Vec<CellPlan>) {
        self.flush_run();

        self.pm_pos += 1;
        self.flat_pos += 1;
        self.push_anchor(); // TABLE enter
        for r in 0..rows {
            self.pm_pos += 1;
            self.flat_pos += 1;
            self.push_anchor(); // ROW enter
            for c in 0..cols {
                self.pm_pos += 1;
                self.flat_pos += 1;
                self.push_anchor(); // CELL enter
                self.pm_pos += 1;
                self.flat_pos += 1;
                self.push_anchor(); // synthetic PARAGRAPH enter
                let cell = cells.get(r * cols + c);
                let len = cell.map(|cp| cp.text.encode_utf16().count()).unwrap_or(0);
                self.pm_pos += len;
                self.flat_pos += len;
                self.push_anchor(); // end of cell text
                self.pm_pos += 1;
                self.flat_pos += 1;
                self.push_anchor(); // synthetic PARAGRAPH leave
                // Charge whatever this cell's true PM cost exceeds the
                // one-synthetic-paragraph assumption above (zero for the
                // common case: `assumed_pm_cost` already matches
                // `pm_content_cost` exactly then, so no extra anchors).
                let assumed_pm_cost = 2 + len;
                let true_pm_cost = cell
                    .map(|cp| cp.pm_content_cost)
                    .unwrap_or(0)
                    .max(assumed_pm_cost);
                for _ in 0..(true_pm_cost - assumed_pm_cost) {
                    self.pm_pos += 1;
                    self.push_anchor(); // extra lossy-cell PM cost, no flat counterpart
                }
                self.pm_pos += 1;
                self.flat_pos += 1;
                self.push_anchor(); // CELL leave
            }
            self.pm_pos += 1;
            self.flat_pos += 1;
            self.push_anchor(); // ROW leave
        }
        self.pm_pos += 1;
        self.flat_pos += 1;
        self.push_anchor(); // TABLE leave

        self.next_block_idx += 1 + rows + 2 * rows * cols;
        self.plan.push(PlanNode::Table { rows, cols, cells });
    }

    fn record_run(&mut self, idx: usize, rekind: Rekind) {
        let extends =
            matches!(&self.current_run, Some((r, _, _)) if *r == rekind && rekind != Rekind::None);
        if extends {
            if let Some(run) = self.current_run.as_mut() {
                run.2 = idx;
            }
        } else {
            self.flush_run();
            if rekind != Rekind::None {
                self.current_run = Some((rekind, idx, idx));
            }
        }
    }

    fn flush_run(&mut self) {
        if let Some((rekind, first_block, last_block)) = self.current_run.take() {
            self.containers.push(ContainerRun {
                first_block,
                last_block,
                rekind,
            });
        }
    }
}

/// classify_node's `Block(kind)` category only tells us the *kind*; a
/// container run needs to know whether that kind is itself a re-kind
/// target. Safe to derive from `kind` alone (rather than re-deriving
/// "what's the nearest re-kinding ancestor" ourselves): `classify_node`
/// only ever produces `QUOTE`/`BULLET`/`ORDERED` via exactly this
/// ancestry-driven re-kinding, never any other way.
///
/// `pub(crate)`: `crate::steps` reuses this to recompute `Bridge::containers`
/// from a block's *current* kind after a native step, rather than only ever
/// deriving it from a JSON walk (see that module's doc comment for why
/// kind-based regrouping is exact, not approximate, for the step vocabulary
/// this crate natively applies).
pub(crate) fn rekind_of_kind(kind: u8) -> Rekind {
    if kind == block::BULLET {
        Rekind::Bullet
    } else if kind == block::ORDERED {
        Rekind::Ordered
    } else if kind == block::QUOTE {
        Rekind::Quote
    } else {
        Rekind::None
    }
}

/// PM node type names this bridge's kit subset recognizes (schema_map's
/// match arms). Anything else is imported best-effort and recorded in
/// [`ImportReport::unknown_nodes`].
pub(crate) fn is_known_type(type_name: &str) -> bool {
    matches!(
        type_name,
        "doc" | "paragraph"
            | "heading"
            | "codeBlock"
            | "table"
            | "tableRow"
            | "tableCell"
            | "tableHeader"
            | "bulletList"
            | "orderedList"
            | "listItem"
            | "blockquote"
            | "text"
            | "image"
            | "math"
            | "hardBreak"
    )
}

/// Flattens a PM inline `content` array (the children of a
/// paragraph/heading/codeBlock/table-cell-paragraph) into one text string
/// plus mark runs. Unknown marks are dropped (never an error) and recorded;
/// unknown inline node types still contribute one [`PLACEHOLDER`] unit so
/// position math stays consistent, and are also recorded.
pub(crate) fn flatten_inline(
    nodes: &[Value],
    report: &mut ImportReport,
) -> (String, Vec<(usize, usize, u8)>) {
    let mut text = String::new();
    let mut runs: Vec<(usize, usize, u8)> = Vec::new();
    for node in nodes {
        let type_name = node.get("type").and_then(Value::as_str).unwrap_or("");
        if type_name == "text" {
            let piece = node.get("text").and_then(Value::as_str).unwrap_or("");
            let start = text.encode_utf16().count();
            text.push_str(piece);
            let end = text.encode_utf16().count();
            let mut mask = 0u8;
            if let Some(marks) = node.get("marks").and_then(Value::as_array) {
                for m in marks {
                    let mtype = m.get("type").and_then(Value::as_str).unwrap_or("");
                    match map_mark(mtype) {
                        Some(bit) => mask |= bit,
                        None => report.dropped_marks.push(mtype.to_string()),
                    }
                }
            }
            if mask != 0 && end > start {
                runs.push((start, end, mask));
            }
        } else {
            if !is_known_type(type_name) {
                report.unknown_nodes.push(type_name.to_string());
            }
            text.push(PLACEHOLDER);
        }
    }
    (text, runs)
}

/// True PM position cost of a `content` array (the direct children of some
/// node) under the Global Constraints model this module's `PlanCtx` already
/// implements for its own walk (see `PlanCtx::pm_pos`'s field doc comment):
/// text costs its UTF-16 length; a leaf atom (no children — `image`/`math`/
/// `hardBreak`, or any other childless node) costs 1; anything else — a
/// recognized container/block type, *or* an unrecognized node that does
/// carry a `content` array — costs `2 + pm_nodes_cost` of its own children
/// (its own open/close, matching a real PM node's `nodeSize`). A known
/// container/block type still costs `2 + ...` even when its own `content`
/// key is entirely omitted ([`pm_node_cost`] checks the type name, not just
/// "has a `content` array" — PM's own JSON serializer,
/// `Node.prototype.toJSON`, drops a childless node's `content` key rather
/// than writing `[]`).
///
/// Used only by [`handle_table`] to charge a lossy cell's *true* PM cost:
/// `flatten_inline` (used for the cell's reconstructed *text*) treats every
/// non-text child as exactly one [`PLACEHOLDER`] unit — a fine
/// approximation for text, but it silently discards a nested container's
/// own weight (an extra paragraph, or a `blockquote`/`bulletList` child,
/// costs far more than 1 placeholder unit), so a lossy cell's *position*
/// cost can't be derived from its flattened text length alone. This walk
/// recurses through whatever `handle_table`'s lossy branch actually
/// accepts — any block-level child, not only `paragraph` — since that
/// branch never restricts the child's type, only whether there's exactly
/// one of them.
///
/// Deliberately a separate implementation from `posmap`'s test-only
/// `pm_doc_size` oracle (same cost model, independently written): see that
/// function's own doc comment for why sharing an implementation would turn
/// its property-test check into a tautology.
fn pm_nodes_cost(nodes: &[Value]) -> usize {
    nodes.iter().map(pm_node_cost).sum()
}

fn pm_node_cost(node: &Value) -> usize {
    let type_name = node.get("type").and_then(Value::as_str).unwrap_or("");
    if type_name == "text" {
        let text = node.get("text").and_then(Value::as_str).unwrap_or("");
        return text.encode_utf16().count();
    }
    let is_known_nonleaf = matches!(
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
    );
    match node.get("content").and_then(Value::as_array) {
        Some(children) => 2 + pm_nodes_cost(children),
        None if is_known_nonleaf => 2,
        None => 1,
    }
}

/// Handles a `table` node directly (bypassing the generic block/transparent
/// dispatch in [`walk_one`]): gathers `tableRow` -> `tableCell`/`tableHeader`
/// -> paragraph-like content into row-major [`CellPlan`]s. Kit-subset scope:
/// each cell's content is flattened as plain inline text (concatenating
/// multiple paragraph children, if any) — a cell holding a heading/list is
/// out of scope for v1 (`insert_table` always gives each cell one plain
/// PARAGRAPH; see the report for this limitation) — though whatever shape
/// the cell held, its PM position cost is still charged exactly (see
/// [`pm_nodes_cost`]), so this text-level limitation never desyncs
/// downstream positions.
fn handle_table(table_node: &Value, ctx: &mut PlanCtx, report: &mut ImportReport) {
    // The TABLE block itself will land here (before any of this table's
    // blocks are counted) — captured up front so lossy-cell block indices
    // below can be computed without re-deriving `push_table`'s layout math.
    let table_block_start = ctx.next_block_idx;
    let rows_json: Vec<Value> = table_node
        .get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let rows = rows_json.len();
    let mut cols = 0usize;
    let mut cells: Vec<CellPlan> = Vec::new();
    // (row, col, paragraph count) per cell whose content isn't exactly one
    // plain paragraph. Resolving these to block indices needs the table's
    // final `cols` (the max across all rows), so it's deferred until after
    // the loop below rather than computed inline.
    let mut lossy_cells: Vec<(usize, usize, usize)> = Vec::new();
    for (r, row) in rows_json.iter().enumerate() {
        let cells_json: Vec<Value> = row
            .get("content")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        cols = cols.max(cells_json.len());
        for (c, cell) in cells_json.iter().enumerate() {
            let cell_type = cell.get("type").and_then(Value::as_str).unwrap_or("");
            if !is_known_type(cell_type) {
                report.unknown_nodes.push(cell_type.to_string());
            }
            let cell_children: Vec<Value> = cell
                .get("content")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let is_plain_paragraph = cell_children.len() == 1
                && cell_children[0].get("type").and_then(Value::as_str) == Some("paragraph");
            if !is_plain_paragraph {
                lossy_cells.push((r, c, cell_children.len()));
            }
            let mut text = String::new();
            let mut mark_runs: Vec<(usize, usize, u8)> = Vec::new();
            for child in &cell_children {
                let inline: Vec<Value> = child
                    .get("content")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let (t, mr) = flatten_inline(&inline, report);
                let offset = text.encode_utf16().count();
                for (s, e, m) in mr {
                    mark_runs.push((s + offset, e + offset, m));
                }
                text.push_str(&t);
            }
            // True PM cost of this cell's `content` array (see
            // `pm_nodes_cost`) — matches `2 + text`'s length exactly for
            // the common single-plain-paragraph case; exceeds it whenever
            // the cell is lossy (review finding: `push_table` must charge
            // this, not just assume one paragraph, or every anchor after
            // the cell's close under-counts).
            let pm_content_cost = pm_nodes_cost(&cell_children);
            cells.push(CellPlan {
                text,
                mark_runs,
                pm_content_cost,
            });
        }
    }
    // Mirrors push_table's own layout: TABLE, then per row ROW + per cell
    // (CELL, PARAGRAPH) — so cell (r, c)'s CELL block sits at
    // `table_block_start + 2 + r*(1 + 2*cols) + 2*c` (the `+2` skips this
    // table's own TABLE and that row's ROW block; each earlier cell in the
    // row contributes 2 blocks, each earlier row `1 + 2*cols`).
    for (r, c, paragraph_count) in lossy_cells {
        let block_index = table_block_start + 2 + r * (1 + 2 * cols) + 2 * c;
        report.lossy.push(format!(
            "table cell with {paragraph_count} paragraphs flattened at block index {block_index}"
        ));
    }
    ctx.push_table(rows, cols, cells);
}

/// Walks a sequence of block-level PM nodes (the `content` array of `doc`,
/// `listItem`, `blockquote`, or a list itself) in document order.
///
/// `pub(crate)`: `crate::steps` calls this directly on a `replace` step's
/// slice `content` array (itself exactly such a sequence — see
/// [`PlanCtx`]'s doc comment for why reusing it here is safe).
pub(crate) fn walk_block_sequence(
    nodes: &[Value],
    ancestry: &mut Vec<String>,
    ctx: &mut PlanCtx,
    report: &mut ImportReport,
) {
    for node in nodes {
        walk_one(node, ancestry, ctx, report);
    }
}

fn walk_one(node: &Value, ancestry: &mut Vec<String>, ctx: &mut PlanCtx, report: &mut ImportReport) {
    let type_name = node
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let attrs = node.get("attrs").cloned().unwrap_or(Value::Null);
    let has_content = node.get("content").is_some();
    let ancestry_refs: Vec<&str> = ancestry.iter().map(String::as_str).collect();
    let category = classify_node(&type_name, &attrs, &ancestry_refs, has_content);

    match category {
        NodeCategory::Transparent(_) => {
            let children: Vec<Value> = node
                .get("content")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            // `doc` itself never reaches here (build_plan walks straight
            // into its children), so every Transparent node seen here is a
            // real +1 PM boundary cost, per the Global Constraints model.
            ctx.enter_or_leave_transparent();
            ancestry.push(type_name);
            walk_block_sequence(&children, ancestry, ctx, report);
            ancestry.pop();
            ctx.enter_or_leave_transparent();
        }
        NodeCategory::Block(kind) => {
            if type_name == "table" {
                handle_table(node, ctx, report);
            } else if matches!(type_name.as_str(), "tableRow" | "tableCell" | "tableHeader") {
                // Only reachable if these appear outside a `table` node
                // (malformed input) — `handle_table` above navigates its own
                // rows/cells directly rather than recursing back through
                // `walk_one`. Nothing sensible to import standalone.
            } else {
                if !is_known_type(&type_name) {
                    report.unknown_nodes.push(type_name.clone());
                }
                let content: Vec<Value> = node
                    .get("content")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let (text, mark_runs) = flatten_inline(&content, report);
                ctx.push_leaf(kind, text, mark_runs);
            }
        }
        NodeCategory::InlineAtom => {
            // An inline atom can't validly appear at block-sequence level in
            // PM (image/hardBreak/unknown-inline only ever appear inside a
            // paragraph/heading's own `content`) — defensively ignored.
        }
    }
}

/// Pure PM-JSON walk: no `Editor` calls, no positions computed yet. Shared
/// by [`import_doc`] and [`crate::verify::verify`] so both agree, by
/// construction, on what "the document's content blocks" are.
pub(crate) fn build_plan(doc_json: &Value) -> Result<PlanResult, BridgeError> {
    let root_type = doc_json.get("type").and_then(Value::as_str);
    if root_type != Some("doc") {
        return Err(BridgeError::InvalidDoc(format!(
            "root node's \"type\" must be \"doc\", got {root_type:?}"
        )));
    }
    let children: Vec<Value> = doc_json
        .get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut ctx = PlanCtx::default();
    let mut report = ImportReport::default();
    let mut ancestry = vec!["doc".to_string()];
    walk_block_sequence(&children, &mut ancestry, &mut ctx, &mut report);
    ctx.flush_run();
    Ok(PlanResult {
        plan: ctx.plan,
        containers: ctx.containers,
        report,
        anchors: ctx.anchors,
    })
}

/// Flattens a plan into the shape comparable against a filtered `blocks()`
/// walk (see `crate::verify`): one `(kind, text, mark_runs)` entry per
/// `Leaf`, and one such entry per cell (kind = `block::CELL`) for a
/// `Table` — exactly the entries that survive `verify`'s TABLE/ROW/
/// cell-duplicate skip.
pub(crate) fn flatten_plan(plan: &[PlanNode]) -> Vec<FlatBlock> {
    let mut out = Vec::new();
    for node in plan {
        match node {
            PlanNode::Leaf {
                kind,
                text,
                mark_runs,
            } => out.push((*kind, text.clone(), mark_runs.clone())),
            PlanNode::Table { cells, .. } => {
                for cell in cells {
                    out.push((block::CELL, cell.text.clone(), cell.mark_runs.clone()));
                }
            }
        }
    }
    out
}

/// Appends one leaf block's text at the document's current end, returning
/// the flat position where its content begins (`pre_len + 1` in every case
/// — whether this is the very first block or not, and whether the previous
/// block/container was a plain paragraph or a deeply nested table: see the
/// module-level derivation in the task report for why a single inserted
/// `close+open` pair, landing at `len - 1`, always closes exactly the
/// outermost still-open element there and opens a fresh top-level sibling).
///
/// First block on an empty editor: a direct `apply_edit` — its own
/// auto-wrap-into-a-fresh-block behavior (`Editor::apply_edit`'s
/// `inside_a_block` check) creates the block. Every later block:
/// `apply_edit` at `len - 1` with a leading `\n`, which `build_insert`
/// converts to `close+open` — a block split, same mechanism Enter uses.
fn append_leaf(editor: &mut Editor, text: &str, author: u16, time_ms: f64) -> usize {
    let pre_len = editor.len();
    if pre_len == 0 {
        if text.is_empty() {
            // `apply_edit` no-ops on an empty insert into an empty doc (no
            // block would be created at all — see `ChangeSet`'s emptiness
            // check); `load` is the one primitive that guarantees >=1 block
            // even for empty content.
            editor.load("", author);
        } else {
            editor.apply_edit(0, 0, text, author, time_ms, Some(0));
        }
    } else {
        let content_end = pre_len - 1;
        let joined = format!("\n{text}");
        editor.apply_edit(content_end, content_end, &joined, author, time_ms, Some(0));
    }
    pre_len + 1
}

/// Applies each `(start, end, mask)` run as one `toggle_mark` call per set
/// bit — mirroring how `Editor::apply_edit` itself emits an inserted
/// range's marks (one `Step::Mark` per bit), rather than assuming
/// `toggle_mark` accepts a combined multi-bit mask in one call.
fn apply_marks(
    editor: &mut Editor,
    content_start: usize,
    runs: &[(usize, usize, u8)],
    author: u16,
    time_ms: f64,
) {
    for &(start, end, mask) in runs {
        for bit in [Marks::BOLD, Marks::ITALIC, Marks::UNDERLINE, Marks::CODE] {
            if mask & bit != 0 {
                editor.toggle_mark(
                    content_start + start,
                    content_start + end,
                    bit,
                    true,
                    author,
                    time_ms,
                );
            }
        }
    }
}

/// Replays a plan through `Editor`'s public API in document order.
fn realize(editor: &mut Editor, plan: &[PlanNode], author: u16, time_ms: f64) {
    for node in plan {
        match node {
            PlanNode::Leaf {
                kind,
                text,
                mark_runs,
            } => {
                let content_start = append_leaf(editor, text, author, time_ms);
                // Always explicit, even for a plain PARAGRAPH: a new block
                // created right after a BULLET/ORDERED/QUOTE sibling
                // auto-inherits that kind (tree-design's Enter-continues-
                // the-list behavior, `kind_after_break` only demotes
                // *headings*) — relying on the default would leak the
                // previous block's kind into this one.
                editor.set_block_kind(content_start, content_start, *kind, author, time_ms);
                apply_marks(editor, content_start, mark_runs, author, time_ms);
            }
            PlanNode::Table { rows, cols, cells } => {
                let table_pos = editor.len();
                editor.insert_table(table_pos, *rows, *cols, author, time_ms);
                // `insert_table` lays out, per row: ROW_OPEN, then per cell:
                // CELL_OPEN, PARA_OPEN, PARA_CLOSE, CELL_CLOSE, then
                // ROW_CLOSE — see `insert_table_inner`. So cell (r, c)'s
                // inner paragraph content starts `4 + r*(2+4*cols) + 4*c`
                // units after `table_pos` in the *empty* skeleton; filling
                // cells in row-major order lets a running `shift` (the
                // total UTF-16 length inserted by every earlier cell in
                // this same table) account for the rest, since a cell's own
                // fill never moves any *earlier* cell's position.
                let mut shift = 0usize;
                for r in 0..*rows {
                    for c in 0..*cols {
                        let Some(cell) = cells.get(r * cols + c) else {
                            continue;
                        };
                        let original = table_pos + 4 + r * (2 + 4 * cols) + 4 * c;
                        let pos = original + shift;
                        if !cell.text.is_empty() {
                            editor.apply_edit(pos, pos, &cell.text, author, time_ms, Some(0));
                        }
                        apply_marks(editor, pos, &cell.mark_runs, author, time_ms);
                        shift += cell.text.encode_utf16().count();
                    }
                }
            }
        }
    }
}

/// Imports a ProseMirror doc (`Node.toJSON()` shape) into a fresh shadow
/// treapwriter document, attributing every imported unit to `author`.
///
/// `author`/`time_ms` are `u32`/`u64` per this crate's contract, but
/// treapwriter-core's `Editor` API (`apply_edit`/`toggle_mark`/
/// `set_block_kind`/`insert_table`) takes `AuthorId = u16` and
/// `time_ms: f64`, not the plan's assumed `u32`/`u64` (see
/// `crates/treapwriter-core/src/change.rs`'s `AuthorId` alias and
/// `editor.rs`'s method signatures) — narrowed here (`author as u16`,
/// `time_ms as f64`). Unlike `time_ms` (whose narrowing is an accepted,
/// unchecked precision loss — out of scope for this fix), an out-of-range
/// `author` is rejected up front as [`BridgeError::AuthorOutOfRange`]
/// rather than silently wrapped, since wrapping would misattribute
/// imported content to whatever author id `author as u16` happened to
/// collide with.
pub fn import_doc(
    doc_json: &Value,
    author: u32,
    time_ms: u64,
) -> Result<(Bridge, ImportReport), BridgeError> {
    if author > u16::MAX as u32 {
        return Err(BridgeError::AuthorOutOfRange(author));
    }
    let PlanResult {
        plan,
        containers,
        report,
        anchors,
    } = build_plan(doc_json)?;
    let author16 = author as u16;
    let time = time_ms as f64;
    let mut editor = Editor::new();
    realize(&mut editor, &plan, author16, time);
    debug_assert!(
        editor.validate(),
        "import_doc produced a structurally invalid document"
    );
    let lossy_cells = !report.lossy.is_empty();
    Ok((
        Bridge {
            editor,
            posmap: PosMap::new(anchors),
            containers,
            lossy_cells,
            needs_resync: false,
        },
        report,
    ))
}

#[cfg(test)]
mod tests {
    use super::super::*;
    use serde_json::json;
    use treapwriter_core::block;

    fn doc(children: serde_json::Value) -> serde_json::Value {
        json!({"type": "doc", "content": children})
    }

    // Brief test case 1: two paragraphs.
    #[test]
    fn two_paragraphs_import_and_verify_clean() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hello"}]},
            {"type":"paragraph","content":[{"type":"text","text":"world"}]}
        ]));
        let (bridge, report) = import_doc(&pm, 1, 1000).unwrap();
        assert!(bridge.editor.validate());
        assert_eq!(bridge.editor.block_count(), 2);
        let blocks = bridge.editor.blocks(0, 2);
        assert_eq!(blocks[0].text, "hello");
        assert_eq!(blocks[1].text, "world");
        assert!(report.dropped_marks.is_empty());
        assert!(report.unknown_nodes.is_empty());
        assert_eq!(crate::verify::verify(&bridge, &pm), vec![]);
    }

    // Brief test case 2: heading level 2 + blockquote of 2 paragraphs.
    #[test]
    fn heading_and_blockquote_container_run() {
        let pm = doc(json!([
            {"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"H"}]},
            {"type":"blockquote","content":[
                {"type":"paragraph","content":[{"type":"text","text":"p1"}]},
                {"type":"paragraph","content":[{"type":"text","text":"p2"}]}
            ]}
        ]));
        let (bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert!(bridge.editor.validate());
        let kinds: Vec<u8> = (0..bridge.editor.block_count())
            .map(|i| bridge.editor.block_kind(i))
            .collect();
        assert_eq!(kinds, vec![2, block::QUOTE, block::QUOTE]);
        assert_eq!(
            bridge.containers,
            vec![ContainerRun {
                first_block: 1,
                last_block: 2,
                rekind: Rekind::Quote
            }]
        );
        assert_eq!(crate::verify::verify(&bridge, &pm), vec![]);
    }

    // Brief test case 3 (bulletList half): 3 items.
    #[test]
    fn bullet_list_container_run() {
        let item = |t: &str| {
            json!({"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":t}]}]})
        };
        let pm = doc(json!([
            {"type":"bulletList","content":[item("i1"), item("i2"), item("i3")]}
        ]));
        let (bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert!(bridge.editor.validate());
        let kinds: Vec<u8> = (0..bridge.editor.block_count())
            .map(|i| bridge.editor.block_kind(i))
            .collect();
        assert_eq!(kinds, vec![block::BULLET; 3]);
        assert_eq!(
            bridge.containers,
            vec![ContainerRun {
                first_block: 0,
                last_block: 2,
                rekind: Rekind::Bullet
            }]
        );
        assert_eq!(crate::verify::verify(&bridge, &pm), vec![]);
    }

    // Brief test case 3 (orderedList half): analog of the bullet-list case.
    #[test]
    fn ordered_list_container_run() {
        let item = |t: &str| {
            json!({"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":t}]}]})
        };
        let pm = doc(json!([
            {"type":"orderedList","content":[item("i1"), item("i2"), item("i3")]}
        ]));
        let (bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert!(bridge.editor.validate());
        let kinds: Vec<u8> = (0..bridge.editor.block_count())
            .map(|i| bridge.editor.block_kind(i))
            .collect();
        assert_eq!(kinds, vec![block::ORDERED; 3]);
        assert_eq!(
            bridge.containers,
            vec![ContainerRun {
                first_block: 0,
                last_block: 2,
                rekind: Rekind::Ordered
            }]
        );
        assert_eq!(crate::verify::verify(&bridge, &pm), vec![]);
    }

    // Brief test case 4: bold+italic overlapping mark runs inside one paragraph.
    #[test]
    fn overlapping_bold_italic_mark_runs() {
        let pm = doc(json!([
            {"type":"paragraph","content":[
                {"type":"text","text":"ab","marks":[{"type":"bold"}]},
                {"type":"text","text":"cd","marks":[{"type":"bold"},{"type":"italic"}]},
                {"type":"text","text":"ef","marks":[{"type":"italic"}]}
            ]}
        ]));
        let (bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert!(bridge.editor.validate());
        let blocks = bridge.editor.blocks(0, 1);
        assert_eq!(blocks[0].text, "abcdef");
        let masks: Vec<u8> = blocks[0].spans.iter().map(|&(_, _, m)| m).collect();
        assert_eq!(masks, vec![1, 3, 2]);
        let lens: Vec<u32> = blocks[0].spans.iter().map(|&(l, _, _)| l).collect();
        assert_eq!(lens, vec![2, 2, 2]);
        assert_eq!(crate::verify::verify(&bridge, &pm), vec![]);
    }

    // Brief test case 5: 2x2 table with cell texts A/B/C/D.
    #[test]
    fn two_by_two_table_cells() {
        let cell = |t: &str| {
            json!({"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"text","text":t}]}]})
        };
        let pm = doc(json!([
            {"type":"table","content":[
                {"type":"tableRow","content":[cell("A"), cell("B")]},
                {"type":"tableRow","content":[cell("C"), cell("D")]}
            ]}
        ]));
        let (bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert!(bridge.editor.validate());
        assert_eq!(crate::verify::verify(&bridge, &pm), vec![]);
        let all = bridge.editor.blocks(0, bridge.editor.block_count());
        assert!(all.iter().any(|b| b.kind == block::TABLE));
        assert!(all.iter().any(|b| b.kind == block::ROW));
        assert!(all.iter().any(|b| b.kind == block::CELL));
        let cell_texts: Vec<&str> = all
            .iter()
            .filter(|b| b.kind == block::CELL)
            .map(|b| b.text.as_str())
            .collect();
        assert_eq!(cell_texts, vec!["A", "B", "C", "D"]);
    }

    // Brief test case 6: image between paragraphs -> one PLACEHOLDER char.
    #[test]
    fn image_placeholder_between_paragraphs() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"a"}]},
            {"type":"paragraph","content":[{"type":"image","attrs":{"src":"x.png"}}]},
            {"type":"paragraph","content":[{"type":"text","text":"b"}]}
        ]));
        let (bridge, _report) = import_doc(&pm, 1, 1000).unwrap();
        assert!(bridge.editor.validate());
        let blocks = bridge.editor.blocks(0, 3);
        assert_eq!(blocks[0].text, "a");
        assert_eq!(blocks[1].text, PLACEHOLDER.to_string());
        assert_eq!(blocks[2].text, "b");
        assert_eq!(crate::verify::verify(&bridge, &pm), vec![]);
    }

    // Brief test case 7: unknown mark "strike" is dropped, not an error.
    #[test]
    fn unknown_mark_dropped_and_reported() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hi","marks":[{"type":"strike"}]}]}
        ]));
        let (bridge, report) = import_doc(&pm, 1, 1000).unwrap();
        assert!(bridge.editor.validate());
        assert_eq!(report.dropped_marks, vec!["strike".to_string()]);
        let blocks = bridge.editor.blocks(0, 1);
        assert_eq!(blocks[0].text, "hi");
        assert!(blocks[0].spans.iter().all(|&(_, _, m)| m == 0));
        assert_eq!(crate::verify::verify(&bridge, &pm), vec![]);
    }

    // Review finding 1: a table cell with more than one paragraph is still
    // imported (concatenated, v1 behavior unchanged) but now recorded in
    // `report.lossy` — verify() stays clean since it's structurally blind to
    // this (both sides derive from the same plan).
    #[test]
    fn table_cell_with_multiple_paragraphs_flattened_and_reported() {
        let pm = doc(json!([
            {"type":"table","content":[
                {"type":"tableRow","content":[
                    {"type":"tableCell","content":[
                        {"type":"paragraph","content":[{"type":"text","text":"foo"}]},
                        {"type":"paragraph","content":[{"type":"text","text":"bar"}]}
                    ]}
                ]}
            ]}
        ]));
        let (bridge, report) = import_doc(&pm, 1, 1000).unwrap();
        assert!(bridge.editor.validate());
        assert_eq!(report.lossy.len(), 1);
        assert_eq!(
            report.lossy[0],
            "table cell with 2 paragraphs flattened at block index 2"
        );
        let all = bridge.editor.blocks(0, bridge.editor.block_count());
        let cell_texts: Vec<&str> = all
            .iter()
            .filter(|b| b.kind == block::CELL)
            .map(|b| b.text.as_str())
            .collect();
        assert_eq!(cell_texts, vec!["foobar"]);
        assert_eq!(crate::verify::verify(&bridge, &pm), vec![]);
    }

    // Review finding 2: an author id above u16::MAX must be rejected, not
    // silently wrapped.
    #[test]
    fn author_out_of_range_rejected() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hi"}]}
        ]));
        let err = import_doc(&pm, 70_000, 1000).err().unwrap();
        assert_eq!(err, BridgeError::AuthorOutOfRange(70_000));
    }

    // Review finding 2 boundary: u16::MAX itself is still a valid author id.
    #[test]
    fn author_at_u16_max_still_works() {
        let pm = doc(json!([
            {"type":"paragraph","content":[{"type":"text","text":"hi"}]}
        ]));
        let (bridge, _report) = import_doc(&pm, 65_535, 1000).unwrap();
        assert!(bridge.editor.validate());
        let blocks = bridge.editor.blocks(0, 1);
        assert_eq!(blocks[0].text, "hi");
    }
}
