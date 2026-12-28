// A button that opens a menu of commands under it. The menu goes into the
// page's body or the dialog around the button, where nothing can clip it.

import { keepPlaced, placeBy, putOver } from './place.js';
import { activeBy, targetBy } from './tree.js';

// `items` are { label, run, enabled, shown } or null for a line between them,
// where `enabled()` and `shown()` are asked each time the menu opens. `done()` runs after a choice
// or Escape, to put the focus back. Returns { el, close(), destroy() }.
export function popupMenu(button, items, { label, className = '', done = () => {} }) {
  const doc = button.ownerDocument;
  const abort = new AbortController();
  const { signal } = abort;
  const menu = doc.createElement('div');
  menu.className = `tpw-popup-menu ${className}`.trim();
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', label);
  menu.hidden = true;
  const entries = [];
  for (const item of items) {
    if (!item) {
      const sep = doc.createElement('div');
      sep.className = 'tpw-popup-sep';
      sep.setAttribute('role', 'separator');
      menu.appendChild(sep);
      continue;
    }
    const b = doc.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.textContent = item.label;
    b.tabIndex = -1;
    if (item.name) b.dataset.action = item.name;
    b.addEventListener('click', () => {
      close(true);
      item.run();
    });
    menu.appendChild(b);
    entries.push([b, item]);
  }
  putOver(menu, button);

  const enabled = () => entries.map(([b]) => b).filter((b) => !b.disabled && !b.hidden);
  function open() {
    for (const [b, item] of entries) {
      b.hidden = item.shown ? !item.shown() : false;
      b.disabled = item.enabled ? !item.enabled() : false;
    }
    putOver(menu, button);
    menu.hidden = false;
    // A narrow window puts the button itself away and presses it from another
    // menu, which leaves the focus on the button that opened that one.
    by = button.getClientRects().length ? button : activeBy(button);
    place();
    button.setAttribute('aria-expanded', 'true');
    // With nothing to choose the menu still takes the keys, Escape above all.
    menu.tabIndex = -1;
    (enabled()[0] ?? menu).focus();
  }
  let by = button;
  const place = () => placeBy(menu, by.getBoundingClientRect(), { gap: 2 });
  keepPlaced(menu, place, signal);
  function close(refocus) {
    if (menu.hidden) return;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (refocus) done();
  }
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  // The editor keeps its selection when the button is pressed, as with the
  // toolbar's.
  button.addEventListener('mousedown', (e) => e.preventDefault(), { signal });
  button.addEventListener('click', () => (menu.hidden ? open() : close(true)), { signal });
  menu.addEventListener('keydown', (e) => {
    const list = enabled();
    const i = list.indexOf(activeBy(menu));
    if (e.key === 'Escape') {
      e.preventDefault();
      close(true);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const to = e.key === 'ArrowDown' ? i + 1 : i <= 0 ? list.length - 1 : i - 1;
      list[to % list.length]?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      list[e.key === 'Home' ? 0 : list.length - 1]?.focus();
    } else if (e.key === 'Tab') {
      close(false);
    }
  });
  doc.addEventListener('mousedown', (e) => {
    if (menu.hidden) return;
    const at = targetBy(e, button);
    if (!menu.contains(at) && !button.contains(at)) close(false);
  }, { signal });

  return {
    el: menu,
    close,
    destroy() {
      abort.abort();
      menu.remove();
      button.removeAttribute('aria-haspopup');
      button.removeAttribute('aria-expanded');
    },
  };
}
