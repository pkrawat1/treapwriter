// Network transport to treapwriter-server (crates/treapwriter-server), standing in
// for the in-page Hub: the page calls `submit()` after local edits and gets
// `onRemote(mapped, own, batch)` for every batch, exactly as with Hub. The
// protocol is documented in crates/treapwriter-server/src/protocol.rs.
//
// Ordering: the server pushes every accepted batch to every peer over the one
// socket, in log order. So the client never needs Hub's `deliveredThrough`
// bookkeeping; it only has to skip a batch whose `version` it already reached
// (a `stale` reply repeats batches that were already broadcast).
//
// Reconnect: the page keeps one `clientId` for its lifetime. On reconnect the
// join carries the epoch and confirmed version, the server replays the
// batches since then and flags the ones this client sent as `own`, which
// covers a submit that was accepted but whose ack was lost with the socket.
// Whatever is still unconfirmed after the catch-up is resent.
//
// A long catch-up goes in over several tasks, so that the page can take keys
// and draw in between. What the server sends meanwhile waits its turn. An editor
// with `collabReceiveAll` (see dom/collab.js) gets what fits in a task in one go
// and draws it once.
//
// Reload. A server that refuses this client's steps, or no longer has the
// history they build on (restarted without --data, or with a log that lost
// its end), sends a seed instead. Loading it drops what only this editor had,
// so the document is copied before. Once the server's is loaded and caught up,
// the copy goes out in a `reset` event, `{snapshot, lostChanges, lostComments,
// same, reason}`, for the page to offer back.
// `snapshot` is null when the load replaced nothing, and `same` says that this
// is because the server has that very document. `lostComments` are the unsent
// comment ops that are dropped, as their threads went with the document.
//
// Comments. `sendComment(op)` queues a CommentStore op until the server
// repeats it, through reconnects. Every op comes back in one order for all,
// own ones included, so applying them as they come ends the same everywhere.
//
// Presence mapping. A peer's selection travels in the coordinates of the
// confirmed document at a stated version, never in the sender's local
// coordinates (which include its unconfirmed steps, unknown to everyone else):
//   - sending: the local selection is mapped back through this client's
//     unconfirmed steps (newest first) to the confirmed document;
//   - receiving: a peer's selection is moved forward through each confirmed
//     batch as it is applied (Assoc::After, as the core maps carets), and
//     through a short window of recent batches if it arrives at an older
//     version; for drawing, it is mapped forward through this client's own
//     unconfirmed steps into local coordinates.
// Both directions only need the `replace` steps' section lengths; mark and
// block steps never move positions.

import { authorId } from './author-id.js';

const HISTORY = 256;
const PING_MS = 15000;
const DEAD_MS = 40000;
// How long a pong may take where the silence before it proves nothing.
const PONG_MS = 5000;
const PRESENCE_THROTTLE_MS = 40;
// How long a catch-up may hold up the page at a time.
const SLICE_MS = 10;
// UTF-16 units of steps per submit frame, unless one step alone has more.
const PART_CHARS = 4 << 20;
// UTF-8 bytes one step may take: the server's MAX_FRAME (64 MiB) less room
// for the message around it. A larger one would only close the socket, again
// after every reconnect.
const MAX_STEP_BYTES = (64 << 20) - 1024;

// Run `fn` as a task of its own. A timer would keep a tab in the background
// waiting for a second each time.
function soon(fn) {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    port1.close();
    fn();
  };
  port2.postMessage(null);
}

// --- position mapping over treapwriter-core's ChangeSet wire format ------------
// {"sections":[{"retain":n} | {"replace":{"insert":s,"deleted":s,...}}]}
// JS string length is UTF-16 code units, the core's position unit.

