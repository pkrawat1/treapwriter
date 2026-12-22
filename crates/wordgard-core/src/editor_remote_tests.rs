//! `last_block_splice`: the block range a remote batch changed, so a view
//! can keep every other block's measured height.

use super::*;

const DOC: &str = "p0\np1\np2\np3\np4";

/// Content start of block `i` in `DOC` (each block is open + 2 chars + close).
fn content(i: usize) -> usize {
    4 * i + 1
}

type Blocks = Vec<(BlockKind, String, usize)>;

fn snapshot(e: &Editor) -> Blocks {
    e.blocks(0, e.block_count())
        .into_iter()
        .map(|b| (b.kind, b.text, b.depth))
        .collect()
}

/// Apply `edit` on a peer, ship its batch to `local`, and return the
/// reported splice with the blocks before and after.
fn receive(local: &mut Editor, edit: impl FnOnce(&mut Editor)) -> (Option<(usize, usize, usize)>, Blocks, Blocks) {
    let mut peer = Editor::new();
    peer.load(DOC, 1);
    edit(&mut peer);
    let batch = peer.collab_sendable().unwrap().batch;
    let before = snapshot(local);
    local.collab_receive(batch, false, &[]);
    (local.last_block_splice(), before, snapshot(local))
}

/// Every block outside the splice is unchanged, and the splice accounts
/// for the count change.
fn assert_outside_unchanged(splice: (usize, usize, usize), before: &Blocks, after: &Blocks) {
    let (first, old_len, new_len) = splice;
    assert_eq!(after.len() + old_len, before.len() + new_len, "{splice:?}");
    assert_eq!(before[..first], after[..first], "{splice:?}");
    assert_eq!(before[first + old_len..], after[first + new_len..], "{splice:?}");
}

fn local() -> Editor {
    let mut e = Editor::new();
    e.load(DOC, 1);
    e
}

#[test]
fn a_plain_insert_reports_only_its_block() {
    let mut e = local();
    let (splice, before, after) = receive(&mut e, |p| {
        p.apply_edit(content(2) + 1, content(2) + 1, "X", 2, 0.0, None);
    });
    assert_eq!(splice, Some((2, 1, 1)));
    assert_outside_unchanged(splice.unwrap(), &before, &after);
}

#[test]
fn enter_reports_one_block_becoming_two() {
    let mut e = local();
    let (splice, before, after) = receive(&mut e, |p| {
        p.apply_edit(content(2) + 1, content(2) + 1, "\n", 2, 0.0, None);
    });
    assert_eq!(splice, Some((2, 1, 2)));
    assert_outside_unchanged(splice.unwrap(), &before, &after);
}

#[test]
fn a_join_reports_two_blocks_becoming_one() {
    let mut e = local();
    let (splice, before, after) = receive(&mut e, |p| {
        // Backspace at the start of p3: its open and p2's close go.
        p.apply_edit(content(3) - 2, content(3), "", 2, 0.0, None);
    });
    assert_eq!(e.text_content(0, e.len()), "p0p1p2p3p4");
    assert_eq!(e.block_count(), 4);
    assert_eq!(splice, Some((2, 2, 1)));
    assert_outside_unchanged(splice.unwrap(), &before, &after);
}

#[test]
fn a_table_insert_reports_its_new_blocks() {
    let mut e = local();
    let (splice, before, after) = receive(&mut e, |p| {
        p.insert_table(content(2) + 2, 2, 2, 2, 0.0);
    });
    let (first, old_len, new_len) = splice.unwrap();
    assert!(after.len() > before.len());
    assert!((2..=3).contains(&first), "{splice:?}");
    assert!(first + old_len <= 4, "p4 untouched: {splice:?}");
    assert!(new_len > old_len);
    assert_outside_unchanged((first, old_len, new_len), &before, &after);
}

#[test]
fn a_multi_step_batch_reports_the_union() {
    let mut e = local();
    let (splice, before, after) = receive(&mut e, |p| {
        p.apply_edit(content(1) + 1, content(1) + 1, "X", 2, 0.0, None);
        // Later blocks moved right by the "X".
        p.apply_edit(content(3) + 2, content(3) + 2, "\n", 2, 1.0, None);
        p.toggle_mark(content(2) + 1, content(2) + 3, crate::marks::Marks::BOLD, true, 2, 2.0);
    });
    assert_eq!(splice, Some((1, 3, 4)));
    assert_outside_unchanged(splice.unwrap(), &before, &after);
}

