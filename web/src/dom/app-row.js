// Narrow-viewport version of dom.html's top row. The page links become a
// select and the action buttons an overflow menu, so the row stays one line
// at phone widths. The full controls stay in the DOM (CSS hides them below
// 760px); the compact ones forward to them, so there is one set of handlers.
const row = document.querySelector('.tpw-app-row');

if (row) {
  const doc = document;
  const nav = row.querySelector('.tpw-nav');

  if (nav) {
    const select = doc.createElement('select');
    select.className = 'tpw-nav-select';
    select.setAttribute('aria-label', 'Demo pages');
    for (const a of nav.querySelectorAll('a')) {
      const o = doc.createElement('option');
      o.value = a.getAttribute('href');
      o.textContent = a.textContent;
      o.selected = a.getAttribute('aria-current') === 'page';
      select.appendChild(o);
    }
    select.addEventListener('change', () => {
      location.href = select.value;
    });
    nav.after(select);
  }

  const forwarded = [...row.querySelectorAll(':scope > button')];
  if (forwarded.length) {
    const wrap = doc.createElement('div');
    wrap.className = 'tpw-overflow';
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'tpw-overflow-btn';
    btn.textContent = 'More';
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    const menu = doc.createElement('div');
    menu.className = 'tpw-overflow-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Document actions');
    menu.hidden = true;
    for (const src of forwarded) {
      const item = doc.createElement('button');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.tabIndex = -1;
      item.textContent = src.textContent;
      item.title = src.title;
      item.addEventListener('mousedown', (e) => e.preventDefault());
      item.addEventListener('click', () => {
        if (src.disabled) return;
        close(true);
        src.click();
      });
      menu.appendChild(item);
    }
    wrap.append(btn, menu);
    row.appendChild(wrap);

    const items = () => [...menu.querySelectorAll('[role=menuitem]')];
    const open = () => {
      [...menu.children].forEach((item, i) => {
        item.setAttribute('aria-disabled', String(forwarded[i].disabled));
      });
      menu.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      items()[0]?.focus();
    };
    function close(refocus = false) {
      if (menu.hidden) return;
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      if (refocus) btn.focus();
    }
    btn.addEventListener('click', () => (menu.hidden ? open() : close(true)));
    menu.addEventListener('keydown', (e) => {
      const list = items();
      const at = list.indexOf(doc.activeElement);
      let to = null;
      if (e.key === 'ArrowDown') to = list[(at + 1) % list.length];
      else if (e.key === 'ArrowUp') to = list[(at <= 0 ? list.length : at) - 1];
      else if (e.key === 'Home') to = list[0];
      else if (e.key === 'End') to = list[list.length - 1];
      else if (e.key === 'Escape' || e.key === 'Tab') {
        e.preventDefault();
        close(true);
        return;
      } else return;
      e.preventDefault();
      to.focus();
    });
    doc.addEventListener('mousedown', (e) => {
      if (!wrap.contains(e.target)) close();
    });
  }
}
