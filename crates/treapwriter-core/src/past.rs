//! What the document was before each change made to it here.
//!
//! What a page holds should follow from which edits stand, and not from the
//! way there: with every edit undone it is the page they started from, and
//! with every one redone it is the page they had led to. An undo beside other
//! people's edits cannot see to that by itself. Its entry is rebased over
//! theirs, where two deletes or two merges have become one, and what is left
//! of each side need not add up to the whole.
//!
//! So a client keeps what each change took away, with whose edit it was or
//! which one it took back ([`Role`]). After an undo or redo it looks for the
//! last time the same edits stood in the text it touched
//! ([`Past::same_edits`]), and puts right what differs from then. Peers tell
//! each other which steps an undo takes back (see [`crate::names::Act`]). An
//! undo that does not say so counts as one more edit, after which nothing is
//! put right.
//!
//! Letters go again only with a redo, and only those deleted by an edit of the
//! user's that stands or by one that its author redid ([`Past::taken`]). The
//! time looked for can be one before somebody's undo brought a letter back, and
//! if that left them nothing more to undo, nobody could bring it back again.
//!
//! For the same reason an entry that other people's edits left empty may have
//! something to do after all (see `Editor::has_more`).

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::ops::Range;
use std::sync::Arc;

use crate::authorship::StyledRun;
use crate::block::CELL;
use crate::block_tree::BlockMeta;
use crate::change::AuthorId;
use crate::presses::{Press, Presses, Watch};
use crate::text::{SENTINEL_CLOSE, SENTINEL_OPEN};

/// Changes kept, and units of text in them.
const KEPT: usize = 4096;
const KEPT_UNITS: usize = 1 << 20;
/// Undos and redos looked at again after each later one.
const OWED_KEPT: usize = 32;
const DONE_KEPT: usize = 1024;

/// A stretch of the document with everything on it.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Content {
    pub text: Vec<u16>,
    pub runs: Vec<StyledRun>,
    /// Each open token's place in the text and the block it opens.
    pub blocks: Vec<(usize, BlockMeta)>,
}

impl Content {
    /// Put `with` in place of `len` units at `at`. What is around them stays
    /// where it is: going back past the answer to a format that a whole
    /// document was given is thousands of these.
    pub fn splice(&mut self, at: usize, len: usize, with: &Content) {
        let end = at + len;
        self.text.splice(at..end, with.text.iter().copied());
        splice_runs(&mut self.runs, at, end, &with.runs);
        let from = self.blocks.partition_point(|b| b.0 < at);
        let to = self.blocks.partition_point(|b| b.0 < end);
        let put = with.blocks.iter().map(|(p, b)| (p + at, b.clone()));
        self.blocks.splice(from..to, put);
        if with.text.len() != len {
            for b in &mut self.blocks[from + with.blocks.len()..] {
                b.0 = b.0 - len + with.text.len();
            }
        }
    }

    /// How much deeper its end is than its start, and how far below its start
    /// it goes.
    pub fn depths(&self) -> (isize, isize) {
        let (mut depth, mut low) = (0isize, 0isize);
        for c in self.text.iter().filter_map(|&u| char::from_u32(u as u32)) {
            depth += (c == SENTINEL_OPEN) as isize - (c == SENTINEL_CLOSE) as isize;
            low = low.min(depth);
        }
        (depth, low)
    }

    pub fn has_cell(&self) -> bool {
        self.blocks.iter().any(|b| b.1.kind == CELL)
    }

    fn has_tokens(&self) -> bool {
        let token = |u: &u16| char::from_u32(*u as u32).is_some_and(is_token);
        self.text.iter().any(token)
    }
}

pub(crate) fn is_token(c: char) -> bool {
    matches!(c, SENTINEL_OPEN | SENTINEL_CLOSE)
}

/// Add units `from..to` of `runs` to `out`.
fn push_runs(out: &mut Vec<StyledRun>, runs: &[StyledRun], from: usize, to: usize) {
    let mut at = 0usize;
    for r in runs {
        let (s, e) = (from.max(at), to.min(at + r.len));
        at += r.len;
        if s >= e {
            continue;
        }
        match out.last_mut() {
            Some(last) if (last.author, last.marks) == (r.author, r.marks) && last.attrs == r.attrs => {
                last.len += e - s;
            }
            _ => out.push(StyledRun { len: e - s, ..r.clone() }),
        }
    }
}

/// Put `with` in place of units `from..to` of `runs`. The runs that end or
/// start there are done again too, as they can join what goes in.
fn splice_runs(runs: &mut Vec<StyledRun>, from: usize, to: usize, with: &[StyledRun]) {
    let (mut first, mut start) = (0, 0);
    while first < runs.len() && start + runs[first].len < from {
        start += runs[first].len;
        first += 1;
    }
    let (mut last, mut end) = (first, start);
    while last < runs.len() && end <= to {
        end += runs[last].len;
        last += 1;
    }
    let mut put = Vec::with_capacity(with.len() + 2);
    push_runs(&mut put, &runs[first..last], 0, from - start);
    push_runs(&mut put, with, 0, usize::MAX);
    push_runs(&mut put, &runs[first..last], to - start, usize::MAX);
    runs.splice(first..last, put);
}

/// Steps by their numbers: ascending `[from, to)`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Steps {
    /// Whether they are the numbers the server gave, and not this client's own
    /// (see `CollabClient::next_id`).
    pub sent: bool,
    pub ranges: Vec<(u64, u64)>,
    /// Other edits of whoever undoes or redoes these, of which there is nothing
    /// left to undo or to redo.
    pub done: Vec<(u64, u64)>,
}

impl Steps {
    pub fn covers(&self, id: StepId) -> bool {
        let (sent, n) = match id {
            StepId::Own(n) => (false, n),
            StepId::Sent(n) => (true, n),
        };
        sent == self.sent && is_in(&self.ranges, n)
    }

    fn id(&self, n: u64) -> StepId {
        if self.sent {
            StepId::Sent(n)
        } else {
            StepId::Own(n)
        }
    }

    /// The first of each range.
    pub fn ids(&self) -> impl Iterator<Item = StepId> + '_ {
        self.ranges.iter().map(|r| self.id(r.0))
    }

    /// From the first of them to the last.
    pub fn within(&self) -> Option<Range<StepId>> {
        let ranges = || self.ranges.iter().filter(|r| r.0 < r.1);
        let (from, to) = (ranges().map(|r| r.0).min()?, ranges().map(|r| r.1).max()?);
        Some(self.id(from)..self.id(to))
    }
}

fn drop_first<T>(list: &mut Vec<T>, kept: usize) {
    list.drain(..list.len().saturating_sub(kept));
}

/// The same numbers, ascending and each once.
pub(crate) fn in_order(ranges: impl Iterator<Item = (u64, u64)>) -> Vec<(u64, u64)> {
    let mut sorted: Vec<(u64, u64)> = ranges.filter(|r| r.0 < r.1).collect();
    sorted.sort_unstable();
    let mut out: Vec<(u64, u64)> = Vec::new();
    for (from, to) in sorted {
        match out.last_mut() {
            Some(last) if last.1 >= from => last.1 = last.1.max(to),
            _ => out.push((from, to)),
        }
    }
    out
}

