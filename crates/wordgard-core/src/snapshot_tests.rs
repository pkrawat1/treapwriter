//! `Editor::snapshot` and `Editor::load_snapshot`: what survives the round
//! trip, what a load resets, and which documents are refused.

use super::*;
use crate::block::{attr, BULLET, CELL, H1, ORDERED};
use crate::marks::attr::{COLOR, COMMENT, INS, LINK};

/// Where the `i`th block's text starts.
fn at(e: &Editor, i: usize) -> usize {
    e.blocks(i, i + 1)[0].pos
}

fn index_of(e: &Editor, kind: BlockKind) -> usize {
    (0..e.block_count()).find(|&i| e.block_kind(i) == kind).unwrap()
}

/// Two authors' text, marks, comments, a table with a header row, a merged
/// cell and a link, attributes on every level, and a deletion.
fn rich() -> Editor {
    let mut e = Editor::new();
    e.load("Title \u{1F600}\nplain and bold\none\n\nlast", 1);
    e.set_block_kind(at(&e, 0), at(&e, 0), H1, 1, 0.0);
    e.set_block_kind(at(&e, 2), at(&e, 2), ORDERED, 1, 0.0);
    let p = at(&e, 1);
    e.toggle_mark(p + 10, p + 14, Marks::BOLD, true, 2, 0.0);
    e.apply_edit(p + 5, p + 5, " by two", 2, 0.0, None);
    e.set_mark_attr(p, p + 8, COMMENT, Some("t1 t2"), 2, 0.0);
    e.set_mark_attr(p + 4, p + 9, "x-ref", Some("any; value"), 1, 0.0);
    e.set_block_attr(p, p, attr::DIR, Some("rtl"), 2, 0.0);
    e.set_block_attr(p, p, "x-id", Some("7"), 2, 0.0);
    let list = at(&e, 2);
    e.set_block_attr(list, list, attr::START, Some("4"), 1, 0.0);
    // Bold typed across an Enter leaves bold block tokens behind it.
    e.apply_edit(list + 3, list + 3, "\nbold", 2, 0.0, Some(Marks::BOLD));
    let end = e.len();
    e.insert_table(end, 3, 3, 2, 0.0);
    let table = e.blocks(index_of(&e, TABLE), index_of(&e, TABLE) + 1)[0].pos;
    let cell = e.table_at(table).unwrap().cell_at(0, 0).unwrap().pos;
    e.apply_edit(cell, cell, "in a\ncell", 2, 0.0, None);
    e.set_mark_attr(cell, cell + 2, LINK, Some("https://a.example"), 1, 0.0);
    e.table_set_header_row(table, true, 1, 0.0);
    e.table_set_column_widths(table, &[80, 90, 100], 1, 0.0);
    e.table_merge_cells(table, 1, 0, 2, 1, 1, 0.0).unwrap();
    let p = at(&e, 0);
    e.apply_edit(p, p + 1, "", 2, 0.0, None);
    e
}

/// `e` through JSON into an editor that held something else.
fn reload(e: &Editor) -> Editor {
    let json = serde_json::to_string(&e.snapshot().unwrap()).unwrap();
    let mut out = Editor::new();
    out.load("old text", 9);
    out.apply_edit(1, 1, "x", 9, 0.0, None);
    out.load_snapshot(&serde_json::from_str(&json).unwrap())
        .unwrap();
    out
}

fn assert_same(a: &Editor, b: &Editor) {
    assert_eq!(a.blocks(0, a.block_count()), b.blocks(0, b.block_count()));
    assert_eq!(a.styled_spans(0, a.len()), b.styled_spans(0, b.len()));
    assert_eq!(a.doc_hash(), b.doc_hash());
    assert!(b.check_invariants() && b.tables_valid());
}

fn error(json: &str) -> String {
    let snap: Snapshot = serde_json::from_str(json).unwrap();
    let mut e = rich();
    e.undo().unwrap();
    let (hash, version) = (e.doc_hash(), e.collab_version());
    let steps = e.collab_sendable().unwrap().batch.changes.len();
    let err = e.load_snapshot(&snap).unwrap_err().to_string();
    assert_eq!((e.doc_hash(), e.collab_version()), (hash, version));
    assert_eq!(e.collab_sendable().unwrap().batch.changes.len(), steps);
    assert!(e.can_undo() && e.can_redo(), "history kept: {err}");
    err
}

