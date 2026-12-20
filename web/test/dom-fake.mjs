// The handful of DOM node features dom-map.js reads, as plain objects.
class FakeNode {
  constructor(nodeType, nodeName) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.parentNode = null;
    this.childNodes = [];
    this.attrs = {};
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get nextSibling() {
    const sibs = this.parentNode?.childNodes ?? [];
    return sibs[sibs.indexOf(this) + 1] ?? null;
  }
  get previousSibling() {
    const sibs = this.parentNode?.childNodes ?? [];
    const i = sibs.indexOf(this);
    return i > 0 ? sibs[i - 1] : null;
  }
  getAttribute(name) {
    return name in this.attrs ? this.attrs[name] : null;
  }
  hasAttribute(name) {
    return name in this.attrs;
  }
}

export function t(text) {
  const n = new FakeNode(3, '#text');
  n.nodeValue = text;
  return n;
}

export function h(tag, attrs, ...children) {
  const n = new FakeNode(1, tag.toUpperCase());
  Object.assign(n.attrs, attrs ?? {});
  for (const c of children) {
    const child = typeof c === 'string' ? t(c) : c;
    child.parentNode = n;
    n.childNodes.push(child);
  }
  return n;
}
