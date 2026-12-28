//! Text typed without a connection waits as few steps, and nothing else tells
//! that from a step for each key.

use proptest::prelude::*;
use treapwriter_core::block::H1;
use treapwriter_core::{AuthorId, CollabServer, Editor, Marks};

const NEVER: usize = usize::MAX;

fn page(e: &Editor) -> (String, u64) {
    (format!("{:?}", e.blocks(0, e.block_count())), e.doc_hash())
}

fn waiting(e: &Editor) -> usize {
    e.collab_pending().map_or(0, |s| s.batch.changes.len())
}

/// A person who writes `keys` keys, a word now and then in bold, with typing
/// pauses and line breaks.
fn write(e: &mut Editor, keys: usize) {
    let mut time = 0.0;
    let mut at = e.len() - 1;
    for i in 0..keys {
        time += if i % 40 == 0 { 3000.0 } else { 150.0 };
        let (key, len) = match i {
            _ if i % 200 == 199 => ("\n", 2),
            _ if i % 7 == 6 => (" ", 1),
            _ => ("x", 1),
        };
        let bold = if i % 100 < 10 { Marks::BOLD } else { 0 };
        e.apply_edit(at, at, key, 1, time, Some(bold));
        at += len;
    }
}

#[test]
fn a_long_text_waits_as_few_steps() {
    let mut e = Editor::new();
    e.set_undo_coalesce_ms(500.0);
    e.load("", 0);
    write(&mut e, 10_000);
    assert!(waiting(&e) < 1000, "{} steps", waiting(&e));
    while e.undo().is_some() {}
    assert_eq!(e.text_content(0, e.len()), "\n".repeat(e.block_count() - 1));
}

/// Where every key is an undo press of its own, only those are apart that an
/// undo still reaches.
#[test]
fn keys_that_no_undo_reaches_are_joined() {
    let mut e = Editor::new();
    e.load("", 0);
    for i in 0..10_000 {
        e.apply_edit(1 + i, 1 + i, "x", 1, i as f64 * 1000.0, None);
    }
    assert!(waiting(&e) <= 1024, "{} steps", waiting(&e));
    for left in (9_500..10_000).rev() {
        e.undo().unwrap();
        assert_eq!(e.len(), left + 2);
    }
    assert!(e.undo().is_none());
}

/// Nobody else has heard of what was typed and undone before it was sent, so
/// nothing of it goes out, however it was joined.
#[test]
fn an_undo_of_joined_keys_takes_them_off_the_list() {
    let mut e = Editor::new();
    e.join_typing_after(1);
    e.set_undo_coalesce_ms(500.0);
    e.load("one", 0);
    let mut time = 0.0;
    for (i, key) in ["t", "w", "o", "s", "i", "x"].into_iter().enumerate() {
        time += if i == 3 { 5000.0 } else { 100.0 };
        e.apply_edit(4 + i, 4 + i, key, 1, time, Some(Marks::BOLD));
    }
    assert_eq!(waiting(&e), 4, "two words of a text and a format each");
    e.undo();
    assert_eq!((waiting(&e), e.text_content(0, e.len())), (2, "onetwo".into()));
    e.undo();
    assert_eq!((waiting(&e), e.text_content(0, e.len())), (0, "one".into()));
    e.redo();
    e.redo();
    assert_eq!((waiting(&e), e.text_content(0, e.len())), (4, "onetwosix".into()));
}

/// What the server may have taken already keeps its steps: an answer that was
/// lost on the way says how many of them are confirmed.
#[test]
fn what_was_sent_is_not_joined() {
    let mut e = Editor::new();
    e.join_typing_after(NEVER);
    e.set_undo_coalesce_ms(500.0);
    e.load("", 0);
    for i in 0..3 {
        e.apply_edit(1 + i, 1 + i, "a", 1, i as f64, None);
    }
    e.join_typing_after(1);
    let sent = e.collab_sendable().unwrap().batch;
    for i in 3..6 {
        e.apply_edit(1 + i, 1 + i, "b", 1, i as f64, None);
    }
    assert_eq!((sent.changes.len(), waiting(&e)), (3, 4));
    e.collab_receive(sent, true, &[]);
    assert_eq!(waiting(&e), 1);
    e.undo();
    assert_eq!(e.text_content(0, e.len()), "");
}

#[derive(Clone, Debug)]
enum Press {
    /// Keys at the caret, each at most a typing pause after the last or not.
    Keys(String, bool),
    /// The caret somewhere else.
    Go(u16),
    Backspace(u8),
    Enter,
    Format(u8),
    /// Bold over the text around the caret.
    Bold(u8),
    Heading,
    Undo,
    Redo,
    /// The server hears of it and answers.
    Sync,
    /// It goes out, and what comes back is lost.
    Sent,
}

fn press() -> impl Strategy<Value = Press> {
    prop_oneof![
        8 => ("[a-c]{1,6}", prop::bool::weighted(0.8)).prop_map(|(k, soon)| Press::Keys(k, soon)),
        2 => any::<u16>().prop_map(Press::Go),
        2 => (1u8..4).prop_map(Press::Backspace),
        1 => Just(Press::Enter),
        1 => (0u8..4).prop_map(Press::Format),
        1 => (1u8..5).prop_map(Press::Bold),
        1 => Just(Press::Heading),
        3 => Just(Press::Undo),
        2 => Just(Press::Redo),
        2 => Just(Press::Sync),
        1 => Just(Press::Sent),
    ]
}

struct Person {
    editor: Editor,
    caret: usize,
    format: u8,
    author: AuthorId,
}

