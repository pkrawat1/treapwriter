//! What a host builds on: the change feed (`last_changes`, `map_positions`)
//! and edits that undo skips (`begin_untracked`).

use proptest::prelude::*;
use treapwriter_core::block::{H1, H2, TABLE};
use treapwriter_core::{Applied, Assoc, CollabServer, Editor, Marks, TextChange};

fn editor(text: &str) -> Editor {
    let mut e = Editor::new();
    e.load(text, 9);
    e
}

fn change(from: usize, del_len: usize, ins_len: usize) -> TextChange {
    TextChange {
        from,
        del_len,
        ins_len,
    }
}

/// Flat position of `needle`'s first unit plus `off`.
fn at(e: &Editor, needle: &str, off: usize) -> usize {
    let text = e.text(0, e.len());
    let byte = text.find(needle).unwrap_or_else(|| panic!("no {needle:?} in {text:?}"));
    text[..byte].encode_utf16().count() + off
}

fn paragraphs(e: &Editor) -> Vec<String> {
    e.blocks(0, e.block_count()).into_iter().map(|b| b.text).collect()
}

/// Ship everything `from` has unconfirmed to `to`, and confirm it.
fn send(from: &mut Editor, to: &mut Editor) {
    if let Some(s) = from.collab_sendable() {
        to.collab_receive(s.batch.clone(), false, &[]);
        from.collab_receive(s.batch, true, &[]);
    }
}

// ---------------------------------------------------------------------------
// Change feed
// ---------------------------------------------------------------------------

#[test]
fn typing_is_reported_as_one_change() {
    assert_eq!(Editor::new().last_changes(), Applied::default());
    let mut e = editor("hello world");
    let seq = e.change_seq();
    assert_eq!(e.last_changes().changes, []);
    e.apply_edit(3, 3, "ab", 1, 0.0, None);
    let want = Applied {
        seq: seq + 1,
        remote: false,
        changes: vec![change(3, 0, 2)],
    };
    assert_eq!(e.last_changes(), want);
    // What changes no text is no application.
    e.toggle_mark(1, 4, 1, true, 1, 1.0);
    e.set_block_kind(1, 1, 1, 1, 2.0);
    e.apply_edit(5, 5, "", 1, 3.0, None);
    assert_eq!(e.last_changes(), want);
    // An astral character is two units, as everywhere else.
    e.apply_edit(1, 3, "\u{1F600}", 1, 4.0, None);
    assert_eq!(e.last_changes().changes, [change(1, 2, 2)]);
    assert_eq!(e.change_seq(), seq + 2);
}

#[test]
fn positions_map_through_everything_since_a_seq() {
    let mut e = editor("hello brave world");
    let seq = e.change_seq();
    e.apply_edit(0, 0, "\u{1F600}\u{1F600}", 1, 0.0, None);
    assert_eq!(e.map_positions(&[7, 12], seq, Assoc::After), Some(vec![11, 16]));
    // Through a delete around the first position, an undo and a redo.
    e.apply_edit(9, 13, "", 1, 1.0, None);
    assert_eq!(e.map_positions(&[7, 12], seq, Assoc::After), Some(vec![9, 12]));
    // The first position sat in the deleted text, so it stays where that
    // collapsed to when the undo brings the text back.
    e.undo();
    e.undo();
    assert_eq!(e.map_positions(&[7, 12], seq, Assoc::After), Some(vec![9, 12]));
    e.redo();
    assert_eq!(e.map_positions(&[7, 12], seq, Assoc::After), Some(vec![13, 16]));
    assert_eq!(e.map_positions(&[7, 12], e.change_seq(), Assoc::After), Some(vec![7, 12]));
    assert_eq!(e.map_positions(&[7], e.change_seq() + 1, Assoc::After), None);

    // An insert on a position goes before or after it, as asked.
    let seq = e.change_seq();
    e.apply_edit(6, 6, "xy", 1, 2.0, None);
    assert_eq!(e.map_positions(&[6], seq, Assoc::After), Some(vec![8]));
    assert_eq!(e.map_positions(&[6], seq, Assoc::Before), Some(vec![6]));
}

