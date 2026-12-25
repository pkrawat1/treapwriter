//! `Doc` — a thin `ropey::Rope` wrapper with a UTF-16 code-unit addressed API.
//!
//! Every public position and length here is a **UTF-16 code unit** (JS-native).
//! ropey char indices stay internal. Conversions are O(log n) via ropey's
//! `char_to_utf16_cu` / `utf16_cu_to_char`. Public entry points [`Doc::snap`]
//! clamp a position into `[0, len]` and, if it would split a surrogate pair,
//! snap it *down* to the enclosing char boundary.

use ropey::Rope;

/// Block-open sentinel: a noncharacter, never valid text, reserved to mark the
/// start of a block's content in the flat position space.
pub const SENTINEL_OPEN: char = '\u{FDD0}';
/// Block-close sentinel: pairs with [`SENTINEL_OPEN`].
pub const SENTINEL_CLOSE: char = '\u{FDD1}';

/// True if `ch` is disallowed in ordinary (user-supplied) text: the sentinels
/// themselves, or `\n` (demoted from separator to ordinary disallowed char —
/// paragraph breaks are now `close+open` sentinel pairs, see
/// `Editor::apply_edit`'s normalization layer).
pub fn is_disallowed(ch: char) -> bool {
    ch == '\n' || ch == SENTINEL_OPEN || ch == SENTINEL_CLOSE
}

/// Strip every disallowed char (see [`is_disallowed`]) from `text`. Used at
/// every insertion entry point that carries user-supplied text.
pub fn sanitize(text: &str) -> String {
    if text.chars().any(is_disallowed) {
        text.chars().filter(|c| !is_disallowed(*c)).collect()
    } else {
        text.to_string()
    }
}

/// Rope-backed text document, addressed in UTF-16 code units.
#[derive(Clone, Debug, Default)]
pub struct Doc {
    rope: Rope,
}

impl Doc {
    /// Empty document.
    pub fn new() -> Self {
        Doc { rope: Rope::new() }
    }

    /// Document initialized from `text`.
    #[allow(clippy::should_implement_trait)] // infallible constructor; not `FromStr`
    pub fn from_str(text: &str) -> Self {
        Doc {
            rope: Rope::from_str(text),
        }
    }

    /// Length in UTF-16 code units.
    pub fn len(&self) -> usize {
        self.rope.len_utf16_cu()
    }

    /// True if the document is empty.
    pub fn is_empty(&self) -> bool {
        self.rope.len_chars() == 0
    }

    /// Number of lines (always ≥ 1; a trailing `\n` yields a final empty line).
    pub fn line_count(&self) -> usize {
        self.rope.len_lines()
    }

    /// Clamp `pos` into `[0, len]` and snap down off a surrogate-pair half.
    ///
    /// ropey's `utf16_cu_to_char` returns the char a mid-surrogate unit belongs
    /// to; converting that char back to UTF-16 yields the char's start ≤ `pos`.
    pub fn snap(&self, pos: usize) -> usize {
        let clamped = pos.min(self.len());
        let ch = self.rope.utf16_cu_to_char(clamped);
        self.rope.char_to_utf16_cu(ch)
    }

    /// The char at `pos`, clamped and snapped as [`Doc::snap`] does. A caller that
    /// only wants the char need not snap first, which is two more ways through the
    /// rope for each key.
    fn char_of_u16(&self, pos: usize) -> usize {
        self.rope.utf16_cu_to_char(pos.min(self.len()))
    }

    fn u16_of_char(&self, ch: usize) -> usize {
        self.rope.char_to_utf16_cu(ch)
    }

    /// UTF-16 position of the start of line `line` (clamped; one-past-end → len).
    pub fn pos_of_line(&self, line: usize) -> usize {
        let line = line.min(self.rope.len_lines());
        self.u16_of_char(self.rope.line_to_char(line))
    }

    /// Line index containing UTF-16 position `pos`.
    pub fn line_of_pos(&self, pos: usize) -> usize {
        self.rope.char_to_line(self.char_of_u16(pos))
    }

    /// Text of `[from, to)` (UTF-16 positions; snapped to char boundaries),
    /// including any sentinel chars verbatim. See [`Doc::text_content`] for
    /// the display/wire variant that strips them.
    pub fn slice(&self, from: usize, to: usize) -> String {
        if from >= to {
            return String::new();
        }
        let (cf, ct) = (self.char_of_u16(from), self.char_of_u16(to));
        self.rope.slice(cf..ct).to_string()
    }

    /// Same as [`Doc::slice`] — the raw (sentinel-inclusive) text of
    /// `[from, to)`. Named to mirror [`Doc::text_content`] at call sites that
    /// care about the distinction.
    pub fn raw(&self, from: usize, to: usize) -> String {
        self.slice(from, to)
    }

