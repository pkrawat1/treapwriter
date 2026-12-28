//! Undo and redo where a peer's edits changed what is around them: tables
//! that come back beside another, text two people moved, marks set on text
//! that was gone, and words deleted next to each other.

use proptest::prelude::*;
use treapwriter_core::block::{CELL, H1, TABLE};
use treapwriter_core::{AuthorId, CollabServer, Editor, Marks};

/// One round trip: take what is new, send what is unsent.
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

/// Two editors on `initial`, their server, and a clock.
struct Pair {
    a: Editor,
    b: Editor,
    server: CollabServer,
    time: f64,
}

const A: AuthorId = 1;
const B: AuthorId = 2;

impl Pair {
    fn new(initial: &str) -> Self {
        let (mut a, mut b) = (Editor::new(), Editor::new());
        a.load(initial, 7);
        b.load(initial, 7);
        Pair {
            a,
            b,
            server: CollabServer::new(),
            time: 0.0,
        }
    }

    /// "bef", a table with `texts` in its cells, row by row, "aft"; nothing
    /// to undo.
    fn with_table(rows: usize, cols: usize, texts: &[&str]) -> Self {
        let mut n = Pair::new("bef\naft");
        let aft = at(&n.a, "aft", 0) - 1;
        n.a.insert_table(aft, rows, cols, A, 1.0);
        for (i, cell) in cells(&n.a).into_iter().enumerate().rev() {
            n.a.apply_edit(cell, cell, texts[i], A, 1.0, None);
        }
        n.settle();
        n.a.clear_history();
        n.b.clear_history();
        n
    }

    /// Later by more than any typing pause, so every edit is one undo press.
    fn tick(&mut self) -> f64 {
        self.time += 10_000.0;
        self.time
    }

    /// A's unsent work reaches the server first.
    fn settle(&mut self) {
        for _ in 0..4 {
            sync(&mut self.a, &mut self.server);
            sync(&mut self.b, &mut self.server);
        }
        self.check();
    }

    fn settle_b_first(&mut self) {
        sync(&mut self.b, &mut self.server);
        self.settle();
    }

    fn check(&self) {
        assert_eq!(dump(&self.a), dump(&self.b));
        assert_eq!(self.a.doc_hash(), self.b.doc_hash());
        assert!(self.a.check_invariants() && self.a.tables_valid(), "{}", dump(&self.a));
    }
}

/// The doc with `(kind:` for each open token and `)` for each close.
fn dump(e: &Editor) -> String {
    let mut out = String::new();
    let mut block = 0;
    for ch in e.text(0, e.len()).chars() {
        match ch {
            '\u{fdd0}' => {
                out.push_str(&format!("({}:", e.block_kind(block)));
                block += 1;
            }
            '\u{fdd1}' => out.push(')'),
            c => out.push(c),
        }
    }
    out
}

/// Flat position of `needle`'s first unit plus `off`.
fn at(e: &Editor, needle: &str, off: usize) -> usize {
    let text = e.text(0, e.len());
    let byte = text
        .find(needle)
        .unwrap_or_else(|| panic!("no {needle:?} in {}", dump(e)));
    text[..byte].encode_utf16().count() + off
}

/// Open positions of every block of `kind`.
fn opens(e: &Editor, kind: u8) -> Vec<usize> {
    let blocks = e.blocks(0, e.block_count());
    let of_kind = blocks.into_iter().filter(|b| b.kind == kind);
    of_kind.map(|b| b.pos - 1).collect()
}

/// Where the text of every cell starts.
fn cells(e: &Editor) -> Vec<usize> {
    opens(e, CELL).into_iter().map(|p| p + 2).collect()
}

fn delete(e: &mut Editor, needle: &str, author: AuthorId, time: f64) {
    let from = at(e, needle, 0);
    let len = needle.encode_utf16().count();
    e.apply_edit(from, from + len, "", author, time, None);
}

// ---------------------------------------------------------------------------
// A table that comes back beside another table
// ---------------------------------------------------------------------------

#[test]
fn undo_after_a_table_came_back_behind_its_neighbour_takes_back_only_its_own_edit() {
    let mut n = Pair::with_table(1, 1, &["IMPORTANT \u{1F600}TEXT"]);
    let before = dump(&n.a);
    let t = n.tick();
    let below = n.a.table_at(opens(&n.a, TABLE)[0]).unwrap().close + 1;
    n.a.insert_table(below, 2, 1, A, t);
    n.settle();
    let (t, cell) = (n.tick(), cells(&n.b)[2]);
    n.b.apply_edit(cell, cell, "word", B, t, None);
    n.settle();
    let (t, first) = (n.tick(), opens(&n.b, TABLE)[0]);
    n.b.table_delete(first, B, t);
    n.settle();
    let (t, other) = (n.tick(), opens(&n.b, TABLE)[0]);
    n.b.table_delete_row(other, 0, B, t);
    n.settle();
    n.a.undo();
    n.settle();

    n.b.undo();
    n.settle();
    n.b.undo();
    n.settle();
    let text = dump(&n.b);
    assert!(text.contains("(0:IMPORTANT \u{1F600}TEXT)"), "{text}");
    assert_eq!(opens(&n.b, TABLE).len(), 2, "{text}");
    // Everything is undone now, that table among it.
    n.b.undo();
    assert_eq!(dump(&n.b), before);
    n.settle();
}

