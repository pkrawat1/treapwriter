//! Undo/redo stacks of inverse `Step`s belonging to the local author.
//!
//! **Model: successive states.** Each stack is a chain of *groups* — the top
//! group is over the current document, the one below it is over the state
//! applying the top group would produce, and so on. Within a group, entries
//! are stored in push (= forward-application) order; undoing a group replays
//! its entries back-to-front (last-applied first), mirroring plain LIFO
//! semantics one level up. A group is the transaction/undo-batching unit
//! (`begin_group`/`end_group`): every step pushed between the two coalesces
//! into one undo/redo press instead of one per step.
//!
//! Local undo/redo is pure push/pop with no remapping: LIFO order guarantees
//! the popped group is always over the current document.
//!
//! Only a **remote** batch requires rebasing, done *top-down*: each entry is
//! mapped through the remote step-list (remote = authority) to stay aligned
//! with its state, and the remote is carried down past each entry (`before =
//! true`, the commuting partner). Entries that map to nothing are dropped; a
//! `Mark` entry may split into several (disjoint ranges commute, so the chain
//! stays valid). Groups are rebased as nested sub-chains so their internal
//! step order is preserved. A group that rebases down to zero surviving steps
//! stays on the stack without any, and a press passes it by unless
//! `Editor::has_more` says there is something left to do after all.
//!
//! Seven things the mapping alone gets wrong:
//!
//! - Text a peer deleted too. The entry of whoever deleted it second still
//!   puts it back, and so does the first one's. Both know it by the same names
//!   (see [`crate::names`]), and once a peer's undo has put it back the entry
//!   leaves it out. The text then stands where the entry would have put it, so
//!   the entries below find it as they were recorded. What a peer restyled of
//!   it before it was gone ([`Lost::restyled`]) comes back with that style.
//! - Text the entry's op moved. Undoing a move deletes the text in the new
//!   place and re-inserts it in the old one, and a peer who deleted it from
//!   the new place meant the text. The half that re-inserts it loses what
//!   the other half no longer finds (see [`Moved`]).
//! - Text a peer's op moved. An entry about it goes along (see
//!   [`crate::moves`]), unless it moves text itself: of two moves of one text
//!   the later one stands, and the entry of the other has none of it left.
//! - The place of an entry that re-inserts text where a peer deleted what was
//!   next to it. Both ends of the peer's delete are then one position, and
//!   when the peer's text comes back there, nothing in the two steps says
//!   which side of it the entry belongs on. [`Dead`] does.
//! - A table that comes back somewhere else than its entry said (see
//!   `Editor::lift_table_out_of_rows`). The entries below were recorded
//!   against the place the entry named, and [`History::swap_undo`] and
//!   [`History::swap_redo`] carry them to the new one.
//! - Text that a host moves into what an entry put in, as when it merges cells
//!   into a row the user added. What a host writes there goes when the entry is
//!   undone, but this was in the document before the entry and stays
//!   (see `Older`).
//! - The record of what an image was, set by a peer at the same time as by us.
//!   Ours wins, so the batch as it applies here shows nothing of theirs, but
//!   with ours undone it is theirs that the image needs
//!   ([`History::stood_under`]).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use crate::block::attr;
use crate::change::{depth_step, ChangeSet, Section, Source, Swap};
use crate::dead::{Dead, Order};
use crate::editor::moves_sentinels;
use crate::marks::{attr as mark_attr, mark_name};
use crate::moves::{self, outside, Move, Part};
use crate::names::{self, By, Named, Rename};
use crate::passing::{glide, past_style, Passing};
use crate::past::push_range;
use crate::rebase::{
    gone_with, inserted_places, insertion_point, inserts, meet, order_at, places, respace,
    same_rewrite, split_insert, styled, swallows, take_out, text_change, union, whole_if_spent,
    without, Form, Lost, Moved, Ranges, Units,
};
use crate::step::{rebase_list_over_single, rebase_lists, Step};
use crate::typed::Joined;
use crate::validate::map_open;

/// Undo entries kept by default. Every remote batch rebases every entry on
/// both stacks, so an unbounded stack makes each remote edit slower the
/// longer a session runs. With typing coalescing on, 500 presses reach back
/// well past a typical editing session's useful history.
pub const DEFAULT_UNDO_LIMIT: usize = 500;

/// Edits with nothing left to undo or redo that are remembered.
const SETTLED_KEPT: usize = 1024;
const SETTLED_TOLD: usize = 64;

/// One entry of a stack. The id is new for every recorded entry and goes with
/// it through undo, redo and rebasing, and the later of two is the greater.
struct Group {
    id: u64,
    steps: Vec<Entry>,
    of: Edit,
    /// The number after those of the steps that made the edit last. They are not
    /// `of` once it was undone and redone.
    until: u64,
}

/// The steps that made an edit, by the numbers this client keeps for its own
/// (see `CollabClient::next_id`).
pub type Edit = Vec<(u64, u64)>;

/// One step of an entry.
#[derive(Clone, Debug)]
pub struct Entry {
    pub step: Step,
    /// The serial of the `Replace` this step inverts (see
    /// `CollabClient::next_replace_serial`), kept so a rebase can ask what a
    /// peer did to the same text while that step was unconfirmed.
    pub link: Option<u64>,
    /// What of the step's text another step of the entry moves.
    pub moved: Vec<Moved>,
    /// Whether it only puts back a style of text the `Replace` replayed right
    /// before it puts back.
    pub restores: bool,
    /// Whether it only takes that off again, right before the `Replace` that
    /// deletes the text.
    pub strips: bool,
    /// The move ([`Moved::id`]) that it only gives the text of the look it had.
    pub look: Option<u64>,
    /// Whether a repair made the text it is about, so that no text in it is part
    /// of what the user did.
    pub repair: bool,
    /// The numbers of the unconfirmed steps this one takes back exactly, from
    /// the first to past the last (see `CollabClient::next_step`). `None` once
    /// it is rebased over anything.
    pub takes_back: Option<(u64, u64)>,
}

/// What [`Entry`] says of a step that is only about what text looked like.
pub struct OnLook {
    restores: bool,
    strips: bool,
    look: Option<u64>,
}

impl Entry {
    pub fn new(step: Step, link: Option<u64>, moved: Vec<Moved>) -> Self {
        Entry {
            step,
            link,
            moved,
            restores: false,
            strips: false,
            look: None,
            repair: false,
            takes_back: None,
        }
    }

    /// This entry, for the way back over `other`.
    pub fn back_over(self, other: &OnLook) -> Self {
        let OnLook { restores, strips, look } = *other;
        Entry { restores: strips, strips: restores, look, ..self }
    }

    pub fn on_look(&self) -> OnLook {
        OnLook { restores: self.restores, strips: self.strips, look: self.look }
    }

    /// This entry, for the step of a repair if `repair`.
    pub fn of_repair(self, repair: bool) -> Self {
        Entry { repair, ..self }
    }

    /// This entry, taking back the unconfirmed steps from number `from` to
    /// before `to`.
    pub fn taking_back(self, from: u64, to: u64) -> Self {
        Entry {
            takes_back: Some((from, to)),
            ..self
        }
    }

    /// A step that gives text the `Replace` replayed right before it puts
    /// back a style it had.
    pub fn restoring(step: Step, next: u64) -> Self {
        Entry {
            restores: true,
            ..Entry::from(step).taking_back(next, next)
        }
    }

    /// The first of the unconfirmed steps `entries` take back between them,
    /// if those are all steps there are from it up to `next`. `entries` in
    /// the order of those steps.
    pub fn all_taken_back<'a>(entries: impl Iterator<Item = &'a Entry>, next: u64) -> Option<u64> {
        let mut span: Option<(u64, u64)> = None;
        for entry in entries {
            let (from, to) = entry.takes_back?;
            span = match span {
                None => Some((from, to)),
                Some((first, end)) if end == from => Some((first, to)),
                Some(_) => return None,
            };
        }
        span.filter(|s| s.1 == next && s.0 < next).map(|s| s.0)
    }
}

impl From<Step> for Entry {
    fn from(step: Step) -> Self {
        Entry::new(step, None, Vec::new())
    }
}

/// A suggestion accepted or rejected.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answer {
    /// The suggestion's id, the first part of its value.
    pub suggestion: String,
    pub accept: bool,
}

/// The suggestions of which `steps` change some format again, and whether that
/// has become part of another suggestion. Whoever answered one of them at the
/// same time has not seen the change.
pub fn changed_again(steps: &[Step]) -> HashMap<String, bool> {
    let id_of = |value: &str| value.split(':').next().unwrap_or_default().to_string();
    let mut changed = HashMap::new();
    let mut note = |before: &str, now: &str| {
        let (id, other) = (id_of(before), id_of(before) != id_of(now));
        changed.entry(id).and_modify(|o| *o &= other).or_insert(other);
    };
    for step in steps {
        match step {
            Step::MarkAttr { key, value: Some(now), prev, .. } if mark_attr::was(key).is_some() => {
                prev.iter().filter_map(|p| p.1.as_deref()).for_each(|before| note(before, now));
            }
            Step::BlockAttr { key, value: Some(now), prev: Some(before), .. } if attr::was(key).is_some() => {
                note(before, now);
            }
            _ => {}
        }
    }
    changed
}

