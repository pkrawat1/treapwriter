//! `AuthorTree` — per-character authorship as an implicit-key, size-augmented
//! treap of *pieces*, with deletions kept as tombstones.
//!
//! - **Live piece**: `len > 0` UTF-16 units authored by `author`.
//! - **Tombstone piece**: `len == 0`, carries the deleted text + its author,
//!   so deleted-text attribution survives *without* transform-replay — the
//!   anchor is just its position in the in-order walk.
//!
//! The subtree augmentation is `sub_live` (sum of live lengths); splits are by
//! *live* offset. Priorities come from a seeded xorshift64 PRNG, so trees are
//! deterministic (and balanced in expectation): split/merge/splice are
//! O(log P) expected, P = piece count (≈ number of edits, not characters).
//!
//! In-order query walks ([`AuthorTree::project`], [`AuthorTree::deletions`]) are
//! iterative to avoid stack growth on large piece counts. `project` coalesces
//! adjacent same-author runs in its *output*, so authorship correctness never
//! depends on the tree being perfectly coalesced; the splice path additionally
//! fuses adjacent same-author live pieces to keep P bounded during typing.

use crate::change::{push_span, AuthorId};

/// A recorded deletion (tombstone) surfaced for a track-changes view.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Deletion {
    /// Live position (UTF-16) the deletion is anchored at.
    pub pos: usize,
    pub text: String,
    pub author: AuthorId,
}

type Link = Option<Box<Node>>;

struct Node {
    left: Link,
    right: Link,
    prio: u64,
    /// Live length (UTF-16). Zero for a tombstone.
    len: usize,
    author: AuthorId,
    /// `Some` ⟺ tombstone (carrying the deleted text).
    deleted_text: Option<String>,
    /// Augmentation: total live length in this subtree.
    sub_live: usize,
}

impl Node {
    fn live(len: usize, author: AuthorId, prio: u64) -> Box<Node> {
        Box::new(Node {
            left: None,
            right: None,
            prio,
            len,
            author,
            deleted_text: None,
            sub_live: len,
        })
    }

    fn tomb(text: String, author: AuthorId, prio: u64) -> Box<Node> {
        Box::new(Node {
            left: None,
            right: None,
            prio,
            len: 0,
            author,
            deleted_text: Some(text),
            sub_live: 0,
        })
    }

    fn self_live(&self) -> usize {
        if self.deleted_text.is_some() {
            0
        } else {
            self.len
        }
    }

    fn is_live(&self) -> bool {
        self.deleted_text.is_none()
    }

    fn update(&mut self) {
        self.sub_live = self.self_live() + live_of(&self.left) + live_of(&self.right);
    }
}

fn live_of(link: &Link) -> usize {
    link.as_ref().map_or(0, |n| n.sub_live)
}

/// Authorship tree over a document, addressed in UTF-16 live offsets.
pub struct AuthorTree {
    root: Link,
    rng: u64,
}

impl Default for AuthorTree {
    fn default() -> Self {
        AuthorTree::new(0x2545_F491_4F6C_DD1D)
    }
}

impl AuthorTree {
    /// Empty tree with a PRNG `seed` (must be nonzero; 0 is remapped).
    pub fn new(seed: u64) -> Self {
        AuthorTree {
            root: None,
            rng: if seed == 0 {
                0x9E37_79B9_7F4A_7C15
            } else {
                seed
            },
        }
    }

    /// Reset to a single live piece of `len` units authored by `author`
    /// (loading a big document is one piece).
    pub fn seed_initial(&mut self, len: usize, author: AuthorId) {
        let prio = self.next_prio();
        self.root = if len > 0 {
            Some(Node::live(len, author, prio))
        } else {
            None
        };
    }

    /// Total live length (UTF-16). Invariant: equals `Doc::len`.
    pub fn live_len(&self) -> usize {
        live_of(&self.root)
    }

    /// Number of pieces (live + tombstone) — for debug/perf assertions.
    pub fn piece_count(&self) -> usize {
        fn count(link: &Link) -> usize {
            match link {
                None => 0,
                Some(n) => 1 + count(&n.left) + count(&n.right),
            }
        }
        count(&self.root)
    }

    fn next_prio(&mut self) -> u64 {
        // xorshift64
        let mut x = self.rng;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.rng = x;
        x
    }

