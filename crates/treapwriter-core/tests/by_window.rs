//! Convergence as the server sees it, which the other random tests do not:
//!
//! - whose a batch is goes by the window that sent it, not by its author, so
//!   two windows of one person take each other's batches as a peer's;
//! - the authority applies each batch as it comes and must be able to hand
//!   out a snapshot after every one of them, not only at the end. The server
//!   refuses a batch that leaves it without one, so an editor that sent such
//!   a batch would be told to reload;
//! - a snapshot of any state on the way loads as the same document, which is
//!   what a late joiner starts from;
//! - a batch is what its JSON holds, for the authority and for every peer.
use proptest::prelude::*;
use treapwriter_core::marks::Marks;
use treapwriter_core::{AuthorId, Batch, Editor};

const INIT_AUTHOR: AuthorId = 100;

/// The log with the window that sent each batch, as the server keeps it.
struct Log {
    version: u64,
    batches: Vec<(u64, usize, Batch)>,
    /// Applies each batch as it is taken.
    authority: Editor,
    /// The first thing that went wrong there.
    bad: Option<String>,
    /// Batches after which it said it waits for a repair.
    flagged: usize,
}

fn sync(me: usize, client: &mut Editor, log: &mut Log) {
    for _ in 0..8 {
        let from = client.collab_version();
        let first = log.batches.partition_point(|b| b.0 < from);
        let news: Vec<(usize, Batch)> = log.batches[first..].iter().map(|b| (b.1, b.2.clone())).collect();
        for (sender, batch) in news {
            client.collab_receive(batch, sender == me, &[]);
        }
        match client.collab_sendable() {
            None => return,
            Some(s) => {
                // Else it lost the race, and the next round rebases it.
                if s.version == log.version {
                    // As it reaches the server and, from there, everyone.
                    let wire = serde_json::to_string(&s.batch).expect("a batch encodes");
                    let batch: Batch = serde_json::from_str(&wire).expect("and decodes");
                    let s = treapwriter_core::Sendable { version: s.version, batch };
                    let n = s.batch.changes.len() as u64;
                    if let Err(e) = log.authority.try_collab_receive(s.batch.clone(), false, &[]) {
                        log.bad.get_or_insert(format!("refused at {}: {e}", log.version));
                    }
                    log.flagged += log.authority.waits_for_repair() as usize;
                    if let Err(e) = log.authority.snapshot() {
                        let what = format!("no snapshot after the batch at {} by {me}: {e:?}\n{:?}", log.version, s.batch);
                        log.bad.get_or_insert(what);
                    }
                    log.batches.push((log.version, me, s.batch));
                    log.version += n;
                }
            }
        }
    }
}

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
    match action / 20 {
        0 => drop(e.table_insert_row(p, r, flag, author, t)),
        1 => drop(e.table_insert_column(p, c, flag, author, t)),
        2 => drop(e.table_delete_row(p, r, author, t)),
        3 => drop(e.table_delete_column(p, c, author, t)),
        4 => drop(e.table_merge_cells(p, r, c, r + flag as usize, c + 1, author, t)),
        5 => drop(e.table_split_cell_to(p, (r, c), (flag as usize, c % 2), author, t)),
        6 => drop(e.table_set_header_row(p, flag, author, t)),
        7 => drop(e.table_set_column_widths(p, &vec![40 + rt as u32 % 100; g.width], author, t)),
        8 => drop(e.table_delete(p, author, t)),
        9 => {
            let opens: Vec<usize> = g.cells.iter().skip(r).take(1 + c).map(|cell| cell.open).collect();
            let _ = e.table_delete_cells(p, &opens, author, t);
        }
        // Beside the table that is there, or in one of its cells.
        10 => drop(e.insert_table(at, 1 + r % 2, 1 + c % 2, author, t)),
        11 => drop(e.insert_table_spanned(at, 2, 3, &[[0, flag as usize, 1 + r % 2, 2]], author, t)),
        _ => {
            let cell = g.cell_at(r.min(g.rows.len().max(1) - 1), c.min(g.width.max(1) - 1));
            if let Some(cell) = cell {
                e.apply_edit(cell.pos, cell.pos, "t", author, t, None);
            }
        }
    }
}

fn token() -> impl Strategy<Value = &'static str> {
    prop::sample::select(vec!["a", "b", "β", "🦀", "\n"])
}

fn text_of(max: usize) -> impl Strategy<Value = String> {
    prop::collection::vec(token(), 0..max).prop_map(|v| v.concat())
}

type Event = (usize, u16, u16, String, u8, u8);

fn event() -> impl Strategy<Value = Event> {
    (0usize..4, any::<u16>(), any::<u16>(), text_of(4), any::<u8>(), any::<u8>())
}

