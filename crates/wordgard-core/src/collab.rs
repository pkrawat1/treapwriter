//! Central-authority rebasing collaboration (ProseMirror `collab` model).
//!
//! A [`CollabClient`] tracks the number of confirmed changes (`version`) and a
//! list of `unconfirmed` local changes. The [`CollabServer`] linearizes whole
//! *batches*: it accepts a batch only when the submitting client is at the
//! server's version, so version boundaries always align with batch boundaries
//! and a client always receives one contiguous batch (entirely its own, or
//! entirely remote). The actual rebase of the document / authorship / history
//! lives in `Editor::collab_receive`, which needs the doc + author tree.

use crate::change::AuthorId;
use crate::rebase::{rebase_unconfirmed, Lost, Moved, Neighbours};
use crate::step::Step;
use serde::{Deserialize, Serialize};

/// A linearized unit of collaboration: one author's contiguous steps.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Batch {
    pub author: AuthorId,
    pub changes: Vec<Step>,
}

impl Batch {
    pub fn len(&self) -> usize {
        self.changes.len()
    }

    pub fn is_empty(&self) -> bool {
        self.changes.is_empty()
    }
}

/// What a client offers the server: its version plus its unconfirmed batch.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Sendable {
    pub version: u64,
    pub batch: Batch,
}

/// Per-client collaboration state (held inside the `Editor`).
#[derive(Clone, Debug, Default)]
pub struct CollabClient {
    /// Number of steps confirmed by the server so far.
    pub version: u64,
    /// Local steps not yet confirmed, oldest first, over successive states.
    pub unconfirmed: Vec<Step>,
    /// The local author (attributes outgoing batches).
    pub author: AuthorId,
    /// `Replace` steps that have left `unconfirmed`, confirmed or thrown
    /// away. Never reset, so a serial is never handed out twice.
    replaces_gone: u64,
    /// The leading steps of `unconfirmed` already counted, and the
    /// `Replace` steps among them. Counting only what was pushed since
    /// keeps a serial O(1) per edit however long the list has grown.
    counted: usize,
    counted_replaces: u64,
    /// `(later, earlier)` serials: the unconfirmed `Replace` `later` is an
    /// undo or redo that put back what the unconfirmed `earlier` deleted
    /// (see [`rebase_unconfirmed`]).
    inverses: Vec<(u64, u64)>,
    /// What the unconfirmed `Replace` with each serial moves.
    moved: Vec<(u64, Moved)>,
    /// What peers deleted next to the text the unconfirmed `Replace` with each
    /// serial, an undo or redo, puts back.
    beside: Vec<(u64, Vec<Neighbours>)>,
    /// Steps that have left `unconfirmed`, so that a step keeps its number
    /// (see [`CollabClient::next_step`]) while those before it are confirmed.
    gone: u64,
    /// The number the first step has that was never handed to the server.
    offered: std::cell::Cell<u64>,
}

impl CollabClient {
    pub fn new() -> Self {
        CollabClient::default()
    }

    /// Reset for a freshly loaded document authored by `author`.
    pub fn reset(&mut self, author: AuthorId) {
        self.version = 0;
        self.discard();
        self.author = author;
    }

    /// The serial the next `Replace` pushed onto `unconfirmed` has: its
    /// place among every `Replace` this client ever put there. It stays the
    /// step's through a rebase, which maps each `Replace` to exactly one,
    /// so an undo entry can name the step it inverts while that is
    /// unconfirmed (see [`crate::history`]).
    pub fn next_replace_serial(&mut self) -> u64 {
        if self.counted > self.unconfirmed.len() {
            (self.counted, self.counted_replaces) = (0, 0);
        }
        self.counted_replaces += replaces(&self.unconfirmed[self.counted..]);
        self.counted = self.unconfirmed.len();
        self.replaces_gone + self.counted_replaces
    }

    /// The serial of the first unconfirmed `Replace`.
    pub fn first_replace_serial(&self) -> u64 {
        self.replaces_gone
    }

    /// The number the next step pushed onto `unconfirmed` has.
    pub fn next_step(&self) -> u64 {
        self.gone + self.unconfirmed.len() as u64
    }

