//! `Marks` — inline formatting as a `u8` bitflag set (v0.2).
//!
//! Seven independent single-bit marks. The `AuthorTree` stores the raw `u8` on
//! each piece; this newtype is the ergonomic wrapper the editor/view use to
//! build and inspect mark sets. Each collaborative `Step::Mark` toggles exactly
//! one bit, so concurrent different-bit toggles commute and same-bit overlaps
//! resolve by (deterministic) server order.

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
    fn sub_and_superscript_exclude_each_other() {
        assert_eq!(Marks::excluded_by(Marks::SUB), Some(Marks::SUPERSCRIPT));
        assert_eq!(Marks::excluded_by(Marks::SUPERSCRIPT), Some(Marks::SUB));
        assert_eq!(Marks::excluded_by(Marks::BOLD), None);
    }
}
