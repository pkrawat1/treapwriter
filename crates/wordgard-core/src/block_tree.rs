//! `BlockTree` — the single source of truth for block structure: per
//! open-token flat position, `{ kind, attrs }`. Sentinels in the [`crate::text::Doc`]
//! rope only *reserve* positions; this map is what gives a reserved position
//! meaning.
//!
//! Stored as an implicit-key treap of *gaps* (each block keeps the distance
//! from the previous block's open token, each subtree the sum of its gaps),
//! the same relative-offset idea as [`crate::authorship::AuthorTree`]. An
//! edit then shifts every later block by touching one gap, so
//! `rebase_replace` costs O(log n + blocks deleted) rather than rewriting
//! every key: an absolute-keyed map made each keystroke O(block count), about
//! 17ms on a 192k-block doc.

use std::collections::BTreeMap;
use std::sync::Arc;

use crate::block::attr;

/// The values are shared: undo keeps a copy of a block for each change to it,
/// and [`attr::PAGE`] can be megabytes.
pub type BlockAttrs = BTreeMap<String, Arc<str>>;

/// Per-block metadata: structural kind (see [`crate::block::BlockKind`]) plus
/// string attrs (see [`crate::block::attr`] for the keys the editor sets).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BlockMeta {
    pub kind: u8,
    pub attrs: BlockAttrs,
}

/// `attrs` as hosts get them, who ask for a block again with each key typed in
/// it: without those of the document, which have [`BlockTree::of_document`].
pub fn told(attrs: Option<&BlockAttrs>) -> BTreeMap<String, String> {
    let told = attrs.into_iter().flatten().filter(|(k, _)| attr::of_document(k).is_none());
    told.map(|(k, v)| (k.clone(), v.to_string())).collect()
}

impl BlockMeta {
    pub fn new(kind: u8) -> Self {
        BlockMeta {
            kind,
            attrs: BTreeMap::new(),
        }
    }
}

const NIL: u32 = u32::MAX;

#[derive(Clone, Debug)]
struct Node {
    left: u32,
    right: u32,
    prio: u32,
    /// This block's open position minus the previous block's (the first
    /// block's is its absolute position). Strictly positive except for a
    /// first block at 0, because open positions are distinct.
    gap: usize,
    /// Sum of `gap` over the subtree: the subtree's last open position,
    /// relative to whatever precedes the subtree.
    sum: usize,
    size: u32,
    /// Which of [`attr::OF_DOCUMENT`] the blocks of the subtree have, a bit each.
    held: u32,
    meta: BlockMeta,
}

/// Map from open-token flat position -> block metadata.
#[derive(Clone, Debug)]
pub struct BlockTree {
    /// Arena; `u32` links keep nodes small and the whole tree cheap to clone.
    nodes: Vec<Node>,
    free: Vec<u32>,
    root: u32,
    rng: u64,
}

impl Default for BlockTree {
    fn default() -> Self {
        Self::new()
    }
}

impl BlockTree {
    pub fn new() -> Self {
        BlockTree {
            nodes: Vec::new(),
            free: Vec::new(),
            root: NIL,
            rng: 0x9e37_79b9_7f4a_7c15,
        }
    }

    /// Builds from `(pos, kind)` pairs in strictly ascending `pos` order in
    /// O(n), where n `insert`s would cost O(n log n): about 25ms more to load
    /// a 192k-block doc.
    pub fn from_sorted(blocks: impl IntoIterator<Item = (usize, u8)>) -> Self {
        let mut t = BlockTree::new();
        // The right spine of the treap built so far, root first. Each new
        // (rightmost) node pops the lower-priority tail of the spine into
        // its left subtree, so the heap order `merge` relies on holds.
        let mut spine: Vec<u32> = Vec::new();
        let mut prev = 0usize;
        for (pos, kind) in blocks {
            debug_assert!(spine.is_empty() || pos > prev);
            let n = t.alloc(pos - prev, BlockMeta::new(kind));
            prev = pos;
            let mut left = NIL;
            while let Some(&top) = spine.last() {
                if t.nodes[top as usize].prio >= t.nodes[n as usize].prio {
                    break;
                }
                left = top;
                spine.pop();
            }
            t.nodes[n as usize].left = left;
            if let Some(&top) = spine.last() {
                t.nodes[top as usize].right = n;
            }
            spine.push(n);
        }
        t.root = spine.first().copied().unwrap_or(NIL);
        t.update_subtree(t.root);
        t
    }

