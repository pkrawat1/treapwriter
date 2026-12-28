// In the head and not a module, so that the page is never drawn in the wrong
// colours first.
(() => {
  const root = document.documentElement;
  let kept = '';
  // Reading it throws where the browser blocks storage.
  try {
    kept = localStorage.getItem('theme') ?? '';
  } catch {}
  const show = (theme) => {
    if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
    else delete root.dataset.theme;
  };
  show(kept);
  document.addEventListener('DOMContentLoaded', () => {
    const select = document.getElementById('theme');
    select.parentElement.hidden = false;
    select.value = root.dataset.theme ?? '';
    select.addEventListener('change', () => {
      show(select.value);
      try {
        if (select.value) localStorage.setItem('theme', select.value);
        else localStorage.removeItem('theme');
      } catch {}
    });
  });
})();
