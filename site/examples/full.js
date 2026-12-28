import { createEditor } from '../../web/src/index.js';

export async function start(here) {
  // Written in this editor, page setup and all, and saved with getJSON().
  const saved = await fetch(new URL('./full.json', import.meta.url));

  const ed = await createEditor({
    parent: here,
    doc: await saved.json(),
    label: 'Three days on the coast path',
    comments: true,
    suggestions: true,
    versions: true,
    wordCount: true,
  });
  return () => ed.destroy();
}
