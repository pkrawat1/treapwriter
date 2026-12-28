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
    /// "true" on a CELL a repair put in to fill a row up, or a paragraph to fill
    /// a cell, until a repair finds the table whole without it.
    pub const FILLER: &str = "filler";
    /// What [`FILLER`] is instead beside a cell that a repair put around text
    /// typed into a column as it went. The table would also be whole with a
    /// merged cell of that row made narrower, but nobody split that one.
    pub const BESIDE_TEXT: &str = "text";
    /// Where an ordered item's numbering starts, "1" to "99999", or
    /// "continue" to go on from the list before it.
    pub const START: &str = "start";
    /// Line height as a multiple of the font's, "1" to "3" with at most two
    /// decimals.
    pub const LINE_HEIGHT: &str = "lineheight";
    /// Space above the block in whole points, "0" to "96".
    pub const SPACE_BEFORE: &str = "spacebefore";
    /// Space below the block, like [`SPACE_BEFORE`].
    pub const SPACE_AFTER: &str = "spaceafter";
    /// Text direction: "ltr", "rtl" or "auto".
    pub const DIR: &str = "dir";
    /// The suggestion that added the block, named as the text marks name
    /// theirs ([`crate::marks::attr::valid_suggestion`]).
    pub const INSERTED: &str = "ins";
    /// The suggestion that would take the block out.
    pub const DELETED: &str = "del";
    /// The suggestion that made the break in front of the block.
    pub const SPLIT: &str = "split";
    /// The suggestion that would merge the block into the one before it.
    /// One key for each, since a block can be part of several at once, made
    /// by people who do not see each other's yet.
    pub const JOIN: &str = "join";

    /// What a Word file has around its text, on one block of the document
    /// (see `Editor::page`): its headers and footers, the pages they are on, and what
    /// those need, as JSON that `docx-page.js` writes and reads. Nothing here
    /// shows it. It is an attribute so that it is saved, undone and sent to
    /// peers with the text it came with.
    pub const PAGE: &str = "page";
    /// Which section of [`PAGE`] starts at the block, "1" to "9999" (the
    /// first, 0, starts with the document).
    pub const SECTION: &str = "section";
    /// Longest [`PAGE`] value in bytes. It holds the pictures of the headers.
    pub const MAX_PAGE: usize = 4 << 20;
    /// What starts the keys of the page setup (web/src/page-setup.js).
    const SETUP: &str = "x-tpw-page-";
    /// The attributes that are the document's own, on whichever block is first,
    /// and that stay when it goes (see `Editor::page`): [`PAGE`] and the page
    /// setup. Each has a key of its own, so that a change of the margins and one
    /// of the paper, made at once, both stand.
    pub const OF_DOCUMENT: [&str; 18] = [
        PAGE,
        "x-tpw-page-size",
        "x-tpw-page-turn",
        "x-tpw-page-margins",
        "x-tpw-page-first",
        "x-tpw-page-start",
        "x-tpw-page-hl",
        "x-tpw-page-hm",
        "x-tpw-page-hr",
        "x-tpw-page-fl",
        "x-tpw-page-fm",
        "x-tpw-page-fr",
        "x-tpw-page-hl1",
        "x-tpw-page-hm1",
        "x-tpw-page-hr1",
        "x-tpw-page-fl1",
        "x-tpw-page-fm1",
        "x-tpw-page-fr1",
    ];

    /// Which of [`OF_DOCUMENT`] `key` is.
    pub fn of_document(key: &str) -> Option<usize> {
        // Asked for every attribute of every block that is touched.
        if key != PAGE && !key.starts_with(SETUP) {
            return None;
        }
        OF_DOCUMENT.iter().position(|k| *k == key)
    }

    /// The block's kind, and an image's width and alternative text, as
    /// [`was`] names them.
    pub const KIND: &str = "kind";
    pub const IMAGE: &str = "image";

    /// What `key` says a suggestion changed about the block, if it is one of
    /// the [`WAS`](crate::marks::attr::WAS) keys, which have the values they
    /// have on text: a kind is its number, an image `<width>:<alternative
    /// text>` with no width for one that had none.
    pub fn was(key: &str) -> Option<&str> {
        key.strip_prefix(crate::marks::attr::WAS).filter(|of| {
            matches!(
                *of,
                KIND | IMAGE
                    | INDENT
                    | ALIGN
                    | CHECKED
                    | LANG
                    | START
                    | LINE_HEIGHT
                    | SPACE_BEFORE
                    | SPACE_AFTER
                    | DIR
                    | HEADER_ROW
            )
        })
    }

    /// Whether `old` can be what [`was`] key `of` was.
    fn valid_old(of: &str, old: Option<&str>) -> bool {
        match (of, old) {
            (KIND, Some(kind)) => {
                kind.len() <= 2
                    && kind.bytes().all(|b| b.is_ascii_digit())
                    && kind.parse().is_ok_and(|k: super::BlockKind| {
                        k <= super::MAX_KIND && !matches!(k, super::TABLE | super::ROW | super::CELL)
                    })
            }
            (IMAGE, Some(image)) => image.split_once(':').is_some_and(|(width, alt)| {
                width.len() <= 5
                    && width.bytes().all(|b| b.is_ascii_digit())
                    && alt.len() <= 1024
                    && !alt.chars().any(|c| c.is_control() || c == ']')
            }),
            (KIND | IMAGE, None) => false,
            (_, old) => old.map_or(true, |v| valid(of, v)),
        }
    }

    /// Every named key the editor's own setters accept; they also take the
    /// open namespace ([`crate::marks::attr::is_open`]) and the [`was`] keys.
    /// A peer's step with
    /// any other key still applies, so a newer client's keys survive a round
    /// trip through an older one.
    pub const KEYS: [&str; 19] = [
        INDENT,
        ALIGN,
        CHECKED,
        LANG,
        COLWIDTHS,
        COLSPAN,
        ROWSPAN,
        HEADER_ROW,
        START,
        LINE_HEIGHT,
        SPACE_BEFORE,
        SPACE_AFTER,
        DIR,
        INSERTED,
        DELETED,
        SPLIT,
        JOIN,
        PAGE,
        SECTION,
    ];

    /// Whether the editor's own setters accept `key` at all.
    pub fn known(key: &str) -> bool {
        KEYS.contains(&key) || crate::marks::attr::is_open(key) || was(key).is_some()
    }

    /// The footnote or endnote a block is of (see web/src/notes.js).
    pub const NOTE: &str = "x-tpw-note";

    /// Whether a block split by Enter or a multi-paragraph paste copies
    /// `key` to the new block. A paragraph's formatting and code language
    /// carry, as in Word and Google Docs; a new task item starts unchecked
    /// and a new ordered item counts on; table geometry belongs to the
    /// container Enter never copies. A note of several paragraphs is one note.
    pub fn carries_on_split(key: &str) -> bool {
        matches!(
            key,
            INDENT | ALIGN | LANG | LINE_HEIGHT | SPACE_BEFORE | SPACE_AFTER | DIR | NOTE
        )
    }

    /// Whether `value` is well formed for `key`. The editor's setters
    /// ignore anything else, so a bad value never reaches a peer.
    pub fn valid(key: &str, value: &str) -> bool {
        let int_in = |lo: u32, hi: u32| {
            !value.is_empty()
                && value.len() <= 5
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
            // As far as HTML's own go.
            COLSPAN => int_in(1, 1000),
            ROWSPAN => int_in(1, 65_534),
            START => {
                value == "continue"
                    || (value.len() <= 5
                        && value.bytes().all(|b| b.is_ascii_digit())
                        && value.parse::<u32>().is_ok_and(|n| n > 0))
            }
            LINE_HEIGHT => {
                let (whole, frac) = value.split_once('.').unwrap_or((value, "0"));
                (1..=2).contains(&frac.len())
                    && frac.bytes().all(|b| b.is_ascii_digit())
                    && (matches!(whole, "1" | "2")
                        || (whole == "3" && frac.bytes().all(|b| b == b'0')))
            }
            SPACE_BEFORE | SPACE_AFTER => int_in(0, 96),
            DIR => matches!(value, "ltr" | "rtl" | "auto"),
            INSERTED | DELETED | SPLIT | JOIN => crate::marks::attr::valid_suggestion(value),
            PAGE => {
                value.len() <= MAX_PAGE
                    && value.starts_with('{')
                    && value.ends_with('}')
                    && !value.contains(char::is_control)
            }
            SECTION => int_in(1, 9999),
            _ => match was(key) {
                Some(of) => {
                    let (suggestion, old) = crate::marks::attr::split_was(value);
                    crate::marks::attr::valid_suggestion(suggestion) && valid_old(of, old)
                }
                None => crate::marks::attr::is_open(key) && crate::marks::attr::valid_open(value),
            },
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
        assert!(attr::valid(attr::SECTION, "1") && !attr::valid(attr::SECTION, "0"));
        let page = |n: usize| format!("{{{}}}", " ".repeat(n - 2));
        assert!(attr::valid(attr::PAGE, &page(attr::MAX_PAGE)));
        assert!(!attr::valid(attr::PAGE, &page(attr::MAX_PAGE + 1)));
        assert!(!attr::valid(attr::PAGE, "7") && !attr::valid(attr::PAGE, "{\n}"));
        assert!(!attr::carries_on_split(attr::PAGE) && !attr::carries_on_split(attr::SECTION));
        assert!(attr::valid(attr::LANG, "c++") && !attr::valid(attr::LANG, "a b"));
        assert!(attr::valid(attr::COLWIDTHS, "120,80,200"));
        assert!(!attr::valid(attr::COLWIDTHS, "120,,80") && !attr::valid(attr::COLWIDTHS, "1px"));
        assert!(attr::valid(attr::COLSPAN, "2") && !attr::valid(attr::ROWSPAN, "0"));
        assert!(attr::valid(attr::HEADER_ROW, "true") && !attr::valid(attr::HEADER_ROW, "1"));
        assert!(!attr::valid("font", "x"));
        assert_eq!(block_name(TASK), "task");
    }

    #[test]
    fn paragraph_format_and_suggestion_values_are_validated() {
        let cases: [(&str, &[&str], &[&str]); 10] = [
            (attr::START, &["1", "99999", "continue"], &["0", "100000", "+3", "", "Continue"]),
            (
                attr::LINE_HEIGHT,
                &["1", "1.15", "2.5", "3.00"],
                &["0.9", "3.01", "1.155", "1.", ".5", "", "01.5", "1.5 "],
            ),
            (attr::SPACE_BEFORE, &["0", "12", "96"], &["97", "-1", "6.5", "6pt", ""]),
            (attr::SPACE_AFTER, &["0", "8", "96"], &["97", "+1", "1e1", ""]),
            (attr::DIR, &["ltr", "rtl", "auto"], &["LTR", "left", ""]),
            (attr::INSERTED, &["a1:7:mb2k3j4f", "q:0:0"], &["ins:a1:7:0", "a1:7", "A:7:0", ""]),
            (attr::DELETED, &["a1:7:mb2k3j4f", "q:0:0"], &["ins:a1:7:0", "a1:7", "A:7:0", ""]),
            (attr::SPLIT, &["a1:7:mb2k3j4f", "q:0:0"], &["ins:a1:7:0", "a1:7", "A:7:0", ""]),
            (attr::JOIN, &["a1:7:mb2k3j4f", "q:0:0"], &["ins:a1:7:0", "a1:7", "A:7:0", ""]),
            ("x-ref", &["", "a b", "7"], &["a\tb", "\u{0}", "\u{85}"]),
        ];
        for (key, good, bad) in cases {
            assert!(attr::known(key), "{key}");
            for v in good {
                assert!(attr::valid(key, v), "{key} {v:?}");
            }
            for v in bad {
                assert!(!attr::valid(key, v), "{key} {v:?}");
            }
        }
        assert!(attr::valid("x-ref", &"v".repeat(256)) && !attr::valid("x-ref", &"v".repeat(257)));
        assert!(!attr::known("x-") && !attr::known("sug"));
    }

    #[test]
    fn a_was_key_names_a_suggestion_and_the_old_look_of_the_block() {
        let cases: [(&str, &[&str], &[&str]); 4] = [
            ("was-kind", &["s1:7:k:0", "s1:7:k:14"], &["s1:7:k", "s1:7:k:11", "s1:7:k:15", "s1:7:k:+1", "0"]),
            ("was-align", &["s1:7:k", "s1:7:k:center"], &["s1:7:k:middle", "s1:7:k:", "center"]),
            ("was-lineheight", &["s1:7:k:1.5"], &["s1:7:k:9"]),
            (
                "was-image",
                &["s1:7:k::", "s1:7:k:300:a: cat"],
                &["s1:7:k", "s1:7:k:300", "s1:7:k:x:cat", "s1:7:k::a]b", "s1:7:k::a\nb"],
            ),
        ];
        for (key, good, bad) in cases {
            assert!(attr::known(key), "{key}");
            for v in good {
                assert!(attr::valid(key, v), "{key} {v:?}");
            }
            for v in bad {
                assert!(!attr::valid(key, v), "{key} {v:?}");
            }
        }
        for key in ["was-", "was-split", "was-colspan", "was-bold", "was-x-a"] {
            assert!(!attr::known(key), "{key}");
        }
        // Enter copies the look of a line; whether the copy is suggested too
        // is for whoever makes the line to say.
        assert!(!attr::carries_on_split("was-align"));
    }
}
