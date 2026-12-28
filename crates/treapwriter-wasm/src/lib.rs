//! WASM bindings for treapwriter.
//!
//! Thin façade over `treapwriter-core` implementing the frozen JS API from the
//! design spec (§5). All positions/lengths are UTF-16 code units. Composite
//! payloads cross the boundary as a single `serde_wasm_bindgen` value.
//! `ChangeSet`/`Batch` payloads are opaque to JS — serialized with core's own
//! serde format and only ever handed back unmodified.

use std::collections::BTreeMap;

use serde::ser::SerializeTuple;
use serde::{Serialize, Serializer};
use wasm_bindgen::prelude::*;
use treapwriter_core::{block, marks, Assoc};
use treapwriter_core::{AuthorId, Batch, Editor, MarkAttrs, Marks};

// Types for what crosses as a plain object, which wasm-bindgen would call
// `any`. web/index.d.ts builds on them.
#[wasm_bindgen(typescript_custom_section)]
const TYPES: &str = r#"
/** Valued marks or block attributes. Keys starting with `x-` are the host's. */
export type Attrs = Record<string, string>;

/** A run of equally formatted text: its length, author and mark bits, plus its valued marks when it has any. */
export type Span = [len: number, author: number, marks: number, attrs?: Attrs];

/** One entry of the flat block list. An entry deeper than the one before it is inside that one. */
export interface Block {
  /** 0 paragraph, 1 to 6 heading, 7 quote, 8 code, 9 bullet, 10 ordered, 11 table, 12 row, 13 cell, 14 task. */
  kind: number;
  text: string;
  spans: Span[];
  depth: number;
  /** Where the block's text starts. */
  pos: number;
  attrs: Attrs;
}

/** What `toJSON` writes: format version 1. */
export interface Snapshot {
  v: 1;
  blocks: SnapshotBlock[];
}

export interface SnapshotBlock {
  kind: number;
  depth: number;
  attrs?: Attrs;
  runs?: SnapshotRun[];
  /** The parent's text between this block and its next child or its end. */
  tail?: SnapshotRun[];
  /** Formatting of the block's own ends, when it has any. */
  open?: SnapshotStyle;
  close?: SnapshotStyle;
}

export interface SnapshotStyle {
  marks?: number;
  attrs?: Attrs;
  author: number;
}

export interface SnapshotRun extends SnapshotStyle {
  text: string;
}

/** `delLen` units at `from` became `insLen` units, over the text as the change before it left it. */
export interface TextChange {
  from: number;
  delLen: number;
  insLen: number;
}

export interface Applied {
  seq: number;
  remote: boolean;
  changes: TextChange[];
}

/** Steps on their way to or from the authority. Hand it on unchanged. */
export interface Batch {
  author: number;
  changes: unknown[];
}

export interface Sendable {
  version: number;
  batch: Batch;
}

/** A suggestion accepted or rejected. */
export interface Answer {
  suggestion: string;
  accept: boolean;
}

export interface LogEntry {
  author: number;
  timeMs: number;
  from: number;
  insLen: number;
  delLen: number;
  preview: string;
  kind: 'edit' | 'mark' | 'block';
}

export interface Deletion {
  pos: number;
  text: string;
  author: number;
}

export interface TableCell {
  row: number;
  col: number;
  rowspan: number;
  colspan: number;
  open: number;
  close: number;
  /** Where a caret goes to type in the cell. */
  pos: number;
  index: number;
}

export interface TableGrid {
  open: number;
  close: number;
  index: number;
  width: number;
  attrs: Attrs;
  /** A row's `cells` index the grid's `cells`. */
  rows: { open: number; close: number; cells: number[] }[];
  cells: TableCell[];
}
"#;

// Wire structs pin the JS-facing field names (camelCase) independently of
// core's internal serde naming.
#[derive(Serialize)]
struct WireBlock {
    kind: u8,
    text: String,
    spans: Vec<WireSpan>,
    depth: u32,
    pos: u32,
    attrs: BTreeMap<String, String>,
}

/// `[len, author, marks]`, plus a fourth element, the valued marks object,
/// only when the span has any: spans of plain text keep the three-element
/// shape callers already compare against.
struct WireSpan(u32, AuthorId, u8, MarkAttrs);