    /// The whole text as borrowed pieces in order, so a full-document scan
    /// (the block-structure index rebuild) need not copy a multi-megabyte
    /// rope into one `String` first. ropey never splits a char across pieces.
    pub(crate) fn chunks(&self) -> impl Iterator<Item = &str> {
        self.rope.chunks()
    }

    /// Text of `[from, to)` with block sentinels stripped — the display/wire
    /// form (`text_content` vs `raw`, tree-design spec §3).
    pub fn text_content(&self, from: usize, to: usize) -> String {
        self.slice(from, to)
            .chars()
            .filter(|c| *c != SENTINEL_OPEN && *c != SENTINEL_CLOSE)
            .collect()
    }

    /// Text of `line`, including its trailing newline (empty string if out of
    /// range).
    pub fn line_text(&self, line: usize) -> String {
        match self.rope.get_line(line) {
            Some(s) => s.to_string(),
            None => String::new(),
        }
    }

    /// UTF-16 length of `line`, including its trailing newline.
    pub fn line_len(&self, line: usize) -> usize {
        match self.rope.get_line(line) {
            Some(s) => s.len_utf16_cu(),
            None => 0,
        }
    }

    /// Insert `text` at UTF-16 position `pos` (snapped), silently stripping
    /// any disallowed char (raw `\n`, or a sentinel) first — the entry point
    /// for ordinary user-supplied text. Returns the UTF-16 length actually
    /// inserted (post-sanitize).
    pub fn insert(&mut self, pos: usize, text: &str) -> usize {
        let clean = sanitize(text);
        self.insert_raw(pos, &clean)
    }

    /// Insert `text` verbatim (no sanitize pass) — for internal callers that
    /// have already vetted `text`, or that are deliberately placing a
    /// sentinel char (block normalization: `Editor`'s enter/join/paste-split).
    /// Never call this with unsanitized user text.
    pub fn insert_raw(&mut self, pos: usize, text: &str) -> usize {
        self.rope.insert(self.char_of_u16(pos), text);
        text.encode_utf16().count()
    }

    /// Remove `[from, to)` (UTF-16 positions; snapped). Returns the removed text.
    pub fn remove(&mut self, from: usize, to: usize) -> String {
        if from >= to {
            return String::new();
        }
        let (cf, ct) = (self.char_of_u16(from), self.char_of_u16(to));
        let removed = self.rope.slice(cf..ct).to_string();
        self.rope.remove(cf..ct);
        removed
    }
}

impl std::fmt::Display for Doc {
    /// Whole-document text (avoid on the hot path for big docs).
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.rope)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ascii_lengths() {
        let d = Doc::from_str("hello");
        assert_eq!(d.len(), 5);
        assert_eq!(d.line_count(), 1);
    }

    #[test]
    fn emoji_is_two_u16() {
        // 🦀 is one char, two UTF-16 units.
        let d = Doc::from_str("a🦀b");
        assert_eq!(d.len(), 4);
        assert_eq!(d.slice(1, 3), "🦀");
    }

    #[test]
    fn surrogate_snap_down() {
        let d = Doc::from_str("a🦀b");
        // Position 2 is the middle of the surrogate pair → snap down to 1.
        assert_eq!(d.snap(2), 1);
        assert_eq!(d.snap(1), 1);
        assert_eq!(d.snap(3), 3);
        assert_eq!(d.snap(99), 4);
    }

    #[test]
    fn slice_snaps_surrogate() {
        let d = Doc::from_str("a🦀b");
        // from=2 snaps to 1, to=2 snaps to 1 → empty (max(from)).
        assert_eq!(d.slice(2, 2), "");
        // from=1,to=2 → to snaps down to 1 → empty (never splits the pair).
        assert_eq!(d.slice(1, 2), "");
    }

    #[test]
    fn crlf_and_lines() {
        let d = Doc::from_str("ab\ncd\n");
        assert_eq!(d.line_count(), 3); // "ab\n", "cd\n", ""
        assert_eq!(d.pos_of_line(0), 0);
        assert_eq!(d.pos_of_line(1), 3);
        assert_eq!(d.pos_of_line(2), 6);
        assert_eq!(d.line_of_pos(0), 0);
        assert_eq!(d.line_of_pos(3), 1);
        assert_eq!(d.line_of_pos(5), 1);
        assert_eq!(d.line_text(0), "ab\n");
    }

    #[test]
    fn insert_and_remove_u16() {
        let mut d = Doc::from_str("abc");
        d.insert(1, "🦀");
        assert_eq!(d.to_string(), "a🦀bc");
        assert_eq!(d.len(), 5);
        let removed = d.remove(1, 3);
        assert_eq!(removed, "🦀");
        assert_eq!(d.to_string(), "abc");
    }

    #[test]
    fn insert_at_ends() {
        let mut d = Doc::new();
        d.insert(0, "hi");
        d.insert(2, "!");
        d.insert(0, ">");
        assert_eq!(d.to_string(), ">hi!");
    }
}
