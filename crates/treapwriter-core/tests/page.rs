//! What a Word file had around its text stays with the document, whoever
//! deletes the block it is on, and goes with it when another document comes.

use proptest::prelude::*;
use treapwriter_core::block::attr;
use treapwriter_core::{AuthorId, CollabServer, Editor};

const PAGE: &str = r#"{"v":1}"#;
const OTHER: &str = r#"{"v":2}"#;
const SIZE: &str = "x-tpw-page-size";
const MARGINS: &str = "x-tpw-page-margins";

fn sync(e: &mut Editor, server: &mut CollabServer) {
    loop {
        for batch in server.changes_since(e.collab_version()) {
            e.collab_receive(batch, false, &[]);
        }
        let Some(out) = e.collab_sendable() else {
            return;
        };
        let batch = out.batch.clone();
        server.try_receive(out.version, out.batch).unwrap();
        e.collab_receive(batch, true, &[]);
    }
}

struct Room {
    people: Vec<Editor>,
    server: CollabServer,
    time: f64,
}

impl Room {
    /// `people` editors on `text`, whose first block has the page.
    fn new(people: usize, text: &str) -> Self {
        let editor = || {
            let mut e = Editor::new();
            e.load(text, 0);
            e
        };
        let mut room = Room {
            people: (0..people).map(|_| editor()).collect(),
            server: CollabServer::new(),
            time: 0.0,
        };
        room.people[0].set_block_attr_at(0, attr::PAGE, Some(PAGE), 1, 0.0);
        room.people[0].set_block_attr_at(0, SIZE, Some("A5"), 1, 0.0);
        room.settle();
        room.people.iter_mut().for_each(Editor::clear_history);
        room
    }

    fn settle(&mut self) {
        for _ in 0..3 {
            for e in &mut self.people {
                sync(e, &mut self.server);
            }
        }
        let hashes: Vec<u64> = self.people.iter().map(Editor::doc_hash).collect();
        assert!(hashes.windows(2).all(|w| w[0] == w[1]), "{:?}", self.texts());
    }

    /// Everybody is up to date and has edited since. When three delete the
    /// first blocks at once, what is the document's can be off the document
    /// until somebody who has it in mind does.
    fn settle_and_edit(&mut self) {
        self.settle();
        for who in 0..self.people.len() {
            self.edit(who, |_, _, _| {});
            self.settle();
        }
    }

    fn texts(&self) -> Vec<Vec<String>> {
        self.people.iter().map(lines).collect()
    }

    /// `edit` as a host makes one for person `who`.
    fn edit(&mut self, who: usize, edit: impl FnOnce(&mut Editor, AuthorId, f64)) {
        self.time += 10_000.0;
        let author = who as AuthorId + 1;
        let e = &mut self.people[who];
        e.begin_undo_group();
        edit(e, author, self.time);
        e.end_undo_group();
        e.keep_page(author, self.time);
    }

    /// Takes out line `n` with its block.
    fn cut(&mut self, who: usize, n: usize) {
        self.edit(who, |e, author, time| cut(e, n, author, time));
    }

    fn pages(&self) -> Vec<Option<&str>> {
        self.people.iter().map(Editor::page).collect()
    }

    /// The page is in the document of everybody, and not only kept in mind.
    /// Its size goes the same way, as what the document had first.
    fn assert_page(&self, page: Option<&str>) {
        let setup = if page == Some(PAGE) { vec![(SIZE, "A5")] } else { Vec::new() };
        for e in &self.people {
            let mut copy = Editor::new();
            copy.load_snapshot(&e.snapshot().unwrap()).unwrap();
            assert_eq!(copy.page(), page, "{:?}", lines(e));
            assert_eq!(e.page(), page);
            assert_eq!(copy.page_setup(), setup, "{:?}", lines(e));
            assert_eq!(e.page_setup(), setup);
        }
    }

    fn set(&mut self, who: usize, key: &str, value: Option<&str>) {
        self.edit(who, |e, author, time| e.set_block_attr_at(0, key, value, author, time));
    }

    fn setups(&self) -> Vec<Vec<(&str, &str)>> {
        self.people.iter().map(Editor::page_setup).collect()
    }
}