    /// Number of blocks (open tokens) tracked.
    pub fn len(&self) -> usize {
        self.size(self.root)
    }

    pub fn is_empty(&self) -> bool {
        self.root == NIL
    }

    /// Reset to a single block at position 0 (fresh/loaded doc).
    pub fn reset_single(&mut self, kind: u8) {
        self.clear();
        self.insert(0, kind);
    }

    pub fn clear(&mut self) {
        self.nodes.clear();
        self.free.clear();
        self.root = NIL;
    }

    /// Insert (or overwrite) a block at `pos` with `kind` (empty attrs).
    pub fn insert(&mut self, pos: usize, kind: u8) {
        if let Some(n) = self.find(pos) {
            self.nodes[n as usize].meta = BlockMeta::new(kind);
            self.update_path(pos);
            return;
        }
        let (a, c) = self.split(self.root, pos, 0);
        let gap = pos - self.sum(a);
        if c != NIL {
            self.shift_first(c, -(gap as i64));
        }
        let n = self.alloc(gap, BlockMeta::new(kind));
        let left = self.merge(a, n);
        self.root = self.merge(left, c);
    }

    /// Remove the block at `pos`, returning its metadata if present.
    pub fn remove(&mut self, pos: usize) -> Option<BlockMeta> {
        self.find(pos)?;
        let (a, rest) = self.split(self.root, pos, 0);
        let base = self.sum(a);
        let (b, c) = self.split(rest, pos + 1, base);
        let gap = self.nodes[b as usize].gap;
        if c != NIL {
            self.shift_first(c, gap as i64);
        }
        let meta = std::mem::take(&mut self.nodes[b as usize].meta);
        self.free.push(b);
        self.root = self.merge(a, c);
        Some(meta)
    }

    pub fn kind_at(&self, pos: usize) -> Option<u8> {
        self.find(pos).map(|n| self.nodes[n as usize].meta.kind)
    }

    /// Set `kind` at `pos`, returning the previous kind (or `None` if there
    /// was no block there — a no-op).
    pub fn set_kind(&mut self, pos: usize, kind: u8) -> Option<u8> {
        let n = self.find(pos)?;
        Some(std::mem::replace(
            &mut self.nodes[n as usize].meta.kind,
            kind,
        ))
    }

    /// The attrs of the block at `pos`, `None` if no block opens there.
    pub fn attrs_at(&self, pos: usize) -> Option<&BlockAttrs> {
        self.find(pos).map(|n| &self.nodes[n as usize].meta.attrs)
    }

    /// One attr of the block at `pos`, `None` too if no block opens there.
    pub fn attr_at(&self, pos: usize, key: &str) -> Option<&str> {
        self.attrs_at(pos)?.get(key).map(|v| &**v)
    }

    /// Set (`Some`) or remove (`None`) one attr of the block at `pos`,
    /// returning its previous value, or `None` (a no-op) if no block opens
    /// there.
    pub fn set_attr(
        &mut self,
        pos: usize,
        key: &str,
        value: Option<Arc<str>>,
    ) -> Option<Option<Arc<str>>> {
        let n = self.find(pos)?;
        let attrs = &mut self.nodes[n as usize].meta.attrs;
        let old = match value {
            Some(v) => attrs.insert(key.to_string(), v),
            None => attrs.remove(key),
        };
        if attr::of_document(key).is_some() {
            self.update_path(pos);
        }
        Some(old)
    }

    /// The first block with number `which` of [`attr::OF_DOCUMENT`], and that.
    pub fn of_document(&self, which: usize) -> Option<(usize, &Arc<str>)> {
        let (mut t, mut base) = (self.root, 0);
        let bit = 1 << which;
        while self.held(t) & bit != 0 {
            let n = &self.nodes[t as usize];
            if self.held(n.left) & bit != 0 {
                t = n.left;
                continue;
            }
            base += self.sum(n.left) + n.gap;
            if let Some(value) = n.meta.attrs.get(attr::OF_DOCUMENT[which]) {
                return Some((base, value));
            }
            t = n.right;
        }
        None
    }

