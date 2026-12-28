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

// -- valued inline marks ------------------------------------------------------

use crate::marks::attr::{COLOR, COMMENT, HIGHLIGHT, LINK};

/// `(len, value)` runs of `key` over all of block 0's text.
fn key_runs(e: &Editor, key: &str) -> Vec<(usize, Option<String>)> {
    let p = at(e, 0);
    let len = e.blocks(0, 1)[0].text.encode_utf16().count();
    e.authors.attr_runs(p, p + len, key)
}

fn some(v: &str) -> Option<String> {
    Some(v.to_string())
}

fn linked(text: &str, from: usize, to: usize) -> Editor {
    let mut e = Editor::new();
    e.load(text, 1);
    let p = at(&e, 0);
    e.set_mark_attr(p + from, p + to, LINK, Some("https://a.example"), 1, 1.0);
    e
}

#[test]
fn typing_at_either_edge_of_a_link_stays_plain_and_inside_stays_linked() {
    let mut e = linked("go here now", 3, 7);
    let p = at(&e, 0);
    assert!(e.mark_attrs_at(p + 3).is_empty(), "link start");
    assert!(e.mark_attrs_at(p + 7).is_empty(), "link end");
    assert_eq!(e.mark_attrs_at(p + 5)[LINK], "https://a.example");

    e.apply_edit(p + 7, p + 7, "!", 1, 2.0, None);
    e.apply_edit(p + 3, p + 3, "<", 1, 3.0, None);
    e.apply_edit(p + 6, p + 6, "-", 1, 4.0, None);
    assert_eq!(e.blocks(0, 1)[0].text, "go <he-re! now");
    assert_eq!(
        key_runs(&e, LINK),
        vec![(4, None), (5, some("https://a.example")), (5, None)]
    );
}

#[test]
fn a_link_filling_a_whole_block_is_not_extended_at_either_end() {
    let mut e = linked("abc", 0, 3);
    let p = at(&e, 0);
    e.apply_edit(p + 3, p + 3, "d", 1, 2.0, None);
    e.apply_edit(p, p, "z", 1, 3.0, None);
    assert_eq!(
        key_runs(&e, LINK),
        vec![(1, None), (3, some("https://a.example")), (1, None)]
    );
}

#[test]
fn colour_and_highlight_extend_like_bold() {
    let mut e = Editor::new();
    e.load("abc", 1);
    let p = at(&e, 0);
    e.set_mark_attr(p, p + 3, COLOR, Some("#c00"), 1, 1.0);
    e.set_mark_attr(p + 1, p + 3, HIGHLIGHT, Some("yellow"), 1, 1.0);
    e.apply_edit(p + 3, p + 3, "d", 1, 2.0, None);
    // At a block start the text to the right is the only side.
    e.apply_edit(p, p, "z", 1, 3.0, None);
    assert_eq!(key_runs(&e, COLOR), vec![(5, some("#c00"))]);
    assert_eq!(
        key_runs(&e, HIGHLIGHT),
        vec![(2, None), (3, some("yellow"))]
    );
}

#[test]
fn text_typed_inside_a_suggested_deletion_is_not_deleted_with_it() {
    use crate::marks::attr::{DEL, INS};
    let mut e = Editor::new();
    e.load("remove me now", 1);
    let p = at(&e, 0);
    e.set_mark_attr(p, p + 9, DEL, Some("d1:2:mb2k3j4f"), 2, 1.0);
    e.set_mark_attr(p, p + 9, INS, Some("i1:3:mb2k3j4f"), 3, 1.0);
    e.set_mark_attr(p, p + 9, COLOR, Some("red"), 3, 1.0);
    let inside = e.mark_attrs_at(p + 4);
    assert_eq!(inside.keys().collect::<Vec<_>>(), vec![COLOR, INS]);

    e.apply_edit(p + 4, p + 4, "XY", 1, 2.0, None);
    // Typing over a part of the run, and Enter inside it, insert text too.
    e.apply_edit(p + 1, p + 2, "Z", 1, 3.0, None);
    let del = || some("d1:2:mb2k3j4f");
    assert_eq!(e.blocks(0, 1)[0].text, "rZmoXYve me now");
    assert_eq!(
        key_runs(&e, DEL),
        vec![(1, del()), (1, None), (2, del()), (2, None), (5, del()), (4, None)]
    );
    assert_eq!(key_runs(&e, INS), vec![(11, some("i1:3:mb2k3j4f")), (4, None)]);
}

