//! Block kinds — line-level structure in the *content-view* model.
//!
//! A block is a line: every line carries one `kind` (paragraph, heading level,
//! quote, code, list item). This keeps the public position space identical to
//! the flat text model (no in-band tokens, no position shifts), so the existing
//! authorship/OT/collab machinery and its whole test oracle stay valid, while
//! the view gains real block structure. Nesting and tables are the next layer
//! (they become container kinds over ranges of these line-blocks).
//!
//! Kind changes travel as [`crate::step::Step::Block`], rebase like marks
//! (positions map through concurrent text edits; the kind is what converges),
//! and are attributed + undoable like any other step.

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

/// Per-line kinds for a document. Invariant: `len()` equals the document's line
/// count; the `Editor` keeps them in lock-step through every text mutation.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct BlockKinds(Vec<BlockKind>);

impl BlockKinds {
    /// An empty document still has one (empty) line.
    pub fn new() -> Self {
        BlockKinds(vec![PARAGRAPH])
    }

    /// `n` paragraph lines (at least one).
    pub fn from_len(n: usize) -> Self {
        BlockKinds(vec![PARAGRAPH; n.max(1)])
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Kind of `line` (clamped: out-of-range reads as paragraph).
    pub fn get(&self, line: usize) -> BlockKind {
        self.0.get(line).copied().unwrap_or(PARAGRAPH)
    }

    /// Set every line in the inclusive range `[l0, l1]` to `kind`.
    pub fn set_range(&mut self, l0: usize, l1: usize, kind: BlockKind) {
        let end = l1.min(self.0.len().saturating_sub(1));
        for slot in self.0.iter_mut().take(end + 1).skip(l0) {
            *slot = kind;
        }
    }

    /// Coalesced `(line_count, kind)` runs over the half-open range `[l0, l1)`.
    /// Captures a `Step::Block`'s `prev` for exact local inversion.
    pub fn runs(&self, l0: usize, l1: usize) -> Vec<(usize, BlockKind)> {
        let end = l1.min(self.0.len());
        let mut out: Vec<(usize, BlockKind)> = Vec::new();
        for &k in self.0.iter().take(end).skip(l0.min(end)) {
            match out.last_mut() {
                Some((n, kk)) if *kk == k => *n += 1,
                _ => out.push((1, k)),
            }
        }
        out
    }

    /// Restore `runs` (as produced by [`BlockKinds::runs`]) starting at line
    /// `l0` — the exact inverse of the set that captured them.
    pub fn apply_runs(&mut self, l0: usize, runs: &[(usize, BlockKind)]) {
        let mut line = l0;
        for &(n, kind) in runs {
            for _ in 0..n {
                if line < self.0.len() {
                    self.0[line] = kind;
                }
                line += 1;
            }
        }
    }

    /// Replace the whole vector (used after a text mutation recomputes lines).
    pub fn set_all(&mut self, v: Vec<BlockKind>) {
        self.0 = if v.is_empty() { vec![PARAGRAPH] } else { v };
    }

    pub fn iter(&self) -> impl Iterator<Item = BlockKind> + '_ {
        self.0.iter().copied()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_and_apply_round_trip() {
        let mut b = BlockKinds::from_len(5);
        b.set_range(1, 3, H1);
        assert_eq!(b.runs(0, 5), vec![(1, PARAGRAPH), (3, H1), (1, PARAGRAPH)]);
        let prev = b.runs(0, 5);
        b.set_range(0, 4, QUOTE);
        assert_eq!(b.runs(0, 5), vec![(5, QUOTE)]);
        b.apply_runs(0, &prev);
        assert_eq!(b.runs(0, 5), vec![(1, PARAGRAPH), (3, H1), (1, PARAGRAPH)]);
    }

    #[test]
    fn get_clamps() {
        let b = BlockKinds::from_len(2);
        assert_eq!(b.get(5), PARAGRAPH);
    }
}
