//! WASM bindings for wordgard-rust.
//!
//! Thin façade over `wordgard-core` implementing the frozen JS API from the
//! design spec (§5). All positions/lengths are UTF-16 code units. Composite
//! payloads cross the boundary as a single `serde_wasm_bindgen` value.
//! `ChangeSet`/`Batch` payloads are opaque to JS — serialized with core's own
//! serde format and only ever handed back unmodified.

use serde::Serialize;
use wasm_bindgen::prelude::*;
use wordgard_core::{AuthorId, Batch, Editor};

// Wire structs pin the JS-facing field names (camelCase) independently of
// core's internal serde naming.
#[derive(Serialize)]
struct WireBlock {
    kind: u8,
    text: String,
    spans: Vec<(u32, AuthorId, u8)>,
    depth: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireLogEntry {
    author: AuthorId,
    time_ms: f64,
    from: u32,
    ins_len: u32,
    del_len: u32,
    preview: String,
    kind: &'static str,
}

#[derive(Serialize)]
struct WireDeletion {
    pos: u32,
    text: String,
    author: AuthorId,
}

#[derive(Serialize)]
struct WireSendable {
    version: f64,
    batch: Batch,
}

fn to_js<T: Serialize>(value: &T) -> Result<JsValue, JsError> {
    serde_wasm_bindgen::to_value(value).map_err(|e| JsError::new(&e.to_string()))
}

fn from_js<T: serde::de::DeserializeOwned>(value: JsValue) -> Result<T, JsError> {
    serde_wasm_bindgen::from_value(value).map_err(|e| JsError::new(&e.to_string()))
}

// `len` mirrors the frozen JS API; an `isEmpty` companion isn't part of it.
#[allow(clippy::len_without_is_empty)]
#[wasm_bindgen]
pub struct WgEditor {
    inner: Editor,
}

#[wasm_bindgen]
impl WgEditor {
    #[wasm_bindgen(constructor)]
    pub fn new() -> WgEditor {
        console_error_panic_hook::set_once();
        WgEditor { inner: Editor::new() }
    }

    pub fn load(&mut self, text: &str, author: AuthorId) {
        self.inner.load(text, author);
    }

    /// `marks`: omitted/negative = inherit from the character left of the
    /// insertion point; >= 0 = exact mark bits for the inserted text.
    #[wasm_bindgen(js_name = applyEdit)]
    pub fn apply_edit(
        &mut self,
        from: u32,
        to: u32,
        text: &str,
        author: AuthorId,
        time_ms: f64,
        marks: Option<i32>,
    ) -> u32 {
        let m = marks.and_then(|m| if m < 0 { None } else { Some(m as u8) });
        self.inner.apply_edit(from as usize, to as usize, text, author, time_ms, m) as u32
    }

    /// Set/clear one mark bit over `[from, to)`.
    #[wasm_bindgen(js_name = toggleMark)]
    pub fn toggle_mark(&mut self, from: u32, to: u32, mark: u8, on: bool, author: AuthorId, time_ms: f64) {
        self.inner.toggle_mark(from as usize, to as usize, mark, on, author, time_ms);
    }

    #[wasm_bindgen(js_name = marksAt)]
    pub fn marks_at(&self, pos: u32) -> u8 {
        self.inner.marks_at(pos as usize)
    }

    /// Start a transaction: steps recorded by `applyEdit`/`toggleMark`/
    /// `setBlockKind`/`insertTable` calls until the matching `endUndoGroup()`
    /// coalesce into one undo/redo unit. Nestable.
    #[wasm_bindgen(js_name = beginUndoGroup)]
    pub fn begin_undo_group(&mut self) {
        self.inner.begin_undo_group();
    }

    /// Close the transaction opened by `beginUndoGroup()`.
    #[wasm_bindgen(js_name = endUndoGroup)]
    pub fn end_undo_group(&mut self) {
        self.inner.end_undo_group();
    }

    /// Merge consecutive adjacent typing (or deleting) by one author into
    /// one undo entry while each `applyEdit` follows the last within `ms`
    /// (by its `timeMs`). 0, the default, keeps one entry per call.
    #[wasm_bindgen(js_name = setUndoCoalesceMs)]
    pub fn set_undo_coalesce_ms(&mut self, ms: f64) {
        self.inner.set_undo_coalesce_ms(ms);
    }

