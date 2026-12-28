// Atoms: paragraphs the view draws as one object instead of as text. Their
// text stays the only thing stored, so an atom copies, syncs and undoes like
// any paragraph; what this file adds is which paragraphs are atoms and how
// each looks. Images, formulas, page breaks, horizontal lines and
// tables of contents are built in, and a host adds its own the same way through
// the view's `atoms` option.
//
// A type is { match(entry), toDOM(atom, view) }. `match` gets a block entry
// ({ kind, text, attrs }) and returns the data the drawing needs, or
// something falsy when the paragraph is not one of these. `toDOM` gets that
// data with its `type` and returns an element. Nothing here touches a
// document before toDOM runs, so node tests can match without one.
import { PARAGRAPH } from '../canvas/layout.js';
import { MATH_RE } from '../plugins/math-widget.js';
import { parseMath } from '../plugins/math-render.js';
import { t } from './phrases.js';
import { parseImagePattern, safeImageSrc } from '../plugins/image-widget.js';
import { breakIn, contentsLevels } from '../clipboard-ir.js';

// Makes `el` one thing with a name, and returns the place for what it shows.
// That is hidden, since Chrome also reads the text inside an img role.
function asPicture(el, name) {
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', name);
  const inner = el.ownerDocument.createElement('span');
  inner.setAttribute('aria-hidden', 'true');
  el.append(inner);
  return inner;
}

const image = {
  match: ({ text }) => (text.startsWith('![') ? parseImagePattern(text) : null),
  toDOM(atom, { doc }) {
    const src = safeImageSrc(atom.src, doc.baseURI);
    let el;
    if (src) {
      el = doc.createElement('img');
      el.src = src;
      el.alt = atom.alt;
      // Without this the picture is passed over in silence, and with it the
      // line the caret is on.
      if (!atom.alt) el.setAttribute('aria-label', t('image.noAlt'));
      if (atom.width) el.style.width = `${atom.width}px`;
    } else {
      el = doc.createElement('span');
      el.className = 'tpw-image-missing';
      asPicture(el, atom.alt || t('image.noAlt')).textContent = atom.alt || t('image.label');
    }
    el.classList.add('tpw-image');
    return el;
  },
};

const math = {
  match({ text }) {
    const m = text.startsWith('$$') && text.length >= 4 ? MATH_RE.exec(text) : null;
    return m && { src: m[1] };
  },
  toDOM(atom, { doc }) {
    const el = doc.createElement('span');
    el.className = 'tpw-math';
    const parsed = parseMath(atom.src);
    const drawn = asPicture(el, t('math.label', atom.src));
    if (parsed.ok) for (const n of parsed.nodes) drawn.appendChild(mathNode(doc, n));
    else drawn.textContent = atom.src;
    return el;
  },
};

function mathNode(doc, node) {
  const span = (cls, ...kids) => {
    const el = doc.createElement('span');
    if (cls) el.className = cls;
    el.append(...kids);
    return el;
  };
  const seq = (nodes) => span('tpw-math-seq', ...nodes.map((n) => mathNode(doc, n)));
  switch (node.t) {
    case 'text':
    case 'sym':
      return doc.createTextNode(node.s);
    case 'frac':
      return span('tpw-math-frac', span('tpw-math-frac-num', seq(node.num)), span('tpw-math-frac-den', seq(node.den)));
    case 'sqrt':
      return span('tpw-math-sqrt', span('tpw-math-sqrt-glyph', '√'), span('tpw-math-sqrt-arg', seq(node.arg)));
    case 'sup':
    case 'sub': {
      const tag = doc.createElement(node.t);
      tag.appendChild(seq(node.arg));
      return span(null, mathNode(doc, node.base), tag);
    }
    default:
      return doc.createTextNode('');
  }
}

// A page break or a horizontal line: a thin line, the first with its name on it.
const separator = (kind, className, phrase, named) => ({
  match: ({ text }) => (breakIn(text) === kind ? {} : null),
  toDOM(atom, { doc }) {
    const el = doc.createElement('span');
    el.className = className;
    el.setAttribute('role', 'separator');
    el.setAttribute('aria-label', t(phrase));
    if (named) {
      const name = doc.createElement('span');
      name.setAttribute('aria-hidden', 'true');
      name.textContent = t(phrase);
      el.append(name);
    }
    return el;
  },
});

// What it lists is the view's to know (contents.js).
const toc = {
  match: ({ text }) => (breakIn(text) === 'toc' ? { levels: contentsLevels(text) } : null),
  toDOM: ({ levels }, view) => view.contents.draw(levels),
};

// The first three are written as images, so they are asked before those.
const builtIn = {
  'page-break': separator('page-break', 'tpw-page-break', 'break.page', true),
  line: separator('line', 'tpw-rule', 'break.line', false),
  toc,
  image,
  math,
};

export class AtomRegistry {
  // `types` is { name: { match, toDOM } }. They are asked before the built-in
  // ones, and one named 'image' or 'math' takes that one's place.
  constructor(types = {}) {
    this.types = new Map(Object.entries({ ...types, ...builtIn, ...types }));
    this._failed = new Set();
  }

  // The atom `entry` is, as { ...data, type }, or null. Only a paragraph can
  // be one: headings, quotes and list items look like themselves.
  match(entry) {
    if (entry.kind !== PARAGRAPH || !entry.text) return null;
    for (const [type, { match }] of this.types) {
      let data = null;
      try {
        data = match(entry);
      } catch (err) {
        this._report(type, 'match', err);
      }
      if (data) return { ...data, type };
    }
    return null;
  }

  isBuiltIn(type) {
    return this.types.get(type) === builtIn[type];
  }

  // The element for `row`. The attributes are how the view tells the atom
  // from text and reads its length back out of the DOM.
  toDOM(row, view) {
    const { atom } = row;
    let el = null;
    try {
      el = this.types.get(atom.type).toDOM(atom, view);
      if (el?.nodeType !== 1) throw new TypeError(`toDOM returned ${el} instead of an element`);
    } catch (err) {
      this._report(atom.type, 'toDOM', err);
      el = view.doc.createElement('span');
      el.className = 'tpw-atom-failed';
      el.textContent = row.text;
    }
    el.setAttribute('contenteditable', 'false');
    el.setAttribute('data-tpw-atom', atom.type);
    el.setAttribute('data-tpw-len', String(row.len));
    el.setAttribute('data-tpw-text', row.text);
    return el;
  }

  // Once per type and call: a broken type would otherwise fill the console
  // on every render.
  _report(type, call, err) {
    const key = `${type}.${call}`;
    if (this._failed.has(key)) return;
    this._failed.add(key);
    console.error(`Atom ${key} failed`, err);
  }
}

export const builtInAtoms = new AtomRegistry();
