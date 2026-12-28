import { createEditor } from '../../web/src/index.js';

export async function start(here) {
  const ed = await createEditor({
    parent: here,
    doc: '<p>TODO: ask Ana for the figures of March.</p><p>The introduction is done.</p><p>TODO: a title.</p>',
    label: 'Decorations',
    toolbar: false,
  });
// {{code}}
  return ed;
}