fn lines(e: &Editor) -> Vec<String> {
    e.blocks(0, e.block_count()).into_iter().map(|b| b.text).collect()
}

fn cut(e: &mut Editor, n: usize, author: AuthorId, time: f64) {
    let blocks = e.blocks(0, e.block_count());
    let Some(b) = blocks.get(n).filter(|_| blocks.len() > 1) else { return };
    // The tokens around its text too.
    let end = b.pos + b.text.encode_utf16().count();
    e.apply_edit(b.pos - 1, end + 1, "", author, time, None);
}

/// Another document in the place of this one, as the view opens a file.
fn open(e: &mut Editor, text: &str, page: Option<&str>, author: AuthorId, time: f64) {
    e.set_page(None, author, time);
    let from = e.blocks(0, 1)[0].pos;
    e.apply_edit(from, e.len() - 1, text, author, time, None);
    if page.is_some() {
        e.set_page(page, author, time);
    }
    e.keep_page(author, time);
}

#[test]
fn a_block_does_not_tell_its_page() {
    let mut room = Room::new(1, "one\ntwo");
    let e = &mut room.people[0];
    e.set_block_attr_at(0, attr::ALIGN, Some("center"), 1, 1.0);
    let told = &e.blocks(0, 1)[0].attrs;
    assert_eq!(told.keys().collect::<Vec<_>>(), [attr::ALIGN]);
    assert_eq!(&e.block_attrs(0), told);
    assert_eq!(e.page(), Some(PAGE));
}

#[test]
fn two_people_delete_the_first_two_blocks_at_once() {
    for (first, second) in [(0, 1), (1, 0)] {
        let mut room = Room::new(3, "one\ntwo\nthree\nfour");
        room.cut(first, 0);
        room.cut(second, 1);
        for who in [0, 1, 2, 0] {
            sync(&mut room.people[who], &mut room.server);
        }
        room.settle();
        assert_eq!(room.texts()[2], ["three", "four"]);
        room.assert_page(Some(PAGE));
        // And with either or both of the two undone.
        for who in [first, second] {
            room.people[who].undo();
            room.settle();
            room.assert_page(Some(PAGE));
        }
        assert_eq!(room.texts()[2], ["one", "two", "three", "four"]);
        for who in [second, first] {
            room.people[who].redo();
            room.settle();
            room.assert_page(Some(PAGE));
        }
        assert_eq!(room.texts()[2], ["three", "four"]);
    }
}

#[test]
fn a_peer_who_was_offline_deletes_the_blocks_it_moved_to() {
    let mut room = Room::new(3, "one\ntwo\nthree\nfour\nfive");
    // Offline, one deletes the lines two to four, one by one.
    (0..3).for_each(|_| room.cut(1, 1));
    // Meanwhile the first line goes, and the second, which has the page then.
    for _ in 0..2 {
        room.cut(0, 0);
        sync(&mut room.people[0], &mut room.server);
        sync(&mut room.people[2], &mut room.server);
    }
    room.settle();
    assert_eq!(room.texts()[0], ["five"]);
    room.assert_page(Some(PAGE));
}

#[test]
fn an_undo_that_takes_the_block_out_leaves_the_page() {
    let mut room = Room::new(2, "one");
    room.edit(0, |e, author, time| {
        let end = e.len() - 1;
        e.apply_edit(end, end, "\ntwo", author, time, None);
    });
    room.settle();
    room.cut(1, 0);
    room.settle();
    assert_eq!(room.texts()[0], ["two"]);
    room.people[0].undo();
    room.settle();
    room.assert_page(Some(PAGE));
}

#[test]
fn another_document_does_not_get_it() {
    // Beside a peer who deletes a block or two, before it at the server or after.
    for cuts in 0..3 {
        for first in [0, 1] {
            for page in [None, Some(OTHER)] {
                let mut room = Room::new(3, "one\ntwo\nthree");
                room.edit(0, |e, author, time| open(e, "new\ntext", page, author, time));
                (0..cuts).for_each(|_| room.cut(1, 0));
                sync(&mut room.people[first], &mut room.server);
                room.settle();
                room.assert_page(page);
                room.cut(2, 0);
                room.settle();
                room.assert_page(page);
                room.people[0].undo();
                room.settle();
                room.assert_page(Some(PAGE));
            }
        }
    }
}

