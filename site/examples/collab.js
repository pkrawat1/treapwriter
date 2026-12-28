import { createEditor, loadCore } from '../../web/src/index.js';
import { Hub } from '../../web/src/hub.js';
import { PresenceBook } from '../../web/src/dom/presence.js';
import { RemoteCursors } from '../../web/src/dom/remote-cursors.js';
import { routeRemote } from '../../web/src/dom/collab.js';
import { el } from '../el.js';

const people = [
  { id: 'ana', author: 1, name: 'Ana', color: '#f0a35e' },
  { id: 'ben', author: 2, name: 'Ben', color: '#6cb2e8' },
];
const text = `
  <h2>Saturday at the allotment</h2>
  <p>We meet at nine by the gate. Bring gloves, and something to drink.</p>
  <ul><li>Dig over the two beds by the fence</li><li>Mend the water butt</li><li>Sow the beans</li></ul>
  <p>If it rains we do it on Sunday.</p>`;

export async function start(here) {
  const { TpwEditor, TpwServer } = await loadCore();
  const hub = new Hub(TpwServer); // the server, with a slow network before it

  const controls = el(here, 'div', { className: 'controls' });
  const label = el(controls, 'label', { textContent: 'Delay each way ' });
  const delay = el(label, 'input', { type: 'range', min: 0, max: 3000, step: 100, value: 300 });
  const shown = el(label, 'output');
  const status = el(controls, 'span', { className: 'status', textContent: 'Both copies are the same.' });
  const setDelay = () => {
    shown.textContent = `${delay.valueAsNumber / 1000} s`;
    for (const { id } of people) hub.setLatency(id, delay.valueAsNumber);
  };
  delay.addEventListener('input', setDelay);

  // Everyone has to start from the very same document.
  const scratch = await createEditor({ parent: document.createElement('div'), doc: text });
  const doc = scratch.getJSON();
  scratch.destroy();

  const columns = el(here, 'div', { className: 'columns' });
  const clients = [];
  for (const person of people) clients.push(await join(person));
  setDelay();
  // Until one of them moves, the other sees the caret here.
  clients[0].meet({ ...people[1], version: 0, anchor: 43, head: 43, sent: 0 });
  clients[1].meet({ ...people[0], version: 0, anchor: 166, head: 166, sent: 0 });

  const watch = setInterval(() => {
    const [a, b] = clients.map((c) => c.ed.editor.docHash());
    const away = clients.some((c) => c.offline.checked);
    const differ = away ? 'The copies differ until both are online.' : 'Changes are on their way.';
    status.textContent = a === b ? 'Both copies are the same.' : differ;
  }, 200);

  async function join(person) {
    const column = el(columns, 'section', { ariaLabel: person.name });
    const top = el(column, 'div', { className: 'person' });
    el(top, 'b', { textContent: person.name }).style.borderColor = person.color;
    const offline = el(el(top, 'label', { textContent: 'Offline ' }), 'input', { type: 'checkbox' });
    offline.setAttribute('role', 'switch');

    const editor = new TpwEditor();
    editor.fromJSON(doc);
    const ed = await createEditor({
      parent: el(column, 'div', { className: 'editor' }),
      editor,
      author: person.author,
      label: `${person.name}’s copy`,
      onChange({ remote }) {
        if (!remote) hub.submit(person.id);
        tell();
      },
      onSelectionChange: () => tell(),
    });

    // The carets. A place in the text means the same to both only together
    // with the version it was seen in, which is what the book is for.
    const book = new PresenceBook();
    const carets = new RemoteCursors(ed.view, { idleMs: 3600000 });
    const draw = () => carets.set(book.local(editor));
    let last = 0;
    function meet(peer) {
      if (offline.checked || peer.sent < last) return;
      last = peer.sent;
      book.receive(peer);
      draw();
    }
    function tell() {
      if (offline.checked) return;
      const { anchor, head } = ed.view.getSelection();
      const place = book.outgoing(editor, anchor, head);
      draw();
      if (!place) return;
      const message = { ...person, ...place, sent: performance.now() };
      for (const c of clients) if (c.ed !== ed) setTimeout(c.meet, 2 * delay.valueAsNumber, message);
    }

    hub.registerClient(person.id, {
      editor: routeRemote(editor, () => ed.view),
      onRemote(_, own, { changes, author }) {
        book.advance(editor.collabVersion() - changes.length, changes, author, own);
        tell();
      },
    });
    hub.startAutoSubmit(person.id); // tries again after a refusal
    offline.addEventListener('change', () => {
      hub.setOffline(person.id, offline.checked);
      for (const c of clients) c.again();
    });
    return {
      ed,
      offline,
      meet,
      again() {
        book.lastSent = null;
        tell();
      },
      leave() {
        hub.setOffline(person.id, true);
        hub.unregisterClient(person.id);
        carets.destroy();
        ed.destroy();
      },
    };
  }

  return {
    destroy() {
      clearInterval(watch);
      for (const c of clients) c.leave();
    },
  };
}
