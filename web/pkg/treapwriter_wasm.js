/* @ts-self-types="./treapwriter_wasm.d.ts" */

/**
 * What `copyOut` returns.
 */
export class DocCopy {
    static __wrap(ptr) {
        const obj = Object.create(DocCopy.prototype);
        obj.__wbg_ptr = ptr;
        DocCopyFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        DocCopyFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_doccopy_free(ptr, 0);
    }
    /**
     * The next blocks of `toJSON`, about `units` of text, as JSON with commas
     * between them. Empty once all are out.
     * @param {number} units
     * @returns {string}
     */
    next(units) {
        let deferred2_0;
        let deferred2_1;
        try {
            const ret = wasm.doccopy_next(this.__wbg_ptr, units);
            var ptr1 = ret[0];
            var len1 = ret[1];
            if (ret[3]) {
                ptr1 = 0; len1 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred2_0 = ptr1;
            deferred2_1 = len1;
            return getStringFromWasm0(ptr1, len1);
        } finally {
            wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
        }
    }
}
if (Symbol.dispose) DocCopy.prototype[Symbol.dispose] = DocCopy.prototype.free;

export class TpwEditor {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        TpwEditorFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_tpweditor_free(ptr, 0);
    }
    /**
     * Replace `[from, to)` with `text` and return the new document length.
     * The range is never refused: each end is clamped into the document
     * and moved off the middle of a surrogate pair, a `to` before `from`
     * becomes `from`, and a range that takes half of a block boundary is
     * widened until the blocks balance. An edit that then changes nothing
     * records nothing; `lastChanges()` says what one did change.
     * `marks`: omitted/negative = inherit from the character left of the
     * insertion point; >= 0 = exact mark bits for the inserted text.
     * `attrs`: omitted/null = inherit valued marks as `markAttrsAt` reports;
     * an object of string values = exactly those (unknown keys and invalid
     * values dropped). Throws when `attrs` is neither.
     * @param {number} from
     * @param {number} to
     * @param {string} text
     * @param {number} author
     * @param {number} time_ms
     * @param {number | null | undefined} marks
     * @param {Attrs | null} [attrs]
     * @returns {number}
     */
    applyEdit(from, to, text, author, time_ms, marks, attrs) {
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_applyEdit(this.__wbg_ptr, from, to, ptr0, len0, author, time_ms, isLikeNone(marks) ? Number.MAX_SAFE_INTEGER : (marks) >> 0, attrs);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Start a transaction: steps recorded by `applyEdit`/`toggleMark`/
     * `setBlockKind`/`insertTable` calls until the matching `endUndoGroup()`
     * coalesce into one undo/redo unit. Nestable.
     */
    beginUndoGroup() {
        wasm.tpweditor_beginUndoGroup(this.__wbg_ptr);
    }
    /**
     * Until the matching `endUntracked()`, edits make no undo entry and
     * clear no redo, and still sync to peers. For a change the user did
     * not ask for: `undo()` then takes back the user's own last edit and
     * leaves this one in place. Nestable. Call `view.refresh()` (or map
     * the view's positions with `mapPositions`) after editing past a view.
     */
    beginUntracked() {
        wasm.tpweditor_beginUntracked(this.__wbg_ptr);
    }
    /**
     * Index of the block containing content position `pos`.
     * @param {number} pos
     * @returns {number}
     */
    blockAt(pos) {
        const ret = wasm.tpweditor_blockAt(this.__wbg_ptr, pos);
        return ret >>> 0;
    }
    /**
     * Attributes of the block at flat `index`, as `{ key: value }`.
     * @param {number} index
     * @returns {Attrs}
     */
    blockAttrs(index) {
        const ret = wasm.tpweditor_blockAttrs(this.__wbg_ptr, index);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @returns {number}
     */
    blockCount() {
        const ret = wasm.tpweditor_blockCount(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Block kind of `index` (clamped).
     * @param {number} index
     * @returns {number}
     */
    blockKind(index) {
        const ret = wasm.tpweditor_blockKind(this.__wbg_ptr, index);
        return ret;
    }
    /**
     * Blocks in `[from_idx, to_idx)` as `[{ kind, text, spans: [[len, author, marks], …],
     * depth, pos, attrs }, …]`. A span with valued marks carries them as a
     * fourth element; `pos` is where the block's text starts; `attrs` is
     * the block's attribute object. Sentinels are stripped — `text` is
     * safe to render as-is.
     * @param {number} from_idx
     * @param {number} to_idx
     * @returns {Block[]}
     */
    blocks(from_idx, to_idx) {
        const ret = wasm.tpweditor_blocks(this.__wbg_ptr, from_idx, to_idx);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Whether `redo()` has anything to redo.
     * @returns {boolean}
     */
    canRedo() {
        const ret = wasm.tpweditor_canRedo(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Whether `undo()` has anything to undo.
     * @returns {boolean}
     */
    canUndo() {
        const ret = wasm.tpweditor_canUndo(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Most recent steps, newest first.
     * @param {number} max
     * @returns {LogEntry[]}
     */
    changeLog(max) {
        const ret = wasm.tpweditor_changeLog(this.__wbg_ptr, max);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * `seq` of `lastChanges()` without building the object: read it when
     * taking positions, pass it to `mapPositions` later.
     * @returns {number}
     */
    changeSeq() {
        const ret = wasm.tpweditor_changeSeq(this.__wbg_ptr);
        return ret;
    }
    /**
     * Every text change applied since `changeSeq()` was `sinceSeq`, in
     * order, as `lastChanges()` lists them: for a host that looks after
     * several applications. Null when `mapPositions` would be.
     * @param {number} since_seq
     * @returns {TextChange[] | null}
     */
    changesSince(since_seq) {
        const ret = wasm.tpweditor_changesSince(this.__wbg_ptr, since_seq);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Forget undo and redo, so content a host just built with ordinary
     * edits cannot be undone. The edits still sync to peers.
     */
    clearHistory() {
        wasm.tpweditor_clearHistory(this.__wbg_ptr);
    }
    /**
     * The raw text the authority has: `text` without the edits it has not
     * confirmed.
     * @returns {string}
     */
    collabBaseText() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.tpweditor_collabBaseText(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * Anchor a freshly loaded snapshot at the authority's `version` (late join).
     * @param {number} version
     */
    collabJoin(version) {
        wasm.tpweditor_collabJoin(this.__wbg_ptr, version);
    }
    /**
     * Whether a server has this document too: `collabJoin` was called since
     * the last load, or changes were sent or received.
     * @returns {boolean}
     */
    collabJoined() {
        const ret = wasm.tpweditor_collabJoined(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * What `collabSendable` would return, for showing it.
     * @returns {Sendable | null}
     */
    collabPending() {
        const ret = wasm.tpweditor_collabPending(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * How many changes that has, for a page that asks at every key: after a
     * long time offline all of them are a lot to hand over.
     * @returns {number}
     */
    collabPendingCount() {
        const ret = wasm.tpweditor_collabPendingCount(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Apply a batch from the authority. `own` marks the client's own batch
     * coming back (confirmation). `positions` (e.g. selection anchor/head)
     * are mapped through whatever got applied and returned. Throws, changing
     * nothing, when a remote batch is malformed (a range past the end, a
     * split character, a kind or attribute value the editor refuses).
     * @param {Batch} batch
     * @param {boolean} own
     * @param {Uint32Array} positions
     * @returns {Uint32Array}
     */
    collabReceive(batch, own, positions) {
        const ptr0 = passArray32ToWasm0(positions, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_collabReceive(this.__wbg_ptr, batch, own, ptr0, len0);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v2 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v2;
    }
    /**
     * `{ version, batch }` with the unconfirmed local changes, or null
     * when there is nothing to send. Call it only to send them: undoing a
     * change this has returned makes a second change, while one it has not
     * is taken off the list.
     * @returns {Sendable | null}
     */
    collabSendable() {
        const ret = wasm.tpweditor_collabSendable(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @returns {number}
     */
    collabVersion() {
        const ret = wasm.tpweditor_collabVersion(this.__wbg_ptr);
        return ret;
    }
    /**
     * A number that is another one after anything `blocks()` returns has
     * changed, marks and attributes included. While it is the same, a
     * result of `blocks()` still holds.
     * @returns {number}
     */
    contentSeq() {
        const ret = wasm.tpweditor_contentSeq(this.__wbg_ptr);
        return ret;
    }
    /**
     * The document as it is now, to be written out a part at a time while it
     * goes on changing. Throws like `toJSON`.
     * @returns {DocCopy}
     */
    copyOut() {
        const ret = wasm.tpweditor_copyOut(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return DocCopy.__wrap(ret[0]);
    }
    /**
     * Deleted-text tombstones anchored in `[from, to)` (track changes).
     * @param {number} from
     * @param {number} to
     * @returns {Deletion[]}
     */
    deletions(from, to) {
        const ret = wasm.tpweditor_deletions(this.__wbg_ptr, from, to);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Deterministic hash of text + live authorship runs (convergence checks).
     * @returns {string}
     */
    docHash() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.tpweditor_docHash(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * Close the transaction opened by `beginUndoGroup()`.
     */
    endUndoGroup() {
        wasm.tpweditor_endUndoGroup(this.__wbg_ptr);
    }
    /**
     * Close the transaction as part of the undo step before it.
     */
    endUndoGroupJoined() {
        wasm.tpweditor_endUndoGroupJoined(this.__wbg_ptr);
    }
    /**
     * Close one `beginUntracked()`.
     */
    endUntracked() {
        wasm.tpweditor_endUntracked(this.__wbg_ptr);
    }
    /**
     * Replace the document with one `toJSON` wrote, given as the object or
     * as its JSON text. Like `load`, this starts undo history, the change
     * log, unconfirmed steps and the collab version over, so `collabJoin`
     * can follow. Throws on anything that is not a well-formed document and
     * leaves the editor as it was.
     * @param {Snapshot | string} json
     */
    fromJSON(json) {
        const ret = wasm.tpweditor_fromJSON(this.__wbg_ptr, json);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Insert a top-level paragraph for each line of `text` at the block
     * boundary at `pos`, without splitting the block before it. Returns where
     * the text of the first starts.
     * @param {number} pos
     * @param {string} text
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    insertBlocks(pos, text, author, time_ms) {
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_insertBlocks(this.__wbg_ptr, pos, ptr0, len0, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Insert a balanced `rows` x `cols` table at `pos`. Returns the new doc length.
     * The table always lands between blocks, at top level or in a cell:
     * at the start or end of a block's text it goes before or after the
     * block, in the middle the block is split around it as Enter would,
     * and among a table's rows or cells it goes after that table.
     * `spans` merges cells: four numbers for each, its row, its column and
     * the rows and columns it spans. One that overlaps another before it is
     * left out.
     * @param {number} pos
     * @param {number} rows
     * @param {number} cols
     * @param {number} author
     * @param {number} time_ms
     * @param {Uint32Array | null} [spans]
     * @returns {number}
     */
    insertTable(pos, rows, cols, author, time_ms, spans) {
        var ptr0 = isLikeNone(spans) ? 0 : passArray32ToWasm0(spans, wasm.__wbindgen_malloc);
        var len0 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_insertTable(this.__wbg_ptr, pos, rows, cols, author, time_ms, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Put the page and its setup back if the block they were on is gone. For a host to call
     * after each edit of the user's; it makes no undo step.
     * @param {number} author
     * @param {number} time_ms
     */
    keepPage(author, time_ms) {
        const ret = wasm.tpweditor_keepPage(this.__wbg_ptr, author, time_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * `[first, oldLen, newLen]`: the last `collabReceive` turned blocks
     * `[first, first + oldLen)` into `[first, first + newLen)`. `null` before
     * any receive or once a local change, undo or load came after it.
     * @returns {[first: number, oldLen: number, newLen: number] | null}
     */
    lastBlockSplice() {
        const ret = wasm.tpweditor_lastBlockSplice(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * The last application that changed the text, as
     * `{ seq, remote, changes: [{ from, delLen, insLen }] }`. One
     * application is one undo group (so one ungrouped `applyEdit` or table
     * op), one `undo()`, one `redo()` or one remote batch with the repair
     * it needed, and `seq` goes up by one for each. Every change is over
     * the document as the one before it left it, so applying them in
     * order moves a position from before the application to after it.
     * Marks, kinds and attributes move no position and are not reported.
     *
     * Reading this closes the application: what an undo group still open
     * changes afterwards is reported as the next one. Before the first
     * change, and after `load` or `fromJSON`, `changes` is empty.
     * @returns {Applied}
     */
    lastChanges() {
        const ret = wasm.tpweditor_lastChanges(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @returns {number}
     */
    len() {
        const ret = wasm.tpweditor_len(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * The lists as they stand right before the top-level block at flat
     * `index`, as `[kind, number, …]` by indent level: the list open there,
     * 0 where none is, and the number of its last ordered item. For numbering
     * a list drawn from the middle. `resume` has a bit for every other level
     * whose number is wanted (see `Editor::lists_before`).
     * @param {number} index
     * @param {number | null} [resume]
     * @returns {Uint32Array}
     */
    listsBefore(index, resume) {
        const ret = wasm.tpweditor_listsBefore(this.__wbg_ptr, index, isLikeNone(resume) ? 0xFFFFFF : resume);
        var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * @param {string} text
     * @param {number} author
     */
    load(text, author) {
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_load(this.__wbg_ptr, ptr0, len0, author);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * `mapPositions` for the places where `author` types: the caret, and
     * those undo and redo put it back to. One stays right behind `author`'s
     * own text where a peer has put text in at it, so that a word goes on in
     * one piece, as it does where the two are typed at once. Others go behind
     * what was put in.
     * @param {Uint32Array} positions
     * @param {number} since_seq
     * @param {number} author
     * @returns {Uint32Array | null}
     */
    mapCarets(positions, since_seq, author) {
        const ptr0 = passArray32ToWasm0(positions, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_mapCarets(this.__wbg_ptr, ptr0, len0, since_seq, author);
        return ret;
    }
    /**
     * `positions`, taken when `changeSeq()` was `sinceSeq`, moved through
     * every text change applied since: local edits, undo, redo, repairs
     * and remote batches alike. A position on an insert ends up after the
     * inserted text, or before it when `assoc` is negative (use that for
     * the end of a range that should not grow); one inside deleted text
     * collapses to where the text was. Returns a `Uint32Array`, or null
     * when `sinceSeq` is older than the window the editor keeps (about a
     * thousand applications), was never given out, or predates
     * `load`/`fromJSON`: the positions cannot be recovered and must be
     * taken again.
     * @param {Uint32Array} positions
     * @param {number} since_seq
     * @param {number | null} [assoc]
     * @returns {Uint32Array | null}
     */
    mapPositions(positions, since_seq, assoc) {
        const ptr0 = passArray32ToWasm0(positions, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_mapPositions(this.__wbg_ptr, ptr0, len0, since_seq, isLikeNone(assoc) ? Number.MAX_SAFE_INTEGER : (assoc) >> 0);
        return ret;
    }
    /**
     * Valued marks text typed at `pos` would take on, as `{ key: value }`.
     * Like `marksAt`, except a link is reported only strictly inside it.
     * @param {number} pos
     * @returns {Attrs}
     */
    markAttrsAt(pos) {
        const ret = wasm.tpweditor_markAttrsAt(this.__wbg_ptr, pos);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @param {number} pos
     * @returns {number}
     */
    marksAt(pos) {
        const ret = wasm.tpweditor_marksAt(this.__wbg_ptr, pos);
        return ret;
    }
    constructor() {
        const ret = wasm.tpweditor_new();
        this.__wbg_ptr = ret;
        TpwEditorFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Say that the open undo group accepts or rejects the suggestion with
     * this id. When a peer's opposite answer reaches the authority first,
     * `collabReceive` takes the group back, undo entry and all, so that one
     * of the two answers stands instead of half of each.
     * @param {string} suggestion
     * @param {boolean} accept
     */
    noteAnswer(suggestion, accept) {
        const ptr0 = passStringToWasm0(suggestion, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.tpweditor_noteAnswer(this.__wbg_ptr, ptr0, len0, accept);
    }
    /**
     * Notes that the open undo group is meant once, like going back to a
     * version. When a peer's batch that begins with the same steps reaches
     * the authority first, `collabReceive` takes those for this client's and
     * the edit for the peer's to undo, instead of putting in a second time
     * what both put in. Text that has no author of its own counts as
     * different, as each would be its author.
     */
    noteOnce() {
        wasm.tpweditor_noteOnce(this.__wbg_ptr);
    }
    /**
     * What a Word file has around its text (its headers, footers and
     * sections, as JSON), `undefined` for none. It stays with the document
     * whichever block goes, and `blocks` and `blockAttrs` do not tell it.
     * @returns {string | undefined}
     */
    page() {
        const ret = wasm.tpweditor_page(this.__wbg_ptr);
        let v1;
        if (ret[0] !== 0) {
            v1 = getStringFromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        }
        return v1;
    }
    /**
     * The page setup of the document, as `{ key: value }` of its `x-tpw-page-`
     * attributes. It stays with the document as `page` does, and is set as an
     * attribute of block 0.
     * @returns {Attrs}
     */
    pageSetup() {
        const ret = wasm.tpweditor_pageSetup(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Put a document `toJSON` wrote in the place of the blocks `first` to
     * `end`, whole ones of the top level, as an edit by `author`. Its text
     * keeps its authors. For going back to an earlier version in what differs
     * from it. Throws like `fromJSON`.
     * @param {number} first
     * @param {number} end
     * @param {Snapshot | string} json
     * @param {number} author
     * @param {number} time_ms
     */
    putBlocks(first, end, json, author, time_ms) {
        const ret = wasm.tpweditor_putBlocks(this.__wbg_ptr, first, end, json, author, time_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * The same for the text from `from` to `to` in the block `block`.
     * @param {number} block
     * @param {number} from
     * @param {number} to
     * @param {SnapshotRun[]} runs
     * @param {number} author
     * @param {number} time_ms
     */
    putRuns(block, from, to, runs, author, time_ms) {
        const ret = wasm.tpweditor_putRuns(this.__wbg_ptr, block, from, to, runs, author, time_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @returns {number}
     */
    redo() {
        const ret = wasm.tpweditor_redo(this.__wbg_ptr);
        return ret;
    }
    /**
     * Id of the entry `redo()` would take, 0 when there is none.
     * @returns {number}
     */
    redoStep() {
        const ret = wasm.tpweditor_redoStep(this.__wbg_ptr);
        return ret;
    }
    /**
     * Put a document `toJSON` wrote in place of this one as an edit by
     * `author`: peers get it like typing and one undo takes it back. Where
     * `fromJSON` opens a document, this brings back a copy the server does
     * not have. Throws like `fromJSON`.
     * @param {Snapshot | string} json
     * @param {number} author
     * @param {number} time_ms
     */
    restoreJSON(json, author, time_ms) {
        const ret = wasm.tpweditor_restoreJSON(this.__wbg_ptr, json, author, time_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Say that nobody else edits this document, so that a long session does
     * not keep every change for a server to ask for. `collabSendable`,
     * `collabReceive` and `collabJoin` take it back, and so does a load. Once changes are gone,
     * `collabSendable` throws.
     * @param {boolean} alone
     */
    setAlone(alone) {
        wasm.tpweditor_setAlone(this.__wbg_ptr, alone);
    }
    /**
     * Set (`value` a string) or remove (`value` null) block attribute `key`
     * on every block touched by `[from, to)`, as one undo press. Table,
     * row and cell containers are skipped; see `setBlockAttrAt`. Keys and
     * value formats: indent "0".."8", align left|center|right|justify,
     * checked "true"|"false", lang, colwidths "120,80", colspan, rowspan.
     * @param {number} from
     * @param {number} to
     * @param {string} key
     * @param {string | null | undefined} value
     * @param {number} author
     * @param {number} time_ms
     */
    setBlockAttr(from, to, key, value, author, time_ms) {
        const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(value) ? 0 : passStringToWasm0(value, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len1 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_setBlockAttr(this.__wbg_ptr, from, to, ptr0, len0, ptr1, len1, author, time_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * `setBlockAttr` on the single block at flat `index`, containers
     * included: table geometry (colwidths, colspan, rowspan) lives there.
     * Returns false, changing nothing, for an unknown key, an invalid
     * value or an `index` past the last block; true otherwise, also when
     * the block already had the value.
     * @param {number} index
     * @param {string} key
     * @param {string | null | undefined} value
     * @param {number} author
     * @param {number} time_ms
     * @returns {boolean}
     */
    setBlockAttrAt(index, key, value, author, time_ms) {
        const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(value) ? 0 : passStringToWasm0(value, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len1 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_setBlockAttrAt(this.__wbg_ptr, index, ptr0, len0, ptr1, len1, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Set the block kind for every block touched by content range `[from, to)`,
     * attributed to `author`. A kind past the last known one (14) changes
     * nothing, and table, row or cell (11 to 13) sets paragraph: only
     * `insertTable` and the table ops build those.
     * @param {number} from
     * @param {number} to
     * @param {number} kind
     * @param {number} author
     * @param {number} time_ms
     */
    setBlockKind(from, to, kind, author, time_ms) {
        const ret = wasm.tpweditor_setBlockKind(this.__wbg_ptr, from, to, kind, author, time_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Set (`value` a string) or remove (`value` null) valued inline mark
     * `key` (link, color, highlight, font, size) over `[from, to)` as one
     * undo press. Returns false, changing nothing, for an unknown key or
     * an invalid value; a link with a javascript:, vbscript: or data:
     * scheme counts as invalid. True otherwise, also when the range
     * already had the value or is empty once clamped as `applyEdit`
     * clamps it.
     * @param {number} from
     * @param {number} to
     * @param {string} key
     * @param {string | null | undefined} value
     * @param {number} author
     * @param {number} time_ms
     * @returns {boolean}
     */
    setMarkAttr(from, to, key, value, author, time_ms) {
        const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(value) ? 0 : passStringToWasm0(value, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len1 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_setMarkAttr(this.__wbg_ptr, from, to, ptr0, len0, ptr1, len1, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Give the document another `page`. With `null` it has none, and no page
     * setup, as when another document takes the place of this one.
     * @param {string | null | undefined} page
     * @param {number} author
     * @param {number} time_ms
     */
    setPage(page, author, time_ms) {
        var ptr0 = isLikeNone(page) ? 0 : passStringToWasm0(page, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len0 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_setPage(this.__wbg_ptr, ptr0, len0, author, time_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Merge consecutive adjacent typing (or deleting) by one author into
     * one undo entry while each `applyEdit` follows the last within `ms`
     * (by its `timeMs`). 0, the default, keeps one entry per call.
     * @param {number} ms
     */
    setUndoCoalesceMs(ms) {
        wasm.tpweditor_setUndoCoalesceMs(this.__wbg_ptr, ms);
    }
    /**
     * Keep at most `limit` undo presses, dropping the oldest; 0 keeps all.
     * The core defaults to 500.
     * @param {number} limit
     */
    setUndoLimit(limit) {
        wasm.tpweditor_setUndoLimit(this.__wbg_ptr, limit);
    }
    /**
     * Let typing go on from the text at [from, to), which the last undo
     * entry put in, so that what is typed at `to` within the time given to
     * `setUndoCoalesceMs` is undone with it. For a selection replaced in an
     * undo group of the caller's.
     * @param {number} from
     * @param {number} to
     * @param {number} author
     * @param {number} time_ms
     */
    startTypingRun(from, to, author, time_ms) {
        const ret = wasm.tpweditor_startTypingRun(this.__wbg_ptr, from, to, author, time_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * The grid of the innermost table holding `pos`, or `undefined`:
     * `{ open, close, index, width, attrs, rows: [{ open, close, cells }],
     * cells: [{ row, col, rowspan, colspan, open, close, pos, index }] }`,
     * where a row's `cells` index `cells` and a cell's `pos` is where a
     * caret goes to type in it.
     * @param {number} pos
     * @returns {TableGrid | undefined}
     */
    tableAt(pos) {
        const ret = wasm.tpweditor_tableAt(this.__wbg_ptr, pos);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Delete the whole table.
     * @param {number} table_pos
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    tableDelete(table_pos, author, time_ms) {
        const ret = wasm.tpweditor_tableDelete(this.__wbg_ptr, table_pos, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * Delete the cells that open at `opens` together with the columns they
     * are in; all columns delete the table.
     * @param {number} table_pos
     * @param {Uint32Array} opens
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    tableDeleteCells(table_pos, opens, author, time_ms) {
        const ptr0 = passArray32ToWasm0(opens, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_tableDeleteCells(this.__wbg_ptr, table_pos, ptr0, len0, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * Delete column `index`; the last column deletes the table.
     * @param {number} table_pos
     * @param {number} index
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    tableDeleteColumn(table_pos, index, author, time_ms) {
        const ret = wasm.tpweditor_tableDeleteColumn(this.__wbg_ptr, table_pos, index, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * Delete row `index`; the last row deletes the table.
     * @param {number} table_pos
     * @param {number} index
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    tableDeleteRow(table_pos, index, author, time_ms) {
        const ret = wasm.tpweditor_tableDeleteRow(this.__wbg_ptr, table_pos, index, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * Delete rows `first..=last`, in the time of one; all of them delete
     * the table.
     * @param {number} table_pos
     * @param {number} first
     * @param {number} last
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    tableDeleteRows(table_pos, first, last, author, time_ms) {
        const ret = wasm.tpweditor_tableDeleteRows(this.__wbg_ptr, table_pos, first, last, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * Insert an empty column left or `right` of column `index`.
     * @param {number} table_pos
     * @param {number} index
     * @param {boolean} right
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    tableInsertColumn(table_pos, index, right, author, time_ms) {
        const ret = wasm.tpweditor_tableInsertColumn(this.__wbg_ptr, table_pos, index, right, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * Insert an empty row above or `below` row `index`.
     * @param {number} table_pos
     * @param {number} index
     * @param {boolean} below
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    tableInsertRow(table_pos, index, below, author, time_ms) {
        const ret = wasm.tpweditor_tableInsertRow(this.__wbg_ptr, table_pos, index, below, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * Insert `count` empty rows above or `below` row `index`, in the time
     * of one: every op reads its whole table.
     * @param {number} table_pos
     * @param {number} index
     * @param {boolean} below
     * @param {number} count
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    tableInsertRows(table_pos, index, below, count, author, time_ms) {
        const ret = wasm.tpweditor_tableInsertRows(this.__wbg_ptr, table_pos, index, below, count, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * Merge the cells in rows `r0..=r1` and columns `c0..=c1` (widened to
     * whole cells) into the top-left one, which takes their content.
     * @param {number} table_pos
     * @param {number} r0
     * @param {number} c0
     * @param {number} r1
     * @param {number} c1
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    tableMergeCells(table_pos, r0, c0, r1, c1, author, time_ms) {
        const ret = wasm.tpweditor_tableMergeCells(this.__wbg_ptr, table_pos, r0, c0, r1, c1, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * `tableMergeCells` for each `r0, c0, r1, c1` of `rects`, all as the
     * table is now, in the time of one.
     * @param {number} table_pos
     * @param {Uint32Array} rects
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    tableMergeRects(table_pos, rects, author, time_ms) {
        const ptr0 = passArray32ToWasm0(rects, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_tableMergeRects(this.__wbg_ptr, table_pos, ptr0, len0, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * Set the column widths in CSS px; an empty list removes them.
     * Returns whether anything changed.
     * @param {number} table_pos
     * @param {Uint32Array} widths
     * @param {number} author
     * @param {number} time_ms
     * @returns {boolean}
     */
    tableSetColumnWidths(table_pos, widths, author, time_ms) {
        const ptr0 = passArray32ToWasm0(widths, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.tpweditor_tableSetColumnWidths(this.__wbg_ptr, table_pos, ptr0, len0, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Turn the header row on or off. Returns whether anything changed.
     * @param {number} table_pos
     * @param {boolean} on
     * @param {number} author
     * @param {number} time_ms
     * @returns {boolean}
     */
    tableSetHeaderRow(table_pos, on, author, time_ms) {
        const ret = wasm.tpweditor_tableSetHeaderRow(this.__wbg_ptr, table_pos, on, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Split the merged cell covering `(row, col)` back into single cells.
     * @param {number} table_pos
     * @param {number} row
     * @param {number} col
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    tableSplitCell(table_pos, row, col, author, time_ms) {
        const ret = wasm.tpweditor_tableSplitCell(this.__wbg_ptr, table_pos, row, col, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * `tableSplitCell` with the content `down` rows and `right` columns from
     * the top-left of the cells it becomes.
     * @param {number} table_pos
     * @param {number} row
     * @param {number} col
     * @param {number} down
     * @param {number} right
     * @param {number} author
     * @param {number} time_ms
     * @returns {number}
     */
    tableSplitCellTo(table_pos, row, col, down, right, author, time_ms) {
        const ret = wasm.tpweditor_tableSplitCellTo(this.__wbg_ptr, table_pos, row, col, down, right, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * Split every merged cell with a slot in rows `r0..=r1` and columns
     * `c0..=c1`. Returns whether there was any.
     * @param {number} table_pos
     * @param {number} r0
     * @param {number} c0
     * @param {number} r1
     * @param {number} c1
     * @param {number} author
     * @param {number} time_ms
     * @returns {boolean}
     */
    tableSplitCells(table_pos, r0, c0, r1, c1, author, time_ms) {
        const ret = wasm.tpweditor_tableSplitCells(this.__wbg_ptr, table_pos, r0, c0, r1, c1, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Whether every table is whole: it has a cell, its rows cover the same
     * number of columns, it sits at top level or in a cell, and nothing
     * lies where no view draws it (text or a block straight in the table
     * or a row, text straight in a cell).
     * @returns {boolean}
     */
    tablesValid() {
        const ret = wasm.tpweditor_tablesValid(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * The authors of the peers whose batch, since the last call, took the
     * place of an edit that was meant once (see `noteOnce`): the edit is
     * theirs to undo.
     * @returns {Uint32Array}
     */
    takeGivenUp() {
        const ret = wasm.tpweditor_takeGivenUp(this.__wbg_ptr);
        var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * The answers taken back since the last call that no peer had given:
     * they shared an undo group with one that had to go. Give them again.
     * @returns {Answer[]}
     */
    takeUnanswered() {
        const ret = wasm.tpweditor_takeUnanswered(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Raw text over `[from, to)`, sentinel characters included — internal use
     * only. Prefer `textContent` for anything crossing the wire to a UI.
     * @param {number} from
     * @param {number} to
     * @returns {string}
     */
    text(from, to) {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.tpweditor_text(this.__wbg_ptr, from, to);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * Text over `[from, to)` with block sentinels stripped — safe to render.
     * @param {number} from
     * @param {number} to
     * @returns {string}
     */
    textContent(from, to) {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.tpweditor_textContent(this.__wbg_ptr, from, to);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * The whole document as a plain object, `{v: 1, blocks: [...]}`, that
     * `fromJSON` restores exactly: text, block kinds, nesting, attributes,
     * marks and per-run authors, but no deleted text or undo history. Being
     * `toJSON`, it is also what `JSON.stringify(editor)` writes.
     *
     * Throws while a peer's edit has left the document waiting for that
     * peer's repair; a caller that saves on a timer tries again later.
     * @returns {Snapshot}
     */
    toJSON() {
        const ret = wasm.tpweditor_toJSON(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Set/clear one mark bit over `[from, to)`. Returns false, changing
     * nothing, when `mark` is 0 or has a bit that is no mark; true
     * otherwise, also when the range already was that way or is empty
     * once clamped.
     * @param {number} from
     * @param {number} to
     * @param {number} mark
     * @param {boolean} on
     * @param {number} author
     * @param {number} time_ms
     * @returns {boolean}
     */
    toggleMark(from, to, mark, on, author, time_ms) {
        const ret = wasm.tpweditor_toggleMark(this.__wbg_ptr, from, to, mark, on, author, time_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * `[seq, from, oldLen, newLen]`: text `[from, from + oldLen)` became
     * `[from, from + newLen)` since the call that returned `seq`, by any
     * mix of edits, undo and remote batches, and no other text or valued
     * mark changed. `[seq]` alone when that is not known (`seq` is 0, too
     * old, or from before a load), so the caller reads the whole document.
     * @param {number} seq
     * @returns {Float64Array}
     */
    touchedSince(seq) {
        const ret = wasm.tpweditor_touchedSince(this.__wbg_ptr, seq);
        var v1 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
        return v1;
    }
    /**
     * Caret position after the undo, or -1 if there was nothing to undo.
     * @returns {number}
     */
    undo() {
        const ret = wasm.tpweditor_undo(this.__wbg_ptr);
        return ret;
    }
    /**
     * Whether every `undo()` and `redo()` takes the document back to a state
     * it was in. False once a peer's or an untracked change came between.
     * @returns {boolean}
     */
    undoIsExact() {
        const ret = wasm.tpweditor_undoIsExact(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Id of the entry `undo()` would take, 0 when there is none. An edit
     * that joined the last entry or changed nothing leaves it as it was.
     * @returns {number}
     */
    undoStep() {
        const ret = wasm.tpweditor_undoStep(this.__wbg_ptr);
        return ret;
    }
}
if (Symbol.dispose) TpwEditor.prototype[Symbol.dispose] = TpwEditor.prototype.free;

export class TpwServer {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        TpwServerFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_tpwserver_free(ptr, 0);
    }
    /**
     * Whole batches accepted after `version`, oldest first.
     * @param {number} version
     * @returns {Batch[]}
     */
    changesSince(version) {
        const ret = wasm.tpwserver_changesSince(this.__wbg_ptr, version);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    constructor() {
        const ret = wasm.tpwserver_new();
        this.__wbg_ptr = ret;
        TpwServerFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Accepts the batch iff `version` matches the server's; returns the new
     * version, or -1 when the client is stale and must catch up first.
     * Throws, keeping the log as it was, for a batch no editor would make
     * whatever the document: an unknown block kind or mark, a malformed
     * attribute, an insert nesting blocks past the depth limit. This
     * server holds only the log, so what depends on the document (ranges,
     * deleted text, nesting in context, a row outside a table) is left to
     * each editor's `collabReceive`.
     * @param {number} version
     * @param {Batch} batch
     * @returns {number}
     */
    tryReceive(version, batch) {
        const ret = wasm.tpwserver_tryReceive(this.__wbg_ptr, version, batch);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * @returns {number}
     */
    version() {
        const ret = wasm.tpwserver_version(this.__wbg_ptr);
        return ret;
    }
}
if (Symbol.dispose) TpwServer.prototype[Symbol.dispose] = TpwServer.prototype.free;
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg_Error_92b29b0548f8b746: function(arg0, arg1) {
            const ret = Error(getStringFromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_Number_9a4e0ecb0fa16705: function(arg0) {
            const ret = Number(arg0);
            return ret;
        },
        __wbg_String_8564e559799eccda: function(arg0, arg1) {
            const ret = String(arg1);
            const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_bigint_get_as_i64_d968e41184ae354f: function(arg0, arg1) {
            const v = arg1;
            const ret = typeof(v) === 'bigint' ? v : undefined;
            getDataViewMemory0().setBigInt64(arg0 + 8 * 1, isLikeNone(ret) ? BigInt(0) : ret, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, !isLikeNone(ret), true);
        },
        __wbg___wbindgen_boolean_get_fa956cfa2d1bd751: function(arg0) {
            const v = arg0;
            const ret = typeof(v) === 'boolean' ? v : undefined;
            return isLikeNone(ret) ? 0xFFFFFF : ret ? 1 : 0;
        },
        __wbg___wbindgen_debug_string_c25d447a39f5578f: function(arg0, arg1) {
            const ret = debugString(arg1);
            const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_in_aca499c5de7ff5e5: function(arg0, arg1) {
            const ret = arg0 in arg1;
            return ret;
        },
        __wbg___wbindgen_is_bigint_2f76dc55065b4273: function(arg0) {
            const ret = typeof(arg0) === 'bigint';
            return ret;
        },
        __wbg___wbindgen_is_function_1ff95bcc5517c252: function(arg0) {
            const ret = typeof(arg0) === 'function';
            return ret;
        },
        __wbg___wbindgen_is_null_ea9085d691f535d3: function(arg0) {
            const ret = arg0 === null;
            return ret;
        },
        __wbg___wbindgen_is_object_a27215656b807791: function(arg0) {
            const val = arg0;
            const ret = typeof(val) === 'object' && val !== null;
            return ret;
        },
        __wbg___wbindgen_is_string_ea5e6cc2e4141dfe: function(arg0) {
            const ret = typeof(arg0) === 'string';
            return ret;
        },
        __wbg___wbindgen_is_undefined_c05833b95a3cf397: function(arg0) {
            const ret = arg0 === undefined;
            return ret;
        },
        __wbg___wbindgen_jsval_eq_e659fcf7b0e32763: function(arg0, arg1) {
            const ret = arg0 === arg1;
            return ret;
        },
        __wbg___wbindgen_jsval_loose_eq_db4c3b15f63fc170: function(arg0, arg1) {
            const ret = arg0 == arg1;
            return ret;
        },
        __wbg___wbindgen_number_get_394265ed1e1b84ee: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'number' ? obj : undefined;
            getDataViewMemory0().setFloat64(arg0 + 8 * 1, isLikeNone(ret) ? 0 : ret, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, !isLikeNone(ret), true);
        },
        __wbg___wbindgen_string_get_b0ca35b86a603356: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'string' ? obj : undefined;
            var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_throw_344f42d3211c4765: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_call_8a2dd23819f8a60a: function() { return handleError(function (arg0, arg1) {
            const ret = arg0.call(arg1);
            return ret;
        }, arguments); },
        __wbg_done_89b2b13e91a60321: function(arg0) {
            const ret = arg0.done;
            return ret;
        },
        __wbg_entries_015dc610cd81ede0: function(arg0) {
            const ret = Object.entries(arg0);
            return ret;
        },
        __wbg_error_a6fa202b58aa1cd3: function(arg0, arg1) {
            let deferred0_0;
            let deferred0_1;
            try {
                deferred0_0 = arg0;
                deferred0_1 = arg1;
                console.error(getStringFromWasm0(arg0, arg1));
            } finally {
                wasm.__wbindgen_free(deferred0_0, deferred0_1, 1);
            }
        },
        __wbg_get_507a50627bffa49b: function(arg0, arg1) {
            const ret = arg0[arg1 >>> 0];
            return ret;
        },
        __wbg_get_c7eb1f358a7654df: function() { return handleError(function (arg0, arg1) {
            const ret = Reflect.get(arg0, arg1);
            return ret;
        }, arguments); },
        __wbg_get_unchecked_6e0ad6d2a41b06f6: function(arg0, arg1) {
            const ret = arg0[arg1 >>> 0];
            return ret;
        },
        __wbg_get_with_ref_key_6412cf3094599694: function(arg0, arg1) {
            const ret = arg0[arg1];
            return ret;
        },
        __wbg_instanceof_ArrayBuffer_4480b9e0068a8adb: function(arg0) {
            let result;
            try {
                result = arg0 instanceof ArrayBuffer;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_instanceof_Uint8Array_309b927aaf7a3fc7: function(arg0) {
            let result;
            try {
                result = arg0 instanceof Uint8Array;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_isArray_0677c962b281d01a: function(arg0) {
            const ret = Array.isArray(arg0);
            return ret;
        },
        __wbg_isSafeInteger_04f36e4056f1b851: function(arg0) {
            const ret = Number.isSafeInteger(arg0);
            return ret;
        },
        __wbg_iterator_6f722e4a93058b71: function() {
            const ret = Symbol.iterator;
            return ret;
        },
        __wbg_length_1f0964f4a5e2c6d8: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_length_370319915dc99107: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_new_227d7c05414eb861: function() {
            const ret = new Error();
            return ret;
        },
        __wbg_new_32b398fb48b6d94a: function() {
            const ret = new Array();
            return ret;
        },
        __wbg_new_7796ffc7ed656783: function() {
            const ret = new Map();
            return ret;
        },
        __wbg_new_cd45aabdf6073e84: function(arg0) {
            const ret = new Uint8Array(arg0);
            return ret;
        },
        __wbg_new_da52cf8fe3429cb2: function() {
            const ret = new Object();
            return ret;
        },
        __wbg_new_from_slice_7568ba55b4a7e81f: function(arg0, arg1) {
            const ret = new Uint32Array(getArrayU32FromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_next_6dbf2c0ac8cde20f: function(arg0) {
            const ret = arg0.next;
            return ret;
        },
        __wbg_next_71f2aa1cb3d1e37e: function() { return handleError(function (arg0) {
            const ret = arg0.next();
            return ret;
        }, arguments); },
        __wbg_parse_1c0d8a8656d7e016: function() { return handleError(function (arg0, arg1) {
            const ret = JSON.parse(getStringFromWasm0(arg0, arg1));
            return ret;
        }, arguments); },
        __wbg_prototypesetcall_4770620bbe4688a0: function(arg0, arg1, arg2) {
            Uint8Array.prototype.set.call(getArrayU8FromWasm0(arg0, arg1), arg2);
        },
        __wbg_set_575dd786d51585f8: function(arg0, arg1, arg2) {
            const ret = arg0.set(arg1, arg2);
            return ret;
        },
        __wbg_set_6be42768c690e380: function(arg0, arg1, arg2) {
            arg0[arg1] = arg2;
        },
        __wbg_set_8a16b38e4805b298: function(arg0, arg1, arg2) {
            arg0[arg1 >>> 0] = arg2;
        },
        __wbg_stack_3b0d974bbf31e44f: function(arg0, arg1) {
            const ret = arg1.stack;
            const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg_stringify_b54333f60f1e4dad: function() { return handleError(function (arg0) {
            const ret = JSON.stringify(arg0);
            return ret;
        }, arguments); },
        __wbg_value_a5d5488a9589444a: function(arg0) {
            const ret = arg0.value;
            return ret;
        },
        __wbindgen_cast_0000000000000001: function(arg0) {
            // Cast intrinsic for `F64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_cast_0000000000000002: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_cast_0000000000000003: function(arg0) {
            // Cast intrinsic for `U64 -> Externref`.
            const ret = BigInt.asUintN(64, arg0);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
    };
    return {
        __proto__: null,
        "./treapwriter_wasm_bg.js": import0,
    };
}

const DocCopyFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_doccopy_free(ptr, 1));
const TpwEditorFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_tpweditor_free(ptr, 1));
const TpwServerFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_tpwserver_free(ptr, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function debugString(val) {
    // primitive types
    const type = typeof val;
    if (type == 'number' || type == 'boolean' || val == null) {
        return  `${val}`;
    }
    if (type == 'string') {
        return `"${val}"`;
    }
    if (type == 'symbol') {
        const description = val.description;
        if (description == null) {
            return 'Symbol';
        } else {
            return `Symbol(${description})`;
        }
    }
    if (type == 'function') {
        const name = val.name;
        if (typeof name == 'string' && name.length > 0) {
            return `Function(${name})`;
        } else {
            return 'Function';
        }
    }
    // objects
    if (Array.isArray(val)) {
        const length = val.length;
        let debug = '[';
        if (length > 0) {
            debug += debugString(val[0]);
        }
        for(let i = 1; i < length; i++) {
            debug += ', ' + debugString(val[i]);
        }
        debug += ']';
        return debug;
    }
    // Test for built-in
    const builtInMatches = /\[object ([^\]]+)\]/.exec(toString.call(val));
    let className;
    if (builtInMatches && builtInMatches.length > 1) {
        className = builtInMatches[1];
    } else {
        // Failed to match the standard '[object ClassName]'
        return toString.call(val);
    }
    if (className == 'Object') {
        // we're a user defined class or Object
        // JSON.stringify avoids problems with cycles, and is generally much
        // easier than looping through ownProperties of `val`.
        try {
            return 'Object(' + JSON.stringify(val) + ')';
        } catch (_) {
            return 'Object';
        }
    }
    // errors
    if (val instanceof Error) {
        return `${val.name}: ${val.message}\n${val.stack}`;
    }
    // TODO we could test for more things here, like `Set`s and `Map`s.
    return className;
}

function getArrayF64FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat64ArrayMemory0().subarray(ptr / 8, ptr / 8 + len);
}

function getArrayU32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.byteLength === 0) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    return decodeText(ptr >>> 0, len);
}

let cachedUint32ArrayMemory0 = null;
function getUint32ArrayMemory0() {
    if (cachedUint32ArrayMemory0 === null || cachedUint32ArrayMemory0.byteLength === 0) {
        cachedUint32ArrayMemory0 = new Uint32Array(wasm.memory.buffer);
    }
    return cachedUint32ArrayMemory0;
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArray32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getUint32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedDataViewMemory0 = null;
    cachedFloat64ArrayMemory0 = null;
    cachedUint32ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = module.ok && expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('treapwriter_wasm_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
