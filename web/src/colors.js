// Author registry: id -> {name, color}. Pure JS-side concern per spec §7 ("Author
// colors: JS Map<authorId,{name,color}>; deterministic HSL from id by default,
// overridable via picker"). Author 0 is the special "Document" seed author and is
// never highlighted, matching the demo's "no color for the original document" look.

const DEFAULT_NAMES = { 0: 'Document', 1: 'Alice', 2: 'Bob', 3: 'Monkey' };

const registry = new Map();

function defaultColorForId(id) {
  const hue = (id * 137.508) % 360; // golden-angle spacing keeps adjacent ids visually distinct
  return `hsl(${hue.toFixed(1)}, 65%, 60%)`;
}

export function randomColor() {
  const hue = Math.floor(Math.random() * 360);
  return `hsl(${hue}, 65%, 60%)`;
}

export function getAuthor(id) {
  if (!registry.has(id)) {
    registry.set(id, {
      name: DEFAULT_NAMES[id] ?? `User ${id}`,
      color: defaultColorForId(id),
    });
  }
  return registry.get(id);
}

export function setAuthorName(id, name) {
  const cur = getAuthor(id);
  cur.name = name;
  cur.named = true;
  return cur;
}

// The name someone gave this author, or null.
export function givenName(id) {
  const cur = registry.get(id);
  return cur?.named ? cur.name : null;
}

// Ids for the authors named in a file are in the upper half of the range,
// and a name has the same one in every session.
export const isImported = (id) => id >= 0x80000000;

// The id of the author a file calls `name`, which may be one given that name.
export function importedAuthor(name) {
  for (const [id, a] of registry) if (a.named && a.name === name) return id;
  let id = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) id = Math.imul(id ^ name.charCodeAt(i), 0x01000193);
  id = (id | 0x80000000) >>> 0;
  while (givenName(id) !== null) id = ((id + 1) | 0x80000000) >>> 0;
  setAuthorName(id, name);
  return id;
}

export function setAuthorColor(id, color) {
  const cur = getAuthor(id);
  cur.color = color;
  return cur;
}

export function authorName(id) {
  return getAuthor(id).name;
}

// Author 0 ("Document") intentionally renders with no highlight.
export function authorColor(id) {
  if (id === 0) return null;
  return getAuthor(id).color;
}

export function allAuthors() {
  return [...registry.entries()]
    .map(([id, v]) => ({ id, ...v }))
    .sort((a, b) => a.id - b.id);
}

// Adds alpha to a color for span/selection backgrounds. Accepts both the
// default 'hsl(h, s%, l%)' strings and '#rrggbb' hex (what <input type="color">
// produces once a user overrides an author's color via the picker).
export function colorWithAlpha(color, alpha) {
  const hsl = /^hsl\(\s*([\d.]+),\s*([\d.]+)%,\s*([\d.]+)%\s*\)$/.exec(color);
  if (hsl) return `hsla(${hsl[1]}, ${hsl[2]}%, ${hsl[3]}%, ${alpha})`;
  const hex = /^#([0-9a-fA-F]{6})$/.exec(color);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }
  return color;
}

function hslToRgb(h, s, l) {
  s /= 100;
  l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(255 * f(0)), Math.round(255 * f(8)), Math.round(255 * f(4))];
}

// For seeding <input type="color">, which requires a hex value.
export function toHex(color) {
  const hsl = /^hsl\(\s*([\d.]+),\s*([\d.]+)%,\s*([\d.]+)%\s*\)$/.exec(color);
  if (!hsl) return /^#[0-9a-fA-F]{6}$/.test(color) ? color : '#888888';
  const [r, g, b] = hslToRgb(parseFloat(hsl[1]), parseFloat(hsl[2]), parseFloat(hsl[3]));
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}
