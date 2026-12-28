//! treapwriter-pm-bridge: shadow-authority bridge that ingests ProseMirror
//! document/step JSON into a treapwriter-core document, with per-author
//! attribution and a divergence verifier — without changing the existing
//! Tiptap/ProseMirror editor or collab flow.
//!
//! See `docs/superpowers/specs/2026-07-30-pm-bridge-design.md` for the full
//! design and `docs/superpowers/plans/2026-07-30-pm-bridge.md` for the task
//! breakdown. This crate is additive: it depends on `treapwriter-core` but is
//! never depended on by it.
//!
//! v1 scope landed so far (Tasks 1-5 of the plan): schema mapping, the
//! importer (PM doc JSON -> shadow treapwriter doc), the divergence verifier,
//! the PM<->flat position map, native ingestion of `replace`/`addMark`/
//! `removeMark` steps, the single-block `setBlockType` fast path for
//! `replaceAround`, and the `resync` fallback for anything else.

pub mod import;
pub mod posmap;
pub mod resync;
pub mod schema_map;
pub mod steps;
pub mod verify;

pub use import::{import_doc, Bridge, BridgeError, ContainerRun, ImportReport};
pub use posmap::PosMap;
pub use resync::resync;
pub use schema_map::{classify_node, map_mark, NodeCategory, Rekind, PLACEHOLDER};
pub use steps::{apply_step, StepOutcome};
pub use verify::{verify, Divergence};
