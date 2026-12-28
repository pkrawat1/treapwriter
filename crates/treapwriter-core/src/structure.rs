//! Block-structure index behind `Editor::blocks`, `block_at` and
//! `block_kind`: for every tracked block, in open-token order, its open
//! position, matching close position, nesting depth and parent.
//!
//! Depth and close matching are whole-document properties of the sentinel
//! sequence, so building the index is a full scan. On a ~10M-unit document
//! that scan cost tens of milliseconds per keystroke when it reran after
//! every edit. Instead the index is patched in place for each `Replace`:
//!
//! - a text edit that neither removes nor inserts a sentinel moves no block
//!   boundary, it only shifts every position at or after the edit. Entries
//!   live in fixed-capacity chunks with a lazy per-chunk shift, so that costs
//!   O(chunk size + chunk count) rather than O(blocks).
//! - a structural edit rescans only the blocks around it, in the innermost
//!   block that keeps its own two tokens, and splices the result in.
//!
//! Anything the patch cannot prove equal to a full rebuild (a document whose
//! sentinels and tracked opens disagree, a window that ends unbalanced) makes
//! `replace` return `false`, and the caller falls back to a full rebuild.

use crate::block_tree::BlockTree;
use crate::text::{Doc, SENTINEL_CLOSE, SENTINEL_OPEN};

/// Entries per chunk. Small enough that patching inside one chunk is cheap,
/// large enough that the per-chunk loop over a ~200k-block doc stays short.
/// Tiny in unit tests, whose random docs would otherwise all fit in one.
const CHUNK: usize = if cfg!(test) { 8 } else { 512 };

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Entry {
    pub pos: usize,
    pub close: usize,
    pub depth: usize,
    /// Index distance back to the parent block; 0 for a top-level block.
    pub up: usize,
}

/// Stored for `up` when the parent is in an earlier chunk. Blocks go in and
/// out between the two there, and the rows of a long table would all have to
/// be told. It is looked up by depth instead (see `StructureIndex::parent`).
const ACROSS: usize = usize::MAX;

#[derive(Default)]
struct Chunk {
    /// Added to `pos` and `close` of every entry on read. Typing near the
    /// start of a big doc touches one counter per later chunk instead of
    /// every later entry.
    shift: isize,
    entries: Vec<Entry>,
    /// Depth of the outermost block that opens in here.
    min_depth: usize,
}

impl Chunk {
    fn new(entries: Vec<Entry>) -> Self {
        Chunk {
            shift: 0,
            min_depth: entries.iter().map(|e| e.depth).min().unwrap_or(0),
            entries,
        }
    }

    /// Set `up` from the depths. Only for a well-formed doc, where the parent
    /// of a block is the last one before it that is less deep.
    fn link(&mut self) {
        let mut open: Vec<usize> = Vec::new();
        for k in 0..self.entries.len() {
            let depth = self.entries[k].depth;
            while open.last().is_some_and(|&p| self.entries[p].depth >= depth) {
                open.pop();
            }
            self.entries[k].up = match open.last() {
                _ if depth == 0 => 0,
                Some(&p) => k - p,
                None => ACROSS,
            };
            open.push(k);
        }
    }

    fn get(&self, k: usize) -> Entry {
        let mut e = self.entries[k];
        e.pos = add(e.pos, self.shift);
        e.close = add(e.close, self.shift);
        e
    }

    fn last_pos(&self) -> usize {
        add(self.entries[self.entries.len() - 1].pos, self.shift)
    }
}

fn add(v: usize, d: isize) -> usize {
    (v as isize + d) as usize
}

pub(crate) fn has_sentinel(text: &str) -> bool {
    text.contains([SENTINEL_OPEN, SENTINEL_CLOSE])
}

pub(crate) struct StructureIndex {
    chunks: Vec<Chunk>,
    /// Global index of each chunk's first entry.
    starts: Vec<usize>,
    len: usize,
    /// `false` when the last full scan met an open token the block tree does
    /// not track, a tracked open with no token, or an unclosed block. The
    /// patch reasons from a well-formed sentinel sequence, so such a doc is
    /// always rebuilt from scratch.
    patchable: bool,
}

