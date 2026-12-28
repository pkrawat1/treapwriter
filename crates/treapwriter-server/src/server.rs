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
use axum::http::header::{HOST, ORIGIN};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use treapwriter_core::{AuthorId, Step};

/// Frames queued for one connection before it counts as too slow and is
/// dropped (it reconnects and catches up from its version).
const OUTBOX: usize = 4096;
/// Largest accepted frame. A submit is split between steps, never inside
/// one, and a single step can hold a whole restored document with its images
/// inline. web/src/ws-transport.js knows this number too.
pub const MAX_FRAME: usize = 64 << 20;

/// How often a client may lose the race before it gets the next turn, and how
/// many steps give it one at once: a client rebasing thousands of them takes
/// longer over it than its peers take to type the next key.
const STALE_LIMIT: u32 = 3;
const LARGE_SUBMIT: usize = 200;
/// Bounds on a turn. It ends with the submit it was given for, so its length
/// matters only when that never comes; peers keep typing meanwhile, unsynced.
const TURN: Duration = Duration::from_secs(5);

/// Submits of one connection that may wait for their answer at once. A
/// client sends the next when the last was answered, so more than one is a
/// client that keeps no count, and each waits here whole.
const MAX_UNANSWERED: usize = 4;

/// Bytes of frames that one submit may come in, all its parts together.
/// Four of the largest frame: enough for a document restored with its
/// pictures inline, and an end to a submit whose every part says more follow.
pub const MAX_SUBMIT_BYTES: usize = 4 * MAX_FRAME;

/// Bytes of comment ops one document keeps. Every one of them goes to
/// everyone who opens it, for as long as it exists. A comment with its
/// thread is a few hundred bytes, so this is some hundred thousand of them.
pub const MAX_COMMENT_BYTES: usize = 32 << 20;
const MAX_TURN: Duration = Duration::from_secs(60);
/// The longest a turn lasts with every extension. Each part of a submit
/// extends it and a part can be a few bytes, so without this one client
/// could keep a document's other submits waiting for as long as it liked.
/// Ten minutes take 256 MB over a line of 3.5 Mbit/s.
pub const MAX_UPLOAD: Duration = Duration::from_secs(600);

pub const DEFAULT_SEED: &str = "Shared document\n\nEveryone with this page open edits the same text through the treapwriter server. Open a second tab to see a remote caret.\n";

#[derive(Clone, Debug)]
pub struct Config {
    pub web_dir: Option<PathBuf>,
    pub data_dir: Option<PathBuf>,
    /// fsync after every appended batch.
    pub sync: bool,
    pub seed: Seed,
    /// How long a document that is on disk stays in memory with nobody in it.
    pub unload_after: Duration,
    /// How long a connection may be silent before it is asked for a sign of
    /// life. It is dropped when none came after as long again. A machine that
    /// went to sleep or lost its network never says goodbye, and would hold its
    /// document in memory and its caret on everyone's screen. A browser answers
    /// by itself, also for a tab whose timers it has stopped.
    pub ping_after: Duration,
    /// Origins whose pages may open the socket besides the server's own
    /// (`https://docs.example`), or `*` for any. See [`origin_allowed`].
    pub allow_origins: Vec<String>,
    /// See [`MAX_SUBMIT_BYTES`] and [`MAX_COMMENT_BYTES`].
    pub max_submit_bytes: usize,
    pub max_comment_bytes: usize,
    /// See [`MAX_UPLOAD`].
    pub max_upload: Duration,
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
                checkpoint: None,
            },
            unload_after: Duration::from_secs(60),
            ping_after: Duration::from_secs(45),
            allow_origins: Vec::new(),
            max_submit_bytes: MAX_SUBMIT_BYTES,
            max_comment_bytes: MAX_COMMENT_BYTES,
            max_upload: MAX_UPLOAD,
        }
    }
}

struct AppState {
    cfg: Config,
    docs: Mutex<HashMap<String, mpsc::UnboundedSender<DocCmd>>>,
    next_conn: AtomicU64,
    /// Origins whose sockets were refused, each said once.
    refused: Mutex<Vec<String>>,
}

