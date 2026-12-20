//! Rich formatting: the strike/sub/superscript bits, valued inline marks
//! (link, colour, highlight) and block attributes.

use super::*;

const BOLD: u8 = Marks::BOLD;
const STRIKE: u8 = Marks::STRIKE;
const SUB: u8 = Marks::SUB;
const SUP: u8 = Marks::SUPERSCRIPT;

fn bits_over(e: &Editor, from: usize, to: usize) -> Vec<(usize, u8)> {
    e.mark_spans(from, to)
        .into_iter()
        .map(|(len, _, m)| (len, m))
        .collect()
}

#[test]
fn strike_survives_a_delete_and_its_undo() {
    let mut e = Editor::new();
    e.load("abcd", 1);
    e.toggle_mark(2, 4, STRIKE, true, 1, 1.0);
    let before = e.doc_hash();
    e.apply_edit(2, 4, "", 1, 2.0, None);
    e.undo().unwrap();
    assert_eq!(e.doc_hash(), before);
    assert_eq!(bits_over(&e, 1, 5), vec![(1, 0), (2, STRIKE), (1, 0)]);
}

#[test]
fn typing_after_strike_inherits_it() {
    let mut e = Editor::new();
    e.load("ab", 1);
    e.toggle_mark(1, 3, STRIKE, true, 1, 1.0);
    e.toggle_mark(1, 3, BOLD, true, 1, 1.0);
    e.apply_edit(3, 3, "c", 1, 2.0, None);
    assert_eq!(e.marks_at(4), STRIKE | BOLD);
}

#[test]
fn setting_superscript_clears_subscript_in_one_undo_press() {
    let mut e = Editor::new();
    e.load("abcd", 1);
    e.toggle_mark(1, 3, SUB, true, 1, 1.0);
    let with_sub = e.doc_hash();
    e.toggle_mark(2, 5, SUP, true, 1, 2.0);
    assert_eq!(bits_over(&e, 1, 5), vec![(1, SUB), (3, SUP)]);
    e.undo().unwrap();
    assert_eq!(e.doc_hash(), with_sub);
    assert_eq!(bits_over(&e, 1, 5), vec![(2, SUB), (2, 0)]);
}

#[test]
fn clearing_superscript_leaves_subscript_alone() {
    let mut e = Editor::new();
    e.load("abcd", 1);
    e.toggle_mark(1, 3, SUB, true, 1, 1.0);
    e.toggle_mark(1, 5, SUP, false, 1, 2.0);
    assert_eq!(bits_over(&e, 1, 5), vec![(2, SUB), (2, 0)]);
}

// -- block attributes ---------------------------------------------------------

use crate::block::{attr, BULLET, H1, TASK};
use crate::collab::CollabServer;

/// Content start of flat block `i`.
fn at(e: &Editor, i: usize) -> usize {
    e.blocks(i, i + 1)[0].pos
}

fn attrs_of(e: &Editor, i: usize) -> Vec<(String, String)> {
    e.block_attrs(i).into_iter().collect()
}

fn kv(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs.iter().map(|&(k, v)| (k.into(), v.into())).collect()
}

#[test]
fn set_block_attr_covers_the_touched_blocks_in_one_undo_press() {
    let mut e = Editor::new();
    e.load("aa\nbb\ncc", 1);
    let before = e.doc_hash();
    let (b, c) = (at(&e, 1), at(&e, 2));
    e.set_block_attr(b, c + 1, attr::ALIGN, Some("center"), 1, 1.0);
    assert!(e.block_attrs(0).is_empty());
    assert_eq!(attrs_of(&e, 1), kv(&[("align", "center")]));
    assert_eq!(attrs_of(&e, 2), kv(&[("align", "center")]));
    assert_eq!(e.blocks(2, 3)[0].attrs, e.block_attrs(2));
    let centered = e.doc_hash();
    assert_ne!(centered, before, "attrs are part of the hash");

    e.undo().unwrap();
    assert_eq!(e.doc_hash(), before);
    e.redo().unwrap();
    assert_eq!(e.doc_hash(), centered);
    e.set_block_attr(b, b, attr::ALIGN, None, 1, 2.0);
    assert!(e.block_attrs(1).is_empty());
    assert_eq!(attrs_of(&e, 2), kv(&[("align", "center")]));
}

#[test]
fn unknown_keys_and_malformed_values_are_ignored() {
    let mut e = Editor::new();
    e.load("aa", 1);
    let p = at(&e, 0);
    e.set_block_attr(p, p, "font", Some("x"), 1, 1.0);
    e.set_block_attr(p, p, attr::INDENT, Some("9"), 1, 1.0);
    e.set_block_attr(p, p, attr::ALIGN, Some(""), 1, 1.0);
    e.set_block_attr_at(0, attr::COLSPAN, Some("0"), 1, 1.0);
    assert!(e.block_attrs(0).is_empty());
    assert!(e.collab_sendable().is_none());
    assert!(e.undo().is_none());
}