// Port of `ChangeSet::map_pos` (crates/treapwriter-core/src/change.rs).
export function mapPos(changeSet, pos, assoc = 'after') {
  const before = assoc === 'before';
  let old = 0;
  let cur = 0;
  for (const s of changeSet.sections) {
    if (s.retain !== undefined) {
      const n = s.retain;
      if (pos < old + n) return cur + (pos - old);
      if (pos === old + n && before) return cur + n;
      old += n;
      cur += n;
    } else {
      const ins = s.replace.insert.length;
      const end = old + s.replace.deleted.length;
      if (pos === old || pos < end) return before ? cur : cur + ins;
      if (pos === end && before) return cur + ins;
      old = end;
      cur += ins;
    }
  }
  return cur;
}

// Inverse direction: a position after the change to the one before it. A
// position inside inserted text has no preimage and collapses to the seam.
export function unmapPos(changeSet, pos) {
  let old = 0;
  let cur = 0;
  for (const s of changeSet.sections) {
    if (s.retain !== undefined) {
      const n = s.retain;
      if (pos <= cur + n) return old + (pos - cur);
      old += n;
      cur += n;
    } else {
      const ins = s.replace.insert.length;
      if (pos < cur + ins) return old;
      old += s.replace.deleted.length;
      cur += ins;
    }
  }
  return old;
}

function replaceSets(steps) {
  const out = [];
  for (const st of steps || []) if (st?.replace?.sections) out.push(st.replace);
  return out;
}

export function mapThroughSteps(steps, pos, assoc = 'after') {
  for (const cs of replaceSets(steps)) pos = mapPos(cs, pos, assoc);
  return pos;
}

export function unmapThroughSteps(steps, pos) {
  const sets = replaceSets(steps);
  for (let i = sets.length - 1; i >= 0; i--) pos = unmapPos(sets[i], pos);
  return pos;
}

// A selection as it goes to peers, { version, anchor, head, back }, in the
// confirmed document. An end inside text that is not confirmed yet, like the
// first cell of a table just inserted, has no place there. It goes as where
// that text comes in, and `back` says how far before the text's end it is:
// [anchor's, head's], left out when both are 0.
export function toConfirmed(version, pending, anchor, head, map = mapThroughSteps, unmap = unmapThroughSteps) {
  const out = { version, anchor: unmap(pending, anchor), head: unmap(pending, head) };
  const back = [map(pending, out.anchor) - anchor, map(pending, out.head) - head].map((n) => Math.max(0, n));
  if (back[0] || back[1]) out.back = back;
  return out;
}

// The ends of `sel` after a confirmed batch, as { anchor, head, back }. `own`
// says the batch is by the selection's own author and so may bring the text
// that `back` counts from.
export function throughBatch(sel, steps, own, map = mapThroughSteps) {
  const back = [...(sel.back ?? [0, 0])];
  const [anchor, head] = [sel.anchor, sel.head].map((pos, i) => {
    const after = map(steps, pos);
    if (!own || !back[i] || after - map(steps, pos, 'before') < back[i]) return after;
    const at = after - back[i];
    back[i] = 0;
    return at;
  });
  return { anchor, head, back: back[0] || back[1] ? back : undefined };
}

export function sameSelection(a, b) {
  return a.version === b.version && a.anchor === b.anchor && a.head === b.head && String(a.back ?? '') === String(b.back ?? '');
}

function randomId() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

const hasContent = (editor) => editor.blockCount() > 1 || editor.textContent(0, editor.len()).trim() !== '';

function snapshotOf(editor) {
  try {
    return editor.toJSON();
  } catch {
    // It waits for a peer's repair to be a well-formed document again. That
    // may never come now, and its text is worth more than nothing.
    const paragraph = (text) => ({ kind: 0, depth: 0, runs: text ? [{ text, author: 0 }] : [] });
    return { v: 1, blocks: editor.textContent(0, editor.len()).split('\n').map(paragraph) };
  }
}