    /// Keep at most `limit` undo presses, dropping the oldest; 0 keeps all.
    /// The core defaults to 500.
    #[wasm_bindgen(js_name = setUndoLimit)]
    pub fn set_undo_limit(&mut self, limit: u32) {
        self.inner.set_undo_limit(limit as usize);
    }

    /// Caret position after the undo, or -1 if there was nothing to undo.
    pub fn undo(&mut self) -> f64 {
        self.inner.undo().map_or(-1.0, |p| p as f64)
    }

    pub fn redo(&mut self) -> f64 {
        self.inner.redo().map_or(-1.0, |p| p as f64)
    }

    pub fn len(&self) -> u32 {
        self.inner.len() as u32
    }

    #[wasm_bindgen(js_name = blockCount)]
    pub fn block_count(&self) -> u32 {
        self.inner.block_count() as u32
    }

    /// Block kind of `index` (clamped).
    #[wasm_bindgen(js_name = blockKind)]
    pub fn block_kind(&self, index: u32) -> u8 {
        self.inner.block_kind(index as usize)
    }

    /// Index of the block containing content position `pos`.
    #[wasm_bindgen(js_name = blockAt)]
    pub fn block_at(&self, pos: u32) -> u32 {
        self.inner.block_at(pos as usize) as u32
    }

    /// Blocks in `[from_idx, to_idx)` as `[{ kind, text, spans: [[len, author, marks], …] }, …]`.
    /// Sentinels are stripped — `text` is safe to render as-is.
    #[wasm_bindgen(js_name = blocks)]
    pub fn blocks(&self, from_idx: u32, to_idx: u32) -> Result<JsValue, JsError> {
        let blocks: Vec<WireBlock> = self
            .inner
            .blocks(from_idx as usize, to_idx as usize)
            .into_iter()
            .map(|b| WireBlock {
                kind: b.kind,
                text: b.text,
                spans: b.spans,
                depth: b.depth as u32,
            })
            .collect();
        to_js(&blocks)
    }

    /// Insert a balanced `rows` x `cols` table at `pos`. Returns the new doc length.
    #[wasm_bindgen(js_name = insertTable)]
    pub fn insert_table(&mut self, pos: u32, rows: u32, cols: u32, author: AuthorId, time_ms: f64) -> u32 {
        self.inner
            .insert_table(pos as usize, rows as usize, cols as usize, author, time_ms) as u32
    }

    /// Set the block kind for every block touched by content range `[from, to)`,
    /// attributed to `author`.
    #[wasm_bindgen(js_name = setBlockKind)]
    pub fn set_block_kind(&mut self, from: u32, to: u32, kind: u8, author: AuthorId, time_ms: f64) {
        self.inner.set_block_kind(from as usize, to as usize, kind, author, time_ms);
    }

    /// Raw text over `[from, to)`, sentinel characters included — internal use
    /// only. Prefer `textContent` for anything crossing the wire to a UI.
    pub fn text(&self, from: u32, to: u32) -> String {
        self.inner.text(from as usize, to as usize)
    }

    /// Text over `[from, to)` with block sentinels stripped — safe to render.
    #[wasm_bindgen(js_name = textContent)]
    pub fn text_content(&self, from: u32, to: u32) -> String {
        self.inner.text_content(from as usize, to as usize)
    }

    /// Deterministic hash of text + live authorship runs (convergence checks).
    #[wasm_bindgen(js_name = docHash)]
    pub fn doc_hash(&self) -> String {
        format!("{:016x}", self.inner.doc_hash())
    }

    #[wasm_bindgen(js_name = collabVersion)]
    pub fn collab_version(&self) -> f64 {
        self.inner.collab_version() as f64
    }

    /// Anchor a freshly loaded snapshot at the authority's `version` (late join).
    #[wasm_bindgen(js_name = collabJoin)]
    pub fn collab_join(&mut self, version: f64) {
        self.inner.collab_join(version as u64);
    }

