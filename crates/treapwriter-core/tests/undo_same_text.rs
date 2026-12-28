//! Text several people delete at once comes back once, whoever undoes, and in
//! its place.

use proptest::prelude::*;
use treapwriter_core::block::{CELL, H1, TABLE};
use treapwriter_core::text::{SENTINEL_CLOSE, SENTINEL_OPEN};
use treapwriter_core::{AuthorId, CollabServer, Editor};

/// People on one document, their server, and a clock.
struct Room {
    people: Vec<Editor>,
    server: CollabServer,
    time: f64,
}

fn author(i: usize) -> AuthorId {
    i as AuthorId + 1
}

impl Room {
    fn new(n: usize, initial: &str) -> Self {
        let person = || {
            let mut e = Editor::new();
            e.load(initial, 99);
            e
        };
        Room {
            people: (0..n).map(|_| person()).collect(),
            server: CollabServer::new(),
            time: 0.0,
        }
    }

    /// Later by more than any typing pause, so every edit is one undo press.
    fn tick(&mut self) -> f64 {
        self.time += 10_000.0;
        self.time
    }

    fn sync(&mut self, i: usize) {
        let me = &mut self.people[i];
        loop {
            for batch in self.server.changes_since(me.collab_version()) {
                let own = batch.author == author(i);
                me.collab_receive(batch, own, &[]);
            }
            let Some(s) = me.collab_sendable() else { return };
            // As over the wire, where a name is a number.
            let json = serde_json::to_string(&s.batch).unwrap();
            let batch = serde_json::from_str(&json).unwrap();
            self.server.try_receive(s.version, batch).unwrap();
        }
    }

    /// Everyone's work goes out, that of the people `first` in that order
    /// before the others'.
    fn settle(&mut self, first: &[usize]) {
        for &i in first {
            self.sync(i);
        }
        for _ in 0..2 {
            (0..self.people.len()).for_each(|i| self.sync(i));
        }
        let all: Vec<String> = self.people.iter().map(dump).collect();
        assert!(all.iter().all(|d| *d == all[0]), "{all:#?}");
        for e in &self.people {
            assert_eq!(e.doc_hash(), self.people[0].doc_hash());
            assert!(e.check_invariants() && e.tables_valid(), "{}", all[0]);
        }
    }

    fn edit(&mut self, i: usize, from: usize, to: usize, text: &str) {
        let t = self.tick();
        self.people[i].apply_edit(from, to, text, author(i), t, None);
    }

    fn delete(&mut self, i: usize, text: &str) {
        let from = at(&self.people[i], text);
        self.edit(i, from, from + text.encode_utf16().count(), "");
    }

    fn undo_unsent(&mut self, i: usize) {
        self.people[i].undo();
    }

    /// `i` undoes, and everyone hears of it.
    fn undo(&mut self, i: usize) {
        self.people[i].undo();
        self.settle(&[i]);
    }

    fn redo(&mut self, i: usize) {
        self.people[i].redo();
        self.settle(&[i]);
    }

    /// Two people, and a table of `rows` rows with `texts` in its cells
    /// between "bef" and "aft".
    fn with_table(rows: usize, texts: &[&str]) -> Self {
        let mut room = Room::new(2, "bef\naft");
        let e = &mut room.people[0];
        let p = at(e, "aft") - 1;
        e.insert_table(p, rows, texts.len() / rows, author(0), 1.0);
        for (i, text) in texts.iter().enumerate() {
            let cell = opens(e, CELL)[i] + 2;
            e.apply_edit(cell, cell, text, author(0), 1.0, None);
        }
        room.settle(&[]);
        room.people.iter_mut().for_each(Editor::clear_history);
        room
    }

    /// Each person makes their `change` to the table before hearing of the
    /// other's.
    fn on_tables(&mut self, change: impl Fn(&mut Editor, usize, AuthorId, usize) -> Option<usize>) {
        for i in 0..self.people.len() {
            let e = &mut self.people[i];
            let table = opens(e, TABLE)[0];
            assert!(change(e, table, author(i), i).is_some());
        }
    }

    /// The text of a document that is one paragraph.
    fn line(&self) -> String {
        let e = &self.people[0];
        e.text(1, e.len() - 1)
    }

    fn doc(&self) -> String {
        dump(&self.people[0])
    }
}

/// The doc with `(kind:` for each open token and `)` for each close.
fn dump(e: &Editor) -> String {
    let mut out = String::new();
    let mut block = 0;
    for c in e.text(0, e.len()).chars() {
        match c {
            SENTINEL_OPEN => {
                out += &format!("({}:", e.block_kind(block));
                block += 1;
            }
            SENTINEL_CLOSE => out.push(')'),
            _ => out.push(c),
        }
    }
    out
}

/// Open positions of every block of `kind`.
fn opens(e: &Editor, kind: u8) -> Vec<usize> {
    let blocks = e.blocks(0, e.block_count());
    let of_kind = blocks.into_iter().filter(|b| b.kind == kind);
    of_kind.map(|b| b.pos - 1).collect()
}

