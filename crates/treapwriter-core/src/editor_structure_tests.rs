//! The patched structure index must equal a from-scratch scan after any
//! sequence of edits. The oracle is the pre-index O(doc) scan, kept here
//! verbatim so the index build is checked against it too.

use super::*;
use crate::block::{MAX_KIND, QUOTE};
use crate::collab::CollabServer;
use crate::structure::Entry;
use proptest::prelude::*;

/// Pre-index `compute_depths`: one running depth counter over the rope.
fn oracle_depths(doc: &str, positions: &[usize]) -> Vec<usize> {
    let mut out = Vec::with_capacity(positions.len());
    let mut depth = 0usize;
    let mut idx = 0usize;
    let mut unit = 0usize;
    for ch in doc.chars() {
        if idx >= positions.len() {
            break;
        }
        match ch {
            SENTINEL_OPEN => {
                if unit == positions[idx] {
                    out.push(depth);
                    idx += 1;
                }
                depth += 1;
            }
            SENTINEL_CLOSE => depth = depth.saturating_sub(1),
            _ => {}
        }
        unit += ch.len_utf16();
    }
    out
}

/// Pre-index `compute_closes`: a stack of open indices over the rope.
fn oracle_closes(doc: &str, positions: &[usize]) -> Vec<usize> {
    let mut out = vec![0usize; positions.len()];
    let mut idx_stack: Vec<usize> = Vec::new();
    let mut next_idx = 0usize;
    let mut unit = 0usize;
    for ch in doc.chars() {
        match ch {
            SENTINEL_OPEN => {
                if next_idx < positions.len() && unit == positions[next_idx] {
                    idx_stack.push(next_idx);
                    next_idx += 1;
                } else {
                    idx_stack.push(usize::MAX);
                }
            }
            SENTINEL_CLOSE => {
                if let Some(open_idx) = idx_stack.pop() {
                    if open_idx != usize::MAX {
                        out[open_idx] = unit;
                    }
                }
            }
            _ => {}
        }
        unit += ch.len_utf16();
    }
    out
}

/// The doc's sentinels and the block tree must describe the same blocks:
/// every open in the rope is tracked and nothing else is, and opens and
/// closes nest. Narrower than `Editor::validate`, which also enforces schema
/// parents, so a structural slip is reported on its own and not hidden by a
/// schema complaint. Returns the first disagreement.
fn sentinel_mismatch(e: &Editor) -> Option<String> {
    let text = e.doc.to_string();
    let mut opens = Vec::new();
    let mut depth = 0i64;
    let mut unit = 0usize;
    for ch in text.chars() {
        match ch {
            SENTINEL_OPEN => {
                opens.push(unit);
                depth += 1;
            }
            SENTINEL_CLOSE => {
                depth -= 1;
                if depth < 0 {
                    return Some(format!("close at {unit} has no open"));
                }
            }
            _ => {}
        }
        unit += ch.len_utf16();
    }
    if depth != 0 {
        return Some(format!("{depth} open(s) never closed"));
    }
    let tracked = e.blocks.positions();
    if tracked != opens {
        return Some(format!("rope opens {opens:?} vs tracked {tracked:?}"));
    }
    None
}

/// Whether the index is still the patched one (not about to be rebuilt).
fn live(e: &Editor) -> bool {
    e.structure_cache.borrow().revision == e.doc_revision
}

/// Assert the editor's index (patched if it was live) equals a fresh build,
/// and that a fresh build equals the oracle scan.
fn check(e: &Editor) {
    let fresh = StructureIndex::build(&e.doc, &e.blocks);
    let fresh_entries: Vec<Entry> = fresh.range(0, fresh.len());

    let text = e.doc.to_string();
    let positions = e.blocks.positions();
    let depths = oracle_depths(&text, &positions);
    let closes = oracle_closes(&text, &positions);
    assert_eq!(fresh_entries.len(), positions.len());
    for (i, ent) in fresh_entries.iter().enumerate() {
        assert_eq!(ent.pos, positions[i], "build pos {i}");
        assert_eq!(ent.close, closes[i], "build close {i}");
        assert_eq!(
            ent.depth,
            depths.get(i).copied().unwrap_or(0),
            "build depth {i}"
        );
    }

    let cache = e.structure_cache();
    let patched = cache.index.range(0, cache.index.len());
    assert_eq!(
        patched, fresh_entries,
        "patched index diverged from a full rebuild"
    );
    drop(cache);

    for p in 0..=e.len() + 1 {
        let want = e
            .blocks
            .open_at_or_before(p.min(e.len()))
            .and_then(|o| positions.iter().position(|&q| q == o))
            .unwrap_or(0);
        assert_eq!(e.block_at(p), want, "block_at({p})");
    }

    // `blocks()` against one text/authorship lookup per block, over every
    // window start so a window may open inside a table as well as on it.
    let len = e.doc.len();
    let want: Vec<BlockData> = fresh_entries
        .iter()
        .map(|ent| {
            let inner_from = (ent.pos + 1).min(len);
            let inner_to = ent.close.max(inner_from).min(len);
            let runs = e.authors.project_styled(inner_from, inner_to);
            BlockData {
                kind: e.blocks.kind_at(ent.pos).unwrap_or(PARAGRAPH),
                text: e.doc.text_content(inner_from, inner_to),
                span_attrs: runs.iter().map(|r| r.attrs.clone()).collect(),
                spans: runs
                    .into_iter()
                    .map(|r| (r.len as u32, r.author, r.marks))
                    .collect(),
                depth: ent.depth,
                pos: inner_from,
                attrs: told(e.blocks.attrs_at(ent.pos)),
            }
        })
        .collect();
    let n = want.len();
    assert_eq!(e.blocks(0, n + 2), want, "blocks(0, all)");
    for i in 0..n {
        assert_eq!(
            e.blocks(i, i + 3),
            want[i..(i + 3).min(n)],
            "blocks({i}, +3)"
        );
    }
}

#[derive(Debug, Clone)]
enum Op {
    Edit {
        client: usize,
        at: usize,
        del: usize,
        text: String,
    },
    Table {
        client: usize,
        at: usize,
        rows: usize,
        cols: usize,
    },
    Kind {
        client: usize,
        at: usize,
        kind: BlockKind,
    },
    /// A native table op on the table holding `at` (else the first one).
    TableEdit {
        client: usize,
        at: usize,
        pick: u8,
        arg: u16,
    },
    Undo(usize),
    Redo(usize),
    Sync(usize),
}

fn table_op(e: &mut Editor, at: usize, pick: u8, arg: u16, author: AuthorId, t: f64) {
    let at = at % (e.len() + 1);
    let first = e.blocks.in_range(0, e.len()).into_iter().find(|&(_, k)| k == TABLE);
    let Some(g) = e.table_at(at).or_else(|| first.and_then(|(p, _)| e.table_at(p))) else {
        return;
    };
    let p = g.open;
    let r = arg as usize % (g.rows.len() + 1);
    let c = (arg as usize >> 8) % (g.width + 1);
    let flag = pick & 0x80 != 0;
    match pick % 7 {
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
        5 => drop(e.table_split_cell(p, r, c, author, t)),
        _ => drop(e.table_delete(p, author, t)),
    }
}

