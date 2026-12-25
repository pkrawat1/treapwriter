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

use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;

use crate::authorship::StyledRun;
use crate::block_tree::BlockMeta;
use crate::change::AuthorId;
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
    fn covers(&self, id: StepId) -> bool {
        let (sent, n) = match id {
            StepId::Own(n) => (false, n),
            StepId::Sent(n) => (true, n),
        };
        let after = self.ranges.partition_point(|r| r.1 <= n);
        sent == self.sent && self.ranges.get(after).is_some_and(|r| r.0 <= n)
    }

    fn id(&self, n: u64) -> StepId {
        if self.sent {
            StepId::Sent(n)
        } else {
            StepId::Own(n)
        }
    }

    /// The first of each range.
    fn ids(&self) -> impl Iterator<Item = StepId> + '_ {
        self.ranges.iter().map(|r| self.id(r.0))
    }
}

fn drop_first<T>(list: &mut Vec<T>, kept: usize) {
    list.drain(..list.len().saturating_sub(kept));
}

/// Add `[from, to)` behind `ranges`, as one with the last if it goes on there.
pub(crate) fn push_range(ranges: &mut Vec<(u64, u64)>, from: u64, to: u64) {
    match ranges.last_mut() {
        Some(last) if last.1 == from => last.1 = to,
        _ if from < to => ranges.push((from, to)),
        _ => {}
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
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
}

/// What a client knows of its own steps, by the numbers it gave them.
pub(crate) trait Own {
    /// What the server calls it, if it has it.
    fn number(&self, id: u64) -> Option<u64>;
    /// Whether other people's undos and redos have left nothing of it to undo or
    /// to redo. The page is then the same whether it stands or not.
    fn settled(&self, id: u64) -> bool;
}

pub(crate) struct Past {
    events: VecDeque<Event>,
    units: usize,
    /// How many are forgotten, and the `op` of the last of them.
    gone: usize,
    gone_op: Option<u64>,
    /// Of every step of an edit, whose it is and which event was its first to
    /// change something, counted with the forgotten ones.
    edits: BTreeMap<StepId, (Option<Peer>, Option<usize>)>,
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
    /// The peers' edits of which they have nothing left to undo or to redo.
    done: Vec<(u64, u64)>,
}

/// A stretch of the document as it is, and what takes it back to how it was
/// when the same edits stood.
pub(crate) struct Before {
    pub from: usize,
    pub to: usize,
    /// In turn: the place in the stretch, how much goes, and the event that
    /// has what comes back.
    back: Vec<(usize, usize, usize)>,
}

impl Default for Past {
    fn default() -> Self {
        Past {
            events: VecDeque::new(),
            units: 0,
            gone: 0,
            gone_op: None,
            edits: BTreeMap::new(),
            op: 0,
            role: Arc::new(Role::Edit),
            sent: None,
            known_own: 0,
            known_sent: 0,
            done: Vec::new(),
            owed: Vec::new(),
        }
    }
}

/// An undo or redo.
struct Toggle<'a> {
    /// The place of its first event.
    from: usize,
    role: &'a Arc<Role>,
    /// Whether it changed something here.
    seen: bool,
}

/// Which edits stand, and which stood.
struct Standing<'a> {
    toggles: Vec<Toggle<'a>>,
    /// `Past::done`.
    done: &'a [(u64, u64)],
    own: &'a dyn Own,
}