#[test]
fn undo_after_a_nested_table_came_back_behind_the_outer_one_leaves_the_outer_text() {
    let mut n = Pair::with_table(1, 2, &["x", "KEEP ME"]);
    let (t, inner) = (n.tick(), at(&n.a, "x", 2));
    n.a.insert_table(inner, 1, 1, A, t);
    n.settle();
    let (t, inner) = (n.tick(), opens(&n.a, TABLE)[1]);
    n.a.table_delete(inner, A, t);
    n.settle();
    let (t, outer) = (n.tick(), opens(&n.b, TABLE)[0]);
    n.b.table_delete_column(outer, 0, B, t);
    n.settle();
    n.a.undo();
    n.settle();
    assert_eq!(opens(&n.a, TABLE).len(), 2);
    // Takes back the insert of the inner table, wherever that is by now.
    n.a.undo();
    n.settle();
    assert_eq!(dump(&n.a), "(0:bef)(11:(12:(13:(0:KEEP ME))))(0:aft)");
}

#[test]
fn typing_redone_after_its_table_came_back_behind_another_is_in_the_table() {
    let mut n = Pair::new("bef\naft");
    let (t, aft) = (n.tick(), at(&n.a, "aft", 0) - 1);
    n.a.insert_table(aft, 1, 2, A, t);
    let (t, cell) = (n.tick(), cells(&n.a)[0]);
    n.a.apply_edit(cell, cell, "typed", A, t, None);
    n.settle();
    n.a.undo();
    n.a.undo();
    n.settle();
    let (t, aft) = (n.tick(), at(&n.b, "aft", 0) - 1);
    n.b.insert_table(aft, 1, 1, B, t);
    let cell = cells(&n.b)[0];
    n.b.apply_edit(cell, cell, "PEER", B, t, None);
    n.b.insert_table(n.b.len(), 1, 1, B, t);
    n.settle();
    assert_eq!(dump(&n.b), "(0:bef)(11:(12:(13:(0:PEER))))(0:aft)(11:(12:(13:(0:))))");
    // The first table's close with the open and text of "aft".
    let (t, from) = (n.tick(), at(&n.b, "aft", 0) - 2);
    n.b.apply_edit(from, from + 5, "", B, t, None);
    n.settle();

    n.a.redo();
    n.a.redo();
    n.settle();
    let text = dump(&n.a);
    assert!(text.contains("(12:(13:(0:typed))(13:(0:)))"), "{text}");
    assert!(text.contains("(0:PEER)"), "{text}");
}

// ---------------------------------------------------------------------------
// Text an op moves
// ---------------------------------------------------------------------------

/// Two merges of the same cells, over one row and over one column.
const MERGES: [(usize, usize, usize, usize); 2] = [(1, 2, 0, 1), (2, 1, 1, 0)];

fn merge(e: &mut Editor, (_, _, r, c): (usize, usize, usize, usize), author: AuthorId, t: f64) {
    let open = opens(e, TABLE)[0];
    assert!(e.table_merge_cells(open, 0, 0, r, c, author, t).is_some());
}

#[test]
fn cells_two_people_merge_at_once_keep_one_copy_of_their_text() {
    for shape in MERGES {
        for undo_a_first in [true, false] {
            let mut n = Pair::with_table(shape.0, shape.1, &["ONE", "T\u{1F600}O"]);
            let before = dump(&n.a);
            let once = |n: &Pair| {
                let text = dump(&n.a);
                assert_eq!(text.matches("T\u{1F600}O").count(), 1, "{text}");
            };
            let t = n.tick();
            merge(&mut n.a, shape, A, t);
            merge(&mut n.b, shape, B, t);
            n.settle();
            assert!(dump(&n.a).contains("(0:ONE)(0:T\u{1F600}O)"), "{}", dump(&n.a));
            for undo_a in [undo_a_first, !undo_a_first] {
                if undo_a {
                    n.a.undo();
                } else {
                    n.b.undo();
                }
                n.settle();
                once(&n);
            }
            assert_eq!(dump(&n.a), before, "{shape:?}, A undid first: {undo_a_first}");
            n.a.redo();
            n.b.redo();
            n.settle();
            once(&n);
        }
    }
}

