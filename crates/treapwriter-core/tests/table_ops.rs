//! Native table ops: shape, content and marks kept, one exact undo step,
//! and valid tables under concurrent structural ops.

use treapwriter_core::block::{BlockKind, PARAGRAPH, TABLE};
use treapwriter_core::marks::Marks;
use treapwriter_core::{AuthorId, BlockData, CollabServer, Editor, TableGrid};

const A: AuthorId = 1;

/// "x", then a `rows` x `cols` table whose cell (r, c) reads `"{r}{c}"`.
fn table(rows: usize, cols: usize) -> (Editor, usize) {
    let mut e = Editor::new();
    e.load("x", 7);
    let at = e.len();
    e.insert_table(at, rows, cols, A, 0.0);
    let tpos = at + 1;
    for r in (0..rows).rev() {
        for c in (0..cols).rev() {
            let p = grid(&e, tpos).cell_at(r, c).unwrap().pos;
            e.apply_edit(p, p, &format!("{r}{c}"), A, 0.0, None);
        }
    }
    assert!(e.tables_valid());
    (e, tpos)
}

fn grid(e: &Editor, pos: usize) -> TableGrid {
    e.table_at(pos).expect("a table")
}

/// Cell texts row by row, `None` for a slot covered by a cell anchored
/// elsewhere; a cell's paragraphs are joined by '|'.
fn texts(e: &Editor, tpos: usize) -> Vec<Vec<Option<String>>> {
    let g = grid(e, tpos);
    let mut out = Vec::new();
    for r in 0..g.rows.len() {
        let mut row = Vec::new();
        for c in 0..g.width {
            let cell = g.cell_at(r, c).unwrap();
            if cell.row != r || cell.col != c {
                row.push(None);
                continue;
            }
            let depth = e.blocks(cell.index, cell.index + 1)[0].depth;
            let paras: Vec<String> = e
                .blocks(cell.index + 1, e.block_count())
                .into_iter()
                .take_while(|b| b.pos <= cell.close)
                .filter(|b| b.depth == depth + 1)
                .map(|b| b.text)
                .collect();
            row.push(Some(paras.join("|")));
        }
        out.push(row);
    }
    out
}

fn s(v: &[&[Option<&str>]]) -> Vec<Vec<Option<String>>> {
    v.iter()
        .map(|r| r.iter().map(|c| c.map(str::to_string)).collect())
        .collect()
}

/// One undo press lands on the hash before, one redo on the hash after.
fn assert_one_exact_step(e: &mut Editor, before: u64) {
    let after = e.doc_hash();
    assert!(e.check_invariants() && e.tables_valid());
    e.undo().expect("an undo step");
    assert_eq!(e.doc_hash(), before, "undo is exact");
    assert!(e.check_invariants() && e.tables_valid());
    e.redo().expect("a redo step");
    assert_eq!(e.doc_hash(), after, "redo is exact");
}

#[test]
fn insert_row_above_and_below_keep_the_table_whole() {
    let (mut e, t) = table(2, 2);
    let h = e.doc_hash();
    let caret = grid(&e, t).cell_at(1, 1).unwrap().pos + 1;
    let moved = e.table_insert_row(caret, 0, true, A, 1.0).unwrap();
    assert_eq!(
        texts(&e, t),
        s(&[
            &[Some("00"), Some("01")],
            &[Some(""), Some("")],
            &[Some("10"), Some("11")]
        ])
    );
    // The caret stays on the same character.
    assert_eq!(e.text(moved - 1, moved), "1");
    assert_one_exact_step(&mut e, h);

    let h = e.doc_hash();
    e.table_insert_row(t, 0, false, A, 2.0).unwrap();
    assert_eq!(
        texts(&e, t)[0],
        vec![Some(String::new()), Some(String::new())]
    );
    assert_eq!(texts(&e, t).len(), 4);
    assert_one_exact_step(&mut e, h);
}

#[test]
fn rows_inserted_at_once_are_those_inserted_one_by_one() {
    // Between the rows of a merged cell, at either end, and past the last.
    for (index, below) in [(0, false), (0, true), (1, true), (2, true), (9, true)] {
        let start = || {
            let (mut e, t) = table(3, 3);
            e.table_merge_cells(t, 0, 1, 1, 2, A, 0.0);
            let caret = grid(&e, t).cell_at(2, 0).unwrap().pos + 1;
            (e, t, caret)
        };
        let (mut e, t, caret) = start();
        let before = e.doc_hash();
        let at = e.table_insert_rows(caret, index, below, 4, A, 1.0);
        let (mut slow, _, mut p) = start();
        for _ in 0..4 {
            p = slow.table_insert_row(p, index, below, A, 1.0).unwrap();
        }
        assert_eq!(texts(&e, t), texts(&slow, t), "{index} {below}");
        assert_eq!(e.doc_hash(), slow.doc_hash(), "{index} {below}");
        assert_eq!(at, Some(p), "{index} {below}");
        assert_one_exact_step(&mut e, before);
    }
    let (mut e, t) = table(1, 1);
    assert_eq!(e.table_insert_rows(t, 0, true, 0, A, 1.0), None);
}

/// A 6 x 4 table with merged cells that touch, hold text and reach the edges.
fn merged_table() -> (Editor, usize) {
    let (mut e, t) = table(6, 4);
    for [r0, c0, r1, c1] in MERGED {
        e.table_merge_cells(t, r0, c0, r1, c1, A, 0.0);
    }
    (e, t)
}

const MERGED: [[usize; 4]; 5] = [[0, 0, 1, 0], [0, 1, 2, 2], [2, 3, 5, 3], [3, 0, 3, 1], [4, 1, 5, 2]];

#[test]
fn rows_deleted_at_once_are_those_deleted_one_by_one() {
    for first in 0..6 {
        for last in first..6 {
            let (mut e, t) = merged_table();
            let (mut slow, _) = merged_table();
            let before = e.doc_hash();
            e.table_delete_rows(t, first, last, A, 1.0).unwrap();
            for r in (first..=last).rev() {
                slow.table_delete_row(t, r, A, 1.0).unwrap();
            }
            assert_eq!(e.doc_hash(), slow.doc_hash(), "{first} to {last}");
            if last - first < 5 {
                assert_eq!(texts(&e, t), texts(&slow, t), "{first} to {last}");
            }
            assert_one_exact_step(&mut e, before);
        }
    }
}

