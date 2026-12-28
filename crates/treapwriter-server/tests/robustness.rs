//! Malformed input must never take the server down: every bad frame gets an
//! `error` reply and the same socket keeps working afterwards.

mod common;

use common::{Client, TestServer};
use proptest::prelude::*;
use serde_json::{json, Value};
use std::time::Duration;
use treapwriter_core::{Batch, Editor, Step};
use treapwriter_server::doc::{DocCore, SubmitOutcome};
use treapwriter_server::protocol::{parse_client_msg, Seed, ServerMsg};
use treapwriter_server::Config;

const BAD_BEFORE_JOIN: &[&str] = &[
    "",
    "not json",
    "{",
    "null",
    "[]",
    "42",
    r#"{"type":"nope"}"#,
    r#"{"no":"type"}"#,
    r#"{"type":"submit","version":0,"steps":[]}"#,
    r#"{"type":"presence","version":0,"anchor":0,"head":0}"#,
    r#"{"type":"join","doc":"../../etc/passwd","client":"x","author":1}"#,
    r#"{"type":"join","doc":"","client":"x","author":1}"#,
    r#"{"type":"join","doc":"ok","client":"","author":1}"#,
    r#"{"type":"join","doc":"ok","client":"x","author":70000}"#,
    r#"{"type":"join","doc":"ok","client":"x","author":-1}"#,
    r#"{"type":"join","doc":"ok","client":"x"}"#,
    r#"{"type":"join","doc":7,"client":"x","author":1}"#,
];

fn bad_after_join(len: usize) -> Vec<String> {
    vec![
        r#"{"type":"submit"}"#.into(),
        r#"{"type":"submit","version":0}"#.into(),
        r#"{"type":"submit","version":0,"steps":[]}"#.into(),
        r#"{"type":"submit","version":0,"steps":"x"}"#.into(),
        r#"{"type":"submit","version":0,"steps":[{"bogus":1}]}"#.into(),
        r#"{"type":"submit","version":-3,"steps":[]}"#.into(),
        r#"{"type":"submit","version":1.5,"steps":[]}"#.into(),
        // Spans more or fewer units than the document has.
        json!({"type":"submit","version":0,"steps":[{"replace":{"sections":[{"retain": len + 5}]}}]}).to_string(),
        json!({"type":"submit","version":0,"steps":[{"replace":{"sections":[{"retain": 1}]}}]}).to_string(),
        json!({"type":"submit","version":0,"steps":[{"replace":{"sections":[{"retain": u64::MAX},{"retain": u64::MAX}]}}]}).to_string(),
        json!({"type":"submit","version":0,"steps":[{"mark":{"from":0,"to":len + 1,"mark":1,"on":true,"prev":[]}}]}).to_string(),
        json!({"type":"submit","version":0,"steps":[{"mark":{"from":2,"to":1,"mark":1,"on":true,"prev":[]}}]}).to_string(),
        json!({"type":"submit","version":0,"steps":[{"mark":{"from":0,"to":1,"mark":3,"on":true,"prev":[]}}]}).to_string(),
        json!({"type":"submit","version":0,"steps":[{"block":{"openPos":len,"kind":1,"prev":0}}]}).to_string(),
        json!({"type":"submit","version":0,"steps":[{"block":{"openPos":0,"kind":300,"prev":0}}]}).to_string(),
        r#"{"type":"presence","version":999,"anchor":0,"head":0}"#.into(),
        r#"{"type":"presence","version":0,"anchor":"a","head":0}"#.into(),
        r#"{"type":"join","doc":"other","client":"y","author":1}"#.into(),
    ]
}

