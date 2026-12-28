// DOM point <-> text offset inside one rendered leaf, and reading a leaf's
// text back out of the DOM. Uses only nodeType/nodeName/nodeValue, sibling
// and parent links and get/hasAttribute, so node tests can drive it with a
// tiny fake DOM.
//
// What counts inside a leaf element:
//   text node              its UTF-16 length ('\n' stands for a soft break)
//   [data-tpw-atom] element the model length in data-tpw-len, never entered
//   br[data-tpw-filler]     0 (keeps an empty or break-ended block tall)
//   any other br           1 (a soft break the browser inserted itself)
//   other elements         the sum of their children
const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

export function isAtomEl(node) {
  return node.nodeType === ELEMENT_NODE && node.hasAttribute('data-tpw-atom');
}

function atomLen(node) {
  return Number(node.getAttribute('data-tpw-len')) || 0;
}

export function isFiller(node) {
  return node.nodeName === 'BR' && node.hasAttribute('data-tpw-filler');
}

export function nodeUnits(node) {
  if (node.nodeType === TEXT_NODE) return node.nodeValue.length;
  if (node.nodeType !== ELEMENT_NODE) return 0;
  if (isAtomEl(node)) return atomLen(node);
  if (node.nodeName === 'BR') return isFiller(node) ? 0 : 1;
  let n = 0;
  for (let c = node.firstChild; c; c = c.nextSibling) n += nodeUnits(c);
  return n;
}

function unitsBefore(leaf, node) {
  let u = 0;
  for (let n = node; n && n !== leaf; n = n.parentNode) {
    for (let s = n.previousSibling; s; s = s.previousSibling) u += nodeUnits(s);
  }
  return u;
}

// Text offset of DOM point (node, offset) inside `leaf`. A point inside an
// atom snaps to the atom's far side: the browser should never put one
// there, and if it does the user was last seen past the atom's start.
export function offsetInLeaf(leaf, node, offset) {
  for (let n = node; n && n !== leaf; n = n.parentNode) {
    // A host finds where its atom begins by the parent of the element it
    // made, which can be a box around it (render.js).
    if (isAtomEl(n)) return unitsBefore(leaf, n) + (n === node && offset === 0 && n.hasAttribute('data-tpw-box') ? 0 : atomLen(n));
  }
  if (node.nodeType === TEXT_NODE) {
    return unitsBefore(leaf, node) + Math.min(offset, node.nodeValue.length);
  }
  let u = node === leaf ? 0 : unitsBefore(leaf, node);
  let i = 0;
  for (let c = node.firstChild; c && i < offset; c = c.nextSibling, i++) u += nodeUnits(c);
  return u;
}

function indexOf(node) {
  let i = 0;
  for (let s = node.previousSibling; s; s = s.previousSibling) i++;
  return i;
}

// The innermost element a caret in an empty leaf belongs in: the <code>
// inside <pre>, otherwise the leaf itself.
function contentHost(leaf) {
  let host = leaf;
  for (;;) {
    const c = host.firstChild;
    if (!c || c.nodeType !== ELEMENT_NODE || c.nodeName === 'BR' || isAtomEl(c)) return host;
    host = c;
  }
}

// DOM point for text offset `off` inside `leaf`. At a boundary between two
// text nodes the earlier one wins, so a caret after bold text sits inside
// the <strong>, as in every word processor.
export function pointInLeaf(leaf, off) {
  let remaining = Math.max(0, off);
  let lastText = null;
  const walk = (node) => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === TEXT_NODE) {
        const len = c.nodeValue.length;
        if (remaining <= len && !(remaining === 0 && len === 0)) return { node: c, offset: remaining };
        remaining -= len;
        lastText = c;
      } else if (c.nodeType === ELEMENT_NODE) {
        if (isAtomEl(c)) {
          if (remaining === 0) return { node: c.parentNode, offset: indexOf(c) };
          const len = atomLen(c);
          if (remaining <= len) return { node: c.parentNode, offset: indexOf(c) + 1 };
          remaining -= len;
        } else if (c.nodeName === 'BR') {
          if (isFiller(c)) continue;
          if (remaining === 0) return { node: c.parentNode, offset: indexOf(c) };
          remaining -= 1;
        } else {
          const p = walk(c);
          if (p) return p;
        }
      }
    }
    return null;
  };
  const p = walk(leaf);
  if (p) return p;
  if (lastText) return { node: lastText, offset: lastText.nodeValue.length };
  return { node: contentHost(leaf), offset: 0 };
}

// The leaf's text as the browser left it. '\n' and stray <br>s become soft
// breaks; a <br> that ends the leaf is the browser's own placeholder for an
// empty or break-ended line, not content, so it is dropped.
export function readLeafText(leaf, softBreak) {
  let out = '';
  let pendingBr = false;
  const walk = (node) => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === TEXT_NODE) {
        if (c.nodeValue.length) {
          if (pendingBr) out += softBreak;
          pendingBr = false;
          out += c.nodeValue.replace(/\n/g, softBreak);
        }
      } else if (c.nodeType === ELEMENT_NODE) {
        if (isAtomEl(c)) {
          if (pendingBr) out += softBreak;
          pendingBr = false;
          out += c.getAttribute('data-tpw-text') ?? '';
        } else if (c.nodeName === 'BR') {
          if (isFiller(c)) continue;
          if (pendingBr) out += softBreak;
          pendingBr = true;
        } else walk(c);
      }
    }
  };
  walk(leaf);
  return out;
}