/// Whether `n` is in `ranges`, which are [`in_order`].
pub(crate) fn is_in(ranges: &[(u64, u64)], n: u64) -> bool {
    let after = ranges.partition_point(|r| r.1 <= n);
    ranges.get(after).is_some_and(|r| r.0 <= n)
}

/// Add `[from, to)` behind `ranges`, as one with the last if it goes on there.
pub(crate) fn push_range(ranges: &mut Vec<(u64, u64)>, from: u64, to: u64) {
    match ranges.last_mut() {
        Some(last) if last.1 == from => last.1 = to,
        _ if from < to => ranges.push((from, to)),
        _ => {}
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum StepId {
    Own(u64),
    Sent(u64),
}

/// What a step has to do with the edits people made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Role {
    /// It is one, or a part of one.
    Edit,
    /// It takes these steps back.
    Undo(Steps),
    /// It makes them again.
    Redo(Steps),
    /// It mends what the others left.
    Repair,
}

impl Role {
    /// The steps it takes back or makes again.
    pub fn of(&self) -> Option<&Steps> {
        match self {
            Role::Undo(of) | Role::Redo(of) => Some(of),
            Role::Edit | Role::Repair => None,
        }
    }
}

/// Whose a step is, and how many of the server's steps they had heard of when
/// they made it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Peer {
    pub author: AuthorId,
    pub knew: u64,
}

/// What an event did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum What {
    /// It put text there or took some away.
    Text,
    /// The same with block tokens in it.
    Blocks,
    /// It changed how the text looks, or what block it opens.
    Look,
}

/// One contiguous change of the document.
struct Event {
    /// The press, or the batch, it is a part of.
    op: u64,
    id: StepId,
    /// `None` for a step of this client.
    peer: Option<Peer>,
    role: Arc<Role>,
    /// Where it was made. `None` for a note that an undo or redo begins, which
    /// may change nothing.
    at: Option<usize>,
    old: Content,
    /// How long what it put there is.
    new: usize,
    what: What,
    /// Whether it changed how text looks that was not there.
    unseen: bool,
    /// The letters it took and those it put there, each as [`sum_of`] them.
    took: u32,
    put: u32,
    /// Whether it made a cell span more.
    widens: bool,
    /// Whether it only says again what the block had.
    again: bool,
}

/// What a client knows of its own steps, by the numbers it gave them.
pub(crate) trait Own {
    /// What the server calls it, if it has it.
    fn number(&self, id: u64) -> Option<u64>;
    /// Whether other people's undos and redos have left nothing of it to undo or
    /// to redo. The page is then the same whether it stands or not.
    fn settled(&self, id: u64) -> bool;
    /// The steps of its edit, if nothing is left of that to undo but no undo has
    /// passed it by yet.
    fn waits(&self, id: u64) -> Option<&[(u64, u64)]>;
}

/// What is known of a step of an edit.
struct Known {
    peer: Option<Peer>,
    /// Its first event, and its first one to change something, counted with the
    /// forgotten ones.
    made: usize,
    changed: Option<usize>,
}

/// How many steps on either side of one are read to see whether it is part of a
/// merge.
const MERGE_STEPS: usize = 512;

/// What a step took, what it put and whether it made a cell wider.
#[derive(Default)]
struct StepSum {
    took: u32,
    put: u32,
    widens: bool,
}

/// The sums of the steps whose events these are, in either order.
fn steps_of<'a>(events: impl Iterator<Item = &'a Event>) -> impl Iterator<Item = StepSum> {
    let mut events = events.peekable();
    std::iter::from_fn(move || {
        let id = events.peek()?.id;
        let mut step = StepSum::default();
        while let Some(e) = events.next_if(|e| e.id == id) {
            step.took = step.took.wrapping_add(e.took);
            step.put = step.put.wrapping_add(e.put);
            step.widens |= e.widens;
        }
        Some(step)
    })
}

/// A number for each letter, added up.
fn sum_of(text: impl Iterator<Item = u16>) -> u32 {
    let letters = text.filter(|c| ![SENTINEL_OPEN as u16, SENTINEL_CLOSE as u16].contains(c));
    let number = |c: u16| (u32::from(c) + 1).wrapping_mul(0x9E37_79B9).rotate_left(15).wrapping_mul(0x85EB_CA6B);
    letters.fold(0, |sum, c| sum.wrapping_add(number(c)))
}

pub(crate) struct Past {
    events: VecDeque<Event>,
    units: usize,
    /// How many of the events took cells away or put some there.
    cells: usize,
    /// How many are forgotten, and the `op` of the last of them.
    gone: usize,
    gone_op: Option<u64>,
    edits: BTreeMap<StepId, Known>,
    presses: Presses,
    op: u64,
    /// Of the steps being applied, and the number of the one in hand if it is a
    /// peer's.
    role: Arc<Role>,
    sent: Option<(u64, Peer)>,
    /// The first numbers of which every step is still here.
    known_own: u64,
    known_sent: u64,
    /// The undos and redos around which nothing could be put right yet, for the
    /// most part because others are to follow there. Each later one tries again.
    owed: Vec<Arc<Role>>,
    /// The peers' edits of which they have nothing left to undo or to redo, the
    /// last told of last, and the same [`in_order`].
    done: Vec<(u64, u64)>,
    done_in_order: Vec<(u64, u64)>,
}

/// A stretch of the document as it is, and what takes it back to how it was
/// when the same edits stood.
#[derive(Clone)]
#[cfg_attr(test, derive(Debug, PartialEq))]
pub(crate) struct Before {
    pub from: usize,
    pub to: usize,
    /// In turn: the place in the stretch, how much goes, and the event that
    /// has what comes back.
    back: Vec<(usize, usize, usize)>,
    /// With [`Whose::Ours`], a step of the edit made here.
    pub ours: Option<u64>,
}

impl Default for Past {
    fn default() -> Self {
        Past {
            events: VecDeque::new(),
            units: 0,
            cells: 0,
            gone: 0,
            gone_op: None,
            edits: BTreeMap::new(),
            presses: Presses::default(),
            op: 0,
            role: Arc::new(Role::Edit),
            sent: None,
            known_own: 0,
            known_sent: 0,
            done: Vec::new(),
            done_in_order: Vec::new(),
            owed: Vec::new(),
        }
    }
}

/// An undo or redo of a step.
struct Pressed<'a> {
    /// The place of its first event.
    from: usize,
    role: &'a Arc<Role>,
    /// Whether it changed something here.
    seen: bool,
}

/// Which edits stand, and which stood.
struct Standing<'a> {
    past: &'a Past,
    /// The undo or redo that is seen to, if it has no event yet.
    next: Option<&'a Arc<Role>>,
    own: &'a dyn Own,
}

