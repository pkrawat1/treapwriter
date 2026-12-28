//! Append-only JSON Lines log per document, for restart recovery.
//!
//! Line 1 is a header naming the epoch and seed; every later line is one
//! accepted batch or comment op with the id of the client that sent it.
//! Replaying the file rebuilds the exact `CollabServer` log, so reconnecting
//! clients that kept their epoch only catch up instead of reloading.
//!
//! A crash mid-append leaves at most one torn last line, which loading cuts
//! off. That drops nothing anyone has seen: the server broadcasts a batch
//! after the append returns. A damaged line with intact ones after it is not
//! a torn write, and the file is refused rather than cut there.
//!
//! Beside the log, `<id>.checkpoint.json` holds the document at one version
//! of it, so that opening a long log need not apply every keystroke again.
//! The log stays whole and is the authority: a checkpoint that is missing,
//! damaged or ahead of it costs time, not text.

use crate::protocol::{Checkpoint, Seed};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use treapwriter_core::Batch;

/// A log of batches alone, which is how every log starts.
const BATCHES: u32 = 1;
/// A log that holds comment ops too. A build that knows only batches would
/// take the first of them for a torn line and cut the log there, so the
/// header says 2 from then on and such a build refuses the file.
const BATCHES_AND_COMMENTS: u32 = 2;
/// What the header starts with, up to the format digit.
const FORMAT_PREFIX: &str = "{\"treapwriterLog\":";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    treapwriter_log: u32,
    epoch: String,
    seed: Seed,
}

#[derive(Serialize)]
pub struct Record {
    pub client: String,
    pub batch: Batch,
}

#[derive(Serialize)]
pub struct CommentRecord {
    pub client: String,
    pub n: u64,
    pub comment: Value,
}

/// Either kind of record. An untagged enum would say it better, but serde
/// reads those through a buffer, which shows on a log of 100,000 batches.
#[derive(Deserialize)]
struct Line {
    client: String,
    batch: Option<Batch>,
    #[serde(default)]
    n: u64,
    comment: Option<Value>,
}

#[derive(Serialize)]
struct CheckpointOut<'a> {
    epoch: &'a str,
    checkpoint: &'a Checkpoint,
}

#[derive(Deserialize)]
struct CheckpointIn {
    epoch: String,
    checkpoint: Checkpoint,
}

/// The digest of a log one line longer than the one `prev` is of. FNV-1a: it
/// tells two histories of one document apart, not an attacker from a client.
pub fn digest(prev: u64, line: &[u8]) -> u64 {
    line.iter()
        .fold(prev, |h, b| (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3))
}

/// The digest of a log that has only its header.
pub const EMPTY_DIGEST: u64 = 0xcbf2_9ce4_8422_2325;

/// One batch of a log that was opened.
pub struct Logged {
    pub client: String,
    /// How many steps it has.
    pub steps: u64,
    /// Where in the file its line starts, and the bytes that takes.
    pub at: u64,
    pub bytes: usize,
    /// `None` for one the checkpoint has already.
    pub batch: Option<Batch>,
}

pub struct Loaded {
    pub epoch: String,
    pub seed: Seed,
    /// The digest after each line, batches and comments alike.
    pub digests: Vec<u64>,
    pub records: Vec<Logged>,
    pub comments: Vec<CommentRecord>,
    pub checkpoint: Option<Checkpoint>,
}

pub struct LogFile {
    file: File,
    path: PathBuf,
    sync: bool,
    /// What the header says, and what the lines still to write need it to.
    format: u32,
    needs: u32,
    /// Where the intact lines end, and whether part of one follows them.
    end: u64,
    torn: bool,
    /// Lines not yet written. Those a failed write leaves here go in front of
    /// the next, since the batches after them do not apply without them.
    unwritten: Vec<u8>,
}

fn bad_data(path: &Path, why: impl std::fmt::Display) -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        format!("{}: {why}", path.display()),
    )
}

impl LogFile {
    pub fn path_for(dir: &Path, doc: &str) -> PathBuf {
        dir.join(format!("{doc}.jsonl"))
    }

