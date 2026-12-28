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
//!
//! Only the newest tombstones are kept, up to a number and a size.
//!
//! Block structure (kind/attrs) no longer rides here — that moved to
//! [`crate::block_tree::BlockTree`], keyed by explicit open-token position, as
//! part of the sentinel-token migration (see the tree-design spec). This tree
//! tracks `(author, marks, attrs)`: who wrote each piece, its mark bits, and
//! its valued marks (see [`crate::marks::MarkAttrs`]).

use crate::change::{push_span, AuthorId};
use crate::marks::{attr_value, attrs_eq, with_attr, MarkAttrs};
use crate::touched::TouchLog;

/// One live run as [`AuthorTree::project_styled`] reports it.
#[derive(Clone, Debug, PartialEq)]
pub struct StyledRun {
    pub len: usize,
    pub author: AuthorId,
    pub marks: u8,
    pub attrs: MarkAttrs,
}

/// Append a run to a styled run list, coalescing with the previous run when
/// author, marks and attrs all match.
fn push_styled(
    out: &mut Vec<StyledRun>,
    len: usize,
    author: AuthorId,
    marks: u8,
    attrs: &MarkAttrs,
) {
    if len == 0 {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last.author == author && last.marks == marks && attrs_eq(&last.attrs, attrs) {
            last.len += len;
            return;
        }
    }
    out.push(StyledRun {
        len,
        author,
        marks,
        attrs: attrs.clone(),
    });
}

/// Append a `(len, value)` run, coalescing equal neighbours.
fn push_value(out: &mut Vec<(usize, Option<String>)>, len: usize, value: Option<&String>) {
    if len == 0 {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last.1.as_ref() == value {
            last.0 += len;
            return;
        }
    }
    out.push((len, value.cloned()));
}

/// Append a run to a `(len, author, marks)` list, coalescing with the previous
/// run when both `author` and `marks` match.
pub(crate) fn push_span3(
    out: &mut Vec<(usize, AuthorId, u8)>,
    len: usize,
    author: AuthorId,
    marks: u8,
) {
    if len == 0 {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last.1 == author && last.2 == marks {
            last.0 += len;
            return;
        }
    }
    out.push((len, author, marks));
}

/// Append a `(len, bool)` run to a bit-run list, coalescing equal-bit neighbours.
fn push_bit(out: &mut Vec<(usize, bool)>, len: usize, on: bool) {
    if len == 0 {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last.1 == on {
            last.0 += len;
            return;
        }
    }
    out.push((len, on));
}

/// A recorded deletion (tombstone) surfaced for a track-changes view.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Deletion {
    /// Live position (UTF-16) the deletion is anchored at.
    pub pos: usize,
    pub text: String,
    pub author: AuthorId,
    pub marks: u8,
}

/// Deletions kept, and bytes of text in them. Only a list of recent changes
/// reads them, undo has its own record, and without a limit every word that
/// was ever taken back stays between the live pieces and keeps them apart.
const TOMBS_KEPT: usize = 2048;
const TOMB_BYTES_KEPT: usize = 1 << 20;

type Link = Option<Box<Node>>;

struct Node {
    left: Link,
    right: Link,
    prio: u64,
    /// Live length (UTF-16). Zero for a tombstone.
    len: usize,
    author: AuthorId,
    /// Inline marks bitset for this piece (see [`crate::marks::Marks`]). Live and
    /// tombstone pieces both carry marks; tombstones retain the marks the text
    /// had when deleted so a restore reproduces them.
    marks: u8,
    /// Valued marks, kept on tombstones like `marks`.
    attrs: MarkAttrs,
    /// `Some` ⟺ tombstone (carrying the deleted text).
    deleted_text: Option<String>,
    /// Tombstones are numbered in the order they were made, to drop the
    /// oldest first. Zero for a live piece.
    stamp: u64,
    /// Augmentation: total live length in this subtree.
    sub_live: usize,
}

/// What a tombstone carries.
struct Tomb {
    text: String,
    author: AuthorId,
    marks: u8,
    attrs: MarkAttrs,
    stamp: u64,
}

impl Node {
    fn live(len: usize, author: AuthorId, marks: u8, attrs: MarkAttrs, prio: u64) -> Box<Node> {
        Box::new(Node {
            left: None,
            right: None,
            prio,
            len,
            author,
            marks,
            attrs,
            deleted_text: None,
            stamp: 0,
            sub_live: len,
        })
    }

