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
use treapwriter_core::block::MAX_KIND;
use treapwriter_core::marks::Marks;
use treapwriter_core::{Assoc, AuthorId, Batch, ChangeSet, CollabServer, Editor, Step};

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
        .find(|b| b.kind == treapwriter_core::block::TABLE)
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
        3 if flag => {
            // As a suggested column goes, with a row that came after it.
            let opens: Vec<usize> =
                g.cells.iter().filter(|x| x.col == c && x.row != r).map(|x| x.open).collect();
            e.table_delete_cells(p, &opens, author, t);
        }
        3 => drop(e.table_delete_column(p, c, author, t)),
        4 => drop(e.table_merge_cells(p, r, c, r + flag as usize, c + 1, author, t)),
        5 => drop(e.table_split_cell_to(p, (r, c), (flag as usize, c % 2), author, t)),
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
    #![proptest_config(ProptestConfig::with_cases(ProptestConfig::default().cases * 3 / 8))]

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
    #![proptest_config(ProptestConfig::with_cases(ProptestConfig::default().cases * 3 / 8))]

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

// Positions picked at random are hardly ever the same, and it is where all
// type at one that the order depends on whose text is before it. So here
// everybody goes on at a caret of their own, and the carets start together.
// Every other kind of edit happens around them.
proptest! {
    // Of the 256 there are by default, 96: `PROPTEST_CASES` asks for a long run.
    #![proptest_config(ProptestConfig::with_cases(ProptestConfig::default().cases * 3 / 8))]

    #[test]
    fn clients_that_type_at_one_place_converge(
        n in 2usize..=4,
        initial in text_of(4),
        events in prop::collection::vec(event(), 0..60),
    ) {
        let mut server = CollabServer::new();
        let mut clients: Vec<Editor> = (0..n)
            .map(|_| {
                let mut e = Editor::new();
                e.load(&initial, INIT_AUTHOR);
                e.set_undo_coalesce_ms(3.0);
                e
            })
            .collect();
        let mut carets: Vec<usize> = clients.iter().map(|c| c.len() - 1).collect();

        let mut time = 0.0;
        for (ci, rf, rt, text, mask, action) in events {
            let ci = ci % n;
            let author = client_author(ci);
            let c = &mut clients[ci];
            let caret = &mut carets[ci];
            let since = c.change_seq();
            let (from, to) = (rf as usize % (c.len() + 1), rt as usize % (c.len() + 1));
            let (from, to) = (from.min(to), from.max(to));
            match action % 20 {
                0..=9 => {
                    let typed = if rf % 8 == 0 { "\n" } else { text.as_str() };
                    let was = c.len();
                    c.apply_edit(*caret, *caret, typed, author, time, None);
                    *caret += c.len() - was;
                }
                10..=11 => {
                    c.apply_edit(caret.saturating_sub(1), *caret, &text, author, time, None);
                    *caret = c.map_positions(&[*caret], since, Assoc::After).unwrap()[0];
                }
                12..=13 => *caret = c.undo().unwrap_or(*caret),
                14 => *caret = c.redo().unwrap_or(*caret),
                what => {
                    match what {
                        15 => {
                            let bit = Marks::BITS[(action >> 1) as usize % Marks::BITS.len()];
                            c.toggle_mark(from, to, bit, action & 0x40 != 0, author, time);
                        }
                        16 => {
                            let (key, value) = mark_attr_op(action);
                            c.set_mark_attr(from, to, key, value, author, time);
                        }
                        17 => {
                            c.set_block_kind(from, to, (action / 20) % (MAX_KIND + 1), author, time);
                        }
                        18 => table_op(c, action, rf, rt, author, time),
                        _ => {
                            c.apply_edit(from, to, &text, author, time, None);
                        }
                    }
                    *caret = c.map_positions(&[*caret], since, Assoc::After).unwrap()[0];
                }
            }
            time += 1.0;
            assert_all_valid(&clients);

            for (i, c) in clients.iter_mut().enumerate() {
                if mask & (1u8 << i) != 0 {
                    let since = c.change_seq();
                    sync(c, &mut server, client_author(i));
                    carets[i] = c.map_carets(&[carets[i]], since, client_author(i)).unwrap()[0];
                }
            }
            assert_all_valid(&clients);
        }

        for (i, c) in clients.iter_mut().enumerate() {
            if i % 2 == 0 {
                while c.undo().is_some() {}
            }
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

// ---------------------------------------------------------------------------
// Two peers delete the same text and both undo: it comes back once.
// ---------------------------------------------------------------------------

/// Two editors on `initial` and their server.
fn two(initial: &str) -> (Editor, Editor, CollabServer) {
    let mut a = Editor::new();
    a.load(initial, INIT_AUTHOR);
    let mut b = Editor::new();
    b.load(initial, INIT_AUTHOR);
    (a, b, CollabServer::new())
}

fn settle(a: &mut Editor, b: &mut Editor, server: &mut CollabServer) {
    for _ in 0..4 {
        sync(a, server, 1);
        sync(b, server, 2);
    }
    assert_eq!(a.doc_hash(), b.doc_hash());
    assert!(a.check_invariants() && a.tables_valid());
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

#[test]
fn text_both_peers_deleted_comes_back_once_when_both_undo() {
    let (mut a, mut b, mut server) = two("hello \u{1F600}world");
    for (e, author) in [(&mut a, 1), (&mut b, 2)] {
        let from = at(e, " \u{1F600}world", 0);
        e.apply_edit(from, from + 8, "", author, 1.0, None);
    }
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["hello"]);

    a.undo();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["hello \u{1F600}world"]);
    // B's delete removed nothing once A's had, so B has nothing to undo.
    assert!(!b.can_undo());
    assert_eq!(b.undo(), None);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&b), ["hello \u{1F600}world"]);
}

