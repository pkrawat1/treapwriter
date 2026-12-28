//! One hosted document: the `CollabServer` authority plus a server-side
//! `Editor` that applies every accepted batch.
//!
//! The editor is the validator. A batch is applied to it before the authority
//! accepts it, so a batch that the core cannot apply (and that would likely
//! panic every client too) is rejected instead of broadcast. So is one that
//! leaves half a block, a table whose rows do not line up, or letters in a
//! table but in no cell or outside every block, which no editor sends and
//! none would mend for its sender. That holds only while the document had a
//! snapshot before the batch: one that was broken already is nobody's to
//! refuse edits for. The editor also gives the server a document hash and
//! text to compare clients against.

use crate::protocol::{BatchMsg, Checkpoint, CommentMsg, PeerPresence, Seed};
use crate::store::{digest, CommentRecord, Loaded, LogFile, Record, EMPTY_DIGEST};
use serde_json::Value;
use std::io;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::sync::Arc;
use treapwriter_core::{Assoc, AuthorId, Batch, CollabServer, Editor, Snapshot, Step};

/// Upper bound on steps per submit, which only bounds abuse. Refusing an
/// honest submit loses its author's work, and those get large: every key
/// typed offline is a step, and so is every row and cell of a new table.
pub const MAX_STEPS: usize = 1_000_000;

/// Bytes of batches after a checkpoint before the next one is due, or as many
/// as the checkpoint itself takes if that is more. So a join sends at most
/// about twice the document, and the checkpoints written over a document's
/// life add up to no more than its log.
const CHECKPOINT_BYTES: usize = 32 << 10;

/// Largest comment op, in bytes of JSON. The client's `CommentStore` clips a
/// comment to 4,000 characters, far below it.
pub const MAX_COMMENT: usize = 64 << 10;

pub enum SubmitOutcome {
    Accepted(BatchMsg),
    Stale { version: u64 },
    Rejected(String),
}

/// Batches kept in memory beside those the checkpoint lacks, so that a client
/// a few keys behind right after a checkpoint does not cost a read of the file.
const RECENT: usize = 256;

struct Entry {
    from: u64,
    client: Arc<str>,
    /// Where its line starts in the log file, if there is one.
    at: u64,
}

pub struct DocCore {
    epoch: String,
    /// Holds the latest checkpoint, if there is one yet.
    seed: Seed,
    /// Has the batches the checkpoint lacks and some more. The older ones are
    /// in the file, or here as well when there is none.
    server: CollabServer,
    editor: Editor,
    /// The document when a batch was last refused, if that is since the
    /// checkpoint. Whoever sent it may send more, and going back to the
    /// checkpoint for each would hold up everyone else.
    last_good: Option<Checkpoint>,
    /// Whether the document could be saved as a snapshot after the last batch
    /// that might have changed that.
    whole: bool,
    /// Of every batch, where it starts and who sent it, so catch-up can tell a
    /// reconnecting client which batches are its own.
    entries: Vec<Entry>,
    comments: Vec<CommentMsg>,
    /// Bytes of JSON the ops in `comments` take, and how many they may.
    comment_bytes: usize,
    comment_limit: usize,
    /// The digest after each line of the log, batches and comments alike.
    digests: Vec<u64>,
    /// Bytes of batches since the checkpoint, and how many make the next due.
    tail: usize,
    tail_limit: usize,
    store: Option<LogFile>,
}

pub fn new_epoch() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{:x}-{:x}-{:x}", nanos, std::process::id(), n)
}

/// Document ids name files on disk, so only a safe alphabet is accepted.
pub fn valid_doc_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

impl DocCore {
    pub fn new(seed: Seed) -> DocCore {
        DocCore::with_epoch(new_epoch(), seed)
    }

    fn with_epoch(epoch: String, seed: Seed) -> DocCore {
        let mut editor = Editor::new();
        editor.load(&seed.text, seed.author);
        DocCore {
            epoch,
            tail_limit: CHECKPOINT_BYTES.max(seed.text.len()),
            seed,
            server: CollabServer::new(),
            editor,
            last_good: None,
            whole: true,
            entries: Vec::new(),
            comments: Vec::new(),
            comment_bytes: 0,
            comment_limit: usize::MAX,
            digests: Vec::new(),
            tail: 0,
            store: None,
        }
    }

