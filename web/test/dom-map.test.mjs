import { test } from 'node:test';
import assert from 'node:assert/strict';
import { h, t } from './dom-fake.mjs';
import { offsetInLeaf, pointInLeaf, readLeafText, nodeUnits } from '../src/dom/dom-map.js';

const SB = '\u2028';

test('offsets count text across mark wrappers', () => {
  const a = t('plain ');
  const b = t('bold');
  const c = t(' tail');
  const leaf = h('p', null, a, h('strong', null, b), c);
  assert.equal(offsetInLeaf(leaf, a, 3), 3);
  assert.equal(offsetInLeaf(leaf, b, 0), 6);
  assert.equal(offsetInLeaf(leaf, b, 4), 10);
  assert.equal(offsetInLeaf(leaf, c, 5), 15);
  assert.equal(offsetInLeaf(leaf, leaf, 0), 0);
  assert.equal(offsetInLeaf(leaf, leaf, 2), 10);
  assert.equal(offsetInLeaf(leaf, leaf, 3), 15);
});

test('pointInLeaf inverts offsetInLeaf, preferring the earlier text node', () => {
  const leaf = h('p', null, t('ab'), h('em', null, t('cd')), t('ef'));
  for (let off = 0; off <= 6; off++) {
    const p = pointInLeaf(leaf, off);
    assert.equal(offsetInLeaf(leaf, p.node, p.offset), off, `round trip ${off}`);
  }
  const p2 = pointInLeaf(leaf, 2);
  assert.equal(p2.node.nodeValue, 'ab');
  assert.equal(p2.offset, 2);
});

test('an empty leaf maps to its content host, before the filler', () => {
  const code = h('code', null, h('br', { 'data-tpw-filler': '' }));
  const leaf = h('pre', null, code);
  const p = pointInLeaf(leaf, 0);
  assert.equal(p.node, code);
  assert.equal(p.offset, 0);
  assert.equal(nodeUnits(leaf), 0);
  assert.equal(offsetInLeaf(leaf, code, 1), 0);
});

test('an atom counts its model length and maps to either side', () => {
  const atom = h('span', { 'data-tpw-atom': '', 'data-tpw-len': '9', 'data-tpw-text': '$$x^2$$..' }, h('sup', null, t('2')));
  const leaf = h('p', null, atom);
  assert.equal(nodeUnits(leaf), 9);
  assert.deepEqual(pointInLeaf(leaf, 0), { node: leaf, offset: 0 });
  assert.deepEqual(pointInLeaf(leaf, 9), { node: leaf, offset: 1 });
  assert.deepEqual(pointInLeaf(leaf, 4), { node: leaf, offset: 1 });
  assert.equal(offsetInLeaf(leaf, atom.firstChild.firstChild, 1), 9, 'inside the atom snaps past it');
  assert.equal(offsetInLeaf(leaf, leaf, 1), 9);
  assert.equal(readLeafText(leaf, SB), '$$x^2$$..');
});

test('readLeafText turns newlines and inner brs into soft breaks, drops a trailing br', () => {
  assert.equal(readLeafText(h('p', null, t('a\nb')), SB), `a${SB}b`);
  assert.equal(readLeafText(h('p', null, t('a'), h('br'), t('b'), h('br')), SB), `a${SB}b`);
  assert.equal(readLeafText(h('p', null, t('a'), h('br'), h('br')), SB), `a${SB}`);
  assert.equal(readLeafText(h('p', null, h('br')), SB), '');
  assert.equal(readLeafText(h('p', null, t('x'), h('br', { 'data-tpw-filler': '' })), SB), 'x');
});
