//! Two people do the same at one moment, as when both go back to the same
//! version, and mean to have it once.

use std::collections::BTreeMap;

use treapwriter_core::marks::Marks;
use treapwriter_core::{AuthorId, CollabServer, Editor, Snapshot, SnapshotBlock, SnapshotRun, Step};

const A: AuthorId = 1;
const B: AuthorId = 2;
const C: AuthorId = 3;
/// Who wrote the words that come back.
const BEFORE: AuthorId = 9;
const SIZE: &str = "x-tpw-page-size";

struct Room {
    server: CollabServer,
    people: Vec<Editor>,
}

impl Room {
    fn new(text: &str) -> Room {
        let mut people = vec![Editor::new(), Editor::new(), Editor::new()];
        for e in &mut people {
            e.load(text, 0);
            e.clear_history();
            e.collab_join(0);
        }
        Room {
            server: CollabServer::new(),
            people,
        }
    }

    fn hear(&mut self, who: usize) {
        let e = &mut self.people[who];
        for batch in self.server.changes_since(e.collab_version()) {
            e.collab_receive(batch, false, &[]);
        }
    }

    /// Whether the server took what `who` had to send.
    fn send(&mut self, who: usize) -> bool {
        let e = &mut self.people[who];
        let Some(s) = e.collab_sendable() else {
            return false;
        };
        let taken = self.server.try_receive(s.version, s.batch.clone()).is_ok();
        if taken {
            e.collab_receive(s.batch, true, &[]);
        }
        taken
    }

    /// The text everybody has, once all have heard of all.
    fn settle(&mut self) -> String {
        for _ in 0..3 {
            for who in 0..self.people.len() {
                self.hear(who);
                self.send(who);
            }
        }
        let texts: Vec<String> = self.people.iter().map(text).collect();
        assert!(texts.iter().all(|t| *t == texts[0]), "{texts:?}");
        let hashes: Vec<u64> = self.people.iter().map(|e| e.doc_hash()).collect();
        assert!(hashes.iter().all(|h| *h == hashes[0]), "{texts:?}");
        texts[0].clone()
    }

    fn bold(&self) -> Vec<bool> {
        self.people
            .iter()
            .map(|e| e.marks_at(2) & Marks::BOLD != 0)
            .collect()
    }
}

fn text(e: &Editor) -> String {
    e.text_content(0, e.len())
}

/// `words` in the place of `[from, to)`, by whoever wrote them before.
fn put(e: &mut Editor, from: usize, to: usize, words: &str, author: AuthorId) {
    let run = SnapshotRun {
        text: words.to_string(),
        marks: 0,
        attrs: BTreeMap::new(),
        author: BEFORE,
    };
    let holder = SnapshotBlock {
        kind: 0,
        depth: 0,
        attrs: BTreeMap::new(),
        runs: vec![run],
        tail: Vec::new(),
        open: None,
        close: None,
    };
    let snap = Snapshot {
        v: 1,
        blocks: vec![holder],
    };
    e.put_snapshot((from, to), &snap, Some((1, 1 + words.len())), author, 0.0)
        .unwrap();
}

/// "one two three" becomes "one 2 three!" with a bold start, as one step to
/// undo that is meant once.
fn go_back(e: &mut Editor, author: AuthorId, once: bool) {
    e.begin_undo_group();
    let end = e.len() - 1;
    put(e, end, end, "!", author);
    put(e, 5, 8, "2", author);
    e.toggle_mark(1, 4, Marks::BOLD, true, author, 0.0);
    if once {
        e.note_once();
    }
    e.end_undo_group();
}