    pub fn has_of_document(&self, which: usize) -> bool {
        self.held(self.root) & 1 << which != 0
    }

    /// Every block with number `which` of [`attr::OF_DOCUMENT`].
    pub fn all_of_document(&self, which: usize) -> Vec<usize> {
        let (mut out, mut todo) = (Vec::new(), vec![(self.root, 0)]);
        while let Some((t, base)) = todo.pop() {
            if self.held(t) & 1 << which == 0 {
                continue;
            }
            let n = &self.nodes[t as usize];
            let pos = base + self.sum(n.left) + n.gap;
            if n.meta.attrs.contains_key(attr::OF_DOCUMENT[which]) {
                out.push(pos);
            }
            todo.extend([(n.left, base), (n.right, pos)]);
        }
        out
    }

    /// `(pos, attrs)` of every block opening within `[from, to)` that has
    /// any attrs.
    pub fn attrs_in_range(&self, from: usize, to: usize) -> Vec<(usize, BlockAttrs)> {
        let mut out = Vec::new();
        if from < to {
            self.visit(self.root, 0, from, to, &mut |pos, m| {
                if !m.attrs.is_empty() {
                    out.push((pos, m.attrs.clone()));
                }
            });
        }
        out
    }

    /// `f(pos, meta)` for every block opening within `[from, to)`, in order.
    pub fn each_in_range(&self, from: usize, to: usize, f: &mut impl FnMut(usize, &BlockMeta)) {
        if from < to {
            self.visit(self.root, 0, from, to, f);
        }
    }

    /// Open-token positions in ascending order.
    pub fn positions(&self) -> Vec<usize> {
        let mut out = Vec::with_capacity(self.len());
        self.visit(self.root, 0, 0, usize::MAX, &mut |pos, _| out.push(pos));
        out
    }

    /// The open-token position of the block containing content position
    /// `pos` — the greatest key `<= pos`. `None` on an empty tree.
    pub fn open_at_or_before(&self, pos: usize) -> Option<usize> {
        let (mut t, mut base, mut best) = (self.root, 0, None);
        while t != NIL {
            let n = &self.nodes[t as usize];
            let abs = base + self.sum(n.left) + n.gap;
            if abs <= pos {
                best = Some(abs);
                base = abs;
                t = n.right;
            } else {
                t = n.left;
            }
        }
        best
    }

    /// The next open-token position strictly after `pos` — O(log n), no
    /// allocation (unlike collecting [`BlockTree::positions`]). `None` if
    /// `pos`'s block is the last one.
    pub fn open_after(&self, pos: usize) -> Option<usize> {
        pos.checked_add(1).and_then(|p| self.first_at_or_after(p))
    }

    /// Open position of the `index`-th block in document order.
    pub fn nth(&self, mut index: usize) -> Option<usize> {
        let (mut t, mut base) = (self.root, 0);
        while t != NIL {
            let n = &self.nodes[t as usize];
            let left = self.size(n.left);
            if index < left {
                t = n.left;
                continue;
            }
            let abs = base + self.sum(n.left) + n.gap;
            if index == left {
                return Some(abs);
            }
            index -= left + 1;
            base = abs;
            t = n.right;
        }
        None
    }

    /// Number of blocks whose open token lies before `pos`; for an open
    /// position, its block's index.
    pub fn rank(&self, pos: usize) -> usize {
        let (mut t, mut base, mut count) = (self.root, 0, 0);
        while t != NIL {
            let n = &self.nodes[t as usize];
            let abs = base + self.sum(n.left) + n.gap;
            if abs < pos {
                count += self.size(n.left) + 1;
                base = abs;
                t = n.right;
            } else {
                t = n.left;
            }
        }
        count
    }