fn text() -> impl Strategy<Value = String> {
    prop::collection::vec(
        prop::sample::select(vec!["a", "bc", "\u{e9}", "\n", " ", "\u{1F680}"]),
        0..5,
    )
    .prop_map(|v| v.concat())
}

fn op(clients: usize) -> impl Strategy<Value = Op> {
    let c = 0..clients;
    prop_oneof![
        6 => (c.clone(), 0..400usize, 0..6usize, text())
            .prop_map(|(client, at, del, text)| Op::Edit { client, at, del, text }),
        // Wide deletes span several blocks, tables included.
        1 => (c.clone(), 0..400usize, 6..80usize, text())
            .prop_map(|(client, at, del, text)| Op::Edit { client, at, del, text }),
        1 => (c.clone(), 0..400usize, 1..3usize, 1..3usize)
            .prop_map(|(client, at, rows, cols)| Op::Table { client, at, rows, cols }),
        1 => (c.clone(), 0..400usize, 0..=MAX_KIND)
            .prop_map(|(client, at, kind)| Op::Kind { client, at, kind }),
        2 => (c.clone(), 0..400usize, any::<u8>(), any::<u16>())
            .prop_map(|(client, at, pick, arg)| Op::TableEdit { client, at, pick, arg }),
        1 => c.clone().prop_map(Op::Undo),
        1 => c.clone().prop_map(Op::Redo),
        2 => c.prop_map(Op::Sync),
    ]
}

fn init_text() -> impl Strategy<Value = String> {
    prop::collection::vec(
        prop::sample::select(vec!["ab", "\n", "\u{1F680}", "xyz"]),
        0..12,
    )
    .prop_map(|v| v.concat())
}

fn sync(client: &mut Editor, server: &mut CollabServer, author: AuthorId) {
    for _ in 0..8 {
        for batch in server.changes_since(client.collab_version()) {
            let own = batch.author == author;
            client.collab_receive(batch, own, &[]);
        }
        match client.collab_sendable() {
            None => return,
            Some(s) => {
                let _ = server.try_receive(s.version, s.batch);
            }
        }
    }
}

/// Apply `ops` to clients that all start from `init`, checking the touched
/// client's sentinels and index after every op.
fn run(init: &str, clients: usize, ops: Vec<Op>) {
    let mut sim = Sim::new(init, clients);
    for c in &sim.clients {
        check(c);
    }
    for op in ops {
        let desc = format!("{op:?}");
        let touched = sim.step(op);
        let e = &sim.clients[touched];
        if let Some(why) = sentinel_mismatch(e) {
            panic!(
                "sentinels and block tree disagree after {desc}: {why}\n{:?}",
                e.doc.to_string()
            );
        }
        check(e);
        assert!(
            e.validate(),
            "schema broken after {desc}: {:?} kinds {:?}",
            e.doc.to_string(),
            kinds(e)
        );
        assert!(e.tables_valid(), "ragged table after {desc}: {:?}", e.doc.to_string());
    }
    // A repair is a local step like any other, so it must not cost
    // convergence: once everyone has synced, every replica is the server's.
    for _ in 0..2 {
        for i in 0..sim.clients.len() {
            sync(&mut sim.clients[i], &mut sim.server, i as AuthorId + 1);
        }
    }
    let docs: Vec<String> = sim.clients.iter().map(|c| c.doc.to_string()).collect();
    assert!(docs.windows(2).all(|w| w[0] == w[1]), "diverged: {docs:?}");
    for c in &sim.clients {
        assert_eq!(sentinel_mismatch(c), None);
        assert!(c.validate(), "{:?} kinds {:?}", c.doc.to_string(), kinds(c));
    }
}

/// Clients that all start from `init`, sharing one server.
struct Sim {
    server: CollabServer,
    clients: Vec<Editor>,
    t: f64,
}

impl Sim {
    fn new(init: &str, clients: usize) -> Self {
        let server = CollabServer::new();
        let mut clients: Vec<Editor> = (0..clients).map(|_| Editor::new()).collect();
        for c in clients.iter_mut() {
            c.load(init, 0);
            c.collab_join(server.version());
        }
        Sim {
            server,
            clients,
            t: 1.0,
        }
    }

    /// Apply one op, returning the index of the client it touched.
    fn step(&mut self, op: Op) -> usize {
        self.t += 1.0;
        let t = self.t;
        let clients = &mut self.clients;
        match op {
            Op::Edit {
                client,
                at,
                del,
                text,
            } => {
                let c = &mut clients[client];
                let from = at % (c.len() + 1);
                let to = (from + del).min(c.len());
                c.apply_edit(from, to, &text, client as AuthorId + 1, t, None);
                client
            }
            Op::Table {
                client,
                at,
                rows,
                cols,
            } => {
                let c = &mut clients[client];
                let at = at % (c.len() + 1);
                c.insert_table(at, rows, cols, client as AuthorId + 1, t);
                client
            }
            Op::Kind { client, at, kind } => {
                let c = &mut clients[client];
                let at = at % (c.len() + 1);
                c.set_block_kind(at, at, kind, client as AuthorId + 1, t);
                client
            }
            Op::TableEdit {
                client,
                at,
                pick,
                arg,
            } => {
                table_op(&mut clients[client], at, pick, arg, client as AuthorId + 1, t);
                client
            }
            Op::Undo(client) => {
                clients[client].undo();
                client
            }
            Op::Redo(client) => {
                clients[client].redo();
                client
            }
            Op::Sync(client) => {
                sync(&mut clients[client], &mut self.server, client as AuthorId + 1);
                client
            }
        }
    }
}

/// Not a gate: counts, over random two-client runs (2,000 unless
/// `SENTINEL_CASES` says otherwise), the doc-changing ops that leave the
/// touched client's sentinels and block tree disagreeing (only the first per
/// run, since later ops start from a broken doc), and the runs whose
/// clients still differ after a final sync.
/// `cargo test -p treapwriter-core --lib count_sentinel -- --ignored --nocapture`
#[test]
#[ignore]
fn count_sentinel_mismatches() {
    use proptest::strategy::ValueTree;
    use proptest::test_runner::TestRunner;
    let cases: usize = std::env::var("SENTINEL_CASES")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(2000);
    let strategy = (init_text(), prop::collection::vec(op(2), 1..25));
    let mut runner = TestRunner::deterministic();
    let (mut changing, mut bad, mut diverged) = (0usize, Vec::new(), 0usize);
    let mut invalid = Vec::new();
    for _ in 0..cases {
        let (init, ops) = strategy.new_tree(&mut runner).unwrap().current();
        let mut sim = Sim::new(&init, 2);
        let all_ops = ops.clone();
        for op in ops {
            let desc = format!("{op:?}");
            let revs: Vec<u64> = sim.clients.iter().map(|c| c.doc_revision).collect();
            let was_valid = sim.clients[0].validate() && sim.clients[1].validate();
            let touched = sim.step(op);
            let e = &sim.clients[touched];
            if e.doc_revision == revs[touched] {
                continue;
            }
            changing += 1;
            if let Some(why) = sentinel_mismatch(e) {
                bad.push(format!("{desc}: {why}"));
                break;
            }
            if was_valid && !e.validate() {
                invalid.push(format!(
                    "{desc}: {:?} kinds {:?}\n  from {init:?} {all_ops:?}",
                    e.doc.to_string(),
                    kinds(e)
                ));
                break;
            }
        }
        for _ in 0..2 {
            sync(&mut sim.clients[0], &mut sim.server, 1);
            sync(&mut sim.clients[1], &mut sim.server, 2);
        }
        if sim.clients[0].doc.to_string() != sim.clients[1].doc.to_string() {
            diverged += 1;
        }
    }
    for b in &bad {
        println!("{b}");
    }
    for b in &invalid {
        println!("{b}");
    }
    println!("{} of {changing} doc-changing ops broke the invariant", bad.len());
    println!(
        "{} of {changing} doc-changing ops took a valid doc to an invalid one",
        invalid.len()
    );
    println!("{diverged} of {cases} runs diverged after a final sync");
}

