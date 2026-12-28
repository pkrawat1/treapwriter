import { createEditor } from '../../web/src/index.js';
import { el, pressed } from '../el.js';
import { today } from './first.js';

export async function start(here) {
  const button = el(el(here, 'div', { className: 'controls' }), 'button', { type: 'button' });
  const ed = await createEditor({
    parent: el(here, 'div', { className: 'editor' }),
    doc: 'Today is ',
    label: 'Add it and take it out',
    toolbar: false,
  });

  // The code of the guide adds the plugin and takes it out at once. Here it
  // waits for the button in between.
  (async () => {
    for (;;) {
      await pressed(button, 'Add the plugin');
const remove = ed.view.use(today);
      ed.focus();
      await pressed(button, 'Take the plugin out');
remove();
      ed.focus();
    }
  })();
  return ed;
}
