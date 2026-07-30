//! wordgard-pm-bridge: shadow-authority bridge that ingests ProseMirror
//! document/step JSON into a wordgard-core document, with per-author
//! attribution and a divergence verifier — without changing the existing
//! Tiptap/ProseMirror editor or collab flow.
//!
//! See `docs/superpowers/specs/2026-07-30-pm-bridge-design.md` for the full
//! design and `docs/superpowers/plans/2026-07-30-pm-bridge.md` for the task
//! breakdown. This crate is additive: it depends on `wordgard-core` but is
//! never depended on by it.
//!
//! v1 scope landed so far (Task 1 of the plan): schema mapping only — PM
//! node/mark type names to wordgard-core's flat block/mark model. The
//! importer, position map, native step ingestion, and resync flow land in
//! later tasks.

pub mod schema_map;

pub use schema_map::{classify_node, map_mark, NodeCategory, Rekind, PLACEHOLDER};