#[test]
fn a_remote_batch_is_one_remote_application() {
    let mut a = editor("one\ntwo");
    let mut b = editor("one\ntwo");
    b.apply_edit(1, 1, "X", 2, 0.0, None);
    let p = at(&b, "two", 0);
    b.apply_edit(p, p + 1, "\u{1F600}", 2, 1.0, None);
    let seq = a.change_seq();
    let anchor = at(&a, "wo", 0);
    send(&mut b, &mut a);
    let last = a.last_changes();
    assert_eq!((last.seq, last.remote), (seq + 1, true));
    assert_eq!(last.changes, [change(1, 0, 1), change(p, 1, 2)]);
    assert_eq!(a.map_positions(&[anchor], seq, Assoc::After), Some(vec![at(&a, "wo", 0)]));
    // Our own batch coming back changes nothing here.
    a.apply_edit(1, 1, "Y", 1, 2.0, None);
    let s = a.collab_sendable().unwrap();
    let seq = a.change_seq();
    a.collab_receive(s.batch, true, &[]);
    assert_eq!(a.change_seq(), seq);
    assert!(!a.last_changes().remote);
}

#[test]
fn a_remote_batch_and_the_repair_it_needs_are_one_application() {
    // A types into a paragraph B deletes: A's text survives outside every
    // block and A's repair wraps it, all inside one receive.
    let mut a = editor("one\ntwo\nthree");
    let mut b = editor("one\ntwo\nthree");
    let p = at(&a, "two", 0);
    a.apply_edit(p + 1, p + 1, "X", 1, 0.0, None);
    b.apply_edit(p - 1, p + 4, "", 2, 0.0, None);
    let seq = a.change_seq();
    let anchor = at(&a, "three", 2);
    let batch = b.collab_sendable().unwrap().batch;
    a.collab_receive(batch, false, &[]);
    assert_eq!(paragraphs(&a), ["one", "X", "three"]);
    let last = a.last_changes();
    assert_eq!((last.seq, last.remote), (seq + 1, true));
    assert!(last.changes.len() >= 2, "{:?}", last.changes);
    assert_eq!(a.map_positions(&[anchor], seq, Assoc::After), Some(vec![at(&a, "three", 2)]));
}

#[test]
fn an_undo_group_an_undo_and_a_redo_are_one_application_each() {
    let mut e = editor("abcdef");
    let seq = e.change_seq();
    e.begin_undo_group();
    e.apply_edit(1, 1, "X", 1, 0.0, None);
    e.apply_edit(4, 4, "YY", 1, 1.0, None);
    e.end_undo_group();
    assert_eq!(e.last_changes().changes, [change(1, 0, 1), change(4, 0, 2)]);
    assert_eq!(e.change_seq(), seq + 1);
    e.undo();
    assert_eq!(e.last_changes().changes, [change(4, 2, 0), change(1, 1, 0)]);
    e.redo();
    assert_eq!(e.last_changes().changes, [change(1, 0, 1), change(4, 0, 2)]);
    assert_eq!(e.change_seq(), seq + 3);

    // Looked at while the group is open: closed there, the rest is the next.
    e.begin_undo_group();
    e.apply_edit(1, 1, "a", 1, 2.0, None);
    let seq = e.last_changes().seq;
    e.apply_edit(1, 1, "b", 1, 3.0, None);
    e.apply_edit(1, 1, "c", 1, 4.0, None);
    e.end_undo_group();
    assert_eq!(e.last_changes().seq, seq + 1);
    assert_eq!(e.last_changes().changes.len(), 2);
    assert_eq!(e.map_positions(&[2], seq, Assoc::After), Some(vec![4]));

    // A table op is one application however many changes it takes.
    let mut e = editor("ab");
    e.insert_table(1, 2, 2, 1, 0.0);
    let table = e.blocks(0, e.block_count()).into_iter().find(|b| b.kind == TABLE).unwrap().pos;
    let seq = e.change_seq();
    assert!(e.table_insert_column(table, 0, true, 1, 1.0).is_some());
    assert_eq!(e.change_seq(), seq + 1);
    assert!(e.last_changes().changes.len() >= 2);
}