    /// Open `<dir>/<id>.jsonl` if it exists, else create it with `seed`.
    pub fn open_or_create(dir: &Path, id: &str, seed: Seed, sync: bool) -> io::Result<DocCore> {
        let path = LogFile::path_for(dir, id);
        if !path.exists() {
            let mut doc = DocCore::new(seed);
            doc.store = Some(LogFile::create(&path, &doc.epoch, &doc.seed, sync)?);
            return Ok(doc);
        }
        let bad = |why: String| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("{}: {why}", path.display()),
            )
        };
        let (mut file, mut loaded) = LogFile::open(&path, sync, true)?;
        let had_checkpoint = loaded.checkpoint.is_some();
        let mut doc = match DocCore::replay(&mut loaded) {
            Err(why) if had_checkpoint => {
                eprintln!(
                    "treapwriter-server: checkpoint of {} left aside: {why}",
                    path.display()
                );
                (file, loaded) = LogFile::open(&path, sync, false)?;
                DocCore::replay(&mut loaded)
            }
            replayed => replayed,
        }
        .map_err(bad)?;
        doc.digests = std::mem::take(&mut loaded.digests);
        for c in loaded.comments {
            doc.push_comment(c);
        }
        doc.store = Some(file);
        // A log from before there were checkpoints gets its first one here.
        doc.checkpoint_if_due();
        Ok(doc)
    }

    /// The document `loaded` describes, applying only the batches after its
    /// checkpoint.
    fn replay(loaded: &mut Loaded) -> Result<DocCore, String> {
        let mut doc = DocCore::with_epoch(loaded.epoch.clone(), loaded.seed.clone());
        let start = loaded.checkpoint.as_ref().map_or(0, |cp| cp.version);
        let mut version = 0;
        for (i, r) in loaded.records.iter_mut().enumerate() {
            if version == start {
                if let Some(cp) = loaded.checkpoint.take() {
                    doc.start_from(cp)?;
                }
            }
            if let Some(batch) = r.batch.take() {
                if loaded.checkpoint.is_some() {
                    break;
                }
                doc.apply(&batch, false)
                    .map_err(|why| format!("record {} does not apply: {why}", i + 1))?;
                doc.log(&r.client, r.at, batch);
                doc.tail += r.bytes;
            } else {
                doc.entries.push(Entry {
                    from: version,
                    client: doc.sender(&r.client),
                    at: r.at,
                });
            }
            version += r.steps;
        }
        if version == start {
            if let Some(cp) = loaded.checkpoint.take() {
                doc.start_from(cp)?;
            }
        }
        match loaded.checkpoint {
            Some(_) => Err(format!("the log has no version {start}")),
            None => {
                // Once for the whole log: after each batch it would cost the
                // document as often as it has batches.
                doc.whole = doc.editor.snapshot().is_ok();
                Ok(doc)
            }
        }
    }

    fn start_from(&mut self, cp: Checkpoint) -> Result<(), String> {
        let size = serde_json::to_vec(&cp).map_or(0, |json| json.len());
        self.tail_limit = CHECKPOINT_BYTES.max(size);
        self.editor = checkpoint_editor(&cp)?;
        self.server = CollabServer::starting_at(cp.version);
        self.seed.checkpoint = Some(cp);
        Ok(())
    }

    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    pub fn seed(&self) -> &Seed {
        &self.seed
    }

    pub fn version(&self) -> u64 {
        self.server.version()
    }

    pub fn doc_hash(&self) -> String {
        format!("{:016x}", self.editor.doc_hash())
    }

    /// The current document, or nothing while a peer's batch has left it
    /// waiting for that peer's repair.
    pub fn snapshot(&self) -> Option<Snapshot> {
        self.editor.snapshot().ok()
    }

    pub fn text(&self) -> String {
        self.editor.text_content(0, self.editor.len())
    }

    pub fn len(&self) -> usize {
        self.editor.len()
    }

    pub fn is_empty(&self) -> bool {
        self.editor.is_empty()
    }

    /// True if `version` is one a client can hold: 0, the current version,
    /// or the start of some batch (acceptance is atomic per batch).
    pub fn is_boundary(&self, version: u64) -> bool {
        version == 0
            || version == self.version()
            || self
                .entries
                .binary_search_by_key(&version, |e| e.from)
                .is_ok()
    }

    /// Stands for everything in the log, so that a client can say what it has
    /// seen of it in a few bytes.
    pub fn digest(&self) -> String {
        format!("{:016x}", self.digests.last().unwrap_or(&EMPTY_DIGEST))
    }

    /// Whether this log starts with what a client holds that has `version`,
    /// `comments` comment ops and `digest`. After a crash that cost the log
    /// its last lines, the numbers alone soon fit again, on other text. A
    /// client that gives no digest is held to the numbers.
    pub fn continues(&self, version: u64, comments: u64, digest: Option<&str>) -> bool {
        if version > self.version() || !self.is_boundary(version) {
            return false;
        }
        let Some(digest) = digest else { return true };
        let lines = self.entries.partition_point(|e| e.from < version) + clamp_usize(comments);
        let held = match lines {
            0 => Some(&EMPTY_DIGEST),
            n => self.digests.get(n - 1),
        };
        held.is_some_and(|d| format!("{d:016x}") == digest)
    }

    fn note(&mut self, line: &[u8]) {
        let last = self.digests.last().copied().unwrap_or(EMPTY_DIGEST);
        self.digests.push(digest(last, line));
    }

    /// Batches at or after `version`, with `own` set for those `client` sent.
    /// Fails if they are only in the file and that cannot be read.
    pub fn batches_since(&self, version: u64, client: &str) -> io::Result<Vec<BatchMsg>> {
        let start = self.entries.partition_point(|e| e.from < version);
        let batches = self.changes_since(version)?;
        let entries = self.entries[start..].iter().zip(batches);
        Ok(entries
            .map(|(e, batch)| BatchMsg {
                from: e.from,
                version: e.from + batch.len() as u64,
                own: *e.client == *client,
                batch,
            })
            .collect())
    }

    fn changes_since(&self, version: u64) -> io::Result<Vec<Batch>> {
        let first = self.entries.partition_point(|e| e.from < version);
        let here = self.entries.partition_point(|e| e.from < self.server.since());
        let mut batches = match &self.store {
            Some(store) if first < here => {
                // `here` is the length only when nothing at all is in memory.
                let end = self.entries.get(here).map_or(store.next_at(), |e| e.at);
                store.read(self.entries[first].at, end)?
            }
            _ => Vec::new(),
        };
        batches.extend(self.server.changes_since(version));
        Ok(batches)
    }

    /// How many batches are in memory.
    pub fn batches_kept(&self) -> usize {
        let since = self.server.since();
        self.entries.len() - self.entries.partition_point(|e| e.from < since)
    }

    /// Whether opening it again would give this very document, so that nothing
    /// is lost by letting go of it.
    pub fn is_on_disk(&self) -> bool {
        self.store.as_ref().is_some_and(LogFile::is_whole)
    }

    /// Validate and accept a client's batch, persisting it before returning.
    pub fn submit(
        &mut self,
        client: &str,
        author: AuthorId,
        version: u64,
        steps: Vec<Step>,
    ) -> SubmitOutcome {
        if steps.is_empty() {
            return SubmitOutcome::Rejected("empty submit".into());
        }
        if steps.len() > MAX_STEPS {
            return SubmitOutcome::Rejected(format!(
                "too many steps ({} > {MAX_STEPS})",
                steps.len()
            ));
        }
        if version != self.version() {
            return SubmitOutcome::Stale {
                version: self.version(),
            };
        }
        // Here and not in `apply`: a record of the log is taken again as it
        // is when the log is opened.
        if let Err(why) = self.editor.check_attr_counts(&steps) {
            return SubmitOutcome::Rejected(why.to_string());
        }
        let batch = Batch {
            author,
            changes: steps,
        };
        if let Err(why) = self.apply(&batch, true) {
            return SubmitOutcome::Rejected(why);
        }
        let at = self.store.as_ref().map_or(0, LogFile::next_at);
        self.log(client, at, batch.clone());
        let record = Record {
            client: client.to_string(),
            batch,
        };
        // Steps are plain data, so they always encode.
        let line = serde_json::to_vec(&record).unwrap_or_default();
        self.tail += line.len();
        self.note(&line);
        // On failure the batch is live in memory and will be broadcast:
        // stalling the editing would be worse. The store keeps the line
        // and tries again with the next one.
        self.persist("append to", |store| store.append(&line));
        self.checkpoint_if_due();
        SubmitOutcome::Accepted(BatchMsg {
            from: version,
            version: self.version(),
            own: true,
            batch: record.batch,
        })
    }

    /// Whether there is a file and it took this.
    fn persist(&mut self, what: &str, write: impl FnOnce(&mut LogFile) -> io::Result<()>) -> bool {
        let Some(store) = &mut self.store else {
            return false;
        };
        let written = write(store);
        if let Err(e) = &written {
            eprintln!(
                "treapwriter-server: {what} {} failed: {e}",
                store.path().display()
            );
        }
        written.is_ok()
    }

    fn checkpoint_if_due(&mut self) {
        if self.tail < self.tail_limit {
            return;
        }
        let Some(snapshot) = self.snapshot() else {
            // The repair is a batch or two away. A document that stays this
            // way must not cost a snapshot per keystroke.
            self.tail_limit = self.tail + CHECKPOINT_BYTES;
            return;
        };
        let cp = Checkpoint {
            version: self.version(),
            hash: self.doc_hash(),
            snapshot,
        };
        let size = serde_json::to_vec(&cp).map_or(0, |json| json.len());
        self.tail = 0;
        self.tail_limit = CHECKPOINT_BYTES.max(size);
        let epoch = self.epoch.clone();
        // A checkpoint is written only once the file has every batch.
        if self.persist("checkpoint of", |store| store.write_checkpoint(&epoch, &cp)) {
            let recent = self.entries.len().saturating_sub(RECENT);
            let recent = self.entries.get(recent).map_or(cp.version, |e| e.from);
            self.server.forget_before(recent.min(cp.version));
        }
        self.seed.checkpoint = Some(cp);
        self.last_good = None;
    }

    /// How many bytes of comment ops the document keeps before it takes no
    /// more. What a log already holds stays, whatever the limit.
    pub fn set_comment_limit(&mut self, bytes: usize) {
        self.comment_limit = bytes;
    }

    /// Keep one comment op and give it its place in the order.
    pub fn comment(&mut self, client: &str, n: u64, op: Value) -> Result<CommentMsg, String> {
        if !op.is_object() {
            return Err("a comment op is an object".into());
        }
        let size = op.to_string().len();
        if size > MAX_COMMENT {
            return Err(format!("comment op of {size} bytes, over {MAX_COMMENT}"));
        }
        if self.comment_bytes.saturating_add(size) > self.comment_limit {
            // Each op is kept for good and sent to everyone who opens the
            // document, so one client could otherwise fill the disk and
            // every later join with them.
            return Err(format!(
                "this document has all the comments it can hold ({} bytes)",
                self.comment_limit
            ));
        }
        let record = CommentRecord {
            client: client.to_string(),
            n,
            comment: op,
        };
        self.note(&serde_json::to_vec(&record).unwrap_or_default());
        self.persist("append to", |store| store.append_comment(&record));
        Ok(self.push_comment(record))
    }

    fn push_comment(&mut self, c: CommentRecord) -> CommentMsg {
        self.comment_bytes += c.comment.to_string().len();
        let msg = CommentMsg {
            seq: self.comments.len() as u64 + 1,
            client: c.client,
            n: c.n,
            op: c.comment,
        };
        self.comments.push(msg.clone());
        msg
    }

    /// Comment ops after the one numbered `seq`.
    pub fn comments_since(&self, seq: u64) -> Vec<CommentMsg> {
        let seen = clamp_usize(seq).min(self.comments.len());
        self.comments[seen..].to_vec()
    }

    /// The id of a client, shared among all it sent.
    fn sender(&self, client: &str) -> Arc<str> {
        // Whoever sends now has most likely sent one of the last.
        let last = self.entries.iter().rev().take(64);
        let known = last.map(|e| &e.client).find(|c| ***c == *client);
        known.map_or_else(|| client.into(), Arc::clone)
    }

    fn log(&mut self, client: &str, at: u64, batch: Batch) {
        self.entries.push(Entry {
            from: self.server.version,
            client: self.sender(client),
            at,
        });
        // Every caller has checked the version, so this cannot be refused.
        let _ = self.server.try_receive(self.server.version, batch);
    }

    /// `live` refuses a batch that takes the document's snapshot away. A batch
    /// in the log was taken before, and everyone has it, so opening the log
    /// takes it again.
    fn apply(&mut self, batch: &Batch, live: bool) -> Result<(), String> {
        precheck(self.editor.len(), &batch.changes)?;
        let applied = catch_unwind(AssertUnwindSafe(|| {
            self.editor.try_collab_receive(batch.clone(), false, &[])
        }));
        match applied {
            Ok(Ok(_)) => {}
            Ok(Err(why)) => return Err(why.to_string()),
            Err(_) => {
                // The editor may be half-updated; rebuild it from the log, which
                // still excludes this batch.
                self.rebuild_editor();
                return Err("batch does not apply to the document".into());
            }
        }
        // Typing inside a line cannot take a snapshot away, so most batches
        // cost nothing here. The editor's own look at the blocks is quick and
        // may say yes too often, so the snapshot has the last word.
        let suspect = || {
            let steps = &batch.changes;
            steps.iter().any(shapes) || at_an_edge(&self.editor, steps)
        };
        if live && (self.editor.waits_for_repair() || suspect()) {
            let broken = self.editor.snapshot().err();
            if let Some(why) = broken.as_ref().filter(|_| self.whole) {
                // An editor sends its own repair in the batch that needs it,
                // so this is not one of ours. Nobody else would mend it: every
                // other editor leaves a block or a table to the one that broke
                // it, and meanwhile nobody can save the document, export it or
                // join it from a checkpoint.
                let why = format!("batch leaves a document that cannot be saved ({why})");
                self.rebuild_editor();
                if self.keep_last_good() {
                    return Err(why);
                }
                // The document was like that before, through a batch that
                // was not looked at, and this one is not to blame.
                self.editor.collab_receive(batch.clone(), false, &[]);
            }
            self.whole = broken.is_none();
        }
        Ok(())
    }

    /// Returns whether the document can be saved as it is.
    fn keep_last_good(&mut self) -> bool {
        let version = self.version();
        if !self.last_good.as_ref().is_some_and(|good| good.version == version) {
            let hash = self.doc_hash();
            self.last_good = self.snapshot().map(|snapshot| Checkpoint { version, hash, snapshot });
        }
        self.last_good.is_some()
    }

    fn rebuild_editor(&mut self) {
        let mut known = self.last_good.iter().chain(&self.seed.checkpoint);
        let from_checkpoint = known.find_map(|cp| Some((checkpoint_editor(cp).ok()?, cp.version)));
        let (mut editor, version) = from_checkpoint.unwrap_or_else(|| {
            let mut editor = Editor::new();
            editor.load(&self.seed.text, self.seed.author);
            (editor, 0)
        });
        // They are in memory from the checkpoint on. Should that not load and
        // the file not be readable either, there is no document to go on with,
        // and the next to join opens it anew.
        let batches = self.changes_since(version).expect("the log can be read");
        for batch in batches {
            #[cfg(test)]
            REPLAYED.with(|r| r.set(r.get() + 1));
            editor.collab_receive(batch, false, &[]);
        }
        self.editor = editor;
    }
}