#[test]
fn overlapping_deletes_restore_each_character_once() {
    let (mut a, mut b, mut server) = two("a\u{1F600}cdefgh");
    let from = at(&a, "\u{1F600}cde", 0);
    a.apply_edit(from, from + 5, "", 1, 1.0, None);
    let from = at(&b, "defg", 0);
    b.apply_edit(from, from + 4, "", 2, 1.0, None);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["ah"]);

    // A's delete reached the server whole; B's shrank to "fg" there. B still
    // deleted "defg", and gets that back.
    b.undo();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["adefgh"]);
    a.undo();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["a\u{1F600}cdefgh"]);
    b.redo();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a)[0].matches(['f', 'g']).count(), 0);
}

#[test]
fn a_block_both_peers_deleted_comes_back_once_with_its_kind() {
    let (mut a, mut b, mut server) = two("abc\ndef\nghi");
    let p = at(&a, "def", 0);
    a.set_block_kind(p, p, treapwriter_core::block::H1, 1, 1.0);
    settle(&mut a, &mut b, &mut server);
    for (e, author) in [(&mut a, 1), (&mut b, 2)] {
        // From the block's open token through its close.
        e.apply_edit(p - 1, p + 4, "", author, 2.0, None);
    }
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["abc", "ghi"]);

    b.undo();
    a.undo();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["abc", "def", "ghi"]);
    assert_eq!(a.block_kind(1), treapwriter_core::block::H1);
}

/// A 3x2 table, its first column one merged cell over rows 0 and 1 when
/// `merged`.
fn table(merged: bool) -> (Editor, Editor, CollabServer) {
    let (mut a, mut b, mut server) = two("bef\naft");
    let p = at(&a, "aft", 0) - 1;
    a.insert_table(p, 3, 2, 1, 1.0);
    let g = a.table_at(p).unwrap();
    for (i, cell) in g.cells.iter().enumerate().rev() {
        let text = ["A\u{1F600}", "B", "C", "D", "E", "F"][i];
        a.apply_edit(cell.pos, cell.pos, text, 1, 2.0, None);
    }
    if merged {
        assert!(a.table_merge_cells(p, 0, 0, 1, 0, 1, 3.0).is_some());
    }
    settle(&mut a, &mut b, &mut server);
    (a, b, server)
}