fn kinds(e: &Editor) -> Vec<BlockKind> {
    let mut positions = e.blocks.positions();
    positions.sort_unstable();
    positions
        .iter()
        .map(|&p| e.blocks.kind_at(p).unwrap_or(PARAGRAPH))
        .collect()
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(ProptestConfig::default().cases * 25 / 32))]

    /// Remote steps reach `apply_change` rebased and possibly split into
    /// several `Replace` sections, each patched in turn.
    #[test]
    fn patched_index_matches_full_rebuild_across_collab(
        init in init_text(),
        ops in prop::collection::vec(op(2), 1..25),
    ) {
        run(&init, 2, ops);
    }

    #[test]
    fn patched_index_matches_full_rebuild_single_client(
        init in init_text(),
        ops in prop::collection::vec(op(1), 1..25),
    ) {
        run(&init, 1, ops);
    }
}

fn first_open_after(e: &Editor, pos: usize) -> usize {
    (pos..e.len())
        .find(|&p| e.text(p, p + 1).starts_with(SENTINEL_OPEN))
        .expect("an open token after pos")
}

/// The common edits keep the index live (patched, not rebuilt), which is
/// what makes them cheap; the property test above only proves that whatever
/// the index holds is right.
#[test]
fn typing_enter_backspace_and_tables_patch_without_rebuild() {
    let mut e = Editor::new();
    e.load("alpha\nbeta\ngamma", 1);
    let _ = e.block_count();
    let _ = e.blocks(0, 3);
    assert!(live(&e));

    e.apply_edit(2, 2, "x", 1, 1.0, None);
    assert!(live(&e), "plain typing");
    check(&e);

    e.apply_edit(4, 4, "\n", 1, 2.0, None);
    assert!(live(&e), "enter");
    check(&e);

    let open = first_open_after(&e, 4);
    e.apply_edit(open - 1, open + 1, "", 1, 3.0, None);
    assert!(live(&e), "backspace merge");
    check(&e);

    e.insert_table(3, 2, 2, 1, 4.0);
    assert!(live(&e), "insert table");
    check(&e);

    // Typing inside a table cell moves the closes of the enclosing cell,
    // row and table, not just the paragraph's.
    let cell_para = (0..e.block_count())
        .find(|&i| e.blocks(i, i + 1)[0].depth == 3)
        .expect("a paragraph inside a cell");
    let pos = e.structure_cache().index.get(cell_para).unwrap().pos + 1;
    e.apply_edit(pos, pos, "cell", 1, 5.0, None);
    assert!(live(&e), "typing in a cell");
    check(&e);

    e.undo();
    e.undo();
    e.redo();
    assert!(live(&e), "undo/redo");
    check(&e);
}

/// `load` knows the flat paragraph structure it creates, so the first render
/// of a freshly loaded big doc should not pay a whole-document scan.
#[test]
fn load_builds_the_index_without_a_scan() {
    let mut e = Editor::new();
    e.load("a\n\u{1F680}b\n\nc", 1);
    assert!(live(&e));
    check(&e);
    e.load("", 1);
    assert!(live(&e));
    check(&e);
}

/// Typing at every position of a doc holding a table grows the closes of
/// whichever paragraph, cell, row and table enclose the keystroke, and the
/// patches accumulate across the whole run without a rebuild in between.
/// An authority draws nothing, so nothing else asks it for the index. Without
/// one each key looks for half a block in the whole document.
#[test]
fn a_batch_received_after_loading_a_snapshot_leaves_a_live_index() {
    let mut peer = Editor::new();
    peer.load("one\ntwo\nthree", 1);
    let mut authority = Editor::new();
    authority.load_snapshot(&peer.snapshot().unwrap()).unwrap();
    for n in 0..3 {
        peer.apply_edit(2, 2, "x", 1, f64::from(n), None);
        let batch = peer.collab_sendable().unwrap().batch;
        peer.collab_receive(batch.clone(), true, &[]);
        authority.try_collab_receive(batch, false, &[]).unwrap();
        assert!(live(&authority), "after batch {n}");
        check(&authority);
    }
}

#[test]
fn typing_at_every_position_around_a_table_stays_exact() {
    let mut e = Editor::new();
    e.load("one\ntwo", 1);
    e.insert_table(2, 2, 2, 1, 0.0);
    assert!(live(&e));
    for p in 0..e.len() {
        e.apply_edit(p, p, "x", 1, 0.0, None);
        check(&e);
    }
}

/// A delete that would take every block keeps one, and with a table nested
/// in the only paragraph the last open in range is a cell's paragraph, whose
/// ancestors' closes lie after it.
#[test]
fn deleting_a_tables_edge_leaves_an_emoji_below_it_outside() {
    for below in ["abc", "🦀bc"] {
        let mut e = Editor::new();
        e.load(&format!("q\n{below}"), 0);
        e.insert_table(3, 1, 1, 1, 0.0);
        let before = e.doc_hash();
        // q's block is 0..3, then four opens and four closes: 10 is the TABLE's.
        assert_eq!(e.blocks.kind_at(3), Some(TABLE));
        e.apply_edit(10, 11, "", 1, 0.0, None);
        assert_eq!(e.doc_hash(), before, "{below}");
    }
}

#[test]
fn deleting_every_block_around_a_nested_table_stays_balanced() {
    let mut e = Editor::new();
    e.load("xyzab", 0);
    e.insert_table(1, 1, 1, 1, 1.0);
    e.apply_edit(0, 6, "", 1, 2.0, None);
    assert_eq!(sentinel_mismatch(&e), None, "{:?}", e.doc.to_string());
    check(&e);
}

/// Two clients synced to the server, each loaded with `init`.
fn pair(init: &str) -> (CollabServer, Editor, Editor) {
    let server = CollabServer::new();
    let (mut a, mut b) = (Editor::new(), Editor::new());
    for e in [&mut a, &mut b] {
        e.load(init, 0);
        e.collab_join(server.version());
    }
    (server, a, b)
}

