import { createEditor } from '../../web/src/index.js';
import { el, selectWords } from '../el.js';

export async function start(here) {
  const button = el(el(here, 'div', { className: 'controls' }), 'button', { type: 'button', textContent: 'Run the code' });
  const ed = await createEditor({
    parent: el(here, 'div', { className: 'editor' }),
    doc: '<p>The button changes these words, unless you select others.</p>',
    label: 'Change the document',
    toolbar: false,
  });
  button.addEventListener('click', () => {
    selectWords(ed, 'these words');
ed.view.command((ctx, from, to) => {
  ctx.editor.toggleMark(from, to, 1, true, ctx.author, ctx.now()); // 1 is bold, see IRInline
}, 'mark');
    ed.focus();
  });
  return ed;
}