impl<'a> Standing<'a> {
    /// The last undo or redo of it ahead of event `before`.
    fn last(&self, id: StepId, before: usize) -> Option<Pressed<'a>> {
        let count = self.past.events.len();
        let next = self.next.filter(|r| before > count && r.of().is_some_and(|of| of.covers(id)));
        if let Some(role) = next {
            return Some(Pressed { from: count, role, seen: false });
        }
        let known = || self.past.edits.contains_key(&id);
        let before = before.saturating_add(self.past.gone);
        self.past.presses.last(id, before, known).map(|p| self.past.pressed(p))
    }

    /// Whether it stood ahead of event `at` and does not now, or the other way
    /// round, and what did that found nothing here to change. The page is the
    /// same with a settled one and without it, so that one never counts.
    /// `stood` is whether it stood ahead of `at`.
    fn changed_unseen(&self, id: StepId, at: usize, stood: bool) -> bool {
        !self.settled(id)
            && self.last(id, usize::MAX).is_some_and(|p| p.from >= at && !p.seen && stood != p.stands())
    }

    fn stood(&self, id: StepId, before: usize) -> bool {
        self.last(id, before).map_or_else(|| self.stood_at_first(id), |p| p.stands())
    }

    /// Whether it stood ahead of all undos and redos of it that are known. If it is
    /// forgotten itself and the first is a redo, so is the undo ahead of that.
    fn stood_at_first(&self, id: StepId) -> bool {
        if self.past.edits.contains_key(&id) {
            return true;
        }
        let role = self.past.presses.first(id).or(self.next.filter(|r| r.of().is_some_and(|of| of.covers(id))));
        !matches!(role.map(|r| &**r), Some(Role::Redo(_)))
    }

    /// See [`Own::settled`].
    fn settled(&self, id: StepId) -> bool {
        match id {
            StepId::Own(n) => self.own.settled(n),
            StepId::Sent(n) => is_in(&self.past.done_in_order, n),
        }
    }

    fn stands(&self, id: StepId) -> bool {
        self.stood(id, usize::MAX) && !self.settled(id)
    }
}

impl Pressed<'_> {
    /// Whether its steps stand after it.
    fn stands(&self) -> bool {
        !matches!(**self.role, Role::Undo(_))
    }
}

/// An undo or redo that may have gone over an edit, for [`Past::last_press`].
struct Over<'a> {
    of: &'a Steps,
    undo: bool,
    at: usize,
    /// The first step it is about, where that was made, and by whom.
    first: StepId,
    made: Option<usize>,
    author: Option<Option<AuthorId>>,
}

/// Whose edits a walk has passed, each with the least that they had heard of when
/// they made one of those.
#[derive(Default)]
struct Peers {
    knew: Vec<Peer>,
    /// How often that changed.
    changes: usize,
}

impl Peers {
    fn hear_of(&mut self, peer: Peer) {
        match self.knew.iter_mut().find(|p| p.author == peer.author) {
            Some(p) if p.knew <= peer.knew => return,
            Some(p) => p.knew = peer.knew,
            None => self.knew.push(peer),
        }
        self.changes += 1;
    }

    /// Whether one of them, other than `by` who made the step `id`, made an edit
    /// without having heard of it.
    fn unaware(&self, id: StepId, by: Option<Peer>, own: &dyn Own) -> bool {
        let sent = match id {
            StepId::Sent(n) => Some(n),
            StepId::Own(n) => own.number(n),
        };
        let mut others = self.knew.iter().filter(|p| !by.is_some_and(|by| by.author == p.author));
        others.any(|p| sent.map_or(true, |n| n >= p.knew))
    }
}

/// The undos and redos that a walk has passed.
struct Passed<'a> {
    seen: HashSet<*const Role>,
    /// What they are about, each once however often it was pressed.
    of: HashSet<(bool, &'a [(u64, u64)])>,
    /// The place of the first event of that. `None` if it is forgotten.
    first: Option<usize>,
    peers: Peers,
    /// Whether all, and whether some, of it stands.
    all_stand: bool,
    some_stand: bool,
    /// The steps among it, held if they did not stand where [`Self::all_stood`]
    /// was asked last, and those passed since.
    fallen: Watch<StepId>,
    new: Vec<StepId>,
}

impl<'a> Passed<'a> {
    fn new() -> Self {
        Passed {
            seen: HashSet::new(),
            of: HashSet::new(),
            first: Some(usize::MAX),
            peers: Peers::default(),
            all_stand: true,
            some_stand: false,
            fallen: Watch::default(),
            new: Vec::new(),
        }
    }

    fn pass(&mut self, role: &'a Arc<Role>, standing: &Standing) {
        if !self.seen.insert(Arc::as_ptr(role)) {
            return;
        }
        let Some(of) = role.of().filter(|of| self.of.insert((of.sent, &of.ranges))) else { return };
        for id in of.ids() {
            let (stands, settled) = (standing.stands(id), standing.settled(id));
            self.some_stand |= stands;
            self.all_stand &= stands || settled;
            if !settled {
                self.new.push(id);
            }
        }
        let first = standing.past.first_of(of, &mut self.peers);
        self.first = first.and_then(|first| Some(first.min(self.first?)));
    }

    /// Whether all of it stood ahead of event `at`, or is settled.
    fn all_stood(&mut self, at: usize, standing: &Standing) -> bool {
        // How it was at first it was from its start on.
        let ask = |id| match standing.last(id, at) {
            Some(p) => Some((Some(p.from), !p.stands())),
            None => (!standing.stood_at_first(id)).then_some((None, true)),
        };
        self.fallen.turn(at, ask);
        for id in self.new.drain(..) {
            if let Some(now) = ask(id) {
                self.fallen.put(id, now);
            }
        }
        self.fallen.held == 0
    }

    /// Whether each of it stood ahead of event `at` if it stands now, and else did
    /// not or was not made yet, or is settled.
    fn same(&mut self, at: usize, standing: &Standing) -> bool {
        let past = standing.past;
        let ask = |id| {
            let stands = standing.stands(id);
            let made = past.edits.get(&id).map_or(0, |e| e.made.saturating_sub(past.gone));
            if made >= at {
                return Some((None, stands));
            }
            let last = standing.last(id, at);
            let stood = last.as_ref().map_or_else(|| standing.stood_at_first(id), Pressed::stands);
            Some((Some(last.map_or(made, |p| p.from.max(made))), stood != stands))
        };
        self.fallen.turn(at, ask);
        for id in self.new.drain(..) {
            if let Some(now) = ask(id) {
                self.fallen.put(id, now);
            }
        }
        self.fallen.held == 0
    }

    fn steps(&self) -> About {
        let all = |sent| in_order(self.of.iter().filter(|of| of.0 == sent).flat_map(|of| of.1).copied());
        About { own: all(false), sent: all(true) }
    }
}

/// All the steps that some undos and redos are about.
struct About {
    own: Vec<(u64, u64)>,
    sent: Vec<(u64, u64)>,
}

impl About {
    fn covers(&self, id: StepId) -> bool {
        match id {
            StepId::Own(n) => is_in(&self.own, n),
            StepId::Sent(n) => is_in(&self.sent, n),
        }
    }
}

