//! A lossless copy of a document: what a host stores, or sends to a joining
//! client, and later loads into an editor without an undo entry, an
//! unconfirmed step or a changed author.
//!
//! Blocks are a flat list in document order, nested by `depth`, so a block
//! ends where the next one at its depth or above begins and the list can
//! never be unbalanced. Text sits where it was written: a block's `runs`
//! follow its open token, and the text a parent carries on with after a
//! nested block (a table inserted mid-paragraph) is that nested block's
//! `tail`.
//!
//! Version 1 leaves tombstones out: [`Editor::deletions`] is empty after a
//! load, as undo history and the change log are.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

use super::{Editor, MAX_DEPTH, TREE_SEED};
use crate::authorship::{AuthorTree, StyledRun};
use crate::block::{BlockKind, MAX_KIND, PARAGRAPH, ROW, TABLE};
use crate::block_tree::{BlockMeta, BlockTree};
use crate::change::AuthorId;
use crate::marks::Marks;
use crate::schema;
use crate::text::{is_disallowed, Doc, SENTINEL_CLOSE, SENTINEL_OPEN};
use crate::validate::{check_attr, max_block_value, MAX_VALUE};

/// The format version this build writes and reads.
const VERSION: u32 = 1;

/// A whole document (see the module docs of `snapshot`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snapshot {
    pub v: u32,
    pub blocks: Vec<SnapshotBlock>,
}

/// One block and the text directly inside it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotBlock {
    pub kind: BlockKind,
    /// 0 at the top level; at most one more than the block before.
    pub depth: usize,
    #[serde(default)]
    pub attrs: BTreeMap<String, String>,
    #[serde(default)]
    pub runs: Vec<SnapshotRun>,
    /// The parent's text between this block and its next child or its end.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tail: Vec<SnapshotRun>,
    /// Styles of the block's own tokens, left out when [`implied_token`]
    /// gives the same. They are invisible, but authorship covers them and
    /// so does [`Editor::doc_hash`], which peers compare.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open: Option<TokenStyle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub close: Option<TokenStyle>,
}

/// Text of one style by one author.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotRun {
    pub text: String,
    #[serde(default)]
    pub marks: u8,
    #[serde(default)]
    pub attrs: BTreeMap<String, String>,
    pub author: AuthorId,
}

/// Style and author of a block token.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenStyle {
    #[serde(default)]
    pub marks: u8,
    #[serde(default)]
    pub attrs: BTreeMap<String, String>,
    pub author: AuthorId,
}

/// Why a document has no snapshot, or a snapshot was refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SnapshotError {
    /// Index of the block at fault, when it is one block.
    pub block: Option<usize>,
    pub reason: String,
}

impl fmt::Display for SnapshotError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.block {
            Some(i) => write!(f, "snapshot block {i}: {}", self.reason),
            None => write!(f, "snapshot: {}", self.reason),
        }
    }
}

impl std::error::Error for SnapshotError {}

fn fail<T>(block: impl Into<Option<usize>>, reason: impl Into<String>) -> Result<T, SnapshotError> {
    Err(SnapshotError {
        block: block.into(),
        reason: reason.into(),
    })
}

/// The style of a token the snapshot says nothing about: unstyled, by the
/// author of the block's first run. That is what loading or typing plain
/// text leaves, so most blocks need neither `open` nor `close`.
fn implied_token(block: &SnapshotBlock) -> TokenStyle {
    TokenStyle {
        author: block.runs.first().map_or(0, |r| r.author),
        ..TokenStyle::default()
    }
}

fn check_marks(marks: u8, attrs: &BTreeMap<String, String>) -> Result<(), String> {
    if marks & !Marks::ALL != 0 {
        return Err(format!("marks {marks} hold an unknown bit"));
    }
    attrs.iter().try_for_each(|(k, v)| {
        use crate::marks::attr;
        check_attr(k, Some(v), MAX_VALUE, attr::known, attr::valid)
    })
}