async fn expect_error(c: &mut Client, frame: &str) {
    c.send_raw(frame).await;
    loop {
        match c.recv(Duration::from_secs(2)).await {
            Some(ServerMsg::Error { .. } | ServerMsg::Rejected { .. }) => return,
            Some(ServerMsg::Presence(_) | ServerMsg::Leave { .. }) => continue,
            other => panic!("frame {frame:?}: expected an error, got {other:?}"),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bad_frames_get_errors_and_the_socket_keeps_working() {
    let server = TestServer::start(Config::default());
    let url = server.url();

    let mut raw = Client::new("raw", 1, "robust");
    // The pre-join table goes over a bare socket that never joins.
    {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;
        let (mut ws, _) = tokio_tungstenite::connect_async(url.as_str())
            .await
            .unwrap();
        for frame in BAD_BEFORE_JOIN {
            ws.send(Message::Text(frame.to_string())).await.unwrap();
            let reply = tokio::time::timeout(Duration::from_secs(2), ws.next())
                .await
                .unwrap_or_else(|_| panic!("no reply to {frame:?}"))
                .unwrap()
                .unwrap();
            let msg: Value = serde_json::from_str(reply.to_text().unwrap()).unwrap();
            assert_eq!(msg["type"], "error", "frame {frame:?} got {msg}");
        }
        ws.send(Message::Binary(vec![1, 2, 3])).await.unwrap();
        let reply = ws.next().await.unwrap().unwrap();
        assert!(reply.to_text().unwrap().contains("binary"));
    }

    raw.connect(&url).await;
    let len = raw.editor.len();
    for frame in bad_after_join(len) {
        expect_error(&mut raw, &frame).await;
    }
    // Still a working session: a real edit goes through.
    raw.editor.apply_edit(1, 1, "still alive", 1, 1.0, None);
    raw.submit().await;
    raw.pump(Duration::from_millis(200)).await;
    assert!(raw.idle());
    let snap = server.snapshot("robust").await;
    assert_eq!(snap["version"], 1);
    assert!(snap["text"].as_str().unwrap().contains("still alive"));
}

fn seed() -> Seed {
    Seed {
        text: "alpha\nbeta gamma\ndelta".into(),
        author: 0,
        checkpoint: None,
    }
}

/// Replays only the accepted batches into a fresh editor; the server's own
/// editor must match it after any sequence of good and bad submits.
fn replayed_hash(accepted: &[Batch]) -> String {
    let s = seed();
    let mut e = Editor::new();
    e.load(&s.text, s.author);
    for b in accepted {
        e.collab_receive(b.clone(), false, &[]);
    }
    format!("{:016x}", e.doc_hash())
}

fn arb_text() -> impl Strategy<Value = String> {
    prop::collection::vec(
        prop_oneof![
            Just('a'),
            Just('Z'),
            Just('\n'),
            Just('\u{FDD0}'),
            Just('\u{FDD1}'),
            Just('é'),
            Just('😀'),
        ],
        0..6,
    )
    .prop_map(|v| v.into_iter().collect())
}

/// A raw step whose shape is plausible: section lengths are random, so some
/// pass the length precheck and reach the core with arbitrary deleted text,
/// sentinels and spans.
fn arb_step() -> impl Strategy<Value = Value> {
    let section = prop_oneof![
        (0usize..40).prop_map(|n| json!({ "retain": n })),
        (
            arb_text(),
            arb_text(),
            prop::collection::vec((0usize..6, 0u16..4), 0..3)
        )
            .prop_map(|(i, d, spans)| {
                json!({ "replace": { "insert": i, "deleted": d, "deletedSpans": spans } })
            }),
    ];
    prop_oneof![
        prop::collection::vec(section, 0..5).prop_map(|s| json!({ "replace": { "sections": s } })),
        (0usize..40, 0usize..40, 0u8..20, any::<bool>()).prop_map(|(f, t, m, on)| {
            json!({ "mark": { "from": f, "to": t, "mark": m, "on": on, "prev": [[t.saturating_sub(f), false]] } })
        }),
        (0usize..40, 0u8..20, 0u8..20).prop_map(|(p, k, pr)| json!({ "block": { "openPos": p, "kind": k, "prev": pr } })),
    ]
}

/// A step that always spans the document exactly, with random replaced text:
/// the length precheck passes, so this probes the core's tolerance.
fn fitting_replace(len: usize, a: f64, b: f64, ins: &str, sentinels: bool) -> Value {
    let a = ((len as f64) * a) as usize;
    let b = ((len as f64) * b) as usize;
    let (from, to) = (a.min(b).min(len), a.max(b).min(len));
    let filler = if sentinels { '\u{FDD1}' } else { 'q' };
    let deleted: String = std::iter::repeat(filler).take(to - from).collect();
    let mut sections = vec![];
    if from > 0 {
        sections.push(json!({ "retain": from }));
    }
    sections.push(json!({ "replace": { "insert": ins, "deleted": deleted, "deletedSpans": [] } }));
    if len > to {
        sections.push(json!({ "retain": len - to }));
    }
    json!({ "replace": { "sections": sections } })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(300))]

    #[test]
    fn parse_never_panics_on_arbitrary_text(s in ".{0,200}") {
        let _ = parse_client_msg(&s);
    }

    #[test]
    fn parse_never_panics_on_json_shaped_text(
        t in prop_oneof![Just("join"), Just("submit"), Just("presence"), Just("ping"), Just("x")],
        v in any::<i64>(),
        steps in prop::collection::vec(arb_step(), 0..4),
    ) {
        let frame = json!({ "type": t, "version": v, "steps": steps, "doc": "d", "client": "c", "author": v, "anchor": v, "head": v });
        let _ = parse_client_msg(&frame.to_string());
    }

    #[test]
    fn submits_of_random_steps_never_panic_and_keep_the_doc_consistent(
        batches in prop::collection::vec(prop::collection::vec(arb_step(), 1..4), 1..8),
        fits in prop::collection::vec((0.0..=1.0f64, 0.0..=1.0f64, arb_text(), any::<bool>()), 0..6),
    ) {
        let mut doc = DocCore::new(seed());
        let mut accepted: Vec<Batch> = Vec::new();
        let total = batches.len() + fits.len();
        let mut batches = batches.into_iter();
        let mut fits = fits.into_iter();
        for i in 0..total {
            let raw = if i % 2 == 1 { fits.next() } else { None }
                .map(|(a, b, ins, sent)| vec![fitting_replace(doc.len(), a, b, &ins, sent)])
                .or_else(|| batches.next())
                .or_else(|| fits.next().map(|(a, b, ins, sent)| vec![fitting_replace(doc.len(), a, b, &ins, sent)]))
                .unwrap_or_default();
            let frame = json!({ "type": "submit", "version": doc.version(), "steps": raw }).to_string();
            let Ok(treapwriter_server::protocol::ClientMsg::Submit { version, steps, .. }) = parse_client_msg(&frame) else {
                continue;
            };
            let steps: Vec<Step> = steps;
            match doc.submit("fuzz", 1, version, steps) {
                SubmitOutcome::Accepted(msg) => { eprintln!("STAT accepted"); accepted.push(msg.batch); }
                SubmitOutcome::Rejected(w) => eprintln!("STAT rejected {}", if w.contains("apply") {"PANIC"} else {"pre"}),
                _ => eprintln!("STAT stale"),
            }
        }
        prop_assert_eq!(doc.doc_hash(), replayed_hash(&accepted));
    }
}

/// One step that spans the document and puts `insert` in at `at`.
fn insert_at(len: usize, at: usize, insert: &str) -> Vec<Step> {
    let step = json!({ "replace": { "sections": [
        { "retain": at },
        { "replace": { "insert": insert, "deleted": "", "deletedSpans": [] } },
        { "retain": len - at },
    ] } });
    serde_json::from_value(json!([step])).unwrap()
}

/// A page with a fault, or one that means harm, sends half a block. Taken,
/// that is a document nobody can save, export or join from a checkpoint, and
/// no honest editor ever mends what another one broke.
#[test]
fn a_batch_that_leaves_half_a_block_is_refused_and_the_others_go_on() {
    let dir = common::temp_dir("half-a-block");
    let mut doc = DocCore::open_or_create(&dir, "d", seed(), false).unwrap();
    let before = doc.doc_hash();
    for half in ["\u{FDD1}", "\u{FDD0}", "\u{FDD1}\u{FDD1}\u{FDD0}"] {
        let outcome = doc.submit("bad", 9, doc.version(), insert_at(doc.len(), 3, half));
        assert!(
            matches!(outcome, SubmitOutcome::Rejected(_)),
            "{half:?} was taken"
        );
        assert!(doc.snapshot().is_some(), "after {half:?}");
        assert_eq!((doc.version(), doc.doc_hash()), (0, before.clone()));
    }
    // What an honest editor sends to split a line is a whole block.
    let split = doc.submit("good", 1, 0, insert_at(doc.len(), 3, "\u{FDD1}\u{FDD0}"));
    assert!(matches!(split, SubmitOutcome::Accepted(_)));
    assert!(doc.snapshot().is_some());

    // A log from before this was checked still opens, with what it holds.
    let len = doc.len();
    drop(doc);
    let path = dir.join("d.jsonl");
    let mut log = std::fs::read_to_string(&path).unwrap();
    let old = Batch {
        author: 9,
        changes: insert_at(len, 2, "\u{FDD1}"),
    };
    log.push_str(&json!({ "client": "bad", "batch": old }).to_string());
    log.push('\n');
    std::fs::write(&path, log).unwrap();
    let doc = DocCore::open_or_create(&dir, "d", seed(), false).unwrap();
    assert_eq!(doc.version(), 2);
    assert!(doc.snapshot().is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

/// Balanced, and still a document nobody can save: a row that lost a cell,
/// and a cell that says it spans more than its table has.
#[test]
fn a_batch_that_puts_a_table_out_of_line_is_refused_and_the_others_go_on() {
    use treapwriter_core::block::TABLE;
    let s = seed();
    let mut good = Editor::new();
    good.load(&s.text, s.author);
    good.insert_table(1, 2, 2, 1, 1.0);
    let table = good.collab_sendable().unwrap().batch.changes;
    let blocks = good.blocks(0, good.block_count());
    let open = blocks.into_iter().find(|b| b.kind == TABLE).unwrap().pos;
    let grid = good.table_at(open).unwrap();
    let (cell, next) = (grid.cells[0].open, grid.cells[1].open);
    let cell_gone = json!({ "replace": { "sections": [
        { "retain": cell },
        { "replace": { "insert": "", "deleted": good.text(cell, next), "deletedSpans": [] } },
        { "retain": good.len() - next },
    ] } });
    let span = |key: &str, value: &str| json!({ "blockAttr": { "openPos": cell, "key": key, "value": value, "prev": null } });

    let mut doc = DocCore::new(seed());
    let taken = doc.submit("good", 1, 0, table);
    assert!(matches!(taken, SubmitOutcome::Accepted(_)));
    let before = (doc.version(), doc.doc_hash());
    for bad in [cell_gone, span("colspan", "7"), span("rowspan", "2")] {
        let steps: Vec<Step> = serde_json::from_value(json!([bad.clone()])).unwrap();
        let outcome = doc.submit("bad", 9, doc.version(), steps);
        assert!(matches!(outcome, SubmitOutcome::Rejected(_)), "{bad} was taken");
        assert!(doc.snapshot().is_some(), "after {bad}");
        assert_eq!((doc.version(), doc.doc_hash()), before);
    }
    // The editor's own way to take a column out leaves every row as long.
    good.collab_receive(good.collab_sendable().unwrap().batch, true, &[]);
    good.table_delete_column(open, 0, 1, 2.0).unwrap();
    let column = good.collab_sendable().unwrap();
    let taken = doc.submit("good", 1, column.version, column.batch.changes);
    assert!(matches!(taken, SubmitOutcome::Accepted(_)));
    assert!(doc.snapshot().is_some());
}

/// Letters alone do it too, where no letter goes: between a table and its
/// rows, between a row and its cells, and outside every block.
#[test]
fn letters_put_where_no_text_goes_are_refused_and_the_others_go_on() {
    use treapwriter_core::block::TABLE;
    let s = seed();
    let mut good = Editor::new();
    good.load(&s.text, s.author);
    good.insert_table(1, 2, 2, 1, 1.0);
    let table = good.collab_sendable().unwrap().batch;
    good.collab_receive(table.clone(), true, &[]);
    let blocks = good.blocks(0, good.block_count());
    let open = blocks.into_iter().find(|b| b.kind == TABLE).unwrap().pos;
    let grid = good.table_at(open).unwrap();
    let row_end = grid.cells[2].open - 1;

    let mut doc = DocCore::new(seed());
    let taken = doc.submit("good", 1, 0, table.changes);
    assert!(matches!(taken, SubmitOutcome::Accepted(_)));
    let before = (doc.version(), doc.doc_hash());
    for at in [open + 1, open + 2, row_end, 0, doc.len()] {
        let outcome = doc.submit("bad", 9, doc.version(), insert_at(doc.len(), at, "x"));
        assert!(matches!(outcome, SubmitOutcome::Rejected(_)), "x at {at} was taken");
        assert!(doc.snapshot().is_some(), "after x at {at}");
        assert_eq!((doc.version(), doc.doc_hash()), before);
        // Behind a letter that may stay, the same letter is as wrong.
        let mut both = insert_at(doc.len(), at, "x");
        both.extend(insert_at(doc.len() + 1, at + 1, "y"));
        let outcome = doc.submit("bad", 9, doc.version(), both);
        assert!(matches!(outcome, SubmitOutcome::Rejected(_)), "xy at {at} was taken");
        assert_eq!((doc.version(), doc.doc_hash()), before);
    }
    // Typed by an editor, into a cell and at the start of a line.
    good.apply_edit(grid.cells[0].pos, grid.cells[0].pos, "x", 1, 2.0, None);
    good.apply_edit(0, 0, "y", 1, 9000.0, None);
    let typed = good.collab_sendable().unwrap();
    let taken = doc.submit("good", 1, typed.version, typed.batch.changes);
    assert!(matches!(taken, SubmitOutcome::Accepted(_)));
    assert!(doc.snapshot().is_some());
    assert_eq!(doc.doc_hash(), format!("{:016x}", good.doc_hash()));
}

/// What to try, where, and with which kind, key or value.
type Pick = (u8, u16, u16, u8, u8);

/// One step that fits the document `m` as far as its length, its text and
/// its blocks go, so that it gets past the checks of each step and what it
/// leaves is all there is to refuse it for.
fn fitting_step(m: &Editor, p: Pick) -> Value {
    let text = m.text(0, m.len());
    let (what, a, b, k, v) = p;
    let units: Vec<u16> = text.encode_utf16().collect();
    let len = units.len();
    let (x, y) = (a as usize % (len + 1), b as usize % (len + 1));
    let (from, to) = (x.min(y), x.max(y));
    let blocks = m.blocks(0, m.block_count());
    let open = blocks[a as usize % blocks.len()].pos;
    let replace = |from: usize, to: usize, ins: &str| {
        let deleted = String::from_utf16_lossy(&units[from..to]);
        json!({ "replace": { "sections": [
            { "retain": from },
            { "replace": { "insert": ins, "deleted": deleted, "deletedSpans": [] } },
            { "retain": len - to },
        ] } })
    };
    match what % 8 {
        0 => replace(from, from, "x"),
        1 => {
            // A delete that holds no token.
            let mut to = from;
            while to < len && to < from + 3 && units[to] != 0xFDD0 && units[to] != 0xFDD1 {
                to += 1;
            }
            replace(from, to, "")
        }
        2 => replace(from, to.min(from + 6), ""),
        3 => replace(from, from, ["\u{FDD1}\u{FDD0}", "\u{FDD0}\u{FDD1}", "\u{FDD0}x\u{FDD1}"][k as usize % 3]),
        4 => json!({ "block": { "openPos": open, "kind": k % 15, "prev": m.block_kind(open) } }),
        5 => {
            let key = ["colspan", "rowspan", "align", "indent", "checked", "widths", "header"][k as usize % 7];
            let value = [Value::Null, json!("2"), json!("center"), json!("1"), json!("true"), json!("40,40")][v as usize % 6].clone();
            json!({ "blockAttr": { "openPos": open, "key": key, "value": value, "prev": null } })
        }
        6 => json!({ "mark": { "from": from, "to": to, "mark": 1u8 << (k % 8), "on": v % 2 == 0, "prev": [[to - from, v % 2 != 0]] } }),
        _ => {
            let key = ["link", "color", "zzz"][k as usize % 3];
            let value = [Value::Null, json!("https://a.example"), json!("red"), json!("javascript:x")][v as usize % 4].clone();
            json!({ "markAttr": { "from": from, "to": to, "key": key, "value": value, "prev": [[to - from, null]] } })
        }
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(100))]

    /// Whatever one page sends, plain letters and marks too, the document
    /// has a snapshot after each batch that is taken.
    #[test]
    fn every_batch_taken_leaves_a_snapshot(picks in prop::collection::vec(any::<Pick>(), 1..40)) {
        let s = seed();
        // What the server has, to make steps that fit it.
        let mut m = Editor::new();
        m.load(&s.text, s.author);
        let mut good = Editor::new();
        good.load(&s.text, s.author);
        good.insert_table(1, 2, 2, 1, 1.0);
        let table = good.collab_sendable().unwrap().batch;
        let mut doc = DocCore::new(seed());
        let taken = doc.submit("good", 1, 0, table.changes.clone());
        prop_assert!(matches!(taken, SubmitOutcome::Accepted(_)));
        m.collab_receive(table, false, &[]);
        for p in picks {
            let raw = fitting_step(&m, p);
            let Ok(steps) = serde_json::from_value::<Vec<Step>>(json!([raw.clone()])) else {
                continue;
            };
            if let SubmitOutcome::Accepted(msg) = doc.submit("bad", 9, doc.version(), steps) {
                m.collab_receive(msg.batch, false, &[]);
                prop_assert!(doc.snapshot().is_some(), "no snapshot after {} was taken", raw);
            }
        }
    }
}

/// Each step well formed, and together a block that every page reads two
/// thousand attributes of from then on.
#[test]
fn a_batch_of_attributes_without_end_is_refused_and_the_others_go_on() {
    let s = seed();
    let mut doc = DocCore::new(s.clone());
    let keys: Vec<Step> = (0..2000)
        .map(|i| Step::BlockAttr {
            open_pos: 0,
            key: format!("x-k{i}"),
            value: Some("v".into()),
            prev: None,
        })
        .collect();
    let out = doc.submit("x", 9, 0, keys);
    assert!(matches!(out, SubmitOutcome::Rejected(_)), "two thousand keys on one block were taken");
    assert_eq!(doc.version(), 0);
    let mut honest = Editor::new();
    honest.load(&s.text, s.author);
    honest.apply_edit(1, 1, "hello ", 1, 1.0, None);
    let mine = honest.collab_sendable().unwrap();
    let out = doc.submit("a", 1, mine.version, mine.batch.changes);
    assert!(matches!(out, SubmitOutcome::Accepted(_)));
}
