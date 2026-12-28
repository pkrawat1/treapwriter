// Page wiring for dom-collab.html: two or three DomViews side by side, each
// with its own core, synced through the in-page Hub (simulated latency and
// offline per client) or, with ?ws=<url>, through treapwriter-server.
// Query options:
//   ?clients=1..3   editors on this page (default 2)
//   ?ws=<url>       use the server instead of the Hub (wasm backend only)
//   ?doc=<id>       server document id (default "dom-demo")
//   ?author=<n>     first author id in ws mode (default: random per tab)
//   ?latency=<ms>   initial Hub latency (default 200)
//   ?flagMs, ?idleMs  when a peer's name flag and caret hide
//   ?versionPause=<ms>  how long after an edit a version is made
//   ?backend=mock   the JS mock instead of the wasm core (Hub mode)
import { DomView } from './dom-view.js';
import { routeRemote } from './collab.js';
import { PresenceBook } from './presence.js';
import { Comments } from './comments.js';
import { FormatToolbar } from './toolbar.js';
import { attachSuggestions } from './suggest-ui.js';
import { LinkUi } from './link-ui.js';
import { imageUi } from './image-ui.js';
import { dragMove } from './drag-move.js';
import { noteUi } from './note-ui.js';
import { TableToolbar } from './table-ui.js';
import { FindBar } from './find.js';
import { addHook } from './view-hooks.js';
import { RemoteCursors } from './remote-cursors.js';
import { Hub } from '../hub.js';
import { WsTransport } from '../ws-transport.js';
import { PrintPrep } from '../export/print.js';
import { KeptCopies, guardUnload, restoreComments } from './ws-recovery.js';
import { getAuthor, setAuthorName, authorColor } from '../colors.js';
import { markdownInputRules } from '../plugins/markdown-input-rules.js';
import { blockInputRules } from '../plugins/block-input-rules.js';
import { addBreakItems, breakRules } from './breaks.js';
import { OutlinePanel } from './outline.js';
import { SymbolPicker } from './symbols.js';
import { addCaseItem } from './change-case.js';
import { addCopyFormatItem, copyFormatButton } from './copy-format.js';
import { addParagraphItems, paragraphKeymap } from './paragraph-format.js';
import { typographyRules } from '../plugins/typography-rules.js';
import { Versions } from './versions-ui.js';
import { MemoryVersions } from '../versions.js';
import { MARK_BOLD } from '../canvas/layout.js';

const params = new URLSearchParams(location.search);
const wsUrl = params.get('ws');
const docId = params.get('doc') || 'dom-demo';
const clientCount = Math.max(1, Math.min(3, Number(params.get('clients')) || 2));
const initialLatency = Math.max(0, Number(params.get('latency') ?? 200) || 0);
const flagMs = Number(params.get('flagMs')) || 3000;
const idleMs = Number(params.get('idleMs')) || 60000;
const versionPause = Number(params.get('versionPause')) || undefined;
const PRESENCE_THROTTLE_MS = 40;
// The people on this page share it, as they would one that their host keeps.
const versionStore = new MemoryVersions();
const NAMES = ['Alice', 'Bob', 'Carol'];
const SEED = [
  'Collaborating in the DOM view',
  'Each column is its own editor with its own copy of the document. Edits travel through an in-page hub that holds them back by each client\'s latency, so typing in two columns at once makes real concurrent edits that the core rebases until every copy matches.',
  'Move the caret in one column to see it in the others. Drag a latency slider, or go offline to queue edits locally, then come back online.',
].join('\n');

const $ = (id) => document.getElementById(id);
const logLines = [];
function log(text) {
  logLines.unshift(`${new Date().toLocaleTimeString(undefined, { hour12: false })}  ${text}`);
  logLines.length = Math.min(logLines.length, 80);
  $('event-log').textContent = logLines.join('\n');
}

async function loadEditorClasses() {
  if (params.get('backend') === 'mock') {
    const mock = await import('../mock-editor.js');
    return { TpwEditor: mock.TpwEditor, TpwServer: mock.TpwServer, name: 'mock' };
  }
  const { loadBackend } = await import('../backend.js');
  return loadBackend();
}

