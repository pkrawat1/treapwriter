// Documents as `toJSON` writes them, made up for tests.
export const [P, H1, IMAGE, ORDERED, TABLE, ROW, CELL] = [0, 1, 8, 10, 11, 12, 13];
export const run = (text, more = {}) => ({ text, marks: 0, attrs: {}, author: 1, ...more });
export const p = (text, more = {}) => ({ kind: P, depth: 0, attrs: {}, runs: text ? [run(text)] : [], ...more });
const box = (kind, depth, attrs = {}) => ({ kind, depth, attrs, runs: [] });
export const table = (rows, attrs) => [box(TABLE, 0, attrs), ...rows.flatMap((cells) => [box(ROW, 1), ...cells.flatMap((c) => [box(CELL, 2), ...[c].flat().map((t) => p(t, { depth: 3 }))])])];

export function random(seed) {
  let s = seed;
  return (n) => {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    return (s >> 8) % n;
  };
}
export const WORDS = 'the a cat dog of over sat ran when all four winds blew north ünï 漢字 👩‍👩‍👧 it\'s 3.14'.split(' ');

// The mock has one line in each cell.
export function randomDoc(next, size, { lines = 2 } = {}) {
  const words = (n) => Array.from({ length: n }, () => WORDS[next(WORDS.length)]).join(' ');
  const out = [];
  while (out.length < size) {
    if (next(8) === 0) {
      const [rows, cols] = [1 + next(3), 1 + next(3)];
      out.push(...table(Array.from({ length: rows }, () => Array.from({ length: cols }, () => (lines === 1 || next(4) ? words(next(4)) : [words(2), words(3)])))));
    } else if (next(10) === 0) out.push({ ...p(`![x](https://a.test/${next(5)}.png)`), kind: IMAGE });
    else out.push(p(words(next(12)), { kind: [P, P, H1, ORDERED][next(4)] }));
  }
  return out;
}

export function edited(doc, next, opts) {
  const out = structuredClone(doc);
  const top = () => {
    const starts = out.flatMap((b, i) => (b.depth ? [] : [i]));
    const k = next(starts.length);
    return [starts[k], starts[k + 1] ?? out.length];
  };
  for (let n = next(8); n >= 0; n--) {
    const [i, end] = top();
    const leaf = out.slice(i, end).filter((b) => b.kind === P || b.kind === H1 || b.kind === ORDERED)[next(3)];
    switch (next(6)) {
      case 0: if (out.length > end - i) out.splice(i, end - i); break;
      case 1: out.splice(i, 0, ...randomDoc(next, 1, opts)); break;
      case 2: {
        const moved = out.splice(i, end - i);
        out.splice(out.length ? top()[0] : 0, 0, ...moved);
        break;
      }
      default: if (leaf) {
        const text = leaf.runs.map((r) => r.text).join('').split(' ');
        text.splice(next(text.length + 1), next(3), ...(next(2) ? [WORDS[next(WORDS.length)]] : []));
        leaf.runs = text.join(' ') ? [run(text.join(' '), { marks: next(2), author: 1 + next(2) })] : [];
      }
    }
  }
  return out;
}