impl Person {
    fn new(i: usize, joined: usize) -> Self {
        let mut editor = Editor::new();
        editor.join_typing_after(joined);
        editor.set_undo_coalesce_ms(500.0);
        editor.load("hello there\nand more", 9);
        Person { editor, caret: 6 + 8 * i, format: 0, author: i as AuthorId + 1 }
    }

    fn press(&mut self, press: &Press, time: &mut f64) {
        let Person { editor: e, caret, format, author } = self;
        *caret = (*caret).clamp(1, e.len() - 1);
        *time += 10_000.0;
        match press {
            Press::Keys(keys, soon) => {
                if *soon {
                    *time -= 9_900.0;
                }
                for key in keys.chars() {
                    let before = e.len();
                    e.apply_edit(*caret, *caret, &key.to_string(), *author, *time, Some(*format));
                    *caret += e.len() - before;
                    *time += 100.0;
                }
            }
            Press::Go(at) => *caret = 1 + *at as usize % (e.len() - 1),
            Press::Backspace(n) => {
                for _ in 0..*n {
                    let before = e.len();
                    e.apply_edit(caret.saturating_sub(1).max(1), *caret, "", *author, *time, None);
                    *caret -= (before - e.len()).min(*caret - 1);
                    *time += 100.0;
                }
            }
            Press::Enter => {
                let before = e.len();
                e.apply_edit(*caret, *caret, "\n", *author, *time, None);
                *caret += e.len() - before;
            }
            Press::Format(f) => *format = f & (Marks::BOLD | Marks::ITALIC),
            Press::Bold(n) => {
                let from = caret.saturating_sub(*n as usize).max(1);
                e.toggle_mark(from, *caret, Marks::BOLD, true, *author, *time);
            }
            Press::Heading => {
                e.set_block_kind(*caret, *caret, H1, *author, *time);
            }
            Press::Undo => *caret = e.undo().unwrap_or(*caret),
            Press::Redo => *caret = e.redo().unwrap_or(*caret),
            Press::Sync | Press::Sent => {}
        }
    }
}

/// Two people and their server.
struct Room {
    people: [Person; 2],
    server: CollabServer,
}

impl Room {
    fn new(joined: usize) -> Self {
        Room { people: [0, 1].map(|i| Person::new(i, joined)), server: CollabServer::new() }
    }

    fn sync(&mut self, i: usize) {
        let Person { editor, caret, author, .. } = &mut self.people[i];
        for batch in self.server.changes_since(editor.collab_version()) {
            let own = batch.author == *author;
            *caret = editor.try_collab_receive(batch, own, &[*caret]).expect("sound")[0];
        }
        if let Some(s) = editor.collab_sendable() {
            let json = serde_json::to_string(&s.batch).unwrap();
            self.server.try_receive(s.version, serde_json::from_str(&json).unwrap()).unwrap();
        }
    }

    fn settle(&mut self) {
        [0, 1, 0, 1].into_iter().for_each(|i| self.sync(i));
        let [a, b] = &self.people;
        assert_eq!(page(&a.editor), page(&b.editor), "the copies differ");
        assert!(a.editor.check_invariants());
    }
}

/// Beside another person, with every edit joined at once, people see at each
/// moment what they would with a step for each key.
fn same_joined_or_not(presses: &[(usize, Press)]) -> Result<(), TestCaseError> {
    let mut rooms = [Room::new(1), Room::new(NEVER)];
    let mut times = [0.0; 2];
    for (i, press) in presses {
        for (room, time) in rooms.iter_mut().zip(&mut times) {
            room.people[*i].press(press, time);
            match press {
                Press::Sync => room.sync(*i),
                Press::Sent => drop(room.people[*i].editor.collab_sendable()),
                _ => {}
            }
        }
        let [joined, apart] = &rooms;
        for (a, b) in joined.people.iter().zip(&apart.people) {
            prop_assert_eq!(page(&a.editor), page(&b.editor), "after {:?}", press);
            prop_assert!(a.editor.check_invariants() && b.editor.check_invariants());
            prop_assert_eq!(a.caret, b.caret);
            prop_assert_eq!(
                (a.editor.can_undo(), a.editor.can_redo()),
                (b.editor.can_undo(), b.editor.can_redo())
            );
        }
    }
    for room in &mut rooms {
        room.settle();
        while room.people.iter().any(|p| p.editor.can_undo()) {
            room.people.iter_mut().for_each(|p| while p.editor.undo().is_some() {});
            room.settle();
        }
    }
    prop_assert_eq!(page(&rooms[0].people[0].editor), page(&rooms[1].people[0].editor));
    Ok(())
}

/// One person deletes two letters and types two in their place, while the other
/// types there as well and takes it back. Of the two that the first typed, the
/// second then deletes the last. Its undo puts it behind the letters that went
/// first, on whichever side of it those come back.
#[test]
fn a_key_that_a_peer_brings_back_goes_behind_what_was_deleted_before_it() {
    let keys = |k: &str| Press::Keys(k.into(), false);
    let presses = [
        (0, Press::Backspace(2)),
        (0, keys("aa")),
        (1, Press::Go(3)),
        (1, keys("a")),
        (1, Press::Sync),
        (0, Press::Sync),
        (1, Press::Undo),
        (1, Press::Sync),
        (1, Press::Backspace(1)),
    ];
    same_joined_or_not(&presses).unwrap();
}

proptest! {
    #[test]
    fn joined_or_not_it_is_the_same(presses in prop::collection::vec((0usize..2, press()), 1..40)) {
        same_joined_or_not(&presses)?;
    }
}