impl AppState {
    /// Tell whoever runs the server, since the page itself only sees a
    /// socket that does not open. A few, so that no visitor fills the log.
    fn refused_origin(&self, origin: &str) {
        let mut seen = self.refused.lock().unwrap_or_else(|p| p.into_inner());
        let origin = truncate(origin.to_string(), 128);
        if seen.len() >= 16 || seen.contains(&origin) {
            return;
        }
        eprintln!(
            "treapwriter-server: refused a socket from a page of {origin:?}; \
             --allow-origin {origin} lets its pages in"
        );
        seen.push(origin);
    }
}

type Outbox = mpsc::Sender<String>;

struct PeerInfo {
    client: String,
    author: AuthorId,
    name: String,
    color: String,
}

/// What a client that comes back has of the document.
struct Holds {
    epoch: String,
    version: u64,
    comments: u64,
    digest: Option<String>,
}

enum DocCmd {
    Join {
        conn: u64,
        info: PeerInfo,
        holds: Option<Holds>,
        out: Outbox,
    },
    Submit(Submit),
    /// Part of a submit arrived, with more to come.
    Uploading {
        conn: u64,
    },
    Comment {
        conn: u64,
        n: u64,
        op: serde_json::Value,
    },
    Presence {
        conn: u64,
        version: u64,
        anchor: u64,
        head: u64,
        back: Option<[u64; 2]>,
    },
    Leave {
        conn: u64,
    },
    Snapshot {
        reply: oneshot::Sender<serde_json::Value>,
    },
}

struct Submit {
    conn: u64,
    version: u64,
    steps: Vec<Step>,
    /// How many of its connection's submits have no answer yet, this one
    /// among them.
    unanswered: Arc<AtomicUsize>,
}