fn at(e: &Editor, needle: &str) -> usize {
    let text = e.text(0, e.len());
    let byte = text.find(needle).unwrap_or_else(|| panic!("no {needle:?} in {text:?}"));
    text[..byte].encode_utf16().count()
}

/// The orders in which two people's work can reach the server.
const ORDERS: [[usize; 2]; 2] = [[0, 1], [1, 0]];

#[test]
fn a_word_two_people_delete_comes_back_with_the_first_undo_and_only_once() {
    for order in ORDERS {
        for first in [0, 1] {
            let mut room = Room::new(2, "one two three");
            room.edit(1 - first, 14, 14, "!");
            room.settle(&[]);
            room.delete(0, " two");
            room.delete(1, " two");
            room.settle(&order);
            assert_eq!(room.line(), "one three!");
            room.undo(first);
            assert_eq!(room.line(), "one two three!", "{order:?}, {first} undoes");
            // The other's delete has nothing left to take back, so their undo
            // is about what they did before.
            room.undo(1 - first);
            assert_eq!(room.line(), "one two three", "{order:?}, {first} undid first");
        }
    }
}

#[test]
fn a_word_two_people_delete_is_there_once_when_both_undo_at_once() {
    for order in ORDERS {
        let mut room = Room::new(2, "one two three");
        room.delete(0, " two");
        room.delete(1, "two ");
        room.settle(&order);
        assert_eq!(room.line(), "onethree");
        room.people.iter_mut().for_each(|e| {
            e.undo();
        });
        room.settle(&order);
        assert_eq!(room.line(), "one two three", "{order:?}");
        room.people.iter_mut().for_each(|e| {
            e.redo();
        });
        room.settle(&order);
        assert_eq!(room.line(), "onethree", "{order:?}");
        room.undo(0);
        room.undo(1);
        assert_eq!(room.line(), "one two three", "{order:?}");
    }
}

/// Whoever undoes gets back all they deleted, also what somebody else had
/// deleted first, around what is there by then.
#[test]
fn an_undo_brings_back_all_of_an_overlapping_delete() {
    for order in ORDERS {
        let mut room = Room::new(2, "abcdefgh");
        room.delete(0, "bcde");
        room.delete(1, "defg");
        room.settle(&order);
        assert_eq!(room.line(), "ah");
        room.undo(1);
        assert_eq!(room.line(), "adefgh", "{order:?}");
        room.undo(0);
        assert_eq!(room.line(), "abcdefgh", "{order:?}");
        room.redo(1);
        assert_eq!(room.line(), "abch", "{order:?}");
        room.redo(0);
        assert_eq!(room.line(), "ah", "{order:?}");

        // One inside the other.
        let mut room = Room::new(2, "abcdefgh");
        room.delete(0, "bcdefg");
        room.delete(1, "de");
        room.settle(&order);
        room.undo(1);
        assert_eq!(room.line(), "adeh", "{order:?}");
        room.undo(0);
        assert_eq!(room.line(), "abcdefgh", "{order:?}");
    }
}

/// Text that is back on the page has been deleted anew when it is redone, so
/// it is for whoever did that to undo.
#[test]
fn a_redone_delete_belongs_to_who_redid_it() {
    for order in ORDERS {
        let mut room = Room::new(2, "one two three");
        room.edit(0, 0, 0, ">");
        room.settle(&[]);
        room.delete(0, " two");
        room.delete(1, " two");
        room.settle(&order);
        room.undo(1);
        room.redo(1);
        assert_eq!(room.line(), ">one three");
        room.undo(0);
        assert_eq!(room.line(), "one three", "{order:?}");
        room.undo(1);
        assert_eq!(room.line(), "one two three", "{order:?}");
    }
}

/// An undo made before the other delete is known does not bring the text back
/// over that delete, whichever of them the server hears of first.
#[test]
fn a_delete_stands_beside_an_undo_that_did_not_know_of_it() {
    for order in ORDERS {
        for sent in [false, true] {
            let mut room = Room::new(2, "one two three");
            room.delete(0, " two");
            if sent {
                // In the server's hands, and nobody has heard of it.
                room.sync(0);
            }
            room.people[0].undo();
            room.delete(1, " two");
            room.settle(&order);
            assert_eq!(room.line(), "one three", "{order:?}, sent {sent}");
            room.undo(1);
            assert_eq!(room.line(), "one two three", "{order:?}, sent {sent}");
        }
    }
}

