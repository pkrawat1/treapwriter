// Comment threads for the DOM view, without any DOM. A thread's anchor is
// the "comment" valued mark (a space-separated list of thread ids, so
// overlapping comments share a run), which moves with the text through
// edits, undo and collaboration. The thread itself (author, text, replies,
// resolved) lives in a CommentStore outside the document and syncs as its
// own small op stream.
import { fetchRows } from './model.js';
import { withUndoGroup } from '../undo-group.js';
import { markAttrValid } from '../format-attrs.js';

export const COMMENT_KEY = 'comment';
const MAX_IDS = 8;
const TEXT_MAX = 4000;
const NAME_MAX = 80;
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export const isThreadId = (id) => typeof id === 'string' && ID_RE.test(id);

// The ids a run's comment value carries. A value a peer sent that the core
// would have refused yields none, so a render never trusts it.
export function commentIds(value) {
  return typeof value === 'string' && markAttrValid(COMMENT_KEY, value) ? value.split(' ') : [];
}

export function withId(value, id) {
  const ids = commentIds(value);
  if (ids.includes(id)) return ids.join(' ');
  // A run holds at most MAX_IDS threads; the oldest drops off the list
  // rather than the new comment being refused.
  return [...ids, id].slice(-MAX_IDS).join(' ');
}

export function withoutId(value, id) {
  const ids = commentIds(value).filter((x) => x !== id);
  return ids.length ? ids.join(' ') : null;
}

export function newThreadId() {
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

const clip = (s, n) => (typeof s === 'string' ? s.slice(0, n) : '');

function cleanAuthor(a) {
  return { id: clip(String(a?.id ?? ''), 64), name: clip(String(a?.name ?? 'Someone'), NAME_MAX) || 'Someone' };
}

function cleanReply(r) {
  const text = clip(r?.text, TEXT_MAX);
  if (!isThreadId(r?.id) || !text.trim()) return null;
  return { id: r.id, author: cleanAuthor(r.author), text, time: Number(r.time) || 0 };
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
    time: Number(t.time) || 0,
    resolved: t.resolved === true,
    deleted: t.deleted === true,
    replies,
  };
}

