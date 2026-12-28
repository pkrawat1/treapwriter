//! JSON wire protocol between browser (or test) clients and the server.
//!
//! One WebSocket carries one document session. Every message is a JSON text
//! frame with a `type` field. Positions are UTF-16 flat positions, the same
//! units `TpwEditor` uses, and steps use treapwriter-core's serde wire format, so
//! a `collabSendable().batch.changes` array from the browser parses directly.
//!
//! Client to server:
//! - `join {doc, client, author, name?, color?, epoch?, version?, comments?,
//!   digest?}`: `client` is a per-page id that survives reconnects; `epoch` +
//!   `version` describe the state the client already holds, and `comments` the
//!   last comment `seq` it saw, so a reconnect only catches up. `digest` is
//!   the last one the server sent it (see below).
//! - `submit {version, steps, more?}`: the client's unconfirmed steps over
//!   `version`. Steps that would not fit one frame come in parts, each but the
//!   last with `more: true`; the server takes or refuses them as one batch,
//!   since the steps in between can leave a table half built.
//! - `presence {version, anchor, head, back?}`: a selection in the coordinates
//!   of the confirmed document at `version` (no unconfirmed local steps
//!   included). `back` is there when an end is inside text the server does not
//!   have yet: how far each end, `[anchor, head]`, is before the end of it.
//! - `comment {n, op}`: one comment thread op, which the server keeps and
//!   relays without reading. `n` counts the client's own ops, so it can tell
//!   which of them arrived.
//! - `ping`.
//!
//! Server to client:
//! - `welcome {epoch, version, seed?, batches, comments, peers}`: `seed` is
//!   present when the client must load from scratch (first join, or its epoch
//!   is unknown). A seed with a `checkpoint` loads that instead of its text,
//!   and `batches` go on from the checkpoint's version.
//! - `batch {from, version, own, batch}`: one accepted batch, in log order.
//! - `stale {version, batches}`: the submit lost the race; `batches` are the
//!   ones since the client's version (it may already have them in flight, so
//!   clients skip any batch whose `version` they already reached). A client
//!   that keeps losing it, or whose submit is large, gets the next turn: other
//!   submits wait unanswered until its own arrives or its time runs out.
//!   Parts of a submit put that off, by five minutes in all at most, and a
//!   client that let a turn run out waits as long again for the next.
//! - `comment {seq, client, n, op}`: one comment op, to its sender as well.
//!   Everyone applies them in `seq` order, so two people who set the same
//!   thread's state at once end up with the same one.
//! - `presence {client, author, name, color, version, anchor, head, back?}`.
//! - `rejected {message}`: the submit can never apply, or would leave a
//!   document that cannot be saved; the client keeps a copy of what it has
//!   and reloads.
//! - `leave {client}`, `pong`, `error {message, comment?}`: `comment` is the
//!   `n` of a comment op the server does not take, now or later.
//!
//! What the server does not take from a client, since each would cost the
//! others: a socket from a page of another origin than its own or one it was
//! told to allow (the upgrade is answered 403, see `server::origin_allowed`);
//! a submit whose parts add up to more bytes than `Config::max_submit_bytes`,
//! or a further submit while several of the connection's wait for their
//! answer (`rejected`, and the socket closes); a comment op once the document
//! holds `Config::max_comment_bytes` of them (`error` with its `comment`); a
//! `color` that is not a plain colour (peers get none). A turn ends after
//! `Config::max_upload` however many parts of its submit keep arriving.
//!
//! `welcome`, `batch` and `comment` also carry `digest`, which stands for the
//! whole log up to there. A server that lost the end of its log in a crash
//! keeps its epoch and soon has the same versions again, for other text. The
//! digest in a `join` tells it so, and that client gets a seed.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use treapwriter_core::{AuthorId, Batch, Snapshot, Step};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ClientMsg {
    Join {
        doc: String,
        client: String,
        author: AuthorId,
        #[serde(default)]
        name: String,
        #[serde(default)]
        color: String,
        #[serde(default)]
        epoch: Option<String>,
        #[serde(default)]
        version: Option<u64>,
        #[serde(default)]
        comments: u64,
        #[serde(default)]
        digest: Option<String>,
    },
    Submit {
        version: u64,
        steps: Vec<Step>,
        #[serde(default)]
        more: bool,
    },
    Presence {
        version: u64,
        anchor: u64,
        head: u64,
        #[serde(default)]
        back: Option<[u64; 2]>,
    },
    Comment {
        n: u64,
        op: Value,
    },
    Ping,
}

