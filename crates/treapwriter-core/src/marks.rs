//! `Marks` — inline formatting as a `u8` bitflag set (v0.2).
//!
//! Seven independent single-bit marks. The `AuthorTree` stores the raw `u8` on
//! each piece; this newtype is the ergonomic wrapper the editor/view use to
//! build and inspect mark sets. Each collaborative `Step::Mark` toggles exactly
//! one bit, so concurrent different-bit toggles commute and same-bit overlaps
//! resolve by (deterministic) server order.

use std::collections::BTreeMap;
use std::sync::Arc;

/// Valued inline marks on one run of text: attribute key to value (see
/// [`attr`]). Many pieces carry the same map, so it is shared, and an empty
/// map is always `None` so equal styling compares equal.
pub type MarkAttrs = Option<Arc<BTreeMap<String, String>>>;

/// Whether two runs carry the same valued marks.
pub fn attrs_eq(a: &MarkAttrs, b: &MarkAttrs) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => Arc::ptr_eq(x, y) || x == y,
        _ => false,
    }
}

/// One key's value in `attrs`.
pub fn attr_value<'a>(attrs: &'a MarkAttrs, key: &str) -> Option<&'a String> {
    attrs.as_ref().and_then(|m| m.get(key))
}

/// `attrs` with `key` set to `value` (removed for `None`), sharing `attrs`
/// itself when nothing changes.
pub fn with_attr(attrs: &MarkAttrs, key: &str, value: Option<&str>) -> MarkAttrs {
    if attr_value(attrs, key).map(String::as_str) == value {
        return attrs.clone();
    }
    let mut map = attrs.as_deref().cloned().unwrap_or_default();
    match value {
        Some(v) => {
            map.insert(key.to_string(), v.to_string());
        }
        None => {
            map.remove(key);
        }
    }
    (!map.is_empty()).then(|| Arc::new(map))
}

/// Valued inline mark keys. Each travels as its own
/// [`crate::step::Step::MarkAttr`], so concurrent changes to different keys
/// of one run both survive and one key resolves last-writer-wins.
pub mod attr {
    /// Hyperlink target URL.
    pub const LINK: &str = "link";
    /// Text colour, a CSS colour.
    pub const COLOR: &str = "color";
    /// Background highlight, a CSS colour.
    pub const HIGHLIGHT: &str = "highlight";
    /// Font family, a CSS font-family list.
    pub const FONT: &str = "font";
    /// Font size, a number with a `pt` or `px` unit.
    pub const SIZE: &str = "size";
    /// Comment anchors. The value is a space-separated list of thread ids, so
    /// overlapping comments share one run: a run is one valued mark per key,
    /// and a second key per thread would have no bound. Two peers commenting
    /// the same run at once resolve last-writer-wins and one id can be lost;
    /// the thread itself lives outside the document and survives that.
    pub const COMMENT: &str = "comment";
    /// Suggested insertion: text a reviewer proposes to add. The value names
    /// the suggestion, `<id>:<author>:<time36>` (see [`valid_suggestion`]).
    pub const INS: &str = "ins";
    /// Suggested deletion: text a reviewer proposes to remove, valued like
    /// [`INS`].
    pub const DEL: &str = "del";

    /// Before a mark's name ([`crate::marks::mark_name`]) or a valued key: the
    /// suggestion that changed it on this text, and what it was, as
    /// `<suggestion>` when the text did not have it and `<suggestion>:<old
    /// value>` when it did ("1" for a mark). The text itself has the new
    /// format, so a client that does not know these keys shows it right. One
    /// key for each thing that can change, since two people can each have
    /// changed another.
    pub const WAS: &str = "was-";

    /// What `key` says was changed, if it is one of the [`WAS`] keys.
    pub fn was(key: &str) -> Option<&str> {
        key.strip_prefix(WAS)
            .filter(|of| is_mark(of) || matches!(*of, LINK | COLOR | HIGHLIGHT | FONT | SIZE))
    }

    fn is_mark(name: &str) -> bool {
        super::Marks::BITS
            .iter()
            .any(|&bit| super::mark_name(bit) == Some(name))
    }