#[test]
fn a_merge_undone_after_a_peer_deleted_the_table_and_undid_that_keeps_one_copy() {
    for shape in MERGES {
        for undo_merge_first in [true, false] {
            let mut n = Pair::with_table(shape.0, shape.1, &["ONE", "TWO"]);
            let t = n.tick();
            merge(&mut n.b, shape, B, t);
            n.settle();
            let (t, open) = (n.tick(), opens(&n.a, TABLE)[0]);
            n.a.table_delete(open, A, t);
            n.settle();
            if undo_merge_first {
                n.b.undo();
                n.settle();
                assert_eq!(dump(&n.b), "(0:bef)(0:aft)", "A deleted that text");
            }
            n.a.undo();
            n.settle();
            n.b.undo();
            n.settle();
            for text in ["(0:ONE)", "(0:TWO)"] {
                assert_eq!(dump(&n.b).matches(text).count(), 1, "{}", dump(&n.b));
            }
            assert_eq!(opens(&n.b, TABLE).len(), 1);
        }
    }
}

#[test]
fn a_table_deleted_while_a_peer_merges_in_it_comes_back_with_each_text_once() {
    for shape in MERGES {
        for merge_first in [true, false] {
            let mut n = Pair::with_table(shape.0, shape.1, &["ONE", "TWO"]);
            let (t, open) = (n.tick(), opens(&n.a, TABLE)[0]);
            n.a.table_delete(open, A, t);
            merge(&mut n.b, shape, B, t);
            if merge_first {
                n.settle_b_first();
            } else {
                n.settle();
            }
            n.a.undo();
            n.settle();
            for text in ["(0:ONE)", "(0:TWO)"] {
                assert_eq!(dump(&n.b).matches(text).count(), 1, "{}", dump(&n.b));
            }
        }
    }
}

#[test]
fn a_tall_cell_whose_first_row_two_people_delete_moves_down_once() {
    let mut n = Pair::with_table(3, 2, &["A", "B", "C", "D", "E", "F"]);
    let (t, open) = (n.tick(), opens(&n.a, TABLE)[0]);
    n.a.table_merge_cells(open, 0, 0, 1, 0, A, t);
    n.settle();
    let before = dump(&n.a);
    let t = n.tick();
    n.a.table_delete_row(open, 0, A, t);
    n.b.table_delete_row(open, 0, B, t);
    n.settle();
    let after = "(0:bef)(11:(12:(13:(0:A)(0:C))(13:(0:D)))(12:(13:(0:E))(13:(0:F))))(0:aft)";
    assert_eq!(dump(&n.a), after);
    n.b.undo();
    n.a.undo();
    n.settle();
    assert_eq!(dump(&n.a), before);
}

#[test]
fn what_a_peer_does_to_text_on_the_move_stays_done() {
    for shape in MERGES {
        let mut n = Pair::with_table(shape.0, shape.1, &["ONE", "TWO three"]);
        let t = n.tick();
        delete(&mut n.a, " three", A, t);
        let two = at(&n.a, "TWO", 0);
        n.a.set_mark_attr(two, two + 3, "comment", Some("t1"), A, t);
        n.a.set_block_kind(two, two, H1, A, t);
        merge(&mut n.b, shape, B, t);
        n.settle();
        let cell = "(0:ONE)(1:TWO)";
        assert!(dump(&n.b).contains(cell), "{}", dump(&n.b));
        let two = at(&n.b, "TWO", 0);
        assert_eq!(n.b.mark_attrs_at(two + 2).get("comment").map(String::as_str), Some("t1"));
        // Undoing the merge puts it back as the peer left it.
        n.b.undo();
        n.settle();
        assert!(dump(&n.b).contains("(13:(1:TWO))"), "{}", dump(&n.b));
        let two = at(&n.b, "TWO", 0);
        assert_eq!(n.b.mark_attrs_at(two + 2).get("comment").map(String::as_str), Some("t1"));
    }
}

// ---------------------------------------------------------------------------
// The same copy of a lost document, restored by two people
// ---------------------------------------------------------------------------

#[test]
fn a_copy_two_people_restore_at_once_is_there_once() {
    let mut source = Editor::new();
    source.load("Title\nBody \u{1F600}\nend", 3);
    source.set_block_kind(1, 1, H1, 3, 1.0);
    source.toggle_mark(8, 12, Marks::BOLD, true, 3, 2.0);
    source.insert_table(source.len(), 1, 2, 3, 3.0);
    let copy = source.snapshot().unwrap();

    let mut n = Pair::new("");
    n.a.restore_snapshot(&copy, A, 1.0).unwrap();
    n.b.restore_snapshot(&copy, B, 1.0).unwrap();
    // B is already typing in it.
    let end = at(&n.b, "end", 3);
    n.b.apply_edit(end, end, " more", B, 20_000.0, None);
    n.settle();
    assert_eq!(dump(&n.a), dump(&source).replace("end", "end more"));
    assert_eq!(n.a.snapshot().unwrap().blocks[0], copy.blocks[0]);
    assert_eq!(n.a.snapshot().unwrap().blocks[1], copy.blocks[1]);

    // B takes back what is B's alone; the restore that counted is A's.
    n.b.undo();
    n.b.undo();
    n.settle();
    assert_eq!(dump(&n.b), dump(&source));
    n.a.undo();
    n.settle();
    assert_eq!(n.a.text_content(0, n.a.len()), "");
}