/// The answers `steps` give. Accepting takes the mark off what was suggested
/// to go in, rejecting off what was suggested to go; the other half of a
/// suggestion is deleted, which any edit might do. Either takes off the record
/// of what a changed format was, and rejecting puts that format back first.
///
/// A block's mark taken off one block and put on another has only moved.
pub fn answers_in(steps: &[Step]) -> Vec<Answer> {
    let of_block = |key: &str| matches!(key, "ins" | "del" | "split" | "join");
    let id_of = |value: &str| value.split(':').next().unwrap_or_default().to_string();
    // Whose answer is not to be noted: it was noted before, or there is none.
    let mut known: HashSet<String> = steps
        .iter()
        .filter_map(|step| match step {
            Step::BlockAttr {
                key,
                value: Some(value),
                ..
            } if of_block(key) || attr::was(key).is_some() => Some(id_of(value)),
            Step::MarkAttr {
                key,
                value: Some(value),
                ..
            } if mark_attr::was(key).is_some() => Some(id_of(value)),
            _ => None,
        })
        .collect();
    let mut out: Vec<Answer> = Vec::new();
    let mut note = |value: &str, accept: bool| {
        let id = id_of(value);
        if known.insert(id.clone()) {
            out.push(Answer {
                suggestion: id,
                accept,
            });
        }
    };
    // The formats set since text last moved, as `(what, from, to)`. A block's
    // are at its open token.
    let mut set: Vec<(&str, usize, usize)> = Vec::new();
    let is_set = |set: &[(&str, usize, usize)], of: &str, from: usize, to: usize| {
        set.iter().any(|&(what, a, b)| what == of && a < to && from < b)
    };
    for (i, step) in steps.iter().enumerate() {
        match step {
            Step::Mark { from, to, mark, .. } => {
                set.extend(mark_name(*mark).map(|name| (name, *from, *to)));
            }
            Step::MarkAttr {
                from,
                key,
                value: None,
                prev,
                ..
            } if key == "ins" || key == "del" || mark_attr::was(key).is_some() => {
                let mut at = *from;
                for (len, value) in prev {
                    if let Some(value) = value {
                        let accept = match mark_attr::was(key) {
                            Some(of) => !is_set(&set, of, at, at + len),
                            None => key == "ins",
                        };
                        note(value, accept);
                    }
                    at += len;
                }
            }
            Step::MarkAttr { from, to, key, .. } => set.push((key, *from, *to)),
            Step::Block { open_pos, .. } => {
                set.push((attr::KIND, *open_pos, open_pos + 1));
            }
            Step::BlockAttr {
                open_pos,
                key,
                value: None,
                prev: Some(prev),
            } if of_block(key) || attr::was(key).is_some() => {
                let accept = match attr::was(key) {
                    // An image's size and description are its text.
                    Some(attr::IMAGE) => !matches!(steps[..i].last(), Some(Step::Replace(_))),
                    Some(of) => !is_set(&set, of, *open_pos, open_pos + 1),
                    None => matches!(key.as_str(), "ins" | "split"),
                };
                note(prev, accept);
            }
            Step::BlockAttr { open_pos, key, .. } => set.push((key, *open_pos, open_pos + 1)),
            Step::Replace(_) => set.clear(),
        }
    }
    out
}

/// By entry id, the parts of a text that were in the document before the edit
/// the entry is for.
type Older = Vec<(u64, Ranges)>;

/// The text that the step with this serial takes out.
struct Taken {
    serial: u64,
    older: Older,
}

/// What a peer's batch did to the text a linked step deleted, by the step's
/// serial.
pub type LostTo<'a> = &'a dyn Fn(u64) -> Option<&'a Lost>;

/// What the entry just taken off its stack was replayed as.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Replayed {
    Undo,
    Redo,
}

/// Undo/redo state. Each stack is a chain of groups (see module docs).
pub struct History {
    undo: Vec<Group>,
    redo: Vec<Group>,
    /// Id of the next recorded entry.
    next_id: u64,
    /// Id of the next moved text.
    next_move: u64,
    /// Steps pushed since the last unmatched `begin_group()`, buffered here
    /// instead of going straight onto `undo`. `None` when not grouping.
    pending: Option<Vec<Entry>>,
    /// The steps that made what is in `pending`.
    pending_of: Edit,
    /// From the number an unconfirmed step has on its list to the one it keeps.
    kept_ahead: u64,
    /// Nesting depth of `begin_group`/`end_group` calls — only the outermost
    /// `end_group()` flushes `pending`, so a grouped call (e.g. `insert_table`)
    /// can itself invoke another already-grouped operation without splitting
    /// the transaction.
    depth: u32,
    /// Bumped by every change to the stacks, so a caller can tell whether
    /// anything was recorded, undone or rebased since it last looked.
    generation: u64,
    /// Most entries `undo` keeps; 0 keeps every one.
    limit: usize,
    /// Depth of `begin_untracked` calls. While above 0 a pushed step makes
    /// no entry: the stacks are carried over it as over a peer's step.
    untracked: u32,
    /// What an untracked edit in hand took out, to put in somewhere else.
    untracked_takes: Vec<Taken>,
    /// What of the text about to be put in by one was there before each entry.
    moving: Older,
    /// Whether block tokens moved since the entries were last evened out.
    unsettled: bool,
    /// By entry id, the suggestions the entry accepted or rejected.
    answers: Vec<(u64, Vec<Answer>)>,
    /// The ids of the entries that are meant once (see [`History::note_once`]).
    once: Vec<u64>,
    dead: Arc<Dead>,
    /// The edits of which other people's undos and redos have left nothing to
    /// undo or to redo.
    settled: Vec<Edit>,
}

impl Default for History {
    fn default() -> Self {
        History {
            undo: Vec::new(),
            redo: Vec::new(),
            next_id: 1,
            next_move: 1,
            pending: None,
            pending_of: Edit::new(),
            kept_ahead: 0,
            depth: 0,
            generation: 0,
            limit: DEFAULT_UNDO_LIMIT,
            untracked: 0,
            untracked_takes: Vec::new(),
            moving: Older::new(),
            unsettled: false,
            dead: Arc::default(),
            settled: Vec::new(),
            answers: Vec::new(),
            once: Vec::new(),
        }
    }
}

impl History {
    pub fn new() -> Self {
        History::default()
    }

    /// Keep at most `limit` undo entries (0 keeps all), dropping the oldest
    /// now if there are more. Dropping from the bottom of the chain is safe:
    /// every entry above it is still over the state below it.
    pub fn set_limit(&mut self, limit: usize) {
        self.generation += 1;
        self.limit = limit;
        self.trim();
    }

