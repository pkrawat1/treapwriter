//! WebSocket collaboration server for wordgard-rust.
//!
//! Hosts documents by id, each behind wordgard-core's `CollabServer`, speaks
//! the JSON protocol in [`protocol`], optionally persists every accepted batch
//! to an append-only log ([`store`]), and serves the static web demo.

pub mod doc;
pub mod protocol;
pub mod server;
pub mod store;

pub use server::{router, serve, Config, DEFAULT_SEED};