impl Default for StructureIndex {
    fn default() -> Self {
        StructureIndex {
            chunks: Vec::new(),
            starts: Vec::new(),
            len: 0,
            patchable: true,
        }
    }
}

/// Counts the text read to find or check structure, so that a test can hold
/// an edit to what it should read. A clock would fail on a busy machine.
#[cfg(test)]
pub(crate) mod work {
    use std::cell::Cell;

    thread_local!(static READ: Cell<usize> = const { Cell::new(0) });

    pub(crate) fn read(bytes: usize) {
        READ.with(|n| n.set(n.get() + bytes));
    }

    /// Bytes read since the last call.
    pub(crate) fn take() -> usize {
        READ.with(|n| n.replace(0))
    }
}

/// Calls `f(unit, is_open)` for every sentinel in `text`, whose first char
/// sits at UTF-16 position `base`, and returns the position just past it.
/// Searching for the two sentinel chars with `str::find` lets std's memchr
/// skip over the plain text between them, which is most of any document.
pub(crate) fn scan_sentinels(
    text: &str,
    base: usize,
    mut f: impl FnMut(usize, bool) -> bool,
) -> Option<usize> {
    #[cfg(test)]
    work::read(text.len());
    let bytes = text.as_bytes();
    let mut unit = base;
    let mut i = 0usize;
    let mut next_open = text.find(SENTINEL_OPEN);
    let mut next_close = text.find(SENTINEL_CLOSE);
    loop {
        let (at, is_open) = match (next_open, next_close) {
            (None, None) => break,
            (Some(o), None) => (o, true),
            (None, Some(c)) => (c, false),
            (Some(o), Some(c)) => {
                if o < c {
                    (o, true)
                } else {
                    (c, false)
                }
            }
        };
        unit += utf16_len(&bytes[i..at]);
        if !f(unit, is_open) {
            return None;
        }
        unit += 1;
        i = at + SENTINEL_OPEN.len_utf8();
        if is_open {
            next_open = text[i..].find(SENTINEL_OPEN).map(|x| x + i);
        } else {
            next_close = text[i..].find(SENTINEL_CLOSE).map(|x| x + i);
        }
    }
    Some(unit + utf16_len(&bytes[i..]))
}

/// UTF-16 length of valid UTF-8 bytes: one unit per char start, plus one more
/// for each 4-byte (astral) char. Written as a branch-free sum so it
/// vectorizes.
fn utf16_len(bytes: &[u8]) -> usize {
    bytes
        .iter()
        .map(|&b| ((b as i8) >= -0x40) as usize + (b >= 0xF0) as usize)
        .sum()
}

/// Running state of the sentinel scan shared by the full build and the
/// window rescan: a stack of indices into `out` (or `usize::MAX` for an open
/// token the block tree does not track), mirroring a depth counter that
/// saturates at zero on a stray close.
struct Scanner<'a> {
    tracked: &'a [usize],
    out: Vec<Entry>,
    stack: Vec<usize>,
    untracked: bool,
    // A stray close leaves the stack empty, so without this flag a doc that
    // the scoped structure repair must not trust would still read as well
    // formed and the repair would be skipped instead of taking the full scan.
    stray_close: bool,
}

impl<'a> Scanner<'a> {
    fn new(tracked: &'a [usize]) -> Self {
        Scanner {
            tracked,
            out: Vec::with_capacity(tracked.len()),
            stack: Vec::new(),
            untracked: false,
            stray_close: false,
        }
    }

    fn visit(&mut self, unit: usize, is_open: bool) {
        if is_open {
            let n = self.out.len();
            if n < self.tracked.len() && self.tracked[n] == unit {
                let up = match self.stack.last() {
                    Some(&p) if p != usize::MAX => n - p,
                    _ => 0,
                };
                self.out.push(Entry {
                    pos: unit,
                    close: 0,
                    depth: self.stack.len(),
                    up,
                });
                self.stack.push(n);
            } else {
                self.untracked = true;
                self.stack.push(usize::MAX);
            }
        } else if let Some(i) = self.stack.pop() {
            if i != usize::MAX {
                self.out[i].close = unit;
            }
        } else {
            self.stray_close = true;
        }
    }