#[test]
fn a_restore_taken_back_before_a_peers_same_one_arrives_leaves_theirs() {
    let mut source = Editor::new();
    source.load("Title\nBody", 3);
    source.set_block_kind(1, 1, H1, 3, 1.0);
    let copy = source.snapshot().unwrap();
    let mut n = Pair::new("");
    n.a.restore_snapshot(&copy, A, 1.0).unwrap();
    n.b.restore_snapshot(&copy, B, 1.0).unwrap();
    n.b.undo();
    n.settle();
    assert_eq!(dump(&n.b), dump(&source));
    n.b.redo();
    n.settle();
    assert_eq!(dump(&n.b), dump(&source));
}

#[test]
fn different_copies_restored_at_once_are_both_kept() {
    let copy = |text: &str| {
        let mut e = Editor::new();
        e.load(text, 3);
        e.snapshot().unwrap()
    };
    let mut n = Pair::new("");
    n.a.restore_snapshot(&copy("one"), A, 1.0).unwrap();
    n.b.restore_snapshot(&copy("one more"), B, 1.0).unwrap();
    n.settle();
    assert_eq!(dump(&n.a), "(0:one)(0:one more)");
}

// ---------------------------------------------------------------------------
// What a peer set on text that was gone
// ---------------------------------------------------------------------------

fn comment_on(e: &Editor, needle: &str) -> Option<String> {
    e.mark_attrs_at(at(e, needle, 2)).get("comment").cloned()
}

#[test]
fn deleted_text_comes_back_with_the_comment_a_peer_put_on_it_meanwhile() {
    for undo_before_sync in [false, true] {
        let mut n = Pair::new("hello \u{1F600}brave world");
        let (t, from) = (n.tick(), at(&n.a, "brave", 0));
        n.a.set_mark_attr(from, from + 5, "comment", Some("t1"), A, t);
        n.a.toggle_mark(from, from + 2, Marks::BOLD, true, A, t);
        n.a.set_block_kind(from, from, H1, A, t);
        delete(&mut n.b, "\u{1F600}brave ", B, t);
        if undo_before_sync {
            n.b.undo();
        }
        n.settle();
        if !undo_before_sync {
            n.b.undo();
            n.settle();
        }
        assert_eq!(dump(&n.b), "(1:hello \u{1F600}brave world)");
        assert_eq!(comment_on(&n.a, "brave").as_deref(), Some("t1"));
        assert_eq!(comment_on(&n.a, "\u{1F600}"), None);
        assert_eq!(n.a.marks_at(at(&n.a, "brave", 2)), Marks::BOLD);
        // Again, now that the text was there when the comment came.
        n.b.redo();
        n.b.undo();
        n.settle();
        assert_eq!(comment_on(&n.a, "brave").as_deref(), Some("t1"));
    }
}

#[test]
fn a_deleted_block_comes_back_with_the_kind_a_peer_gave_it_meanwhile() {
    let mut n = Pair::new("one\ntwo\nthree");
    let (t, two) = (n.tick(), at(&n.a, "two", 0));
    n.a.set_block_kind(two, two, treapwriter_core::block::H2, A, t);
    n.settle();
    let t = n.tick();
    n.a.set_block_kind(two, two, H1, A, t);
    n.b.apply_edit(two - 1, two + 4, "", B, t, None);
    n.settle();
    assert_eq!(dump(&n.a), "(0:one)(0:three)");
    n.b.undo();
    n.settle();
    assert_eq!(dump(&n.a), "(0:one)(1:two)(0:three)");
}

#[test]
fn typing_undone_and_redone_keeps_a_peers_comment_on_it() {
    let mut n = Pair::new("x");
    let t = n.tick();
    n.a.apply_edit(2, 2, " typed", A, t, None);
    n.settle();
    let (t, from) = (n.tick(), at(&n.b, "typed", 0));
    n.b.set_mark_attr(from, from + 5, "comment", Some("t1"), B, t);
    n.settle();
    n.a.undo();
    n.settle();
    assert_eq!(dump(&n.b), "(0:x)");
    n.a.redo();
    n.settle();
    assert_eq!(dump(&n.b), "(0:x typed)");
    assert_eq!(comment_on(&n.b, "typed").as_deref(), Some("t1"));
}