/// A delete across paragraphs and one inside them: the joined text parts again
/// around what is back already.
#[test]
fn text_two_people_deleted_is_back_once_all_have_undone_everything() {
    type Case = (&'static str, fn(&mut Room));
    let cases: [Case; 3] = [
        ("abcd\nefgh\nijkl", |room| {
            room.delete(0, "d");
            room.delete(1, "d");
            room.sync(0);
            room.undo_unsent(0);
            room.sync(1);
            // The end of the line that the letter was in.
            room.edit(1, 4, 5, "");
            room.delete(2, "b");
        }),
        ("abcd\nefgh\nijkl", |room| {
            // All of the last line, with one and the letter alone.
            room.edit(1, 17, 18, "");
            room.sync(1);
            room.delete(0, "l");
            room.sync(0);
            room.undo_unsent(1);
            room.sync(1);
            room.sync(2);
            room.edit(2, 11, 12, "");
        }),
        ("the cat\nate the\nhat", |room| {
            room.edit(2, 8, 9, "");
            room.delete(0, " c");
            room.delete(1, "c");
            room.sync(0);
            room.sync(1);
            room.undo_unsent(0);
            room.edit(1, 3, 4, "");
        }),
    ];
    for (text, edits) in cases {
        let mut room = Room::new(3, text);
        let start = room.doc();
        edits(&mut room);
        room.settle(&[]);
        while room.people.iter().any(Editor::can_undo) {
            room.people.iter_mut().for_each(|e| while e.undo().is_some() {});
            room.settle(&[]);
        }
        assert_eq!(room.doc(), start);
    }
}

#[test]
fn a_join_undone_around_text_that_is_back_already() {
    for order in ORDERS {
        let mut room = Room::new(2, "abcd\nefgh\nijkl");
        let before = room.doc();
        let from = at(&room.people[0], "cd");
        let to = at(&room.people[0], "kl");
        room.edit(0, from, to, "");
        room.delete(1, "fg");
        room.settle(&order);
        assert_eq!(room.doc(), "(0:abkl)");
        room.undo(1);
        assert_eq!(room.doc(), "(0:abfgkl)", "{order:?}");
        room.undo(0);
        assert_eq!(room.doc(), before, "{order:?}");
    }
}

/// The heading around the word went first. The word brings its line back with
/// it, and the undo of the heading finds that line.
#[test]
fn text_whose_block_a_peer_deleted_comes_back_with_the_block() {
    let mut room = Room::new(2, "abc\ndef\nghi");
    let p = at(&room.people[0], "def");
    room.people[0].set_block_kind(p, p, H1, author(0), 1.0);
    room.settle(&[]);
    room.edit(0, p - 1, p + 4, "");
    room.delete(1, "ef");
    room.settle(&[0, 1]);
    assert_eq!(room.doc(), "(0:abc)(0:ghi)");
    room.undo(1);
    assert_eq!(room.doc(), "(0:abc)(1:ef)(0:ghi)");
    room.undo(0);
    assert_eq!(room.doc(), "(0:abc)(1:def)(0:ghi)");
}

/// A paragraph deleted by someone who had not heard that part of its text was
/// back leaves that part a paragraph of its own.
#[test]
fn text_brought_back_in_a_paragraph_a_peer_deletes_keeps_a_paragraph() {
    let mut room = Room::new(2, "ab\nghi jkl\nmn");
    room.delete(0, "ghi");
    room.sync(0);
    room.sync(1);
    room.undo_unsent(0);
    let block = at(&room.people[0], "ghi") - 1;
    room.edit(0, block, block + 9, "");
    room.sync(0);
    room.undo_unsent(0);
    let block = at(&room.people[1], " jkl") - 1;
    room.edit(1, block, block + 6, "");
    room.settle(&[0, 1]);
    assert_eq!(room.doc(), "(0:ab)(0:ghi)(0:mn)");
    room.undo(1);
    let doc = room.doc();
    assert_eq!(doc.matches("ghi").count() + doc.matches(" jkl").count(), 2, "{doc}");
}

/// Undoing the delete of a row makes a table around it, and undoing that of a
/// cell's text only a paragraph. Once the delete of the rest is undone too, it is
/// one table again, and the paragraph is in its cell.
#[test]
fn the_rest_of_a_table_comes_back_around_the_rows_that_are_back() {
    let mut room = Room::with_table(2, &["a", "b", "d", "e"]);
    let before = room.doc();
    let table = opens(&room.people[0], TABLE)[0];
    room.people[0].table_delete_row(table, 0, author(0), 2.0);
    room.delete(0, "d");
    room.people[1].table_delete(table, author(1), 2.0);
    room.settle(&[0, 1]);
    assert_eq!(room.doc(), "(0:bef)(0:aft)");
    room.undo(0);
    room.undo(0);
    let row = "(11:(12:(13:(0:a))(13:(0:b))))";
    assert_eq!(room.doc(), format!("(0:bef){row}(0:d)(0:aft)"));
    room.undo(1);
    assert_eq!(room.doc(), before);
}

/// `text` as the document has it, with `<` and `>` for the ends of a paragraph
/// and `/` for the break between two.
fn raw(text: &str) -> String {
    let text = text.replace('/', "><");
    text.replace('<', &SENTINEL_OPEN.to_string()).replace('>', &SENTINEL_CLOSE.to_string())
}

/// Edits of two people who have not heard of each other's, and what the
/// document is after each undo that follows.
#[test]
fn undone_text_goes_back_in_its_order_and_its_paragraphs() {
    // Who, the text it goes behind or that goes, and what goes in.
    type Edit<'a> = (usize, &'a str, &'a str);
    type Case<'a> = (&'a str, &'a [Edit<'a>], &'a [(usize, &'a str)]);
    let words = "one two three four five";
    let fox = "the quick brown fox";
    let lines = "abcd/efgh/ijkl";
    let cases: [Case; 9] = [
        (
            words,
            &[(0, "two three ", ""), (1, "two ", ""), (1, "one three ", "")],
            &[(0, "two three four five"), (1, words), (1, words)],
        ),
        (
            "abcdef",
            &[(0, "cd", ""), (1, "c", ""), (1, "bd", "")],
            &[(0, "acdef"), (1, "abcdef"), (1, "abcdef")],
        ),
        (
            lines,
            &[(0, "fgh/ijk", ""), (1, "gh/ijkl", ""), (0, "el", "")],
            &[(1, "abcd/gh/ijkl"), (0, "abcd/egh/ijkl"), (0, lines)],
        ),
        // Across the end of a line that the other undo gives back.
        (lines, &[(0, "<efgh>", ""), (1, "bcd/ef", "")], &[(1, "abcd/ef/ijkl"), (0, lines)]),
        (lines, &[(0, "<efgh>", ""), (1, "bcd/ef", "")], &[(0, "a/efgh/ijkl"), (1, lines)]),
        // Typed inside what the other deletes.
        (fox, &[(0, "quick brown ", ""), (1, "qui", "X")], &[(0, "the quiXck brown fox"), (1, fox)]),
        (lines, &[(0, "cd/efgh/ij", ""), (1, "ef", "X")], &[(0, "abcd/efXgh/ijkl"), (1, lines)]),
        (
            fox,
            &[(0, "quick brown ", ""), (1, "quick", "ly"), (1, "brown", "ish")],
            &[(0, "the quickly brownish fox"), (1, "the quickly brown fox"), (1, fox)],
        ),
        (fox, &[(0, "quick brown ", ""), (1, "quick", "/")], &[(0, "the quick/ brown fox"), (1, fox)]),
    ];
    for (start, edits, undos) in cases {
        for order in ORDERS {
            let mut room = Room::new(2, &start.replace('/', "\n"));
            for &(who, text, put) in edits {
                let e = &room.people[who];
                let from = at(e, &raw(text));
                let end = from + raw(text).encode_utf16().count();
                let from = if put.is_empty() { from } else { end };
                room.edit(who, from, end, &put.replace('/', "\n"));
            }
            room.settle(&order);
            for (i, &(who, text)) in undos.iter().enumerate() {
                room.undo(who);
                assert_eq!(room.line(), raw(text), "{edits:?}, {order:?}, undo {i}");
            }
        }
    }
}

