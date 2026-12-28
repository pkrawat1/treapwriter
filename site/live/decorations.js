import { createEditor } from '../../web/src/index.js';

export async function start(here) {
  const ed = await createEditor({
    parent: here,
    doc: '<p>TODO: ask Ana for the figures of March.</p><p>The introduction is done.</p><p>TODO: a title.</p>',
    label: 'Decorations',
    toolbar: false,
  });
ed.view.use({
  name: 'todo',
  highlights: { todo: 'background-color: #fff3a3; color: #3d3000' },
  decorate: (view, { from, to }) => view.textBlocks(from, to).flatMap(({ text, pos }) =>
    [...text.matchAll(/TODO/g)].map((m) => ({ from: pos + m.index, to: pos + m.index + 4, name: 'todo' }))),
});
  return ed;
}