    fn well_formed(&self) -> bool {
        !self.untracked
            && !self.stray_close
            && self.stack.is_empty()
            && self.out.len() == self.tracked.len()
    }
}

impl StructureIndex {
    /// Full scan of `doc` against the open positions `blocks` tracks.
    pub(crate) fn build(doc: &Doc, blocks: &BlockTree) -> Self {
        let tracked = blocks.positions();
        let mut sc = Scanner::new(&tracked);
        let mut unit = 0usize;
        for piece in doc.chunks() {
            unit = scan_sentinels(piece, unit, |u, open| {
                sc.visit(u, open);
                true
            })
            .unwrap_or(unit);
        }
        let patchable = sc.well_formed();
        let mut entries = sc.out;
        // A tracked open with no token in the doc never matches, and every
        // tracked open after it is then skipped too. The old scan left those
        // with close 0 and no depth at all; keep close 0 and report depth 0.
        for &p in &tracked[entries.len()..] {
            entries.push(Entry {
                pos: p,
                ..Entry::default()
            });
        }
        StructureIndex::from_entries(entries, patchable)
    }

    /// Index of top-level sibling blocks given as `(open, close)` pairs in
    /// order, for a caller that just wrote that sentinel sequence itself.
    pub(crate) fn flat(spans: &[(usize, usize)]) -> Self {
        let entries = spans
            .iter()
            .map(|&(pos, close)| Entry {
                pos,
                close,
                depth: 0,
                up: 0,
            })
            .collect();
        StructureIndex::from_entries(entries, true)
    }

    fn from_entries(entries: Vec<Entry>, patchable: bool) -> Self {
        let mut chunks = to_chunks(entries);
        if patchable {
            chunks.iter_mut().for_each(Chunk::link);
        }
        let mut idx = StructureIndex {
            chunks,
            starts: Vec::new(),
            len: 0,
            patchable,
        };
        idx.reindex();
        idx
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.len
    }

    fn locate(&self, i: usize) -> (usize, usize) {
        let c = self.starts.partition_point(|&s| s <= i) - 1;
        (c, i - self.starts[c])
    }

    pub(crate) fn get(&self, i: usize) -> Option<Entry> {
        if i >= self.len {
            return None;
        }
        Some(self.linked(i, self.entry(i)))
    }

    /// `e`, the entry at `i`, with the distance to its parent filled in.
    fn linked(&self, i: usize, e: Entry) -> Entry {
        match e.up {
            ACROSS => Entry {
                up: self.parent(i).map_or(0, |p| i - p),
                ..e
            },
            _ => e,
        }
    }

    /// The entry at `i` as stored: `up` can be `ACROSS`.
    fn entry(&self, i: usize) -> Entry {
        let (c, k) = self.locate(i);
        self.chunks[c].get(k)
    }

    /// Entries `[from, to)` (clamped), walking chunks in order.
    pub(crate) fn range(&self, from: usize, to: usize) -> Vec<Entry> {
        let to = to.min(self.len);
        let from = from.min(to);
        let mut out = Vec::with_capacity(to - from);
        if from == to {
            return out;
        }
        let (mut c, mut k) = self.locate(from);
        while out.len() < to - from {
            out.push(self.linked(self.starts[c] + k, self.chunks[c].get(k)));
            k += 1;
            if k == self.chunks[c].entries.len() {
                c += 1;
                k = 0;
            }
        }
        out
    }

    /// First index whose open position is `>= p` (`len` if none).
    fn lower_bound(&self, p: usize) -> usize {
        let c = self.chunks.partition_point(|ch| ch.last_pos() < p);
        if c == self.chunks.len() {
            return self.len;
        }
        let ch = &self.chunks[c];
        let k = ch.entries.partition_point(|e| add(e.pos, ch.shift) < p);
        self.starts[c] + k
    }

