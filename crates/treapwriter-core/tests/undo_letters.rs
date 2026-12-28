//! Which letters people have a right to when everybody types, deletes, edits
//! tables, goes offline and presses undo at the same time.
//!
//! That the page is the one they started from with everything undone is too much
//! to ask: when two people delete the same words, or a host edits inside
//! somebody's text, more than that can be there. What nobody may lose is this:
//!
//! - An undo takes away only what its user had put there, and what a host wrote
//!   inside of that.
//! - It brings back what its user had deleted, unless somebody else, or a host,
//!   deleted that too and has not undone it. Somebody who has not heard of
//!   everything yet may have to wait for it until they do.
//! - A redo takes away only what an edit had deleted that its author redid or can
//!   still undo, and what a host wrote inside of that.
//! - So a letter that is not there was deleted by an edit that stands or by a
//!   host, or went with the text it was written in. None is there twice.

use std::collections::{BTreeMap, BTreeSet};

use proptest::prelude::*;
use treapwriter_core::block::{CELL, ROW, TABLE};
use treapwriter_core::text::{SENTINEL_CLOSE, SENTINEL_OPEN};
use treapwriter_core::{AuthorId, CollabServer, Editor, Marks};

/// A place in the document or a table, scaled to what is there when it is used.
type Spot = u16;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Do {
    Type(Spot, u8),
    /// Typed right on, behind the last letter typed.
    More(u8),
    /// What a page does with a selection when a key is pressed.
    Replace(Spot, Spot, u8),
    Delete(Spot, Spot),
    /// Any range at all, block tokens or not.
    Cut(Spot, Spot),
    /// Three lines, over a selection.
    Paste(Spot, Spot),
    Enter(Spot),
    /// Backspace at the start of a line.
    Join(Spot),
    Kind(Spot, Spot, u8),
    Bold(Spot, Spot, bool),
    NewTable(Spot, u8),
    AddRow(Spot, bool),
    AddColumn(Spot, bool),
    DropRow(Spot),
    DropColumn(Spot),
    DropTable,
    Merge([Spot; 2], [Spot; 2]),
    Split(Spot, Spot),
    /// What is done from here to the next one is one press of undo.
    Group,
    Undo,
    Redo,
    /// Everybody hears of everything.
    Settle,
}

#[derive(Clone, Debug)]
struct Event {
    who: usize,
    host: bool,
    act: Do,
    /// Who syncs after it.
    syncs: [bool; 3],
}

fn span() -> impl Strategy<Value = (Spot, Spot)> {
    // Mostly short ones, as people make them.
    prop_oneof![
        2 => (any::<Spot>(), 0u16..16_000).prop_map(|(a, n)| (a, a.saturating_add(n))),
        1 => any::<(Spot, Spot)>(),
    ]
}

fn edit() -> impl Strategy<Value = Do> {
    let spot = any::<Spot>;
    let text = prop_oneof![
        4 => (spot(), 1u8..4).prop_map(|(a, n)| Do::Type(a, n)),
        3 => (1u8..3).prop_map(Do::More),
        2 => (span(), 1u8..3).prop_map(|((a, b), n)| Do::Replace(a, b, n)),
        7 => span().prop_map(|(a, b)| Do::Delete(a, b)),
        1 => span().prop_map(|(a, b)| Do::Cut(a, b)),
        1 => span().prop_map(|(a, b)| Do::Paste(a, b)),
        1 => spot().prop_map(Do::Enter),
        1 => spot().prop_map(Do::Join),
        1 => (span(), 0u8..8).prop_map(|((a, b), kind)| Do::Kind(a, b, kind)),
        1 => (span(), any::<bool>()).prop_map(|((a, b), on)| Do::Bold(a, b, on)),
    ];
    let table = prop_oneof![
        (spot(), 0u8..4).prop_map(|(a, shape)| Do::NewTable(a, shape)),
        (spot(), any::<bool>()).prop_map(|(a, inherit)| Do::AddRow(a, inherit)),
        (spot(), any::<bool>()).prop_map(|(a, inherit)| Do::AddColumn(a, inherit)),
        spot().prop_map(Do::DropRow),
        spot().prop_map(Do::DropColumn),
        Just(Do::DropTable),
        any::<([Spot; 2], [Spot; 2])>().prop_map(|(r, c)| Do::Merge(r, c)),
        any::<(Spot, Spot)>().prop_map(|(a, b)| Do::Split(a, b)),
    ];
    prop_oneof![22 => text, 8 => table]
}

