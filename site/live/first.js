import { el } from '../el.js';
// {{code before window.ed}}
export { today };

export async function start(here) {
  el(here, 'div', { id: 'editor', className: 'editor' });
// {{code}}
  return window.ed;
}
