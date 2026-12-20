//! Collaboration convergence tests.
//!
//! N simulated clients + a `CollabServer`, with random interleaved local edits
//! and randomized sync timing (deterministic from the proptest seed). After the
//! clients drain, every client — and a server-shadow editor built from the
//! server log — must have identical `doc_hash` (text *and* authorship) and the
//! same version.

use proptest::prelude::*;
// Deliberately `block::MAX_KIND` (== CELL), not `ORDERED`: this fuzz's
// `set_block_kind` op relabels an existing *flat* block in place and never
// builds any container nesting, so a random `set_block_kind` call can ask
// for `ROW`/`CELL` on a block with no `TABLE`/`ROW` parent — an adversarial
// kind-change the L6 schema-normalization layer (`schema::coerce`, wired
// into `Editor::set_block_kind`) must silently fall back to `PARAGRAPH` for
// instead of ever leaving (or rejecting into) a schema-invalid doc. Picking
// up to `MAX_KIND` here is exactly what exercises that path — see
// `assert_all_valid`, which runs `check_invariants` (schema included) after
// every op. Native table ops (`table_op`) race the text edits too, and
// every client's tables must stay valid after every op.
use wordgard_core::block::MAX_KIND;
use wordgard_core::marks::Marks;
use wordgard_core::{AuthorId, Batch, ChangeSet, CollabServer, Editor, Step};

/// The document authorship shared by the initial load across all participants.
const INIT_AUTHOR: AuthorId = 100;

fn client_author(i: usize) -> AuthorId {
    (i as AuthorId) + 1
}

/// One client's sync round-trip against the server: pull everything new
/// (confirming our own batches, rebasing remote ones), then submit our
/// unconfirmed batch, retrying if the server advanced underneath us.
fn sync(client: &mut Editor, server: &mut CollabServer, author: AuthorId) {
    for _ in 0..8 {
        for batch in server.changes_since(client.collab_version()) {
            let own = batch.author == author;
            client.collab_receive(batch, own, &[]);
        }
        match client.collab_sendable() {
            None => return,
            Some(s) => {
                // Ok: accepted (confirmed on the next pull). Err: stale — pull again.
                let _ = server.try_receive(s.version, s.batch);
            }
        }
    }
}

/// Run every client to quiescence, returning true once all agree with the
/// server shadow.
fn drain_and_check(clients: &mut [Editor], server: &mut CollabServer, initial: &str) -> bool {
    for _ in 0..256 {
        for (i, c) in clients.iter_mut().enumerate() {
            sync(c, server, client_author(i));
        }
        let quiescent = clients
            .iter()
            .all(|c| c.collab_version() == server.version() && c.collab_sendable().is_none());
        if quiescent {
            break;
        }
    }

    // Server-shadow: apply the whole accepted log to a fresh editor.
    let mut shadow = Editor::new();
    shadow.load(initial, INIT_AUTHOR);
    for batch in server.changes_since(0) {
        shadow.collab_receive(batch, false, &[]);
    }

    let target = shadow.doc_hash();
    let sv = server.version();
    clients.iter().all(|c| {
        c.doc_hash() == target
            && c.collab_version() == sv
            && c.collab_sendable().is_none()
            && c.check_invariants()
            && c.tables_valid()
    })
}

// ---------------------------------------------------------------------------
// Strategies
// ---------------------------------------------------------------------------

// `\n` is deliberately excluded from the *random* multi-client fuzz below:
// composing two independently-normalized structural (sentinel-token) edits
// through plain position-based `ChangeSet`/`Step` OT does not, in general,
// preserve token-pair balance the way it preserves plain text — the same
// caveat the tables-arc plan flags ("a fully rigorous [structural OT]
// touches the same hot paths that took the most care to get right"). Block
// splits/joins/set_kind under concurrency are instead covered by the
// directed regressions below (`concurrent_block_set_and_insert_converge`,
// `concurrent_split_of_kinded_line_converges`) and by the single-editor
// `block_kinds_match_reference` property test in `property.rs`, which does
// exercise `\n` against an independent oracle. Revisiting fully-random
// multi-client structural fuzz is future work (tracked alongside stage 2's
// nested-container OT).
// Two astral chars with different high surrogates: a step that splits a
// pair can rejoin halves into a valid but different char, which only
// `doc_hash` would catch, and that needs more than one astral char to happen.
fn token() -> impl Strategy<Value = &'static str> {
    prop::sample::select(vec!["a", "b", "β", "🦀", "\u{1F600}"])
}