/// Cells of a table as `text`, with how many rows and columns a merged one
/// spans, a row to a string.
fn cells(e: &Editor) -> Vec<String> {
    let Some(g) = opens(e, TABLE).first().and_then(|&t| e.table_at(t)) else {
        return Vec::new();
    };
    let cell = |&i: &usize| {
        let c = &g.cells[i];
        let text = e.text_content(c.open, c.close);
        match (c.rowspan, c.colspan) {
            (1, 1) => text,
            (r, w) => format!("{text}[{r}x{w}]"),
        }
    };
    g.rows.iter().map(|r| r.cells.iter().map(cell).collect::<Vec<_>>().join(" ")).collect()
}

/// Merges `[top, left, bottom, right]` of the cells of one table by two people
/// who have not heard of each other's.
#[test]
fn a_table_whose_merges_overlap_gets_its_cells_back() {
    let merges = [
        ([0, 0, 0, 1], [0, 1, 0, 2]),
        ([0, 0, 0, 2], [0, 1, 0, 2]),
        ([0, 0, 1, 1], [0, 1, 1, 2]),
        ([0, 2, 1, 2], [0, 1, 1, 2]),
        ([0, 0, 1, 0], [0, 0, 0, 1]),
        ([1, 0, 1, 1], [1, 0, 1, 2]),
        ([0, 0, 1, 0], [0, 0, 1, 1]),
        ([0, 1, 1, 1], [0, 1, 1, 2]),
    ];
    let merge = |room: &mut Room, by: [[usize; 4]; 2]| {
        room.on_tables(|e, t, who, i| {
            let [top, left, bottom, right] = by[i];
            e.table_merge_cells(t, top, left, bottom, right, who, 2.0)
        });
    };
    for (a, b) in merges {
        for by in [[a, b], [b, a]] {
            for first in [0, 1] {
                let mut room = Room::with_table(2, &["A", "B", "C", "D", "E", "F"]);
                let before = room.doc();
                merge(&mut room, by);
                room.settle(&[]);
                room.undo(first);
                room.undo(1 - first);
                assert_eq!(room.doc(), before, "{by:?}, {first} undoes first");
            }
        }
    }
    for first in [0, 1] {
        let mut room = Room::with_table(1, &["A", "B", "C"]);
        merge(&mut room, [[0, 0, 0, 1], [0, 1, 0, 2]]);
        room.settle(&[]);
        room.undo(first);
        room.undo(1 - first);
        assert_eq!(cells(&room.people[0]), ["A B C"]);
    }
}

