import { createEditor, insertText } from '../../web/src/index.js';

export async function start(here) {
  const ed = await createEditor({
    parent: here,
    doc: 'From here it follows ',
    label: 'Hooks',
    toolbar: false,
  });
ed.view.use({
  name: 'arrows',
  inputRules: [{
    regex: /=>$/,
    suggests: true,
    apply: (view, match, from, to) => view.command((ctx) => insertText(ctx, from, to, '⇒')),
  }],
});
  return ed;
}
