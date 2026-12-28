// Types of src/index.js. Written by hand, except for the core's own, which
// wasm-pack writes beside the compiled module (scripts/build-wasm.sh).
import type {
  Attrs, Batch, Block, Snapshot, TextChange, TpwEditor, TpwServer,
} from './pkg/treapwriter_wasm.js';

export type {
  Applied, Attrs, Batch, Block, Deletion, LogEntry, Sendable, Snapshot, SnapshotBlock, SnapshotRun, SnapshotStyle,
  Span, TableCell, TableGrid, TextChange, TpwEditor, TpwServer,
} from './pkg/treapwriter_wasm.js';

/** Positions count UTF-16 units, and each edge of a block takes one. */
export interface Selection {
  anchor: number;
  head: number;
}

/** What a loaded document may be given as. A plain string is read as HTML when it holds markup, and as text otherwise. */
export type DocumentSource = Snapshot | string | { html: string } | { text: string };

export type ChangeKind =
  | 'edit' | 'mark' | 'format' | 'block' | 'comment' | 'paste' | 'undo' | 'redo'
  /** Text the browser changed itself, such as an IME or autocorrect. */
  | 'dom'
  | 'remote' | 'load'
  | (string & {});

export interface Transaction {
  kind: ChangeKind;
  /** A peer made it. */
  remote: boolean;
  /** Keep it with positions to bring them up to date later with `view.mapPositions`. */
  seq: number;
  /**
   * The text changes since the event before this one. Empty when only
   * formatting changed, null when another document was loaded or too much has
   * changed since to say.
   */
  changes: TextChange[] | null;
  selection: Selection;
}

export interface EditorEvents {
  transaction: (event: Transaction) => void;
  change: (event: Transaction) => void;
  selectionChange: (selection: Selection) => void;
  focus: () => void;
  blur: () => void;
}

// --- plugins

/** Returns true when it took the key. Names are written like 'Mod-Shift-Alt-x', where Mod is Cmd on a Mac and Ctrl elsewhere. */
export type KeyHandler = (view: DomView, event: KeyboardEvent) => boolean | void;
export type Keymap = Record<string, KeyHandler>;

export interface Decoration {
  from: number;
  to: number;
  /** One of the plugin's own `highlights`. */
  name: string;
}

/** Runs when the text before the caret, from the start of its block, ends in a match after typing. */
export interface InputRule {
  regex: RegExp;
  /**
   * The rule runs in suggest mode too, because it changes text only through
   * a command. Without it the rule waits for edit mode.
   */
  suggests?: boolean;
  /** The rule waits for Enter, which starts no new block when the rule changed something. */
  enter?: boolean;
  /** `from` to `to` is the matched text. */
  apply(view: DomView, match: RegExpExecArray, from: number, to: number): void;
}

export interface Plugin {
  name?: string;
  keymap?: Keymap;
  inputRules?: InputRule[];
  init?(view: DomView): void;
  destroy?(view: DomView): void;
  readOnlyChanged?(view: DomView, readOnly: boolean): void;
  modeChanged?(view: DomView, mode: Mode): void;
  /**
   * CSS declarations for each name `decorate` returns. Only what
   * `::highlight()` takes has an effect: colours, text-decoration and
   * text-shadow. The names find, find-current, comment-pending, link-pending
   * and symbol-pending are taken.
   */
  highlights?: Record<string, string>;
  /** The ranges to paint in the text from `from` to `to`. It must not change the document or the DOM. */
  decorate?(view: DomView, range: { from: number; to: number }): Decoration[];
  /** Returns the content to use in place of what was pasted or dropped. */
  transformPasted?(ir: IRBlock[]): IRBlock[];
  /**
   * True when it did the paste itself. `ir` is empty for files, which the
   * event has. The event is an InputEvent when the browser pastes from a menu
   * of its own, and in Chrome on a Mac the key press for Cmd+Shift+V, which
   * has no data: take text from `ir`.
   */
  handlePaste?(view: DomView, event: ClipboardEvent | InputEvent | KeyboardEvent, ir: IRBlock[]): boolean | void;
  /** The same for a drop at `pos`. */
  handleDrop?(view: DomView, event: DragEvent, ir: IRBlock[], pos: number): boolean | void;
  /** A promise of the image's address. The document then never holds its bytes. */
  uploadImage?(file: File): Promise<string>;
}