    fn trim(&mut self) {
        if self.limit > 0 && self.undo.len() > self.limit {
            let excess = self.undo.len() - self.limit;
            self.undo.drain(..excess);
        }
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn is_grouping(&self) -> bool {
        self.depth > 0
    }

    pub fn clear(&mut self) {
        self.generation += 1;
        self.undo.clear();
        self.redo.clear();
        self.pending = None;
        self.pending_of.clear();
        self.depth = 0;
        self.answers.clear();
        self.once.clear();
    }

    /// Fold the top undo entry into the one below it, so one press undoes
    /// both. The two stay a valid chain: the top entry's steps are over the
    /// state the lower entry's steps produce, and undo replays the merged
    /// entry back to front.
    pub fn merge_top_two(&mut self) {
        if self.undo.len() < 2 {
            return;
        }
        self.generation += 1;
        let top = self.undo.pop().unwrap();
        let into = self.undo.last_mut().unwrap();
        into.steps.extend(top.steps);
        top.of.iter().for_each(|r| push_range(&mut into.of, r.0, r.1));
        into.until = into.until.max(top.until);
    }

    /// A new local edit drops what could be redone, unless the edit is
    /// untracked: then redo is carried over it like undo.
    pub fn clear_redo(&mut self) {
        if self.untracked == 0 {
            self.redo.clear();
        }
    }

    /// Until the matching [`History::end_untracked`], steps pushed for undo
    /// make no entry and clear no redo. Each one is a change the user did
    /// not make (a host's automatic edit), so undo must skip it and still
    /// find the entries around it in the right place: they are rebased over
    /// the step as they are over a remote one, except that text put inside
    /// text an entry takes away goes with it. Nestable.
    pub fn begin_untracked(&mut self) {
        self.untracked += 1;
    }

    pub fn end_untracked(&mut self) {
        self.untracked = self.untracked.saturating_sub(1);
        if self.untracked == 0 {
            self.untracked_takes.clear();
            self.settle();
        }
    }

    pub fn is_untracked(&self) -> bool {
        self.untracked > 0
    }

    pub fn can_undo(&self) -> bool {
        top_full(&self.undo).is_some() || self.pending.as_ref().is_some_and(|p| !p.is_empty())
    }

    pub fn can_redo(&self) -> bool {
        top_full(&self.redo).is_some()
    }

    /// Id of the entry the next undo takes, 0 when there is none.
    pub fn undo_id(&self) -> u64 {
        match &self.pending {
            Some(p) if !p.is_empty() => self.next_id,
            _ => top_full(&self.undo).map_or(0, |g| g.id),
        }
    }

    /// Id of the entry the next redo takes, 0 when there is none.
    pub fn redo_id(&self) -> u64 {
        top_full(&self.redo).map_or(0, |g| g.id)
    }

    /// Record `steps` as a new undo entry.
    fn push_new(&mut self, steps: Vec<Entry>, of: Edit) {
        let id = self.next_id;
        self.next_id += 1;
        let until = of.iter().map(|r| r.1).max().unwrap_or_default();
        self.undo.push(Group { id, steps, of, until });
        self.trim();
    }

    /// Start (or extend, if already grouping) a transaction: steps pushed via
    /// `push_undo` until the matching `end_group()` coalesce into one undo
    /// entry. Nestable — only the outermost pair flushes.
    pub fn begin_group(&mut self) {
        self.generation += 1;
        self.depth += 1;
        if self.pending.is_none() {
            self.pending = Some(Vec::new());
        }
    }

    /// Close one `begin_group()`. At depth 0, flushes any buffered steps onto
    /// `undo` as a single group (a group that ended up empty — every step
    /// pushed inside it was itself a no-op — pushes nothing).
    pub fn end_group(&mut self) {
        self.generation += 1;
        if self.depth > 0 {
            self.depth -= 1;
        }
        if self.depth == 0 {
            if let Some(g) = self.pending.take() {
                let of = std::mem::take(&mut self.pending_of);
                if g.is_empty() {
                    let unused = self.next_id;
                    self.answers.retain(|(id, _)| *id != unused);
                    self.once.retain(|id| *id != unused);
                } else {
                    self.push_new(g, of);
                }
            }
        }
    }

    /// Whether the group that is open has steps.
    pub fn has_pending(&self) -> bool {
        self.pending.as_ref().is_some_and(|g| !g.is_empty())
    }

    /// Push one forward-application step. While a group is open (between
    /// `begin_group`/`end_group`), buffers into it instead of pushing a new
    /// top-level entry. `next` is the number of the unconfirmed step it is the
    /// inverse of, which goes on that list after this.
    pub fn push_undo(&mut self, s: Step, next: u64) {
        self.push_item(Entry::from(s).taking_back(next, next + 1));
    }

    /// [`History::push_undo`] for a step that puts back what the `Replace`
    /// about to be numbered `next` takes with the text it deletes.
    pub fn push_restore(&mut self, s: Step, next: u64) {
        self.push_item(Entry::restoring(s, next));
    }

    /// [`History::push_undo`] for the inverse of a `Replace` going onto the
    /// unconfirmed list with serial `link`.
    pub fn push_undo_linked(&mut self, s: Step, next: u64, link: u64) {
        self.push_item(Entry::new(s, Some(link), Vec::new()).taking_back(next, next + 1));
    }

    /// What to call the next text to be moved.
    pub fn next_move(&mut self) -> u64 {
        self.next_move += 1;
        self.next_move - 1
    }

    /// Note that the open group's step linked to `taken` deleted `len` units
    /// at `at` of its text which the one linked to `put` inserted elsewhere,
    /// as its whole text. Returns what to call each half to the peers' side.
    pub fn note_move(&mut self, taken: u64, at: usize, put: u64, len: usize) -> [(u64, Moved); 2] {
        let id = self.next_move();
        let halves = [(taken, at), (put, 0)].map(|(link, at)| {
            (
                link,
                Moved {
                    id,
                    unit: 0,
                    at,
                    len,
                },
            )
        });
        for (link, half) in &halves {
            let steps = self.pending.iter_mut().flatten();
            for step in steps.filter(|s| s.link == Some(*link)) {
                step.moved.push(half.clone());
            }
        }
        let looks = self.pending.iter_mut().flatten().rev();
        for look in looks.take_while(|e| !e.step.is_replace()) {
            look.look = Some(id);
        }
        halves
    }

    /// The step with serial `serial` is about to take out `[from, to)`, for
    /// [`History::put_back_in`] to have some of it put in again.
    pub fn take_out(&mut self, serial: u64, from: usize, to: usize) {
        if self.untracked == 0 {
            return;
        }
        // By entry, from the newest on. A stack at a time: neither is over a
        // document that the other leads to.
        let mut older = Older::new();
        let mut units = Traced::whole(from, to);
        if let Some(steps) = &self.pending {
            units.pass(steps.iter().rev());
            older.push((self.next_id, units.ranges()));
        }
        for group in self.undo.iter().rev() {
            units.pass(group.steps.iter().rev());
            older.push((group.id, units.ranges()));
        }
        let mut units = Traced::whole(from, to);
        for group in self.redo.iter().rev() {
            units.pass(group.steps.iter());
            older.push((group.id, units.ranges()));
        }
        self.untracked_takes.push(Taken { serial, older });
    }

    /// The next text put in is the `len` units from `from` on of what the step
    /// with serial `taken` took out. `None` is for text that is new.
    pub fn put_back_in(&mut self, taken: Option<(u64, usize, usize)>) {
        self.moving.clear();
        let Some((serial, from, len)) = taken else { return };
        let Some(taken) = self.untracked_takes.iter().find(|t| t.serial == serial) else { return };
        let part = |r: &(usize, usize)| {
            let (a, b) = (r.0.max(from), r.1.min(from + len));
            (a < b).then(|| (a - from, b - from))
        };
        let parts = |of: &Ranges| of.iter().filter_map(part).collect();
        self.moving = taken.older.iter().map(|(id, of)| (*id, parts(of))).collect();
    }

    /// Note that the open group answers a suggestion. Without one there is
    /// no entry to give way with, and nothing is noted.
    pub fn note_answer(&mut self, answer: Answer) {
        if self.pending.is_none() || self.untracked > 0 {
            return;
        }
        let id = self.next_id;
        match self.answers.last_mut() {
            Some((of, answers)) if *of == id => answers.push(answer),
            _ => {
                let live: Vec<u64> = self.undo.iter().chain(&self.redo).map(|g| g.id).collect();
                self.answers.retain(|(id, _)| live.contains(id));
                self.answers.push((id, vec![answer]));
            }
        }
    }

    /// Note that the open group is meant once, however many people do the
    /// same at one moment. Without a group there is no entry to give up, and
    /// nothing is noted.
    pub fn note_once(&mut self) {
        if self.pending.is_none() || self.untracked > 0 || self.once.last() == Some(&self.next_id) {
            return;
        }
        let live: Vec<u64> = self.undo.iter().map(|g| g.id).collect();
        self.once.retain(|id| live.contains(id));
        self.once.push(self.next_id);
    }

    /// The undo entries that are meant once, each with the own numbers of the
    /// steps that made it and the number after the last of them.
    pub fn meant_once(&self) -> impl Iterator<Item = (u64, &Edit, u64)> {
        let entry = |id: &u64| self.undo.iter().find(|g| g.id == *id);
        self.once.iter().filter_map(entry).map(|g| (g.id, &g.of, g.until))
    }

    /// The undo entry `id` is a peer's from now on, whose batch began with the
    /// very steps that made it. It goes without being undone. The entries
    /// under it are carried over what it did as over any peer's steps, and
    /// those above it were made over that.
    pub fn give_up(&mut self, id: u64) {
        let Some(at) = self.undo.iter().position(|g| g.id == id) else { return };
        self.generation += 1;
        let above = self.undo.split_off(at + 1);
        let group = self.undo.pop().map_or_else(Vec::new, |g| g.steps);
        // What the entry takes back, done again, is what it was made of, over
        // the document the entries under it lead to.
        let did: Vec<Step> = group.iter().map(|e| e.step.invert()).collect();
        self.unsettled |= did.iter().any(moves_sentinels);
        let peers = did.into_iter().map(Passing::from).collect();
        let over = Over { peers, ..self.over() };
        let none_left = rebase_topdown(&mut self.undo, over, Replay::BackToFront, &|_| None);
        self.settled.extend(none_left);
        self.undo.extend(above);
        self.once.retain(|once| *once != id);
        self.answers.retain(|(of, _)| *of != id);
    }

    /// The undo entries that gave a suggestion the other answer than one of
    /// `theirs`, or any answer to one of `changed`, and whose deletes, or some
    /// of them, are still unconfirmed:
    /// their serials start at `first`. An answer to a changed format deletes
    /// nothing, so there its steps count, the first unconfirmed of which has
    /// the own number `first_id`.
    pub fn outdone(
        &self,
        theirs: &[Answer],
        changed: &HashMap<String, bool>,
        first: u64,
        first_id: u64,
    ) -> Vec<u64> {
        if self.answers.is_empty() {
            return Vec::new();
        }
        let against = |a: &Answer| {
            changed.contains_key(&a.suggestion)
                || theirs
                    .iter()
                    .any(|t| t.suggestion == a.suggestion && t.accept != a.accept)
        };
        let of_format = |e: &Entry| match &e.step {
            Step::MarkAttr { key, .. } => mark_attr::was(key).is_some(),
            Step::BlockAttr { key, .. } => attr::was(key).is_some(),
            _ => false,
        };
        let unsent = |g: &Group| {
            g.steps.iter().any(|e| e.link.is_some_and(|l| l >= first))
                || (g.until > first_id && g.steps.iter().any(of_format))
        };
        self.answers
            .iter()
            .filter(|(_, answers)| answers.iter().any(against))
            .map(|(id, _)| *id)
            .filter(|id| self.undo.iter().any(|g| g.id == *id && unsent(g)))
            .collect()
    }

    /// Forget the redo entry `id` on top, and return what it had answered. The
    /// entries under it are over the document it would lead to, and are
    /// carried back over it. What its undo applied does not say how far: the
    /// repair of a table after it has moved them too.
    pub fn forget_redo(&mut self, id: u64) -> Vec<Answer> {
        self.generation += 1;
        if self.redo_id() == id {
            self.redo.retain(|g| !g.steps.is_empty());
            let group = self.redo.pop().map_or_else(Vec::new, |g| g.steps);
            let over = Over {
                peers: group.iter().rev().map(|e| e.step.invert().into()).collect(),
                ..self.over()
            };
            let none_left = rebase_topdown(&mut self.redo, over, Replay::FrontToBack, &|_| None);
            self.settled.extend(none_left);
        }
        let at = self.answers.iter().position(|(of, _)| *of == id);
        at.map_or_else(Vec::new, |at| self.answers.remove(at).1)
    }

    fn push_item(&mut self, item: Entry) {
        if item.step.is_empty() {
            return;
        }
        if self.untracked > 0 {
            // The pushed step inverts the one just applied, and the stacks
            // are still over the document from before it.
            let older = match item.step {
                Step::Replace(_) => std::mem::take(&mut self.moving),
                _ => Older::new(),
            };
            self.carry_over_untracked(item.step.invert(), older);
            return;
        }
        self.generation += 1;
        let made = item.takes_back.unwrap_or_default();
        let made = [made.0, made.1].map(|n| n.wrapping_add(self.kept_ahead));
        match &mut self.pending {
            Some(buf) => {
                buf.push(item);
                push_range(&mut self.pending_of, made[0], made[1]);
            }
            None => self.push_new(vec![item], vec![(made[0], made[1])]),
        }
    }

    /// Push an already-assembled group of steps as one top-level undo entry
    /// (used by `Editor::redo` when replaying a whole batched group forward).
    /// `until` is the number after those of the steps that did.
    pub fn push_undo_group(&mut self, id: u64, steps: Vec<Entry>, of: Edit, until: u64) {
        self.generation += 1;
        if steps.is_empty() {
            self.settled.push(of.clone());
        }
        self.undo.push(Group { id, steps, of, until });
        self.trim();
    }

    /// Put an entry for `of` without steps on the stack that `replayed` adds to,
    /// for [`History::add_to_top`] to fill.
    pub fn push_empty(&mut self, id: u64, of: Edit, until: u64, replayed: Replayed) {
        self.generation += 1;
        self.settled.retain(|e| *e != of);
        let group = Group { id, steps: Vec::new(), of, until };
        match replayed {
            Replayed::Undo => self.redo.push(group),
            Replayed::Redo => self.undo.push(group),
        }
    }

    /// The ids and edits of the emptied entries that the next undo, or redo,
    /// could take.
    pub fn emptied(&self, replayed: Replayed) -> impl Iterator<Item = (u64, &Edit)> {
        let stack = match replayed {
            Replayed::Undo => &self.undo,
            Replayed::Redo => &self.redo,
        };
        stack.iter().rev().take_while(|g| g.steps.is_empty()).map(|g| (g.id, &g.of))
    }

    /// The edit with step `n` if the next undos come to it.
    pub fn edit_with(&self, n: u64) -> Option<&Edit> {
        let mut edits = self.undo.iter().map(|g| &g.of);
        edits.find(|of| of.iter().any(|r| (r.0..r.1).contains(&n)))
    }

    /// The edit with step `n` if it is on the undo stack with nothing left.
    pub fn waits(&self, n: u64) -> Option<&Edit> {
        let emptied = self.undo.iter().filter(|g| g.steps.is_empty());
        emptied.map(|g| &g.of).find(|of| of.iter().any(|r| (r.0..r.1).contains(&n)))
    }

    /// Whether the next undo would take `of`.
    pub fn is_next(&self, of: &Edit) -> bool {
        self.undo.last().is_some_and(|g| g.of == *of)
    }

    /// The edit `of` is made again, and the page is not the same without it.
    pub fn stands_again(&mut self, of: &Edit) {
        self.settled.retain(|e| e != of);
    }

    /// Forget the entries of which nothing is left.
    pub fn forget_emptied(&mut self) {
        self.undo.retain(|g| !g.steps.is_empty());
        self.redo.retain(|g| !g.steps.is_empty());
    }

    /// Push an already-assembled group of steps as one top-level redo entry
    /// (used by `Editor::undo` when unwinding a whole batched group).
    pub fn push_redo_group(&mut self, id: u64, steps: Vec<Entry>, of: Edit) {
        self.generation += 1;
        if steps.is_empty() {
            self.settled.push(of.clone());
        }
        self.redo.push(Group { id, steps, of, until: 0 });
    }

    /// Add to the entry on top of the redo stack, or of the undo stack for a
    /// redo, what takes back `steps`: changes made after it, to the document it
    /// is over, which belong to it. `entries` is what takes them back, in their
    /// order.
    pub fn add_to_top(&mut self, steps: &[Step], mut entries: Vec<Entry>, replayed: Replayed) {
        match replayed {
            Replayed::Undo => {
                entries.reverse();
                if let Some(top) = self.redo.last_mut() {
                    entries.append(&mut top.steps);
                    top.steps = entries;
                }
            }
            Replayed::Redo => {
                if let Some(top) = self.undo.last_mut() {
                    top.steps.append(&mut entries);
                }
            }
        }
        self.rebase_under(steps, replayed);
    }

    /// The last edits of which nothing is left to undo or to redo. The others
    /// have been told of the ones before with earlier undos.
    pub fn last_settled(&self) -> Edit {
        let first = self.settled.len().saturating_sub(SETTLED_TOLD);
        let mut last = self.settled[first..].concat();
        last.sort_unstable();
        last
    }

    /// The kept numbers of the steps of all edits of which nothing is left to undo
    /// or to redo.
    pub fn settled(&self) -> impl Iterator<Item = (u64, u64)> + '_ {
        self.settled.iter().flatten().copied()
    }