    /// `{ version, batch }` with the unconfirmed local changes, or null/undefined
    /// when there is nothing to send.
    #[wasm_bindgen(js_name = collabSendable)]
    pub fn collab_sendable(&self) -> Result<JsValue, JsError> {
        match self.inner.collab_sendable() {
            None => Ok(JsValue::NULL),
            Some(s) => to_js(&WireSendable { version: s.version as f64, batch: s.batch }),
        }
    }

    /// Apply a batch from the authority. `own` marks the client's own batch
    /// coming back (confirmation). `positions` (e.g. selection anchor/head)
    /// are mapped through whatever got applied and returned.
    #[wasm_bindgen(js_name = collabReceive)]
    pub fn collab_receive(&mut self, batch: JsValue, own: bool, positions: Vec<u32>) -> Result<Vec<u32>, JsError> {
        let batch: Batch = from_js(batch)?;
        let pos: Vec<usize> = positions.iter().map(|&p| p as usize).collect();
        let mapped = self.inner.collab_receive(batch, own, &pos);
        Ok(mapped.into_iter().map(|p| p as u32).collect())
    }

    /// `[first, oldLen, newLen]`: the last `collabReceive` turned blocks
    /// `[first, first + oldLen)` into `[first, first + newLen)`. `null` before
    /// any receive or once a local change, undo or load came after it.
    #[wasm_bindgen(js_name = lastBlockSplice)]
    pub fn last_block_splice(&self) -> Result<JsValue, JsError> {
        match self.inner.last_block_splice() {
            None => Ok(JsValue::NULL),
            Some((first, old_len, new_len)) => to_js(&[first as u32, old_len as u32, new_len as u32]),
        }
    }

    /// Most recent steps, newest first.
    #[wasm_bindgen(js_name = changeLog)]
    pub fn change_log(&self, max: u32) -> Result<JsValue, JsError> {
        let entries: Vec<WireLogEntry> = self
            .inner
            .change_log(max as usize)
            .into_iter()
            .map(|e| WireLogEntry {
                author: e.author,
                time_ms: e.time_ms,
                from: e.from as u32,
                ins_len: e.ins_len as u32,
                del_len: e.del_len as u32,
                preview: e.preview,
                kind: match e.kind {
                    wordgard_core::LogKind::Edit => "edit",
                    wordgard_core::LogKind::Mark => "mark",
                    wordgard_core::LogKind::Block => "block",
                },
            })
            .collect();
        to_js(&entries)
    }

    /// Deleted-text tombstones anchored in `[from, to)` (track changes).
    pub fn deletions(&self, from: u32, to: u32) -> Result<JsValue, JsError> {
        let dels: Vec<WireDeletion> = self
            .inner
            .deletions(from as usize, to as usize)
            .into_iter()
            .map(|d| WireDeletion { pos: d.pos as u32, text: d.text, author: d.author })
            .collect();
        to_js(&dels)
    }
}

impl Default for WgEditor {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
pub struct WgServer {
    inner: wordgard_core::CollabServer,
}

#[wasm_bindgen]
impl WgServer {
    #[wasm_bindgen(constructor)]
    pub fn new() -> WgServer {
        console_error_panic_hook::set_once();
        WgServer { inner: wordgard_core::CollabServer::new() }
    }

    /// Accepts the batch iff `version` matches the server's; returns the new
    /// version, or -1 when the client is stale and must catch up first.
    #[wasm_bindgen(js_name = tryReceive)]
    pub fn try_receive(&mut self, version: f64, batch: JsValue) -> Result<f64, JsError> {
        let batch: Batch = from_js(batch)?;
        match self.inner.try_receive(version as u64, batch) {
            Ok(v) => Ok(v as f64),
            Err(_) => Ok(-1.0),
        }
    }

    /// Whole batches accepted after `version`, oldest first.
    #[wasm_bindgen(js_name = changesSince)]
    pub fn changes_since(&self, version: f64) -> Result<JsValue, JsError> {
        to_js(&self.inner.changes_since(version as u64))
    }

    pub fn version(&self) -> f64 {
        self.inner.version() as f64
    }
}

impl Default for WgServer {
    fn default() -> Self {
        Self::new()
    }
}
