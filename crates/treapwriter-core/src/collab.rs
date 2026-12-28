//! Central-authority rebasing collaboration (ProseMirror `collab` model).
//!
//! A [`CollabClient`] tracks the number of confirmed changes (`version`) and a
//! list of `unconfirmed` local changes. The [`CollabServer`] linearizes whole
//! *batches*: it accepts a batch only when the submitting client is at the
//! server's version, so version boundaries always align with batch boundaries
//! and a client always receives one contiguous batch (entirely its own, or
//! entirely remote). The actual rebase of the document / authorship / history
//! lives in `Editor::collab_receive`, which needs the doc + author tree.

use crate::change::{AuthorId, ChangeSet};
use crate::dead::Dead;
use crate::names::{self, Act, By, Named, Rename};
use crate::passing::pass_by;
use crate::past::{push_range, Role, Steps};
#[cfg(debug_assertions)]
use crate::rebase::Lost;
use crate::rebase::{rebase_unconfirmed, text_change, Moved, Rebased};
use crate::step::Step;
use crate::typed::{self, Joined};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::Arc;

/// Stretches of own numbers kept with what the server called them.
const KEPT_NUMBERS: usize = 8192;

/// Steps that wait before it is worth looking which can be joined. People who
/// type with a connection never have as many.
const MANY: usize = 64;

/// So many of them are compared with the full rebase after each batch that only
/// moves them, in debug builds. More would take all the time that is to be saved.
#[cfg(debug_assertions)]
const COMPARED: usize = 256;

/// Steps looked at for what one key made.
const MOST_FORMATS: usize = 32;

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

/// What is known of an unconfirmed step beside itself.
#[derive(Clone, Debug)]
struct Known {
    /// The numbers `[from, to)` for good, also through a rebase, of what it does:
    /// one, or those of all the steps that were joined into it.
    ids: (u64, u64),
    role: Arc<Role>,
    /// The version it was made at.
    knew: u64,
    /// See [`crate::rebase::Origin`].
    look: bool,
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
    /// Steps that have left `unconfirmed`, so that a step keeps its number
    /// (see [`CollabClient::next_step`]) while those before it are confirmed.
    gone: u64,
    /// The number the first step has that was never handed to the server.
    offered: std::cell::Cell<u64>,
    /// The leading steps of `unconfirmed`. The rest are edits.
    roles: Vec<Known>,
    next_id: u64,
    confirmed: Vec<Confirmed>,
    /// How long `unconfirmed` was when it was last gone through for steps to
    /// join, 0 if some that could not be then may be now.
    joined: usize,
    /// How long it has to be for that to be worth it again.
    join_at: usize,
    /// In place of [`MANY`].
    many: Option<usize>,
}

/// What the server calls the steps with the own numbers `[from, to)`.
#[derive(Clone, Copy, Debug)]
struct Confirmed {
    from: u64,
    to: u64,
    sent: u64,
    /// Whether all of them went as the one step `sent`, and not each as the next
    /// from there on.
    as_one: bool,
}

impl CollabClient {
    pub fn new() -> Self {
        CollabClient::default()
    }