#[test]
fn a_view_that_only_looks_on_writes_nothing() {
    let mut room = Room::new(2, "one\ntwo\nthree");
    // From before the core kept it: the block goes, and nothing is said.
    room.people[0].begin_undo_group();
    cut(&mut room.people[0], 0, 1, 1.0);
    room.people[0].end_undo_group();
    sync(&mut room.people[0], &mut room.server);
    sync(&mut room.people[1], &mut room.server);
    assert_eq!(room.people[1].collab_pending_count(), 0);
    assert_eq!(room.pages()[1], Some(PAGE));
    room.edit(1, |e, author, time| {
        e.apply_edit(1, 1, "x", author, time, None);
    });
    room.settle();
    room.assert_page(Some(PAGE));

    // The same client opens a file without a page.
    let e = &mut room.people[0];
    let from = e.blocks(0, 1)[0].pos;
    e.apply_edit(from, e.len() - 1, "new", 1, 2.0, None);
    e.set_block_attr_at(0, attr::PAGE, None, 1, 2.0);
    e.set_block_attr_at(0, SIZE, None, 1, 2.0);
    room.settle();
    assert_eq!(room.pages(), [None, None]);
    assert_eq!(room.setups(), [[], []]);
}

#[test]
fn two_people_change_the_setup_at_once() {
    for (first, second) in [(0, 1), (1, 0)] {
        let mut room = Room::new(3, "one\ntwo\nthree");
        room.set(0, SIZE, Some("Letter"));
        room.set(1, MARGINS, Some("720 720 720 720"));
        // And one of them takes out the block it is on.
        room.cut(1, 0);
        sync(&mut room.people[first], &mut room.server);
        sync(&mut room.people[second], &mut room.server);
        room.settle();
        let both = vec![(SIZE, "Letter"), (MARGINS, "720 720 720 720")];
        assert_eq!(room.setups(), vec![both.clone(); 3]);
        // Each takes back their own.
        room.people[0].undo();
        room.settle();
        assert_eq!(room.setups(), vec![vec![(SIZE, "A5"), both[1]]; 3]);
        room.people[1].undo();
        room.people[1].undo();
        room.settle();
        assert_eq!(room.setups(), vec![[(SIZE, "A5")]; 3]);
        assert_eq!(room.texts()[2], ["one", "two", "three"]);
        room.people[0].redo();
        room.settle();
        assert_eq!(room.setups(), vec![[(SIZE, "Letter")]; 3]);

        room.set(0, SIZE, Some("A3"));
        room.set(1, SIZE, Some("Legal"));
        sync(&mut room.people[first], &mut room.server);
        sync(&mut room.people[second], &mut room.server);
        room.settle();
        // Whoever comes second at the server, as for any attribute.
        let last = if second == 0 { "A3" } else { "Legal" };
        assert_eq!(room.setups(), vec![[(SIZE, last)]; 3]);
    }
}

#[test]
fn an_undo_of_a_first_setup_leaves_none() {
    let mut room = Room::new(2, "one\ntwo");
    room.set(0, MARGINS, Some("1 1 1 1"));
    room.settle();
    room.cut(1, 0);
    room.settle();
    room.people[0].undo();
    room.settle();
    assert_eq!(room.setups(), vec![[(SIZE, "A5")]; 2]);
    // Taken off, which nobody mistakes for lost.
    room.set(1, SIZE, None);
    room.settle();
    room.edit(0, |e, author, time| {
        e.apply_edit(1, 1, "x", author, time, None);
    });
    room.settle();
    assert_eq!(room.setups(), [[], []]);
}

#[test]
fn a_block_does_not_tell_the_setup_and_a_split_does_not_copy_it() {
    let mut room = Room::new(1, "one");
    room.edit(0, |e, author, time| {
        e.apply_edit(2, 2, "\n", author, time, None);
    });
    let e = &room.people[0];
    assert!(e.blocks(0, 2).iter().all(|b| b.attrs.is_empty()));
    assert_eq!(e.page_setup(), [(SIZE, "A5")]);
}

