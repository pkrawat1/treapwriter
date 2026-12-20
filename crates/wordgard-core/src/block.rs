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
/// A task-list item: a bullet with a checkbox, whose state is the
/// [`attr::CHECKED`] block attribute. A kind of its own rather than a bullet
/// with an attribute, so a renderer and the Enter rule can tell the two
/// apart without reading attrs, as ProseMirror and Tiptap do with taskItem.
pub const TASK: BlockKind = 14;

/// Highest valid kind value (validation / fuzz bounds).
pub const MAX_KIND: BlockKind = TASK;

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
        TASK => "task",
        _ => "paragraph",
    }
}

/// Block attribute keys: string attributes kept per block in
/// [`crate::block_tree::BlockTree`] and changed by
/// [`crate::step::Step::BlockAttr`], one key per step so concurrent changes
/// to different keys of one block both survive.
pub mod attr {
    /// List nesting level, "0" to "8".
    pub const INDENT: &str = "indent";
    /// Paragraph alignment: "left", "center", "right" or "justify".
    pub const ALIGN: &str = "align";
    /// Task item state, "true" or "false" (absent reads as unchecked).
    pub const CHECKED: &str = "checked";
    /// Code block language, as a highlighter names it.
    pub const LANG: &str = "lang";
    /// Table column widths in CSS px, comma separated, on the TABLE block.
    pub const COLWIDTHS: &str = "colwidths";
    /// Columns a CELL spans, "1" or more.
    pub const COLSPAN: &str = "colspan";
    /// Rows a CELL spans, "1" or more.
    pub const ROWSPAN: &str = "rowspan";
    /// Whether a TABLE's first row is a header row, "true" or "false"
    /// (absent reads as false). A table attribute rather than a row kind,
    /// so inserting or deleting rows never has to move it.
    pub const HEADER_ROW: &str = "headerrow";

    /// Every key the editor's own setters accept. A peer's step with any
    /// other key still applies, so a newer client's keys survive a round
    /// trip through an older one.
    pub const KEYS: [&str; 8] = [
        INDENT, ALIGN, CHECKED, LANG, COLWIDTHS, COLSPAN, ROWSPAN, HEADER_ROW,
    ];

    /// Whether a block split by Enter or a multi-paragraph paste copies
    /// `key` to the new block. Indent, alignment and code language carry, as
    /// in Word and Google Docs; a new task item starts unchecked; table
    /// geometry belongs to the container Enter never copies.
    pub fn carries_on_split(key: &str) -> bool {
        matches!(key, INDENT | ALIGN | LANG)
    }

    /// Whether `value` is well formed for `key`. The editor's setters
    /// ignore anything else, so a bad value never reaches a peer.
    pub fn valid(key: &str, value: &str) -> bool {
        let int_in = |lo: u32, hi: u32| {
            !value.is_empty()
                && value.len() <= 4
                && value.bytes().all(|b| b.is_ascii_digit())
                && value.parse::<u32>().is_ok_and(|n| (lo..=hi).contains(&n))
        };
        match key {
            INDENT => int_in(0, 8),
            ALIGN => matches!(value, "left" | "center" | "right" | "justify"),
            CHECKED | HEADER_ROW => matches!(value, "true" | "false"),
            LANG => {
                !value.is_empty()
                    && value.len() <= 64
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"+-#._".contains(&b))
            }
            COLWIDTHS => {
                value.split(',').count() <= 64
                    && value.split(',').all(|w| {
                        !w.is_empty() && w.len() <= 5 && w.bytes().all(|b| b.is_ascii_digit())
                    })
            }
            COLSPAN | ROWSPAN => int_in(1, 1000),
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attr_values_are_validated_per_key() {
        assert!(attr::valid(attr::INDENT, "0") && attr::valid(attr::INDENT, "8"));
        assert!(!attr::valid(attr::INDENT, "9") && !attr::valid(attr::INDENT, "-1"));
        assert!(!attr::valid(attr::INDENT, "") && !attr::valid(attr::INDENT, "+1"));
        assert!(attr::valid(attr::ALIGN, "justify") && !attr::valid(attr::ALIGN, "middle"));
        assert!(attr::valid(attr::CHECKED, "true") && !attr::valid(attr::CHECKED, "yes"));
        assert!(attr::valid(attr::LANG, "c++") && !attr::valid(attr::LANG, "a b"));
        assert!(attr::valid(attr::COLWIDTHS, "120,80,200"));
        assert!(!attr::valid(attr::COLWIDTHS, "120,,80") && !attr::valid(attr::COLWIDTHS, "1px"));
        assert!(attr::valid(attr::COLSPAN, "2") && !attr::valid(attr::ROWSPAN, "0"));
        assert!(attr::valid(attr::HEADER_ROW, "true") && !attr::valid(attr::HEADER_ROW, "1"));
        assert!(!attr::valid("font", "x"));
        assert_eq!(block_name(TASK), "task");
    }
}