/** A block of text as `view.textBlocks` lists it. */
export interface TextBlock {
  idx: number;
  kind: number;
  depth: number;
  attrs: Attrs;
  text: string;
  /** Where the text starts. */
  pos: number;
}

/** A kind of paragraph drawn as one object, such as an embed. Its text stays what is stored. */
export interface AtomType<T extends object = any> {
  /** Falsy when the paragraph is not one of these, and what `toDOM` needs when it is. */
  match(entry: Pick<Block, 'kind' | 'text' | 'attrs'>): T | null | undefined | false;
  toDOM(atom: T & { type: string }, view: DomView): HTMLElement;
}

// --- the view

/** What `view.command` hands to its function. */
export interface CommandContext {
  editor: TpwEditor;
  index: ModelIndex;
  author: number;
  time: number;
  now(): number;
}

/** The rendered document's index. Its members are not part of the API. */
export interface ModelIndex {
  readonly model: unknown;
}

/** In 'suggest' edits become suggestions that someone accepts or rejects. 'view' is read-only. */
export type Mode = 'edit' | 'suggest' | 'view';

export interface DomViewOptions {
  authorId?: () => number;
  readOnly?: boolean;
  mode?: Mode;
  /** False leaves every built-in shortcut out, a list the keymaps it names. */
  keymap?: false | string[];
  atoms?: Record<string, AtomType>;
  scroller?: HTMLElement;
  onChange?: EditorEvents['change'];
  onTransaction?: EditorEvents['transaction'];
  onSelectionChange?: EditorEvents['selectionChange'];
  onFocus?: EditorEvents['focus'];
  onBlur?: EditorEvents['blur'];
}

/** The editable document without anything around it. `createEditor` makes one. */
export class DomView {
  constructor(root: HTMLElement, editor: TpwEditor, options?: DomViewOptions);
  readonly root: HTMLElement;
  readonly doc: Document;
  readonly editor: TpwEditor;
  readonly readOnly: boolean;
  readonly index: ModelIndex;
  readonly mode: Mode;
  /** How many images are on their way to the storage of `uploadImage`. A page that closes now loses them. */
  readonly uploading: number;
  /**
   * Whether this view hears its peers, for a transport of your own. While it
   * does not, an upload of a peer's that says nothing is not given up. A
   * connection that is lost or back is told to a screen reader.
   */
  setConnected(on: boolean): void;
  /**
   * Tells `message` to a screen reader, once it is through with what it is
   * reading. It goes out after `wait` ms (100), unless another with the same
   * `key` (the message itself) takes its place before.
   */
  announce(message: string, options?: { key?: string; wait?: number }): void;
  setReadOnly(on: boolean): void;
  setMode(mode: Mode): void;
  /** Returns a function that takes the plugin out. High priority puts its keys and its other hooks before those of the editor's own parts. */
  use(plugin: Plugin, options?: { priority?: 'high' }): () => void;
  destroy(): void;

  focus(): void;
  hasFocus(): boolean;
  getSelection(): Selection;
  setSelection(anchor: number, head?: number): void;
  setCaret(pos: number): void;
  selectAll(): boolean;

  /**
   * Runs `fn` over the selection as one undo step. It may return the selection
   * to show; without one the selection stays on its text. False when nothing
   * changed, as in a read-only view.
   */
  command(
    fn: (ctx: CommandContext, from: number, to: number, selection: Selection) => Selection | null | false | void,
    kind?: ChangeKind,
  ): boolean;
  /** Runs `edit` as a change the user did not make: undo passes it over. */
  applyUntracked(edit: (editor: TpwEditor, ctx: CommandContext) => void, kind?: ChangeKind): void;
  /** Applies steps from the authority. Returns `extra` moved with the text. */
  applyRemote(batch: Batch, own?: boolean, extra?: number[]): number[];
  /** Tells the view that `editor` was changed directly. */
  refresh(): void;
  notifyChange(kind?: ChangeKind): void;

