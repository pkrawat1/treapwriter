//! What one client may cost the others: a page of another site that opens
//! the socket through a visitor's browser, a submit that never ends, and
//! comment ops without number.

mod common;

use common::{Client, TestServer};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::time::Duration;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use treapwriter_server::protocol::ServerMsg;
use treapwriter_server::Config;

/// Whether the server lets a socket open that names `origin` as its page.
async fn opens(url: &str, origin: Option<&str>) -> bool {
    let mut request = url.into_client_request().unwrap();
    if let Some(origin) = origin {
        request
            .headers_mut()
            .insert("Origin", origin.parse().unwrap());
    }
    tokio_tungstenite::connect_async(request).await.is_ok()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_page_of_another_site_cannot_open_the_socket() {
    let server = TestServer::start(Config::default());
    let url = server.url();
    let own = format!("http://{}", server.addr);
    // A browser names the page that opened the socket and nothing in a page
    // can change that, so this is the one thing that tells a visitor's own
    // tab from a page that only reached the server through their browser.
    assert!(!opens(&url, Some("http://elsewhere.example")).await);
    assert!(!opens(&url, Some("null")).await);
    assert!(!opens(&url, Some(&format!("http://{}.elsewhere.example", server.addr))).await);
    assert!(opens(&url, Some(&own)).await);
    assert!(opens(&url, Some(&own.to_uppercase().replace("HTTP", "http"))).await);
    // A program that is no browser sends none, and could send any.
    assert!(opens(&url, None).await);

    let cfg = Config {
        allow_origins: vec!["https://docs.example".into()],
        ..Config::default()
    };
    let server = TestServer::start(cfg);
    assert!(opens(&server.url(), Some("https://docs.example")).await);
    assert!(!opens(&server.url(), Some("https://docs.example.elsewhere.example")).await);
    let cfg = Config {
        allow_origins: vec!["*".into()],
        ..Config::default()
    };
    let server = TestServer::start(cfg);
    assert!(opens(&server.url(), Some("http://elsewhere.example")).await);
}

/// The steps of typing `text` at the start of the document `c` holds, as a
/// client sends them.
fn typed(c: &mut Client, text: &str) -> Value {
    c.editor.apply_edit(1, 1, text, c.author, 1.0, None);
    let sendable = c.editor.collab_sendable().expect("something to send");
    serde_json::to_value(&sendable.batch.changes).unwrap()
}

/// The next answer to a submit, past whatever else the server sends.
async fn answer(c: &mut Client) -> Option<ServerMsg> {
    loop {
        match c.recv(Duration::from_secs(5)).await {
            Some(ServerMsg::Presence(_) | ServerMsg::Leave { .. } | ServerMsg::Pong) => continue,
            other => return other,
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_submit_in_parts_is_refused_once_it_is_larger_than_the_server_takes() {
    let cfg = Config {
        max_submit_bytes: 64 << 10,
        ..Config::default()
    };
    let server = TestServer::start(cfg);
    let mut a = Client::new("a", 1, "parts");
    a.connect(&server.url()).await;
    let len = a.editor.len();
    let steps = typed(&mut a, &"x".repeat(20 << 10));
    // Each part is a frame the server takes, and they never end.
    let mut refused = None;
    for _ in 0..8 {
        let part = json!({"type": "submit", "version": 0, "more": true, "steps": steps});
        a.send(part).await;
        if let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(100), answer(&mut a)).await {
            refused = Some(msg);
            break;
        }
    }
    match refused {
        Some(ServerMsg::Rejected { message }) => assert!(message.contains("too large"), "{message}"),
        other => panic!("expected the submit to be refused, got {other:?}"),
    }
    // Nothing of it reached the document, and others go on.
    let mut b = Client::new("b", 2, "parts");
    b.connect(&server.url()).await;
    assert_eq!(b.editor.len(), len);
    b.editor.apply_edit(1, 1, "still here", 2, 1.0, None);
    b.submit().await;
    b.pump(Duration::from_millis(200)).await;
    assert!(b.idle());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_that_sends_submits_without_waiting_for_answers_is_cut_off() {
    let server = TestServer::start(Config::default());
    let url = server.url();
    let mut slow = Client::new("slow", 1, "flood");
    let mut b = Client::new("b", 2, "flood");
    slow.connect(&url).await;
    b.connect(&url).await;
    b.editor.apply_edit(1, 1, "first ", 2, 1.0, None);
    b.submit().await;
    b.pump(Duration::from_millis(200)).await;
    // A large submit that lost the race gets the next turn, and until it
    // comes back everyone else's submits wait at the server, unanswered.
    let step = typed(&mut slow, "x")[0].clone();
    slow.send(json!({"type": "submit", "version": 0, "steps": vec![step; 200]})).await;
    loop {
        match answer(&mut slow).await {
            Some(ServerMsg::Batch(_)) => continue,
            Some(ServerMsg::Stale { .. }) => break,
            other => panic!("expected the large submit to be stale, got {other:?}"),
        }
    }

    let mut a = Client::new("a", 3, "flood");
    a.connect(&url).await;
    let version = a.editor.collab_version();
    let submit = json!({"type": "submit", "version": version, "steps": typed(&mut a, "y")});
    // An honest client sends the next when the last was answered. This one
    // would have the server keep every one of them, however large.
    for _ in 0..50 {
        a.send(submit.clone()).await;
    }
    match tokio::time::timeout(Duration::from_secs(3), answer(&mut a)).await {
        Ok(Some(ServerMsg::Rejected { message })) => {
            assert!(message.contains("one submit at a time"), "{message}")
        }
        other => panic!("expected the flood to be refused during the turn, got {other:?}"),
    }
    while answer_within(&mut a, 10).await.is_some() {}
    assert!(!a.connected(), "the socket stayed open");
    // The turn goes on and ends as it would have.
    b.editor.apply_edit(1, 1, "second ", 2, 2.0, None);
    b.submit().await;
    b.pump(Duration::from_secs(7)).await;
    assert!(b.idle());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_document_keeps_so_many_bytes_of_comment_ops_and_no_more() {
    let cfg = Config {
        max_comment_bytes: 4 << 10,
        ..Config::default()
    };
    let server = TestServer::start(cfg);
    let mut a = Client::new("a", 1, "talk");
    a.connect(&server.url()).await;
    let op = json!({"op": "add", "thread": {"id": "t", "text": "y".repeat(1000)}});
    for n in 1..=8u64 {
        a.send(json!({"type": "comment", "n": n, "op": op})).await;
    }
    a.pump(Duration::from_millis(300)).await;
    // The log is full after three, and each of the others is refused by its
    // number with the reason, so its sender can say so.
    assert_eq!(a.comments.len(), 3, "{:?}", a.errors);
    assert_eq!(a.refused_comment, Some(8));
    assert!(a.errors.iter().all(|e| e.contains("comments")), "{:?}", a.errors);
    assert_eq!(a.errors.len(), 5);
    // The text is not held to it.
    a.editor.apply_edit(1, 1, "still here", 1, 1.0, None);
    a.submit().await;
    a.pump(Duration::from_millis(200)).await;
    assert!(a.idle());
    // A joiner gets what was kept.
    let mut b = Client::new("b", 2, "talk");
    b.connect(&server.url()).await;
    assert_eq!(b.comments.len(), 3);
}

/// Whether file names differing only in case name one file here.
fn folds_case(dir: &std::path::Path) -> bool {
    std::fs::write(dir.join("CaseProbe"), b"").unwrap();
    let folds = dir.join("caseprobe").exists();
    std::fs::remove_file(dir.join("CaseProbe")).unwrap();
    folds
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_ids_that_name_one_file_are_one_document() {
    let dir = common::temp_dir("case");
    if !folds_case(&dir) {
        // Each id has a file of its own here, so there is nothing to share.
        return;
    }
    let cfg = Config {
        data_dir: Some(dir.clone()),
        ..Config::default()
    };
    let server = TestServer::start(cfg.clone());
    let mut a = Client::new("a", 1, "Plan");
    let mut b = Client::new("b", 2, "plan");
    a.connect(&server.url()).await;
    b.connect(&server.url()).await;
    a.editor.apply_edit(1, 1, "from a ", 1, 1.0, None);
    a.submit().await;
    a.pump(Duration::from_millis(200)).await;
    b.editor.apply_edit(1, 1, "from b ", 2, 2.0, None);
    b.submit().await;
    b.pump(Duration::from_millis(200)).await;
    a.pump(Duration::from_millis(200)).await;
    // Two documents appending to the one log would each write batches the
    // other's text has no place for, and the file would not open again.
    assert_eq!(a.hash(), b.hash());
    assert!(a.editor.text_content(0, a.editor.len()).contains("from b"));
    server.stop();
    let server = TestServer::start(cfg);
    let mut c = Client::new("c", 3, "PLAN");
    c.connect(&server.url()).await;
    assert_eq!(c.hash(), a.hash());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_peer_gets_no_name_of_a_picture_for_a_colour_and_no_caret_past_the_end() {
    let server = TestServer::start(Config::default());
    let mut b = Client::new("b", 2, "names");
    b.connect(&server.url()).await;
    for (i, color) in ["url(//elsewhere.example/x)", "red;background:url(x)", "hsl(210, 70%, 45%)", "#1A73e8"].iter().enumerate() {
        let (mut ws, _) = tokio_tungstenite::connect_async(server.url()).await.unwrap();
        // A client of its own making: a browser would not send these.
        let join = json!({"type": "join", "doc": "names", "client": format!("c{i}"), "author": 1,
            "name": "n".repeat(100_000), "color": color});
        ws.send(Message::Text(join.to_string())).await.unwrap();
        let welcome = ws.next().await.unwrap().unwrap();
        assert!(welcome.to_text().unwrap().contains("welcome"));
        let caret = json!({"type": "presence", "version": 0, "anchor": u64::MAX, "head": u64::MAX, "back": [u64::MAX, u64::MAX]});
        ws.send(Message::Text(caret.to_string())).await.unwrap();
        b.pump(Duration::from_millis(200)).await;
        let p = b.presences.last().expect("a caret");
        assert_eq!(p.client, format!("c{i}"));
        // The first two would have every peer's browser fetch the picture
        // once the colour is in a style.
        assert_eq!(p.color, if i < 2 { "" } else { *color });
        assert_eq!(p.name.chars().count(), 64);
        assert!(p.anchor <= b.editor.len() as u64 && p.head <= b.editor.len() as u64);
    }
}

/// What `c` has to send, as one submit.
fn sendable(c: &Client) -> Value {
    let s = c.editor.collab_sendable().expect("something to send");
    json!({"type": "submit", "version": s.version, "steps": s.batch.changes})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_submit_that_takes_long_in_one_document_does_not_hold_up_another() {
    // The server here has two threads, as a small host has.
    let server = TestServer::start(Config::default());
    let url = server.url();
    // A step that formats a whole document is a few bytes and costs as much
    // as the document is long. Two hundred of them on 700 KB of text keep a
    // debug build busy for seconds.
    let mut writers = [Client::new("a", 1, "long-1"), Client::new("b", 1, "long-2")];
    for w in &mut writers {
        w.connect(&url).await;
    }
    let text = "word ".repeat(140_000);
    writers[0].editor.apply_edit(1, 1, &text, 1, 1.0, None);
    let filled = sendable(&writers[0]);
    for w in &mut writers {
        w.send(filled.clone()).await;
        assert!(matches!(answer(w).await, Some(ServerMsg::Batch(_))));
    }
    let batch = writers[0].editor.collab_sendable().unwrap().batch;
    writers[0].editor.collab_receive(batch, true, &[]);
    let len = writers[0].editor.len();
    for i in 0..200 {
        writers[0].editor.toggle_mark(1, len - 1, 1, i % 2 == 0, 1, 2.0 + i as f64);
    }
    // Both documents hold the same text, so the same steps fit both.
    let heavy = sendable(&writers[0]);
    for w in &mut writers {
        w.send(heavy.clone()).await;
    }
    // Someone opens a third document while both of those are at work.
    let mut other = Client::new("c", 2, "short");
    let opened = tokio::time::timeout(Duration::from_secs(2), other.connect(&url)).await;
    assert!(opened.is_ok(), "a third document waited for the two long submits");
    other.editor.apply_edit(1, 1, "typed meanwhile ", 2, 1.0, None);
    other.submit().await;
    let taken = tokio::time::timeout(Duration::from_secs(2), answer(&mut other)).await;
    assert!(matches!(taken, Ok(Some(ServerMsg::Batch(_)))), "{taken:?}");
    // And that was while they were at work, or this showed nothing.
    for w in &mut writers {
        let early = tokio::time::timeout(Duration::from_millis(20), answer(w)).await;
        assert!(early.is_err(), "the long submit was over too soon to tell: {early:?}");
    }
    for w in &mut writers {
        assert!(matches!(answer_within(w, 120).await, Some(ServerMsg::Batch(_))));
    }
}

/// For the end of a refused client: the server reads on for 5 seconds before it
/// hangs up, so whoever waits for that has to wait longer.
async fn answer_within(c: &mut Client, seconds: u64) -> Option<ServerMsg> {
    tokio::time::timeout(Duration::from_secs(seconds), async {
        loop {
            match c.recv(Duration::from_secs(seconds)).await {
                Some(ServerMsg::Presence(_) | ServerMsg::Leave { .. } | ServerMsg::Pong) => continue,
                other => return other,
            }
        }
    })
    .await
    .ok()
    .flatten()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_turn_ends_though_its_client_keeps_saying_more_is_to_come() {
    let cfg = Config {
        max_upload: Duration::from_secs(2),
        ..Config::default()
    };
    let server = TestServer::start(cfg);
    let url = server.url();
    let mut slow = Client::new("slow", 1, "turn");
    let mut b = Client::new("b", 2, "turn");
    slow.connect(&url).await;
    b.connect(&url).await;
    b.editor.apply_edit(1, 1, "first ", 2, 1.0, None);
    b.submit().await;
    b.pump(Duration::from_millis(200)).await;
    // A large submit that lost the race gets the next turn.
    let step = typed(&mut slow, "x")[0].clone();
    slow.send(json!({"type": "submit", "version": 0, "steps": vec![step.clone(); 200]})).await;
    loop {
        match answer(&mut slow).await {
            Some(ServerMsg::Batch(_)) => continue,
            Some(ServerMsg::Stale { .. }) => break,
            other => panic!("expected the large submit to be stale, got {other:?}"),
        }
    }
    b.editor.apply_edit(1, 1, "second ", 2, 2.0, None);
    b.submit().await;
    // Each part of a submit gives its sender a minute more to send the
    // rest. A part costs a few bytes, so without an end to it one client
    // keeps everyone else's typing waiting at the server for good.
    let started = std::time::Instant::now();
    let mut waited = None;
    while started.elapsed() < Duration::from_secs(6) {
        slow.send(json!({"type": "submit", "version": 1, "more": true, "steps": [step]})).await;
        if let Ok(Some(ServerMsg::Batch(_))) = tokio::time::timeout(Duration::from_millis(250), answer(&mut b)).await {
            waited = Some(started.elapsed());
            break;
        }
    }
    let waited = waited.expect("the other client's typing waited for as long as parts kept coming");
    assert!(waited >= Duration::from_secs(1), "the turn was over at once: {waited:?}");
}