/// Assert the structural validator on every client — the "run the validator
/// after every step on every client" requirement for the block-structure
/// fuzz (enter/join/set_block_kind all flow through the same `apply_edit`/
/// `set_block_kind` calls exercised below).
fn assert_all_valid(clients: &[Editor]) {
    for c in clients {
        assert!(c.check_invariants(), "structural validator failed");
        assert!(c.tables_valid(), "ragged table: {:?}", c.text(0, c.len()));
    }
}

/// A native table op picked by `action` on the table holding `rf` (else
/// the first table), or a new table when the doc has none, so concurrent
/// row, column, merge and split ops race each other and the text edits.
fn table_op(e: &mut Editor, action: u8, rf: u16, rt: u16, author: AuthorId, t: f64) {
    let at = rf as usize % (e.len() + 1);
    let first = e
        .blocks(0, e.block_count())
        .into_iter()
        .find(|b| b.kind == wordgard_core::block::TABLE)
        .map(|b| b.pos);
    let Some(g) = e.table_at(at).or_else(|| first.and_then(|p| e.table_at(p))) else {
        e.insert_table(at, 2, 2, author, t);
        return;
    };
    let p = g.open;
    let r = rt as usize % (g.rows.len() + 1);
    let c = (rt as usize >> 8) % (g.width + 1);
    let flag = action & 0x80 != 0;
    match (action / 20) % 9 {
        0 => drop(e.table_insert_row(p, r, flag, author, t)),
        1 => drop(e.table_insert_column(p, c, flag, author, t)),
        2 => drop(e.table_delete_row(p, r, author, t)),
        3 => drop(e.table_delete_column(p, c, author, t)),
        4 => drop(e.table_merge_cells(p, r, c, r + flag as usize, c + 1, author, t)),
        5 => drop(e.table_split_cell(p, r, c, author, t)),
        6 => drop(e.table_set_header_row(p, flag, author, t)),
        7 => drop(e.table_set_column_widths(p, &vec![40 + rt as u32 % 100; g.width], author, t)),
        _ => {
            let cell = g.cell_at(r.min(g.rows.len().max(1) - 1), c.min(g.width.max(1) - 1));
            if let Some(cell) = cell {
                e.apply_edit(cell.pos, cell.pos, "t", author, t, None);
            }
        }
    }
}

/// A block attribute change picked by `action`: few keys and values, so
/// concurrent sets of one key on one block collide often.
fn block_attr_op(action: u8) -> (&'static str, Option<&'static str>) {
    let key = ["align", "indent", "checked"][(action / 20) as usize % 3];
    let value = match (key, action / 60) {
        (_, 0) => None,
        ("align", 1) => Some("center"),
        ("align", _) => Some("right"),
        ("indent", 1) => Some("1"),
        ("indent", _) => Some("8"),
        (_, 1) => Some("true"),
        _ => Some("false"),
    };
    (key, value)
}

/// A valued inline mark change picked by `action`: a link (non-inclusive)
/// or a colour (inclusive), each with two values or a removal.
fn mark_attr_op(action: u8) -> (&'static str, Option<&'static str>) {
    let key = ["link", "color"][(action / 20) as usize % 2];
    let value = match (key, action / 60) {
        (_, 0) => None,
        ("link", 1) => Some("https://a.example"),
        ("link", _) => Some("https://b.example"),
        (_, 1) => Some("red"),
        _ => Some("blue"),
    };
    (key, value)
}

fn text_of(max: usize) -> impl Strategy<Value = String> {
    prop::collection::vec(token(), 0..max).prop_map(|v| v.concat())
}

/// (client, from_raw, to_raw, insert, sync_mask, action) — sync_mask bits pick
/// which clients sync right after this op (randomized delivery timing); `action`
/// selects op kind (~20% mark toggles) and, for a toggle, the bit + on/off.
type Event = (usize, u16, u16, String, u8, u8);