#[test]
fn a_document_comes_back_exactly() {
    let e = rich();
    assert_same(&e, &reload(&e));
    assert_same(&e, &reload(&reload(&e)));
}

#[test]
fn a_load_starts_history_log_and_collab_over() {
    let mut e = reload(&rich());
    assert!(!e.can_undo() && !e.can_redo() && e.undo().is_none());
    assert!(e.change_log(10).is_empty() && e.collab_sendable().is_none());
    assert!(e.deletions(0, e.len()).is_empty(), "v1 leaves tombstones out");
    assert_eq!(e.collab_version(), 0);
    e.collab_join(42);
    assert_eq!(e.collab_version(), 42);

    let before = e.doc_hash();
    let p = at(&e, 1);
    e.apply_edit(p, p, "new", 5, 1.0, None);
    assert!(e.can_undo());
    e.undo().unwrap();
    assert_eq!(e.doc_hash(), before);
}

#[test]
fn text_after_a_nested_table_keeps_its_place() {
    // The parent goes on after the table, so its text is in two places.
    let json = r#"{"v":1,"blocks":[
        {"kind":0,"depth":0,"runs":[{"text":"before","author":1}]},
        {"kind":11,"depth":1,"tail":[{"text":"after","author":2,"marks":1}]},
        {"kind":12,"depth":2},{"kind":13,"depth":3},
        {"kind":0,"depth":4,"runs":[{"text":"cell","author":3}]},
        {"kind":0,"depth":0}]}"#;
    let mut e = Editor::new();
    e.load_snapshot(&serde_json::from_str(json).unwrap()).unwrap();
    assert_eq!(e.text_content(0, e.len()), "beforecellafter");
    // A table inside a paragraph is no longer valid, but older documents hold
    // some, so the snapshot has to carry one unchanged.
    assert!(e.check_invariants() && !e.tables_valid());
    let again = reload(&e);
    assert_eq!(e.blocks(0, e.block_count()), again.blocks(0, again.block_count()));
    assert_eq!(e.doc_hash(), again.doc_hash());
    let back = e.snapshot().unwrap();
    assert_eq!(back.blocks[1].tail[0].text, "after");
}

#[test]
fn the_json_is_the_documented_shape() {
    let mut e = Editor::new();
    e.load("ab\n", 3);
    let p = at(&e, 0);
    e.set_mark_attr(p, p + 1, COLOR, Some("red"), 3, 0.0);
    e.set_block_kind(p, p, BULLET, 3, 0.0);
    assert_eq!(
        serde_json::to_value(e.snapshot().unwrap()).unwrap(),
        serde_json::json!({"v": 1, "blocks": [
            {"kind": 9, "depth": 0, "attrs": {}, "runs": [
                {"text": "a", "marks": 0, "attrs": {"color": "red"}, "author": 3},
                {"text": "b", "marks": 0, "attrs": {}, "author": 3},
            ]},
            // No text to take an author from, so the tokens say theirs.
            {"kind": 0, "depth": 0, "attrs": {}, "runs": [],
             "open": {"marks": 0, "attrs": {}, "author": 3},
             "close": {"marks": 0, "attrs": {}, "author": 3}},
        ]})
    );
}

#[test]
fn unknown_keys_survive() {
    let json = r#"{"v":1,"blocks":[{"kind":0,"depth":0,"attrs":{"future":"a"},
        "runs":[{"text":"t","author":1,"attrs":{"future-key":"b"}}]}]}"#;
    let mut e = Editor::new();
    e.load_snapshot(&serde_json::from_str(json).unwrap()).unwrap();
    assert_eq!(e.block_attrs(0)["future"], "a");
    assert_eq!(reload(&e).snapshot(), e.snapshot());
    let b = &e.snapshot().unwrap().blocks[0];
    assert_eq!(b.runs[0].attrs["future-key"], "b");
}