#[test]
fn cells_merged_and_split_at_once_are_those_done_one_by_one() {
    let (slow, t) = merged_table();
    let (mut e, _) = table(6, 4);
    let before = e.doc_hash();
    e.table_merge_rects(t, &MERGED, A, 0.0).unwrap();
    assert_eq!(texts(&e, t), texts(&slow, t));
    assert_eq!(e.doc_hash(), slow.doc_hash());
    assert_one_exact_step(&mut e, before);

    // What takes in a cell of one before it, and what is one cell already.
    let (mut odd, _) = table(3, 3);
    odd.table_merge_rects(t, &[[0, 0, 1, 1], [1, 1, 2, 2], [2, 0, 2, 0]], A, 0.0).unwrap();
    assert_eq!(grid(&odd, t).cells.iter().filter(|c| c.rowspan * c.colspan > 1).count(), 1);
    assert_eq!(odd.table_merge_rects(t, &[[2, 0, 2, 0]], A, 0.0), None);

    for area in [[0, 0, 5, 3], [0, 0, 0, 0], [2, 2, 3, 3], [5, 0, 5, 0]] {
        let (mut e, t) = merged_table();
        let (mut slow, _) = merged_table();
        let before = e.doc_hash();
        let [r0, c0, r1, c1] = area;
        let split = e.table_split_cells(t, r0, c0, r1, c1, A, 1.0);
        let mut any = false;
        while let Some((r, c)) = grid(&slow, t)
            .cells
            .iter()
            .filter(|c| c.rowspan * c.colspan > 1)
            .find(|c| c.row <= r1 && c.row + c.rowspan > r0 && c.col <= c1 && c.col + c.colspan > c0)
            .map(|c| (c.row, c.col))
        {
            slow.table_split_cell(t, r, c, A, 1.0).unwrap();
            any = true;
        }
        assert_eq!(split, any, "{area:?}");
        assert_eq!(texts(&e, t), texts(&slow, t), "{area:?}");
        assert_eq!(e.doc_hash(), slow.doc_hash(), "{area:?}");
        if any {
            assert_one_exact_step(&mut e, before);
        }
    }
}

/// A document that cannot be saved is lost.
#[test]
fn a_cell_over_more_than_a_thousand_rows_is_saved() {
    let mut e = Editor::new();
    e.insert_table(0, 1500, 2, A, 0.0);
    e.table_merge_cells(1, 0, 0, 1200, 0, A, 0.0).unwrap();
    let saved = e.snapshot().unwrap();
    let mut back = Editor::new();
    back.load_snapshot(&saved).unwrap();
    assert_eq!(back.doc_hash(), e.doc_hash());
    assert_eq!(grid(&back, 1).cells[0].rowspan, 1201);
}

#[test]
fn insert_column_left_and_right() {
    let (mut e, t) = table(2, 2);
    let h = e.doc_hash();
    e.table_insert_column(t, 0, true, A, 1.0).unwrap();
    assert_eq!(
        texts(&e, t),
        s(&[
            &[Some("00"), Some(""), Some("01")],
            &[Some("10"), Some(""), Some("11")]
        ])
    );
    assert_one_exact_step(&mut e, h);
    let h = e.doc_hash();
    e.table_insert_column(t, 0, false, A, 2.0).unwrap();
    assert_eq!(grid(&e, t).width, 4);
    assert_eq!(texts(&e, t)[1][1].as_deref(), Some("10"));
    assert_one_exact_step(&mut e, h);
}

#[test]
fn delete_row_and_column_and_the_last_one_takes_the_table() {
    let (mut e, t) = table(3, 3);
    let h = e.doc_hash();
    let caret = e.table_delete_row(t, 1, A, 1.0).unwrap();
    assert_eq!(
        texts(&e, t),
        s(&[
            &[Some("00"), Some("01"), Some("02")],
            &[Some("20"), Some("21"), Some("22")]
        ])
    );
    assert_eq!(e.text(caret, caret + 2), "20");
    assert_one_exact_step(&mut e, h);

    let h = e.doc_hash();
    e.table_delete_column(t, 2, A, 2.0).unwrap();
    assert_eq!(
        texts(&e, t),
        s(&[&[Some("00"), Some("01")], &[Some("20"), Some("21")]])
    );
    assert_one_exact_step(&mut e, h);

    let (mut e, t) = table(1, 2);
    let h = e.doc_hash();
    let caret = e.table_delete_row(t, 0, A, 1.0).unwrap();
    assert!(e.table_at(t).is_none());
    assert_eq!(e.text_content(0, e.len()), "x");
    assert_eq!(caret, 2, "the end of the paragraph before");
    assert_one_exact_step(&mut e, h);
}

#[test]
fn row_and_column_ops_keep_cell_marks_authors_and_kinds() {
    let (mut e, t) = table(2, 2);
    let c = grid(&e, t).cell_at(1, 1).unwrap().clone();
    e.toggle_mark(c.pos, c.pos + 2, Marks::BOLD, true, A, 1.0);
    e.set_mark_attr(c.pos, c.pos + 1, "link", Some("https://a.example"), A, 1.0);
    e.set_block_kind(c.pos, c.pos, treapwriter_core::block::H2, A, 1.0);
    let styled = |e: &Editor| {
        let c = grid(e, t)
            .cell_at(grid(e, t).rows.len() - 1, grid(e, t).width - 1)
            .unwrap()
            .clone();
        e.blocks(c.index + 1, c.index + 2).remove(0)
    };
    let before = styled(&e);
    assert_eq!(before.kind, treapwriter_core::block::H2);
    e.table_insert_row(t, 0, true, 2, 2.0);
    e.table_insert_column(t, 0, true, 2, 3.0);
    e.table_delete_row(t, 1, 2, 4.0);
    e.table_delete_column(t, 1, 2, 5.0);
    let after = styled(&e);
    assert_eq!(after.text, "11");
    assert_eq!(after.kind, before.kind);
    assert_eq!(after.spans, before.spans, "marks and authors survive");
    assert_eq!(after.span_attrs, before.span_attrs);
}

