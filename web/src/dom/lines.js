// Brings the elements in `el`, one for each of `was`, to one for each of `now`,
// touching only those between the first and the last that changed. `same(a, b)`
// tells whether an element for one shows the other as well, `say(line, item)`
// has an element show an item and `make(item)` makes one. An element that stays
// saves the browser laying out the others.
export function updateLines(el, was, now, { same, say, make }) {
  let a = 0;
  while (a < was.length && a < now.length && same(was[a], now[a])) a++;
  let z = 0;
  while (z < was.length - a && z < now.length - a && same(was[was.length - 1 - z], now[now.length - 1 - z])) z++;
  if (a === was.length && a === now.length) return;
  const lines = [...el.children];
  const changed = lines.slice(a, lines.length - z);
  const items = now.slice(a, now.length - z);
  items.slice(0, changed.length).forEach((item, k) => say(changed[k], item));
  for (const line of changed.slice(items.length)) line.remove();
  if (items.length <= changed.length) return;
  const fresh = el.ownerDocument.createDocumentFragment();
  for (const item of items.slice(changed.length)) fresh.append(make(item));
  el.insertBefore(fresh, lines[lines.length - z] ?? null);
}