#[test]
fn a_deleted_table_comes_back_without_the_merge_a_peer_made_in_it() {
    for (rows, texts, [top, left, bottom, right], want) in [
        (2, &["A", "B", "C", "D"][..], [0, 0, 1, 0], &["A B", "C D"][..]),
        (1, &["A", "B", "C"][..], [0, 1, 0, 2], &["A B C"][..]),
    ] {
        for order in ORDERS {
            let mut room = Room::with_table(rows, texts);
            room.on_tables(|e, t, who, i| match i {
                0 => e.table_merge_cells(t, top, left, bottom, right, who, 2.0),
                _ => {
                    let from = at(e, "bef");
                    let to = at(e, "aft");
                    e.apply_edit(from, to, "", who, 2.0, None);
                    Some(from)
                }
            });
            room.settle(&order);
            assert_eq!(cells(&room.people[0]), [""; 0]);
            for who in [1, 0] {
                room.undo(who);
                assert_eq!(cells(&room.people[0]), want, "{order:?}, {who} undid");
            }
        }
    }
}

#[test]
fn a_table_two_people_change_alike_gets_its_shape_back_whoever_undoes_first() {
    let row = |e: &mut Editor, t, who, _| e.table_delete_row(t, 0, who, 2.0);
    let column = |e: &mut Editor, t, who, _| e.table_delete_column(t, 1, who, 2.0);
    let across = |e: &mut Editor, t, who, _| e.table_merge_cells(t, 0, 0, 0, 1, who, 2.0);
    let down = |e: &mut Editor, t, who, _| e.table_merge_cells(t, 0, 0, 1, 0, who, 2.0);
    let all = |e: &mut Editor, t, who, _| e.table_merge_cells(t, 0, 0, 1, 1, who, 2.0);
    // Merges that share no cell.
    let rows = |e: &mut Editor, t, who, i| e.table_merge_cells(t, i, 0, i, 1, who, 2.0);
    let columns = |e: &mut Editor, t, who, i| e.table_merge_cells(t, 0, i, 1, i, who, 2.0);
    let whole = |e: &mut Editor, t, who, _| e.table_delete(t, who, 2.0);
    type Change<'a> = (&'a str, &'a dyn Fn(&mut Editor, usize, AuthorId, usize) -> Option<usize>);
    let changes: [Change; 8] = [
        ("row", &row),
        ("column", &column),
        ("across", &across),
        ("down", &down),
        ("all", &all),
        ("rows", &rows),
        ("columns", &columns),
        ("whole", &whole),
    ];
    for (name, change) in changes {
        for order in ORDERS {
            for first in [0, 1] {
                let mut room = Room::with_table(2, &["A\u{1F600}", "B", "C", "D"]);
                let before = room.doc();
                room.on_tables(change);
                room.settle(&order);
                let after = room.doc();
                let case = format!("{name}, {order:?}, {first} undoes first");
                room.undo(first);
                room.undo(1 - first);
                assert_eq!(room.doc(), before, "{case}");
                room.redo(1 - first);
                room.redo(first);
                assert_eq!(room.doc(), after, "{case}, redone");
                room.undo(first);
                room.undo(1 - first);
                assert_eq!(room.doc(), before, "{case}, redone and undone");
            }
        }
    }
}

/// Each of two people makes a change, they hear of each other's, and then they
/// undo and redo them, each time in the order `way` has: a bit for who is first
/// at the server, who undoes first and who redoes first. With both undone it is
/// the page it was, and with both redone what they had made of it together.
fn undone_and_redone(mut room: Room, change: impl Fn(&mut Room), way: usize, case: &str) {
    let (server, undoes, redoes) = (way & 1, way >> 1 & 1, way >> 2 & 1);
    let page = |room: &Room| (room.doc(), room.people[0].doc_hash());
    let before = page(&room);
    change(&mut room);
    room.settle(&[server, 1 - server]);
    let after = page(&room);
    let case = format!("{case}, way {way}");
    for _ in 0..2 {
        room.undo(undoes);
        room.undo(1 - undoes);
        assert_eq!(page(&room), before, "{case}, undone");
        room.redo(redoes);
        room.redo(1 - redoes);
        assert_eq!(page(&room), after, "{case}, redone");
    }
}