/// Everything about `snap` that can be told without laying out its tables.
fn check(snap: &Snapshot) -> Result<(), SnapshotError> {
    if snap.v != VERSION {
        return fail(None, format!("version {} is not {VERSION}", snap.v));
    }
    // (kind, index, holds a ROW) of the blocks open around the current one.
    let mut open: Vec<(BlockKind, usize, bool)> = Vec::new();
    let close = |open: &mut Vec<(BlockKind, usize, bool)>, depth: usize| {
        while open.len() > depth {
            if let Some((TABLE, i, false)) = open.pop() {
                return fail(i, "a table without rows");
            }
        }
        Ok(())
    };
    for (i, b) in snap.blocks.iter().enumerate() {
        if b.kind > MAX_KIND {
            return fail(i, format!("kind {} unknown", b.kind));
        }
        if b.depth > open.len() {
            return fail(i, format!("depth {} skips a level", b.depth));
        }
        if b.depth >= MAX_DEPTH {
            return fail(i, format!("depth {} is past the limit", b.depth));
        }
        close(&mut open, b.depth)?;
        if !schema::allowed_parent(b.kind, open.last().map(|p| p.0)) {
            return fail(i, format!("kind {} does not go there", b.kind));
        }
        if let Some(parent) = open.last_mut() {
            parent.2 |= b.kind == ROW;
        } else if !b.tail.is_empty() {
            return fail(i, "text outside every block");
        }
        for (k, v) in &b.attrs {
            use crate::block::attr;
            check_attr(k, Some(v), max_block_value(k), attr::known, attr::valid)
                .or_else(|e| fail(i, e))?;
        }
        for t in b.open.iter().chain(&b.close) {
            check_marks(t.marks, &t.attrs).or_else(|e| fail(i, e))?;
        }
        for r in b.runs.iter().chain(&b.tail) {
            check_marks(r.marks, &r.attrs).or_else(|e| fail(i, e))?;
            if r.text.contains(is_disallowed) {
                return fail(i, "text holds a line break or a block token");
            }
        }
        open.push((b.kind, i, false));
    }
    close(&mut open, 0)
}

/// Collects blocks from the flat text, token by token.
#[derive(Default)]
struct Reader {
    blocks: Vec<SnapshotBlock>,
    /// Indexes of the blocks open at this point, innermost last.
    open: Vec<usize>,
    /// The block a run of text belongs to, and whether it is that block's
    /// tail; `None` outside every block.
    at: Option<(usize, bool)>,
}

impl Reader {
    fn open(&mut self, kind: BlockKind, attrs: BTreeMap<String, String>, style: &TokenStyle) {
        let i = self.blocks.len();
        self.blocks.push(SnapshotBlock {
            kind,
            depth: self.open.len(),
            attrs,
            runs: Vec::new(),
            tail: Vec::new(),
            open: Some(style.clone()),
            close: None,
        });
        self.open.push(i);
        self.at = Some((i, false));
    }

    fn close(&mut self, style: &TokenStyle) -> Result<(), SnapshotError> {
        let Some(i) = self.open.pop() else {
            return fail(None, "a block closes that never opened");
        };
        self.blocks[i].close = Some(style.clone());
        self.at = (!self.open.is_empty()).then_some((i, true));
        Ok(())
    }

    fn text(&mut self, text: &str, style: &TokenStyle) -> Result<(), SnapshotError> {
        if text.is_empty() {
            return Ok(());
        }
        let Some((i, tail)) = self.at else {
            return fail(None, "text outside every block");
        };
        let b = &mut self.blocks[i];
        let runs = if tail { &mut b.tail } else { &mut b.runs };
        runs.push(SnapshotRun {
            text: text.to_string(),
            marks: style.marks,
            attrs: style.attrs.clone(),
            author: style.author,
        });
        Ok(())
    }

