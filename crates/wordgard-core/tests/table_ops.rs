//! Native table ops: shape, content and marks kept, one exact undo step,
//! and valid tables under concurrent structural ops.

use wordgard_core::block::{PARAGRAPH, TABLE};
use wordgard_core::marks::Marks;
use wordgard_core::{AuthorId, CollabServer, Editor, TableGrid};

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
    e.set_block_kind(c.pos, c.pos, wordgard_core::block::H2, A, 1.0);
    let styled = |e: &Editor| {
        let c = grid(e, t)
            .cell_at(grid(e, t).rows.len() - 1, grid(e, t).width - 1)
            .unwrap()
            .clone();
        e.blocks(c.index + 1, c.index + 2).remove(0)
    };
    let before = styled(&e);
    assert_eq!(before.kind, wordgard_core::block::H2);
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
    assert_eq!(grid(&a, t).rows.len(), 1);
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

/// Found by `clients_converge_with_undo_redo_and_open_groups` at 3000 cases.
/// A table inserted mid-paragraph leaves that paragraph's text after it, and
/// a caret there resolves to the last block the table holds. Here that is a
/// paragraph sitting directly in the TABLE, which the schema lets become a
/// ROW, so the table must be repaired even though the caret is outside it.
#[test]
fn row_kind_set_from_text_after_a_nested_table_leaves_it_valid() {
    let mut e = Editor::new();
    e.load("ab", 7);
    let b_at = |e: &Editor| e.text(0, e.len()).encode_utf16().position(|u| u == 'b' as u16);
    let at = b_at(&e).unwrap();
    e.insert_table(at, 2, 2, A, 0.0);
    let g = grid(&e, at);
    // Typing over the whole second row leaves its text straight in the TABLE.
    let row = &g.rows[1];
    e.apply_edit(row.open, row.close + 1, "z", A, 1.0, None);
    let g = grid(&e, at);
    assert_eq!(g.rows.len(), 1);
    assert!(e.tables_valid() && e.check_invariants());

    let after = g.close + 1;
    assert_eq!(b_at(&e), Some(after));
    e.set_block_kind(after, after, wordgard_core::block::ROW, A, 2.0);
    assert!(e.check_invariants());
    assert!(e.tables_valid(), "ragged table: {:?}", e.text(0, e.len()));
}