    /// Index of the block whose open token is at `p`.
    pub(crate) fn index_of(&self, p: usize) -> Option<usize> {
        let i = self.lower_bound(p);
        (i < self.len && self.entry(i).pos == p).then_some(i)
    }

    fn last_at_or_before(&self, p: usize) -> Option<usize> {
        self.lower_bound(p.saturating_add(1)).checked_sub(1)
    }

    /// Innermost block whose open is at or before `lo` and whose close is at
    /// or after `hi`. When no block spans both, the top-level block at or
    /// before `lo`, since no block earlier in index order holds a position
    /// past `lo` either.
    pub(crate) fn owner_from(&self, lo: usize, hi: usize) -> Option<usize> {
        let mut i = self.last_at_or_before(lo)?;
        while self.entry(i).close < hi {
            match self.parent(i) {
                Some(p) => i = p,
                None => break,
            }
        }
        Some(i)
    }

    fn parent(&self, i: usize) -> Option<usize> {
        let Entry { up, depth, .. } = self.entry(i);
        if up != ACROSS {
            return (up > 0).then(|| i - up);
        }
        let before = &self.chunks[..self.locate(i).0];
        let c = before.iter().rposition(|ch| ch.min_depth < depth)?;
        let k = before[c].entries.iter().rposition(|e| e.depth < depth)?;
        Some(self.starts[c] + k)
    }

    /// Shift `pos` and `close` of every entry at index `>= j` by `delta`.
    fn shift_from(&mut self, j: usize, delta: isize) {
        if j >= self.len || delta == 0 {
            return;
        }
        let (c, k) = self.locate(j);
        for e in &mut self.chunks[c].entries[k..] {
            e.pos = add(e.pos, delta);
            e.close = add(e.close, delta);
        }
        for ch in &mut self.chunks[c + 1..] {
            ch.shift += delta;
        }
    }

    fn add_close(&mut self, i: usize, delta: isize) {
        let (c, k) = self.locate(i);
        let e = &mut self.chunks[c].entries[k];
        e.close = add(e.close, delta);
    }

    /// Patch the index for a `Replace` of `[from, from + del)` (old
    /// coordinates) by `ins` units, given `doc`/`blocks` already in their
    /// post-replace state. `structural` says whether the removed or inserted
    /// text holds a sentinel (see [`has_sentinel`]). Returns `false` when the
    /// index must be rebuilt instead.
    pub(crate) fn replace(
        &mut self,
        doc: &Doc,
        blocks: &BlockTree,
        from: usize,
        del: usize,
        ins: usize,
        structural: bool,
    ) -> bool {
        if !self.patchable {
            return false;
        }
        if structural {
            return self.rescan_window(doc, blocks, from, del, ins);
        }
        let delta = ins as isize - del as isize;
        if delta == 0 {
            return true;
        }
        let j = self.lower_bound(from);
        // Below `j` only blocks whose span holds the edit move, and those are
        // exactly `j - 1` and its ancestors with a close at or after `from`:
        // any other earlier block closed before `j - 1` opened. The deleted
        // range holds no sentinel, so a close `>= from` is also `>= from + del`.
        if let Some(mut k) = j.checked_sub(1) {
            loop {
                if self.entry(k).close >= from {
                    self.add_close(k, delta);
                }
                match self.parent(k) {
                    Some(p) => k = p,
                    None => break,
                }
            }
        }
        self.shift_from(j, delta);
        true
    }

    /// The whole blocks around `[from, to]` that are children of `outer` (the
    /// top-level blocks for `None`): the index of the first one, where it
    /// opens, and just past the close of the one holding `to`. An end that no
    /// child is at or holds stays where it is, except that with no block
    /// before `from` at all the window starts at 0. Both ends must be inside
    /// `outer`.
    fn window_in(&self, outer: Option<usize>, from: usize, to: usize) -> (usize, usize, usize) {
        let child = |p: usize| {
            let mut i = self.last_at_or_before(p).filter(|&i| Some(i) != outer)?;
            while let Some(up) = self.parent(i).filter(|&up| Some(up) != outer) {
                i = up;
            }
            Some(i)
        };
        let (a, w0) = match (child(from), outer) {
            (Some(i), _) => (i, self.entry(i).pos),
            (None, Some(o)) => (o + 1, from),
            (None, None) => (0, 0),
        };
        let w1 = child(to).map(|i| self.entry(i).close).filter(|&close| close >= to);
        (a, w0, w1.map_or(to, |close| close + 1))
    }

