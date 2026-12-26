//! Sessions of several people in which every answer of [`super::Past`] is
//! compared with that of [`super::plain`], and long ones in which the work for
//! the answers is counted.

use proptest::prelude::*;

use super::*;
use crate::{CollabServer, Editor, Marks};

/// Places are scaled to what is there when they are used.
#[derive(Clone, Copy, Debug)]
enum Do {
    Type(u16, u8),
    Delete(u16, u8),
    /// Any range, block tokens or not.
    Cut(u16, u16),
    Enter(u16),
    Bold(u16, u8, bool),
    Link(u16, u8, bool),
    Kind(u16, u16, u8),
    Table(u16),
    Merge(u16),
    /// What is done from here to the next one is one press of undo.
    Group,
    Undo(u8),
    Redo(u8),
}

#[derive(Clone, Debug)]
struct Event {
    who: usize,
    act: Do,
    /// Whether a host does it, whose edits are not on the undo stack.
    host: bool,
    /// Who syncs after it.
    syncs: [bool; 4],
}

fn event() -> impl Strategy<Value = Event> {
    let spot = any::<u16>;
    let act = prop_oneof![
        5 => (spot(), 1u8..4).prop_map(|(a, n)| Do::Type(a, n)),
        6 => (spot(), 1u8..6).prop_map(|(a, n)| Do::Delete(a, n)),
        1 => any::<(u16, u16)>().prop_map(|(a, b)| Do::Cut(a, b)),
        1 => spot().prop_map(Do::Enter),
        2 => (spot(), 1u8..6, any::<bool>()).prop_map(|(a, n, on)| Do::Bold(a, n, on)),
        1 => (spot(), 1u8..6, any::<bool>()).prop_map(|(a, n, on)| Do::Link(a, n, on)),
        1 => (spot(), spot(), 0u8..8).prop_map(|(a, b, kind)| Do::Kind(a, b, kind)),
        1 => spot().prop_map(Do::Table),
        1 => spot().prop_map(Do::Merge),
        1 => Just(Do::Group),
        6 => (1u8..6).prop_map(Do::Undo),
        4 => (1u8..6).prop_map(Do::Redo),
    ];
    let syncs = prop::array::uniform4(prop::bool::weighted(0.4));
    let host = prop::bool::weighted(0.05);
    (0usize..4, act, host, syncs).prop_map(|(who, act, host, syncs)| Event { who, act, host, syncs })
}

struct Room {
    people: Vec<Editor>,
    server: CollabServer,
    time: f64,
    open: [bool; 4],
    /// The most work for one press, and for one batch of somebody else.
    most: [usize; 2],
}

impl Room {
    fn new(people: usize, text: &str) -> Self {
        let person = || {
            let mut e = Editor::new();
            e.load(text, 99);
            e
        };
        Room {
            people: (0..people).map(|_| person()).collect(),
            server: CollabServer::new(),
            time: 0.0,
            open: [false; 4],
            most: [0; 2],
        }
    }

    fn sync(&mut self, i: usize) {
        let me = &mut self.people[i];
        loop {
            for batch in self.server.changes_since(me.collab_version()) {
                let own = batch.author == i as AuthorId + 1;
                GONE_THROUGH.with(|g| g.set(0));
                me.try_collab_receive(batch, own, &[]).expect("a sound batch");
                self.most[1] = self.most[1].max(GONE_THROUGH.with(|g| g.get()));
            }
            let Some(s) = me.collab_sendable() else { return };
            self.server.try_receive(s.version, s.batch).unwrap();
        }
    }

