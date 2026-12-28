import { createEditor, insertText } from '../../web/src/index.js';
import { el } from '../el.js';

export async function start(here) {
  const button = el(el(here, 'div', { className: 'controls' }), 'button', { type: 'button', textContent: 'Take the Date button out' });
  const ed = await createEditor({
    parent: el(here, 'div', { className: 'editor' }),
    doc: 'Received on ',
    label: 'Toolbar buttons and menus',
  });
const removeButton = ed.ui.toolbar?.addItem({
  id: 'today',
  group: 'insert',
  label: 'Date',
  run: (view) => view.command((ctx, from, to) => insertText(ctx, from, to, new Date().toDateString())),
});
  button.addEventListener('click', () => {
    removeButton();
    button.disabled = true;
    ed.focus();
  });
  return ed;
}