// ---------------------------------------------------------------------------
// Neighbouring text deleted by two people
// ---------------------------------------------------------------------------

#[test]
fn neighbouring_words_deleted_by_two_people_come_back_in_order() {
    let before = "hello br\u{1F600}ve new world";
    let words = ["br\u{1F600}ve ", "new "];
    for at_once in [true, false] {
        for first in [0, 1] {
            for undone_first in [0, 1] {
                let mut n = Pair::new(before);
                for who in [first, 1 - first] {
                    let t = n.tick();
                    let (e, author) = if who == 0 { (&mut n.a, A) } else { (&mut n.b, B) };
                    delete(e, words[who], author, t);
                    if !at_once {
                        n.settle();
                    }
                }
                n.settle();
                assert_eq!(dump(&n.a), "(0:hello world)");
                for who in [undone_first, 1 - undone_first] {
                    if who == 0 {
                        n.a.undo();
                    } else {
                        n.b.undo();
                    }
                    n.settle();
                }
                let what = format!("at once {at_once}, first {first}, undone {undone_first}");
                assert_eq!(dump(&n.a), format!("(0:{before})"), "{what}");
            }
        }
    }
}

#[test]
fn a_word_comes_back_inside_the_text_a_peer_deleted_around_it() {
    let mut n = Pair::new("a brave new big world");
    let t = n.tick();
    delete(&mut n.a, "new ", A, t);
    n.settle();
    let t = n.tick();
    delete(&mut n.b, "brave big ", B, t);
    n.settle();
    n.b.undo();
    n.settle();
    n.a.undo();
    n.settle();
    assert_eq!(dump(&n.a), "(0:a brave new big world)");
}

// ---------------------------------------------------------------------------
// Everything at once: no text is doubled, none is lost that nobody deleted
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
enum Op {
    Type(u16),
    Delete(u16, usize),
    Split(u16),
    InsertTable(u16),
    DeleteTable(u8),
    Row(u8, u8, bool),
    Column(u8, u8, bool),
    Merge(u8, u8, u8),
    Undo,
    Redo,
    Sync,
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        2 => any::<u16>().prop_map(Op::Type),
        2 => (any::<u16>(), 1usize..9).prop_map(|(p, n)| Op::Delete(p, n)),
        1 => any::<u16>().prop_map(Op::Split),
        1 => any::<u16>().prop_map(Op::InsertTable),
        1 => any::<u8>().prop_map(Op::DeleteTable),
        2 => (any::<u8>(), 0u8..3, any::<bool>()).prop_map(|(t, r, i)| Op::Row(t, r, i)),
        2 => (any::<u8>(), 0u8..3, any::<bool>()).prop_map(|(t, c, i)| Op::Column(t, c, i)),
        3 => (any::<u8>(), 0u8..2, 0u8..2).prop_map(|(t, r, c)| Op::Merge(t, r, c)),
        2 => Just(Op::Undo),
        1 => Just(Op::Redo),
        2 => Just(Op::Sync),
    ]
}

fn letters(e: &Editor) -> Vec<char> {
    let text = e.text_content(0, e.len());
    text.chars().filter(|c| *c >= '\u{4e00}').collect()
}

fn doubled(e: &Editor) -> Option<char> {
    let mut all = letters(e);
    all.sort_unstable();
    all.windows(2).find(|w| w[0] == w[1]).map(|w| w[0])
}

