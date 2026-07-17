//! Block kinds — structural typing for a block (paragraph, heading level,
//! quote, code, list item).
//!
//! A block is delimited in the flat rope by an open/close sentinel pair (see
//! [`crate::text::SENTINEL_OPEN`]/[`crate::text::SENTINEL_CLOSE`]); its kind
//! and attrs live in [`crate::block_tree::BlockTree`], keyed by the open
//! token's flat position — the sentinel-token migration's replacement for the
//! old per-line, opening-newline-attribute model. Kind changes travel as
//! [`crate::step::Step::Block`], which maps like `Step::Mark` (point-rebased
//! over concurrent `Replace`s). Kind ≤ 15 fits comfortably in this `u8`; the
//! headroom above `ORDERED` is reserved for future container kinds
//! (nesting/tables).

/// One kind per line. `u8` so it rides in a `Step` and hashes cheaply.
pub type BlockKind = u8;

pub const PARAGRAPH: BlockKind = 0;
pub const H1: BlockKind = 1;
pub const H2: BlockKind = 2;
pub const H3: BlockKind = 3;
pub const H4: BlockKind = 4;
pub const H5: BlockKind = 5;
pub const H6: BlockKind = 6;
pub const QUOTE: BlockKind = 7;
pub const CODE: BlockKind = 8;
pub const BULLET: BlockKind = 9;
pub const ORDERED: BlockKind = 10;

/// Table container kinds (stage 4 — nested blocks). A `TABLE` contains one or
/// more `ROW`s; a `ROW` contains one or more `CELL`s; a `CELL` contains
/// ordinary blocks (paragraphs, headings, …). Structural nesting itself is
/// just sentinel depth (any `BlockTree` entry can nest under any other, per
/// `MAX_DEPTH`); these three kinds only carry the *intended* parent/child
/// semantics that a renderer and `Editor::validate` care about.
pub const TABLE: BlockKind = 11;
pub const ROW: BlockKind = 12;
pub const CELL: BlockKind = 13;

/// Highest valid kind value (validation / fuzz bounds).
pub const MAX_KIND: BlockKind = CELL;

/// Stable name for a kind (change-log previews, wire debugging).
pub fn block_name(kind: BlockKind) -> &'static str {
    match kind {
        PARAGRAPH => "paragraph",
        H1 => "h1",
        H2 => "h2",
        H3 => "h3",
        H4 => "h4",
        H5 => "h5",
        H6 => "h6",
        QUOTE => "quote",
        CODE => "code",
        BULLET => "bullet",
        ORDERED => "ordered",
        TABLE => "table",
        ROW => "row",
        CELL => "cell",
        _ => "paragraph",
    }
}
