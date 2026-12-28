//! Structural schema for block nesting — the L6 lane's formalization of what
//! used to be a hardcoded ROW/CELL check inline in `Editor::validate`.
//!
//! The schema is expressed as a single rule, `allowed_parent`: for a given
//! kind and its actual enclosing block's kind (`None` = top-level), is this
//! nesting valid? A parent-side rule doubles as the children rule for the
//! two kinds that carry one (`ROW`'s only valid child is `CELL`, `TABLE`'s
//! is only meaningfully populated by `ROW`), so there is no separate
//! `allowed_children` table to keep in sync — one lookup, one direction,
//! checked at every node.
//!
//! Everything except `ROW`/`CELL` — paragraphs, headings, quote, code, list
//! items, and `TABLE` itself — has **no** parent restriction. That mirrors
//! the pre-schema `BlockTree`/`validate` design: any block may already nest
//! under any other purely by sentinel depth (see `MAX_DEPTH`), and nothing
//! in this codebase's rendering or OT model assumes a block's parent kind
//! — except the two table-internal kinds, which only make sense one level
//! below their specific container. This also means nested tables (`TABLE`
//! inside a `CELL`) and a `TABLE` embedded mid-paragraph are allowed: both
//! are already exercised by `Editor` tests (`insert_table` splicing a table
//! into the middle of another block's content), and disallowing them would
//! be a new restriction, not a formalization of an existing one.
use crate::block::{BlockKind, CELL, PARAGRAPH, ROW, TABLE};

/// Is `kind` valid immediately inside a block of kind `parent` (`None` for
/// top-level, i.e. no enclosing block)?
///
/// - `ROW` — only directly inside a `TABLE`.
/// - `CELL` — only directly inside a `ROW`.
/// - everything else — any parent, including top-level.
pub fn allowed_parent(kind: BlockKind, parent: Option<BlockKind>) -> bool {
    match kind {
        ROW => parent == Some(TABLE),
        CELL => parent == Some(ROW),
        _ => true,
    }
}

/// Normalize a requested kind change against the block's *actual* enclosing
/// parent, coercing rather than rejecting — the L6 lane contract's "invalid
/// edits normalize, never reject mid-collab".
///
/// `allowed_parent` only ever rejects `ROW`/`CELL` requested somewhere other
/// than their required container, so the only coercion needed is falling
/// back to `PARAGRAPH`, which `allowed_parent` accepts everywhere. This
/// deliberately does *not* try to "fix" the request into `ROW`/`CELL` by
/// inspecting `parent` further (e.g. forcing `ROW` when `parent == TABLE`
/// but a different kind was requested) — a plain content block sitting
/// under a `TABLE`/`ROW` is not itself a schema violation (see module docs),
/// so there is nothing to coerce there.
pub fn coerce(requested: BlockKind, parent: Option<BlockKind>) -> BlockKind {
    if allowed_parent(requested, parent) {
        requested
    } else {
        PARAGRAPH
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::block::{BULLET, CODE, H1, ORDERED, QUOTE};

    #[test]
    fn row_and_cell_require_exact_parent() {
        assert!(allowed_parent(ROW, Some(TABLE)));
        assert!(!allowed_parent(ROW, None));
        assert!(!allowed_parent(ROW, Some(ROW)));
        assert!(!allowed_parent(ROW, Some(CELL)));

        assert!(allowed_parent(CELL, Some(ROW)));
        assert!(!allowed_parent(CELL, None));
        assert!(!allowed_parent(CELL, Some(TABLE)));
    }

    #[test]
    fn ordinary_kinds_and_table_have_no_parent_restriction() {
        for kind in [PARAGRAPH, H1, QUOTE, CODE, BULLET, ORDERED, TABLE] {
            for parent in [None, Some(TABLE), Some(ROW), Some(CELL), Some(PARAGRAPH)] {
                assert!(allowed_parent(kind, parent));
            }
        }
    }

    #[test]
    fn coerce_is_noop_when_already_valid() {
        assert_eq!(coerce(H1, None), H1);
        assert_eq!(coerce(ROW, Some(TABLE)), ROW);
        assert_eq!(coerce(CELL, Some(ROW)), CELL);
        assert_eq!(coerce(TABLE, Some(CELL)), TABLE);
    }

    #[test]
    fn coerce_falls_back_to_paragraph_when_row_or_cell_is_misplaced() {
        assert_eq!(coerce(ROW, None), PARAGRAPH);
        assert_eq!(coerce(CELL, None), PARAGRAPH);
        assert_eq!(coerce(ROW, Some(CELL)), PARAGRAPH);
        assert_eq!(coerce(CELL, Some(TABLE)), PARAGRAPH);
    }
}