    /// The edit that the last undo took back, if the redo of that is next, or
    /// that the last redo made again, if nothing in an open group came after it.
    pub fn top_edit(&self, replayed: Replayed) -> Option<&Edit> {
        let stack = match replayed {
            Replayed::Undo => &self.redo,
            Replayed::Redo if self.pending.as_ref().is_some_and(|p| !p.is_empty()) => return None,
            Replayed::Redo => &self.undo,
        };
        stack.last().map(|g| &g.of)
    }

    /// From now on the step with number `n` on the unconfirmed list has the
    /// number `n + ahead` for good.
    pub fn keep_numbers(&mut self, ahead: u64) {
        self.kept_ahead = ahead;
    }

    /// Pop the most recent undo group, its id and the edit it is about, in push
    /// (forward-application) order. The caller replays it back-to-front.
    pub fn pop_undo(&mut self) -> Option<(u64, Vec<Entry>, Edit)> {
        self.generation += 1;
        self.seal_pending();
        self.settle();
        self.undo.pop().map(|g| (g.id, g.steps, g.of))
    }

    /// Pop the most recent redo group, its id and the edit it is about, in
    /// forward-application order. The caller replays it front-to-back.
    pub fn pop_redo(&mut self) -> Option<(u64, Vec<Entry>, Edit)> {
        self.generation += 1;
        self.seal_pending();
        self.settle();
        self.redo.pop().map(|g| (g.id, g.steps, g.of))
    }

    /// An open group's buffered steps sit above the top of `undo`, so an
    /// undo or redo inside the group must see them there first. Moves them
    /// onto `undo` as their own entry and leaves the group open, so steps
    /// pushed before the matching `end_group()` form the next entry. Without
    /// this, an undo mid-group (or after a `begin_group` whose `end_group`
    /// never came) pops an older entry that is not over the current doc.
    fn seal_pending(&mut self) {
        if let Some(buf) = self.pending.as_mut().filter(|b| !b.is_empty()) {
            let steps = std::mem::take(buf);
            let of = std::mem::take(&mut self.pending_of);
            self.push_new(steps, of);
        }
    }

    /// Rebase both chains over a just-applied remote step-list (over the same
    /// document the current top groups are over). Keeps undo working mid-collab.
    ///
    /// Remote steps never join an open group (they are not ours to undo),
    /// but the group's buffered steps are the top of the undo chain, so they
    /// rebase first and the remote carries down from them into `undo`. The
    /// group stays open even if every buffered step rebases away.
    pub fn rebase_over(&mut self, remote: &[Step]) {
        if !remote.is_empty() {
            self.rebase_over_lost(remote, &|_| None, &[]);
        }
    }

    /// [`History::rebase_over`] for a peer's batch: `lost` says what the
    /// batch did to the text each still unconfirmed `Replace` deleted, and
    /// `renames` what that text is called since (see the module docs).
    pub fn rebase_over_lost(&mut self, remote: &[Step], lost: LostTo, renames: &[Rename]) {
        self.rename(renames);
        self.carry_over(remote.to_vec(), lost);
    }

    /// [`History::rebase_over_lost`] for a batch that moves text.
    pub(crate) fn rebase_over_moving(&mut self, steps: Vec<Step>, lost: LostTo, renames: &[Rename]) {
        self.rename(renames);
        self.generation += 1;
        self.unsettled = true;
        let mut carried = Carried { steps, dead: self.dead.clone(), lost };
        let mut redo = carried.clone();
        self.settled.extend(redo.under_stack(&mut self.redo, Replay::FrontToBack));
        if let Some(buf) = self.pending.take() {
            self.pending = Some(carried.under(buf, Replay::BackToFront));
        }
        self.settled.extend(carried.under_stack(&mut self.undo, Replay::BackToFront));
    }