fn event() -> impl Strategy<Value = Event> {
    (
        0usize..4,
        any::<u16>(),
        any::<u16>(),
        text_of(4),
        any::<u8>(),
        any::<u8>(),
    )
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(96))]

    #[test]
    fn clients_converge(
        n in 2usize..=4,
        initial in text_of(6),
        events in prop::collection::vec(event(), 0..80),
    ) {
        let mut server = CollabServer::new();
        let mut clients: Vec<Editor> = (0..n)
            .map(|_| {
                let mut e = Editor::new();
                e.load(&initial, INIT_AUTHOR);
                e
            })
            .collect();

        let mut time = 0.0;
        for (ci, rf, rt, text, mask, action) in events {
            let ci = ci % n;
            let len = clients[ci].len();
            let from = (rf as usize) % (len + 1);
            let to = (rt as usize) % (len + 1);
            let (from, to) = (from.min(to), from.max(to));
            // Text edits (inherit marks) are the majority; ~20% mark toggles
            // and ~15% block-kind sets over a random line range run
            // concurrently with them and with each other, so this fuzz
            // exercises the OT/rebase paths for text, marks, AND block
            // structure (including concurrent line-splits) all at once —
            // block kind riding the opening-newline character through the
            // same treap machinery as marks is what makes this converge.
            let bucket = action % 20;
            if bucket < 2 {
                let kind = (action / 20) % (MAX_KIND + 1);
                clients[ci].set_block_kind(from, to, kind, client_author(ci), time);
            } else if bucket < 3 {
                let (key, value) = block_attr_op(action);
                clients[ci].set_block_attr(from, to, key, value, client_author(ci), time);
            } else if bucket < 4 {
                let (key, value) = mark_attr_op(action);
                clients[ci].set_mark_attr(from, to, key, value, client_author(ci), time);
            } else if bucket < 7 {
                let bit = Marks::BITS[(action >> 1) as usize % Marks::BITS.len()];
                let on = action & 0x40 != 0;
                clients[ci].toggle_mark(from, to, bit, on, client_author(ci), time);
            } else if bucket >= 17 {
                table_op(&mut clients[ci], action, rf, rt, client_author(ci), time);
            } else {
                clients[ci].apply_edit(from, to, &text, client_author(ci), time, None);
            }
            time += 1.0;
            assert_all_valid(&clients);

            // Randomized delivery: sync the clients whose mask bit is set.
            for (i, c) in clients.iter_mut().enumerate() {
                if mask & (1u8 << i) != 0 {
                    sync(c, &mut server, client_author(i));
                }
            }
            assert_all_valid(&clients);
        }

        prop_assert!(drain_and_check(&mut clients, &mut server, &initial));
    }
}

