//! JSON wire protocol between browser (or test) clients and the server.
//!
//! One WebSocket carries one document session. Every message is a JSON text
//! frame with a `type` field. Positions are UTF-16 flat positions, the same
//! units `WgEditor` uses, and steps use wordgard-core's serde wire format, so
//! a `collabSendable().batch.changes` array from the browser parses directly.
//!
//! Client to server:
//! - `join {doc, client, author, name?, color?, epoch?, version?}`: `client`
//!   is a per-page id that survives reconnects; `epoch` + `version` describe
//!   the state the client already holds, so a reconnect only catches up.
//! - `submit {version, steps, more?}`: the client's unconfirmed steps over
//!   `version`. Steps that would not fit one frame come in parts, each but the
//!   last with `more: true`; the server takes or refuses them as one batch,
//!   since the steps in between can leave a table half built.
//! - `presence {version, anchor, head}`: a selection in the coordinates of the
//!   confirmed document at `version` (no unconfirmed local steps included).
//! - `ping`.
//!
//! Server to client:
//! - `welcome {epoch, version, seed?, batches, peers}`: `seed` is present when
//!   the client must load from scratch (first join, or its epoch is unknown).
//! - `batch {from, version, own, batch}`: one accepted batch, in log order.
//! - `stale {version, batches}`: the submit lost the race; `batches` are the
//!   ones since the client's version (it may already have them in flight, so
//!   clients skip any batch whose `version` they already reached).
//! - `presence {client, author, name, color, version, anchor, head}`.
//! - `rejected {message}`: the submit can never apply; the client reloads.
//! - `leave {client}`, `pong`, `error {message}`.

use serde::{Deserialize, Serialize};
use wordgard_core::{AuthorId, Batch, Step};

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
    },
    Ping,
}

/// Parse one text frame. Never panics: any malformed input becomes `Err`.
pub fn parse_client_msg(text: &str) -> Result<ClientMsg, String> {
    serde_json::from_str(text).map_err(|e| format!("bad message: {e}"))
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Seed {
    pub text: String,
    pub author: AuthorId,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BatchMsg {
    pub from: u64,
    pub version: u64,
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
        peers: Vec<PeerPresence>,
    },
    Batch(BatchMsg),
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
    /// steps will never be accepted, so it must reload from the server.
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
}