    /// A peer set the attribute `key` of the block at `open` to `value` under the
    /// unconfirmed steps of ours that set it too, the first of which has the own
    /// number `first_id` or a later one. So `value` is what it goes back to with
    /// all of those undone, which the batch as it applies here does not show.
    pub fn stood_under(&mut self, open: usize, key: &str, value: Option<&String>, first_id: u64) {
        let unsent = self.undo.iter_mut().rev().take_while(|g| g.until > first_id);
        let groups = self.pending.iter_mut().chain(unsent.map(|g| &mut g.steps));
        let mut open = open;
        let mut first = None;
        for entry in groups.flat_map(|steps| steps.iter_mut().rev()) {
            match &mut entry.step {
                Step::Replace(cs) => match map_open(open, cs) {
                    Some(at) => open = at,
                    None => break,
                },
                Step::BlockAttr { open_pos, key: k, value, .. } if *open_pos == open && k == key => {
                    first = Some(value);
                }
                _ => {}
            }
        }
        if let Some(first) = first {
            *first = value.cloned();
        }
    }

    /// [`History::rebase_over`] for what the undo or redo in hand did beyond
    /// its entry's own steps. The entry it leaves on the other stack will take
    /// that back too, so the ones there are not over it.
    pub fn rebase_under(&mut self, steps: &[Step], replayed: Replayed) {
        if steps.is_empty() {
            return;
        }
        self.generation += 1;
        self.unsettled |= steps.iter().any(moves_sentinels);
        let over = Over {
            peers: steps.iter().cloned().map(Passing::from).collect(),
            ..self.over()
        };
        match replayed {
            Replayed::Undo => {
                let none_left = rebase_topdown(&mut self.undo, over, Replay::BackToFront, &|_| None);
                self.settled.extend(none_left);
            }
            Replayed::Redo => {
                let none_left = rebase_topdown(&mut self.redo, over, Replay::FrontToBack, &|_| None);
                self.settled.extend(none_left);
            }
        }
    }

    /// The own numbers at which the edits begin and end that a press can still
    /// undo or redo, or that peers are to hear of as done with.
    pub(crate) fn told_apart(&self, out: &mut Vec<u64>) {
        let entries = self.undo.iter().chain(&self.redo).map(|g| &g.of);
        let all = entries.chain(&self.settled).chain([&self.pending_of]).flatten();
        out.extend(all.flat_map(|r| [r.0, r.1]));
    }

    /// Some of the unconfirmed steps were `joined`, and `step` has what they are
    /// now. An entry that takes back the steps of one run each takes back what
    /// they became.
    pub(crate) fn join<'a>(&mut self, joined: &Joined, step: impl Fn(u64) -> &'a Step) {
        let groups = self.undo.iter_mut().chain(&mut self.redo).map(|g| &mut g.steps);
        for entries in groups.chain(&mut self.pending) {
            join_entries(entries, joined, &step);
        }
        self.dead().renumber(joined);
    }

    /// Where the texts that went from the document were in it, which follows
    /// every change to it.
    pub fn dead(&mut self) -> &mut Dead {
        Arc::make_mut(&mut self.dead)
    }

    /// What the stacks are carried over, with nothing in it yet.
    fn over(&self) -> Over {
        Over {
            dead: self.dead.clone(),
            ..Over::default()
        }
    }

    /// Give the text the entries put back its new names, in turn.
    fn rename(&mut self, renames: &[Rename]) {
        if renames.is_empty() {
            return;
        }
        let groups = self.undo.iter_mut().chain(&mut self.redo).map(|g| &mut g.steps);
        for entry in groups.chain(&mut self.pending).flatten() {
            if let Step::Replace(cs) = &mut entry.step {
                renames.iter().for_each(|r| cs.names.rename_inserted(r));
            }
        }
    }

    /// The server took the unconfirmed steps before the `Replace` with serial
    /// `first`, and what they deleted has the names `renames` gives it.
    pub fn confirmed(&mut self, renames: &[Rename], first: u64) {
        if renames.is_empty() {
            return;
        }
        self.rename(renames);
        self.dead().rename(renames);
        // An image a peer changed while it was being deleted comes back as
        // it was here, which is not text the server ever saw go.
        let groups = self.undo.iter_mut().chain(&mut self.redo).map(|g| &mut g.steps);
        for entry in groups.chain(&mut self.pending).flatten() {
            if let Step::Replace(cs) = &mut entry.step {
                cs.names.back.retain(|n| !matches!(n.by, By::Own(serial) if serial < first));
            }
        }
    }

    /// `older` says what of the text it puts in was there before each entry.
    fn carry_over_untracked(&mut self, step: Step, older: Older) {
        self.unsettled |= moves_sentinels(&step);
        let over = Over { host: vec![step], older, ..self.over() };
        self.carry_all_over(over, &|_| None);
    }

    fn carry_over(&mut self, peers: Vec<Step>, lost: LostTo) {
        self.unsettled |= peers.iter().any(moves_sentinels);
        let peers = peers.into_iter().map(Passing::from).collect();
        self.carry_all_over(Over { peers, ..self.over() }, lost);
    }

    fn carry_all_over(&mut self, mut over: Over, lost: LostTo) {
        self.generation += 1;
        let none_left = rebase_topdown(&mut self.redo, over.clone(), Replay::FrontToBack, lost);
        self.settled.extend(none_left);
        if let Some(buf) = self.pending.take() {
            over.enter(self.next_id);
            self.pending = Some(rebase_group(buf, &mut over, Replay::BackToFront, lost));
        }
        self.settled.extend(rebase_topdown(&mut self.undo, over, Replay::BackToFront, lost));
    }

    /// Take the block tokens out of every entry that another edit left it one
    /// half of a block of. For when an edit is through: an op can take several
    /// steps, and in between an entry may miss a half the next step puts back.
    /// Returns whether there was something to look for.
    pub fn settle(&mut self) -> bool {
        if !std::mem::take(&mut self.unsettled) {
            return false;
        }
        let mut over = self.over();
        self.settled.extend(even_topdown(&mut self.redo, over.clone(), Replay::FrontToBack));
        if let Some(buf) = &mut self.pending {
            buf.reverse();
            even_out(buf, &mut over, Replay::BackToFront);
            buf.reverse();
        }
        self.settled.extend(even_topdown(&mut self.undo, over, Replay::BackToFront));
        let forgotten = self.settled.len().saturating_sub(SETTLED_KEPT);
        self.settled.drain(..forgotten);
        true
    }

    /// Carry the undo entries over `swap`: the document they are over has
    /// those two stretches the other way round.
    pub fn swap_undo(&mut self, swap: Swap) {
        swap_topdown(&mut self.undo, swap, Replay::BackToFront);
    }

    /// [`History::swap_undo`] for the redo entries.
    pub fn swap_redo(&mut self, swap: Swap) {
        swap_topdown(&mut self.redo, swap, Replay::FrontToBack);
    }
}

/// See [`History::join`].
fn join_entries<'a>(entries: &mut Vec<Entry>, joined: &Joined, step: &impl Fn(u64) -> &'a Step) {
    let mut at = 0usize;
    let mut out = 0usize;
    while at < entries.len() {
        let run = entries[at].takes_back.and_then(|(from, _)| joined.run_of(from));
        let all = run.map(|r| (r, (r.to - r.from) as usize)).filter(|&(r, len)| {
            let each = entries[at..].iter().zip(r.from..r.to);
            at + len <= entries.len() && each.clone().all(|(e, n)| e.takes_back == Some((n, n + 1)))
        });
        let (from, len) = (at, all.map_or(1, |a| a.1));
        let now = all.map_or(1, |a| a.0.len as usize);
        for i in 0..now {
            entries.swap(out + i, from + i);
            let entry = &mut entries[out + i];
            entry.link = entry.link.map(|serial| joined.serial(serial));
            if let Some((run, _)) = all {
                let n = run.at + i as u64;
                entry.step = takes_back(step(n), &entry.step);
                entry.takes_back = Some((n, n + 1));
                continue;
            }
            if let Step::Replace(cs) = &mut entry.step {
                joined.names(&mut cs.names);
            }
            entry.takes_back = entry.takes_back.and_then(|(from, to)| {
                let whole = run.map_or(true, |r| from == to && from == r.from);
                let end = if from < to { joined.step(to - 1) + 1 } else { joined.step(to) };
                whole.then(|| (joined.step(from), end))
            });
        }
        (at, out) = (at + len, out + now);
    }
    entries.truncate(out);
}

/// The inverse of `step`, where `part` is that of the first of the steps that
/// were joined into it.
fn takes_back(step: &Step, part: &Step) -> Step {
    let mut inverse = step.invert();
    if let (Step::Replace(cs), Step::Replace(part)) = (&mut inverse, part) {
        let spans = part.sections.iter().find_map(|s| match s {
            Section::Replace { deleted_spans, .. } => deleted_spans.first(),
            Section::Retain(_) => None,
        });
        cs.fill_insert_author(spans.map_or(0, |s| s.1));
    }
    inverse
}

/// What the stacks are carried over: the changes of peers, and then those
/// the entries themselves are answerable for. A peer's text inside text an
/// entry deletes stays, since it is not the user's to take away. A host's (an
/// address filled in for the image the user pasted) belongs to the text it
/// was put in and goes with it: undo would otherwise leave it behind alone.
/// So does a block token an entry above gave up (see [`even_out`]).
#[derive(Clone, Default)]
struct Over {
    peers: Vec<Passing>,
    host: Vec<Step>,
    /// The parts of the document the first of `host` is over that the current
    /// one does not have: what the entries above put back. A host never saw
    /// that text, so its own is not inside it, whichever side it lands on.
    absent: Ranges,
    /// What of the text that `host` puts in was there before each entry, if it
    /// only moved it. That is no more the entry's to take away than a peer's.
    older: Older,
    /// The same for the entry in hand.
    stays: Ranges,
    dead: Arc<Dead>,
}

