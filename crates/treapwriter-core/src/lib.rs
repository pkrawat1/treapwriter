//! treapwriter-core: document model for the treapwriter editor.
//!
//! Pure Rust, no WASM deps. Layers (each independently testable):
//!
//! - [`text`] — `Doc`, a ropey wrapper with a UTF-16 addressed API.
//! - [`change`] — `ChangeSet`, sorted sections over the old doc; the OT heart.
//! - [`authorship`] — `AuthorTree`, a size-augmented treap of authored pieces.
//! - [`names`]: names for deleted text, so that it comes back once.
//! - [`dead`]: where each deleted text was beside the others.
//! - `past`: what the document was, to find it again when the same edits stand.
//! - `presses`: the undos and redos in it, by the steps they are about.
//! - `typed`: text typed key by key, as the steps of one insertion.
//! - [`history`] — undo/redo of local changes, mapped through later edits.
//! - [`collab`] — central-authority rebasing client + server.
//! - [`editor`] — the `Editor` façade tying it all together.
//!
//! **All public positions and lengths are UTF-16 code units.** Only `Doc`
//! converts to/from ropey char indices.

pub mod authorship;
pub mod block;
pub mod block_tree;
pub mod change;
pub mod collab;
pub mod dead;
pub mod editor;
pub mod feed;
pub mod history;
pub mod marks;
mod moves;
pub mod names;
mod passing;
mod past;
mod presses;
pub mod rebase;
pub mod schema;
pub mod step;
mod structure;
pub mod text;
pub mod touched;
mod typed;
pub mod validate;

pub use authorship::{AuthorTree, Deletion, StyledRun};
pub use block::{block_name, BlockKind};
pub use block_tree::{BlockMeta, BlockTree};
pub use change::{Assoc, AuthorId, ChangeSet, Section};
pub use collab::{Batch, CollabClient, CollabServer, Sendable};
pub use editor::{BlockData, Editor, LogEntry, LogKind, TableCell, TableGrid, TableRow};
pub use feed::{Applied, TextChange};
pub use editor::{DocCopy, Snapshot, SnapshotBlock, SnapshotError, SnapshotRun, TokenStyle};
pub use history::{Answer, History};
pub use marks::{MarkAttrs, Marks};
pub use step::Step;
pub use text::Doc;
pub use validate::StepError;