    fn act(&mut self, i: usize, act: Do, host: bool) {
        self.time += 10_000.0;
        let (t, by) = (self.time, i as AuthorId + 1);
        let e = &mut self.people[i];
        let end = e.len().saturating_sub(1);
        let at = |spot: u16| (1 + spot as usize * end / (1 << 16)).min(end);
        let until = |a: u16, n: u8| (at(a) + n as usize).min(end);
        if host {
            e.begin_untracked();
        }
        match act {
            Do::Type(a, n) => drop(e.apply_edit(at(a), at(a), &"xyz"[..n as usize], by, t, None)),
            Do::Delete(a, n) => drop(e.apply_edit(at(a), until(a, n), "", by, t, None)),
            Do::Cut(a, b) => drop(e.apply_edit(at(a).min(at(b)), at(a).max(at(b)), "", by, t, None)),
            Do::Enter(a) => drop(e.apply_edit(at(a), at(a), "\n", by, t, None)),
            Do::Bold(a, n, on) => drop(e.toggle_mark(at(a), until(a, n), Marks::BOLD, on, by, t)),
            Do::Link(a, n, on) => {
                e.set_mark_attr(at(a), until(a, n), "link", on.then_some("https://a.example"), by, t);
            }
            Do::Kind(a, b, kind) => e.set_block_kind(at(a).min(at(b)), at(a).max(at(b)), kind, by, t),
            Do::Table(a) => drop(e.insert_table(at(a), 2, 2, by, t)),
            Do::Merge(a) => {
                let blocks = e.blocks(0, e.block_count());
                let table = blocks.iter().find(|b| b.kind == crate::block::TABLE).and_then(|b| e.table_at(b.pos));
                if let Some(g) = table.filter(|g| g.rows.len() > 1 && g.width > 1) {
                    let (row, column) = (a as usize % (g.rows.len() - 1), a as usize / 256 % (g.width - 1));
                    e.table_merge_cells(g.open, row, column, row + 1, column + 1, by, t);
                }
            }
            Do::Group if host => {}
            Do::Group => {
                self.open[i] = !self.open[i];
                if self.open[i] {
                    e.begin_undo_group();
                } else {
                    e.end_undo_group();
                }
            }
            Do::Undo(n) | Do::Redo(n) => {
                for _ in 0..n {
                    GONE_THROUGH.with(|g| g.set(0));
                    let caret = if matches!(act, Do::Undo(_)) { e.undo() } else { e.redo() };
                    self.most[0] = self.most[0].max(GONE_THROUGH.with(|g| g.get()));
                    // Both ask as well.
                    e.can_undo();
                    e.can_redo();
                    if caret.is_none() {
                        break;
                    }
                }
            }
        }
        if host {
            self.people[i].end_untracked();
        }
    }
}

proptest! {
    #[test]
    fn it_answers_as_the_plain_way_does(
        people in 2usize..5,
        kept in prop_oneof![Just(KEPT), 3usize..60],
        events in prop::collection::vec(event(), 1..60),
    ) {
        KEPT_HERE.with(|k| k.set(kept));
        let mut room = Room::new(people, "abcdefgh\nijkl\nmnop");
        for ev in &events {
            let who = ev.who % people;
            room.act(who, ev.act, ev.host);
            (0..people).filter(|&i| ev.syncs[i]).for_each(|i| room.sync(i));
        }
        KEPT_HERE.with(|k| k.set(KEPT));
    }
}

/// What a client's own steps are called at the server and which are settled.
struct Told {
    numbers: Vec<Option<u64>>,
    settled: Vec<(u64, u64)>,
}

impl Own for Told {
    fn number(&self, id: u64) -> Option<u64> {
        self.numbers.get(id as usize).copied().flatten()
    }

    fn settled(&self, id: u64) -> bool {
        self.settled.iter().any(|r| (r.0..r.1).contains(&id))
    }

    fn waits(&self, id: u64) -> Option<&[(u64, u64)]> {
        let of = self.settled.iter().find(|r| (r.0..r.1).contains(&id));
        of.filter(|r| r.0 % 2 == 0).map(std::slice::from_ref)
    }
}

/// One press or batch: whose, of this client with 0, what it takes back or makes
/// again, by how many edits ago that was, and its changes. Each is a place, how
/// much goes and comes there, and what kind it is of.
#[derive(Clone, Debug)]
struct Made {
    by: AuthorId,
    knew: u64,
    toggles: Option<(bool, Vec<usize>)>,
    settles: bool,
    changes: Vec<(usize, usize, usize, u8)>,
}

fn made() -> impl Strategy<Value = Made> {
    let toggles = prop::option::of((any::<bool>(), prop::collection::vec(0usize..6, 1..3)));
    let changes = prop::collection::vec((0usize..12, 0usize..4, 0usize..4, 0u8..8), 0..4);
    (0u16..4, 0u64..12, toggles, prop::bool::weighted(0.1), changes).prop_map(|(by, knew, toggles, settles, changes)| {
        Made { by, knew, toggles, settles, changes }
    })
}