// Thread content for one document. Every mutation applies locally and is
// handed to `subscribe` listeners as an op; `apply` takes a peer's op.
// Ops are idempotent and last-writer-wins per field, so a relay that keeps
// each sender's order converges. Everything arriving from outside is
// re-validated, since a peer's data is untrusted.
export class CommentStore {
  constructor() {
    this.threads = new Map();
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

  // Delete keeps the thread so undoing the delete (which brings the anchor
  // back) can restore it with its replies.
  setDeleted(id, deleted) {
    return this._flag(id, 'deleted', deleted, 'delete');
  }

  _flag(id, key, value, op) {
    const t = this.threads.get(id);
    if (!t || t[key] === Boolean(value)) return false;
    t[key] = Boolean(value);
    this._emit({ op, id, value: t[key] }, false);
    return true;
  }

  // A peer's op, or a replay of one: unknown or malformed ops change nothing.
  apply(op) {
    if (!op || typeof op !== 'object') return false;
    let changed = false;
    if (op.op === 'add') {
      const thread = cleanThread(op.thread);
      if (thread && !this.threads.has(thread.id)) {
        this.threads.set(thread.id, thread);
        changed = true;
      }
    } else if (op.op === 'reply') {
      const t = this.threads.get(op.id);
      const reply = cleanReply(op.reply);
      if (t && reply && !t.replies.some((r) => r.id === reply.id)) {
        t.replies.push(reply);
        changed = true;
      }
    } else if (op.op === 'resolve' || op.op === 'delete') {
      const key = op.op === 'resolve' ? 'resolved' : 'deleted';
      const t = this.threads.get(op.id);
      if (t && typeof op.value === 'boolean' && t[key] !== op.value) {
        t[key] = op.value;
        changed = true;
      }
    } else if (op.op === 'snapshot') {
      changed = this.merge(op.threads);
    }
    if (changed) this._emit(op, true);
    return changed;
  }

  snapshot() {
    return { v: 1, threads: [...this.threads.values()].map((t) => ({ ...t, replies: t.replies.map((r) => ({ ...r })) })) };
  }

  // Adds the threads and replies this store lacks; what it has stays.
  merge(threads) {
    let changed = false;
    for (const raw of Array.isArray(threads) ? threads : []) {
      const incoming = cleanThread(raw);
      if (!incoming) continue;
      const mine = this.threads.get(incoming.id);
      if (!mine) {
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
    this.merge(snapshot?.threads);
    for (const fn of [...this._changes]) fn({ op: 'load' }, true);
  }
}

// --- anchors in the document

// Leaf rows with text, for blocks [from, to), skipping containers and atoms.
function* leafRows(editor, first, last, chunk = 256) {
  const count = editor.blockCount();
  for (let i = Math.max(0, first); i < Math.min(last, count); i += chunk) {
    for (const row of fetchRows(editor, i, Math.min(i + chunk, last, count))) {
      if (row.leaf && !row.atom && row.len > 0) yield row;
    }
  }
}

// Each span's absolute range and comment value, spans that carry the same
// value side by side merged.
function* valueRuns(row) {
  let pos = 0;
  let cur = null;
  for (const sp of row.spans) {
    if (pos >= row.len) break;
    const end = Math.min(row.len, pos + sp[0]);
    if (end > pos) {
      const value = sp[3]?.[COMMENT_KEY] ?? null;
      if (cur && cur.value === value) cur.to = row.start + end;
      else {
        if (cur) yield cur;
        cur = { from: row.start + pos, to: row.start + end, value, text: row.text, off: pos };
      }
    }
    pos += sp[0];
  }
  if (cur) yield cur;
}

// Where every thread id sits: id -> { from, to, idx, ranges: [{from, to}],
// quote }. `from` and `idx` are the first range's position and block, `to`
// the last range's end; `quote` is the anchored text, shortened.
export function scanAnchors(editor) {
  const out = new Map();
  for (const row of leafRows(editor, 0, editor.blockCount())) {
    for (const run of valueRuns(row)) {
      if (!run.value) continue;
      const slice = run.text.slice(run.off, run.off + (run.to - run.from));
      for (const id of commentIds(run.value)) {
        let a = out.get(id);
        if (!a) {
          a = { id, from: run.from, to: run.to, idx: row.idx, ranges: [], quote: '' };
          out.set(id, a);
        }
        const last = a.ranges[a.ranges.length - 1];
        const joins = Boolean(last) && last.to === run.from;
        if (joins) last.to = run.to;
        else a.ranges.push({ from: run.from, to: run.to });
        a.to = Math.max(a.to, run.to);
        if (a.quote.length < 160) a.quote += (joins || !a.quote ? '' : ' ') + slice;
      }
    }
  }
  for (const a of out.values()) a.quote = a.quote.replace(/\s+/g, ' ').trim().slice(0, 140);
  return out;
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
  for (const row of leafRows(editor, editor.blockAt(from), editor.blockAt(to) + 1)) {
    for (const run of valueRuns(row)) {
      const a = Math.max(from, run.from);
      const b = Math.min(to, run.to);
      if (b <= a) continue;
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

export const addAnchor = (ctx, from, to, id) => rewriteComments(ctx, from, to, (v) => withId(v, id));

// Drops `id` from every run that carries it, wherever the runs are.
export function removeAnchor(ctx, id) {
  const anchors = scanAnchors(ctx.editor).get(id);
  if (!anchors) return false;
  return rewriteComments(ctx, anchors.from, anchors.to, (v) => (commentIds(v).includes(id) ? withoutId(v, id) : v));
}

// --- margin layout

// Top offsets for cards that want to sit at `y` and are `h` tall: sorted by
// y, none overlapping, none above 0. With `pinned` (a card id) that card
// stays on its anchor and the others make room around it, like Docs; when
// that cannot fit above the page top the plain top-down stack is used.
export function layoutCards(items, { gap = 8, pinned = null } = {}) {
  const sorted = [...items].sort((a, b) => a.y - b.y || (a.id < b.id ? -1 : 1));
  const tops = new Map();
  const stack = (from, startBottom) => {
    let bottom = startBottom;
    for (let i = from; i < sorted.length; i++) {
      const it = sorted[i];
      const top = Math.max(it.y, bottom + gap, 0);
      tops.set(it.id, top);
      bottom = top + it.h;
    }
  };
  const k = pinned == null ? -1 : sorted.findIndex((it) => it.id === pinned);
  if (k >= 0) {
    const pin = sorted[k];
    const mapped = new Map([[pin.id, Math.max(0, pin.y)]]);
    let nextTop = mapped.get(pin.id);
    let fits = true;
    for (let i = k - 1; i >= 0; i--) {
      const top = Math.min(sorted[i].y, nextTop - gap - sorted[i].h);
      if (top < 0) {
        fits = false;
        break;
      }
      mapped.set(sorted[i].id, top);
      nextTop = top;
    }
    if (fits) {
      for (const [id, top] of mapped) tops.set(id, top);
      stack(k + 1, mapped.get(pin.id) + pin.h);
      return tops;
    }
  }
  stack(0, -gap);
  return tops;
}