    /// Whether every step from number `step` on is still only this client's.
    /// The server may have taken any other already, sent or not confirmed.
    pub fn unsent_from(&self, step: u64) -> bool {
        step >= self.offered.get().max(self.gone)
    }

    /// The server refused what it was sent last, if anything: a peer's batch
    /// has the place that was meant for ours.
    pub fn refused(&mut self) {
        self.offered.set(self.gone);
    }

    /// Take the steps from number `step` on off the list: the document no
    /// longer has what they did.
    pub fn take_back(&mut self, step: u64) {
        let from = step.saturating_sub(self.gone) as usize;
        self.unconfirmed.truncate(from);
        (self.counted, self.counted_replaces) = (0, 0);
        let next = self.next_replace_serial();
        self.inverses.retain(|&(later, _)| later < next);
        self.moved.retain(|&(serial, _)| serial < next);
        self.beside.retain(|&(serial, _)| serial < next);
    }

    /// Drop the first `n` unconfirmed steps, which the server confirmed.
    pub fn confirm(&mut self, n: usize) {
        let n = n.min(self.unconfirmed.len());
        self.gone += n as u64;
        self.replaces_gone += replaces(&self.unconfirmed[..n]);
        self.unconfirmed.drain(..n);
        (self.counted, self.counted_replaces) = (0, 0);
        // Every peer's later step already knows a confirmed delete.
        let first = self.replaces_gone;
        self.inverses.retain(|&(_, earlier)| earlier >= first);
        self.moved.retain(|&(serial, _)| serial >= first);
        self.beside.retain(|&(serial, _)| serial >= first);
    }

    /// Throw every unconfirmed step away.
    pub fn discard(&mut self) {
        self.gone = self.next_step();
        self.replaces_gone += replaces(&self.unconfirmed);
        self.unconfirmed.clear();
        (self.counted, self.counted_replaces) = (0, 0);
        self.inverses.clear();
        self.moved.clear();
        self.beside.clear();
    }

    /// Note that the `Replace` about to be pushed with serial `later` is an
    /// undo or redo of the one with serial `earlier`.
    pub fn note_inverse(&mut self, later: u64, earlier: u64) {
        if earlier >= self.replaces_gone && earlier < later {
            self.inverses.push((later, earlier));
        }
    }

    /// Note that the `Replace` with serial `serial`, unconfirmed or about to
    /// be pushed, is half of a move.
    pub fn note_moved(&mut self, serial: u64, moved: Moved) {
        if serial >= self.replaces_gone {
            self.moved.push((serial, moved));
        }
    }

    /// Note that the `Replace` about to be pushed with serial `serial` puts
    /// back text peers deleted `beside` next to.
    pub fn note_beside(&mut self, serial: u64, beside: Vec<Neighbours>) {
        self.beside.push((serial, beside));
    }

    /// Rebase the unconfirmed steps over a peer's batch, and return the batch
    /// as it applies here and what it did to the text each unconfirmed
    /// `Replace` deleted.
    pub fn rebase(&mut self, batch: &[Step]) -> (Vec<Step>, Vec<Lost>) {
        let first = self.replaces_gone;
        let place = |serial: u64| (serial - first) as usize;
        let inverses: Vec<_> = self
            .inverses
            .iter()
            .map(|&(l, e)| (place(l), place(e)))
            .collect();
        let count = replaces(&self.unconfirmed);
        let mut moved = vec![Vec::new(); count as usize];
        for (serial, m) in self.moved.drain(..) {
            if let Some(of_step) = moved.get_mut(place(serial)) {
                of_step.push(m);
            }
        }
        let mut beside = vec![None; count as usize];
        for (serial, b) in self.beside.drain(..) {
            if let Some(of_step) = beside.get_mut(place(serial)) {
                *of_step = Some(b);
            }
        }
        let (ours, theirs, lost) =
            rebase_unconfirmed(&self.unconfirmed, batch, &inverses, &mut moved, &mut beside);
        debug_assert_eq!(replaces(&ours), count);
        let same = |serial: u64| !lost[place(serial)].rewritten;
        self.inverses.retain(|&(_, earlier)| same(earlier));
        self.moved = (first..)
            .zip(moved)
            .flat_map(|(serial, ms)| ms.into_iter().map(move |m| (serial, m)))
            .collect();
        self.beside = (first..)
            .zip(beside)
            .filter_map(|(serial, b)| Some((serial, b?)))
            .collect();
        self.gone = self.next_step();
        self.refused();
        self.unconfirmed = ours;
        (self.counted, self.counted_replaces) = (0, 0);
        (theirs, lost)
    }