    /// Reset for a freshly loaded document authored by `author`.
    pub fn reset(&mut self, author: AuthorId) {
        self.version = 0;
        self.discard();
        self.confirmed.clear();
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

    /// The own number of the next step pushed onto `unconfirmed`, which it keeps
    /// for good.
    pub(crate) fn next_id(&self) -> u64 {
        self.next_id + (self.unconfirmed.len() - self.roles.len().min(self.unconfirmed.len())) as u64
    }

    /// The own number of the first unconfirmed step, if all were noted.
    pub(crate) fn first_id(&self) -> u64 {
        self.roles.first().map_or(self.next_id, |r| r.ids.0)
    }

    /// What was pushed onto `unconfirmed` since the last call has `role`.
    pub(crate) fn note(&mut self, role: &Arc<Role>) {
        let next = self.next_id();
        let knew = self.version;
        let new = (self.next_id..next).map(|id| Known { ids: (id, id + 1), role: role.clone(), knew, look: false });
        self.roles.extend(new);
        self.next_id = next;
    }

    /// The roles of the unconfirmed steps, as far as they were noted.
    pub(crate) fn roles(&self) -> impl DoubleEndedIterator<Item = &Arc<Role>> {
        self.roles.iter().map(|r| &r.role)
    }

    /// The role of the step with number `step` (see [`CollabClient::next_step`]).
    pub(crate) fn role_of(&self, step: u64) -> Option<&Arc<Role>> {
        self.roles.get(step.checked_sub(self.gone)? as usize).map(|r| &r.role)
    }

    /// The styles set with the numbers `[from, to)` give moved text back what it
    /// looked like. They are looks (see [`crate::rebase::Origin`]), except for a
    /// kind of style that this client has set itself and yet to send: it may be
    /// that.
    pub(crate) fn note_looks(&mut self, from: u64, to: u64) {
        let [from, to] = [from, to].map(|n| n.saturating_sub(self.gone) as usize);
        if from >= to {
            return;
        }
        fn sets(step: &Step) -> Option<(u8, &str)> {
            match step {
                Step::Mark { mark, .. } => Some((*mark, "")),
                Step::MarkAttr { key, .. } => Some((0, key)),
                Step::Block { .. } => Some((1, "block")),
                Step::BlockAttr { key, .. } => Some((2, key)),
                Step::Replace(_) => None,
            }
        }
        let before = self.unconfirmed.iter().zip(&self.roles).take(from);
        let own: HashSet<_> = before.filter(|(_, known)| !known.look).filter_map(|(s, _)| sets(s)).collect();
        for (s, known) in self.unconfirmed.iter().zip(&mut self.roles).take(to).skip(from) {
            known.look = sets(s).is_some_and(|what| !own.contains(&what));
        }
    }

    pub(crate) fn note_edits(&mut self) {
        self.note(&Arc::new(Role::Edit));
    }

    /// The own numbers of the first `n` unconfirmed steps, which have to be
    /// noted: from the first to after the last.
    pub(crate) fn first_ids(&self, n: usize) -> (u64, u64) {
        let first = self.first_id();
        (first, self.roles[..n].last().map_or(first, |r| r.ids.1))
    }

    /// Whether the unconfirmed step at `at`, which has to be noted, mends what
    /// others left.
    pub(crate) fn mends(&self, at: usize) -> bool {
        self.roles.get(at).is_some_and(|r| *r.role == Role::Repair)
    }

    /// The first unconfirmed steps, as far as their own numbers are below
    /// `until`. All of them have to be noted.
    pub(crate) fn first_until(&self, until: u64) -> &[Step] {
        let n = self.roles.iter().take_while(|r| r.ids.1 <= until).count();
        &self.unconfirmed[..n]
    }

    /// Whether every step from number `step` on is still only this client's.
    /// The server may have taken any other already, sent or not confirmed.
    pub fn unsent_from(&self, step: u64) -> bool {
        step >= self.offered.get().max(self.gone)
    }

    /// The server refused what it was sent last, if anything: a peer's batch
    /// has the place that was meant for ours.
    pub fn refused(&mut self) {
        if self.offered.get() > self.gone {
            self.joined = 0;
        }
        self.offered.set(self.gone);
    }

    /// Whether so many steps wait that [`CollabClient::join_typed`] is due.
    /// Going through them only when there are twice as many as were left the
    /// last time costs each step the same, however many there are.
    pub(crate) fn many_wait(&self) -> bool {
        self.unconfirmed.len() >= self.join_at && self.some_wait()
    }

    /// Whether [`CollabClient::join_typed`] is due before all of them are gone
    /// through anyway.
    pub(crate) fn some_wait(&self) -> bool {
        let many = self.many.unwrap_or(MANY);
        self.unconfirmed.len() >= many && self.joined != self.unconfirmed.len()
    }

    /// Join steps once this many wait, and as often as any more do.
    pub(crate) fn join_after(&mut self, steps: usize) {
        self.many = Some(steps);
    }

    /// The own numbers, ascending, at which one of the undos and redos on the
    /// list says that an edit begins or ends.
    pub(crate) fn told_apart(&self, out: &mut Vec<u64>) {
        for steps in self.roles.iter().filter_map(|r| r.role.of()) {
            let ends = steps.ranges.iter().chain(&steps.done);
            out.extend(ends.flat_map(|r| [r.0, r.1]));
        }
    }

    /// Join the steps of text typed without a break (see [`crate::typed`]), as
    /// far as the server cannot have them. `apart` has the own numbers,
    /// ascending, at which something begins or ends that has to stay a step of
    /// its own. `None` if there was nothing to join.
    pub(crate) fn join_typed(&mut self, apart: &[u64]) -> Option<Joined> {
        self.note_edits();
        let sent = self.offered.get().saturating_sub(self.gone) as usize;
        let sent = sent.min(self.unconfirmed.len());
        let rest = self.unconfirmed.split_off(sent);
        let roles = self.roles.split_off(sent);
        let first_step = self.gone + sent as u64;
        let first_serial = self.replaces_gone + replaces(&self.unconfirmed);
        let texts: Vec<bool> = rest.iter().map(|s| matches!(s, Step::Replace(_))).collect();

        // One key does not make more than it can have formats.
        let ends = (0..rest.len()).map(|at| rest.len().min(at + MOST_FORMATS));
        let one_edit = |(at, end): (usize, usize)| {
            let first = &roles[at];
            let with_first = |r: &&Known| {
                let edit = *r.role == Role::Edit && r.knew == first.knew;
                edit && !falls_between(apart, first.ids.0, r.ids.1)
            };
            at + roles[at..end].iter().take_while(with_first).count()
        };
        let keys: Vec<_> = (0..).zip(ends).map(|r| typed::key(&rest[r.0..one_edit(r)])).collect();

        let mut steps = Vec::with_capacity(rest.len() + 1);
        let mut runs: Vec<typed::Run> = Vec::new();
        let mut rest = rest.into_iter();
        // The key whose steps are the last on the list.
        let mut last: Option<typed::Key> = None;
        let mut at = 0usize;
        while at < keys.len() {
            let key = keys[at];
            let len = key.map_or(1, |k| k.steps);
            let next: Vec<Step> = rest.by_ref().take(len).collect();
            let known = &roles[at..at + len];
            let old = first_step + at as u64;
            at += len;
            if let (Some(a), Some(b)) = (&mut last, key) {
                let on_top = self.unconfirmed.len() - a.steps;
                let first = &self.roles[on_top];
                let ids = (first.ids.0, known[len - 1].ids.1);
                if first.knew == known[0].knew
                    && !falls_between(apart, ids.0, ids.1)
                    && typed::join(&mut self.unconfirmed[on_top..], a, &next, b)
                {
                    self.roles[on_top..].iter_mut().for_each(|r| r.ids = ids);
                    let place = self.gone + on_top as u64;
                    steps.extend(place..place + len as u64);
                    let to = old + len as u64;
                    match runs.last_mut().filter(|r| r.at == place) {
                        Some(run) => run.to = to,
                        None => runs.push(typed::Run { from: old - len as u64, to, at: place, len: len as u64 }),
                    }
                    continue;
                }
            }
            last = key;
            steps.extend(self.next_step()..self.next_step() + len as u64);
            self.unconfirmed.extend(next);
            self.roles.extend_from_slice(known);
        }
        steps.push(self.next_step());
        self.joined = self.unconfirmed.len();
        self.join_at = if self.many.is_some() { 0 } else { 2 * self.joined };
        if runs.is_empty() {
            return None;
        }

        let mut serial = first_serial;
        let mut serial_of = Vec::with_capacity(self.unconfirmed.len() - sent + 1);
        for step in &self.unconfirmed[sent..] {
            serial_of.push(serial);
            serial += matches!(step, Step::Replace(_)) as u64;
        }
        let of_texts = steps.iter().zip(&texts).filter(|t| *t.1);
        let mut serials: Vec<u64> = of_texts.map(|(n, _)| serial_of[(n - first_step) as usize]).collect();
        serials.push(serial);
        let joined = Joined { first_step, steps, first_serial, serials, runs };
        (self.counted, self.counted_replaces) = (self.unconfirmed.len(), serial - self.replaces_gone);
        for step in &mut self.unconfirmed[sent..] {
            if let Step::Replace(cs) = step {
                joined.names(&mut cs.names);
            }
        }
        for (later, earlier) in &mut self.inverses {
            (*later, *earlier) = (joined.serial(*later), joined.serial(*earlier));
        }
        self.moved.iter_mut().for_each(|(serial, _)| *serial = joined.serial(*serial));
        Some(joined)
    }

    /// The unconfirmed step with number `n`.
    pub(crate) fn step(&self, n: u64) -> &Step {
        &self.unconfirmed[(n - self.gone) as usize]
    }

    /// Take the steps from number `step` on off the list: the document no
    /// longer has what they did, as the second half of them took back the
    /// first. Returns the names from before, in turn, of what the second half
    /// deleted.
    pub fn take_back(&mut self, step: u64) -> Vec<Rename> {
        self.note_edits();
        let from = step.saturating_sub(self.gone) as usize;
        self.roles.truncate(from);
        let off: Vec<Step> = self.unconfirmed.drain(from..).collect();
        let texts: Vec<_> = off.iter().filter_map(text_change).collect();
        let (done, undone) = texts.split_at(texts.len() / 2);
        let mut renames = Vec::new();
        for (put, taken) in done.iter().zip(undone.iter().rev()) {
            for (own, was) in taken.names.gone.iter().flat_map(|own| {
                let was = names::slice(&put.names.back, own.at, own.at + own.len);
                was.into_iter().map(move |was| (own, was))
            }) {
                renames.push(Rename {
                    from: own.by,
                    unit: own.unit + was.at,
                    len: was.len,
                    to: was.by,
                    to_unit: was.unit,
                });
            }
        }
        self.joined = self.joined.min(from);
        (self.counted, self.counted_replaces) = (0, 0);
        let next = self.next_replace_serial();
        self.inverses.retain(|&(later, _)| later < next);
        self.moved.retain(|&(serial, _)| serial < next);
        renames
    }

    /// Drop the first `n` unconfirmed steps, which the server confirmed as
    /// the next after `version`. Returns the names the text they deleted has
    /// from now on.
    pub fn confirm(&mut self, n: usize) -> Vec<Rename> {
        let n = n.min(self.unconfirmed.len());
        self.note_edits();
        for (Known { ids: (from, to), .. }, sent) in self.roles.drain(..n).zip(self.version..) {
            let as_one = to - from > 1;
            match self.confirmed.last_mut() {
                Some(last) if !as_one && last.goes_on_in(from, sent) => last.to = to,
                _ => self.confirmed.push(Confirmed { from, to, sent, as_one }),
            }
        }
        self.joined = self.joined.saturating_sub(n);
        if n == self.unconfirmed.len() {
            self.join_at = 0;
        }
        if self.confirmed.len() > 2 * KEPT_NUMBERS {
            self.confirmed.drain(..self.confirmed.len() - KEPT_NUMBERS);
        }
        let renames = self.sent_names(n);
        for step in &mut self.unconfirmed[n..] {
            if let Step::Replace(cs) = step {
                renames.iter().for_each(|r| cs.names.rename_inserted(r));
            }
        }
        self.gone += n as u64;
        self.replaces_gone += replaces(&self.unconfirmed[..n]);
        self.unconfirmed.drain(..n);
        (self.counted, self.counted_replaces) = (0, 0);
        // Every peer's later step already knows a confirmed delete.
        let first = self.replaces_gone;
        self.inverses.retain(|&(_, earlier)| earlier >= first);
        self.moved.retain(|&(serial, _)| serial >= first);
        renames
    }

    /// From this client's own names for what the first `n` unconfirmed steps
    /// delete to those everyone knows it by once the server takes them.
    fn sent_names(&self, n: usize) -> Vec<Rename> {
        let numbered = (self.version..).zip(&self.unconfirmed[..n]);
        numbered
            .filter_map(|(number, step)| match step {
                Step::Replace(cs) => Some((number, cs)),
                _ => None,
            })
            .flat_map(|(number, cs)| {
                cs.names.gone.iter().map(move |n| Rename {
                    from: n.by,
                    unit: n.unit,
                    len: n.len,
                    to: By::Sent(number),
                    to_unit: n.at,
                })
            })
            .collect()
    }

    /// Give what `cs`, the next `Replace` to go on the list, deletes its names.
    pub fn name_deleted(&mut self, cs: &mut ChangeSet) {
        cs.name_deleted(By::Own(self.next_replace_serial()));
    }

    /// Name what the unconfirmed `Replace` with serial `put` inserts as the
    /// text the one with serial `taken` deleted from `unit` on. Returns the
    /// names.
    pub fn name_moved(&mut self, taken: u64, unit: usize, put: u64) -> Vec<Named> {
        let nth = put.checked_sub(self.replaces_gone).map(|n| n as usize);
        let mut texts = self.unconfirmed.iter_mut().filter_map(|s| match s {
            Step::Replace(cs) => Some(cs),
            _ => None,
        });
        let Some(cs) = nth.and_then(|n| texts.nth(n)) else {
            return Vec::new();
        };
        let len = cs.inserted_text().len();
        cs.names.back = vec![Named::new(By::Own(taken), unit, 0, len)];
        cs.names.back.clone()
    }

    /// The names of moved text about to be put in place, `halves` of a step's
    /// text, from the unconfirmed step that took it up last.
    pub fn moved_names(&self, halves: &[Moved]) -> Vec<Named> {
        let mut out = Vec::new();
        for half in halves {
            let of_text = self.moved.iter().filter(|(_, m)| m.id == half.id);
            let Some(last) = of_text.clone().map(|(serial, _)| *serial).max() else {
                continue;
            };
            for (_, m) in of_text.filter(|(serial, _)| *serial == last) {
                let from = m.unit.max(half.unit);
                let to = (m.unit + m.len).min(half.unit + half.len);
                if from < to {
                    let (unit, at) = (m.at + from - m.unit, half.at + from - half.unit);
                    out.push(Named::new(By::Own(last), unit, at, to - from));
                }
            }
        }
        out.sort_by_key(|n| n.at);
        out
    }

    /// Throw every unconfirmed step away.
    pub fn discard(&mut self) {
        self.note_edits();
        self.roles.clear();
        (self.joined, self.join_at) = (0, 0);
        self.gone = self.next_step();
        self.replaces_gone += replaces(&self.unconfirmed);
        self.unconfirmed.clear();
        (self.counted, self.counted_replaces) = (0, 0);
        self.inverses.clear();
        self.moved.clear();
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

    /// Rebase the unconfirmed steps over a batch of `peer`, whose steps have their
    /// numbers. The result has everything but the unconfirmed steps.
    pub fn rebase(&mut self, batch: &[Step], peer: AuthorId, dead: &mut Dead) -> Rebased {
        self.note_edits();
        let whole = self.joined == self.unconfirmed.len();
        #[cfg(debug_assertions)]
        let before = (self.unconfirmed.len() <= COMPARED).then(|| self.clone());
        if let Some(theirs) = pass_by(&mut self.unconfirmed, batch) {
            #[cfg(debug_assertions)]
            if let Some(before) = before {
                before.compare_passed(&self.unconfirmed, &theirs, batch, peer, dead);
            }
            self.gone = self.next_step();
            self.refused();
            self.joined = if whole { self.unconfirmed.len() } else { 0 };
            return Rebased {
                ours: Vec::new(),
                origin: Vec::new(),
                origin_theirs: (0..theirs.len()).collect(),
                theirs,
                lost: Vec::new(),
                renames: Vec::new(),
                apart: true,
            };
        }
        self.rebase_touching(batch, peer, dead, whole)
    }

    /// Whether going through every pair, as [`CollabClient::rebase`] does where
    /// some of them touch, comes to the same `ours` and `theirs`.
    #[cfg(debug_assertions)]
    fn compare_passed(mut self, ours: &[Step], theirs: &[Step], batch: &[Step], peer: AuthorId, dead: &Dead) {
        let count = self.roles.len();
        let (inverses, mut moved) = (self.inverses.clone(), self.moved.clone());
        // Nothing asks for the order of what different steps move.
        moved.sort_by_key(|m| m.0);
        let done = self.rebase_touching(batch, peer, &mut dead.clone(), true);
        assert_eq!(self.unconfirmed, ours, "ours past {batch:?}");
        assert_eq!(done.theirs, theirs, "{batch:?} past ours");
        assert!(done.origin_theirs.into_iter().eq(0..theirs.len()) && done.renames.is_empty());
        assert!(done.lost.iter().all(|l| *l == Lost::default()));
        assert!(done.origin.iter().map(|o| o.step).eq(0..count));
        assert_eq!((self.inverses, self.moved), (inverses, moved));
    }

    fn rebase_touching(&mut self, batch: &[Step], peer: AuthorId, dead: &mut Dead, whole: bool) -> Rebased {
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
        let looks: Vec<bool> = self.roles.iter().map(|r| r.look).collect();
        let mut done = rebase_unconfirmed(
            (std::mem::take(&mut self.unconfirmed), &looks),
            batch,
            first,
            &inverses,
            &mut moved,
            dead,
            (self.author, peer),
        );
        let ours = std::mem::take(&mut done.ours);
        debug_assert_eq!(replaces(&ours), count);
        let same = |serial: u64| !done.lost[place(serial)].rewritten;
        self.inverses.retain(|&(_, earlier)| same(earlier));
        self.moved = (first..)
            .zip(moved)
            .flat_map(|(serial, ms)| ms.into_iter().map(move |m| (serial, m)))
            .collect();
        self.gone = self.next_step();
        self.refused();
        // What could not be joined before a peer's batch cannot be after it.
        self.joined = if whole { ours.len() } else { 0 };
        self.unconfirmed = ours;
        self.roles = done.origin.iter().map(|o| Known { look: o.look, ..self.roles[o.step].clone() }).collect();
        (self.counted, self.counted_replaces) = (0, 0);
        done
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
            return None;
        }
        let mut changes = self.unconfirmed.clone();
        let own = |by: By| matches!(by, By::Own(_));
        let refers = |s: &Step| {
            text_change(s).is_some_and(|cs| {
                cs.names.back.iter().any(|n| own(n.by)) || cs.names.stood.iter().any(|n| own(n.by))
            })
        };
        if changes.iter().any(refers) {
            // Taken at all, the batch is taken as what comes after `version`.
            let renames = self.sent_names(changes.len());
            for step in &mut changes {
                if let Step::Replace(cs) = step {
                    renames.iter().for_each(|r| cs.names.rename_inserted(r));
                }
            }
        }
        for step in &mut changes {
            if let Step::Replace(cs) = step {
                let mut stood = std::mem::take(&mut cs.names.stood);
                stood.retain(|n| cs.names.tells(n));
                cs.names.stood = stood;
            }
        }
        self.tell_roles(&mut changes);
        Some(Sendable {
            version: self.version,
            batch: Batch {
                author: self.author,
                changes,
            },
        })
    }

    /// Say in `changes`, the unconfirmed steps about to be sent, which of them
    /// are no edits of their own.
    fn tell_roles(&self, changes: &mut [Step]) {
        if self.roles.iter().all(|r| *r.role == Role::Edit && r.knew == self.version) {
            return;
        }
        let mut from = 0usize;
        while from < self.roles.len() {
            let Known { role, knew, .. } = &self.roles[from];
            let same = |r: &&Known| match **role {
                Role::Edit => *r.role == Role::Edit && r.knew == *knew,
                _ => Arc::ptr_eq(&r.role, role),
            };
            let len = self.roles[from..].iter().take_while(same).count();
            let to = from + len;
            let does = match &**role {
                Role::Edit => (*knew < self.version).then_some("edit"),
                Role::Undo(_) => Some("undo"),
                Role::Redo(_) => Some("redo"),
                Role::Repair => Some("repair"),
            };
            let (of, done) = match role.of() {
                Some(steps) => (self.numbers_sent(&steps.ranges), self.numbers_sent(&steps.done)),
                None => (Vec::new(), Vec::new()),
            };
            let text = changes[from..to].iter_mut().enumerate().find_map(|(i, s)| match s {
                Step::Replace(cs) => Some((i, cs)),
                _ => None,
            });
            if let (Some(does), Some((i, cs))) = (does, text) {
                cs.names.act = Some(Act {
                    does: does.to_string(),
                    before: i,
                    after: len - i - 1,
                    of,
                    done,
                    knew: Some(*knew).filter(|_| does == "edit"),
                });
            }
            from = to;
        }
    }

    /// What the server calls this client's step with own number `id`. `None` if
    /// it does not have it.
    pub(crate) fn number_sent(&self, id: u64) -> Option<u64> {
        let at = self.confirmed.partition_point(|c| c.to <= id);
        let c = self.confirmed.get(at)?;
        // One before those that are kept was there long ago.
        Some(if id < c.from { 0 } else { c.sent_from(id) })
    }

    /// What the server calls the steps `of`, or will once it takes what is
    /// unconfirmed.
    fn numbers_sent(&self, of: &[(u64, u64)]) -> Vec<(u64, u64)> {
        let mut out = Vec::new();
        for &(from, to) in of {
            let first = self.confirmed.partition_point(|c| c.to <= from);
            for c in self.confirmed[first..].iter().take_while(|c| c.from < to) {
                let last = c.sent_from(to.min(c.to) - 1);
                push_range(&mut out, c.sent_from(from.max(c.from)), last + 1);
            }
            let first = self.roles.partition_point(|r| r.ids.1 <= from);
            let waiting = (self.version + first as u64..).zip(&self.roles[first..]);
            for (sent, _) in waiting.take_while(|(_, r)| r.ids.0 < to) {
                push_range(&mut out, sent, sent + 1);
            }
        }
        out.sort_unstable();
        out
    }
}

impl Confirmed {
    /// What the server calls the step with own number `id`, one of these.
    fn sent_from(&self, id: u64) -> u64 {
        self.sent + if self.as_one { 0 } else { id - self.from }
    }