function wsAuthor(i) {
  const fromQuery = Number(params.get('author'));
  if (Number.isInteger(fromQuery) && fromQuery > 0 && fromQuery < 65000) return fromQuery + i;
  let base = Number(sessionStorage.getItem('tpw-dom-collab-author'));
  if (!Number.isInteger(base) || base < 4) {
    base = 4 + Math.floor(Math.random() * 60000);
    sessionStorage.setItem('tpw-dom-collab-author', String(base));
  }
  return base + i;
}

// On a narrow window the stylesheet shows one person's column at a time.
function showColumn(section, button) {
  for (const s of $('columns').children) s.classList.toggle('shown', s === section);
  for (const b of $('people').children) b.setAttribute('aria-pressed', String(b === button));
}

function column(id, name, color, { latency }) {
  const section = document.createElement('section');
  section.className = 'collab-client';
  section.dataset.client = id;
  section.innerHTML = `
    <header class="collab-client-header">
      <span class="author-chip"></span>
      <label class="latency" ${latency ? '' : 'hidden'}>Latency
        <input type="range" min="0" max="2000" step="50" aria-label="Latency" />
        <span class="latency-val"></span></label>
      <button type="button" class="offline-btn">Go offline</button>
      <span class="collab-mode"></span>
      <span class="client-status"></span>
    </header>
    <div class="tpw-toolbar tpw-fmt-row"><div class="collab-fmt"></div></div>
    <div class="tpw-stage"><div class="tpw-scroller"><div class="tpw-page"><div class="editor"></div></div></div></div>`;
  const chip = section.querySelector('.author-chip');
  chip.textContent = name;
  // Opaque, so that a dark header does not dim it behind its dark text.
  chip.style.background = color ? `color-mix(in srgb, ${color} 85%, #fff)` : '#eee';
  const editorEl = section.querySelector('.editor');
  editorEl.setAttribute('aria-label', `${name}'s document`);
  editorEl.id = `${id}-editor`;
  $('columns').appendChild(section);
  const show = document.createElement('button');
  show.type = 'button';
  show.textContent = name;
  show.addEventListener('click', () => showColumn(section, show));
  $('people').appendChild(show);
  if ($('people').children.length === 1) showColumn(section, show);
  return {
    section,
    editorEl,
    page: section.querySelector('.tpw-page'),
    stage: section.querySelector('.tpw-stage'),
    scroller: section.querySelector('.tpw-scroller'),
    latency: section.querySelector('input[type=range]'),
    latencyVal: section.querySelector('.latency-val'),
    fmtHost: section.querySelector('.collab-fmt'),
    offlineBtn: section.querySelector('.offline-btn'),
    modeHost: section.querySelector('.collab-mode'),
    status: section.querySelector('.client-status'),
  };
}

// Calls `fn` at most once per `ms`, always with the latest state.
function throttle(fn, ms) {
  let timer = 0;
  return () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = 0;
      fn();
    }, ms);
  };
}