impl Serialize for WireSpan {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut t = s.serialize_tuple(if self.3.is_some() { 4 } else { 3 })?;
        t.serialize_element(&self.0)?;
        t.serialize_element(&self.1)?;
        t.serialize_element(&self.2)?;
        if let Some(attrs) = &self.3 {
            t.serialize_element(&**attrs)?;
        }
        t.end()
    }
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
#[serde(rename_all = "camelCase")]
struct WireApplied {
    seq: f64,
    remote: bool,
    changes: Vec<WireTextChange>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireTextChange {
    from: u32,
    del_len: u32,
    ins_len: u32,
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

#[derive(Serialize)]
struct WireAnswer {
    suggestion: String,
    accept: bool,
}

/// The core keeps 16 bits of an author. The rest would be dropped on the way
/// in, and the text be somebody else's.
fn author_id(author: u32) -> Result<AuthorId, JsError> {
    AuthorId::try_from(author)
        .map_err(|_| JsError::new("treapwriter: an author is a whole number from 1 to 65535"))
}

fn sendable_to_js(sendable: Option<treapwriter_core::Sendable>) -> Result<JsValue, JsError> {
    match sendable {
        None => Ok(JsValue::NULL),
        Some(s) => to_js(&WireSendable {
            version: s.version as f64,
            batch: s.batch,
        }),
    }
}

fn to_js<T: Serialize>(value: &T) -> Result<JsValue, JsError> {
    serde_wasm_bindgen::to_value(value).map_err(|e| JsError::new(&e.to_string()))
}

/// [`to_js`] for payloads holding maps, which `serde_wasm_bindgen` would
/// otherwise hand to JS as `Map`s rather than plain objects.
fn to_js_obj<T: Serialize>(value: &T) -> Result<JsValue, JsError> {
    let ser = serde_wasm_bindgen::Serializer::new().serialize_maps_as_objects(true);
    value
        .serialize(&ser)
        .map_err(|e| JsError::new(&e.to_string()))
}

fn from_js<T: serde::de::DeserializeOwned>(value: JsValue) -> Result<T, JsError> {
    serde_wasm_bindgen::from_value(value).map_err(|e| JsError::new(&e.to_string()))
}

// `len` mirrors the frozen JS API; an `isEmpty` companion isn't part of it.
#[allow(clippy::len_without_is_empty)]
#[wasm_bindgen]
pub struct TpwEditor {
    inner: Editor,
}

#[wasm_bindgen]
impl TpwEditor {
    #[wasm_bindgen(constructor)]
    pub fn new() -> TpwEditor {
        console_error_panic_hook::set_once();
        TpwEditor { inner: Editor::new() }
    }

    pub fn load(&mut self, text: &str, author: u32) -> Result<(), JsError> {
        let author = author_id(author)?;
        self.inner.load(text, author);
        Ok(())
    }

    /// Replace `[from, to)` with `text` and return the new document length.
    /// The range is never refused: each end is clamped into the document
    /// and moved off the middle of a surrogate pair, a `to` before `from`
    /// becomes `from`, and a range that takes half of a block boundary is
    /// widened until the blocks balance. An edit that then changes nothing
    /// records nothing; `lastChanges()` says what one did change.
    /// `marks`: omitted/negative = inherit from the character left of the
    /// insertion point; >= 0 = exact mark bits for the inserted text.
    /// `attrs`: omitted/null = inherit valued marks as `markAttrsAt` reports;
    /// an object of string values = exactly those (unknown keys and invalid
    /// values dropped). Throws when `attrs` is neither.
    #[wasm_bindgen(js_name = applyEdit)]
    #[allow(clippy::too_many_arguments)]
    pub fn apply_edit(
        &mut self,
        from: u32,
        to: u32,
        text: &str,
        author: u32,
        time_ms: f64,
        marks: Option<i32>,
        #[wasm_bindgen(unchecked_optional_param_type = "Attrs | null")] attrs: JsValue,
    ) -> Result<u32, JsError> {
        let author = author_id(author)?;
        let m = marks.and_then(|m| if m < 0 { None } else { Some(m as u8) });
        let attrs: Option<BTreeMap<String, String>> = if attrs.is_undefined() || attrs.is_null() {
            None
        } else {
            Some(from_js(attrs)?)
        };
        let len = self.inner.apply_edit_styled(
            from as usize,
            to as usize,
            text,
            author,
            time_ms,
            m,
            attrs.as_ref(),
        );
        Ok(len as u32)
    }

    /// Set (`value` a string) or remove (`value` null) valued inline mark
    /// `key` (link, color, highlight, font, size) over `[from, to)` as one
    /// undo press. Returns false, changing nothing, for an unknown key or
    /// an invalid value; a link with a javascript:, vbscript: or data:
    /// scheme counts as invalid. True otherwise, also when the range
    /// already had the value or is empty once clamped as `applyEdit`
    /// clamps it.
    #[wasm_bindgen(js_name = setMarkAttr)]
    pub fn set_mark_attr(
        &mut self,
        from: u32,
        to: u32,
        key: &str,
        value: Option<String>,
        author: u32,
        time_ms: f64,
    ) -> Result<bool, JsError> {
        let author = author_id(author)?;
        let value = value.as_deref();
        let allowed = marks::attr::known(key) && value.map_or(true, |v| marks::attr::valid(key, v));
        if allowed {
            self.inner
                .set_mark_attr(from as usize, to as usize, key, value, author, time_ms);
        }
        Ok(allowed)
    }

    /// Valued marks text typed at `pos` would take on, as `{ key: value }`.
    /// Like `marksAt`, except a link is reported only strictly inside it.
    #[wasm_bindgen(js_name = markAttrsAt, unchecked_return_type = "Attrs")]
    pub fn mark_attrs_at(&self, pos: u32) -> Result<JsValue, JsError> {
        to_js_obj(&self.inner.mark_attrs_at(pos as usize))
    }

    /// Set/clear one mark bit over `[from, to)`. Returns false, changing
    /// nothing, when `mark` is 0 or has a bit that is no mark; true
    /// otherwise, also when the range already was that way or is empty
    /// once clamped.
    #[wasm_bindgen(js_name = toggleMark)]
    pub fn toggle_mark(&mut self, from: u32, to: u32, mark: u8, on: bool, author: u32, time_ms: f64) -> Result<bool, JsError> {
        let author = author_id(author)?;
        let known = mark != 0 && mark & !Marks::ALL == 0;
        if known {
            self.inner.toggle_mark(from as usize, to as usize, mark, on, author, time_ms);
        }
        Ok(known)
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

    /// Close the transaction as part of the undo step before it.
    #[wasm_bindgen(js_name = endUndoGroupJoined)]
    pub fn end_undo_group_joined(&mut self) {
        self.inner.end_undo_group_joined();
    }

    /// Let typing go on from the text at [from, to), which the last undo
    /// entry put in, so that what is typed at `to` within the time given to
    /// `setUndoCoalesceMs` is undone with it. For a selection replaced in an
    /// undo group of the caller's.
    #[wasm_bindgen(js_name = startTypingRun)]
    pub fn start_typing_run(&mut self, from: u32, to: u32, author: u32, time_ms: f64) -> Result<(), JsError> {
        let author = author_id(author)?;
        self.inner
            .start_typing_run(from as usize, to as usize, author, time_ms);
        Ok(())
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

    /// Blocks in `[from_idx, to_idx)` as `[{ kind, text, spans: [[len, author, marks], …],
    /// depth, pos, attrs }, …]`. A span with valued marks carries them as a
    /// fourth element; `pos` is where the block's text starts; `attrs` is
    /// the block's attribute object. Sentinels are stripped — `text` is
    /// safe to render as-is.
    #[wasm_bindgen(js_name = blocks, unchecked_return_type = "Block[]")]
    pub fn blocks(&self, from_idx: u32, to_idx: u32) -> Result<JsValue, JsError> {
        let blocks: Vec<WireBlock> = self
            .inner
            .blocks(from_idx as usize, to_idx as usize)
            .into_iter()
            .map(|b| WireBlock {
                kind: b.kind,
                text: b.text,
                spans: b
                    .spans
                    .into_iter()
                    .zip(b.span_attrs)
                    .map(|((len, author, marks), attrs)| WireSpan(len, author, marks, attrs))
                    .collect(),
                depth: b.depth as u32,
                pos: b.pos as u32,
                attrs: b.attrs,
            })
            .collect();
        to_js_obj(&blocks)
    }

    /// Insert a balanced `rows` x `cols` table at `pos`. Returns the new doc length.
    /// The table always lands between blocks, at top level or in a cell:
    /// at the start or end of a block's text it goes before or after the
    /// block, in the middle the block is split around it as Enter would,
    /// and among a table's rows or cells it goes after that table.
    /// `spans` merges cells: four numbers for each, its row, its column and
    /// the rows and columns it spans. One that overlaps another before it is
    /// left out.
    #[wasm_bindgen(js_name = insertTable)]
    pub fn insert_table(
        &mut self,
        pos: u32,
        rows: u32,
        cols: u32,
        author: u32,
        time_ms: f64,
        spans: Option<Vec<u32>>,
    ) -> Result<u32, JsError> {
        let author = author_id(author)?;
        let spans: Vec<[usize; 4]> = spans
            .unwrap_or_default()
            .chunks_exact(4)
            .map(|s| [s[0] as usize, s[1] as usize, s[2] as usize, s[3] as usize])
            .collect();
        Ok(self.inner
            .insert_table_spanned(pos as usize, rows as usize, cols as usize, &spans, author, time_ms) as u32)
    }

    /// Insert a top-level paragraph for each line of `text` at the block
    /// boundary at `pos`, without splitting the block before it. Returns where
    /// the text of the first starts.
    #[wasm_bindgen(js_name = insertBlocks)]
    pub fn insert_blocks(&mut self, pos: u32, text: &str, author: u32, time_ms: f64) -> Result<u32, JsError> {
        let author = author_id(author)?;
        Ok(self.inner.insert_blocks(pos as usize, text, author, time_ms) as u32)
    }

    /// Set the block kind for every block touched by content range `[from, to)`,
    /// attributed to `author`. A kind past the last known one (14) changes
    /// nothing, and table, row or cell (11 to 13) sets paragraph: only
    /// `insertTable` and the table ops build those.
    #[wasm_bindgen(js_name = setBlockKind)]
    pub fn set_block_kind(&mut self, from: u32, to: u32, kind: u8, author: u32, time_ms: f64) -> Result<(), JsError> {
        let author = author_id(author)?;
        self.inner.set_block_kind(from as usize, to as usize, kind, author, time_ms);
        Ok(())
    }

    /// Set (`value` a string) or remove (`value` null) block attribute `key`
    /// on every block touched by `[from, to)`, as one undo press. Table,
    /// row and cell containers are skipped; see `setBlockAttrAt`. Keys and
    /// value formats: indent "0".."8", align left|center|right|justify,
    /// checked "true"|"false", lang, colwidths "120,80", colspan, rowspan.
    #[wasm_bindgen(js_name = setBlockAttr)]
    pub fn set_block_attr(
        &mut self,
        from: u32,
        to: u32,
        key: &str,
        value: Option<String>,
        author: u32,
        time_ms: f64,
    ) -> Result<(), JsError> {
        let author = author_id(author)?;
        let value = value.as_deref();
        self.inner
            .set_block_attr(from as usize, to as usize, key, value, author, time_ms);
        Ok(())
    }

    /// `setBlockAttr` on the single block at flat `index`, containers
    /// included: table geometry (colwidths, colspan, rowspan) lives there.
    /// Returns false, changing nothing, for an unknown key, an invalid
    /// value or an `index` past the last block; true otherwise, also when
    /// the block already had the value.
    #[wasm_bindgen(js_name = setBlockAttrAt)]
    pub fn set_block_attr_at(
        &mut self,
        index: u32,
        key: &str,
        value: Option<String>,
        author: u32,
        time_ms: f64,
    ) -> Result<bool, JsError> {
        let author = author_id(author)?;
        let value = value.as_deref();
        let allowed = block::attr::known(key)
            && value.map_or(true, |v| block::attr::valid(key, v))
            && (index as usize) < self.inner.block_count();
        if allowed {
            self.inner
                .set_block_attr_at(index as usize, key, value, author, time_ms);
        }
        Ok(allowed)
    }

    /// What a Word file has around its text (its headers, footers and
    /// sections, as JSON), `undefined` for none. It stays with the document
    /// whichever block goes, and `blocks` and `blockAttrs` do not tell it.
    pub fn page(&self) -> Option<String> {
        self.inner.page().map(str::to_string)
    }

    /// The page setup of the document, as `{ key: value }` of its `x-tpw-page-`
    /// attributes. It stays with the document as `page` does, and is set as an
    /// attribute of block 0.
    #[wasm_bindgen(js_name = pageSetup, unchecked_return_type = "Attrs")]
    pub fn page_setup(&self) -> Result<JsValue, JsError> {
        let setup: std::collections::BTreeMap<_, _> = self.inner.page_setup().into_iter().collect();
        to_js_obj(&setup)
    }

    /// Give the document another `page`. With `null` it has none, and no page
    /// setup, as when another document takes the place of this one.
    #[wasm_bindgen(js_name = setPage)]
    pub fn set_page(&mut self, page: Option<String>, author: u32, time_ms: f64) -> Result<(), JsError> {
        let author = author_id(author)?;
        self.inner.set_page(page.as_deref(), author, time_ms);
        Ok(())
    }

    /// Put the page and its setup back if the block they were on is gone. For a host to call
    /// after each edit of the user's; it makes no undo step.
    #[wasm_bindgen(js_name = keepPage)]
    pub fn keep_page(&mut self, author: u32, time_ms: f64) -> Result<(), JsError> {
        let author = author_id(author)?;
        self.inner.keep_page(author, time_ms);
        Ok(())
    }

    /// Attributes of the block at flat `index`, as `{ key: value }`.
    #[wasm_bindgen(js_name = blockAttrs, unchecked_return_type = "Attrs")]
    pub fn block_attrs(&self, index: u32) -> Result<JsValue, JsError> {
        to_js_obj(&self.inner.block_attrs(index as usize))
    }

    /// The lists as they stand right before the top-level block at flat
    /// `index`, as `[kind, number, …]` by indent level: the list open there,
    /// 0 where none is, and the number of its last ordered item. For numbering
    /// a list drawn from the middle. `resume` has a bit for every other level
    /// whose number is wanted (see `Editor::lists_before`).
    #[wasm_bindgen(js_name = listsBefore)]
    pub fn lists_before(&self, index: u32, resume: Option<u16>) -> Vec<u32> {
        let lists = self
            .inner
            .lists_before(index as usize, resume.unwrap_or(0));
        lists
            .into_iter()
            .flat_map(|(kind, number)| [u32::from(kind), number as u32])
            .collect()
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

    /// Whether a server has this document too: `collabJoin` was called since
    /// the last load, or changes were sent or received.
    #[wasm_bindgen(js_name = collabJoined)]
    pub fn collab_joined(&self) -> bool {
        self.inner.collab_joined()
    }

    /// Say that nobody else edits this document, so that a long session does
    /// not keep every change for a server to ask for. `collabSendable`,
    /// `collabReceive` and `collabJoin` take it back, and so does a load. Once changes are gone,
    /// `collabSendable` throws.
    #[wasm_bindgen(js_name = setAlone)]
    pub fn set_alone(&mut self, alone: bool) {
        self.inner.set_alone(alone);
    }

    /// `{ version, batch }` with the unconfirmed local changes, or null
    /// when there is nothing to send. Call it only to send them: undoing a
    /// change this has returned makes a second change, while one it has not
    /// is taken off the list.
    #[wasm_bindgen(js_name = collabSendable, unchecked_return_type = "Sendable | null")]
    pub fn collab_sendable(&self) -> Result<JsValue, JsError> {
        if self.inner.has_let_go() {
            return Err(JsError::new(
                "this editor was for one person, and changes are gone that a session needs; make a TpwEditor for the session, or load the document again",
            ));
        }
        sendable_to_js(self.inner.collab_sendable())
    }

    /// What `collabSendable` would return, for showing it.
    #[wasm_bindgen(js_name = collabPending, unchecked_return_type = "Sendable | null")]
    pub fn collab_pending(&self) -> Result<JsValue, JsError> {
        sendable_to_js(self.inner.collab_pending())
    }

    /// How many changes that has, for a page that asks at every key: after a
    /// long time offline all of them are a lot to hand over.
    #[wasm_bindgen(js_name = collabPendingCount)]
    pub fn collab_pending_count(&self) -> usize {
        self.inner.collab_pending_count()
    }

    /// The raw text the authority has: `text` without the edits it has not
    /// confirmed.
    #[wasm_bindgen(js_name = collabBaseText)]
    pub fn collab_base_text(&self) -> String {
        self.inner.collab_base_text()
    }

    /// Say that the open undo group accepts or rejects the suggestion with
    /// this id. When a peer's opposite answer reaches the authority first,
    /// `collabReceive` takes the group back, undo entry and all, so that one
    /// of the two answers stands instead of half of each.
    #[wasm_bindgen(js_name = noteAnswer)]
    pub fn note_answer(&mut self, suggestion: &str, accept: bool) {
        self.inner.note_answer(suggestion, accept);
    }

    /// Notes that the open undo group is meant once, like going back to a
    /// version. When a peer's batch that begins with the same steps reaches
    /// the authority first, `collabReceive` takes those for this client's and
    /// the edit for the peer's to undo, instead of putting in a second time
    /// what both put in. Text that has no author of its own counts as
    /// different, as each would be its author.
    #[wasm_bindgen(js_name = noteOnce)]
    pub fn note_once(&mut self) {
        self.inner.note_once();
    }

    /// The authors of the peers whose batch, since the last call, took the
    /// place of an edit that was meant once (see `noteOnce`): the edit is
    /// theirs to undo.
    #[wasm_bindgen(js_name = takeGivenUp)]
    pub fn take_given_up(&mut self) -> Vec<u32> {
        let by = self.inner.take_given_up().into_iter();
        by.map(u32::from).collect()
    }

    /// The answers taken back since the last call that no peer had given:
    /// they shared an undo group with one that had to go. Give them again.
    #[wasm_bindgen(js_name = takeUnanswered, unchecked_return_type = "Answer[]")]
    pub fn take_unanswered(&mut self) -> Result<JsValue, JsError> {
        let left = self.inner.take_unanswered().into_iter();
        let left: Vec<WireAnswer> = left
            .map(|a| WireAnswer {
                suggestion: a.suggestion,
                accept: a.accept,
            })
            .collect();
        to_js(&left)
    }

    /// Apply a batch from the authority. `own` marks the client's own batch
    /// coming back (confirmation). `positions` (e.g. selection anchor/head)
    /// are mapped through whatever got applied and returned. Throws, changing
    /// nothing, when a remote batch is malformed (a range past the end, a
    /// split character, a kind or attribute value the editor refuses).
    #[wasm_bindgen(js_name = collabReceive)]
    pub fn collab_receive(
        &mut self,
        #[wasm_bindgen(unchecked_param_type = "Batch")] batch: JsValue,
        own: bool,
        positions: Vec<u32>,
    ) -> Result<Vec<u32>, JsError> {
        let batch: Batch = from_js(batch)?;
        let pos: Vec<usize> = positions.iter().map(|&p| p as usize).collect();
        let mapped = self
            .inner
            .try_collab_receive(batch, own, &pos)
            .map_err(|e| JsError::new(&e.to_string()))?;
        Ok(mapped.into_iter().map(|p| p as u32).collect())
    }

    /// `[first, oldLen, newLen]`: the last `collabReceive` turned blocks
    /// `[first, first + oldLen)` into `[first, first + newLen)`. `null` before
    /// any receive or once a local change, undo or load came after it.
    #[wasm_bindgen(js_name = lastBlockSplice, unchecked_return_type = "[first: number, oldLen: number, newLen: number] | null")]
    pub fn last_block_splice(&self) -> Result<JsValue, JsError> {
        match self.inner.last_block_splice() {
            None => Ok(JsValue::NULL),
            Some((first, old_len, new_len)) => to_js(&[first as u32, old_len as u32, new_len as u32]),
        }
    }

    /// `[seq, from, oldLen, newLen]`: text `[from, from + oldLen)` became
    /// `[from, from + newLen)` since the call that returned `seq`, by any
    /// mix of edits, undo and remote batches, and no other text or valued
    /// mark changed. `[seq]` alone when that is not known (`seq` is 0, too
    /// old, or from before a load), so the caller reads the whole document.
    #[wasm_bindgen(js_name = touchedSince)]
    pub fn touched_since(&self, seq: f64) -> Vec<f64> {
        let (now, splice) = self.inner.touched_since(seq as u64);
        let mut out = vec![now as f64];
        if let Some((from, old_len, new_len)) = splice {
            out.extend([from as f64, old_len as f64, new_len as f64]);
        }
        out
    }

    /// Most recent steps, newest first.
    #[wasm_bindgen(js_name = changeLog, unchecked_return_type = "LogEntry[]")]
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
                    treapwriter_core::LogKind::Edit => "edit",
                    treapwriter_core::LogKind::Mark => "mark",
                    treapwriter_core::LogKind::Block => "block",
                },
            })
            .collect();
        to_js(&entries)
    }

    /// Deleted-text tombstones anchored in `[from, to)` (track changes).
    #[wasm_bindgen(unchecked_return_type = "Deletion[]")]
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

impl Default for TpwEditor {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
pub struct TpwServer {
    inner: treapwriter_core::CollabServer,
}

#[wasm_bindgen]
impl TpwServer {
    #[wasm_bindgen(constructor)]
    pub fn new() -> TpwServer {
        console_error_panic_hook::set_once();
        TpwServer { inner: treapwriter_core::CollabServer::new() }
    }

    /// Accepts the batch iff `version` matches the server's; returns the new
    /// version, or -1 when the client is stale and must catch up first.
    /// Throws, keeping the log as it was, for a batch no editor would make
    /// whatever the document: an unknown block kind or mark, a malformed
    /// attribute, an insert nesting blocks past the depth limit. This
    /// server holds only the log, so what depends on the document (ranges,
    /// deleted text, nesting in context, a row outside a table) is left to
    /// each editor's `collabReceive`.
    #[wasm_bindgen(js_name = tryReceive)]
    pub fn try_receive(
        &mut self,
        version: f64,
        #[wasm_bindgen(unchecked_param_type = "Batch")] batch: JsValue,
    ) -> Result<f64, JsError> {
        let batch: Batch = from_js(batch)?;
        treapwriter_core::validate::validate_shape(&batch.changes)
            .map_err(|e| JsError::new(&e.to_string()))?;
        match self.inner.try_receive(version as u64, batch) {
            Ok(v) => Ok(v as f64),
            Err(_) => Ok(-1.0),
        }
    }

    /// Whole batches accepted after `version`, oldest first.
    #[wasm_bindgen(js_name = changesSince, unchecked_return_type = "Batch[]")]
    pub fn changes_since(&self, version: f64) -> Result<JsValue, JsError> {
        to_js(&self.inner.changes_since(version as u64))
    }

    pub fn version(&self) -> f64 {
        self.inner.version() as f64
    }
}

impl Default for TpwServer {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Serialize)]
struct WireTableCell {
    row: u32,
    col: u32,
    rowspan: u32,
    colspan: u32,
    open: u32,
    close: u32,
    pos: u32,
    index: u32,
}

#[derive(Serialize)]
struct WireTableRow {
    open: u32,
    close: u32,
    cells: Vec<u32>,
}

#[derive(Serialize)]
struct WireTable {
    open: u32,
    close: u32,
    index: u32,
    width: u32,
    rows: Vec<WireTableRow>,
    cells: Vec<WireTableCell>,
    attrs: BTreeMap<String, String>,
}

fn caret(p: Option<usize>) -> f64 {
    p.map_or(-1.0, |p| p as f64)
}

/// Native table ops. Each is one undo press, keeps the marks, kinds and
/// attributes of every cell it does not delete, and converges with
/// concurrent edits; `tablePos` is any position inside the table. The ops
/// that move the caret return where it goes now, or -1 when nothing
/// changed.
#[wasm_bindgen]
impl TpwEditor {
    /// The grid of the innermost table holding `pos`, or `undefined`:
    /// `{ open, close, index, width, attrs, rows: [{ open, close, cells }],
    /// cells: [{ row, col, rowspan, colspan, open, close, pos, index }] }`,
    /// where a row's `cells` index `cells` and a cell's `pos` is where a
    /// caret goes to type in it.
    #[wasm_bindgen(js_name = tableAt, unchecked_return_type = "TableGrid | undefined")]
    pub fn table_at(&self, pos: u32) -> Result<JsValue, JsError> {
        let Some(g) = self.inner.table_at(pos as usize) else {
            return Ok(JsValue::UNDEFINED);
        };
        let wire = WireTable {
            open: g.open as u32,
            close: g.close as u32,
            index: g.index as u32,
            width: g.width as u32,
            rows: g
                .rows
                .iter()
                .map(|r| WireTableRow {
                    open: r.open as u32,
                    close: r.close as u32,
                    cells: r.cells.iter().map(|&i| i as u32).collect(),
                })
                .collect(),
            cells: g
                .cells
                .iter()
                .map(|c| WireTableCell {
                    row: c.row as u32,
                    col: c.col as u32,
                    rowspan: c.rowspan as u32,
                    colspan: c.colspan as u32,
                    open: c.open as u32,
                    close: c.close as u32,
                    pos: c.pos as u32,
                    index: c.index as u32,
                })
                .collect(),
            attrs: g.attrs,
        };
        to_js_obj(&wire)
    }

    /// Whether every table is whole: it has a cell, its rows cover the same
    /// number of columns, it sits at top level or in a cell, and nothing
    /// lies where no view draws it (text or a block straight in the table
    /// or a row, text straight in a cell).
    #[wasm_bindgen(js_name = tablesValid)]
    pub fn tables_valid(&self) -> bool {
        self.inner.tables_valid()
    }

    /// Insert an empty row above or `below` row `index`.
    #[wasm_bindgen(js_name = tableInsertRow)]
    pub fn table_insert_row(&mut self, table_pos: u32, index: u32, below: bool, author: u32, time_ms: f64) -> Result<f64, JsError> {
        let author = author_id(author)?;
        Ok(caret(
            self.inner
                .table_insert_row(table_pos as usize, index as usize, below, author, time_ms),
        ))
    }

    /// Insert `count` empty rows above or `below` row `index`, in the time
    /// of one: every op reads its whole table.
    #[wasm_bindgen(js_name = tableInsertRows)]
    pub fn table_insert_rows(
        &mut self,
        table_pos: u32,
        index: u32,
        below: bool,
        count: u32,
        author: u32,
        time_ms: f64,
    ) -> Result<f64, JsError> {
        let author = author_id(author)?;
        Ok(caret(self.inner.table_insert_rows(
            table_pos as usize,
            index as usize,
            below,
            count as usize,
            author,
            time_ms,
        )))
    }

    /// Delete row `index`; the last row deletes the table.
    #[wasm_bindgen(js_name = tableDeleteRow)]
    pub fn table_delete_row(&mut self, table_pos: u32, index: u32, author: u32, time_ms: f64) -> Result<f64, JsError> {
        let author = author_id(author)?;
        Ok(caret(
            self.inner
                .table_delete_row(table_pos as usize, index as usize, author, time_ms),
        ))
    }

    /// Delete rows `first..=last`, in the time of one; all of them delete
    /// the table.
    #[wasm_bindgen(js_name = tableDeleteRows)]
    pub fn table_delete_rows(&mut self, table_pos: u32, first: u32, last: u32, author: u32, time_ms: f64) -> Result<f64, JsError> {
        let author = author_id(author)?;
        Ok(caret(
            self.inner
                .table_delete_rows(table_pos as usize, first as usize, last as usize, author, time_ms),
        ))
    }

    /// Insert an empty column left or `right` of column `index`.
    #[wasm_bindgen(js_name = tableInsertColumn)]
    pub fn table_insert_column(&mut self, table_pos: u32, index: u32, right: bool, author: u32, time_ms: f64) -> Result<f64, JsError> {
        let author = author_id(author)?;
        Ok(caret(
            self.inner
                .table_insert_column(table_pos as usize, index as usize, right, author, time_ms),
        ))
    }

    /// Delete column `index`; the last column deletes the table.
    #[wasm_bindgen(js_name = tableDeleteColumn)]
    pub fn table_delete_column(&mut self, table_pos: u32, index: u32, author: u32, time_ms: f64) -> Result<f64, JsError> {
        let author = author_id(author)?;
        Ok(caret(
            self.inner
                .table_delete_column(table_pos as usize, index as usize, author, time_ms),
        ))
    }

    /// Delete the cells that open at `opens` together with the columns they
    /// are in; all columns delete the table.
    #[wasm_bindgen(js_name = tableDeleteCells)]
    pub fn table_delete_cells(&mut self, table_pos: u32, opens: &[u32], author: u32, time_ms: f64) -> Result<f64, JsError> {
        let author = author_id(author)?;
        let opens: Vec<usize> = opens.iter().map(|&p| p as usize).collect();
        Ok(caret(self.inner.table_delete_cells(table_pos as usize, &opens, author, time_ms)))
    }

    /// Delete the whole table.
    #[wasm_bindgen(js_name = tableDelete)]
    pub fn table_delete(&mut self, table_pos: u32, author: u32, time_ms: f64) -> Result<f64, JsError> {
        let author = author_id(author)?;
        Ok(caret(self.inner.table_delete(table_pos as usize, author, time_ms)))
    }

    /// Turn the header row on or off. Returns whether anything changed.
    #[wasm_bindgen(js_name = tableSetHeaderRow)]
    pub fn table_set_header_row(&mut self, table_pos: u32, on: bool, author: u32, time_ms: f64) -> Result<bool, JsError> {
        let author = author_id(author)?;
        Ok(self.inner
            .table_set_header_row(table_pos as usize, on, author, time_ms))
    }

    /// Set the column widths in CSS px; an empty list removes them.
    /// Returns whether anything changed.
    #[wasm_bindgen(js_name = tableSetColumnWidths)]
    pub fn table_set_column_widths(&mut self, table_pos: u32, widths: Vec<u32>, author: u32, time_ms: f64) -> Result<bool, JsError> {
        let author = author_id(author)?;
        Ok(self.inner
            .table_set_column_widths(table_pos as usize, &widths, author, time_ms))
    }

    /// Merge the cells in rows `r0..=r1` and columns `c0..=c1` (widened to
    /// whole cells) into the top-left one, which takes their content.
    #[allow(clippy::too_many_arguments)]
    #[wasm_bindgen(js_name = tableMergeCells)]
    pub fn table_merge_cells(
        &mut self,
        table_pos: u32,
        r0: u32,
        c0: u32,
        r1: u32,
        c1: u32,
        author: u32,
        time_ms: f64,
    ) -> Result<f64, JsError> {
        let author = author_id(author)?;
        Ok(caret(self.inner.table_merge_cells(
            table_pos as usize,
            r0 as usize,
            c0 as usize,
            r1 as usize,
            c1 as usize,
            author,
            time_ms,
        )))
    }

    /// `tableMergeCells` for each `r0, c0, r1, c1` of `rects`, all as the
    /// table is now, in the time of one.
    #[wasm_bindgen(js_name = tableMergeRects)]
    pub fn table_merge_rects(&mut self, table_pos: u32, rects: Vec<u32>, author: u32, time_ms: f64) -> Result<f64, JsError> {
        let author = author_id(author)?;
        let rects: Vec<[usize; 4]> = rects
            .chunks_exact(4)
            .map(|r| [r[0] as usize, r[1] as usize, r[2] as usize, r[3] as usize])
            .collect();
        Ok(caret(self.inner.table_merge_rects(table_pos as usize, &rects, author, time_ms)))
    }

    /// Split every merged cell with a slot in rows `r0..=r1` and columns
    /// `c0..=c1`. Returns whether there was any.
    #[allow(clippy::too_many_arguments)]
    #[wasm_bindgen(js_name = tableSplitCells)]
    pub fn table_split_cells(
        &mut self,
        table_pos: u32,
        r0: u32,
        c0: u32,
        r1: u32,
        c1: u32,
        author: u32,
        time_ms: f64,
    ) -> Result<bool, JsError> {
        let author = author_id(author)?;
        Ok(self.inner.table_split_cells(
            table_pos as usize,
            r0 as usize,
            c0 as usize,
            r1 as usize,
            c1 as usize,
            author,
            time_ms,
        ))
    }

    /// Split the merged cell covering `(row, col)` back into single cells.
    #[wasm_bindgen(js_name = tableSplitCell)]
    pub fn table_split_cell(&mut self, table_pos: u32, row: u32, col: u32, author: u32, time_ms: f64) -> Result<f64, JsError> {
        let author = author_id(author)?;
        Ok(caret(
            self.inner
                .table_split_cell(table_pos as usize, row as usize, col as usize, author, time_ms),
        ))
    }

    /// `tableSplitCell` with the content `down` rows and `right` columns from
    /// the top-left of the cells it becomes.
    #[wasm_bindgen(js_name = tableSplitCellTo)]
    #[allow(clippy::too_many_arguments)]
    pub fn table_split_cell_to(
        &mut self,
        table_pos: u32,
        row: u32,
        col: u32,
        down: u32,
        right: u32,
        author: u32,
        time_ms: f64,
    ) -> Result<f64, JsError> {
        let author = author_id(author)?;
        let (cell, to) = ((row as usize, col as usize), (down as usize, right as usize));
        Ok(caret(self.inner.table_split_cell_to(table_pos as usize, cell, to, author, time_ms)))
    }
}

/// `positions` as `map` has them since `since_seq`. Null, not undefined, which
/// an `Option<Vec<u32>>` would be, when it has none: hosts test for that.
fn mapped(
    positions: Vec<u32>,
    since_seq: f64,
    map: impl FnOnce(&[usize], u64) -> Option<Vec<usize>>,
) -> JsValue {
    if !(since_seq >= 0.0 && since_seq.fract() == 0.0) {
        return JsValue::NULL;
    }
    let positions: Vec<usize> = positions.into_iter().map(|p| p as usize).collect();
    let Some(mapped) = map(&positions, since_seq as u64) else { return JsValue::NULL };
    let mapped: Vec<u32> = mapped.into_iter().map(|p| p as u32).collect();
    js_sys::Uint32Array::from(&mapped[..]).into()
}

/// What `copyOut` returns.
#[wasm_bindgen]
pub struct DocCopy {
    inner: treapwriter_core::DocCopy,
}

#[wasm_bindgen]
impl DocCopy {
    /// The next blocks of `toJSON`, about `units` of text, as JSON with commas
    /// between them. Empty once all are out.
    pub fn next(&mut self, units: u32) -> Result<String, JsError> {
        let json = serde_json::to_string(&self.inner.next(units as usize)?)?;
        Ok(json[1..json.len() - 1].to_string())
    }
}

/// A snapshot given as the object or as its JSON text.
fn read_snapshot(json: JsValue) -> Result<treapwriter_core::Snapshot, JsError> {
    let text = json
        .as_string()
        .or_else(|| js_sys::JSON::stringify(&json).ok()?.as_string())
        .ok_or_else(|| JsError::new("expected a snapshot"))?;
    Ok(serde_json::from_str(&text)?)
}

impl TpwEditor {
    /// Where the block with this index opens, or the end of the document.
    fn opens_at(&self, index: u32) -> usize {
        let block = self.inner.blocks(index as usize, index as usize + 1);
        block.first().map_or(self.inner.len(), |b| b.pos - 1)
    }
}

#[wasm_bindgen]
impl TpwEditor {
    /// The whole document as a plain object, `{v: 1, blocks: [...]}`, that
    /// `fromJSON` restores exactly: text, block kinds, nesting, attributes,
    /// marks and per-run authors, but no deleted text or undo history. Being
    /// `toJSON`, it is also what `JSON.stringify(editor)` writes.
    ///
    /// Throws while a peer's edit has left the document waiting for that
    /// peer's repair; a caller that saves on a timer tries again later.
    #[wasm_bindgen(js_name = toJSON, unchecked_return_type = "Snapshot")]
    pub fn to_json(&self) -> Result<JsValue, JsError> {
        // Through JSON text, because `to_js_obj` took twice as long on a
        // styled 20,000-block document.
        let json = serde_json::to_string(&self.inner.snapshot()?)?;
        js_sys::JSON::parse(&json).map_err(|_| JsError::new("snapshot is not JSON"))
    }

    /// Replace the document with one `toJSON` wrote, given as the object or
    /// as its JSON text. Like `load`, this starts undo history, the change
    /// log, unconfirmed steps and the collab version over, so `collabJoin`
    /// can follow. Throws on anything that is not a well-formed document and
    /// leaves the editor as it was.
    #[wasm_bindgen(js_name = fromJSON)]
    pub fn from_json(
        &mut self,
        #[wasm_bindgen(unchecked_param_type = "Snapshot | string")] json: JsValue,
    ) -> Result<(), JsError> {
        Ok(self.inner.load_snapshot(&read_snapshot(json)?)?)
    }

    /// Put a document `toJSON` wrote in place of this one as an edit by
    /// `author`: peers get it like typing and one undo takes it back. Where
    /// `fromJSON` opens a document, this brings back a copy the server does
    /// not have. Throws like `fromJSON`.
    #[wasm_bindgen(js_name = restoreJSON)]
    pub fn restore_json(
        &mut self,
        #[wasm_bindgen(unchecked_param_type = "Snapshot | string")] json: JsValue,
        author: u32,
        time_ms: f64,
    ) -> Result<(), JsError> {
        let author = author_id(author)?;
        Ok(self.inner.restore_snapshot(&read_snapshot(json)?, author, time_ms)?)
    }

    /// The document as it is now, to be written out a part at a time while it
    /// goes on changing. Throws like `toJSON`.
    #[wasm_bindgen(js_name = copyOut)]
    pub fn copy_out(&self) -> Result<DocCopy, JsError> {
        Ok(DocCopy { inner: self.inner.copy_out()? })
    }

    /// Put a document `toJSON` wrote in the place of the blocks `first` to
    /// `end`, whole ones of the top level, as an edit by `author`. Its text
    /// keeps its authors. For going back to an earlier version in what differs
    /// from it. Throws like `fromJSON`.
    #[wasm_bindgen(js_name = putBlocks)]
    pub fn put_blocks(
        &mut self,
        first: u32,
        end: u32,
        #[wasm_bindgen(unchecked_param_type = "Snapshot | string")] json: JsValue,
        author: u32,
        time_ms: f64,
    ) -> Result<(), JsError> {
        let author = author_id(author)?;
        let at = (self.opens_at(first), self.opens_at(end));
        Ok(self.inner.put_snapshot(at, &read_snapshot(json)?, None, author, time_ms)?)
    }

    /// The same for the text from `from` to `to` in the block `block`.
    #[wasm_bindgen(js_name = putRuns)]
    pub fn put_runs(
        &mut self,
        block: u32,
        from: u32,
        to: u32,
        #[wasm_bindgen(unchecked_param_type = "SnapshotRun[]")] runs: JsValue,
        author: u32,
        time_ms: f64,
    ) -> Result<(), JsError> {
        let author = author_id(author)?;
        let runs: Vec<treapwriter_core::SnapshotRun> = from_js(runs)?;
        let units = runs.iter().map(|r| r.text.encode_utf16().count()).sum::<usize>();
        let block = self.opens_at(block) + 1;
        let holder = treapwriter_core::SnapshotBlock {
            kind: 0,
            depth: 0,
            attrs: BTreeMap::new(),
            runs,
            tail: Vec::new(),
            open: None,
            close: None,
        };
        let snap = treapwriter_core::Snapshot { v: 1, blocks: vec![holder] };
        let at = (block + from as usize, block + to as usize);
        Ok(self.inner.put_snapshot(at, &snap, Some((1, 1 + units)), author, time_ms)?)
    }

    /// Whether `undo()` has anything to undo.
    #[wasm_bindgen(js_name = canUndo)]
    pub fn can_undo(&self) -> bool {
        self.inner.can_undo()
    }

    /// Whether every `undo()` and `redo()` takes the document back to a state
    /// it was in. False once a peer's or an untracked change came between.
    #[wasm_bindgen(js_name = undoIsExact)]
    pub fn undo_is_exact(&self) -> bool {
        self.inner.undo_is_exact()
    }

    /// Whether `redo()` has anything to redo.
    #[wasm_bindgen(js_name = canRedo)]
    pub fn can_redo(&self) -> bool {
        self.inner.can_redo()
    }

    /// Id of the entry `undo()` would take, 0 when there is none. An edit
    /// that joined the last entry or changed nothing leaves it as it was.
    #[wasm_bindgen(js_name = undoStep)]
    pub fn undo_step(&self) -> f64 {
        self.inner.undo_step() as f64
    }

    /// Id of the entry `redo()` would take, 0 when there is none.
    #[wasm_bindgen(js_name = redoStep)]
    pub fn redo_step(&self) -> f64 {
        self.inner.redo_step() as f64
    }

    /// Forget undo and redo, so content a host just built with ordinary
    /// edits cannot be undone. The edits still sync to peers.
    #[wasm_bindgen(js_name = clearHistory)]
    pub fn clear_history(&mut self) {
        self.inner.clear_history();
    }
}

fn wire_change(c: &treapwriter_core::TextChange) -> WireTextChange {
    WireTextChange {
        from: c.from as u32,
        del_len: c.del_len as u32,
        ins_len: c.ins_len as u32,
    }
}

// The host API: what changed, and edits undo skips.
#[wasm_bindgen]
impl TpwEditor {
    /// The last application that changed the text, as
    /// `{ seq, remote, changes: [{ from, delLen, insLen }] }`. One
    /// application is one undo group (so one ungrouped `applyEdit` or table
    /// op), one `undo()`, one `redo()` or one remote batch with the repair
    /// it needed, and `seq` goes up by one for each. Every change is over
    /// the document as the one before it left it, so applying them in
    /// order moves a position from before the application to after it.
    /// Marks, kinds and attributes move no position and are not reported.
    ///
    /// Reading this closes the application: what an undo group still open
    /// changes afterwards is reported as the next one. Before the first
    /// change, and after `load` or `fromJSON`, `changes` is empty.
    #[wasm_bindgen(js_name = lastChanges, unchecked_return_type = "Applied")]
    pub fn last_changes(&self) -> Result<JsValue, JsError> {
        let last = self.inner.last_changes();
        to_js(&WireApplied {
            seq: last.seq as f64,
            remote: last.remote,
            changes: last.changes.iter().map(wire_change).collect(),
        })
    }

    /// `seq` of `lastChanges()` without building the object: read it when
    /// taking positions, pass it to `mapPositions` later.
    #[wasm_bindgen(js_name = changeSeq)]
    pub fn change_seq(&self) -> f64 {
        self.inner.change_seq() as f64
    }

    /// A number that is another one after anything `blocks()` returns has
    /// changed, marks and attributes included. While it is the same, a
    /// result of `blocks()` still holds.
    #[wasm_bindgen(js_name = contentSeq)]
    pub fn content_seq(&self) -> f64 {
        self.inner.content_seq() as f64
    }

    /// `positions`, taken when `changeSeq()` was `sinceSeq`, moved through
    /// every text change applied since: local edits, undo, redo, repairs
    /// and remote batches alike. A position on an insert ends up after the
    /// inserted text, or before it when `assoc` is negative (use that for
    /// the end of a range that should not grow); one inside deleted text
    /// collapses to where the text was. Returns a `Uint32Array`, or null
    /// when `sinceSeq` is older than the window the editor keeps (about a
    /// thousand applications), was never given out, or predates
    /// `load`/`fromJSON`: the positions cannot be recovered and must be
    /// taken again.
    #[wasm_bindgen(js_name = mapPositions, unchecked_return_type = "Uint32Array | null")]
    pub fn map_positions(&self, positions: Vec<u32>, since_seq: f64, assoc: Option<i32>) -> JsValue {
        let assoc = if assoc.is_some_and(|a| a < 0) { Assoc::Before } else { Assoc::After };
        mapped(positions, since_seq, |positions, seq| self.inner.map_positions(positions, seq, assoc))
    }

    /// `mapPositions` for the places where `author` types: the caret, and
    /// those undo and redo put it back to. One stays right behind `author`'s
    /// own text where a peer has put text in at it, so that a word goes on in
    /// one piece, as it does where the two are typed at once. Others go behind
    /// what was put in.
    #[wasm_bindgen(js_name = mapCarets, unchecked_return_type = "Uint32Array | null")]
    pub fn map_carets(&self, positions: Vec<u32>, since_seq: f64, author: u16) -> JsValue {
        mapped(positions, since_seq, |positions, seq| self.inner.map_carets(positions, seq, author))
    }

    /// Every text change applied since `changeSeq()` was `sinceSeq`, in
    /// order, as `lastChanges()` lists them: for a host that looks after
    /// several applications. Null when `mapPositions` would be.
    #[wasm_bindgen(js_name = changesSince, unchecked_return_type = "TextChange[] | null")]
    pub fn changes_since(&self, since_seq: f64) -> Result<JsValue, JsError> {
        if !(since_seq >= 0.0 && since_seq.fract() == 0.0) {
            return Ok(JsValue::NULL);
        }
        match self.inner.changes_since(since_seq as u64) {
            Some(changes) => to_js(&changes.iter().map(wire_change).collect::<Vec<_>>()),
            None => Ok(JsValue::NULL),
        }
    }

    /// Until the matching `endUntracked()`, edits make no undo entry and
    /// clear no redo, and still sync to peers. For a change the user did
    /// not ask for: `undo()` then takes back the user's own last edit and
    /// leaves this one in place. Nestable. Call `view.refresh()` (or map
    /// the view's positions with `mapPositions`) after editing past a view.
    #[wasm_bindgen(js_name = beginUntracked)]
    pub fn begin_untracked(&mut self) {
        self.inner.begin_untracked();
    }

    /// Close one `beginUntracked()`.
    #[wasm_bindgen(js_name = endUntracked)]
    pub fn end_untracked(&mut self) {
        self.inner.end_untracked();
    }
}