    fn tomb(t: Tomb, prio: u64) -> Box<Node> {
        Box::new(Node {
            left: None,
            right: None,
            prio,
            len: 0,
            author: t.author,
            marks: t.marks,
            attrs: t.attrs,
            deleted_text: Some(t.text),
            stamp: t.stamp,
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
    /// Kept here because every change of text or valued marks, whoever made
    /// it, reaches this tree.
    pub(crate) touched: TouchLog,
    /// Tombstones made since the start, those in the tree, and their bytes.
    stamps: u64,
    tombs: usize,
    tomb_bytes: usize,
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
            touched: TouchLog::new(),
            stamps: 0,
            tombs: 0,
            tomb_bytes: 0,
        }
    }

    /// Reset to a single live piece of `len` units authored by `author`
    /// (loading a big document is one piece).
    pub fn seed_initial(&mut self, len: usize, author: AuthorId) {
        let prio = self.next_prio();
        self.tombs = 0;
        self.tomb_bytes = 0;
        self.root = if len > 0 {
            Some(Node::live(len, author, 0, None, prio))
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
        insert: &[(usize, AuthorId, u8)],
        deleted_text: &str,
        capture_deleted: bool,
    ) -> Vec<(usize, AuthorId)> {
        let live = self.live_len();
        let from = from.min(live);
        let to = to.min(live).max(from);
        let ins_len: usize = insert.iter().map(|i| i.0).sum();
        if to > from || ins_len > 0 {
            self.touched.push((from, to - from, ins_len));
        }

        let root = self.root.take();
        let (l, r1) = self.split(root, from);
        let (m, r) = self.split(r1, to - from);

        // Drain the removed region: live runs (returned + re-tombstoned, carrying
        // marks) and any pre-existing tombstones (preserved with theirs).
        let mut removed: Vec<StyledRun> = Vec::new();
        let mut existing_tombs: Vec<Tomb> = Vec::new();
        drain(m, &mut removed, &mut existing_tombs);

        // Build the tombstone chain: preserved first, then new (per removed run).
        let mut tombs: Link = None;
        for tomb in existing_tombs {
            let p = self.next_prio();
            tombs = merge(tombs, Some(Node::tomb(tomb, p)));
        }
        if capture_deleted && !removed.is_empty() {
            let dt: Vec<u16> = deleted_text.encode_utf16().collect();
            let mut off = 0usize;
            for run in &removed {
                let end = (off + run.len).min(dt.len());
                let slice = if off < end { &dt[off..end] } else { &[][..] };
                let text = String::from_utf16(slice).unwrap_or_default();
                self.stamps += 1;
                self.tombs += 1;
                self.tomb_bytes += text.len();
                let p = self.next_prio();
                let tomb = Tomb {
                    text,
                    author: run.author,
                    marks: run.marks,
                    attrs: run.attrs.clone(),
                    stamp: self.stamps,
                };
                tombs = merge(tombs, Some(Node::tomb(tomb, p)));
                off += run.len;
            }
        }

        // Build the inserted live chain (coalescing same-(author, marks) runs).
        let mut ins: Link = None;
        for &(len, author, marks) in insert {
            if len == 0 {
                continue;
            }
            let p = self.next_prio();
            ins = merge_coalesce(ins, Some(Node::live(len, author, marks, None, p)));
        }

        // Reassemble: L ++ inserted-live ++ tombstones ++ R. Coalesce the live
        // seams; tombstones never fuse with live pieces.
        let mut tree = merge_coalesce(l, ins);
        tree = merge(tree, tombs);
        tree = merge_coalesce(tree, r);
        self.root = tree;
        if self.tombs > TOMBS_KEPT || self.tomb_bytes > TOMB_BYTES_KEPT {
            self.forget_old_tombs();
        }
        // `deleted_spans` in a `ChangeSet` is author-only; drop marks (retained
        // on the tombstones) and re-coalesce by author.
        let mut out: Vec<(usize, AuthorId)> = Vec::new();
        for run in removed {
            push_span(&mut out, run.len, run.author);
        }
        out
    }

    /// Drop the oldest tombstones down to half of what may be kept, so that
    /// the walk over the whole tree is paid for by as many deletions.
    fn forget_old_tombs(&mut self) {
        let mut pieces = Vec::new();
        in_order(self.root.take(), &mut pieces);
        let mut newest: Vec<(u64, usize)> = pieces
            .iter()
            .filter_map(|n| n.deleted_text.as_ref().map(|t| (n.stamp, t.len())))
            .collect();
        newest.sort_unstable_by(|a, b| b.cmp(a));
        (self.tombs, self.tomb_bytes) = (0, 0);
        let mut oldest = u64::MAX;
        for (stamp, bytes) in newest {
            if self.tombs == TOMBS_KEPT / 2 || self.tomb_bytes + bytes > TOMB_BYTES_KEPT / 2 {
                break;
            }
            self.tombs += 1;
            self.tomb_bytes += bytes;
            oldest = stamp;
        }
        for n in pieces {
            if n.is_live() || n.stamp >= oldest {
                self.root = merge_coalesce(self.root.take(), Some(n));
            }
        }
    }

    /// Coalesced same-`(author, marks)` live runs within `[from, to)` (viewport
    /// window). Adjacent runs differ in author or in marks.
    pub fn project(&self, from: usize, to: usize) -> Vec<(usize, AuthorId, u8)> {
        let mut out = Vec::new();
        self.walk_live(from, to, |len, n| {
            push_span3(&mut out, len, n.author, n.marks)
        });
        out
    }

    /// [`AuthorTree::project`] with valued marks: runs differ in author,
    /// marks or attrs.
    pub fn project_styled(&self, from: usize, to: usize) -> Vec<StyledRun> {
        let mut out = Vec::new();
        self.walk_live(from, to, |len, n| {
            push_styled(&mut out, len, n.author, n.marks, &n.attrs)
        });
        out
    }

    /// Runs of one valued mark `key` over live `[from, to)`, coalesced: what
    /// a `Step::MarkAttr` captures as `prev` to invert exactly.
    pub fn attr_runs(&self, from: usize, to: usize, key: &str) -> Vec<(usize, Option<String>)> {
        let mut out = Vec::new();
        self.walk_live(from, to, |len, n| {
            push_value(&mut out, len, attr_value(&n.attrs, key))
        });
        out
    }

    /// The most valued marks whose key `counted` says yes to on any one
    /// live piece.
    pub(crate) fn most_attrs(&self, counted: impl Fn(&str) -> bool) -> usize {
        let mut most = 0;
        self.walk_live(0, self.live_len(), |_, n| {
            if let Some(attrs) = n.attrs.as_deref().filter(|a| a.len() > most) {
                most = most.max(attrs.keys().filter(|k| counted(k)).count());
            }
        });
        most
    }

    /// Set (`Some`) or remove (`None`) valued mark `key` over live
    /// `[from, to)`, leaving authors, bits and other keys alone.
    pub fn set_attr(&mut self, from: usize, to: usize, key: &str, value: Option<&str>) {
        let live = self.live_len();
        let from = from.min(live);
        let to = to.min(live).max(from);
        if from == to {
            return;
        }
        self.touched.push((from, to - from, to - from));
        let root = self.root.take();
        let (l, rest) = self.split(root, from);
        let (mut m, r) = self.split(rest, to - from);
        // Neighbouring pieces usually share a map, so remember the last
        // rewrite and reuse its result rather than allocate one per piece.
        let mut last: Option<(MarkAttrs, MarkAttrs)> = None;
        set_attr_all(&mut m, key, value, &mut last);
        let mut tree = merge_coalesce(l, m);
        tree = merge_coalesce(tree, r);
        self.root = tree;
    }

    /// Apply `runs` of valued mark `key` from live position `from`: the
    /// inverse of a captured [`AuthorTree::attr_runs`].
    pub fn apply_attr_runs(&mut self, from: usize, runs: &[(usize, Option<String>)], key: &str) {
        let mut off = from;
        for (len, value) in runs {
            self.set_attr(off, off + len, key, value.as_deref());
            off += len;
        }
    }

    /// Call `f(len, node)` for each live piece's overlap with `[from, to)`,
    /// in order.
    fn walk_live(&self, from: usize, to: usize, mut f: impl FnMut(usize, &Node)) {
        let live = self.live_len();
        let from = from.min(live);
        let to = to.min(live).max(from);
        if from == to {
            return;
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
            #[cfg(test)]
            WALKED.with(|w| w.set(w.get() + 1));
            if n.is_live() {
                let s = start.max(from);
                let e = (start + n.len).min(to);
                if e > s {
                    f(e - s, n);
                }
                if start + n.len >= to {
                    break;
                }
            }
            // Descend the right subtree, pushing its left spine.
            let mut c = n.right.as_deref();
            let b = start + n.self_live();
            // Nothing but tombstones needs no visit, and there can be many.
            while let Some(m) = c.filter(|m| m.sub_live > 0) {
                stack.push((m, b + live_of(&m.left)));
                c = m.left.as_deref();
            }
        }
    }

    /// Runs of a single `mark` bit over live `[from, to)` as `(len, on)` pairs,
    /// coalesced. Used to capture a `Step::Mark`'s `prev` for inversion.
    pub fn bit_runs(&self, from: usize, to: usize, mark: u8) -> Vec<(usize, bool)> {
        let mut out = Vec::new();
        for (len, _author, marks) in self.project(from, to) {
            push_bit(&mut out, len, marks & mark != 0);
        }
        out
    }

    /// Set (`on`) or clear one `mark` bit over live `[from, to)`, leaving authors
    /// and other bits untouched. O(log P + pieces in range) via split/merge.
    pub fn set_bit(&mut self, from: usize, to: usize, mark: u8, on: bool) {
        let live = self.live_len();
        let from = from.min(live);
        let to = to.min(live).max(from);
        if from == to {
            return;
        }
        let root = self.root.take();
        let (l, rest) = self.split(root, from);
        let (mut m, r) = self.split(rest, to - from);
        set_bit_all(&mut m, mark, on);
        let mut tree = merge_coalesce(l, m);
        tree = merge_coalesce(tree, r);
        self.root = tree;
    }

    /// Apply `runs` of one `mark` bit starting at live position `from` (each
    /// `(len, on)` sets the bit over the next `len` units). Inverse of the
    /// captured [`AuthorTree::bit_runs`] — restores an exact prior bit pattern.
    pub fn apply_bit_runs(&mut self, from: usize, runs: &[(usize, bool)], mark: u8) {
        let mut off = from;
        for &(len, on) in runs {
            self.set_bit(off, off + len, mark, on);
            off += len;
        }
    }

    /// Tombstones whose anchor is within `[from, to]`, in document order.
    /// Skips every subtree whose anchors all fall outside the window, so the
    /// cost is O(log P + window) rather than O(P): the demo asks for the
    /// viewport's deletions after every keystroke, and P grows with history.
    pub fn deletions(&self, from: usize, to: usize) -> Vec<Deletion> {
        fn walk(link: &Link, base: usize, from: usize, to: usize, out: &mut Vec<Deletion>) {
            let Some(n) = link.as_deref() else { return };
            // Anchors in this subtree span [base, base + sub_live].
            if base > to || base + n.sub_live < from {
                return;
            }
            let pos = base + live_of(&n.left);
            walk(&n.left, base, from, to, out);
            if let Some(text) = &n.deleted_text {
                if pos >= from && pos <= to {
                    out.push(Deletion {
                        pos,
                        text: text.clone(),
                        author: n.author,
                        marks: n.marks,
                    });
                }
            }
            walk(&n.right, pos + n.self_live(), from, to, out);
        }
        let mut out = Vec::new();
        walk(&self.root, 0, from, to, &mut out);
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
                    let marks = n.marks;
                    let left_sub = n.left.take();
                    let right_sub = n.right.take();
                    let lp = self.next_prio();
                    let rp = self.next_prio();
                    let left_piece = Node::live(split_at, author, marks, n.attrs.clone(), lp);
                    let left_res = merge(left_sub, Some(left_piece));
                    let right_piece = Node::live(sl - split_at, author, marks, n.attrs.take(), rp);
                    let right_res = merge(Some(right_piece), right_sub);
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
/// live and share `(author, marks)` (keeps piece count bounded during typing).
fn merge_coalesce(mut a: Link, b: Link) -> Link {
    if a.is_none() {
        return b;
    }
    if b.is_none() {
        return a;
    }
    if let (Some(ra), Some(la)) = (rightmost_live_key(&a), leftmost_live_key(&b)) {
        if ra.0 == la.0 && ra.1 == la.1 && attrs_eq(&ra.2, &la.2) {
            let (popped, b2) = pop_leftmost_live(b, ra.0, ra.1, &ra.2);
            if let Some(extra) = popped {
                add_to_rightmost_live(&mut a, extra);
                return merge(a, b2);
            }
            return merge(a, b2);
        }
    }
    merge(a, b)
}

fn leftmost_live_key(link: &Link) -> Option<(AuthorId, u8, MarkAttrs)> {
    let mut cur = link;
    while let Some(n) = cur {
        if n.left.is_some() {
            cur = &n.left;
        } else {
            return if n.is_live() {
                Some((n.author, n.marks, n.attrs.clone()))
            } else {
                None
            };
        }
    }
    None
}

fn rightmost_live_key(link: &Link) -> Option<(AuthorId, u8, MarkAttrs)> {
    let mut cur = link;
    while let Some(n) = cur {
        if n.right.is_some() {
            cur = &n.right;
        } else {
            return if n.is_live() {
                Some((n.author, n.marks, n.attrs.clone()))
            } else {
                None
            };
        }
    }
    None
}

/// Pop the leftmost node iff it is live with `(author, marks, attrs)`,
/// returning its len.
fn pop_leftmost_live(
    link: Link,
    author: AuthorId,
    marks: u8,
    attrs: &MarkAttrs,
) -> (Option<usize>, Link) {
    match link {
        None => (None, None),
        Some(mut n) => {
            if n.left.is_some() {
                let (popped, new_left) = pop_leftmost_live(n.left.take(), author, marks, attrs);
                n.left = new_left;
                n.update();
                (popped, Some(n))
            } else if n.is_live()
                && n.author == author
                && n.marks == marks
                && attrs_eq(&n.attrs, attrs)
            {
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

/// The pieces of a subtree in order, each on its own. They stay boxed because they
/// go back into a tree.
#[allow(clippy::vec_box)]
fn in_order(link: Link, out: &mut Vec<Box<Node>>) {
    if let Some(mut n) = link {
        let right = n.right.take();
        in_order(n.left.take(), out);
        n.update();
        out.push(n);
        in_order(right, out);
    }
}

/// Consume a subtree in order, appending live runs (coalesced by `(author,
/// marks)`) and tombstones (with their marks).
fn drain(
    link: Link,
    live_out: &mut Vec<StyledRun>,
    tombs: &mut Vec<Tomb>,
) {
    if let Some(mut n) = link {
        drain(n.left.take(), live_out, tombs);
        let marks = n.marks;
        if let Some(text) = n.deleted_text.take() {
            tombs.push(Tomb {
                text,
                author: n.author,
                marks,
                attrs: n.attrs.take(),
                stamp: n.stamp,
            });
        } else {
            push_styled(live_out, n.len, n.author, marks, &n.attrs);
        }
        drain(n.right.take(), live_out, tombs);
    }
}

/// Set or remove valued mark `key` on every live piece in a subtree (in
/// place). `last` memoizes the previous piece's `(old, new)` maps.
fn set_attr_all(
    link: &mut Link,
    key: &str,
    value: Option<&str>,
    last: &mut Option<(MarkAttrs, MarkAttrs)>,
) {
    if let Some(n) = link {
        set_attr_all(&mut n.left, key, value, last);
        if n.is_live() {
            let new = match last {
                Some((old, new)) if attrs_eq(old, &n.attrs) => new.clone(),
                _ => {
                    let new = with_attr(&n.attrs, key, value);
                    *last = Some((n.attrs.clone(), new.clone()));
                    new
                }
            };
            n.attrs = new;
        }
        set_attr_all(&mut n.right, key, value, last);
    }
}

/// Set/clear one `mark` bit on every live piece in a subtree (in place).
/// Tombstones keep their marks (they represent already-deleted text).
fn set_bit_all(link: &mut Link, mark: u8, on: bool) {
    if let Some(n) = link {
        set_bit_all(&mut n.left, mark, on);
        if n.is_live() {
            if on {
                n.marks |= mark;
            } else {
                n.marks &= !mark;
            }
        }
        set_bit_all(&mut n.right, mark, on);
    }
}

// Pieces that walks over live text have visited.
#[cfg(test)]
thread_local!(static WALKED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) });

#[cfg(test)]
mod tests {
    use super::*;

    /// Author-only runs (drops marks) — keeps the pre-marks assertions terse.
    fn runs(t: &AuthorTree) -> Vec<(usize, AuthorId)> {
        t.project(0, t.live_len())
            .into_iter()
            .map(|(l, a, _)| (l, a))
            .collect()
    }

    /// Insert-spec sugar: `(len, author)` with no marks.
    fn ins(pairs: &[(usize, AuthorId)]) -> Vec<(usize, AuthorId, u8)> {
        pairs.iter().map(|&(l, a)| (l, a, 0)).collect()
    }

    /// Every tombstone with its anchor, by a full in-order walk: the oracle
    /// for the pruned `deletions`.
    fn all_deletions(t: &AuthorTree) -> Vec<Deletion> {
        fn walk(link: &Link, base: usize, out: &mut Vec<Deletion>) -> usize {
            let Some(n) = link.as_deref() else {
                return base;
            };
            let pos = walk(&n.left, base, out);
            if let Some(text) = &n.deleted_text {
                out.push(Deletion {
                    pos,
                    text: text.clone(),
                    author: n.author,
                    marks: n.marks,
                });
            }
            walk(&n.right, pos + n.self_live(), out)
        }
        let mut out = Vec::new();
        walk(&t.root, 0, &mut out);
        out
    }

    proptest::proptest! {
        /// `deletions` on any window, with any tombstone layout, returns
        /// exactly the tombstones a full walk anchors inside it.
        #[test]
        fn deletions_window_matches_full_walk(
            ops in proptest::collection::vec((0usize..60, 0usize..6, 0usize..4, 1u16..4), 1..60),
            windows in proptest::collection::vec((0usize..80, 0usize..30), 1..12),
        ) {
            let mut t = AuthorTree::new(9);
            t.seed_initial(40, 1);
            for (at, del, ins_len, author) in ops {
                let live = t.live_len();
                let from = at.min(live);
                let to = (from + del).min(live);
                let text = "z".repeat(to - from);
                let insert = if ins_len > 0 { vec![(ins_len, author, 0)] } else { vec![] };
                t.splice(from, to, &insert, &text, true);
            }
            let all = all_deletions(&t);
            for (from, w) in windows {
                let to = from + w;
                let expect: Vec<Deletion> =
                    all.iter().filter(|d| d.pos >= from && d.pos <= to).cloned().collect();
                proptest::prop_assert_eq!(t.deletions(from, to), expect);
            }
        }
    }

    fn link_runs(t: &AuthorTree) -> Vec<(usize, Option<String>)> {
        t.attr_runs(0, t.live_len(), "link")
    }

    #[test]
    fn attrs_split_pieces_and_restore_from_captured_runs() {
        let mut t = AuthorTree::new(1);
        t.seed_initial(10, 1);
        t.set_attr(2, 5, "link", Some("a"));
        t.set_attr(4, 8, "color", Some("red"));
        assert_eq!(
            link_runs(&t),
            vec![(2, None), (3, Some("a".into())), (5, None)]
        );
        let styled = t.project_styled(0, 10);
        let lens: Vec<usize> = styled.iter().map(|r| r.len).collect();
        assert_eq!(lens, vec![2, 2, 1, 3, 2]);
        assert_eq!(attr_value(&styled[2].attrs, "link").unwrap(), "a");
        assert_eq!(attr_value(&styled[2].attrs, "color").unwrap(), "red");
        // Attr boundaries never split plain `project` runs.
        assert_eq!(t.project(0, 10), vec![(10, 1, 0)]);

        let prev = t.attr_runs(3, 9, "link");
        t.set_attr(3, 9, "link", Some("b"));
        assert_eq!(
            link_runs(&t),
            vec![
                (2, None),
                (1, Some("a".into())),
                (6, Some("b".into())),
                (1, None)
            ]
        );
        t.apply_attr_runs(3, &prev, "link");
        assert_eq!(
            link_runs(&t),
            vec![(2, None), (3, Some("a".into())), (5, None)]
        );
    }

    #[test]
    fn clearing_attrs_coalesces_pieces_again() {
        let mut t = AuthorTree::new(1);
        t.seed_initial(10, 1);
        t.set_attr(3, 6, "highlight", Some("yellow"));
        assert!(t.piece_count() >= 3);
        t.set_attr(0, 10, "highlight", None);
        assert_eq!(t.project_styled(0, 10).len(), 1);
        assert!(t.project_styled(0, 10)[0].attrs.is_none());
    }

    #[test]
    fn deleting_linked_text_drops_the_link_from_live_text() {
        let mut t = AuthorTree::new(1);
        t.seed_initial(6, 1);
        t.set_attr(2, 4, "link", Some("x"));
        t.splice(2, 4, &[], "cd", true);
        assert_eq!(link_runs(&t), vec![(4, None)]);
        // Inserted text never carries attrs of its own.
        t.splice(2, 2, &ins(&[(2, 1)]), "", true);
        assert_eq!(link_runs(&t), vec![(6, None)]);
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
            t.splice(i, i, &ins(&[(1, 5)]), "", true);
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
        t.splice(2, 2, &ins(&[(2, 2)]), "", true); // insert 2 units by author 2 at pos 2
        assert_eq!(t.live_len(), 6);
        assert_eq!(runs(&t), vec![(2, 1), (2, 2), (2, 1)]);
    }

    #[test]
    fn delete_captures_runs_and_tombstone() {
        let mut t = AuthorTree::new(1);
        t.seed_initial(3, 1);
        t.splice(3, 3, &ins(&[(2, 2)]), "", true); // author2 appends 2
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
        t.splice(5, 5, &ins(&[(3, 2)]), "", true); // author2 inserts 3 at pos 5
                                                   // live: [0,5)=1, [5,8)=2, [8,13)=1
        assert_eq!(t.project(4, 9), vec![(1, 1, 0), (3, 2, 0), (1, 1, 0)]);
        assert_eq!(t.project(0, 5), vec![(5, 1, 0)]);
        assert_eq!(t.project(5, 8), vec![(3, 2, 0)]);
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
        t.splice(1, 1, &ins(&[(2, 3), (1, 4)]), "", true);
        assert_eq!(t.live_len(), 5);
        assert_eq!(runs(&t), vec![(1, 1), (2, 3), (1, 4), (1, 1)]);
    }

    #[test]
    fn empty_and_bounds() {
        let mut t = AuthorTree::new(1);
        assert_eq!(t.live_len(), 0);
        assert_eq!(runs(&t), vec![]);
        t.splice(0, 0, &ins(&[(3, 9)]), "", true);
        assert_eq!(runs(&t), vec![(3, 9)]);
        // out-of-range clamps.
        assert_eq!(t.project(100, 200), vec![]);
        let removed = t.splice(2, 100, &[], "c", true);
        assert_eq!(removed, vec![(1, 9)]);
    }

    /// `n` letters typed and deleted again, in turn at twenty places.
    fn worked_on(n: usize) -> AuthorTree {
        let mut t = AuthorTree::new(7);
        t.seed_initial(1000, 0);
        for i in 0..n {
            let at = (i % 20) * 40;
            t.splice(at, at, &ins(&[(1, 1)]), "", true);
            t.splice(at, at + 1, &[], if i + 1 == n { "z" } else { "a" }, true);
        }
        t
    }

    #[test]
    fn old_deletions_are_let_go_and_the_newest_are_kept() {
        let mut t = worked_on(20_000);
        assert!(t.piece_count() < 3 * TOMBS_KEPT, "{} pieces", t.piece_count());
        let dels = all_deletions(&t);
        assert!(dels.len() >= TOMBS_KEPT / 2, "{} deletions", dels.len());
        assert!(dels.iter().any(|d| d.text == "z"));
        assert_eq!(runs(&t), vec![(1000, 0)]);

        // By the text in them too: a page deleted and brought back all day.
        let page = "x".repeat(1000);
        for _ in 0..5000 {
            t.splice(0, 1000, &[], &page, true);
            t.splice(0, 0, &ins(&[(1000, 0)]), "", true);
        }
        let held: usize = all_deletions(&t).iter().map(|d| d.text.len()).sum();
        assert!(held <= TOMB_BYTES_KEPT, "{held} bytes");
        assert_eq!(runs(&t), vec![(1000, 0)]);
    }

    #[test]
    fn reading_a_line_does_not_step_over_what_was_deleted_in_it() {
        let t = worked_on(1000);
        WALKED.with(|w| w.set(0));
        assert_eq!(t.project(0, 1000).len(), 1);
        let walked = WALKED.with(|w| w.get());
        assert!(walked < 400, "{walked} of {} pieces", t.piece_count());
    }
}