/// Each delete keeps the sentinels balanced, but they overlap on the second
/// block's lone open, so together they take two closes and one open.
#[test]
fn concurrent_join_and_block_delete_stay_balanced_and_converge() {
    let (mut server, mut a, mut b) = pair("\nab");
    assert_eq!(a.doc.to_string(), "\u{fdd0}\u{fdd1}\u{fdd0}ab\u{fdd1}");
    b.apply_edit(2, 6, "", 2, 1.0, None);
    sync(&mut b, &mut server, 2);
    // Backspace at the start of the second block joins it to the first.
    a.apply_edit(1, 2, "", 1, 2.0, None);
    sync(&mut a, &mut server, 1);
    assert_eq!(sentinel_mismatch(&a), None, "{:?}", a.doc.to_string());
    check(&a);
    sync(&mut b, &mut server, 2);
    assert_eq!(a.doc.to_string(), b.doc.to_string());
    assert!(a.validate() && b.validate());
}

/// Text typed into a block that a peer deleted outlives its block.
#[test]
fn text_typed_into_a_block_a_peer_deleted_gets_a_paragraph() {
    let (mut server, mut a, mut b) = pair("ab\nxyz");
    a.apply_edit(4, 9, "", 1, 1.0, None);
    sync(&mut a, &mut server, 1);
    b.apply_edit(5, 5, "q", 2, 2.0, None);
    sync(&mut b, &mut server, 2);
    assert!(b.validate(), "{:?}", b.doc.to_string());
    check(&b);
    sync(&mut a, &mut server, 1);
    assert_eq!(a.doc.to_string(), b.doc.to_string());
    // Enter in the surviving text must not strand a close.
    let at = b.len() - 1;
    b.apply_edit(at, at, "\n", 2, 3.0, None);
    assert_eq!(sentinel_mismatch(&b), None, "{:?}", b.doc.to_string());
    assert!(b.validate(), "{:?}", b.doc.to_string());
}

/// An Enter whose block a peer deleted survives as a stray `close+open`; the
/// undo of that Enter, rebased over the delete and the repair, then takes
/// only the open.
#[test]
fn undoing_an_enter_into_a_block_a_peer_deleted_stays_balanced() {
    let (mut server, mut a, mut b) = pair("ab\nxy");
    a.apply_edit(0, 4, "", 1, 1.0, None);
    sync(&mut a, &mut server, 1);
    b.apply_edit(1, 1, "\n", 2, 2.0, None);
    sync(&mut b, &mut server, 2);
    assert_eq!(sentinel_mismatch(&b), None, "{:?}", b.doc.to_string());
    b.undo();
    assert_eq!(sentinel_mismatch(&b), None, "{:?}", b.doc.to_string());
    check(&b);
    sync(&mut b, &mut server, 2);
    sync(&mut a, &mut server, 1);
    assert_eq!(a.doc.to_string(), b.doc.to_string());
    assert!(a.validate(), "{:?}", a.doc.to_string());
}

/// The counting harness's seed: the final sync's balancing repair dropped
/// the close that kept a ROW inside its TABLE, leaving it at top level.
#[test]
fn a_sync_that_strands_a_row_at_top_level_stays_schema_valid() {
    use Op::{Redo, Sync, Undo};
    let edit = |client, at, del, text: &str| Op::Edit {
        client,
        at,
        del,
        text: text.into(),
    };
    let table = |client, at, rows, cols| Op::Table {
        client,
        at,
        rows,
        cols,
    };
    let ops = vec![
        edit(1, 187, 1, "\n\u{e9}"),
        Undo(0),
        table(0, 215, 2, 1),
        edit(1, 251, 0, ""),
        Sync(1),
        Sync(1),
        edit(0, 183, 1, "\u{1F680}\n\n"),
        table(0, 265, 2, 1),
        Sync(0),
        Redo(1),
        edit(0, 352, 57, "\n\n\u{1F680} "),
        edit(1, 349, 4, ""),
        Undo(0),
        Redo(0),
        Sync(1),
        edit(1, 396, 59, ""),
        Undo(0),
        Sync(0),
        Sync(1),
    ];
    run("xyzab\u{1F680}\u{1F680}\nabxyzabab\u{1F680}", 2, ops);
}

/// The reviewer's post-sync shape, `O C O C O C O C O ébc C O C` with the
/// last two blocks still ROW: the repair makes the one holding text a
/// paragraph, as a `Block` step a peer receives, takes the empty shell out,
/// and leaves no undo entry behind.
#[test]
fn repair_retags_a_row_left_at_top_level_and_drops_an_empty_one() {
    let mut e = Editor::new();
    e.load("\n\n\n\n\u{e9}bc\n", 0);
    let loaded = e.doc.to_string();
    // With an entry already in history, an undo that reached the repair
    // would show up as a ROW kind or the dropped block coming back.
    e.apply_edit(1, 1, "z", 1, 1.0, None);
    let opens = {
        let mut p = e.blocks.positions();
        p.sort_unstable();
        p
    };
    assert_eq!(opens.len(), 6);
    for &p in &opens[4..] {
        e.blocks.set_kind(p, ROW);
    }
    assert!(!e.validate());
    let steps = e.repair_structure(None);
    assert!(e.validate(), "kinds {:?}", kinds(&e));
    assert_eq!(kinds(&e), vec![PARAGRAPH; 5]);
    assert_eq!(steps.len(), 2);
    assert!(matches!(steps[0], Step::Replace(_)));
    assert!(matches!(
        steps[1],
        Step::Block {
            kind: PARAGRAPH,
            prev: ROW,
            ..
        }
    ));
    assert!(e.collab.unconfirmed.ends_with(&steps));
    assert!(e.undo().is_some());
    let shell = format!("{SENTINEL_OPEN}{SENTINEL_CLOSE}");
    assert_eq!(e.doc.to_string(), loaded.strip_suffix(shell.as_str()).unwrap());
    assert_eq!(kinds(&e), vec![PARAGRAPH; 5]);
    assert_eq!(e.undo(), None);
}

/// A TABLE holding no row lays nothing out, and as a TABLE nothing draws
/// what else it holds, so the repair leaves a paragraph in its place. Two
/// peers each deleting one of a table's last two rows leave one.
#[test]
fn repair_makes_a_table_left_with_no_rows_a_paragraph() {
    let mut e = Editor::new();
    e.load("x\ny", 0);
    e.insert_table(3, 1, 1, 0, 0.0);
    let kept = e.len();
    e.insert_table(kept - 3, 1, 1, 0, 0.0);
    let tables: Vec<usize> = e
        .blocks
        .in_range(0, e.len())
        .into_iter()
        .filter(|&(_, k)| k == TABLE)
        .map(|(p, _)| p)
        .collect();
    assert_eq!(tables.len(), 2);
    for (p, k) in e.blocks.in_range(tables[0], tables[0] + 4) {
        if matches!(k, ROW | CELL) {
            e.blocks.set_kind(p, PARAGRAPH);
        }
    }
    assert!(e.validate() && !e.tables_valid());
    let steps = e.repair_structure(None);
    assert!(!steps.is_empty());
    let p = PARAGRAPH;
    assert_eq!(kinds(&e), vec![p, p, TABLE, ROW, CELL, p, p]);
    assert!(e.validate() && e.tables_valid());

    // With every row gone, tokens and all, a retag is enough.
    let (mut server, mut a, mut b) = pair("x");
    a.insert_table(a.len(), 2, 1, 1, 1.0);
    sync(&mut a, &mut server, 1);
    sync(&mut b, &mut server, 2);
    let t = a.blocks.in_range(0, a.len())[1].0;
    a.table_delete_row(t, 0, 1, 2.0);
    b.table_delete_row(t, 1, 2, 2.0);
    sync(&mut a, &mut server, 1);
    sync(&mut b, &mut server, 2);
    sync(&mut a, &mut server, 1);
    assert_eq!(a.doc.to_string(), b.doc.to_string());
    assert_eq!(kinds(&a), vec![p, p]);
    assert!(a.validate() && a.tables_valid());
    // Each undo puts its row back, and the first makes the block a table again.
    a.undo();
    sync(&mut a, &mut server, 1);
    sync(&mut b, &mut server, 2);
    assert_eq!(kinds(&b), vec![p, TABLE, ROW, CELL, p]);
    b.undo();
    sync(&mut b, &mut server, 2);
    sync(&mut a, &mut server, 1);
    assert_eq!(a.doc.to_string(), b.doc.to_string());
    assert_eq!(kinds(&a), vec![p, TABLE, ROW, CELL, p, ROW, CELL, p]);
    assert!(a.validate() && a.tables_valid());
}

