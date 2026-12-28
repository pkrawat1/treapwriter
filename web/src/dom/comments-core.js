// Comment threads for the DOM view, without any DOM. A thread's anchor is
// the "comment" valued mark (a space-separated list of thread ids, so
// overlapping comments share a run), which moves with the text through
// edits, undo and collaboration. The thread itself (author, text, replies,
// resolved) lives in a CommentStore outside the document and syncs as its
// own small op stream.
import { refsIn } from '../notes.js';
import { fetchRows } from './model.js';
import { t } from './phrases.js';
import { withUndoGroup } from '../undo-group.js';
import { markAttrValid } from '../format-attrs.js';
import { Pacer, NEVER, runSliced, drain } from './sliced.js';

export const COMMENT_KEY = 'comment';
// The core refuses a longer list, and so does every client that reads one: a
// ninth id would hide the other eight from them. So this can only go up once
// no older client is left.
export const MAX_IDS = 8;
export const TEXT_MAX = 4000;
const NAME_MAX = 80;
// UTF-16 units of JSON in one op. treapwriter-server refuses one of over 64 KiB,
// and a unit takes at most 3 bytes.
const OP_MAX = 20000;
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export const isThreadId = (id) => typeof id === 'string' && ID_RE.test(id);

// The ids a run's comment value carries. A value a peer sent that the core
// would have refused yields none, so a render never trusts it.
export function commentIds(value) {
  return typeof value === 'string' && markAttrValid(COMMENT_KEY, value) ? value.split(' ') : [];
}

// `value` with `id` added, or as it is when it has no room.
export function withId(value, id) {
  const ids = commentIds(value);
  if (ids.includes(id) || ids.length >= MAX_IDS) return value;
  return [...ids, id].join(' ');
}

export function withoutId(value, id) {
  const ids = commentIds(value).filter((x) => x !== id);
  return ids.length ? ids.join(' ') : null;
}

