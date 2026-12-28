//! Schema mapping: PM node/mark type names -> treapwriter-core's flat
//! block/mark model. Pure functions only (no JSON tree walking, no
//! `Editor` calls) — see the importer in a later task for that. Mirrors the
//! "Schema mapping (kit subset)" table in
//! `docs/superpowers/specs/2026-07-30-pm-bridge-design.md`.

use treapwriter_core::block;
use treapwriter_core::marks::Marks;

/// What a transparent container re-kinds its descendant paragraphs to.
/// `None` covers both "not a re-kinding container" and `doc`/`listItem`
/// (transparent, but the *list* type re-kinds, not the item).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rekind {
    None,
    Bullet,
    Ordered,
    Quote,
}

/// How a single PM node maps onto the flat treapwriter model.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NodeCategory {
    /// 1:1 with a treapwriter block; carries the block's `BlockKind`.
    Block(u8),
    /// No treapwriter counterpart of its own; re-kinds descendant paragraphs.
    Transparent(Rekind),
    /// No children; occupies exactly one flat position (`PLACEHOLDER`).
    InlineAtom,
}

/// Unicode "object replacement character" — the flat-text stand-in for any
/// PM inline atom (image, math, hard break, unknown inline nodes).
pub const PLACEHOLDER: char = '\u{FFFC}';

/// Classifies a PM node by type name, its own schema `attrs` sub-object, the
/// chain of ancestor type names from outermost to nearest (`ancestry.last()`
/// is the immediate parent), and whether the node's own JSON carries a
/// `content` array.
///
/// `has_content` is an explicit 4th argument rather than folded into
/// `attrs`: `attrs` is the node's own schema `attrs` object (e.g. heading
/// `level`) with no natural slot for "does this node have children", and the
/// caller (a tree walker) already has the full node JSON on hand, so passing
/// one extra bool is simpler than overloading `attrs` with an unrelated
/// second meaning.
pub fn classify_node(
    type_name: &str,
    attrs: &serde_json::Value,
    ancestry: &[&str],
    has_content: bool,
) -> NodeCategory {
    match type_name {
        "doc" | "bulletList" | "orderedList" | "listItem" | "blockquote" => {
            NodeCategory::Transparent(container_rekind(type_name))
        }
        "paragraph" => NodeCategory::Block(paragraph_kind(ancestry)),
        "heading" => NodeCategory::Block(heading_kind(attrs)),
        "codeBlock" => NodeCategory::Block(block::CODE),
        "table" => NodeCategory::Block(block::TABLE),
        "tableRow" => NodeCategory::Block(block::ROW),
        "tableCell" | "tableHeader" => NodeCategory::Block(block::CELL),
        "image" | "math" | "hardBreak" => NodeCategory::InlineAtom,
        // Unknown-inline rule: any other type is a Block if its JSON has
        // content (conservative default: PARAGRAPH), else an inline atom.
        _ if has_content => NodeCategory::Block(block::PARAGRAPH),
        _ => NodeCategory::InlineAtom,
    }
}

/// Maps mark type names to treapwriter's mark bitmask values. Unknown marks
/// return `None` (dropped, never an error) — the caller records them in the
/// import report.
pub fn map_mark(type_name: &str) -> Option<u8> {
    match type_name {
        "bold" => Some(Marks::BOLD),
        "italic" => Some(Marks::ITALIC),
        "underline" => Some(Marks::UNDERLINE),
        "code" => Some(Marks::CODE),
        _ => None,
    }
}

/// What a container type name re-kinds its descendant paragraphs to.
/// `Rekind::None` both for `doc`/`listItem` (containers that don't re-kind)
/// and for anything not on this list (not a re-kinding container at all) —
/// both cases mean "no re-kinding effect from this name".
fn container_rekind(type_name: &str) -> Rekind {
    match type_name {
        "bulletList" => Rekind::Bullet,
        "orderedList" => Rekind::Ordered,
        "blockquote" => Rekind::Quote,
        _ => Rekind::None,
    }
}

/// Nearest-ancestor-wins: walk from the immediate parent outward and take
/// the first re-kinding container; falls back to plain `PARAGRAPH`.
fn paragraph_kind(ancestry: &[&str]) -> u8 {
    let rekind = ancestry
        .iter()
        .rev()
        .map(|name| container_rekind(name))
        .find(|r| *r != Rekind::None)
        .unwrap_or(Rekind::None);
    match rekind {
        Rekind::None => block::PARAGRAPH,
        Rekind::Bullet => block::BULLET,
        Rekind::Ordered => block::ORDERED,
        Rekind::Quote => block::QUOTE,
    }
}