    /// All `(pos, kind)` pairs whose open token lies within `[from, to)`.
    pub fn in_range(&self, from: usize, to: usize) -> Vec<(usize, u8)> {
        let mut out = Vec::new();
        if from < to {
            self.visit(self.root, 0, from, to, &mut |pos, m| {
                out.push((pos, m.kind))
            });
        }
        out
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
        let drops_any = self.first_at_or_after(from).is_some_and(|p| p < to);
        if !drops_any {
            // The keystroke path: one gap moves, nothing is restructured.
            if delta != 0 {
                self.shift_from(self.root, 0, to, delta);
            }
            return;
        }
        let (a, rest) = self.split(self.root, from, 0);
        let base = self.sum(a);
        let (b, c) = self.split(rest, to, base);
        // `c`'s first gap was measured from `b`'s last open; re-measure it
        // from `a`'s last, then apply the shift.
        let dropped = self.sum(b);
        self.release(b);
        if c != NIL {
            self.shift_first(c, dropped as i64 + delta);
        }
        self.root = self.merge(a, c);
    }

    // -- treap internals ----------------------------------------------------

    fn size(&self, t: u32) -> usize {
        if t == NIL {
            0
        } else {
            self.nodes[t as usize].size as usize
        }
    }

    fn sum(&self, t: u32) -> usize {
        if t == NIL {
            0
        } else {
            self.nodes[t as usize].sum
        }
    }

    fn held(&self, t: u32) -> u32 {
        if t == NIL {
            0
        } else {
            self.nodes[t as usize].held
        }
    }

    /// Does `update` for the block at `pos` and all above it.
    fn update_path(&mut self, pos: usize) {
        let (mut t, mut base, mut path) = (self.root, 0, Vec::new());
        while t != NIL {
            path.push(t);
            let n = &self.nodes[t as usize];
            let abs = base + self.sum(n.left) + n.gap;
            t = match pos.cmp(&abs) {
                std::cmp::Ordering::Less => n.left,
                std::cmp::Ordering::Greater => {
                    base = abs;
                    n.right
                }
                std::cmp::Ordering::Equal => break,
            };
        }
        path.into_iter().rev().for_each(|t| self.update(t));
    }

    fn update(&mut self, t: u32) {
        let (l, r) = {
            let n = &self.nodes[t as usize];
            (n.left, n.right)
        };
        let sum = self.sum(l) + self.sum(r);
        let size = self.size(l) + self.size(r) + 1;
        let below = self.held(l) | self.held(r);
        let n = &mut self.nodes[t as usize];
        n.sum = n.gap + sum;
        n.size = size as u32;
        n.held = n.meta.attrs.keys().filter_map(|k| attr::of_document(k)).fold(below, |held, which| held | 1 << which);
    }

    /// Recomputes `sum`/`size` bottom-up over a whole subtree.
    fn update_subtree(&mut self, t: u32) {
        if t == NIL {
            return;
        }
        let (l, r) = {
            let n = &self.nodes[t as usize];
            (n.left, n.right)
        };
        self.update_subtree(l);
        self.update_subtree(r);
        self.update(t);
    }

    fn alloc(&mut self, gap: usize, meta: BlockMeta) -> u32 {
        // xorshift64*: deterministic, so a given op sequence always yields
        // the same tree shape (reproducible perf, no global RNG state).
        self.rng ^= self.rng >> 12;
        self.rng ^= self.rng << 25;
        self.rng ^= self.rng >> 27;
        let prio = (self.rng.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 32) as u32;
        let node = Node {
            left: NIL,
            right: NIL,
            prio,
            gap,
            sum: gap,
            size: 1,
            held: 0,
            meta,
        };
        match self.free.pop() {
            Some(i) => {
                self.nodes[i as usize] = node;
                i
            }
            None => {
                self.nodes.push(node);
                (self.nodes.len() - 1) as u32
            }
        }
    }

    fn release(&mut self, t: u32) {
        let mut stack = vec![t];
        while let Some(t) = stack.pop() {
            if t == NIL {
                continue;
            }
            let n = &mut self.nodes[t as usize];
            stack.push(n.left);
            stack.push(n.right);
            n.meta = BlockMeta::default();
            self.free.push(t);
        }
    }