/// Whether the text that was in a stretch ahead of an event may have been taken
/// by two edits of which only one stood then. Whose it is depends on the way
/// there. Or whether an edit from before stands now that did not then, or the
/// other way round.
///
/// A walk asks that ahead of one event after the other, and what tells it is
/// mostly far back. So what was read for one is kept for the next.
#[derive(Default)]
struct Dispute {
    /// Whether two merges may have taken the same text.
    merges: bool,
    /// The stretch where the walk is now, if it still goes the way it went when
    /// this was asked last.
    here: Option<(usize, usize)>,
    /// How far back the events are read, and the stretch there.
    read: usize,
    there: (usize, usize),
    /// Whether it was asked for edits that were made since, and what
    /// [`Peers::changes`] was.
    since: bool,
    heard: usize,
    /// The steps read that changed the stretch: the place of the event, the step,
    /// and whether the event took it back. Held are those that make it so.
    steps: Watch<(usize, StepId, bool)>,
}

impl Dispute {
    /// The walk goes back over `e`.
    fn go_back_over(&mut self, e: &Event) {
        self.here = self.here.map(|here| e.back(here).0);
    }

    /// Whether it is so for the stretch `now` ahead of event `at`. `made_by` has
    /// whoever made the edits since then, if there were any.
    fn is_there(&mut self, now: (usize, usize), at: usize, made_by: Option<&Peers>, standing: &Standing) -> bool {
        let events = &standing.past.events;
        let merges = self.merges;
        let ask = |(place, id, undo): (usize, StepId, bool)| {
            if place >= at {
                return None;
            }
            let last = standing.last(id, at);
            let stood = last.as_ref().map_or_else(|| standing.stood_at_first(id), Pressed::stands);
            let so = match (undo, made_by) {
                (true, _) if merges => false,
                (true, _) => !stood,
                // Others' undos had done its work, so the walk passed it by.
                (false, _) if standing.changed_unseen(id, at, stood) => true,
                // Their author never saw what this one had taken.
                (false, Some(peers)) => {
                    stood
                        && (standing.settled(id) || peers.unaware(id, events[place].peer, standing.own))
                        && !(merges && standing.past.merges(place))
                }
                (false, None) => false,
            };
            Some((Some(last.map_or(place, |p| p.from.max(place))), so))
        };
        let (since, heard) = (made_by.is_some(), made_by.map_or(0, |p| p.changes));
        let goes_on = self.here == Some(now) && self.since == since && self.read <= at;
        if goes_on {
            self.steps.turn(at, ask);
        }
        // Those that hold still do with one more person who may not have heard of
        // a step, but others may as well now.
        if !goes_on || self.steps.held == 0 && self.heard != heard {
            *self = Dispute { merges, here: Some(now), read: at, there: now, since, heard, steps: Watch::default() };
        }
        while self.steps.held == 0 && self.read > 0 {
            self.read -= 1;
            count(1);
            let e = &events[self.read];
            let (there, changed) = e.back(self.there);
            self.there = there;
            let mut put = |id, undo| {
                let step = (self.read, id, undo);
                if let Some(now) = ask(step) {
                    self.steps.put(step, now);
                }
            };
            match &*e.role {
                Role::Edit if changed => put(e.id, false),
                Role::Undo(of) if changed && made_by.is_none() => of.ids().for_each(|id| put(id, true)),
                _ => {}
            }
        }
        self.steps.held > 0
    }
}

/// What looking for the same edits has found, which goes for all undos and redos
/// as long as nothing is changed. Those around which nothing could be put right
/// yet are looked at again with each later one, and most lead to the same places.
#[derive(Default)]
pub(crate) struct Looked([Walks; 2]);

/// What was found with [`Whose::Clear`], or with another.
#[derive(Default)]
struct Walks {
    walks: HashMap<(usize, usize), Walk>,
    in_vain: Vec<Arc<Role>>,
}

/// Whose the text has to be that two edits took of which only one stands.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Whose {
    /// There is to be no such text.
    Clear,
    /// The edit that stands was made here.
    Ours,
    NoMatter,
}

enum Walk {
    /// With the stretch that all changes of the same undos and redos are in.
    Found(Before, (usize, usize)),
    /// Something before it reaches beyond the stretch, which has to be wider.
    Wider(usize, usize),
    None,
}

impl Past {
    /// Forget everything. The next step here has the number `own`, and the
    /// next at the server `sent`.
    pub fn clear(&mut self, own: u64, sent: u64) {
        *self = Past {
            op: self.op + 1,
            known_own: own,
            known_sent: sent,
            ..Past::default()
        };
    }

    /// What is recorded from here on is one press or batch, of steps with
    /// `role`.
    pub fn begin(&mut self, role: Arc<Role>) {
        self.op += 1;
        self.sent = None;
        self.enter(role);
    }

    /// The steps from here on have `role`.
    pub fn enter(&mut self, role: Arc<Role>) {
        // A batch enters it again with each of its steps.
        let begins = !Arc::ptr_eq(&role, &self.role);
        if role.of().is_some() && begins {
            self.push(Event {
                op: self.op,
                id: StepId::Own(0),
                peer: None,
                role: role.clone(),
                at: None,
                old: Content::default(),
                new: 0,
                what: What::Text,
                unseen: false,
                took: 0,
                put: 0,
                widens: false,
                again: false,
            });
        }
        if let Some(of) = role.of().filter(|of| begins && of.sent) {
            for r in &of.done {
                if !self.done.contains(r) {
                    self.done.push(*r);
                }
            }
            for &(from, to) in &of.ranges {
                let rest = |r: &(u64, u64)| [(r.0, r.1.min(from)), (r.0.max(to), r.1)];
                self.done = self.done.iter().flat_map(rest).filter(|r| r.0 < r.1).collect();
            }
            drop_first(&mut self.done, DONE_KEPT);
            self.done_in_order = in_order(self.done.iter().copied());
        }
        if role.of().is_some() && !self.owed.iter().any(|o| Arc::ptr_eq(o, &role)) {
            self.owed.push(role.clone());
            drop_first(&mut self.owed, OWED_KEPT);
        }
        self.role = role;
    }

    pub fn owed(&self) -> Vec<Arc<Role>> {
        self.owed.clone()
    }

    /// The text around `role` is as it should be now.
    pub fn paid(&mut self, role: &Arc<Role>) {
        self.owed.retain(|o| !Arc::ptr_eq(o, role));
    }

    /// The edits with this client's numbers `own` were made by `peer` as well,
    /// at the same moment, and the server took theirs: it calls each what
    /// `sent` says. They are that peer's here too from now on, one batch as
    /// every client has it, so that an undo of theirs finds them.
    pub fn give_up(&mut self, own: Range<u64>, sent: impl Fn(u64) -> Option<u64>, peer: Peer) {
        let theirs = |id: StepId| match id {
            StepId::Own(n) if own.contains(&n) => sent(n).map(StepId::Sent),
            _ => None,
        };
        let mut op = None;
        for e in self.events.iter_mut().filter(|e| *e.role == Role::Edit) {
            if let Some(id) = theirs(e.id) {
                (e.id, e.peer, e.op) = (id, Some(peer), *op.get_or_insert(e.op));
            }
        }
        let ours: Vec<StepId> = self.edits.range(StepId::Own(own.start)..StepId::Own(own.end)).map(|e| *e.0).collect();
        for id in ours {
            let (Some(known), Some(id)) = (self.edits.remove(&id), theirs(id)) else { continue };
            self.presses.list(id);
            self.edits.insert(id, Known { peer: Some(peer), ..known });
        }
    }