/// Every two deletes that two people can make at once across three lines, whole
/// lines among them.
#[test]
fn any_two_deletes_of_line_ends_come_undone_and_redone() {
    let carets = [1, 2, 3, 5, 6, 7, 9, 10, 11];
    let ranges: Vec<_> = (0..carets.len())
        .flat_map(|a| (a + 1..carets.len()).map(move |b| (carets[a], carets[b])))
        .chain([(0, 4), (4, 8), (8, 12), (0, 8), (4, 12)])
        .collect();
    let pairs = ranges.iter().flat_map(|a| ranges.iter().map(move |b| [*a, *b]));
    for (n, by) in pairs.enumerate() {
        let delete = |room: &mut Room| (0..2).for_each(|i| room.edit(i, by[i].0, by[i].1, ""));
        undone_and_redone(Room::new(2, "ab\ncd\nef"), delete, n % 8, &format!("{by:?}"));
    }
}

/// All merges `[top, left, bottom, right]` in a table of two rows and three
/// columns, and every two of them that two people can make at once.
fn pairs_of_merges() -> Vec<[[usize; 4]; 2]> {
    let spans = |n: usize| (0..n).flat_map(move |a| (a..n).map(move |b| (a, b)));
    let merges: Vec<_> = spans(2)
        .flat_map(|r| spans(3).map(move |c| [r.0, c.0, r.1, c.1]))
        .filter(|[top, left, bottom, right]| top < bottom || left < right)
        .collect();
    merges.iter().flat_map(|a| merges.iter().map(move |b| [*a, *b])).collect()
}

fn merge(room: &mut Room, by: &[[usize; 4]; 2]) {
    room.on_tables(|e, t, who, i| {
        let [top, left, bottom, right] = by[i];
        e.table_merge_cells(t, top, left, bottom, right, who, 2.0)
    });
}

#[test]
fn any_two_merges_come_undone_and_redone() {
    for (n, by) in pairs_of_merges().iter().enumerate() {
        for way in [n % 8, (n + 5) % 8] {
            let table = Room::with_table(2, &["A", "B", "C", "D", "E", "F"]);
            undone_and_redone(table, |room| merge(room, by), way, &format!("{by:?}"));
        }
    }
}

