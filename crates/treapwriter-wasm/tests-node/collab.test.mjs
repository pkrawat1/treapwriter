// Integration test: drives the real WASM build (wasm-pack --target nodejs)
// through the collab protocol. Doubles as the reference example of how a
// client talks to the authority.
//
// Build first:  wasm-pack build crates/treapwriter-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/treapwriter-wasm/tests-node/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { TpwEditor, TpwServer } = require('../pkg-node/treapwriter_wasm.js');

const now = (() => { let t = 1_000_000; return () => (t += 16); })(); // deterministic clock

// Deterministic PRNG (xorshift32) so failures reproduce.
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 0xffffffff;
  };
}

/**
 * A collab client: local editor + the submit/catch-up/rebase loop from the
 * design spec §6. `inbox` receives broadcast batches in server order.
 */
class Client {
  constructor(author, seedText) {
    this.author = author;
    this.editor = new TpwEditor();
    this.editor.load(seedText, 0);
    this.inbox = [];
  }

  /** Deliver every queued broadcast to the editor. */
  drainInbox() {
    for (const { batch, own } of this.inbox.splice(0)) {
      this.editor.collabReceive(batch, own, []);
    }
  }

  /**
   * Try to push unconfirmed changes to the server. On staleness, catch up
   * (receive missed batches, rebasing) and retry until accepted or nothing
   * left to send. Returns accepted batches for broadcast.
   */
  flush(server, allClients) {
    this.drainInbox();
    for (;;) {
      const sendable = this.editor.collabSendable();
      if (!sendable) return;
      const result = server.tryReceive(sendable.version, sendable.batch);
      if (result >= 0) {
        // Accepted: confirm locally, broadcast to peers.
        this.editor.collabReceive(sendable.batch, true, []);
        for (const c of allClients) {
          if (c !== this) c.inbox.push({ batch: sendable.batch, own: false });
        }
        return;
      }
      // Stale: receive what we missed (server order), rebase, retry.
      const missed = server.changesSince(this.editor.collabVersion());
      // Our own inbox copies of these batches are now redundant; the authority
      // log is canonical, so clear and apply from it.
      this.inbox = [];
      for (const batch of missed) this.editor.collabReceive(batch, false, []);
    }
  }
}

// Raw text (sentinels included) — `pos` in the tests below is a raw flat
// position (what applyEdit/marksAt take), so indexOf against this stays in
// the same coordinate space. Regex matches (`/ALPHA /`) are unaffected by
// the occasional sentinel character.
function fullText(editor) {
  return editor.text(0, editor.len());
}

// `pos` is a raw flat position. Blocks are laid out back-to-back in raw
// space as `sentinel-open + text + sentinel-close`, so the containing
// block's raw start is the running sum of prior blocks' `text.length + 2`;
// subtracting that (plus 1 for this block's own open sentinel) gives the
// offset into the block's spans (which are keyed on block-relative content
// offsets, sentinel-stripped).
function authorOf(editor, pos) {
  const idx = editor.blockAt(pos);
  const blocks = editor.blocks(0, editor.blockCount());
  let start = 0;
  for (let i = 0; i < idx; i++) start += blocks[i].text.length + 2;
  let off = pos - start - 1;
  for (const [len, author] of blocks[idx].spans) {
    if (off < len) return author;
    off -= len;
  }
  return -1;
}

test('two clients converge on concurrent same-position inserts', () => {
  const seed = 'shared base line\n';
  const server = new TpwServer();
  const a = new Client(1, seed);
  const b = new Client(2, seed);
  const clients = [a, b];

  // Both insert at position 0 concurrently, before any sync.
  a.editor.applyEdit(0, 0, 'ALPHA ', 1, now());
  b.editor.applyEdit(0, 0, 'BRAVO ', 2, now());

  a.flush(server, clients);
  b.flush(server, clients); // stale → catches up, rebases, resubmits
  a.drainInbox();
  b.drainInbox();

  assert.equal(fullText(a.editor), fullText(b.editor));
  assert.equal(a.editor.docHash(), b.editor.docHash(), 'text+authorship converged');
  assert.equal(a.editor.collabVersion(), b.editor.collabVersion());
  // Both inserts survived.
  assert.match(fullText(a.editor), /ALPHA /);
  assert.match(fullText(a.editor), /BRAVO /);
});

test('authorship attribution survives rebase', () => {
  const seed = '0123456789\n';
  const server = new TpwServer();
  const a = new Client(1, seed);
  const b = new Client(2, seed);
  const clients = [a, b];

  a.editor.applyEdit(2, 2, 'aa', 1, now());   // author 1 text at 2
  b.editor.applyEdit(8, 8, 'bb', 2, now());   // author 2 text at 8 (pre-rebase coords)
  a.flush(server, clients);
  b.flush(server, clients);
  a.drainInbox(); b.drainInbox();

  const text = fullText(a.editor);
  assert.equal(text, fullText(b.editor));
  const ai = text.indexOf('aa');
  const bi = text.indexOf('bb');
  for (const ed of [a.editor, b.editor]) {
    assert.equal(authorOf(ed, ai), 1, 'aa attributed to author 1');
    assert.equal(authorOf(ed, bi), 2, 'bb attributed to author 2');
    assert.equal(authorOf(ed, 0), 0, 'seed text stays author 0');
  }
});

