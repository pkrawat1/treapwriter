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