pub fn router(cfg: Config) -> Router {
    let web_dir = cfg.web_dir.clone();
    let state = Arc::new(AppState {
        cfg,
        docs: Mutex::new(HashMap::new()),
        next_conn: AtomicU64::new(1),
        refused: Mutex::new(Vec::new()),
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
fn doc_handle(state: &Arc<AppState>, id: &str) -> Result<mpsc::UnboundedSender<DocCmd>, String> {
    if !valid_doc_id(id) {
        return Err("doc id must be 1-64 characters of [A-Za-z0-9_-]".into());
    }
    let mut docs = state.docs.lock().unwrap_or_else(|p| p.into_inner());
    let id = &filed_as(state.cfg.data_dir.as_deref(), id);
    if let Some(tx) = docs.get(id) {
        if !tx.is_closed() {
            return Ok(tx.clone());
        }
    }
    let mut core = match &state.cfg.data_dir {
        Some(dir) => DocCore::open_or_create(dir, id, state.cfg.seed.clone(), state.cfg.sync)
            .map_err(|e| format!("cannot open document: {e}"))?,
        None => DocCore::new(state.cfg.seed.clone()),
    };
    core.set_comment_limit(state.cfg.max_comment_bytes);
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(Room::new(core, state.cfg.max_upload).run(rx, state.clone(), id.to_string()));
    docs.insert(id.to_string(), tx.clone());
    Ok(tx)
}

/// The id of the document whose log `id` names. Where file names differ in
/// case alone and still name one file (macOS, Windows), "Plan" and "plan"
/// would be two documents that append to one log, each writing batches the
/// other's text has no place for, and that file never opens again. There
/// both are the document the file was made for.
fn filed_as(dir: Option<&std::path::Path>, id: &str) -> String {
    let on_disk = dir
        .and_then(|dir| std::fs::canonicalize(crate::store::LogFile::path_for(dir, id)).ok())
        .and_then(|log| Some(log.file_stem()?.to_str()?.to_string()));
    match on_disk {
        Some(name) if name.eq_ignore_ascii_case(id) => name,
        _ => id.to_string(),
    }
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
    /// Submits in a row that lost the race.
    stale: u32,
    /// Its last turn ran out unused, and until then it gets no other. A page
    /// that asks for turns and never uses them would hold up the rest for
    /// most of the time.
    rests: Option<Instant>,
}

/// The one client whose submit is taken next. Without it a client whose
/// rebase takes longer than its peers' next keystroke is stale every time,
/// and its work never lands.
struct Turn {
    conn: u64,
    until: Instant,
    /// When it began.
    since: Instant,
    /// When it ends whatever arrives.
    last: Instant,
}

/// One document and everyone in it.
struct Room {
    core: DocCore,
    peers: HashMap<u64, Peer>,
    turn: Option<Turn>,
    max_upload: Duration,
    /// Submits that wait for the turn to end, in the order they came. A
    /// client has one in flight at most, which bounds them.
    held: VecDeque<Submit>,
}

fn send(out: &Outbox, frame: String) -> bool {
    out.try_send(frame).is_ok()
}

impl Room {
    fn new(core: DocCore, max_upload: Duration) -> Room {
        Room {
            core,
            peers: HashMap::new(),
            turn: None,
            max_upload,
            held: VecDeque::new(),
        }
    }

    async fn run(
        mut self,
        mut rx: mpsc::UnboundedReceiver<DocCmd>,
        state: Arc<AppState>,
        id: String,
    ) {
        // A runtime of one thread has no other to carry on with.
        let flavor = tokio::runtime::Handle::current().runtime_flavor();
        let on_many_threads = flavor == tokio::runtime::RuntimeFlavor::MultiThread;
        loop {
            let turn = self.turn.as_ref().map(|t| t.until);
            let empty = self.peers.is_empty() && self.core.is_on_disk();
            let cmd = tokio::select! {
                cmd = rx.recv() => cmd,
                _ = tokio::time::sleep_until(turn.unwrap_or_else(Instant::now)), if turn.is_some() => {
                    self.turn_ran_out();
                    continue;
                }
                _ = tokio::time::sleep(state.cfg.unload_after), if empty => {
                    let mut docs = state.docs.lock().unwrap_or_else(|p| p.into_inner());
                    // Handles are given out under this lock, so with the
                    // registry's the only one nobody is about to join.
                    if rx.sender_strong_count() == 1 && rx.is_empty() {
                        docs.remove(&id);
                        // The file has to be closed before another opens it.
                        drop(self);
                        return;
                    }
                    continue;
                }
            };
            let Some(cmd) = cmd else { break };
            // A step that formats a whole document is a few bytes long and
            // costs as much as the document is, and a join writes all of it
            // out. Done on the spot, a few of those at once in as many
            // documents would leave no thread for anyone else's socket, so
            // the runtime is told to carry on without this one meanwhile.
            let long = matches!(
                cmd,
                DocCmd::Submit(_) | DocCmd::Join { .. } | DocCmd::Snapshot { .. }
            );
            if long && on_many_threads {
                tokio::task::block_in_place(|| self.handle(cmd));
            } else {
                self.handle(cmd);
            }
        }
    }

    fn turn_ran_out(&mut self) {
        if let Some(turn) = self.turn.take() {
            let now = Instant::now();
            if let Some(peer) = self.peers.get_mut(&turn.conn) {
                // The others get as long as they waited.
                peer.rests = Some(now + (now - turn.since));
            }
        }
        self.take_held();
    }

    fn handle(&mut self, cmd: DocCmd) {
        match cmd {
            DocCmd::Join {
                conn,
                info,
                holds,
                out,
            } => self.join(conn, info, holds, out),
            DocCmd::Submit(submit) => {
                if self.turn.as_ref().is_some_and(|t| t.conn != submit.conn) {
                    self.held.push_back(submit);
                } else {
                    self.submit(submit);
                    self.take_held();
                }
            }
            DocCmd::Uploading { conn } => {
                if let Some(turn) = self.turn.as_mut().filter(|t| t.conn == conn) {
                    turn.until = turn.until.max(Instant::now() + MAX_TURN).min(turn.last);
                }
            }
            DocCmd::Presence {
                conn,
                version,
                anchor,
                head,
                back,
            } => self.presence(conn, version, anchor, head, back),
            DocCmd::Comment { conn, n, op } => {
                let Some(peer) = self.peers.get(&conn) else {
                    return;
                };
                match self.core.comment(&peer.info.client, n, op) {
                    Ok(msg) => {
                        let frame = self.logged(&ServerMsg::Comment(msg));
                        self.broadcast(frame, None);
                    }
                    Err(message) => {
                        let about = serde_json::json!({ "comment": n });
                        let frame = ServerMsg::Error { message }.to_json_with(&about);
                        self.reply_frame(conn, frame);
                    }
                }
            }
            DocCmd::Leave { conn } => self.drop_peers(vec![conn]),
            DocCmd::Snapshot { reply } => {
                let _ = reply.send(serde_json::json!({
                    "epoch": self.core.epoch(),
                    "version": self.core.version(),
                    "hash": self.core.doc_hash(),
                    "text": self.core.text(),
                    "snapshot": self.core.snapshot(),
                    "peers": self.peers.len(),
                }));
            }
        }
    }

    fn join(
        &mut self,
        conn: u64,
        info: PeerInfo,
        holds: Option<Holds>,
        out: Outbox,
    ) {
        // A page that reconnects before its old socket timed out would
        // otherwise leave a ghost caret behind.
        self.peers.retain(|_, p| p.info.client != info.client);
        let core = &self.core;
        let resume = holds.filter(|h| {
            h.epoch == core.epoch() && core.continues(h.version, h.comments, h.digest.as_deref())
        });
        let caught_up = match resume {
            Some(h) => core
                .batches_since(h.version, &info.client)
                .map(|batches| (None, batches, h.comments)),
            None => {
                let seed = core.seed().clone();
                let version = seed.checkpoint.as_ref().map_or(0, |cp| cp.version);
                // None is the client's own here, whoever sent it: `own` says
                // the text is in the editor already, and a load has none of it.
                core.batches_since(version, "")
                    .map(|batches| (Some(seed), batches, 0))
            }
        };
        let (seed, batches, seen) = match caught_up {
            Ok(found) => found,
            Err(e) => {
                // Without an outbox the socket closes, and the page tries again.
                // A seed instead would cost it what it wrote meanwhile.
                eprintln!("treapwriter-server: cannot read back the log: {e}");
                return;
            }
        };
        let welcome = ServerMsg::Welcome {
            epoch: core.epoch().to_string(),
            version: core.version(),
            seed,
            batches,
            comments: core.comments_since(seen),
            peers: self
                .peers
                .values()
                .filter_map(|p| p.presence.clone())
                .collect(),
        };
        if send(&out, self.logged(&welcome)) {
            self.peers.insert(
                conn,
                Peer {
                    info,
                    out,
                    presence: None,
                    stale: 0,
                    rests: None,
                },
            );
        }
        // The turn may have been the old socket's.
        self.take_held();
    }

    fn submit(&mut self, submit: Submit) {
        let Submit {
            conn,
            version,
            steps,
            unanswered,
        } = submit;
        // Answered, or its sender is gone.
        unanswered.fetch_sub(1, Ordering::Relaxed);
        let Some(peer) = self.peers.get_mut(&conn) else {
            return;
        };
        let size = steps.len();
        let client = peer.info.client.clone();
        let author = peer.info.author;
        let had_turn = self.turn.take().is_some();
        match self.core.submit(&client, author, version, steps) {
            SubmitOutcome::Accepted(msg) => {
                peer.stale = 0;
                peer.rests = None;
                for p in self.peers.values_mut() {
                    if let Some(pr) = &mut p.presence {
                        map_presence(pr, &msg);
                    }
                }
                self.broadcast_batch(msg, &client);
            }
            SubmitOutcome::Stale { version: current } => {
                peer.stale += 1;
                // Nothing can overtake a client during its turn, so one that
                // is stale even then would only hold the others up again.
                let now = Instant::now();
                let rested = peer.rests.map_or(true, |until| now >= until);
                if !had_turn && rested && (size >= LARGE_SUBMIT || peer.stale >= STALE_LIMIT) {
                    // Rebasing takes the product of the two sides; a step
                    // pair costs a slow machine about 0.1 ms.
                    let pairs = size as u64 * current.saturating_sub(version);
                    let time = (TURN + Duration::from_micros(pairs * 100)) * peer.stale;
                    let last = now + self.max_upload;
                    self.turn = Some(Turn {
                        conn,
                        until: (now + time.min(MAX_TURN)).min(last),
                        since: now,
                        last,
                    });
                }
                match self.core.batches_since(version.min(current), &client) {
                    Ok(batches) => self.reply(
                        conn,
                        ServerMsg::Stale {
                            version: current,
                            batches,
                        },
                    ),
                    Err(e) => {
                        eprintln!("treapwriter-server: cannot read back the log: {e}");
                        self.drop_peers(vec![conn]);
                    }
                }
            }
            SubmitOutcome::Rejected(message) => self.reply(conn, ServerMsg::Rejected { message }),
        }
    }

    /// Take the submits that waited, up to the first that needs a turn of its
    /// own. Does nothing while the turn's client is still here.
    fn take_held(&mut self) {
        loop {
            if self
                .turn
                .as_ref()
                .is_some_and(|t| self.peers.contains_key(&t.conn))
            {
                return;
            }
            self.turn = None;
            match self.held.pop_front() {
                Some(submit) => self.submit(submit),
                None => return,
            }
        }
    }

    fn presence(
        &mut self,
        conn: u64,
        version: u64,
        anchor: u64,
        head: u64,
        back: Option<[u64; 2]>,
    ) {
        let current = self.core.version();
        let Some(peer) = self.peers.get_mut(&conn) else {
            return;
        };
        if version > current {
            let message =
                format!("presence version {version} is ahead of the document ({current})");
            return self.reply(conn, ServerMsg::Error { message });
        }
        let mut pr = PeerPresence {
            client: peer.info.client.clone(),
            author: peer.info.author,
            name: peer.info.name.clone(),
            color: peer.info.color.clone(),
            version,
            anchor,
            head,
            back,
        };
        // The sender may not have seen the latest batches yet. Moving its
        // selection to the current version here means a late joiner gets a
        // usable stored caret, and every peer can place the relay without old
        // history: each one has already been sent every batch up to `current`.
        if version < current {
            // One that cannot be placed is as good as none.
            for b in self.core.batches_since(version, "").unwrap_or_default() {
                map_presence(&mut pr, &b);
            }
        }
        if pr.version != current {
            // `version` was not a batch boundary; nothing to place.
            return;
        }
        let limit = self.core.len() as u64;
        pr.anchor = pr.anchor.min(limit);
        pr.head = pr.head.min(limit);
        let frame = ServerMsg::Presence(pr.clone()).to_json();
        peer.presence = Some(pr);
        self.broadcast(frame, Some(conn));
    }

    /// `msg` as JSON, with what its receiver answers to when it comes back.
    fn logged(&self, msg: &ServerMsg) -> String {
        msg.to_json_with(&serde_json::json!({ "digest": self.core.digest() }))
    }

    fn reply(&mut self, conn: u64, msg: ServerMsg) {
        self.reply_frame(conn, msg.to_json());
    }

    fn reply_frame(&mut self, conn: u64, frame: String) {
        if let Some(peer) = self.peers.get(&conn) {
            if !send(&peer.out, frame) {
                self.drop_peers(vec![conn]);
            }
        }
    }

    fn broadcast(&mut self, frame: String, except: Option<u64>) {
        let dead = self
            .peers
            .iter()
            .filter(|(c, p)| Some(**c) != except && !send(&p.out, frame.clone()))
            .map(|(c, _)| *c)
            .collect();
        self.drop_peers(dead);
    }

    fn broadcast_batch(&mut self, mut msg: BatchMsg, sender: &str) {
        msg.own = true;
        let own = self.logged(&ServerMsg::Batch(msg.clone()));
        msg.own = false;
        let other = self.logged(&ServerMsg::Batch(msg));
        let dead = self
            .peers
            .iter()
            .filter(|(_, p)| {
                let frame = if p.info.client == sender {
                    &own
                } else {
                    &other
                };
                !send(&p.out, frame.clone())
            })
            .map(|(c, _)| *c)
            .collect();
        self.drop_peers(dead);
    }

    /// Dropping a slow peer's outbox ends its writer, which closes the
    /// socket; the page reconnects and catches up from its version.
    fn drop_peers(&mut self, gone: Vec<u64>) {
        for conn in gone {
            if let Some(p) = self.peers.remove(&conn) {
                let frame = ServerMsg::Leave {
                    client: p.info.client,
                }
                .to_json();
                self.broadcast(frame, None);
            }
        }
        self.take_held();
    }
}

/// Whether the page that opens a socket may. A browser sends the origin of
/// that page with the request and no page can change it, while the socket
/// itself is open to every site a visitor has in another tab: without this,
/// any of them reads and writes the documents of a server only that visitor
/// can reach. A page of the server's own is one whose origin names the host
/// the request was sent to. A program that is no browser sends no origin,
/// and one that wants to could send any.
pub fn origin_allowed(headers: &HeaderMap, allowed: &[String]) -> bool {
    let Some(origin) = headers.get(ORIGIN) else {
        return true;
    };
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    if allowed
        .iter()
        .any(|a| a == "*" || a.eq_ignore_ascii_case(origin))
    {
        return true;
    }
    let host = headers.get(HOST).and_then(|h| h.to_str().ok());
    let authority = origin.split_once("://").map(|(_, authority)| authority);
    matches!((authority, host), (Some(a), Some(h)) if a.eq_ignore_ascii_case(h))
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Response {
    if !origin_allowed(&headers, &state.cfg.allow_origins) {
        let origin = headers.get(ORIGIN).and_then(|o| o.to_str().ok());
        state.refused_origin(origin.unwrap_or(""));
        let why = "this server does not take sockets from pages of another origin";
        return (StatusCode::FORBIDDEN, why).into_response();
    }
    ws.max_message_size(MAX_FRAME)
        .max_frame_size(MAX_FRAME)
        .on_upgrade(move |socket| handle_socket(socket, state))
}

async fn handle_socket(socket: WebSocket, state: Arc<AppState>) {
    let conn = state.next_conn.fetch_add(1, Ordering::Relaxed);
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::channel::<String>(OUTBOX);
    let ping_after = state.cfg.ping_after;
    let mut writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval_at(Instant::now() + ping_after, ping_after);
        loop {
            let frame = tokio::select! {
                frame = rx.recv() => match frame {
                    Some(frame) => Message::Text(frame),
                    None => break,
                },
                _ = ping.tick() => Message::Ping(Vec::new()),
            };
            if sink.send(frame).await.is_err() {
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
    // The parts of a submit whose last one is still to come, and the bytes
    // of the frames they came in.
    let mut parts: Vec<Step> = Vec::new();
    let mut parts_bytes: usize = 0;
    let unanswered = Arc::new(AtomicUsize::new(0));

    let reply = |msg: ServerMsg| {
        if let Some(tx) = weak.upgrade() {
            let _ = tx.try_send(msg.to_json());
        }
    };

    loop {
        let frame = tokio::select! {
            f = tokio::time::timeout(2 * ping_after, stream.next()) => match f {
                Ok(f) => f,
                Err(_) => break,
            },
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
            Err(answer) => {
                reply(*answer);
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
                    comments,
                    digest,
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
                    color: plain_color(truncate(color, 32)),
                };
                if handle
                    .send(DocCmd::Join {
                        conn,
                        info,
                        holds: epoch.zip(version).map(|(epoch, version)| Holds {
                            epoch,
                            version,
                            comments,
                            digest,
                        }),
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
                parts_bytes += text.len();
                let limit = state.cfg.max_submit_bytes;
                if parts_bytes > limit {
                    // Its sender keeps a copy of what it had and loads the
                    // document again, as for any submit that cannot apply.
                    let message = format!("submit too large ({parts_bytes} bytes, over {limit})");
                    reply(ServerMsg::Rejected { message });
                    let_it_arrive(&mut stream).await;
                    break;
                }
                let too_many = parts.len() > MAX_STEPS;
                if more && !too_many {
                    let _ = doc.send(DocCmd::Uploading { conn });
                    continue;
                }
                if unanswered.fetch_add(1, Ordering::Relaxed) >= MAX_UNANSWERED {
                    let message = "one submit at a time: wait for the answer to the last".into();
                    reply(ServerMsg::Rejected { message });
                    let_it_arrive(&mut stream).await;
                    break;
                }
                parts_bytes = 0;
                let _ = doc.send(DocCmd::Submit(Submit {
                    conn,
                    version,
                    steps: std::mem::take(&mut parts),
                    unanswered: unanswered.clone(),
                }));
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
                    back,
                },
                Some(doc),
            ) => {
                let _ = doc.send(DocCmd::Presence {
                    conn,
                    version,
                    anchor,
                    head,
                    back,
                });
            }
            (ClientMsg::Comment { n, op }, Some(doc)) => {
                let _ = doc.send(DocCmd::Comment { conn, n, op });
            }
            (
                ClientMsg::Submit { .. } | ClientMsg::Presence { .. } | ClientMsg::Comment { .. },
                None,
            ) => reply(ServerMsg::Error {
                message: "join first".into(),
            }),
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

/// Reads on, taking nothing in, until the client hangs up or a few seconds
/// pass. A socket closed over frames nobody read is reset, and a reset can
/// reach the client before the answer that says why.
async fn let_it_arrive(stream: &mut futures_util::stream::SplitStream<WebSocket>) {
    let unread = async { while let Some(Ok(_)) = stream.next().await {} };
    let _ = tokio::time::timeout(Duration::from_secs(5), unread).await;
}

/// `color` if it is a plain colour, as web/src/dom/remote-cursors.js reads
/// one, and nothing otherwise. Peers put it into a style, where the name of
/// a picture would make each of their browsers fetch it.
fn plain_color(color: String) -> String {
    let c = color.trim().to_ascii_lowercase();
    let hex = c.strip_prefix('#').is_some_and(|h| {
        (3..=8).contains(&h.len()) && h.bytes().all(|b| b.is_ascii_hexdigit())
    });
    let function = ["rgb(", "rgba(", "hsl(", "hsla("].iter().any(|f| {
        c.strip_prefix(f)
            .and_then(|rest| rest.strip_suffix(')'))
            .is_some_and(|args| {
                args.replace("deg", "")
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b" .,%/".contains(&b))
            })
    });
    if hex || function {
        color
    } else {
        String::new()
    }
}

fn truncate(mut s: String, max_chars: usize) -> String {
    if let Some((i, _)) = s.char_indices().nth(max_chars) {
        s.truncate(i);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::advance;

    struct Page {
        conn: u64,
        out: mpsc::Receiver<String>,
    }

    impl Page {
        fn join(room: &mpsc::UnboundedSender<DocCmd>, conn: u64) -> Page {
            let (tx, out) = mpsc::channel(OUTBOX);
            let info = PeerInfo {
                client: format!("c{conn}"),
                author: conn as AuthorId,
                name: String::new(),
                color: String::new(),
            };
            let join = DocCmd::Join {
                conn,
                info,
                holds: None,
                out: tx,
            };
            room.send(join).ok().unwrap();
            Page { conn, out }
        }

        /// `n` keys at the start of the first line, from `version`.
        fn submit(&self, room: &mpsc::UnboundedSender<DocCmd>, version: u64, len: usize, n: usize) {
            let key = |i: usize| {
                serde_json::json!({ "replace": { "sections": [
                    { "retain": 1 },
                    { "replace": { "insert": "k", "deleted": "", "deletedSpans": [] } },
                    { "retain": len + i - 1 },
                ] } })
            };
            let steps: Vec<Step> = (0..n)
                .map(|i| serde_json::from_value(key(i)).unwrap())
                .collect();
            let submit = Submit {
                conn: self.conn,
                version,
                steps,
                unanswered: Arc::new(AtomicUsize::new(1)),
            };
            room.send(DocCmd::Submit(submit)).ok().unwrap();
        }

        /// The types of the frames that came since the last call.
        async fn got(&mut self) -> Vec<String> {
            // Lets the room take what it was sent.
            for _ in 0..8 {
                tokio::task::yield_now().await;
            }
            let mut types = Vec::new();
            while let Ok(frame) = self.out.try_recv() {
                let msg: serde_json::Value = serde_json::from_str(&frame).unwrap();
                types.push(msg["type"].as_str().unwrap_or_default().to_string());
            }
            types
        }
    }

    /// A room where `a` has the turn and a submit of `b` waits for its end.
    async fn turn_for_a() -> (mpsc::UnboundedSender<DocCmd>, Page, Page, usize) {
        let core = DocCore::new(Config::default().seed);
        let len = core.len();
        let (room, rx) = mpsc::unbounded_channel();
        let state = Arc::new(AppState {
            cfg: Config::default(),
            docs: Mutex::new(HashMap::new()),
            next_conn: AtomicU64::new(1),
            refused: Mutex::new(Vec::new()),
        });
        tokio::spawn(Room::new(core, MAX_UPLOAD).run(rx, state, "doc".into()));
        let mut a = Page::join(&room, 1);
        let mut b = Page::join(&room, 2);
        b.submit(&room, 0, len, 1);
        a.submit(&room, 0, len, LARGE_SUBMIT);
        assert_eq!(a.got().await, ["welcome", "batch", "stale"]);
        assert_eq!(b.got().await, ["welcome", "batch"]);
        b.submit(&room, 1, len + 1, 1);
        assert!(b.got().await.is_empty(), "b waits for a's turn to end");
        (room, a, b, len)
    }

    #[tokio::test(start_paused = true)]
    async fn parts_that_never_end_do_not_keep_the_others_waiting_for_ever() {
        let (room, a, mut b, _) = turn_for_a().await;
        // One part every 50 seconds, each of which says that more will come.
        let mut waited = Duration::ZERO;
        let mut answered = None;
        while waited < Duration::from_secs(3600) && answered.is_none() {
            room.send(DocCmd::Uploading { conn: a.conn }).ok().unwrap();
            assert!(b.got().await.is_empty());
            advance(Duration::from_secs(50)).await;
            waited += Duration::from_secs(50);
            if !b.got().await.is_empty() {
                answered = Some(waited);
            }
        }
        let answered = answered.expect("b's submit is answered within the hour");
        assert!(answered <= MAX_UPLOAD + MAX_TURN, "after {answered:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_turn_that_ran_out_is_not_followed_by_the_next_at_once() {
        let (room, mut a, mut b, len) = turn_for_a().await;
        advance(TURN + Duration::from_secs(1)).await;
        assert_eq!(b.got().await, ["batch"], "the turn ran out and b's landed");
        // The same again: a large submit from a version long gone.
        a.submit(&room, 0, len, LARGE_SUBMIT);
        assert!(a.got().await.contains(&"stale".to_string()));
        b.submit(&room, 2, len + 2, 1);
        assert_eq!(b.got().await, ["batch"], "b is not held up a second time");
        // Once the others had as long as they waited, it may have one again.
        advance(TURN * 2).await;
        a.submit(&room, 0, len, LARGE_SUBMIT);
        assert!(a.got().await.contains(&"stale".to_string()));
        b.submit(&room, 3, len + 3, 1);
        assert!(b.got().await.is_empty(), "b waits for a's turn to end");
    }
}
