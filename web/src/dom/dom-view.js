// contentEditable editing surface over the treapwriter core (see
// docs/superpowers/specs/2026-12-20-dom-view-design.md). The core is the only
// source of truth: cancellable input is prevented and applied to it, then
// the touched blocks re-render and the DOM selection is put back from the
// model. Composition and any DOM change the view did not make are read back
// from the DOM, diffed against the model and applied as an edit.
import { ModelIndex, fetchRows, bisectLeaf, tableCells, SOFT_BREAK, TABLE, PARAGRAPH } from './model.js';
import { AtomRegistry } from './atoms.js';
import { Highlights, Decorations } from './decorations.js';
import { createLeaf, applyOpenAttrs, createContainer, createSpacer, fillLeaf, leafTag, placeRows, moveAtomSelection, boxAtom, followDirections, followDirection } from './render.js';
import { isFiller, offsetInLeaf, pointInLeaf, readLeafText } from './dom-map.js';
import {
  insertText, correctText, makeWay, deleteRange, deleteBackward, deleteForward, splitBlock, softBreak, setKind, toggleMarkRange,
  marksInRanges, insertTableAt, pasteBlocks, rangeToIR, pendingFormat,
} from './commands.js';
import { setMarkAttrIn } from './format-commands.js';
import { SelectionHistory } from './history.js';
import { formatKeymap, runFormat, taskMouseDown, linkClick, EXCLUSIVE } from './formatting.js';
import { findInputRule } from './input-rules.js';
import { spansBlocks, tabIndent } from './tab-indent.js';
import { textDelta, tableModel } from '../plugins/table-model.js';
import * as tableOps from '../plugins/table-ops.js';
import { changeTable } from './table-commands.js';
import { CellSelection } from './cell-selection.js';
import { forgetWords, wordsChanged } from './long-words.js';
import { fitTables, keepFocusOff, markMore, clipToTable, scrollTableTo } from './wide-table.js';
import { CutComments } from './cut-comments.js';
import { ContentsBlocks, withContents } from './contents.js';
import { NoteMarks, noteKeymap } from './note-marks.js';
import { keepingNotes } from './note-index.js';
import { irToClipboardHtml, irToText } from '../clipboard-html.js';
import { pasteIR, rangeToClipIR, withComments, readCopy, pastesAsPlain, urlToLink } from '../clipboard-paste.js';
import { pasteIntoCells } from './cell-paste.js';
import { irFromDataTransfer, readImageFiles, imageFilesOf, otherFilesOf, plainTextToIR, MAX_IMAGE_BYTES } from '../clipboard-transfer.js';
import { ImageUploads } from './image-upload.js';
import { WholeAtoms } from './whole-atoms.js';
import { computeIslandCharRange } from '../view.js';
import { withUndoGroup } from '../undo-group.js';
import { shownOfWindow } from './place.js';
import { t } from './phrases.js';
import { HeightMap } from '../canvas/heightmap.js';
import { MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE } from '../canvas/layout.js';
import { isMac, imeKey, keyCombos, normalizeCombo, baseKeymap, markKeymap, NATIVE_COMMANDS } from './keymap.js';
import { suggestContext } from './suggest.js';
import { keepingPage } from './page-attr.js';
import { Announcer } from './announce.js';
import { authorId } from '../author-id.js';
import { activeBy, holds, onScroll, parentOf, selectionBy } from './tree.js';

export { isMac };

const UNDO_COALESCE_MS = 500;
// What the text between two blocks is made of, here and in the mock.
const BLOCK_ENDS = /[\n\uFDD0\uFDD1]/;
const ESTIMATED_BLOCK_PX = 30;
const OVERSCAN_PX = 900;
const CARET_MARGIN_PX = 24;
// A focus this soon after a press on the text came from that press.
const PRESS_FOCUS_MS = 500;
// A running scroll moves the page in every frame. It is over when the page has
// stood still for some frames, since a busy page draws none and hears nothing of
// the scroll either, and for some time, since a fast screen draws them sooner
// than Firefox tells of the movement. That takes longest right after the view
// scrolled for the caret in the middle of it. `scrollend` would not tell: that
// scrolling fires it while the movement goes on.
const STILL_FRAMES = 6;
const STILL_MS = 100;
const STILL_AFTER_EDIT_MS = 1000;
const STRAY_KEYS_MS = 600;
const SOFT_BREAK_RE = new RegExp(SOFT_BREAK, 'g');

const BUILT_IN_KEYMAPS = [baseKeymap, markKeymap, formatKeymap, noteKeymap];
// What there is to do in a text that cannot be edited: select, and go to and
// from a note.
const READING_KEYMAPS = [baseKeymap, noteKeymap];
const PLAIN_PASTE = new Set(['Mod-Shift-v', 'Mod-Shift-Alt-v']);

const BACKWARD_DELETES = new Set(['deleteContentBackward', 'deleteWordBackward', 'deleteSoftLineBackward', 'deleteHardLineBackward']);
const FORWARD_DELETES = new Set(['deleteContentForward', 'deleteWordForward', 'deleteSoftLineForward', 'deleteHardLineForward']);
const RANGE_DELETES = new Set(['deleteByCut', 'deleteContent', 'deleteEntireSoftLine']);
// These go where Ctrl+Y finds them, as the browser's own do (its kill ring).
const KILLS = new Set(['deleteWordBackward', 'deleteWordForward', 'deleteSoftLineBackward', 'deleteSoftLineForward', 'deleteHardLineBackward', 'deleteHardLineForward']);
const DATA_INSERTS = new Set(['insertFromPaste', 'insertFromDrop', 'insertFromYank', 'insertFromPasteAsQuotation']);
const FORMAT_MARKS = { formatBold: MARK_BOLD, formatItalic: MARK_ITALIC, formatUnderline: MARK_UNDERLINE };
const NAV_KEY = /^(Mod-)?(Shift-)?(Alt-)?(ArrowUp|ArrowDown|ArrowLeft|ArrowRight|PageUp|PageDown|Home|End)$/;

// A field or button a host drew inside an atom: its keys, clicks and input
// are its own, not edits of the document around it.
function inWidgetControl(node) {
  return Boolean(node?.closest?.('[data-tpw-atom] :is(input, textarea, select, button, [contenteditable="true"])'));
}

// Whether a peer's batch may add, take or change a block. A step that is not
// known here counts as one that does.
function movesBlocks(batch) {
  const inLine = (c) => c.mark || c.markAttr || c.replace?.sections.every((s) => !BLOCK_ENDS.test((s.replace?.insert ?? '') + (s.replace?.deleted ?? '')));
  return !(batch.changes ?? [null]).every((c) => c && inLine(c));
}

export class DomView {
  // `opts.readOnly` starts the view read-only (see setReadOnly) and
  // `opts.mode` in 'suggest' or 'view' (see setMode). `opts.keymap` false
  // leaves the built-in shortcuts out; a list of names leaves out those
  // ('base-keymap', 'formatting-keymap', 'format-keymap'). `opts.atoms` adds
  // kinds of paragraph drawn as one object (atoms.js).
  constructor(root, editor, opts = {}) {
    this.root = root;
    this.doc = root.ownerDocument;
    this.editor = editor;
    this.atoms = new AtomRegistry(opts.atoms);
    this.index = new ModelIndex(editor, this.atoms);
    this.model = this.index.model;
    this._author = opts.authorId ?? (() => 1);
    this.scroller = opts.scroller ?? root.parentElement;
    this.virtualizeAbove = opts.virtualizeAbove ?? 2000;
    this.onTransaction = opts.onTransaction ?? (() => {});
    this.onChange = opts.onChange ?? (() => {});
    this.onSelectionChange = opts.onSelectionChange ?? (() => {});
    this.onRender = opts.onRender ?? (() => {});
    this.onFocus = opts.onFocus ?? (() => {});
    this.onBlur = opts.onBlur ?? (() => {});
    this.rows = [];
    this.leaves = [];
    this.sel = { anchor: 0, head: 0 };
    this.stickyMarks = null;
    this.history = new SelectionHistory(editor);
    this._toldSeq = editor.changeSeq();
    this._untold = [];
    this._telling = false;
    this._destroyed = false;
    this._readOnly = Boolean(opts.readOnly) || opts.mode === 'view';
    this._locked = this._readOnly;
    this._covered = false;
    this._suggesting = opts.mode === 'suggest';
    this._entries = [];
    this._plugins = [];
    this.highlights = new Highlights(this);
    this.decorations = new Decorations(this);
    const leftOut = opts.keymap === false ? BUILT_IN_KEYMAPS.map((p) => p.name) : Array.isArray(opts.keymap) ? opts.keymap : [];
    for (const plugin of BUILT_IN_KEYMAPS) if (!leftOut.includes(plugin.name)) this._addPlugin(plugin, 1);
    this.composing = null;
    this.uploads = new ImageUploads(this);
    this._whole = new WholeAtoms(this);
    // What is being dragged out of this view, set by drag-move.js: {ir, ...}.
    this.dragging = null;
    this.cutComments = new CutComments();
    this.contents = new ContentsBlocks(this);
    this.notes = new NoteMarks(this);
    this._lastDomSel = null;
    this._heights = null;
    // How far each table is scrolled sideways, by block index, for one that
    // goes out of a long document's window and comes back.
    this._across = new Map();
    this._ranges = [];
    // What touchedSince() said when `rows` were read.
    this._readSeq = 0;
    // Another number whenever a draw changed more than the text of one block,
    // so what was worked out about the blocks may no longer hold.
    this.shapeSeq = 0;
    this._rendering = false;
    this.stats = { lastInputMs: 0, inputMs: [], lastRenderMs: 0, renders: 0, rebuiltLeaves: 0 };
    if (typeof editor.setUndoCoalesceMs === 'function') editor.setUndoCoalesceMs(UNDO_COALESCE_MS);

    // What the host had on the root, for destroy to put back.
    this._rootAttrs = ['role', 'aria-multiline', 'aria-readonly', 'aria-description', 'spellcheck', 'tabindex', 'dir'].map((name) => [name, root.getAttribute(name)]);
    root.setAttribute('role', 'textbox');
    root.setAttribute('aria-multiline', 'true');
    root.spellcheck = true;
    // A block or table that runs right to left says so itself. From a page
    // that does, the others would take the order of their columns and the side
    // of their bullets, unlike what peers see and the arrow keys go by.
    root.dir = 'ltr';
    root.classList.add('tpw-dom');
    this._applyReadOnly();
    this._announcer = new Announcer(root);

    this.cells = new CellSelection(this);
    this._observer = new MutationObserver((records) => this._onMutations(records));
    this._bind();
    this._sync();
    this._observer.observe(root, { childList: true, characterData: true, subtree: true });
    const first = this.leaves[0];
    if (first) this.sel = { anchor: first.start, head: first.start };
    this.uploads.begin();
  }

  // --- public surface (also what the input-rule and table-ops plugins call)

  authorId() {
    return authorId(this._author());
  }

  // Adds a plugin and returns a function that takes it out again. All parts
  // are optional: { name, keymap, inputRules, init(view), destroy(view),
  // readOnlyChanged(view, on), highlights, decorate(view, range) } and the
  // ones below; decorations.js describes the last two. Keymaps run in the
  // order they were added, after the built-in ones, or before them (and
  // before the keys the view handles for tables and lists) with
  // { priority: 'high' }. A handler returns true when it took the key.
  // destroy runs once, on removal or when the view goes.
  //
  // For pasted and dropped content, as clipboard IR (see clipboard-ir.js;
  // empty for files, which the event has):
  //   transformPasted(ir)               returns the IR to use instead
  //   handlePaste(view, event, ir)      true when it did the paste itself
  //   handleDrop(view, event, ir, pos)  the same for a drop at `pos`
  //   uploadImage(file)                 a promise of the file's address. The
  //                                     document then never holds the bytes.
  use(plugin, { priority } = {}) {
    if (this._destroyed) return () => {};
    const entry = this._addPlugin(plugin, priority === 'high' ? 0 : 2);
    try {
      plugin.init?.(this);
    } catch (err) {
      // The caller gets no function to take it out with.
      this._removePlugin(entry);
      throw err;
    }
    return () => this._removePlugin(entry);
  }

  _addPlugin(plugin, rank) {
    const keys = new Map();
    for (const [name, handler] of Object.entries(plugin.keymap ?? {})) keys.set(normalizeCombo(name), handler);
    const undefine = plugin.highlights && this.highlights.define(plugin.highlights);
    const entry = { plugin, rank, keys, undefine };
    const at = this._entries.findIndex((x) => x.rank > rank);
    this._entries.splice(at < 0 ? this._entries.length : at, 0, entry);
    this._plugins = this._entries.map((x) => x.plugin);
    if (plugin.decorate) this.decorations.schedule();
    return entry;
  }

  _removePlugin(entry) {
    const at = this._entries.indexOf(entry);
    if (at < 0) return;
    this._entries.splice(at, 1);
    this._plugins = this._entries.map((x) => x.plugin);
    entry.undefine?.();
    if (entry.plugin.decorate) this.decorations.schedule();
    try {
      entry.plugin.destroy?.(this);
    } catch (err) {
      // One broken plugin must not keep the others' listeners alive.
      console.error(`Plugin ${entry.plugin.name ?? ''}: destroy failed`, err);
    }
  }

  // Of what has happened already, so one that throws stops nothing.
  _tellPlugins(hook, value) {
    for (const { plugin } of [...this._entries]) {
      try {
        plugin[hook]?.(this, value);
      } catch (err) {
        console.error(`Plugin ${plugin.name ?? ''}: ${hook} failed`, err);
      }
    }
  }

  get readOnly() {
    return this._readOnly;
  }

  // Read-only turns off every way the user or a command can change the
  // document. Selecting, copying, finding, following links and applying
  // peers' edits go on. A composition in progress is committed first.
  setReadOnly(on) {
    if (this._destroyed) return;
    this._locked = Boolean(on);
    this._lock(this._locked || this._covered, true);
  }

  // Whether setReadOnly or setMode locked it, whatever covers it now.
  get locked() {
    return this._locked;
  }

  get covered() {
    return this._covered;
  }

  // Read-only for as long as something else is shown in its place, such as an
  // earlier version. What the host sets meanwhile holds afterwards.
  setCovered(on) {
    if (this._destroyed) return;
    this._covered = Boolean(on);
    this._lock(this._locked || this._covered, false);
  }

  _lock(on, say) {
    if (on === this._readOnly) return;
    this._flushComposition();
    this._syncSelFromDom();
    this._readOnly = on;
    this.stickyMarks = null;
    if (say) this.announce(t(on ? 'editor.locked' : 'editor.unlocked'), { key: 'mode' });
    // The page can have lost its selection while no caret was needed. Asked
    // before the text is editable again, since Firefox then puts a caret of
    // its own at the start.
    const lost = !on && this.hasFocus() && !selectionBy(this.root)?.rangeCount;
    this._applyReadOnly();
    if (lost) this._restoreSelection(true);
    this.keepingFocus(() => {
      this._tellPlugins('readOnlyChanged', on);
      this._tellPlugins('modeChanged', this.mode);
      this.onSelectionChange(this.getSelection());
    });
  }

  // 'edit', 'suggest' or 'view'.
  get mode() {
    return this._readOnly ? 'view' : this._suggesting ? 'suggest' : 'edit';
  }

  // Whether edits are suggestions, or will be once it is no longer read-only.
  get suggesting() {
    return this._suggesting;
  }

  // In 'suggest' mode typing, deleting, Enter, paste and formatting do not
  // change the text for good: they leave suggestions for someone to accept or
  // reject (see suggest.js), and so do table rows, columns and header rows.
  // Merged cells, column widths and a host's own applyUntracked edits apply
  // directly, as in 'edit', the first two with a 'tpw-unmarked-change' event on
  // the root whose detail.what names them. 'view' is read-only, and a view
  // unlocked with setReadOnly(false) is back in the mode it was in. A word
  // being composed belongs to the mode it is committed in, so one begun
  // before suggest mode was turned on becomes a suggestion, and one begun in
  // suggest mode is committed before that mode ends. Plugins hear of every
  // change through modeChanged(view, mode).
  setMode(mode) {
    if (this._destroyed || !['edit', 'suggest', 'view'].includes(mode)) return;
    if (this._covered) {
      this._locked = mode === 'view';
      if (!this._locked) this._suggesting = mode === 'suggest';
      return;
    }
    if (mode === this.mode) return;
    if (mode === 'view') {
      this.setReadOnly(true);
      return;
    }
    if (this._suggesting && mode === 'edit') this._flushComposition();
    this._suggesting = mode === 'suggest';
    if (this._readOnly) {
      this.setReadOnly(false);
      return;
    }
    this._tellPlugins('modeChanged', mode);
    this.onSelectionChange(this.getSelection());
  }

  _applyReadOnly() {
    const { root } = this;
    const on = this._readOnly;
    // A root that is not editable needs a tabindex to take focus, which
    // Mod+A and copying from the keyboard depend on. Set before
    // contenteditable goes, so a focused root stays focused.
    const [, hostTabindex] = this._rootAttrs.find(([name]) => name === 'tabindex');
    if (on && hostTabindex === null) root.setAttribute('tabindex', '0');
    root.setAttribute('contenteditable', on ? 'false' : 'true');
    if (on) root.setAttribute('aria-readonly', 'true');
    else root.removeAttribute('aria-readonly');
    if (!on && hostTabindex === null) root.removeAttribute('tabindex');
    const [, hostDescription] = this._rootAttrs.find(([name]) => name === 'aria-description');
    if (hostDescription === null) {
      if (on) root.removeAttribute('aria-description');
      else root.setAttribute('aria-description', t('editor.leave'));
    }
    this.contents.readOnlyChanged();
    this.notes.drew(true);
  }

