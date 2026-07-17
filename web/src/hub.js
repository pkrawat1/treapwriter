// In-page collaboration hub: wraps a `WgServer` and simulates a network by
// delivering submissions/broadcasts through per-client `setTimeout` latency, per
// the protocol in spec §6:
//   1. client edits locally (already applied optimistically by the caller);
//   2. client submits (version, unconfirmed) — hub delivers to the server after
//      that client's outbound latency;
//   3. if the server says stale, the client pulls `changesSince` and rebases
//      (`collabReceive(batch, false, …)`) before retrying;
//   4. once accepted, the hub broadcasts the batch to every registered client
//      after THAT client's own latency, `own=true` for the sender (confirm),
//      `own=false` for everyone else (rebase).
//
// A `shadow` editor (never submits, latency-free) mirrors confirmed server
// state exactly, giving the demo a ground truth for the convergence badge.
export class Hub {
  constructor(WgServerClass, { shadow = null } = {}) {
    this.server = new WgServerClass();
    this.shadow = shadow;
    this.clients = new Map();
    this.onEvent = () => {};
  }

  // `getPositions()` should return the client's current [anchor, head] so
  // incoming remote batches can report back mapped caret positions.
  registerClient(id, { editor, latency = 0, offline = false, getPositions, onRemote } = {}) {
    this.clients.set(id, {
      editor,
      latency,
      offline,
      getPositions: getPositions || (() => []),
      onRemote: onRemote || null,
      queue: [],
      submitting: false,
      autoTimer: null,
    });
  }

  unregisterClient(id) {
    this.stopAutoSubmit(id);
    this.clients.delete(id);
  }

  setLatency(id, ms) {
    const c = this.clients.get(id);
    if (c) c.latency = Math.max(0, ms | 0);
  }

  setOffline(id, offline) {
    const c = this.clients.get(id);
    if (!c) return;
    c.offline = offline;
    this._emit(offline ? 'offline' : 'online', { client: id });
    if (!offline) this._flushQueue(id);
  }

  startAutoSubmit(id, intervalMs = 200) {
    const c = this.clients.get(id);
    if (!c || c.autoTimer) return;
    c.autoTimer = setInterval(() => this.submit(id), intervalMs);
  }

  stopAutoSubmit(id) {
    const c = this.clients.get(id);
    if (c?.autoTimer) clearInterval(c.autoTimer);
    if (c) c.autoTimer = null;
  }

  _emit(type, detail) {
    this.onEvent({ type, time: Date.now(), ...detail });
  }

  // Pushes whatever's in the client's `unconfirmed` toward the server. Safe to
  // call opportunistically (e.g. after every local edit) — a no-op if there's
  // nothing to send or a submit is already in flight.
  submit(id) {
    const c = this.clients.get(id);
    if (!c || c.submitting) return;
    const sendable = c.editor.collabSendable();
    if (!sendable) return;
    c.submitting = true;
    this._emit('submit', { client: id, version: sendable.version, changes: sendable.batch.changes.length });
    setTimeout(() => {
      if (c.offline) {
        c.submitting = false;
        return; // resumes on the next auto-submit tick or edit once back online
      }
      const result = this.server.tryReceive(sendable.version, sendable.batch);
      if (result === -1) {
        this._emit('stale', { client: id, clientVersion: sendable.version, serverVersion: this.server.version() });
        for (const batch of this.server.changesSince(c.editor.collabVersion())) {
          const mapped = c.editor.collabReceive(batch, false, c.getPositions());
          c.onRemote?.(mapped, false, batch);
        }
        this._emit('catchup', { client: id, newVersion: c.editor.collabVersion() });
        c.submitting = false;
        this.submit(id); // retry now that unconfirmed is rebased onto the current version
        return;
      }
      this._emit('accepted', { client: id, version: result });
      // `submitting` stays true until this client's own confirm arrives (see
      // `_deliver`) — not just until the server accepts. Otherwise the
      // periodic auto-submit tick can race the in-flight broadcast: it would
      // see `unconfirmed` still non-empty (the confirm hasn't landed yet) and
      // fire a redundant resubmission of changes the server already has. That
      // race is harmless (the server rejects it as stale and catch-up finds
      // nothing new — `changesSince` is keyed off the client's own version, so
      // an already-known batch is never reapplied), but it spams the event
      // log with a confusing stale/catchup cycle for what is really a no-op.
      this._broadcast(sendable.batch, id);
    }, c.latency);
  }

  _broadcast(batch, senderId) {
    this.shadow?.collabReceive(batch, false, []);
    this._emit('broadcast', { from: senderId, changes: batch.changes.length });
    for (const [id, c] of this.clients) {
      const own = id === senderId;
      setTimeout(() => {
        if (c.offline) {
          c.queue.push({ batch, own });
          return;
        }
        this._deliver(id, batch, own);
      }, c.latency);
    }
  }

  _deliver(id, batch, own) {
    const c = this.clients.get(id);
    if (!c) return;
    const mapped = c.editor.collabReceive(batch, own, c.getPositions());
    this._emit(own ? 'confirm' : 'rebase', { client: id, changes: batch.changes.length });
    if (own) c.submitting = false; // this submission's round trip is now fully done
    c.onRemote?.(mapped, own, batch);
  }

  _flushQueue(id) {
    const c = this.clients.get(id);
    if (!c) return;
    for (const { batch, own } of c.queue.splice(0)) this._deliver(id, batch, own);
    this.submit(id); // send anything the client accumulated while offline
  }

  // True once every client has nothing in flight, nothing queued, and nothing
  // left to submit — the point at which convergence can be meaningfully checked.
  isQuiescent() {
    for (const c of this.clients.values()) {
      if (c.submitting || c.queue.length > 0 || c.editor.collabSendable()) return false;
    }
    return true;
  }

  // null if there's no shadow to compare against; otherwise true/false.
  converged() {
    if (!this.shadow) return null;
    const shadowHash = this.shadow.docHash();
    for (const c of this.clients.values()) {
      if (c.editor.docHash() !== shadowHash) return false;
    }
    return true;
  }
}
