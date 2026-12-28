mod common;

use common::{temp_dir, Client, Rng, TestServer};
use serde_json::json;
use std::time::{Duration, Instant};
use treapwriter_server::protocol::ServerMsg;
use treapwriter_server::Config;

const TICK: Duration = Duration::from_millis(2);

/// Pump every client until none has anything unconfirmed and the stream has
/// gone quiet.
async fn settle(url: &str, clients: &mut [Client]) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        for c in clients.iter_mut() {
            if !c.connected() {
                c.connect(url).await;
            }
            c.submit().await;
            c.pump(Duration::from_millis(30)).await;
        }
        if clients.iter().all(|c| c.idle()) {
            // One more quiet round so trailing broadcasts land everywhere.
            for c in clients.iter_mut() {
                c.pump(Duration::from_millis(50)).await;
            }
            if clients.iter().all(|c| c.idle()) {
                return;
            }
        }
        assert!(Instant::now() < deadline, "clients did not settle");
    }
}

async fn assert_converged(server: &TestServer, doc: &str, clients: &[Client]) -> String {
    let snap = server.snapshot(doc).await;
    let server_hash = snap["hash"].as_str().unwrap().to_string();
    for c in clients {
        assert!(c.errors.is_empty(), "{} got errors: {:?}", c.id, c.errors);
        assert_eq!(
            c.editor.collab_version(),
            snap["version"].as_u64().unwrap(),
            "{} version",
            c.id
        );
        assert_eq!(c.hash(), server_hash, "{} diverged from the server", c.id);
    }
    // A late joiner rebuilt from seed + log must land on the same document.
    let mut fresh = Client::new("late-joiner", 99, doc);
    fresh.connect(&server.url()).await;
    assert_eq!(fresh.hash(), server_hash, "late joiner diverged");
    server_hash
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_clients_with_a_reconnect_converge() {
    let server = TestServer::start(Config::default());
    let url = server.url();
    for seed in [7u64, 1234, 98765] {
        let doc = format!("conv{seed}");
        let mut handles = Vec::new();
        for (i, author) in [(0u64, 1u16), (1, 2), (2, 3)] {
            let url = url.clone();
            let doc = doc.clone();
            handles.push(tokio::spawn(async move {
                let mut rng = Rng(seed * 31 + i + 1);
                let mut c = Client::new(&format!("c{i}"), author, &doc);
                c.connect(&url).await;
                for round in 0..80 {
                    // Client 2 loses its connection mid-run, keeps typing
                    // offline (including whatever was in flight), then returns.
                    if i == 2 && round == 25 {
                        c.disconnect();
                    }
                    if i == 2 && round == 50 {
                        c.connect(&url).await;
                    }
                    c.random_edit(&mut rng);
                    c.submit().await;
                    c.pump(TICK).await;
                }
                c
            }));
        }
        let mut clients = Vec::new();
        for h in handles {
            clients.push(h.await.unwrap());
        }
        settle(&url, &mut clients).await;
        assert_converged(&server, &doc, &clients).await;
        let stale: usize = clients.iter().map(|c| c.stale).sum();
        assert!(stale > 0, "seed {seed}: no submit ever raced another");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconnect_with_an_unacknowledged_batch_does_not_apply_it_twice() {
    let server = TestServer::start(Config::default());
    let url = server.url();
    let mut a = Client::new("a", 1, "dup");
    let mut b = Client::new("b", 2, "dup");
    a.connect(&url).await;
    b.connect(&url).await;
    let len = a.editor.len();
    a.editor
        .apply_edit(len - 1, len - 1, "typed before the cut", 1, 1.0, None);
    a.submit().await;
    // Give the server time to accept, then cut before `a` reads the ack.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        server.snapshot("dup").await["version"],
        1,
        "accepted before the cut"
    );
    a.disconnect();
    a.editor.apply_edit(1, 1, "offline ", 1, 2.0, None);
    a.connect(&url).await;
    assert_eq!(a.own_in_catchup, 1, "the missed ack came back as own");
    let mut clients = vec![a, b];
    settle(&url, &mut clients).await;
    let text = server.snapshot("dup").await["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(text.matches("typed before the cut").count(), 1, "{text}");
    assert_eq!(text.matches("offline ").count(), 1, "{text}");
    assert_converged(&server, "dup", &clients).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_submit_in_parts_lands_as_one_batch() {
    let server = TestServer::start(Config::default());
    let url = server.url();
    let mut a = Client::new("a", 1, "parts");
    let mut b = Client::new("b", 2, "parts");
    a.connect(&url).await;
    b.connect(&url).await;
    // Cut between the steps that tag a new table's rows and cells.
    a.editor.insert_table(1, 3, 3, 1, 1.0);
    let s = a.editor.collab_sendable().unwrap();
    let total = s.batch.changes.len();
    let parts: Vec<_> = s.batch.changes.chunks(4).collect();
    for (i, steps) in parts.iter().enumerate() {
        let more = i + 1 < parts.len();
        a.send(json!({"type": "submit", "version": s.version, "steps": steps, "more": more}))
            .await;
        if more {
            assert!(b.recv(Duration::from_millis(30)).await.is_none(), "part {i} went out alone");
        }
    }
    let batch = match b.recv(Duration::from_secs(5)).await {
        Some(ServerMsg::Batch(batch)) => batch,
        other => panic!("expected the batch, got {other:?}"),
    };
    assert_eq!(batch.batch.changes.len(), total);
    b.handle(ServerMsg::Batch(batch));
    assert!(b.editor.tables_valid() && b.editor.check_invariants());
    a.pump(TICK).await;
    assert_converged(&server, "parts", &[a, b]).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_replays_the_log_and_clients_resume() {
    let dir = temp_dir("restart");
    let cfg = Config {
        data_dir: Some(dir.clone()),
        ..Config::default()
    };
    let server = TestServer::start(cfg.clone());
    let mut rng = Rng(42);
    let mut a = Client::new("a", 1, "persist");
    let mut b = Client::new("b", 2, "persist");
    a.connect(&server.url()).await;
    b.connect(&server.url()).await;
    for _ in 0..30 {
        a.random_edit(&mut rng);
        b.random_edit(&mut rng);
        a.submit().await;
        b.submit().await;
        a.pump(TICK).await;
        b.pump(TICK).await;
    }
    let mut clients = vec![a, b];
    settle(&server.url(), &mut clients).await;
    let before = assert_converged(&server, "persist", &clients).await;
    let epoch = clients[0].epoch.clone();
    server.stop();

    // A crash mid-append leaves a torn last line; loading must drop it.
    let log = dir.join("persist.jsonl");
    std::fs::OpenOptions::new()
        .append(true)
        .open(&log)
        .and_then(|mut f| std::io::Write::write_all(&mut f, b"{\"client\":\"a\",\"batch\":{\"auth"))
        .unwrap();

    let server = TestServer::start(cfg);
    for c in clients.iter_mut() {
        c.disconnect();
    }
    // Reconnect with the same epoch: a resume, so only catch-up is sent.
    clients[0].connect(&server.url()).await;
    assert_eq!(clients[0].epoch, epoch, "epoch survives a restart");
    assert_eq!(clients[0].hash(), before);
    clients[0].random_edit(&mut rng);
    clients[1].random_edit(&mut rng);
    settle(&server.url(), &mut clients).await;
    assert_converged(&server, "persist", &clients).await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_without_a_log_resets_clients_to_the_new_epoch() {
    let server = TestServer::start(Config::default());
    let mut a = Client::new("a", 1, "volatile");
    a.connect(&server.url()).await;
    let len = a.editor.len();
    a.editor.apply_edit(len - 1, len - 1, "lost", 1, 1.0, None);
    let mut clients = vec![a];
    settle(&server.url(), &mut clients).await;
    let old_epoch = clients[0].epoch.clone();
    server.stop();
    let server = TestServer::start(Config::default());
    clients[0].disconnect();
    clients[0].connect(&server.url()).await;
    assert_ne!(clients[0].epoch, old_epoch);
    assert_converged(&server, "volatile", &clients).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn presence_is_relayed_and_mapped_for_late_joiners() {
    let server = TestServer::start(Config::default());
    let url = server.url();
    let mut a = Client::new("a", 1, "pres");
    let mut b = Client::new("b", 2, "pres");
    a.connect(&url).await;
    b.connect(&url).await;
    a.send(serde_json::json!({"type": "presence", "version": 0, "anchor": 3, "head": 5}))
        .await;
    b.pump(Duration::from_millis(100)).await;
    let p = b.presences.last().expect("b sees a's presence").clone();
    assert_eq!(
        (p.client.as_str(), p.version, p.anchor, p.head),
        ("a", 0, 3, 5)
    );

    // b inserts two units at 1, before a's selection; a late joiner gets a's
    // stored presence already moved to the new version.
    b.editor.apply_edit(1, 1, "zz", 2, 1.0, None);
    let mut clients = vec![a, b];
    settle(&url, &mut clients).await;
    let snap = server.snapshot("pres").await;
    assert_eq!(snap["version"], 1);
    let (mut ws, _) = tokio_tungstenite::connect_async(url.as_str())
        .await
        .unwrap();
    use futures_util::{SinkExt, StreamExt};
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        serde_json::json!({"type":"join","doc":"pres","client":"d","author":5}).to_string(),
    ))
    .await
    .unwrap();
    let frame = ws.next().await.unwrap().unwrap();
    let msg: ServerMsg = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    let ServerMsg::Welcome { peers, .. } = msg else {
        panic!("expected welcome")
    };
    let pa = peers
        .iter()
        .find(|p| p.client == "a")
        .expect("a's stored presence");
    assert_eq!((pa.version, pa.anchor, pa.head), (1, 5, 7));

    // A presence sent from behind (version 0, before b's insert) is moved to
    // the current version before it is relayed and stored.
    let (mut a, mut b) = (clients.remove(0), clients.remove(0));
    b.presences.clear();
    a.send(serde_json::json!({"type": "presence", "version": 0, "anchor": 2, "head": 2}))
        .await;
    b.pump(Duration::from_millis(100)).await;
    let p = b.presences.last().expect("relayed").clone();
    assert_eq!((p.version, p.anchor, p.head), (1, 4, 4));
    let _ = a.recv(Duration::from_millis(10)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_caret_inside_its_senders_new_text_lands_there_with_the_text() {
    let server = TestServer::start(Config::default());
    let url = server.url();
    let mut a = Client::new("a", 1, "inside");
    let mut b = Client::new("b", 2, "inside");
    a.connect(&url).await;
    b.connect(&url).await;
    // a's caret is two units into a text of five that nobody has yet.
    a.editor.apply_edit(1, 1, "hello", 1, 1.0, None);
    a.send(serde_json::json!({"type": "presence", "version": 0, "anchor": 1, "head": 1, "back": [3, 3]}))
        .await;
    b.pump(Duration::from_millis(100)).await;
    let p = b.presences.last().expect("b sees a's presence").clone();
    assert_eq!((p.version, p.head, p.back), (0, 1, Some([3, 3])));
    let mut clients = vec![a, b];
    settle(&url, &mut clients).await;
    let mut b = clients.remove(1);
    b.presences.clear();
    // Sent from behind, it lands as the stored one did.
    clients[0]
        .send(serde_json::json!({"type": "presence", "version": 0, "anchor": 1, "head": 1, "back": [3, 3]}))
        .await;
    b.pump(Duration::from_millis(100)).await;
    let p = b.presences.last().expect("relayed").clone();
    assert_eq!((p.version, p.anchor, p.head, p.back), (1, 3, 3, None));
}