export function newThreadId() {
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// The first `n` units of `s`, one less when that would halve a character.
const clip = (s, n) => {
  if (typeof s !== 'string') return '';
  const cut = s.length > n && (s.charCodeAt(n - 1) & 0xfc00) === 0xd800;
  return s.slice(0, cut ? n - 1 : n);
};

// A time as a Date can hold it, which is 8.64e15 ms either way. A peer may
// send any number, and the first thing to format one past that (the .docx
// writer does) would throw, for everyone who has the thread.
const cleanTime = (time) => {
  const ms = Number(time);
  return Math.abs(ms) <= 8.64e15 ? ms : 0;
};

function cleanAuthor(a) {
  return { id: clip(String(a?.id ?? ''), 64), name: clip(String(a?.name ?? 'Someone'), NAME_MAX) || 'Someone' };
}

function cleanReply(r) {
  const text = clip(r?.text, TEXT_MAX);
  if (!isThreadId(r?.id) || !text.trim()) return null;
  return { id: r.id, author: cleanAuthor(r.author), text, time: cleanTime(r.time) };
}

function cleanThread(t) {
  const text = clip(t?.text, TEXT_MAX);
  if (!isThreadId(t?.id) || !text.trim()) return null;
  const replies = [];
  const seen = new Set();
  for (const r of Array.isArray(t.replies) ? t.replies : []) {
    const c = cleanReply(r);
    if (c && !seen.has(c.id)) {
      seen.add(c.id);
      replies.push(c);
    }
  }
  return {
    id: t.id,
    author: cleanAuthor(t.author),
    text,
    time: cleanTime(t.time),
    resolved: t.resolved === true,
    deleted: t.deleted === true,
    replies,
  };
}

// Thread content for one document. Every mutation applies locally and is
// handed to `subscribe` listeners as an op; `apply` takes the ops as they
// come back. A relay has to hand every op to every store in one order, its
// sender's included: the last one to set a field wins, and a reply sits where
// its op came last, so all of them end up the same. Everything arriving from
// outside is re-validated, since a peer's data is untrusted.
export class CommentStore {
  constructor() {
    this.threads = new Map();
    // Threads that are deleted and that no undo here can bring back. One at a
    // peer may, and what others wrote in them until then has to be there.
    this._gone = new Map();
    this._mine = new Set(); // ids deleted here, which an undo here can bring back
    this._ops = new Set();
    this._changes = new Set();
  }

  subscribe(fn) {
    this._ops.add(fn);
    return () => this._ops.delete(fn);
  }

  onChange(fn) {
    this._changes.add(fn);
    return () => this._changes.delete(fn);
  }

  get(id) {
    return this.threads.get(id) ?? null;
  }

  // Threads people can see: not deleted, and resolved ones only on request.
  list({ resolved = false } = {}) {
    const out = [];
    for (const t of this.threads.values()) if (!t.deleted && (resolved || !t.resolved)) out.push(t);
    return out;
  }

  _emit(op, remote) {
    if (!remote) for (const fn of [...this._ops]) fn(op);
    for (const fn of [...this._changes]) fn(op, remote);
  }

  addThread({ id = newThreadId(), author, text, time = Date.now() }) {
    const thread = cleanThread({ id, author, text, time });
    if (!thread || this.threads.has(thread.id)) return null;
    this.threads.set(thread.id, thread);
    this._emit({ op: 'add', thread }, false);
    return thread;
  }

  reply(id, { author, text, time = Date.now(), replyId = newThreadId() }) {
    const t = this.threads.get(id);
    const reply = cleanReply({ id: replyId, author, text, time });
    if (!t || !reply) return null;
    t.replies.push(reply);
    this._emit({ op: 'reply', id, reply }, false);
    return reply;
  }

  setResolved(id, resolved) {
    return this._flag(id, 'resolved', resolved, 'resolve');
  }

  // Only the store that deleted a thread still has it in `threads`, because
  // only its user can undo the delete, which brings the anchor back.
  setDeleted(id, deleted) {
    if (deleted && this.threads.has(id)) this._mine.add(id);
    else if (!deleted) this._mine.delete(id);
    return this._flag(id, 'deleted', deleted, 'delete');
  }

  // For when no undo here can bring a deleted thread back any more.
  dropDeleted() {
    this._mine.clear();
    for (const t of [...this.threads.values()]) if (t.deleted) this._putAway(t);
  }

  _putAway(t) {
    t.deleted = true;
    this.threads.delete(t.id);
    this._gone.set(t.id, t);
  }

  // Whether a deleted thread was there to bring back.
  _bringBack(id) {
    const t = this._any(id);
    if (!t?.deleted) return false;
    t.deleted = false;
    this._gone.delete(id);
    this.threads.set(id, t);
    return true;
  }

  _any(id) {
    return this.threads.get(id) ?? this._gone.get(id);
  }

  _flag(id, key, value, op) {
    const t = this.threads.get(id);
    if (!t || t[key] === Boolean(value)) return false;
    t[key] = Boolean(value);
    if (op !== 'delete' || t.deleted) {
      this._emit({ op, id, value: t[key] }, false);
      return true;
    }
    // A store that was loaded from a snapshot() since has no such thread, so
    // the thread goes along, its replies one by one if it is long.
    const thread = { ...t, replies: t.replies.slice() };
    const long = JSON.stringify(thread).length > OP_MAX;
    this._emit({ op, id, value: false, thread: long ? { ...thread, replies: [] } : thread }, false);
    if (long) for (const reply of thread.replies) this._emit({ op: 'reply', id, reply }, false);
    return true;
  }

  // Whether this op of threadOps() would add something people can see.
  lacks(op) {
    if (op.op === 'add') return !this.threads.has(op.thread.id) || this.threads.get(op.thread.id).deleted;
    return !this._any(op.id)?.replies.some((r) => r.id === op.reply.id);
  }

  // An op from the relay, own ones too: unknown or malformed ones change
  // nothing.
  apply(op) {
    if (!op || typeof op !== 'object') return false;
    let changed = false;
    if (op.op === 'add') {
      const thread = cleanThread(op.thread);
      // One that was deleted comes back with a copy of the document somebody
      // restored.
      if (thread && this._any(thread.id)) changed = this._bringBack(thread.id);
      else if (thread) {
        this.threads.set(thread.id, thread);
        changed = true;
      }
    } else if (op.op === 'reply') {
      const t = this._any(op.id);
      const reply = cleanReply(op.reply);
      const at = t && reply ? t.replies.findIndex((r) => r.id === reply.id) : -1;
      if (t && reply && (at < 0 || at < t.replies.length - 1)) {
        // One written here was put in at once, before what others had sent.
        t.replies.push(at < 0 ? reply : t.replies.splice(at, 1)[0]);
        changed = true;
      }
    } else if (op.op === 'resolve') {
      const t = this._any(op.id);
      if (t && typeof op.value === 'boolean' && t.resolved !== op.value) {
        t.resolved = op.value;
        changed = true;
      }
    } else if (op.op === 'delete') {
      const t = this.threads.get(op.id);
      if (op.value === true && t && !t.deleted) {
        if (this._mine.has(op.id)) t.deleted = true;
        else this._putAway(t);
        changed = true;
      } else if (op.value === false && (!op.thread || cleanThread(op.thread)?.id === op.id)) {
        changed = this._bringBack(op.id);
        if (op.thread) changed = this.merge([{ ...op.thread, deleted: false }]) || changed;
      }
    } else if (op.op === 'snapshot') {
      changed = this.merge(op.threads);
    }
    if (changed) this._emit(op, true);
    return changed;
  }

  // Leaves deleted threads out: what someone deleted is not saved or sent.
  snapshot() {
    const kept = [...this.threads.values()].filter((t) => !t.deleted);
    return { v: 1, threads: kept.map((t) => ({ ...t, replies: t.replies.map((r) => ({ ...r })) })) };
  }

  // Adds the threads and replies this store lacks; what it has stays.
  merge(threads) {
    let changed = false;
    for (const raw of Array.isArray(threads) ? threads : []) {
      const incoming = cleanThread(raw);
      if (!incoming) continue;
      if (this._gone.has(incoming.id) && !incoming.deleted) changed = this._bringBack(incoming.id);
      const mine = this._any(incoming.id);
      if (!mine) {
        if (incoming.deleted) continue;
        this.threads.set(incoming.id, incoming);
        changed = true;
        continue;
      }
      for (const r of incoming.replies) {
        if (!mine.replies.some((x) => x.id === r.id)) {
          mine.replies.push(r);
          changed = true;
        }
      }
    }
    return changed;
  }

  load(snapshot) {
    this.threads.clear();
    this._gone.clear();
    this.merge(snapshot?.threads);
    for (const fn of [...this._changes]) fn({ op: 'load' }, true);
  }
}

// --- anchors in the document

// The blocks positions [from, to] are in, as [first, end). blockAt() can name
// a cell where the text is in the paragraph inside it (the mock's does), so
// the range runs on to the leaf.
function blockSpan(editor, from, to) {
  const len = editor.len();
  const count = editor.blockCount();
  let end = editor.blockAt(Math.min(to, len)) + 1;
  const depth = (i) => editor.blocks(i, i + 1)[0].depth;
  while (end < count && depth(end) > depth(end - 1)) end++;
  return [editor.blockAt(Math.min(from, len)), Math.min(end, count)];
}

// Leaf rows with text, for blocks [first, last), skipping containers. A picture
// or a formula is text too, to the document.
function* leafRows(editor, first, last, chunk = 256) {
  const count = editor.blockCount();
  for (let i = Math.max(0, first); i < Math.min(last, count); i += chunk) {
    for (const row of fetchRows(editor, i, Math.min(i + chunk, last, count))) {
      if (row.leaf && row.len > 0) yield row;
    }
  }
}

// Stands for a reference to a note until the quote is made, where the words are
// what counts.
const NOTE = '\u0001';

// What a card says an atom is, for its quote.
function atomName({ type, alt, src }, text) {
  if (type === 'image') return alt || t('image.label');
  if (type === 'page-break') return t('break.page');
  if (type === 'line') return t('break.line');
  if (type === 'toc') return t('toc.label');
  return type === 'math' ? src : text;
}

// Each stretch of a leaf that carries one value of mark `key` (null for
// none): its absolute range, its text and where that starts in the leaf. An
// atom is one stretch, whatever a peer marked of its text.
function* valueRuns(row, key) {
  if (row.atom) {
    const value = row.spans[0]?.[3]?.[key] ?? null;
    yield { from: row.start, to: row.start + row.len, value, text: atomName(row.atom, row.text), off: 0 };
    return;
  }
  let text = row.text;
  for (const { at } of refsIn(text, row.spans)) text = text.slice(0, at) + NOTE + text.slice(at + 1);
  let pos = 0;
  let cur = null;
  for (const sp of row.spans) {
    if (pos >= row.len) break;
    const end = Math.min(row.len, pos + sp[0]);
    if (end > pos) {
      const value = sp[3]?.[key] ?? null;
      if (cur && cur.value === value) cur.to = row.start + end;
      else {
        if (cur) yield cur;
        cur = { from: row.start + pos, to: row.start + end, value, text, off: pos };
      }
    }
    pos += sp[0];
  }
  if (cur) yield cur;
}

const QUOTE_MAX = 140;
const RUN_TEXT_MAX = 160;
const SCAN_BLOCKS = 256;

// Where the runs of one valued mark sit, kept up to date through every edit
// without rereading the document: `update()` asks the core which text changed
// since the last call (editor.touchedSince), moves the runs outside it and
// reads only the blocks inside it. The whole document is read once, after a
// load, in time slices.
//
//   const index = new AnchorIndex(editor, 'comment', { ids: commentIds, onReady });
//   index.update();          // after any change; true when nothing is left to read
//   index.anchors.get(id);   // { id, from, to, idx, ranges, quote }
//
// `ids(value)` names the anchors a mark value belongs to, so runs that share
// an id are one anchor however far apart they are. It gets values peers sent
// and has to refuse bad ones. `onReady` runs when a scan that outlasted
// `update()` finishes.
export class AnchorIndex {
  constructor(editor, key, { ids = (value) => [value], onReady = () => {}, pacer = new Pacer(8) } = {}) {
    this.editor = editor;
    this.key = key;
    this.ids = ids;
    this.onReady = onReady;
    this.pacer = pacer;
    // In document order, never overlapping, one block each.
    this.runs = [];
    // Position ranges whose blocks are still to be read, next one first.
    this._pending = [];
    this._seq = 0;
    this._scan = null;
    this._anchors = null;
  }

  get ready() {
    return this._pending.length === 0;
  }

  // Follows the document without reading any of it, for a caller that has
  // nothing to look up yet. The next update() still knows what changed.
  track() {
    const [seq, from, oldLen, newLen] = this.editor.touchedSince(this._seq);
    this._seq = seq;
    if (from === undefined) {
      this.runs = [];
      this._pending = [[0, this.editor.len()]];
    } else if (oldLen || newLen) this._splice(from, oldLen, newLen);
    else return;
    this._anchors = null;
  }

  update() {
    this.track();
    // A scan under way starts over with a slice now, so what was just
    // edited is read before the rest of the document.
    this.dispose();
    if (this.ready) return true;
    const scan = runSliced(this._read(), this.pacer, () => {
      const late = this._scan !== null;
      this._scan = null;
      if (late) this.onReady();
    });
    if (!scan.finished) this._scan = scan;
    return this.ready;
  }

  dispose() {
    this._scan?.cancel();
    this._scan = null;
  }

  // Text [from, from + oldLen) became [from, from + newLen).
  _splice(from, oldLen, newLen) {
    const end = from + oldLen;
    const d = newLen - oldLen;
    let lo = from;
    let hi = from + newLen;
    const runs = [];
    for (const r of this.runs) {
      if (r.to < from) runs.push(r);
      else if (r.from > end) runs.push({ ...r, from: r.from + d, to: r.to + d });
      else {
        // A run the change cuts is read again whole.
        lo = Math.min(lo, r.from);
        hi = Math.max(hi, r.to > end ? r.to + d : 0);
      }
    }
    this.runs = runs;
    for (const p of this._pending) {
      if (p[0] > from) p[0] = p[0] >= end ? p[0] + d : from;
      if (p[1] > from) p[1] = p[1] >= end ? p[1] + d : from + newLen;
    }
    this._pending.unshift([lo, hi]);
  }

  *_read() {
    const { editor } = this;
    while (this._pending.length) {
      // The document may have changed since the last slice.
      this.track();
      const region = this._pending[0];
      const [first, end] = blockSpan(editor, ...region);
      let i = first;
      let to = region[0];
      const fresh = [];
      // One chunk, then on until a leaf says which position it got to.
      for (; i < end && (i < first + SCAN_BLOCKS || to === region[0]); i += SCAN_BLOCKS) {
        for (const row of fetchRows(editor, i, Math.min(i + SCAN_BLOCKS, end))) {
          if (!row.leaf) continue;
          region[0] = Math.min(region[0], row.start);
          to = Math.max(to, row.start + row.len);
          if (!row.len) continue;
          for (const run of valueRuns(row, this.key)) {
            if (run.value === null) continue;
            const len = Math.min(run.to - run.from, RUN_TEXT_MAX);
            fresh.push({ from: run.from, to: run.to, value: run.value, text: run.text.slice(run.off, run.off + len) });
          }
        }
      }
      const done = i >= end;
      this._replace(region[0], done ? Math.max(to, region[1]) : to, fresh);
      if (done) this._pending.shift();
      else region[0] = to;
      if (this._pending.length && this.pacer.due()) yield;
    }
  }

  _replace(from, to, fresh) {
    const at = (pos) => {
      let lo = 0;
      let hi = this.runs.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.runs[mid].to <= pos) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    const lo = at(from);
    let hi = lo;
    while (hi < this.runs.length && this.runs[hi].from < to) hi++;
    if (lo === hi && !fresh.length) return;
    this.runs = [...this.runs.slice(0, lo), ...fresh, ...this.runs.slice(hi)];
    this._anchors = null;
  }

  // id -> { id, from, to, idx, ranges: [{from, to}], quote }. `from` and
  // `idx` are the first range's position and block, `to` the last range's
  // end; `quote` is the anchored text, shortened.
  get anchors() {
    if (this._anchors) return this._anchors;
    const out = new Map();
    const { editor } = this;
    for (const run of this.runs) {
      for (const id of this.ids(run.value)) {
        let a = out.get(id);
        if (!a) {
          // A block edit moves no text, so `idx` is looked up when asked for.
          a = { id, from: run.from, to: run.to, ranges: [], quote: '', get idx() { return editor.blockAt(this.from); } };
          out.set(id, a);
        }
        const last = a.ranges[a.ranges.length - 1];
        const joins = Boolean(last) && last.to === run.from;
        if (joins) last.to = run.to;
        else a.ranges.push({ from: run.from, to: run.to });
        a.to = Math.max(a.to, run.to);
        if (a.quote.length < QUOTE_MAX) a.quote += (joins || !a.quote ? '' : ' ') + run.text;
      }
    }
    for (const a of out.values()) a.quote = clip(a.quote.replaceAll(NOTE, '').replace(/\s+/g, ' ').trim() || (a.quote.includes(NOTE) ? t('note.insert') : ''), QUOTE_MAX);
    this._anchors = out;
    return out;
  }
}

// The comment anchors of the whole document, read now.
export function scanAnchors(editor) {
  const index = new AnchorIndex(editor, COMMENT_KEY, { ids: commentIds, pacer: NEVER });
  index.track();
  drain(index._read());
  return index.anchors;
}

// Rewrites the comment value of every run in [from, to) with `fn(value)`
// (null result removes it), as one undo step. Neighbouring runs that end up
// with the same new value and no untouched text between them go in one
// core step, so a plain selection costs a single step however many blocks it
// crosses.
export function rewriteComments(ctx, from, to, fn) {
  const { editor } = ctx;
  if (from > to) [from, to] = [to, from];
  if (from === to) return false;
  const edits = [];
  let open = null;
  for (const row of leafRows(editor, ...blockSpan(editor, from, to))) {
    for (const run of valueRuns(row, COMMENT_KEY)) {
      let a = Math.max(from, run.from);
      let b = Math.min(to, run.to);
      if (b <= a) continue;
      if (row.atom) [a, b] = [run.from, run.to];
      const next = fn(run.value);
      if (next === run.value) {
        open = null;
      } else if (open && open.next === next) {
        open.to = b;
      } else {
        open = { from: a, to: b, next };
        edits.push(open);
      }
    }
  }
  if (!edits.length) return false;
  withUndoGroup(editor, () => {
    for (const e of edits) editor.setMarkAttr(e.from, e.to, COMMENT_KEY, e.next, ctx.author, ctx.now());
  });
  return true;
}

// Puts comment `id` on what of [from, to) has room for one more. False when
// nothing has.
export const addAnchor = (ctx, from, to, id) => rewriteComments(ctx, from, to, (v) => withId(v, id));

// Whether addAnchor would find a place in [from, to).
export function roomFor(editor, from, to) {
  for (const row of leafRows(editor, ...blockSpan(editor, from, to))) {
    for (const run of valueRuns(row, COMMENT_KEY)) {
      if (Math.min(to, run.to) > Math.max(from, run.from) && commentIds(run.value).length < MAX_IDS) return true;
    }
  }
  return false;
}

// Drops `id` from every run that carries it, wherever the runs are. `anchor`
// is where they are, when the caller has an index that knows.
export function removeAnchor(ctx, id, anchor = scanAnchors(ctx.editor).get(id)) {
  if (!anchor) return false;
  return rewriteComments(ctx, anchor.from, anchor.to, (v) => (commentIds(v).includes(id) ? withoutId(v, id) : v));
}

// The ranges of those anchors in `was` (what AnchorIndex.anchors gave some
// time ago) that `ours(id)` picks, where they are now, as [{ id, from, to }].
// `map(positions, assoc)` moves positions from then to now.
function rangesNow(was, ours, map) {
  const old = [...was.values()].filter((a) => ours(a.id)).flatMap((a) => a.ranges.map((r) => ({ id: a.id, ...r })));
  const from = old.length ? map(old.map((r) => r.from), 1) : null;
  const to = from && map(old.map((r) => r.to), -1);
  return to ? old.map(({ id }, i) => ({ id, from: from[i], to: to[i] })).filter((r) => r.from < r.to) : [];
}

// Where a comment that is new since `was` took the place of one of `ours`.
// That happens only when its author had not seen ours; who had would have
// added to it. `full` says that ours cannot go back there.
export function takenOver(index, was, ours, map) {
  const fresh = index.runs.filter((run) => index.ids(run.value).some((id) => !was.has(id)));
  if (!fresh.length) return [];
  const out = [];
  const ranges = rangesNow(was, ours, map);
  for (const run of fresh) {
    const ids = index.ids(run.value);
    const full = ids.length >= MAX_IDS;
    for (const { id, from, to } of ranges) {
      const a = Math.max(from, run.from);
      const b = Math.min(to, run.to);
      if (a < b && !ids.includes(id)) out.push({ id, from: a, to: b, full });
    }
  }
  return out;
}

// Where one of `ours` is on less text than in `was`, though the text is there.
export function cutBack(index, was, ours, map) {
  const size = (a) => a?.ranges.reduce((n, r) => n + r.to - r.from, 0) ?? 0;
  const now = index.anchors;
  return rangesNow(was, (id) => ours(id) && size(now.get(id)) < size(was.get(id)), map);
}

// --- margin layout

// Marks on one line of text start at most this far apart: a superscript or a
// mark's own padding moves its box a little.
const SAME_LINE = 10;

// Cards from top to bottom, and those of one line by `at`, their place in
// the text.
function inTextOrder(items) {
  const sorted = [...items].sort((a, b) => a.y - b.y || (a.id < b.id ? -1 : 1));
  for (let i = 0, k; i < sorted.length; i = k) {
    k = i + 1;
    while (k < sorted.length && sorted[k].y - sorted[i].y < SAME_LINE) k++;
    if (k - i > 1) sorted.splice(i, k - i, ...sorted.slice(i, k).sort((a, b) => (a.at ?? 0) - (b.at ?? 0)));
  }
  return sorted;
}

// Top offsets for cards that want to sit at `y` and are `h` tall: in the
// order of the text, none overlapping, none above `floor`. With `pinned` (a card id) that card
// stays on its anchor and the others make room around it, like Docs. Cards
// anchored above it that have no room there push it down, but no further than
// `reach`: past that the first of them go below it instead.
export function layoutCards(items, { gap = 8, pinned = null, reach = Infinity, floor = 0 } = {}) {
  const sorted = inTextOrder(items);
  const tops = new Map();
  const stack = (cards, bottom) => {
    for (const it of cards) {
      const top = Math.max(it.y, bottom + gap);
      tops.set(it.id, top);
      bottom = top + it.h;
    }
  };
  const k = pinned == null ? -1 : sorted.findIndex((it) => it.id === pinned);
  if (k < 0) {
    stack(sorted, floor - gap);
    return tops;
  }
  const pin = sorted[k];
  const y = Math.max(floor, pin.y);
  let first = 0;
  let room = sorted.slice(0, k).reduce((sum, it) => sum + it.h + gap, floor);
  if (room - y > reach) {
    while (room > y + pin.h) room -= sorted[first++].h + gap;
  }
  let next = Math.max(y, room);
  tops.set(pin.id, next);
  const below = next + pin.h;
  for (let i = k - 1; i >= first; i--) {
    // No higher than the ones above it still need.
    room -= sorted[i].h + gap;
    next = Math.min(Math.max(room, sorted[i].y), next - gap - sorted[i].h);
    tops.set(sorted[i].id, next);
  }
  stack([...sorted.slice(0, first), ...sorted.slice(k + 1)], below);
  return tops;
}

// Cards take more room than the text they are about, so in a paper full of
// suggestions the ones further down stand ever lower, beside text they have
// nothing to do with. This is how far to move the whole column up while the
// page shows `lo` to `hi` of its `height`: so far that beside the line being
// read a card is at most a quarter of a screen below its text. That line goes
// from the top of the window to its bottom as the page is scrolled, so every
// card comes by. The one in use, `pinned`, stays beside its text for as long
// as that is on screen.
export function columnShift(items, tops, { lo, hi, height, pinned = null }) {
  const screen = hi - lo;
  if (!items.length || !(screen > 0) || height <= screen) return 0;
  const line = lo + screen * Math.min(1, Math.max(0, lo / (height - screen)));
  const sorted = inTextOrder(items);
  let drift = 0;
  let from = null;
  for (const it of sorted) {
    if (from && it.y - from.y < SAME_LINE) continue;
    const next = tops.get(it.id) - it.y;
    if (it.y > line) {
      drift = from ? drift + ((next - drift) * (line - from.y)) / (it.y - from.y) : next;
      break;
    }
    drift = next;
    from = it;
  }
  const shift = Math.max(0, drift - screen / 4);
  const pin = pinned === null ? null : sorted.find((it) => it.id === pinned);
  if (!pin) return shift;
  const away = Math.max(0, lo - pin.y, pin.y - hi);
  return shift * Math.min(1, away / (screen / 4));
}