// Same fuzz with undo, redo and undo groups mixed in. A group may stay open
// across syncs, so remote batches land inside it; its buffered steps must
// rebase with the rest of the history or a later undo corrupts the doc.
proptest! {
    #![proptest_config(ProptestConfig::with_cases(96))]

    #[test]
    fn clients_converge_with_undo_redo_and_open_groups(
        n in 2usize..=3,
        initial in text_of(6),
        events in prop::collection::vec(event(), 0..60),
    ) {
        let mut server = CollabServer::new();
        let mut clients: Vec<Editor> = (0..n)
            .map(|_| {
                let mut e = Editor::new();
                e.load(&initial, INIT_AUTHOR);
                // Ops are 1ms apart, so adjacent typing merges entries too.
                e.set_undo_coalesce_ms(3.0);
                e
            })
            .collect();
        let mut open = vec![false; n];

        let mut time = 0.0;
        for (ci, rf, rt, text, mask, action) in events {
            let ci = ci % n;
            let len = clients[ci].len();
            let from = (rf as usize) % (len + 1);
            let to = (rt as usize) % (len + 1);
            let (from, to) = (from.min(to), from.max(to));
            let c = &mut clients[ci];
            match action % 20 {
                0..=1 => {
                    let kind = (action / 20) % (MAX_KIND + 1);
                    c.set_block_kind(from, to, kind, client_author(ci), time);
                }
                2..=3 => {
                    let bit = Marks::BITS[(action >> 1) as usize % Marks::BITS.len()];
                    c.toggle_mark(from, to, bit, action & 0x40 != 0, client_author(ci), time);
                }
                4 | 12 => {
                    let (key, value) = mark_attr_op(action);
                    c.set_mark_attr(from, to, key, value, client_author(ci), time);
                }
                5..=7 => {
                    c.undo();
                }
                8..=9 => {
                    c.redo();
                }
                11 => {
                    let (key, value) = block_attr_op(action);
                    c.set_block_attr(from, to, key, value, client_author(ci), time);
                }
                17..=19 => table_op(c, action, rf, rt, client_author(ci), time),
                10 => {
                    if open[ci] {
                        c.end_undo_group();
                    } else {
                        c.begin_undo_group();
                    }
                    open[ci] = !open[ci];
                }
                _ => {
                    c.apply_edit(from, to, &text, client_author(ci), time, None);
                }
            }
            time += 1.0;
            assert_all_valid(&clients);

            for (i, c) in clients.iter_mut().enumerate() {
                if mask & (1u8 << i) != 0 {
                    sync(c, &mut server, client_author(i));
                }
            }
            assert_all_valid(&clients);
        }

        for (i, c) in clients.iter_mut().enumerate() {
            if open[i] {
                c.end_undo_group();
            }
            // Unwinding everything after the fuzz is the harshest check that
            // the rebased stacks still line up with the doc.
            while c.undo().is_some() {}
        }
        assert_all_valid(&clients);
        prop_assert!(drain_and_check(&mut clients, &mut server, &initial));
    }
}

// ---------------------------------------------------------------------------
// Directed regression: the classic concurrent-insert-at-same-position tie.
// ---------------------------------------------------------------------------

#[test]
fn classic_ties_two_clients_same_pos() {
    let mut server = CollabServer::new();
    let mut a = Editor::new();
    a.load("hello", INIT_AUTHOR);
    let mut b = Editor::new();
    b.load("hello", INIT_AUTHOR);

    // Both insert at the end of the (only) block's content concurrently —
    // position `len - 1` sits just before the close token.
    let end = a.len() - 1;
    a.apply_edit(end, end, "A", 1, 1.0, None);
    b.apply_edit(end, end, "B", 2, 1.0, None);

    // A submits first, so A is the authority for the tie.
    sync(&mut a, &mut server, 1);
    sync(&mut b, &mut server, 2); // stale → pulls A, rebases B after A, submits
    for _ in 0..4 {
        sync(&mut a, &mut server, 1);
        sync(&mut b, &mut server, 2);
    }

    assert_eq!(a.doc_hash(), b.doc_hash());
    assert_eq!(a.text_content(0, a.len()), "helloAB");
    assert_eq!(b.text_content(0, b.len()), "helloAB");
    // Authorship converges too: open+hello=100 (coalesced), A=1, B=2, close=100.
    assert_eq!(
        a.spans(0, a.len()),
        vec![(6, 100), (1, 1), (1, 2), (1, 100)]
    );
    assert_eq!(a.collab_version(), 2);
    assert_eq!(b.collab_version(), 2);
}

#[test]
fn concurrent_block_set_and_insert_converge() {
    let mut server = CollabServer::new();
    let mut a = Editor::new();
    a.load("one\ntwo\nthree", INIT_AUTHOR);
    let mut b = Editor::new();
    b.load("one\ntwo\nthree", INIT_AUTHOR);

    // A makes the first line a heading; B concurrently inserts on an earlier
    // line, shifting the positions A's block step must rebase through.
    a.set_block_kind(0, 0, 1 /* H1 */, 1, 1.0);
    b.apply_edit(0, 0, "X", 2, 1.0, None);

    sync(&mut a, &mut server, 1);
    sync(&mut b, &mut server, 2);
    for _ in 0..4 {
        sync(&mut a, &mut server, 1);
        sync(&mut b, &mut server, 2);
    }

    assert_eq!(a.doc_hash(), b.doc_hash());
    assert_eq!(a.text_content(0, a.len()), "Xonetwothree");
    // The heading landed on the (still) first line on both clients.
    assert_eq!(a.block_kind(0), 1);
    assert_eq!(b.block_kind(0), 1);
    assert_eq!(a.block_kind(1), 0);
}