#[test]
fn suggestions_and_open_keys_do_not_grow_at_their_edges() {
    for (key, value) in [("ins", "i1:2:0"), ("del", "d1:2:0"), ("x-ref", "a b")] {
        let mut e = Editor::new();
        e.load("one two three", 1);
        let p = at(&e, 0);
        e.set_mark_attr(p + 4, p + 7, key, Some(value), 2, 1.0);
        assert_eq!(key_runs(&e, key), vec![(4, None), (3, some(value)), (6, None)]);
        e.apply_edit(p + 7, p + 7, ">", 1, 2.0, None);
        e.apply_edit(p + 4, p + 4, "<", 1, 3.0, None);
        assert_eq!(key_runs(&e, key), vec![(5, None), (3, some(value)), (7, None)]);
    }
}

#[test]
fn explicit_attrs_on_an_insert_replace_the_inherited_ones() {
    let mut e = Editor::new();
    e.load("ab", 1);
    let p = at(&e, 0);
    e.set_mark_attr(p, p + 2, COLOR, Some("red"), 1, 1.0);
    let mut attrs = BTreeMap::new();
    attrs.insert(LINK.to_string(), "https://b.example".to_string());
    attrs.insert("weight".to_string(), "bold".to_string());
    e.apply_edit_styled(p + 2, p + 2, "cd", 1, 2.0, None, Some(&attrs));
    assert_eq!(key_runs(&e, COLOR), vec![(2, some("red")), (2, None)]);
    assert_eq!(
        key_runs(&e, LINK),
        vec![(2, None), (2, some("https://b.example"))]
    );
    assert_eq!(
        key_runs(&e, "weight"),
        vec![(4, None)],
        "unknown keys dropped"
    );
    e.undo().unwrap();
    assert_eq!(e.blocks(0, 1)[0].text, "ab");
}

#[test]
fn deleting_text_drops_its_values_and_undo_brings_them_back() {
    let mut e = linked("go here now", 3, 7);
    let p = at(&e, 0);
    e.set_mark_attr(p, p + 5, COLOR, Some("blue"), 1, 1.0);
    let before = e.doc_hash();
    e.apply_edit(p + 2, p + 8, "", 1, 2.0, None);
    assert_eq!(e.blocks(0, 1)[0].text, "gonow");
    assert_eq!(key_runs(&e, LINK), vec![(5, None)]);
    e.apply_edit(p + 2, p + 2, "X", 1, 3.0, None);
    assert_eq!(key_runs(&e, LINK), vec![(6, None)]);
    e.undo().unwrap();
    e.undo().unwrap();
    assert_eq!(e.doc_hash(), before);
    assert_eq!(
        key_runs(&e, LINK),
        vec![(3, None), (4, some("https://a.example")), (4, None)]
    );
    assert_eq!(key_runs(&e, COLOR), vec![(5, some("blue")), (6, None)]);
}

#[test]
fn undo_restores_the_previous_values_exactly() {
    let mut e = Editor::new();
    e.load("abcdefgh", 1);
    let p = at(&e, 0);
    e.set_mark_attr(p + 1, p + 4, COLOR, Some("red"), 1, 1.0);
    e.set_mark_attr(p + 5, p + 6, COLOR, Some("green"), 1, 1.0);
    let before = e.doc_hash();
    let runs = key_runs(&e, COLOR);
    e.set_mark_attr(p + 2, p + 7, COLOR, Some("blue"), 1, 2.0);
    assert_eq!(
        key_runs(&e, COLOR),
        vec![(1, None), (1, some("red")), (5, some("blue")), (1, None)]
    );
    let after = e.doc_hash();
    e.undo().unwrap();
    assert_eq!(key_runs(&e, COLOR), runs);
    assert_eq!(e.doc_hash(), before);
    e.redo().unwrap();
    assert_eq!(e.doc_hash(), after);
    e.undo().unwrap();
    assert_eq!(e.doc_hash(), before);
}