    fn finish(mut self) -> Result<Vec<SnapshotBlock>, SnapshotError> {
        if let Some(&i) = self.open.last() {
            return fail(i, "a block never closes");
        }
        for b in &mut self.blocks {
            let implied = Some(implied_token(b));
            if b.open == implied {
                b.open = None;
            }
            if b.close == implied {
                b.close = None;
            }
        }
        Ok(self.blocks)
    }
}

/// Writes a snapshot out as the flat text and its styles.
#[derive(Default)]
struct Writer<'a> {
    text: String,
    units: usize,
    runs: Vec<(usize, AuthorId, u8)>,
    /// `(from, to, attrs)` of the runs that have valued marks.
    attrs: Vec<(usize, usize, &'a BTreeMap<String, String>)>,
    opens: Vec<(usize, BlockKind)>,
}

impl<'a> Writer<'a> {
    fn put(&mut self, text: &str, author: AuthorId, marks: u8, attrs: &'a BTreeMap<String, String>) {
        let len = text.encode_utf16().count();
        self.text.push_str(text);
        self.runs.push((len, author, marks));
        if len > 0 && !attrs.is_empty() {
            self.attrs.push((self.units, self.units + len, attrs));
        }
        self.units += len;
    }

    fn token(&mut self, token: char, block: &'a SnapshotBlock, style: &'a Option<TokenStyle>) {
        let mut buf = [0u8; 4];
        let token = token.encode_utf8(&mut buf);
        match style {
            Some(s) => self.put(token, s.author, s.marks, &s.attrs),
            None => {
                // `implied_token` has no attrs, so the block's empty ones
                // are never read here.
                let s = implied_token(block);
                self.runs.push((1, s.author, s.marks));
                self.text.push_str(token);
                self.units += 1;
            }
        }
    }

    fn runs(&mut self, runs: &'a [SnapshotRun]) {
        for r in runs {
            self.put(&r.text, r.author, r.marks, &r.attrs);
        }
    }

    fn close(&mut self, block: &'a SnapshotBlock) {
        self.token(SENTINEL_CLOSE, block, &block.close);
        self.runs(&block.tail);
    }

    fn blocks(&mut self, blocks: &'a [SnapshotBlock]) {
        let mut open: Vec<&SnapshotBlock> = Vec::new();
        for b in blocks {
            while open.len() > b.depth {
                self.close(open.pop().unwrap());
            }
            self.opens.push((self.units, b.kind));
            self.token(SENTINEL_OPEN, b, &b.open);
            self.runs(&b.runs);
            open.push(b);
        }
        while let Some(b) = open.pop() {
            self.close(b);
        }
    }
}

/// The document as it was when [`Editor::copy_out`] made this, written out a
/// part at a time. The copy alone takes a fraction of what the writing does, so
/// a long document can be saved between two keys.
pub struct DocCopy {
    text: String,
    runs: Vec<StyledRun>,
    blocks: Vec<(usize, BlockMeta)>,
    /// The run and the block that come next, how many blocks are written, and
    /// where that is in the text, in bytes and in units.
    run: usize,
    block: usize,
    written: usize,
    byte: usize,
    unit: usize,
    /// Where the run ends.
    run_end: usize,
}