  toggleMark(bit: number): void;
  setBlockKind(kind: number): void;
  insertTable(rows: number, cols: number): void;
  undo(): void;
  redo(): void;
  canUndo(): boolean;
  canRedo(): boolean;

  /**
   * Moves positions a host kept at `sinceSeq` to where their text is now. Null
   * when another document was loaded or the change is too old. `assoc` 1 moves
   * a position with text inserted at it, -1 leaves it before that text.
   */
  mapPositions(positions: ArrayLike<number>, sinceSeq: number, assoc?: 1 | -1): number[] | null;
  textBlocks(from: number, to: number): TextBlock[];
  /** Runs every plugin's `decorate` again, for one whose answer changed without the document changing. */
  redecorate(): void;
  posToDom(pos: number): { node: Node; offset: number } | null;
  domToPos(node: Node, offset: number): number | null;
}

// --- createEditor

export interface CommentUser {
  id: string;
  name: string;
}

export interface EditorOptions {
  /** The editor is built inside it and fills its height. */
  parent: HTMLElement;
  /** Opened before the editor shows, so it cannot be undone. */
  doc?: DocumentSource;
  /** An editor the host made, for instance one that joined a collaboration session. */
  editor?: TpwEditor;
  /** 'mock' runs without WebAssembly. For tests only. */
  backend?: 'mock';
  /** Who the user's edits belong to, a whole number from 1 to 65535. 1 by default. */
  author?: number | (() => number);
  readOnly?: boolean;
  mode?: Mode;
  /** The accessible name of the text. */
  label?: string;
  plugins?: Plugin[];
  atoms?: Record<string, AtomType>;
  /** Replaces UI strings, by the keys of src/dom/phrases.js. They hold for the whole page. */
  phrases?: Record<string, string | ((...args: any[]) => string)>;
  /** The host's own keys, which run first. False or a list of names leaves built-in ones out. */
  keymap?: Keymap | false | string[];
  /** True builds a row above the text, an element gets that row, and an object places the parts. */
  toolbar?: boolean | HTMLElement | { host: HTMLElement; undo?: HTMLButtonElement; redo?: HTMLButtonElement };
  find?: boolean | { container?: HTMLElement; scope?: Document | HTMLElement; highlightApi?: boolean };
  comments?: boolean | { store?: CommentStore; user?: CommentUser };
  /** Cards for suggested changes and a control for the mode, which goes into `modeHost`. Without `authors` a card says "You" or "Another author". */
  suggestions?: boolean | { modeHost?: HTMLElement; authors?: { name(id: number): string; color(id: number): string } };
  /** True adds a line below the text, an element gets the count. */
  wordCount?: boolean | HTMLElement;
  /** The list of headings beside the page, which the toolbar's insert menu opens too. On by default, and closed until `ui.outline.open()`. */
  outline?: boolean;
  /**
   * Keeps earlier versions of the document in `store`, and adds the panel to look at them to the toolbar's insert menu.
   * Without it there are none. True keeps them for as long as the page is open.
   */
  versions?: boolean | {
    store?: VersionStore;
    authors?: { name(id: number): string | null; color?(id: number): string | null };
    /** Milliseconds without an edit after which a version is made (60000), and after how long of editing any short pause will do (600000). */
    times?: { pause?: number; stretch?: number };
  };
  /** Markdown shortcuts and typographic replacements while typing. */
  inputRules?: boolean;
  /** Shows a message to the user, such as an image that is too big. Without it the editor shows its own. */
  notify?: (message: string) => void;
  /** Renders all of a long document while the page prints. */
  print?: boolean;
  onChange?: EditorEvents['change'];
  onTransaction?: EditorEvents['transaction'];
  onSelectionChange?: EditorEvents['selectionChange'];
  onFocus?: EditorEvents['focus'];
  onBlur?: EditorEvents['blur'];
}

