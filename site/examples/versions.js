import { createEditor, MemoryVersions } from '../../web/src/index.js';

const names = { 1: 'You', 2: 'Ana', 3: 'Ben' };
const authors = { name: (id) => names[id] ?? null };

const drafts = [
  { name: 'First try', author: 2, daysAgo: 21, html: `
    <h2>Rye bread</h2>
    <p>For one loaf.</p>
    <ul><li>500 g rye flour</li><li>400 ml water</li><li>15 g salt</li><li>100 g sourdough</li></ul>
    <p>Mix everything, leave it for four hours and bake it for an hour at 200 °C.</p>` },
  { name: 'After the first loaf', author: 3, daysAgo: 14, html: `
    <h2>Rye bread</h2>
    <p>For one loaf in a long tin.</p>
    <ul><li>500 g rye flour</li><li>420 ml warm water</li><li>10 g salt</li><li>100 g sourdough</li></ul>
    <p>Mix everything, leave it overnight and bake it for an hour at 200 °C.</p>` },
  { name: 'With seeds', author: 2, daysAgo: 3, html: `
    <h2>Rye bread with seeds</h2>
    <p>For one loaf in a long tin.</p>
    <ul><li>450 g rye flour</li><li>80 g sunflower seeds</li><li>420 ml warm water</li><li>10 g salt</li><li>100 g sourdough</li></ul>
    <p>Mix everything, leave it overnight and bake it for an hour at 200 °C.</p>
    <p>Wait a day before you cut it.</p>` },
];

export async function start(here) {
  const store = new MemoryVersions();
  const doc = await writeHistory(store);
  const ed = await createEditor({ parent: here, doc, label: 'Rye bread', versions: { store, authors } });
  ed.ui.versions.open({ focus: false });
  return () => ed.destroy();
}

// Each draft is saved from an editor that nobody sees. Nobody typed them
// either, so when that was and who did it is put in here.
async function writeHistory(store) {
  let last = null;
  for (const { name, author, daysAgo, html } of drafts) {
    const dated = {
      list: () => store.list(),
      load: (id) => store.load(id),
      rename: (id, to) => store.rename(id, to),
      save: (version) => store.save({ ...version, time: Date.now() - daysAgo * 86400000, people: [{ id: author, name: names[author] }] }),
    };
    const ed = await createEditor({
      parent: document.createElement('div'),
      doc: html,
      author: () => author,
      versions: { store: dated, authors },
    });
    await ed.ui.versions.save(name);
    last = ed.getJSON();
    ed.destroy();
  }
  return last;
}
