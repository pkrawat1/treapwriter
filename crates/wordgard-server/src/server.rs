//! HTTP + WebSocket front end.
//!
//! Each document runs as one actor task that owns its `DocCore` and the set of
//! joined peers, so acceptance, persistence and broadcast happen in one order
//! with no locks around the editor. Connections talk to the actor over a
//! channel and receive pre-serialized frames on their own bounded outbox.
//! Because every batch reaches every peer through that one ordered outbox,
//! a client sees batches in log order, which is what lets it treat its own
//! accepted batch as a confirmation and everything else as a rebase.

use crate::doc::{map_presence, valid_doc_id, DocCore, SubmitOutcome, MAX_STEPS};
use crate::protocol::{parse_client_msg, BatchMsg, ClientMsg, PeerPresence, Seed, ServerMsg};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use wordgard_core::{AuthorId, Step};

/// Frames queued for one connection before it counts as too slow and is
/// dropped (it reconnects and catches up from its version).
const OUTBOX: usize = 4096;
/// Largest accepted frame; a pasted document travels as one `Replace`.
/// `PART_CHARS` in web/src/ws-transport.js keeps a submit's parts under it.
pub const MAX_FRAME: usize = 16 << 20;

pub const DEFAULT_SEED: &str = "Shared document\n\nEveryone with this page open edits the same text through the wordgard server. Open a second tab to see a remote caret.\n";

#[derive(Clone, Debug)]
pub struct Config {
    pub web_dir: Option<PathBuf>,
    pub data_dir: Option<PathBuf>,
    /// fsync after every appended batch.
    pub sync: bool,
    pub seed: Seed,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            web_dir: None,
            data_dir: None,
            sync: false,
            seed: Seed {
                text: DEFAULT_SEED.to_string(),
                author: 0,
            },
        }
    }
}

struct AppState {
    cfg: Config,
    docs: Mutex<HashMap<String, mpsc::UnboundedSender<DocCmd>>>,
    next_conn: AtomicU64,
}

type Outbox = mpsc::Sender<String>;

struct PeerInfo {
    client: String,
    author: AuthorId,
    name: String,
    color: String,
}

enum DocCmd {
    Join {
        conn: u64,
        info: PeerInfo,
        epoch: Option<String>,
        version: Option<u64>,
        out: Outbox,
    },
    Submit {
        conn: u64,
        version: u64,
        steps: Vec<Step>,
    },
    Presence {
        conn: u64,
        version: u64,
        anchor: u64,
        head: u64,
    },
    Leave {
        conn: u64,
    },
    Snapshot {
        reply: oneshot::Sender<serde_json::Value>,
    },
}

pub fn router(cfg: Config) -> Router {
    let web_dir = cfg.web_dir.clone();
    let state = Arc::new(AppState {
        cfg,
        docs: Mutex::new(HashMap::new()),
        next_conn: AtomicU64::new(1),
    });
    let app = Router::new()
        .route("/ws", get(ws_handler))
        .route("/api/docs/:id", get(doc_snapshot))
        .with_state(state);
    match web_dir {
        Some(dir) => app.fallback_service(tower_http::services::ServeDir::new(dir)),
        None => app,
    }
}

pub async fn serve(listener: TcpListener, cfg: Config) -> std::io::Result<()> {
    axum::serve(listener, router(cfg)).await
}

/// Find or start the actor for `id`. Opening the log happens here, under the
/// registry lock, so two first joins never both create the file.
fn doc_handle(state: &AppState, id: &str) -> Result<mpsc::UnboundedSender<DocCmd>, String> {
    if !valid_doc_id(id) {
        return Err("doc id must be 1-64 characters of [A-Za-z0-9_-]".into());
    }
    let mut docs = state.docs.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(tx) = docs.get(id) {
        if !tx.is_closed() {
            return Ok(tx.clone());
        }
    }
    let core = match &state.cfg.data_dir {
        Some(dir) => DocCore::open_or_create(dir, id, state.cfg.seed.clone(), state.cfg.sync)
            .map_err(|e| format!("cannot open document: {e}"))?,
        None => DocCore::new(state.cfg.seed.clone()),
    };
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(run_doc(core, rx));
    docs.insert(id.to_string(), tx.clone());
    Ok(tx)
}

