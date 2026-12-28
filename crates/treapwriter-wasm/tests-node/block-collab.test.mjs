// Integration test: drives the real WASM build (wasm-pack --target nodejs)
// through the collab protocol with a CONCURRENT block-kind edit, exercising
// the new single-boundary Step::Block wire shape (serialize/deserialize +
// rebase) across the wasm boundary. The Rust core fuzz/regressions already
// prove block convergence at the core level (see
// crates/treapwriter-core/tests/collab_convergence.rs's
// concurrent_block_set_and_insert_converge and
// concurrent_split_of_kinded_line_converges); this file drives the same two
// scenarios through collabSendable()/collabReceive() over the real wasm
// build instead of calling the Rust API directly, so a wire-shape bug in the
// wasm bindings (that the core tests can't see) would show up here.
//
// Build first:  wasm-pack build crates/treapwriter-wasm --target nodejs --out-dir pkg-node --dev
// Run:          node --test crates/treapwriter-wasm/tests-node/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { TpwEditor, TpwServer } = require('../pkg-node/treapwriter_wasm.js');

const now = (() => { let t = 3_000_000; return () => (t += 16); })(); // deterministic clock

// Block kind constants (see treapwriter-core::block) — not re-exported to JS,
// so mirrored here as plain numbers (same values used by blocks.test.mjs).
const PARAGRAPH = 0;
const H1 = 1;
const QUOTE = 7;

/**
 * Same collab client shape as collab.test.mjs's Client: local editor + the
 * submit/catch-up/rebase loop from the design spec §6. `inbox` receives
 * broadcast batches in server order.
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

function fullText(editor) {
  return editor.textContent(0, editor.len());
}

// Runs every client's flush/drainInbox loop to quiescence (same pattern as
// collab.test.mjs's randomized-fuzz quiesce loop).
function quiesce(clients, server, rounds = 6) {
  for (let round = 0; round < rounds; round++) {
    for (const c of clients) c.flush(server, clients);
    for (const c of clients) c.drainInbox();
  }
}

// Full convergence check: text, EVERY block's blockKind, docHash (covers
// authorship+marks too), and collab version — pairwise and against the
// server's version.
function assertConverged(clients, server) {
  const [a, b] = clients;
  assert.equal(fullText(a.editor), fullText(b.editor), 'text converged');
  assert.equal(a.editor.docHash(), b.editor.docHash(), 'doc hash (text+authorship+marks) converged');
  assert.equal(a.editor.blockCount(), b.editor.blockCount(), 'block count converged');
  for (let i = 0; i < a.editor.blockCount(); i++) {
    assert.equal(a.editor.blockKind(i), b.editor.blockKind(i), `blockKind(${i}) converged`);
  }
  for (const c of clients) {
    assert.equal(c.editor.collabVersion(), server.version(), 'client version matches server');
  }
}

test('concurrent block-kind set vs. earlier insert converge (Step::Block rebases through the wasm wire)', () => {
  const seed = 'one\ntwo\nthree';
  const server = new TpwServer();
  const a = new Client(1, seed);
  const b = new Client(2, seed);
  const clients = [a, b];

  // A makes line 0 a heading; B concurrently inserts before it, shifting the
  // coordinates A's Step::Block must rebase through once it crosses the wire.
  a.editor.setBlockKind(0, 0, H1, 1, now());
  b.editor.applyEdit(0, 0, 'X', 2, now());

  a.flush(server, clients);
  b.flush(server, clients); // stale → catches up, rebases, resubmits
  quiesce(clients, server);

  assertConverged(clients, server);
  // text_content has no newlines — line breaks are block boundaries, not characters.
  assert.equal(fullText(a.editor), 'Xonetwothree');
  assert.equal(a.editor.blockKind(0), H1, 'heading landed on the (still) first line');
  assert.equal(a.editor.blockKind(1), PARAGRAPH);
});

test('concurrent re-kind vs. split of the same kinded line converge (opening-token semantics through the wasm wire)', () => {
  const seed = 'one\ntwo\nthree';
  const server = new TpwServer();
  const a = new Client(1, seed);
  const b = new Client(2, seed);
  const clients = [a, b];

  // Establish a converged baseline: block 1 ("two") starts as a quote.
  // Raw layout is `[open]one[close][open]two[close][open]three[close]`, so
  // pos 6 lands inside block 1's content ("two" opens at 5, content at 6-8).
  a.editor.setBlockKind(6, 6, QUOTE, 1, now());
  quiesce(clients, server);
  assert.equal(a.editor.blockKind(1), QUOTE);
  assert.equal(b.editor.blockKind(1), QUOTE);

  // A re-kinds block 1 to H1; B concurrently SPLITS that same block
  // ("two" -> "t"/"wo", inserting after "t" at raw pos 7) — neither has seen
  // the other's op yet.
  a.editor.setBlockKind(6, 6, H1, 1, now());
  b.editor.applyEdit(7, 7, '\n', 2, now());

  a.flush(server, clients);
  b.flush(server, clients);
  quiesce(clients, server);

  assertConverged(clients, server);
  // text_content has no newlines — line breaks are block boundaries, not characters.
  assert.equal(fullText(a.editor), 'onetwothree');
  // The split's first half ("t") is still anchored on block 1's original
  // opening sentinel, so it inherits the re-kind (H1). The split-off second
  // half ("wo") opens on the freshly inserted sentinel and inherits QUOTE
  // (not demoted to paragraph): `kind_after_break` only demotes *headings*
  // on split, and the block was QUOTE — not yet H1 — from B's perspective
  // when the split happened.
  assert.equal(a.editor.blockKind(1), H1);
  assert.equal(a.editor.blockKind(2), QUOTE);
});