/// The undo of the one put letters back in their cells whose paragraphs the redo
/// of the other had moved, and the paragraphs stayed behind empty.
#[test]
fn merges_that_overlap_leave_no_empty_line_when_they_are_undone_again() {
    let mut wrong = Vec::new();
    for by in pairs_of_merges() {
        for first in [0, 1] {
            let mut room = Room::with_table(2, &["A", "B", "C", "D", "E", "F"]);
            merge(&mut room, &by);
            room.settle(&[0, 1]);
            for (who, redo) in [(first, false), (1 - first, false), (first, true), (1 - first, true), (first, false)] {
                if redo { room.redo(who) } else { room.undo(who) };
            }
            let page = room.doc();
            if page.contains(")(0:)") || page.contains("(0:)(0:") {
                wrong.push(format!("{by:?}, {first} first: {page}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{} wrong\n{}", wrong.len(), wrong.join("\n"));
}

/// Each has seen the page with their own merge alone, and that is what the undo
/// of the other leaves. Two who merged the same cells get them apart with the
/// first undo, as a text that both deleted comes back with it.
#[test]
fn an_undone_merge_leaves_the_page_with_the_other_one_alone() {
    let table = || Room::with_table(2, &["A", "B", "C", "D", "E", "F"]);
    let page = |e: &Editor| format!("{} {:?}", dump(e), cells(e));
    let start = page(&table().people[0]);
    let alone = |[top, left, bottom, right]: [usize; 4]| {
        let mut e = table().people.swap_remove(0);
        let t = opens(&e, TABLE)[0];
        e.table_merge_cells(t, top, left, bottom, right, author(0), 2.0).unwrap();
        page(&e)
    };
    let mut wrong = Vec::new();
    for by in pairs_of_merges() {
        for who in [0, 1] {
            let want = if by[0] == by[1] { start.clone() } else { alone(by[1 - who]) };
            for first in [0, 1] {
                let mut room = table();
                merge(&mut room, &by);
                room.settle(&[first, 1 - first]);
                room.undo(who);
                let left = page(&room.people[0]);
                room.undo(1 - who);
                let none = page(&room.people[0]);
                if left != want || none != start {
                    wrong.push(format!("{by:?}, {first} first, {who} undoes: {left}, then {none}"));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{} wrong\n{}", wrong.len(), wrong.join("\n"));
}

/// One merges the cells of A and B, the other those of B and C. B went from the
/// cell it shared with A to the one it shares with C, and back with the undo.
#[test]
fn an_undone_merge_leaves_the_letters_of_an_overlapping_one_together() {
    let mut room = Room::with_table(2, &["A", "B", "C", "D", "E", "F"]);
    room.on_tables(|e, t, who, i| {
        let (top, left, bottom, right) = [(0, 0, 0, 1), (0, 1, 0, 2)][i];
        e.table_merge_cells(t, top, left, bottom, right, who, 2.0)
    });
    room.settle(&[0, 1]);
    room.undo(0);
    assert_eq!(cells(&room.people[0]), ["A BC[1x2]", "D E F"], "{}", room.doc());
}

/// Every merge beside a delete of the text of some of the cells.
#[test]
fn a_merge_beside_a_delete_in_its_cells_comes_undone_and_redone() {
    let texts = ["A", "B", "C", "D", "E", "F"];
    let merges = [((0, 0), (0, 1)), ((0, 1), (0, 0)), ((0, 1), (1, 2)), ((0, 1), (0, 2))];
    for (m, ((top, bottom), (left, right))) in merges.into_iter().enumerate() {
        for cells in 1usize..1 << texts.len() {
            let change = |room: &mut Room| {
                let (one, other) = (author(0), author(1));
                let t = opens(&room.people[0], TABLE)[0];
                let merged = room.people[0].table_merge_cells(t, top, left, bottom, right, one, 2.0);
                assert!(merged.is_some());
                let e = &mut room.people[1];
                e.begin_undo_group();
                for (_, text) in texts.iter().enumerate().filter(|(i, _)| cells >> i & 1 == 1) {
                    let from = at(e, text);
                    e.apply_edit(from, from + 1, "", other, 2.0, None);
                }
                e.end_undo_group();
            };
            let case = format!("merge {m}, cells {cells:b}");
            undone_and_redone(Room::with_table(2, &texts), change, (m + cells) % 8, &case);
        }
    }
}

/// The peer's delete left nothing to undo of the typing, so when the page was
/// like this last seemed to be before the word was typed. The peer has brought
/// it back since, and the redo is of something else.
#[test]
fn a_redo_leaves_a_typed_word_that_a_peers_undo_brought_back() {
    for heard in [true, false] {
        let mut room = Room::new(2, "ab\ncd");
        room.edit(0, 2, 2, "word");
        room.settle(&[0]);
        room.delete(1, "word");
        let end = room.people[0].len() - 1;
        room.edit(0, end, end, "!");
        room.settle(&[]);
        room.undo(0);
        room.undo_unsent(1);
        if heard {
            room.settle(&[1]);
        }
        room.redo(0);
        assert_eq!(room.doc(), "(0:awordb)(0:cd!)");
        room.undo(0);
        assert_eq!(room.doc(), "(0:awordb)(0:cd)");
    }
}

/// The delete of the word was undone for good: what its author typed since has
/// left no redo of it. Redoing that typing does not make the delete again.
#[test]
fn a_redo_of_later_typing_leaves_the_word_an_undo_brought_back() {
    let mut room = Room::new(2, "ab\ncd");
    room.edit(0, 2, 2, "word");
    room.edit(1, 3, 5, "");
    room.sync(0);
    room.sync(1);
    room.delete(1, "word");
    room.delete(0, "word");
    room.undo_unsent(0);
    let end = room.people[0].len() - 1;
    room.edit(0, end - 2, end - 2, "!");
    room.settle(&[]);
    while room.people[0].undo().is_some() {}
    room.settle(&[0]);
    room.undo(1);
    room.undo(1);
    let words = |room: &Room| room.doc().matches("word").count();
    assert_eq!(words(&room), 1, "{}", room.doc());
    room.redo(0);
    assert_eq!(words(&room), 1, "{}", room.doc());
}

/// Somebody else had deleted the word as well, with its table, and brought it
/// back. That leaves the peer nothing to undo of their delete, which only they
/// know. If it still counted, nobody could bring the word back once it is gone.
#[test]
fn a_redo_leaves_a_word_whose_delete_has_nothing_left_to_undo() {
    let mut room = Room::new(3, "bef\naft");
    let e = &mut room.people[2];
    let table = at(e, "aft") - 1;
    e.insert_table(table, 1, 2, author(2), 1.0);
    room.settle(&[]);
    room.people[2].clear_history();
    let t = room.tick();
    assert!(room.people[2].table_insert_row(table, 0, true, author(2), t).is_some());
    let cell = opens(&room.people[0], CELL)[0] + 2;
    room.edit(0, cell, cell, "word");
    room.settle(&[]);
    room.delete(0, "b");
    room.delete(2, "word");
    room.sync(2);
    let t = room.tick();
    assert!(room.people[1].table_delete(table, author(1), t).is_some());
    room.delete(2, "a");
    room.settle(&[]);
    for i in [0, 1, 2] {
        room.undo(i);
    }
    assert_eq!(room.doc().matches("word").count(), 1, "{}", room.doc());
    room.redo(0);
    assert_eq!(room.doc().matches("word").count(), 1, "{}", room.doc());
}

/// Person 1 redoes something on another line, and hears of person 2's undo
/// before it is sent.
#[test]
fn an_unsent_redo_leaves_what_a_peers_undo_brings_back() {
    let mut room = Room::new(3, "abcd\nefgh\nijkl");
    let e = at(&room.people[0], "e");
    room.edit(0, e, e + 3, "x");
    room.sync(0);
    let end = room.people[1].len() - 1;
    room.edit(1, end, end, "!");
    room.sync(1);
    room.undo_unsent(1);
    room.sync(1);
    room.delete(2, "gh");
    room.sync(2);
    room.undo_unsent(2);
    room.people[1].redo();
    room.sync(2);
    room.settle(&[]);
    assert_eq!(room.doc(), "(0:abcd)(0:xgh)(0:ijkl!)");
}

proptest! {
    /// In one paragraph there is always a place to go back to, so what is on
    /// the page follows from who has undone what: each undo puts back
    /// everything its delete covered that is not back yet, and a redo takes
    /// that and nothing else.
    #[test]
    fn each_undo_puts_back_what_its_delete_covered(
        deletes in prop::collection::vec((0usize..20, 1usize..12), 2..=4),
        order in any::<u64>(),
        presses in prop::collection::vec((0usize..4, any::<bool>(), any::<bool>()), 1..14),
    ) {
        const TEXT: &str = "abcdefghijklmnopqrst";
        let n = deletes.len();
        let mut room = Room::new(n, TEXT);
        let mut order: Vec<(u64, usize)> =
            (0..n).map(|i| (order.rotate_left(i as u32 * 16) & 0xffff, i)).collect();
        order.sort_unstable();
        let order: Vec<usize> = order.into_iter().map(|o| o.1).collect();
        let mut there = [true; 20];
        // Per person: what their undo or redo is about, and whether it is an
        // undo that is next.
        let mut held: Vec<(Vec<usize>, bool)> = Vec::new();
        for (i, &(from, len)) in deletes.iter().enumerate() {
            let to = (from + len).min(20);
            room.edit(i, 1 + from, 1 + to, "");
            there[from..to].fill(false);
            held.push(((from..to).collect(), true));
        }
        room.settle(&order);
        for (i, redo, with_next) in presses {
            // Now and then two people press before hearing of each other.
            let group = if with_next { vec![i % n, (i + 1) % n] } else { vec![i % n] };
            let known = there;
            for &i in &group {
                let (units, undo_next) = &mut held[i];
                if redo == *undo_next {
                    continue;
                }
                if redo {
                    room.people[i].redo();
                    units.iter().for_each(|&u| there[u] = false);
                } else {
                    units.retain(|&u| !known[u]);
                    room.people[i].undo();
                    units.iter().for_each(|&u| there[u] = true);
                }
                *undo_next = !*undo_next;
            }
            room.settle(&group);
            // What is back is for nobody else to put back, and what is gone
            // for nobody else to take.
            for (units, undo_next) in &mut held {
                units.retain(|&u| there[u] != *undo_next);
            }
            let want: String = TEXT.chars().zip(there).filter(|c| c.1).map(|c| c.0).collect();
            prop_assert_eq!(room.line(), want);
        }
    }

    /// Whatever two people delete at once across paragraphs and cells, the
    /// text is there once and in its order when all of it is undone.
    #[test]
    fn overlapping_deletes_of_blocks_come_back_once_and_in_order(
        ranges in prop::collection::vec((any::<u16>(), 1usize..14), 2..=2),
        table in any::<bool>(),
        order in 0usize..2,
        first in 0usize..2,
        at_once in any::<bool>(),
    ) {
        let mut room = match table {
            true => Room::with_table(2, &["ab", "cd", "ef", "gh"]),
            false => Room::new(2, "ab\ncde\nfghi\njk"),
        };
        let letters = |doc: &str| -> String { doc.chars().filter(|c| c.is_alphabetic()).collect() };
        let before = letters(&room.doc());
        for (i, (from, len)) in ranges.into_iter().enumerate() {
            let carets = carets(&room.people[i]);
            let from = from as usize % carets.len();
            let to = (from + len).min(carets.len() - 1);
            room.edit(i, carets[from], carets[to], "");
        }
        room.settle(&ORDERS[order]);
        if at_once {
            room.people.iter_mut().for_each(|e| {
            e.undo();
        });
            room.settle(&ORDERS[order]);
        }
        for i in [first, 1 - first] {
            while room.people[i].can_undo() {
                room.undo(i);
            }
        }
        let after = letters(&room.doc());
        if at_once {
            let sorted = |s: String| {
                let mut v: Vec<char> = s.chars().collect();
                v.sort_unstable();
                v
            };
            prop_assert_eq!(sorted(after), sorted(before));
        } else {
            prop_assert_eq!(after, before);
        }
    }
}

/// Every place in a text a caret can be at.
fn carets(e: &Editor) -> Vec<usize> {
    let blocks = e.blocks(0, e.block_count());
    let texts = blocks.iter().filter(|b| !matches!(b.kind, 11..=13));
    texts.flat_map(|b| (0..=b.text.len()).map(|off| b.pos + off)).collect()
}