#[test]
fn concurrent_split_of_kinded_line_converges() {
    let mut server = CollabServer::new();
    let mut a = Editor::new();
    a.load("one\ntwo\nthree", INIT_AUTHOR);
    let mut b = Editor::new();
    b.load("one\ntwo\nthree", INIT_AUTHOR);

    // Layout: OPEN "one" CLOSE OPEN "two" CLOSE OPEN "three" CLOSE — block1
    // ("two")'s open token is at 5, content at [6, 9). Position 6 lands
    // inside it.
    // Establish a converged baseline: line1 ("two") starts as a quote.
    a.set_block_kind(6, 6, 7 /* QUOTE */, 1, 1.0);
    sync(&mut a, &mut server, 1);
    sync(&mut b, &mut server, 2);
    assert_eq!(a.block_kind(1), 7);
    assert_eq!(b.block_kind(1), 7);

    // A re-kinds line1 to H1; B concurrently SPLITS that same line ("two" ->
    // "t"/"wo") — neither has seen the other's op yet.
    a.set_block_kind(6, 6, 1 /* H1 */, 1, 2.0);
    b.apply_edit(7, 7, "\n", 2, 2.0, None); // "one\nt\nwo\nthree"

    sync(&mut a, &mut server, 1);
    sync(&mut b, &mut server, 2);
    for _ in 0..4 {
        sync(&mut a, &mut server, 1);
        sync(&mut b, &mut server, 2);
    }

    assert_eq!(a.doc_hash(), b.doc_hash());
    assert_eq!(a.text_content(0, a.len()), "onetwothree");
    // The split's first half ("t") is still anchored on line1's original
    // open token, so it picks up the re-kind (H1). The split-off second half
    // ("wo") gets its own explicit `Step::Block` (tree-design §2's Enter
    // rule: same kind as the block being split, demoted only if that block
    // was a heading) — B split a QUOTE block, so "wo" is QUOTE too, and this
    // is decided once at creation time (not recomputed per replica), so both
    // clients converge on it regardless of replay order.
    assert_eq!(a.block_kind(1), 1);
    assert_eq!(a.block_kind(2), 7);
    assert_eq!(b.block_kind(1), 1);
    assert_eq!(b.block_kind(2), 7);
}

#[test]
fn three_clients_disjoint_edits_converge() {
    let mut server = CollabServer::new();
    let mut clients: Vec<Editor> = (0..3)
        .map(|_| {
            let mut e = Editor::new();
            e.load("0123456789", INIT_AUTHOR);
            e
        })
        .collect();

    // Layout: OPEN "0123456789" CLOSE — content is [1, 11).
    clients[0].apply_edit(0, 0, "A", 1, 1.0, None); // caret nudges into content start
    clients[1].apply_edit(6, 6, "B", 2, 1.0, None); // between '4' and '5'
    clients[2].apply_edit(11, 11, "C", 3, 1.0, None); // just before the close token

    assert!(drain_and_check(&mut clients, &mut server, "0123456789"));
    // Disjoint edits: all three land deterministically.
    assert_eq!(
        clients[0].text_content(0, clients[0].len()),
        "A01234B56789C"
    );
}

// Undoing a mark toggle restores the exact prior runs locally. When those
// runs were mixed, peers must get the same runs, not one uniform toggle.
#[test]
fn undo_of_a_toggle_over_mixed_marks_converges() {
    let mut server = CollabServer::new();
    let mut clients: Vec<Editor> = (0..2)
        .map(|_| {
            let mut e = Editor::new();
            e.load("abc", INIT_AUTHOR);
            e
        })
        .collect();
    clients[0].toggle_mark(1, 2, 1, true, 1, 0.0);
    clients[0].toggle_mark(1, 4, 1, true, 1, 1.0);
    clients[0].undo();
    assert_eq!(clients[0].marks_at(2) & 1, 1, "only the first char stays bold");
    assert!(drain_and_check(&mut clients, &mut server, "abc"));
}