/// Parse one text frame. Never panics: any malformed input becomes the reply
/// to it. A submit is owed `rejected`, since its sender waits for an answer
/// to it before it sends anything else.
pub fn parse_client_msg(text: &str) -> Result<ClientMsg, Box<ServerMsg>> {
    #[derive(Deserialize)]
    struct Kind {
        r#type: String,
    }
    serde_json::from_str(text).map_err(|e| {
        let message = format!("bad message: {e}");
        Box::new(match serde_json::from_str::<Kind>(text) {
            Ok(k) if k.r#type == "submit" => ServerMsg::Rejected { message },
            _ => ServerMsg::Error { message },
        })
    })
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Seed {
    pub text: String,
    pub author: AuthorId,
    /// A later state of the document, so that a joining client need not
    /// replay every keystroke since `text`. The server sets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint: Option<Checkpoint>,
}

/// The whole document at one version of the log.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Checkpoint {
    pub version: u64,
    /// `Editor::doc_hash` of the document, to check a stored one by.
    pub hash: String,
    pub snapshot: Snapshot,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CommentMsg {
    /// Position in the document's comment log, from 1.
    pub seq: u64,
    pub client: String,
    pub n: u64,
    pub op: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BatchMsg {
    pub from: u64,
    pub version: u64,
    /// The receiver sent it, so its editor holds these steps and only has to
    /// count them as confirmed.
    pub own: bool,
    pub batch: Batch,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PeerPresence {
    pub client: String,
    pub author: AuthorId,
    pub name: String,
    pub color: String,
    pub version: u64,
    pub anchor: u64,
    pub head: u64,
    /// How far before the end of the sender's own text the anchor and the
    /// head are, where they stand for a place inside text it has yet to have
    /// confirmed. The batch that brings that text settles them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub back: Option<[u64; 2]>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ServerMsg {
    Welcome {
        epoch: String,
        version: u64,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        seed: Option<Seed>,
        batches: Vec<BatchMsg>,
        #[serde(default)]
        comments: Vec<CommentMsg>,
        peers: Vec<PeerPresence>,
    },
    Batch(BatchMsg),
    Comment(CommentMsg),
    Stale {
        version: u64,
        batches: Vec<BatchMsg>,
    },
    Presence(PeerPresence),
    Leave {
        client: String,
    },
    Pong,
    /// The submit cannot apply to the document. The client's unconfirmed
    /// steps will never be accepted, so it must reload from the server, and
    /// owes its user a copy of what it had.
    Rejected {
        message: String,
    },
    Error {
        message: String,
    },
}

impl ServerMsg {
    pub fn to_json(&self) -> String {
        // Every field is a plain string/number/bool tree, so this cannot fail.
        serde_json::to_string(self)
            .unwrap_or_else(|_| r#"{"type":"error","message":"encode failed"}"#.into())
    }

    /// The same with the fields of `extra` added.
    pub fn to_json_with(&self, extra: &Value) -> String {
        #[derive(Serialize)]
        struct With<'a> {
            #[serde(flatten)]
            msg: &'a ServerMsg,
            #[serde(flatten)]
            extra: &'a Value,
        }
        serde_json::to_string(&With { msg: self, extra }).unwrap_or_else(|_| self.to_json())
    }
}