/// The kind repair of a window: a stranded ROW that holds text and a TABLE
/// that holds no block both become paragraphs, and a text block whose
/// first content is a ROW becomes the TABLE it was.
#[test]
fn kind_repair_retags_stranded_rows_and_blockless_tables() {
    let mut e = Editor::new();
    e.load("x\ny\nz", 0);
    let opens = {
        let mut p = e.blocks.positions();
        p.sort_unstable();
        p
    };
    assert_eq!(opens.len(), 3);
    // `set_block_kind` no longer makes a table of a text block.
    e.set_block_kind(opens[1] + 1, opens[1] + 1, TABLE, 1, 1.0);
    assert_eq!(e.blocks.kind_at(opens[1]), Some(PARAGRAPH));
    e.blocks.set_kind(opens[1], TABLE);
    e.blocks.set_kind(opens[2], ROW);
    assert!(!e.validate());
    let retags = vec![(opens[1], PARAGRAPH, TABLE), (opens[2], PARAGRAPH, ROW)];
    assert_eq!(e.kind_repair_in(Some((0, e.len()))), retags);
    let steps = e.repair_structure(None);
    assert_eq!(steps.len(), 2);
    assert!(steps.iter().all(|s| matches!(s, Step::Block { kind: PARAGRAPH, .. })));
    assert_eq!(kinds(&e), vec![PARAGRAPH; 3]);
    assert!(e.validate());

    let mut e = Editor::new();
    e.load("x", 0);
    e.insert_table(e.len(), 1, 1, 1, 1.0);
    let t = e.blocks.in_range(0, e.len())[1].0;
    e.blocks.set_kind(t, crate::block::QUOTE);
    assert!(!e.validate());
    assert_eq!(e.kind_repair_in(None), vec![(t, TABLE, crate::block::QUOTE)]);
    assert_eq!(e.structure_repair(), None, "the row stays a row");
}

proptest! {
    /// Raw multi-section changes, as remote steps arrive, may insert or
    /// remove any sentinel and need not leave the doc balanced: each
    /// section must patch the index or leave it stale for a rebuild, and
    /// never serve a wrong one.
    #[test]
    fn raw_multi_section_changes_match_full_rebuild(
        rounds in prop::collection::vec(
            prop::collection::vec((0usize..80, 0usize..4, 0usize..5), 1..4),
            1..8,
        ),
    ) {
        let texts = [
            String::from("x"),
            String::new(),
            String::from("yz"),
            format!("{SENTINEL_CLOSE}{SENTINEL_OPEN}"),
            format!("{SENTINEL_OPEN}q{SENTINEL_CLOSE}"),
        ];
        let mut e = Editor::new();
        e.load("one\ntwo three\n\nfour\nfive", 1);
        e.insert_table(9, 2, 2, 1, 0.0);
        for round in rounds {
            let _ = e.blocks(0, e.block_count());
            let mut cs = ChangeSet::replace(e.len(), 0, 0, "");
            for (at, del, which) in round {
                let len = cs.len_after();
                let from = at % (len + 1);
                let to = (from + del).min(len);
                cs = cs.compose(&ChangeSet::replace(len, from, to, &texts[which]));
            }
            e.apply_change(&cs, 1, true);
            check(&e);
        }
    }
}

/// One raw change over `e`'s current doc: the `(at, del, text)` cuts that do
/// not overlap an earlier one, snapped off surrogate pairs, as remote steps
/// and undo inverses arrive (any sentinel in or out, balanced or not).
fn raw_step(e: &Editor, cuts: &[(usize, usize, usize)], texts: &[String]) -> ChangeSet {
    let len = e.len();
    let mut cuts: Vec<(usize, usize, &str)> = cuts
        .iter()
        .map(|&(at, del, which)| {
            let from = e.doc.snap(at % (len + 1));
            let to = e.doc.snap((from + del).min(len));
            (from, to, texts[which].as_str())
        })
        .collect();
    cuts.sort_unstable();
    let mut sections = Vec::new();
    let mut pos = 0usize;
    for (from, to, insert) in cuts {
        if from < pos {
            continue;
        }
        if from > pos {
            sections.push(Section::Retain(from - pos));
        }
        sections.push(Section::Replace {
            insert: insert.to_string(),
            ins_len_u16: insert.encode_utf16().count(),
            deleted: String::new(),
            del_len_u16: to - from,
            deleted_spans: Vec::new(),
            insert_spans: None,
        });
        pos = to;
    }
    if len > pos {
        sections.push(Section::Retain(len - pos));
    }
    sections.into()
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(ProptestConfig::default().cases * 2))]

    /// The scope taken before a run of raw steps lands on a balanced doc
    /// must make the scoped repair equal the full scan, whatever the steps
    /// leave unbalanced. A second editor built the same way finds where each
    /// step lands, since the scope is taken before any of them applies.
    #[test]
    fn scoped_repair_matches_full_scan_on_raw_steps(
        init in init_text(),
        table_at in 0usize..60,
        steps in prop::collection::vec(
            prop::collection::vec((0usize..80, 0usize..8, 0usize..6), 1..4),
            1..5,
        ),
    ) {
        let texts = [
            String::from("x"),
            String::new(),
            String::from("\u{1F680}"),
            format!("{SENTINEL_CLOSE}{SENTINEL_OPEN}"),
            format!("{SENTINEL_OPEN}q{SENTINEL_CLOSE}"),
            SENTINEL_CLOSE.to_string(),
        ];
        let build = || {
            let mut e = Editor::new();
            e.load(&init, 1);
            let at = e.doc.snap(table_at % (e.len() + 1));
            e.insert_table(at, 2, 2, 1, 0.0);
            e
        };
        let (mut probe, mut e) = (build(), build());
        prop_assert_eq!(e.structure_repair(), None);
        let mut run_steps = Vec::new();
        for cuts in &steps {
            let cs = raw_step(&probe, cuts, &texts);
            probe.apply_change(&cs, 1, true);
            run_steps.push(Step::Replace(cs));
        }
        let _ = e.blocks(0, e.block_count());
        let scope = e.repair_scope(&run_steps);
        prop_assert!(scope.is_some());
        for step in &run_steps {
            if let Step::Replace(cs) = step {
                e.apply_change(cs, 1, true);
            }
        }
        let window = e.repair_window(scope);
        prop_assert!(window.is_some());
        prop_assert_eq!(e.structure_repair_in(window), e.structure_repair());
        // Raw steps strand ROW and CELL opens no editor command would. They
        // bypass history, so it no longer fits the doc the repair rebases.
        e.history.clear();
        e.repair_structure(scope);
        prop_assert!(e.validate(), "{:?} kinds {:?}", e.doc.to_string(), kinds(&e));
    }

    /// `repair_structure` checks its scoped scan against the full one in
    /// every debug build, so these runs hold the two equal across collab,
    /// undo and redo with tables and astral text, on top of the balance and
    /// convergence checks in `run`.
    #[test]
    fn scoped_repair_matches_full_scan_across_collab_undo_redo(
        init in init_text(),
        ops in prop::collection::vec(op(2), 1..40),
    ) {
        run(&init, 2, ops);
    }
}