#[test]
fn a_seq_from_before_a_load_or_out_of_the_window_maps_to_none() {
    let mut e = editor("hello");
    e.apply_edit(1, 1, "a", 1, 0.0, None);
    let seq = e.change_seq();
    e.load("other", 1);
    assert_eq!(e.map_positions(&[2], seq, Assoc::After), None);
    assert_eq!(e.last_changes().changes, []);
    let seq = e.change_seq();
    for i in 0..1100 {
        e.apply_edit(1, 1, "a", 1, i as f64, None);
    }
    assert_eq!(e.map_positions(&[2], seq, Assoc::After), None);
    assert_eq!(e.map_positions(&[2], e.change_seq() - 1000, Assoc::After), Some(vec![1002]));
}

/// Every unit of the old text that `changes` keep, at the index they say it
/// ends up; `None` for units they inserted.
fn replay(old: &[u16], changes: &[TextChange]) -> Vec<Option<(usize, u16)>> {
    let mut cur: Vec<Option<(usize, u16)>> = old.iter().copied().enumerate().map(Some).collect();
    for c in changes {
        assert!(c.from + c.del_len <= cur.len(), "{c:?} past the end of {}", cur.len());
        cur.splice(c.from..c.from + c.del_len, std::iter::repeat(None).take(c.ins_len));
    }
    cur
}

fn units(e: &Editor) -> Vec<u16> {
    e.text(0, e.len()).encode_utf16().collect()
}

/// The user's edits, the host's and a peer's as `(kind, place, span, token)`.
/// Whatever one call changes, the feed's changes turn the text from before the
/// call into the text after it, and `map_positions` puts every surviving unit
/// where it really is.
fn feed_accounts_for(ops: Vec<(u8, u16, usize, usize)>) -> Result<(), TestCaseError> {
    let tokens = ["a", "\u{1F600}", "\n", "bc", "x\ny"];
    let initial = "one\ntwo \u{1F680}\nthree";
    let mut e = editor(initial);
    let mut peer = editor(initial);
    let mut server = CollabServer::new();
    for (t, (kind, raw, span, token)) in ops.into_iter().enumerate() {
        let seq = e.change_seq();
        let old = units(&e);
        let from = raw as usize % (e.len() + 1);
        let to = (from + span).min(e.len());
        let time = t as f64;
        match kind {
            0..=2 => drop(e.apply_edit(from, from, tokens[token], 1, time, None)),
            3 => drop(e.apply_edit(from, to, "", 1, time, None)),
            4 => drop(e.apply_edit(from, to, tokens[token], 1, time, None)),
            5 => drop(e.undo()),
            6 => drop(e.redo()),
            7 => drop(e.insert_table(from, 2, 2, 1, time)),
            8 => {
                let table = e.blocks(0, e.block_count()).into_iter().find(|b| b.kind == TABLE);
                if let Some(t) = table {
                    match token {
                        0 => drop(e.table_insert_row(t.pos, span, true, 1, time)),
                        1 => drop(e.table_delete_row(t.pos, span, 1, time)),
                        2 => drop(e.table_insert_column(t.pos, span, false, 1, time)),
                        3 => drop(e.table_merge_cells(t.pos, 0, 0, 1, 1, 1, time)),
                        _ => drop(e.table_delete(t.pos, 1, time)),
                    }
                }
            }
            9 => {
                e.begin_untracked();
                e.apply_edit(from, to, tokens[token], 1, time, None);
                e.end_untracked();
            }
            _ => {
                // The peer edits, and its batch reaches us through the
                // server, rebased over whatever we have not sent.
                let pf = raw as usize % (peer.len() + 1);
                peer.apply_edit(pf, (pf + span).min(peer.len()), tokens[token], 2, time, None);
                for _ in 0..4 {
                    for batch in server.changes_since(peer.collab_version()) {
                        let own = batch.author == 2;
                        peer.collab_receive(batch, own, &[]);
                    }
                    match peer.collab_sendable() {
                        Some(s) => drop(server.try_receive(s.version, s.batch)),
                        None => break,
                    }
                }
                for batch in server.changes_since(e.collab_version()) {
                    let own = batch.author != 2;
                    // One batch, one application: check each on its own.
                    let (seq, old) = (e.change_seq(), units(&e));
                    e.collab_receive(batch, own, &[]);
                    prop_assert!(e.change_seq() <= seq + 1);
                    check(&e, seq, &old, !own)?;
                }
                if kind == 11 {
                    if let Some(s) = e.collab_sendable() {
                        let _ = server.try_receive(s.version, s.batch);
                    }
                }
                continue;
            }
        }
        prop_assert!(e.change_seq() <= seq + 1, "one call made {} applications", e.change_seq() - seq);
        check(&e, seq, &old, false)?;
        prop_assert!(e.check_invariants());
    }
    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(ProptestConfig::default().cases / 2))]

    #[test]
    fn the_feed_accounts_for_every_unit(
        ops in prop::collection::vec((0u8..12, any::<u16>(), 0usize..7, 0usize..5), 1..40),
    ) {
        feed_accounts_for(ops)?;
    }
}

