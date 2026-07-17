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

/// Append a run to a `(len, author, marks, kind)` list, coalescing with the
/// previous run when `author`, `marks`, and `kind` all match. Used by `drain`
/// so a kinded piece never silently fuses with a plain neighbour.
pub(crate) fn push_span4(
    out: &mut Vec<(usize, AuthorId, u8, u8)>,
    len: usize,
    author: AuthorId,
    marks: u8,
    kind: u8,
) {
    if len == 0 {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last.1 == author && last.2 == marks && last.3 == kind {
            last.0 += len;
            return;
        }
    }
    out.push((len, author, marks, kind));
}

/// Append a `(len, kind)` run, coalescing equal-kind neighbours. Used by
/// [`AuthorTree::kind_runs`].
fn push_kind_run(out: &mut Vec<(usize, u8)>, len: usize, kind: u8) {
    if len == 0 {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last.1 == kind {
            last.0 += len;
            return;
        }
    }
    out.push((len, kind));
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
    /// Block kind of this piece (see [`crate::block::BlockKind`]) — travels
    /// everywhere `marks` travels. Only a lone `\n` unit is ever set non-zero
    /// (rides the opening newline of the line that follows it); inserted and
    /// loaded text is always `kind: 0`. Live and tombstone pieces both carry
    /// kind so a restore reproduces it, exactly like `marks`.
    kind: u8,
    /// `Some` ⟺ tombstone (carrying the deleted text).
    deleted_text: Option<String>,
    /// Augmentation: total live length in this subtree.
    sub_live: usize,
}

impl Node {
    fn live(len: usize, author: AuthorId, marks: u8, prio: u64) -> Box<Node> {
        Box::new(Node {
            left: None,
            right: None,
            prio,
            len,
            author,
            marks,
            kind: 0,
            deleted_text: None,
            sub_live: len,
        })
    }

    /// Like `live`, but for `split`'s bisection, which must preserve a piece's
    /// existing `kind` on both halves rather than resetting it (see the call
    /// site). Never used for inserted/loaded text, which is always `kind: 0`
    /// through `live` itself.
    fn live_kind(len: usize, author: AuthorId, marks: u8, kind: u8, prio: u64) -> Box<Node> {
        Box::new(Node {
            left: None,
            right: None,
            prio,
            len,
            author,
            marks,
            kind,
            deleted_text: None,
            sub_live: len,
        })
    }

