// Alt+F10, the key that leads from the text to a toolbar in CKEditor 5. As
// there it goes to the bar over what the caret is in before the one above the
// document, and pressed in a bar it goes on to the next.

const KEY = 'Alt-F10';
const barsOf = new WeakMap();

// From the text outwards.
export const NEAR = { image: 0, link: 1, table: 2, toolbar: 3 };

// `focus()` puts the focus in the bar and returns false where it is not to be
// seen. Returns what takes the bar out again.
export function addBar(view, el, near, focus) {
  const bars = barsOf.get(view) ?? [];
  barsOf.set(view, bars);
  const bar = { el, near, focus };
  bars.push(bar);
  bars.sort((a, b) => a.near - b.near);
  const stop = new AbortController();
  el.setAttribute('aria-keyshortcuts', 'Alt+F10');
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'F10' || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    toNextBar(bars, bar);
  }, { signal: stop.signal });
  const unbind = view.use({ name: 'bar-keys', keymap: { [KEY]: () => toNextBar(bars) } });
  return () => {
    stop.abort();
    unbind();
    el.removeAttribute('aria-keyshortcuts');
    if (bars.includes(bar)) bars.splice(bars.indexOf(bar), 1);
  };
}

function toNextBar(bars, from) {
  const at = bars.indexOf(from) + 1;
  return [...bars.slice(at), ...bars.slice(0, at)].some((bar) => bar.focus());
}