  // Every path that changes the document asks this first.
  _canEdit() {
    return !this._readOnly && !this._destroyed;
  }

  focus() {
    if (this._destroyed) return;
    // Who comes here by a button of their own means the next key for the text.
    this._stray?.abort();
    this.root.focus({ preventScroll: true });
    this._restoreSelection(true);
  }

  // Runs `fn`, which redraws controls for something the user did not do. If the
  // one with the focus goes or is turned off, the text gets it: from the page's
  // body no key would reach the editor.
  keepingFocus(fn) {
    const { body } = this.doc;
    const was = activeBy(this.root);
    fn();
    if (!was || was === body || this._destroyed || this.root.contains(was)) return;
    const now = activeBy(this.root);
    const lost = now === was ? was.disabled || !was.getClientRects().length : !now || now === body;
    if (lost) this.takeFocus();
  }

  // Focuses the text in place of a control that has just gone. The keys still
  // on their way to that, the rest of a word or an Enter, must not edit the
  // text, so none does until the first pause.
  takeFocus() {
    this.focus();
    const stray = new AbortController();
    this._stray = stray;
    const opts = { capture: true, signal: stray.signal };
    let last = performance.now();
    this.root.addEventListener('mousedown', () => stray.abort(), opts);
    this.root.addEventListener('keydown', (e) => {
      // When it was pressed: a busy page hears of it later.
      const now = e.timeStamp;
      if (now - last > STRAY_KEYS_MS) stray.abort();
      else if (!e.ctrlKey && !e.metaKey && (e.key.length === 1 || /^(Enter|Backspace|Delete)$/.test(e.key))) {
        last = now;
        e.preventDefault();
        e.stopPropagation();
      }
    }, opts);
  }

  hasFocus() {
    // In a shadow root the document's active element is the element that
    // holds that root, so the tree the text is in is asked.
    const active = activeBy(this.root);
    return active === this.root || this.root.contains(active);
  }

  getSelection() {
    // selectionchange arrives as a later task, so a caller right after a
    // native caret move would otherwise read the previous selection.
    // The event then finds nothing new, so it has to be told.
    if (!this.composing && !this._rendering && !this._destroyed && this._syncSelFromDom()) this._movedEarly = true;
    return { ...this.sel };
  }

  setSelection(anchor, head = anchor) {
    if (this._destroyed) return;
    this._select(anchor, head);
    if (!this._leftAlone) this._scrollSelectionIntoView();
    this.onSelectionChange(this.getSelection());
  }

  _select(anchor, head) {
    this.cells.drop();
    this.sel = { anchor, head };
    this._ensureRendered();
    this.sel = this._normalizeSel(this.sel);
    this.stickyMarks = null;
    this._restoreSelection(!this._leftAlone);
  }

  setCaret(pos) {
    this.setSelection(pos, pos);
  }

  // The window stays where it is: whoever selects everything goes on
  // reading there, and the end of the document is no place they asked for.
  selectAll() {
    if (this._destroyed) return false;
    const first = this.index.firstLeaf();
    const last = this.index.lastLeaf();
    if (first && last) {
      this._select(first.start, last.start + last.len);
      this.onSelectionChange(this.getSelection());
    }
    return true;
  }

  // Runs `fn(ctx, from, to, sel)` over the current selection as one
  // undoable step. It may return the selection to show; without one the
  // selection stays on its text. For formatting modules outside this file
  // and for hosts. False when nothing changed, which includes a read-only
  // view.
  command(fn, kind = 'format') {
    if (!this._canEdit()) return false;
    this._syncSelFromDom();
    const { from, to } = this._range();
    const sel = { ...this.sel };
    return this._run((ctx) => withUndoGroup(this.editor, () => fn(ctx, from, to, sel)), kind);
  }

  // Valued marks (colour, highlight, ...) picked at a caret wait for the
  // next typed text like stickyMarks, and every place that drops the
  // pending marks drops these with them.
  get stickyMarks() {
    return this._stickyMarks;
  }

  set stickyMarks(v) {
    this._stickyMarks = v;
    this._handedOn = null;
    if (v === null) this.stickyAttrs = null;
  }

  // Re-reads the rendered window from the core. Plugins call this after
  // changing the editor directly.
  refresh() {
    if (this._destroyed) return;
    this._sync();
    this.sel = this._normalizeSel(this.sel);
    this._restoreSelection(false);
  }

  // Runs the plugins' decorate() again, for one whose answer changed without
  // the document changing.
  redecorate() {
    if (!this._destroyed) this.decorations.schedule();
  }

  // The blocks of text overlapping [from, to], in order, whether rendered or
  // not: { idx, kind, depth, attrs, text, pos }, `pos` where the text starts.
  // Atoms are left out, their text is not what the reader sees.
  textBlocks(from, to) {
    if (this._destroyed) return [];
    const first = this._leafRowAt(from);
    const last = first && this._leafRowAt(to);
    const drawn = last && this._ranges.some(([a, b]) => first.idx >= a && last.idx < b);
    const leaves = drawn ? this.leaves.slice(this.leaves.indexOf(first), this.leaves.indexOf(last) + 1) : this.index.leavesIn(from, to);
    return leaves
      .filter((r) => !r.atom)
      .map(({ idx, kind, depth, attrs, text, start }) => ({ idx, kind, depth, attrs, text, pos: start }));
  }

  notifyChange(kind = 'edit') {
    if (this._destroyed) return;
    if (this._ruleBefore) {
      this.history.record({ before: this._ruleBefore, after: { ...this.sel } });
      this._ruleBefore = null;
    }
    this._tell(kind);
  }

  // Every change of the document reaches the host here, as one event for
  // onTransaction and onChange both: { kind, remote, seq, changes, selection }.
  // `changes` are the text changes since the event before this one, in the
  // form of the editor's lastChanges(): empty when only formatting changed,
  // null when another document was loaded or the feed no longer reaches back.
  _tell(kind, remote = false) {
    this._noteChange(kind, remote);
    this._flushChanges();
  }

  _noteChange(kind, remote) {
    const seq = this.editor.changeSeq();
    const changes = seq === this._toldSeq ? [] : this.editor.changesSince(this._toldSeq);
    this._toldSeq = seq;
    this._untold.push({ kind, remote, seq, changes, selection: { ...this.sel } });
  }

  // A handler may edit. That edit waits for its turn, so every handler sees
  // the events in the order of their seq. One that throws must neither leave
  // the view half updated nor make a transport think the batch it delivered
  // was refused, so the error goes to the page instead of the caller.
  _flushChanges() {
    if (this._telling) return;
    this._telling = true;
    while (this._untold.length) {
      const event = this._untold.shift();
      for (const name of ['onChange', 'onTransaction']) {
        try {
          this[name](event);
        } catch (err) {
          setTimeout(() => {
            throw err;
          });
        }
      }
    }
    this._telling = false;
  }

  // `positions` taken when the editor's changeSeq() (or an event's `seq`)
  // was `sinceSeq`, moved to where their text is now. Text put in exactly at
  // a position goes before it, or after it with a negative `assoc`. Null
  // when the document was replaced or the feed no longer reaches back.
  mapPositions(positions, sinceSeq, assoc = 1) {
    if (this._destroyed) return null;
    const out = this.editor.mapPositions(Array.from(positions), sinceSeq, assoc);
    return out && Array.from(out);
  }

  // Applies a batch from the collab authority. The core rebases it over the
  // unconfirmed local steps; the view re-renders the blocks whose signature
  // changed and moves the local selection, the undo selections and `extra`
  // with the text. `extra` comes back mapped, which is what Hub and
  // WsTransport expect from collabReceive (see routeRemote in collab.js).
  // A block under an IME composition keeps its DOM until compositionend,
  // which rebases the composed text onto whatever peers did to it meanwhile.
  //
  // In place of one batch of a peer's it takes several, as anything `for...of`
  // goes through. They go in one after the other and are drawn and told of
  // once: a client that was offline for long has thousands to catch up on.
  applyRemote(batch, own = false, extra = []) {
    if (this._destroyed) return Array.from(extra);
    if (own) {
      this._whole.confirming();
      return Array.from(this.editor.collabReceive(batch, true, extra));
    }
    let mapped = Array.from(extra);
    // Where the caret was when what is not drawn yet began to go in.
    let head = null;
    const draw = () => {
      if (head === null) return;
      const was = head;
      head = null;
      this._drawOthers(was);
      this._tell('remote', true);
      this.onSelectionChange(this.getSelection());
    };
    try {
      for (const b of Symbol.iterator in batch ? batch : [batch]) {
        // A host that heard of the last ones may have closed the view.
        if (this._destroyed) break;
        if (head === null) this._beforeRemote();
        const at = this.sel.head;
        mapped = this._receive(b, mapped);
        head ??= at;
        // A caret whose block went finds its place among those around it now,
        // not among those there are after the next batches.
        if (movesBlocks(b)) draw();
      }
    } finally {
      // Those before one that the core refuses are in.
      draw();
    }
    return mapped;
  }

  _beforeRemote() {
    const c = this.composing;
    if (!c) this._syncSelFromDom();
    else if (!c.base) this._captureCompositionBase(c);
    // An edit made on the editor directly and never announced is the host's,
    // not part of the batch.
    if (this.editor.changeSeq() !== this._toldSeq) this._noteChange('edit', false);
    this._whole.note({ remote: true });
  }

  // Has the core take in a peer's batch, and moves the selection and all else
  // that is kept by position. Returns where `extra` is then.
  _receive(batch, extra) {
    const c = this.composing;
    const hist = this.history.positions();
    const probes = c?.base?.probes ?? [];
    const cellPos = this.cells.positions();
    this.uploads.hear(batch);
    const seq = this.editor.changeSeq();
    const { anchor, head } = this.sel;
    const out = Array.from(this.editor.collabReceive(batch, false, [anchor, head, ...extra, ...hist, ...probes, ...cellPos]));
    let i = 2;
    const [from, to] = this._caretsSince(seq, [anchor, head], out.slice(0, 2));
    this.sel = { anchor: from, head: to };
    const mapped = out.slice(i, (i += extra.length));
    this.history.remap(this._caretsSince(seq, hist, out.slice(i, (i += hist.length))));
    if (c?.base) {
      const { carets } = c.base;
      c.base.probes = out.slice(i, i + probes.length);
      c.base.carets = Array.from(this.editor.mapCarets(carets, seq, this.authorId()) ?? c.base.probes);
    }
    this.cells.remap(out.slice(i + probes.length));
    return mapped;
  }

  // Draws a change that was not the user's, made while the caret was at `head`.
  _drawOthers(head) {
    const seen = this._caretSeen?.head === head;
    this._sync();
    this._ensureRendered();
    this.sel = this._normalizeSel(this.sel);
    this._restoreSelection(false);
    if (seen) this._caretSeen.head = this.sel.head;
    this._followCaret();
  }

  // Where `ends`, the two ends of selections in turn, are after a peer's batch
  // that came in since `seq`. `moved` has each behind what was put in at it.
  // That stays so for the ends of a range, but a caret right behind the user's
  // own text stays there, for the word they are typing to go on in one piece.
  _caretsSince(seq, ends, moved) {
    const carets = this.editor.mapCarets(ends, seq, this.authorId());
    return carets ? moved.map((p, i) => (ends[i] === ends[i ^ 1] ? carets[i] : p)) : moved;
  }

  // Runs `edit(editor)` as a change the user did not make (a host's
  // autocorrect, a link it resolved): undo skips it and takes the user's own
  // last edit, and the selection and the undo selections move with the text
  // it changed, read back from the core's change feed. `edit` may make any
  // number of core calls; what it did before it threw is kept and shown.
  // Like a peer's batch, it leaves an IME composition alone. `kind` is what
  // the event says.
  applyUntracked(edit, kind = 'edit') {
    if (this._destroyed) return;
    const c = this.composing;
    if (!c) this._syncSelFromDom();
    else if (!c.base) this._captureCompositionBase(c);
    const editor = this.editor;
    const seq = editor.changeSeq();
    editor.beginUntracked();
    try {
      edit(editor, this._ctx());
    } finally {
      editor.endUntracked();
      this._followUntracked(seq, kind);
    }
  }

  _followUntracked(seq, kind) {
    const { head } = this.sel;
    const c = this.composing;
    const hist = this.history.positions();
    const probes = c?.base?.probes ?? [];
    const cellPos = this.cells.positions();
    const out = this.editor.mapPositions([this.sel.anchor, this.sel.head, ...hist, ...probes, ...cellPos], seq);
    if (out) {
      const mapped = Array.from(out);
      let i = 2;
      this.sel = { anchor: mapped[0], head: mapped[1] };
      this.history.remap(mapped.slice(i, (i += hist.length)));
      if (c?.base) c.base.carets = c.base.probes = mapped.slice(i, i + probes.length);
      this.cells.remap(mapped.slice(i + probes.length));
    } else {
      // Another document was loaded: nothing from the last one has a place in
      // it, and its undo steps are counted from the start again.
      if (c?.el?.tpwRow) c.el.tpwRow.sig = '';
      this.composing = null;
      this.history = new SelectionHistory(this.editor);
      this.cells._clear();
      this.cutComments.forget();
      this.sel = { anchor: 0, head: 0 };
    }
    this._drawOthers(head);
    this._tell(kind);
    this.onSelectionChange(this.getSelection());
  }

  islandCharRange(firstIdx, span) {
    return computeIslandCharRange(this.editor, { firstIdx }, { length: span });
  }

  // Takes the view off its root: listeners, plugins, attributes and content
  // go, and every public method does nothing from here on. The editor is
  // the host's and stays as it is.
  destroy() {
    if (this._destroyed) return;
    this._flushComposition();
    try {
      this.uploads.giveUp();
    } catch (error) {
      // The host may have freed the editor already.
      console.error(error);
    }
    for (const entry of [...this._entries].reverse()) this._removePlugin(entry);
    this._destroyed = true;
    this._announcer.destroy();
    this._observer.disconnect();
    this._sizes.disconnect();
    this._scrolls.abort();
    for (const [target, type, fn, opts] of this._listeners) target.removeEventListener(type, fn, opts);
    this.contents.destroy();
    this.notes.destroy();
    this.cells.drop();
    this.cells._endDrag();
    this.decorations.destroy();
    this.highlights.destroy();
    cancelAnimationFrame(this._windowFrame);
    this._heights = null;
    const { root } = this;
    root.removeAttribute('contenteditable');
    for (const [name, value] of this._rootAttrs) {
      if (value === null) root.removeAttribute(name);
      else root.setAttribute(name, value);
    }
    root.classList.remove('tpw-dom', 'tpw-cellsel', 'tpw-focused');
    root.textContent = '';
    this.rows = [];
    this.leaves = [];
  }

  activeMarks() {
    if (this._destroyed) return 0;
    const { from, to } = this._range();
    if (from === to) return this.stickyMarks ?? this.editor.marksAt(from);
    return marksInRanges(this.index, this.selectionRanges());
  }

  // How many images are on their way to the host's storage. A page that closes
  // now loses them.
  get uploading() {
    return this.uploads.pending.size;
  }

  // Whether changes reach the peers and theirs reach this view. Say false
  // while they do not: what peers have said nothing about for a while, such
  // as an upload of theirs, is given up as lost.
  setConnected(on) {
    on = Boolean(on);
    // Not of the first connection, which nobody waits for word of.
    if (this._online !== undefined && this._online !== on) this.announce(t(on ? 'editor.online' : 'editor.offline'), { key: 'connection' });
    if (on || this._online !== undefined) this._online = on;
    this.uploads.connected = on;
  }

  // Tells `message` to a screen reader, once it is through with what it is
  // reading. For what the user did or has to know and could not hear of
  // otherwise, not for each edit of theirs or of a peer's. One with the same
  // `key` as a message still waiting takes its place, after `wait` ms.
  announce(message, opts) {
    if (!this._destroyed) this._announcer.say(message, opts);
  }

  // The ranges a formatting command covers: one per selected cell, since the
  // text between two cells of a column belongs to other columns, or the
  // selection itself. `whole` marks a cell's, which has all its blocks.
  selectionRanges() {
    return this.cells.ranges() ?? [this._range()];
  }

  activeBlockKind() {
    if (this._destroyed) return PARAGRAPH;
    const leaf = this._leafRowAt(this.sel.head) ?? this.index.leafAt(this.sel.head);
    return leaf ? leaf.kind : PARAGRAPH;
  }

  // Empty selection arms or disarms the mark for the next typed text, as
  // in every word processor; a range toggles it over the whole range. Sub
  // and sup disarm each other, as the core does over a range.
  toggleMark(bit) {
    if (!this._canEdit()) return false;
    this._syncSelFromDom();
    if (this.cells.active && this.cells.toggleMark(bit)) return true;
    const { from, to } = this._range();
    if (from === to) {
      const base = this.stickyMarks ?? this.editor.marksAt(from);
      this.stickyMarks = base & bit ? base & ~bit : (base & ~(EXCLUSIVE[bit] ?? 0)) | bit;
      this.onSelectionChange(this.getSelection());
      return true;
    }
    this._run((ctx) => toggleMarkRange(ctx, from, to, bit), 'mark');
    return true;
  }