#[test]
fn an_empty_snapshot_loads_like_empty_text() {
    let never_loaded = Editor::new().snapshot().unwrap();
    assert!(never_loaded.blocks.is_empty());
    let mut e = rich();
    e.load_snapshot(&never_loaded).unwrap();
    assert_eq!((e.block_count(), e.len()), (1, 2));
}

#[test]
fn a_bad_snapshot_is_refused_and_changes_nothing() {
    let table = |rows: &str| format!(r#"{{"v":1,"blocks":[{{"kind":11,"depth":0}}{rows}]}}"#);
    let row = r#",{"kind":12,"depth":1}"#;
    let cell = r#",{"kind":13,"depth":2},{"kind":0,"depth":3}"#;
    let wide = r#",{"kind":13,"depth":2,"attrs":{"colspan":"2"}},{"kind":0,"depth":3}"#;
    let one = |block: &str| format!(r#"{{"v":1,"blocks":[{block}]}}"#);
    let deep: Vec<String> = (0..17).map(|d| format!(r#"{{"kind":0,"depth":{d}}}"#)).collect();
    for (json, want) in [
        (r#"{"v":2,"blocks":[]}"#.to_string(), "version 2"),
        (one(r#"{"kind":42,"depth":0}"#), "block 0: kind 42 unknown"),
        (one(r#"{"kind":0,"depth":1}"#), "block 0: depth 1 skips"),
        (one(r#"{"kind":0,"depth":0},{"kind":0,"depth":2}"#), "block 1: depth 2 skips"),
        (one(&deep.join(",")), "block 16: depth 16 is past"),
        (table(""), "block 0: a table without rows"),
        (table(r#",{"kind":0,"depth":1}"#), "block 0: a table without rows"),
        (table(&format!(r#"{row}{cell}{cell}{row}{cell}"#)), "do not line up"),
        (table(&format!(r#"{row}{cell}{row}{wide}"#)), "do not line up"),
        (one(r#"{"kind":12,"depth":0}"#), "kind 12 does not go there"),
        (one(r#"{"kind":0,"depth":0},{"kind":13,"depth":1}"#), "kind 13 does not"),
        (one(r#"{"kind":0,"depth":0,"attrs":{"align":"up"}}"#), "not allowed for align"),
        (one(r#"{"kind":0,"depth":0,"attrs":{"a b":"c"}}"#), "malformed"),
        (one(r#"{"kind":0,"depth":0,"runs":[{"text":"a\nb","author":1}]}"#), "line break"),
        (one(r#"{"kind":0,"depth":0,"runs":[{"text":"a\ufdd0","author":1}]}"#), "token"),
        (one(r#"{"kind":0,"depth":0,"runs":[{"text":"a","author":1,"marks":128}]}"#), "unknown bit"),
        (
            one(r#"{"kind":0,"depth":0,"runs":[{"text":"a","author":1,"attrs":{"link":"javascript:x"}}]}"#),
            "not allowed for link",
        ),
        (one(r#"{"kind":0,"depth":0,"tail":[{"text":"a","author":1}]}"#), "outside every block"),
        (one(r#"{"kind":0,"depth":0,"open":{"author":1,"attrs":{"ins":"x"}}}"#), "not allowed for ins"),
    ] {
        let got = error(&json);
        assert!(got.contains(want), "{json}\n  gave {got:?}, not {want:?}");
    }
}

#[test]
fn a_document_waiting_for_a_peers_repair_has_no_snapshot() {
    let mut e = Editor::new();
    e.load("ab\ncd", 1);
    for (text, want) in [
        ("\u{FDD0}ab", "never closes"),
        ("\u{FDD0}a\u{FDD1}\u{FDD1}", "never opened"),
        ("\u{FDD0}a\u{FDD1}b", "text outside every block"),
    ] {
        e.doc = Doc::from_str(text);
        e.authors.seed_initial(e.doc.len(), 1);
        e.blocks = BlockTree::from_sorted([(0, PARAGRAPH)]);
        let err = e.snapshot().unwrap_err().to_string();
        assert!(err.contains(want), "{err}");
    }
}

#[test]
fn a_joiner_who_loads_a_snapshot_follows_the_batches_after_it() {
    use crate::collab::CollabServer;
    let mut server = CollabServer::new();
    let mut a = Editor::new();
    a.load("shared\ntext", 1);
    let send = |a: &mut Editor, server: &mut CollabServer| {
        let s = a.collab_sendable().unwrap();
        server.try_receive(s.version, s.batch.clone()).unwrap();
        a.collab_receive(s.batch.clone(), true, &[]);
        s.batch
    };
    a.set_block_kind(1, 1, H1, 1, 0.0);
    a.apply_edit(4, 4, "\n<>", 1, 0.0, None);
    send(&mut a, &mut server);

    let mut b = reload(&a);
    b.collab_join(a.collab_version());
    a.insert_table(3, 2, 2, 1, 0.0);
    a.set_mark_attr(1, 3, INS, Some("i:1:0"), 1, 0.0);
    let batch = send(&mut a, &mut server);
    b.collab_receive(batch, false, &[]);
    assert_eq!(b.collab_version(), a.collab_version());
    assert_same(&a, &b);
}

/// An authority with the document `text`, and `n` editors on it.
fn hosted(text: &str, n: usize) -> (crate::collab::CollabServer, Vec<Editor>) {
    let editors = (0..n).map(|_| {
        let mut e = Editor::new();
        e.load(text, 0);
        e
    });
    (crate::collab::CollabServer::new(), editors.collect())
}

/// Submit from each editor in turn until nobody has anything left to send.
fn sync(server: &mut crate::collab::CollabServer, editors: &mut [Editor]) {
    while editors.iter().any(|e| e.collab_sendable().is_some()) {
        for i in 0..editors.len() {
            for e in editors.iter_mut() {
                for batch in server.changes_since(e.collab_version()) {
                    e.try_collab_receive(batch, false, &[]).unwrap();
                }
            }
            if let Some(s) = editors[i].collab_sendable() {
                server.try_receive(s.version, s.batch.clone()).unwrap();
                editors[i].collab_receive(s.batch, true, &[]);
            }
        }
    }
    for e in editors.iter_mut() {
        for batch in server.changes_since(e.collab_version()) {
            e.try_collab_receive(batch, false, &[]).unwrap();
        }
    }
}

#[test]
fn a_restored_copy_reaches_peers_and_undoes_in_one_press() {
    let kept = rich();
    let snap = kept.snapshot().unwrap();
    let (mut server, mut eds) = hosted("a seed\nthe server had", 2);
    eds[1].insert_table(1, 2, 2, 2, 0.0);
    sync(&mut server, &mut eds);
    let before = eds[0].doc_hash();

    eds[0].restore_snapshot(&snap, 7, 0.0).unwrap();
    assert_same(&kept, &eds[0]);
    sync(&mut server, &mut eds);
    assert_same(&kept, &eds[1]);

    eds[0].undo().unwrap();
    assert_eq!(eds[0].doc_hash(), before);
    sync(&mut server, &mut eds);
    assert_eq!(eds[1].doc_hash(), before);
    eds[0].redo().unwrap();
    assert_same(&kept, &eds[0]);

    let bad = Snapshot { v: 9, ..snap };
    assert!(eds[0].restore_snapshot(&bad, 7, 0.0).is_err());
    assert_same(&kept, &eds[0]);
}

#[test]
fn a_restore_that_meets_a_peers_typing_converges() {
    let kept = rich();
    let snap = kept.snapshot().unwrap();
    for restore_first in [true, false] {
        let (mut server, mut eds) = hosted("a seed\nthe server had", 2);
        let (r, t) = if restore_first { (0, 1) } else { (1, 0) };
        eds[r].restore_snapshot(&snap, 7, 0.0).unwrap();
        eds[t].apply_edit(4, 4, "\u{1F600} mine\nand", 3, 0.0, None);
        eds[t].insert_table(2, 2, 2, 3, 0.0);
        sync(&mut server, &mut eds);
        assert_same(&eds[0], &eds[1]);
        let text = eds[0].text_content(0, eds[0].len());
        assert!(text.contains(" by two") && text.contains(" mine"), "{text}");
    }
}

#[test]
fn a_copy_written_in_parts_is_the_document_of_its_moment() {
    let mut e = rich();
    let whole = e.snapshot().unwrap();
    for units in [0, 1, 7, 40, usize::MAX] {
        let mut copy = e.copy_out().unwrap();
        let mut blocks = copy.next(units).unwrap();
        assert_eq!(blocks.len() == whole.blocks.len(), units == usize::MAX);
        e.apply_edit(1, 3, "changed since", 3, 0.0, None);
        loop {
            let more = copy.next(units).unwrap();
            if more.is_empty() {
                break;
            }
            assert_eq!(more[0].depth, 0);
            blocks.extend(more);
        }
        assert_eq!(blocks, whole.blocks);
        e.undo().unwrap();
    }
}

#[test]
fn a_part_of_a_snapshot_goes_in_with_its_authors_and_one_undo_takes_it_out() {
    let then = rich();
    let mut now = reload(&then);
    let table = then.blocks(index_of(&then, TABLE), index_of(&then, TABLE) + 1)[0].pos - 1;
    let last = now.len();
    now.apply_edit(1, 5, "Another", 4, 0.0, None);
    now.apply_edit(now.len() - 1, now.len() - 1, " in a cell", 4, 0.0, None);
    let (hash, grown) = (now.doc_hash(), now.len() - last);

    let mut snap = then.snapshot().unwrap();
    let from = snap.blocks.iter().position(|b| b.kind == TABLE).unwrap();
    let len = now.len();
    let tail = Snapshot { v: VERSION, blocks: snap.blocks.split_off(from) };
    now.begin_undo_group();
    now.put_snapshot((table + 3, len), &tail, None, 3, 1.0).unwrap();
    snap.blocks.truncate(1);
    // "Another" is where the title had four letters.
    now.put_snapshot((1, 8), &snap, Some((1, 5)), 3, 1.0).unwrap();
    now.end_undo_group();
    assert!(grown > 0);
    assert_same(&then, &now);
    now.undo().unwrap();
    assert_eq!(now.doc_hash(), hash);
}

#[test]
fn a_part_that_cuts_a_block_is_refused_and_changes_nothing() {
    let mut e = rich();
    let snap = e.snapshot().unwrap();
    let (hash, len) = (e.doc_hash(), e.len());
    let put = |e: &mut Editor, at, part| e.put_snapshot(at, &snap, part, 1, 0.0).unwrap_err().to_string();
    for at in [(1, len), (0, 3), (0, len + 1), (len, 0)] {
        put(&mut e, at, None);
    }
    for (at, part) in [((1, 2), (0, 2)), ((0, 0), (1, 2)), ((1, 2), (1, len)), ((1, len - 1), (1, 2)), ((1, 2), (3, 1))] {
        put(&mut e, at, Some(part));
    }
    assert_eq!((e.doc_hash(), e.can_redo()), (hash, false));
}

#[test]
fn clearing_history_keeps_the_steps_to_sync() {
    let mut e = Editor::new();
    e.load("seed", 1);
    e.apply_edit(1, 1, "a ", 1, 0.0, None);
    e.set_block_kind(1, 1, H1, 1, 0.0);
    e.undo().unwrap();
    assert!(e.can_undo() && e.can_redo());
    let steps = e.collab_sendable().unwrap().batch.changes.len();
    e.clear_history();
    assert!(!e.can_undo() && !e.can_redo());
    assert!(e.undo().is_none() && e.redo().is_none());
    assert_eq!(e.blocks(0, 1)[0].text, "a seed");
    assert_eq!(e.collab_sendable().unwrap().batch.changes.len(), steps);
}

#[test]
fn clearing_history_ends_a_typing_run() {
    let mut e = Editor::new();
    e.load("", 1);
    e.set_undo_coalesce_ms(1000.0);
    e.apply_edit(1, 1, "a", 1, 0.0, None);
    e.clear_history();
    e.apply_edit(2, 2, "b", 1, 10.0, None);
    e.undo().unwrap();
    assert_eq!(e.blocks(0, 1)[0].text, "a");
    assert!(!e.can_undo() && e.can_redo());
}

#[test]
fn an_undo_entry_keeps_its_id_and_an_edit_that_records_nothing_makes_none() {
    let mut e = Editor::new();
    e.load("hello world", 1);
    e.set_undo_coalesce_ms(1000.0);
    assert_eq!((e.undo_step(), e.redo_step()), (0, 0));
    e.apply_edit(1, 1, "a", 1, 0.0, None);
    let typed = e.undo_step();
    assert_ne!(typed, 0);
    e.apply_edit(2, 2, "b", 1, 1.0, None);
    assert_eq!(e.undo_step(), typed, "typing that went on is one entry");
    e.set_mark_attr(1, 3, "color", Some("#00aa00"), 1, 2.0);
    let green = e.undo_step();
    assert!(green > typed);
    e.set_mark_attr(1, 3, "color", Some("#00aa00"), 1, 3.0);
    assert_eq!(e.undo_step(), green, "green text made green");
    e.begin_undo_group();
    e.apply_edit(9, 14, "", 1, 4.0, None);
    let open = e.undo_step();
    e.end_undo_group();
    assert_eq!(e.undo_step(), open);

    e.undo().unwrap();
    assert_eq!((e.undo_step(), e.redo_step()), (green, open));

    // A peer deletes the green text, and its entry goes with it.
    let mut peer = Editor::new();
    peer.load("hello world", 1);
    let own = e.collab_sendable().unwrap().batch;
    peer.collab_receive(own.clone(), false, &[]);
    e.collab_receive(own, true, &[]);
    peer.apply_edit(1, 3, "", 2, 0.0, None);
    let theirs = peer.collab_sendable().unwrap().batch;
    e.collab_receive(theirs, false, &[]);
    assert!(e.undo_step() < green);
    assert_eq!(e.redo_step(), open);
    e.redo().unwrap();
    assert_eq!((e.undo_step(), e.redo_step()), (open, 0));
}

#[test]
fn clearing_history_inside_an_undo_group_leaves_a_working_editor() {
    let mut e = Editor::new();
    e.load("x", 1);
    e.begin_undo_group();
    e.apply_edit(1, 1, "a", 1, 0.0, None);
    assert!(e.can_undo(), "an open group can be undone");
    e.clear_history();
    assert!(!e.can_undo());
    e.end_undo_group();
    e.apply_edit(1, 1, "b", 1, 0.0, None);
    e.undo().unwrap();
    assert_eq!(e.blocks(0, 1)[0].text, "ax");
}

#[test]
fn lists_and_tables_inside_a_cell_survive() {
    let mut e = rich();
    let i = index_of(&e, CELL);
    let p = at(&e, i + 1);
    e.set_block_kind(p, p, BULLET, 2, 0.0);
    e.insert_table(p, 1, 2, 1, 0.0);
    assert_same(&e, &reload(&e));
}

#[derive(Clone, Debug)]
enum Op {
    Type(usize, usize, &'static str, AuthorId, Option<u8>),
    Mark(usize, usize, usize),
    MarkAttr(usize, usize, usize),
    Kind(usize, u8),
    BlockAttr(usize, usize),
    Table(usize, usize, usize),
    Merge(usize),
    DeleteRow(usize, usize),
    Undo,
    Redo,
}

fn op() -> impl proptest::strategy::Strategy<Value = Op> {
    use proptest::prelude::*;
    let text = prop::sample::select(vec!["a", "\n", "x\ny", "\u{1F600}", "", "\n\n"]);
    let pos = || 0usize..400;
    prop_oneof![
        5 => (pos(), 0usize..12, text, 1u16..4, prop::option::of(0u8..4))
            .prop_map(|(p, n, t, a, m)| Op::Type(p, n, t, a, m)),
        2 => (pos(), 0usize..20, 0usize..7).prop_map(|(p, n, b)| Op::Mark(p, n, b)),
        2 => (pos(), 0usize..20, 0usize..5).prop_map(|(p, n, k)| Op::MarkAttr(p, n, k)),
        1 => (pos(), 0u8..11).prop_map(|(p, k)| Op::Kind(p, k)),
        1 => (pos(), 0usize..4).prop_map(|(p, k)| Op::BlockAttr(p, k)),
        1 => (pos(), 1usize..4, 1usize..4).prop_map(|(p, r, c)| Op::Table(p, r, c)),
        1 => pos().prop_map(Op::Merge),
        1 => (pos(), 0usize..3).prop_map(|(p, r)| Op::DeleteRow(p, r)),
        1 => Just(Op::Undo),
        1 => Just(Op::Redo),
    ]
}

fn run(e: &mut Editor, op: &Op) {
    const MARKS: [(&str, &str); 5] = [
        (LINK, "https://a.example"),
        (COMMENT, "t1"),
        (INS, "i:1:0"),
        ("del", "d:2:0"),
        ("x-ref", ""),
    ];
    const BLOCKS: [(&str, &str); 4] = [
        (attr::ALIGN, "right"),
        (attr::LINE_HEIGHT, "1.5"),
        (attr::SPLIT, "s:1:0"),
        ("x-id", "a b"),
    ];
    let len = e.len();
    let p = |x: usize| x % (len + 1);
    match *op {
        Op::Type(at, n, text, by, marks) => {
            e.apply_edit(p(at), (p(at) + n).min(len), text, by, 0.0, marks);
        }
        Op::Mark(at, n, bit) => {
            e.toggle_mark(p(at), p(at) + n, Marks::BITS[bit], true, 1, 0.0);
        }
        Op::MarkAttr(at, n, k) => {
            e.set_mark_attr(p(at), p(at) + n, MARKS[k].0, Some(MARKS[k].1), 2, 0.0);
        }
        Op::Kind(at, kind) => {
            e.set_block_kind(p(at), p(at), kind, 1, 0.0);
        }
        Op::BlockAttr(at, k) => {
            e.set_block_attr(p(at), p(at), BLOCKS[k].0, Some(BLOCKS[k].1), 1, 0.0);
        }
        Op::Table(at, rows, cols) => {
            e.insert_table(p(at), rows, cols, 2, 0.0);
        }
        Op::Merge(at) => {
            e.table_merge_cells(p(at), 0, 0, 1, 1, 1, 0.0);
        }
        Op::DeleteRow(at, row) => {
            e.table_delete_row(p(at), row, 1, 0.0);
        }
        Op::Undo => {
            e.undo();
        }
        Op::Redo => {
            e.redo();
        }
    }
}

proptest::proptest! {
    #[test]
    fn any_edited_document_comes_back_exactly(
        ops in proptest::collection::vec(op(), 1..30)
    ) {
        let mut e = Editor::new();
        e.load("one\ntwo\nthree", 1);
        for op in &ops {
            run(&mut e, op);
        }
        match e.snapshot() {
            Ok(_) => assert_same(&e, &reload(&e)),
            // Only a table no editor action should leave may be refused.
            Err(err) => assert!(
                !e.validate() || !e.tables_valid() || err.reason.contains("without rows"),
                "{err}"
            ),
        }
    }

    #[test]
    fn any_copy_restores_over_any_document(
        ops in proptest::collection::vec(op(), 1..20),
        over in proptest::collection::vec(op(), 0..10),
    ) {
        let mut kept = Editor::new();
        kept.load("one\ntwo\nthree", 1);
        for op in &ops {
            run(&mut kept, op);
        }
        let Ok(snap) = kept.snapshot() else {
            return Ok(());
        };
        let (mut server, mut eds) = hosted("un\ndeux", 2);
        for op in &over {
            run(&mut eds[0], op);
        }
        let before = eds[0].doc_hash();
        eds[0].restore_snapshot(&snap, 7, 0.0).unwrap();
        assert_same(&kept, &eds[0]);
        sync(&mut server, &mut eds);
        assert_same(&kept, &eds[1]);
        eds[0].undo();
        assert_eq!(eds[0].doc_hash(), before);
    }
}