#[test]
fn rejected_and_no_op_attr_changes_record_nothing() {
    let mut e = linked("abcd", 1, 3);
    e.collab_join(0);
    let p = at(&e, 0);
    let hash = e.doc_hash();
    e.set_mark_attr(p, p + 4, LINK, Some("javascript:alert(1)"), 1, 2.0);
    e.set_mark_attr(p, p + 4, "weight", Some("bold"), 1, 2.0);
    e.set_mark_attr(p + 1, p + 3, LINK, Some("https://a.example"), 1, 2.0);
    e.set_mark_attr(p, p, COLOR, Some("red"), 1, 2.0);
    assert_eq!(e.doc_hash(), hash);
    assert!(e.collab_sendable().is_none());
}

#[test]
fn blocks_report_span_attrs_parallel_to_spans() {
    let e = linked("go here now", 3, 7);
    let b = &e.blocks(0, 1)[0];
    assert_eq!(b.spans.len(), 3);
    assert_eq!(b.span_attrs.len(), 3);
    assert_eq!(
        b.spans.iter().map(|s| s.0).collect::<Vec<_>>(),
        vec![3, 4, 4]
    );
    assert!(b.span_attrs[0].is_none() && b.span_attrs[2].is_none());
    assert_eq!(
        crate::marks::attr_value(&b.span_attrs[1], LINK).unwrap(),
        "https://a.example"
    );
}

#[test]
fn concurrent_values_for_one_key_resolve_by_server_order() {
    let (mut a, mut b, mut server) = pair("abcdef");
    let p = at(&a, 0);
    a.set_mark_attr(p, p + 4, COLOR, Some("red"), 1, 1.0);
    a.set_mark_attr(p, p + 6, HIGHLIGHT, Some("yellow"), 1, 1.0);
    b.set_mark_attr(p + 2, p + 6, COLOR, Some("blue"), 2, 1.0);
    sync(&mut a, &mut server, 1);
    sync(&mut b, &mut server, 2);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(
        key_runs(&a, COLOR),
        vec![(2, some("red")), (4, some("blue"))]
    );
    assert_eq!(key_runs(&a, HIGHLIGHT), vec![(6, some("yellow"))]);
}

#[test]
fn text_typed_concurrently_inside_a_new_link_is_not_linked() {
    let (mut a, mut b, mut server) = pair("abcdef");
    let p = at(&a, 0);
    a.set_mark_attr(p + 1, p + 5, LINK, Some("https://a.example"), 1, 1.0);
    b.apply_edit(p + 3, p + 3, "XY", 2, 1.0, None);
    sync(&mut b, &mut server, 2);
    sync(&mut a, &mut server, 1);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(a.blocks(0, 1)[0].text, "abcXYdef");
    assert_eq!(
        key_runs(&a, LINK),
        vec![
            (1, None),
            (2, some("https://a.example")),
            (2, None),
            (2, some("https://a.example")),
            (1, None)
        ]
    );
}

#[test]
fn undo_of_a_colour_change_after_a_remote_edit_converges() {
    let (mut a, mut b, mut server) = pair("abcdef");
    let p = at(&a, 0);
    a.set_mark_attr(p, p + 6, COLOR, Some("red"), 1, 1.0);
    sync(&mut a, &mut server, 1);
    sync(&mut b, &mut server, 2);
    a.set_mark_attr(p + 1, p + 4, COLOR, Some("blue"), 1, 2.0);
    b.apply_edit(p, p + 2, "Q", 2, 2.0, None);
    sync(&mut b, &mut server, 2);
    sync(&mut a, &mut server, 1);
    a.undo().unwrap();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(a.blocks(0, 1)[0].text, "Qcdef");
    assert_eq!(key_runs(&a, COLOR), vec![(5, some("red"))]);
}

#[test]
fn a_comment_stays_on_its_text_through_edits_and_removing_it_undoes() {
    let mut e = Editor::new();
    e.load("go here now", 1);
    let p = at(&e, 0);
    e.set_mark_attr(p + 3, p + 7, COMMENT, Some("c1"), 1, 1.0);
    // Edge typing stays plain, typing inside joins the comment, and text
    // inserted before it moves the anchor with the words.
    e.apply_edit(p + 7, p + 7, "!", 1, 2.0, None);
    e.apply_edit(p + 3, p + 3, "<", 1, 3.0, None);
    e.apply_edit(p + 6, p + 6, "-", 1, 4.0, None);
    e.apply_edit(p, p, ">>", 1, 5.0, None);
    assert_eq!(e.blocks(0, 1)[0].text, ">>go <he-re! now");
    assert_eq!(
        key_runs(&e, COMMENT),
        vec![(6, None), (5, some("c1")), (5, None)]
    );
    // Removing the id is a mark step, so it undoes like any other format.
    e.set_mark_attr(p, p + 16, COMMENT, None, 1, 6.0);
    assert!(key_runs(&e, COMMENT).iter().all(|(_, v)| v.is_none()));
    e.undo().unwrap();
    assert_eq!(key_runs(&e, COMMENT)[1], (5, some("c1")));
}