proptest! {
    #[test]
    fn no_letter_is_doubled_or_lost(
        rows in 1usize..4,
        cols in 1usize..4,
        ops in prop::collection::vec((any::<bool>(), op()), 1..14),
        sync_undo in any::<bool>(),
    ) {
        let mut next = 0x4e00u32;
        let mut letter = move || {
            next += 1;
            char::from_u32(next).unwrap().to_string()
        };
        let texts: Vec<String> = (0..rows * cols).map(|_| letter()).collect();
        let texts: Vec<&str> = texts.iter().map(String::as_str).collect();
        let mut n = Pair::with_table(rows, cols, &texts);
        let seeded = letters(&n.a);
        for (is_b, op) in ops {
            let t = n.tick();
            let (e, author) = if is_b { (&mut n.b, B) } else { (&mut n.a, A) };
            let len = e.len();
            let pos = |raw: u16| raw as usize % (len + 1);
            let tables = opens(e, TABLE);
            let table = |raw: u8| (!tables.is_empty()).then(|| tables[raw as usize % tables.len()]);
            match op {
                Op::Type(p) => drop(e.apply_edit(pos(p), pos(p), &letter(), author, t, None)),
                Op::Delete(p, d) => {
                    e.apply_edit(pos(p), (pos(p) + d).min(len), "", author, t, None);
                }
                Op::Split(p) => drop(e.apply_edit(pos(p), pos(p), "\n", author, t, None)),
                Op::InsertTable(p) => drop(e.insert_table(pos(p), 1, 2, author, t)),
                Op::DeleteTable(i) => drop(table(i).map(|p| e.table_delete(p, author, t))),
                Op::Row(i, r, true) => {
                    table(i).map(|p| e.table_insert_row(p, r as usize, false, author, t));
                }
                Op::Row(i, r, false) => {
                    table(i).map(|p| e.table_delete_row(p, r as usize, author, t));
                }
                Op::Column(i, c, true) => {
                    table(i).map(|p| e.table_insert_column(p, c as usize, false, author, t));
                }
                Op::Column(i, c, false) => {
                    table(i).map(|p| e.table_delete_column(p, c as usize, author, t));
                }
                Op::Merge(i, r, c) => {
                    table(i).map(|p| e.table_merge_cells(p, 0, 0, r as usize, c as usize, author, t));
                }
                Op::Undo => drop(e.undo()),
                Op::Redo => drop(e.redo()),
                Op::Sync => n.settle(),
            }
            prop_assert_eq!(doubled(&n.a), None, "{}", dump(&n.a));
            prop_assert_eq!(doubled(&n.b), None, "{}", dump(&n.b));
        }
        n.settle();
        prop_assert_eq!(doubled(&n.a), None, "{}", dump(&n.a));
        for _ in 0..20 {
            let mut any = false;
            while n.a.undo().is_some() {
                any = true;
            }
            if sync_undo {
                n.settle();
            }
            while n.b.undo().is_some() {
                any = true;
            }
            n.settle();
            prop_assert_eq!(doubled(&n.a), None, "{}", dump(&n.a));
            if !any {
                break;
            }
        }
        let left = letters(&n.a);
        for c in seeded {
            prop_assert!(left.contains(&c), "{c} is gone from {}", dump(&n.a));
        }
    }
}

// ---------------------------------------------------------------------------
// Undo of a merge whose column a peer deleted

/// B merges "y" and "z" of a one-row table, and before that is sent A deletes
/// the column of "y" and then does `restyle` to "z". B undoes the merge.
fn undo_a_merge_in_a_deleted_column(restyle: impl Fn(&mut Editor, usize, f64)) -> Pair {
    let mut n = Pair::with_table(1, 3, &["x", "y", "z"]);
    let t = n.tick();
    let table = opens(&n.b, TABLE)[0];
    assert!(n.b.table_merge_cells(table, 0, 1, 0, 2, B, t).is_some());
    let t = n.tick();
    assert!(n.a.table_delete_column(table, 1, A, t).is_some());
    sync(&mut n.a, &mut n.server);
    let z = at(&n.a, "z", 0);
    let t = n.tick();
    restyle(&mut n.a, z, t);
    n.settle();
    n.b.undo();
    n.settle();
    n
}

#[test]
fn a_merge_undone_after_a_peer_deleted_one_column_gives_the_other_its_cell_back() {
    let n = undo_a_merge_in_a_deleted_column(|_, _, _| ());
    assert_eq!(dump(&n.b), "(0:bef)(11:(12:(13:(0:x))(13:(0:z))))(0:aft)");
}

#[test]
fn a_merge_undone_after_a_peer_deleted_one_column_keeps_what_they_made_of_the_other() {
    let n = undo_a_merge_in_a_deleted_column(|e, z, t| {
        e.set_block_kind(z, z, H1, A, t);
    });
    assert_eq!(dump(&n.b), "(0:bef)(11:(12:(13:(0:x))(13:(1:z))))(0:aft)");
    let n = undo_a_merge_in_a_deleted_column(|e, z, t| {
        e.set_block_attr(z, z, "align", Some("center"), A, t);
    });
    assert_eq!(dump(&n.b), "(0:bef)(11:(12:(13:(0:x))(13:(0:z))))(0:aft)");
    let z = n.b.blocks(0, n.b.block_count()).into_iter().find(|b| b.pos == at(&n.b, "z", 0));
    let align = z.and_then(|b| b.attrs.get("align").cloned());
    assert_eq!(align.as_deref(), Some("center"));
}

// ---------------------------------------------------------------------------
// Undo of an insert of which another edit took one half of a block

#[test]
fn undo_and_redo_of_a_cell_half_joined_to_the_next_leave_what_follows_the_table_alone() {
    let mut e = Editor::new();
    e.load("abc\ndef\nghi\nlast line", 7);
    e.insert_table(4, 1, 1, A, 10_000.0);
    let table = opens(&e, TABLE)[0];
    e.table_insert_column(table, 0, false, A, 20_000.0);
    let cells = cells(&e);
    e.begin_untracked();
    e.apply_edit(cells[0], cells[1], "H", A, 30_000.0, None);
    e.end_untracked();
    let joined = dump(&e);
    assert_eq!(joined, "(0:abc)(11:(12:(13:(0:H))))(0:def)(0:ghi)(0:last line)");
    while e.undo().is_some() {}
    assert_eq!(dump(&e), "(0:abc)(0:def)(0:ghi)(0:last line)");
    while e.redo().is_some() {}
    assert_eq!(dump(&e), joined);
}