    fn checkpoint_path(log: &Path) -> PathBuf {
        log.with_extension("checkpoint.json")
    }

    /// Create a fresh log with its header. Fails if the file already exists,
    /// so a race or a bad header never overwrites history.
    pub fn create(path: &Path, epoch: &str, seed: &Seed, sync: bool) -> io::Result<LogFile> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut file = OpenOptions::new()
            .append(true)
            .create_new(true)
            .open(path)?;
        let header = Header {
            treapwriter_log: BATCHES,
            epoch: epoch.to_string(),
            seed: seed.clone(),
        };
        let mut line = serde_json::to_string(&header).map_err(io::Error::other)?;
        line.push('\n');
        file.write_all(line.as_bytes())?;
        file.sync_all()?;
        Ok(LogFile {
            file,
            path: path.to_path_buf(),
            sync,
            format: BATCHES,
            needs: BATCHES,
            end: line.len() as u64,
            torn: false,
            unwritten: Vec::new(),
        })
    }

    /// Open an existing log and read every intact record. With
    /// `use_checkpoint`, batches the checkpoint has are checked and not kept:
    /// all of a long log at once takes many times the memory of its document.
    pub fn open(path: &Path, sync: bool, use_checkpoint: bool) -> io::Result<(LogFile, Loaded)> {
        let reader = BufReader::new(File::open(path)?);
        let mut offset: u64 = 0;
        let mut end: u64 = 0;
        let mut header: Option<Header> = None;
        let mut records = Vec::new();
        let mut comments = Vec::new();
        let mut digests = Vec::new();
        let mut damaged: Option<usize> = None;
        let mut checkpoint: Option<Checkpoint> = None;
        let mut version = 0;
        for (i, line) in reader.split(b'\n').enumerate() {
            let line = line?;
            let at = offset;
            offset += line.len() as u64 + 1;
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            if let Some(line) = damaged {
                return Err(bad_data(path, format!("line {line} is damaged")));
            }
            if header.is_none() {
                let h: Header = serde_json::from_slice(&line)
                    .map_err(|e| bad_data(path, format!("bad header: {e}")))?;
                if !(BATCHES..=BATCHES_AND_COMMENTS).contains(&h.treapwriter_log) {
                    let why = format!("unsupported log format {}", h.treapwriter_log);
                    return Err(bad_data(path, why));
                }
                if use_checkpoint {
                    checkpoint = Self::read_checkpoint(path, &h.epoch);
                }
                header = Some(h);
            } else {
                match serde_json::from_slice(&line) {
                    Ok(Line {
                        client,
                        batch: Some(batch),
                        ..
                    }) => {
                        let steps = batch.len() as u64;
                        let had = checkpoint.as_ref().is_some_and(|cp| version < cp.version);
                        version += steps;
                        records.push(Logged {
                            client,
                            steps,
                            at,
                            bytes: line.len(),
                            batch: (!had).then_some(batch),
                        });
                    }
                    Ok(Line {
                        client,
                        n,
                        comment: Some(comment),
                        ..
                    }) => comments.push(CommentRecord { client, n, comment }),
                    _ => {
                        damaged = Some(i + 1);
                        continue;
                    }
                }
                let last = digests.last().copied().unwrap_or(EMPTY_DIGEST);
                digests.push(digest(last, &line));
            }
            end = offset;
        }
        let header = header.ok_or_else(|| bad_data(path, "empty log"))?;
        let mut file = OpenOptions::new().append(true).open(path)?;
        let len = file.metadata()?.len();
        if end < len && damaged.is_some() {
            eprintln!(
                "treapwriter-server: {} has {} torn trailing bytes; truncating",
                path.display(),
                len - end
            );
            file.set_len(end)?;
        } else if end > len {
            // Only the line break of the last record is missing.
            file.write_all(b"\n")?;
        }
        let end = file.metadata()?.len();
        Ok((
            LogFile {
                file,
                path: path.to_path_buf(),
                sync,
                format: header.treapwriter_log,
                needs: header.treapwriter_log,
                end,
                torn: false,
                unwritten: Vec::new(),
            },
            Loaded {
                epoch: header.epoch,
                seed: header.seed,
                digests,
                records,
                comments,
                checkpoint,
            },
        ))
    }

    /// Where the next line will start. A failed write does not move it, as
    /// what is unwritten goes in first.
    pub fn next_at(&self) -> u64 {
        self.end + self.unwritten.len() as u64
    }

    /// Whether the file has every line.
    pub fn is_whole(&self) -> bool {
        self.unwritten.is_empty()
    }

    /// The batches in the lines from `from` up to `to`, both line starts.
    pub fn read(&self, from: u64, to: u64) -> io::Result<Vec<Batch>> {
        let mut file = File::open(&self.path)?;
        file.seek(SeekFrom::Start(from))?;
        let mut batches = Vec::new();
        for line in BufReader::new(io::Read::take(file, to - from)).split(b'\n') {
            let line: Line =
                serde_json::from_slice(&line?).map_err(|e| bad_data(&self.path, e))?;
            batches.extend(line.batch);
        }
        Ok(batches)
    }

    /// Append one batch, given as the JSON of its [`Record`].
    pub fn append(&mut self, line: &[u8]) -> io::Result<()> {
        self.unwritten.extend_from_slice(line);
        self.unwritten.push(b'\n');
        self.flush()
    }

    pub fn append_comment(&mut self, record: &CommentRecord) -> io::Result<()> {
        self.needs = BATCHES_AND_COMMENTS;
        self.append(&serde_json::to_vec(record)?)
    }

    fn flush(&mut self) -> io::Result<()> {
        if self.format < self.needs {
            self.set_format(self.needs)?;
        }
        if self.torn {
            self.file.set_len(self.end)?;
        }
        // One write for all of it keeps a crash to one torn line at the end.
        self.torn = true;
        self.file.write_all(&self.unwritten)?;
        self.torn = false;
        self.end += self.unwritten.len() as u64;
        self.unwritten.clear();
        if self.sync {
            self.file.sync_data()?;
        }
        Ok(())
    }

    /// Rewrites the one digit in place, so there is no moment at which a
    /// crash leaves the header torn.
    fn set_format(&mut self, format: u32) -> io::Result<()> {
        // An append handle writes at the end wherever it was sought to.
        let mut file = OpenOptions::new().read(true).write(true).open(&self.path)?;
        let mut start = vec![0; FORMAT_PREFIX.len()];
        io::Read::read_exact(&mut file, &mut start)?;
        if start != FORMAT_PREFIX.as_bytes() {
            return Err(bad_data(&self.path, "header is not one this server wrote"));
        }
        file.seek(SeekFrom::Start(FORMAT_PREFIX.len() as u64))?;
        file.write_all(format.to_string().as_bytes())?;
        file.sync_all()?;
        self.format = format;
        Ok(())
    }

    /// Put `checkpoint` in place of the last one. The log is synced first, so
    /// that a power cut cannot leave a checkpoint ahead of it.
    pub fn write_checkpoint(&mut self, epoch: &str, checkpoint: &Checkpoint) -> io::Result<()> {
        if !self.unwritten.is_empty() {
            return Err(io::Error::other("the log is behind"));
        }
        self.file.sync_data()?;
        let path = Self::checkpoint_path(&self.path);
        let tmp = path.with_extension("json.tmp");
        let json = serde_json::to_vec(&CheckpointOut { epoch, checkpoint })?;
        let mut out = File::create(&tmp)?;
        out.write_all(&json)?;
        out.sync_all()?;
        std::fs::rename(&tmp, &path)
    }

    fn read_checkpoint(log: &Path, epoch: &str) -> Option<Checkpoint> {
        let path = Self::checkpoint_path(log);
        let json = std::fs::read(&path).ok()?;
        match serde_json::from_slice::<CheckpointIn>(&json) {
            Ok(f) if f.epoch == epoch => Some(f.checkpoint),
            Ok(_) => None,
            Err(e) => {
                eprintln!(
                    "treapwriter-server: {} is unreadable, replaying the whole log: {e}",
                    path.display()
                );
                None
            }
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seed() -> Seed {
        Seed {
            text: "seed".into(),
            author: 0,
            checkpoint: None,
        }
    }

    fn batch(author: u16) -> Vec<u8> {
        let batch = Batch {
            author,
            changes: Vec::new(),
        };
        let client = "c".to_string();
        serde_json::to_vec(&Record { client, batch }).unwrap()
    }

    fn comment(n: u64) -> CommentRecord {
        CommentRecord {
            client: "c".into(),
            n,
            comment: serde_json::json!({ "op": "delete", "id": "t", "value": true }),
        }
    }

    fn temp_log(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("treapwriter-store-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        LogFile::path_for(&dir, "d")
    }

    fn authors(loaded: &Loaded) -> Vec<u16> {
        loaded.records.iter().map(|r| r.batch.as_ref().unwrap().author).collect()
    }

    #[test]
    fn a_failed_write_goes_in_front_of_the_next_one() {
        let path = temp_log("retry");
        let mut log = LogFile::create(&path, "e", &seed(), false).unwrap();
        log.append(&batch(1)).unwrap();
        // A handle that cannot write stands in for a full disk, and half a
        // line for what such a disk leaves behind.
        let good = std::mem::replace(&mut log.file, File::open(&path).unwrap());
        assert!(log.append(&batch(2)).is_err());
        assert!(log.append_comment(&comment(1)).is_err());
        log.file = good;
        log.file.write_all(b"{\"client\":\"c\",\"ba").unwrap();
        log.append(&batch(3)).unwrap();
        log.append(&batch(4)).unwrap();
        let (_, loaded) = LogFile::open(&path, false, true).unwrap();
        assert_eq!(authors(&loaded), [1, 2, 3, 4]);
        assert_eq!(loaded.comments.len(), 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_torn_line_is_cut_and_a_damaged_one_is_not() {
        let path = temp_log("torn");
        let mut log = LogFile::create(&path, "e", &seed(), false).unwrap();
        log.append(&batch(1)).unwrap();
        log.append(&batch(2)).unwrap();
        drop(log);
        let whole = std::fs::read(&path).unwrap();
        for cut in 1..batch(2).len() + 2 {
            std::fs::write(&path, &whole[..whole.len() - cut]).unwrap();
            let (mut log, loaded) = LogFile::open(&path, false, true).unwrap();
            // Losing only the line break loses nothing.
            let kept: &[u16] = if cut == 1 { &[1, 2] } else { &[1] };
            assert_eq!(authors(&loaded), kept, "cut {cut}");
            log.append(&batch(3)).unwrap();
            let (_, loaded) = LogFile::open(&path, false, true).unwrap();
            assert_eq!(authors(&loaded), [kept, &[3]].concat(), "cut {cut}");
        }

        let mut lines: Vec<&[u8]> = whole.split_inclusive(|b| *b == b'\n').collect();
        lines[1] = b"{\"client\":\n";
        let damaged = lines.concat();
        std::fs::write(&path, &damaged).unwrap();
        let err = LogFile::open(&path, false, true).err().expect("refused");
        assert!(err.to_string().contains("line 2 is damaged"), "{err}");
        assert_eq!(std::fs::read(&path).unwrap(), damaged, "left as it was");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn the_header_says_so_once_a_log_holds_comments() {
        let path = temp_log("format");
        let mut log = LogFile::create(&path, "e", &seed(), false).unwrap();
        log.append(&batch(1)).unwrap();
        let start = |path: &Path| std::fs::read_to_string(path).unwrap()[..20].to_string();
        assert_eq!(start(&path), "{\"treapwriterLog\":1,");
        log.append_comment(&comment(1)).unwrap();
        assert_eq!(start(&path), "{\"treapwriterLog\":2,");
        let (mut log, _) = LogFile::open(&path, false, true).unwrap();
        log.append_comment(&comment(2)).unwrap();
        let (_, loaded) = LogFile::open(&path, false, true).unwrap();
        assert_eq!((loaded.epoch.as_str(), &loaded.seed), ("e", &seed()));
        assert_eq!(authors(&loaded), [1]);
        assert_eq!(
            loaded.comments.iter().map(|c| c.n).collect::<Vec<_>>(),
            [1, 2]
        );
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