#[test]
fn merge_concatenates_content_like_google_docs_and_split_undoes_the_shape() {
    let (mut e, t) = table(2, 3);
    // Make (0, 1) blank and bold part of (1, 0).
    let blank = grid(&e, t).cell_at(0, 1).unwrap().pos;
    e.apply_edit(blank, blank + 2, "", A, 1.0, None);
    // Retype (1, 0) as another author, half of it italic.
    let c10 = grid(&e, t).cell_at(1, 0).unwrap().pos;
    e.apply_edit(c10, c10 + 2, "10", 3, 1.0, None);
    e.toggle_mark(c10, c10 + 1, Marks::ITALIC, true, 3, 1.0);
    let h = e.doc_hash();

    let end = e.table_merge_cells(t, 0, 0, 1, 1, A, 2.0).unwrap();
    let g = grid(&e, t);
    let anchor = g.cell_at(1, 1).unwrap();
    assert_eq!(
        (anchor.row, anchor.col, anchor.rowspan, anchor.colspan),
        (0, 0, 2, 2)
    );
    assert_eq!(g.width, 3);
    assert_eq!(
        texts(&e, t),
        s(&[
            &[Some("00|10|11"), None, Some("02")],
            &[None, None, Some("12")]
        ])
    );
    assert_eq!(
        e.text(end - 2, end),
        "11",
        "caret at the end of the merged text"
    );
    // The moved text keeps its marks and authors.
    let p10 = e.blocks(anchor.index + 2, anchor.index + 3).remove(0);
    assert_eq!(p10.text, "10");
    assert_eq!(p10.spans, vec![(1, 3, Marks::ITALIC), (1, 3, 0)]);
    let attrs = &e.blocks(anchor.index, anchor.index + 1)[0].attrs;
    assert_eq!(attrs.get("colspan").map(String::as_str), Some("2"));
    assert_eq!(attrs.get("rowspan").map(String::as_str), Some("2"));
    assert_one_exact_step(&mut e, h);

    let h = e.doc_hash();
    e.table_split_cell(t, 1, 1, A, 3.0).unwrap();
    assert_eq!(
        texts(&e, t),
        s(&[
            &[Some("00|10|11"), Some(""), Some("02")],
            &[Some(""), Some(""), Some("12")]
        ])
    );
    assert_one_exact_step(&mut e, h);

    // Or in the slot that is asked for, as it was.
    for to in [(0, 1), (1, 0), (1, 1), (9, 9)] {
        e.undo().unwrap();
        let h = e.doc_hash();
        let caret = e.table_split_cell_to(t, (0, 0), to, A, 3.0).unwrap();
        let mut want = [vec![Some(""), Some(""), Some("02")], vec![Some(""), Some(""), Some("12")]];
        let (r, c) = (to.0.min(1), to.1.min(1));
        want[r][c] = Some("00|10|11");
        let want: Vec<&[Option<&str>]> = want.iter().map(Vec::as_slice).collect();
        assert_eq!(texts(&e, t), s(&want), "{to:?}");
        let g = grid(&e, t);
        let cell = g.cell_at(r, c).unwrap();
        assert_eq!(caret, cell.pos, "{to:?}");
        assert_eq!(e.blocks(cell.index + 2, cell.index + 3)[0].spans, vec![(1, 3, Marks::ITALIC), (1, 3, 0)]);
        assert!(e.tables_valid());
        assert_one_exact_step(&mut e, h);
    }
}

#[test]
fn a_blank_anchor_takes_the_others_content_without_a_leading_empty_line() {
    let (mut e, t) = table(1, 2);
    let p = grid(&e, t).cell_at(0, 0).unwrap().pos;
    e.apply_edit(p, p + 2, "", A, 1.0, None);
    e.table_merge_cells(t, 0, 0, 0, 1, A, 2.0).unwrap();
    assert_eq!(texts(&e, t), s(&[&[Some("01"), None]]));
    assert!(
        e.table_merge_cells(t, 0, 0, 0, 1, A, 3.0).is_none(),
        "one cell"
    );
}

#[test]
fn spans_grow_and_move_with_row_and_column_ops() {
    let (mut e, t) = table(3, 3);
    e.table_merge_cells(t, 0, 0, 1, 1, A, 1.0).unwrap();
    // A row inserted between the merged rows extends the merge.
    let h = e.doc_hash();
    e.table_insert_row(t, 0, true, A, 2.0).unwrap();
    let a = grid(&e, t).cell_at(0, 0).unwrap().clone();
    assert_eq!((a.rowspan, a.colspan), (3, 2));
    assert_eq!(texts(&e, t)[1], vec![None, None, Some(String::new())]);
    assert_one_exact_step(&mut e, h);
    // A column inserted inside it widens it.
    e.table_insert_column(t, 0, true, A, 3.0).unwrap();
    let a = grid(&e, t).cell_at(0, 0).unwrap().clone();
    assert_eq!((a.rowspan, a.colspan), (3, 3));
    // Deleting the merge's top row moves it, content and all, down a row.
    let h = e.doc_hash();
    e.table_delete_row(t, 0, A, 4.0).unwrap();
    let a = grid(&e, t).cell_at(0, 0).unwrap().clone();
    assert_eq!((a.rowspan, a.colspan), (2, 3));
    assert_eq!(texts(&e, t)[0][0].as_deref(), Some("00|01|10|11"));
    assert_one_exact_step(&mut e, h);
    // Deleting a column it spans narrows it.
    e.table_delete_column(t, 1, A, 5.0).unwrap();
    let a = grid(&e, t).cell_at(0, 0).unwrap().clone();
    assert_eq!((a.rowspan, a.colspan), (2, 2));
    assert!(e.tables_valid());
}

#[test]
fn header_row_and_column_widths_are_table_attributes() {
    let (mut e, t) = table(2, 2);
    assert!(e.table_set_header_row(t, true, A, 1.0));
    assert!(!e.table_set_header_row(t, true, A, 1.0));
    assert!(e.table_set_column_widths(t, &[120, 80], A, 2.0));
    let attrs = grid(&e, t).attrs;
    assert_eq!(attrs.get("headerrow").map(String::as_str), Some("true"));
    assert_eq!(attrs.get("colwidths").map(String::as_str), Some("120,80"));
    e.table_insert_column(t, 0, true, A, 3.0);
    assert_eq!(
        grid(&e, t).attrs.get("colwidths").map(String::as_str),
        Some("120,120,80")
    );
    e.table_delete_column(t, 0, A, 4.0);
    assert_eq!(
        grid(&e, t).attrs.get("colwidths").map(String::as_str),
        Some("120,80")
    );
    e.undo();
    e.undo();
    e.undo();
    assert!(!grid(&e, t).attrs.contains_key("colwidths"));
    assert!(e.table_set_header_row(t, false, A, 5.0));
    assert!(!grid(&e, t).attrs.contains_key("headerrow"));
}