fn event() -> impl Strategy<Value = Event> {
    let act = prop_oneof![
        25 => (edit(), Just(false)),
        5 => (edit(), Just(true)),
        5 => Just((Do::Undo, false)),
        3 => Just((Do::Redo, false)),
        2 => Just((Do::Group, false)),
        1 => Just((Do::Settle, false)),
    ];
    let syncs = prop::array::uniform3(prop::bool::weighted(1.0 / 3.0));
    (0usize..3, act, syncs).prop_map(|(who, (act, host), syncs)| Event { who, host, act, syncs })
}

/// What happens, with a spell offline for each person.
fn events() -> impl Strategy<Value = Vec<Event>> {
    let spell = prop_oneof![Just((0, 0)), any::<(Spot, Spot)>()];
    (prop::collection::vec(event(), 1..24), prop::array::uniform3(spell)).prop_map(|(mut events, spells)| {
        for (i, (a, b)) in spells.into_iter().enumerate() {
            let (a, b) = (pick(a.min(b), events.len()), pick(a.max(b), events.len()));
            events[a..b].iter_mut().for_each(|e| e.syncs[i] = false);
        }
        events
    })
}

fn pick(spot: Spot, n: usize) -> usize {
    spot as usize * n / (Spot::MAX as usize + 1)
}

/// A block of text that a caret can be in.
struct Line {
    start: usize,
    end: usize,
    cell: Option<usize>,
}

fn lines(e: &Editor) -> Vec<Line> {
    let mut out = Vec::new();
    let mut cells: Vec<(usize, usize)> = Vec::new();
    for (i, b) in e.blocks(0, e.block_count()).iter().enumerate() {
        cells.retain(|c| c.1 < b.depth);
        match b.kind {
            CELL => cells.push((i, b.depth)),
            TABLE | ROW => {}
            _ => {
                let end = b.pos + b.text.encode_utf16().count();
                out.push(Line { start: b.pos, end, cell: cells.last().map(|c| c.0) });
            }
        }
    }
    out
}

/// The ranges a page deletes for a selection. In each cell it goes over, and
/// between them, only the text goes, and whole lines go with their ends.
fn selected(e: &Editor, from: usize, to: usize) -> Vec<(usize, usize)> {
    let lines: Vec<Line> = lines(e).into_iter().filter(|l| l.end >= from && l.start <= to).collect();
    let mut out = Vec::new();
    for run in lines.chunk_by(|a, b| a.cell == b.cell) {
        let (first, last) = (&run[0], &run[run.len() - 1]);
        let (from, to) = (from.max(first.start), to.min(last.end));
        if run.len() > 1 && from == first.start && to == last.start {
            out.push((from - 1, to - 1));
        } else {
            out.push((from, to));
        }
    }
    out.retain(|r| r.0 < r.1);
    out
}

fn dump(e: &Editor) -> String {
    let blocks = e.blocks(0, e.block_count());
    let mut opened = blocks.iter();
    let mut out = String::new();
    for c in e.text(0, e.len()).chars() {
        match c {
            SENTINEL_OPEN => {
                let b = opened.next().unwrap();
                match b.kind {
                    TABLE => out.push_str("T["),
                    ROW => out.push_str("r["),
                    CELL => {
                        out.push('c');
                        b.attrs.iter().for_each(|(k, v)| out += &format!("{k}={v}"));
                        out.push('[');
                    }
                    k => out += &format!("{k}["),
                }
            }
            SENTINEL_CLOSE => out.push(']'),
            _ => out.push(c),
        }
    }
    out
}

