//! Append-only JSON Lines log per document, for restart recovery.
//!
//! Line 1 is a header naming the epoch and seed; every later line is one
//! accepted batch with the id of the client that submitted it. Replaying the
//! file rebuilds the exact `CollabServer` log, so reconnecting clients that
//! kept their epoch only catch up instead of reloading.
//!
//! A crash mid-append leaves at most one torn last line. Loading stops at the
//! first line that fails to parse and truncates the file there, which drops
//! only that unacknowledged batch: the server broadcasts a batch after the
//! append returns, so no client has seen it.

use crate::protocol::Seed;
use serde::{Deserialize, Serialize};
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use wordgard_core::Batch;

const FORMAT: u32 = 1;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    wordgard_log: u32,
    epoch: String,
    seed: Seed,
}

#[derive(Serialize, Deserialize)]
pub struct Record {
    pub client: String,
    pub batch: Batch,
}

pub struct Loaded {
    pub epoch: String,
    pub seed: Seed,
    pub records: Vec<Record>,
}

pub struct LogFile {
    file: File,
    path: PathBuf,
    sync: bool,
}

impl LogFile {
    pub fn path_for(dir: &Path, doc: &str) -> PathBuf {
        dir.join(format!("{doc}.jsonl"))
    }

    /// Create a fresh log with its header. Fails if the file already exists,
    /// so a race or a bad header never overwrites history.
    pub fn create(path: &Path, epoch: &str, seed: &Seed, sync: bool) -> io::Result<LogFile> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
        let header = Header {
            wordgard_log: FORMAT,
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
        })
    }

    /// Open an existing log and read every intact record.
    pub fn open(path: &Path, sync: bool) -> io::Result<(LogFile, Loaded)> {
        let reader = BufReader::new(File::open(path)?);
        let mut offset: u64 = 0;
        let mut good_end: u64 = 0;
        let mut header: Option<Header> = None;
        let mut records = Vec::new();
        for line in reader.split(b'\n') {
            let line = line?;
            let line_end = offset + line.len() as u64 + 1;
            offset = line_end;
            if line.iter().all(u8::is_ascii_whitespace) {
                good_end = line_end;
                continue;
            }
            if header.is_none() {
                let h: Header = serde_json::from_slice(&line).map_err(|e| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("{}: bad header: {e}", path.display()),
                    )
                })?;
                if h.wordgard_log != FORMAT {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "{}: unsupported log format {}",
                            path.display(),
                            h.wordgard_log
                        ),
                    ));
                }
                header = Some(h);
                good_end = line_end;
                continue;
            }
            match serde_json::from_slice::<Record>(&line) {
                Ok(r) => {
                    records.push(r);
                    good_end = line_end;
                }
                Err(_) => break,
            }
        }
        let header = header.ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("{}: empty log", path.display()),
            )
        })?;
        let file = OpenOptions::new().append(true).open(path)?;
        let len = file.metadata()?.len();
        if good_end < len {
            eprintln!(
                "wordgard-server: {} has {} torn trailing bytes; truncating",
                path.display(),
                len - good_end
            );
            file.set_len(good_end)?;
        }
        Ok((
            LogFile {
                file,
                path: path.to_path_buf(),
                sync,
            },
            Loaded {
                epoch: header.epoch,
                seed: header.seed,
                records,
            },
        ))
    }

    pub fn append(&mut self, record: &Record) -> io::Result<()> {
        let mut line = serde_json::to_string(record).map_err(io::Error::other)?;
        line.push('\n');
        // One write per record keeps a torn write confined to the last line.
        self.file.write_all(line.as_bytes())?;
        if self.sync {
            self.file.sync_data()?;
        }
        Ok(())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}
