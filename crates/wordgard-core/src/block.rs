//! Block kinds — line-level structure in the *content-view* model.
//!
//! A block is a line: every line carries one `kind` (paragraph, heading level,
//! quote, code, list item). This keeps the public position space identical to
//! the flat text model (no in-band tokens, no position shifts), so the existing
//! authorship/OT/collab machinery and its whole test oracle stay valid, while
//! the view gains real block structure. Nesting and tables are the next layer
//! (they become container kinds over ranges of these line-blocks).
//!
//! Kind changes travel as [`crate::step::Step::Block`] and are stored as a
//! per-character attribute on each line's *opening* newline (see
//! [`crate::authorship::AuthorTree::set_kind`]) — the same convergent
//! piece/treap machinery that already makes `marks` converge under concurrent
//! edits. Line 0 has no opening newline, so its kind lives in the
//! position-independent `Editor::first_line_kind` scalar instead. Kind ≤ 15
//! fits comfortably in this `u8`; the headroom above `ORDERED` is reserved for
//! future container kinds (nesting/tables).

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

/// Highest valid kind value (validation / fuzz bounds).
pub const MAX_KIND: BlockKind = ORDERED;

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
        _ => "paragraph",
    }
}
