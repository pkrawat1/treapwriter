// The atom registry: which paragraphs are drawn as one object, and how a
// host adds its own kind.
import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor } from '../src/mock-editor.js';
import { AtomRegistry } from '../src/dom/atoms.js';
import { ModelIndex, atomOf, fetchRows, CODE, PARAGRAPH } from '../src/dom/model.js';
import { createLeaf } from '../src/dom/render.js';
import { pasteIR } from '../src/clipboard-paste.js';

// As much of a document as drawing a leaf takes.
function fakeDoc() {
  const doc = {
    baseURI: 'http://localhost/',
    createTextNode: (text) => ({ nodeType: 3, nodeName: '#text', text }),
    createElement(tag) {
      const attrs = {};
      return {
        nodeType: 1, nodeName: tag.toUpperCase(), ownerDocument: doc, attrs, kids: [], style: {}, dataset: {},
        classList: { add() {}, remove() {} },
        setAttribute: (k, v) => (attrs[k] = v),
        getAttribute: (k) => attrs[k] ?? null,
        removeAttribute: (k) => delete attrs[k],
        appendChild(n) { this.kids.push(n); return n; },
        append(...ns) { this.kids.push(...ns); },
      };
    },
  };
  return doc;
}

const poll = {
  match: ({ text, attrs }) => attrs['x-poll'] && { id: attrs['x-poll'], title: text },
  toDOM(atom, view) {
    const el = view.doc.createElement('figure');
    el.textContent = `${atom.type} ${atom.id}: ${atom.title}`;
    return el;
  },
};

const load = (text) => {
  const e = new TpwEditor();
  e.load(text, 0);
  return e;
};

describe('atoms', () => {
  test('a registered type is matched and drawn by its toDOM', () => {
    const e = load('Lunch \u{1F600}?\nplain');
    e.setBlockAttr(0, 0, 'x-poll', 'p1', 1, 0);
    const atoms = new AtomRegistry({ poll });
    const doc = fakeDoc();
    const [row, plain] = fetchRows(e, 0, 2, undefined, atoms);
    assert.deepEqual(row.atom, { type: 'poll', id: 'p1', title: 'Lunch \u{1F600}?' });
    assert.equal(plain.atom, null);
    const [el] = createLeaf(doc, row, { doc, atoms }).kids;
    assert.equal(el.nodeName, 'FIGURE');
    assert.equal(el.textContent, 'poll p1: Lunch \u{1F600}?');
    assert.deepEqual(el.attrs, {
      contenteditable: 'false', 'data-tpw-atom': 'poll', 'data-tpw-len': '9', 'data-tpw-text': 'Lunch \u{1F600}?',
    });
  });

  test('images and formulas are types like any other, and can be replaced', () => {
    const atoms = new AtomRegistry({ poll });
    const p = (text) => ({ kind: PARAGRAPH, text, attrs: {} });
    assert.equal(atomOf(p('$$x^2$$'), atoms).type, 'math');
    assert.equal(atomOf(p('![a](https://x.test/a.png)'), atoms).type, 'image');
    assert.equal(atomOf(p('$$x^2$$')).src, 'x^2');
    assert.equal(atomOf(p('')), null);
    assert.equal(atomOf({ kind: CODE, text: '$$x$$', attrs: {} }), null, 'only paragraphs');
    const own = new AtomRegistry({ math: { match: ({ text }) => text === '$$x$$' && { mine: true }, toDOM: () => null } });
    assert.deepEqual(atomOf(p('$$x$$'), own), { type: 'math', mine: true });
    assert.equal(atomOf(p('$$y$$'), own), null);
  });

  test('a type that throws falls back to the text', () => {
    const error = mock.method(console, 'error', () => {});
    const doc = fakeDoc();
    const bad = new AtomRegistry({
      a: { match: () => { throw new Error('no'); }, toDOM: () => null },
      b: { match: ({ text }) => text === 'b' && {}, toDOM: () => 'html' },
    });
    const [x, b, b2] = fetchRows(load('x\nb\nb'), 0, 3, undefined, bad);
    assert.equal(x.atom, null);
    const els = [b, b2].map((r) => createLeaf(doc, r, { doc, atoms: bad }).kids[0]);
    assert.deepEqual(els.map((el) => [el.textContent, el.attrs['data-tpw-len']]), [['b', '1'], ['b', '1']]);
    assert.equal(error.mock.callCount(), 2, 'each failure is said once');
    error.mock.restore();
  });

  test('pasting beside one keeps it whole', () => {
    const e = load('[[toc]]\nend');
    const atoms = new AtomRegistry({ toc: { match: ({ text }) => text === '[[toc]]' && {}, toDOM: () => null } });
    const index = new ModelIndex(e, atoms);
    const ctx = { editor: e, index, author: 1, time: 1, now: () => 1 };
    pasteIR(ctx, 7, 7, [{ kind: PARAGRAPH, inlines: [{ text: 'after' }] }]);
    assert.deepEqual(e.blocks(0, 3).map((b) => b.text), ['[[toc]]', 'after', 'end']);
    pasteIR(ctx, 10, 10, [{ kind: PARAGRAPH, inlines: [{ text: '[[toc]]' }] }]);
    assert.deepEqual(e.blocks(0, 5).map((b) => b.text), ['[[toc]]', 'af', '[[toc]]', 'ter', 'end']);
  });
});