function mountView(client, extra = {}) {
  client.cursors?.destroy();
  client.view?.destroy();
  client.ui.editorEl.textContent = '';
  const view = new DomView(client.ui.editorEl, client.editor, {
    authorId: () => client.author,
    scroller: client.ui.scroller,
    onChange: (change) => {
      if (!change.remote) client.onLocalChange();
      client.fmt?.update();
    },
    onSelectionChange: () => {
      client.publish();
      client.fmt?.update();
    },
    onRender: () => client.cursors?.schedule(),
    ...extra,
  });
  view.use(markdownInputRules);
  view.use(blockInputRules);
  view.use(breakRules);
  view.use(paragraphKeymap);
  client.typography ??= typographyRules();
  view.use(client.typography);
  client.view = view;
  // One toolbar per column, so each editor formats without hunting for the
  // focused one; it acts on its own view only.
  if (!client.fmt) {
    client.linkUi = new LinkUi(client.ui.page);
    client.fmt = new FormatToolbar(client.ui.fmtHost, { linkUi: client.linkUi });
    addParagraphItems(client.fmt, client.typography);
    client.symbols = new SymbolPicker(client.ui.page);
    client.outline = new OutlinePanel(client.ui.scroller);
    client.versions = new Versions({
      stage: client.ui.stage,
      store: versionStore,
      ...(versionPause && { times: { pause: versionPause, turn: versionPause, breath: Math.min(versionPause, 500), first: 50 } }),
      parts: (v) => {
        client.outline.attach(v);
        client.find.attach(v);
      },
    });
    addBreakItems(client.fmt, client);
    addCopyFormatItem(client.fmt);
    addCaseItem(client.fmt);
  }
  client.linkUi.attach(view);
  client.symbols.attach(view);
  client.outline.attach(view);
  client.fmt.attach(view);
  view.use(imageUi({ host: client.ui.page, toolbar: client.fmt }));
  view.use(dragMove());
  view.use(noteUi({ host: client.ui.page }));
  view.use(copyFormatButton);
  if (!client.comments) {
    client.comments = new Comments({ user: { id: client.userId ?? client.id, name: client.name } });
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tpw-comment-btn';
    btn.textContent = 'Comment';
    btn.title = 'Comment on the selection (Ctrl/Cmd+Alt+M)';
    client.ui.fmtHost.appendChild(btn);
    client.comments.bindButton(btn);
  }
  client.comments.attach(view);
  client.suggestions = attachSuggestions(view, { modeHost: client.ui.modeHost });
  // The table bar, right-click menu and column resizer, and a find bar, per
  // column, so this page edits tables and searches as dom.html does.
  if (client.tableBar) client.tableBar.attach(view);
  else client.tableBar = new TableToolbar(view, client.ui.page);
  for (const hook of ['onChange', 'onSelectionChange', 'onRender', 'applyRemote']) addHook(view, hook, () => client.tableBar.update());
  if (!client.find) {
    const section = client.ui.section;
    client.find = new FindBar({ container: section, scope: section });
  }
  client.find.attach(view);
  client.versions.attach(view);
  client.cursors = new RemoteCursors(view, { host: client.ui.page, flagMs, idleMs });
}

async function main() {
  const { TpwEditor, TpwServer, name: backend } = await loadEditorClasses();
  $('backend-badge').textContent = `backend: ${backend}`;
  $('backend-badge').classList.add(backend);
  const useWs = Boolean(wsUrl);
  $('mode-badge').textContent = useWs ? `server ${wsUrl} doc ${docId}` : 'in-page hub';
  if (useWs && backend !== 'wasm') {
    // The server speaks the core's step format; the mock's steps differ.
    $('convergence-badge').textContent = 'the server needs the wasm build';
    return;
  }
  const clients = new Map();
  const api = { backend, mode: useWs ? 'ws' : 'hub', clients, ready: false };
  window.tpwc = api;

  if (useWs) setupWs({ TpwEditor, clients, api });
  else setupHub({ TpwEditor, TpwServer, clients, api });

  for (const c of clients.values()) {
    c.ui.offlineBtn.addEventListener('click', () => api.setOffline(c.id, !c.offline));
    c.ui.latency.addEventListener('input', () => api.setLatency(c.id, Number(c.ui.latency.value)));
  }
  api.setOffline = (id, off) => {
    const c = clients.get(id);
    c.offline = off;
    c.goOffline(off);
    c.ui.offlineBtn.textContent = off ? 'Go online' : 'Go offline';
    c.ui.offlineBtn.classList.toggle('active', off);
    log(`${c.name} ${off ? 'went offline; edits queue locally' : 'is back online'}`);
    status();
  };
  api.setLatency = (id, ms) => {
    const c = clients.get(id);
    c.setLatency?.(ms);
    c.ui.latency.value = String(ms);
    c.ui.latencyVal.textContent = `${ms} ms`;
  };
  // A peer edit as the view would make it, for tests and the console.
  api.edit = (id, from, to, text) => {
    const c = clients.get(id);
    c.editor.applyEdit(from, to, text, c.author, Date.now(), -1);
    c.view.refresh();
    c.onLocalChange();
  };
  api.hashes = () => [...clients.values()].map((c) => c.editor.docHash());
  api.converged = () => api.quiescent() && new Set(api.hashes()).size === 1 && api.groundTruth();

  function status() {
    for (const c of clients.values()) {
      const pending = c.editor.collabPendingCount();
      c.ui.status.textContent = `v${c.editor.collabVersion()} | ${pending} unconfirmed${c.offline ? ' | offline' : ''}`;
    }
    $('server-version').textContent = api.serverVersion();
    const badge = $('convergence-badge');
    if (!api.quiescent()) {
      badge.className = 'convergence-badge pending';
      badge.textContent = 'syncing';
    } else if (api.converged()) {
      badge.className = 'convergence-badge ok';
      badge.textContent = 'converged';
    } else {
      badge.className = 'convergence-badge bad';
      badge.textContent = 'DIVERGED';
    }
  }
  api.status = status;
  setInterval(status, 250);
  await api.start();
  status();
  api.ready = true;
}