#[test]
fn deleting_a_table_leaves_somewhere_for_the_caret() {
    let mut e = Editor::new();
    e.load("", 1);
    e.insert_table(0, 2, 2, A, 0.0);
    // `load("")` keeps an empty paragraph; drop it so the table is alone.
    let t = e
        .blocks(0, e.block_count())
        .iter()
        .position(|b| b.kind == TABLE)
        .unwrap();
    let tpos = e.blocks(t, t + 1)[0].pos;
    let h = e.doc_hash();
    let caret = e.table_delete(tpos, A, 1.0).unwrap();
    assert!(e.table_at(tpos).is_none());
    assert!(e.check_invariants());
    assert_eq!(e.block_kind(e.block_at(caret)), PARAGRAPH);
    assert_one_exact_step(&mut e, h);

    let (mut e, t) = table(1, 1);
    let end = e.len();
    e.apply_edit(end, end, "", A, 1.0, None);
    let caret = e.table_delete(t, A, 2.0).unwrap();
    assert_eq!(caret, 2, "end of the paragraph before");
}

#[test]
fn a_local_edit_that_takes_a_whole_cell_leaves_a_valid_table() {
    let (mut e, t) = table(2, 2);
    let c = grid(&e, t).cell_at(0, 0).unwrap().clone();
    let h = e.doc_hash();
    e.apply_edit(c.open, c.close + 1, "", A, 1.0, None);
    assert!(e.tables_valid(), "the short row gets an empty cell back");
    assert_eq!(
        texts(&e, t)[0],
        vec![Some("01".into()), Some(String::new())]
    );
    assert_one_exact_step(&mut e, h);
}

fn sync(c: &mut Editor, server: &mut CollabServer, author: AuthorId) {
    for _ in 0..8 {
        for batch in server.changes_since(c.collab_version()) {
            let own = batch.author == author;
            c.try_collab_receive(batch, own, &[]).unwrap();
        }
        match c.collab_sendable() {
            None => return,
            Some(s) => {
                let _ = server.try_receive(s.version, s.batch);
            }
        }
    }
}

fn pair() -> (Editor, Editor, CollabServer, usize) {
    let (mut a, t) = table(2, 2);
    let mut server = CollabServer::new();
    sync(&mut a, &mut server, A);
    let mut b = Editor::new();
    b.load("x", 7);
    for batch in server.changes_since(0) {
        b.try_collab_receive(batch, false, &[]).unwrap();
    }
    assert_eq!(a.doc_hash(), b.doc_hash());
    (a, b, server, t)
}

#[test]
fn concurrent_row_and_column_inserts_converge_on_a_valid_table() {
    let (mut a, mut b, mut server, t) = pair();
    a.table_insert_column(t, 1, true, A, 1.0).unwrap();
    b.table_insert_row(t, 1, true, 2, 1.0).unwrap();
    sync(&mut a, &mut server, A);
    sync(&mut b, &mut server, 2);
    sync(&mut a, &mut server, A);
    assert_eq!(a.doc_hash(), b.doc_hash());
    assert!(a.tables_valid() && b.tables_valid() && a.check_invariants());
    let g = grid(&a, t);
    assert_eq!((g.rows.len(), g.width), (3, 3));
}

#[test]
fn concurrent_row_delete_and_typing_in_it_keep_the_typing() {
    let (mut a, mut b, mut server, t) = pair();
    a.table_delete_row(t, 0, A, 1.0).unwrap();
    let p = grid(&b, t).cell_at(0, 1).unwrap().pos;
    b.apply_edit(p, p, "typed", 2, 1.0, None);
    sync(&mut a, &mut server, A);
    sync(&mut b, &mut server, 2);
    sync(&mut a, &mut server, A);
    assert_eq!(a.doc_hash(), b.doc_hash());
    assert!(a.tables_valid() && a.check_invariants());
    assert!(a.text_content(0, a.len()).contains("typed"));
    // The typed text keeps a row of its own where the deleted one was.
    assert_eq!(texts(&a, t)[0], vec![Some("typed".into()), Some(String::new())]);
    assert_eq!(grid(&a, t).rows.len(), 2);
}

#[test]
fn concurrent_merge_and_column_delete_converge_on_a_valid_table() {
    let (mut a, mut b, mut server, t) = pair();
    a.table_merge_cells(t, 0, 0, 1, 0, A, 1.0).unwrap();
    b.table_delete_column(t, 0, 2, 1.0).unwrap();
    sync(&mut b, &mut server, 2);
    sync(&mut a, &mut server, A);
    sync(&mut b, &mut server, 2);
    assert_eq!(a.doc_hash(), b.doc_hash());
    assert!(a.tables_valid() && a.check_invariants());
}

#[test]
fn deleting_cells_takes_the_columns_they_are_in() {
    let (mut e, t) = table(3, 4);
    e.table_set_column_widths(t, &[10, 20, 30, 40], A, 1.0);
    // 00 and 01 merge, so the merged cell narrows when column 1 goes.
    e.table_merge_cells(t, 0, 0, 0, 1, A, 1.0).unwrap();
    let g = grid(&e, t);
    let opens = [g.cell_at(1, 1).unwrap().open, g.cell_at(1, 3).unwrap().open];
    let h = e.doc_hash();
    let caret = e.table_delete_cells(g.cell_at(2, 2).unwrap().pos, &opens, A, 2.0).unwrap();
    let left = s(&[
        &[Some("00|01"), Some("02")],
        &[Some("10"), Some("12")],
        &[Some("20"), Some("22")],
    ]);
    assert_eq!(texts(&e, t), left);
    assert_eq!(grid(&e, t).attrs["colwidths"], "10,30");
    assert_eq!(caret, grid(&e, t).cell_at(2, 1).unwrap().pos, "the caret stays in its cell");
    assert_one_exact_step(&mut e, h);
    // Nothing opens there, so nothing goes, not even an undo step.
    let h = e.doc_hash();
    assert_eq!(e.table_delete_cells(t, &[0], A, 3.0), None);
    assert_eq!(e.doc_hash(), h);
    let g = grid(&e, t);
    let all: Vec<usize> = g.cells.iter().map(|c| c.open).collect();
    e.table_delete_cells(t, &all, A, 4.0).unwrap();
    assert!(e.table_at(t).is_none(), "every column takes the table");
    assert_one_exact_step(&mut e, h);
}