#[test]
fn redo_of_a_table_a_host_wrote_over_leaves_what_follows_it_alone() {
    let mut e = Editor::new();
    e.load("abc\ndef\nghi", 7);
    e.insert_table(3, 1, 1, A, 10_000.0);
    let (row, end) = (opens(&e, TABLE)[0] + 1, at(&e, "c", 1));
    e.begin_untracked();
    e.apply_edit(row, end, "X", A, 20_000.0, None);
    e.end_untracked();
    assert_eq!(dump(&e), "(0:ab)(11:(12:(13:(0:X))))(0:def)(0:ghi)");
    while e.undo().is_some() {}
    while e.redo().is_some() {}
    assert!(dump(&e).ends_with(")(0:def)(0:ghi)"), "{}", dump(&e));
    assert!(e.check_invariants() && e.tables_valid());
}

// ---------------------------------------------------------------------------
// What is undone before it is sent

#[test]
fn a_delete_undone_before_it_is_sent_does_not_cancel_a_peers_delete_of_the_same_text() {
    let mut n = Pair::new("hello big world");
    let t = n.tick();
    delete(&mut n.a, "big ", A, t);
    n.a.undo();
    assert!(n.a.collab_sendable().is_none());
    delete(&mut n.b, "big ", B, t);
    n.settle();
    assert_eq!(dump(&n.a), "(0:hello world)");
}

#[test]
fn a_peer_typing_in_a_line_deleted_and_brought_back_unsent_stays_in_it() {
    let mut n = Pair::new("one\ntwo\nsix");
    let t = n.tick();
    delete(&mut n.a, "\u{fdd0}two\u{fdd1}", A, t);
    assert_eq!(dump(&n.a), "(0:one)(0:six)");
    n.a.undo();
    let p = at(&n.b, "wo", 0);
    n.b.apply_edit(p, p, "X", B, t, None);
    n.settle_b_first();
    assert_eq!(dump(&n.a), "(0:one)(0:tXwo)(0:six)");
}

/// Undo and redo take turns taking each other back, whatever the edit was,
/// and what is already on its way to the server is not taken back.
#[test]
fn undo_and_redo_send_only_what_is_left_of_them() {
    let edits: [fn(&mut Editor, f64); 6] = [
        |e, t| delete(e, "TWO", A, t),
        |e, t| {
            e.apply_edit(6, 9, "x\ny", A, t, None);
        },
        |e, t| {
            e.toggle_mark(2, 9, Marks::BOLD, true, A, t);
        },
        |e, t| {
            e.set_mark_attr(2, 9, "color", Some("red"), A, t);
        },
        |e, t| {
            e.set_block_kind(2, 7, H1, A, t);
        },
        |e, t| {
            e.insert_table(3, 2, 2, A, t);
        },
    ];
    for (i, edit) in edits.iter().enumerate() {
        for sent in [false, true] {
            let mut n = Pair::new("one\nTWO\nsix");
            n.a.toggle_mark(6, 8, Marks::ITALIC, true, A, 0.0);
            n.a.set_mark_attr(7, 9, "color", Some("blue"), A, 0.0);
            n.settle();
            // Every undo from here on looks for a structure to repair.
            let end = n.b.len() - 1;
            n.b.apply_edit(end, end, " of a peer", B, 0.0, None);
            n.settle();
            let start = n.a.doc_hash();
            let t = n.tick();
            edit(&mut n.a, t);
            let done = n.a.doc_hash();
            let on_its_way = sent.then(|| n.a.collab_sendable().unwrap());
            n.a.undo();
            assert_eq!(n.a.doc_hash(), start, "{i}");
            assert_eq!(n.a.collab_pending().is_some(), sent, "{i}");
            let undone = n.a.collab_pending().map(|s| s.batch.changes.len());
            n.a.redo();
            assert_eq!(n.a.doc_hash(), done, "{i}");
            n.a.undo();
            assert_eq!(n.a.collab_pending().map(|s| s.batch.changes.len()), undone, "{i}");
            if let Some(out) = on_its_way {
                n.server.try_receive(out.version, out.batch.clone()).unwrap();
                n.a.collab_receive(out.batch, true, &[]);
            } else {
                assert!(n.a.collab_pending().is_none(), "{i}");
            }
            n.settle();
            assert_eq!(n.b.doc_hash(), start, "{i}");
            n.a.redo();
            n.settle();
            assert_eq!(n.b.doc_hash(), done, "{i}");
        }
    }
}