#[test]
fn the_same_twice_at_one_moment_is_there_once() {
    let mut room = Room::new("one two three");
    go_back(&mut room.people[0], A, true);
    go_back(&mut room.people[1], B, true);
    // Both are on their way when the server takes the first.
    assert!(room.send(0));
    assert!(!room.send(1));
    room.hear(1);
    assert_eq!(
        room.people[1].collab_pending_count(),
        0,
        "nothing of it is left to send"
    );
    assert!(!room.people[1].can_undo() && !room.people[1].can_redo());
    // The second hears whose it is, once.
    assert_eq!(room.people[1].take_given_up().len(), 1);
    assert!(room.people[1].take_given_up().is_empty());
    assert!(room.people[0].take_given_up().is_empty());
    assert_eq!(room.settle(), "one 2 three!");
    assert_eq!(room.bold(), [true; 3]);
    // It is the first one's to take back.
    room.people[0].undo();
    assert_eq!(room.settle(), "one two three");
    assert_eq!(room.bold(), [false; 3]);
    room.people[0].redo();
    assert_eq!(room.settle(), "one 2 three!");
    assert_eq!(room.bold(), [true; 3]);
}

#[test]
fn without_the_note_both_stand() {
    let mut room = Room::new("one two three");
    go_back(&mut room.people[0], A, false);
    go_back(&mut room.people[1], B, false);
    assert_eq!(room.settle(), "one 22 three!!");
}

#[test]
fn after_what_a_third_one_typed_it_is_still_the_same() {
    let mut room = Room::new("one two three");
    go_back(&mut room.people[0], A, true);
    go_back(&mut room.people[1], B, true);
    room.people[2].apply_edit(2, 2, "<c>", C, 0.0, None);
    assert!(room.send(2));
    room.hear(0);
    room.hear(1);
    assert!(room.send(0));
    assert_eq!(room.settle(), "o<c>ne 2 three!");
    assert_eq!(room.bold(), [true; 3]);
    assert!(!room.people[1].can_undo());
    room.people[0].undo();
    assert_eq!(room.settle(), "o<c>ne two three");
}

#[test]
fn what_was_done_before_and_after_it_stays_to_undo() {
    let mut room = Room::new("one two three");
    room.people[1].apply_edit(14, 14, " four", B, 0.0, None);
    room.settle();
    go_back(&mut room.people[0], A, true);
    go_back(&mut room.people[1], B, true);
    room.people[1].apply_edit(6, 6, " and a half", B, 0.0, None);
    assert!(room.send(0));
    assert_eq!(room.settle(), "one 2 and a half three four!");
    room.people[1].undo();
    assert_eq!(room.settle(), "one 2 three four!", "the typing after it");
    room.people[1].undo();
    assert_eq!(
        room.settle(),
        "one 2 three!",
        "the typing before it, and not the version"
    );
    assert!(!room.people[1].can_undo());
    room.people[1].redo();
    room.people[1].redo();
    assert_eq!(room.settle(), "one 2 and a half three four!");
    room.people[0].undo();
    assert_eq!(room.settle(), "one two and a half three four");
}

#[test]
fn something_else_at_the_same_moment_is_not_given_up() {
    let mut room = Room::new("one two three");
    go_back(&mut room.people[0], A, true);
    // The same words, put elsewhere.
    let b = &mut room.people[1];
    b.begin_undo_group();
    put(b, 1, 1, "!", B);
    put(b, 6, 9, "2", B);
    b.note_once();
    b.end_undo_group();
    assert!(room.send(0));
    assert_eq!(room.settle(), "!one 22 three!");
    assert!(room.people[1].can_undo());
    assert!(room.people[1].take_given_up().is_empty());
}

#[test]
fn what_was_typed_before_it_keeps_both() {
    let mut room = Room::new("one two three");
    go_back(&mut room.people[0], A, true);
    room.people[1].apply_edit(1, 1, "x", B, 0.0, None);
    // The words are where they were for the first, one further on.
    let b = &mut room.people[1];
    b.begin_undo_group();
    let end = b.len() - 1;
    put(b, end, end, "!", B);
    put(b, 6, 9, "2", B);
    b.note_once();
    b.end_undo_group();
    assert!(room.send(0));
    assert_eq!(room.settle(), "xone 22 three!!");
}

#[test]
fn words_of_the_one_who_puts_them_in_are_each_ones_own() {
    let mut room = Room::new("one two three");
    for (who, author) in [(0, A), (1, B)] {
        let e = &mut room.people[who];
        e.begin_undo_group();
        e.apply_edit(5, 8, "2", author, 0.0, None);
        e.note_once();
        e.end_undo_group();
    }
    assert_eq!(room.settle(), "one 22 three");
}