    fn find(&self, pos: usize) -> Option<u32> {
        let (mut t, mut base) = (self.root, 0);
        while t != NIL {
            let n = &self.nodes[t as usize];
            let abs = base + self.sum(n.left) + n.gap;
            match pos.cmp(&abs) {
                std::cmp::Ordering::Less => t = n.left,
                std::cmp::Ordering::Greater => {
                    base = abs;
                    t = n.right;
                }
                std::cmp::Ordering::Equal => return Some(t),
            }
        }
        None
    }

    fn first_at_or_after(&self, pos: usize) -> Option<usize> {
        let (mut t, mut base, mut best) = (self.root, 0, None);
        while t != NIL {
            let n = &self.nodes[t as usize];
            let abs = base + self.sum(n.left) + n.gap;
            if abs >= pos {
                best = Some(abs);
                t = n.left;
            } else {
                base = abs;
                t = n.right;
            }
        }
        best
    }

    /// In-order walk of the opens in `[from, to)` under `t`, whose subtree
    /// starts at offset `base`.
    fn visit(
        &self,
        t: u32,
        base: usize,
        from: usize,
        to: usize,
        f: &mut impl FnMut(usize, &BlockMeta),
    ) {
        if t == NIL {
            return;
        }
        let n = &self.nodes[t as usize];
        let abs = base + self.sum(n.left) + n.gap;
        if from < abs {
            self.visit(n.left, base, from, to, f);
        }
        if from <= abs && abs < to {
            f(abs, &n.meta);
        }
        if abs < to {
            self.visit(n.right, abs, from, to, f);
        }
    }

    /// Splits `t` (starting at offset `base`) into opens `< key` and the
    /// rest. Gaps are untouched: the right half's offsets become relative to
    /// the left half's last open, which is what `merge` concatenates back.
    fn split(&mut self, t: u32, key: usize, base: usize) -> (u32, u32) {
        if t == NIL {
            return (NIL, NIL);
        }
        let (l, r, gap) = {
            let n = &self.nodes[t as usize];
            (n.left, n.right, n.gap)
        };
        let abs = base + self.sum(l) + gap;
        if abs < key {
            let (rl, rr) = self.split(r, key, abs);
            self.nodes[t as usize].right = rl;
            self.update(t);
            (t, rr)
        } else {
            let (ll, lr) = self.split(l, key, base);
            self.nodes[t as usize].left = lr;
            self.update(t);
            (ll, t)
        }
    }

    fn merge(&mut self, a: u32, b: u32) -> u32 {
        if a == NIL {
            return b;
        }
        if b == NIL {
            return a;
        }
        if self.nodes[a as usize].prio > self.nodes[b as usize].prio {
            let r = self.merge(self.nodes[a as usize].right, b);
            self.nodes[a as usize].right = r;
            self.update(a);
            a
        } else {
            let l = self.merge(a, self.nodes[b as usize].left);
            self.nodes[b as usize].left = l;
            self.update(b);
            b
        }
    }

    /// Adds `delta` to the gap of `t`'s first node, moving every open in
    /// the subtree by `delta` relative to what precedes it.
    fn shift_first(&mut self, mut t: u32, delta: i64) {
        loop {
            let n = &mut self.nodes[t as usize];
            n.sum = (n.sum as i64 + delta) as usize;
            if n.left == NIL {
                n.gap = (n.gap as i64 + delta) as usize;
                return;
            }
            t = n.left;
        }
    }