fn checkpoint_editor(cp: &Checkpoint) -> Result<Editor, String> {
    let mut editor = Editor::new();
    editor
        .load_snapshot(&cp.snapshot)
        .map_err(|e| e.to_string())?;
    let hash = format!("{:016x}", editor.doc_hash());
    if hash != cp.hash {
        return Err(format!("it loads as {hash}, not {}", cp.hash));
    }
    Ok(editor)
}

/// Whether `step` changes blocks or what is known of them: tokens, kinds and
/// attributes, which is all that a table's shape is made of.
fn shapes(step: &Step) -> bool {
    use treapwriter_core::Section;
    let token = |text: &str| text.contains(['\u{FDD0}', '\u{FDD1}']);
    match step {
        Step::Replace(cs) => cs.sections.iter().any(|s| match s {
            Section::Retain(_) => false,
            Section::Replace {
                insert, deleted, ..
            } => token(insert) || token(deleted),
        }),
        Step::Block { .. } | Step::BlockAttr { .. } => true,
        Step::Mark { .. } | Step::MarkAttr { .. } => false,
    }
}

/// Above this many steps a batch is looked at whole, which costs less than
/// following each of its letters through the steps after it.
const FOLLOWED: usize = 64;

/// Whether `steps` put text right behind a token of `after`, the document
/// they left, or at its very start. Letters there may be in a table but in
/// no cell, or outside every block, and neither can be saved. The first
/// letter of a line is there too, which costs one look for each line.
fn at_an_edge(after: &Editor, steps: &[Step]) -> bool {
    use treapwriter_core::Section;
    if steps.len() > FOLLOWED {
        return true;
    }
    let token = |pos: usize| after.text(pos - 1, pos).contains(['\u{FDD0}', '\u{FDD1}']);
    steps.iter().enumerate().any(|(i, step)| {
        let Step::Replace(cs) = step else {
            return false;
        };
        let mut at = 0;
        cs.sections.iter().any(|s| match s {
            Section::Retain(n) => {
                at += n;
                false
            }
            Section::Replace { ins_len_u16, .. } => {
                // Where it is once the later steps have moved it. A later
                // insert at the same place is followed on its own.
                let pos = steps[i + 1..].iter().fold(at, |pos, later| match later {
                    Step::Replace(cs) => cs.map_pos(pos, Assoc::Before),
                    _ => pos,
                });
                at += ins_len_u16;
                *ins_len_u16 > 0 && (pos == 0 || token(pos))
            }
        })
    })
}