    /// The next step has this number at the server, and is a peer's. With `None`
    /// it is this client's.
    pub fn of_peer(&mut self, step: Option<(u64, Peer)>) {
        self.sent = step;
    }

    /// The peer's step in hand, one of the document's text, is through. If it
    /// changed nothing, this is what tells that it was made.
    pub fn passed(&mut self) {
        let Some((n, _)) = self.sent else { return };
        if !self.events.back().is_some_and(|e| e.id == StepId::Sent(n)) {
            self.push_empty(false);
        }
    }

    /// The peer's step in hand is about how text looks that is not all there
    /// any more.
    pub fn missed(&mut self) {
        self.push_empty(true);
    }

    fn push_empty(&mut self, unseen: bool) {
        let Some((n, peer)) = self.sent else { return };
        self.push(Event {
            op: self.op,
            id: StepId::Sent(n),
            peer: Some(peer),
            role: self.role.clone(),
            at: None,
            old: Content::default(),
            new: 0,
            what: What::Text,
            unseen,
            took: 0,
            put: 0,
            widens: false,
            again: false,
        });
    }

    pub fn end(&mut self) {
        self.begin(Arc::new(Role::Edit));
    }

    /// `old` at `at` is about to make place for `new` units, by a step with this
    /// client's number `own` if it is one of its own.
    pub fn record(&mut self, own: u64, at: usize, old: Content, new: usize, what: What) {
        if *self.role == Role::Edit && self.sent.is_none() {
            self.op += 1;
        }
        let what = match what {
            What::Text if old.has_tokens() => What::Blocks,
            what => what,
        };
        let took = if what == What::Look { 0 } else { sum_of(old.text.iter().copied()) };
        self.push(Event {
            op: self.op,
            id: self.sent.map_or(StepId::Own(own), |s| StepId::Sent(s.0)),
            peer: self.sent.map(|s| s.1),
            role: self.role.clone(),
            at: Some(at),
            old,
            new,
            what,
            unseen: false,
            took,
            put: 0,
            widens: false,
            again: false,
        });
    }

    /// The change last recorded puts `text` there.
    pub fn puts(&mut self, text: &str) {
        if let Some(e) = self.events.back_mut() {
            e.put = e.put.wrapping_add(sum_of(text.encode_utf16()));
        }
    }

    /// The change last recorded makes a cell span more.
    pub fn widens(&mut self) {
        if let Some(e) = self.events.back_mut() {
            e.widens = true;
        }
    }

    /// The change last recorded gives a block what it had.
    pub fn says_again(&mut self) {
        if let Some(e) = self.events.back_mut() {
            e.again = true;
        }
    }

    /// Whether the step of event `place` is one of those that merge cells. They
    /// take the text of some, one after the other, and then put all of it into
    /// another cell and make that wider. Beside a peer's merge a step can do both,
    /// for the text then goes from cell to cell.
    fn merges(&self, place: usize) -> bool {
        let by = |e: &Event| (*e.role == Role::Edit).then_some(e.peer.map(|p| p.author));
        let who = by(&self.events[place]);
        let near = |e: &&Event| {
            count(1);
            by(e) == who
        };
        let id = self.events[place].id;
        let start = (0..place).rev().take_while(|i| self.events[*i].id == id).last().unwrap_or(place);
        let mut after = steps_of(self.events.range(start..).take(MERGE_STEPS).filter(near)).peekable();
        let puts = after.peek().is_some_and(|s| s.put != 0);
        // From the first step that only takes something, up to this one.
        let mut sum = 0u32;
        let mut starts = HashSet::from([0]);
        let mut takes = false;
        for step in steps_of(self.events.range(..start).rev().take(MERGE_STEPS).filter(near)) {
            takes |= step.put == 0 && (step.took != 0 || !puts && !step.widens);
            if takes && step.put != 0 {
                break;
            }
            sum = sum.wrapping_add(step.put).wrapping_sub(step.took);
            if takes {
                starts.insert(sum);
            }
        }
        let (mut put, mut widens) = (false, false);
        sum = 0;
        for step in after {
            if put && step.put == 0 && step.took != 0 {
                break;
            }
            put |= step.put != 0;
            widens |= step.widens;
            sum = sum.wrapping_add(step.put).wrapping_sub(step.took);
            if (put || widens) && starts.contains(&sum.wrapping_neg()) {
                return true;
            }
        }
        false
    }

    fn push(&mut self, e: Event) {
        self.units += e.old.text.len();
        self.cells += usize::from(e.old.has_cell());
        let place = self.gone + self.events.len();
        if *e.role == Role::Edit {
            let edit = self.edits.entry(e.id).or_insert_with(|| {
                self.presses.list(e.id);
                Known { peer: e.peer, made: place, changed: None }
            });
            edit.changed = edit.changed.or(e.at.map(|_| place));
        } else if e.role.of().is_some() {
            let known = |within| self.edits.range::<StepId, _>(within).map(|edit| *edit.0);
            self.presses.enter(place, &e.role, e.at.is_some(), known);
        }
        self.events.push_back(e);
        while self.events.len() > kept() || self.units > KEPT_UNITS {
            let Some(e) = self.events.pop_front() else { break };
            self.units -= e.old.text.len();
            self.cells -= usize::from(e.old.has_cell());
            self.gone += 1;
            self.gone_op = Some(e.op);
            if e.role.of().is_some() {
                self.presses.forget_first(e.at.is_some());
            }
            self.edits.remove(&e.id);
            match e.id {
                StepId::Own(n) => self.known_own = self.known_own.max(n + 1),
                StepId::Sent(n) => self.known_sent = self.known_sent.max(n + 1),
            }
        }
    }

    /// The last time that the same edits stood in what the undo or redo with
    /// `role` changed, or in what its edit had if it changed nothing, and that
    /// text now. Text that others changed since, clear of it, stays as it is.
    /// `None` if there was no such time, or something of it is not known.
    ///
    /// `own` knows of the steps of this client. The undo or redo with `role` need
    /// not have been made yet.
    ///
    /// `looked` has what was found for others since the last change.
    pub fn same_edits(&self, role: &Arc<Role>, own: &dyn Own, looked: &mut Looked) -> Option<Before> {
        let found = self.find_same_edits(role, own, Whose::Clear, looked);
        #[cfg(test)]
        plain::compare_same_edits(self, role, own, Whose::Clear, &found);
        found
    }