fn table_open(e: &Editor) -> usize {
    let table = |b: &treapwriter_core::BlockData| b.kind == treapwriter_core::block::TABLE;
    e.blocks(0, e.block_count()).into_iter().find(table).unwrap().pos
}

#[test]
fn a_table_row_both_peers_deleted_comes_back_once() {
    // Row 0 of the merged table holds the cell that covers row 1 too, which
    // each delete moves down a row.
    for (merged, row) in [(false, 0), (false, 1), (false, 2), (true, 0), (true, 1), (true, 2)] {
        let (mut a, mut b, mut server) = table(merged);
        let before = (a.doc_hash(), paragraphs(&a));
        for (e, author) in [(&mut a, 1), (&mut b, 2)] {
            let p = table_open(e);
            assert!(e.table_delete_row(p, row, author, 4.0).is_some());
        }
        settle(&mut a, &mut b, &mut server);
        assert_eq!(a.table_at(table_open(&a)).unwrap().rows.len(), 2);

        a.undo();
        settle(&mut a, &mut b, &mut server);
        b.undo();
        settle(&mut a, &mut b, &mut server);
        assert_eq!(paragraphs(&a), before.1, "row {row}, merged {merged}");
        assert_eq!(a.doc_hash(), before.0, "row {row}, merged {merged}");
    }
}

// Each client's deletes go out before anyone undoes: a delete undone while
// still unconfirmed has already put the text back as new text of its own.
proptest! {
    #![proptest_config(ProptestConfig::with_cases(ProptestConfig::default().cases / 2))]

    #[test]
    fn text_deleted_by_several_peers_comes_back_once(
        n in 2usize..=3,
        deletes in prop::collection::vec((0usize..3, any::<u16>(), 0usize..9, any::<u8>()), 1..10),
        undo_order in prop::collection::vec((0usize..3, any::<u8>()), 0..40),
    ) {
        // Every character is different, so a second copy shows.
        let initial = "ab\u{1F600}cdef\nghi\u{1F680}jkl\nmnopq";
        let mut server = CollabServer::new();
        let mut clients: Vec<Editor> = (0..n)
            .map(|_| {
                let mut e = Editor::new();
                e.load(initial, INIT_AUTHOR);
                e
            })
            .collect();
        for (t, (ci, rf, span, mask)) in deletes.into_iter().enumerate() {
            let ci = ci % n;
            let c = &mut clients[ci];
            let from = rf as usize % (c.len() + 1);
            c.apply_edit(from, (from + span).min(c.len()), "", client_author(ci), t as f64, None);
            for (i, c) in clients.iter_mut().enumerate() {
                if mask & (1u8 << i) != 0 {
                    sync(c, &mut server, client_author(i));
                }
            }
        }
        prop_assert!(drain_and_check(&mut clients, &mut server, initial));
        for (ci, mask) in undo_order {
            clients[ci % n].undo();
            for (i, c) in clients.iter_mut().enumerate() {
                if mask & (1u8 << i) != 0 {
                    sync(c, &mut server, client_author(i));
                }
            }
        }
        prop_assert!(drain_and_check(&mut clients, &mut server, initial));
        for c in clients.iter_mut() {
            while c.undo().is_some() {}
        }
        prop_assert!(drain_and_check(&mut clients, &mut server, initial));
        let sorted = |s: &str| {
            let mut v: Vec<char> = s.chars().collect();
            v.sort_unstable();
            v
        };
        let got = clients[0].text_content(0, clients[0].len());
        prop_assert_eq!(sorted(&got), sorted(&initial.replace('\n', "")), "{:?}", got);
    }
}

