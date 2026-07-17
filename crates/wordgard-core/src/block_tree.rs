//! `BlockTree` — the single source of truth for block structure: per
//! open-token flat position, `{ kind, attrs }`. Sentinels in the [`crate::text::Doc`]
//! rope only *reserve* positions; this map is what gives a reserved position
//! meaning.
//!
//! Modeled on the same idea as [`crate::authorship::AuthorTree`] — piece
//! metadata keyed by flat position, rebased through concurrent edits — but
//! keyed by an *explicit* position (an open-token's absolute offset) rather
//! than an implicit live-offset, so a plain ordered map (`BTreeMap`) is both
//! simpler and sufficient: no split-by-live-count bisection is needed because
//! a key here is never "inside" an edit the way a run of live text is. This
//! trades the treap's O(log P) rebase for an O(n) one (`rebase_replace`
//! rebuilds the map); acceptable for stage-1 doc sizes, flagged as the
//! obvious next perf lane if it matters later.

use std::collections::BTreeMap;

/// Per-block metadata: structural kind (see [`crate::block::BlockKind`]) plus
/// open-ended string attrs (heading level beyond what `kind` encodes, list
/// ordinal/indent, codeblock lang, table cell span, …). Stage 1 does not yet
/// populate `attrs` from any public API — the field exists so `Step::Block`'s
/// wire shape and stage-2 (tables) land without another structural change.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BlockMeta {
    pub kind: u8,
    pub attrs: BTreeMap<String, String>,
}

impl BlockMeta {
    pub fn new(kind: u8) -> Self {
        BlockMeta {
            kind,
            attrs: BTreeMap::new(),
        }
    }
}

/// Map from open-token flat position -> block metadata.
#[derive(Clone, Debug, Default)]
pub struct BlockTree {
    map: BTreeMap<usize, BlockMeta>,
}

impl BlockTree {
    pub fn new() -> Self {
        BlockTree {
            map: BTreeMap::new(),
        }
    }

    /// Number of blocks (open tokens) tracked.
    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }

    /// Reset to a single block at position 0 (fresh/loaded doc).
    pub fn reset_single(&mut self, kind: u8) {
        self.map.clear();
        self.map.insert(0, BlockMeta::new(kind));
    }

    pub fn clear(&mut self) {
        self.map.clear();
    }

    /// Insert (or overwrite) a block at `pos` with `kind` (empty attrs).
    pub fn insert(&mut self, pos: usize, kind: u8) {
        self.map.insert(pos, BlockMeta::new(kind));
    }

    /// Remove the block at `pos`, returning its metadata if present.
    pub fn remove(&mut self, pos: usize) -> Option<BlockMeta> {
        self.map.remove(&pos)
    }

    pub fn kind_at(&self, pos: usize) -> Option<u8> {
        self.map.get(&pos).map(|m| m.kind)
    }

    /// Set `kind` at `pos`, returning the previous kind (or `None` if there
    /// was no block there — a no-op).
    pub fn set_kind(&mut self, pos: usize, kind: u8) -> Option<u8> {
        self.map.get_mut(&pos).map(|m| {
            let prev = m.kind;
            m.kind = kind;
            prev
        })
    }

    /// Open-token positions in ascending order.
    pub fn positions(&self) -> Vec<usize> {
        self.map.keys().copied().collect()
    }

    /// The open-token position of the block containing content position
    /// `pos` — the greatest key `<= pos`. `None` on an empty tree.
    pub fn open_at_or_before(&self, pos: usize) -> Option<usize> {
        self.map.range(..=pos).next_back().map(|(&k, _)| k)
    }

    /// The next open-token position strictly after `pos` — O(log n), no
    /// allocation (unlike collecting [`BlockTree::positions`]). `None` if
    /// `pos`'s block is the last one.
    pub fn open_after(&self, pos: usize) -> Option<usize> {
        self.map
            .range((std::ops::Bound::Excluded(pos), std::ops::Bound::Unbounded))
            .next()
            .map(|(&k, _)| k)
    }

    /// All `(pos, kind)` pairs whose open token lies within `[from, to)`.
    pub fn in_range(&self, from: usize, to: usize) -> Vec<(usize, u8)> {
        self.map
            .range(from..to)
            .map(|(&pos, m)| (pos, m.kind))
            .collect()
    }

    /// Rebase every tracked position through a `Replace` at
    /// `[from, from+del_len)` -> `ins_len` units: positions before `from` are
    /// untouched, positions inside the deleted range are dropped (their block
    /// boundary no longer exists), positions at/after the deletion end shift
    /// by `ins_len as i64 - del_len as i64`.
    pub fn rebase_replace(&mut self, from: usize, del_len: usize, ins_len: usize) {
        if del_len == 0 && ins_len == 0 {
            return;
        }
        let to = from + del_len;
        let delta = ins_len as i64 - del_len as i64;
        let mut next = BTreeMap::new();
        for (pos, meta) in self.map.iter() {
            let pos = *pos;
            if pos < from {
                next.insert(pos, meta.clone());
            } else if pos >= to {
                let np = (pos as i64 + delta).max(0) as usize;
                next.insert(np, meta.clone());
            }
            // else: pos in [from, to) -> its open token was deleted; drop it.
        }
        self.map = next;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn insert_and_query() {
        let mut t = BlockTree::new();
        t.reset_single(0);
        t.insert(10, 2);
        assert_eq!(t.kind_at(0), Some(0));
        assert_eq!(t.kind_at(10), Some(2));
        assert_eq!(t.open_at_or_before(5), Some(0));
        assert_eq!(t.open_at_or_before(10), Some(10));
        assert_eq!(t.open_at_or_before(11), Some(10));
    }

    #[test]
    fn rebase_shifts_after_insert() {
        let mut t = BlockTree::new();
        t.reset_single(0);
        t.insert(10, 1);
        t.rebase_replace(5, 0, 3); // insert 3 units at 5
        assert_eq!(t.positions(), vec![0, 13]);
    }

    #[test]
    fn rebase_drops_deleted_open() {
        let mut t = BlockTree::new();
        t.reset_single(0);
        t.insert(10, 1);
        t.insert(20, 2);
        t.rebase_replace(9, 3, 0); // delete [9,12) — swallows the open at 10
        assert_eq!(t.positions(), vec![0, 17]);
        assert_eq!(t.kind_at(17), Some(2));
    }
}
