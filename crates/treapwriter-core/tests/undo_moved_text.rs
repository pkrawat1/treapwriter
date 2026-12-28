//! Undo and redo of what someone did to text that a peer has moved since. A
//! merge of cells, their split and a deleted row take text out of one place and
//! put it in at another, and it is the same text there.

use proptest::prelude::*;
use treapwriter_core::block::{CELL, TABLE};
use treapwriter_core::text::{SENTINEL_CLOSE, SENTINEL_OPEN};
use treapwriter_core::{AuthorId, CollabServer, Editor, Marks};

const A: AuthorId = 1;
const B: AuthorId = 2;

struct Pair {
    a: Editor,
    b: Editor,
    server: CollabServer,
    time: f64,
}

fn sync(e: &mut Editor, server: &mut CollabServer) {
    loop {
        for batch in server.changes_since(e.collab_version()) {
            e.try_collab_receive(batch, false, &[]).expect("sound");
        }
        let Some(out) = e.collab_sendable() else { return };
        server.try_receive(out.version, out.batch.clone()).unwrap();
        e.collab_receive(out.batch, true, &[]);
    }
}

/// The document with its block tokens, kinds and attributes, to read.
fn page(e: &Editor) -> String {
    let blocks = e.blocks(0, e.block_count());
    let mut opened = blocks.iter();
    let mut out = String::new();
    for c in e.text(0, e.len()).chars() {
        match c {
            SENTINEL_OPEN => {
                let b = opened.next().unwrap();
                out += &format!("({}", b.kind);
                b.attrs.iter().for_each(|(k, v)| out += &format!(" {k}={v}"));
                out.push(':');
            }
            SENTINEL_CLOSE => out.push(')'),
            _ => out.push(c),
        }
    }
    out
}

fn at(e: &Editor, needle: &str) -> usize {
    let text = e.text(0, e.len());
    let i = text.find(needle).unwrap_or_else(|| panic!("no {needle:?} in {}", page(e)));
    text[..i].encode_utf16().count()
}

fn table(e: &Editor) -> usize {
    e.blocks(0, e.block_count()).iter().find(|b| b.kind == TABLE).unwrap().pos - 1
}

impl Pair {
    /// A table of two rows and two columns with ONE, TWO, SIX and TEN.
    fn new() -> Self {
        let (mut a, mut b) = (Editor::new(), Editor::new());
        a.load("bef\naft", 7);
        b.load("bef\naft", 7);
        let aft = at(&a, "aft") - 1;
        a.insert_table(aft, 2, 2, A, 1.0);
        let cells: Vec<usize> =
            a.blocks(0, a.block_count()).iter().filter(|b| b.kind == CELL).map(|b| b.pos + 1).collect();
        for (cell, text) in cells.into_iter().zip(["ONE", "TWO", "SIX", "TEN"]).rev() {
            a.apply_edit(cell, cell, text, A, 1.0, None);
        }
        let mut n = Pair { a, b, server: CollabServer::new(), time: 0.0 };
        n.settle(true);
        n.a.clear_history();
        n.b.clear_history();
        n
    }

    fn tick(&mut self) -> f64 {
        self.time += 10_000.0;
        self.time
    }

    fn settle(&mut self, a_first: bool) {
        for _ in 0..3 {
            if a_first {
                sync(&mut self.a, &mut self.server);
            }
            sync(&mut self.b, &mut self.server);
            sync(&mut self.a, &mut self.server);
        }
        assert_eq!(page(&self.a), page(&self.b));
        assert_eq!(self.a.doc_hash(), self.b.doc_hash());
        assert!(self.a.check_invariants() && self.a.tables_valid(), "{}", page(&self.a));
    }

    /// B merges the first row, which moves TWO.
    fn merge(&mut self) {
        let t = self.tick();
        let open = table(&self.b);
        self.b.table_merge_cells(open, 0, 0, 0, 1, B, t).unwrap();
    }
}