impl DocCopy {
    /// Blocks from where the last call ended, in the order of
    /// [`Snapshot::blocks`]: whole ones of the top level until they have
    /// `units` of text or more. Empty once all are out.
    pub fn next(&mut self, units: usize) -> Result<Vec<SnapshotBlock>, SnapshotError> {
        let mut reader = Reader::default();
        let until = self.unit.saturating_add(units);
        'out: while let Some(run) = self.runs.get(self.run) {
            if self.unit >= self.run_end {
                self.run_end = self.unit + run.len;
            }
            let style = TokenStyle {
                marks: run.marks,
                attrs: run.attrs.as_deref().cloned().unwrap_or_default(),
                author: run.author,
            };
            // Bytes of `rest` read so far, and where its unsaved text starts.
            let rest = &self.text[self.byte..];
            let (mut end, mut from) = (0, 0);
            for (byte, ch) in rest.char_indices() {
                if self.unit >= self.run_end {
                    break;
                }
                end = byte + ch.len_utf8();
                if ch == SENTINEL_OPEN || ch == SENTINEL_CLOSE {
                    reader.text(&rest[from..byte], &style)?;
                    from = end;
                }
                if ch == SENTINEL_OPEN {
                    let next = self.blocks.get(self.block).filter(|b| b.0 == self.unit);
                    let (kind, attrs) = next.map_or((PARAGRAPH, None), |b| (b.1.kind, Some(&b.1.attrs)));
                    self.block += usize::from(next.is_some());
                    let attrs = attrs.into_iter().flatten().map(|(k, v)| (k.clone(), v.to_string()));
                    reader.open(kind, attrs.collect(), &style);
                } else if ch == SENTINEL_CLOSE {
                    reader.close(&style)?;
                }
                self.unit += ch.len_utf16();
                if ch == SENTINEL_CLOSE && self.unit >= until && reader.open.is_empty() {
                    self.byte += end;
                    self.run += usize::from(self.unit >= self.run_end);
                    break 'out;
                }
            }
            reader.text(&rest[from..end], &style)?;
            self.byte += end;
            self.run += 1;
        }
        let snap = Snapshot { v: VERSION, blocks: reader.finish()? };
        check(&snap).map_err(|e| SnapshotError { block: e.block.map(|i| i + self.written), ..e })?;
        self.written += snap.blocks.len();
        Ok(snap.blocks)
    }
}

impl Editor {
    /// The document as data that [`Editor::load_snapshot`] restores exactly:
    /// text, block kinds, nesting and attributes, marks, valued marks and
    /// per-run authors. Tombstones ([`Editor::deletions`]) are not part of
    /// version 1.
    ///
    /// An error means the document is one `load_snapshot` would refuse. A
    /// peer's batch can leave it so until that peer's own repair arrives, so
    /// a caller that keeps snapshots skips this one and takes the next.
    pub fn snapshot(&self) -> Result<Snapshot, SnapshotError> {
        let blocks = self.copy().next(usize::MAX)?;
        self.check_tables()?;
        Ok(Snapshot { v: VERSION, blocks })
    }

    /// A copy of the document that [`DocCopy::next`] writes out as
    /// [`Editor::snapshot`] would now, whatever happens to the document
    /// meanwhile.
    pub fn copy_out(&self) -> Result<DocCopy, SnapshotError> {
        self.check_tables()?;
        Ok(self.copy())
    }

    fn copy(&self) -> DocCopy {
        let mut blocks = Vec::with_capacity(self.blocks.len());
        self.blocks.each_in_range(0, self.doc.len(), &mut |pos, b| blocks.push((pos, b.clone())));
        DocCopy {
            text: self.doc.to_string(),
            runs: self.authors.project_styled(0, self.doc.len()),
            blocks,
            run: 0,
            block: 0,
            written: 0,
            byte: 0,
            unit: 0,
            run_end: 0,
        }
    }

    /// Replace the document with `snap`'s, as [`Editor::load`] replaces it
    /// with text: undo history, change log, unconfirmed steps and collab
    /// version start over, so [`Editor::collab_join`] can follow. The local
    /// author stays, and an empty snapshot loads one empty paragraph.
    ///
    /// A snapshot that is not a well-formed document is refused whole and
    /// leaves the editor as it was. Attribute keys this build does not know
    /// are kept, since a newer client may have written them.
    pub fn load_snapshot(&mut self, snap: &Snapshot) -> Result<(), SnapshotError> {
        check(snap)?;
        if snap.blocks.is_empty() {
            self.load("", self.local_author);
            return Ok(());
        }
        let mut w = Writer::default();
        w.blocks(&snap.blocks);

        // Built aside, so a ragged table is found before anything changes.
        let mut fresh = Editor::new();
        fresh.doc = Doc::from_str(&w.text);
        fresh.authors = AuthorTree::new(TREE_SEED);
        fresh.authors.splice(0, 0, &w.runs, "", false);
        for (from, to, attrs) in w.attrs {
            for (key, value) in attrs {
                fresh.authors.set_attr(from, to, key, Some(value));
            }
        }
        fresh.blocks = BlockTree::from_sorted(w.opens.iter().copied());
        for (&(pos, _), b) in w.opens.iter().zip(&snap.blocks) {
            for (key, value) in &b.attrs {
                fresh.blocks.set_attr(pos, key, Some(value.as_str().into()));
            }
        }
        fresh.doc_revision += 1;
        debug_assert!(fresh.check_invariants());
        fresh.check_tables()?;

        self.replace_document(fresh.doc, fresh.authors, fresh.blocks, self.local_author);
        Ok(())
    }