/// The letters and how often each is there. Everybody types ones of their own.
fn letters(text: &str) -> BTreeMap<char, usize> {
    let mut out = BTreeMap::new();
    for c in text.chars().filter(|&c| !is_token(c)) {
        *out.entry(c).or_insert(0) += 1;
    }
    out
}

fn is_token(c: char) -> bool {
    matches!(c, SENTINEL_OPEN | SENTINEL_CLOSE)
}

fn all_text(e: &Editor) -> String {
    e.text(0, e.len())
}

fn author(i: usize) -> AuthorId {
    i as AuthorId + 1
}

/// What one press of undo takes back.
struct Entry {
    who: usize,
    id: u64,
    deleted: BTreeSet<char>,
    typed: BTreeSet<char>,
    /// Whether it put in block tokens.
    blocks: bool,
    stands: bool,
    redone: bool,
    /// Whether an edit made after its undo has left no redo of it.
    over: bool,
}

struct Room {
    people: Vec<Editor>,
    server: CollabServer,
    time: f64,
    /// How many letters were made up.
    made: u32,
    initial: BTreeSet<char>,
    host_wrote: BTreeSet<char>,
    host_deleted: BTreeSet<char>,
    entries: Vec<Entry>,
    /// What hosts wrote inside an entry's text: the letter, whose entry and which.
    inside: BTreeSet<(char, usize, u64)>,
    host_broke_a_line: bool,
    open: [bool; 3],
    last_typed: [Option<char>; 3],
}

impl Room {
    fn new(table: bool) -> Self {
        let person = || {
            let mut e = Editor::new();
            e.load(if table { "abcd\n\nefgh" } else { "abcd\nefgh\nijkl" }, 99);
            e.set_undo_coalesce_ms(500.0);
            e
        };
        let mut room = Room {
            people: (0..3).map(|_| person()).collect(),
            server: CollabServer::new(),
            time: 0.0,
            made: 0,
            initial: BTreeSet::new(),
            host_wrote: BTreeSet::new(),
            host_deleted: BTreeSet::new(),
            entries: Vec::new(),
            inside: BTreeSet::new(),
            host_broke_a_line: false,
            open: [false; 3],
            last_typed: [None; 3],
        };
        if table {
            let e = &mut room.people[0];
            e.insert_table(lines(e)[1].start - 1, 2, 3, author(0), 1.0);
            let cells: Vec<Line> = lines(e).into_iter().filter(|l| l.cell.is_some()).collect();
            for (cell, text) in cells.iter().zip(["U", "V", "W", "X", "Y", "Z"]).rev() {
                e.apply_edit(cell.start, cell.start, text, author(0), 1.0, None);
            }
        }
        room.settle();
        room.people.iter_mut().for_each(Editor::clear_history);
        room.initial = letters(&all_text(&room.people[0])).into_keys().collect();
        room
    }

    fn sync(&mut self, i: usize) {
        loop {
            let me = &mut self.people[i];
            for batch in self.server.changes_since(me.collab_version()) {
                let own = batch.author == author(i);
                me.try_collab_receive(batch, own, &[]).expect("a sound batch");
            }
            let Some(s) = me.collab_sendable() else { return };
            let json = serde_json::to_string(&s.batch).unwrap();
            self.server.try_receive(s.version, serde_json::from_str(&json).unwrap()).unwrap();
        }
    }

