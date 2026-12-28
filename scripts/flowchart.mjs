// A Mermaid flowchart as an SVG picture, for a page without Mermaid. It reads
// what the guides use, `a[Label] --> b` and `a -->|words| b` from the top
// down, and throws at anything else.
const NODE = String.raw`(\w+)(?:\[([^\]]+)\])?`;
const EDGE = new RegExp(String.raw`^${NODE}\s*-->(?:\|([^|]+)\|)?\s*${NODE}$`);

const BOX = 40;
const GAP = 76;
const BETWEEN = 28;
const LETTER = 8.2;

const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

export function flowchart(source) {
  const [head, ...lines] = source.trim().split('\n').map((l) => l.trim());
  if (head !== 'flowchart TD') throw new Error(`flowchart: cannot draw "${head}"`);
  const nodes = new Map();
  const edges = [];
  const node = (id, label) => {
    if (!nodes.has(id)) nodes.set(id, { id, label: id });
    if (label) nodes.get(id).label = label;
    return nodes.get(id);
  };
  for (const line of lines) {
    const m = EDGE.exec(line);
    if (!m) throw new Error(`flowchart: cannot read "${line}"`);
    edges.push({ from: node(m[1], m[2]), to: node(m[4], m[5]), words: m[3] ?? '' });
  }

  // A row above everything it points to.
  const height = (n, above = []) => {
    if (above.includes(n)) throw new Error('flowchart: cannot draw a circle of arrows');
    return Math.max(0, ...edges.filter((e) => e.from === n).map((e) => height(e.to, [...above, n]) + 1));
  };
  const rows = [];
  for (const n of nodes.values()) (rows[height(n)] ??= []).push(n);
  rows.reverse();
  const widthOf = (n) => Math.round(n.label.length * LETTER + 28);
  const rowWidth = (row) => row.reduce((w, n) => w + widthOf(n) + BETWEEN, -BETWEEN);
  const width = Math.max(...rows.map(rowWidth)) + 4;
  for (const [i, row] of rows.entries()) {
    let x = (width - rowWidth(row)) / 2;
    for (const n of row) {
      Object.assign(n, { x: x + widthOf(n) / 2, y: 2 + i * (BOX + GAP) });
      x += widthOf(n) + BETWEEN;
    }
  }

  const arrows = edges.map(({ from, to, words }) => {
    const [y1, y2] = [from.y + BOX, to.y - 3];
    const at = `x="${(from.x + to.x) / 2}" y="${(y1 + y2) / 2 + 4}"`;
    return `<path d="M${from.x} ${y1}L${to.x} ${y2}" marker-end="url(#arrow)"/>${words && `<text class="words" ${at}>${escape(words)}</text>`}`;
  });
  const boxes = [...nodes.values()].map((n) => (
    `<rect x="${n.x - widthOf(n) / 2}" y="${n.y}" width="${widthOf(n)}" height="${BOX}" rx="5"/><text x="${n.x}" y="${n.y + BOX / 2 + 5}">${escape(n.label)}</text>`));
  const told = edges.map(({ from, to, words }) => `${from.label} to ${to.label}${words && ` (${words})`}`).join(', ');
  return `<svg class="chart" role="img" aria-label="${escape(`Arrows from ${told}`)}" width="${width}" height="${rows.length * (BOX + GAP) - GAP + 4}" viewBox="0 0 ${width} ${rows.length * (BOX + GAP) - GAP + 4}">`
    + '<defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0L8 4L0 8z"/></marker></defs>'
    + `${arrows.join('')}${boxes.join('')}</svg>`;
}