#[derive(Clone, Debug)]
enum Act {
    Cut(usize),
    Type(usize),
    Enter(usize),
    Clear,
    Undo,
    Redo,
    Sync,
    Set(usize),
}

fn act() -> impl Strategy<Value = (usize, Act)> {
    let act = prop_oneof![
        4 => (0..5usize).prop_map(Act::Cut),
        2 => (0..5usize).prop_map(Act::Type),
        2 => (0..5usize).prop_map(Act::Enter),
        1 => Just(Act::Clear),
        3 => Just(Act::Undo),
        2 => Just(Act::Redo),
        4 => Just(Act::Sync),
    ];
    (0..3usize, act)
}

fn act_or_set() -> impl Strategy<Value = (usize, Act)> {
    prop_oneof![3 => act(), 1 => (0..3usize, (0..6usize).prop_map(Act::Set))]
}

fn do_act(room: &mut Room, who: usize, act: &Act) {
    let nth = |e: &Editor, n: usize| {
        let blocks = e.blocks(0, e.block_count());
        blocks[n % blocks.len()].pos
    };
    match *act {
        Act::Cut(n) => room.cut(who, n),
        Act::Type(n) => room.edit(who, |e, a, t| { let at = nth(e, n); e.apply_edit(at, at, "x", a, t, None); }),
        Act::Enter(n) => room.edit(who, |e, a, t| { let at = nth(e, n); e.apply_edit(at, at, "\n", a, t, None); }),
        Act::Clear => room.edit(who, |e, a, t| { let len = e.len(); e.apply_edit(0, len, "", a, t, None); }),
        Act::Undo => { room.people[who].undo(); }
        Act::Redo => { room.people[who].redo(); }
        Act::Sync => sync(&mut room.people[who], &mut room.server),
        Act::Set(n) => room.set(who, [SIZE, MARGINS][n % 2], Some(["1", "2", "3"][n / 2])),
    }
}

/// The undo brings the first block back with what is the document's, and only
/// then takes that off the block it was moved to.
#[test]
fn an_undo_sent_with_its_edits_does_not_read_as_taking_it_off() {
    let mut room = Room::new(3, "one\ntwo\nthree\nfour\nfive");
    let acts = [Act::Cut(0), Act::Enter(3), Act::Clear, Act::Type(0), Act::Undo, Act::Undo, Act::Undo, Act::Redo];
    acts.iter().for_each(|act| do_act(&mut room, 1, act));
    do_act(&mut room, 2, &Act::Clear);
    do_act(&mut room, 1, &Act::Undo);
    room.settle();
    room.assert_page(Some(PAGE));
}

/// Each goes on to the end with everybody having the page, in mind at least.
fn nobody_loses_it_in(acts: &[(usize, Act)]) {
    let mut room = Room::new(3, "one\ntwo\nthree\nfour\nfive");
    for (who, act) in acts {
        do_act(&mut room, *who, act);
        assert_eq!(room.people[*who].page(), Some(PAGE), "after {act:?} of {who}");
    }
    room.settle_and_edit();
    room.assert_page(Some(PAGE));
}

/// One has it on the first block and takes it off another, where an undo had
/// brought it back, and says nothing of the first. To whoever took that first
/// block out meanwhile, this is all there is to hear of it.
#[test]
fn a_copy_that_is_cleared_is_not_the_page_going() {
    use Act::*;
    nobody_loses_it_in(&[(2, Cut(0)), (0, Cut(0)), (2, Cut(0)), (1, Enter(0)), (2, Cut(0)), (2, Undo), (2, Undo), (2, Sync), (1, Cut(3)), (2, Cut(0)), (2, Sync), (1, Sync)]);
    nobody_loses_it_in(&[(0, Cut(4)), (0, Clear), (1, Type(0)), (0, Enter(0)), (0, Clear), (0, Undo), (1, Sync), (0, Enter(0)), (0, Sync), (0, Enter(0)), (0, Enter(0)), (2, Cut(0)), (2, Cut(2)), (1, Sync), (1, Cut(0)), (0, Undo)]);
    nobody_loses_it_in(&[(0, Enter(0)), (0, Cut(0)), (0, Undo), (1, Type(0)), (1, Sync), (0, Cut(0)), (0, Sync), (2, Clear), (0, Undo), (2, Sync), (2, Cut(0)), (2, Sync), (0, Sync)]);
    nobody_loses_it_in(&[(2, Cut(0)), (2, Cut(2)), (2, Sync), (0, Cut(2)), (0, Enter(3)), (1, Sync), (2, Cut(0)), (2, Undo), (2, Clear), (0, Clear), (2, Undo), (2, Undo), (2, Redo), (0, Undo), (1, Cut(2)), (2, Sync), (0, Sync), (0, Cut(0))]);
}

