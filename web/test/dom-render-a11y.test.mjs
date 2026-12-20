import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLeaf, fillLeaf } from '../src/dom/render.js';
import { TASK, PARAGRAPH } from '../src/dom/model.js';

// Only what createLeaf touches: attributes, dataset, style, children.
function fakeDoc() {
  const doc = {
    createElement(tag) {
      const attrs = new Map();
      const el = {
        nodeName: tag.toUpperCase(), ownerDocument: doc, children: [], dataset: {}, style: {}, className: '',
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        removeAttribute: (k) => attrs.delete(k),
        appendChild(c) { this.children.push(c); return c; },
        set textContent(_) { this.children = []; },
      };
      return el;
    },
    createTextNode: (text) => ({ nodeName: '#text', textContent: text }),
  };
  return doc;
}

const row = (kind, attrs = {}) => ({ kind, attrs, text: 'item', len: 4, start: 0, spans: [], idx: 0, depth: 1 });

test('task items expose role=checkbox and their checked state', () => {
  const doc = fakeDoc();
  const open = createLeaf(doc, row(TASK));
  assert.equal(open.getAttribute('role'), 'checkbox');
  assert.equal(open.getAttribute('aria-checked'), 'false');
  const done = createLeaf(doc, row(TASK, { checked: 'true' }));
  assert.equal(done.getAttribute('aria-checked'), 'true');
});

test('a reused element loses the checkbox role when it stops being a task', () => {
  const doc = fakeDoc();
  const el = createLeaf(doc, row(TASK, { checked: 'true' }));
  fillLeaf(el, row(PARAGRAPH));
  assert.equal(el.getAttribute('role'), null);
  assert.equal(el.getAttribute('aria-checked'), null);
});