    fn tomb(text: String, author: AuthorId, marks: u8, kind: u8, prio: u64) -> Box<Node> {
        Box::new(Node {
            left: None,
            right: None,
            prio,
            len: 0,
            author,
            marks,
            kind,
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
            Some(Node::live(len, author, 0, prio))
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

        let root = self.root.take();
        let (l, r1) = self.split(root, from);
        let (m, r) = self.split(r1, to - from);

        // Drain the removed region: live runs (returned + re-tombstoned, carrying
        // marks + kind) and any pre-existing tombstones (preserved with theirs).
        let mut removed: Vec<(usize, AuthorId, u8, u8)> = Vec::new();
        let mut existing_tombs: Vec<(String, AuthorId, u8, u8)> = Vec::new();
        drain(m, &mut removed, &mut existing_tombs);

        // Build the tombstone chain: preserved first, then new (per removed run).
        let mut tombs: Link = None;
        for (text, author, marks, kind) in existing_tombs {
            let p = self.next_prio();
            tombs = merge(tombs, Some(Node::tomb(text, author, marks, kind, p)));
        }
        if capture_deleted && !removed.is_empty() {
            let dt: Vec<u16> = deleted_text.encode_utf16().collect();
            let mut off = 0usize;
            for &(rl, author, marks, kind) in &removed {
                let end = (off + rl).min(dt.len());
                let slice = if off < end { &dt[off..end] } else { &[][..] };
                let s = String::from_utf16(slice).unwrap_or_default();
                let p = self.next_prio();
                tombs = merge(tombs, Some(Node::tomb(s, author, marks, kind, p)));
                off += rl;
            }
        }

        // Build the inserted live chain (coalescing same-(author, marks) runs).
        let mut ins: Link = None;
        for &(len, author, marks) in insert {
            if len == 0 {
                continue;
            }
            let p = self.next_prio();
            ins = merge_coalesce(ins, Some(Node::live(len, author, marks, p)));
        }

        // Reassemble: L ++ inserted-live ++ tombstones ++ R. Coalesce the live
        // seams; tombstones never fuse with live pieces.
        let mut tree = merge_coalesce(l, ins);
        tree = merge(tree, tombs);
        tree = merge_coalesce(tree, r);
        self.root = tree;
        // `deleted_spans` in a `ChangeSet` is author-only; drop marks and kind
        // (both retained on the tombstones) and re-coalesce by author.
        let mut out: Vec<(usize, AuthorId)> = Vec::new();
        for (len, author, _marks, _kind) in removed {
            push_span(&mut out, len, author);
        }
        out
    }

    /// Coalesced same-`(author, marks)` live runs within `[from, to)` (viewport
    /// window). Adjacent runs differ in author or in marks.
    pub fn project(&self, from: usize, to: usize) -> Vec<(usize, AuthorId, u8)> {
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
                    push_span3(&mut out, e - s, n.author, n.marks);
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

    /// Kind of the live piece containing `pos` (0 if none / out of range). This
    /// is `kind`'s whole read path — `project` never surfaces it (see the
    /// module-level rule that `kind` mirrors `marks` end to end).
    pub fn kind_at(&self, pos: usize) -> u8 {
        if pos >= self.live_len() {
            return 0;
        }
        let mut cur = self.root.as_deref();
        let mut base = 0usize;
        while let Some(n) = cur {
            let node_start = base + live_of(&n.left);
            if pos < node_start {
                cur = n.left.as_deref();
            } else if pos < node_start + n.self_live() {
                // self_live() > 0 here, so this is necessarily a live piece.
                return n.kind;
            } else {
                base = node_start + n.self_live();
                cur = n.right.as_deref();
            }
        }
        0
    }

    /// Set `kind` over live `[from, to)`, leaving authors/marks untouched.
    /// Mirrors [`AuthorTree::set_bit`]: split/merge + a whole-subtree assign on
    /// the middle, then re-coalesce the seams (now keyed by `(author, marks,
    /// kind)`, so this can both fragment a run and re-fuse one when `kind`
    /// returns to a neighbour's value).
    pub fn set_kind(&mut self, from: usize, to: usize, kind: u8) {
        let live = self.live_len();
        let from = from.min(live);
        let to = to.min(live).max(from);
        if from == to {
            return;
        }
        let root = self.root.take();
        let (l, rest) = self.split(root, from);
        let (mut m, r) = self.split(rest, to - from);
        set_kind_all(&mut m, kind);
        let mut tree = merge_coalesce(l, m);
        tree = merge_coalesce(tree, r);
        self.root = tree;
    }

    /// Coalesced `(len, kind)` runs over live `[from, to)`, one O(P) walk (feeds
    /// [`crate::editor::Editor::doc_hash`]).
    pub fn kind_runs(&self, from: usize, to: usize) -> Vec<(usize, u8)> {
        let live = self.live_len();
        let from = from.min(live);
        let to = to.min(live).max(from);
        let mut out = Vec::new();
        if from == to {
            return out;
        }

        // Position an in-order iterator at the live piece containing `from`
        // (mirrors `project`'s walk).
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
                    push_kind_run(&mut out, e - s, n.kind);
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
                        marks: n.marks,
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
                    // Bisect a live piece (sl > 0, 0 < split_at < sl). A single
                    // kinded newline is len-1 and so never lands here, but two
                    // *adjacent* newlines set to the same kind coalesce (by
                    // design, see `merge_coalesce`) into one multi-unit piece,
                    // and bisecting that piece later (e.g. deleting only one
                    // of them) must carry `kind` to both halves — using
                    // `Node::live` here would silently reset it to 0.
                    let split_at = k - ll;
                    let author = n.author;
                    let marks = n.marks;
                    let kind = n.kind;
                    let left_sub = n.left.take();
                    let right_sub = n.right.take();
                    let lp = self.next_prio();
                    let rp = self.next_prio();
                    let left_res = merge(
                        left_sub,
                        Some(Node::live_kind(split_at, author, marks, kind, lp)),
                    );
                    let right_res = merge(
                        Some(Node::live_kind(sl - split_at, author, marks, kind, rp)),
                        right_sub,
                    );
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
/// live and share `(author, marks, kind)` (keeps piece count bounded during
/// typing). Including `kind` in the key is what stops a kinded newline from
/// being silently absorbed into an adjacent same-author plain piece.
fn merge_coalesce(mut a: Link, b: Link) -> Link {
    if a.is_none() {
        return b;
    }
    if b.is_none() {
        return a;
    }
    if let (Some(ra), Some(la)) = (rightmost_live_key(&a), leftmost_live_key(&b)) {
        if ra == la {
            let (popped, b2) = pop_leftmost_live(b, ra.0, ra.1, ra.2);
            if let Some(extra) = popped {
                add_to_rightmost_live(&mut a, extra);
                return merge(a, b2);
            }
            return merge(a, b2);
        }
    }
    merge(a, b)
}

fn leftmost_live_key(link: &Link) -> Option<(AuthorId, u8, u8)> {
    let mut cur = link;
    while let Some(n) = cur {
        if n.left.is_some() {
            cur = &n.left;
        } else {
            return if n.is_live() {
                Some((n.author, n.marks, n.kind))
            } else {
                None
            };
        }
    }
    None
}

fn rightmost_live_key(link: &Link) -> Option<(AuthorId, u8, u8)> {
    let mut cur = link;
    while let Some(n) = cur {
        if n.right.is_some() {
            cur = &n.right;
        } else {
            return if n.is_live() {
                Some((n.author, n.marks, n.kind))
            } else {
                None
            };
        }
    }
    None
}

/// Pop the leftmost node iff it is live with `(author, marks, kind)`, returning
/// its len.
fn pop_leftmost_live(link: Link, author: AuthorId, marks: u8, kind: u8) -> (Option<usize>, Link) {
    match link {
        None => (None, None),
        Some(mut n) => {
            if n.left.is_some() {
                let (popped, new_left) = pop_leftmost_live(n.left.take(), author, marks, kind);
                n.left = new_left;
                n.update();
                (popped, Some(n))
            } else if n.is_live() && n.author == author && n.marks == marks && n.kind == kind {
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

/// Consume a subtree in order, appending live runs (coalesced by `(author,
/// marks, kind)`) and tombstones (with their marks + kind).
fn drain(
    link: Link,
    live_out: &mut Vec<(usize, AuthorId, u8, u8)>,
    tombs: &mut Vec<(String, AuthorId, u8, u8)>,
) {
    if let Some(mut n) = link {
        drain(n.left.take(), live_out, tombs);
        let marks = n.marks;
        let kind = n.kind;
        if let Some(text) = n.deleted_text.take() {
            tombs.push((text, n.author, marks, kind));
        } else {
            push_span4(live_out, n.len, n.author, marks, kind);
        }
        drain(n.right.take(), live_out, tombs);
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

/// Set `kind` on every live piece in a subtree (in place). Tombstones keep
/// their kind (they represent already-deleted text).
fn set_kind_all(link: &mut Link, kind: u8) {
    if let Some(n) = link {
        set_kind_all(&mut n.left, kind);
        if n.is_live() {
            n.kind = kind;
        }
        set_kind_all(&mut n.right, kind);
    }
}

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

    #[test]
    fn kind_rides_with_the_unit_through_edits() {
        let mut t = AuthorTree::new(1);
        t.seed_initial(5, 1); // "01234", all author 1, kind 0
        t.set_kind(2, 3, 5); // the unit at pos 2 becomes kind 5
        assert_eq!(t.kind_at(2), 5);
        assert_eq!(t.kind_at(1), 0);
        assert_eq!(t.kind_at(3), 0);

        // Insert before it: the kinded unit shifts right but keeps its kind.
        t.splice(2, 2, &ins(&[(1, 1)]), "", true);
        assert_eq!(t.kind_at(3), 5);
        assert_eq!(t.kind_at(2), 0);

        // Insert right after it: unaffected.
        t.splice(4, 4, &ins(&[(1, 1)]), "", true);
        assert_eq!(t.kind_at(3), 5);

        // Delete the kinded unit -> gone; the position now reads whatever
        // slides into place, never the deleted kind.
        t.splice(3, 4, &[], "x", true);
        assert_eq!(t.kind_at(3), 0);
    }

    #[test]
    fn kind_zero_recoalesces() {
        let mut t = AuthorTree::new(1);
        t.seed_initial(5, 1);
        assert_eq!(t.piece_count(), 1);
        t.set_kind(2, 3, 5); // fragments: kind0(2) + kind5(1) + kind0(2)
        assert_eq!(t.piece_count(), 3);
        t.set_kind(2, 3, 0); // resetting to 0 re-coalesces with both neighbours
        assert_eq!(t.piece_count(), 1);
        assert_eq!(t.kind_at(2), 0);
    }
}