    /// Adds `delta` to the gap of the first open `>= key`, shifting it and
    /// every later open. Returns whether such an open exists under `t`.
    fn shift_from(&mut self, t: u32, base: usize, key: usize, delta: i64) -> bool {
        if t == NIL {
            return false;
        }
        let (l, r, gap) = {
            let n = &self.nodes[t as usize];
            (n.left, n.right, n.gap)
        };
        let abs = base + self.sum(l) + gap;
        let hit = if abs >= key {
            if !self.shift_from(l, base, key, delta) {
                let n = &mut self.nodes[t as usize];
                n.gap = (n.gap as i64 + delta) as usize;
            }
            true
        } else {
            self.shift_from(r, abs, key, delta)
        };
        if hit {
            let n = &mut self.nodes[t as usize];
            n.sum = (n.sum as i64 + delta) as usize;
        }
        hit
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

    #[test]
    fn attrs_ride_their_block_through_shifts_and_drop_with_it() {
        let mut t = BlockTree::new();
        t.reset_single(0);
        t.insert(10, 1);
        t.insert(20, 2);
        assert_eq!(t.set_attr(10, "align", Some("center".into())), Some(None));
        assert_eq!(t.set_attr(20, "indent", Some("2".into())), Some(None));
        assert_eq!(t.set_attr(5, "align", Some("left".into())), None);
        t.rebase_replace(3, 0, 4);
        assert_eq!(t.attr_at(14, "align"), Some("center"));
        t.rebase_replace(13, 2, 0); // deletes the open at 14
        assert_eq!(t.positions(), vec![0, 22]);
        assert_eq!(t.attr_at(22, "indent"), Some("2"));
        assert_eq!(t.attrs_in_range(0, 100).len(), 1);
        assert_eq!(t.set_attr(22, "indent", None), Some(Some("2".into())));
        assert!(t.attrs_in_range(0, 100).is_empty());
    }

    // Structure repair retags a block in place (a CELL left outside its row
    // becomes a paragraph), so its attributes must outlive the retag.
    #[test]
    fn a_retag_keeps_the_blocks_attrs() {
        let mut t = BlockTree::new();
        t.reset_single(0);
        t.insert(4, 13);
        t.set_attr(4, "colspan", Some("2".into()));
        assert_eq!(t.set_kind(4, 0), Some(13));
        assert_eq!(t.attr_at(4, "colspan"), Some("2"));
    }

    #[test]
    fn what_is_the_documents_is_on_the_first_one_after_any_changes() {
        let mut t = BlockTree::from_sorted((0..200).map(|i| (i * 10, 0)));
        let value = |i: usize| -> Option<Arc<str>> { Some(i.to_string().into()) };
        let mut n = 7usize;
        for i in 0..3000 {
            n = n.wrapping_mul(1_103_515_245).wrapping_add(12_345) % (1 << 31);
            let all = t.positions();
            let at = all[n / 8 % all.len()];
            let key = attr::OF_DOCUMENT[[0, 1, 17][i % 3]];
            match n % 8 {
                0 | 1 => drop(t.set_attr(at, key, value(i))),
                2 => drop(t.set_attr(at, key, None)),
                3 => drop(t.remove(at)),
                4 => t.insert(at + 1, 0),
                5 => t.insert(at, 0),
                6 => t.rebase_replace(at, 25, 3),
                _ => t.rebase_replace(at, 0, 40),
            }
            if t.is_empty() {
                t.insert(0, 0);
            }
            for (which, key) in attr::OF_DOCUMENT.iter().enumerate() {
                let first = t.positions().into_iter().find_map(|p| Some((p, t.attr_at(p, key)?)));
                assert_eq!(t.of_document(which).map(|(p, v)| (p, &**v)), first);
            }
        }
    }

    /// The pre-treap `BTreeMap` implementation, kept as the oracle: the
    /// treap must be observably identical to it under any operation mix.
    #[derive(Default)]
    struct Naive(BTreeMap<usize, u8>);

    impl Naive {
        fn rebase_replace(&mut self, from: usize, del_len: usize, ins_len: usize) {
            let to = from + del_len;
            let delta = ins_len as i64 - del_len as i64;
            self.0 = std::mem::take(&mut self.0)
                .into_iter()
                .filter(|&(p, _)| p < from || p >= to)
                .map(|(p, k)| {
                    if p >= to {
                        ((p as i64 + delta) as usize, k)
                    } else {
                        (p, k)
                    }
                })
                .collect();
        }
    }

    #[derive(Clone, Debug)]
    enum Op {
        Insert(usize, u8),
        Remove(usize),
        SetKind(usize, u8),
        Rebase(usize, usize, usize),
        ResetSingle(u8),
    }

    fn op() -> impl proptest::strategy::Strategy<Value = Op> {
        use proptest::prelude::*;
        prop_oneof![
            4 => (0usize..300, 0u8..8).prop_map(|(p, k)| Op::Insert(p, k)),
            1 => (0usize..300).prop_map(Op::Remove),
            1 => (0usize..300, 0u8..8).prop_map(|(p, k)| Op::SetKind(p, k)),
            4 => (0usize..300, 0usize..40, 0usize..40).prop_map(|(f, d, i)| Op::Rebase(f, d, i)),
            1 => (0u8..8).prop_map(Op::ResetSingle),
        ]
    }

    fn assert_same(t: &BlockTree, n: &Naive, probe: &[usize]) {
        let expect: Vec<usize> = n.0.keys().copied().collect();
        assert_eq!(t.positions(), expect);
        assert_eq!(t.len(), n.0.len());
        assert_eq!(t.is_empty(), n.0.is_empty());
        for (i, &p) in expect.iter().enumerate() {
            assert_eq!(t.nth(i), Some(p), "nth({i})");
        }
        assert_eq!(t.nth(expect.len()), None);
        for &p in probe {
            assert_eq!(t.rank(p), n.0.range(..p).count(), "rank({p})");
            assert_eq!(t.kind_at(p), n.0.get(&p).copied(), "kind_at({p})");
            assert_eq!(
                t.open_at_or_before(p),
                n.0.range(..=p).next_back().map(|(&k, _)| k),
                "open_at_or_before({p})"
            );
            assert_eq!(
                t.open_after(p),
                n.0.range(p + 1..).next().map(|(&k, _)| k),
                "open_after({p})"
            );
            for w in [0usize, 1, 7, 64] {
                let expect: Vec<(usize, u8)> = n.0.range(p..p + w).map(|(&k, &v)| (k, v)).collect();
                assert_eq!(t.in_range(p, p + w), expect, "in_range({p}, {})", p + w);
            }
        }
    }

    proptest::proptest! {
        #[test]
        fn matches_naive_model(ops in proptest::collection::vec(op(), 1..120)) {
            let mut t = BlockTree::new();
            let mut n = Naive::default();
            for op in ops {
                match op {
                    Op::Insert(p, k) => {
                        t.insert(p, k);
                        n.0.insert(p, k);
                    }
                    Op::Remove(p) => {
                        assert_eq!(t.remove(p).map(|m| m.kind), n.0.remove(&p));
                    }
                    Op::SetKind(p, k) => {
                        let prev = n.0.get_mut(&p).map(|v| std::mem::replace(v, k));
                        assert_eq!(t.set_kind(p, k), prev);
                    }
                    Op::Rebase(f, d, i) => {
                        t.rebase_replace(f, d, i);
                        n.rebase_replace(f, d, i);
                    }
                    Op::ResetSingle(k) => {
                        t.reset_single(k);
                        n.0.clear();
                        n.0.insert(0, k);
                    }
                }
                let probe: Vec<usize> = n.0.keys().flat_map(|&k| [k.saturating_sub(1), k, k + 1]).chain([0, 150, 400]).collect();
                assert_same(&t, &n, &probe);
            }
            let cloned = t.clone();
            assert_eq!(cloned.positions(), t.positions());

            // A bulk-built tree must answer, and keep rebasing, the same.
            let mut built = BlockTree::from_sorted(n.0.iter().map(|(&p, &k)| (p, k)));
            let probe: Vec<usize> = n.0.keys().flat_map(|&k| [k.saturating_sub(1), k, k + 1]).chain([0, 150, 400]).collect();
            assert_same(&built, &n, &probe);
            built.rebase_replace(37, 5, 2);
            built.insert(3, 7);
            n.rebase_replace(37, 5, 2);
            n.0.insert(3, 7);
            assert_same(&built, &n, &probe);
        }
    }

    /// Edits far from a block must not disturb it, and a rebase that
    /// deletes every block leaves an empty, still-usable tree.
    #[test]
    fn large_tree_rebase_and_reuse() {
        let mut t = BlockTree::new();
        for i in 0..5000 {
            t.insert(i * 10, (i % 5) as u8);
        }
        t.rebase_replace(25_005, 0, 3);
        assert_eq!(t.open_at_or_before(25_012), Some(25_000));
        assert_eq!(t.kind_at(25_013), Some((2501 % 5) as u8));
        t.rebase_replace(0, 60_000, 0);
        assert!(t.is_empty());
        assert_eq!(t.positions(), Vec::<usize>::new());
        t.insert(4, 1);
        assert_eq!(t.positions(), vec![4]);
    }
}
