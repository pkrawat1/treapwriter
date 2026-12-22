//! One hosted document: the `CollabServer` authority plus a server-side
//! `Editor` that applies every accepted batch.
//!
//! The editor is the validator. A batch is applied to it before the authority
//! accepts it, so a batch that the core cannot apply (and that would likely
//! panic every client too) is rejected instead of broadcast. It also gives the
//! server a document hash and text to compare clients against.

use crate::protocol::{BatchMsg, PeerPresence, Seed};
use crate::store::{LogFile, Record};
use std::io;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use wordgard_core::{Assoc, AuthorId, Batch, CollabServer, Editor, Step};

/// Upper bound on steps per submit, which only bounds abuse. Refusing an
/// honest submit loses its author's work, and those get large: every key
/// typed offline is a step, and so is every row and cell of a new table.
pub const MAX_STEPS: usize = 1_000_000;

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
    seed: Seed,
    server: CollabServer,
    editor: Editor,
    /// Parallel to the authority's log: where each batch starts and who sent
    /// it, so catch-up can tell a reconnecting client which batches are its own.
    entries: Vec<Entry>,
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
            seed,
            server: CollabServer::new(),
            editor,
            entries: Vec::new(),
            store: None,
        }
    }

    /// Open `<dir>/<id>.jsonl` if it exists (replaying it), else create it
    /// with `seed`.
    pub fn open_or_create(dir: &Path, id: &str, seed: Seed, sync: bool) -> io::Result<DocCore> {
        let path = LogFile::path_for(dir, id);
        if path.exists() {
            let (file, loaded) = LogFile::open(&path, sync)?;
            let mut doc = DocCore::with_epoch(loaded.epoch, loaded.seed);
            for (i, r) in loaded.records.into_iter().enumerate() {
                let version = doc.server.version();
                if let SubmitOutcome::Rejected(why) = doc.accept(&r.client, version, r.batch) {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("{}: record {} does not apply: {why}", path.display(), i + 1),
                    ));
                }
            }
            doc.store = Some(file);
            Ok(doc)
        } else {
            let mut doc = DocCore::new(seed);
            doc.store = Some(LogFile::create(&path, &doc.epoch, &doc.seed, sync)?);
            Ok(doc)
        }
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
        let outcome = self.accept(
            client,
            version,
            Batch {
                author,
                changes: steps,
            },
        );
        if let SubmitOutcome::Accepted(msg) = &outcome {
            if let Some(store) = &mut self.store {
                let record = Record {
                    client: client.to_string(),
                    batch: msg.batch.clone(),
                };
                if let Err(e) = store.append(&record) {
                    // The batch is live in memory and will be broadcast; losing
                    // it on restart is the lesser failure than stalling editing.
                    eprintln!(
                        "wordgard-server: append to {} failed: {e}",
                        store.path().display()
                    );
                }
            }
        }
        outcome
    }

    fn accept(&mut self, client: &str, version: u64, batch: Batch) -> SubmitOutcome {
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
        let from = version;
        match self.server.try_receive(version, batch.clone()) {
            Ok(new_version) => {
                self.entries.push(Entry {
                    from,
                    client: client.to_string(),
                });
                SubmitOutcome::Accepted(BatchMsg {
                    from,
                    version: new_version,
                    own: true,
                    batch,
                })
            }
            Err(current) => {
                // Unreachable while callers check the version first; keep the
                // editor consistent with the authority if it ever happens.
                self.rebuild_editor();
                SubmitOutcome::Stale { version: current }
            }
        }
    }

    fn rebuild_editor(&mut self) {
        let mut editor = Editor::new();
        editor.load(&self.seed.text, self.seed.author);
        for batch in self.server.changes_since(0) {
            editor.collab_receive(batch, false, &[]);
        }
        self.editor = editor;
    }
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
    for step in &batch.batch.changes {
        if let Step::Replace(cs) = step {
            p.anchor = cs.map_pos(clamp_usize(p.anchor), Assoc::After) as u64;
            p.head = cs.map_pos(clamp_usize(p.head), Assoc::After) as u64;
        }
    }
    p.version = batch.version;
}

fn clamp_usize(v: u64) -> usize {
    usize::try_from(v).unwrap_or(usize::MAX)
}