    /// The innermost block with both `from` and `to` in its content, so that
    /// a change of `[from, to)` leaves its own two tokens alone.
    fn holding(&self, from: usize, to: usize) -> Option<usize> {
        let i = self.owner_from(from.checked_sub(1)?, to)?;
        let e = self.entry(i);
        (e.pos < from && to <= e.close).then_some(i)
    }

    /// `window_in` the top level for a caller outside the patch, as
    /// `(start, end)`. `None` when the doc is not well formed, since depth
    /// then is not the sentinel stack's and a root need not start at depth 0.
    pub(crate) fn top_level_span(&self, from: usize, to: usize) -> Option<(usize, usize)> {
        if !self.patchable {
            return None;
        }
        let (_, w0, w1) = self.window_in(None, from, to);
        Some((w0, w1))
    }

    /// The blocks around `[from, to]` in the innermost block that `is` accepts
    /// and that holds both ends: that block, and the `(start, end)` of the
    /// children the range touches. `None` when there is no such block, and
    /// when the doc is not well formed.
    pub(crate) fn span_within(
        &self,
        from: usize,
        to: usize,
        is: impl Fn(usize) -> bool,
    ) -> Option<(Entry, (usize, usize))> {
        if !self.patchable {
            return None;
        }
        let mut i = self.holding(from, to)?;
        while !is(self.entry(i).pos) {
            i = self.parent(i)?;
        }
        let (_, w0, w1) = self.window_in(Some(i), from, to);
        Some((self.entry(i), (w0, w1)))
    }

    /// Structural patch: rescan the blocks around the edit, at the innermost
    /// level where that is enough. An edit in one cell of a long table is
    /// patched from the paragraphs of that cell: filling a table cell by cell
    /// would otherwise read the whole of it once for each cell.
    fn rescan_window(
        &mut self,
        doc: &Doc,
        blocks: &BlockTree,
        from: usize,
        del: usize,
        ins: usize,
    ) -> bool {
        let mut outer = self.holding(from, from + del);
        loop {
            if self.rescan_in(outer, doc, blocks, from, del, ins) {
                return true;
            }
            match outer {
                Some(i) => outer = self.parent(i),
                None => return false,
            }
        }
    }

    /// Rescan the children of `outer` around the edit. The window starts at
    /// the open of a child, or at the edit itself, and ends where the old
    /// sentinel stack was back at `outer`. So if the new text of the window
    /// also ends with nothing open and never closes `outer`, every entry
    /// outside it keeps its depth and its parent, and its close shifts by the
    /// edit's length change. Returns `false`, with nothing changed, if not.
    fn rescan_in(
        &mut self,
        outer: Option<usize>,
        doc: &Doc,
        blocks: &BlockTree,
        from: usize,
        del: usize,
        ins: usize,
    ) -> bool {
        let (a, w0, w1) = self.window_in(outer, from, from + del);
        let b = self.lower_bound(w1);
        let delta = ins as isize - del as isize;
        let w1_new = w1 as isize + delta;
        if w1_new < w0 as isize || w1_new as usize > doc.len() {
            return false;
        }
        let w1_new = w1_new as usize;

        let tracked: Vec<usize> = blocks
            .in_range(w0, w1_new)
            .into_iter()
            .map(|(p, _)| p)
            .collect();
        let mut sc = Scanner::new(&tracked);
        let text = doc.raw(w0, w1_new);
        let scanned = scan_sentinels(&text, w0, |u, open| {
            sc.visit(u, open);
            !sc.untracked && !sc.stray_close
        });
        if scanned != Some(w1_new) || !sc.well_formed() {
            return false;
        }
        let mut new = sc.out;
        if let Some(o) = outer {
            let depth = self.entry(o).depth + 1;
            for e in &mut new {
                e.depth += depth;
            }
            let mut up = Some(o);
            while let Some(i) = up {
                self.add_close(i, delta);
                up = self.parent(i);
            }
        }
        self.shift_from(b, delta);
        self.splice(a, b, new);
        true
    }