impl<'a> Standing<'a> {
    /// The last undo or redo of it ahead of event `before`.
    fn last(&self, id: StepId, before: usize) -> Option<&'a Arc<Role>> {
        self.toggle(id, before).map(|t| t.role)
    }

    fn toggle(&self, id: StepId, before: usize) -> Option<&Toggle<'a>> {
        let upto = &self.toggles[..self.toggles.partition_point(|t| t.from < before)];
        upto.iter().rev().find(|t| t.role.of().is_some_and(|of| of.covers(id)))
    }

    /// Whether it stood ahead of event `at` and does not now, or the other way
    /// round, and what did that found nothing here to change. The page is the
    /// same with a settled one and without it, so that one never counts.
    fn changed_unseen(&self, id: StepId, at: usize) -> bool {
        !self.settled(id)
            && self.toggle(id, usize::MAX).is_some_and(|t| t.from >= at && !t.seen)
            && self.stood(id, at) != self.stood(id, usize::MAX)
    }

    fn stood(&self, id: StepId, before: usize) -> bool {
        !matches!(self.last(id, before).map(|r| &**r), Some(Role::Undo(_)))
    }

    /// See [`Own::settled`].
    fn settled(&self, id: StepId) -> bool {
        match id {
            StepId::Own(n) => self.own.settled(n),
            StepId::Sent(n) => self.done.iter().any(|r| (r.0..r.1).contains(&n)),
        }
    }

    fn stands(&self, id: StepId) -> bool {
        self.stood(id, usize::MAX) && !self.settled(id)
    }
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
        if role.of().is_some() && !Arc::ptr_eq(&role, &self.role) {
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
            });
        }
        if let Some(of) = role.of().filter(|of| of.sent) {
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
        });
    }

    fn push(&mut self, e: Event) {
        self.units += e.old.text.len();
        if *e.role == Role::Edit {
            let edit = self.edits.entry(e.id).or_insert((e.peer, None));
            edit.1 = edit.1.or(e.at.map(|_| self.gone + self.events.len()));
        }
        self.events.push_back(e);
        while self.events.len() > KEPT || self.units > KEPT_UNITS {
            let Some(e) = self.events.pop_front() else { break };
            self.units -= e.old.text.len();
            self.gone += 1;
            self.gone_op = Some(e.op);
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
    pub fn same_edits(&self, role: &Arc<Role>, own: &dyn Own) -> Option<Before> {
        let of = role.of()?;
        let changed = self.reach(0, |e| Arc::ptr_eq(&e.role, role));
        let (mut from, mut to) = changed.or_else(|| self.reach(0, |e| e.is_about(of)))?;
        let standing = self.standing(role, own);
        for _ in 0..64 {
            let (a, b) = match self.walk(from, to, &standing) {
                Walk::Found(before, (a, b)) if from <= a && b <= to => return Some(before),
                Walk::Found(_, reach) => reach,
                Walk::Wider(a, b) => (a, b),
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
    pub fn taken(&self, role: &Arc<Role>, own: &dyn Own, (mut a, mut b): (usize, usize)) -> Vec<u16> {
        let standing = self.standing(role, own);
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
            if *e.role == Role::Edit && e.what != What::Look && self.takes_again(e.id, &standing) {
                taken.extend(&e.old.text);
            }
        }
        taken
    }

    /// The place of the first event of a step, counted with the forgotten ones,
    /// also if it changed nothing.
    fn made(&self, id: StepId) -> Option<usize> {
        let changed = self.edits.get(&id)?.1;
        changed.or_else(|| Some(self.events.iter().position(|e| e.id == id)? + self.gone))
    }

    /// Whether what an edit took away is to go again with a redo. If its author
    /// redid it, it is. If they never pressed anything, the text is there because
    /// of somebody else's undo. That can have left nothing to undo of the edit, so
    /// that nobody could bring the text back, and only its author knows.
    fn takes_again(&self, id: StepId, standing: &Standing) -> bool {
        match self.last_press(id, standing) {
            Some(redone) => redone,
            None => matches!(id, StepId::Own(_)) && !standing.settled(id),
        }
    }

    /// Whether the last press of its author that went over an edit was a redo.
    /// That need not have been for the edit: a press passes by those before it of
    /// which other people's undos and redos have left nothing.
    fn last_press(&self, id: StepId, standing: &Standing) -> Option<bool> {
        let author = |id: StepId| self.edits.get(&id).map(|e| e.0.map(|p| p.author));
        let mut redone = None;
        // The place of the undo, if it is undone.
        let mut undone: Option<usize> = None;
        for t in &standing.toggles {
            let Some(of) = t.role.of() else { continue };
            let Some(first) = of.ids().next() else { continue };
            let undo = matches!(&**t.role, Role::Undo(_));
            let at = t.from + self.gone;
            // An edit made after an undo has left no redo of what was undone.
            let along = |id: StepId, upto: usize| self.made(id).is_some_and(|made| made < upto);
            let passed = || match undone {
                Some(undone) => !undo && first > id && along(first, undone),
                None => undo && first < id && along(id, at),
            };
            if of.covers(id) || author(first) == author(id) && passed() {
                undone = undo.then(|| undone.unwrap_or(at));
                redone = Some(!undo);
            }
        }
        redone
    }

    fn standing<'a>(&'a self, latest: &'a Arc<Role>, own: &'a dyn Own) -> Standing<'a> {
        let mut toggles: Vec<Toggle> = Vec::new();
        for (from, e) in self.events.iter().enumerate().filter(|(_, e)| e.role.of().is_some()) {
            let seen = e.at.is_some();
            match toggles.last_mut().filter(|t| Arc::ptr_eq(t.role, &e.role)) {
                Some(t) => t.seen |= seen,
                None => toggles.push(Toggle { from, role: &e.role, seen }),
            }
        }
        if !toggles.iter().any(|t| Arc::ptr_eq(t.role, latest)) {
            toggles.push(Toggle { from: self.events.len(), role: latest, seen: false });
        }
        Standing { toggles, done: &self.done, own }
    }

    /// The place of the first event of the steps `of`, `None` if one may have
    /// been forgotten. `peers` gets whose they are.
    fn first_of(&self, of: &Steps, peers: &mut Vec<Peer>) -> Option<usize> {
        let known = if of.sent { self.known_sent } else { self.known_own };
        if !of.ranges.first().is_some_and(|r| r.0 >= known) {
            return None;
        }
        let mut first = usize::MAX;
        for r in of.ranges.iter().filter(|r| r.0 < r.1) {
            for &(peer, at) in self.edits.range(of.id(r.0)..of.id(r.1)).map(|e| e.1) {
                first = at.map_or(first, |at| first.min(at - self.gone));
                peers.extend(peer.filter(|p| !peers.contains(p)));
            }
        }
        Some(first)
    }

    /// Go back from the text `[a, b)` of the document as it is, event by event.
    fn walk(&self, a: usize, b: usize, standing: &Standing) -> Walk {
        let (now_from, now_to) = (a, b);
        let (mut a, mut b) = (a, b);
        let mut back = Vec::new();
        // What others changed in the stretch and stays: its place, how long the
        // text was before, and how long it is now.
        let mut kept: Vec<(usize, usize, usize)> = Vec::new();
        // The undos and redos passed, and the place of the first event of what
        // they are about.
        let mut passed: Vec<&Arc<Role>> = Vec::new();
        let mut first = Some(usize::MAX);
        let mut peers: Vec<Peer> = Vec::new();
        // Whether all, and whether some, of what they are about stands.
        let (mut all_stand, mut some_stand) = (true, false);
        let mut edits = false;
        for (i, e) in self.events.iter().enumerate().rev() {
            let grown = e.old.text.len() as isize - e.new as isize;
            let shift = |p: usize| (p as isize + grown) as usize;
            let mut pass = |role| {
                if !passed.iter().any(|p| Arc::ptr_eq(p, role)) {
                    passed.push(role);
                    for id in role.of().into_iter().flat_map(Steps::ids) {
                        let stands = standing.stands(id);
                        some_stand |= stands;
                        all_stand &= stands || standing.settled(id);
                    }
                    first = role.of().and_then(|of| Some(self.first_of(of, &mut peers)?.min(first?)));
                }
            };
            if e.unseen && *e.role == Role::Edit && standing.stands(e.id) {
                // That text may be back by now, and looks as the edit has it.
                return Walk::None;
            }
            if let Some(at) = e.at {
                let end = at + e.new;
                let edit = *e.role == Role::Edit;
                // Most are clear of the stretch, and whether those stand takes
                // long to find out.
                if end < a {
                    (a, b) = (shift(a), shift(b));
                    kept.iter_mut().for_each(|k| k.0 = shift(k.0));
                } else if at <= b && edit && standing.stands(e.id) {
                    if at < b && end > a {
                        // Whether an undo has put some of what it took away back
                        // is not to tell.
                        let clear = e.what == What::Look || (e.what == What::Text && e.old.text.is_empty());
                        let inside = clear && a <= at && end <= b;
                        if !inside || kept.iter().any(|k| k.0 < end && k.0 + k.1 > at) {
                            return Walk::None;
                        }
                        let behind = kept.partition_point(|k| k.0 < end);
                        kept[behind..].iter_mut().for_each(|k| k.0 = shift(k.0));
                        kept.insert(behind, (at, e.old.text.len(), e.new));
                        b = shift(b);
                    } else if e.new == 0 && a <= at && at <= b {
                        return Walk::None;
                    } else if end <= a {
                        (a, b) = (shift(a), shift(b));
                        kept.iter_mut().for_each(|k| k.0 = shift(k.0));
                    }
                } else if at <= b {
                    if at < a || end > b {
                        let wide = (a.min(at), b.max(end));
                        let later = self.events.range(i + 1..);
                        let (from, to) = later.fold(wide, |h, e| e.forward(h));
                        return Walk::Wider(from.min(now_from), to.max(now_to));
                    }
                    if kept.iter().any(|k| k.0 <= end && k.0 + k.1 >= at) {
                        return Walk::None;
                    }
                    let behind = kept.partition_point(|k| k.0 < at);
                    let more: isize = kept[..behind].iter().map(|k| k.2 as isize - k.1 as isize).sum();
                    back.push((((at - a) as isize + more) as usize, e.new, i));
                    kept[behind..].iter_mut().for_each(|k| k.0 = shift(k.0));
                    b = shift(b);
                    if edit {
                        edits = true;
                        standing.last(e.id, usize::MAX).into_iter().for_each(&mut pass);
                    } else if e.role.of().is_some() {
                        pass(&e.role);
                    }
                }
            }
            // What it was ahead of an edit or undo of which the first steps are
            // forgotten is not known: they had begun by then.
            let before = if i > 0 { Some(self.events[i - 1].op) } else { self.gone_op };
            if before == Some(e.op) {
                continue;
            }
            // Either the edits were all made since then and are undone now, or
            // none was, and all of them stood then and stand now. With some of
            // each, whose text it is that two of them took depends on the way
            // there.
            let same = if edits {
                let Some(first) = first else { return Walk::None };
                if passed.is_empty() || some_stand {
                    return Walk::None;
                }
                first >= i
            } else {
                !passed.is_empty() && all_stand && e.role.of().is_some() && {
                    let mut ids = passed.iter().filter_map(|r| r.of()).flat_map(Steps::ids);
                    ids.all(|id| standing.stood(id, i) || standing.settled(id))
                }
            };
            if same {
                if self.disputed((a, b), i, edits.then_some(&peers), standing) {
                    continue;
                }
                let reach = self.reach(i, |e| {
                    *e.role == Role::Repair
                        || passed.iter().filter_map(|r| r.of()).any(|of| e.is_about(of))
                });
                let before = Before { from: now_from, to: now_to, back };
                return Walk::Found(before, reach.unwrap_or((now_from, now_to)));
            }
        }
        Walk::None
    }

    /// Whether the text that was at `[a, b)` ahead of event `at` may have been
    /// taken by two edits of which only one stood then. Whose it is depends on
    /// the way there. `made_by` has whoever made the edits since then, if there
    /// were any. Or whether an edit from before stands now that did not then, or
    /// the other way round.
    fn disputed(
        &self,
        (mut a, mut b): (usize, usize),
        at: usize,
        made_by: Option<&Vec<Peer>>,
        standing: &Standing,
    ) -> bool {
        for e in self.events.range(..at).rev() {
            let Some(from) = e.at else { continue };
            let to = from + e.new;
            if from > b {
                continue;
            }
            if to < a {
                a = a - e.new + e.old.text.len();
                b = b - e.new + e.old.text.len();
                continue;
            }
            (a, b) = (a.min(from), b.max(to) - e.new + e.old.text.len());
            // Others' undos had done its work, so the walk passed it by.
            if *e.role == Role::Edit && standing.changed_unseen(e.id, at) {
                return true;
            }
            let shares = match made_by {
                // Their author never saw what this one had taken.
                Some(peers) => {
                    let unknown_to = |p: &Peer| {
                        let same_author = e.peer.is_some_and(|by| by.author == p.author);
                        !same_author
                            && match e.id {
                                StepId::Sent(n) => n >= p.knew,
                                StepId::Own(n) => !standing.own.number(n).is_some_and(|n| n < p.knew),
                            }
                    };
                    *e.role == Role::Edit
                        && standing.stood(e.id, at)
                        && (standing.settled(e.id) || peers.iter().any(unknown_to))
                }
                None => match &*e.role {
                    Role::Undo(of) => of.ids().any(|id| !standing.stood(id, at)),
                    _ => false,
                },
            };
            if shares {
                return true;
            }
        }
        false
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