    /// Everybody hears of everything. What is not there then has to have a reason.
    fn settle(&mut self) {
        // Who hears of an undo may have to put a table right, which the others
        // are to hear of then. That has to come to an end.
        let mut rounds = 0;
        while rounds < 2 || self.people.iter().any(|e| e.collab_version() < self.server.version()) {
            (0..3).for_each(|i| self.sync(i));
            rounds += 1;
            assert!(rounds < 6, "there is no end to it");
        }
        let a = &self.people[0];
        for b in &self.people[1..] {
            assert_eq!((dump(a), a.doc_hash()), (dump(b), b.doc_hash()), "the copies differ");
        }
        assert!(a.check_invariants() && a.tables_valid());
        let there = letters(&all_text(a));
        nothing(there.iter().filter(|(_, n)| **n > 1).map(|(c, _)| c), "there twice", a);
        let typed = self.entries.iter().flat_map(|e| &e.typed);
        let all = self.initial.iter().chain(&self.host_wrote).chain(typed);
        nothing(all.filter(|c| !there.contains_key(c) && !self.explained(**c)), "gone for no reason", a);
    }

    /// Whether `i` has heard of all that anybody did.
    fn knows_all(&self, i: usize) -> bool {
        let up_to_date = self.people[i].collab_version() == self.server.version();
        up_to_date && (0..3).all(|j| j == i || self.people[j].collab_pending_count() == 0)
    }

    /// Whether an edit that stands deleted it, or none that stands put it there.
    fn explained(&self, c: char) -> bool {
        let undone = |who, id| self.entries.iter().any(|e| e.who == who && e.id == id && !e.stands);
        self.host_deleted.contains(&c)
            || self.inside.iter().any(|&(x, who, of)| x == c && undone(who, of))
            || self.entries.iter().any(|e| if e.stands { e.deleted.contains(&c) } else { e.typed.contains(&c) })
    }

    fn steps(&self, i: usize) -> (u64, u64) {
        (self.people[i].undo_step(), self.people[i].redo_step())
    }

    /// Checks an undo of `i` that made `gone` go from `text`.
    fn undid(&mut self, i: usize, text: &str, gone: &BTreeSet<char>) {
        let id = self.steps(i).0 + 1;
        let (mut deleted, mut blocks) = (BTreeSet::new(), false);
        for e in self.entries.iter_mut().filter(|e| e.who == i && e.stands && e.id >= id) {
            e.stands = false;
            blocks |= e.blocks;
            deleted.extend(e.deleted.iter().copied());
        }
        // Also of the entries undone before: a host can move what one of them typed
        // to where only one below it takes it away.
        let undone = self.entries.iter().filter(|e| e.who == i && !e.stands);
        let mine: BTreeSet<char> = undone.flat_map(|e| e.typed.iter().copied()).collect();
        let text: Vec<char> = text.chars().collect();
        let within = |c: char| {
            let at = text.iter().position(|&x| x == c).unwrap();
            let stays = |x: &&char| !(self.host_wrote.contains(x) && gone.contains(x));
            let of_it = |x: Option<&char>| x.is_some_and(|x| if is_token(*x) { blocks } else { mine.contains(x) });
            of_it(text[..at].iter().rev().find(stays)) && of_it(text[at..].iter().find(stays))
                || self.inside.iter().any(|&(x, who, of)| x == c && who == i && of >= id)
        };
        let of_host = gone.iter().copied().filter(|c| self.host_wrote.contains(c) && within(*c));
        let of_host: BTreeSet<char> = of_host.collect();
        let me = &self.people[i];
        nothing(gone.iter().filter(|c| !mine.contains(c) && !of_host.contains(c)), "taken by an undo", me);
        if let Some(e) = self.entries.iter_mut().find(|e| e.who == i && e.id >= id && !e.over) {
            e.typed.extend(of_host);
        }
        if self.knows_all(i) {
            let me = &self.people[i];
            let there = letters(&all_text(me));
            let missing = deleted.iter().filter(|c| !there.contains_key(c) && !self.explained(**c));
            nothing(missing, "not brought back by an undo", me);
        }
    }