/// Heading level -> `BlockKind`. PM's `level` attr is `1..=6` by schema, but
/// we clamp defensively (missing/0 -> 1, >6 -> 6) since this reads JSON off
/// a live collab stream, not a schema-validated PM instance.
fn heading_kind(attrs: &serde_json::Value) -> u8 {
    let level = attrs
        .get("level")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(1);
    level.clamp(block::H1 as u64, block::H6 as u64) as u8
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Brief test case 1: paragraph classification + nearest-ancestor-wins.
    #[test]
    fn classify_node_paragraph_by_ancestry() {
        assert_eq!(
            classify_node("paragraph", &serde_json::Value::Null, &[], true),
            NodeCategory::Block(0)
        );
        assert_eq!(
            classify_node(
                "paragraph",
                &serde_json::Value::Null,
                &["bulletList", "listItem"],
                true
            ),
            NodeCategory::Block(9)
        );
        assert_eq!(
            classify_node(
                "paragraph",
                &serde_json::Value::Null,
                &["orderedList", "listItem"],
                true
            ),
            NodeCategory::Block(10)
        );
        assert_eq!(
            classify_node("paragraph", &serde_json::Value::Null, &["blockquote"], true),
            NodeCategory::Block(7)
        );
        // nearest-ancestor-wins: bulletList (closer) beats blockquote (farther).
        assert_eq!(
            classify_node(
                "paragraph",
                &serde_json::Value::Null,
                &["blockquote", "bulletList", "listItem"],
                true
            ),
            NodeCategory::Block(9)
        );
    }

    // Brief test case 2: heading level -> kind, with clamping.
    #[test]
    fn classify_node_heading_level_clamped() {
        assert_eq!(
            classify_node("heading", &json!({"level": 3}), &[], true),
            NodeCategory::Block(3)
        );
        assert_eq!(
            classify_node("heading", &json!({"level": 7}), &[], true),
            NodeCategory::Block(6)
        );
        assert_eq!(
            classify_node("heading", &json!({"level": 0}), &[], true),
            NodeCategory::Block(1)
        );
        assert_eq!(
            classify_node("heading", &serde_json::Value::Null, &[], true),
            NodeCategory::Block(1)
        );
    }

    // Brief test case 3: other 1:1 block types.
    #[test]
    fn classify_node_known_block_types() {
        assert_eq!(
            classify_node("codeBlock", &serde_json::Value::Null, &[], true),
            NodeCategory::Block(8)
        );
        assert_eq!(
            classify_node("table", &serde_json::Value::Null, &[], true),
            NodeCategory::Block(11)
        );
        assert_eq!(
            classify_node("tableRow", &serde_json::Value::Null, &[], true),
            NodeCategory::Block(12)
        );
        assert_eq!(
            classify_node("tableCell", &serde_json::Value::Null, &[], true),
            NodeCategory::Block(13)
        );
        assert_eq!(
            classify_node("tableHeader", &serde_json::Value::Null, &[], true),
            NodeCategory::Block(13)
        );
    }

    // Brief test case 4: transparent containers + their Rekind.
    #[test]
    fn classify_node_transparent_containers() {
        assert_eq!(
            classify_node("doc", &serde_json::Value::Null, &[], true),
            NodeCategory::Transparent(Rekind::None)
        );
        assert_eq!(
            classify_node("bulletList", &serde_json::Value::Null, &[], true),
            NodeCategory::Transparent(Rekind::Bullet)
        );
        assert_eq!(
            classify_node("orderedList", &serde_json::Value::Null, &[], true),
            NodeCategory::Transparent(Rekind::Ordered)
        );
        assert_eq!(
            classify_node("listItem", &serde_json::Value::Null, &[], true),
            NodeCategory::Transparent(Rekind::None)
        );
        assert_eq!(
            classify_node("blockquote", &serde_json::Value::Null, &[], true),
            NodeCategory::Transparent(Rekind::Quote)
        );
    }

    // Brief test case 5: inline atoms, including the unknown-inline rule
    // (any type not otherwise known whose JSON has no content array).
    #[test]
    fn classify_node_inline_atoms() {
        for type_name in ["image", "math", "hardBreak", "someUnknownInline"] {
            assert_eq!(
                classify_node(type_name, &serde_json::Value::Null, &[], false),
                NodeCategory::InlineAtom,
                "{type_name} with no content should be an inline atom"
            );
        }
    }

    // Brief test case 6: unknown block-level node (has content) -> PARAGRAPH.
    #[test]
    fn classify_node_unknown_block_level_defaults_to_paragraph() {
        assert_eq!(
            classify_node("callout", &serde_json::Value::Null, &[], true),
            NodeCategory::Block(0)
        );
    }

    // Brief test case 7: mark mapping.
    #[test]
    fn map_mark_known_and_unknown() {
        assert_eq!(map_mark("bold"), Some(1));
        assert_eq!(map_mark("italic"), Some(2));
        assert_eq!(map_mark("underline"), Some(4));
        assert_eq!(map_mark("code"), Some(8));
        assert_eq!(map_mark("strike"), None);
    }

    #[test]
    fn placeholder_is_object_replacement_character() {
        assert_eq!(PLACEHOLDER, '\u{FFFC}');
    }
}