impl Over {
    /// The entry with `id` is next.
    fn enter(&mut self, id: u64) {
        let of = self.older.iter().find(|o| o.0 == id);
        self.stays = of.map_or_else(Ranges::new, |o| o.1.clone());
    }

    /// The entry in hand takes along the parts `cuts` of the text put in.
    fn absorbed(&mut self, cuts: &[(usize, usize)]) {
        let of_entries = self.older.iter_mut().map(|o| &mut o.1);
        for ranges in of_entries.chain([&mut self.stays]) {
            *ranges = after_cuts(ranges, cuts);
        }
    }
}

/// `ranges` of a text once the parts `cuts` of it are gone.
fn after_cuts(ranges: &[(usize, usize)], cuts: &[(usize, usize)]) -> Ranges {
    let gone = |upto: usize| cuts.iter().map(|c| c.1.min(upto).saturating_sub(c.0)).sum::<usize>();
    let left = ranges.iter().map(|r| (r.0 - gone(r.0), r.1 - gone(r.1)));
    left.filter(|r| r.0 < r.1).collect()
}

/// A batch that moves text, on the way down a stack.
#[derive(Clone)]
struct Carried<'a> {
    steps: Vec<Step>,
    dead: Arc<Dead>,
    lost: LostTo<'a>,
}

impl Carried<'_> {
    /// Returns the edits of the groups of which nothing is left.
    fn under_stack(&mut self, stack: &mut Vec<Group>, replay: Replay) -> Vec<Edit> {
        let mut none_left = Vec::new();
        for group in stack.iter_mut().rev().filter(|g| !g.steps.is_empty()) {
            group.steps = self.under(std::mem::take(&mut group.steps), replay);
            if group.steps.is_empty() {
                none_left.push(group.of.clone());
            }
        }
        stack.retain(|g| !g.of.is_empty() || !g.steps.is_empty());
        none_left
    }

    /// One group after the batch, which is then the batch under the group.
    fn under(&mut self, group: Vec<Entry>, replay: Replay) -> Vec<Entry> {
        let mut entries = group;
        // Of text that both moved the entry has to lose what the peer took, as
        // it does over a delete. And the steps say more than a move does: which
        // cell the text went to, so that it goes along when an undo of ours puts
        // that cell back.
        let own = entries.iter().any(|e| !e.moved.is_empty());
        let runs = if own { Vec::new() } else { moves::runs(&self.steps) };
        let in_turn = |i: usize| match replay {
            Replay::BackToFront => &entries[entries.len() - 1 - i].step,
            Replay::FrontToBack => &entries[i].step,
        };
        let along = !runs.is_empty() && moves::reach((0..entries.len()).map(in_turn), &self.steps, &runs);
        let steps = std::mem::take(&mut self.steps);
        let parts = moves::parts(steps, if along { &runs } else { &[] });
        let mut parts = parts.into_iter().peekable();
        // What the batch did to text of ours is told once.
        let mut told = false;
        while parts.peek().is_some() || !told {
            let mut steps: Vec<Passing> = Vec::new();
            while let Some(Part::Step(step)) = parts.next_if(|part| matches!(part, Part::Step(_))) {
                steps.push(step.into());
            }
            if !steps.is_empty() || !told {
                let mut over = Over { peers: steps, dead: self.dead.clone(), ..Over::default() };
                let lost: LostTo = if told { &|_| None } else { self.lost };
                entries = rebase_group(entries, &mut over, replay, lost);
                self.steps.extend(over.peers.into_iter().map(Passing::into_step));
                self.steps.extend(over.host);
                told = true;
            }
            if let Some(Part::Move(moved)) = parts.next() {
                let (under, below) = under_move(entries, moved, replay);
                entries = under;
                self.steps.extend(below.into_iter().flat_map(|moved| moved.steps()));
            }
        }
        entries
    }
}

/// `group` after `moved`, and that under the group.
fn under_move(group: Vec<Entry>, moved: Move, replay: Replay) -> (Vec<Entry>, Option<Move>) {
    let mut entries = group;
    if replay == Replay::BackToFront {
        entries.reverse();
    }
    let mut moved = Some(moved);
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let Some(over) = &moved else {
            out.push(entry);
            continue;
        };
        let (steps, reordered, below) = over.over(&entry.step);
        // Names of parts of its text by their place in it are off then.
        let link = entry.link.filter(|_| !reordered);
        out.extend(steps.into_iter().map(|step| Entry { step, link, takes_back: None, ..entry.clone() }));
        moved = below;
    }
    if replay == Replay::BackToFront {
        out.reverse();
    }
    (out, moved)
}

/// Which units of a text there are on the way down a stack, and where.
struct Traced {
    /// `(unit, position, length)`, ascending.
    there: Vec<(usize, usize, usize)>,
    /// Units that an entry puts back somewhere else, which are there further
    /// down as well.
    moved: Ranges,
}

impl Traced {
    fn whole(from: usize, to: usize) -> Self {
        Traced { there: vec![(0, from, to - from)], moved: Ranges::new() }
    }

    fn pass<'a>(&mut self, entries: impl Iterator<Item = &'a Entry>) {
        for entry in entries {
            let Step::Replace(cs) = &entry.step else { continue };
            let mut left = Vec::new();
            let (mut old, mut new, mut off) = (0usize, 0usize, 0usize);
            for s in &cs.sections {
                let (len, put) = match s {
                    Section::Retain(n) => (*n, *n),
                    Section::Replace { ins_len_u16, del_len_u16, .. } => (*del_len_u16, *ins_len_u16),
                };
                for &(unit, at, n) in &self.there {
                    let (from, to) = (at.max(old), (at + n).min(old + len));
                    if from >= to {
                        continue;
                    }
                    if matches!(s, Section::Retain(_)) {
                        left.push((unit + from - at, new + from - old, to - from));
                        continue;
                    }
                    for m in &entry.moved {
                        let (a, b) = ((off + from - old).max(m.at), (off + to - old).min(m.at + m.len));
                        if a < b {
                            let unit = unit + (a + old - off) - at;
                            self.moved.push((unit, unit + b - a));
                        }
                    }
                }
                if matches!(s, Section::Replace { .. }) {
                    off += len;
                }
                (old, new) = (old + len, new + put);
            }
            self.there = left;
        }
    }

    fn ranges(&self) -> Ranges {
        let there = self.there.iter().map(|&(unit, _, n)| (unit, unit + n));
        let mut all: Ranges = there.chain(self.moved.iter().copied()).collect();
        all.sort_unstable();
        union(all, Ranges::new())
    }
}

/// Which end of a group is over the newest doc state: the entry its replay
/// applies first. Undo replays back to front, so an undo group's last entry
/// is; redo replays front to back, so a redo group's first entry is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Replay {
    BackToFront,
    FrontToBack,
}

impl Replay {
    /// What a style the entry sets has to look like to be replayed.
    fn form(self) -> Form {
        match self {
            Replay::BackToFront => Form::Undo,
            Replay::FrontToBack => Form::Forward,
        }
    }
}

/// Rebase one group's entries over `over` (over the doc the group's
/// first-replayed entry is over), walking them in replay order. Returns the
/// rebuilt group in its stored order and carries `over` down below it.
fn rebase_group(group: Vec<Entry>, over: &mut Over, replay: Replay, lost: LostTo) -> Vec<Entry> {
    let mut entries = group;
    let lost_by = |e: &Entry| e.link.and_then(lost);
    // The first of them, as far as the change is nowhere near.
    let mut passed = Vec::new();
    if replay == Replay::BackToFront {
        if over.host.is_empty() && entries.iter().all(|e| lost_by(e).is_none()) {
            let near = entries.iter_mut().rposition(|e| !glide(&mut e.step, &mut over.peers));
            let near = near.map_or(0, |i| i + 1);
            for e in &mut entries[near..] {
                e.takes_back = None;
            }
            if near == 0 {
                return entries;
            }
            passed = entries.split_off(near);
        }
        entries.reverse();
    }
    // Undone before it was sent, so no step of ours shows the peer made it.
    let made_by_peer = replay == Replay::FrontToBack
        && over
            .peers
            .iter()
            .find_map(Passing::change)
            .zip(entries.iter().find_map(|e| text_change(&e.step)))
            .is_some_and(|(theirs, ours)| same_rewrite(ours, theirs));
    if made_by_peer || entries.iter().any(|e| lost_by(e).is_some_and(|l| l.void)) {
        // The peer made this change, so it is not ours to take back or
        // repeat. The entries below are over the doc this group led to, and
        // get back from there the way it came.
        let mut down: Vec<Passing> = entries.iter().rev().map(|e| e.step.invert().into()).collect();
        down.append(&mut over.peers);
        over.peers = down;
        return Vec::new();
    }
    let mut rebuilt: Vec<Entry> = Vec::with_capacity(entries.len());
    // Moved units the peer deleted from the half of the move already passed.
    let mut gone = Units::new();
    // Styles for text an entry re-inserts, set after the entries that restore
    // what it had when it was deleted.
    let mut held: Vec<Step> = Vec::new();
    // Text a peer put back that the last `Replace` passed would have.
    let mut given = Ranges::new();
    for entry in entries {
        if !matches!(entry.step, Step::Replace(_)) {
            // list_before = true so the remote (list) keeps authority
            // (before=true) and the entry maps over it with before=false.
            let (peers, mut steps) = past_style(std::mem::take(&mut over.peers), &entry.step, true);
            if entry.restores && !given.is_empty() {
                steps = steps.iter().flat_map(|s| outside(s, &given)).collect();
            }
            let (host, steps) = rebase_lists(&over.host, &steps, true);
            (over.peers, over.host) = (peers, host);
            let live = steps.into_iter().filter(|s| !s.is_empty());
            rebuilt.extend(live.map(|step| Entry {
                restores: entry.restores,
                strips: entry.strips,
                look: entry.look,
                ..Entry::from(step)
            }));
            continue;
        }
        set_held(&mut held, &mut rebuilt, over, replay);
        let no_loss = Lost::default();
        let lost = lost_by(&entry).unwrap_or(&no_loss);
        given.clear();
        let entry = rebase_text(entry, over, lost, &mut gone, &mut held, &mut given);
        if !entry.step.is_empty() {
            rebuilt.push(entry);
        }
    }
    set_held(&mut held, &mut rebuilt, over, replay);
    if replay == Replay::BackToFront {
        rebuilt.reverse();
    }
    rebuilt.append(&mut passed);
    rebuilt
}

