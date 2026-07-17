// Page wiring for collab.html — two EditorViews sharing one Hub (spec §6/§7).
import { loadBackend } from './backend.js';
import { EditorView } from './view.js';
import { Hub } from './hub.js';
import { getAuthor, authorColor, colorWithAlpha } from './colors.js';
import { markdownInputRules } from './plugins/markdown-input-rules.js';
import { blockInputRules } from './plugins/block-input-rules.js';

const SEED_TEXT = `Collaborative editing demo
===========================

Alice (left) and Bob (right) share one document through an in-page Hub that
simulates network latency in both directions. Type in either editor, drag the
latency sliders, flip "Offline" to queue edits locally, or turn on a bot to
watch concurrent edits interleave and converge.
`;

const BOT_PHRASES = [
  ' Sounds good.',
  ' Let me add a line here.',
  ' Nice, that works.',
  ' Testing concurrent edits...',
  ' 🎉',
  ' Agreed!',
  ' One more thought:',
];

const els = {
  backendBadge: document.getElementById('backend-badge'),
  serverVersion: document.getElementById('server-version'),
  convergenceBadge: document.getElementById('convergence-badge'),
  eventLog: document.getElementById('event-log'),
};

function formatEvent(ev) {
  const t = new Date(ev.time).toLocaleTimeString(undefined, { hour12: false });
  switch (ev.type) {
    case 'submit':
      return `${t}  ${ev.client} submits v${ev.version} (${ev.changes} change${ev.changes === 1 ? '' : 's'})`;
    case 'accepted':
      return `${t}  server accepts ${ev.client} -> v${ev.version}`;
    case 'stale':
      return `${t}  ${ev.client} is stale (v${ev.clientVersion}, server v${ev.serverVersion}) — catching up`;
    case 'catchup':
      return `${t}  ${ev.client} caught up -> v${ev.newVersion}, retrying submit`;
    case 'waiting':
      return `${t}  ${ev.client} is behind (v${ev.clientVersion}, server v${ev.serverVersion}) — waiting on an in-flight delivery`;
    case 'broadcast':
      return `${t}  server broadcasts ${ev.changes} change${ev.changes === 1 ? '' : 's'} from ${ev.from}`;
    case 'confirm':
      return `${t}  ${ev.client} confirms its own batch (${ev.changes})`;
    case 'rebase':
      return `${t}  ${ev.client} rebases onto remote batch (${ev.changes})`;
    case 'offline':
      return `${t}  ${ev.client} went offline`;
    case 'online':
      return `${t}  ${ev.client} back online, flushing queue`;
    default:
      return `${t}  ${ev.type}`;
  }
}