// --- in-page hub ------------------------------------------------------------

function setupHub({ TpwEditor, TpwServer, clients, api }) {
  const shadow = new TpwEditor();
  shadow.load(SEED, 0);
  const hub = new Hub(TpwServer, { shadow });
  api.hub = hub;
  hub.onEvent = (ev) => {
    if (ev.type === 'stale') log(`${ev.client} raced another edit (v${ev.clientVersion}, server v${ev.serverVersion}); rebasing`);
    else if (ev.type === 'accepted') log(`server accepts ${ev.client} -> v${ev.version}`);
    api.status?.();
  };
  api.serverVersion = () => hub.server.version();
  api.quiescent = () => hub.isQuiescent() && [...clients.values()].every((c) => !c.offline);
  api.groundTruth = () => hub.converged() !== false;

  // Presence rides the same simulated network as the edits: the sender's
  // latency to the hub, then each receiver's. An offline end keeps only the
  // latest message, as a real presence channel would.
  const presenceInbox = new Map(); // receiver id -> Map(sender id -> msg)
  const presenceOutbox = new Map(); // sender id -> msg held while offline
  // A message held while offline can come after a newer one that was on its
  // way when the sender came back.
  const presenceSeen = new Map(); // receiver id and sender id -> last message number
  let presenceSent = 0;
  const deliverPresence = (toId, msg) => {
    const pair = `${toId} ${msg.id}`;
    if (msg.n < (presenceSeen.get(pair) ?? 0)) return;
    presenceSeen.set(pair, msg.n);
    const to = clients.get(toId);
    to.book.receive(msg);
    to.redraw();
  };
  const sendPresence = (fromId, msg) => {
    msg.n ??= ++presenceSent;
    const from = hub.clients.get(fromId);
    setTimeout(() => {
      if (from.offline) {
        presenceOutbox.set(fromId, msg);
        return;
      }
      for (const [toId, to] of hub.clients) {
        if (toId === fromId) continue;
        setTimeout(() => {
          if (to.offline) {
            if (!presenceInbox.has(toId)) presenceInbox.set(toId, new Map());
            presenceInbox.get(toId).set(fromId, msg);
          } else deliverPresence(toId, msg);
        }, to.latency);
      }
    }, from.latency);
  };

  // Comment threads travel beside the document steps as their own ops,
  // in order per sender and receiver (the store's ops assume that), over the
  // same simulated latency and offline state. In ws mode the server keeps
  // them with the document (see setupWs).
  const commentOutbox = new Map(); // sender id -> ops held while it is offline
  const commentInbox = new Map(); // receiver id -> ops held while it is offline
  const commentLastAt = new Map(); // `>id` and `id>` -> when its last op gets there
  const later = (key, latency, fn) => {
    const at = Math.max(Date.now() + latency, (commentLastAt.get(key) ?? 0) + 1);
    commentLastAt.set(key, at);
    setTimeout(fn, at - Date.now());
  };
  // In the order they reach the hub, to the sender as well.
  const relayComment = (fromId, op) => {
    const from = hub.clients.get(fromId);
    if (from.offline) {
      if (!commentOutbox.has(fromId)) commentOutbox.set(fromId, []);
      commentOutbox.get(fromId).push(op);
      return;
    }
    later(`${fromId}>`, from.latency, () => {
      for (const [toId, to] of hub.clients) {
        later(`>${toId}`, to.latency, () => {
          if (to.offline) {
            if (!commentInbox.has(toId)) commentInbox.set(toId, []);
            commentInbox.get(toId).push(op);
          } else clients.get(toId).comments.store.apply(op);
        });
      }
    });
  };

  for (let i = 0; i < clientCount; i++) {
    const id = NAMES[i].toLowerCase();
    const author = i + 1;
    getAuthor(author);
    setAuthorName(author, NAMES[i]);
    const color = authorColor(author);
    const editor = new TpwEditor();
    editor.load(SEED, 0);
    const client = {
      id,
      name: NAMES[i],
      author,
      color,
      editor,
      offline: false,
      book: new PresenceBook(),
      ui: column(id, NAMES[i], color, { latency: true }),
    };
    client.redraw = () => client.cursors?.set(client.book.local(editor).map((p) => ({ ...p })));
    client.publish = throttle(() => {
      const sel = client.view.getSelection();
      const msg = client.book.outgoing(editor, sel.anchor, sel.head);
      if (msg) sendPresence(id, { id, name: client.name, color: client.color, author, ...msg });
    }, PRESENCE_THROTTLE_MS);
    client.onLocalChange = () => {
      hub.submit(id);
      client.redraw();
      client.publish();
      api.status?.();
    };
    client.goOffline = (off) => {
      hub.setOffline(id, off);
      if (off) return;
      for (const op of commentInbox.get(id) ?? []) client.comments.store.apply(op);
      commentInbox.delete(id);
      for (const op of commentOutbox.get(id) ?? []) relayComment(id, op);
      commentOutbox.delete(id);
      const held = presenceOutbox.get(id);
      presenceOutbox.delete(id);
      if (held) sendPresence(id, held);
      for (const msg of presenceInbox.get(id)?.values() ?? []) deliverPresence(id, msg);
      presenceInbox.delete(id);
    };
    client.setLatency = (ms) => hub.setLatency(id, ms);
    mountView(client);
    client.comments.store.subscribe((op) => relayComment(id, op));
    hub.registerClient(id, {
      editor: routeRemote(editor, () => client.view),
      latency: initialLatency,
      onRemote: (_mapped, own, batch) => {
        client.book.advance(editor.collabVersion() - batch.changes.length, batch.changes, batch.author, own);
        client.redraw();
        client.publish();
        api.status?.();
      },
    });
    clients.set(id, client);
    new PrintPrep(() => client.versions.shown ?? client.view, { parts: () => [client.ui.section] });
  }

  api.start = async () => {
    for (const c of clients.values()) {
      api.setLatency(c.id, initialLatency);
      hub.startAutoSubmit(c.id, 150);
    }
    // A little formatting, made by Alice as ordinary edits so it travels to
    // everyone. Block kinds only sync on the core; the mock leaves them out
    // of collab.
    const alice = clients.values().next().value;
    const rows = alice.view.leaves;
    const ed = alice.editor;
    if (api.backend === 'wasm') ed.setBlockKind(rows[0].start, rows[0].start, 1, alice.author, Date.now());
    const p = rows[1];
    const at = p.text.indexOf('concurrent edits');
    if (at >= 0) ed.toggleMark(p.start + at, p.start + at + 16, MARK_BOLD, true, alice.author, Date.now());
    // Alice's undo would take it away from everyone.
    ed.clearHistory();
    alice.view.refresh();
    hub.submit(alice.id);
  };
}