    /// The suggestion and the old value in the value of a [`WAS`] key. The old
    /// value can have colons of its own.
    pub fn split_was(value: &str) -> (&str, Option<&str>) {
        match value.match_indices(':').nth(2) {
            Some((at, _)) => (&value[..at], Some(&value[at + 1..])),
            None => (value, None),
        }
    }

    /// Longest id in a [`COMMENT`] list, and the most ids one run carries.
    const MAX_COMMENT_ID: usize = 32;
    const MAX_COMMENT_IDS: usize = 8;

    /// Every named key the editor's own setters accept; they also take the
    /// open namespace ([`is_open`]). A peer's step with any other key still
    /// applies.
    pub const KEYS: [&str; 8] = [LINK, COLOR, HIGHLIGHT, FONT, SIZE, COMMENT, INS, DEL];

    /// Longest name after the `x-` of an open key, and longest open value.
    const MAX_OPEN_NAME: usize = 32;
    const MAX_OPEN_VALUE: usize = 256;

    /// Whether `key` is in the open namespace, `x-` and a name: a host's own
    /// attributes, on marks and blocks alike, which the core keeps and syncs
    /// without giving them a meaning.
    pub fn is_open(key: &str) -> bool {
        key.strip_prefix("x-").is_some_and(|name| {
            (1..=MAX_OPEN_NAME).contains(&name.len())
                && name
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
    }

    /// Whether `value` may be stored under an open key.
    pub fn valid_open(value: &str) -> bool {
        value.len() <= MAX_OPEN_VALUE && !value.chars().any(char::is_control)
    }

    /// Whether the editor's own setters accept `key` at all.
    pub fn known(key: &str) -> bool {
        KEYS.contains(&key) || is_open(key) || was(key).is_some()
    }

    /// Whether `value` names a suggestion: `<id>:<author>:<time36>`, with the
    /// author a decimal author id and the time base-36 milliseconds. The
    /// latest time a JS `Date` holds has 11 base-36 digits.
    pub fn valid_suggestion(value: &str) -> bool {
        let lower36 = |s: &str, max: usize| {
            (1..=max).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        };
        let mut parts = value.split(':');
        let (Some(id), Some(author), Some(time), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return false;
        };
        lower36(id, 24)
            && (1..=10).contains(&author.len())
            && author.bytes().all(|b| b.is_ascii_digit())
            && author.parse::<u32>().is_ok()
            && lower36(time, 11)
    }

    /// Whether text typed at the edge of a run carrying `key` takes it on.
    /// A link is not inclusive (ProseMirror's `inclusive: false`): typing
    /// just after or before a link stays plain, typing inside it stays
    /// linked. A comment or a suggestion covers exactly the text it was made
    /// on, so it behaves the same way, and so does an open key, whose
    /// meaning the core cannot know. Colours and fonts extend like bold does,
    /// and what a format was goes wherever the format does.
    pub fn inclusive(key: &str) -> bool {
        let key = was(key).unwrap_or(key);
        !matches!(key, LINK | COMMENT | INS | DEL) && !is_open(key)
    }

    /// Whether inserted text may take `key` on from its neighbours at all.
    /// Text typed strictly inside a suggested deletion is new, so accepting
    /// the deletion must not remove it.
    pub fn inherited(key: &str) -> bool {
        key != DEL
    }

    /// Whether `value` is well formed for `key`. Values reach CSS and
    /// `href`s, so the editor refuses anything that could escape them; a
    /// renderer must still treat peers' values as untrusted.
    pub fn valid(key: &str, value: &str) -> bool {
        match key {
            LINK => {
                let lower: String = value
                    .chars()
                    .filter(|c| !c.is_ascii_whitespace() && !c.is_ascii_control())
                    .take(16)
                    .collect::<String>()
                    .to_ascii_lowercase();
                !value.is_empty()
                    && value.len() <= 2048
                    && !value.chars().any(|c| c.is_control())
                    && !["javascript:", "vbscript:", "data:"]
                        .iter()
                        .any(|s| lower.starts_with(s))
            }
            COLOR | HIGHLIGHT => {
                !value.is_empty()
                    && value.len() <= 64
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"#(),.% -".contains(&b))
            }
            FONT => {
                !value.is_empty()
                    && value.len() <= 128
                    && value
                        .chars()
                        .all(|c| !c.is_control() && !"\\;{}<>".contains(c))
            }
            SIZE => {
                let num = value
                    .strip_suffix("pt")
                    .or_else(|| value.strip_suffix("px"))
                    .unwrap_or("");
                !num.is_empty()
                    && num.len() <= 6
                    && num.bytes().all(|b| b.is_ascii_digit() || b == b'.')
                    && num.parse::<f32>().is_ok_and(|n| n > 0.0 && n <= 400.0)
            }
            COMMENT => {
                let mut ids = 0;
                value.split(' ').all(|id| {
                    ids += 1;
                    ids <= MAX_COMMENT_IDS
                        && (1..=MAX_COMMENT_ID).contains(&id.len())
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                })
            }
            INS | DEL => valid_suggestion(value),
            _ => match was(key) {
                Some(of) => {
                    let (suggestion, old) = split_was(value);
                    valid_suggestion(suggestion)
                        && old.map_or(true, |v| if is_mark(of) { v == "1" } else { valid(of, v) })
                }
                None => is_open(key) && valid_open(value),
            },
        }
    }
}

/// A set of inline marks packed into a `u8` (bitflags).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct Marks(pub u8);

impl Marks {
    pub const NONE: Marks = Marks(0);
    pub const BOLD: u8 = 1;
    pub const ITALIC: u8 = 2;
    pub const UNDERLINE: u8 = 4;
    pub const CODE: u8 = 8;
    pub const STRIKE: u8 = 16;
    pub const SUB: u8 = 32;
    pub const SUPERSCRIPT: u8 = 64;
    /// Every defined bit, one per entry. Anything that captures, restores or
    /// emits marks bit by bit walks this, so a new bit only needs adding here.
    pub const BITS: [u8; 7] = [
        Marks::BOLD,
        Marks::ITALIC,
        Marks::UNDERLINE,
        Marks::CODE,
        Marks::STRIKE,
        Marks::SUB,
        Marks::SUPERSCRIPT,
    ];
    /// Every defined bit — a mask for validating/clearing unknown bits.
    pub const ALL: u8 = Marks::BOLD
        | Marks::ITALIC
        | Marks::UNDERLINE
        | Marks::CODE
        | Marks::STRIKE
        | Marks::SUB
        | Marks::SUPERSCRIPT;