    fn find_same_edits(&self, role: &Arc<Role>, own: &dyn Own, whose: Whose, looked: &mut Looked) -> Option<Before> {
        let looked = &mut looked.0[usize::from(whose != Whose::Clear)];
        if looked.in_vain.iter().any(|r| Arc::ptr_eq(r, role)) {
            return None;
        }
        let standing = self.standing(role, own);
        // One that is not made yet counts as made, and what was found for the
        // others was found without it.
        let mut alone = HashMap::new();
        let walks = if standing.next.is_some() { &mut alone } else { &mut looked.walks };
        let found = self.find(role, walks, |from, to| self.walk(from, to, &standing, whose));
        if found.is_none() {
            looked.in_vain.push(role.clone());
        }
        found
    }

    /// The same if text there may have been taken by two edits of which only one
    /// stood then, as [`Dispute`] tells.
    pub fn same_edits_as(&self, role: &Arc<Role>, own: &dyn Own, whose: Whose, looked: &mut Looked) -> Option<Before> {
        if self.cells == 0 {
            return None;
        }
        let found = self.find_same_edits(role, own, whose, looked);
        #[cfg(test)]
        plain::compare_same_edits(self, role, own, whose, &found);
        found
    }

    /// Whether the edit `of` found everything done already when it was made here.
    pub fn changed_nothing(&self, of: &Steps) -> bool {
        let mut made = self.events.iter().filter(|e| *e.role == Role::Edit && of.covers(e.id)).peekable();
        made.peek().is_some() && made.all(|e| e.at.is_none() || e.again)
    }

    /// What was there just ahead of the undo or redo with `role`, from what is
    /// there `now`, in the stretch of `before`.
    pub fn ahead_of(&self, role: &Arc<Role>, before: &Before, now: &Content) -> Content {
        let press = self.presses.iter().rev().find(|p| Arc::ptr_eq(&p.role, role));
        let from = press.map_or(usize::MAX, |p| p.from() - self.gone);
        let back = before.back.iter().take_while(|b| b.2 >= from).copied().collect();
        self.content(&Before { back, ..*before }, now)
    }

    /// What `walk` finds for the text around the undo or redo with `role`, which
    /// is what it changed, or what its edit had if it changed nothing, and more if
    /// something else reaches out of that. `walks` has what it found before.
    fn find(
        &self,
        role: &Arc<Role>,
        walks: &mut HashMap<(usize, usize), Walk>,
        walk: impl Fn(usize, usize) -> Walk,
    ) -> Option<Before> {
        let of = role.of()?;
        let first = self.presses.iter().find(|p| Arc::ptr_eq(&p.role, role));
        let changed = first.and_then(|p| self.reach(p.from() - self.gone, |e| Arc::ptr_eq(&e.role, role)));
        let (mut from, mut to) = changed.or_else(|| self.reach(0, |e| e.is_about(of)))?;
        for _ in 0..64 {
            let (a, b) = match walks.entry((from, to)).or_insert_with(|| walk(from, to)) {
                Walk::Found(before, (a, b)) if from <= *a && *b <= to => return Some(before.clone()),
                Walk::Found(_, reach) => *reach,
                Walk::Wider(a, b) => (*a, *b),
                Walk::None => return None,
            };
            (from, to) = (from.min(a), to.max(b));
        }
        None
    }

    /// Where all that the events from place `since` on changed is now, of those
    /// that `of` picks.
    fn reach(&self, since: usize, of: impl Fn(&Event) -> bool) -> Option<(usize, usize)> {
        let mut hull: Option<(usize, usize)> = None;
        for e in self.events.range(since..) {
            count(1);
            hull = hull.map(|h| e.forward(h));
            if let Some(at) = e.at.filter(|_| of(e)) {
                let (from, to) = hull.unwrap_or((at, at));
                hull = Some((from.min(at), to.max(at + e.new)));
            }
        }
        hull
    }

    /// What `before` says was there, from what is there `now`.
    pub fn content(&self, before: &Before, now: &Content) -> Content {
        let mut content = now.clone();
        for &(at, len, event) in &before.back {
            content.splice(at, len, &self.events[event].old);
        }
        content
    }

    /// What was taken out of what is `[a, b)` now by the edits that take it again
    /// with the redo with `role`.
    pub fn taken(&self, role: &Arc<Role>, own: &dyn Own, at: (usize, usize)) -> Vec<u16> {
        let (mut a, mut b) = at;
        let standing = self.standing(role, own);
        let presses = self.all_presses(&standing);
        let mut again: HashMap<StepId, bool> = HashMap::new();
        let mut taken = Vec::new();
        for e in self.events.iter().rev() {
            let Some(from) = e.at else { continue };
            let (to, old) = (from + e.new, e.old.text.len());
            if from > b {
                continue;
            }
            if to < a {
                (a, b) = (a - e.new + old, b - e.new + old);
                continue;
            }
            (a, b) = (a.min(from), b.max(to) - e.new + old);
            // What only changed its look is in `old` as well.
            if *e.role == Role::Edit && e.what != What::Look {
                let ask = || self.takes_again(e.id, &presses, &standing);
                if *again.entry(e.id).or_insert_with(ask) {
                    taken.extend(&e.old.text);
                }
            }
        }
        #[cfg(test)]
        plain::compare_taken(self, role, own, at, &taken);
        taken
    }