/// The collab runs above prove nothing if every repair fell back to the
/// full scan, or if no scoped one ever had anything to repair.
#[test]
fn collab_undo_redo_repairs_take_the_scoped_path() {
    use proptest::strategy::ValueTree;
    use proptest::test_runner::TestRunner;
    SCOPED_REPAIRS.with(|n| n.set((0, 0)));
    let strategy = (init_text(), prop::collection::vec(op(2), 1..40));
    let mut runner = TestRunner::deterministic();
    for _ in 0..300 {
        let (init, ops) = strategy.new_tree(&mut runner).unwrap().current();
        run(&init, 2, ops);
    }
    let (scoped, repaired) = SCOPED_REPAIRS.with(|n| n.get());
    assert!(scoped > 0 && repaired > 0, "scoped {scoped}, repaired {repaired}");
}

/// The proptest seed: tables nested in each other's cells until the last
/// one's paragraphs would open past MAX_DEPTH.
#[test]
fn a_table_nested_past_max_depth_is_refused_in_a_run() {
    let edit = |at, del, text: &str| Op::Edit {
        client: 0,
        at,
        del,
        text: text.into(),
    };
    let table = |at, rows, cols| Op::Table {
        client: 0,
        at,
        rows,
        cols,
    };
    let ops = vec![
        table(57, 2, 1),
        table(21, 1, 1),
        edit(310, 1, "bc\u{e9}"),
        edit(246, 0, "\u{e9}"),
        edit(154, 0, "\u{1F680}"),
        table(224, 1, 2),
        table(93, 2, 1),
        edit(226, 3, "a\u{1F680}a"),
        table(264, 1, 1),
    ];
    run("abababababxyzabab", 1, ops);
}

/// Each 1x1 table lands in the previous one's cell, before the paragraph
/// the caret is in, three levels further down, until one would put its
/// paragraph past MAX_DEPTH. That one changes nothing, while a cell one
/// table shallower still takes a table.
#[test]
fn insert_table_refuses_to_nest_past_max_depth() {
    let mut e = Editor::new();
    e.load("x", 0);
    let mut at = 1;
    let mut tables = 0;
    loop {
        let before = e.doc.to_string();
        let sent = e.collab.unconfirmed.len();
        e.insert_table(at, 1, 1, 1, 1.0);
        assert!(e.validate() && e.tables_valid());
        if e.doc.to_string() == before {
            assert_eq!(e.collab.unconfirmed.len(), sent);
            break;
        }
        tables += 1;
        // TABLE, ROW, CELL and PARAGRAPH open at `at - 1..at + 3`.
        at += 3;
    }
    // Cell paragraphs 4, 7, 10, 13 and 16 blocks deep.
    assert_eq!(tables, 5);
    assert_eq!(e.depth_at(at), MAX_DEPTH);
    let before = e.doc.to_string();

    // The paragraph next to the deepest table, in the cell that holds it.
    let shallower = e
        .blocks(0, e.block_count())
        .into_iter()
        .find(|b| b.kind == PARAGRAPH && b.depth + 1 == MAX_DEPTH - 3)
        .unwrap();
    e.insert_table(shallower.pos, 1, 1, 1, 3.0);
    assert_ne!(e.doc.to_string(), before);
    assert!(e.validate());
    assert!(e.tables_valid());
    assert!(e.undo().is_some());
    assert_eq!(e.doc.to_string(), before);
}

/// Position of `needle` in the raw doc, plus `off`.
fn at(e: &Editor, needle: &str, off: usize) -> usize {
    let raw = e.doc.to_string();
    let byte = raw.find(needle).unwrap_or_else(|| panic!("no {needle:?} in {raw:?}"));
    raw[..byte].encode_utf16().count() + off
}

/// "abc" + a 1x2 table + "def" in one paragraph, as editors from before
/// tables were kept out of text blocks built it. The last open before a
/// caret in "def" is the last cell's paragraph.
#[test]
fn a_caret_in_text_after_a_nested_table_acts_on_the_block_around_both() {
    let mut e = Editor::new();
    e.load("abcdef", 1);
    e.insert_table_nested(4, 1, 2, 1, 1.0);
    let p = PARAGRAPH;
    assert_eq!(kinds(&e), vec![p, TABLE, ROW, CELL, p, CELL, p]);
    let d = at(&e, "def", 0);
    // `block_at` stays the last open before the caret, which the views
    // bisect over, so here it still names the last cell's paragraph.
    assert_eq!(e.block_at(d + 1), 6);

    e.set_block_kind(d + 1, d + 1, crate::block::H1, 1, 2.0);
    assert_eq!(kinds(&e), vec![crate::block::H1, TABLE, ROW, CELL, p, CELL, p]);
    e.set_block_attr(d + 1, d + 1, "align", Some("center"), 1, 3.0);
    assert_eq!(e.block_attrs(0).get("align").map(String::as_str), Some("center"));
    for i in 1..e.block_count() {
        assert!(e.block_attrs(i).is_empty(), "block {i}");
    }
    // One press each, back to the plain paragraph.
    e.undo().unwrap();
    e.undo().unwrap();
    assert_eq!(kinds(&e), vec![p, TABLE, ROW, CELL, p, CELL, p]);
    assert!(e.block_attrs(0).is_empty());

    // A range from "abc" into "def" still reaches the cells' paragraphs.
    e.set_block_kind(2, d + 1, crate::block::QUOTE, 1, 4.0);
    let q = crate::block::QUOTE;
    assert_eq!(kinds(&e), vec![q, TABLE, ROW, CELL, q, CELL, q]);
}

fn nested(depth: usize) -> String {
    format!(
        "{}{}",
        SENTINEL_OPEN.to_string().repeat(depth),
        SENTINEL_CLOSE.to_string().repeat(depth)
    )
}