#[test]
fn blocks_report_each_content_start() {
    let mut e = Editor::new();
    e.load("aa\n\nbb", 1);
    for i in 0..3 {
        let p = at(&e, i);
        e.apply_edit(p, p, "X", 1, 1.0, None);
        assert!(e.blocks(i, i + 1)[0].text.starts_with('X'), "block {i}");
    }
}

#[test]
fn enter_carries_indent_align_and_lang_but_starts_a_task_unchecked() {
    let mut e = Editor::new();
    e.load("todo", 1);
    let p = at(&e, 0);
    e.set_block_kind(p, p, TASK, 1, 1.0);
    e.set_block_attr(p, p, attr::CHECKED, Some("true"), 1, 1.0);
    e.set_block_attr(p, p, attr::INDENT, Some("2"), 1, 1.0);
    e.set_block_attr(p, p, attr::ALIGN, Some("right"), 1, 1.0);
    let before = e.doc_hash();
    e.apply_edit(p + 2, p + 2, "\n", 1, 2.0, None);
    let b = e.blocks(0, 2);
    assert_eq!((b[0].kind, b[1].kind), (TASK, TASK));
    assert_eq!(
        attrs_of(&e, 0),
        kv(&[("align", "right"), ("checked", "true"), ("indent", "2")])
    );
    assert_eq!(attrs_of(&e, 1), kv(&[("align", "right"), ("indent", "2")]));
    e.undo().unwrap();
    assert_eq!(e.doc_hash(), before);
}

#[test]
fn a_heading_split_carries_alignment_to_the_demoted_paragraph() {
    let mut e = Editor::new();
    e.load("Title", 1);
    let p = at(&e, 0);
    e.set_block_kind(p, p, H1, 1, 1.0);
    e.set_block_attr(p, p, attr::ALIGN, Some("center"), 1, 1.0);
    e.apply_edit(p + 5, p + 5, "\nnext\nmore", 1, 2.0, None);
    let kinds: Vec<_> = e.blocks(0, 3).iter().map(|b| b.kind).collect();
    assert_eq!(kinds, vec![H1, PARAGRAPH, PARAGRAPH]);
    for i in 0..3 {
        assert_eq!(attrs_of(&e, i), kv(&[("align", "center")]), "block {i}");
    }
}

#[test]
fn a_join_keeps_the_first_blocks_attrs_and_undo_restores_the_second() {
    let mut e = Editor::new();
    e.load("aa\nbb", 1);
    let (a, b) = (at(&e, 0), at(&e, 1));
    e.set_block_attr(a, a, attr::ALIGN, Some("left"), 1, 1.0);
    e.set_block_kind(b, b, BULLET, 1, 1.0);
    e.set_block_attr(b, b, attr::INDENT, Some("3"), 1, 1.0);
    e.set_block_attr(b, b, attr::ALIGN, Some("justify"), 1, 1.0);
    let before = e.doc_hash();
    // Backspace at the start of "bb".
    e.apply_edit(b - 1, b, "", 1, 2.0, None);
    assert_eq!(e.block_count(), 1);
    assert_eq!(attrs_of(&e, 0), kv(&[("align", "left")]));
    e.undo().unwrap();
    assert_eq!(e.doc_hash(), before);
    assert_eq!(
        attrs_of(&e, 1),
        kv(&[("align", "justify"), ("indent", "3")])
    );
    e.redo().unwrap();
    assert_eq!(attrs_of(&e, 0), kv(&[("align", "left")]));
}

#[test]
fn table_geometry_goes_on_the_container_by_index() {
    let mut e = Editor::new();
    e.load("", 1);
    e.insert_table(1, 1, 2, 1, 1.0);
    let blocks = e.blocks(0, e.block_count());
    let table = blocks.iter().position(|b| b.kind == TABLE).unwrap();
    let cell = blocks.iter().position(|b| b.kind == CELL).unwrap();
    e.set_block_attr_at(table, attr::COLWIDTHS, Some("120,80"), 1, 2.0);
    e.set_block_attr_at(cell, attr::COLSPAN, Some("2"), 1, 3.0);
    assert_eq!(attrs_of(&e, table), kv(&[("colwidths", "120,80")]));
    assert_eq!(attrs_of(&e, cell), kv(&[("colspan", "2")]));
    // The range setter skips containers, as set_block_kind does.
    let p = blocks[cell + 1].pos;
    e.set_block_attr(p, p, attr::ALIGN, Some("center"), 1, 4.0);
    assert_eq!(attrs_of(&e, cell), kv(&[("colspan", "2")]));
    assert_eq!(attrs_of(&e, cell + 1), kv(&[("align", "center")]));
    // The table sits inside the doc's one paragraph; delete it whole.
    let before_delete = e.doc_hash();
    let (from, to) = (blocks[table].pos - 1, e.len() - 1);
    e.apply_edit(from, to, "", 1, 5.0, None);
    assert_eq!(e.block_count(), 1);
    e.undo().unwrap();
    assert_eq!(e.doc_hash(), before_delete);
    assert_eq!(attrs_of(&e, cell), kv(&[("colspan", "2")]));
}