/// The merge moves the smiley. With that gone, what the peer deletes of the
/// block around it was taken for one half of the smiley in the undo of the
/// merge, and the core ended with a panic.
#[test]
fn a_peers_delete_around_moved_text_that_the_host_deleted() {
    let (host, merge) = ((9, 12, 5, 0), (8, 0, 0, 3));
    let table = [(11, 0, 0, 0), (7, 10, 0, 0), (0, 11, 0, 1), merge, (11, 0, 0, 0)];
    let around = [(10, 0, 1, 1), (10, 0, 0, 1), (8, 0, 0, 1), host, (10, 14, 1, 0)];
    feed_accounts_for([table, around].concat()).unwrap();
}

fn check(e: &Editor, seq: u64, old: &[u16], remote: bool) -> Result<(), TestCaseError> {
    let new = units(e);
    if e.change_seq() == seq {
        prop_assert_eq!(old, &new[..], "the text changed and the feed did not");
        return Ok(());
    }
    let last = e.last_changes();
    prop_assert_eq!(last.remote, remote);
    let kept = replay(old, &last.changes);
    prop_assert_eq!(kept.len(), new.len());
    for (now, unit) in kept.iter().enumerate() {
        let Some((was, unit)) = *unit else { continue };
        prop_assert_eq!(unit, new[now], "unit {} of the old text", was);
        let before = e.map_positions(&[was], seq, Assoc::After).unwrap()[0];
        let after = e.map_positions(&[was + 1], seq, Assoc::Before).unwrap()[0];
        prop_assert_eq!((before, after), (now, now + 1), "unit {} of the old text", was);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Untracked edits
// ---------------------------------------------------------------------------

#[test]
fn undo_skips_an_untracked_edit_and_takes_the_users_edit_before_it() {
    let mut e = editor("hello world");
    let end = at(&e, "world", 5);
    e.apply_edit(end, end, " again", 1, 0.0, None);
    e.begin_untracked();
    e.apply_edit(1, 1, "\u{1F600}[auto] ", 1, 1.0, None);
    e.end_untracked();
    assert_eq!(paragraphs(&e), ["\u{1F600}[auto] hello world again"]);
    assert_eq!(e.undo_step(), 1, "the untracked edit made no entry");

    let caret = e.undo().unwrap();
    assert_eq!(paragraphs(&e), ["\u{1F600}[auto] hello world"]);
    assert_eq!(caret, at(&e, "world", 5));
    assert!(!e.can_undo());
    e.redo();
    assert_eq!(paragraphs(&e), ["\u{1F600}[auto] hello world again"]);
}

/// A host fills in an address inside the image the user pasted.
#[test]
fn undo_takes_a_hosts_text_inside_the_users_own_with_it() {
    let mut e = editor("one two");
    let p = at(&e, " two", 0);
    e.apply_edit(p, p, "\n![\u{1F600}](wait)\n", 1, 0.0, None);
    let typed = at(&e, "one", 0);
    e.apply_edit(typed, typed, "zero ", 1, 1.0, None);
    e.begin_untracked();
    let p = at(&e, "wait", 0);
    e.apply_edit(p, p + 4, "https://x.test/\u{1F601}.png", 1, 2.0, None);
    // A second edit, inside what the first one put in.
    let p = at(&e, ".png", 0);
    e.apply_edit(p, p, "-2", 1, 3.0, None);
    e.end_untracked();
    let done = ["zero one", "![\u{1F600}](https://x.test/\u{1F601}-2.png)", " two"];
    assert_eq!(paragraphs(&e), done);
    e.undo();
    assert_eq!(paragraphs(&e), ["one", done[1], " two"]);
    e.undo();
    assert_eq!(paragraphs(&e), ["one two"]);
    e.redo();
    assert_eq!(paragraphs(&e), ["one", done[1], " two"]);
    e.redo();
    assert_eq!(paragraphs(&e), done);
}

/// Text the user had deleted by then comes back beside the host's, and that
/// does not put the host's inside what the user typed.
#[test]
fn undo_leaves_a_hosts_text_that_followed_all_the_user_had_left() {
    let mut e = Editor::new();
    e.load("", 7);
    e.apply_edit(1, 1, "see page twelve", 1, 10_000.0, None);
    e.apply_edit(10, 16, "12", 1, 20_000.0, None);
    e.apply_edit(10, 12, "", 1, 30_000.0, None);
    e.begin_untracked();
    e.apply_edit(10, 10, "[host note]", 1, 40_000.0, None);
    e.end_untracked();
    let text = |e: &Editor| e.text(1, e.len() - 1);
    assert_eq!(text(&e), "see page [host note]");
    while e.undo().is_some() {
        assert!(text(&e).contains("[host note]"), "{}", text(&e));
    }
    assert_eq!(text(&e), "[host note]");
    while e.redo().is_some() {}
    assert_eq!(text(&e), "see page [host note]");
}

/// What a host made of the user's styled text is there again after undo and
/// redo, as it was before them.
#[test]
fn redo_brings_back_the_styles_a_host_left_and_not_those_it_took_off() {
    let mut e = Editor::new();
    e.load("one\ntwo", 7);
    e.begin_undo_group();
    e.apply_edit(4, 4, "XY", 1, 10_000.0, None);
    e.set_mark_attr(4, 6, "color", Some("red"), 1, 10_000.0);
    e.end_undo_group();
    e.toggle_mark(4, 6, Marks::BOLD, true, 1, 20_000.0);
    e.set_block_attr(8, 8, "align", Some("center"), 1, 30_000.0);
    e.set_block_kind(8, 8, H1, 1, 40_000.0);
    e.begin_untracked();
    e.set_mark_attr(4, 5, "color", None, 1, 50_000.0);
    e.toggle_mark(4, 5, Marks::BOLD, false, 1, 50_000.0);
    e.set_block_attr(8, 8, "align", Some("right"), 1, 50_000.0);
    e.set_block_kind(8, 8, H2, 1, 50_000.0);
    e.end_untracked();
    let (before, start) = (e.doc_hash(), e.styled_spans(0, e.len()));
    while e.undo().is_some() {}
    assert_eq!(paragraphs(&e), ["one", "two"]);
    while e.redo().is_some() {}
    assert_eq!(e.styled_spans(0, e.len()), start);
    assert_eq!(e.doc_hash(), before);
}

/// At the edge of the user's text it is the host's own, and so is a peer's
/// anywhere.
#[test]
fn undo_leaves_text_beside_the_users_own_and_a_peers_inside_it() {
    let mut a = editor("hello world");
    let mut b = editor("hello world");
    let p = at(&a, " world", 0);
    a.apply_edit(p, p, "XY", 1, 0.0, None);
    send(&mut a, &mut b);
    a.begin_untracked();
    a.apply_edit(p, p, "<", 1, 1.0, None);
    a.apply_edit(p + 3, p + 3, ">", 1, 2.0, None);
    a.end_untracked();
    let p = at(&b, "Y", 0);
    b.apply_edit(p, p, "-", 2, 0.0, None);
    send(&mut b, &mut a);
    assert_eq!(paragraphs(&a), ["hello<X-Y> world"]);
    a.undo();
    assert_eq!(paragraphs(&a), ["hello<-> world"]);
}

#[test]
fn an_untracked_edit_keeps_redo_and_reaches_peers() {
    let mut a = editor("hello world");
    let mut b = editor("hello world");
    let end = at(&a, "world", 5);
    a.apply_edit(end, end, "!", 1, 0.0, None);
    a.undo();
    assert!(a.can_redo());
    a.begin_untracked();
    a.apply_edit(1, 1, ">> ", 1, 1.0, None);
    // A delete, and a split: neither is the user's.
    let p = at(&a, "hello", 0);
    a.apply_edit(p, p + 1, "", 1, 2.0, None);
    let p = at(&a, " world", 0);
    a.apply_edit(p, p, "\n", 1, 3.0, None);
    a.end_untracked();
    assert!(a.can_redo(), "an untracked edit is not a new edit of the user's");
    assert!(!a.can_undo());
    a.redo();
    assert_eq!(paragraphs(&a), [">> ello", " world!"]);
    send(&mut a, &mut b);
    assert_eq!(paragraphs(&b), paragraphs(&a));
    assert_eq!(a.doc_hash(), b.doc_hash());
    a.undo();
    assert_eq!(paragraphs(&a), [">> ello", " world"]);
}

#[test]
fn an_untracked_delete_of_typed_text_takes_it_out_of_its_undo_entry() {
    let mut e = editor("abc");
    e.set_undo_coalesce_ms(1000.0);
    e.apply_edit(1, 1, "XY", 1, 0.0, None);
    e.apply_edit(3, 3, "Z", 1, 1.0, None);
    e.begin_untracked();
    e.apply_edit(2, 3, "", 1, 2.0, None);
    e.end_untracked();
    assert_eq!(paragraphs(&e), ["XZabc"]);
    // The host cut into the run, so the next key is a new entry.
    e.apply_edit(3, 3, "W", 1, 3.0, None);
    assert_eq!(paragraphs(&e), ["XZWabc"]);
    e.undo();
    assert_eq!(paragraphs(&e), ["XZabc"]);
    e.undo();
    assert_eq!(paragraphs(&e), ["abc"]);
    assert!(!e.can_undo());
}

#[test]
fn text_put_where_a_group_took_a_selection_away_joins_its_undo_entry() {
    for (told, back) in [(true, "abc"), (false, "c")] {
        let mut e = editor("abc");
        e.set_undo_coalesce_ms(500.0);
        e.begin_undo_group();
        e.apply_edit(1, 3, "", 1, 0.0, None);
        e.end_undo_group();
        // An input method took its time over the text.
        if told {
            e.start_typing_run(1, 1, 1, 9000.0);
        }
        e.apply_edit(1, 1, "X", 1, 9000.0, None);
        assert_eq!(paragraphs(&e), ["Xc"]);
        e.undo();
        assert_eq!(paragraphs(&e), [back]);
    }
}

#[test]
fn an_untracked_edit_elsewhere_does_not_split_the_users_typing_run() {
    let mut e = editor("abc\ndef");
    e.set_undo_coalesce_ms(1000.0);
    let p = at(&e, "def", 3);
    e.apply_edit(p, p, "x", 1, 0.0, None);
    e.begin_untracked();
    e.apply_edit(1, 1, "\u{1F600}", 1, 1.0, None);
    e.end_untracked();
    let p = at(&e, "defx", 4);
    e.apply_edit(p, p, "y", 1, 2.0, None);
    assert_eq!(paragraphs(&e), ["\u{1F600}abc", "defxy"]);
    e.undo();
    assert_eq!(paragraphs(&e), ["\u{1F600}abc", "def"]);
    assert!(!e.can_undo());
}

#[test]
fn an_untracked_edit_inside_an_open_undo_group_leaves_the_group_whole() {
    let mut e = editor("abcdef");
    e.begin_undo_group();
    e.apply_edit(2, 2, "X", 1, 0.0, None);
    e.begin_untracked();
    e.begin_untracked();
    e.apply_edit(1, 1, "__", 1, 1.0, None);
    e.end_untracked();
    e.insert_table(e.len() - 1, 1, 1, 1, 2.0);
    e.end_untracked();
    let p = at(&e, "X", 1);
    e.apply_edit(p, p, "Y", 1, 3.0, None);
    e.end_undo_group();
    assert_eq!(paragraphs(&e)[0], "__aXYbcdef");
    e.undo();
    assert_eq!(paragraphs(&e)[0], "__abcdef");
    assert_eq!(e.blocks(0, e.block_count()).iter().filter(|b| b.kind == TABLE).count(), 1);
    assert!(!e.can_undo());
    assert!(e.check_invariants());
}

/// The document cannot be without a paragraph, so the redo that takes out the
/// only one gets an empty one from a repair. The user has no part in that one,
/// and what the host writes in it stays when the redo is undone.
#[test]
fn undo_leaves_untracked_text_in_the_paragraph_a_redo_had_to_make() {
    let mut e = editor("one\ntwo");
    e.apply_edit(0, 1, "", 1, 0.0, None);
    assert_eq!(paragraphs(&e), ["two"]);
    e.undo();
    e.begin_untracked();
    let p = at(&e, "two", 0);
    e.apply_edit(p - 1, p + 1, "", 1, 1.0, None);
    e.end_untracked();
    assert_eq!(paragraphs(&e), ["one"]);
    e.redo();
    assert_eq!(paragraphs(&e), [""]);
    e.begin_untracked();
    e.apply_edit(1, 1, "host", 1, 2.0, None);
    e.end_untracked();
    for _ in 0..2 {
        e.undo();
        assert_eq!(paragraphs(&e), ["host", "one"]);
        e.redo();
        assert_eq!(paragraphs(&e), ["host"]);
    }
    assert!(e.check_invariants());
}

proptest! {
    // The user types lower case, the host types upper case untracked, and
    // either deletes. Undoing everything leaves no lower case, every digit
    // of the seed and every upper case letter except what the host itself
    // deleted, and redoing everything brings the text back. Not always the
    // paragraph breaks: an undo that lands in a paragraph the host joined
    // is rebalanced by a repair, and a repair is no undo entry.
    #[test]
    fn undoing_everything_leaves_exactly_what_the_host_did(
        ops in prop::collection::vec((0u8..10, any::<u16>(), 0usize..5), 1..40),
    ) {
        let mut e = editor("0123\n4567\u{1F600}\n89");
        let mut want: Vec<char> = "0123456789\u{1F600}".chars().collect();
        let (mut lower, mut upper) = (b'a', b'A');
        let visible = |e: &Editor| -> Vec<char> { e.text_content(0, e.len()).chars().collect() };
        for (t, (kind, raw, span)) in ops.into_iter().enumerate() {
            let from = raw as usize % (e.len() + 1);
            let to = (from + span).min(e.len());
            let time = t as f64 * 10_000.0;
            match kind {
                0..=2 => {
                    e.apply_edit(from, from, &(lower as char).to_string(), 1, time, None);
                    lower = if lower == b'z' { b'a' } else { lower + 1 };
                }
                3 => drop(e.apply_edit(from, to, "", 1, time, None)),
                4 => drop(e.apply_edit(from, from, "\n", 1, time, None)),
                5 => drop(e.undo()),
                6 => drop(e.redo()),
                7 | 8 => {
                    e.begin_untracked();
                    e.apply_edit(from, from, &(upper as char).to_string(), 1, time, None);
                    e.end_untracked();
                    want.push(upper as char);
                    upper = if upper == b'Z' { b'A' } else { upper + 1 };
                }
                _ => {
                    let before = visible(&e);
                    e.begin_untracked();
                    e.apply_edit(from, to, "", 1, time, None);
                    e.end_untracked();
                    // What the host deleted stays deleted, whoever typed it.
                    let mut after = visible(&e);
                    for ch in before {
                        match after.iter().position(|&c| c == ch) {
                            Some(i) => drop(after.swap_remove(i)),
                            None => {
                                if let Some(i) = want.iter().position(|&c| c == ch) {
                                    want.swap_remove(i);
                                }
                            }
                        }
                    }
                }
            }
            prop_assert!(e.check_invariants());
        }
        // What an earlier undo left to redo comes back first, or the redos
        // at the end would bring back more than the undos took.
        while e.redo().is_some() {}
        let full = e.text_content(0, e.len());
        while e.undo().is_some() {}
        prop_assert!(e.check_invariants());
        let mut got = visible(&e);
        got.sort_unstable();
        want.sort_unstable();
        prop_assert_eq!(got, want);
        // Not one redo per undo: a redo that only rejoined two paragraphs
        // is gone if a repair already did.
        while e.redo().is_some() {}
        prop_assert!(e.check_invariants());
        prop_assert_eq!(e.text_content(0, e.len()), full);
    }
}

// ---------------------------------------------------------------------------
// Content seq
// ---------------------------------------------------------------------------

proptest! {
    /// A host that kept `blocks` may use them for as long as the seq is the
    /// same, so no way to change the document may forget to count it.
    #[test]
    fn blocks_that_differ_have_another_content_seq(
        ops in proptest::collection::vec((0u8..10, 0usize..40, 0usize..12), 1..40),
    ) {
        let mut a = editor("one two\nthree\nfour");
        let mut b = editor("one two\nthree\nfour");
        let blank = a.snapshot().unwrap();
        for (t, (op, at, len)) in ops.into_iter().enumerate() {
            let t = t as f64 * 1000.0;
            let from = at.min(a.len());
            let to = (from + len).min(a.len());
            let on = len % 2 == 0;
            let before = (a.content_seq(), a.blocks(0, usize::MAX));
            match op {
                0 => { a.apply_edit(from, to, "xy", 1, t, None); }
                1 => { a.toggle_mark(from, to, 1, on, 1, t); }
                2 => { a.set_mark_attr(from, to, "color", on.then_some("#ff0000"), 1, t); }
                3 => { a.set_block_kind(from, to, if on { H1 } else { H2 }, 1, t); }
                4 => { a.set_block_attr(from, to, "align", on.then_some("center"), 1, t); }
                5 => { a.insert_table(from, 2, 2, 1, t); }
                6 => { a.undo(); }
                7 => { a.redo(); }
                8 => {
                    let at = from.min(b.len());
                    b.apply_edit(at, at, "z", 2, t, None);
                    b.toggle_mark(at, (at + 3).min(b.len()), 2, on, 2, t);
                    send(&mut b, &mut a);
                }
                _ if len == 0 => a.load_snapshot(&blank).unwrap(),
                _ => { a.len(); }
            }
            if a.blocks(0, usize::MAX) != before.1 {
                prop_assert_ne!(a.content_seq(), before.0, "op {}", op);
            }
        }
    }
}