    /// The bit that setting `mark` clears, if any. Subscript and superscript
    /// exclude each other as they do in Word and Google Docs; peers can still
    /// set both concurrently, so renderers must cope with the pair.
    pub fn excluded_by(mark: u8) -> Option<u8> {
        match mark {
            Marks::SUB => Some(Marks::SUPERSCRIPT),
            Marks::SUPERSCRIPT => Some(Marks::SUB),
            _ => None,
        }
    }

    /// Wrap a raw bitset (unknown bits are kept as-is; callers pass single bits).
    pub fn from_bits(bits: u8) -> Marks {
        Marks(bits)
    }

    /// The raw bitset.
    pub fn bits(self) -> u8 {
        self.0
    }

    /// True if *all* bits in `mark` are set.
    pub fn contains(self, mark: u8) -> bool {
        self.0 & mark == mark
    }

    /// Return a copy with `mark`'s bits set (`on`) or cleared.
    pub fn with(self, mark: u8, on: bool) -> Marks {
        if on {
            Marks(self.0 | mark)
        } else {
            Marks(self.0 & !mark)
        }
    }

    /// Set or clear `mark` in place.
    pub fn set(&mut self, mark: u8, on: bool) {
        *self = self.with(mark, on);
    }

    pub fn is_bold(self) -> bool {
        self.contains(Marks::BOLD)
    }

    pub fn is_italic(self) -> bool {
        self.contains(Marks::ITALIC)
    }

    pub fn is_underline(self) -> bool {
        self.contains(Marks::UNDERLINE)
    }