// Same, through undo of a delete: the restored text gets its partial marks
// back on every peer, not bold across the whole range.
#[test]
fn undo_of_a_delete_over_partly_bold_text_converges() {
    let mut server = CollabServer::new();
    let mut clients: Vec<Editor> = (0..2)
        .map(|_| {
            let mut e = Editor::new();
            e.load("abc", INIT_AUTHOR);
            e
        })
        .collect();
    clients[0].toggle_mark(1, 2, 1, true, 1, 0.0);
    clients[0].apply_edit(1, 4, "", 1, 1.0, None);
    clients[0].undo();
    assert!(drain_and_check(&mut clients, &mut server, "abc"));
}

/// Concurrent structural edits can leave content past the final close token
/// (see the note on `token()`), and a caret at the very end of the doc steps
/// back one unit into it. When that content ends in an astral char, one unit
/// back is the middle of its surrogate pair. The local doc snaps the insert
/// down, but the step a peer receives keeps the raw position, so the peer
/// slices its own captured text there and panics on half a pair.
#[test]
fn caret_at_doc_end_after_trailing_astral_stays_char_aligned() {
    let mut server = CollabServer::new();
    let mut a = Editor::new();
    a.load("ab", INIT_AUTHOR);
    let mut b = Editor::new();
    b.load("ab", INIT_AUTHOR);

    // Layout: OPEN "ab" CLOSE, then a rocket past the close, as a stray
    // remote insert leaves it.
    let close_end = a.len();
    let stray = Batch {
        author: 9,
        changes: vec![Step::Replace(ChangeSet::replace(
            close_end,
            close_end,
            close_end,
            "\u{1F680}",
        ))],
    };
    server.try_receive(0, stray).unwrap();
    sync(&mut a, &mut server, 1);
    sync(&mut b, &mut server, 2);

    let end = a.len();
    a.apply_edit(end, end, "x", 1, 1.0, None);
    // B's pending delete of the rocket is what gets sliced at A's position.
    b.apply_edit(close_end, end, "", 2, 1.0, None);

    for _ in 0..3 {
        sync(&mut a, &mut server, 1);
        sync(&mut b, &mut server, 2);
    }

    assert_eq!(a.doc_hash(), b.doc_hash());
    assert_eq!(a.text_content(0, a.len()), "abx");
    assert_eq!(a.collab_version(), 3);
    assert_eq!(b.collab_version(), 3);
}

/// The state above, reached by plain edits: B's replacement of the whole
/// empty block, rebased over A's split, keeps B's text but not its block,
/// until B's structure repair gives that text a paragraph of its own. The
/// doc then ends in an astral char and a close, so the end-of-doc caret
/// still steps back next to the pair.
#[test]
fn caret_after_astral_text_stranded_by_concurrent_split_stays_char_aligned() {
    let mut server = CollabServer::new();
    let mut a = Editor::new();
    a.load("", INIT_AUTHOR);
    let mut b = Editor::new();
    b.load("", INIT_AUTHOR);

    // Both start as OPEN CLOSE.
    a.apply_edit(0, 2, "\n", 1, 1.0, None);
    b.apply_edit(0, 2, "b\u{1F680}", 2, 1.0, None);
    a.apply_edit(0, 3, "\u{1F680}\u{1F680}", 1, 2.0, None);
    a.apply_edit(6, 8, "\u{1F680}", 1, 3.0, None);
    sync(&mut a, &mut server, 1);
    sync(&mut b, &mut server, 2);
    assert!(
        b.text(0, b.len()).ends_with("\u{FDD1}\u{FDD0}b\u{1F680}\u{FDD1}"),
        "B's stranded text should end the doc in a repaired paragraph: {:?}",
        b.text(0, b.len())
    );

    let end = b.len();
    b.apply_edit(end, end, "a", 2, 4.0, None);
    for _ in 0..3 {
        sync(&mut a, &mut server, 1);
        sync(&mut b, &mut server, 2);
    }

    assert_eq!(a.doc_hash(), b.doc_hash());
    assert_eq!(a.collab_version(), b.collab_version());
}