export class WsTransport {
  // `getPositions()` returns the local [anchor, head] so remote batches map
  // the local caret, as with Hub. `onReset()` fires after the editor was
  // reloaded from a seed (first join, or the server lost this document's
  // epoch); views must rebuild from the editor then. `onComments(ops, reset)`
  // gets comment ops to apply in order, to an emptied store when `reset`.
  constructor({
    url,
    doc,
    editor,
    author,
    name = '',
    color = '',
    clientId = randomId(),
    WebSocketImpl = globalThis.WebSocket,
    getPositions = () => [],
    onRemote = null,
    onReset = null,
    onPresence = null,
    onComments = null,
    minBackoffMs = 250,
    maxBackoffMs = 5000,
  }) {
    Object.assign(this, { url, doc, editor, author: authorId(author), name, color, clientId, WebSocketImpl });
    this.getPositions = getPositions;
    this.onRemote = onRemote;
    this.onReset = onReset;
    this.onPresence = onPresence;
    this.onComments = onComments;
    this.onEvent = () => {};
    this.minBackoffMs = minBackoffMs;
    this.maxBackoffMs = maxBackoffMs;

    this.epoch = null;
    this.digest = null; // of the server's log, up to the last message taken; null halfway through one
    this.reloadReason = null; // set while the next join must ask for a seed
    this.kept = null; // what a reload under way replaces: {snapshot, lostChanges, reason}
    this.commentSeq = 0; // last comment op seen
    this.unsentComments = []; // own ones the server has not repeated yet: {n, op}
    this.inbox = []; // messages that wait for the one under way
    this.taking = null; // that one, as {msg, rest}
    this.later = null; // set while the page has a turn in between
    this.until = 0; // when it is to have the next one
    // Goes on rising across page loads, for a host that keeps its clientId.
    this.commentCount = Date.now();
    this.ws = null;
    this.status = 'idle'; // idle | connecting | online | offline | closed
    this.joined = false;
    this.inFlight = false;
    this.offline = false;
    this.closed = false;
    this.backoff = minBackoffMs;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.pongTimer = null; // runs while only a pong can tell whether the server is there
    this.lastHeard = 0;
    // Recent confirmed batches, for moving a peer selection that arrives at
    // an older version.
    this.history = [];
    this.peers = new Map(); // clientId -> {client, author, name, color, version, anchor, head, back?}
    this.localSel = null; // last local [anchor, head] handed to setPresence
    this.lastSent = null; // {version, anchor, head} in confirmed coordinates
    this.presenceTimer = null;
    this.readyPromise = new Promise((resolve) => (this._resolveReady = resolve));
  }

  // Resolves after the first welcome has been applied to the editor.
  ready() {
    return this.readyPromise;
  }