test('undo propagates through collab and restores authorship', () => {
  const seed = 'base\n';
  const server = new TpwServer();
  const a = new Client(1, seed);
  const b = new Client(2, seed);
  const clients = [a, b];

  a.editor.applyEdit(0, 0, 'from-a ', 1, now());
  a.flush(server, clients);
  b.drainInbox();
  b.editor.applyEdit(b.editor.len(), b.editor.len(), 'from-b', 2, now());
  b.flush(server, clients);
  a.drainInbox();

  // A undoes its own insert; the undo is a normal change that must sync.
  const caret = a.editor.undo();
  assert.notEqual(caret, -1);
  a.flush(server, clients);
  b.drainInbox();

  assert.equal(a.editor.docHash(), b.editor.docHash());
  assert.ok(!fullText(a.editor).includes('from-a'), 'undone text gone everywhere');
  assert.ok(fullText(a.editor).includes('from-b'), 'other author text intact');
});

// The remote batch never joins A's group, but it lands between the group's
// two edits, so the group's first step must be rebased over it or the undo
// deletes the wrong character.
test('remote batch landing inside an open undo group: one undo reverts only the local group', () => {
  const server = new TpwServer();
  const a = new Client(1, 'hello');
  const b = new Client(2, 'hello');
  const clients = [a, b];
  b.editor.applyEdit(1, 1, 'XYZ', 2, now());
  b.flush(server, clients);

  a.editor.beginUndoGroup();
  a.editor.applyEdit(6, 6, '!', 1, now());
  a.drainInbox();
  a.editor.applyEdit(1, 1, '<', 1, now());
  a.editor.endUndoGroup();
  assert.equal(a.editor.textContent(0, a.editor.len()), '<XYZhello!');

  assert.notEqual(a.editor.undo(), -1);
  assert.equal(a.editor.textContent(0, a.editor.len()), 'XYZhello');
  a.flush(server, clients);
  b.drainInbox();
  assert.equal(a.editor.docHash(), b.editor.docHash());
});

test('concurrent bold vs overlapping insert converges; foreign text stays unstyled', () => {
  const BOLD = 1;
  const seed = '0123456789\n';
  const server = new TpwServer();
  const a = new Client(1, seed);
  const b = new Client(2, seed);
  const clients = [a, b];

  a.editor.toggleMark(0, 10, BOLD, true, 1, now()); // A bolds the whole first line
  b.editor.applyEdit(5, 5, 'XYZ', 2, now());        // B concurrently inserts at 5

  a.flush(server, clients);
  b.flush(server, clients);
  a.drainInbox(); b.drainInbox();

  assert.equal(a.editor.docHash(), b.editor.docHash(), 'converged incl. marks');
  const text = fullText(a.editor);
  assert.match(text, /XYZ/);
  for (const ed of [a.editor, b.editor]) {
    assert.equal(ed.marksAt(text.indexOf('2')) & BOLD, BOLD, 'original char stays bold');
    assert.equal(ed.marksAt(text.indexOf('8')) & BOLD, BOLD, 'char after the insertion stays bold');
    assert.equal(ed.marksAt(text.indexOf('Y')) & BOLD, 0, 'concurrently inserted text not restyled');
  }

  // Undo the bold; must propagate and restore everywhere.
  a.editor.undo();
  a.flush(server, clients);
  b.drainInbox();
  assert.equal(a.editor.docHash(), b.editor.docHash());
  assert.equal(b.editor.marksAt(fullText(b.editor).indexOf('2')) & BOLD, 0, 'bold undone on peer');
});

test('randomized 3-client fuzz converges (text + authorship)', () => {
  const seed = 'Line one.\nLine two.\nLine three.\n';
  const server = new TpwServer();
  const observer = new Client(9, seed); // never edits; pure applier
  const clients = [new Client(1, seed), new Client(2, seed), new Client(3, seed)];
  const everyone = [...clients, observer];
  const rand = rng(0xC0FFEE);
  const alphabet = ['x', 'y', 'Z', '🦀', '\n', 'hello ', ''];

  for (let step = 0; step < 300; step++) {
    const c = clients[Math.floor(rand() * clients.length)];
    const len = c.editor.len();
    const from = Math.floor(rand() * (len + 1));
    if (rand() < 0.15 && len > 0) {
      const to = Math.min(len, from + 1 + Math.floor(rand() * 8));
      if (to > from) {
        c.editor.toggleMark(from, to, rand() < 0.5 ? 1 : 2, rand() < 0.5, c.author, now());
      }
    } else {
      const to = Math.min(len, from + Math.floor(rand() * 5));
      const ins = alphabet[Math.floor(rand() * alphabet.length)];
      if (from === to && ins === '') continue;
      c.editor.applyEdit(from, to, ins, c.author, now());
    }
    if (rand() < 0.3) c.flush(server, everyone);
    if (rand() < 0.2) {
      const d = everyone[Math.floor(rand() * everyone.length)];
      d.drainInbox();
    }
  }
  // Quiesce: flush everyone until server and clients agree.
  for (let round = 0; round < 10; round++) {
    for (const c of clients) c.flush(server, everyone);
    for (const c of everyone) c.drainInbox();
  }

  const hashes = everyone.map((c) => c.editor.docHash());
  for (const h of hashes) assert.equal(h, hashes[0], 'all clients + observer converged');
  for (const c of everyone) {
    assert.equal(c.editor.collabVersion(), server.version(), 'versions agree');
  }
});