async fn doc_snapshot(State(state): State<Arc<AppState>>, AxPath(id): AxPath<String>) -> Response {
    let exists = state
        .docs
        .lock()
        .map(|d| d.contains_key(&id))
        .unwrap_or(false);
    let on_disk = state
        .cfg
        .data_dir
        .as_ref()
        .is_some_and(|d| valid_doc_id(&id) && crate::store::LogFile::path_for(d, &id).exists());
    if !exists && !on_disk {
        return (StatusCode::NOT_FOUND, "no such document").into_response();
    }
    let tx = match doc_handle(&state, &id) {
        Ok(tx) => tx,
        Err(e) => return (StatusCode::BAD_REQUEST, e).into_response(),
    };
    let (reply, rx) = oneshot::channel();
    if tx.send(DocCmd::Snapshot { reply }).is_err() {
        return (StatusCode::SERVICE_UNAVAILABLE, "document closed").into_response();
    }
    match rx.await {
        Ok(v) => Json(v).into_response(),
        Err(_) => (StatusCode::SERVICE_UNAVAILABLE, "document closed").into_response(),
    }
}

struct Peer {
    info: PeerInfo,
    out: Outbox,
    presence: Option<PeerPresence>,
}

fn send(out: &Outbox, frame: String) -> bool {
    out.try_send(frame).is_ok()
}