/// Neither undo has reached the server when the other is made.
#[test]
fn neighbouring_words_two_people_bring_back_at_once_keep_their_order() {
    for (of_a, of_b) in [("two ", "three"), ("three", "two "), ("one ", "two three")] {
        for b_deletes_first in [false, true] {
            for b_undoes_first in [false, true] {
                let mut n = Pair::new("one two three");
                for b in [b_deletes_first, !b_deletes_first] {
                    let t = n.tick();
                    if b {
                        delete(&mut n.b, of_b, B, t);
                    } else {
                        delete(&mut n.a, of_a, A, t);
                    }
                    n.settle();
                }
                n.a.undo();
                n.b.undo();
                if b_undoes_first {
                    n.settle_b_first();
                } else {
                    n.settle();
                }
                let case = (of_a, of_b, b_deletes_first, b_undoes_first);
                assert_eq!(dump(&n.a), "(0:one two three)", "{case:?}");
            }
        }
    }
}

/// A host merges cells of a row or column that the user has just added with
/// some that were there. The merged cell is in the user's part of the table, but
/// the text in it is not theirs, and nobody else could have brought it back.
#[test]
fn an_undone_row_or_column_leaves_the_text_a_host_merged_into_it() {
    let merges = |row: bool| if row { [(0, 0, 1, 1), (0, 1, 1, 2), (0, 0, 2, 2)] } else { [(0, 0, 1, 1), (1, 0, 1, 2), (0, 0, 1, 3)] };
    for (row, (top, left, bottom, right)) in [true, false].into_iter().flat_map(|r| merges(r).map(|m| (r, m))) {
        let mut n = Pair::with_table(2, 3, &["U", "V", "W", "X", "Y", "Z"]);
        let (t, open) = (n.tick(), opens(&n.a, TABLE)[0]);
        if row {
            n.a.table_insert_row(open, 0, false, A, t);
        } else {
            n.a.table_insert_column(open, 0, false, A, t);
        }
        n.a.begin_untracked();
        assert!(n.a.table_merge_cells(open, top, left, bottom, right, A, t + 1.0).is_some());
        n.a.end_untracked();
        n.settle();
        n.a.undo();
        n.settle();
        for text in ["U", "V", "W", "X", "Y", "Z"] {
            assert_eq!(dump(&n.b).matches(text).count(), 1, "{text} after a merge of {top},{left} to {bottom},{right}: {}", dump(&n.b));
        }
        n.a.redo();
        n.settle();
        for text in ["U", "V", "W", "X", "Y", "Z"] {
            assert_eq!(dump(&n.b).matches(text).count(), 1, "{text}, redone: {}", dump(&n.b));
        }
    }
}

/// What the user typed in the row they added goes with it, also where a host
/// has merged it into another cell of that row.
#[test]
fn an_undone_row_takes_along_what_the_user_wrote_in_it() {
    let mut n = Pair::with_table(1, 2, &["U", "V"]);
    let before = dump(&n.a);
    let (t, open) = (n.tick(), opens(&n.a, TABLE)[0]);
    n.a.table_insert_row(open, 0, true, A, t);
    let (t, cell) = (n.tick(), cells(&n.a)[3]);
    n.a.apply_edit(cell, cell, "typed", A, t, None);
    n.a.begin_untracked();
    assert!(n.a.table_merge_cells(open, 1, 0, 1, 1, A, t + 1.0).is_some());
    n.a.end_untracked();
    n.settle();
    assert!(dump(&n.b).contains("(0:typed)"), "{}", dump(&n.b));
    while n.a.undo().is_some() {}
    n.settle();
    assert_eq!(dump(&n.b), before);
}

/// What a peer does can leave a redo that is not sent yet with something to put
/// right. An edit in an open undo group was made in between, so that cannot join
/// the entry of the redo: the undo of it would change another place than it says,
/// and the peers refuse such a batch.
#[test]
fn a_redo_that_a_peer_changes_stays_below_the_open_group() {
    let mut n = Pair::with_table(2, 3, &["U", "V", "W", "X", "Y", "Z"]);
    let (t, open) = (n.tick(), opens(&n.a, TABLE)[0]);
    n.a.table_insert_row(open, 1, true, A, t);
    sync(&mut n.a, &mut n.server);
    let t = n.tick();
    n.b.table_delete_row(open, 0, B, t);
    n.a.undo();
    n.settle();
    let before = dump(&n.a);
    n.a.redo();
    n.a.begin_undo_group();
    let t = n.tick();
    delete(&mut n.a, "t", A, t);
    let t = n.tick();
    n.b.table_delete_column(open, 0, B, t);
    n.settle_b_first();
    n.a.undo();
    n.settle();
    assert!(dump(&n.a).ends_with("(0:aft)"), "{}", dump(&n.a));
    n.a.undo();
    n.a.end_undo_group();
    n.settle();
    assert_eq!(dump(&n.b), before.replace("(13:(0:X))", ""));
}
