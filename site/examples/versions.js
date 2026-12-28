import { createEditor, htmlToIR, importIR, MemoryVersions } from '../../web/src/index.js';
import { offstage } from '../el.js';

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

// An editor that nobody sees goes through the drafts and saves each. Only the
// dates are made up.
async function writeHistory(store) {
  let draft = drafts[0];
  const dated = {
    list: () => store.list(),
    load: (id) => store.load(id),
    save: (version) => store.save({ ...version, time: Date.now() - draft.daysAgo * 86400000 }),
  };
  const aside = offstage();
  const ed = await createEditor({ parent: aside, author: () => draft.author, versions: { store: dated, authors } });
  for (draft of drafts) {
    importIR(ed.view, htmlToIR(draft.html), { replace: true });
    await ed.ui.versions.save(draft.name);
  }
  const last = ed.getJSON();
  ed.destroy();
  aside.remove();
  return last;
}