fn run(n: usize, authors: &[AuthorId], initial: &str, events: Vec<Event>, undo_all: bool) -> Result<(), TestCaseError> {
    let mut authority = Editor::new();
    authority.load(initial, INIT_AUTHOR);
    let mut log = Log { version: 0, batches: Vec::new(), authority, bad: None, flagged: 0 };
    let mut clients: Vec<Editor> = (0..n)
        .map(|_| {
            let mut e = Editor::new();
            e.load(initial, INIT_AUTHOR);
            e.set_undo_coalesce_ms(3.0);
            e
        })
        .collect();
    // A copy each window kept, to put back later over what everyone made of
    // the document since.
    let mut kept: Vec<Option<treapwriter_core::Snapshot>> = vec![None; n];
    let mut time = 0.0;
    for (ci, rf, rt, text, mask, action) in events {
        let ci = ci % n;
        let author = authors[ci];
        let c = &mut clients[ci];
        let len = c.len();
        let from = (rf as usize) % (len + 1);
        let to = (rt as usize) % (len + 1);
        let (from, to) = (from.min(to), from.max(to));
        match action % 20 {
            0..=1 => {
                // Every kind, the parts of a table too, which an editor
                // does not make of a line but must not be broken by.
                let kind = (action / 20 + (rt >> 12) as u8) % (treapwriter_core::block::MAX_KIND + 1);
                c.set_block_kind(from, to, kind, author, time);
            }
            2..=3 => {
                let bit = Marks::BITS[(action >> 1) as usize % Marks::BITS.len()];
                c.toggle_mark(from, to, bit, action & 0x40 != 0, author, time);
            }
            5..=7 => {
                c.undo();
            }
            8..=9 => {
                c.redo();
            }
            17..=18 => table_op(c, action, rf, rt, author, time),
            4 => {
                let key = ["link", "color"][(action / 20) as usize % 2];
                let value = [None, Some("https://a.example"), Some("red")][(action / 60) as usize % 3];
                c.set_mark_attr(from, to, key, value, author, time);
            }
            11 => {
                let key = ["align", "indent", "checked"][(action / 20) as usize % 3];
                let value = [None, Some("center"), Some("1"), Some("true")][(action / 60) as usize % 4];
                c.set_block_attr(from, to, key, value, author, time);
            }
            12 => kept[ci] = c.snapshot().ok(),
            13 => {
                if let Some(copy) = &kept[ci] {
                    prop_assert!(c.restore_snapshot(copy, author, time).is_ok(), "a copy does not go back");
                }
            }
            _ => {
                c.apply_edit(from, to, &text, author, time, None);
            }
        }
        time += 1.0;
        for c in &clients {
            prop_assert!(c.check_invariants());
        }
        for (i, c) in clients.iter_mut().enumerate() {
            if mask & (1u8 << i) != 0 {
                sync(i, c, &mut log);
            }
        }
        prop_assert!(log.bad.is_none(), "{}", log.bad.clone().unwrap_or_default());
        for c in &clients {
            prop_assert!(c.check_invariants());
            if let Ok(snap) = c.snapshot() {
                let mut fresh = Editor::new();
                prop_assert!(fresh.load_snapshot(&snap).is_ok(), "its own snapshot does not load");
                prop_assert!(fresh.doc_hash() == c.doc_hash(), "a snapshot loads as another document: {:?}", c.text(0, c.len()));
            }
        }
    }
    if undo_all {
        for c in clients.iter_mut() {
            while c.undo().is_some() {}
        }
    }
    for _ in 0..256 {
        for (i, c) in clients.iter_mut().enumerate() {
            sync(i, c, &mut log);
        }
        if clients.iter().all(|c| c.collab_version() == log.version && c.collab_pending_count() == 0) {
            break;
        }
    }
    prop_assert!(log.bad.is_none(), "{}", log.bad.clone().unwrap_or_default());
    prop_assert_eq!(log.flagged, 0, "the authority said it waits for a repair, with a snapshot to give");
    let authority = &log.authority;
    for (i, c) in clients.iter().enumerate() {
        prop_assert_eq!(c.collab_version(), log.version, "client {} version", i);
        prop_assert_eq!(c.collab_pending_count(), 0);
        let texts = (c.text(0, c.len()), authority.text(0, authority.len()));
        prop_assert!(c.doc_hash() == authority.doc_hash(), "client {} differs:\n{:?}", i, texts);
        prop_assert!(c.tables_valid());
    }
    Ok(())
}

proptest! {
    // Of the 256 there are by default, 48: `PROPTEST_CASES` asks for a long run.
    #![proptest_config(ProptestConfig::with_cases(ProptestConfig::default().cases * 3 / 16))]

    #[test]
    fn two_windows_of_one_person_converge(
        initial in text_of(6),
        events in prop::collection::vec(event(), 0..60),
        undo_all in any::<bool>(),
    ) {
        run(3, &[1, 1, 2], &initial, events, undo_all)?;
    }

    #[test]
    fn different_people_converge_by_window(
        initial in text_of(6),
        events in prop::collection::vec(event(), 0..60),
        undo_all in any::<bool>(),
    ) {
        run(3, &[1, 2, 3], &initial, events, undo_all)?;
    }
}