    /// Replace entries `[a, b)` with `new` (absolute positions), re-chunking
    /// and linking only the chunks that held them.
    fn splice(&mut self, a: usize, b: usize, new: Vec<Entry>) {
        if self.chunks.is_empty() {
            self.chunks = to_chunks(new);
            self.chunks.iter_mut().for_each(Chunk::link);
            self.reindex();
            return;
        }
        let ca = self.locate(a.min(self.len - 1)).0;
        let cb = if b > a { self.locate(b - 1).0 } else { ca };
        let first = self.starts[ca];
        let mut merged: Vec<Entry> = Vec::new();
        for ch in &self.chunks[ca..=cb] {
            merged.extend((0..ch.entries.len()).map(|k| ch.get(k)));
        }
        merged.splice(a - first..b - first, new);
        let mut chunks = to_chunks(merged);
        chunks.iter_mut().for_each(Chunk::link);
        self.chunks.splice(ca..=cb, chunks);
        self.reindex();
    }

    fn reindex(&mut self) {
        self.starts.clear();
        let mut n = 0;
        for ch in &self.chunks {
            self.starts.push(n);
            n += ch.entries.len();
        }
        self.len = n;
    }
}

/// Evenly sized chunks of at most `CHUNK` entries, none empty.
fn to_chunks(entries: Vec<Entry>) -> Vec<Chunk> {
    if entries.is_empty() {
        return Vec::new();
    }
    let n = entries.len().div_ceil(CHUNK);
    let size = entries.len().div_ceil(n);
    entries
        .chunks(size)
        .map(|c| Chunk::new(c.to_vec()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stray_close_is_not_well_formed() {
        let tracked = [0usize];
        let mut balanced = Scanner::new(&tracked);
        balanced.visit(0, true);
        balanced.visit(1, false);
        assert!(balanced.well_formed());

        let mut stray = Scanner::new(&tracked);
        stray.visit(0, true);
        stray.visit(1, false);
        stray.visit(2, false);
        assert!(!stray.well_formed());
    }

    #[test]
    fn utf16_len_counts_astral_chars_twice() {
        let s = "a\u{e9}\u{4e2d}\u{1F680}";
        assert_eq!(utf16_len(s.as_bytes()), s.encode_utf16().count());
    }

    #[test]
    fn scan_reports_sentinel_units_past_astral_text() {
        let s = format!("x\u{1F680}{SENTINEL_OPEN}ab{SENTINEL_CLOSE}");
        let mut seen = Vec::new();
        let end = scan_sentinels(&s, 10, |u, open| {
            seen.push((u, open));
            true
        });
        assert_eq!(seen, vec![(13, true), (16, false)]);
        assert_eq!(end, Some(10 + s.encode_utf16().count()));
    }

    #[test]
    fn splice_across_chunks_keeps_order_and_shift() {
        let entries: Vec<Entry> = (0..2000)
            .map(|i| Entry {
                pos: i * 10,
                close: i * 10 + 5,
                depth: 0,
                up: 0,
            })
            .collect();
        let mut idx = StructureIndex::from_entries(entries.clone(), true);
        idx.shift_from(700, 3);
        let mut expect: Vec<Entry> = entries
            .iter()
            .enumerate()
            .map(|(i, e)| {
                let d = if i >= 700 { 3 } else { 0 };
                Entry {
                    pos: e.pos + d,
                    close: e.close + d,
                    ..*e
                }
            })
            .collect();
        let new = vec![Entry {
            pos: 5005,
            close: 5006,
            depth: 0,
            up: 0,
        }];
        idx.splice(500, 1100, new.clone());
        expect.splice(500..1100, new);
        assert_eq!(idx.range(0, idx.len()), expect);
        assert_eq!(idx.lower_bound(5005), 500);
        assert_eq!(idx.index_of(expect[1000].pos), Some(1000));
    }
}