    fn pressed<'a>(&self, press: &'a Press) -> Pressed<'a> {
        Pressed { from: press.from() - self.gone, role: &press.role, seen: press.seen() }
    }

    fn standing<'a>(&'a self, latest: &'a Arc<Role>, own: &'a dyn Own) -> Standing<'a> {
        let entered = self.presses.iter().rev().any(|p| Arc::ptr_eq(&p.role, latest));
        Standing { past: self, next: (!entered).then_some(latest), own }
    }

    /// Whether what an edit took away is to go again with a redo. If its author
    /// redid it, it is. If they never pressed anything, the text is there because
    /// of somebody else's undo. That can have left nothing to undo of the edit, so
    /// that nobody could bring the text back, and only its author knows.
    fn takes_again(&self, id: StepId, presses: &[Over], standing: &Standing) -> bool {
        match self.last_press(id, presses) {
            Some(redone) => redone,
            None => matches!(id, StepId::Own(_)) && !standing.settled(id),
        }
    }

    fn author(&self, id: StepId) -> Option<Option<AuthorId>> {
        self.edits.get(&id).map(|e| e.peer.map(|p| p.author))
    }

    /// Where the step was made, counted with the forgotten events.
    fn made(&self, id: StepId) -> Option<usize> {
        self.edits.get(&id).map(|e| e.changed.unwrap_or(e.made))
    }

    /// All undos and redos.
    fn all_presses<'a>(&'a self, standing: &Standing<'a>) -> Vec<Over<'a>> {
        let next = standing.next.map(|role| (role, self.gone + self.events.len()));
        let all = self.presses.iter().map(|p| (&p.role, p.from())).chain(next);
        let over = all.filter_map(|(role, at)| {
            let of = role.of()?;
            let first = of.ids().next()?;
            let undo = matches!(**role, Role::Undo(_));
            Some(Over { of, undo, at, first, made: self.made(first), author: self.author(first) })
        });
        over.collect()
    }

    /// Whether the last press of its author that went over an edit was a redo.
    /// That need not have been for the edit: a press passes by those before it of
    /// which other people's undos and redos have left nothing.
    fn last_press(&self, id: StepId, presses: &[Over]) -> Option<bool> {
        let (author, made) = (self.author(id), self.made(id));
        let mut redone = None;
        // The place of the undo, if it is undone.
        let mut undone: Option<usize> = None;
        for p in presses {
            // An edit made after an undo has left no redo of what was undone.
            let along = |made: Option<usize>, upto: usize| made.is_some_and(|made| made < upto);
            let passed = || match undone {
                Some(undone) => !p.undo && p.first > id && along(p.made, undone),
                None => p.undo && p.first < id && along(made, p.at),
            };
            if p.of.covers(id) || p.author == author && passed() {
                undone = p.undo.then(|| undone.unwrap_or(p.at));
                redone = Some(!p.undo);
            }
        }
        redone
    }

    /// The place of the first event of the steps `of`, `None` if one may have
    /// been forgotten. `peers` hears whose they are.
    fn first_of(&self, of: &Steps, peers: &mut Peers) -> Option<usize> {
        let known = if of.sent { self.known_sent } else { self.known_own };
        if !of.ranges.first().is_some_and(|r| r.0 >= known) {
            return None;
        }
        let mut first = usize::MAX;
        for r in of.ranges.iter().filter(|r| r.0 < r.1) {
            for edit in self.edits.range(of.id(r.0)..of.id(r.1)).map(|e| e.1) {
                first = edit.changed.map_or(first, |at| first.min(at - self.gone));
                edit.peer.into_iter().for_each(|p| peers.hear_of(p));
            }
        }
        Some(first)
    }

    /// Go back from the text `[a, b)` of the document as it is, event by event.
    fn walk(&self, a: usize, b: usize, standing: &Standing, whose: Whose) -> Walk {
        let mut way = Way::from(a, b);
        let mut passed = Passed::new();
        let mut dispute = Dispute { merges: whose != Whose::Clear, ..Dispute::default() };
        let mut edits = false;
        for (i, e) in self.events.iter().enumerate().rev() {
            count(1);
            dispute.go_back_over(e);
            if e.unseen && *e.role == Role::Edit && standing.stands(e.id) {
                // That text may be back by now, and looks as the edit has it.
                return Walk::None;
            }
            match way.go_back_over(i, self, standing) {
                Met::Nothing => {}
                Met::Lost(walk) => return walk,
                Met::Undone if *e.role == Role::Edit => {
                    edits = true;
                    if let Some(p) = standing.last(e.id, usize::MAX) {
                        passed.pass(p.role, standing);
                    }
                }
                Met::Undone if e.role.of().is_some() => passed.pass(&e.role, standing),
                Met::Undone => {}
            }
            if !self.begins(i) {
                continue;
            }
            // Either the edits were all made since then and are undone now, or
            // none was, and all of them stood then and stand now. With some of
            // each, whose text it is that two of them took depends on the way
            // there.
            let same = if whose != Whose::Clear {
                if passed.first.is_none() {
                    return Walk::None;
                }
                !passed.of.is_empty() && passed.same(i, standing)
            } else if edits {
                let Some(first) = passed.first else { return Walk::None };
                if passed.of.is_empty() || passed.some_stand {
                    return Walk::None;
                }
                first >= i
            } else {
                !passed.of.is_empty() && passed.all_stand && e.role.of().is_some() && passed.all_stood(i, standing)
            };
            if same {
                // An undone edit may have found nothing to change here.
                let undone = edits || whose != Whose::Clear && !passed.all_stand;
                if dispute.is_there((way.a, way.b), i, undone.then_some(&passed.peers), standing) {
                    continue;
                }
                // Of a letter that somebody deleted it does matter whose it is.
                if whose != Whose::Clear && !self.only_merged(&way.back, (way.a, way.b), i) {
                    return Walk::None;
                }
                let mut ours = None;
                if whose == Whose::Ours {
                    ours = self.ours_if_last((way.a, way.b), i, &passed.peers, standing);
                    if ours.is_none() {
                        return Walk::None;
                    }
                }
                return way.found(i, &passed.steps(), ours, self);
            }
        }
        Walk::None
    }

    /// Whether nobody took a letter out of what was at `stretch` ahead of event
    /// `at`, before that or since, but to merge cells. `back` has what was changed
    /// since, as in [`Before`].
    fn only_merged(&self, back: &[(usize, usize, usize)], mut stretch: (usize, usize), at: usize) -> bool {
        let merged = |place: usize| {
            let e = &self.events[place];
            *e.role != Role::Edit || e.took == 0 || self.merges(place)
        };
        back.iter().all(|b| merged(b.2))
            && (0..at).rev().all(|place| {
                count(1);
                let (there, changed) = self.events[place].back(stretch);
                stretch = there;
                !changed || merged(place)
            })
    }

    /// Of the edits that changed the `stretch` ahead of event `at`, stand, and
    /// that those who `made` the others had not heard of, a step of the last one,
    /// if that was made here.
    fn ours_if_last(&self, mut stretch: (usize, usize), at: usize, made: &Peers, standing: &Standing) -> Option<u64> {
        let mut last = None;
        for e in self.events.range(..at).rev() {
            count(1);
            let (there, changed) = e.back(stretch);
            stretch = there;
            if !changed || *e.role != Role::Edit || !standing.stood(e.id, at) {
                continue;
            }
            if made.unaware(e.id, e.peer, standing.own) {
                last = last.max(Some(match e.id {
                    StepId::Sent(n) => (n, None),
                    StepId::Own(n) => (standing.own.number(n).unwrap_or(u64::MAX), Some(n)),
                }));
            }
        }
        last?.1.filter(|n| !standing.own.settled(*n) || standing.own.waits(*n).is_some())
    }

    /// Whether a press or batch begins with event `i`. What the document was ahead
    /// of an edit or undo of which the first steps are forgotten is not known:
    /// they had begun by then.
    fn begins(&self, i: usize) -> bool {
        let before = if i > 0 { Some(self.events[i - 1].op) } else { self.gone_op };
        before != Some(self.events[i].op)
    }
}

/// A stretch of the document on the way back from what it is.
struct Way {
    now: (usize, usize),
    a: usize,
    b: usize,
    /// See [`Before::back`].
    back: Vec<(usize, usize, usize)>,
    /// What others changed in the stretch and stays: its place, how long the
    /// text was before, and how long it is now.
    kept: Vec<(usize, usize, usize)>,
}

/// What an event has to do with a stretch.
enum Met {
    /// It is clear of it, or stays.
    Nothing,
    /// It is taken back.
    Undone,
    Lost(Walk),
}

impl Way {
    fn from(a: usize, b: usize) -> Self {
        Way { now: (a, b), a, b, back: Vec::new(), kept: Vec::new() }
    }

