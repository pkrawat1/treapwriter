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
use wordgard_core::{Assoc, AuthorId, Batch, CollabServer, Editor, Snapshot, Step};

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

struct Entry {
    from: u64,
    client: String,
}

pub struct DocCore {
    epoch: String,
    /// Holds the latest checkpoint, if there is one yet.
    seed: Seed,
    server: CollabServer,
    editor: Editor,
    /// Whether the document could be saved as a snapshot after the last batch
    /// that might have changed that.
    whole: bool,
    /// Parallel to the authority's log: where each batch starts and who sent
    /// it, so catch-up can tell a reconnecting client which batches are its own.
    entries: Vec<Entry>,
    comments: Vec<CommentMsg>,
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
            whole: true,
            entries: Vec::new(),
            comments: Vec::new(),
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
        let (file, mut loaded) = LogFile::open(&path, sync)?;
        let bad = |why| io::Error::new(io::ErrorKind::InvalidData, why);
        let mut doc = match loaded.checkpoint.take() {
            Some(cp) => DocCore::replay(&loaded, Some(cp)).or_else(|why| {
                eprintln!(
                    "wordgard-server: checkpoint of {} left aside: {why}",
                    path.display()
                );
                DocCore::replay(&loaded, None)
            }),
            None => DocCore::replay(&loaded, None),
        }
        .map_err(|why| bad(format!("{}: {why}", path.display())))?;
        doc.digests = std::mem::take(&mut loaded.digests);
        for c in loaded.comments {
            doc.push_comment(c);
        }
        doc.store = Some(file);
        // A log from before there were checkpoints gets its first one here.
        doc.checkpoint_if_due();
        Ok(doc)
    }

    /// The document `loaded` describes, applying only the batches after
    /// `checkpoint`.
    fn replay(loaded: &Loaded, checkpoint: Option<Checkpoint>) -> Result<DocCore, String> {
        let mut doc = DocCore::with_epoch(loaded.epoch.clone(), loaded.seed.clone());
        let mut skip = 0;
        if let Some(cp) = checkpoint {
            let mut version = 0;
            while version < cp.version {
                let Some((r, _)) = loaded.records.get(skip) else {
                    break;
                };
                version += r.batch.len() as u64;
                doc.log(&r.client, r.batch.clone());
                skip += 1;
            }
            if version != cp.version {
                return Err(format!("the log has no version {}", cp.version));
            }
            let size = serde_json::to_vec(&cp).map_or(0, |json| json.len());
            doc.tail_limit = CHECKPOINT_BYTES.max(size);
            doc.editor = checkpoint_editor(&cp)?;
            doc.seed.checkpoint = Some(cp);
        }
        for (i, (r, bytes)) in loaded.records.iter().enumerate().skip(skip) {
            let version = doc.version();
            let batch = r.batch.clone();
            if let SubmitOutcome::Rejected(why) = doc.accept(&r.client, version, batch, false) {
                return Err(format!("record {} does not apply: {why}", i + 1));
            }
            doc.tail += bytes;
        }
        // Once for the whole log: after each batch it would cost the document
        // as often as it has batches.
        doc.whole = doc.editor.snapshot().is_ok();
        Ok(doc)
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
    pub fn batches_since(&self, version: u64, client: &str) -> Vec<BatchMsg> {
        let start = self.entries.partition_point(|e| e.from < version);
        let batches = self.server.changes_since(version);
        self.entries[start..]
            .iter()
            .zip(batches)
            .map(|(e, batch)| BatchMsg {
                from: e.from,
                version: e.from + batch.len() as u64,
                own: e.client == client,
                batch,
            })
            .collect()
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
        let batch = Batch {
            author,
            changes: steps,
        };
        let outcome = self.accept(client, version, batch, true);
        if let SubmitOutcome::Accepted(msg) = &outcome {
            let line = serde_json::to_vec(&Record {
                client: client.to_string(),
                batch: msg.batch.clone(),
            });
            // Steps are plain data, so they always encode.
            let line = line.unwrap_or_default();
            self.tail += line.len();
            self.note(&line);
            // On failure the batch is live in memory and will be broadcast:
            // stalling the editing would be worse. The store keeps the line
            // and tries again with the next one.
            self.persist("append to", |store| store.append(&line));
            self.checkpoint_if_due();
        }
        outcome
    }

    fn persist(&mut self, what: &str, write: impl FnOnce(&mut LogFile) -> io::Result<()>) {
        if let Some(store) = &mut self.store {
            if let Err(e) = write(store) {
                eprintln!(
                    "wordgard-server: {what} {} failed: {e}",
                    store.path().display()
                );
            }
        }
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
        self.persist("checkpoint of", |store| store.write_checkpoint(&epoch, &cp));
        self.seed.checkpoint = Some(cp);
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

    fn log(&mut self, client: &str, batch: Batch) -> u64 {
        self.entries.push(Entry {
            from: self.server.version,
            client: client.to_string(),
        });
        // Every caller has checked the version, so this cannot be refused.
        let _ = self.server.try_receive(self.server.version, batch);
        self.server.version
    }

    /// `live` refuses a batch that takes the document's snapshot away. A batch
    /// in the log was taken before, and everyone has it, so opening the log
    /// takes it again.
    fn accept(&mut self, client: &str, version: u64, batch: Batch, live: bool) -> SubmitOutcome {
        if let Err(why) = precheck(self.editor.len(), &batch.changes) {
            return SubmitOutcome::Rejected(why);
        }
        let applied = catch_unwind(AssertUnwindSafe(|| {
            self.editor.try_collab_receive(batch.clone(), false, &[])
        }));
        if let Ok(Err(why)) = &applied {
            return SubmitOutcome::Rejected(why.to_string());
        }
        if applied.is_err() {
            // The editor may be half-updated; rebuild it from the log, which
            // still excludes this batch.
            self.rebuild_editor();
            return SubmitOutcome::Rejected("batch does not apply to the document".into());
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
                if self.editor.snapshot().is_ok() {
                    return SubmitOutcome::Rejected(why);
                }
                // The document was like that before, through a batch that
                // was not looked at, and this one is not to blame.
                self.editor.collab_receive(batch.clone(), false, &[]);
            }
            self.whole = broken.is_none();
        }
        SubmitOutcome::Accepted(BatchMsg {
            from: version,
            version: self.log(client, batch.clone()),
            own: true,
            batch,
        })
    }

    fn rebuild_editor(&mut self) {
        let from_checkpoint = self
            .seed
            .checkpoint
            .as_ref()
            .and_then(|cp| Some((checkpoint_editor(cp).ok()?, cp.version)));
        let (mut editor, version) = from_checkpoint.unwrap_or_else(|| {
            let mut editor = Editor::new();
            editor.load(&self.seed.text, self.seed.author);
            (editor, 0)
        });
        for batch in self.server.changes_since(version) {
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
    use wordgard_core::Section;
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
    use wordgard_core::Section;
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
    use wordgard_core::Section;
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
        let taken = doc.accept("old", 0, half, false);
        assert!(matches!(taken, SubmitOutcome::Accepted(_)));
        assert!(doc.snapshot().is_none());
        doc.whole = true;

        let split = insert(doc.len(), 5, "\u{FDD1}\u{FDD0}");
        let taken = doc.submit("good", 1, doc.version(), split);
        assert!(matches!(taken, SubmitOutcome::Accepted(_)));
        assert_eq!(doc.version(), 2);
        // And the look is not paid for again with each batch after it.
        assert!(!doc.whole);
    }
}