#[test]
fn a_delete_undone_before_a_peers_delete_of_the_same_text_arrives_does_not_keep_it() {
    // A deletes and undoes, all unsent, while B deletes the same text. B's
    // delete stands: A's two steps came to nothing. And the text has one
    // owner again, B's undo.
    let (mut a, mut b, mut server) = two("hello \u{1F600}world");
    let from = at(&a, " \u{1F600}world", 0);
    a.apply_edit(from, from + 8, "", 1, 1.0, None);
    a.undo();
    b.apply_edit(from, from + 8, "", 2, 1.0, None);
    sync(&mut b, &mut server, 2);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["hello"]);
    assert!(!a.can_redo(), "A's redo would delete text that is not there");
    b.undo();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["hello \u{1F600}world"]);

    // Undone and redone before it arrives: A's delete is in place again, and
    // either undo brings the text back.
    let (mut a, mut b, mut server) = two("hello world");
    let from = at(&a, " world", 0);
    a.apply_edit(from, from + 6, "", 1, 1.0, None);
    a.undo();
    a.redo();
    b.apply_edit(from, from + 6, "", 2, 1.0, None);
    sync(&mut b, &mut server, 2);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["hello"]);
    a.undo();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["hello world"]);
    assert_eq!(b.undo(), None);

    // An overlap: A's undo keeps the part only A deleted.
    let (mut a, mut b, mut server) = two("abcdefgh");
    a.apply_edit(2, 6, "", 1, 1.0, None);
    a.undo();
    b.apply_edit(4, 8, "", 2, 1.0, None);
    sync(&mut b, &mut server, 2);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["abch"]);
    a.redo();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(paragraphs(&a), ["ah"]);
    b.undo();
    a.undo();
    settle(&mut a, &mut b, &mut server);
    let mut got: Vec<char> = paragraphs(&a)[0].chars().collect();
    got.sort_unstable();
    assert_eq!(got.into_iter().collect::<String>(), "abcdefgh");
}

// The same with undo and redo anywhere: before a peer's delete arrives,
// between syncs, over and over. However the deletes and their undos cross,
// each character ends up with exactly one undo that brings it back.
proptest! {
    #![proptest_config(ProptestConfig::with_cases(ProptestConfig::default().cases / 2))]

    #[test]
    fn deletes_undone_and_redone_at_any_time_bring_each_character_back_once(
        n in 2usize..=3,
        ops in prop::collection::vec((0usize..3, 0u8..6, any::<u16>(), 0usize..9, any::<u8>()), 1..30),
    ) {
        let initial = "ab\u{1F600}cdef\nghi\u{1F680}jkl\nmnopq";
        let mut server = CollabServer::new();
        let mut clients: Vec<Editor> = (0..n)
            .map(|_| {
                let mut e = Editor::new();
                e.load(initial, INIT_AUTHOR);
                e
            })
            .collect();
        for (t, (ci, kind, rf, span, mask)) in ops.into_iter().enumerate() {
            let ci = ci % n;
            let c = &mut clients[ci];
            match kind {
                0..=2 => {
                    let from = rf as usize % (c.len() + 1);
                    c.apply_edit(from, (from + span).min(c.len()), "", client_author(ci), t as f64, None);
                }
                3 | 4 => drop(c.undo()),
                _ => drop(c.redo()),
            }
            assert_all_valid(&clients);
            for (i, c) in clients.iter_mut().enumerate() {
                if mask & (1u8 << i) != 0 {
                    sync(c, &mut server, client_author(i));
                }
            }
        }
        prop_assert!(drain_and_check(&mut clients, &mut server, initial));
        for round in 0..3 {
            for c in clients.iter_mut() {
                while c.undo().is_some() {}
            }
            prop_assert!(drain_and_check(&mut clients, &mut server, initial), "round {}", round);
        }
        let sorted = |s: &str| {
            let mut v: Vec<char> = s.chars().collect();
            v.sort_unstable();
            v
        };
        let got = clients[0].text_content(0, clients[0].len());
        prop_assert_eq!(sorted(&got), sorted(&initial.replace('\n', "")), "{:?}", got);
    }
}

// ---------------------------------------------------------------------------
// A redone table stays a table of its own.
// ---------------------------------------------------------------------------

fn table_shapes(e: &Editor) -> Vec<(usize, usize)> {
    e.blocks(0, e.block_count())
        .into_iter()
        .filter(|b| b.kind == treapwriter_core::block::TABLE)
        .map(|b| {
            let g = e.table_at(b.pos).unwrap();
            (g.rows.len(), g.width)
        })
        .collect()
}