/// Cheap structural checks that catch most malformed steps before the core
/// sees them: every `Replace` must span exactly the current length, and mark
/// and block steps must point inside the document.
fn precheck(mut len: usize, steps: &[Step]) -> Result<(), String> {
    use treapwriter_core::Section;
    for (i, step) in steps.iter().enumerate() {
        match step {
            Step::Replace(cs) => {
                let mut before: usize = 0;
                let mut after: usize = 0;
                for s in &cs.sections {
                    let (b, a) = match s {
                        Section::Retain(n) => (*n, *n),
                        // Span lists are not checked: inverted (undo) steps
                        // legitimately carry empty or partial spans, which the
                        // core normalizes on apply.
                        Section::Replace {
                            ins_len_u16,
                            del_len_u16,
                            ..
                        } => (*del_len_u16, *ins_len_u16),
                    };
                    before = before.checked_add(b).ok_or("length overflow")?;
                    after = after.checked_add(a).ok_or("length overflow")?;
                }
                if before != len {
                    return Err(format!(
                        "step {i}: spans {before} units, document has {len}"
                    ));
                }
                len = after;
            }
            Step::Mark { from, to, mark, .. } => {
                if from > to || *to > len {
                    return Err(format!(
                        "step {i}: mark range {from}..{to} outside 0..{len}"
                    ));
                }
                if mark.count_ones() != 1 {
                    return Err(format!("step {i}: mark {mark} is not a single bit"));
                }
            }
            Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => {
                if *open_pos >= len {
                    return Err(format!("step {i}: block at {open_pos} outside 0..{len}"));
                }
            }
            Step::MarkAttr { from, to, .. } => {
                if from > to || *to > len {
                    return Err(format!(
                        "step {i}: mark range {from}..{to} outside 0..{len}"
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Move a presence forward through an accepted batch. Assoc::After matches
/// how the core maps carets in `collab_receive`, so a peer's caret ends up
/// after text that peer just typed.
pub fn map_presence(p: &mut PeerPresence, batch: &BatchMsg) {
    if p.version != batch.from {
        return;
    }
    let map = |pos: u64, assoc: Assoc| {
        let mut pos = clamp_usize(pos);
        for step in &batch.batch.changes {
            if let Step::Replace(cs) = step {
                pos = cs.map_pos(pos, assoc);
            }
        }
        pos as u64
    };
    let mut back = p.back.unwrap_or_default();
    for (pos, back) in [&mut p.anchor, &mut p.head].into_iter().zip(&mut back) {
        let after = map(*pos, Assoc::After);
        let text = after.saturating_sub(map(*pos, Assoc::Before));
        *pos = after;
        if batch.batch.author == p.author && text >= *back {
            *pos -= std::mem::take(back);
        }
    }
    p.back = (back != [0, 0]).then_some(back);
    p.version = batch.version;
}

fn clamp_usize(v: u64) -> usize {
    usize::try_from(v).unwrap_or(usize::MAX)
}

// Batches of the log applied again to rebuild an editor.
#[cfg(test)]
thread_local!(static REPLAYED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) });

#[cfg(test)]
mod tests {
    use super::*;

    fn insert(len: usize, at: usize, insert: &str) -> Vec<Step> {
        let step = serde_json::json!({ "replace": { "sections": [
            { "retain": at },
            { "replace": { "insert": insert, "deleted": "", "deletedSpans": [] } },
            { "retain": len - at },
        ] } });
        serde_json::from_value(serde_json::json!([step])).unwrap()
    }

    /// `whole` is what the last look found. Were a batch ever to slip past
    /// that look, every Enter after it would be refused, from everyone and
    /// for good, for a fault that was in the document before.
    #[test]
    fn a_batch_is_not_blamed_for_a_document_that_had_no_snapshot_before_it() {
        let seed = Seed {
            text: "alpha\nbeta".into(),
            author: 0,
            checkpoint: None,
        };
        let mut doc = DocCore::new(seed);
        let half = Batch {
            author: 9,
            changes: insert(doc.len(), 2, "\u{FDD1}"),
        };
        doc.apply(&half, false).unwrap();
        doc.log("old", 0, half);
        assert!(doc.snapshot().is_none());
        doc.whole = true;

        let split = insert(doc.len(), 5, "\u{FDD1}\u{FDD0}");
        let taken = doc.submit("good", 1, doc.version(), split);
        assert!(matches!(taken, SubmitOutcome::Accepted(_)));
        assert_eq!(doc.version(), 2);
        // And the look is not paid for again with each batch after it.
        assert!(!doc.whole);
    }

    /// One who sends a batch that is refused may well send more, and everyone
    /// else in the document waits for each.
    #[test]
    fn refusing_a_batch_again_does_not_apply_the_whole_log_again() {
        let seed = Seed {
            text: "alpha\nbeta".into(),
            author: 0,
            checkpoint: None,
        };
        let mut doc = DocCore::new(seed);
        let mut replayed = Vec::new();
        for typed in [50, 3, 0] {
            for _ in 0..typed {
                let key = insert(doc.len(), 2, "x");
                assert!(matches!(doc.submit("good", 1, doc.version(), key), SubmitOutcome::Accepted(_)));
            }
            let hash = doc.doc_hash();
            let outside = insert(doc.len(), 0, "x");
            REPLAYED.with(|r| r.set(0));
            let refused = doc.submit("bad", 2, doc.version(), outside);
            assert!(matches!(refused, SubmitOutcome::Rejected(_)));
            assert_eq!(doc.doc_hash(), hash);
            replayed.push(REPLAYED.with(|r| r.get()));
        }
        assert_eq!(replayed, [50, 3, 0]);
    }
}
