//! wordgard-core: document model for the wordgard-rust editor.
//!
//! Pure Rust, no WASM deps. Layers (each independently testable):
//!
//! - [`text`] — `Doc`, a ropey wrapper with a UTF-16 addressed API.
//! - [`change`] — `ChangeSet`, sorted sections over the old doc; the OT heart.
//! - [`authorship`] — `AuthorTree`, a size-augmented treap of authored pieces.
//! - [`history`] — undo/redo of local changes, mapped through later edits.
//! - [`collab`] — central-authority rebasing client + server.
//! - [`editor`] — the `Editor` façade tying it all together.
//!
//! **All public positions and lengths are UTF-16 code units.** Only `Doc`
//! converts to/from ropey char indices.

pub mod change;
pub mod text;

pub use change::{Assoc, AuthorId, ChangeSet, Section};
pub use text::Doc;