/// Every order in which what A did and the merge can come to the server.
fn orders(edit: impl Fn(&mut Editor, f64), check: impl Fn(&Editor, &str) -> Result<(), String>) {
    let mut wrong = Vec::new();
    for (together, a_first) in [(false, true), (true, true), (true, false)] {
        let mut n = Pair::new();
        let t = n.tick();
        let before = page(&n.a);
        edit(&mut n.a, t);
        if !together {
            n.settle(true);
        }
        n.merge();
        n.settle(a_first);
        let how = format!("together {together}, A first {a_first}");
        let after = page(&n.a);
        let mut note = |when: &str, r: Result<(), String>| {
            if let Err(why) = r {
                wrong.push(format!("{how}: {when}: {why}"));
            }
        };
        let same = |a: &Editor, want: &str| if page(a) == want { Ok(()) } else { Err(format!("{} is not {want}", page(a))) };
        note("merged", check(&n.a, "done"));
        let undone = n.a.undo().map(|_| ()).ok_or("nothing to undo".to_string());
        note("undo", undone);
        n.settle(true);
        note("undone", check(&n.a, "undone"));
        let redone = n.a.redo().map(|_| ()).ok_or("nothing to redo".to_string());
        note("redo", redone);
        n.settle(true);
        note("redone", check(&n.a, "done").and_then(|_| same(&n.a, &after)));
        n.a.undo();
        n.b.undo();
        n.settle(true);
        note("both undone", same(&n.a, &before));
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

fn ensure(is: bool, a: &Editor) -> Result<(), String> {
    is.then_some(()).ok_or_else(|| page(a))
}

#[test]
fn text_typed_before_a_peer_moved_it_goes_with_an_undo() {
    orders(
        |a, t| {
            let two = at(a, "TWO");
            a.apply_edit(two + 3, two + 3, " more", A, t, None);
        },
        |a, is| ensure(page(a).contains(if is == "done" { "(0:ONE)(0:TWO more)" } else { "(0:ONE)(0:TWO)" }), a),
    );
}

#[test]
fn text_deleted_before_a_peer_moved_the_rest_comes_back_in_it() {
    orders(
        |a, t| {
            let two = at(a, "TWO");
            a.apply_edit(two + 1, two + 2, "", A, t, None);
        },
        |a, is| ensure(page(a).contains(if is == "done" { "(0:ONE)(0:TO)" } else { "(0:ONE)(0:TWO)" }), a),
    );
}

/// A deletes letters in cells that B merges. Then B deletes the text around them
/// and brings it back, before or after A brings back the letters.
fn letters_around_a_merge(letters: usize, merged_first: bool, b_first: bool, lines: (usize, usize), whole: bool) -> String {
    let mut n = Pair::new();
    let merge = |n: &mut Pair| {
        let (t, open) = (n.tick(), table(&n.b));
        n.b.table_merge_cells(open, 0, 0, 1, 1, B, t).unwrap();
        n.settle(true);
    };
    if merged_first {
        merge(&mut n);
    }
    for (_, word) in ["ONE", "TWO", "SIX", "TEN"].iter().enumerate().filter(|(i, _)| letters >> i & 1 == 1) {
        let t = n.tick();
        let i = at(&n.a, word);
        n.a.apply_edit(i + 1, i + 2, "", A, t, None);
    }
    n.settle(true);
    if !merged_first {
        merge(&mut n);
    }
    let blocks = n.b.blocks(0, n.b.block_count());
    let cell = blocks.iter().position(|b| b.kind == CELL).unwrap();
    let ends = |line: usize| (blocks[cell + 1 + line].pos, blocks[cell + 1 + line].pos + blocks[cell + 1 + line].text.len());
    let off = usize::from(whole);
    let t = n.tick();
    n.b.apply_edit(ends(lines.0).0 - off, ends(lines.1).1 + off, "", B, t, None);
    n.settle(true);
    if b_first {
        n.b.undo();
        n.settle(true);
    }
    while n.a.undo().is_some() {
        n.settle(true);
    }
    if !b_first {
        n.b.undo();
        n.settle(true);
    }
    page(&n.a)
}

/// While the text around them is gone, nothing but the record of what was where
/// can say between which letters the ones of A go.
///
/// Not so yet if a paragraph is gone with its tokens when its letter comes back,
/// or all that the cell has: the letter gets a paragraph of its own then, which
/// only `Past` could join to the other, and that does not follow a move.
#[test]
fn letters_deleted_before_a_merge_come_back_where_they_would_without() {
    let mut wrong = Vec::new();
    for letters in 1..16usize {
        for lines in (0..4).flat_map(|from| (from..4).map(move |to| (from, to))) {
            for (b_first, whole) in [(true, true), (true, false), (false, false)] {
                if whole && lines == (0, 3) {
                    continue;
                }
                let [is, want] = [false, true].map(|m| letters_around_a_merge(letters, m, b_first, lines, whole));
                if is != want {
                    wrong.push(format!("{letters:04b} {b_first} {whole} {lines:?}: {is}\n  not {want}"));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{} wrong\n{}", wrong.len(), wrong.join("\n"));
}

#[test]
fn a_caret_stays_in_text_that_a_peer_moved() {
    for unsent in [false, true] {
        let mut n = Pair::new();
        let two = at(&n.a, "TWO");
        if unsent {
            n.a.apply_edit(two + 1, two + 1, "x", A, 0.0, None);
        }
        let text = if unsent { "TxWO" } else { "TWO" };
        let carets: Vec<usize> = (0..=text.len()).map(|off| two + off).collect();
        n.merge();
        sync(&mut n.b, &mut n.server);
        let batch = n.server.changes_since(n.a.collab_version()).pop().unwrap();
        let after = n.a.try_collab_receive(batch, false, &carets).unwrap();
        let now = at(&n.a, text);
        assert_ne!(now, two);
        assert_eq!(after, (0..=text.len()).map(|off| now + off).collect::<Vec<_>>(), "unsent {unsent}");
    }
}

#[test]
fn a_comment_or_bold_on_text_a_peer_moved_goes_with_an_undo() {
    orders(
        |a, t| {
            let two = at(a, "TWO");
            a.begin_undo_group();
            a.set_mark_attr(two, two + 3, "comment", Some("t1"), A, t);
            a.toggle_mark(two, two + 2, Marks::BOLD, true, A, t);
            a.end_undo_group();
        },
        |a, is| {
            let two = at(a, "TWO");
            let comment = a.mark_attrs_at(two + 1).get("comment").cloned();
            let bold = a.marks_at(two + 1) & Marks::BOLD != 0;
            let want = is == "done";
            (comment.is_some() == want && bold == want)
                .then_some(())
                .ok_or(format!("comment {comment:?}, bold {bold}"))
        },
    );
}

#[test]
fn the_kind_of_a_block_a_peer_moved_goes_with_an_undo() {
    orders(
        |a, t| {
            let two = at(a, "TWO");
            a.set_block_kind(two, two, 1, A, t);
        },
        |a, is| ensure(page(a).contains(if is == "done" { "(0:ONE)(1:TWO)" } else { "(0:ONE)(0:TWO)" }), a),
    );
}

// ---------------------------------------------------------------------------
// Looks stay on their text
// ---------------------------------------------------------------------------

/// The text of each cell of a table of two rows and three columns. No letter is
/// there twice, so each can be told wherever it goes.
const CELLS: [&str; 6] = ["abc", "def", "ghi", "jkl", "mno", "pqr"];

/// What the person who styles can set on a part of a cell's text, or on its block.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Look {
    Comment,
    Bold,
    Align,
}

#[derive(Clone, Debug)]
enum Act {
    /// Of cell text `.1`, from letter `.2` on.
    Style(Look, usize, usize),
    /// By mover `.0`: cells of the table from one corner to another, by spot.
    Merge(usize, [u8; 2], [u8; 2]),
    Split(usize, u8),
    Undo(usize),
    Redo(usize),
    Sync(usize),
}

fn act() -> impl Strategy<Value = Act> {
    let look = prop_oneof![Just(Look::Comment), Just(Look::Bold), Just(Look::Align)];
    prop_oneof![
        3 => (look, 0usize..6, 0usize..3).prop_map(|(l, cell, from)| Act::Style(l, cell, from)),
        3 => (1usize..3, any::<[u8; 2]>(), any::<[u8; 2]>()).prop_map(|(who, a, b)| Act::Merge(who, a, b)),
        1 => (1usize..3, any::<u8>()).prop_map(|(who, cell)| Act::Split(who, cell)),
        3 => (0usize..3).prop_map(Act::Undo),
        2 => (0usize..3).prop_map(Act::Redo),
        4 => (0usize..3).prop_map(Act::Sync),
    ]
}

/// What a letter looks like: its comment, whether it is bold, and how its block is
/// aligned.
type Letter = (char, Option<String>, bool, Option<String>);

fn looks(e: &Editor) -> Vec<Letter> {
    let mut out: Vec<_> = CELLS
        .concat()
        .chars()
        .map(|c| {
            let at = at(e, &c.to_string());
            let block = e.blocks(0, e.block_count()).into_iter().filter(|b| b.pos <= at).last().unwrap();
            let look = e.styled_spans(at, at + 1).remove(0);
            let comment = look.attrs.as_ref().and_then(|a| a.get("comment")).map(|v| v.to_string());
            (c, comment, look.marks & Marks::BOLD != 0, block.attrs.get("align").map(|a| a.to_string()))
        })
        .collect();
    out.sort();
    out
}

/// One person styles text, two others merge and split the cells it is in, and
/// everybody undoes and redoes. Whatever the others do, each letter looks like what
/// the first one's edits that stand made of it.
fn looks_stay(acts: &[Act]) {
    let mut people: Vec<Editor> = (0..3).map(|_| Editor::new()).collect();
    people.iter_mut().for_each(|e| e.load("1\n2", 7));
    let mut server = CollabServer::new();
    let author = |who: usize| who as AuthorId + 1;
    let start = &mut people[0];
    let aft = at(start, "2") - 1;
    start.insert_table(aft, 2, 3, 1, 1.0);
    let blocks = start.blocks(0, start.block_count());
    let cells = blocks.iter().filter(|b| b.kind == CELL).map(|b| b.pos + 1);
    for (cell, text) in cells.zip(CELLS).collect::<Vec<_>>().into_iter().rev() {
        start.apply_edit(cell, cell, text, 1, 1.0, None);
    }
    for i in [0, 1, 2] {
        sync(&mut people[i], &mut server);
    }
    people.iter_mut().for_each(Editor::clear_history);

    // The styles that stand, the last one last, and those that were undone.
    let mut stand: Vec<(Look, String, String)> = Vec::new();
    let mut undone = Vec::new();
    let mut time = 0.0;
    for (n, act) in acts.iter().enumerate() {
        time += 10_000.0;
        match act {
            Act::Style(look, cell, from) => {
                let (e, text) = (&mut people[0], &CELLS[*cell][*from..]);
                let first = at(e, text);
                let value = format!("{n}");
                let side = if n % 2 == 0 { "center" } else { "right" };
                // The view does not set what is there.
                let there = |l: &Letter| match look {
                    Look::Comment => false,
                    Look::Bold => l.2,
                    Look::Align => l.3.as_deref() == Some(side),
                };
                if looks(e).iter().filter(|l| text.contains(l.0)).all(there) {
                    continue;
                }
                match look {
                    Look::Comment => drop(e.set_mark_attr(first, first + text.len(), "comment", Some(&value), 1, time)),
                    Look::Bold => drop(e.toggle_mark(first, first + text.len(), Marks::BOLD, true, 1, time)),
                    Look::Align => e.set_block_attr(first, first, "align", Some(side), 1, time),
                }
                let on = if *look == Look::Align { CELLS[*cell] } else { text };
                stand.push((*look, on.to_string(), value));
                undone.clear();
            }
            Act::Merge(who, a, b) => {
                let e = &mut people[*who];
                let grid = e.table_at(table(e)).unwrap();
                let spot = |s: &[u8; 2]| (s[0] as usize % grid.rows.len().max(1), s[1] as usize % grid.width.max(1));
                let ((r0, c0), (r1, c1)) = (spot(a), spot(b));
                let (rows, cols) = ((r0.min(r1), r0.max(r1)), (c0.min(c1), c0.max(c1)));
                e.table_merge_cells(grid.open, rows.0, cols.0, rows.1, cols.1, author(*who), time);
            }
            Act::Split(who, cell) => {
                let e = &mut people[*who];
                let grid = e.table_at(table(e)).unwrap();
                let cell = &grid.cells[*cell as usize % grid.cells.len()];
                e.table_split_cell(grid.open, cell.row, cell.col, author(*who), time);
            }
            Act::Undo(who) => {
                if people[*who].undo().is_some() && *who == 0 {
                    undone.extend(stand.pop());
                }
            }
            Act::Redo(who) => {
                if people[*who].redo().is_some() && *who == 0 {
                    stand.extend(undone.pop());
                }
            }
            Act::Sync(who) => sync(&mut people[*who], &mut server),
        }
    }
    // Who hears of an undo may have to put a table right, which the others are to
    // hear of then. That has to come to an end.
    let mut rounds = 0;
    while rounds < 2 || people.iter().any(|e| e.collab_version() < server.version()) {
        people.iter_mut().for_each(|e| sync(e, &mut server));
        rounds += 1;
        assert!(rounds < 6, "there is no end to it");
    }
    for e in &people {
        assert_eq!(page(e), page(&people[0]));
        assert_eq!(e.doc_hash(), people[0].doc_hash());
        assert!(e.check_invariants() && e.tables_valid(), "{}", page(e));
    }
    let of = |look: Look, c: char| stand.iter().rev().find(|s| s.0 == look && s.1.contains(c));
    let mut want: Vec<_> = CELLS
        .concat()
        .chars()
        .map(|c| {
            let align = of(Look::Align, c).map(|s| if s.2.parse::<usize>().unwrap() % 2 == 0 { "center" } else { "right" });
            (c, of(Look::Comment, c).map(|s| s.2.clone()), of(Look::Bold, c).is_some(), align.map(String::from))
        })
        .collect();
    want.sort();
    assert_eq!(looks(&people[0]), want, "{}", page(&people[0]));
}

/// The third person has yet to send the comment when both merges come in, the
/// second of which gathers text out of the cell the first one made.
#[test]
fn a_comment_stays_when_two_people_merge_its_cell_with_others() {
    looks_stay(&[
        Act::Merge(1, [1, 1], [0, 0]),
        Act::Merge(2, [0, 2], [0, 1]),
        Act::Style(Look::Comment, 3, 0),
        Act::Sync(2),
        Act::Sync(1),
    ]);
}

/// Two cells of a row were merged into others, and both merges are undone. If the
/// cells come back in the wrong order, text is moved between them to put that
/// right, and the alignment of one is lost on the way.
#[test]
fn cells_that_two_people_merged_away_come_back_in_their_order() {
    looks_stay(&[
        Act::Merge(2, [1, 1], [0, 1]),
        Act::Sync(2),
        Act::Undo(2),
        Act::Merge(1, [0, 0], [1, 0]),
        Act::Style(Look::Align, 3, 0),
        Act::Sync(2),
        Act::Sync(1),
        Act::Undo(1),
    ]);
    // The first merge is undone before its author hears of the second.
    looks_stay(&[
        Act::Merge(1, [0, 0], [1, 0]),
        Act::Sync(1),
        Act::Sync(2),
        Act::Style(Look::Align, 3, 0),
        Act::Undo(1),
        Act::Merge(2, [0, 1], [0, 0]),
        Act::Sync(1),
        Act::Sync(2),
        Act::Undo(2),
    ]);
}

/// The third person has merged the same cells, and hears of the comment, the merge
/// and the undo at once.
#[test]
fn an_undone_comment_is_gone_when_two_people_merge_the_same_cells() {
    looks_stay(&[
        Act::Merge(2, [0, 0], [0, 1]),
        Act::Merge(1, [0, 1], [0, 0]),
        Act::Style(Look::Comment, 1, 0),
        Act::Sync(0),
        Act::Undo(0),
        Act::Sync(1),
    ]);
}

/// A redo moves the text again, and an undo moves it back, as it looks by then.
#[test]
fn a_comment_stays_when_a_merge_of_its_cell_is_undone_or_redone() {
    let merge = Act::Merge(2, [0, 0], [0, 1]);
    for look in [Look::Comment, Look::Bold, Look::Align] {
        let style = Act::Style(look, 1, 0);
        // Whether the server has the merge before the undo, and that before the
        // comment.
        for sent in 0..4 {
            let mut acts = vec![merge.clone()];
            acts.extend((sent & 1 > 0).then_some(Act::Sync(2)));
            acts.push(Act::Undo(2));
            acts.extend((sent & 2 > 0).then_some(Act::Sync(2)));
            acts.extend([style.clone(), Act::Sync(0), Act::Sync(2), Act::Redo(2)]);
            for undone in [false, true] {
                let mut acts = acts.clone();
                acts.extend(undone.then_some(Act::Undo(2)));
                println!("{acts:?}");
                looks_stay(&acts);
            }
        }
        let undo = [Act::Sync(0), Act::Sync(2), Act::Undo(2), Act::Redo(2), Act::Undo(2)];
        for upto in 3..=undo.len() {
            let before = [merge.clone(), Act::Sync(2), Act::Sync(0), style.clone()];
            let acts: Vec<Act> = before.into_iter().chain(undo[..upto].iter().cloned()).collect();
            println!("{acts:?}");
            looks_stay(&acts);
        }
    }
}

proptest! {
    #[test]
    fn what_text_looks_like_goes_where_it_is_moved(acts in prop::collection::vec(act(), 1..24)) {
        looks_stay(&acts);
    }
}