#[test]
fn a_redone_table_below_a_table_a_peer_joined_to_the_next_line_stays_its_own() {
    let (mut a, mut b, mut server) = two("x");
    a.insert_table(0, 1, 1, 1, 1.0);
    let cell = a.table_at(0).unwrap().cells[0].pos;
    a.apply_edit(cell, cell, "A\u{1F600}", 1, 2.0, None);
    settle(&mut a, &mut b, &mut server);

    // A second, blank table between the first and the paragraph, undone.
    let below = at(&a, "x", 0) - 1;
    a.insert_table(below, 2, 1, 1, 3.0);
    assert_eq!(table_shapes(&a), [(1, 1), (2, 1)]);
    a.undo();
    // The peer deletes the first table's close, the paragraph's open and
    // its text, so the paragraph's close now ends the table and the place
    // the second table was is inside the first, after its row.
    let close = at(&b, "x", 0) - 2;
    b.apply_edit(close, close + 3, "", 2, 4.0, None);
    settle(&mut a, &mut b, &mut server);
    assert_eq!(table_shapes(&a), [(1, 1)]);

    assert!(a.redo().is_some());
    assert_eq!(table_shapes(&a), [(1, 1), (2, 1)], "{:?}", a.text(0, a.len()));
    settle(&mut a, &mut b, &mut server);
    assert_eq!(table_shapes(&b), [(1, 1), (2, 1)]);
    a.undo();
    settle(&mut a, &mut b, &mut server);
    assert_eq!(table_shapes(&b), [(1, 1)]);
    assert_eq!(b.text_content(0, b.len()), "A\u{1F600}");
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(ProptestConfig::default().cases * 3 / 8))]

    // A inserts a table and undoes it, a peer edits, A redoes: the table is
    // back whole, as one more table, and every other table has the rows and
    // columns it had.
    #[test]
    fn a_redone_table_is_one_more_table(
        seed in 0usize..4,
        first in (any::<u16>(), 1usize..3, 1usize..3, any::<bool>(), any::<bool>()),
        second in (any::<u16>(), 1usize..3, 1usize..3),
        peer in prop::collection::vec((0u8..4, any::<u16>(), 1usize..5), 1..4),
    ) {
        let initial = ["bef\n\naft", "bef\naft", "bef\n\n\naft", "x"][seed];
        let (mut a, mut b, mut server) = two(initial);
        let (raw, rows, cols, fill, merge) = first;
        let at = raw as usize % (a.len() + 1);
        a.insert_table(at, rows, cols, 1, 1.0);
        let open = table_open(&a);
        if fill {
            let g = a.table_at(open).unwrap();
            for (i, cell) in g.cells.iter().enumerate().rev() {
                a.apply_edit(cell.pos, cell.pos, ["A", "\u{1F600}", "C", "D"][i % 4], 1, 2.0, None);
            }
        }
        if merge {
            let _ = a.table_merge_cells(open, 0, 0, rows - 1, cols - 1, 1, 3.0);
        }
        settle(&mut a, &mut b, &mut server);

        let (raw, rows, cols) = second;
        let at = raw as usize % (a.len() + 1);
        a.insert_table(at, rows, cols, 1, 4.0);
        settle(&mut a, &mut b, &mut server);
        a.undo();
        settle(&mut a, &mut b, &mut server);
        for (t, (kind, raw, span)) in peer.into_iter().enumerate() {
            let from = raw as usize % (b.len() + 1);
            let time = 5.0 + t as f64;
            match kind {
                0 => drop(b.apply_edit(from, from, "\n", 2, time, None)),
                1 => drop(b.apply_edit(from, (from + span).min(b.len()), "", 2, time, None)),
                _ => drop(b.apply_edit(from, from, "q", 2, time, None)),
            }
        }
        settle(&mut a, &mut b, &mut server);

        let mut before = table_shapes(&a);
        prop_assume!(a.redo().is_some());
        let mut after = table_shapes(&a);
        prop_assert!(a.check_invariants() && a.tables_valid());
        settle(&mut a, &mut b, &mut server);
        before.push((rows, cols));
        before.sort_unstable();
        after.sort_unstable();
        prop_assert_eq!(after, before, "{:?}", a.text(0, a.len()));
    }
}