  connect() {
    if (this.closed || this.offline || this.ws) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this._setStatus('connecting');
    let ws;
    try {
      ws = new this.WebSocketImpl(this.url);
    } catch (err) {
      this._emit('error', { message: String(err?.message ?? err) });
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.joined = false;
    this.inFlight = false;
    ws.onopen = () => {
      if (ws !== this.ws) return;
      this.lastHeard = Date.now();
      const join = {
        type: 'join',
        doc: this.doc,
        client: this.clientId,
        author: this.author,
        name: this.name,
        color: this.color,
      };
      if (this.epoch && !this.reloadReason) {
        join.epoch = this.epoch;
        join.version = this.editor.collabVersion();
        join.comments = this.commentSeq;
        join.digest = this.digest ?? undefined;
      }
      this._send(join);
      this._startPing();
    };
    ws.onmessage = (ev) => {
      if (ws !== this.ws) return;
      this.lastHeard = Date.now();
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        return;
      }
      this._handle(msg);
    };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this._dropSocket();
      if (!this.offline && !this.closed) this._scheduleReconnect();
    };
    ws.onerror = () => {}; // a close event always follows
  }

  // Simulated network cut, as Hub.setOffline: edits keep accumulating locally
  // and are resent after the catch-up when back online.
  setOffline(offline) {
    if (this.offline === offline) return;
    this.offline = offline;
    if (offline) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      const ws = this.ws;
      this._dropSocket();
      try {
        ws?.close();
      } catch {}
      this._setStatus('offline');
      this._emit('offline', {});
    } else {
      this.backoff = this.minBackoffMs;
      this._emit('online', {});
      this.connect();
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.presenceTimer);
    const ws = this.ws;
    this._dropSocket();
    try {
      ws?.close();
    } catch {}
    this._setStatus('closed');
  }

  // Opportunistic, as Hub.submit: a no-op with nothing to send, while a
  // submit is unanswered, or while disconnected.
  submit() {
    if (!this.joined || this.inFlight) return;
    const sendable = this.editor.collabSendable();
    if (!sendable) return;
    this.inFlight = true;
    const steps = sendable.batch.changes;
    this._emit('submit', { version: sendable.version, changes: steps.length });
    this._sendSteps(sendable.version, steps);
  }

  // One submit, in as many frames as its size takes. The server applies them
  // together, so a peer never sees a table that is only half there.
  _sendSteps(version, steps) {
    let part = [];
    let size = 0;
    for (const step of steps) {
      const json = JSON.stringify(step);
      const n = json.length + 1;
      // A unit takes 3 bytes at most, so few steps need encoding to tell.
      if (n > MAX_STEP_BYTES / 3 && new TextEncoder().encode(json).length > MAX_STEP_BYTES) {
        this._hardReset(`one edit of ${Math.round(n / (1 << 20))} million characters is more than it takes`);
        return;
      }
      if (part.length && size + n > PART_CHARS) {
        if (!this._send({ type: 'submit', version, steps: part, more: true })) return;
        part = [];
        size = 0;
      }
      part.push(step);
      size += n;
    }
    this._send({ type: 'submit', version, steps: part });
  }

  sendComment(op) {
    const comment = { n: ++this.commentCount, op };
    this.unsentComments.push(comment);
    if (this.joined) this._send({ type: 'comment', ...comment });
  }

  // Whether closing the page now would lose anything.
  hasUnsent() {
    return this.unsentComments.length > 0 || this.editor.collabPendingCount() > 0;
  }

  isQuiescent() {
    return this.joined && !this.inFlight && !this.hasUnsent();
  }

  // Record the local selection (local coordinates) and send it, throttled.
  setPresence(anchor, head) {
    this.localSel = [anchor, head];
    if (this.presenceTimer) return;
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      this._sendPresence();
    }, PRESENCE_THROTTLE_MS);
  }

  // Peer selections in this client's local coordinates, ready to draw.
  remotePresence() {
    // Pages ask on every keystroke, and offline the unconfirmed steps below
    // are every key typed so far.
    if (!this.peers.size) return [];
    const version = this.editor.collabVersion();
    const pending = this.editor.collabPending()?.batch.changes ?? [];
    const len = this.editor.len();
    const out = [];
    for (const p of this.peers.values()) {
      if (p.version !== version) continue;
      const anchor = Math.min(mapThroughSteps(pending, p.anchor), len);
      const head = Math.min(mapThroughSteps(pending, p.head), len);
      out.push({ ...p, anchor, head });
    }
    return out;
  }

  // --- internals -------------------------------------------------------------

  _emit(type, detail) {
    this.onEvent({ type, time: Date.now(), ...detail });
  }

  _setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.editor.collabStatus?.(status);
    this._emit('status', { status });
  }

  _send(msg) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  _dropSocket() {
    const ws = this.ws;
    if (ws) ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    this.ws = null;
    this.joined = false;
    this.inFlight = false;
    this.inbox = [];
    this.taking = this.later = null;
    clearInterval(this.pingTimer);
    clearTimeout(this.pongTimer);
    this.pingTimer = this.pongTimer = null;
    if (this.peers.size) {
      // Peer carets are unknown until the next welcome.
      this.peers.clear();
      this.onPresence?.();
    }
  }

  _scheduleReconnect() {
    if (this.reconnectTimer || this.closed || this.offline) return;
    this._setStatus('connecting');
    const delay = this.backoff * (0.75 + Math.random() * 0.5);
    this.backoff = Math.min(this.backoff * 2, this.maxBackoffMs);
    this._emit('reconnect', { inMs: Math.round(delay) });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  // Force a fresh socket, e.g. after a gap in the batch stream.
  _restart() {
    const ws = this.ws;
    this._dropSocket();
    try {
      ws?.close();
    } catch {}
    this._scheduleReconnect();
  }

  _startPing() {
    clearInterval(this.pingTimer);
    clearTimeout(this.pongTimer);
    const dead = () => {
      this._emit('timeout', {});
      this._restart();
    };
    let last = Date.now();
    this.pingTimer = setInterval(() => {
      const now = Date.now();
      const late = now - last > 2 * PING_MS;
      last = now;
      if (now - this.lastHeard > DEAD_MS) {
        if (!late) return dead();
        // The timer was kept back, so no ping went out in all that time and a
        // sound server had nothing to answer. Chrome runs the timers of a tab
        // hidden for five minutes once a minute, and a laptop that slept
        // comes back the same way. Only the answer to this ping can tell.
        clearTimeout(this.pongTimer);
        this.pongTimer = setTimeout(() => {
          if (this.lastHeard < now) dead();
        }, PONG_MS);
      }
      this._send({ type: 'ping' });
    }, PING_MS);
  }

  _handle(msg) {
    this.inbox.push(msg);
    if (!this.taking && !this.later) this._work();
  }

  _work() {
    this.until = performance.now() + SLICE_MS;
    while (this.taking || this.inbox.length) {
      if (performance.now() > this.until) return this._goOn();
      const now = (this.taking ??= this._begin(this.inbox.shift()));
      let done;
      try {
        ({ done } = now.rest.next());
      } catch (err) {
        if (this.taking === now) {
          this.taking = null;
          this._goOn();
        }
        throw err;
      }
      // A message that did not apply has ended the socket, and is not part of
      // what this client has.
      if (this.taking !== now) return;
      if (!done) continue;
      this.taking = null;
      if (now.msg.digest) this.digest = now.msg.digest;
    }
  }

  _goOn() {
    const later = (this.later = {});
    soon(() => {
      if (this.later !== later) return;
      this.later = null;
      this._work();
    });
  }

  _begin(msg) {
    return { msg, rest: this._take(msg) };
  }

  // Yields where the page may have a turn.
  *_take(msg) {
    switch (msg.type) {
      case 'welcome':
        yield* this._onWelcome(msg);
        return;
      case 'batch':
        if (msg.own) this.inFlight = false;
        this._applyBatch(msg);
        this.submit();
        return;
      case 'stale':
        this._emit('stale', { serverVersion: msg.version, clientVersion: this.editor.collabVersion() });
        yield* this._applyAll(msg.batches || []);
        this.inFlight = false;
        if (msg.version < this.editor.collabVersion()) {
          // The server is behind this client: it lost history it already
          // confirmed. Reload rather than guess.
          this._hardReset('server is behind this client');
          return;
        }
        this.submit();
        return;
      case 'rejected':
        this._emit('rejected', { message: msg.message });
        this._hardReset(msg.message);
        return;
      case 'comment':
        return this._onComments([msg]);
      case 'presence':
        return this._onPresence(msg);
      case 'leave':
        if (this.peers.delete(msg.client)) this.onPresence?.();
        return;
      case 'error':
        // A comment op refused once would be refused after every reconnect.
        if (msg.comment !== undefined) this.unsentComments = this.unsentComments.filter((c) => c.n !== msg.comment);
        this._emit('error', { message: msg.message });
        return;
      default:
        return;
    }
  }

  *_onWelcome(msg) {
    const ws = this.ws;
    const lostDoc = this.epoch !== null && msg.epoch !== this.epoch;
    const lostEnd = this.epoch !== null && !this.reloadReason;
    if (msg.seed) {
      // Set aside until a load has gone through, so that one that breaks off
      // halfway does not leave half a document as the copy.
      this.kept ??= {
        snapshot: hasContent(this.editor) ? snapshotOf(this.editor) : null,
        lostChanges: this.editor.collabPending()?.batch.changes.length ?? 0,
        reason:
          this.reloadReason ??
          (lostDoc ? 'the server lost the history of this document' : lostEnd ? 'the server lost the latest changes to this document' : 'first join'),
      };
      const { text, author, checkpoint } = msg.seed;
      if (checkpoint) {
        this.editor.fromJSON(checkpoint.snapshot);
        this.editor.collabJoin(checkpoint.version);
      } else {
        this.editor.load(text, author);
        // At version 0 nothing else tells a host's load that peers have it too.
        this.editor.collabJoin(0);
      }
      this.history = [];
      this.lastSent = null;
    }
    this.epoch = msg.epoch;
    this.reloadReason = null;
    // After a reload the view is rebuilt once from the caught-up editor
    // instead of replaying every catch-up batch into a view of another doc.
    const reloaded = this.kept !== null;
    yield* this._applyAll(msg.batches || [], reloaded);
    if (this.ws !== ws) return; // one did not apply, and a new socket is on its way
    this.joined = true;
    this.inFlight = false;
    this.backoff = this.minBackoffMs;
    if (reloaded) {
      const kept = this.kept;
      this.kept = null;
      const same = Boolean(kept.snapshot) && JSON.stringify(kept.snapshot) === JSON.stringify(snapshotOf(this.editor));
      const dropped = lostDoc && !same ? this.unsentComments : [];
      this._emit('reset', { ...kept, snapshot: same ? null : kept.snapshot, same, lostComments: dropped.map((c) => c.op) });
      this.onReset?.();
      if (dropped.length) this.unsentComments = [];
      this.commentSeq = 0;
    }
    this._onComments(msg.comments || [], reloaded);
    for (const c of this.unsentComments) this._send({ type: 'comment', ...c });
    this.peers.clear();
    for (const p of msg.peers || []) if (p.client !== this.clientId) this._storePeer(p);
    this._setStatus('online');
    this._emit('welcome', { version: msg.version, caughtUp: (msg.batches || []).length });
    this.onPresence?.();
    this._resolveReady();
    this.submit();
    this.lastSent = null;
    if (this.localSel) this._sendPresence();
  }

  _onComments(msgs, reset = false) {
    const ops = [];
    for (const m of msgs) {
      if (m.seq <= this.commentSeq) continue;
      // As in `_applyBatch`: the digest is of the log before this op, and the
      // page may throw before the message is through.
      this.digest = null;
      this.commentSeq = m.seq;
      if (m.client === this.clientId) this.unsentComments = this.unsentComments.filter((c) => c.n > m.n);
      ops.push(m.op);
    }
    // An emptied store has lost the own ones still on their way as well.
    if (reset) ops.push(...this.unsentComments.map((c) => c.op));
    if (reset || ops.length) this.onComments?.(ops, reset);
  }

  _hardReset(reason) {
    this._emit('reset-request', { reason });
    this.reloadReason = reason; // the next welcome carries a seed and reloads
    this._restart();
  }

  // Yields after each task's worth of `batches`, but not when `quiet`: until the
  // view is rebuilt, a key would go into that of the other document.
  *_applyAll(batches, quiet = false) {
    const { ws } = this;
    for (let i = 0; i < batches.length && this.ws === ws; ) {
      const together = quiet || !this.editor.collabReceiveAll ? 0 : this._applyRun(batches, i);
      if (!together && this.ws === ws) this._applyBatch(batches[i], quiet);
      i += together || 1;
      if (!quiet) yield;
    }
  }

  // Applies the batches from `first` on that come from peers, as many as there
  // is time for. Returns how many: 0 if the first is for `_applyBatch`.
  _applyRun(batches, first) {
    const applied = [];
    let given = batches[first];
    const next = (function* () {
      for (let i = first; i < batches.length; i++) {
        const b = batches[i];
        if (b.own || b.from !== this.editor.collabVersion()) return;
        if (applied.length && performance.now() > this.until) return;
        given = b;
        yield b.batch;
        applied.push(b);
        this._follow(b);
      }
    }).call(this);
    let mapped = this.getPositions();
    let fault = null;
    try {
      mapped = this.editor.collabReceiveAll(next, mapped);
    } catch (err) {
      fault = { err };
    }
    for (const b of applied) this._tellOf(b, mapped);
    if (fault) this._refuse(given, fault.err);
    return applied.length;
  }

  _applyBatch(b, quiet = false) {
    const cv = this.editor.collabVersion();
    if (b.version <= cv) return; // already applied via the broadcast stream
    if (b.from !== cv) {
      this._emit('gap', { from: b.from, version: cv });
      this._restart();
      return;
    }
    let mapped;
    try {
      // `own` means the editor has the text already, which one that was just
      // reloaded does not.
      mapped = this.editor.collabReceive(b.batch, b.own && !quiet, quiet ? [] : this.getPositions());
    } catch (err) {
      this._refuse(b, err);
      return;
    }
    this._follow(b);
    if (quiet) this._emit(b.own ? 'confirm' : 'rebase', { changes: b.batch.changes.length, version: b.version });
    else this._tellOf(b, mapped);
  }

  // The server took a batch this build refuses. Nothing after it can apply
  // either, so what this editor has now is all it will have.
  _refuse(b, err) {
    this._emit('error', { message: String(err?.message ?? err) });
    this._hardReset(`cannot apply version ${b.version}`);
  }

  // Moves what is kept by position past `b`, which the editor has just got.
  _follow(b) {
    // It stands for the version before this one. Should the socket go before
    // the message is through, a join with both would look like another history,
    // and the seed in answer would cost what was written offline.
    this.digest = null;
    const steps = b.batch.changes;
    for (const p of this.peers.values()) {
      if (p.version !== b.from) continue;
      Object.assign(p, throughBatch(p, steps, b.batch.author === p.author), { version: b.version });
    }
    if (this.lastSent && this.lastSent.version === b.from) {
      this.lastSent = { version: b.version, ...throughBatch(this.lastSent, steps, b.batch.author === this.author) };
    }
    this.history.push({ from: b.from, version: b.version, steps, author: b.batch.author });
    if (this.history.length > HISTORY) this.history.shift();
  }

  _tellOf(b, mapped) {
    this._emit(b.own ? 'confirm' : 'rebase', { changes: b.batch.changes.length, version: b.version });
    // wasm returns a Uint32Array; EditorView.applyRemote only takes arrays.
    this.onRemote?.(Array.from(mapped ?? []), b.own, b.batch);
    if (this.peers.size) this.onPresence?.();
  }

  _storePeer(p) {
    const cv = this.editor.collabVersion();
    let { version, anchor, head, back } = p;
    if (version < cv) {
      // Move it forward through the batches this client has already applied.
      let i = this.history.findIndex((h) => h.from === version);
      if (i < 0) return false; // too old to place; the next update will
      for (; i < this.history.length; i++) {
        const { steps, author } = this.history[i];
        ({ anchor, head, back } = throughBatch({ anchor, head, back }, steps, author === p.author));
      }
      version = cv;
    }
    this.peers.set(p.client, { ...p, version, anchor, head, back });
    return true;
  }

  _onPresence(p) {
    if (p.client === this.clientId) return;
    if (this._storePeer(p)) this.onPresence?.();
  }

  _sendPresence() {
    if (!this.joined || !this.localSel) return;
    const pending = this.editor.collabPending()?.batch.changes ?? [];
    const sel = toConfirmed(this.editor.collabVersion(), pending, ...this.localSel);
    // Peers already moved our last selection through the same batches.
    if (this.lastSent && sameSelection(this.lastSent, sel)) return;
    if (this._send({ type: 'presence', ...sel })) this.lastSent = sel;
  }
}