async function main() {
  const { WgEditor, WgServer, name: backendName } = await loadBackend();
  els.backendBadge.textContent = `backend: ${backendName}`;
  els.backendBadge.classList.add(backendName);

  getAuthor(1);
  getAuthor(2);
  // Derive the header chips' colors from the same registry everything else
  // uses (rather than hardcoding a hex/hsl value in the HTML, which would
  // silently drift from colors.js's golden-angle formula).
  for (const [id, chipId] of [
    [1, 'alice-chip'],
    [2, 'bob-chip'],
  ]) {
    const chip = document.getElementById(chipId);
    chip.style.background = colorWithAlpha(authorColor(id), 0.85);
    chip.style.color = '#111';
  }

  const shadow = new WgEditor();
  shadow.load(SEED_TEXT, 0);
  const hub = new Hub(WgServer, { shadow });
  hub.onEvent = (ev) => logEvent(ev);

  const sides = {};

  function makeSide(clientId, authorId, editor) {
    editor.load(SEED_TEXT, 0);
    const container = document.getElementById(`${clientId}-editor`);
    const view = new EditorView(container, editor, {
      authorId: () => authorId,
      onChange: () => {
        hub.submit(clientId); // opportunistic — cheap no-op if nothing to send
        updateStatus();
      },
      onCaret: () => {},
    });
    view.use(markdownInputRules);
    view.use(blockInputRules);
    hub.registerClient(clientId, {
      editor,
      latency: 200,
      getPositions: () => {
        const sel = view.getSelection();
        return [sel.anchor, sel.head];
      },
      onRemote: (mapped) => view.applyRemote(mapped),
    });
    hub.startAutoSubmit(clientId, 150);
    return { editor, view, authorId, botTimer: null, offline: false };
  }

  sides.alice = makeSide('alice', 1, new WgEditor());
  sides.bob = makeSide('bob', 2, new WgEditor());
  updateStatus();

  for (const clientId of Object.keys(sides)) {
    const side = sides[clientId];
    const latencyInput = document.getElementById(`${clientId}-latency`);
    const latencyVal = document.getElementById(`${clientId}-latency-val`);
    latencyInput.addEventListener('input', () => {
      hub.setLatency(clientId, Number(latencyInput.value));
      latencyVal.textContent = `${latencyInput.value} ms`;
    });

    const offlineBtn = document.getElementById(`${clientId}-offline-btn`);
    offlineBtn.addEventListener('click', () => {
      side.offline = !side.offline;
      hub.setOffline(clientId, side.offline);
      offlineBtn.classList.toggle('active', side.offline);
      offlineBtn.textContent = side.offline ? 'Offline (queuing)' : 'Offline';
    });

    const botBtn = document.getElementById(`${clientId}-bot-btn`);
    botBtn.addEventListener('click', () => {
      if (side.botTimer) {
        clearInterval(side.botTimer);
        side.botTimer = null;
        botBtn.classList.remove('active');
        return;
      }
      botBtn.classList.add('active');
      const tick = () => {
        const len = side.editor.len();
        const at = Math.floor(Math.random() * (len + 1));
        const phrase = BOT_PHRASES[Math.floor(Math.random() * BOT_PHRASES.length)];
        side.editor.applyEdit(at, at, phrase, side.authorId, Date.now());
        const sel = side.view.getSelection();
        const shift = (p) => (p >= at ? p + phrase.length : p);
        side.view.applyRemote([shift(sel.anchor), shift(sel.head)]); // also triggers onChange -> submit
      };
      side.botTimer = setInterval(tick, 1200 + Math.random() * 800);
    });
  }

  function updateStatus() {
    if (!sides.alice || !sides.bob) return; // both onChange fires once during construction, before both exist
    els.serverVersion.textContent = hub.server.version();
    for (const clientId of ['alice', 'bob']) {
      const side = sides[clientId];
      const sendable = side.editor.collabSendable();
      document.getElementById(`${clientId}-version`).textContent = side.editor.collabVersion();
      document.getElementById(`${clientId}-unconfirmed`).textContent = sendable ? sendable.batch.changes.length : 0;
    }
  }

  function logEvent(ev) {
    const row = document.createElement('div');
    row.className = `event-row ev-${ev.type}`;
    row.textContent = formatEvent(ev);
    els.eventLog.insertBefore(row, els.eventLog.firstChild);
    while (els.eventLog.children.length > 50) els.eventLog.removeChild(els.eventLog.lastChild);
  }

  // Convergence is only meaningful once nothing is in flight; recomputed on a
  // throttled poll rather than after every event (spec §7: "recompute on
  // quiescence, throttled").
  setInterval(() => {
    updateStatus();
    if (!hub.isQuiescent()) {
      els.convergenceBadge.textContent = 'converging…';
      els.convergenceBadge.className = 'convergence-badge pending';
      return;
    }
    const ok = hub.converged();
    els.convergenceBadge.textContent = ok ? 'converged' : 'diverged!';
    els.convergenceBadge.className = `convergence-badge ${ok ? 'ok' : 'bad'}`;
  }, 400);

  sides.alice.view.focus();
}

main().catch((err) => {
  console.error('[wordgard] collab demo failed to start:', err);
  document.body.innerHTML = `<pre style="color:#e5534b;padding:20px">Failed to start: ${String(err?.stack ?? err)}</pre>`;
});