export interface Editor {
  readonly view: DomView;
  readonly editor: TpwEditor;
  /** The parts around the text. Null for those left out. */
  readonly ui: EditorUi;
  getJSON(): Snapshot;
  /** Opens another document. Throws in a collaboration session, where peers would not see it. */
  setJSON(snapshot: Snapshot): void;
  getHTML(): string;
  /** Like `setJSON`. */
  setHTML(html: string): void;
  setReadOnly(on: boolean): void;
  /** Returns a function that stops it, as does `off`. */
  on<K extends keyof EditorEvents>(type: K, handler: EditorEvents[K]): () => void;
  off<K extends keyof EditorEvents>(type: K, handler: EditorEvents[K]): void;
  focus(): void;
  destroy(): void;
}

export interface EditorUi {
  box: HTMLElement;
  scroller: HTMLElement;
  page: HTMLElement;
  root: HTMLElement;
  toolbar: FormatToolbar | null;
  linkUi: { open(): void };
  /** The dialog of special characters. `recent` has those used lately, the last one first, for a host that keeps them. */
  symbols: { recent: string[]; readonly isOpen: boolean; open(): boolean; close(): void };
  /** The list of headings. With `focus`, opening it moves the keyboard there. */
  outline: { readonly isOpen: boolean; open(options?: { focus?: boolean }): void; close(): void; toggle(options?: { focus?: boolean }): void } | null;
  versions: VersionHistory | null;
  table: object;
  find: { open(options?: { replace?: boolean }): void; close(): void; readonly isOpen: boolean } | null;
  comments: { store: CommentStore; beginComment(): boolean; bindButton(button: HTMLButtonElement): HTMLButtonElement } | null;
  suggestions: { accept(id: string): boolean; reject(id: string): boolean; acceptAll(): boolean; rejectAll(): boolean; next(): void; previous(): void } | null;
  wordCount: object | null;
}

export interface ToolbarItem {
  id: string;
  group?: string;
  label: string;
  title?: string;
  /** Trusted HTML. */
  icon?: string;
  run?(view: DomView): void;
  isActive?(view: DomView, state: any): boolean;
  isEnabled?(view: DomView, state: any): boolean;
  /** A second press soon after means something, so the More menu stays open for it. */
  pressedTwice?: boolean;
  /** Leaves the button on in a read-only document, for one that changes nothing. */
  whenLocked?: boolean;
  menu?: ToolbarChoice[] | ((view: DomView) => ToolbarChoice[]);
}
export type ToolbarChoice = Pick<ToolbarItem, 'id' | 'label' | 'icon' | 'run' | 'isActive' | 'isEnabled'>;

export interface FormatToolbar {
  readonly buttons: Record<string, HTMLButtonElement>;
  /** Returns a function that takes the item out. */
  addItem(item: ToolbarItem): () => void;
  update(): void;
  focus(): boolean;
}

export function createEditor(options: EditorOptions): Promise<Editor>;

/** Fetches the compiled core once per page. */
export function loadCore(): Promise<{ TpwEditor: typeof TpwEditor; TpwServer: typeof TpwServer }>;

/** Replaces every earlier replacement, for controls built from now on. */
export function setPhrases(phrases: Record<string, string | ((...args: any[]) => string)>): void;

/** Syntax colours for code blocks in JavaScript and languages like it. */
export function codeHighlight(): Plugin;