#[test]
fn a_column_goes_from_a_row_put_in_while_it_was_new_without_taking_text_there() {
    let (mut a, mut b, mut server, t) = pair();
    let width = grid(&a, t).width;
    let before = texts(&a, t);
    a.table_insert_column(t, 0, false, A, 1.0).unwrap();
    b.table_insert_row(t, 0, false, 2, 1.0).unwrap();
    for c in (0..width).rev() {
        let p = grid(&b, t).cell_at(0, c).unwrap().pos;
        b.apply_edit(p, p, &format!("new{c}"), 2, 1.0, None);
    }
    sync(&mut b, &mut server, 2);
    sync(&mut a, &mut server, A);
    sync(&mut b, &mut server, 2);
    // The new row has a cell for the new column at its end.
    let g = grid(&a, t);
    assert_eq!(g.width, width + 1);
    let opens: Vec<usize> = (1..g.rows.len()).map(|r| g.cell_at(r, 0).unwrap().open).collect();
    a.table_delete_cells(t, &opens, A, 2.0).unwrap();
    let now = texts(&a, t);
    assert_eq!(now[0], (0..width).map(|c| Some(format!("new{c}"))).collect::<Vec<_>>());
    assert_eq!(now[1..], before[..]);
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

/// Position of `needle` in the raw text, plus `off`.
fn at(e: &Editor, needle: &str, off: usize) -> usize {
    let raw = e.text(0, e.len());
    let byte = raw.find(needle).unwrap_or_else(|| panic!("no {needle:?} in {}", dump(e)));
    raw[..byte].encode_utf16().count() + off
}

/// Two editors loaded with `text` and one server.
fn peers(text: &str) -> (Editor, Editor, CollabServer) {
    let (mut a, mut b) = (Editor::new(), Editor::new());
    a.load(text, 7);
    b.load(text, 7);
    (a, b, CollabServer::new())
}

/// `a` reaches the server first, so `b` is the one that rebases and repairs.
fn settle(a: &mut Editor, b: &mut Editor, server: &mut CollabServer) {
    for _ in 0..3 {
        sync(a, server, A);
        sync(b, server, 2);
    }
    assert_eq!(dump(a), dump(b));
    assert_eq!(a.doc_hash(), b.doc_hash());
    assert!(a.check_invariants() && a.tables_valid(), "{}", dump(a));
}

const TABLE_2X2: &str = "(11:(12:(13:(0:00))(13:(0:01)))(12:(13:(0:10))(13:(0:11))))";

#[test]
fn text_typed_into_a_row_a_peer_deleted_keeps_a_row_of_its_own() {
    for typist_first in [false, true] {
        let (mut a, mut b, mut server, t) = pair();
        assert_eq!(dump(&a), format!("(0:x){TABLE_2X2}"));
        a.table_delete_row(t, 0, A, 1.0).unwrap();
        let p = at(&b, "01", 2);
        b.apply_edit(p, p, "typed", 2, 1.0, None);
        if typist_first {
            sync(&mut b, &mut server, 2);
        }
        settle(&mut a, &mut b, &mut server);
        // Straight in the TABLE nothing would draw it. A cell around it,
        // where it is, keeps the typist's caret in it.
        let typed = "(12:(13:(0:typed))(13:(0:)))";
        assert_eq!(dump(&a), format!("(0:x)(11:{typed}(12:(13:(0:10))(13:(0:11))))"));
        // More of the same typing lands in the same paragraph.
        let p = at(&b, "typed", 5);
        b.apply_edit(p, p, "!", 2, 2.0, None);
        settle(&mut a, &mut b, &mut server);
        assert!(dump(&a).contains("(0:typed!)"), "{}", dump(&a));
        // The typist can still take all of it back.
        b.undo().unwrap();
        b.undo().unwrap();
        settle(&mut a, &mut b, &mut server);
        assert!(!a.text_content(0, a.len()).contains("typed"), "{}", dump(&a));
    }
}

/// The deleter comes back online to the typing one keystroke at a time and
/// rebases over each: the word must stay one word, in order.
#[test]
fn typing_that_reaches_a_row_deleter_in_several_batches_stays_together() {
    let (mut a, mut b, mut server, t) = pair();
    a.table_delete_row(t, 0, A, 1.0).unwrap();
    let mut p = at(&b, "00", 2);
    for (i, ch) in ["t", "y", "p", "e", "d"].into_iter().enumerate() {
        b.apply_edit(p, p, ch, 2, 1.0 + i as f64, None);
        p += 1;
        sync(&mut b, &mut server, 2);
    }
    settle(&mut a, &mut b, &mut server);
    assert_eq!(
        dump(&a),
        "(0:x)(11:(12:(13:(0:typed))(13:(0:)))(12:(13:(0:10))(13:(0:11))))"
    );
}

#[test]
fn text_typed_into_a_column_a_peer_deleted_keeps_a_cell_of_its_own() {
    let (mut a, mut b, mut server, t) = pair();
    a.table_delete_column(t, 0, A, 1.0).unwrap();
    let p = at(&b, "10", 1);
    b.apply_edit(p, p, "typed", 2, 1.0, None);
    settle(&mut a, &mut b, &mut server);
    // The other row gets an empty cell so the grid stays whole.
    assert_eq!(
        dump(&a),
        "(0:x)(11:(12:(13:(0:01))(13:(0:)))(12:(13:(0:typed))(13:(0:11))))"
    );
}

/// The row or cell that is kept for suggested text is there for that suggestion
/// alone. Unmarked, it would stay behind empty once the text is rejected.
#[test]
fn a_row_or_cell_kept_for_suggested_text_is_part_of_that_suggestion() {
    let v = "s1:2:0";
    for typist_first in [false, true] {
        for row in [true, false] {
            for suggested in [true, false] {
                let (mut a, mut b, mut server, t) = pair();
                if row {
                    a.table_delete_row(t, 0, A, 1.0).unwrap();
                } else {
                    a.table_delete_column(t, 0, A, 1.0).unwrap();
                }
                let p = at(&b, "00", 2);
                b.apply_edit(p, p, "typed", 2, 1.0, None);
                if suggested {
                    b.set_mark_attr(p, p + 5, "ins", Some(v), 2, 1.0);
                }
                if typist_first {
                    sync(&mut b, &mut server, 2);
                }
                settle(&mut a, &mut b, &mut server);
                let grid = a.table_at(at(&a, "typed", 0)).unwrap();
                let first = a.block_at(grid.rows[0].open);
                let ins = |block: usize| a.block_attrs(block).get("ins").cloned();
                let want = suggested.then(|| v.to_string());
                assert_eq!(ins(if row { first } else { first + 1 }), want, "{}", dump(&a));
                assert_eq!(ins(if row { first + 1 } else { first }), None, "{}", dump(&a));
            }
        }
    }
}

/// A cell kept for typed text makes its row longer. That the merged cell beside
/// it could be narrower instead must not split what people merged, now or when
/// the table is next looked at.
#[test]
fn a_cell_kept_for_text_leaves_a_merged_cell_beside_it_whole() {
    let (mut a, mut b, mut server, t) = pair();
    a.table_insert_column(t, 0, false, A, 1.0).unwrap();
    let t = a.table_at(t).unwrap().cells[1].pos;
    a.table_merge_cells(t, 0, 1, 0, 2, A, 1.0).unwrap();
    settle(&mut a, &mut b, &mut server);
    let new = b.table_at(at(&b, "00", 0)).unwrap().cells[0].pos;
    a.table_delete_column(new, 0, A, 2.0).unwrap();
    b.apply_edit(new, new, "typed", 2, 2.0, None);
    settle(&mut a, &mut b, &mut server);
    let spans = |e: &Editor| -> Vec<(usize, usize)> {
        let g = e.table_at(at(e, "typed", 0)).unwrap();
        g.cells.iter().map(|c| (c.row, c.colspan)).collect()
    };
    let whole = vec![(0, 1), (0, 2), (1, 1), (1, 1), (1, 1)];
    assert_eq!(spans(&a), whole, "{}", dump(&a));
    // Both edit the table again, which has one of them repair it afresh.
    let (p, q) = (at(&a, "10", 0), at(&b, "11", 0));
    a.table_insert_row(p, 1, true, A, 3.0).unwrap();
    b.apply_edit(q, q, "z", 2, 3.0, None);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(spans(&a)[..5], whole[..], "{}", dump(&a));
}

#[test]
fn a_merge_into_a_cell_a_peer_deleted_keeps_the_merged_text_in_a_cell() {
    let (mut a, mut b, mut server, t) = pair();
    a.table_merge_cells(t, 0, 0, 1, 1, A, 1.0).unwrap();
    b.table_delete_row(t, 0, 2, 1.0).unwrap();
    settle(&mut a, &mut b, &mut server);
    // Row 0 took the anchor with it; the paragraphs the merge moved into
    // it get a cell of their own in its place.
    assert_eq!(
        dump(&a),
        "(0:x)(11:(12:(13:(0:01)(0:10)(0:11)))(12:(13:(0:))))"
    );

    let (mut a, mut b, mut server, t) = pair();
    a.table_merge_cells(t, 0, 0, 0, 1, A, 1.0).unwrap();
    b.table_delete_column(t, 0, 2, 1.0).unwrap();
    settle(&mut a, &mut b, &mut server);
    assert!(a.text_content(0, a.len()).contains("01"), "{}", dump(&a));
}

#[test]
fn a_table_inserted_where_a_peer_joined_two_paragraphs_lands_after_the_first() {
    for joiner_first in [false, true] {
        let (mut a, mut b, mut server) = peers("abc\n\ndef");
        // On the empty paragraph: before its open token.
        let empty = at(&a, "abc", 4);
        a.insert_table(empty, 1, 2, A, 1.0);
        // Backspace in the empty paragraph joins it to "abc".
        b.apply_edit(empty - 1, empty + 1, "", 2, 1.0, None);
        if joiner_first {
            sync(&mut b, &mut server, 2);
        }
        settle(&mut a, &mut b, &mut server);
        // Inside "abc" the table would hide the paragraph's text.
        assert_eq!(dump(&a), "(0:abc)(11:(12:(13:(0:))(13:(0:))))(0:def)");
        assert_eq!(a.blocks(0, 1)[0].text, "abc");
    }

    // Text on both sides: the paragraph ends before the table and the rest
    // gets a block of its own.
    let (mut a, mut b, mut server) = peers("abc\ndef");
    let second = at(&a, "def", 0) - 1;
    a.insert_table(second, 1, 1, A, 1.0);
    b.apply_edit(second - 1, second + 1, "", 2, 1.0, None);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(dump(&a), "(0:abc)(11:(12:(13:(0:))))(0:def)");
}

#[test]
fn enter_in_a_cell_whose_row_a_peer_deleted_keeps_the_other_rows() {
    for enter_first in [false, true] {
        let (mut a, mut b, mut server, t) = pair();
        a.table_delete_row(t, 0, A, 1.0).unwrap();
        let p = at(&b, "00", 1);
        b.apply_edit(p, p, "\n", 2, 1.0, None);
        if enter_first {
            sync(&mut b, &mut server, 2);
        }
        settle(&mut a, &mut b, &mut server);
        // The break's close and open must not end the TABLE early and
        // swallow row 1.
        assert_eq!(dump(&a), "(0:x)(11:(12:(13:(0:10))(13:(0:11))))");
        b.undo();
        a.undo();
        settle(&mut a, &mut b, &mut server);
        assert_eq!(dump(&a), format!("(0:x){TABLE_2X2}"));
    }
}

#[test]
fn enter_in_a_cell_whose_column_a_peer_deleted_keeps_the_rest_of_the_row() {
    let (mut a, mut b, mut server, t) = pair();
    a.table_delete_column(t, 0, A, 1.0).unwrap();
    let p = at(&b, "00", 1);
    b.apply_edit(p, p, "\n", 2, 1.0, None);
    // Twice, so an empty block sits between the stray halves.
    b.apply_edit(p, p, "\n", 2, 2.0, None);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(dump(&a), "(0:x)(11:(12:(13:(0:01)))(12:(13:(0:11))))");
}

#[test]
fn enter_in_a_paragraph_a_peer_deleted_does_not_swallow_the_blocks_after_it() {
    let (mut a, mut b, mut server) = peers("one\ntwo\nthree");
    let two = at(&a, "two", 0);
    a.apply_edit(two - 1, two + 4, "", A, 1.0, None);
    b.apply_edit(two + 1, two + 1, "\n", 2, 1.0, None);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(dump(&a), "(0:one)(0:three)");
}

#[test]
fn undoing_a_row_insert_after_a_peer_added_a_column_leaves_no_junk() {
    let (mut a, mut b, mut server, t) = pair();
    a.table_insert_row(t, 0, false, A, 1.0).unwrap();
    b.table_insert_column(t, 0, true, 2, 1.0).unwrap();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(grid(&a, t).rows.len(), 3);
    a.undo().unwrap();
    settle(&mut a, &mut b, &mut server);
    // The cell the repair added to the new row must go with the row.
    let col = "(12:(13:(0:00))(13:(0:))(13:(0:01)))(12:(13:(0:10))(13:(0:))(13:(0:11)))";
    assert_eq!(dump(&a), format!("(0:x)(11:{col})"));
}

#[test]
fn two_peers_deleting_the_last_two_rows_leave_a_paragraph() {
    let (mut a, mut b, mut server, t) = pair();
    a.table_delete_row(t, 0, A, 1.0).unwrap();
    b.table_delete_row(t, 1, 2, 1.0).unwrap();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(dump(&a), "(0:x)(0:)");
}

#[test]
fn a_row_inserted_into_a_table_a_peer_deleted_leaves_nothing_behind() {
    let (mut a, mut b, mut server, t) = pair();
    a.table_delete(t, A, 1.0).unwrap();
    b.table_insert_row(t, 0, true, 2, 1.0).unwrap();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(dump(&a), "(0:x)");

    // Text typed into the new row is all that is kept of it.
    let (mut a, mut b, mut server, t) = pair();
    a.table_delete(t, A, 1.0).unwrap();
    let caret = b.table_insert_row(t, 0, true, 2, 1.0).unwrap();
    b.apply_edit(caret, caret, "new", 2, 2.0, None);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(dump(&a), "(0:x)(0:new)");
}

#[test]
fn insert_table_never_lands_inside_a_text_block_or_among_rows() {
    let table = "(11:(12:(13:(0:))(13:(0:)))(12:(13:(0:))(13:(0:))))";
    let fresh = || {
        let mut e = Editor::new();
        e.load("hello world", 7);
        e
    };
    // Mid-text splits the paragraph around the table, as Enter would.
    let mut e = fresh();
    let h = e.doc_hash();
    e.insert_table(4, 2, 2, A, 1.0);
    assert_eq!(dump(&e), format!("(0:hel){table}(0:lo world)"));
    assert_one_exact_step(&mut e, h);
    // At either end of the text it goes before or after the block.
    let mut e = fresh();
    e.insert_table(1, 2, 2, A, 1.0);
    assert_eq!(dump(&e), format!("{table}(0:hello world)"));
    let mut e = fresh();
    e.insert_table(12, 2, 2, A, 1.0);
    assert_eq!(dump(&e), format!("(0:hello world){table}"));

    // Between two rows it goes after the table; in a cell it nests.
    let (mut e, t) = self::table(2, 1);
    let row1 = grid(&e, t).rows[1].open;
    e.insert_table(row1, 1, 1, A, 1.0);
    let outer = "(11:(12:(13:(0:00)))(12:(13:(0:10))))";
    assert_eq!(dump(&e), format!("(0:x){outer}(11:(12:(13:(0:))))"));
    let (mut e, t) = self::table(1, 1);
    let cell = grid(&e, t).cell_at(0, 0).unwrap().pos;
    e.insert_table(cell + 1, 1, 1, A, 1.0);
    assert_eq!(
        dump(&e),
        "(0:x)(11:(12:(13:(0:0)(11:(12:(13:(0:))))(0:0))))"
    );
    assert!(e.check_invariants() && e.tables_valid());
}

#[test]
fn set_block_kind_refuses_unknown_kinds_and_never_makes_a_table_part() {
    use treapwriter_core::block::{CELL, H1, MAX_KIND, ROW};
    let mut e = Editor::new();
    e.load("hello", 7);
    e.collab_join(0);
    e.set_block_kind(1, 1, 42, A, 1.0);
    e.set_block_kind(1, 1, MAX_KIND + 1, A, 1.0);
    assert_eq!(dump(&e), "(0:hello)");
    assert!(e.collab_sendable().is_none(), "nothing a peer would refuse is sent");
    assert_eq!(e.undo(), None);

    e.set_block_kind(1, 1, H1, A, 2.0);
    assert_eq!(dump(&e), "(1:hello)");
    // A paragraph relabeled TABLE would keep its text where no table draws it.
    for kind in [TABLE, ROW, CELL] {
        e.set_block_kind(1, 1, kind, A, 3.0);
        assert_eq!(dump(&e), "(0:hello)", "kind {kind}");
        assert!(e.check_invariants() && e.tables_valid());
        e.set_block_kind(1, 1, H1, A, 4.0);
    }
    e.set_block_kind(1, 1, PARAGRAPH, A, 5.0);
    assert_eq!(dump(&e), "(0:hello)");
}

#[test]
fn local_edits_never_leave_text_straight_in_a_table() {
    // Typing over a whole row leaves a row that holds the text.
    let (mut e, t) = table(2, 2);
    let h = e.doc_hash();
    let row = grid(&e, t).rows[1].clone();
    e.apply_edit(row.open, row.close + 1, "z", A, 1.0, None);
    assert_eq!(
        dump(&e),
        "(0:x)(11:(12:(13:(0:00))(13:(0:01)))(12:(13:(0:z))(13:(0:))))"
    );
    assert_one_exact_step(&mut e, h);
    // Two lines over a whole cell leave a cell that holds both.
    let (mut e, t) = table(2, 2);
    let cell = grid(&e, t).cell_at(0, 0).unwrap().clone();
    e.apply_edit(cell.open, cell.close + 1, "p\nq", A, 1.0, None);
    assert_eq!(
        dump(&e),
        "(0:x)(11:(12:(13:(0:p)(0:q))(13:(0:01)))(12:(13:(0:10))(13:(0:11))))"
    );
    assert!(e.check_invariants() && e.tables_valid());

    // A caret between rows, between cells or after a cell's last block
    // types into the nearest cell paragraph.
    let (mut e, t) = table(2, 2);
    let g = grid(&e, t);
    let (row1, cell01, cell_end) = (g.rows[1].open, g.cells[1].open, g.cells[0].close);
    // Last first, so each position still names the same token.
    e.apply_edit(row1 + 1, row1 + 1, "a", A, 2.0, None);
    e.apply_edit(cell01, cell01, "b", A, 3.0, None);
    e.apply_edit(cell_end, cell_end, "c", A, 4.0, None);
    e.apply_edit(t, t, "t", A, 5.0, None);
    let typed = "(0:x)(11:(12:(13:(0:t00c))(13:(0:b01)))(12:(13:(0:a10))(13:(0:11))))";
    assert_eq!(dump(&e), typed);
    // After the last row, and so at the end of a doc that ends in a table,
    // it types below the table. A leading line break adds no second block.
    let end = e.len();
    e.apply_edit(end, end, "e", A, 6.0, None);
    assert_eq!(dump(&e), format!("{typed}(0:e)"));
    let last_row_end = grid(&e, t).close;
    e.apply_edit(last_row_end, last_row_end, "\nf\ng", A, 7.0, None);
    assert_eq!(dump(&e), format!("{typed}(0:f)(0:g)(0:e)"));
    assert!(e.check_invariants() && e.tables_valid());
}

/// `n` editors on the doc `seed` builds from "x", with its batch confirmed.
fn group(n: usize, seed: impl FnOnce(&mut Editor)) -> (Vec<Editor>, CollabServer) {
    let mut first = Editor::new();
    first.load("x", 7);
    seed(&mut first);
    let batch = first.collab_sendable().unwrap().batch;
    let mut server = CollabServer::new();
    server.try_receive(0, batch.clone()).unwrap();
    let editors = (0..n)
        .map(|_| {
            let mut e = Editor::new();
            e.load("x", 7);
            e.try_collab_receive(batch.clone(), false, &[]).unwrap();
            e
        })
        .collect();
    (editors, server)
}

/// Editor `i` writes as author `i + 1`. They reach the server in `order`.
fn settle_all(editors: &mut [Editor], server: &mut CollabServer, order: &[usize]) {
    for _ in 0..3 {
        for &i in order {
            sync(&mut editors[i], server, i as AuthorId + 1);
        }
    }
    for e in editors.iter() {
        assert_eq!(e.doc_hash(), editors[0].doc_hash());
        assert!(e.check_invariants() && e.tables_valid(), "{}", dump(e));
    }
}

fn depth(e: &Editor) -> usize {
    e.blocks(0, e.block_count()).iter().map(|b| b.depth + 1).max().unwrap()
}

#[test]
fn a_row_inserted_where_a_peer_houses_recovered_text_stays_a_row() {
    let orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    for below in [false, true] {
        for order in orders {
            let (mut e, mut server) = group(3, |e| {
                e.insert_table(1, 3, 2, 7, 0.0);
                for (row, text) in [(2, "c"), (1, "b"), (0, "a")] {
                    let p = grid(e, 2).cell_at(row, 0).unwrap().pos;
                    e.apply_edit(p, p, text, 7, 0.0, None);
                }
            });
            // Enter and "N" in row 0, while one peer deletes the row and
            // another inserts one beside it.
            let p = at(&e[0], "a", 1);
            e[0].apply_edit(p, p, "\nN", 1, 1.0, None);
            let t = at(&e[1], "a", 0);
            e[1].table_delete_row(t, 0, 2, 1.0).unwrap();
            e[2].table_insert_row(t, 0, below, 3, 1.0).unwrap();
            settle_all(&mut e, &mut server, &order);
            let blank = "(12:(13:(0:))(13:(0:)))";
            let n = "(12:(13:(0:N))(13:(0:)))";
            let rest = "(12:(13:(0:b))(13:(0:)))(12:(13:(0:c))(13:(0:)))";
            let flat = [blank.to_owned() + n, n.to_owned() + blank]
                .map(|rows| format!("(11:{rows}{rest})"));
            let got = dump(&e[0]);
            let table = got.replace("(0:x)", "");
            assert!(flat.contains(&table), "{order:?} {below}: {got}");
        }
    }
}

/// Tables nested five deep, which is as deep as the core lets them go.
fn five_deep(e: &mut Editor) {
    for _ in 0..5 {
        let p = innermost(e, PARAGRAPH);
        e.insert_table(p, 2, 2, 7, 0.0);
    }
    assert_eq!(depth(e), 16);
}

/// Content start of the first of the deepest blocks of `kind`.
fn innermost(e: &Editor, kind: BlockKind) -> usize {
    let blocks = e.blocks(0, e.block_count());
    let deepest = blocks.iter().filter(|b| b.kind == kind).map(|b| b.depth).max();
    let found = |b: &&BlockData| b.kind == kind && Some(b.depth) == deepest;
    blocks.iter().find(found).unwrap().pos
}

#[test]
fn a_row_inserted_under_a_delete_across_cells_nests_no_deeper() {
    for order in [[0, 1], [1, 0]] {
        let (mut e, mut server) = group(2, five_deep);
        let t = innermost(&e[0], TABLE);
        // From the innermost table's first cell to its last.
        let g = grid(&e[0], t);
        let (from, to) = (g.cell_at(0, 0).unwrap().pos, g.cell_at(1, 1).unwrap().pos);
        e[0].apply_edit(from, to, "", 1, 1.0, None);
        e[1].table_insert_row(t, 1, false, 2, 1.0).unwrap();
        // `sync` panics when a peer refuses a batch.
        settle_all(&mut e, &mut server, &order);
        assert!(depth(&e[0]) <= 16, "{}", dump(&e[0]));
    }
}

#[test]
fn a_deep_table_an_undo_brings_back_into_a_cell_stays_within_the_limit() {
    let (mut e, mut server) = group(3, |e| {
        e.apply_edit(2, 2, "\ny", 7, 0.0, None);
        e.insert_table(2, 2, 2, 7, 0.0);
        for _ in 0..4 {
            let p = innermost(e, PARAGRAPH);
            e.insert_table(p, 2, 2, 7, 0.0);
        }
        let p = innermost(e, PARAGRAPH);
        e.apply_edit(p, p, "deep", 7, 0.0, None);
        assert_eq!(depth(e), 16);
    });
    // One peer deletes the outer row that holds the other tables, another
    // the whole table with the breaks around it, which joins "x" and "y".
    let top = e[0].blocks(1, 2)[0].pos;
    e[0].table_delete_row(top, 0, 1, 1.0).unwrap();
    let y = at(&e[1], "y", 0);
    e[1].apply_edit(2, y, "", 2, 1.0, None);
    e[2].table_insert_row(top, 0, false, 3, 1.0).unwrap();
    settle_all(&mut e, &mut server, &[0, 1, 2]);
    for editor in &mut e {
        while editor.undo().is_some() {}
    }
    // `sync` panics when a peer refuses a batch.
    settle_all(&mut e, &mut server, &[0, 1, 2]);
    assert!(dump(&e[0]).contains("deep"), "{}", dump(&e[0]));
    assert!(depth(&e[0]) <= 16, "{}", dump(&e[0]));
}

#[test]
fn undo_gives_a_nested_table_its_rows_back() {
    let (mut e, mut server) = group(2, |e| {
        e.insert_table(1, 1, 1, 7, 0.0);
        let p = innermost(e, PARAGRAPH);
        e.insert_table(p, 2, 1, 7, 0.0);
    });
    let nested = dump(&e[0]);
    let t = innermost(&e[0], TABLE);
    e[0].table_delete_row(t, 0, 1, 1.0).unwrap();
    e[1].table_delete_row(t, 1, 2, 1.0).unwrap();
    settle_all(&mut e, &mut server, &[0, 1]);
    assert_eq!(depth(&e[0]), 4, "{}", dump(&e[0]));
    e[0].undo();
    settle_all(&mut e, &mut server, &[0, 1]);
    e[1].undo();
    settle_all(&mut e, &mut server, &[0, 1]);
    assert_eq!(dump(&e[0]), nested);
}