  setBlockKind(kind) {
    if (!this._canEdit()) return;
    runFormat(this, (ctx, from, to) => setKind(ctx, from, to, kind), 'block');
  }

  insertTable(rows, cols) {
    if (!this._canEdit()) return;
    this._run((ctx) => insertTableAt(ctx, this.sel.head, rows, cols), 'block');
  }

  undo() {
    if (!this._canEdit()) return false;
    this._flushComposition();
    const r = this.history.undo();
    this._whole.note();
    const from = this.index.leafAt(this.sel.head)?.idx;
    const pos = this.editor.undo();
    if (pos === -1) return false;
    this._afterHistory(r ? r.before : { anchor: pos, head: pos }, 'undo');
    this._sayHistory('editor.undone', 'editor.undoneAt', from);
    this._whole.settle();
    return true;
  }

  redo() {
    if (!this._canEdit()) return false;
    this._flushComposition();
    const r = this.history.redo();
    this._whole.note();
    const from = this.index.leafAt(this.sel.head)?.idx;
    const pos = this.editor.redo();
    if (pos === -1) return false;
    this._afterHistory(r ? r.after : { anchor: pos, head: pos }, 'redo');
    this._sayHistory('editor.redone', 'editor.redoneAt', from);
    this._whole.settle();
    return true;
  }

  // `whatAt` takes the line it was in, if that is not where the caret was.
  _sayHistory(what, whatAt, from) {
    const leaf = this.index.leafAt(this.sel.head);
    const line = leaf && leaf.idx !== from ? leaf.text.trim().slice(0, 80) : '';
    this.announce(line ? t(whatAt, line) : t(what), { key: 'history' });
  }

  // For a host's undo and redo buttons; onChange reports every edit that
  // can change the answer.
  canUndo() {
    return this._canEdit() && this.editor.canUndo();
  }

  canRedo() {
    return this._canEdit() && this.editor.canRedo();
  }

  // Model position <-> DOM point, for tests and overlays.
  posToDom(pos) {
    const leaf = this._leafRowAt(pos);
    if (!leaf || !leaf.el) return null;
    return pointInLeaf(leaf.el, Math.max(0, Math.min(leaf.len, pos - leaf.start)));
  }

  // The same as a place for the browser's caret. On an empty last line the
  // browsers put it before the filler. From the end of the text Firefox gets
  // there first, so that Shift and an arrow would seem to do nothing.
  _caretSpot(pos) {
    const at = this.posToDom(pos);
    if (at?.node.nodeType !== 3 || at.offset < at.node.data.length) return at;
    let last = at.node;
    while (!last.nextSibling && last.parentNode !== this.root) last = last.parentNode;
    const next = last.nextSibling;
    return next && isFiller(next) ? { node: next.parentNode, offset: [...next.parentNode.childNodes].indexOf(next) } : at;
  }

  domToPos(node, offset) {
    return this._posFromDom(node, offset);
  }

  // The table holding the selection, as {table row, grid of cells (each
  // {row, leaves}), here: {r, c}}, or null.
  tableAtSelection() {
    return this._tableAt(this._leafRowAt(this.sel.head));
  }

  // The drawn table the caret is in, as { el, grid, cell }, or null, for what
  // is shown of it after every key: the core reads a long table to its end to
  // give its grid. Only where a cell is in the table, its spans and the
  // attributes hold. The positions are from before the last of the typing.
  tableShape() {
    const { editor } = this;
    const td = this._leafRowAt(this.sel.head)?.el.closest('td');
    const at = td?.tpwRow?.idx;
    if (at === undefined || typeof editor.tableAt !== 'function') return null;
    if (this._shape?.seq !== this.shapeSeq || !this._shape.cells.has(at)) {
      const grid = editor.tableAt(this.sel.head);
      if (!grid) return null;
      this._shape = { seq: this.shapeSeq, grid, cells: new Map(grid.cells.map((c) => [c.index, c])) };
    }
    // None in a table in a cell, which is drawn as paragraphs of the cell.
    const cell = this._shape.cells.get(at);
    return cell ? { el: td.closest('table'), grid: this._shape.grid, cell } : null;
  }

  // Row and column ops through the editor's native table API when it has
  // one, which keeps marks and attributes; otherwise through table-ops.js,
  // whose rebuild splits each cell's '\n'-joined text back into paragraphs.
  // Null when nothing changed.
  tableOp(op, at, cross) {
    if (!this._canEdit()) return null;
    this._syncSelFromDom();
    const t = this.tableAtSelection();
    if (!t) return null;
    const entries = this.rows.slice(t.rowIndex).filter((r) => !r.spacer);
    const model = tableModel(entries, 0);
    model.grid.forEach((row, r) => row.forEach((cell, c) => {
      if (cell) cell.text = (t.grid[r]?.[c]?.leaves ?? []).map((l) => l.text).join('\n');
    }));
    const here = t.here ?? { r: 0, c: 0 };
    const before = this._selBefore();
    const crossDefault = /Row$/.test(op) ? here.c : here.r;
    const index = at ?? (/Row$/.test(op) ? here.r : here.c);
    let caret;
    let keep = false;
    if (this.editor.tableAt?.(this.sel.head)) {
      const ctx = this._ctx();
      const change = this._keepingNotes(ctx, () => keepingPage(this.editor, ctx.author, () => changeTable(ctx, op, this.sel.head, index, index, cross ?? crossDefault)));
      if (!change) return null;
      ({ caret, keep = false } = change);
    } else caret = tableOps[op](this, model, t.table.idx, index, cross ?? crossDefault).caretPos;
    const after = keep ? before : { anchor: caret, head: caret };
    this.history.record({ before, after });
    this._afterHistory(after, 'block');
    return { caretPos: caret };
  }

  // --- events