fn deepest(e: &Editor) -> usize {
    let (mut depth, mut deepest) = (0usize, 0usize);
    for ch in e.doc.to_string().chars() {
        match ch {
            SENTINEL_OPEN => {
                depth += 1;
                deepest = deepest.max(depth);
            }
            SENTINEL_CLOSE => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    deepest
}

#[test]
fn a_batch_that_nests_blocks_past_the_limit_is_refused_whole() {
    use crate::collab::Batch;
    let insert = |len: usize, at: usize, text: &str| {
        Step::Replace(ChangeSet::replace(len, at, at, text).with_insert_author(2))
    };
    let batch = |changes| Batch { author: 2, changes };
    let mut e = Editor::new();
    e.load("abc", 1);
    e.collab_join(0);
    let before = e.doc_hash();

    // 40 levels in one insert is wrong whatever the document.
    let crafted = vec![insert(e.len(), 3, &nested(40))];
    assert!(crate::validate::validate_shape(&crafted).is_err());
    let err = e.try_collab_receive(batch(crafted), false, &[]).unwrap_err();
    assert!(err.reason.contains("deep"), "{err}");
    assert_eq!((e.doc_hash(), e.collab_version()), (before, 0));

    // Three inserts of 6 levels, each inside the one before, pass alone and
    // only nest too deep in the document.
    let stacked: Vec<Step> = (0..3)
        .map(|i| insert(e.len() + 12 * i, 3 + 6 * i, &nested(6)))
        .collect();
    assert!(crate::validate::validate_shape(&stacked).is_ok());
    let err = e.try_collab_receive(batch(stacked.clone()), false, &[]).unwrap_err();
    assert_eq!(err.step, 2, "{err}");
    assert_eq!((e.doc_hash(), e.collab_version()), (before, 0));
    // Pending local text does not change what the batch is checked against.
    e.apply_edit(1, 1, "zz", 1, 1.0, None);
    assert!(e.try_collab_receive(batch(stacked), false, &[]).is_err());
    assert_eq!(e.text_content(0, e.len()), "zzabc");

    // Exactly the limit is fine.
    let mut e = Editor::new();
    e.load("abc", 1);
    let at_limit = vec![insert(e.len(), 3, &nested(MAX_DEPTH - 1))];
    e.try_collab_receive(batch(at_limit), false, &[]).unwrap();
    assert_eq!(deepest(&e), MAX_DEPTH);
}

#[test]
fn a_batch_that_tags_a_row_or_cell_outside_its_container_is_refused() {
    use crate::collab::Batch;
    let batch = |changes| Batch { author: 2, changes };
    let tag = |open_pos, kind| Step::Block {
        open_pos,
        kind,
        prev: PARAGRAPH,
    };
    let mut e = Editor::new();
    e.load("abc\ndef", 1);
    e.collab_join(0);
    let before = e.doc_hash();
    let second = at(&e, "def", 0) - 1;
    for kind in [ROW, CELL] {
        let err = e
            .try_collab_receive(batch(vec![tag(second, kind)]), false, &[])
            .unwrap_err();
        assert!(err.reason.contains("not directly in"), "{err}");
        assert_eq!((e.doc_hash(), e.collab_version()), (before, 0));
    }
    // A tag the same batch takes back, as a sender's own repair does, is fine.
    let repaired = vec![tag(second, ROW), tag(second, PARAGRAPH)];
    e.try_collab_receive(batch(repaired), false, &[]).unwrap();
    assert_eq!(e.doc_hash(), before);

    // So is every batch the table ops make, on the authority's own replica.
    let mut peer = Editor::new();
    peer.load("abc\ndef", 1);
    peer.collab_join(2);
    let ship = |peer: &mut Editor, e: &mut Editor| {
        let s = peer.collab_sendable().unwrap();
        e.try_collab_receive(s.batch.clone(), false, &[]).unwrap();
        peer.collab_receive(s.batch, true, &[]);
    };
    peer.insert_table(second, 2, 2, 2, 1.0);
    ship(&mut peer, &mut e);
    let t = second;
    peer.table_insert_row(t, 0, true, 2, 2.0).unwrap();
    ship(&mut peer, &mut e);
    peer.table_insert_column(t, 1, true, 2, 3.0).unwrap();
    ship(&mut peer, &mut e);
    peer.table_merge_cells(t, 0, 0, 1, 1, 2, 4.0).unwrap();
    ship(&mut peer, &mut e);
    peer.table_split_cell(t, 0, 0, 2, 5.0).unwrap();
    ship(&mut peer, &mut e);
    peer.undo().unwrap();
    ship(&mut peer, &mut e);
    peer.table_delete_row(t, 1, 2, 6.0).unwrap();
    ship(&mut peer, &mut e);
    assert_eq!(e.doc_hash(), peer.doc_hash());
    assert!(e.validate() && e.tables_valid());
}

/// A join and a table insert between the joined paragraphs would leave the
/// table inside the paragraph, one level deeper. At the depth limit that is
/// one level too deep, until the rebasing side's repair lifts it out, and
/// the authority must take both batches.
#[test]
fn a_join_around_a_table_at_the_depth_limit_stays_within_it() {
    for joiner_first in [false, true] {
        let (mut server, mut a, mut b) = pair("abc\ndef");
        // Every accepted batch, checked as the authority checks it.
        let mut authority = Editor::new();
        authority.load("abc\ndef", 0);
        let mut seen = 0u64;
        let mut check = |server: &CollabServer| {
            for batch in server.changes_since(seen) {
                seen += batch.changes.len() as u64;
                authority.try_collab_receive(batch, false, &[]).unwrap();
            }
        };
        // Four tables, each in the last one's cell, then "q" and "r" in the
        // deepest cell: a table between them reaches the limit exactly.
        let mut slot = at(&a, "def", 0) - 1;
        for _ in 0..4 {
            a.insert_table(slot, 1, 1, 1, 1.0);
            slot += 3;
        }
        a.apply_edit(slot + 1, slot + 1, "q\nr", 1, 2.0, None);
        sync(&mut a, &mut server, 1);
        sync(&mut b, &mut server, 2);
        check(&server);
        let r = at(&a, "r", 0);
        assert_eq!(a.depth_at(r), MAX_DEPTH - 3);

        b.insert_table(r - 1, 1, 1, 2, 3.0);
        assert_eq!(deepest(&b), MAX_DEPTH);
        a.apply_edit(r - 2, r, "", 1, 3.0, None);
        assert!(a.text_content(0, a.len()).contains("qr"));
        let (first, second) = if joiner_first { (&mut a, &mut b) } else { (&mut b, &mut a) };
        let ids = if joiner_first { (1, 2) } else { (2, 1) };
        sync(first, &mut server, ids.0);
        check(&server);
        sync(second, &mut server, ids.1);
        check(&server);
        sync(first, &mut server, ids.0);
        assert_eq!(a.doc.to_string(), b.doc.to_string());
        assert_eq!(a.doc_hash(), authority.doc_hash());
        assert!(a.validate() && a.tables_valid(), "{:?}", a.doc.to_string());
        assert_eq!(deepest(&a), MAX_DEPTH);
        let texts: Vec<String> = a
            .blocks(0, a.block_count())
            .into_iter()
            .filter(|b| b.depth + 1 == MAX_DEPTH - 3 && b.kind == PARAGRAPH)
            .map(|b| b.text)
            .collect();
        assert_eq!(texts, vec!["q", "r"], "the table sits between them again");
    }
}

/// A span that is already clear changes nothing itself, but the table is
/// repaired on the way, and peers credit what the repair inserts to the
/// batch's author.
#[test]
fn a_first_edit_that_only_repairs_is_sent_as_its_author() {
    let (mut server, mut a, mut b) = pair("ab");
    a.insert_table_nested(2, 1, 1, 9, 0.0);
    let sent = a.collab_sendable().unwrap();
    server.try_receive(sent.version, sent.batch.clone()).unwrap();
    b.collab_receive(sent.batch.clone(), false, &[]);
    let mut c = Editor::new();
    c.load("ab", 0);
    c.collab_receive(sent.batch, false, &[]);

    b.set_block_attr_at(3, crate::block::attr::COLSPAN, None, 7, 1.0);
    let sent = b.collab_sendable().unwrap().batch;
    assert_eq!(sent.author, 7);
    c.collab_receive(sent, false, &[]);
    assert_eq!(b.doc_hash(), c.doc_hash());
}

/// A `rows` x 2 table with two paragraphs in every cell, filled the way a paste
/// fills it: last cell first, one edit each.
fn filled_table(rows: usize) -> Editor {
    let mut e = Editor::new();
    e.load("before\nafter", 0);
    e.begin_undo_group();
    e.insert_table(8, rows, 2, 1, 0.0);
    let cells = e.table_at(9).expect("a table").cells;
    for c in cells.iter().rev() {
        e.apply_edit(c.pos, c.pos, "one\ntwo", 1, 0.0, Some(0));
    }
    e.end_undo_group();
    e
}

/// Bytes read per cell of a table of `rows` rows for its structure, to fill
/// it, to undo and redo that, and for a peer to receive it.
fn structure_read_per_cell(rows: usize) -> [usize; 4] {
    use crate::structure::work;
    let per_cell = |read: usize| read / (rows * 2);
    work::take();
    let mut e = filled_table(rows);
    let fill = per_cell(work::take());
    let whole = e.doc_hash();
    let batch = e.collab_sendable().expect("steps to send").batch;
    work::take();
    e.undo();
    let undo = per_cell(work::take());
    assert_eq!(e.block_count(), 2);
    work::take();
    e.redo();
    let redo = per_cell(work::take());
    check(&e);
    assert_eq!(e.doc_hash(), whole);
    let mut peer = Editor::new();
    peer.load("before\nafter", 0);
    work::take();
    peer.collab_receive(batch, false, &[]);
    let receive = per_cell(work::take());
    assert_eq!(peer.doc_hash(), whole);
    [fill, undo, redo, receive]
}

/// Each of these once read the whole table for every cell, so a table of 300
/// rows took seconds.
#[test]
fn a_cell_of_a_long_table_costs_what_a_cell_of_a_short_one_does() {
    let short = structure_read_per_cell(20);
    let long = structure_read_per_cell(200);
    for (what, (short, long)) in ["fill", "undo", "redo", "receive"].iter().zip(short.iter().zip(long)) {
        assert!(long <= short * 2, "{what}: {short} bytes a cell in 20 rows, {long} in 200");
    }
}

#[test]
fn a_table_inserted_with_merged_cells_is_the_one_merging_them_makes() {
    let table = |spans: &[[usize; 4]]| {
        let mut e = Editor::new();
        e.load("before\nafter", 0);
        e.insert_table_spanned(8, 4, 3, spans, 1, 0.0);
        check(&e);
        assert!(e.tables_valid(), "{spans:?}");
        e
    };
    let shape = |e: &Editor| {
        let cells = e.table_at(9).expect("a table").cells;
        cells.iter().map(|c| (c.row, c.col, c.rowspan, c.colspan)).collect::<Vec<_>>()
    };
    // A whole row, a block of slots, and a column down to the last row.
    let spans = [[0, 0, 1, 3], [1, 0, 2, 2], [1, 2, 3, 1]];
    let mut e = table(&spans);
    let mut merged = table(&[]);
    for [r, c, high, wide] in spans {
        merged.table_merge_cells(9, r, c, r + high - 1, c + wide - 1, 1, 0.0);
    }
    assert_eq!(e.doc.to_string(), merged.doc.to_string());
    assert_eq!(shape(&e), shape(&merged));
    let made = e.doc_hash();
    e.undo();
    assert_eq!(e.block_count(), 2);
    e.redo();
    assert_eq!(e.doc_hash(), made);
    check(&e);
    // Past the edge, over another, and outside the table.
    let odd = table(&[[3, 1, 9, 9], [2, 2, 2, 1], [7, 0, 2, 2], [0, 0, 0, 0]]);
    assert_eq!(shape(&odd).iter().filter(|s| (s.2, s.3) != (1, 1)).collect::<Vec<_>>(), [&(3, 1, 1, 2)]);
}

#[test]
fn blocks_put_in_beside_a_block_do_not_split_it() {
    let texts = |e: &Editor| {
        e.blocks(0, e.block_count()).into_iter().map(|b| (b.kind, b.text)).collect::<Vec<_>>()
    };
    let para = |s: &str| (PARAGRAPH, s.to_string());
    let mut a = Editor::new();
    a.load("one\ntwo", 0);
    let mut b = Editor::new();
    b.load("one\ntwo", 0);
    a.set_block_kind(1, 1, QUOTE, 1, 0.0);
    let kind = a.collab_sendable().unwrap().batch;
    b.collab_receive(kind.clone(), false, &[]);
    a.collab_receive(kind, true, &[]);

    // Behind the block that the position is in, whatever its kind.
    let at = a.insert_blocks(2, "x\ny\u{FDD0}", 1, 0.0);
    assert_eq!(texts(&a), [(QUOTE, "one".into()), para("x"), para("y"), para("two")]);
    assert_eq!(a.blocks(1, 2)[0].pos, at);
    check(&a);

    // At the end of the same block at the same time.
    b.apply_edit(4, 4, "!", 2, 0.0, None);
    let sent = a.collab_sendable().unwrap().batch;
    b.collab_receive(sent.clone(), false, &[]);
    a.collab_receive(sent, true, &[]);
    a.collab_receive(b.collab_sendable().unwrap().batch, false, &[]);
    assert_eq!(texts(&a)[0].1, "one!");
    assert_eq!(texts(&a), texts(&b));

    a.undo();
    assert_eq!(texts(&a), [(QUOTE, "one!".into()), para("two")]);
    a.redo();
    assert_eq!(texts(&a), texts(&b));
}

#[test]
fn an_undo_group_can_join_the_step_before_it() {
    let mut e = Editor::new();
    e.load("one\ntwo", 0);
    let loaded = e.doc_hash();
    e.begin_undo_group();
    e.end_undo_group_joined();
    assert!(!e.can_undo());
    e.apply_edit(1, 2, "", 1, 0.0, None);
    e.apply_edit(1, 2, "", 1, 0.0, None);
    // One without an edit in it leaves the two before it apart.
    e.begin_undo_group();
    e.end_undo_group_joined();
    e.begin_undo_group();
    e.insert_blocks(1, "note", 1, 0.0);
    e.end_undo_group_joined();
    let made = e.doc_hash();
    e.undo();
    assert_eq!(e.block_count(), 2);
    assert_ne!(e.doc_hash(), loaded);
    e.undo();
    assert_eq!(e.doc_hash(), loaded);
    e.redo();
    e.redo();
    assert_eq!(e.doc_hash(), made);
}
