// Synthetic big-document generator for the "Load N MB doc" demo button (spec §7,
// perf targets §9). Builds an array of lines and joins once — never repeated string
// concatenation — so generating tens of MB stays fast (no accidental O(n^2)).

const LOREM_WORDS = (
  'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor ' +
  'incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud ' +
  'exercitation ullamco laboris nisi aliquip ex ea commodo consequat duis aute ' +
  'irure in reprehenderit voluptate velit esse cillum eu fugiat nulla pariatur ' +
  'excepteur sint occaecat cupidatat non proident sunt culpa qui officia deserunt ' +
  'mollit anim id est laborum'
).split(' ');

const CODE_LINES = [
  'function process(input) {',
  '\tconst result = [];',
  '\tfor (let i = 0; i < input.length; i++) {',
  '\t\tresult.push(transform(input[i]));',
  '\t}',
  '\treturn result;',
  '}',
  'const cache = new Map();',
  'if (cond && other) { doThing(); } else { fallback(); }',
  'class Node { constructor(value) { this.value = value; this.next = null; } }',
  '// TODO: revisit this once the API stabilizes',
  'export default function main(argv) {',
  '\treturn argv.length > 1 ? argv[1] : null;',
  '}',
  'let total = 0; for (const n of nums) total += n;',
];

const UNICODE_BITS = ['café', '北京', '🚀', 'naïve', 'Δx ≈ 0', '日本語', '😀', 'Zürich', 'Привет', 'résumé'];

function randInt(n) {
  return Math.floor(Math.random() * n);
}

function wordsOfLength(targetLen) {
  if (targetLen <= 0) return '';
  let s = LOREM_WORDS[randInt(LOREM_WORDS.length)];
  while (s.length < targetLen) {
    s += ' ' + LOREM_WORDS[randInt(LOREM_WORDS.length)];
  }
  return s.slice(0, targetLen);
}

function buildLine() {
  const targetLen = randInt(121); // 0-120, inclusive-ish; also yields occasional blank lines
  const roll = Math.random();
  if (roll < 0.2) {
    return CODE_LINES[randInt(CODE_LINES.length)];
  }
  if (roll < 0.28) {
    const base = wordsOfLength(Math.max(0, targetLen - 12));
    const bit = UNICODE_BITS[randInt(UNICODE_BITS.length)];
    return base ? `${base} ${bit}` : bit;
  }
  return wordsOfLength(targetLen);
}

// Returns ~`mb` megabytes of varied lorem/code-ish text (line lengths 0-120,
// occasional unicode). Size is approximate (measured in UTF-16 code units, not
// bytes) — good enough for a "load a big doc" perf demo, not a byte-exact target.
export function generate(mb) {
  const targetChars = Math.max(1, mb) * 1024 * 1024;
  const parts = [];
  let total = 0;
  while (total < targetChars) {
    const line = buildLine();
    parts.push(line);
    total += line.length + 1; // +1 accounts for the '\n' the final join adds
  }
  return parts.join('\n');
}
