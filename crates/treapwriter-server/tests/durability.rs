//! What keeps a user's work: a large submit lands under steady typing, long
//! logs load from a checkpoint, and comments live as long as the text.

mod common;

use common::{temp_dir, Client, Rng, TestServer};
use serde_json::json;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use treapwriter_core::Editor;
use treapwriter_server::doc::{DocCore, SubmitOutcome};
use treapwriter_server::protocol::{Seed, ServerMsg};
use treapwriter_server::Config;

const TICK: Duration = Duration::from_millis(5);

/// Type `n` keys at the front, every tenth an emoji, one step each.
fn type_keys(c: &mut Client, n: usize) {
    let mut at = 1;
    for i in 0..n {
        let key = if i % 10 == 0 { "🎉" } else { "ж" };
        // An hour apart, so that no two make one undo step.
        let time = i as f64 * 3.6e6;
        c.editor.apply_edit(at, at, key, c.author, time, None);
        at += key.encode_utf16().count();
    }
}

fn with_data(dir: &Path) -> Config {
    Config {
        data_dir: Some(dir.to_path_buf()),
        ..Config::default()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_submit_lands_while_a_peer_types() {
    let server = TestServer::start(Config::default());
    let url = server.url();
    let mut big = Client::new("big", 1, "busy");
    let mut peer = Client::new("peer", 2, "busy");
    big.connect(&url).await;
    peer.connect(&url).await;
    big.disconnect();
    type_keys(&mut big, 1200);

    let done = Arc::new(AtomicBool::new(false));
    let typed = Arc::new(AtomicUsize::new(0));
    let typing = tokio::spawn({
        let (done, typed) = (done.clone(), typed.clone());
        async move {
            while !done.load(Ordering::Relaxed) {
                let end = peer.editor.len() - 1;
                peer.editor.apply_edit(end, end, "p", 2, 1.0, None);
                peer.submit().await;
                peer.pump(TICK).await;
                typed.fetch_add(1, Ordering::Relaxed);
            }
            peer
        }
    });
    big.connect(&url).await;
    // It has not heard of these when it submits, however fast the machine is.
    let joined = typed.load(Ordering::Relaxed);
    while typed.load(Ordering::Relaxed) < joined + 10 {
        tokio::time::sleep(TICK).await;
    }
    big.submit().await;
    let landed = tokio::time::timeout(Duration::from_secs(60), async {
        while !big.idle() {
            big.pump(TICK).await;
        }
    })
    .await;
    done.store(true, Ordering::Relaxed);
    let mut peer = typing.await.unwrap();
    assert!(landed.is_ok(), "stale {} times and not in yet", big.stale);
    assert!(big.stale > 0, "the peer never got in the way");
    while !(peer.idle() && big.idle()) {
        peer.pump(TICK).await;
        big.pump(TICK).await;
    }
    big.pump(Duration::from_millis(200)).await;
    peer.pump(Duration::from_millis(200)).await;
    assert_eq!(big.hash(), peer.hash());
    assert_eq!(server.snapshot("busy").await["hash"], json!(big.hash()));
}

/// `a` holds the next turn, `b`'s submit waits for it.
async fn turn_for_a(server: &TestServer, doc: &str) -> (Client, Client) {
    let url = server.url();
    let mut a = Client::new("a", 1, doc);
    let mut b = Client::new("b", 2, doc);
    a.connect(&url).await;
    b.connect(&url).await;
    type_keys(&mut a, 300);
    b.editor.apply_edit(1, 1, "first", 2, 1.0, None);
    b.submit().await;
    b.pump(Duration::from_millis(100)).await;
    // Sent from version 0, which `b` has moved past.
    a.submit().await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    b.editor.apply_edit(1, 1, "second", 2, 2.0, None);
    b.submit().await;
    b.pump(Duration::from_millis(300)).await;
    assert!(!b.idle(), "b waits for a's turn to end");
    (a, b)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_ends_with_the_submit_it_was_for() {
    let server = TestServer::start(Config::default());
    let (mut a, mut b) = turn_for_a(&server, "turn").await;
    a.pump(Duration::from_millis(300)).await;
    assert_eq!((a.stale, a.idle()), (1, true), "the next one landed");
    b.pump(Duration::from_millis(500)).await;
    a.pump(Duration::from_millis(200)).await;
    assert!(b.idle(), "then b's");
    assert_eq!(a.hash(), b.hash());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_ends_when_its_client_leaves() {
    let server = TestServer::start(Config::default());
    let (mut a, mut b) = turn_for_a(&server, "left").await;
    a.disconnect();
    b.pump(Duration::from_millis(500)).await;
    assert!(b.idle());
    // Nothing of `a`'s is lost: it comes back and lands.
    a.connect(&server.url()).await;
    a.submit().await;
    a.pump(Duration::from_millis(500)).await;
    b.pump(Duration::from_millis(500)).await;
    assert!(a.idle());
    assert_eq!(a.hash(), b.hash());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_silent_client_does_not_keep_its_turn() {
    let server = TestServer::start(Config::default());
    let (_a, mut b) = turn_for_a(&server, "silent").await;
    let waited = std::time::Instant::now();
    while !b.idle() && waited.elapsed() < Duration::from_secs(20) {
        b.pump(Duration::from_millis(100)).await;
    }
    assert!(b.idle(), "still waiting after {:?}", waited.elapsed());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_malformed_submit_is_rejected_so_its_client_can_reset() {
    let server = TestServer::start(Config::default());
    let mut a = Client::new("a", 1, "malformed");
    a.connect(&server.url()).await;
    a.send(json!({"type": "submit", "version": 0, "steps": [{"bogus": 1}]}))
        .await;
    let answer = a.recv(Duration::from_secs(2)).await;
    assert!(
        matches!(answer, Some(ServerMsg::Rejected { .. })),
        "{answer:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_edit_can_be_a_document_full_of_images() {
    let server = TestServer::start(Config::default());
    let mut a = Client::new("a", 1, "images");
    a.connect(&server.url()).await;
    // Three images of 5 MB, the most the editor takes, inline as base64.
    let image = "A".repeat(20 << 20);
    a.editor.apply_edit(1, 1, &image, 1, 1.0, None);
    a.submit().await;
    while !a.idle() {
        let msg = a.recv(Duration::from_secs(60)).await;
        a.handle(msg.expect("an answer, not a closed socket"));
    }
    assert!(a.errors.is_empty(), "{:?}", a.errors);
    assert_eq!(server.snapshot("images").await["version"], 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_client_that_reloads_gets_its_own_text_back() {
    let server = TestServer::start(Config::default());
    let mut a = Client::new("a", 1, "reload");
    a.connect(&server.url()).await;
    a.editor.apply_edit(1, 1, "mine 🎉", 1, 1.0, None);
    a.submit().await;
    a.pump(Duration::from_millis(200)).await;
    let before = a.hash();
    // What a client does after a rejection: the same id, but no state.
    a.disconnect();
    a.epoch = None;
    a.connect(&server.url()).await;
    assert_eq!(a.hash(), before);
}

fn accept(doc: &mut DocCore, c: &mut Client) {
    let Some(s) = c.editor.collab_sendable() else {
        return;
    };
    match doc.submit(&c.id, c.author, s.version, s.batch.changes) {
        SubmitOutcome::Accepted(msg) => c.handle(ServerMsg::Batch(msg)),
        SubmitOutcome::Stale { version } => panic!("stale at {version}"),
        SubmitOutcome::Rejected(why) => panic!("rejected: {why}"),
    }
}

fn catch_up(doc: &DocCore, c: &mut Client) {
    for b in doc.batches_since(c.editor.collab_version(), &c.id).unwrap() {
        c.handle(ServerMsg::Batch(b));
    }
}

fn welcome(doc: &DocCore) -> ServerMsg {
    let seed = doc.seed().clone();
    let from = seed.checkpoint.as_ref().map_or(0, |cp| cp.version);
    ServerMsg::Welcome {
        epoch: doc.epoch().into(),
        version: doc.version(),
        seed: Some(seed),
        batches: doc.batches_since(from, "").unwrap(),
        comments: doc.comments_since(0),
        peers: Vec::new(),
    }
}

fn hash(e: &Editor) -> String {
    format!("{:016x}", e.doc_hash())
}

fn seed() -> Seed {
    Seed {
        text: "Shared 🎉 text\n\nand more".into(),
        author: 0,
        checkpoint: None,
    }
}

/// Two people editing at random, tables and marks included, with a third who
/// joins now and then: whoever starts from a checkpoint has the document of
/// those who saw every step, and so has a restarted server.
#[test]
fn a_checkpoint_and_its_tail_are_the_document() {
    let dir = temp_dir("checkpoints");
    let mut checkpoints = 0;
    for round in 1..=3u64 {
        let id = format!("d{round}");
        let mut rng = Rng(round * 7919);
        let mut doc = DocCore::open_or_create(&dir, &id, seed(), false).unwrap();
        let mut a = Client::new("a", 1, &id);
        let mut b = Client::new("b", 2, &id);
        a.handle(welcome(&doc));
        b.handle(welcome(&doc));
        a.editor.insert_table(1, 3, 3, 1, 1.0);
        let merged = a.editor.table_merge_cells(1, 0, 0, 1, 1, 1, 2.0);
        assert!(merged.is_some());
        let mut last = 0;
        for i in 0..150 {
            for _ in 0..1 + rng.below(3) {
                a.random_edit(&mut rng);
                b.random_edit(&mut rng);
            }
            accept(&mut doc, &mut a);
            catch_up(&doc, &mut b);
            accept(&mut doc, &mut b);
            catch_up(&doc, &mut a);
            let at = doc.seed().checkpoint.as_ref().map_or(0, |cp| cp.version);
            if at != last || i % 25 == 0 {
                checkpoints += usize::from(at != last);
                last = at;
                let mut c = Client::new("c", 3, &id);
                c.handle(welcome(&doc));
                assert_eq!(hash(&c.editor), doc.doc_hash(), "round {round} step {i}");
                assert_eq!(c.editor.collab_version(), doc.version());
            }
        }
        // A client that joined at the last checkpoint edits on like the rest.
        let mut c = Client::new("c", 3, &id);
        c.handle(welcome(&doc));
        for _ in 0..30 {
            c.random_edit(&mut rng);
            a.random_edit(&mut rng);
            accept(&mut doc, &mut a);
            catch_up(&doc, &mut c);
            accept(&mut doc, &mut c);
            catch_up(&doc, &mut a);
        }
        assert_eq!(hash(&a.editor), doc.doc_hash());
        assert_eq!(hash(&c.editor), doc.doc_hash());

        let (before, version) = (doc.doc_hash(), doc.version());
        drop(doc);
        let mut doc = DocCore::open_or_create(&dir, &id, seed(), false).unwrap();
        assert_eq!((doc.doc_hash(), doc.version()), (before, version));
        // One who was away the whole time still catches up from the start.
        catch_up(&doc, &mut b);
        assert_eq!(hash(&b.editor), doc.doc_hash());
        // The restarted server knows the document from its checkpoint on, and
        // those who saw every step go on, undoing what they did before it too.
        for _ in 0..25 {
            for _ in 0..1 + rng.below(3) {
                a.random_edit(&mut rng);
                b.random_edit(&mut rng);
            }
            accept(&mut doc, &mut a);
            catch_up(&doc, &mut b);
            accept(&mut doc, &mut b);
            catch_up(&doc, &mut a);
        }
        assert_eq!(hash(&a.editor), doc.doc_hash());
        assert_eq!(hash(&b.editor), doc.doc_hash());
        assert!(doc.snapshot().is_some());
    }
    assert!(checkpoints >= 3, "only {checkpoints} checkpoints were made");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A document of 3,000 keystrokes, each its own batch, and its hash.
fn long_doc(dir: &Path, id: &str) -> (String, u64) {
    let mut doc = DocCore::open_or_create(dir, id, seed(), false).unwrap();
    let mut a = Client::new("a", 1, id);
    a.handle(welcome(&doc));
    for i in 0..3000 {
        let at = 1 + i;
        let key = if i % 8 == 0 { " " } else { "k" };
        a.editor.apply_edit(at, at, key, 1, i as f64 * 200.0, None);
        accept(&mut doc, &mut a);
    }
    (doc.doc_hash(), doc.version())
}

#[test]
fn a_long_log_joins_in_a_small_frame() {
    let dir = temp_dir("small-join");
    let (hash_before, version) = long_doc(&dir, "long");
    let log = std::fs::metadata(dir.join("long.jsonl")).unwrap().len();
    assert!(log > 400_000, "the log is only {log} bytes");
    let doc = DocCore::open_or_create(&dir, "long", seed(), false).unwrap();
    let frame = welcome(&doc).to_json();
    assert!(
        frame.len() < 100_000,
        "the welcome is {} bytes",
        frame.len()
    );
    let mut b = Client::new("b", 2, "long");
    b.handle(serde_json::from_str(&frame).unwrap());
    assert_eq!(
        (hash(&b.editor), b.editor.collab_version()),
        (hash_before, version)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_checkpoint_spares_the_batches_before_it_and_a_bad_one_spares_nothing() {
    let dir = temp_dir("bad-checkpoint");
    let before = long_doc(&dir, "d");
    let log_path = dir.join("d.jsonl");
    let cp_path = dir.join("d.checkpoint.json");
    let (log, cp) = (
        std::fs::read_to_string(&log_path).unwrap(),
        std::fs::read(&cp_path).unwrap(),
    );
    let open = || {
        let doc = DocCore::open_or_create(&dir, "d", seed(), false)?;
        Ok::<_, std::io::Error>((doc.doc_hash(), doc.version()))
    };

    // A first batch that no longer applies does not matter behind it.
    let mut lines: Vec<&str> = log.lines().collect();
    let spoilt = lines[1].replace("\"retain\":", "\"retain\":9");
    assert_ne!(spoilt, lines[1]);
    lines[1] = &spoilt;
    std::fs::write(&log_path, lines.join("\n") + "\n").unwrap();
    assert_eq!(open().unwrap(), before);
    std::fs::remove_file(&cp_path).unwrap();
    assert!(open().is_err(), "and does without");
    std::fs::write(&log_path, &log).unwrap();
    std::fs::write(&cp_path, &cp).unwrap();

    // Missing (a log from before there were any), torn, of another history,
    // ahead of the log, or not the document it says: the log decides.
    let mut json: serde_json::Value = serde_json::from_slice(&cp).unwrap();
    let mut bad: Vec<Option<Vec<u8>>> = vec![None, Some(cp[..cp.len() / 2].to_vec())];
    for (pointer, value) in [
        ("/epoch", json!("other")),
        ("/checkpoint/version", json!(1_000_000)),
        ("/checkpoint/version", json!(17)),
        ("/checkpoint/hash", json!("0000000000000000")),
    ] {
        let was = std::mem::replace(json.pointer_mut(pointer).unwrap(), value);
        bad.push(Some(serde_json::to_vec(&json).unwrap()));
        *json.pointer_mut(pointer).unwrap() = was;
    }
    for (i, file) in bad.into_iter().enumerate() {
        match file {
            Some(bytes) => std::fs::write(&cp_path, bytes).unwrap(),
            None => std::fs::remove_file(&cp_path).unwrap(),
        }
        assert_eq!(open().unwrap(), before, "checkpoint {i}");
        assert_eq!(open().unwrap(), before, "after its replacement");
        let fresh: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&cp_path).unwrap()).unwrap();
        assert_eq!(
            fresh["checkpoint"]["version"],
            json!(before.1),
            "a new one took its place"
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn comments_reach_peers_in_one_order_and_outlive_the_server() {
    let dir = temp_dir("comments");
    let server = TestServer::start(with_data(&dir));
    let mut a = Client::new("a", 1, "talk");
    let mut b = Client::new("b", 2, "talk");
    a.connect(&server.url()).await;
    b.connect(&server.url()).await;
    let resolve = |on: bool| json!({"op": "resolve", "id": "t1", "value": on});
    a.send(json!({"type": "comment", "n": 1, "op": {"op": "add", "thread": {"id": "t1", "text": "wow 🎉"}}}))
        .await;
    a.pump(Duration::from_millis(100)).await;
    b.pump(Duration::from_millis(100)).await;
    a.send(json!({"type": "comment", "n": 2, "op": resolve(true)}))
        .await;
    b.send(json!({"type": "comment", "n": 1, "op": resolve(false)}))
        .await;
    a.pump(Duration::from_millis(200)).await;
    b.pump(Duration::from_millis(200)).await;
    assert_eq!(a.comments.len(), 3, "the sender hears its own too");
    assert_eq!(a.comments, b.comments, "in the order everyone hears them");
    assert_eq!(a.comments[0].op["thread"]["text"], json!("wow 🎉"));

    // Not an op, or too long for one: an error, and the socket lives on.
    let long = "x".repeat(70_000);
    for op in [json!("hi"), json!({"op": "reply", "text": long})] {
        a.send(json!({"type": "comment", "n": 3, "op": op})).await;
        let answer = a.recv(Duration::from_secs(2)).await;
        assert!(
            matches!(answer, Some(ServerMsg::Error { .. })),
            "{answer:?}"
        );
        assert_eq!(a.refused_comment.take(), Some(3), "it says which");
    }

    let heard = a.comments.clone();
    server.stop();
    let server = TestServer::start(with_data(&dir));
    a.disconnect();
    a.connect(&server.url()).await;
    assert_eq!(a.comments, heard, "a resume sends nothing twice");
    let mut c = Client::new("c", 3, "talk");
    c.connect(&server.url()).await;
    assert_eq!(c.comments, heard, "a newcomer gets them all");
    a.disconnect();
    c.send(json!({"type": "comment", "n": 1, "op": resolve(true)}))
        .await;
    c.pump(Duration::from_millis(100)).await;
    a.connect(&server.url()).await;
    assert_eq!(a.comments, c.comments, "and a resume what it missed");
    assert_eq!(a.comments.len(), 4);
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The end of a log that a crash kept off the disk is lost, and by the time
/// some clients are back it has grown past what they hold.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_client_of_a_log_that_lost_its_end_reloads() {
    let soon = Duration::from_millis(150);
    let comment = |n: u64| json!({"type": "comment", "n": n, "op": {"op": "resolve", "id": "t", "value": n % 2 == 1}});
    // What is lost: a batch, a comment, or a comment and the batch after it.
    for (round, lost) in ["b", "c", "cb"].into_iter().enumerate() {
        let dir = temp_dir(&format!("lost-end-{round}"));
        let server = TestServer::start(with_data(&dir));
        let mut a = Client::new("a", 1, "d");
        let mut early = Client::new("early", 2, "d");
        let mut other = Client::new("other", 3, "d");
        for c in [&mut a, &mut early, &mut other] {
            c.connect(&server.url()).await;
        }
        a.editor.apply_edit(1, 1, "kept 🎉", 1, 1.0, None);
        a.submit().await;
        a.pump(soon).await;
        a.send(comment(1)).await;
        a.pump(soon).await;
        early.pump(soon).await;
        early.disconnect();
        for (i, kind) in lost.chars().enumerate() {
            if kind == 'c' {
                a.send(comment(2)).await;
            } else {
                a.editor.apply_edit(1, 1, "lost", 1, 2.0 + i as f64, None);
                a.submit().await;
            }
            a.pump(soon).await;
        }
        a.disconnect();
        server.stop();
        let path = dir.join("d.jsonl");
        let log = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = log.split_inclusive('\n').collect();
        std::fs::write(&path, lines[..lines.len() - lost.len()].concat()).unwrap();

        // The same numbers again, for something else.
        let server = TestServer::start(with_data(&dir));
        other.disconnect();
        other.epoch = None;
        other.connect(&server.url()).await;
        for kind in lost.chars() {
            if kind == 'c' {
                other.send(comment(3)).await;
            } else {
                other.editor.apply_edit(1, 1, "else", 3, 9.0, None);
                other.submit().await;
            }
            other.pump(soon).await;
        }
        let version = a.editor.collab_version();
        assert_eq!(other.editor.collab_version(), version);
        assert_eq!(other.comments.len(), a.comments.len());

        a.connect(&server.url()).await;
        assert_eq!(a.hash(), other.hash(), "round {round}");
        assert_eq!(a.comments, other.comments, "round {round}");
        // Who holds only what the log still has catches up as ever.
        early.editor.apply_edit(1, 1, "typed offline ", 2, 3.0, None);
        early.connect(&server.url()).await;
        assert!(early.editor.collab_sendable().is_some(), "no reload took it");
        early.submit().await;
        early.pump(soon).await;
        assert_eq!(early.comments, other.comments);
        assert_eq!(server.snapshot("d").await["hash"], json!(early.hash()));
        drop(server);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_api_serves_a_snapshot_that_loads() {
    let server = TestServer::start(Config::default());
    let mut a = Client::new("a", 1, "api");
    a.connect(&server.url()).await;
    a.editor.insert_table(1, 2, 2, 1, 1.0);
    type_keys(&mut a, 20);
    a.submit().await;
    a.pump(Duration::from_millis(200)).await;
    let served = server.snapshot("api").await;
    assert_eq!(served["version"], json!(a.editor.collab_version()));
    let mut copy = Editor::new();
    copy.load_snapshot(&serde_json::from_value(served["snapshot"].clone()).unwrap())
        .unwrap();
    assert_eq!(json!(hash(&copy)), served["hash"]);
    assert_eq!(hash(&copy), a.hash());
}
