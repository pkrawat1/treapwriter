// The XML in a .docx as a plain tree: { name, attrs, kids }, where a kid is
// another node or a string. Names lose their namespace prefix, since writers
// pick their own and nothing the importer reads needs it to tell two
// elements apart. Our own reader rather than DOMParser, so node and the
// browser read a file alike, and so a file from outside meets fixed limits
// and never a DTD (entity expansion, external entities).

const MAX_NODES = 2000000;
const MAX_DEPTH = 400;

const ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);

export class XmlError extends Error {}

function decode(s) {
  if (!s.includes('&')) return s;
  return s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (m, hex, dec, name) => {
    if (name) return ENTITIES.get(name) ?? m;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    if (code > 0x10ffff || (code >= 0xd800 && code < 0xe000) || (code < 32 && code !== 9 && code !== 10 && code !== 13)) return '';
    return String.fromCodePoint(code);
  });
}

const local = (name) => name.slice(name.indexOf(':') + 1);

const TAG = /<(\/?)([^\s\/>=<]+)((?:\s+[^\s=\/><]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
const ATTR = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

// With `spans`, true or a Set of names, those elements have `at` too: where in
// `src` the element starts, its start tag ends, its end tag starts and it ends.
export function parseXml(src, spans = null) {
  const root = { name: '#root', attrs: {}, kids: [] };
  const stack = [root];
  let nodes = 0;
  let i = 0;
  const past = (mark, from) => {
    const end = src.indexOf(mark, from);
    if (end < 0) throw new XmlError('unclosed markup');
    return end;
  };
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    const text = src.slice(i, lt < 0 ? src.length : lt);
    const top = stack[stack.length - 1];
    if (text && stack.length > 1) top.kids.push(decode(text));
    if (lt < 0) break;
    i = lt;
    if (src.startsWith('<?', i)) {
      i = past('?>', i) + 2;
    } else if (src.startsWith('<!--', i)) {
      i = past('-->', i + 4) + 3;
    } else if (src.startsWith('<![CDATA[', i)) {
      const end = past(']]>', i);
      if (stack.length > 1) top.kids.push(src.slice(i + 9, end));
      i = end + 3;
    } else if (src.startsWith('<!', i)) {
      throw new XmlError('a document type is not allowed');
    } else {
      TAG.lastIndex = i;
      const m = TAG.exec(src);
      if (!m) throw new XmlError('bad tag');
      i = TAG.lastIndex;
      const name = local(m[2]);
      if (m[1]) {
        if (stack.length < 2 || top.name !== name) throw new XmlError(`unexpected </${m[2]}>`);
        if (top.at) top.at.splice(2, 2, lt, i);
        stack.pop();
        continue;
      }
      if (++nodes > MAX_NODES) throw new XmlError('too many elements');
      const node = { name, attrs: Object.create(null), kids: [] };
      if (spans === true || spans?.has(name)) node.at = [lt, i, i, i];
      if (m[3]) {
        for (const a of m[3].matchAll(ATTR)) {
          // `r:id` and `w:id` can sit on one element, so both spellings count.
          const value = decode(a[2] ?? a[3]);
          node.attrs[a[1]] = value;
          node.attrs[local(a[1])] ??= value;
        }
      }
      top.kids.push(node);
      if (!m[4]) {
        stack.push(node);
        if (stack.length > MAX_DEPTH) throw new XmlError('nested too deep');
      }
    }
  }
  if (stack.length > 1) throw new XmlError(`unclosed <${stack[stack.length - 1].name}>`);
  return root;
}

export function decodeXml(bytes) {
  const [a, b] = bytes;
  const encoding = a === 0xff && b === 0xfe ? 'utf-16le' : a === 0xfe && b === 0xff ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding).decode(bytes);
}

export function child(node, name) {
  if (node) for (const k of node.kids) if (k.name === name) return k;
  return null;
}

export function children(node, name) {
  return node ? node.kids.filter((k) => k.name === name) : [];
}

// Every element called `name` under `node`, in order.
export function descendants(node, name, out = []) {
  if (node) {
    for (const k of node.kids) {
      if (k.name === name) out.push(k);
      if (k.kids) descendants(k, name, out);
    }
  }
  return out;
}

// The w:val of a child element, or null.
export function valOf(node, name) {
  return child(node, name)?.attrs.val ?? null;
}