    /// Replace live `[from, to)` with pieces described by `insert` (each
    /// `(len, author)`), returning the removed live runs in order (this fills
    /// `ChangeSet::deleted_spans`). When `capture_deleted` is true and text was
    /// removed, a tombstone chain carrying `deleted_text` (sliced per removed
    /// run, so each tombstone is single-author) is anchored at the edit point.
    /// Pre-existing tombstones inside the removed range are preserved.
    pub fn splice(
        &mut self,
        from: usize,
        to: usize,
        insert: &[(usize, AuthorId)],
        deleted_text: &str,
        capture_deleted: bool,
    ) -> Vec<(usize, AuthorId)> {
        let live = self.live_len();
        let from = from.min(live);
        let to = to.min(live).max(from);

        let root = self.root.take();
        let (l, r1) = self.split(root, from);
        let (m, r) = self.split(r1, to - from);

        // Drain the removed region: live runs (returned + re-tombstoned) and any
        // pre-existing tombstones (preserved).
        let mut removed: Vec<(usize, AuthorId)> = Vec::new();
        let mut existing_tombs: Vec<(String, AuthorId)> = Vec::new();
        drain(m, &mut removed, &mut existing_tombs);

        // Build the tombstone chain: preserved first, then new (per removed run).
        let mut tombs: Link = None;
        for (text, author) in existing_tombs {
            let p = self.next_prio();
            tombs = merge(tombs, Some(Node::tomb(text, author, p)));
        }
        if capture_deleted && !removed.is_empty() {
            let dt: Vec<u16> = deleted_text.encode_utf16().collect();
            let mut off = 0usize;
            for &(rl, author) in &removed {
                let end = (off + rl).min(dt.len());
                let slice = if off < end { &dt[off..end] } else { &[][..] };
                let s = String::from_utf16(slice).unwrap_or_default();
                let p = self.next_prio();
                tombs = merge(tombs, Some(Node::tomb(s, author, p)));
                off += rl;
            }
        }

        // Build the inserted live chain (coalescing same-author runs).
        let mut ins: Link = None;
        for &(len, author) in insert {
            if len == 0 {
                continue;
            }
            let p = self.next_prio();
            ins = merge_coalesce(ins, Some(Node::live(len, author, p)));
        }

        // Reassemble: L ++ inserted-live ++ tombstones ++ R. Coalesce the live
        // seams; tombstones never fuse with live pieces.
        let mut tree = merge_coalesce(l, ins);
        tree = merge(tree, tombs);
        tree = merge_coalesce(tree, r);
        self.root = tree;
        removed
    }

    /// Coalesced same-author live runs within `[from, to)` (viewport window).
    pub fn project(&self, from: usize, to: usize) -> Vec<(usize, AuthorId)> {
        let live = self.live_len();
        let from = from.min(live);
        let to = to.min(live).max(from);
        let mut out = Vec::new();
        if from == to {
            return out;
        }

        // Position an in-order iterator at the live piece containing `from`.
        let mut stack: Vec<(&Node, usize)> = Vec::new();
        {
            let mut cur = self.root.as_deref();
            let mut base = 0usize;
            while let Some(n) = cur {
                let node_start = base + live_of(&n.left);
                if from < node_start {
                    stack.push((n, node_start));
                    cur = n.left.as_deref();
                } else if from < node_start + n.self_live() {
                    stack.push((n, node_start));
                    break;
                } else {
                    base = node_start + n.self_live();
                    cur = n.right.as_deref();
                }
            }
        }

        while let Some((n, start)) = stack.pop() {
            if n.is_live() {
                let s = start.max(from);
                let e = (start + n.len).min(to);
                if e > s {
                    push_span(&mut out, e - s, n.author);
                }
                if start + n.len >= to {
                    break;
                }
            }
            // Descend the right subtree, pushing its left spine.
            let mut c = n.right.as_deref();
            let b = start + n.self_live();
            while let Some(m) = c {
                stack.push((m, b + live_of(&m.left)));
                c = m.left.as_deref();
            }
        }
        out
    }

    /// Tombstones whose anchor is within `[from, to]`, in document order.
    pub fn deletions(&self, from: usize, to: usize) -> Vec<Deletion> {
        let mut out = Vec::new();
        // Full iterative in-order (deletions view is not the hot path).
        let mut stack: Vec<&Node> = Vec::new();
        let mut cur = self.root.as_deref();
        let mut pos = 0usize;
        while cur.is_some() || !stack.is_empty() {
            while let Some(n) = cur {
                stack.push(n);
                cur = n.left.as_deref();
            }
            let n = stack.pop().unwrap();
            if let Some(text) = &n.deleted_text {
                if pos >= from && pos <= to {
                    out.push(Deletion {
                        pos,
                        text: text.clone(),
                        author: n.author,
                    });
                }
            } else {
                pos += n.len;
            }
            cur = n.right.as_deref();
        }
        out
    }