/** Put a page break or a horizontal line at the caret as one undo step. False where it cannot go, such as a page break in a table. */
export function insertPageBreak(view: DomView): boolean;
export function insertLine(view: DomView): boolean;
/** Puts in a list of the document's headings with links to them, which follows the headings by itself. */
export function insertContents(view: DomView): boolean;
/** Puts a footnote at the caret, which goes to its text. In a note it goes back to the reference instead. False where none can go, such as in code. */
export function insertFootnote(view: DomView): boolean;
/** Goes from the reference beside the caret to its note, or from a note to its reference. False when the caret is at neither. */
export function followNote(view: DomView): boolean;
/** The parts of a header or footer. `{page}`, `{pages}`, `{title}` and `{date}` in them are filled in on paper, and `{{page}}` is the word in braces. */
export interface PageLine {
  left: string;
  center: string;
  right: string;
}
/** Paper, margins, header and footer of a document. Lengths are in millimetres. */
export interface PageSetup {
  /** A size of another name is given upright, whatever `landscape` says. */
  paper: 'A4' | 'Letter' | 'Legal' | 'A3' | 'A5' | { width: number; height: number };
  landscape: boolean;
  margins: { top: number; right: number; bottom: number; left: number };
  header: PageLine;
  footer: PageLine;
  /** The first page has `firstHeader` and `firstFooter`, which can be empty, in the place of the others. */
  differentFirst: boolean;
  firstHeader: PageLine;
  firstFooter: PageLine;
  firstNumber: number;
}
export function getPageSetup(view: DomView): PageSetup;
/** Changes what `changes` names and leaves the rest, as one undo step. False in a read-only view and where nothing changes. Throws a RangeError for a size, margin or number that no page has. */
export function setPageSetup(view: DomView, changes: Partial<Omit<PageSetup, 'margins' | 'header' | 'footer' | 'firstHeader' | 'firstFooter'>> & {
  margins?: Partial<PageSetup['margins']>;
  header?: Partial<PageLine>;
  footer?: Partial<PageLine>;
  firstHeader?: Partial<PageLine>;
  firstFooter?: Partial<PageLine>;
}): boolean;
/** Opens the dialog for it, which the insert and File menus open too. False in a read-only view. */
export function openPageSetup(view: DomView): boolean;
/** Types `text` as the keyboard does: in the format at the caret, over the selection, and as a suggestion while suggesting. */
export function typeText(view: DomView, text: string): boolean;

/** Takes the format at the caret or selection, with that of the paragraph when all of it is selected. False where there is none. */
export function copyFormat(view: DomView): boolean;
/** Puts what `copyFormat` took on the selection, or on the next text typed at a caret. */
export function applyFormat(view: DomView): boolean;

/**
 * Changes the case of the selected text or the word at the caret, `title` being a capital on each word.
 * The nearest `lang` attribute around the text says by which language's rules.
 */
export function changeCase(view: DomView, to: 'lower' | 'upper' | 'title'): boolean;

/** Replaces [from, to] with `text`, for use inside `view.command`. */
export function insertText(ctx: CommandContext, from: number, to: number, text: string, marks?: number, attrs?: Attrs): Selection | null;

// --- comments

export interface CommentReply {
  id: string;
  author: CommentUser;
  text: string;
  time: number;
}
export interface CommentThread extends CommentReply {
  resolved: boolean;
  replies: CommentReply[];
}

/** The threads. Their anchors are in the document, and the host keeps and syncs the rest. */
export class CommentStore {
  /** Hears the operations made here, to send to peers. */
  subscribe(fn: (op: object) => void): () => void;
  onChange(fn: () => void): () => void;
  get(id: string): CommentThread | null;
  list(options?: { resolved?: boolean }): CommentThread[];
  addThread(thread: { id?: string; author: CommentUser; text: string; time?: number }): CommentThread | null;
  reply(id: string, reply: { author: CommentUser; text: string; time?: number }): CommentReply | null;
  /** Applies a peer's operation. */
  apply(op: object): boolean;
  snapshot(): object;
  load(snapshot: object): void;
}

// --- the clipboard form

/** The form HTML, Markdown, .docx and the clipboard go through. */
export interface VersionInfo {
  id: string | number;
  /** Milliseconds since 1970, or what Date takes. */
  time: number | string;
  name?: string;
  /** What it was made for: a pause, a name, a file that was opened or going back to an earlier version. */
  kind?: 'auto' | 'named' | 'file' | 'restore';
  /** Who changed the document since the version before, as far as this page knows. */
  people?: { id: number; name: string }[];
  /** The same for two versions with the same document. */
  hash?: string;
}

/**
 * Where versions are kept. Any call may be slow or fail. `content` is JSON text with the whole document and its
 * comment threads. Of several people who save at once, a store can keep one: `save` may return the id of its
 * newest version if that has the same hash and the new one has no name.
 */