    /// Checks a redo of `i` that made `gone` go.
    fn redid(&mut self, i: usize, gone: &BTreeSet<char>) {
        let next = Some(self.steps(i).1).filter(|&next| next != 0).unwrap_or(u64::MAX);
        for e in self.entries.iter_mut().filter(|e| e.who == i && !e.stands && !e.over && e.id < next) {
            e.stands = true;
            e.redone = true;
            // The host's text in what it deletes again goes too.
            e.deleted.extend(gone.iter().filter(|c| self.host_wrote.contains(c)));
        }
        let may_go = |c: char| {
            let by = || self.entries.iter().filter(|e| e.stands && e.deleted.contains(&c));
            let may = |e: &Entry| e.who == i || e.redone || e.id <= self.people[e.who].undo_step();
            by().any(may) || by().next().is_none() && self.explained(c)
        };
        nothing(gone.iter().filter(|c| !may_go(**c)), "taken by a redo", &self.people[i]);
    }

    /// Writes down what `i` did to `text`, and checks an undo or a redo.
    fn note(&mut self, i: usize, act: Do, text: &str, was: (u64, u64)) {
        let (before, after) = (letters(text), letters(&all_text(&self.people[i])));
        let gone: BTreeSet<char> = before.keys().filter(|c| !after.contains_key(c)).copied().collect();
        let came = after.keys().filter(|c| !before.contains_key(c)).copied().collect();
        let now = self.steps(i);
        let blocks = !matches!(act, Do::Type(..) | Do::More(_));
        match act {
            Do::Undo if now != was => self.undid(i, text, &gone),
            Do::Redo if now != was => self.redid(i, &gone),
            // For an edit that others left nothing of. It has no id to go by, and
            // `settle` says whether the letters are right.
            Do::Undo | Do::Redo => {}
            // Typed on, or in an open group.
            _ if now.0 == was.0 => {
                let mut mine = self.entries.iter_mut().rev();
                if let Some(e) = mine.find(|e| e.who == i && e.id == now.0 && e.stands) {
                    e.deleted.extend(gone);
                    e.typed.extend::<BTreeSet<char>>(came);
                    e.blocks |= blocks;
                }
            }
            _ => {
                self.entries.iter_mut().filter(|e| e.who == i && !e.stands).for_each(|e| e.over = true);
                let (stands, redone, over) = (true, false, false);
                let (who, id) = (i, now.0);
                self.entries.push(Entry { who, id, deleted: gone, typed: came, blocks, stands, redone, over });
            }
        }
    }

    /// Writes down what a host did to `text` in the copy of `i`.
    fn note_host(&mut self, i: usize, act: Do, text: &str) {
        self.host_broke_a_line |= matches!(act, Do::Enter(_) | Do::Paste(..) | Do::Join(_));
        let now = all_text(&self.people[i]);
        let (before, after) = (letters(text), letters(&now));
        self.host_deleted.extend(before.keys().filter(|c| !after.contains_key(c)));
        let new: BTreeSet<char> = after.keys().filter(|c| !before.contains_key(c)).copied().collect();
        self.host_wrote.extend(&new);
        let (text, now): (Vec<char>, Vec<char>) = (text.chars().collect(), now.chars().collect());
        let Some(first) = now.iter().position(|c| new.contains(c)) else { return };
        let last = now.iter().rposition(|c| new.contains(c)).unwrap();
        // Beside a host's letter inside an entry's text it is inside that as well.
        let beside = [first.checked_sub(1), Some(last + 1)].into_iter().flatten().filter_map(|at| now.get(at));
        let beside: Vec<char> = beside.copied().collect();
        let of = self.inside.iter().filter(|x| beside.contains(&x.0)).map(|x| (x.1, x.2));
        let mut of: BTreeSet<(usize, u64)> = of.collect();
        // What it replaced may have been the user's at the start only.
        let replaced = (&text[..first.min(text.len())], &text[first.min(text.len())..]);
        for (left, right) in [(&now[..first], &now[last + 1..]), replaced] {
            // A line that a host broke is still the user's on both sides.
            for broken in [false, self.host_broke_a_line] {
                let counts = |x: &&char| if is_token(**x) { !broken } else { !self.host_wrote.contains(x) };
                // The last entry that put it there: its undo takes it away.
                let entry = |x: Option<&char>| {
                    let x = *x?;
                    let put = |e: &&Entry| e.who == i && if is_token(x) { e.blocks } else { e.typed.contains(&x) };
                    self.entries.iter().filter(put).map(|e| e.id).max()
                };
                let sides = (entry(left.iter().rev().find(counts)), entry(right.iter().find(counts)));
                if let (Some(a), Some(b)) = sides {
                    of.insert((i, a.min(b)));
                }
            }
        }
        for c in new {
            self.inside.extend(of.iter().map(|&(who, id)| (c, who, id)));
        }
    }