async fn run_doc(mut core: DocCore, mut rx: mpsc::UnboundedReceiver<DocCmd>) {
    let mut peers: HashMap<u64, Peer> = HashMap::new();
    while let Some(cmd) = rx.recv().await {
        let mut dead: Vec<u64> = Vec::new();
        match cmd {
            DocCmd::Join {
                conn,
                info,
                epoch,
                version,
                out,
            } => {
                // A page that reconnects before its old socket timed out
                // would otherwise leave a ghost caret behind.
                let stale_conns: Vec<u64> = peers
                    .iter()
                    .filter(|(_, p)| p.info.client == info.client)
                    .map(|(c, _)| *c)
                    .collect();
                for c in stale_conns {
                    peers.remove(&c);
                }
                let resume = match (epoch.as_deref(), version) {
                    (Some(e), Some(v)) => {
                        e == core.epoch() && v <= core.version() && core.is_boundary(v)
                    }
                    _ => false,
                };
                let (seed, batches) = if resume {
                    (None, core.batches_since(version.unwrap_or(0), &info.client))
                } else {
                    (
                        Some(core.seed().clone()),
                        core.batches_since(0, &info.client),
                    )
                };
                let welcome = ServerMsg::Welcome {
                    epoch: core.epoch().to_string(),
                    version: core.version(),
                    seed,
                    batches,
                    peers: peers.values().filter_map(|p| p.presence.clone()).collect(),
                };
                if send(&out, welcome.to_json()) {
                    peers.insert(
                        conn,
                        Peer {
                            info,
                            out,
                            presence: None,
                        },
                    );
                }
            }
            DocCmd::Submit {
                conn,
                version,
                steps,
            } => {
                let Some(peer) = peers.get(&conn) else {
                    continue;
                };
                let client = peer.info.client.clone();
                match core.submit(&client, peer.info.author, version, steps) {
                    SubmitOutcome::Accepted(msg) => {
                        for p in peers.values_mut() {
                            if let Some(pr) = &mut p.presence {
                                map_presence(pr, &msg);
                            }
                        }
                        broadcast_batch(&peers, &msg, &client, &mut dead);
                    }
                    SubmitOutcome::Stale { version: current } => {
                        let msg = ServerMsg::Stale {
                            version: current,
                            batches: core.batches_since(version.min(current), &client),
                        };
                        if !send(&peer.out, msg.to_json()) {
                            dead.push(conn);
                        }
                    }
                    SubmitOutcome::Rejected(message) => {
                        if !send(&peer.out, ServerMsg::Rejected { message }.to_json()) {
                            dead.push(conn);
                        }
                    }
                }
            }
            DocCmd::Presence {
                conn,
                version,
                anchor,
                head,
            } => {
                let current = core.version();
                let Some(peer) = peers.get_mut(&conn) else {
                    continue;
                };
                if version > current {
                    let message =
                        format!("presence version {version} is ahead of the document ({current})");
                    if !send(&peer.out, ServerMsg::Error { message }.to_json()) {
                        dead.push(conn);
                    }
                } else {
                    let mut pr = PeerPresence {
                        client: peer.info.client.clone(),
                        author: peer.info.author,
                        name: peer.info.name.clone(),
                        color: peer.info.color.clone(),
                        version,
                        anchor,
                        head,
                    };
                    // The sender may not have seen the latest batches yet.
                    // Moving its selection to the current version here means a
                    // late joiner gets a usable stored caret, and every peer
                    // can place the relay without old history: each one has
                    // already been sent every batch up to `current`.
                    if version < current {
                        for b in core.batches_since(version, "") {
                            map_presence(&mut pr, &b);
                        }
                    }
                    if pr.version != current {
                        // `version` was not a batch boundary; nothing to place.
                        continue;
                    }
                    let limit = core.len() as u64;
                    pr.anchor = pr.anchor.min(limit);
                    pr.head = pr.head.min(limit);
                    let frame = ServerMsg::Presence(pr.clone()).to_json();
                    peer.presence = Some(pr);
                    for (c, p) in peers.iter() {
                        if *c != conn && !send(&p.out, frame.clone()) {
                            dead.push(*c);
                        }
                    }
                }
            }
            DocCmd::Leave { conn } => {
                if let Some(p) = peers.remove(&conn) {
                    let frame = ServerMsg::Leave {
                        client: p.info.client,
                    }
                    .to_json();
                    for (c, p) in peers.iter() {
                        if !send(&p.out, frame.clone()) {
                            dead.push(*c);
                        }
                    }
                }
            }
            DocCmd::Snapshot { reply } => {
                let _ = reply.send(serde_json::json!({
                    "epoch": core.epoch(),
                    "version": core.version(),
                    "hash": core.doc_hash(),
                    "text": core.text(),
                    "peers": peers.len(),
                }));
            }
        }
        // Dropping a slow peer's outbox ends its writer, which closes the
        // socket; the page reconnects and catches up from its version.
        for c in dead {
            if let Some(p) = peers.remove(&c) {
                let frame = ServerMsg::Leave {
                    client: p.info.client,
                }
                .to_json();
                for p in peers.values() {
                    let _ = send(&p.out, frame.clone());
                }
            }
        }
    }
}

fn broadcast_batch(peers: &HashMap<u64, Peer>, msg: &BatchMsg, sender: &str, dead: &mut Vec<u64>) {
    let mut own = msg.clone();
    own.own = true;
    let mut other = msg.clone();
    other.own = false;
    let own_frame = ServerMsg::Batch(own).to_json();
    let other_frame = ServerMsg::Batch(other).to_json();
    for (c, p) in peers {
        let frame = if p.info.client == sender {
            own_frame.clone()
        } else {
            other_frame.clone()
        };
        if !send(&p.out, frame) {
            dead.push(*c);
        }
    }
}

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<Arc<AppState>>) -> Response {
    ws.max_message_size(MAX_FRAME)
        .max_frame_size(MAX_FRAME)
        .on_upgrade(move |socket| handle_socket(socket, state))
}

