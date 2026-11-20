//! The patched structure index must equal a from-scratch scan after any
//! sequence of edits. The oracle is the pre-index O(doc) scan, kept here
//! verbatim so the index build is checked against it too.

use super::*;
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
            BlockData {
                kind: e.blocks.kind_at(ent.pos).unwrap_or(PARAGRAPH),
                text: e.doc.text_content(inner_from, inner_to),
                spans: e
                    .authors
                    .project(inner_from, inner_to)
                    .into_iter()
                    .map(|(l, a, m)| (l as u32, a, m))
                    .collect(),
                depth: ent.depth,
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
    Undo(usize),
    Redo(usize),
    Sync(usize),
}

/// Typed text. `astral` adds a surrogate-pair char; the two-client run leaves
/// it out because rebasing concurrent astral inserts can split a surrogate
/// pair and panic in `ChangeSet` composition, a bug that predates the index.
fn text(astral: bool) -> impl Strategy<Value = String> {
    let mut alphabet = vec!["a", "bc", "\u{e9}", "\n", " "];
    if astral {
        alphabet.push("\u{1F680}");
    }
    prop::collection::vec(prop::sample::select(alphabet), 0..5).prop_map(|v| v.concat())
}

fn op(clients: usize, astral: bool) -> impl Strategy<Value = Op> {
    let c = 0..clients;
    prop_oneof![
        6 => (c.clone(), 0..400usize, 0..6usize, text(astral))
            .prop_map(|(client, at, del, text)| Op::Edit { client, at, del, text }),
        // Wide deletes span several blocks, tables included.
        1 => (c.clone(), 0..400usize, 6..80usize, text(astral))
            .prop_map(|(client, at, del, text)| Op::Edit { client, at, del, text }),
        1 => (c.clone(), 0..400usize, 1..3usize, 1..3usize)
            .prop_map(|(client, at, rows, cols)| Op::Table { client, at, rows, cols }),
        1 => (c.clone(), 0..400usize, 0..4u8)
            .prop_map(|(client, at, kind)| Op::Kind { client, at, kind }),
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
/// client's index after every op.
fn run(init: &str, clients: usize, ops: Vec<Op>) {
    let mut server = CollabServer::new();
    let mut clients: Vec<Editor> = (0..clients).map(|_| Editor::new()).collect();
    for c in clients.iter_mut() {
        c.load(init, 0);
        c.collab_join(server.version());
        check(c);
    }
    let mut t = 1.0;
    for op in ops {
        t += 1.0;
        let touched = match op {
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
            Op::Undo(client) => {
                clients[client].undo();
                client
            }
            Op::Redo(client) => {
                clients[client].redo();
                client
            }
            Op::Sync(client) => {
                sync(&mut clients[client], &mut server, client as AuthorId + 1);
                client
            }
        };
        check(&clients[touched]);
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    /// Remote steps reach `apply_change` rebased and possibly split into
    /// several `Replace` sections, each patched in turn.
    #[test]
    fn patched_index_matches_full_rebuild_across_collab(
        init in init_text(),
        ops in prop::collection::vec(op(2, false), 1..25),
    ) {
        run(&init, 2, ops);
    }

    #[test]
    fn patched_index_matches_full_rebuild_with_astral_text(
        init in init_text(),
        ops in prop::collection::vec(op(1, true), 1..25),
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

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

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