    fn act(&mut self, ev: &Event) {
        let i = ev.who;
        if ev.act == Do::Settle {
            return self.settle();
        }
        self.time += if matches!(ev.act, Do::More(_)) { 50.0 } else { 10_000.0 };
        let (text, was) = (all_text(&self.people[i]), self.steps(i));
        if ev.host {
            self.people[i].begin_untracked();
            self.edit(i, ev.act);
            self.people[i].end_untracked();
            self.note_host(i, ev.act, &text);
        } else {
            self.edit(i, ev.act);
            self.note(i, ev.act, &text, was);
        }
        for j in (0..3).filter(|&j| ev.syncs[j]) {
            self.sync(j);
        }
    }

    fn new_letters(&mut self, n: u8) -> String {
        let first = self.made;
        self.made += u32::from(n);
        // Greek and on, to be told from what was there.
        (first..self.made).map(|i| char::from_u32(0x3b1 + i).unwrap()).collect()
    }

    fn edit(&mut self, i: usize, act: Do) {
        let (t, by) = (self.time, author(i));
        let new = match act {
            Do::Type(_, n) | Do::Replace(_, _, n) | Do::More(n) => self.new_letters(n),
            Do::Paste(..) => {
                let lines: Vec<String> = self.new_letters(3).chars().map(String::from).collect();
                lines.join("\n")
            }
            _ => String::new(),
        };
        let e = &mut self.people[i];
        let all = lines(e);
        let carets: Vec<usize> = all.iter().flat_map(|l| l.start..=l.end).collect();
        let caret = |s: Spot| carets[pick(s, carets.len())];
        let span = |a: Spot, b: Spot| {
            let (a, b) = (caret(a), caret(b));
            (a.min(b), a.max(b))
        };
        let grid = {
            let blocks = e.blocks(0, e.block_count());
            blocks.iter().find(|b| b.kind == TABLE).and_then(|b| e.table_at(b.pos))
        };
        match act {
            Do::Type(a, _) => {
                e.apply_edit(caret(a), caret(a), &new, by, t, None);
                self.last_typed[i] = new.chars().last();
            }
            Do::More(_) => {
                let text: Vec<u16> = e.text(0, e.len()).encode_utf16().collect();
                let at = self.last_typed[i].and_then(|c| text.iter().position(|&u| u == c as u16));
                if let Some(at) = at {
                    e.apply_edit(at + 1, at + 1, &new, by, t, None);
                    self.last_typed[i] = new.chars().last();
                }
            }
            Do::Delete(a, b) | Do::Replace(a, b, _) | Do::Paste(a, b) => {
                let (from, to) = span(a, b);
                let mut ranges = selected(e, from, to);
                if ranges.is_empty() && !new.is_empty() {
                    ranges.push((from, from));
                }
                e.begin_undo_group();
                for (n, (from, to)) in ranges.iter().enumerate().rev() {
                    e.apply_edit(*from, *to, if n == 0 { &new } else { "" }, by, t, None);
                }
                e.end_undo_group();
            }
            Do::Cut(a, b) => {
                let (a, b) = (pick(a, e.len() + 1), pick(b, e.len() + 1));
                e.apply_edit(a.min(b), a.max(b), "", by, t, None);
            }
            Do::Enter(a) => drop(e.apply_edit(caret(a), caret(a), "\n", by, t, None)),
            Do::Join(a) => {
                let l = &all[pick(a, all.len())];
                if l.start >= 2 {
                    e.apply_edit(l.start - 2, l.start, "", by, t, None);
                }
            }
            Do::Kind(a, b, kind) => {
                let (from, to) = span(a, b);
                e.set_block_kind(from, to, kind, by, t);
            }
            Do::Bold(a, b, on) => {
                let (from, to) = span(a, b);
                e.toggle_mark(from, to, Marks::BOLD, on, by, t);
            }
            Do::NewTable(a, shape) => {
                let l = &all[pick(a, all.len())];
                if l.cell.is_none() {
                    e.insert_table(l.start - 1, 1 + usize::from(shape & 1), 1 + usize::from(shape >> 1), by, t);
                }
            }
            Do::Group => {
                self.open[i] = !self.open[i];
                if self.open[i] {
                    e.begin_undo_group();
                } else {
                    e.end_undo_group();
                }
            }
            Do::Undo => drop(e.undo()),
            Do::Redo => drop(e.redo()),
            _ => {
                let Some(g) = grid else { return };
                let ends = |spots: [Spot; 2], n: usize| {
                    let [a, b] = spots.map(|s| pick(s, n));
                    (a.min(b), a.max(b))
                };
                let (rows, cols) = (g.rows.len(), g.width);
                match act {
                    Do::AddRow(a, inherit) => drop(e.table_insert_row(g.open, pick(a, rows + 1), inherit, by, t)),
                    Do::AddColumn(a, inherit) => {
                        e.table_insert_column(g.open, pick(a, cols + 1), inherit, by, t);
                    }
                    Do::DropRow(a) => drop(e.table_delete_row(g.open, pick(a, rows), by, t)),
                    Do::DropColumn(a) => drop(e.table_delete_column(g.open, pick(a, cols), by, t)),
                    Do::DropTable => drop(e.table_delete(g.open, by, t)),
                    Do::Merge(r, c) => {
                        let ((top, bottom), (left, right)) = (ends(r, rows), ends(c, cols));
                        e.table_merge_cells(g.open, top, left, bottom, right, by, t);
                    }
                    Do::Split(a, b) => drop(e.table_split_cell(g.open, pick(a, rows), pick(b, cols), by, t)),
                    _ => unreachable!(),
                }
            }
        }
    }

