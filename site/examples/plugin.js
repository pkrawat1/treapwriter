import { createEditor } from '../../web/src/index.js';
import { addBlanks, fillBlanks } from '../../examples/plugin/blanks.js';
import { el } from '../el.js';

export async function start(here) {
  const controls = el(here, 'div', { className: 'controls' });
  const fill = el(controls, 'button', { type: 'button', textContent: 'Fill in the blanks' });
  const remove = el(controls, 'button', { type: 'button', textContent: 'Take the plugin out' });

  const ed = await createEditor({
    parent: el(here, 'div', { className: 'editor' }),
    doc: '<h2>Invitation</h2><p>Dear [[guest]],</p><p>We meet on [[day]]. Please tell us, [[guest]], whether you can come.</p>',
    label: 'Invitation',
  });
  const removeBlanks = addBlanks(ed);

  fill.addEventListener('click', () => {
    fillBlanks(ed.view, { guest: 'Ada', day: 'Friday' });
    ed.focus();
  });
  remove.addEventListener('click', () => {
    removeBlanks();
    fill.disabled = true;
    remove.disabled = true;
    ed.focus();
  });
  return ed;
}
