//! Test harness: an in-process server on its own runtime (so dropping it
//! really stops every document actor, like a process exit) and a protocol
//! client driving a real `treapwriter_core::Editor`.

#![allow(dead_code)]

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use treapwriter_core::{Batch, Editor};
use treapwriter_server::protocol::{BatchMsg, CommentMsg, PeerPresence, ServerMsg};
use treapwriter_server::Config;

pub struct TestServer {
    pub addr: SocketAddr,
    stop: Option<std::sync::mpsc::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl TestServer {
    pub fn start(cfg: Config) -> TestServer {
        let (addr_tx, addr_rx) = std::sync::mpsc::channel();
        let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
        let thread = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap();
            let listener = rt
                .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
                .unwrap();
            addr_tx.send(listener.local_addr().unwrap()).unwrap();
            rt.spawn(treapwriter_server::serve(listener, cfg));
            let _ = stop_rx.recv();
            rt.shutdown_background();
        });
        let addr = addr_rx.recv().unwrap();
        TestServer {
            addr,
            stop: Some(stop_tx),
            thread: Some(thread),
        }
    }

    pub fn url(&self) -> String {
        format!("ws://{}/ws", self.addr)
    }

    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        if let Some(s) = self.stop.take() {
            let _ = s.send(());
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }

    /// `GET /api/docs/<id>` over a bare TCP connection.
    pub async fn snapshot(&self, doc: &str) -> Value {
        let mut s = TcpStream::connect(self.addr).await.unwrap();
        let req = format!("GET /api/docs/{doc} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
        s.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        s.read_to_end(&mut buf).await.unwrap();
        let text = String::from_utf8_lossy(&buf);
        let body = text.split("\r\n\r\n").nth(1).unwrap_or("");
        serde_json::from_str(body).unwrap_or_else(|e| panic!("snapshot body {body:?}: {e}"))
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "treapwriter-server-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Deterministic xorshift so failures replay.
pub struct Rng(pub u64);
impl Rng {
    pub fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    pub fn below(&mut self, n: usize) -> usize {
        if n == 0 {
            0
        } else {
            (self.next() % n as u64) as usize
        }
    }
}

pub struct Client {
    pub id: String,
    pub author: u16,
    pub doc: String,
    pub editor: Editor,
    pub epoch: Option<String>,
    /// The last one the server sent.
    pub digest: Option<String>,
    /// The `n` of the last comment op the server refused.
    pub refused_comment: Option<u64>,
    pub errors: Vec<String>,
    pub presences: Vec<PeerPresence>,
    pub comments: Vec<CommentMsg>,
    /// Submits that lost the race (proves the test exercised rebasing).
    pub stale: usize,
    /// Batches that arrived as `own` during a welcome catch-up, i.e. acks
    /// missed while disconnected.
    pub own_in_catchup: usize,
    ws: Option<Ws>,
    in_flight: bool,
    clock: f64,
}

impl Client {
    pub fn new(id: &str, author: u16, doc: &str) -> Client {
        Client {
            id: id.into(),
            author,
            doc: doc.into(),
            editor: Editor::new(),
            epoch: None,
            digest: None,
            refused_comment: None,
            errors: Vec::new(),
            presences: Vec::new(),
            comments: Vec::new(),
            stale: 0,
            own_in_catchup: 0,
            ws: None,
            in_flight: false,
            clock: 0.0,
        }
    }

    pub fn connected(&self) -> bool {
        self.ws.is_some()
    }

    /// Connect (or reconnect) and process the welcome.
    pub async fn connect(&mut self, url: &str) {
        // A browser takes a message of any size.
        let unlimited = WebSocketConfig {
            max_message_size: None,
            max_frame_size: None,
            ..WebSocketConfig::default()
        };
        let (ws, _) = tokio_tungstenite::connect_async_with_config(url, Some(unlimited), false)
            .await
            .expect("connect");
        self.ws = Some(ws);
        self.in_flight = false;
        let mut join = json!({
            "type": "join", "doc": self.doc, "client": self.id,
            "author": self.author, "name": self.id, "color": "#888",
        });
        if let Some(e) = &self.epoch {
            join["epoch"] = json!(e);
            join["version"] = json!(self.editor.collab_version());
            join["comments"] = json!(self.comments.last().map_or(0, |c| c.seq));
            join["digest"] = json!(self.digest);
        }
        self.send(join).await;
        loop {
            let msg = self.recv(Duration::from_secs(5)).await.expect("welcome");
            let is_welcome = matches!(msg, ServerMsg::Welcome { .. });
            self.handle(msg);
            if is_welcome {
                break;
            }
        }
    }

    /// Drop the socket without a close handshake, as a network cut would.
    pub fn disconnect(&mut self) {
        self.ws = None;
        self.in_flight = false;
    }

    pub async fn send(&mut self, v: Value) {
        if let Some(ws) = &mut self.ws {
            if ws.send(Message::Text(v.to_string())).await.is_err() {
                self.ws = None;
            }
        }
    }

    pub async fn send_raw(&mut self, text: &str) {
        if let Some(ws) = &mut self.ws {
            let _ = ws.send(Message::Text(text.to_string())).await;
        }
    }

    pub async fn recv(&mut self, wait: Duration) -> Option<ServerMsg> {
        let ws = self.ws.as_mut()?;
        loop {
            match tokio::time::timeout(wait, ws.next()).await {
                Err(_) => return None,
                Ok(None) | Ok(Some(Err(_))) => {
                    self.ws = None;
                    return None;
                }
                Ok(Some(Ok(Message::Text(t)))) => {
                    let frame: Value = serde_json::from_str(&t).unwrap();
                    if let Some(digest) = frame["digest"].as_str() {
                        self.digest = Some(digest.into());
                    }
                    if let Some(n) = frame["comment"].as_u64() {
                        self.refused_comment = Some(n);
                    }
                    return Some(
                        serde_json::from_str(&t).unwrap_or_else(|e| panic!("bad frame {t}: {e}")),
                    );
                }
                Ok(Some(Ok(_))) => continue,
            }
        }
    }

    pub fn handle(&mut self, msg: ServerMsg) {
        match msg {
            ServerMsg::Welcome {
                epoch,
                seed,
                batches,
                comments,
                ..
            } => {
                if let Some(seed) = seed {
                    self.editor = Editor::new();
                    self.comments.clear();
                    match seed.checkpoint {
                        Some(cp) => {
                            self.editor.load_snapshot(&cp.snapshot).unwrap();
                            self.editor.collab_join(cp.version);
                            assert_eq!(self.hash(), cp.hash);
                        }
                        None => self.editor.load(&seed.text, seed.author),
                    }
                }
                self.comments.extend(comments);
                self.epoch = Some(epoch);
                self.own_in_catchup += batches.iter().filter(|b| b.own).count();
                for b in batches {
                    self.apply(b);
                }
            }
            ServerMsg::Batch(b) => {
                if b.own {
                    self.in_flight = false;
                }
                self.apply(b);
            }
            ServerMsg::Stale { batches, .. } => {
                self.stale += 1;
                for b in batches {
                    self.apply(b);
                }
                self.in_flight = false;
            }
            ServerMsg::Presence(p) => self.presences.push(p),
            ServerMsg::Comment(c) => self.comments.push(c),
            ServerMsg::Error { message } | ServerMsg::Rejected { message } => {
                self.errors.push(message)
            }
            ServerMsg::Leave { .. } | ServerMsg::Pong => {}
        }
    }

    fn apply(&mut self, b: BatchMsg) {
        let cv = self.editor.collab_version();
        if b.version <= cv {
            return; // already applied via an earlier broadcast
        }
        assert_eq!(b.from, cv, "{}: gap in the batch stream", self.id);
        let batch: Batch = b.batch;
        self.editor.collab_receive(batch, b.own, &[]);
    }

    pub async fn submit(&mut self) {
        if self.in_flight || self.ws.is_none() {
            return;
        }
        if let Some(s) = self.editor.collab_sendable() {
            self.in_flight = true;
            let steps = serde_json::to_value(&s.batch.changes).unwrap();
            self.send(json!({"type": "submit", "version": s.version, "steps": steps}))
                .await;
        }
    }

    /// Read whatever arrives within `wait`, resubmitting as acks land.
    pub async fn pump(&mut self, wait: Duration) {
        while let Some(m) = self.recv(wait).await {
            self.handle(m);
            self.submit().await;
        }
    }

    pub fn idle(&self) -> bool {
        !self.in_flight && self.editor.collab_sendable().is_none()
    }

    pub fn hash(&self) -> String {
        format!("{:016x}", self.editor.doc_hash())
    }

    /// One random local edit: insert (sometimes a paragraph break), delete,
    /// mark toggle, block kind change, table insert or undo.
    pub fn random_edit(&mut self, rng: &mut Rng) {
        self.clock += 1000.0;
        let len = self.editor.len();
        let a = rng.below(len + 1);
        let b = (a + rng.below(6)).min(len);
        match rng.below(12) {
            10 => {
                let kind = 1 + rng.below(3) as u8;
                self.editor
                    .set_block_kind(a, b, kind, self.author, self.clock);
            }
            11 => {
                if rng.below(4) == 0 {
                    self.editor.insert_table(a, 2, 2, self.author, self.clock);
                }
            }
            0..=4 => {
                let words = ["x", "hello ", "Ω", "\n", "ab", "🎉"];
                let w = words[rng.below(words.len())];
                self.editor
                    .apply_edit(a, a, w, self.author, self.clock, None);
            }
            5..=6 => {
                if b > a {
                    self.editor
                        .apply_edit(a, b, "", self.author, self.clock, None);
                }
            }
            7..=8 => {
                if b > a {
                    let mark = 1u8 << rng.below(4);
                    self.editor
                        .toggle_mark(a, b, mark, true, self.author, self.clock);
                }
            }
            9 => {
                self.editor.undo();
            }
            _ => unreachable!(),
        }
    }
}