export interface VersionStore {
  list(): Promise<VersionInfo[]> | VersionInfo[];
  load(id: string | number): Promise<string | object> | string | object;
  save(version: Omit<VersionInfo, 'id'> & { time: number; content: string }): Promise<string | number> | string | number;
  rename(id: string | number, name: string): Promise<unknown> | unknown;
}

/** Keeps versions in memory: at most `max`, and `units` UTF-16 units of content. */
export class MemoryVersions implements VersionStore {
  constructor(options?: { max?: number; units?: number });
  list(): Promise<VersionInfo[]>;
  load(id: string | number): Promise<string>;
  save(version: Omit<VersionInfo, 'id'> & { time: number; content: string }): Promise<string>;
  rename(id: string | number, name: string): Promise<void>;
}

export interface VersionHistory {
  readonly isOpen: boolean;
  open(options?: { focus?: boolean }): void;
  close(): void;
  toggle(options?: { focus?: boolean }): void;
  /** Makes a version of the document as it is now. */
  save(name?: string): Promise<string | number>;
  /** Shows an earlier version, read-only, in the place of the text. Resolves to whether it could. */
  show(id: string | number): Promise<boolean>;
  /**
   * Marks in the version that is shown what changed since the version before it ('before'), or from it to the document
   * as it is at this moment ('now'). The versions shown after it are compared like that too, until 'none'.
   */
  compare(how: 'none' | 'before' | 'now'): Promise<void>;
  /** To the next change that is marked, or the previous one with -1. */
  step(by?: 1 | -1): void;
  /**
   * Makes the document what the shown version is, as one step to undo, and keeps what it was as a version. Resolves to
   * whether it did: not in a read-only document, nor in one where edits are suggestions.
   */
  restore(): Promise<boolean>;
  /** Back to the document. */
  leave(): void;
  /** The view of the version that is shown. */
  readonly shown: DomView | null;
  /** For when another document goes into the same editor, as with setJSON. */
  setStore(store: VersionStore): void;
}

export interface IRBlock {
  /** As in `Block.kind`. Undefined takes the kind of the block it lands in. */
  kind?: number;
  inlines: IRInline[];
  attrs?: Attrs;
  image?: { src: string; alt: string; width?: number };
  table?: IRTable;
}
export interface IRInline {
  text: string;
  /** Mark bits: 1 bold, 2 italic, 4 underline, 8 code, 16 strikethrough, 32 subscript, 64 superscript. */
  marks: number;
  attrs?: Attrs;
}
/** A full grid: a cell under another's span is there, empty and `covered`. */
export interface IRTable {
  rows: IRCell[][];
  /** Pixels, separated by commas. */
  colwidths?: string;
  headerrow?: boolean;
  /** 'rtl' where the first column is the rightmost. */
  dir?: 'rtl';
  attrs?: Attrs;
}
export interface IRCell {
  blocks: IRBlock[];
  attrs?: Attrs;
  covered?: boolean;
}

export function htmlToIR(html: string): IRBlock[];
export function irToHtml(blocks: IRBlock[]): string;
/** The whole document. Pass `view.index`. */
export function documentIR(index: ModelIndex, options?: { suggestions?: 'keep' | 'reject' | 'strip' }): IRBlock[];
/** Pastes `ir` over the selection, or over the whole document, as one undo step. */
export function importIR(view: DomView, ir: IRBlock[], options?: { replace?: boolean }): boolean;

/** Turns `button` into a File menu: export, open, insert and print. `authors` names who suggested what in a Word file. */
export function attachExport(getView: () => DomView, button: HTMLElement, fileInput: HTMLInputElement, options?: { authors?: { name(id: number): string } }): {
  toMarkdown(): string;
  toHtml(): string;
  toDocx(): Promise<Uint8Array>;
  /**
   * Opens a Markdown, HTML, text or Word file, by the ending of its name, in
   * place of the document as one step to undo. With `replace: false` it goes in
   * at the caret. Resolves to whether it did.
   */
  importFile(file: File, options?: { replace?: boolean }): Promise<boolean>;
  print(): void;
  destroy(): void;
};