  _bind() {
    this._listeners = [];
    this._scrolls = new AbortController();
    const on = (target, type, fn, opts) => {
      const bound = (e) => {
        if (!inWidgetControl(e.target)) fn.call(this, e);
      };
      target.addEventListener(type, bound, opts);
      this._listeners.push([target, type, bound, opts]);
    };
    on(this.root, 'beforeinput', this._onBeforeInput);
    on(this.root, 'keydown', this._onKeyDown);
    on(this.root, 'keyup', () => (this._keyAt = null));
    on(this.root, 'compositionstart', this._onCompositionStart);
    on(this.root, 'compositionend', this._onCompositionEnd);
    on(this.root, 'paste', this._onPaste);
    on(this.root, 'copy', this._onCopy);
    on(this.root, 'cut', this._onCut);
    on(this.root, 'keydown', this._onClipboardKey);
    on(this.root, 'dragover', this._onDragOver);
    on(this.root, 'drop', this._onDrop);
    on(this.root, 'dragstart', this._onDragStart);
    on(this.root, 'pointerdown', this._onPress);
    on(this.root, 'mousedown', this._onPress);
    // Dragging text away cancels the pointer. After a tap the mouse's press comes
    // when the finger is up again.
    for (const type of ['pointerup', 'pointercancel', 'mouseup']) this.doc.addEventListener(type, () => (this._pressing = false), { capture: true, signal: this._scrolls.signal });
    // An on-screen keyboard has the word before the caret in a composition until
    // the next one, so a press on a button or a picture comes in the middle of
    // it, and what it does would go by text that the model does not have yet.
    this.doc.addEventListener('mousedown', (e) => {
      if (this.composing && !this.composing.el?.contains(e.composedPath()[0])) this._flushComposition();
    }, { capture: true, signal: this._scrolls.signal });
    on(this.root, 'mousedown', this._onMouseDown);
    on(this.root, 'click', (e) => {
      if (this._readOnly) {
        const click = (this._click = { x: e.clientX, y: e.clientY });
        // The browser has done its part by then.
        setTimeout(() => {
          if (this._click !== click || this._destroyed) return;
          this._onSelectionChange();
          this._click = null;
        });
      }
      linkClick(this, e);
    });
    on(this.doc, 'selectionchange', this._onSelectionChange);
    on(this.root, 'focus', this._onFocus);
    // It does not bubble.
    on(this.root, 'load', this._followCaret, true);
    on(this.root, 'blur', this._onBlur);
    for (const box of new Set([this.root.parentElement, this.scroller])) if (box) on(box, 'mousedown', this._onMarginDown);
    // Captured from the top, so whichever ancestor scrolls is heard.
    onScroll(this.root, (e) => {
      if (!inWidgetControl(e.target)) this._onScroll(e);
    }, this._scrolls.signal);
    on(this.doc, 'keydown', (e) => {
      if (e.key === 'Tab') keepFocusOff(this._tables());
    }, true);
    for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
      this.doc.addEventListener(type, (e) => {
        // A busy page can hear of the wheel after the keys that followed it.
        this._scrollRuns = e.timeStamp < this._typedAt;
        // A click may scroll too, by what the host does with it, and that is over
        // at once.
        if (type === 'wheel' || type === 'touchmove' || e.key?.startsWith('Page')) this._noteScroll();
      }, { capture: true, passive: true, signal: this._scrolls.signal });
    }
    // Tab types a tab, so the keyboard gets out of the text by Escape and then
    // Tab or Shift+Tab. Both are heard before anything that may stop them.
    this._mayLeave = this._leaves = false;
    this.doc.addEventListener('keydown', (e) => {
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
      this._leaves = this._mayLeave && e.key === 'Tab';
      this._mayLeave = false;
    }, { capture: true, signal: this._scrolls.signal });
    this.doc.addEventListener('pointerdown', () => (this._mayLeave = false), { capture: true, signal: this._scrolls.signal });
    on(this.root, 'keydown', (e) => {
      if (e.key === 'Escape' && !imeKey(e)) this._mayLeave = true;
    }, true);
    // Whether the user is working with a finger, which cannot hover, drag over
    // cells or press a second button. The mouse events a browser makes after a
    // tap have no pointer event of their own, so only a real mouse ends this, or
    // the keys that move the caret, which select in their own way.
    this.finger = false;
    for (const type of ['pointerdown', 'pointermove', 'keydown']) {
      this.doc.addEventListener(type, (e) => {
        if (type !== 'keydown') this.finger = e.pointerType === 'touch';
        else if (/^(Arrow|Page|Home$|End$)/.test(e.key)) this.finger = false;
      }, { capture: true, passive: true, signal: this._scrolls.signal });
    }
    this._still = STILL_FRAMES;
    this._late = [];
    this._sizes = new ResizeObserver(() => {
      this._onResize();
      this._followCaret();
    });
    this._sizes.observe(this.root);
    // The words of a table are as wide as the font that shows them.
    this.doc.fonts?.addEventListener('loadingdone', () => {
      const tables = this._tables();
      for (const t of tables) {
        forgetWords(t);
        t.tpwRoom = null;
      }
      if (tables.length) fitTables(tables, this.root);
    }, { signal: this._scrolls.signal });
    this._sized = new WeakSet();
    this._leftAt = new WeakMap();
    // The window has no size an observer could watch.
    const win = this.doc.defaultView;
    for (const w of [win, win.visualViewport]) w?.addEventListener('resize', () => this._followCaret(), { signal: this._scrolls.signal });
  }

  // The text got narrower, or an image above the window loaded. Frames run
  // their scroll handlers before this, so `_place` is where the user is.
  _onResize() {
    if (this._hidden()) return;
    const width = this.root.clientWidth;
    const tables = this._tables();
    // One without `tpwRoom` came while the editor was hidden.
    if (width !== this._width || tables.some((t) => !t.tpwRoom)) fitTables(tables, this.root);
    this._width = width;
    if (!this._heights) return;
    if (this._place) this._keepInView(this._place);
    this._scheduleWindow();
  }

  // --- focus

  _onPress(e) {
    this._pressedAt = performance.now();
    this._pressing = true;
    this._keyAt = null;
    this._plainPaste = false;
    // The user may mean the very place the caret strayed to.
    this._strayDomSel = null;
  }

  _onFocus() {
    this.root.classList.add('tpw-focused');
    // After this event the browser puts the caret at the document start,
    // unless a press chose where it goes.
    if (!this._pressing && performance.now() - (this._pressedAt ?? -Infinity) > PRESS_FOCUS_MS) {
      this._caretLost = true;
      setTimeout(() => this._recoverCaret());
    }
    this.onFocus();
  }

  _onBlur() {
    this.root.classList.remove('tpw-focused');
    this._pressedAt = undefined;
    this._pressing = false;
    this._keyAt = null;
    this._caretLost = false;
    this.onBlur();
  }

  // Puts the caret back where it was before focus came from elsewhere, and
  // the window with it: the browser scrolled to where it put the caret.
  _recoverCaret() {
    if (!this._caretLost || this._destroyed) return;
    this._caretLost = false;
    const ds = selectionBy(this.root);
    const last = this._lastDomSel;
    if (!this.hasFocus() || !this.rows[0]?.el.isConnected) return;
    if (ds && last && this._domSelKey(ds).every((v, i) => v === last[i])) return;
    this._restoreSelection(false);
    this._scrollSelectionIntoView();
  }

  // A press on the page beside or below the text, or on what surrounds the
  // page, goes to the nearest line. The browser would drop the focus.
  _onMarginDown(e) {
    const box = e.currentTarget;
    if (e.target !== box || e.button !== 0 || e.defaultPrevented) return;
    const r = box.getBoundingClientRect();
    // The box counts its width in its own pixels, which a host's zoom makes
    // larger or smaller than the window's.
    const k = this._boxScale(box);
    const onScrollbar = (e.clientX - r.left) / k - box.clientLeft >= box.clientWidth || (e.clientY - r.top) / k - box.clientTop >= box.clientHeight;
    if (onScrollbar) return;
    const pos = this._posNear(e.clientX, e.clientY);
    if (pos === null) return;
    e.preventDefault();
    this.root.focus({ preventScroll: true });
    this.setSelection(e.shiftKey ? this.sel.anchor : pos, pos);
  }

  // The position in the rendered text nearest to a point of the window.
  _posNear(x, y) {
    const off = (v, lo, hi) => Math.max(lo - v, v - hi, 0);
    let best = null;
    for (const leaf of this.leaves) {
      const r = clipToTable(leaf.el, leaf.el.getBoundingClientRect());
      if (!r) continue;
      const dy = off(y, r.top, r.bottom);
      const dx = off(x, r.left, r.right);
      if (!best || dy < best.dy || (dy === best.dy && dx < best.dx)) best = { leaf, r, dx, dy };
    }
    if (!best) return null;
    const { leaf, r } = best;
    const end = leaf.start + leaf.len;
    if (leaf === this.leaves[this.leaves.length - 1] && y > r.bottom) return end;
    const cx = Math.max(r.left + 1, Math.min(r.right - 1, x));
    const cy = Math.max(r.top + 1, Math.min(r.bottom - 1, y));
    // In a shadow root the browser answers with the element that holds the
    // root, unless it is told that it may look inside.
    const home = this.root.getRootNode();
    const at = this.doc.caretPositionFromPoint?.(cx, cy, home.host ? { shadowRoots: [home] } : undefined);
    const range = at ? null : this.doc.caretRangeFromPoint?.(cx, cy);
    const node = at?.offsetNode ?? range?.startContainer;
    if (!node || !leaf.el.contains(node)) return y > r.bottom ? end : leaf.start;
    return this._posFromDom(node, at ? at.offset : range.startOffset);
  }

  // What typing is one undo step goes by the pauses of the hand. A busy page
  // gets the keys late and all at once, so an edit has the time of its key.
  _now() {
    const now = Date.now();
    if (!this._keyAt) return now;
    // One and the same difference for every key, or two of them could come out
    // in the wrong order. The clock can be set and the computer can sleep.
    const apart = now - performance.now();
    if (!(Math.abs(apart - this._clocksApart) < 50)) this._clocksApart = apart;
    return Math.round(this._clocksApart + this._keyAt);
  }

  _ctx() {
    const time = this._now();
    const author = this.authorId();
    const suggest = this._suggesting ? suggestContext(author, time) : null;
    const tell = (what) => this.root.dispatchEvent(new CustomEvent('tpw-unmarked-change', { detail: { what } }));
    if (suggest) suggest.unmarked = tell;
    return { editor: this.editor, index: this.index, author, time, now: () => time, suggest, tell, refuse: (why) => this._sayOfNotes(t(why)) };
  }

  _range() {
    const { anchor, head } = this.sel;
    return { from: Math.min(anchor, head), to: Math.max(anchor, head) };
  }

  _marksArg() {
    return this.stickyMarks ?? -1;
  }

  _attrsArg() {
    return this.stickyAttrs ?? undefined;
  }

  // The selection for undo to go back to.
  _selBefore() {
    return { ...this.sel, ...(this.cells.active && { cells: true }) };
  }

  // Runs a command, re-renders, restores the selection and records the
  // before/after selections for undo.
  _run(fn, kind = 'edit') {
    if (!this._canEdit()) return false;
    const before = this._selBefore();
    const ctx = { ...this._ctx(), armed: this._armedFormat() };
    const was = [this.editor.changeSeq(), this.editor.undoStep()];
    const [content] = this.editor.touchedSince(0);
    let result;
    try {
      result = this._keepingNotes(ctx, () => keepingPage(this.editor, ctx.author, (dropPage) => fn({ ...ctx, dropPage })));
    } catch (err) {
      // What it did before it threw is there to see and to undo.
      const kept = this._selAfter(was);
      if (kept) this._show(before, kept, kind);
      throw err;
    }
    if (!Number.isInteger(result?.anchor)) result = this._selAfter(was);
    else if (this.editor.touchedSince(0)[0] === content) result = { ...result, selectOnly: true };
    if (!result) return false;
    this._show(before, result, kind);
    return true;
  }

  // Runs `edit` and has the notes follow the references that went or stayed.
  _keepingNotes(ctx, edit) {
    return keepingNotes(ctx, edit, (n) => this._sayOfNotes(n === 1 ? t('note.gone') : t('note.goneMany', n)));
  }

  // A plugin with `noteSays(view, message)` shows it. Null, for a command to
  // return.
  _sayOfNotes(message) {
    if (!this._offer('noteSays', message)) this.announce(message, { key: 'note' });
    return null;
  }

  // Where the selection is after what was changed since `changeSeq()` and
  // `undoStep()` were these, null when nothing was. The first counts changes
  // to text only.
  _selAfter([seq, step]) {
    const { editor, sel } = this;
    if (editor.changeSeq() === seq && editor.undoStep() === step) return null;
    const at = editor.mapPositions([sel.anchor, sel.head], seq);
    return at ? { anchor: at[0], head: at[1] } : { anchor: 0, head: 0 };
  }

  // For an edit that has to wait: a file to read, the browser's question about
  // the clipboard. Returns what runs it. The writer may have gone on to another
  // field by then, and the caret would take the keyboard away from there. The
  // edit is told whether they have. It goes in where it was asked for, before
  // what was typed there since, as it would have without the wait. Who has
  // selected something else meanwhile, or put the caret elsewhere, keeps that:
  // the next key is for there. Of two that wait for one place, the one asked for
  // first stands first, whichever is ready first. Without an edit nothing goes
  // in after all.
  _forLater() {
    const was = activeBy(this.root);
    this.getSelection();
    const asked = this._range();
    const mine = { at: [asked.from, asked.to], seq: this.editor.changeSeq() };
    const move = (one, assoc) => {
      const at = this.editor.mapPositions(one.at, one.seq, assoc);
      if (at) Object.assign(one, { at, seq: this.editor.changeSeq() });
      return at;
    };
    this._late.push(mine);
    return (edit) => {
      const i = this._late.indexOf(mine);
      this._late.splice(i, 1);
      if (!edit) return;
      this.getSelection();
      const { from, to } = this._range();
      const at = move(mine, -1);
      const after = this._late.slice(i);
      for (const one of after) move(one, -1);
      const moved = at && (at[0] !== from || at[1] !== to) ? { ...this.sel, cells: this.cells.active, seq: this.editor.changeSeq() } : null;
      const away = !this.hasFocus() && activeBy(this.root) !== was;
      this._leftAlone = away || Boolean(moved);
      try {
        if (moved) this._select(at[0], at[1]);
        edit(away);
      } finally {
        for (const one of after) move(one, 1);
        if (moved) this._selectAgain(moved);
        this._leftAlone = false;
      }
    };
  }

  _selectAgain({ anchor, head, cells, seq }) {
    // What went in at either end is not part of it.
    const [start, end] = [Math.min(anchor, head), Math.max(anchor, head)];
    const from = this.editor.mapPositions([start], seq);
    const to = this.editor.mapPositions([end], seq, start < end ? -1 : 1);
    if (!from || !to) return;
    if (anchor > head) this._select(to[0], from[0]);
    else this._select(from[0], to[0]);
    if (cells) this.cells.restore(this.sel);
    this.onSelectionChange(this.getSelection());
  }

  // Draws, records and tells an edit that is in the core.
  _show(before, result, kind) {
    this.sel = { anchor: result.anchor, head: result.head ?? result.anchor };
    this._sync();
    this.sel = this._normalizeSel(this.sel);
    if (!result.selectOnly) {
      this.history.record({ before, after: { ...this.sel } });
      this.stickyMarks = null;
      if (result.format) this._handOnFormat(result.format);
    }
    this._restoreSelection(!this._leftAlone);
    if (!this._leftAlone) this._scrollSelectionIntoView();
    if (!result.selectOnly) this._tell(kind);
    this.onSelectionChange(this.getSelection());
  }

  // The format waiting for the next typed text, or null. `explicit` when the
  // user picked it: that lasts through Backspace, while one the view armed
  // (`_handedOn`) gives way to the text the next delete removes.
  _armedFormat() {
    const { stickyMarks: marks, stickyAttrs: attrs } = this;
    if (marks === null && !attrs) return null;
    return { marks, attrs, explicit: !(this._handedOn && this._handedOn.attrs === attrs) };
  }

  // Arms what a delete, Enter or line break took from the text around the
  // caret, so typing goes on as if that text were still there.
  _handOnFormat(format) {
    const next = pendingFormat(this.editor, this.sel.head, format);
    if (!next) return;
    this.stickyMarks = next.marks;
    this.stickyAttrs = next.attrs;
    if (!format.explicit) this._handedOn = next;
  }

  _afterHistory(sel, kind) {
    this.stickyMarks = null;
    const len = this.editor.len();
    this.sel = { anchor: Math.min(sel.anchor, len), head: Math.min(sel.head, len) };
    this._sync();
    this._ensureRendered();
    this.sel = this._normalizeSel(this.sel);
    this._restoreSelection(true);
    if (sel.cells) this.cells.restore(sel);
    this._scrollSelectionIntoView();
    this._tell(kind);
    this.onSelectionChange(this.getSelection());
  }

  _onBeforeInput(e) {
    if (!this._canEdit()) {
      e.preventDefault();
      return;
    }
    const type = e.inputType;
    // Committing a composition draws its block again, and the ranges the
    // event names were taken in the nodes that went.
    let named = true;
    if (this.composing) {
      // The composition's own input runs natively. Any other input means
      // the composition is over although no compositionend came: Chrome
      // reports a key the IME did not take, Enter included, with
      // isComposing false. A paragraph break that does claim to belong to
      // the composition would split the block in the DOM, where the
      // read-back cannot follow it. In both cases what was composed is
      // committed first and the input is then handled like any other.
      const own = type === 'insertCompositionText' || (e.isComposing !== false && type !== 'insertParagraph');
      if (own) {
        this._noteAdrift(e);
        return;
      }
      this._flushComposition();
      named = false;
    } else if (type === 'insertCompositionText' || e.isComposing) {
      // Composition input the view is not tracking: no compositionstart
      // came for it, or the view ended its own tracking early. It is
      // tracked from here, so its text is read back once and whole.
      this._onCompositionStart();
      this._noteAdrift(e);
      return;
    }
    const t0 = performance.now();
    this._syncSelFromDom();
    if (this.cells.active && this.cells.beforeInput(e)) {
      e.preventDefault();
      return;
    }
    const { from, to } = this._range();
    let handled = true;
    let typed = false;
    if (type === 'insertText' || type === 'insertTranspose') {
      const text = (e.data ?? '').replace(/\r\n?|\n/g, SOFT_BREAK);
      const [a, b] = (named && from === to ? this._otherTarget(e) : null) ?? [from, to];
      const done = this._run((ctx) => insertText(ctx, a, b, text, this._marksArg(), this._attrsArg()));
      typed = done && text.length > 0 && type === 'insertText';
    } else if (type === 'insertReplacementText') {
      // Spellcheck and autocorrect name the word they replace in the
      // target range; the selection is often just a caret beside it.
      const text = e.data ?? e.dataTransfer?.getData('text/plain') ?? '';
      const [a, b] = this._targetRange(e) ?? [from, to];
      // The word is finished, so nothing typed after it belongs to its link.
      this._run((ctx) => {
        const res = correctText(ctx, a, b, text);
        return res && { ...res, format: undefined };
      });
    } else if (type === 'insertParagraph') {
      if (!this._runInputRules(true)) this._run((ctx) => splitBlock(ctx, from, to), 'block');
    } else if (type === 'insertLineBreak') {
      this._run((ctx) => softBreak(ctx, from, to));
    } else if (BACKWARD_DELETES.has(type) || FORWARD_DELETES.has(type) || RANGE_DELETES.has(type)) {
      const hint = this._targetRange(e);
      const killed = KILLS.has(type) ? this._killText(from, to, hint) : null;
      const len = this.editor.len();
      const was = { seq: this.editor.changeSeq(), head: this.sel.head };
      let done = false;
      if (from === to && type === 'deleteContentBackward' && this._undoInputRule()) {
        // The typed characters are back; none of them goes with this key.
      } else if (from !== to) done = this._run((ctx) => deleteRange(ctx, from, to));
      else if (BACKWARD_DELETES.has(type)) done = this._run((ctx) => deleteBackward(ctx, from, hint));
      else if (FORWARD_DELETES.has(type)) done = this._run((ctx) => deleteForward(ctx, from, hint));
      else if (hint) this._run((ctx) => deleteRange(ctx, hint[0], hint[1]));
      // A line's end only counts when it went, not when a list item left its list.
      if (done && killed !== null && (killed !== '\n' || this.editor.len() < len)) this._keepKilled(killed, FORWARD_DELETES.has(type), was);
    } else if (type === 'deleteByDrag') {
      const hint = this._targetRange(e);
      if (hint) this._run((ctx) => deleteRange(ctx, hint[0], hint[1]));
    } else if (type === 'historyUndo') {
      this.undo();
    } else if (type === 'historyRedo') {
      this.redo();
    } else if (type in FORMAT_MARKS) {
      this.toggleMark(FORMAT_MARKS[type]);
    } else if (DATA_INSERTS.has(type)) {
      const hint = type === 'insertFromDrop' ? this._targetRange(e) : null;
      const [a, b] = hint ?? [from, to];
      const yank = type === 'insertFromYank' && !e.data && !e.dataTransfer?.getData('text/plain') ? this._kill : null;
      if (yank) this._insertIR(this._transformPasted(plainTextToIR(yank.text)), a, b, true);
      else this._insertDataTransfer(e.dataTransfer, a, b, e.data, false, e);
    } else if (!e.cancelable) {
      // Nothing to prevent; the mutation observer reads the result back.
      handled = false;
    }
    if (handled) e.preventDefault();
    if (typed) this._runInputRules();
    this._recordInputTime(t0);
  }

  _recordInputTime(t0) {
    const ms = performance.now() - t0;
    this.stats.lastInputMs = ms;
    this.stats.inputMs.push(ms);
    if (this.stats.inputMs.length > 1000) this.stats.inputMs.shift();
  }

  _targetRange(e) {
    const ranges = typeof e.getTargetRanges === 'function' ? e.getTargetRanges() : [];
    if (!ranges.length) return null;
    const r = ranges[0];
    const a = this._posFromDom(r.startContainer, r.startOffset);
    const b = this._posFromDom(r.endContainer, r.endOffset);
    if (a === null || b === null) return null;
    return [Math.min(a, b), Math.max(a, b)];
  }

  // Ctrl+K on a Mac deletes to the end of the line and Ctrl+Y puts that back
  // somewhere else. The browser keeps the text for Ctrl+Y only when it does
  // the deleting itself, which the view never lets it, so the view keeps it:
  // what a word or line delete at the selection takes, as plain text.
  _killText(from, to, hint) {
    if (from === to) {
      const leaf = this.index.leafAt(from);
      if (!leaf || leaf.atom) return null;
      const a = Math.max(leaf.start, Math.min(from, hint?.[0] ?? from));
      const b = Math.min(leaf.start + leaf.len, Math.max(from, hint?.[1] ?? from));
      // Nothing of this line is left to take, so its end goes.
      if (a === b) return '\n';
      [from, to] = [a, b];
    }
    return irToText(readCopy(() => rangeToClipIR(this.index, from, to))).replace(SOFT_BREAK_RE, '\n');
  }

  // One such delete right after another adds to what is kept, as in every Mac
  // text field: Ctrl+K twice takes a line and then its end. `was` is the
  // document and the caret before this delete: only when both are as the last
  // one left them did nothing come between the two.
  _keepKilled(text, forward, was) {
    const last = this._kill;
    const more = last && last.seq === was.seq && last.head === was.head;
    this._kill = { text: more ? (forward ? last.text + text : text + last.text) : text, head: this.sel.head, seq: this.editor.changeSeq() };
  }

  // What an insert at a caret replaces when the browser names something
  // other than the caret: the two letters Ctrl+T swaps on a Mac, or the space
  // that Apple systems turn into a full stop when a second one is typed. Null
  // when it names the selection, which the model knows better than the DOM
  // shows it. Never asked for a selected range: typing replaces what is
  // selected, and Firefox names more than that when the selection ends where
  // a line does (up to the gap before the next line, which would join them).
  _otherTarget(e) {
    const hint = this._targetRange(e);
    const ds = selectionBy(this.root);
    if (!hint || !ds?.rangeCount) return hint;
    const ends = [this._posFromDom(ds.anchorNode, ds.anchorOffset), this._posFromDom(ds.focusNode, ds.focusOffset)];
    return Math.min(...ends) === hint[0] && Math.max(...ends) === hint[1] ? null : hint;
  }

  _onKeyDown(e) {
    this._keyAt = this._typedAt = e.timeStamp;
    // A key that is no part of the composition the view is tracking: the
    // browser dropped that composition without a compositionend (its text
    // node was replaced under it, say). Left alone, the view would ignore
    // input and selection changes from here on, so what the DOM holds is
    // committed before the key is handled.
    if (this.composing && e.isComposing === false) this._flushComposition();
    if (e.isComposing) return;
    const combos = keyCombos(e);
    // Before any keymap, so that no plugin's Tab keeps the user in the text.
    if (this._leaves && (combos[0] === 'Tab' || combos[0] === 'Shift-Tab')) return;
    if (e.keyCode !== 229 && this._runKeymaps(combos, e, true)) return;
    if (this.cells.keyDown(e)) {
      e.preventDefault();
      return;
    }
    // keyCode 229: the IME took the key. A composition may follow, or
    // nothing at all (the Convert key), or an ordinary beforeinput
    // (Backspace on Android keyboards), so nothing is edited here. A
    // selection the composition would replace is dealt with when the
    // composition starts.
    if (e.keyCode === 229) return;
    const [combo] = combos;
    if (e.shiftKey && NAV_KEY.test(combo)) this._keepAnchor(false);
    // Tab moves on from a document nobody can type in.
    if (this._readOnly) {
      this._runKeymaps(combos, e, false);
      if (!e.defaultPrevented && this._heights && NAV_KEY.test(combo) && this._prepareNavigation(combo)) e.preventDefault();
      return;
    }
    // Over several blocks Tab is a block command for every kind of block.
    // It runs before the keymaps, where formatKeymap would move only the
    // list items among them.
    if ((combo === 'Tab' || combo === 'Shift-Tab') && this._tabBlocks(combo === 'Shift-Tab')) {
      e.preventDefault();
      return;
    }
    if (this._runKeymaps(combos, e, false)) return;
    if (combos.some((c) => NATIVE_COMMANDS.has(c))) {
      e.preventDefault();
    } else if (combo === 'Tab' || combo === 'Shift-Tab') {
      e.preventDefault();
      this._syncSelFromDom();
      if (!this._tabInTable(combo === 'Shift-Tab') && combo === 'Tab') {
        const { from, to } = this._range();
        this._run((ctx) => insertText(ctx, from, to, '\t', this._marksArg(), this._attrsArg()));
      }
    } else if (this._heights && NAV_KEY.test(combo)) {
      if (this._prepareNavigation(combo)) e.preventDefault();
    }
  }

  // Offers the key to the plugins' keymaps, either the ones added with high
  // priority or the rest, built-in ones first. True when one took it.
  _runKeymaps(combos, e, high) {
    for (const { plugin, rank, keys } of [...this._entries]) {
      if ((rank === 0) !== high) continue;
      if (this._readOnly && rank === 1 && !READING_KEYMAPS.includes(plugin)) continue;
      for (const combo of combos) {
        const handler = keys.get(combo);
        if (!handler) continue;
        this._syncSelFromDom();
        if (handler(this, e)) {
          e.preventDefault();
          return true;
        }
      }
    }
    return false;
  }

  // Tab or Shift+Tab over a selection that spans several blocks: each one
  // is indented or outdented and no text is replaced. False when the
  // selection is not one, or ends in a table cell, where Tab moves between
  // cells (the same test _tabInTable makes, so one of the two always takes
  // such a selection and it never reaches the tab character below).
  _tabBlocks(back) {
    this._syncSelFromDom();
    const { from, to } = this._range();
    if (!spansBlocks(this.index, from, to) || this.tableAtSelection()?.here) return false;
    const { anchor, head } = this.sel;
    this._run((ctx) => tabIndent(ctx, anchor, head, back ? -1 : 1), 'block');
    return true;
  }

  // A press on an image or formula selects it whole, as ProseMirror's node
  // selection does; the browser would leave the caret where it was.
  // Shift+click still extends the selection natively, from where it began.
  //
  // Chrome's triple click selects up to the start of the next block, so
  // typing over it would join the two. Select just the block's text, as
  // ProseMirror and CKEditor do. Every click after the third does the same
  // in the browser, and here.
  _onMouseDown(e) {
    if (this.cells.mouseDown(e)) return;
    if (taskMouseDown(this, e)) return;
    if (e.button !== 0) return;
    if (e.shiftKey) this._keepAnchor(!this._pickedWord && !this._selectedAtom);
    else this._pickedWord = e.detail > 1;
    const row = this._leafElFor(e.target)?.tpwRow;
    if (!row) return;
    if (row.atom) {
      if (e.shiftKey || !e.target.closest('[data-tpw-atom]')) return;
      // Prevented, the press could not become a drag.
      if (!this._offer('handleAtomPress', e)) e.preventDefault();
      this.root.focus({ preventScroll: true });
      this.stickyMarks = null;
      // Not setSelection: its scroll would jump to the foot of a tall image.
      this.cells.collapse(row.start, row.start + row.len);
      return;
    }
    if (e.detail < 3) return;
    e.preventDefault();
    this.setSelection(row.start, row.start + row.len);
  }

  // On a Mac, Chrome gives what the mouse selected no start and end, as other
  // Mac programs do: Shift+Left then adds a letter at the front, and
  // Shift+click moves whichever end is nearer. In Word and Google Docs the end
  // where the mouse let go is the one that moves. `drop` lets go of all but
  // the start, for a click inside the selection. After a double click the
  // whole word stays selected, whichever side the next click is on.
  _keepAnchor(drop) {
    const ds = selectionBy(this.root);
    if (!ds?.rangeCount || ds.isCollapsed || !this.root.contains(ds.anchorNode) || !this.root.contains(ds.focusNode)) return;
    if (drop) this.doc.getSelection().collapse(ds.anchorNode, ds.anchorOffset);
    else if (ds.direction !== 'forward' && ds.direction !== 'backward') {
      this.doc.getSelection().setBaseAndExtent(ds.anchorNode, ds.anchorOffset, ds.focusNode, ds.focusOffset);
    }
  }

  // --- tables

  _tableAt(leaf) {
    if (!leaf || leaf.depth === 0) return null;
    const rows = this.rows;
    let t = rows.indexOf(leaf);
    while (t >= 0 && !(rows[t].kind === TABLE && !rows[t].leaf && rows[t].depth < leaf.depth)) t--;
    if (t < 0) return null;
    const grid = tableCells(rows, t).trs.map((tr) => tr.cells);
    let here = null;
    grid.forEach((cells, r) => cells.forEach((cell, c) => {
      if (cell.leaves.includes(leaf)) here = { r, c };
    }));
    return { table: rows[t], rowIndex: t, grid, here };
  }

  // Tab and Shift+Tab move between cells and select the cell's text, as in
  // Word, CKEditor and ProseMirror; Tab in the last cell adds a row.
  _tabInTable(back) {
    const t = this.tableAtSelection();
    if (!t || !t.here) return false;
    // Cells in document order, which is reading order however cells are
    // merged (a merged cell is one <td> in the row where it starts).
    const flat = t.grid.flat();
    const k = t.grid.slice(0, t.here.r).reduce((n, row) => n + row.length, 0) + t.here.c + (back ? -1 : 1);
    if (k < 0) return true;
    if (k >= flat.length) {
      if (!back) this.tableOp('insertRow', t.grid.length, 0);
      return true;
    }
    const cell = flat[k];
    if (!cell || !cell.leaves.length) return true;
    const first = cell.leaves[0];
    const last = cell.leaves[cell.leaves.length - 1];
    this.setSelection(first.start, last.start + last.len);
    return true;
  }

  // --- clipboard

  _onPaste(e) {
    e.preventDefault();
    this._pasteSeen = true;
    if (!this._canEdit()) return;
    this._syncSelFromDom();
    const { from, to } = this._range();
    this._insertDataTransfer(e.clipboardData, from, to, '', this._plainPaste, e);
    this._plainPaste = false;
  }

  // Mod-Shift-V pastes plain text. The paste event cannot tell which keys
  // started it, so the keydown just before it arms the flag (ProseMirror
  // does the same with its shift-key tracking), until the next key or press.
  _onClipboardKey(e) {
    const plain = this._canEdit() && keyCombos(e).some((c) => PLAIN_PASTE.has(c));
    this._plainPaste = plain;
    if (!plain) return;
    this._pasteSeen = false;
    const later = this._forLater();
    // Chrome on macOS binds paste-and-match-style to Cmd-Opt-Shift-V only,
    // so Cmd-Shift-V (Google Docs' shortcut) fires no paste event. The
    // async clipboard API reads the text instead; the browser asks the
    // user once. On a page that was busy one timer could run ahead of the paste
    // event, and the browser would ask for nothing; the second starts when the
    // page goes on.
    setTimeout(() => setTimeout(() => {
      if (this._pasteSeen || !this._canEdit() || typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
        later();
        return;
      }
      // The browser's own menu can paste next, and no event tells of that.
      this._plainPaste = false;
      navigator.clipboard.readText().then((text) => {
        const ir = this._transformPasted(plainTextToIR(text));
        const taken = this._pasteSeen || this._offer('handlePaste', e, ir);
        later(taken ? null : () => {
          const { from, to } = this._range();
          this._insertIR(ir, from, to, true);
        });
      }, () => later());
    }, 50), 50);
  }

  // Asks the plugins in turn until one says it took this. One that throws is
  // passed over: the browser's own handling is already prevented, so the
  // paste would be lost with it.
  _offer(name, ...args) {
    for (const plugin of [...this._plugins]) {
      try {
        if (plugin[name]?.(this, ...args) === true) return true;
      } catch (err) {
        console.error(`Plugin ${plugin.name ?? ''}: ${name} failed`, err);
      }
    }
    return false;
  }

  _transformPasted(ir) {
    for (const plugin of [...this._plugins]) {
      if (!ir.length) break;
      try {
        ir = plugin.transformPasted?.(ir) ?? ir;
      } catch (err) {
        console.error(`Plugin ${plugin.name ?? ''}: transformPasted failed`, err);
      }
    }
    return ir;
  }

  // What a paste or drop over [pos, to) carries, after the plugins changed it.
  _readTransfer(dt, pos, plain = false, fallbackText = '', to = pos) {
    const asPlain = plain || pastesAsPlain(this.index, pos);
    let ir;
    let files = [];
    let lostPictures = 0;
    let lists;
    try {
      ir = asPlain ? null : this.cutComments.read(dt?.getData('text/html'), this.editor, pos, this._suggesting ? pos : to);
      if (!ir) ({ ir, files, lostPictures, lists } = irFromDataTransfer(dt, { plain: asPlain, fallbackText }));
    } catch (err) {
      // The browser's own paste is already prevented, so a parser bug must
      // not also lose the text.
      console.error('Paste: could not read the HTML, using the plain text', err);
      ir = plainTextToIR(dt?.getData('text/plain') || fallbackText);
    }
    return { ir: this._transformPasted(ir), files, lostPictures, lists, asPlain };
  }

  // `e` is the event the data came with. A drop has asked the plugins before
  // it gets here.
  _insertDataTransfer(dt, from, to, fallbackText, plain = false, e = null) {
    const { ir, files, lostPictures, lists, asPlain } = this._readTransfer(dt, from, plain, fallbackText, to);
    if (e && e.inputType !== 'insertFromDrop' && this._offer('handlePaste', e, ir)) return;
    if (files.length || !ir.length) this._rejectFiles(otherFilesOf(dt));
    this._tellChanged(lists);
    this._rejectLost(lostPictures);
    if (files.length) {
      this.cells.beforePaste();
      this._insertImageFiles(files);
      return;
    }
    this._insertIR(ir, from, to, asPlain);
  }

  _insertIR(ir, from, to, asPlain = false) {
    if (!ir.length) return;
    ir = this.uploads.known(ir);
    let jobs = [];
    if (this.uploads.uploader()) ({ ir, jobs } = this.uploads.takeOver(ir));
    if (pasteIntoCells(this, ir)) {
      this.uploads.start(jobs, this.uploads.around(from, from, ir));
      return;
    }
    if (this.cells.beforePaste()) {
      ({ from, to } = this._range());
    } else {
      // Mod-Shift-V replaces the text instead.
      const link = asPlain ? null : urlToLink(this.index, from, to, ir);
      if (link) {
        this._run((ctx) => {
          setMarkAttrIn(ctx, from, to, 'link', link);
          return { anchor: from, head: to };
        }, 'paste');
        return;
      }
    }
    this._pasteBlocks(ir, from, to, jobs);
  }

  _pasteBlocks(ir, from, to, jobs) {
    const around = this.uploads.around(from, to, ir);
    if (this._run((ctx) => pasteIR(ctx, from, to, ir), 'paste')) this.uploads.start(jobs, around);
  }

  _rejectFiles(rejected) {
    if (!rejected.length) return;
    this.root.dispatchEvent(new CustomEvent('tpw-paste-rejected', { bubbles: true, detail: { rejected, maxBytes: MAX_IMAGE_BYTES } }));
  }

  // Pictures that came as an address only the program they are from can read.
  // They have no name anyone gave them.
  _rejectLost(n) {
    if (n) this._rejectFiles([{ name: t('image.inPaste', n), reason: 'read' }]);
  }

  // What came in but looks different here, as a Map of names to counts.
  _tellChanged(changed) {
    if (changed?.size) this.root.dispatchEvent(new CustomEvent('tpw-paste-changed', { bubbles: true, detail: { changed } }));
  }

  // Images are read asynchronously and go in once they are ready (see
  // _forLater); with an uploader a placeholder goes in at once.
  // Files that cannot go in are reported through a `tpw-paste-rejected` event
  // for the host page to show. `alt` describes a single file, whose name does
  // so otherwise.
  async _insertImageFiles(files, { alt = '' } = {}) {
    const later = this._forLater();
    const uploads = this.uploads.uploader() ? this.uploads.place(files, { alt }) : null;
    const { ir, rejected } = uploads ?? await readImageFiles(files, { alt });
    if (this._destroyed) return;
    this._rejectFiles(rejected);
    if (!ir.length || !this._canEdit()) {
      later();
      return;
    }
    later(() => {
      const { from, to } = this._range();
      this._pasteBlocks(ir, from, to, uploads?.jobs ?? []);
    });
  }

  // --- drag and drop

  // Nothing drags unless a plugin (drag-move.js) says what goes with it: the
  // browser would write its own HTML, and move the DOM under the view.
  _onDragStart(e) {
    if (!this._offer('handleDragStart', e)) e.preventDefault();
  }

  _onDragOver(e) {
    if ([...(e.dataTransfer?.types ?? [])].includes('Files')) e.preventDefault();
  }

  // Where a drop at this point goes. Beside an image or formula is all there
  // is to one, so text goes into a paragraph after it.
  _dropPos(e) {
    const pos = this._posNear(e.clientX, e.clientY);
    const leaf = pos === null ? null : this._leafRowAt(pos);
    return leaf?.atom ? leaf.start + leaf.len : pos;
  }

  // Files, text and HTML go in where they are dropped.
  _onDrop(e) {
    // In a read-only view too, or the browser would open the file instead of
    // the page.
    e.preventDefault();
    if (!this._canEdit()) return;
    this._flushComposition();
    const dt = e.dataTransfer;
    const pos = this._dropPos(e);
    if (pos === null) return;
    // A picture dragged from a web page comes with its bytes and as HTML that
    // points to the page it is from. The bytes last longer.
    const files = this.dragging ? [] : imageFilesOf(dt);
    const read = this.dragging || files.length ? null : this._readTransfer(dt, pos);
    const ir = this.dragging?.ir ?? read?.ir ?? [];
    if (this._offer('handleDrop', e, ir, pos)) return;
    if (files.length || !ir.length) this._rejectFiles(otherFilesOf(dt));
    this._tellChanged(read?.lists);
    this._rejectLost(read?.lostPictures);
    if (!files.length && !ir.length) return;
    this.root.focus({ preventScroll: true });
    this.setSelection(pos);
    if (files.length) this._insertImageFiles(files);
    else this._insertIR(ir, pos, pos, read?.asPlain);
  }

  _writeClipboard(e, cut = false) {
    this._syncSelFromDom();
    const { from, to } = this._range();
    if (from === to) return false;
    // The text of cells a cut does not reach stays where it is.
    const opts = { clipCells: cut };
    const ir = this._fillTransfer(e.clipboardData, from, to, opts);
    if (cut) this.cutComments.remember(withComments(() => readCopy(() => rangeToClipIR(this.index, from, to, opts))), irToClipboardHtml(ir));
    e.preventDefault();
    return true;
  }

  // Writes [from, to) as HTML and plain text, and returns its IR.
  _fillTransfer(dt, from, to, opts = {}) {
    const ir = withContents(this, readCopy(() => rangeToClipIR(this.index, from, to, opts)));
    dt.setData('text/html', irToClipboardHtml(ir));
    dt.setData('text/plain', irToText(ir).replace(SOFT_BREAK_RE, '\n'));
    return ir;
  }

  _onCopy(e) {
    if (this.cells.clipboard(e, false)) return;
    this._writeClipboard(e);
  }

  _onCut(e) {
    if (!this._canEdit()) {
      this._onCopy(e);
      return;
    }
    if (this.cells.clipboard(e, true)) return;
    if (!this._writeClipboard(e, true)) return;
    const { from, to } = this._range();
    this._run((ctx) => deleteRange(ctx, from, to), 'cut');
  }

  // --- input rules (markdown shortcuts from the plugin layer)

  // True when one changed something.
  _runInputRules(enter = false) {
    // The host's onChange for the typed text may have locked the view.
    if (!this._canEdit() || this.sel.anchor !== this.sel.head) return false;
    const leaf = this._leafRowAt(this.sel.head);
    if (!leaf) return false;
    const hit = findInputRule(this._plugins, leaf, this.sel.head - leaf.start, this._suggesting, enter);
    if (!hit) return false;
    // Text typed after a converted **bold** run is plain again, as in
    // ProseMirror's and CKEditor's autoformat.
    const carry = this.editor.marksAt(hit.from);
    const typed = this.editor.undoStep();
    this._ruleBefore = { ...this.sel };
    hit.rule.apply(this, hit.match, hit.from, hit.to);
    // A rule that went through command() has its record already.
    this._ruleBefore = null;
    const step = this.editor.undoStep();
    if (this._canEdit() && this.sel.anchor === this.sel.head && !(enter && step === typed)) {
      this.stickyMarks = carry;
      // Not the user's pick: a delete back into the run types in it.
      this._handedOn = { marks: carry, attrs: null };
      if (step !== typed) this._ruleUndo = { step, sel: this.sel, armed: this._handedOn };
      this.onSelectionChange(this.getSelection());
    }
    return step !== typed;
  }

  // Backspace right after an autoformat brings back what was typed, like
  // ProseMirror's undoInputRule. Every edit, selection move and remote batch
  // replaces `sel`, and picking a mark or colour drops `_handedOn` or arms
  // `stickyAttrs`, so the same objects mean the rule was the last thing to
  // happen. True when it undid one.
  _undoInputRule() {
    const r = this._ruleUndo;
    this._ruleUndo = null;
    if (!r || r.sel !== this.sel || r.armed !== this._handedOn || this.stickyAttrs) return false;
    return r.step === this.editor.undoStep() && this.undo();
  }

  // --- composition and foreign DOM changes

  _onCompositionStart() {
    if (!this._canEdit()) return;
    // Still tracking an older composition: the browser dropped that one.
    this._flushComposition();
    this._syncSelFromDom();
    // Composing over selected cells replaces the anchor cell's text, as
    // typing does.
    if (this.cells.active) this.cells.beforeInput({ inputType: 'insertCompositionText' });
    const { from, to } = this._range();
    // The browser would replace a selection that spans blocks by joining
    // their elements itself, which the read-back cannot follow. The model
    // deletes it instead and Chrome composes at the caret that leaves.
    // This happens here and not on the keyCode 229 keydown, which may
    // start no composition at all. A selection inside one block is left
    // for the browser to replace; the read-back diff covers that. Not so an
    // image or formula: Chrome would compose inside it or move on to the
    // next block, and send no more events.
    let made = 0;
    if (from < to && (this.index.leafAt(from)?.atom || spansBlocks(this.index, from, to))) {
      if (this._run((ctx) => makeWay(ctx, from, to))) made = this.editor.undoStep();
    }
    // Arrow keys can leave the DOM caret between two blocks, where composed
    // text would be in none. It goes where typed text would.
    const ds = selectionBy(this.root);
    if (ds?.rangeCount && !(this._leafElFor(ds.anchorNode) && this._leafElFor(ds.focusNode))) this._restoreSelection(true);
    const leaf = this._leafRowAt(this.sel.head);
    // `touched` and `structural` collect what the composition changes
    // outside its own block (see _onMutations). `made` is the undo step that
    // took away the selection it replaces.
    this.composing = { el: leaf?.el ?? null, touched: new Set(), structural: false, made };
  }

  // Chrome fires compositionend after the composition's last input event,
  // so the DOM already holds the committed text. The input rules run on
  // it as on typed text: Android keyboards commit every word through a
  // composition, and "- " has to start a list there too.
  _onCompositionEnd(e) {
    const adrift = this.composing?.adrift && e.data;
    let changed = this._flushComposition();
    if (adrift && !changed) {
      const { from, to } = this._range();
      changed = this._run((ctx) => insertText(ctx, from, to, adrift, this._marksArg(), this._attrsArg()));
    }
    if (changed) this._runInputRules();
  }

  // A peer's edit can take away the text being composed in. Chrome then
  // composes on at the caret; Firefox writes into the nodes that went, so
  // the text is read from the end of the composition instead.
  _noteAdrift(e) {
    const at = e.getTargetRanges?.()[0]?.startContainer;
    if (this.composing && e.inputType === 'insertCompositionText') this.composing.adrift = at?.isConnected === false;
  }

  // Ends the tracked composition and commits what the DOM holds for it.
  // True when that changed the document.
  _flushComposition() {
    const c = this.composing;
    if (!c) return false;
    this.composing = null;
    this._made = c.made;
    try {
      if (c.base) return this._commitRebasedComposition(c);
      return this._readBack(c.el ? [c.el, ...c.touched] : [...c.touched], c.structural, true);
    } finally {
      this._made = 0;
    }
  }

  // Before the first remote batch lands mid-composition: the block's model
  // text, which the DOM still shows around the composition, and one probe
  // per offset so applyRemote can carry every offset through the batches.
  // `carets` has them for text that is only put in.
  _captureCompositionBase(c) {
    const row = c.el?.tpwRow;
    if (!row?.leaf || !c.el.isConnected) return;
    const probes = new Array(row.len + 1);
    for (let k = 0; k <= row.len; k++) probes[k] = row.start + k;
    const delta = this._delta(c.el, row.text);
    c.base = { text: row.text, probes, carets: probes, at: delta ? delta.from : 0, over: delta?.to > delta?.from };
  }

  // The composing block's DOM missed the remote edits, so diffing it with
  // the model would revert them. Diff it with the text it started from and
  // apply the difference where that text moved to instead.
  _commitRebasedComposition(c) {
    const { text, probes, carets } = c.base;
    const el = c.el;
    const delta = el?.isConnected && this._canEdit() ? this._delta(el, text) : null;
    if (el?.tpwRow) el.tpwRow.sig = '';
    let before = null;
    let done = null;
    if (delta) {
      const over = delta.to > delta.from;
      const from = (over ? probes : carets)[delta.from];
      // The end of a replaced range sticks to the text before it, so a
      // peer's insert right after the range is not swallowed.
      const to = over ? Math.max(from, Math.min(probes[delta.to - 1] + 1, probes[delta.to])) : from;
      before = { anchor: from, head: to };
      done = this._insertComposed(from, to, delta.insert);
    }
    // Null too when a peer already deleted what the composition did.
    if (!done) {
      this._sync();
      this.sel = this._normalizeSel(this.sel);
      this._restoreSelection(true);
      return false;
    }
    this.sel = { anchor: done.head, head: done.head };
    this._sync();
    this.sel = this._normalizeSel(this.sel);
    this.history.record({ before, after: { ...this.sel } });
    this.stickyMarks = null;
    if (done.format) this._handOnFormat(done.format);
    this._restoreSelection(true);
    this._tell('dom');
    this.onSelectionChange(this.getSelection());
    return true;
  }

  // How the DOM of `el` differs from `text`. Beside a letter equal to the
  // one put in, the change fits on either side, and the two can differ in
  // format; the browser leaves the caret right behind the change.
  _delta(el, text) {
    const now = readLeafText(el, SOFT_BREAK);
    const delta = textDelta(text, now);
    const ds = selectionBy(this.root);
    if (!delta || !ds?.rangeCount || !el.contains(ds.focusNode)) return delta;
    const caret = offsetInLeaf(el, ds.focusNode, ds.focusOffset);
    const end = now.length - (text.length - delta.to);
    const back = end - caret;
    if (back <= 0 || back > delta.from || now.slice(caret, end) !== text.slice(delta.to - back, delta.to)) return delta;
    const from = delta.from - back;
    return { from, to: delta.to - back, insert: now.slice(from, caret) };
  }

  // Puts text the browser already shows into the model the way typed text
  // goes in: over a word it takes the word's format, beside an image or
  // formula it gets a paragraph of its own.
  _insertComposed(from, to, text) {
    const ctx = { ...this._ctx(), armed: this._armedFormat() };
    // One press of undo brings back what was composed over, as after typing.
    if (this._made && from === to && this.editor.undoStep() === this._made) this.editor.startTypingRun?.(from, to, ctx.author, ctx.now());
    return insertText(ctx, from, to, text.replace(/\n/g, SOFT_BREAK), this._marksArg(), this._attrsArg());
  }

  // The row that keeps the composing element once remote batches moved
  // things: the leaf now holding the composition's start. Null when peers
  // deleted it, and the composition goes with it.
  _composingRow(next) {
    const { probes, carets, at: offset, over } = this.composing.base;
    const at = (over ? probes : carets)[offset];
    for (const r of next) if (r.leaf && r.start <= at && at <= r.start + r.len) return r;
    return null;
  }

  _onMutations(records) {
    if (this._rendering) return;
    const els = new Set();
    let structural = false;
    for (const rec of records) {
      if (this._inAtom(rec.target)) continue;
      const leafEl = this._leafElFor(rec.target);
      if (leafEl) els.add(leafEl);
      else if (!this._isSpacer(rec.target)) structural = true;
    }
    const c = this.composing;
    if (c) {
      // Nothing is read back mid-composition: the re-render that follows
      // would replace DOM the IME is working in. Blocks other than the
      // composing one are noted and read back with it when it ends, so a
      // composition whose text or replaced range reached into them loses
      // nothing there.
      for (const el of els) if (el !== c.el) c.touched.add(el);
      c.structural ||= structural;
      // With its block gone from the document the composition is over, and
      // the browser sends no compositionend for it.
      if (c.el && !c.el.isConnected) this._flushComposition();
      return;
    }
    if (els.size || structural) this._readBack([...els], structural);
  }

  // Whether `node` is an atom's own DOM. Drawing it is the host's business,
  // also later, when a picture or a preview it waited for arrives.
  _inAtom(node) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    return Boolean(el?.closest('[data-tpw-atom]'));
  }

  _isSpacer(node) {
    return node.nodeType === 1 && node.classList.contains('tpw-spacer');
  }

  _leafElFor(node) {
    for (let n = node; n && n !== this.root; n = n.parentNode) {
      if (n.tpwRow) return n.tpwRow.leaf ? n : null;
    }
    return null;
  }

  // Applies the text of leaves the browser edited back to the model, then
  // re-renders from the model, which also drops any markup the browser
  // invented along the way. True when the model changed. The caret follows
  // the DOM's when that sits in one of `els`; with `adoptSel` (the end of a
  // composition, during which the model's selection was not kept up) the
  // whole DOM selection is taken wherever in the view it is.
  _readBack(els, structural, adoptSel = false) {
    const edits = [];
    const read = new Set();
    for (const el of els) {
      const row = el.tpwRow;
      if (!row || !row.leaf || !el.isConnected || read.has(el)) continue;
      read.add(el);
      const delta = this._delta(el, row.text);
      // Read-only: the re-render below puts the model's text back.
      if (delta && this._canEdit()) edits.push({ row, delta, grow: 0, head: null, done: null });
    }
    if (!edits.length && !structural && !els.length) return false;
    // A DOM point as a leaf row and an offset into the text the DOM shows
    // now, which is the text the model holds once the edits are in.
    const point = (node, offset) => {
      const el = node && this.root.contains(node) ? this._leafElFor(node) : null;
      if (!el || !(adoptSel || read.has(el))) return null;
      return { row: el.tpwRow, off: offsetInLeaf(el, node, offset) };
    };
    const ds = selectionBy(this.root);
    const focus = ds && ds.rangeCount ? point(ds.focusNode, ds.focusOffset) : null;
    const anchor = focus && adoptSel ? point(ds.anchorNode, ds.anchorOffset) : null;
    const before = { ...this.sel };
    // Last first, so earlier rows' starts stay valid.
    edits.sort((a, b) => b.row.start - a.row.start);
    const apply = () => {
      for (const ed of edits) {
        const { row, delta } = ed;
        const len = this.editor.len();
        const res = this._insertComposed(row.start + delta.from, row.start + delta.to, delta.insert);
        // In suggest mode too: what the browser took out is still there,
        // struck, so the DOM's caret is not where the text went in.
        if (row.atom || this._suggesting) ed.head = res.head;
        ed.done = res;
        ed.grow = this.editor.len() - len;
      }
    };
    // Edits to several blocks are one change to the user, so they are one
    // undo step in the core, like the single history record below.
    if (edits.length > 1) withUndoGroup(this.editor, apply);
    else apply();
    const posOf = (pt) => {
      const own = edits.find((ed) => ed.row === pt.row);
      let pos = own && own.head !== null ? own.head : pt.row.start + pt.off;
      for (const ed of edits) if (ed.row.start < pt.row.start) pos += ed.grow;
      return pos;
    };
    if (focus) {
      const head = posOf(focus);
      this.sel = { anchor: anchor ? posOf(anchor) : head, head };
    }
    // Rebuild these leaves even when their text matched: the browser may
    // have left markup behind that the model does not have.
    for (const el of els) if (el.tpwRow) el.tpwRow.sig = '';
    if (structural) for (const r of this.rows) r.sig = '';
    this._sync();
    this.sel = this._normalizeSel(this.sel);
    if (edits.length) {
      this.history.record({ before, after: { ...this.sel } });
      this.stickyMarks = null;
      // Not after a change some script made away from the caret.
      const { done } = edits[0];
      if (edits.length === 1 && done.format && done.head === this.sel.head) this._handOnFormat(done.format);
    }
    this._restoreSelection(true);
    if (edits.length) this._tell('dom');
    this.onSelectionChange(this.getSelection());
    return edits.length > 0;
  }

  // --- selection

  _onSelectionChange() {
    if (this.composing) return;
    if (this._bringCaretHome() || this._syncSelFromDom() || this._movedEarly) {
      this._movedEarly = false;
      this.cells.selectionMoved();
      this._watchCaret();
      this.onSelectionChange(this.getSelection());
      if (this._heights) this._scheduleWindow();
    }
  }

  // Firefox takes Down from the last line into whatever text the host shows
  // below the editor, a status bar say, when the key repeats quickly. What is
  // typed there goes nowhere, so the caret stops at the edge of the document.
  _bringCaretHome() {
    if (this._readOnly || !this.hasFocus()) return false;
    const ds = selectionBy(this.root);
    if (!ds?.rangeCount || (this.root.contains(ds.anchorNode) && this.root.contains(ds.focusNode))) return false;
    const anchor = this._selEnd(ds.anchorNode, ds.anchorOffset);
    const head = this._selEnd(ds.focusNode, ds.focusOffset);
    if (anchor === null || head === null) return false;
    this._select(anchor, head);
    return true;
  }

  _domSelKey(ds) {
    return [ds.anchorNode, ds.anchorOffset, ds.focusNode, ds.focusOffset];
  }

  // Reads the DOM selection into the model; true when it changed. Skipped
  // while the DOM still shows what the view last put there, so a position
  // the DOM cannot show exactly survives the round trip.
  _syncSelFromDom() {
    this._recoverCaret();
    const ds = selectionBy(this.root);
    if (ds && !ds.rangeCount) this._collapseToClick();
    if (!ds || !ds.rangeCount || !(this.root.contains(ds.anchorNode) || this.root.contains(ds.focusNode))) return false;
    const key = this._domSelKey(ds);
    const last = this._lastDomSel;
    if (last && key.every((v, i) => v === last[i])) return false;
    if (this._strayDomSel?.every((v, i) => v === key[i])) return false;
    this._strayDomSel = null;
    this._lastDomSel = key;
    const anchor = this._selEnd(ds.anchorNode, ds.anchorOffset);
    const head = this._selEnd(ds.focusNode, ds.focusOffset);
    if (anchor === null || head === null) return false;
    if (anchor === this.sel.anchor && head === this.sel.head) return false;
    this.sel = { anchor, head };
    // Armed for text at the caret that was left.
    this.stickyMarks = null;
    this._paintAtom();
    return true;
  }

  // Chrome answers a click inside the selection of a page that is not
  // editable by taking the selection away. It collapses here instead, as it
  // does in an editable one.
  _collapseToClick() {
    const click = this._click;
    this._click = null;
    if (!this._readOnly || !click) return;
    const pos = this._posNear(click.x, click.y);
    const at = pos === null ? null : this.posToDom(pos);
    if (at) this.doc.getSelection().collapse(at.node, at.offset);
  }

  // The position of one end of the DOM selection. Where the browser lets that
  // run past the text, as it does in a read-only view, it takes in all of the
  // text on that side.
  _selEnd(node, offset) {
    if (this.root.contains(node)) return this._posFromDom(node, offset);
    const start = this.doc.createRange();
    start.setStart(this.root, 0);
    if (start.comparePoint(node, offset) < 0) return this.index.firstLeaf()?.start ?? null;
    const last = this.index.lastLeaf();
    return last ? last.start + last.len : null;
  }

  // Outlines the image or formula that is exactly what is selected. Its
  // native selection is invisible (see dom.css).
  _paintAtom() {
    const { from, to } = this._range();
    const leaf = from < to ? this._leafRowAt(from) : null;
    const exact = leaf?.atom && leaf.start === from && leaf.start + leaf.len === to;
    this._selectedAtom = moveAtomSelection(this._selectedAtom, exact ? leaf.el : null);
  }

  _restoreSelection(force) {
    this._paintAtom();
    if (this.composing) return;
    const ds = selectionBy(this.root);
    if (!ds) return;
    if (!this.hasFocus() && !force) {
      // A render moves the DOM's caret off the text it replaced. Putting it
      // back would take the focus from where the user is, so it is known here
      // as no move of theirs, and _recoverCaret puts it right.
      this._strayDomSel = ds.rangeCount ? this._domSelKey(ds) : null;
      return;
    }
    this._strayDomSel = null;
    const a = this._caretSpot(this.sel.anchor);
    const h = this._caretSpot(this.sel.head);
    if (!a || !h) return;
    if (!(ds.anchorNode === a.node && ds.anchorOffset === a.offset && ds.focusNode === h.node && ds.focusOffset === h.offset)) {
      this.doc.getSelection().setBaseAndExtent(a.node, a.offset, h.node, h.offset);
    }
    this._lastDomSel = this._domSelKey(selectionBy(this.root));
    this._caretLost = false;
  }

  _scrollSelectionIntoView() {
    const leaf = this._leafRowAt(this.sel.head);
    if (!leaf?.el) return;
    const caret = () => this._caretRect(leaf, this.sel.head) ?? leaf.el.getBoundingClientRect();
    scrollTableTo(leaf.el, caret());
    this._scrollIntoView(caret());
    this._watchCaret();
    this._scrollRuns = this._scrollGoesOn();
  }

  // Brings the block at `pos`, which is drawn, to the top of what shows of the
  // text, as far as that can scroll.
  scrollToTop(pos) {
    const leaf = this._leafRowAt(pos);
    if (!leaf?.el || this._hidden()) return;
    const box = this._scrollBoxes().find((b) => b.scrollHeight > b.clientHeight + 1);
    if (box) {
      this._scrollBox(box, leaf.el.getBoundingClientRect().top - this._innerBox(box).top - CARET_MARGIN_PX);
      this._place = null;
    }
    this._scrollIntoView(leaf.el.getBoundingClientRect());
    this._watchCaret();
  }

  // Runs `fn`, which changes how something drawn looks and not the document,
  // and keeps what the reader sees where it is.
  redrawing(fn) {
    const place = this._heights && !this._hidden() ? this._reading() : null;
    this._rendering = true;
    try {
      fn();
    } finally {
      this._observer.takeRecords();
      this._rendering = false;
    }
    if (!this._heights) return;
    this._measure();
    if (place) this._keepInView(place);
    this._place = this._topOfView();
    this._scheduleWindow();
  }

  _noteScroll() {
    const counting = this._still < STILL_FRAMES;
    this._still = 0;
    this._scrolledAt = performance.now();
    const count = () => {
      this._still++;
      if (this._still < STILL_FRAMES) requestAnimationFrame(count);
    };
    if (!counting) requestAnimationFrame(count);
  }

  _scrollGoesOn() {
    const wait = this._scrollRuns ? STILL_AFTER_EDIT_MS : STILL_MS;
    return this._still < STILL_FRAMES || performance.now() - (this._scrolledAt ?? -Infinity) < wait;
  }

  // Where the caret is in the window, for _followCaret to tell later what
  // moved it. Null where it has no place.
  _lookAtCaret() {
    const { head } = this.sel;
    const leaf = this._leafRowAt(head);
    if (!leaf?.el || this._hidden()) return null;
    const { top, bottom } = this._caretRect(leaf, head) ?? leaf.el.getBoundingClientRect();
    const boxes = this._scrollBoxes();
    const shown = boxes.every((box) => {
      const view = this._innerBox(box);
      return top > view.top - 0.5 && bottom < view.bottom + 0.5;
    });
    const blank = this.leaves.length === 1 && !leaf.kind && !leaf.text;
    return { head, top, shown, blank, boxes: boxes.map((box) => [box, box.scrollTop]) };
  }

  _watchCaret() {
    this._caretSeen = this._lookAtCaret();
    for (const [box] of this._caretSeen?.boxes ?? []) {
      // Each call to observe() reports the size once more.
      if (!this._sized.has(box)) this._sizes.observe(box);
      this._sized.add(box);
    }
  }

  // An image or a font that loads, a bar of the page that gets taller or a
  // smaller window pushes a caret out of sight that an edit had left in it.
  // Somebody who scrolled away from the caret is left alone, and so is a page
  // that still shows it. A smooth scroll that an edit came into does not count
  // as theirs: browsers run it to its end whatever the view scrolls meanwhile.
  // What comes into a blank page is a document that opens, read from its top,
  // though the caret goes behind all of it.
  _followCaret() {
    const was = this._caretSeen;
    if (!was || was.head !== this.sel.head || this.composing || this._destroyed) return;
    const now = this._lookAtCaret();
    if (!now) return;
    // With the button down the text would run away under the mouse.
    const theirs = this._scrolledBy(was, now) && !(this._scrollRuns && this._scrollGoesOn());
    if (was.shown && !now.shown && !was.blank && !theirs && this.hasFocus() && !this._pressing) this._scrollSelectionIntoView();
    else this._caretSeen = now;
  }

  // Whether the caret moved in the window by just what the boxes scrolled. The
  // browser scrolls by itself too, to hold the text still under a change above
  // it, and then the two differ.
  _scrolledBy(was, now) {
    const tops = new Map(was.boxes);
    let by = 0;
    for (const [box, top] of now.boxes) by += (top - (tops.get(box) ?? top)) * this._boxScale(box);
    // The scale of a zoomed box is measured, so the error grows with the way.
    return by !== 0 && Math.abs(was.top - by - now.top) < 1 + Math.abs(by) / 50;
  }

  // Returns the boxes it looked at. Text that does not show, or is in no page
  // yet, has its place at the top of the window, and nobody means that.
  _scrollIntoView({ top, bottom }) {
    if (this._hidden()) return [];
    const boxes = this._scrollBoxes();
    for (const box of boxes) {
      const view = this._innerBox(box);
      const spare = view.bottom - view.top - (bottom - top);
      // Something taller than the window that already fills it stays put.
      if (spare < 0 && top <= view.top && bottom >= view.bottom) continue;
      const margin = Math.max(0, Math.min(CARET_MARGIN_PX, spare / 2));
      const above = top - view.top - margin;
      const below = bottom - view.bottom + margin;
      const dy = above < 0 ? above : below > 0 ? Math.min(below, above) : 0;
      const moved = dy ? this._scrollBox(box, dy) : 0;
      // Not to be brought back by a change of width in the same frame.
      if (moved) this._place = null;
      top -= moved;
      bottom -= moved;
    }
    this._panTo(top, bottom);
    return boxes;
  }

  // At the end of a document no box scrolls the caret out from behind an
  // on-screen keyboard. The browser can still move what the window shows of the
  // page, and does so only to bring an element into view.
  _panTo(top, bottom) {
    const win = this.doc.defaultView;
    const seen = this._leftOfWindow();
    if (!seen || (top >= seen.top && bottom <= seen.bottom)) return;
    const probe = this.doc.createElement('div');
    Object.assign(probe.style, {
      position: 'fixed', left: `${win.visualViewport.offsetLeft}px`, width: '1px', visibility: 'hidden',
      top: `${Math.floor(top)}px`, height: `${Math.ceil(bottom) - Math.floor(top) + 1}px`,
    });
    this.doc.body.append(probe);
    probe.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    probe.remove();
  }

  // Where a caret at `pos` draws. A collapsed range has no box on an empty
  // line or beside a break or an image; the first thing after the caret does.
  // Just after a break Firefox does give it one, on the line before.
  _caretRect(leaf, pos) {
    const p = this.posToDom(pos);
    if (!p) return null;
    const range = this.doc.createRange();
    const tall = () => [...range.getClientRects()].find((r) => r.height);
    range.setStart(p.node, p.offset);
    range.collapse(true);
    const before = pos > leaf.start ? leaf.text[pos - leaf.start - 1] : '';
    const own = before === SOFT_BREAK || before === '\n' ? null : tall();
    if (own) return own;
    range.setEnd(leaf.el, leaf.el.childNodes.length);
    const next = tall();
    if (next) return next;
    range.setStart(leaf.el, 0);
    range.setEnd(p.node, p.offset);
    return [...range.getClientRects()].reverse().find((r) => r.height) ?? null;
  }

  // The elements whose scrolling moves the text, innermost first, ending
  // with the page itself unless something fixed to the window holds the text.
  _scrollBoxes() {
    const { body, documentElement: html } = this.doc;
    const style = (el) => this.doc.defaultView.getComputedStyle(el);
    const out = [];
    for (let el = this.root; el && el !== html; el = parentOf(el)) {
      const { overflowY, position } = style(el);
      // The page takes over the body's overflow while <html> has none.
      const own = el !== body || style(html).overflowY !== 'visible';
      if (own && /auto|scroll|overlay/.test(overflowY)) out.push(el);
      if (position === 'fixed') return out;
    }
    out.push(this.doc.scrollingElement ?? html);
    return out;
  }

  _isPage(box) {
    return box === (this.doc.scrollingElement ?? this.doc.documentElement);
  }

  // The rows of the window that an on-screen keyboard or a pinch leaves, or null
  // when all of them show.
  _leftOfWindow() {
    const seen = shownOfWindow(this.doc.defaultView);
    return seen.bottom - seen.top > this.doc.documentElement.clientHeight - 1 ? null : seen;
  }

  // What a scroll box shows, in window coordinates. One that is partly out of
  // the window counts whole, as the page around it scrolls to the rest. Behind a
  // keyboard the page may have nowhere left to scroll.
  _innerBox(box) {
    if (this._isPage(box)) return shownOfWindow(this.doc.defaultView);
    const k = this._boxScale(box);
    const top = box.getBoundingClientRect().top + box.clientTop * k;
    const bottom = top + box.clientHeight * k;
    const seen = this._leftOfWindow();
    return seen ? { top: Math.max(top, seen.top), bottom: Math.min(bottom, seen.bottom) } : { top, bottom };
  }

  // How many pixels of the window one pixel of the box's own takes. A host
  // that zooms the editor or shows it scaled makes that other than one, and
  // the box still scrolls and counts its height in its own.
  _boxScale(box) {
    if (this._isPage(box) || !box.offsetHeight) return 1;
    const { height } = box.getBoundingClientRect();
    // offsetHeight is a whole number, which is no zoom.
    return Math.abs(height - box.offsetHeight) < 1 ? 1 : height / box.offsetHeight;
  }

  // Returns how far the box moved.
  _scrollBox(box, dy) {
    const before = box.scrollTop;
    // Not `scrollTop +=`, which a page's smooth scrolling would animate, and
    // which in Firefox undoes a wheel tick the page has not heard of yet. From
    // a fraction of a pixel Firefox moves on to a whole one, which now and then
    // undoes one as well.
    const k = this._boxScale(box);
    box.scrollBy({ top: Math.round(before + dy / k) - before, behavior: 'instant' });
    this._leftAt.set(box, box.scrollTop);
    return (box.scrollTop - before) * k;
  }

  // Pins both ends to a leaf's content: block sentinels have no DOM spot.
  _normalizeSel(sel) {
    const len = this.editor.len();
    const fix = (p) => {
      p = Math.max(0, Math.min(len, p | 0));
      const leaf = this._leafRowAt(p) ?? this.index.leafAt(p);
      if (!leaf) return p;
      return Math.max(leaf.start, Math.min(leaf.start + leaf.len, p));
    };
    return { anchor: fix(sel.anchor), head: fix(sel.head) };
  }

  // The rendered leaf holding model position `pos`. A position between
  // leaves (sentinels) belongs to the next leaf; null when that part of
  // the document is not rendered.
  _leafRowAt(pos) {
    const leaves = this.leaves;
    if (!leaves.length) return null;
    const i = bisectLeaf(leaves, pos);
    if (i < 0) return this._ranges[0]?.[0] === 0 ? leaves[0] : null;
    const leaf = leaves[i];
    if (pos <= leaf.start + leaf.len) return leaf;
    const next = leaves[i + 1];
    if (next) return this._rangeOf(leaf.idx) === this._rangeOf(next.idx) ? next : null;
    const last = this._ranges[this._ranges.length - 1];
    return last && last[1] >= this.editor.blockCount() ? leaf : null;
  }

  _rangeOf(idx) {
    const rs = this._ranges;
    for (let i = 0; i < rs.length; i++) if (idx >= rs[i][0] && idx < rs[i][1]) return i;
    return -1;
  }

  _posFromDom(node, offset) {
    if (!node || !this.root.contains(node)) return null;
    for (let n = node; n && n !== this.root; n = n.parentNode) {
      const row = n.tpwRow;
      if (row && row.leaf) return row.start + Math.min(row.len, offsetInLeaf(n, node, offset));
    }
    // A boundary between blocks (root, list, table, row, cell or spacer):
    // the leaf after it, else the end of the one before.
    const after = this._leafAfterPoint(node, offset);
    if (after) return after.start;
    const before = this._leafBeforePoint(node, offset);
    return before ? before.start + before.len : null;
  }

  _edgeLeafIn(n, last) {
    if (n.tpwRow?.leaf) return n.tpwRow;
    for (let c = last ? n.lastChild : n.firstChild; c; c = last ? c.previousSibling : c.nextSibling) {
      if (c.nodeType !== 1) continue;
      const r = this._edgeLeafIn(c, last);
      if (r) return r;
    }
    return null;
  }

  _leafAfterPoint(node, offset) {
    let parent = node.nodeType === 1 ? node : node.parentNode;
    let n = node.nodeType === 1 ? node.childNodes[offset] ?? null : node.nextSibling;
    for (;;) {
      for (; n; n = n.nextSibling) {
        if (n.nodeType !== 1) continue;
        const r = this._edgeLeafIn(n, false);
        if (r) return r;
      }
      if (!parent || parent === this.root) return null;
      n = parent.nextSibling;
      parent = parent.parentNode;
    }
  }

  _leafBeforePoint(node, offset) {
    let parent = node.nodeType === 1 ? node : node.parentNode;
    let n = node.nodeType === 1 ? (offset > 0 ? node.childNodes[offset - 1] : null) : node.previousSibling;
    for (;;) {
      for (; n; n = n.previousSibling) {
        if (n.nodeType !== 1) continue;
        const r = this._edgeLeafIn(n, true);
        if (r) return r;
      }
      if (!parent || parent === this.root) return null;
      n = parent.previousSibling;
      parent = parent.parentNode;
    }
  }

  // --- rendering

  _sync() {
    // Callers that hold a view across time (printing, a timer) may be late.
    if (this._destroyed) return;
    const t0 = performance.now();
    const count = this.editor.blockCount();
    const windowed = count > this.virtualizeAbove;
    if (this._syncText(count, windowed)) {
      this._drew(t0);
      return;
    }
    this.shapeSeq++;
    // What the user is reading, in blocks as they are now. A document drawn
    // whole before and after leaves keeping it in place to the browser.
    let place = null;
    this._idxNow = null;
    if (windowed || this._heights) {
      this._heights ??= this._heightsOfDrawn();
      place = this._reading();
      this._followEdits(count);
      place = this._placeNow(place);
      for (const t of this._tables()) this._across.set(t.tpwRow.idx, t.scrollLeft);
      this._across = new Map([...this._across].map(([idx, x]) => [this._idxNow(idx), x]).filter(([idx, x]) => idx < count && x));
    }
    this._seenSeq = this.editor.changeSeq();
    if (!windowed) this._heights = null;
    this._ranges = windowed ? this._virtualRanges(count, place) : [[0, count]];
    this._count = count;
    const hm = this._heights;
    if (hm) this._setNativeAnchoring(false);
    const rows = [];
    for (let k = 0; k < this._ranges.length; k++) {
      const [a, b] = this._ranges[k];
      const gapFrom = k === 0 ? 0 : this._ranges[k - 1][1];
      if (hm && a > gapFrom) rows.push(this._spacerRow(k, hm.yOfBlock(a) - hm.yOfBlock(gapFrom)));
      for (const r of fetchRows(this.editor, a, b, this.model, this.atoms)) rows.push(r);
    }
    if (hm) {
      const end = this._ranges[this._ranges.length - 1]?.[1] ?? 0;
      if (end < hm.count) rows.push(this._spacerRow('end', hm.totalHeight() - hm.yOfBlock(end)));
    }
    followDirections(rows);
    this._reconcile(rows);
    if (place) this._keepInView(place);
    this._place = hm ? place : null;
    if (hm) this._place = this._topOfView();
    else this._setNativeAnchoring(true);
    this._drew(t0);
  }

  _drew(t0) {
    this.notes.drew();
    this.cells.paint();
    this.stats.lastRenderMs = performance.now() - t0;
    this.stats.renders++;
    this.decorations.schedule();
    this.onRender();
  }

  // Draws a change that is all inside the text of one drawn block, as typing
  // is, and says whether it was one. The other blocks only move along. A table
  // is drawn whole, and to read and compare all of a long one takes longer
  // than a letter may.
  _syncText(count, windowed) {
    const { editor } = this;
    const [seq, from, oldLen, newLen] = editor.touchedSince(this._readSeq);
    this._readSeq = seq;
    if (from === undefined || (!oldLen && !newLen) || windowed !== Boolean(this._heights)) return false;
    if (this._count !== count || this._forceAround || this.composing || !this._ranges.length) return false;
    const at = bisectLeaf(this.leaves, from);
    const old = this.leaves[at];
    if (!old?.sig || old.atom || old.loose || from + oldLen > old.start + old.len) return false;
    // Loose text can start where the block after it does.
    if (this.leaves[at + 1]?.loose || this.leaves[at - 1]?.loose) return false;
    // A block with no signature waits to be drawn again.
    if (this.rows.some((r) => !r.sig)) return false;
    const grown = newLen - oldLen;
    const [row, more] = fetchRows(editor, old.idx, old.idx + 1, this.model, this.atoms);
    // No break came or went, neither in the block nor around it.
    if (more || !row?.leaf || row.atom || row.start !== old.start || row.len !== old.len + grown) return false;
    if (row.kind !== old.kind || row.depth !== old.depth) return false;
    // The lines after it, and the side a list's markers are on, go by its side.
    const k = this.rows.indexOf(old);
    if (!followDirection(this.rows, k, row)) return false;
    const place = windowed ? this._reading() : null;
    row.el = old.el;
    this._seenSeq = editor.changeSeq();
    if (windowed) this._heightsSeq = seq;
    if (row.sig !== old.sig) {
      this._rendering = true;
      try {
        fillLeaf(row.el, row, this);
      } finally {
        this._observer.takeRecords();
        this._rendering = false;
      }
    }
    row.el.tpwRow = row;
    if (row.depth > 0 && wordsChanged(row.el)) {
      const table = this._tables().find((t) => t.contains(row.el));
      if (table) {
        table.tpwRoom = null;
        fitTables([table], this.root);
      }
    }
    this.leaves[at] = row;
    // A table, row or cell around the block keeps the text it was read with,
    // which nothing takes from a drawn row.
    this.rows[k] = row;
    if (grown) for (let i = k + 1; i < this.rows.length; i++) if (!this.rows[i].spacer) this.rows[i].start += grown;
    this.stats.rebuiltLeaves = 1;
    if (windowed) {
      this._measure();
      if (place) this._keepInView(place);
      this._place = this._topOfView();
      this._scheduleWindow();
      // The selection went to a block outside the window.
      if (!this._leafRowAt(this.sel.anchor) || !this._leafRowAt(this.sel.head)) return false;
    }
    return true;
  }

  _spacerRow(key, height) {
    return { spacer: true, key, height: Math.max(0, height), sig: `spacer:${key}`, leaf: false, depth: -1, el: null };
  }

  // Keeps every element whose row looks the same (matching prefix and
  // suffix of render signatures) and rebuilds only the stretch between.
  _reconcile(next) {
    const old = this.rows;
    const n = next.length;
    const m = old.length;
    const composingEl = this.composing?.el;
    // After a remote batch the composing block is found by position, not by
    // slot, and only that row may keep the composing element.
    const rebased = Boolean(composingEl && this.composing.base);
    const pinned = rebased ? this._composingRow(next) : null;
    if (rebased) {
      if (pinned) pinned.sig = '';
      for (const o of old) if (o.el === composingEl) o.sig = '';
    }
    let p = 0;
    while (p < n && p < m && old[p].sig && old[p].sig === next[p].sig) {
      next[p].el = old[p].el;
      p++;
    }
    let s = 0;
    while (s < n - p && s < m - p && old[m - 1 - s].sig && old[m - 1 - s].sig === next[n - 1 - s].sig) {
      next[n - 1 - s].el = old[m - 1 - s].el;
      s++;
    }
    // A window that moved over a long document still holds most of the same
    // blocks. They keep their elements, and with them the selection.
    const kept = new Map();
    const taken = new Set();
    if (this._idxNow) {
      const byIdx = new Map();
      for (let k = p; k < m - s; k++) if (!old[k].spacer && !old[k].loose) byIdx.set(this._idxNow(old[k].idx), old[k]);
      for (let k = p; k < n - s; k++) {
        const o = next[k].spacer || next[k].loose ? null : byIdx.get(next[k].idx);
        if (!o || !o.sig || o.sig !== next[k].sig || o.el === composingEl) continue;
        kept.set(next[k], o.el);
        taken.add(o);
      }
    }
    let rebuilt = 0;
    const fresh = [];
    const drawn = [];
    this._rendering = true;
    try {
      for (let k = p; k < n - s; k++) {
        const r = next[k];
        if (kept.has(r)) {
          r.el = kept.get(r);
          continue;
        }
        const o = old[k];
        let slot = o && k < m - s && !taken.has(o) ? o : null;
        if (r.spacer) {
          r.el = slot?.spacer && slot.key === r.key ? slot.el : createSpacer(this.doc);
        } else if (r.leaf) {
          if (rebased && slot?.el === composingEl && r !== pinned) slot = null;
          if (rebased ? r === pinned : slot?.leaf && slot.el && slot.el === composingEl) {
            // Never replace a block mid-composition; it re-renders after.
            r.el = composingEl;
            r.sig = '';
          } else if (slot?.leaf && slot.el && slot.kind === r.kind && !slot.atom && !r.atom && slot.el.nodeName === leafTag(r)) {
            r.el = fillLeaf(slot.el, r, this);
            rebuilt++;
          } else {
            r.el = createLeaf(this.doc, r, this);
            if (r.atom && !this.atoms.isBuiltIn(r.atom.type)) drawn.push(r.el);
            rebuilt++;
          }
        } else {
          r.el = slot && !slot.leaf && !slot.spacer && slot.kind === r.kind && slot.el ? slot.el : createContainer(this.doc, r);
          if (this._heights && r.kind === TABLE) fresh.push(r);
          applyOpenAttrs(r.el, r.attrs);
        }
      }
      for (const r of next) {
        r.el.tpwRow = r;
        if (r.spacer) r.el.style.height = `${r.height}px`;
      }
      placeRows(this.root, next, {
        spans: this.editor.canMergeCells !== false,
        pin: composingEl,
        listsBefore: (idx, resume) => this.editor.listsBefore(idx, resume),
      });
      drawn.forEach(boxAtom);
      const tables = this._tables(next);
      // A table that something was drawn in, or taken from, may need wider
      // columns for its words or do with narrower ones.
      let table = null;
      for (let k = 0; k < n && k <= n - s && (p < n - s || p < m - s); k++) {
        if (next[k].depth <= 0) table = tables.includes(next[k].el) ? next[k].el : null;
        if (table && k >= p - 1) table.tpwGroups = table.tpwRoom = null;
      }
      if (tables.some((t) => !t.tpwRoom)) fitTables(tables, this.root);
      for (const { el, idx } of fresh) {
        if (!el.classList.contains('tpw-table-wide')) continue;
        el.scrollLeft = this._across.get(idx) ?? 0;
        markMore(el);
      }
    } finally {
      this._observer.takeRecords();
      this._rendering = false;
    }
    this.rows = next;
    this.leaves = next.filter((r) => r.leaf);
    this._whole.see(this.leaves);
    // A render that dropped the composing block (a peer deleted it) ended
    // the composition; the browser sends no compositionend for it.
    if (composingEl && !composingEl.isConnected) this.composing = null;
    this.stats.rebuiltLeaves = rebuilt;
    if (this._heights) {
      this._measure();
      // Blocks shorter than their estimate can leave part of the window bare.
      this._scheduleWindow();
    }
  }

  // The drawn tables. One inside a cell renders as paragraphs of the cell.
  _tables(rows = this.rows) {
    return rows.filter((r) => r.kind === TABLE && r.depth === 0 && !r.leaf && !r.spacer).map((r) => r.el);
  }

  _ensureRendered() {
    if (!this._heights) return;
    if (!this._leafRowAt(this.sel.anchor) || !this._leafRowAt(this.sel.head)) this._sync();
  }

  // --- virtualization (only above `virtualizeAbove` blocks)

  _virtualRanges(count, place) {
    let [a, b] = this._blocksWithin(OVERSCAN_PX, place);
    if (this._forceAround) {
      a = Math.min(a, this._forceAround[0]);
      b = Math.max(b, this._forceAround[1]);
      this._forceAround = null;
    }
    const ranges = [this._topLevelRange(a, b, count)];
    // The selection's blocks stay rendered wherever the viewport is, so
    // the DOM selection can always show the model's.
    for (const pos of [this.sel.anchor, this.sel.head]) {
      const idx = this.editor.blockAt(Math.min(pos, this.editor.len()));
      if (!ranges.some(([x, y]) => idx >= x && idx < y)) ranges.push(this._topLevelRange(idx, idx + 1, count));
    }
    ranges.sort((x, y) => x[0] - y[0]);
    const merged = [];
    for (const r of ranges) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else merged.push([...r]);
    }
    return merged;
  }

  // The heights of a document that was drawn whole until now. Nothing read
  // the change feed meanwhile, so _followEdits has to ask it for everything.
  _heightsOfDrawn() {
    this._heightsSeq = 0;
    const hm = new HeightMap(this._ranges[0]?.[1] ?? 0, ESTIMATED_BLOCK_PX);
    this._measure(hm);
    return hm;
  }

  // Brings the height map in step with the text. Blocks an edit put in get an
  // estimate and the others keep their height, so the spacers do not move.
  // `_idxNow` turns a block index from before into the one it has now, NaN
  // for a block that went.
  _followEdits(count) {
    const { editor } = this;
    const hm = this._heights;
    const [seq, from, oldLen, newLen] = editor.touchedSince(this._heightsSeq);
    this._heightsSeq = seq;
    const grown = count - hm.count;
    this._idxNow = (idx) => idx;
    if (from !== undefined && !oldLen && !newLen && !grown) return;
    // The change feed folds all edits since into one range. One block more
    // on each side: a change at a block's edge can be named by either
    // neighbour.
    let first = 0;
    let last = hm.count - 1;
    if (from !== undefined) {
      const start = Math.max(0, editor.blockAt(Math.max(0, from - 1)) - 1);
      const end = Math.min(count, editor.blockAt(from + newLen) + 2) - grown - 1;
      if (start <= end + 1 && end <= last) [first, last] = [start, end];
    }
    // Two edits far apart leave most of that range as it was. The drawn
    // blocks in it say where they went, and so how much was put in or taken
    // out between them.
    const drawn = this._drawnNow();
    let [was, now] = [first, first];
    const step = (toWas, toNow) => {
      const [removed, added] = [toWas - was, toNow - now];
      if (removed !== added) hm.splice(now, removed, added);
      [was, now] = [toWas + 1, toNow + 1];
    };
    for (const [idx, at] of drawn) if (idx >= was && idx <= last && at >= now && at <= last + grown) step(idx, at);
    if (last + 1 + grown >= now) step(last + 1, last + 1 + grown);
    if (hm.count !== count) hm.reset(count);
    this._idxNow = (idx) => drawn.get(idx) ?? (idx < first ? idx : idx > last ? idx + grown : NaN);
  }

  // Index before the edits since the last render -> index now, for each drawn
  // block; NaN for one that went. Empty when the feed does not reach back.
  _drawnNow() {
    const rows = this.rows.filter((r) => !r.spacer && !r.loose);
    const leaves = rows.filter((r) => r.leaf);
    // The unit of text that stands for a block and goes when it does: its
    // open token, or in the mock the line's newline.
    const lines = this.model === 'newline';
    const unit = leaves.map((r) => (lines ? r.start + r.len : r.start - 1));
    const { editor } = this;
    const from = editor.mapPositions(unit, this._seenSeq);
    const to = from && editor.mapPositions(unit.map((p) => p + 1), this._seenSeq, -1);
    const out = [];
    if (to) {
      // A table, row or cell goes with the first block inside it.
      let moved = NaN;
      for (let i = rows.length - 1, k = leaves.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (r.leaf) {
          moved = to[k] === from[k] + 1 ? editor.blockAt(lines ? from[k] : to[k]) - r.idx : NaN;
          k--;
        }
        out.push([r.idx, r.idx + moved]);
      }
    }
    return new Map(out.reverse());
  }

  // A place from _topOfView, by where its blocks are after _followEdits.
  _placeNow(place) {
    const blocks = (place?.blocks ?? []).map(({ idx, y }) => ({ idx: this._idxNow(idx), y }));
    const there = blocks.filter((b) => b.idx < this._heights.count);
    return there.length ? { blocks: there } : null;
  }

  // The blocks [a, b) the window shows with `place` where it is, by the
  // height map, and `extra` px beyond each edge.
  _blocksWithin(extra, place = this._place) {
    const hm = this._heights;
    const view = this._viewport();
    const at = place?.blocks[0];
    // The window is in its own pixels and the heights in the text's.
    const k = this._textScale();
    const top = at ? hm.yOfBlock(at.idx) - at.y / k : (view.top - this._contentTop()) / k;
    const bottom = top + (view.bottom - view.top) / k;
    return [hm.blockAtY(Math.max(0, top - extra)), Math.min(hm.count, hm.blockAtY(Math.max(0, bottom + extra)) + 1)];
  }

  // Whether the page does not show the text at all, as in a closed tab
  // panel: nothing has a size then.
  _hidden() {
    return !this.root.getClientRects().length;
  }

  // The part of the window the text can show in.
  _viewport() {
    let top = -Infinity;
    let bottom = Infinity;
    for (const box of this._scrollBoxes()) {
      const r = this._innerBox(box);
      top = Math.max(top, r.top);
      bottom = Math.min(bottom, r.bottom);
    }
    return { top, bottom: Math.max(top, bottom) };
  }

  // Where the first block starts, in window coordinates.
  _contentTop() {
    const pad = parseFloat(this.doc.defaultView.getComputedStyle(this.root).paddingTop) || 0;
    return this.root.getBoundingClientRect().top + (this.root.clientTop + pad) * this._textScale();
  }

  // How many pixels of the window one pixel of the text's own takes: other
  // than one where a host zooms the editor or shows it scaled. The height map
  // is kept in the text's own, since the spacers that stand for blocks not
  // drawn are sized from it, while every rectangle the browser reports is in
  // the window's. Mixed, a pull of the scrollbar led to another part of a
  // long document.
  _textScale() {
    const own = this.root.offsetWidth;
    if (!own) return 1;
    const { width } = this.root.getBoundingClientRect();
    // offsetWidth is a whole number, which is no zoom.
    return Math.abs(width - own) < 1 ? 1 : width / own;
  }

  // The browser's scroll anchoring and the spacers correct for the same
  // height changes, and each correction sets off the other: one wheel tick
  // ran on for thousands of pixels. With spacers the view does it alone.
  _setNativeAnchoring(on) {
    if (this._nativeAnchoring === on) return;
    this._nativeAnchoring = on;
    for (const box of this._scrollBoxes()) box.style.overflowAnchor = on ? '' : 'none';
  }

  // What the user is reading, as _topOfView gives it. When the text has
  // another width, other lines have slid into the window until _onResize
  // brings back what was there, and an animation frame can come between.
  _reading() {
    return this._place && this.root.clientWidth !== this._width ? this._place : this._topOfView();
  }

  // What the top of the window shows, for _keepInView after a render:
  // blocks that are rendered, or a spot the height map names, each with its
  // distance from the window's top. While hidden, what it showed before.
  _topOfView() {
    if (this._hidden()) return this._place ?? null;
    const view = this._viewport();
    let lo = 0;
    let hi = this.leaves.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.leaves[mid].el.getBoundingClientRect().bottom <= view.top) lo = mid + 1;
      else hi = mid;
    }
    const blocks = [];
    // Several, since the first may be the one an edit replaces.
    for (const leaf of this.leaves.slice(lo, lo + 8)) {
      const y = leaf.el.getBoundingClientRect().top;
      if (y >= view.bottom) break;
      blocks.push({ idx: leaf.idx, y: y - view.top });
    }
    if (blocks.length) return { blocks };
    const k = this._textScale();
    const y = (view.top - this._contentTop()) / k;
    if (y <= 0) return null;
    const idx = this._heights.blockAtY(y);
    return { blocks: [{ idx, y: (this._heights.yOfBlock(idx) - y) * k }] };
  }

  // Scrolls so that what _topOfView found is where it was, whatever the
  // blocks above it turned out to measure.
  _keepInView({ blocks }) {
    if (this._hidden()) return;
    for (const { idx, y } of blocks) {
      const row = this.rows.find((r) => !r.spacer && !r.loose && r.idx === idx);
      if (!row) continue;
      const dy = row.el.getBoundingClientRect().top - this._viewport().top - y;
      const box = this._scrollBoxes().find((b) => b.scrollHeight > b.clientHeight + 1);
      if (box && Math.abs(dy) >= 0.5) this._scrollBox(box, dy);
      return;
    }
  }

  // Widens [a, b) to whole top-level blocks so a table is never cut.
  _topLevelRange(a, b, count) {
    a = Math.max(0, Math.min(a, count - 1));
    b = Math.max(a + 1, Math.min(b, count));
    while (a > 0 && this.editor.blocks(a, a + 1)[0].depth > 0) a--;
    while (b < count && this.editor.blocks(b, b + 1)[0].depth > 0) b++;
    return [a, b];
  }

  // A block's height runs to the top of the next one, so the margins
  // between them count. A table's is on its own entry, none on its cells'.
  _measure(hm = this._heights) {
    if (this._hidden()) return;
    const k = this._textScale();
    let open = null;
    let openTop = 0;
    for (const r of this.rows) {
      if (r.loose) continue;
      if (r.depth > 0) {
        hm.setMeasured(r.idx, 0);
        continue;
      }
      const { top } = r.el.getBoundingClientRect();
      if (open) hm.setMeasured(open.idx, (top - openTop) / k);
      open = r.spacer ? null : r;
      openTop = top;
    }
    if (open) hm.setMeasured(open.idx, open.el.getBoundingClientRect().height / k);
  }

  _onScroll(e) {
    if (e.target.tpwRow?.kind === TABLE) {
      markMore(e.target);
      this.cells.scrolledAcross();
    }
    if (!holds(e.target, this.root)) return;
    if (this._heights) this._scheduleWindow();
    this.decorations.moved();
    // The view's own scrolling for the caret is over at once.
    const box = e.target === this.doc ? this.doc.scrollingElement : e.target;
    const own = this._leftAt.get(box) === box?.scrollTop;
    this._followCaret();
    if (!own) this._noteScroll();
  }

  _scheduleWindow() {
    if (this._windowQueued) return;
    this._windowQueued = true;
    this._windowFrame = requestAnimationFrame(() => {
      this._windowQueued = false;
      if (!this._heights || this._hidden()) return;
      // The browser tells of a click made while the text scrolls after this.
      this.getSelection();
      const same = this.editor.changeSeq() === this._seenSeq;
      if (same) this._place = this._reading();
      if (same && this._windowCovered()) return;
      if (!this._composingAllowsWindow(same)) return;
      const count = this.editor.blockCount();
      if (same && JSON.stringify(this._virtualRanges(count, this._place)) === JSON.stringify(this._ranges)) return;
      this._sync();
      this._restoreSelection(false);
      this._followCaret();
    });
  }

  // Whether a new window may be drawn around an IME composition, as a
  // peer's batch is. Not once it reached into blocks other than its own:
  // those are read back when it ends.
  _composingAllowsWindow(same) {
    const c = this.composing;
    if (!c || c.base) return true;
    if (!same || c.touched.size || c.structural) return false;
    this._captureCompositionBase(c);
    return Boolean(c.base);
  }

  // Whether the rendered blocks still reach well past the window's edges.
  _windowCovered() {
    const [a, b] = this._blocksWithin(OVERSCAN_PX / 3);
    const shown = this._ranges.some(([x, y]) => x <= a && b <= y);
    return shown && Boolean(this._leafRowAt(this.sel.anchor) && this._leafRowAt(this.sel.head));
  }

  // Runs before the browser moves the caret natively, so the blocks it can
  // move into exist in the DOM. Document start and end are handled here
  // outright: the blocks there are usually not rendered. True when handled.
  _prepareNavigation(combo) {
    this._syncSelFromDom();
    const extend = combo.includes('Shift-');
    const docEdge = /Mod-(Shift-)?(Home|End)$/.test(combo) || (isMac() && /Mod-(Shift-)?Arrow(Up|Down)$/.test(combo));
    if (docEdge) {
      const toEnd = /End|Down/.test(combo);
      const target = toEnd ? this.index.lastLeaf() : this.index.firstLeaf();
      if (!target) return false;
      const pos = toEnd ? target.start + target.len : target.start;
      this._forceAround = [target.idx, target.idx + 1];
      if (this.scroller) this.scroller.scrollTop = toEnd ? this.scroller.scrollHeight : 0;
      this.setSelection(extend ? this.sel.anchor : pos, pos);
      return true;
    }
    const idx = this.editor.blockAt(this.sel.head);
    const reach = /Page/.test(combo) ? 80 : 4;
    const range = this._ranges.find(([x, y]) => idx >= x && idx < y) ?? [idx, idx + 1];
    if (idx - range[0] < reach || range[1] - idx <= reach) {
      this._forceAround = [Math.max(0, idx - reach), idx + reach + 1];
      this._sync();
      this._restoreSelection(true);
    }
    return false;
  }
}