/// The peer had set these styles before the text came back, so the entries
/// below are over a doc that has them.
fn set_held(held: &mut Vec<Step>, rebuilt: &mut Vec<Entry>, over: &mut Over, replay: Replay) {
    for step in held.drain(..) {
        let (from, to) = match &step {
            Step::Mark { from, to, .. } | Step::MarkAttr { from, to, .. } => (*from, *to),
            Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. } => {
                (*open_pos, open_pos + 1)
            }
            Step::Replace(_) => continue,
        };
        rebuilt.push(Entry {
            restores: true,
            ..styled(&step, from, to, replay.form()).into()
        });
        over.host.push(step);
    }
}

/// Whether `entry` is only about what text looked like that the group it is in puts
/// back or moves.
pub(crate) fn is_look(entry: &Entry) -> bool {
    entry.restores || entry.strips || entry.look.is_some()
}

/// Whether `step` sets how many rows or columns a cell spans.
pub(crate) fn is_span(step: &Step) -> bool {
    matches!(step, Step::BlockAttr { key, .. } if [attr::COLSPAN, attr::ROWSPAN].contains(&key.as_str()))
}

/// Whether `cs` brings back cells somebody else deleted besides `own` of the
/// entry. A merge deletes the cells it takes in, so once they are back next to
/// the merged one, that one is a cell like them.
fn puts_back_cells_of_others(cs: &ChangeSet, own: &[Named], dead: &Dead) -> bool {
    let mut others = cs.names.back.iter().filter(|b| own.iter().all(|o| o.by != b.by));
    others.any(|b| dead.has_cell(b))
}

/// Rebase one `Replace` entry over `over`, and `over` over it. `given` gets the
/// places of the text a peer has put back in the entry's stead.
fn rebase_text(
    entry: Entry,
    over: &mut Over,
    lost: &Lost,
    gone: &mut Units,
    held: &mut Vec<Step>,
    given: &mut Ranges,
) -> Entry {
    let Entry {
        step,
        link,
        mut moved,
        repair,
        ..
    } = entry;
    let Step::Replace(mut cs) = step else {
        unreachable!("only a Replace has text")
    };
    let mut peers = std::mem::take(&mut over.peers);
    let host = std::mem::take(&mut over.host);

    // Moved text a peer deleted from its new place comes off the entry, and
    // goes back into the remote below it: the state under the entry has that
    // text again, and the entries there were recorded against it.
    if inserts(&cs) && !gone.is_empty() {
        let swallowed = insertion_point(&cs).is_some_and(|p| all_gone_at(&mut peers, p));
        let cut = whole_if_spent(&cs, &moved, places(&moved, gone), swallowed);
        if !cut.is_empty() {
            let (kept, again) = cs.without_inserted(&cut);
            take_out(&mut moved, &cut);
            over.peers.push(Step::Replace(again).into());
            cs = kept;
        }
    }

    let mut entry = Passing::from(Step::Replace(cs));
    for mut o in peers {
        if given.is_empty() && !o.puts_back_with(&entry) && o.pass(&mut entry) {
            over.peers.push(o);
            continue;
        }
        let o = o.into_step();
        let (Step::Replace(o_cs), Step::Replace(cs)) = (&o, entry.step()) else {
            over.peers.extend(o.map(entry.step(), true).into_iter().map(Passing::from));
            continue;
        };
        less_moved(&mut moved, cs, o_cs, gone);
        let met = meet(cs, o_cs, &over.dead);
        if let Some(same) = &met.same {
            take_out(&mut moved, same);
            let put = same.iter().flat_map(|r| inserted_places(cs, r.0, r.1));
            *given = union(std::mem::take(given), put.collect());
        }
        *given = met.theirs.map_ranges(given, false);
        over.peers.push(Step::Replace(met.theirs).into());
        entry = Step::Replace(met.ours).into();
    }
    let mut entry = entry.into_step();

    let mut absent = over.absent.clone();
    // How much text the steps of `host` seen so far put in.
    let mut put = 0usize;
    if let (Step::Replace(cs), false) = (&entry, host.is_empty()) {
        over.absent = cs.map_ranges(&over.absent, true);
    }
    for o in host {
        let (Step::Replace(o_cs), Step::Replace(cs)) = (&o, &entry) else {
            over.host.extend(o.map(&entry, true));
            continue;
        };
        // A host's text goes in front of what the entry inserts at the same
        // place, unless their order is known.
        let mut parts = std::collections::VecDeque::new();
        let mut first = o_cs.clone();
        while let Some(((_, section), Order::SplitTheirs(before))) = order_at(cs, &first, &over.dead) {
            let (less, rest) = split_insert(&first, section, before);
            parts.push_front((rest, true));
            first = less;
        }
        parts.push_front((first, false));
        for (part, before) in parts {
            let Step::Replace(cs) = &entry else { break };
            less_moved(&mut moved, cs, &part, gone);
            // `moved` counts in the entry's deleted text, which has to stay.
            let mut inside = if moved.is_empty() && !repair {
                cs.inserts_inside_deletes(&part, &absent)
            } else {
                Vec::new()
            };
            if !over.stays.is_empty() && !inside.is_empty() {
                let shifted = |r: &(usize, usize)| (r.0.saturating_sub(put), r.1.saturating_sub(put));
                let stays: Ranges = over.stays.iter().map(shifted).collect();
                inside = without(&inside, &stays);
            }
            let cuts: Ranges = inside.iter().map(|r| (r.0 + put, r.1 + put)).collect();
            over.absorbed(&cuts);
            put += part.inserted_text().len() - cuts.iter().map(|c| c.1 - c.0).sum::<usize>();
            let (mapped, down) = if inside.is_empty() {
                (cs.map(&part, before), part.map(cs, !before))
            } else {
                let (outside, take) = part.without_inserted(&inside);
                let mapped = cs.map(&outside, before);
                (take.compose(&mapped), outside.map(cs, !before))
            };
            *given = down.map_ranges(given, false);
            over.host.push(Step::Replace(down));
            entry = Step::Replace(mapped);
        }
        absent = o_cs.map_ranges(&absent, false);
    }

    if let Step::Replace(cs) = &entry {
        for s in &lost.restyled {
            if is_span(&s.step) && puts_back_cells_of_others(cs, &s.of, &over.dead) {
                continue;
            }
            for (at, _, len) in names::common(&cs.names.back, &s.of) {
                for (from, to) in inserted_places(cs, at, at + len) {
                    held.push(styled(&s.step, from, to, Form::Forward));
                }
            }
        }
    }
    Entry {
        step: entry,
        link: link.filter(|_| !lost.rewritten),
        moved,
        restores: false,
        strips: false,
        look: None,
        repair,
        takes_back: None,
    }
}

/// `other`, over the same document as `cs`, comes before it, and `moved` is what
/// of the text `cs` deletes another entry puts back somewhere else. What `other`
/// deletes of that goes to `gone`, and `moved` counts in the text left to `cs`.
fn less_moved(moved: &mut Vec<Moved>, cs: &ChangeSet, other: &ChangeSet, gone: &mut Units) {
    if moved.is_empty() || inserts(cs) {
        return;
    }
    let rewrites = cs.rewrites_in_deleted_images(other);
    let both = gone_with(cs, other, &rewrites);
    gone.extend(take_out(moved, &both));
    respace(moved, &both, &rewrites);
}