    // -- treap split/merge (recursion depth O(log P) expected) --------------

    /// Split so the left result holds the first `k` live units. Tombstones at
    /// the boundary go to the right result; a live piece straddling `k` is
    /// bisected.
    fn split(&mut self, link: Link, k: usize) -> (Link, Link) {
        match link {
            None => (None, None),
            Some(mut n) => {
                let ll = live_of(&n.left);
                let sl = n.self_live();
                if k <= ll {
                    let (a, b) = self.split(n.left.take(), k);
                    n.left = b;
                    n.update();
                    (a, Some(n))
                } else if k >= ll + sl {
                    let (a, b) = self.split(n.right.take(), k - ll - sl);
                    n.right = a;
                    n.update();
                    (Some(n), b)
                } else {
                    // Bisect a live piece (sl > 0, 0 < split_at < sl).
                    let split_at = k - ll;
                    let author = n.author;
                    let left_sub = n.left.take();
                    let right_sub = n.right.take();
                    let lp = self.next_prio();
                    let rp = self.next_prio();
                    let left_res = merge(left_sub, Some(Node::live(split_at, author, lp)));
                    let right_res = merge(Some(Node::live(sl - split_at, author, rp)), right_sub);
                    (left_res, right_res)
                }
            }
        }
    }
}

/// Standard treap merge (all of `a` is in-order before all of `b`). Max-heap on
/// priority.
fn merge(a: Link, b: Link) -> Link {
    match (a, b) {
        (None, b) => b,
        (a, None) => a,
        (Some(mut a), Some(mut b)) => {
            if a.prio >= b.prio {
                a.right = merge(a.right.take(), Some(b));
                a.update();
                Some(a)
            } else {
                b.left = merge(Some(a), b.left.take());
                b.update();
                Some(b)
            }
        }
    }
}

/// Merge, fusing `a`'s rightmost piece with `b`'s leftmost piece when both are
/// live and same-author (keeps piece count bounded during same-author typing).
fn merge_coalesce(mut a: Link, b: Link) -> Link {
    if a.is_none() {
        return b;
    }
    if b.is_none() {
        return a;
    }
    if let (Some(ra), Some(la)) = (rightmost_live_author(&a), leftmost_live_author(&b)) {
        if ra == la {
            let (popped, b2) = pop_leftmost_live(b, ra);
            if let Some(extra) = popped {
                add_to_rightmost_live(&mut a, extra);
                return merge(a, b2);
            }
            return merge(a, b2);
        }
    }
    merge(a, b)
}

fn leftmost_live_author(link: &Link) -> Option<AuthorId> {
    let mut cur = link;
    while let Some(n) = cur {
        if n.left.is_some() {
            cur = &n.left;
        } else {
            return if n.is_live() { Some(n.author) } else { None };
        }
    }
    None
}

fn rightmost_live_author(link: &Link) -> Option<AuthorId> {
    let mut cur = link;
    while let Some(n) = cur {
        if n.right.is_some() {
            cur = &n.right;
        } else {
            return if n.is_live() { Some(n.author) } else { None };
        }
    }
    None
}

/// Pop the leftmost node iff it is live with `author`, returning its length.
fn pop_leftmost_live(link: Link, author: AuthorId) -> (Option<usize>, Link) {
    match link {
        None => (None, None),
        Some(mut n) => {
            if n.left.is_some() {
                let (popped, new_left) = pop_leftmost_live(n.left.take(), author);
                n.left = new_left;
                n.update();
                (popped, Some(n))
            } else if n.is_live() && n.author == author {
                (Some(n.len), n.right.take())
            } else {
                (None, Some(n))
            }
        }
    }
}

/// Add `extra` live units to the rightmost node (assumed live).
fn add_to_rightmost_live(link: &mut Link, extra: usize) {
    if let Some(n) = link {
        if n.right.is_some() {
            add_to_rightmost_live(&mut n.right, extra);
        } else {
            n.len += extra;
        }
        n.update();
    }
}

