//! What a Word file had around its text stays with the document, whoever
//! deletes the block it is on, and goes with it when another document comes.

use proptest::prelude::*;
use wordgard_core::block::attr;
use wordgard_core::{AuthorId, CollabServer, Editor};

const PAGE: &str = r#"{"v":1}"#;
const OTHER: &str = r#"{"v":2}"#;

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
    fn assert_page(&self, page: Option<&str>) {
        for e in &self.people {
            let mut copy = Editor::new();
            copy.load_snapshot(&e.snapshot().unwrap()).unwrap();
            assert_eq!(copy.page(), page, "{:?}", lines(e));
            assert_eq!(e.page(), page);
        }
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
    room.settle();
    assert_eq!(room.pages(), [None, None]);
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

proptest! {
    #![proptest_config(ProptestConfig { cases: 400, ..ProptestConfig::default() })]

    #[test]
    fn nobody_loses_it(acts in proptest::collection::vec(act(), 1..40)) {
        let mut room = Room::new(3, "one\ntwo\nthree\nfour\nfive");
        for (who, act) in acts {
            let nth = |e: &Editor, n: usize| {
                let blocks = e.blocks(0, e.block_count());
                blocks[n % blocks.len()].pos
            };
            match act {
                Act::Cut(n) => room.cut(who, n),
                Act::Type(n) => room.edit(who, |e, a, t| { let at = nth(e, n); e.apply_edit(at, at, "x", a, t, None); }),
                Act::Enter(n) => room.edit(who, |e, a, t| { let at = nth(e, n); e.apply_edit(at, at, "\n", a, t, None); }),
                Act::Clear => room.edit(who, |e, a, t| { let len = e.len(); e.apply_edit(0, len, "", a, t, None); }),
                Act::Undo => { room.people[who].undo(); }
                Act::Redo => { room.people[who].redo(); }
                Act::Sync => sync(&mut room.people[who], &mut room.server),
            }
            prop_assert_eq!(room.people[who].page(), Some(PAGE));
        }
        room.settle();
        room.assert_page(Some(PAGE));
    }
}