fn sync(c: &mut Editor, server: &mut CollabServer, author: AuthorId) {
    for _ in 0..8 {
        for batch in server.changes_since(c.collab_version()) {
            let own = batch.author == author;
            c.collab_receive(batch, own, &[]);
        }
        match c.collab_sendable() {
            None => return,
            Some(s) => {
                let _ = server.try_receive(s.version, s.batch);
            }
        }
    }
}

fn pair(text: &str) -> (Editor, Editor, CollabServer) {
    let mut a = Editor::new();
    a.load(text, 9);
    let mut b = Editor::new();
    b.load(text, 9);
    (a, b, CollabServer::new())
}

fn settle(a: &mut Editor, b: &mut Editor, server: &mut CollabServer) {
    for _ in 0..3 {
        sync(a, server, 1);
        sync(b, server, 2);
    }
    assert_eq!(a.doc_hash(), b.doc_hash());
    assert!(a.check_invariants() && b.check_invariants());
}

#[test]
fn concurrent_block_attrs_keep_both_keys_and_the_later_value() {
    let (mut a, mut b, mut server) = pair("aa\nbb");
    let p = at(&a, 1);
    a.set_block_attr(p, p, attr::ALIGN, Some("left"), 1, 1.0);
    a.set_block_attr(p, p, attr::INDENT, Some("1"), 1, 1.0);
    b.set_block_attr(p, p, attr::ALIGN, Some("right"), 2, 1.0);
    sync(&mut a, &mut server, 1);
    sync(&mut b, &mut server, 2);
    settle(&mut a, &mut b, &mut server);
    // b reached the server second, so its align wins; a's indent stays.
    assert_eq!(attrs_of(&a, 1), kv(&[("align", "right"), ("indent", "1")]));
}

#[test]
fn a_block_attr_follows_its_block_through_a_concurrent_split() {
    let (mut a, mut b, mut server) = pair("hello\nworld");
    let p = at(&a, 1);
    a.set_block_attr(p, p, attr::INDENT, Some("4"), 1, 1.0);
    // b splits the first block and types ahead of the target block.
    b.apply_edit(at(&b, 0) + 2, at(&b, 0) + 2, "\nxx", 2, 1.0, None);
    sync(&mut b, &mut server, 2);
    sync(&mut a, &mut server, 1);
    settle(&mut a, &mut b, &mut server);
    let texts: Vec<_> = a.blocks(0, 3).into_iter().map(|b| b.text).collect();
    assert_eq!(texts, vec!["he", "xxllo", "world"]);
    assert_eq!(attrs_of(&a, 2), kv(&[("indent", "4")]));
    assert!(a.block_attrs(1).is_empty());
}

#[test]
fn a_block_attr_on_a_concurrently_joined_block_drops_everywhere() {
    let (mut a, mut b, mut server) = pair("aa\nbb");
    let p = at(&a, 1);
    a.set_block_attr(p, p, attr::ALIGN, Some("center"), 1, 1.0);
    b.apply_edit(p - 1, p, "", 2, 1.0, None);
    sync(&mut b, &mut server, 2);
    sync(&mut a, &mut server, 1);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(a.block_count(), 1);
    assert!(a.block_attrs(0).is_empty());
}

#[test]
fn undo_of_a_block_attr_after_a_remote_edit_converges() {
    let (mut a, mut b, mut server) = pair("aa\nbb");
    let p = at(&a, 1);
    a.set_block_attr(p, p, attr::ALIGN, Some("center"), 1, 1.0);
    sync(&mut a, &mut server, 1);
    b.apply_edit(1, 1, "zz\n", 2, 2.0, None);
    sync(&mut b, &mut server, 2);
    sync(&mut a, &mut server, 1);
    a.undo().unwrap();
    settle(&mut a, &mut b, &mut server);
    assert!((0..a.block_count()).all(|i| a.block_attrs(i).is_empty()));
}
