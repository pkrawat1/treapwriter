// Peer selections for the in-page Hub, kept the way WsTransport keeps them
// for the real server: a selection travels in the coordinates of the
// confirmed document at a stated version, never in the sender's local
// coordinates, which include unconfirmed steps nobody else has. The sender
// maps its selection back through its unconfirmed steps; the receiver moves
// it forward through each confirmed batch it applies and, for drawing,
// through its own unconfirmed steps. Without this a peer's caret runs ahead
// of the text by whatever is in flight, then jumps back.
import { mapThroughSteps, unmapThroughSteps, toConfirmed, throughBatch, sameSelection } from '../ws-transport.js';

const HISTORY = 256;

// The JS mock's steps are {kind: 'edit', from, delLen, ins}; the core's are
// ChangeSets, which ws-transport.js already maps. Each maps the way its own
// collabReceive moves carets: the core like Assoc::After, the mock the same
// except that a position inside deleted text goes to the edit's start.
function mockEdits(changes) {
  return (changes || []).filter((c) => c && c.kind === 'edit');
}

export function mapThroughChanges(changes, pos, assoc = 'after') {
  if (!changes?.length) return pos;
  if (changes[0].kind === undefined) return mapThroughSteps(changes, pos, assoc);
  for (const c of mockEdits(changes)) {
    const ins = c.ins.length;
    if (assoc === 'before' && pos === c.from) continue;
    if (pos >= c.from + c.delLen) pos += ins - c.delLen;
    else if (pos === c.from) pos = c.from + ins;
    else if (pos > c.from) pos = c.from;
  }
  return pos;
}

export function unmapThroughChanges(changes, pos) {
  if (!changes?.length) return pos;
  if (changes[0].kind === undefined) return unmapThroughSteps(changes, pos);
  const edits = mockEdits(changes);
  for (let i = edits.length - 1; i >= 0; i--) {
    const c = edits[i];
    const ins = c.ins.length;
    if (pos >= c.from + ins) pos += c.delLen - ins;
    else if (pos > c.from) pos = c.from;
  }
  return pos;
}

// The local selection in confirmed coordinates, ready to send.
export function confirmedSelection(editor, anchor, head) {
  const pending = editor.collabPending()?.batch.changes ?? [];
  return toConfirmed(editor.collabVersion(), pending, anchor, head, mapThroughChanges, unmapThroughChanges);
}

// One client's view of its peers' selections.
export class PresenceBook {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.peers = new Map(); // id -> {id, name, color, author, version, anchor, head, active}
    this.log = []; // recent confirmed batches: {from, version, changes, author}
    this.lastSent = null;
  }

  // After every confirmed batch, own or remote, landed in the local editor.
  // `author` is who wrote it and `own` whether that is this client.
  advance(from, changes, author = null, own = false) {
    const version = from + changes.length;
    for (const p of this.peers.values()) {
      if (p.version !== from) continue;
      Object.assign(p, throughBatch(p, changes, author === p.author, mapThroughChanges), { version });
    }
    const s = this.lastSent;
    if (s && s.version === from) {
      this.lastSent = { version, ...throughBatch(s, changes, own, mapThroughChanges) };
    }
    this.log.push({ from, version, changes, author });
    if (this.log.length > HISTORY) this.log.shift();
  }

  // A peer's message. One from a version this client has not reached yet
  // waits as it is; advance() moves it once the batch arrives.
  receive(msg) {
    let { version, anchor, head, back } = msg;
    for (const b of this.log) {
      if (b.from !== version) continue;
      ({ anchor, head, back } = throughBatch({ anchor, head, back }, b.changes, b.author === msg.author, mapThroughChanges));
      version = b.version;
    }
    this.peers.set(msg.id, { ...msg, version, anchor, head, back, active: this.now() });
  }

  remove(id) {
    this.peers.delete(id);
  }

  // The message to send for the local selection, or null when peers
  // already have it (they moved the last one through the same batches).
  outgoing(editor, anchor, head) {
    const sel = confirmedSelection(editor, anchor, head);
    if (this.lastSent && sameSelection(this.lastSent, sel)) return null;
    this.lastSent = sel;
    return sel;
  }

  // Peers in `editor`'s local coordinates, for drawing.
  local(editor) {
    const version = editor.collabVersion();
    const pending = editor.collabPending()?.batch.changes ?? [];
    const len = editor.len();
    const out = [];
    for (const p of this.peers.values()) {
      if (p.version !== version) continue;
      const anchor = Math.min(mapThroughChanges(pending, p.anchor), len);
      const head = Math.min(mapThroughChanges(pending, p.head), len);
      out.push({ ...p, anchor, head });
    }
    return out;
  }
}