    /// Everybody presses undo, or redo, until nothing is left to press it for:
    /// in turns, or each all of theirs before anybody hears of it.
    fn press_all(&mut self, act: Do, apart: bool) {
        let can = |e: &Editor| if act == Do::Undo { e.can_undo() } else { e.can_redo() };
        for i in (0..3).cycle().take(1000) {
            if i == 0 && !self.people.iter().any(can) {
                return;
            }
            while can(&self.people[i]) {
                let (text, was) = (all_text(&self.people[i]), self.steps(i));
                let e = &mut self.people[i];
                let caret = if act == Do::Undo { e.undo() } else { e.redo() };
                assert!(caret.is_some(), "there is something to press it for, and nothing happens");
                self.note(i, act, &text, was);
                if !apart {
                    self.settle();
                    break;
                }
            }
            if apart && i == 2 {
                self.settle();
            }
        }
        panic!("there is no end to what can be pressed");
    }
}

fn nothing<'a>(letters: impl Iterator<Item = &'a char>, what: &str, e: &Editor) {
    let letters: String = letters.collect();
    assert!(letters.is_empty(), "{letters} {what}: {}", dump(e));
}

proptest! {
    #[test]
    fn nobody_loses_a_letter(table in any::<bool>(), apart in any::<bool>(), events in events()) {
        let mut room = Room::new(table);
        for ev in &events {
            room.act(ev);
        }
        for i in (0..3).filter(|&i| room.open[i]) {
            room.people[i].end_undo_group();
        }
        room.settle();
        room.press_all(Do::Undo, apart);
        let there = letters(&all_text(&room.people[0]));
        let gone = room.initial.iter().filter(|c| !there.contains_key(c) && !room.host_deleted.contains(c));
        nothing(gone, "gone with everything undone", &room.people[0]);
        room.press_all(Do::Redo, apart);
    }
}