    fn goes_on_in(&self, from: u64, sent: u64) -> bool {
        !self.as_one && self.to == from && self.sent + (self.to - self.from) == sent
    }
}

/// Whether one of the ascending `numbers` is inside of `from..to`.
fn falls_between(numbers: &[u64], from: u64, to: u64) -> bool {
    let next = numbers.partition_point(|n| *n <= from);
    numbers.get(next).is_some_and(|n| *n < to)
}

/// The role of each step of a peer's batch, which its [`Act`]s tell, and how many
/// steps of the server its author knew. `version` is that before the batch.
pub(crate) fn roles_in(changes: &mut [Step], version: u64) -> Vec<(Arc<Role>, u64)> {
    let edit = Arc::new(Role::Edit);
    let mut roles = vec![(edit.clone(), version); changes.len()];
    for (i, step) in changes.iter_mut().enumerate() {
        let Step::Replace(cs) = step else { continue };
        let Some(act) = cs.names.act.take() else { continue };
        let of = Steps { sent: true, ranges: act.of, done: act.done };
        let role = match act.does.as_str() {
            "undo" => Role::Undo(of),
            "redo" => Role::Redo(of),
            "repair" => Role::Repair,
            _ => Role::Edit,
        };
        let role = if role == Role::Edit { edit.clone() } else { Arc::new(role) };
        let knew = act.knew.unwrap_or(version).min(version);
        let to = i.saturating_add(act.after).saturating_add(1).min(roles.len());
        roles[i.saturating_sub(act.before)..to].fill((role, knew));
    }
    roles
}

fn replaces(steps: &[Step]) -> u64 {
    steps.iter().filter(|s| matches!(s, Step::Replace(_))).count() as u64
}

/// The central authority: a monotonically growing log of accepted batches.
#[derive(Clone, Debug, Default)]
pub struct CollabServer {
    /// Total accepted changes.
    pub version: u64,
    /// With the version before each.
    log: Vec<(u64, Batch)>,
}

impl CollabServer {
    pub fn new() -> Self {
        CollabServer::default()
    }