proptest! {
    /// More comes together in few changes than in a session, also what no editor
    /// would do.
    #[test]
    fn it_answers_as_the_plain_way_does_for_changes_made_at_random(
        all in prop::collection::vec(made(), 1..40),
        kept in prop_oneof![Just(KEPT), 5usize..60],
    ) {
        KEPT_HERE.with(|k| k.set(kept));
        let mut past = Past::default();
        let mut own = Told { numbers: Vec::new(), settled: Vec::new() };
        let mut sent = 0;
        // The edits of each, by their steps.
        let mut edits: [Vec<(u64, u64)>; 4] = Default::default();
        let mut roles: Vec<Arc<Role>> = Vec::new();
        let mut len = 12;
        for m in &all {
            let mine = &mut edits[m.by as usize];
            let first = if m.by == 0 { own.numbers.len() as u64 } else { sent };
            let mut of: Vec<(u64, u64)> = Vec::new();
            for ago in m.toggles.iter().flat_map(|t| &t.1) {
                of.extend(mine.len().checked_sub(ago + 1).map(|at| mine[at]));
            }
            let ranges = in_order(of.into_iter());
            let role = match &m.toggles {
                Some((undo, _)) if !ranges.is_empty() => {
                    let done = mine.iter().rev().skip(6).take(usize::from(m.settles)).copied().collect();
                    let of = Steps { sent: m.by != 0, ranges, done };
                    Arc::new(if *undo { Role::Undo(of) } else { Role::Redo(of) })
                }
                _ if m.knew == 11 => Arc::new(Role::Repair),
                _ => {
                    mine.push((first, first + m.changes.len().max(1) as u64));
                    Arc::new(Role::Edit)
                }
            };
            if role.of().is_some() {
                roles.push(role.clone());
            }
            past.begin(role.clone());
            for n in 0..m.changes.len().max(1) {
                if m.by != 0 {
                    let peer = Peer { author: m.by, knew: sent.saturating_sub(m.knew) };
                    past.of_peer(Some((sent, peer)));
                }
                if let Some(&(at, del, new, what)) = m.changes.get(n) {
                    let at = at.min(len);
                    let del = del.min(len - at);
                    let (new, what) = match what {
                        0 if m.by != 0 => {
                            past.missed();
                            (new, What::Text)
                        }
                        0..=5 => (new, What::Text),
                        6 => (del, What::Look),
                        _ => (new, What::Blocks),
                    };
                    let old = Content { text: vec![u16::from(b'a') + n as u16; del], ..Content::default() };
                    past.record(own.numbers.len() as u64, at, old, new, what);
                    match what {
                        // What the change before took, as when cells are merged.
                        What::Text if n > 0 => past.puts(&char::from(b'a' + n as u8 - 1).to_string().repeat(new)),
                        What::Blocks => past.widens(),
                        _ => {}
                    }
                    len = len - del + new;
                } else if m.by != 0 {
                    past.passed();
                }
                if m.by == 0 {
                    own.numbers.push((m.knew > 3).then_some(sent));
                    sent += u64::from(m.knew > 3);
                } else {
                    sent += 1;
                }
            }
            past.end();
            if m.by == 0 && m.settles {
                own.settled.extend(edits[0].iter().rev().nth(m.knew as usize));
            }
            // They compare.
            let mut looked = Looked::default();
            past.cells += 1;
            for role in roles.iter().rev().take(12) {
                past.same_edits(role, &own, &mut looked);
                past.same_edits_as(role, &own, Whose::NoMatter, &mut looked);
                past.same_edits_as(role, &own, Whose::Ours, &mut Looked::default());
                past.taken(role, &own, (len / 3, len / 2));
            }
            // One that is not made yet.
            if let Some(&last) = edits[0].last() {
                for role in [Role::Undo, Role::Redo] {
                    let of = Steps { sent: false, ranges: vec![last], done: Vec::new() };
                    let role = Arc::new(role(of));
                    past.same_edits(&role, &own, &mut looked);
                    past.same_edits_as(&role, &own, Whose::NoMatter, &mut looked);
                }
            }
            past.cells -= 1;
        }
        KEPT_HERE.with(|k| k.set(KEPT));
    }
}

/// The most work for one press and for one batch of somebody else, in the last
/// quarter of a session with that many changes, of which every fifth is an undo or
/// a redo.
fn most_work(changes: usize) -> [usize; 2] {
    plain::COMPARES.with(|c| c.set(false));
    let mut room = Room::new(3, &"a line of the report with words in it\n".repeat(40));
    let mut random = 0x9e37_79b9_7f4a_7c15_u64;
    let mut next = |n: usize| {
        random ^= random << 13;
        random ^= random >> 7;
        random ^= random << 17;
        (random >> 20) as usize % n
    };
    for n in 0..changes {
        if n == changes - changes / 4 {
            room.most = [0; 2];
        }
        let (who, spot) = (next(3), next(1 << 16) as u16);
        let act = match next(100) {
            0..=13 => Do::Undo(1),
            14..=21 => Do::Redo(1),
            22..=60 => Do::Type(spot, 3),
            61..=90 => Do::Delete(spot, 5),
            _ => Do::Bold(spot, 5, n % 2 == 0),
        };
        room.act(who, act, false);
        if next(3) > 0 {
            room.sync(who);
        }
    }
    plain::COMPARES.with(|c| c.set(true));
    room.most
}

#[test]
fn a_press_late_in_a_long_session_goes_through_the_changes_a_few_times_only() {
    let changes = 1000;
    for (work, what) in most_work(changes).into_iter().zip(["press", "batch"]) {
        assert!(work < 100 * changes, "a {what} went through {work} changes and presses");
    }
}