async fn handle_socket(socket: WebSocket, state: Arc<AppState>) {
    let conn = state.next_conn.fetch_add(1, Ordering::Relaxed);
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::channel::<String>(OUTBOX);
    let mut writer = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if sink.send(Message::Text(frame)).await.is_err() {
                return;
            }
        }
        let _ = sink.close().await;
    });
    // Before join the connection owns its outbox; afterwards the actor does,
    // and the connection keeps only a weak handle so the actor dropping a slow
    // peer really closes the socket.
    let weak = tx.downgrade();
    let mut strong = Some(tx);
    let mut joined: Option<mpsc::UnboundedSender<DocCmd>> = None;
    // The parts of a submit whose last one is still to come.
    let mut parts: Vec<Step> = Vec::new();

    let reply = |msg: ServerMsg| {
        if let Some(tx) = weak.upgrade() {
            let _ = tx.try_send(msg.to_json());
        }
    };

    loop {
        let frame = tokio::select! {
            f = stream.next() => f,
            _ = &mut writer => break,
        };
        let text = match frame {
            Some(Ok(Message::Text(t))) => t,
            Some(Ok(Message::Binary(_))) => {
                reply(ServerMsg::Error {
                    message: "binary frames are not supported".into(),
                });
                continue;
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
        };
        let msg = match parse_client_msg(&text) {
            Ok(m) => m,
            Err(message) => {
                reply(ServerMsg::Error { message });
                if !parts.is_empty() {
                    // The submit it was a part of cannot be put together.
                    break;
                }
                continue;
            }
        };
        match (msg, &joined) {
            (ClientMsg::Ping, _) => reply(ServerMsg::Pong),
            (
                ClientMsg::Join {
                    doc,
                    client,
                    author,
                    name,
                    color,
                    epoch,
                    version,
                },
                None,
            ) => {
                if client.is_empty() || client.len() > 128 {
                    reply(ServerMsg::Error {
                        message: "client id must be 1-128 characters".into(),
                    });
                    continue;
                }
                let handle = match doc_handle(&state, &doc) {
                    Ok(h) => h,
                    Err(message) => {
                        reply(ServerMsg::Error { message });
                        continue;
                    }
                };
                let Some(out) = strong.take() else { break };
                let info = PeerInfo {
                    client,
                    author,
                    name: truncate(name, 64),
                    color: truncate(color, 32),
                };
                if handle
                    .send(DocCmd::Join {
                        conn,
                        info,
                        epoch,
                        version,
                        out,
                    })
                    .is_err()
                {
                    break;
                }
                joined = Some(handle);
            }
            (ClientMsg::Join { .. }, Some(_)) => reply(ServerMsg::Error {
                message: "already joined; open a new socket for another document".into(),
            }),
            (
                ClientMsg::Submit {
                    version,
                    steps,
                    more,
                },
                Some(doc),
            ) => {
                parts.extend(steps);
                let too_many = parts.len() > MAX_STEPS;
                if more && !too_many {
                    continue;
                }
                let _ = doc.send(DocCmd::Submit {
                    conn,
                    version,
                    steps: std::mem::take(&mut parts),
                });
                if more {
                    // Refused already. The parts still in the pipe would
                    // read as a submit of their own, so read no further.
                    break;
                }
            }
            (
                ClientMsg::Presence {
                    version,
                    anchor,
                    head,
                },
                Some(doc),
            ) => {
                let _ = doc.send(DocCmd::Presence {
                    conn,
                    version,
                    anchor,
                    head,
                });
            }
            (ClientMsg::Submit { .. } | ClientMsg::Presence { .. }, None) => {
                reply(ServerMsg::Error {
                    message: "join first".into(),
                })
            }
        }
    }
    if let Some(doc) = joined {
        let _ = doc.send(DocCmd::Leave { conn });
    }
    drop(strong);
    // The writer exits once every outbox handle is gone; bound the wait so a
    // peer that never reads cannot pin this task.
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), &mut writer).await;
    writer.abort();
}

fn truncate(mut s: String, max_chars: usize) -> String {
    if let Some((i, _)) = s.char_indices().nth(max_chars) {
        s.truncate(i);
    }
    s
}