/// Consume a subtree in order, appending live runs (coalesced) and tombstones.
fn drain(link: Link, live_out: &mut Vec<(usize, AuthorId)>, tombs: &mut Vec<(String, AuthorId)>) {
    if let Some(mut n) = link {
        drain(n.left.take(), live_out, tombs);
        if let Some(text) = n.deleted_text.take() {
            tombs.push((text, n.author));
        } else {
            push_span(live_out, n.len, n.author);
        }
        drain(n.right.take(), live_out, tombs);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runs(t: &AuthorTree) -> Vec<(usize, AuthorId)> {
        t.project(0, t.live_len())
    }

    #[test]
    fn seed_is_single_piece() {
        let mut t = AuthorTree::new(1);
        t.seed_initial(1000, 7);
        assert_eq!(t.live_len(), 1000);
        assert_eq!(t.piece_count(), 1);
        assert_eq!(runs(&t), vec![(1000, 7)]);
    }

    #[test]
    fn typing_stays_one_piece() {
        let mut t = AuthorTree::new(1);
        // 1000 single-char inserts by the same author at the end.
        for i in 0..1000 {
            t.splice(i, i, &[(1, 5)], "", true);
        }
        assert_eq!(t.live_len(), 1000);
        assert_eq!(runs(&t), vec![(1000, 5)]);
        // Same-author sequential typing coalesces to a single piece.
        assert_eq!(t.piece_count(), 1);
    }

    #[test]
    fn insert_middle_different_author() {
        let mut t = AuthorTree::new(1);
        t.seed_initial(4, 1); // "aaaa" by author 1
        t.splice(2, 2, &[(2, 2)], "", true); // insert 2 units by author 2 at pos 2
        assert_eq!(t.live_len(), 6);
        assert_eq!(runs(&t), vec![(2, 1), (2, 2), (2, 1)]);
    }

    #[test]
    fn delete_captures_runs_and_tombstone() {
        let mut t = AuthorTree::new(1);
        t.seed_initial(3, 1);
        t.splice(3, 3, &[(2, 2)], "", true); // author2 appends 2
        assert_eq!(runs(&t), vec![(3, 1), (2, 2)]);
        // delete units [2,4): one from author1, one from author2.
        let removed = t.splice(2, 4, &[], "XY", true);
        assert_eq!(removed, vec![(1, 1), (1, 2)]);
        assert_eq!(t.live_len(), 3);
        assert_eq!(runs(&t), vec![(2, 1), (1, 2)]);
        // Two single-author tombstones captured.
        let dels = t.deletions(0, t.live_len());
        let pairs: Vec<(String, AuthorId)> =
            dels.iter().map(|d| (d.text.clone(), d.author)).collect();
        assert_eq!(pairs, vec![("X".to_string(), 1), ("Y".to_string(), 2)]);
    }

    #[test]
    fn project_window() {
        let mut t = AuthorTree::new(1);
        t.seed_initial(10, 1);
        t.splice(5, 5, &[(3, 2)], "", true); // author2 inserts 3 at pos 5
                                             // live: [0,5)=1, [5,8)=2, [8,13)=1
        assert_eq!(t.project(4, 9), vec![(1, 1), (3, 2), (1, 1)]);
        assert_eq!(t.project(0, 5), vec![(5, 1)]);
        assert_eq!(t.project(5, 8), vec![(3, 2)]);
    }

    #[test]
    fn delete_joining_same_author_projects_coalesced() {
        let mut t = AuthorTree::new(1);
        t.seed_initial(6, 1); // all author 1
                              // delete middle [2,4) with tracking → tombstone splits pieces internally
        t.splice(2, 4, &[], "cd", true);
        assert_eq!(t.live_len(), 4);
        // project output must coalesce back to a single run.
        assert_eq!(runs(&t), vec![(4, 1)]);
    }

    #[test]
    fn insert_with_multiauthor_spans() {
        let mut t = AuthorTree::new(1);
        t.seed_initial(2, 1);
        // re-insert (undo-style) 3 units: authors [1,1],[2,2] mixed.
        t.splice(1, 1, &[(2, 3), (1, 4)], "", true);
        assert_eq!(t.live_len(), 5);
        assert_eq!(runs(&t), vec![(1, 1), (2, 3), (1, 4), (1, 1)]);
    }

    #[test]
    fn empty_and_bounds() {
        let mut t = AuthorTree::new(1);
        assert_eq!(t.live_len(), 0);
        assert_eq!(runs(&t), vec![]);
        t.splice(0, 0, &[(3, 9)], "", true);
        assert_eq!(runs(&t), vec![(3, 9)]);
        // out-of-range clamps.
        assert_eq!(t.project(100, 200), vec![]);
        let removed = t.splice(2, 100, &[], "c", true);
        assert_eq!(removed, vec![(1, 9)]);
    }
}