#[test]
fn a_batch_rebased_over_local_edits_still_reports_its_blocks() {
    let mut e = local();
    // Unconfirmed local Enter in p0 shifts every later block by one.
    e.apply_edit(content(0) + 1, content(0) + 1, "\n", 1, 0.0, None);
    let (splice, before, after) = receive(&mut e, |p| {
        p.apply_edit(content(3) + 1, content(3) + 1, "\n", 2, 0.0, None);
    });
    assert_eq!(splice, Some((4, 1, 2)));
    assert_outside_unchanged(splice.unwrap(), &before, &after);
}

#[test]
fn own_and_empty_receives_report_an_empty_splice() {
    let mut e = local();
    e.apply_edit(content(1), content(1), "X", 1, 0.0, None);
    let batch = e.collab_sendable().unwrap().batch;
    e.collab_receive(batch, true, &[]);
    assert_eq!(e.last_block_splice(), Some((0, 0, 0)));
}

#[test]
fn a_later_local_change_retires_the_splice() {
    let mut e = local();
    receive(&mut e, |p| {
        p.apply_edit(content(2), content(2), "X", 2, 0.0, None);
    });
    assert!(e.last_block_splice().is_some());
    e.apply_edit(content(0), content(0), "Y", 1, 0.0, None);
    assert_eq!(e.last_block_splice(), None);

    let mut e = local();
    receive(&mut e, |p| {
        p.apply_edit(content(2), content(2), "X", 2, 0.0, None);
    });
    e.set_block_kind(content(0), content(0), crate::block::H1, 1, 0.0);
    assert_eq!(e.last_block_splice(), None);

    let mut e = local();
    assert_eq!(e.last_block_splice(), None, "nothing received yet");
    e.load(DOC, 1);
    assert_eq!(e.last_block_splice(), None);
}

/// "hel" + a 1x2 table + "lo": block 0's text continues after its child.
fn split_by_table() -> (Editor, Editor) {
    let mut local = Editor::new();
    local.load("hello", 1);
    local.insert_table_nested(3, 1, 2, 1, 0.0);
    let mut peer = Editor::new();
    peer.load("hello", 1);
    let mine = local.collab_sendable().unwrap().batch;
    peer.collab_receive(mine.clone(), false, &[]);
    local.collab_receive(mine, true, &[]);
    (local, peer)
}

#[test]
fn text_after_a_nested_child_reports_the_block_that_owns_it() {
    let (mut e, mut peer) = split_by_table();
    // Between the "l" and the "o" after the table, before the root's close.
    let pos = peer.len() - 2;
    peer.apply_edit(pos, pos, "X", 2, 1.0, None);
    peer.toggle_mark(pos, pos + 1, crate::marks::Marks::BOLD, true, 2, 2.0);
    let before = snapshot(&e);
    e.collab_receive(peer.collab_sendable().unwrap().batch, false, &[]);
    assert!(e.text_content(0, e.len()).ends_with("lXo"));
    let splice = e.last_block_splice().unwrap();
    assert_eq!(splice.0, 0, "{splice:?}");
    assert_outside_unchanged(splice, &before, &snapshot(&e));
}

/// A peer's own repair can take the first block's tokens before its next
/// step takes the text they held, so a step can start before any block.
#[test]
fn a_step_that_starts_before_the_first_block_still_adds_up() {
    let mk = || {
        let mut e = Editor::new();
        e.load("x\ny", 100);
        e
    };
    let mut server = crate::collab::CollabServer::new();
    let mut a = mk();
    a.insert_table(0, 1, 1, 1, 0.0);
    a.insert_table(0, 1, 1, 1, 0.0);
    let tables = a.collab_sendable().unwrap().batch;
    server.try_receive(0, tables.clone()).unwrap();
    a.collab_receive(tables.clone(), true, &[]);
    let (mut b, mut c) = (mk(), mk());
    b.collab_receive(tables.clone(), false, &[]);
    c.collab_receive(tables, false, &[]);

    a.table_delete_row(0, 0, 1, 1.0);
    // From the first table's cell into the second's.
    b.apply_edit(4, 12, "", 2, 1.0, None);
    let sent = a.collab_sendable().unwrap();
    server.try_receive(sent.version, sent.batch.clone()).unwrap();
    b.collab_receive(sent.batch, false, &[]);
    let sent = b.collab_sendable().unwrap();
    server.try_receive(sent.version, sent.batch).unwrap();

    for batch in server.changes_since(c.collab_version()) {
        let before = snapshot(&c);
        c.collab_receive(batch, false, &[]);
        assert_outside_unchanged(c.last_block_splice().unwrap(), &before, &snapshot(&c));
    }
    assert_eq!(c.text_content(0, c.len()), "xy");
}