// --- treapwriter-server over WebSocket ------------------------------------------

function setupWs({ TpwEditor, clients, api }) {
  api.serverVersion = () => Math.max(0, ...[...clients.values()].map((c) => c.editor.collabVersion()));
  api.quiescent = () => [...clients.values()].every((c) => c.transport.isQuiescent());
  let serverHash = null;
  api.groundTruth = () => serverHash === null || serverHash === clients.values().next().value.editor.docHash();
  // The server's hash is the ground truth when the page can reach its API
  // (same origin, or the server's own static pages).
  const apiBase = wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '');
  setInterval(async () => {
    if (!api.quiescent()) return;
    try {
      const snap = await (await fetch(`${apiBase}/api/docs/${encodeURIComponent(docId)}`)).json();
      const first = clients.values().next().value;
      if (api.quiescent() && snap.version === first.editor.collabVersion()) serverHash = snap.hash;
    } catch {
      serverHash = null; // no API reachable: compare the editors on this page only
    }
  }, 1000);

  for (let i = 0; i < clientCount; i++) {
    const author = wsAuthor(i);
    const name = params.get('name') ? `${params.get('name')}${clientCount > 1 ? ` ${i + 1}` : ''}` : `${NAMES[i]} ${author}`;
    setAuthorName(author, name);
    const color = authorColor(author);
    const id = `c${i}`;
    const editor = new TpwEditor();
    // `id` names a column of this page; the user is someone in the document.
    const client = { id, userId: `u${author}`, name, author, color, editor, offline: false, ui: column(id, name, color, { latency: false }) };
    const putCommentsBack = (copy) => restoreComments(copy, client.comments.store, (op) => client.transport.sendComment(op));
    client.copies = new KeptCopies({
      host: client.ui.section,
      before: client.ui.stage,
      fileName: `${docId}-copy.json`,
      restore: (copy) => {
        const start = { anchor: 1, head: 1 };
        client.view.command((ctx) => (ctx.editor.restoreJSON(copy.snapshot, ctx.author, ctx.now()), start), 'restore');
        putCommentsBack(copy);
      },
      restoreComments: putCommentsBack,
    });
    const seen = new Map(); // peer client id -> {obj, active}
    client.redraw = () => {
      const t = client.transport;
      const now = Date.now();
      // WsTransport replaces a peer's object on every presence message and
      // mutates it in place when a batch moves it, so a new object is a move.
      for (const p of t.peers.values()) {
        const s = seen.get(p.client);
        if (!s || s.obj !== p) seen.set(p.client, { obj: p, active: now });
      }
      for (const k of seen.keys()) if (!t.peers.has(k)) seen.delete(k);
      client.cursors?.set(
        t.remotePresence().map((p) => ({ id: p.client, name: p.name, color: p.color, anchor: p.anchor, head: p.head, active: seen.get(p.client)?.active })),
      );
    };
    client.publish = () => {
      const sel = client.view.getSelection();
      client.transport.setPresence(sel.anchor, sel.head);
    };
    client.onLocalChange = () => {
      client.transport.submit();
      client.redraw();
      api.status?.();
    };
    client.goOffline = (off) => client.transport.setOffline(off);
    client.transport = new WsTransport({
      url: wsUrl,
      doc: docId,
      editor: routeRemote(editor, () => client.view),
      author,
      name,
      color,
      onRemote: () => {
        client.redraw();
        api.status?.();
      },
      onReset: () => {
        const first = !client.comments;
        mountView(client);
        if (first) client.comments.store.subscribe((op) => client.transport.sendComment(op));
        client.redraw();
      },
      onPresence: () => client.redraw(),
      onComments: (ops, reset) => {
        const { store } = client.comments;
        if (reset) store.load(null);
        for (const op of ops) store.apply(op);
      },
    });
    client.transport.onEvent = (ev) => {
      if (ev.type === 'status') log(`${name}: ${ev.status}`);
      else if (ev.type === 'stale') log(`${name} raced another edit; rebasing`);
      else if (ev.type === 'error') log(`${name}: ${ev.message}`);
      else if (ev.type === 'reset') {
        if (ev.snapshot) log(`${name} reloaded from the server: ${ev.reason}`);
        // The store still holds the threads of the document it was about.
        client.copies.add({ ...ev, comments: client.comments?.store.snapshot() });
      }
      api.status?.();
    };
    clients.set(id, client);
    new PrintPrep(() => client.versions.shown ?? client.view, { parts: () => [client.ui.section] });
  }

  guardUnload(() => [...clients.values()].some((c) => c.view?.uploading > 0 || c.transport.hasUnsent() || c.copies.hasUnsaved()));
  setInterval(() => {
    for (const c of clients.values()) if (c.transport.isQuiescent()) c.copies.settle(c.editor);
  }, 1000);

  api.start = async () => {
    for (const c of clients.values()) c.transport.connect();
    await Promise.all([...clients.values()].map((c) => c.transport.ready()));
    for (const c of clients.values()) if (!c.view) mountView(c);
  };
}

main();
