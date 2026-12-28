for (const button of document.querySelectorAll('button.copy')) {
  const says = button.textContent;
  button.hidden = false;
  button.addEventListener('click', async () => {
    const code = button.closest('.code').querySelector('pre');
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = 'Copied';
    } catch {
      getSelection().selectAllChildren(code);
      button.textContent = 'Selected';
    }
    setTimeout(() => (button.textContent = says), 2000);
  });
}