    /// Go back over event `i` of `past`, which is the last not gone back over yet.
    // Most are clear of the stretch, and whether those stand takes long to find
    // out. A look goes past thousands of them.
    #[inline(always)]
    fn go_back_over(&mut self, i: usize, past: &Past, standing: &Standing) -> Met {
        let e = &past.events[i];
        let Some(at) = e.at else { return Met::Nothing };
        if at > self.b {
            return Met::Nothing;
        }
        if at + e.new < self.a {
            let grown = e.old.text.len() as isize - e.new as isize;
            let shift = |p: usize| (p as isize + grown) as usize;
            (self.a, self.b) = (shift(self.a), shift(self.b));
            self.kept.iter_mut().for_each(|k| k.0 = shift(k.0));
            return Met::Nothing;
        }
        self.meet(i, at, past, standing)
    }

    /// The same for one at `at` that is not clear of the stretch.
    fn meet(&mut self, i: usize, at: usize, past: &Past, standing: &Standing) -> Met {
        let e = &past.events[i];
        let (end, a, b) = (at + e.new, self.a, self.b);
        let grown = e.old.text.len() as isize - e.new as isize;
        let shift = |p: usize| (p as isize + grown) as usize;
        if *e.role == Role::Edit && standing.stands(e.id) {
            if at < b && end > a {
                // Whether an undo has put some of what it took away back is not
                // to tell.
                let clear = e.what == What::Look || (e.what == What::Text && e.old.text.is_empty());
                let inside = clear && a <= at && end <= b;
                if !inside || self.kept.iter().any(|k| k.0 < end && k.0 + k.1 > at) {
                    return Met::Lost(Walk::None);
                }
                let behind = self.kept.partition_point(|k| k.0 < end);
                self.kept[behind..].iter_mut().for_each(|k| k.0 = shift(k.0));
                self.kept.insert(behind, (at, e.old.text.len(), e.new));
                self.b = shift(b);
            } else if e.new == 0 && a <= at && at <= b {
                return Met::Lost(Walk::None);
            } else if end <= a {
                (self.a, self.b) = (shift(a), shift(b));
                self.kept.iter_mut().for_each(|k| k.0 = shift(k.0));
            }
            return Met::Nothing;
        }
        if at < a || end > b {
            let wide = (a.min(at), b.max(end));
            let (from, to) = past.events.range(i + 1..).fold(wide, |h, e| e.forward(h));
            return Met::Lost(Walk::Wider(from.min(self.now.0), to.max(self.now.1)));
        }
        if self.kept.iter().any(|k| k.0 <= end && k.0 + k.1 >= at) {
            return Met::Lost(Walk::None);
        }
        let behind = self.kept.partition_point(|k| k.0 < at);
        let more: isize = self.kept[..behind].iter().map(|k| k.2 as isize - k.1 as isize).sum();
        self.back.push((((at - a) as isize + more) as usize, e.new, i));
        self.kept[behind..].iter_mut().for_each(|k| k.0 = shift(k.0));
        self.b = shift(b);
        Met::Undone
    }

    /// The same edits stood ahead of event `i`. Since then it was about `about`.
    fn found(self, i: usize, about: &About, ours: Option<u64>, past: &Past) -> Walk {
        let reach = past.reach(i, |e| {
            *e.role == Role::Repair
                || match e.role.of() {
                    Some(toggled) => toggled.ids().any(|id| about.covers(id)),
                    None => about.covers(e.id),
                }
        });
        let before = Before { from: self.now.0, to: self.now.1, back: self.back, ours };
        Walk::Found(before, reach.unwrap_or(self.now))
    }
}

impl Event {
    /// Whether it made one of the steps `of`, took it back or made it again.
    fn is_about(&self, of: &Steps) -> bool {
        match self.role.of() {
            Some(toggled) => toggled.ids().any(|id| of.covers(id)),
            None => of.covers(self.id),
        }
    }

    /// The stretch `[a, b)` from after it, before it, with all of it that is in
    /// there or beside, and whether there is some.
    fn back(&self, (a, b): (usize, usize)) -> ((usize, usize), bool) {
        let Some(from) = self.at else { return ((a, b), false) };
        let (to, old) = (from + self.new, self.old.text.len());
        if from > b {
            ((a, b), false)
        } else if to < a {
            ((a - self.new + old, b - self.new + old), false)
        } else {
            ((a.min(from), b.max(to) - self.new + old), true)
        }
    }

    /// The stretch `[from, to)` from before it, after it.
    fn forward(&self, (from, to): (usize, usize)) -> (usize, usize) {
        let Some(at) = self.at else { return (from, to) };
        let (old, new) = (self.old.text.len(), self.new);
        let map = |p: usize, inside: usize| match p {
            p if p <= at => p,
            p if p >= at + old => p + new - old,
            _ => inside,
        };
        let from = map(from, at);
        (from, map(to, at + new).max(from))
    }
}

#[cfg(test)]
thread_local! {
    // Tests about what is forgotten keep fewer.
    static KEPT_HERE: std::cell::Cell<usize> = const { std::cell::Cell::new(KEPT) };
    // Events and presses that were gone through to answer questions.
    static GONE_THROUGH: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn kept() -> usize {
    #[cfg(test)]
    return KEPT_HERE.with(|k| k.get());
    #[cfg(not(test))]
    KEPT
}

pub(crate) fn count(_n: usize) {
    #[cfg(test)]
    GONE_THROUGH.with(|g| g.set(g.get() + _n));
}

#[cfg(test)]
#[path = "past_plain.rs"]
mod plain;

#[cfg(test)]
#[path = "past_sessions.rs"]
mod sessions;

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    /// Runs as `(length, author, marks)`, with a block at each unit that is a
    /// multiple of three.
    fn content(runs: &[(usize, AuthorId, u8)]) -> Content {
        let mut whole = Vec::new();
        for &(len, author, marks) in runs {
            push_runs(&mut whole, &[StyledRun { len, author, marks, attrs: None }], 0, len);
        }
        let len: usize = whole.iter().map(|r| r.len).sum();
        Content {
            text: (0..len as u16).collect(),
            runs: whole,
            blocks: (0..len).step_by(3).map(|at| (at, BlockMeta::new((at % 7) as u8))).collect(),
        }
    }

    proptest! {
        #[test]
        fn a_splice_leaves_what_putting_the_pieces_together_does(
            old in proptest::collection::vec((1usize..5, 0u16..2, 0u8..2), 0..8),
            with in proptest::collection::vec((1usize..5, 0u16..2, 0u8..2), 0..4),
            (a, b) in (0usize..40, 0usize..40),
        ) {
            let (old, with) = (content(&old), content(&with));
            let len = old.text.len();
            let (from, to) = (a.min(b).min(len), a.max(b).min(len));
            let mut want = Content::default();
            for (part, from, to) in [(&old, 0, from), (&with, 0, with.text.len()), (&old, to, len)] {
                let at = want.text.len();
                want.text.extend(&part.text[from..to]);
                push_runs(&mut want.runs, &part.runs, from, to);
                let blocks = part.blocks.iter().filter(|b| (from..to).contains(&b.0));
                want.blocks.extend(blocks.map(|b| (b.0 - from + at, b.1.clone())));
            }
            let mut got = old;
            got.splice(from, to - from, &with);
            prop_assert_eq!(got, want);
        }
    }
}
