import { createEditor } from '../../web/src/index.js';

export async function start(here) {
  const ed = await createEditor({ parent: here, doc: '<p>Only the text, <b>nothing</b> around it.</p>', toolbar: false });
  return () => ed.destroy();
}
