import './copy.js';
import { setupOf } from '../web/src/page-setup.js';

const running = new Map(); // section -> a promise of its example
const editors = new Map(); // stage -> the document's editor, where one can have a page setup

// One after the other, so that starting afresh twice leaves one editor.
async function run(section) {
  const before = running.get(section);
  const mine = (async () => {
    (await before)?.destroy();
    const stage = section.querySelector('.stage');
    const here = document.createElement('div');
    here.className = 'here';
    editors.delete(stage);
    stage.setAttribute('aria-busy', 'true');
    stage.replaceChildren(here);
    try {
      const { start } = await import(`./examples/${stage.dataset.example}.js`);
      const example = await start(here);
      if (example.editor) editors.set(stage, example.editor);
      return example;
    } catch (err) {
      console.error(err);
      here.remove();
      stage.textContent = 'This example did not start. It needs a browser with WebAssembly.';
      return null;
    } finally {
      stage.removeAttribute('aria-busy');
    }
  })();
  running.set(section, mine);
  await mine;
}

const near = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    near.unobserve(target);
    run(target);
  }
}, { rootMargin: '500px' });

for (const section of document.querySelectorAll('.example')) {
  near.observe(section);
  const again = section.querySelector('.again');
  again.hidden = false;
  again.addEventListener('click', async () => {
    again.disabled = true;
    near.unobserve(section);
    await run(section);
    again.disabled = false;
    again.focus({ preventScroll: true });
  });
}

let leaving = false;
addEventListener('keydown', (e) => {
  // Each editor takes these keys when the focus is nowhere, which with seven
  // of them would open seven find bars. Outside an editor they are the
  // browser's.
  if (!e.target.closest?.('.stage') && (e.metaKey || e.ctrlKey)) e.stopImmediatePropagation();
  // Tab types a tab, so without this the keyboard would never get past the
  // first editor.
  if (e.key === 'Tab' && leaving && e.target.closest?.('.tpw-dom')) e.stopImmediatePropagation();
  if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) leaving = e.key === 'Escape' && !e.isComposing;
}, { capture: true });
addEventListener('pointerdown', () => (leaving = false), { capture: true });

// Every editor gets itself ready for paper, and the page setup of one holds
// for all that is printed. So from inside an example only that is printed, and
// on paper of the page's own (site.css) unless its document has a setup.
addEventListener('beforeprint', () => {
  const main = document.getElementById('main');
  const stage = document.activeElement?.closest('.stage');
  for (const s of document.querySelectorAll('.stage')) s.classList.toggle('printed', s === stage);
  main.classList.toggle('own-paper', editors.has(stage) && !!setupOf(editors.get(stage)));
});
