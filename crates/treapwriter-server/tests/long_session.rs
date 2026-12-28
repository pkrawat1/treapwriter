//! What a server holds on to while people write all day, and after they left.

mod common;

use common::{temp_dir, Client, TestServer};
use std::path::Path;
use std::time::Duration;
use treapwriter_core::Editor;
use treapwriter_server::doc::{DocCore, SubmitOutcome};
use treapwriter_server::protocol::{BatchMsg, Seed};
use treapwriter_server::Config;

fn seed() -> Seed {
    Seed {
        text: "A report\n\nof some pages".into(),
        author: 0,
        checkpoint: None,
    }
}

/// One person types `keys` more keys, each a batch of its own.
fn type_on(doc: &mut DocCore, editor: &mut Editor, keys: usize) {
    for i in 0..keys {
        let at = editor.len() - 1;
        let key = if i % 6 == 5 { " " } else { "k" };
        editor.apply_edit(at, at, key, 1, i as f64 * 200.0, None);
        let s = editor.collab_sendable().unwrap();
        match doc.submit("a page's id", 1, s.version, s.batch.changes) {
            SubmitOutcome::Accepted(msg) => editor.collab_receive(msg.batch, true, &[]),
            _ => panic!("key {i} was refused"),
        };
    }
}

fn replayed(batches: Vec<BatchMsg>) -> String {
    let mut editor = Editor::new();
    editor.load(&seed().text, 0);
    for b in batches {
        editor.collab_receive(b.batch, false, &[]);
    }
    format!("{:016x}", editor.doc_hash())
}

#[test]
fn a_day_of_typing_is_on_disk_and_not_in_memory() {
    let dir = temp_dir("day");
    let mut doc = DocCore::open_or_create(&dir, "d", seed(), false).unwrap();
    let mut editor = Editor::new();
    editor.load(&seed().text, 0);
    let mut most = 0;
    for _ in 0..8 {
        type_on(&mut doc, &mut editor, 1000);
        most = most.max(doc.batches_kept());
    }
    assert!(most < 1000, "{most} of 8000 batches in memory");

    let check = |doc: &DocCore| {
        // Whoever slept through all of it, or part of it, still gets the rest.
        let all = doc.batches_since(0, "a page's id").unwrap();
        assert_eq!(all.len(), 8000);
        assert!(all.iter().all(|b| b.own));
        assert!(all.windows(2).all(|w| w[0].version == w[1].from));
        assert_eq!(replayed(all), doc.doc_hash());
        for from in [1, 4321, 7999, 8000] {
            let rest = doc.batches_since(from, "").unwrap();
            assert_eq!(rest.len() as u64, 8000 - from);
            assert!(rest.iter().all(|b| b.from >= from && !b.own));
        }
    };
    check(&doc);
    let hash = doc.doc_hash();
    drop(doc);
    let doc = DocCore::open_or_create(&dir, "d", seed(), false).unwrap();
    assert_eq!(doc.doc_hash(), hash);
    assert!(doc.batches_kept() < 1000, "{} after a restart", doc.batches_kept());
    check(&doc);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn without_a_file_every_batch_stays() {
    let mut doc = DocCore::new(seed());
    let mut editor = Editor::new();
    editor.load(&seed().text, 0);
    type_on(&mut doc, &mut editor, 2000);
    assert_eq!(doc.batches_kept(), 2000);
    assert_eq!(replayed(doc.batches_since(0, "").unwrap()), doc.doc_hash());
}

fn short_waits(dir: &Path) -> Config {
    Config {
        data_dir: Some(dir.to_path_buf()),
        unload_after: Duration::from_millis(100),
        ping_after: Duration::from_millis(400),
        ..Config::default()
    }
}

/// Whether the server still has document `doc` in memory: it writes a new log,
/// of another epoch, for one it has to look for on disk and does not find.
async fn is_loaded(server: &TestServer, dir: &Path, doc: &str) -> bool {
    let epoch = server.snapshot(doc).await["epoch"].clone();
    tokio::time::sleep(Duration::from_millis(600)).await;
    std::fs::remove_file(dir.join(format!("{doc}.jsonl"))).unwrap();
    let mut c = Client::new("later", 9, doc);
    c.connect(&server.url()).await;
    c.pump(Duration::from_millis(300)).await;
    server.snapshot(doc).await["epoch"] == epoch
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_document_leaves_memory_after_the_last_person() {
    let dir = temp_dir("unload");
    let server = TestServer::start(short_waits(&dir));
    let mut a = Client::new("a", 1, "left");
    a.connect(&server.url()).await;
    a.pump(Duration::from_millis(200)).await;
    a.editor.apply_edit(1, 1, "kept ", 1, 1.0, None);
    a.submit().await;
    a.pump(Duration::from_millis(200)).await;
    let hash = a.hash();
    a.disconnect();
    tokio::time::sleep(Duration::from_millis(600)).await;
    // From disk, and back again when they come back.
    assert_eq!(server.snapshot("left").await["hash"], hash.as_str());
    a.connect(&server.url()).await;
    a.pump(Duration::from_millis(200)).await;
    a.editor.apply_edit(1, 1, "more ", 1, 2.0, None);
    a.submit().await;
    a.pump(Duration::from_millis(200)).await;
    assert_eq!(server.snapshot("left").await["hash"], a.hash().as_str());
    a.disconnect();
    assert!(!is_loaded(&server, &dir, "left").await);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_connection_that_went_silent_is_dropped_and_a_quiet_one_is_not() {
    let dir = temp_dir("silent");
    let server = TestServer::start(short_waits(&dir));
    let mut quiet = Client::new("quiet", 1, "d");
    let mut gone = Client::new("gone", 2, "d");
    quiet.connect(&server.url()).await;
    gone.connect(&server.url()).await;
    quiet.pump(Duration::from_millis(100)).await;
    gone.pump(Duration::from_millis(100)).await;
    assert_eq!(server.snapshot("d").await["peers"], 2);
    // Reading is what answers a ping, and `gone` does not read any more. Its
    // socket stays open, as that of a machine without a network does.
    for _ in 0..10 {
        quiet.pump(Duration::from_millis(200)).await;
    }
    assert_eq!(server.snapshot("d").await["peers"], 1);
    assert!(quiet.connected());
    let _ = std::fs::remove_dir_all(&dir);
}
