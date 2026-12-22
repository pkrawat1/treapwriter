// A small HTML parser for the clipboard tests: node has no DOMParser and
// the fixtures are real Word, Docs and LibreOffice clipboard HTML. It
// handles what those contain (attributes, void elements, comments, Word's
// <![if ...]> markers, raw-text elements, entities, the implied end tags of
// p, li, td and tr) and builds the node shape clipboard-parse.js reads.
// Not a spec parser; the browser path uses the real one.

const VOID = new Set(['br', 'img', 'col', 'hr', 'input', 'meta', 'link', 'wbr', 'area', 'base', 'source', 'param', 'track', 'embed']);
const RAW = new Set(['script', 'style', 'title', 'textarea', 'xmp']);
const CLOSES_P = new Set([
  'p', 'div', 'ul', 'ol', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'section', 'hr', 'dl',
]);

const ENTITIES = {
  nbsp: '\u00a0', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", middot: '\u00b7', bull: '\u2022',
  rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', ndash: '\u2013', mdash: '\u2014',
  hellip: '\u2026', copy: '\u00a9', reg: '\u00ae', trade: '\u2122', eacute: '\u00e9', shy: '\u00ad',
};

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (m, name) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[name.toLowerCase()] ?? m;
  });
}

// The browser's childNodes is a NodeList: indexed and iterable, with none of
// Array's find, filter or map. A plain array here would let a parser that
// calls one pass in node and throw in the browser.
class NodeListLike {
  constructor(nodes) {
    Object.assign(this, nodes);
    this.length = nodes.length;
  }
  item(i) {
    return this[i] ?? null;
  }
  forEach(fn) {
    for (let i = 0; i < this.length; i++) fn(this[i], i, this);
  }
  *[Symbol.iterator]() {
    for (let i = 0; i < this.length; i++) yield this[i];
  }
}

class Element {
  constructor(tagName, attrs = {}) {
    this.nodeType = 1;
    this.tagName = tagName;
    this.attrs = attrs;
    this.kids = [];
  }
  get childNodes() {
    return new NodeListLike(this.kids);
  }
  get attributes() {
    return Object.entries(this.attrs).map(([name, value]) => ({ name, value }));
  }
  getAttribute(name) {
    const v = this.attrs[name.toLowerCase()];
    return v === undefined ? null : v;
  }
}

function parseAttrs(src) {
  const attrs = {};
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const v = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[m[1].toLowerCase()] = decodeEntities(v);
  }
  return attrs;
}

// Returns the <body> element (or a synthetic root when there is none).
export function parseHtml(html) {
  const root = new Element('#root');
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const closeTo = (names, implied = true) => {
    for (let i = stack.length - 1; i > 0; i--) {
      if (names.has(stack[i].tagName)) {
        stack.length = i;
        return true;
      }
      // Implied ends never cross a table or list boundary.
      if (implied && ['table', 'ul', 'ol', 'td', 'th'].includes(stack[i].tagName)) return false;
    }
    return false;
  };
  let i = 0;
  while (i < html.length) {
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      const stop = end < 0 ? html.length : end + 3;
      top().kids.push({ nodeType: 8, textContent: html.slice(i + 4, end < 0 ? html.length : end) });
      i = stop;
      continue;
    }
    if (html.startsWith('<!', i) || html.startsWith('<?', i)) {
      // Doctype and Word's <![if !supportLists]> markers: bogus comments.
      const end = html.indexOf('>', i);
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    if (html[i] === '<' && /[a-zA-Z/]/.test(html[i + 1] ?? '')) {
      const end = html.indexOf('>', i);
      if (end < 0) break;
      const inner = html.slice(i + 1, end);
      i = end + 1;
      if (inner[0] === '/') {
        const name = inner.slice(1).trim().toLowerCase();
        closeTo(new Set([name]), false);
        continue;
      }
      const m = /^([^\s/>]+)([\s\S]*)$/.exec(inner);
      const name = m[1].toLowerCase();
      const el = new Element(name, parseAttrs(m[2].replace(/\/$/, '')));
      if (CLOSES_P.has(name)) closeTo(new Set(['p']));
      if (name === 'li') closeTo(new Set(['li']));
      if (name === 'td' || name === 'th') closeTo(new Set(['td', 'th']));
      if (name === 'tr') closeTo(new Set(['tr']));
      top().kids.push(el);
      if (RAW.has(name)) {
        const close = html.toLowerCase().indexOf(`</${name}`, i);
        const stop = close < 0 ? html.length : close;
        el.kids.push({ nodeType: 3, textContent: html.slice(i, stop) });
        i = close < 0 ? html.length : html.indexOf('>', close) + 1;
        continue;
      }
      if (!VOID.has(name) && !/\/$/.test(inner)) stack.push(el);
      continue;
    }
    const next = html.indexOf('<', i + 1);
    const stop = next < 0 ? html.length : next;
    top().kids.push({ nodeType: 3, textContent: decodeEntities(html.slice(i, stop)) });
    i = stop;
  }
  return findBody(root) ?? root;
}

function findBody(node) {
  for (const c of node.childNodes ?? []) {
    if (c.tagName === 'body') return c;
    const inner = c.nodeType === 1 ? findBody(c) : null;
    if (inner) return inner;
  }
  return null;
}