// -- lists before a block -----------------------------------------------------

#[test]
fn lists_before_numbers_the_items_a_view_did_not_draw() {
    use crate::block::{ORDERED, PARAGRAPH};
    let items: &[(u8, &str)] = &[
        (ORDERED, "0"),
        (PARAGRAPH, "0"),
        (ORDERED, "0"),
        (ORDERED, "1"),
        (ORDERED, "1"),
        (ORDERED, "0"),
        (BULLET, "2"),
        (ORDERED, "1"),
        (TASK, "1"),
        (ORDERED, "0"),
    ];
    let mut e = Editor::new();
    e.load(&vec!["x"; items.len()].join("\n"), 1);
    for (i, &(kind, level)) in items.iter().enumerate() {
        let p = at(&e, i);
        e.set_block_kind(p, p, kind, 1, 0.0);
        e.set_block_attr(p, p, attr::INDENT, Some(level), 1, 0.0);
    }
    let none = (PARAGRAPH, 0);
    assert_eq!(e.lists_before(0, 0), []);
    assert_eq!(e.lists_before(1, 0), [(ORDERED, 1)]);
    assert_eq!(e.lists_before(2, 0), [], "a paragraph ends every list");
    assert_eq!(e.lists_before(5, 0), [(ORDERED, 1), (ORDERED, 2)]);
    assert_eq!(
        e.lists_before(6, 0),
        [(ORDERED, 2)],
        "an item ends the lists nested in the one before it"
    );
    assert_eq!(e.lists_before(7, 0), [(ORDERED, 2), none, (BULLET, 0)]);
    assert_eq!(e.lists_before(8, 0), [(ORDERED, 2), (ORDERED, 1)]);
    assert_eq!(
        e.lists_before(9, 0),
        [(ORDERED, 2), (TASK, 0)],
        "a list of another kind takes the place of the one on its level"
    );
    assert_eq!(e.lists_before(99, 0), [(ORDERED, 3)]);
}

#[test]
fn lists_before_reads_past_a_long_list_and_stops_at_a_table() {
    use crate::block::ORDERED;
    let mut e = Editor::new();
    e.load(&vec!["x"; 1000].join("\n"), 1);
    e.insert_table(at(&e, 0), 1, 1, 1, 0.0);
    let count = e.block_count();
    e.set_block_kind(0, e.len(), ORDERED, 1, 0.0);
    let first = (0..count).rfind(|&i| e.blocks(i, i + 1)[0].depth > 0).unwrap() + 1;
    assert_eq!(e.block_kind(first - 1), ORDERED, "the cell holds a list too");
    assert_eq!(e.lists_before(first, 0), []);
    assert_eq!(e.lists_before(count, 0), [(ORDERED, count - first)]);
    assert!(count - first > 900);
}

/// Text typed into a changed format has the format, so it has what says that
/// the format is only suggested too.
#[test]
fn typed_text_takes_a_format_and_what_it_was_together() {
    let mut e = Editor::new();
    e.load("one two", 1);
    let p = at(&e, 0);
    e.toggle_mark(p + 4, p + 7, BOLD, true, 1, 0.0);
    for (key, value) in [("was-bold", "s1:7:k"), ("link", "https://a.b"), ("was-link", "s1:7:k")] {
        e.set_mark_attr(p + 4, p + 7, key, Some(value), 1, 0.0);
    }
    assert_eq!(e.mark_attrs_at(p + 4).len(), 0);
    assert_eq!(e.mark_attrs_at(p + 5).len(), 3);
    // Past its end the link stops, and what it was with it.
    assert_eq!(e.mark_attrs_at(p + 7).into_keys().collect::<Vec<_>>(), ["was-bold"]);
    e.set_mark_attr(p, p + 7, "was-bold", Some("s1:7:k:0"), 1, 0.0);
    assert_eq!(e.mark_attrs_at(p + 1).len(), 0, "a malformed value is refused");
}