    pub fn is_code(self) -> bool {
        self.contains(Marks::CODE)
    }
}

/// Human-readable name for a single mark bit (for change-log previews).
/// Returns `None` for zero or multi-bit inputs.
pub fn mark_name(mark: u8) -> Option<&'static str> {
    match mark {
        Marks::BOLD => Some("bold"),
        Marks::ITALIC => Some("italic"),
        Marks::UNDERLINE => Some("underline"),
        Marks::CODE => Some("code"),
        Marks::STRIKE => Some("strike"),
        Marks::SUB => Some("sub"),
        Marks::SUPERSCRIPT => Some("superscript"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn set_and_contains() {
        let mut m = Marks::NONE;
        assert!(!m.is_bold());
        m.set(Marks::BOLD, true);
        m.set(Marks::ITALIC, true);
        assert!(m.is_bold() && m.is_italic());
        assert!(!m.is_underline());
        assert_eq!(m.bits(), 3);
        m.set(Marks::BOLD, false);
        assert!(!m.is_bold() && m.is_italic());
    }

    #[test]
    fn with_is_pure() {
        let m = Marks::from_bits(Marks::CODE);
        assert!(m.with(Marks::BOLD, true).is_bold());
        assert!(m.is_code()); // original unchanged
    }

    #[test]
    fn names() {
        assert_eq!(mark_name(Marks::UNDERLINE), Some("underline"));
        assert_eq!(mark_name(0), None);
        assert_eq!(mark_name(Marks::BOLD | Marks::ITALIC), None);
        assert_eq!(mark_name(Marks::STRIKE), Some("strike"));
        assert_eq!(mark_name(Marks::SUPERSCRIPT), Some("superscript"));
    }

    #[test]
    fn bits_cover_all_once() {
        let mut acc = 0u8;
        for bit in Marks::BITS {
            assert_eq!(bit.count_ones(), 1);
            assert_eq!(acc & bit, 0, "bit {bit} listed twice");
            acc |= bit;
        }
        assert_eq!(acc, Marks::ALL);
        assert!(mark_name(Marks::ALL).is_none());
        assert!(Marks::BITS.iter().all(|&b| mark_name(b).is_some()));
    }

    #[test]
    fn attr_values_are_validated_per_key() {
        use attr::*;
        assert!(valid(LINK, "https://example.com/a?b=c"));
        assert!(valid(LINK, "mailto:x@y.z") && valid(LINK, "#anchor"));
        assert!(!valid(LINK, "javascript:alert(1)"));
        assert!(!valid(LINK, " JavaScript:alert(1)") && !valid(LINK, "java\tscript:x"));
        assert!(!valid(LINK, "data:text/html,x") && !valid(LINK, ""));
        assert!(valid(COLOR, "#ff0000") && valid(COLOR, "rgb(1, 2, 3)"));
        assert!(valid(HIGHLIGHT, "yellow"));
        assert!(!valid(COLOR, "red;background:url(x)") && !valid(COLOR, ""));
        assert!(valid(FONT, "\"Times New Roman\", serif"));
        assert!(valid(FONT, "Georgia, serif") && !valid(FONT, "a;b"));
        assert!(valid(SIZE, "12pt") && valid(SIZE, "10.5px"));
        assert!(!valid(SIZE, "12") && !valid(SIZE, "0pt") && !valid(SIZE, "pt"));
        assert!(!valid("weight", "bold"));
        assert!(!inclusive(LINK) && inclusive(COLOR) && inclusive(HIGHLIGHT));
    }

    #[test]
    fn comment_value_is_a_bounded_id_list() {
        use attr::*;
        assert!(valid(COMMENT, "c1") && valid(COMMENT, "c_1-A c2"));
        assert!(valid(COMMENT, &"x".repeat(32)) && !valid(COMMENT, &"x".repeat(33)));
        assert!(valid(COMMENT, "1 2 3 4 5 6 7 8") && !valid(COMMENT, "1 2 3 4 5 6 7 8 9"));
        for bad in ["", " ", "a ", " a", "a  b", "a,b", "a\tb", "a\nb", "<x>", "é", "a;b"] {
            assert!(!valid(COMMENT, bad), "{bad:?}");
        }
        assert!(!inclusive(COMMENT));
    }

    #[test]
    fn with_attr_keeps_maps_canonical() {
        let none: MarkAttrs = None;
        let red = with_attr(&none, "color", Some("red"));
        assert_eq!(attr_value(&red, "color").map(String::as_str), Some("red"));
        let same = with_attr(&red, "color", Some("red"));
        assert!(Arc::ptr_eq(red.as_ref().unwrap(), same.as_ref().unwrap()));
        assert_eq!(with_attr(&red, "color", None), None);
        assert!(attrs_eq(
            &with_attr(&none, "link", Some("x")),
            &with_attr(&none, "link", Some("x"))
        ));
        assert!(!attrs_eq(&red, &none));
    }

    #[test]
    fn sub_and_superscript_exclude_each_other() {
        assert_eq!(Marks::excluded_by(Marks::SUB), Some(Marks::SUPERSCRIPT));
        assert_eq!(Marks::excluded_by(Marks::SUPERSCRIPT), Some(Marks::SUB));
        assert_eq!(Marks::excluded_by(Marks::BOLD), None);
    }

    #[test]
    fn suggestion_marks_name_an_id_an_author_and_a_time() {
        use attr::*;
        for key in [INS, DEL] {
            for ok in ["a:0:0", "s1x9:4294967295:mb2k3j4f", "abcdefghijklmnopqrstuvwx:7:2gosa7pa2gv"] {
                assert!(valid(key, ok), "{key} {ok}");
            }
            for bad in [
                "",
                "a:1",
                "a:1:2:3",
                "A:1:mb2k3j4f",
                "a:4294967296:mb2k3j4f",
                "a:+1:mb2k3j4f",
                "a::mb2k3j4f",
                "a:1:MB2K",
                "a:1:",
                "abcdefghijklmnopqrstuvwxy:7:0",
            ] {
                assert!(!valid(key, bad), "{key} {bad}");
            }
            assert!(known(key) && !inclusive(key));
        }
        assert!(inherited(INS) && !inherited(DEL));
    }

    #[test]
    fn a_was_key_names_a_suggestion_and_the_old_format() {
        let cases: [(&str, &[&str], &[&str]); 4] = [
            ("was-bold", &["s1:7:k", "s1:7:k:1"], &["s1:7", "s1:7:k:", "s1:7:k:0", "s1:7:k:true", ""]),
            ("was-color", &["s1:7:k", "s1:7:k:red"], &["s1:7:k:red;x", "s1:7:k:", "red"]),
            ("was-size", &["s1:7:k:12pt"], &["s1:7:k:12"]),
            (
                "was-link",
                &["s1:7:k", "s1:7:k:https://a.b/c:d"],
                &["s1:7:k:javascript:x", "S1:7:k:https://a.b"],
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
        for key in ["was-", "was-ins", "was-comment", "was-x-a", "was-kind", "was-was-bold"] {
            assert!(!attr::known(key) && !attr::valid(key, "s1:7:k"), "{key}");
        }
        assert_eq!(attr::split_was("s1:7:k:https://a"), ("s1:7:k", Some("https://a")));
        assert_eq!(attr::split_was("s1:7:k"), ("s1:7:k", None));
        assert!(attr::inclusive("was-bold") && attr::inclusive("was-color"));
        assert!(!attr::inclusive("was-link") && attr::inherited("was-link"));
    }

    #[test]
    fn open_keys_take_any_short_text() {
        use attr::*;
        let longest = format!("x-{}", "k".repeat(32));
        for key in ["x-a", "x-host-ref-2", longest.as_str()] {
            assert!(known(key) && !inclusive(key) && inherited(key), "{key}");
            for ok in ["", "any text; <even> \"this\"", "\u{e9}".repeat(128).as_str()] {
                assert!(valid(key, ok), "{key} {ok}");
            }
            for bad in ["a\nb", "\u{7f}", "\u{e9}".repeat(129).as_str()] {
                assert!(!valid(key, bad), "{key} {bad:?}");
            }
        }
        for key in ["x-", "x-A", "x_a", "X-a", "x-a b", "y-a", format!("{longest}k").as_str()] {
            assert!(!known(key) && !valid(key, "v"), "{key}");
        }
    }
}
