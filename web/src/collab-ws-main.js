// Page wiring for collab-ws.html: one EditorView per tab, synced through
// wordgard-server over WebSocket (web/src/ws-transport.js). Open the page in
// two tabs to see edits and carets travel. Query options:
//   ?doc=<id>     document id (default "demo")
//   ?name=<name>  display name
//   ?ws=<url>     server socket (default: this origin's /ws)
import { loadBackend } from './backend.js';
import { EditorView } from './view.js';
import { WsTransport } from './ws-transport.js';
import { KeptCopies, guardUnload } from './dom/ws-recovery.js';
import { attachRemoteCarets } from './remote-carets.js';
import { getAuthor, setAuthorName, authorColor, colorWithAlpha } from './colors.js';
import { markdownInputRules } from './plugins/markdown-input-rules.js';
import { blockInputRules } from './plugins/block-input-rules.js';

const params = new URLSearchParams(location.search);
const docId = params.get('doc') || 'demo';
const wsUrl = params.get('ws') || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

// One author id per tab, kept across reloads of that tab so its text keeps
// its colour. 4.. skips the ids the other demos name (Document/Alice/Bob/Monkey).
function tabAuthor() {
  const fromQuery = Number(params.get('author'));
  if (Number.isInteger(fromQuery) && fromQuery > 0 && fromQuery < 65536) return fromQuery;
  const kept = Number(sessionStorage.getItem('wg-ws-author'));
  if (Number.isInteger(kept) && kept >= 4) return kept;
  const id = 4 + Math.floor(Math.random() * 60000);
  sessionStorage.setItem('wg-ws-author', String(id));
  return id;
}

const $ = (id) => document.getElementById(id);
const logLines = [];
function log(text) {
  logLines.unshift(`${new Date().toLocaleTimeString(undefined, { hour12: false })}  ${text}`);
  logLines.length = Math.min(logLines.length, 40);
  $('event-log').textContent = logLines.join('\n');
}

async function main() {
  const { WgEditor, name: backendName } = await loadBackend();
  $('backend-badge').textContent = `backend: ${backendName}`;
  $('backend-badge').classList.add(backendName);
  $('doc-id').textContent = docId;
  if (backendName !== 'wasm') {
    // The server speaks wordgard-core's step format; the JS mock's steps differ.
    $('ws-status').textContent = 'needs the wasm build (./scripts/build-wasm.sh)';
    return;
  }

  const author = tabAuthor();
  const name = params.get('name') || `Guest ${author}`;
  setAuthorName(author, name);
  const color = authorColor(author);
  const chip = $('me-chip');
  chip.textContent = name;
  chip.style.background = colorWithAlpha(color, 0.85);

  const editor = new WgEditor();
  let view = null;
  let carets = null;

  const transport = new WsTransport({
    url: wsUrl,
    doc: docId,
    editor,
    author,
    name,
    color,
    getPositions: () => {
      if (!view) return [];
      const sel = view.getSelection();
      return [sel.anchor, sel.head];
    },
    onRemote: (mapped) => {
      view?.applyRemote(mapped);
      updateStatus();
    },
    onReset: () => buildView(),
    onPresence: () => {
      for (const p of transport.peers.values()) {
        getAuthor(p.author);
        if (p.name) setAuthorName(p.author, p.name);
      }
      carets?.update();
      updateStatus();
    },
  });

  function buildView() {
    carets?.destroy();
    view?.destroy();
    view = new EditorView($('editor'), editor, {
      authorId: () => author,
      onChange: () => {
        transport.submit();
        updateStatus();
      },
      onCaret: (sel) => transport.setPresence(sel.anchor, sel.head),
    });
    view.use(markdownInputRules);
    view.use(blockInputRules);
    carets = attachRemoteCarets(view, () => transport.remotePresence());
    window.wgView = view;
  }

  const copies = new KeptCopies({
    host: $('kept-copies'),
    fileName: `${docId}-copy.json`,
    restore: ({ snapshot }) => {
      editor.restoreJSON(snapshot, author, Date.now());
      buildView();
      transport.submit();
    },
  });

  transport.onEvent = (ev) => {
    switch (ev.type) {
      case 'status':
        $('ws-status').textContent = ev.status;
        $('ws-status').className = `badge ws-status ${ev.status}`;
        break;
      case 'welcome':
        log(`joined at v${ev.version} (${ev.caughtUp} batch${ev.caughtUp === 1 ? '' : 'es'} caught up)`);
        break;
      case 'reset':
        if (!ev.snapshot) break;
        log(`reloaded from the server: ${ev.reason}`);
        copies.add(ev);
        break;
      case 'stale':
        log(`submit raced another editor (server v${ev.serverVersion}); rebasing`);
        break;
      case 'reconnect':
        log(`connection lost; retrying in ${ev.inMs} ms`);
        break;
      case 'rejected':
        log(`server rejected an edit (${ev.message})`);
        break;
      case 'error':
        log(`server: ${ev.message}`);
        break;
      default:
        break;
    }
    updateStatus();
  };

  guardUnload(() => transport.hasUnsent() || copies.hasUnsaved());

  // Exposed for the e2e test and for poking at from the console.
  window.wgTransport = transport;
  window.wgEditor = editor;

  $('offline-btn').addEventListener('click', () => {
    const off = !transport.offline;
    transport.setOffline(off);
    $('offline-btn').textContent = off ? 'Go online' : 'Go offline';
    $('offline-btn').classList.toggle('active', off);
  });

  function updateStatus() {
    $('version').textContent = editor.collabVersion();
    $('unconfirmed').textContent = editor.collabSendable()?.batch.changes.length ?? 0;
    $('peer-count').textContent = transport.peers.size;
  }

  // The server's document hash is the ground truth; compare when idle.
  setInterval(async () => {
    const badge = $('sync-badge');
    if (!transport.isQuiescent()) {
      badge.className = 'convergence-badge pending';
      badge.textContent = transport.joined ? 'syncing…' : 'offline';
      return;
    }
    try {
      const snap = await (await fetch(`api/docs/${encodeURIComponent(docId)}`)).json();
      if (!transport.isQuiescent() || snap.version !== editor.collabVersion()) return;
      const ok = snap.hash === editor.docHash();
      badge.className = `convergence-badge ${ok ? 'ok' : 'bad'}`;
      badge.textContent = ok ? 'in sync with server' : 'DIVERGED from server';
    } catch {
      // Served by a plain static server: no API to compare against.
    }
  }, 1000);

  transport.connect();
  await transport.ready();
  if (!view) buildView();
  updateStatus();
  log(`connected to ${wsUrl}`);
}

main();