/// The other block is the last that has it here: an edit that waits took out
/// the one that is first for the peer.
#[test]
fn a_copy_that_is_cleared_where_it_is_the_last_is_kept_in_mind() {
    use Act::*;
    nobody_loses_it_in(&[(0, Cut(0)), (0, Undo), (1, Clear), (1, Undo), (0, Sync), (1, Sync), (2, Sync), (2, Cut(0)), (1, Clear), (2, Sync), (1, Sync)]);
    nobody_loses_it_in(&[(2, Clear), (0, Cut(0)), (2, Sync), (0, Undo), (2, Undo), (0, Sync), (2, Cut(4)), (0, Enter(0)), (0, Cut(2)), (0, Cut(0)), (2, Sync), (2, Clear), (0, Sync), (2, Sync), (0, Cut(0)), (2, Cut(0)), (0, Undo), (0, Cut(0)), (0, Undo)]);
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 400, ..ProptestConfig::default() })]

    #[test]
    fn nobody_loses_it(acts in proptest::collection::vec(act(), 1..40)) {
        let mut room = Room::new(3, "one\ntwo\nthree\nfour\nfive");
        for (who, act) in acts {
            do_act(&mut room, who, &act);
            prop_assert_eq!(room.people[who].page(), Some(PAGE));
            prop_assert_eq!(room.people[who].page_setup(), [(SIZE, "A5")]);
        }
        room.settle_and_edit();
        room.assert_page(Some(PAGE));
    }

    #[test]
    fn everybody_ends_up_with_the_same_setup(acts in proptest::collection::vec(act_or_set(), 1..40)) {
        let mut room = Room::new(3, "one\ntwo\nthree\nfour\nfive");
        for (who, act) in acts {
            let before = room.people[who].page_setup().into_iter().map(|(k, v)| (k, v.to_string())).collect::<Vec<_>>();
            do_act(&mut room, who, &act);
            // An edit of the text leaves it alone.
            if matches!(act, Act::Cut(_) | Act::Type(_) | Act::Enter(_) | Act::Clear) {
                let after = room.people[who].page_setup().into_iter().map(|(k, v)| (k, v.to_string())).collect::<Vec<_>>();
                prop_assert_eq!(before, after);
            }
            // No one takes the paper off.
            prop_assert!(room.people[who].page_setup().iter().any(|s| s.0 == SIZE));
        }
        room.settle_and_edit();
        let setups = room.setups();
        prop_assert!(setups.windows(2).all(|w| w[0] == w[1]), "{:?}", setups);
        let mut copy = Editor::new();
        copy.load_snapshot(&room.people[0].snapshot().unwrap()).unwrap();
        prop_assert_eq!(copy.page_setup(), room.people[0].page_setup());
        prop_assert_eq!(room.pages(), [Some(PAGE); 3]);
    }

    #[test]
    fn undoing_everything_brings_the_first_setup_back(acts in proptest::collection::vec(act_or_set(), 1..30)) {
        let mut room = Room::new(1, "one\ntwo\nthree");
        for (_, act) in acts.into_iter().filter(|a| !matches!(a.1, Act::Undo | Act::Redo)) {
            do_act(&mut room, 0, &act);
        }
        let last: Vec<_> = room.people[0].page_setup().into_iter().map(|(k, v)| (k, v.to_string())).collect();
        while room.people[0].can_undo() {
            room.people[0].undo();
        }
        prop_assert_eq!(room.people[0].page_setup(), [(SIZE, "A5")]);
        while room.people[0].can_redo() {
            room.people[0].redo();
        }
        let again: Vec<_> = room.people[0].page_setup().into_iter().map(|(k, v)| (k, v.to_string())).collect();
        prop_assert_eq!(again, last);
    }
}