/// Take the block tokens out of `entries`, a group in replay order, that have
/// no partner in it, once it puts in or takes out more opens than closes, or
/// moves a token without its partner (see [`odd_in_moves`]).
/// Where another edit took one half of a block the group made, the other half
/// belongs to the block it was joined to, and no repair afterwards could tell
/// it from a token of that block. What the group no longer does goes on top of
/// `over`.
fn even_out(entries: &mut Vec<Entry>, over: &mut Over, replay: Replay) {
    // Leaving out one token can leave another without its partner, in the next
    // move of the same text.
    loop {
        let of_moves = odd_in_moves(entries);
        if of_moves.is_empty() {
            break;
        }
        leave_out(entries, of_moves, Vec::new(), over, replay);
    }
    let texts = entries.iter().filter_map(|e| text_change(&e.step));
    if texts.clone().map(ChangeSet::depth_change).sum::<isize>() == 0 {
        return;
    }
    let Some(whole) = texts.fold(None, |all: Option<ChangeSet>, cs| {
        Some(all.map_or_else(|| cs.clone(), |all| all.compose(cs)))
    }) else {
        return;
    };
    let (mut not_inserted, not_deleted) = whole.odd_tokens();
    // What was deleted has its place by name, and there a repair does find it
    // the partner it had.
    not_inserted.retain(|&(from, to)| {
        let back = names::slice(&whole.names.back, from, to);
        !back.iter().any(|n| over.dead.has(n))
    });
    let leaving = deleted_places(&whole, &not_deleted);
    let mut coming = inserted_units(&whole, &not_inserted);

    let mut cuts = vec![(Ranges::new(), Ranges::new()); entries.len()];
    for (entry, cuts) in entries.iter().zip(&mut cuts).rev() {
        if let Step::Replace(cs) = &entry.step {
            coming.retain_mut(|at| match cs.source_of(*at) {
                Source::Inserted(unit) => {
                    cuts.0.push((unit, unit + 1));
                    false
                }
                Source::Kept(before) => {
                    *at = before;
                    true
                }
            });
        }
        cuts.0.sort_unstable();
    }
    leave_out(entries, cuts, leaving, over, replay);
}

/// By entry, which units of its inserted and of its deleted text stay out.
type Cuts = Vec<(Ranges, Ranges)>;

/// The block tokens of a text that `entries` move of which the partner does not
/// move along any more, in the half that takes the text out and the half that
/// puts it in. Empty if there are none.
///
/// Whole blocks are moved. Once a peer has joined one of them to what is next to
/// it, its open token belongs to a block that is not moved, and taken elsewhere
/// it would leave that one without.
fn odd_in_moves(entries: &[Entry]) -> Cuts {
    let mut tokens: Vec<(u64, usize, isize)> = Vec::new();
    for entry in entries.iter().filter(|e| !e.moved.is_empty()) {
        let Some(cs) = text_change(&entry.step) else { continue };
        let text = if inserts(cs) { cs.inserted_text() } else { cs.invert().inserted_text() };
        for m in &entry.moved {
            let of_move = text.iter().skip(m.at).take(m.len).enumerate();
            let ways = of_move.map(|(i, &u)| (i, char::from_u32(u as u32).map_or(0, depth_step)));
            tokens.extend(ways.filter(|w| w.1 != 0).map(|(i, way)| (m.id, m.unit + i, way)));
        }
    }
    tokens.sort_unstable();
    tokens.dedup();
    let mut odd: Vec<(u64, usize, isize)> = Vec::new();
    for token in tokens {
        match odd.last() {
            Some(last) if (last.0, last.2, token.2) == (token.0, 1, -1) => drop(odd.pop()),
            _ => odd.push(token),
        }
    }
    if odd.is_empty() {
        return Cuts::new();
    }
    let units: Units = odd.into_iter().map(|(id, unit, _)| (id, unit, unit + 1)).collect();
    let cuts = entries.iter().map(|e| {
        let there = places(&e.moved, &units);
        match text_change(&e.step) {
            Some(cs) if inserts(cs) => (there, Ranges::new()),
            _ => (Ranges::new(), there),
        }
    });
    cuts.collect()
}

/// Leave `cuts` out of `entries`, a group in replay order, and with them the
/// tokens `leaving` of the document ahead of it, which the group deletes.
fn leave_out(entries: &mut Vec<Entry>, cuts: Cuts, mut leaving: Vec<usize>, over: &mut Over, replay: Replay) {
    // From what an entry used to leave to what it leaves now.
    let mut rest: Vec<Step> = Vec::new();
    let mut evened = Vec::with_capacity(entries.len());
    // Of the text that the group moves, what is not there to be taken any more.
    let mut gone = Units::new();
    for (mut entry, (mut not_inserted, mut not_deleted)) in std::mem::take(entries).into_iter().zip(cuts) {
        if text_change(&entry.step).is_some_and(inserts) {
            not_inserted = union(not_inserted, places(&entry.moved, &gone));
        }
        let mut own = None;
        match &entry.step {
            Step::Replace(cs) => {
                let inverse = cs.invert();
                leaving.retain_mut(|at| match inverse.source_of(*at) {
                    Source::Inserted(unit) => {
                        not_deleted.push((unit, unit + 1));
                        false
                    }
                    Source::Kept(after) => {
                        *at = after;
                        true
                    }
                });
                not_deleted.sort_unstable();
                if !not_inserted.is_empty() || !not_deleted.is_empty() {
                    let gone = if inserts(cs) { &not_inserted } else { &not_deleted };
                    take_out(&mut entry.moved, gone);
                    let (less, back) = cs.without(&not_inserted, &not_deleted);
                    own = Some(Step::Replace(back));
                    entry.step = Step::Replace(less);
                }
            }
            // The undo of what the group had made of a token it had just put
            // in, which now stays, and stays as it is.
            Step::Block { open_pos, .. } | Step::BlockAttr { open_pos, .. }
                if replay == Replay::BackToFront && leaving.contains(open_pos) =>
            {
                rest.insert(0, entry.step);
                continue;
            }
            _ => {}
        }
        if !entry.moved.is_empty() {
            let mut step = entry.step.clone();
            for left in &rest {
                if let (Step::Replace(cs), Step::Replace(left)) = (&step, left) {
                    less_moved(&mut entry.moved, cs, left, &mut gone);
                }
                step = step.map(left, false).pop().unwrap_or(step);
            }
        }
        let (below, steps) = rebase_list_over_single(&rest, &entry.step, true);
        rest = own.into_iter().chain(below).collect();
        let live = steps.into_iter().filter(|s| !s.is_empty());
        evened.extend(live.map(|step| Entry { step, ..entry.clone() }));
    }
    *entries = evened;
    over.host.extend(rest);
}

/// Where `parts` of what `cs` deletes are, before it, unit by unit.
fn deleted_places(cs: &ChangeSet, parts: &[(usize, usize)]) -> Vec<usize> {
    inserted_units(&cs.invert(), parts)
}

/// Where `cs` leaves `parts` of what it inserts, unit by unit.
fn inserted_units(cs: &ChangeSet, parts: &[(usize, usize)]) -> Vec<usize> {
    let places = parts.iter().flat_map(|&(from, to)| inserted_places(cs, from, to));
    places.flat_map(|(from, to)| from..to).collect()
}

/// Whether one of the successive changes `r` deletes both what is before
/// and what is behind the gap `p`.
fn all_gone_at(r: &mut [Passing], mut p: usize) -> bool {
    for step in r {
        if let Step::Replace(o) = step.step() {
            if swallows(o, p) {
                return true;
            }
            p = o.map_pos(p, crate::change::Assoc::After);
        }
    }
    false
}

/// Returns the edits of the groups of which nothing is left.
fn rebase_topdown(
    stack: &mut Vec<Group>,
    mut over: Over,
    replay: Replay,
    lost: LostTo,
) -> impl Iterator<Item = Edit> {
    let mut none_left = Vec::new();
    let old = std::mem::take(stack);
    let mut rebuilt: Vec<Group> = Vec::with_capacity(old.len());
    // Walk top (over the current doc) to bottom, group by group, so `over`
    // carries down past everything already unwound above each group.
    for Group { id, steps, of, until } in old.into_iter().rev() {
        let was_full = !steps.is_empty();
        over.enter(id);
        let steps = rebase_group(steps, &mut over, replay, lost);
        if was_full && steps.is_empty() {
            none_left.push(of.clone());
        }
        if !of.is_empty() || !steps.is_empty() {
            rebuilt.push(Group { id, steps, of, until });
        }
    }
    rebuilt.reverse();
    *stack = rebuilt;
    none_left.into_iter()
}

/// [`even_out`] every group of `stack`, and carry down what each gives up.
fn even_topdown(stack: &mut Vec<Group>, mut over: Over, replay: Replay) -> impl Iterator<Item = Edit> {
    let mut none_left = Vec::new();
    for group in stack.iter_mut().rev().filter(|g| !g.steps.is_empty()) {
        if !over.host.is_empty() {
            let steps = std::mem::take(&mut group.steps);
            group.steps = rebase_group(steps, &mut over, replay, &|_| None);
        }
        if replay == Replay::BackToFront {
            group.steps.reverse();
        }
        even_out(&mut group.steps, &mut over, replay);
        if replay == Replay::BackToFront {
            group.steps.reverse();
        }
        if group.steps.is_empty() {
            none_left.push(group.of.clone());
        }
    }
    stack.retain(|g| !g.of.is_empty() || !g.steps.is_empty());
    none_left.into_iter()
}

/// The top entry that has steps.
fn top_full(stack: &[Group]) -> Option<&Group> {
    stack.iter().rev().find(|g| !g.steps.is_empty())
}

fn swap_topdown(stack: &mut [Group], mut swap: Swap, replay: Replay) {
    for group in stack.iter_mut().rev() {
        let mut entries = std::mem::take(&mut group.steps);
        if replay == Replay::BackToFront {
            entries.reverse();
        }
        for mut entry in entries {
            let (steps, below, reordered) = entry.step.over_swap(swap);
            swap = below;
            if reordered {
                // What names parts of the text by their place in it is off.
                entry.link = None;
                entry.moved.clear();
                entry.takes_back = None;
            }
            group.steps.extend(steps.into_iter().map(|step| Entry {
                step,
                ..entry.clone()
            }));
        }
        if replay == Replay::BackToFront {
            group.steps.reverse();
        }
    }
}