    /// One that goes on at `version` and does not have what led there.
    pub fn starting_at(version: u64) -> Self {
        CollabServer {
            version,
            log: Vec::new(),
        }
    }

    pub fn version(&self) -> u64 {
        self.version
    }

    /// The first version [`CollabServer::changes_since`] can start from.
    pub fn since(&self) -> u64 {
        self.log.first().map_or(self.version, |b| b.0)
    }

    /// Let go of the batches before `version`, for a host that has them
    /// elsewhere. They add up to far more than the document they made.
    pub fn forget_before(&mut self, version: u64) {
        let first = self.log.partition_point(|b| b.0 < version);
        self.log.drain(..first);
        // A drain keeps the room for all there ever were.
        self.log.shrink_to(2 * self.log.len());
    }

    /// Accept `batch` iff `client_version == version`. On success returns the
    /// new version; on failure returns the current version (client must catch
    /// up via [`CollabServer::changes_since`] and rebase, then retry).
    pub fn try_receive(&mut self, client_version: u64, batch: Batch) -> Result<u64, u64> {
        if client_version != self.version {
            return Err(self.version);
        }
        let from = self.version;
        self.version += batch.changes.len() as u64;
        self.log.push((from, batch));
        Ok(self.version)
    }

    /// Whole batches accepted at or after `version`, oldest first. Boundaries
    /// always align (acceptance is atomic), so no batch is ever split.
    pub fn changes_since(&self, version: u64) -> Vec<Batch> {
        let first = self.log.partition_point(|b| b.0 < version);
        self.log[first..].iter().map(|b| b.1.clone()).collect()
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
