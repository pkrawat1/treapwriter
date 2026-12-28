import './copy.js';

const running = new Map(); // section -> a promise of its example

// One after the other, so that starting afresh twice leaves one editor.
async function run(section) {
  const before = running.get(section);
  const mine = (async () => {
    (await before)?.destroy();
    const stage = section.querySelector('.stage');
    const here = document.createElement('div');
    here.className = 'here';
    stage.setAttribute('aria-busy', 'true');
    stage.replaceChildren(here);
    try {
      const { start } = await import(`./examples/${stage.dataset.example}.js`);
      return await start(here);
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

addEventListener('keydown', (e) => {
  // Each editor takes these keys when the focus is nowhere, which with seven
  // of them would open seven find bars. Outside an editor they are the
  // browser's.
  if (!e.target.closest?.('.stage') && (e.metaKey || e.ctrlKey)) e.stopImmediatePropagation();
}, { capture: true });

// From inside an example only that is printed. The editor with the focus gives
// its page setup, if its document has one, and else the paper is the page's own
// (site.css).
addEventListener('beforeprint', () => {
  const stage = document.activeElement?.closest('.stage');
  for (const s of document.querySelectorAll('.stage')) s.classList.toggle('printed', s === stage);
});