    /// The batch to send, or `None` if there is nothing unconfirmed. From
    /// here on it may be the server's, so an undo no longer takes it back.
    pub fn sendable(&self) -> Option<Sendable> {
        self.offered.set(self.next_step());
        self.pending()
    }

    /// [`CollabClient::sendable`] for a look at it, without sending it.
    pub fn pending(&self) -> Option<Sendable> {
        if self.unconfirmed.is_empty() {
            None
        } else {
            Some(Sendable {
                version: self.version,
                batch: Batch {
                    author: self.author,
                    changes: self.unconfirmed.clone(),
                },
            })
        }
    }
}

fn replaces(steps: &[Step]) -> u64 {
    steps.iter().filter(|s| matches!(s, Step::Replace(_))).count() as u64
}

/// The central authority: a monotonically growing log of accepted batches.
#[derive(Clone, Debug, Default)]
pub struct CollabServer {
    /// Total accepted changes.
    pub version: u64,
    log: Vec<Batch>,
}

impl CollabServer {
    pub fn new() -> Self {
        CollabServer::default()
    }

    pub fn version(&self) -> u64 {
        self.version
    }

    /// Accept `batch` iff `client_version == version`. On success returns the
    /// new version; on failure returns the current version (client must catch
    /// up via [`CollabServer::changes_since`] and rebase, then retry).
    pub fn try_receive(&mut self, client_version: u64, batch: Batch) -> Result<u64, u64> {
        if client_version != self.version {
            return Err(self.version);
        }
        self.version += batch.changes.len() as u64;
        self.log.push(batch);
        Ok(self.version)
    }

    /// Whole batches accepted at or after `version`, oldest first. Boundaries
    /// always align (acceptance is atomic), so no batch is ever split.
    pub fn changes_since(&self, version: u64) -> Vec<Batch> {
        let mut cum: u64 = 0;
        let mut out = Vec::new();
        for b in &self.log {
            if cum >= version {
                out.push(b.clone());
            }
            cum += b.changes.len() as u64;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::change::ChangeSet;

    fn cs() -> Step {
        Step::Replace(ChangeSet::replace(3, 0, 0, "x"))
    }

    #[test]
    fn server_accepts_in_order() {
        let mut s = CollabServer::new();
        assert_eq!(
            s.try_receive(
                0,
                Batch {
                    author: 1,
                    changes: vec![cs(), cs()]
                }
            ),
            Ok(2)
        );
        // stale client rejected with current version.
        assert_eq!(
            s.try_receive(
                0,
                Batch {
                    author: 2,
                    changes: vec![cs()]
                }
            ),
            Err(2)
        );
        assert_eq!(
            s.try_receive(
                2,
                Batch {
                    author: 2,
                    changes: vec![cs()]
                }
            ),
            Ok(3)
        );
    }

    #[test]
    fn changes_since_returns_whole_batches() {
        let mut s = CollabServer::new();
        s.try_receive(
            0,
            Batch {
                author: 1,
                changes: vec![cs(), cs()],
            },
        )
        .unwrap();
        s.try_receive(
            2,
            Batch {
                author: 2,
                changes: vec![cs()],
            },
        )
        .unwrap();
        assert_eq!(s.changes_since(0).len(), 2);
        assert_eq!(s.changes_since(2).len(), 1);
        assert_eq!(s.changes_since(2)[0].author, 2);
        assert_eq!(s.changes_since(3).len(), 0);
    }

    #[test]
    fn sendable_none_when_empty() {
        let c = CollabClient::new();
        assert!(c.sendable().is_none());
    }
}