/// The first block goes, which has the size of the page, and the document is
/// to have none.
fn go_back_without_the_first(e: &mut Editor, author: AuthorId) {
    e.begin_undo_group();
    e.apply_edit(0, 5, "", author, 0.0, None);
    e.keep_page(author, 0.0);
    e.set_block_attr_at(0, SIZE, None, author, 0.0);
    e.note_once();
    e.end_undo_group();
}

#[test]
fn what_is_the_documents_is_what_the_first_made_of_it() {
    for typed_after in [false, true] {
        let mut room = Room::new("one\ntwo three");
        room.people[2].set_block_attr_at(0, SIZE, Some("A5"), C, 0.0);
        room.settle();
        room.people.iter_mut().for_each(Editor::clear_history);
        go_back_without_the_first(&mut room.people[0], A);
        go_back_without_the_first(&mut room.people[1], B);
        if typed_after {
            room.people[1].apply_edit(1, 1, "<b>", B, 0.0, None);
        }
        assert!(room.send(0));
        assert_eq!(
            room.settle(),
            if typed_after {
                "<b>two three"
            } else {
                "two three"
            }
        );
        for e in &room.people {
            assert_eq!(e.page_setup(), Vec::new());
        }
        room.people[0].undo();
        assert_eq!(
            room.settle(),
            if typed_after {
                "one<b>two three"
            } else {
                "onetwo three"
            }
        );
        for e in &room.people {
            assert_eq!(e.page_setup(), vec![(SIZE, "A5")]);
        }
    }
}

/// A server checks a batch before it takes it. One that does not can pass on
/// a batch that begins with the steps of a going back and goes on with a step
/// no document takes.
#[test]
fn a_batch_that_begins_the_same_and_goes_on_badly_is_refused_whole() {
    for typed_after in [false, true] {
        let mut room = Room::new("one two three");
        go_back(&mut room.people[0], A, true);
        go_back(&mut room.people[1], B, true);
        if typed_after {
            room.people[1].apply_edit(1, 1, "<b>", B, 0.0, None);
        }
        let mut batch = room.people[0].collab_sendable().unwrap().batch;
        batch.changes.push(Step::Mark {
            from: 500,
            to: 501,
            mark: 1,
            on: true,
            prev: vec![(1, false)],
        });
        let b = &mut room.people[1];
        let state = |b: &Editor| {
            (
                b.doc_hash(),
                b.collab_version(),
                b.collab_pending_count(),
                b.can_undo(),
            )
        };
        let before = state(b);
        assert!(b.try_collab_receive(batch, false, &[]).is_err());
        assert_eq!(state(b), before, "typed after: {typed_after}");
        // What the server did take is still there to hear.
        assert!(room.send(0));
        let after = if typed_after { "<b>one 2 three!" } else { "one 2 three!" };
        assert_eq!(room.settle(), after);
    }
}

/// Both took the paragraph away that a third one was typing in, and each
/// gave those letters a paragraph of their own again.
#[test]
fn what_mends_the_text_of_a_third_one_is_done_once() {
    let room_of = |both: bool| {
        let mut room = Room::new("one\ntwo three");
        go_back_without_the_first(&mut room.people[0], A);
        if both {
            go_back_without_the_first(&mut room.people[1], B);
        }
        room.people[2].apply_edit(2, 2, "<c>", C, 0.0, None);
        assert!(room.send(2));
        room.hear(1);
        if both {
            assert!(room.send(1));
        }
        room.hear(0);
        if both {
            assert_eq!(room.people[0].collab_pending_count(), 0);
            assert_eq!(room.people[0].take_given_up(), vec![B]);
        }
        room
    };
    let (mut two, mut one) = (room_of(true), room_of(false));
    assert_eq!(two.settle(), one.settle());
    assert_eq!(two.settle(), "<c>two three");
    let paragraphs = |room: &Room| room.people[0].block_count();
    assert_eq!(paragraphs(&two), paragraphs(&one));
}
