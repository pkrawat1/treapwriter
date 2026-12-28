import { createEditor } from '../../web/src/index.js';
import { el, selectWords } from '../el.js';

export async function start(here) {
  const button = el(el(here, 'div', { className: 'controls' }), 'button', { type: 'button', textContent: 'Run the code' });
  const ed = await createEditor({
    parent: el(here, 'div', { className: 'editor' }),
    doc: '<p>A mortgage is a loan for a house.</p><p>The bank lends the money.</p>',
    label: 'Your own attributes',
    toolbar: false,
  });
  button.addEventListener('click', () => {
    selectWords(ed, 'mortgage');
ed.view.command((ctx, from, to) => {
  ctx.editor.setMarkAttr(from, to, 'x-term', 't1', ctx.author, ctx.now());
}, 'mark');
ed.view.command((ctx, from, to) => {
  ctx.editor.setBlockAttr(from, to, 'x-id', '7', ctx.author, ctx.now());
}, 'block');
    ed.focus();
  });

  const html = el(here, 'pre', { className: 'html', tabIndex: 0 });
  html.setAttribute('aria-label', 'The HTML of the document');
  const show = () => (html.textContent = ed.getHTML().replace(/^<meta[^>]*>/, '').replaceAll('</p><p', '</p>\n<p'));
  ed.on('change', show);
  show();
  return ed;
}