    /// Put `snap`'s document in place of this one as an edit by `author`:
    /// one undo press, sent to peers like typing. For a copy kept from an
    /// authority that no longer has its text, which [`Editor::load_snapshot`]
    /// would show here and nowhere else. Every run keeps the author it has in
    /// the snapshot.
    pub fn restore_snapshot(
        &mut self,
        snap: &Snapshot,
        author: AuthorId,
        time_ms: f64,
    ) -> Result<(), SnapshotError> {
        let mut copy = Editor::new();
        copy.load_snapshot(snap)?;
        let content = copy.capture(0, copy.len());
        self.typing = None;
        self.collab.author = author;
        self.local_author = author;
        self.last_time = time_ms;
        self.begin_undo_group();
        self.put_fragment_over(0, self.doc.len(), &content, author, time_ms);
        self.end_undo_group();
        Ok(())
    }

    /// Put `snap`'s document in the place of `[from, to)`, as an edit by
    /// `author` whose text keeps the authors it has in the snapshot. The range
    /// is a number of blocks of the top level. With `part`, only that stretch
    /// of the snapshot's document goes in, and like the range it is text that
    /// is inside one block.
    ///
    /// For going back to an earlier version in what differs from it: what is
    /// left alone keeps its carets, its comments and everybody's edits under
    /// way. A caller with several of them groups them for undo.
    pub fn put_snapshot(
        &mut self,
        (from, to): (usize, usize),
        snap: &Snapshot,
        part: Option<(usize, usize)>,
        author: AuthorId,
        time_ms: f64,
    ) -> Result<(), SnapshotError> {
        check(snap)?;
        let mut copy = Editor::new();
        // An empty snapshot loads as a paragraph.
        if !snap.blocks.is_empty() {
            copy.load_snapshot(snap)?;
        }
        let (a, b) = part.unwrap_or((0, copy.len()));
        let whole = part.is_none();
        for (doc, a, b) in [(&*self, from, to), (&copy, a, b)] {
            if a > b || b > doc.len() || doc.doc.snap(a) != a || doc.doc.snap(b) != b {
                return fail(None, format!("{a}..{b} is no range of the document"));
            }
            let fits = if whole {
                doc.depth_at(a) == 0 && doc.depth_at(b) == 0
            } else {
                doc.depth_at(a) > 0 && !doc.doc.raw(a, b).contains([SENTINEL_OPEN, SENTINEL_CLOSE])
            };
            if !fits {
                return fail(None, format!("{a}..{b} cuts a block in two"));
            }
        }
        let content = copy.capture(a, b);
        self.typing = None;
        self.collab.author = author;
        self.local_author = author;
        self.last_time = time_ms;
        self.begin_undo_group();
        self.put_fragment_over(from, to, &content, author, time_ms);
        self.end_undo_group();
        Ok(())
    }

    /// [`Editor::tables_valid`], naming the first table that is not.
    fn check_tables(&self) -> Result<(), SnapshotError> {
        let blocks = self.blocks.in_range(0, self.doc.len());
        for (i, (open, kind)) in blocks.into_iter().enumerate() {
            if kind == TABLE && !self.table_at(open).is_some_and(|g| g.is_valid()) {
                return fail(i, "the table's rows or spans do not line up");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "snapshot_tests.rs"]
mod tests;
