import { el } from '../el.js';
  import { createEditor, insertText } from '../../web/src/index.js';

  const today = {
    name: 'today',
    keymap: {
      'Mod-Shift-Alt-d': (view) => view.command((ctx, from, to) => insertText(ctx, from, to, new Date().toDateString())),
    },
  };
export { today };

export async function start(here) {
  el(here, 'div', { id: 'editor', className: 'editor' });
  window.ed = await createEditor({ parent: document.getElementById('editor'), doc: 'Today is ', plugins: [today] });
  return window.ed;
}
