import { createEditor } from '../../web/src/index.js';
import { el } from '../el.js';

export async function start(here) {
  const controls = el(here, 'div', { className: 'controls' });
  const leave = el(controls, 'button', { type: 'button', textContent: 'Try to leave' });
  const out = el(controls, 'button', { type: 'button', textContent: 'Take the plugin out' });
  const says = el(controls, 'output', { className: 'status' });
  const ed = await createEditor({
    parent: el(here, 'div', { className: 'editor' }),
    doc: '<p>Nobody has saved this.</p>',
    label: 'Clean up',
    toolbar: false,
  });
const warn = () => {
  const stop = new AbortController();
  return {
    name: 'warn',
    init(view) {
      window.addEventListener('beforeunload', (e) => view.canUndo() && e.preventDefault(), { signal: stop.signal });
    },
    destroy: () => stop.abort(),
  };
};
  const remove =
ed.view.use(warn());

  // The question that the browser puts to the page before it leaves.
  leave.addEventListener('click', () => {
    const goes = window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    says.textContent = goes ? 'The browser would leave without a word.' : 'The browser would ask first.';
  });
  out.addEventListener('click', () => {
    remove();
    out.disabled = true;
    says.textContent = 'The plugin is out.';
    leave.focus();
  });
  return ed;
}
