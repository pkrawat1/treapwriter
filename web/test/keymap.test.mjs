import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyCombos, normalizeCombo } from '../src/dom/keymap.js';
import { formatKeymap } from '../src/dom/formatting.js';

const ev = (key, code, mods = '', altGraph = false) => ({
  key, code, ctrlKey: mods.includes('c'), metaKey: mods.includes('m'), shiftKey: mods.includes('s'), altKey: mods.includes('a'),
  getModifierState: (name) => name === 'AltGraph' && altGraph,
});
const mac = (...a) => keyCombos(ev(...a), true);
const win = (...a) => keyCombos(ev(...a), false);

test('Mod is Cmd on a Mac and Ctrl elsewhere, and Ctrl is separate on a Mac', () => {
  assert.deepEqual(mac('b', 'KeyB', 'm'), ['Mod-b']);
  assert.deepEqual(mac('m', 'KeyM', 'c'), ['Ctrl-m']);
  assert.deepEqual(win('m', 'KeyM', 'c'), ['Mod-m']);
  assert.equal(normalizeCombo('Ctrl-m', true), 'Ctrl-m');
  assert.equal(normalizeCombo('Ctrl-m', false), 'Mod-m');
});

test('binding names take modifiers in any order, and the minus key', () => {
  assert.equal(normalizeCombo('Alt-Shift-Mod-X', true), 'Mod-Shift-Alt-x');
  assert.equal(normalizeCombo('Mod--', true), 'Mod--');
  assert.equal(normalizeCombo('Shift-Space', true), 'Shift- ');
  assert.equal(normalizeCombo('Shift-Tab', true), 'Shift-Tab');
  assert.deepEqual(mac('-', 'Minus', 'm'), ['Mod--']);
});

test('the key on the keyboard is tried when the layout types no Latin letter', () => {
  assert.deepEqual(win('Ч', 'KeyX', 'cs'), ['Mod-Shift-ч', 'Mod-Shift-x']);
  assert.deepEqual(mac('µ', 'KeyM', 'ma'), ['Mod-Alt-µ', 'Mod-Alt-m']);
  assert.deepEqual(mac('Dead', 'KeyE', 'ma'), ['Mod-Alt-Dead', 'Mod-Alt-e']);
  assert.deepEqual(win('c', 'KeyI', 'c'), ['Mod-c'], 'Dvorak');
  assert.deepEqual(win('q', 'KeyA', 'c'), ['Mod-q'], 'AZERTY');
});

test('with Shift the digit on the key comes before the symbol', () => {
  assert.deepEqual(win('(', 'Digit8', 'cs'), ['Mod-Shift-8', 'Mod-Shift-(']);
  assert.deepEqual(win('(', 'Digit9', 'cs'), ['Mod-Shift-9', 'Mod-Shift-(']);
  assert.deepEqual(win('8', 'Digit8', 'cs'), ['Mod-Shift-8']);
  assert.deepEqual(mac('™', 'Digit2', 'ma'), ['Mod-Alt-™', 'Mod-Alt-2']);
});

test('AltGr types characters and is no shortcut, except on a Mac', () => {
  assert.deepEqual(win('²', 'Digit2', 'ca', true), ['Mod-Alt-²']);
  assert.deepEqual(mac('™', 'Digit2', 'ma', true), ['Mod-Alt-™', 'Mod-Alt-2']);
});

test('the shifted symbols are no aliases of their own', () => {
  const names = Object.keys(formatKeymap.keymap);
  for (const s of ['&', '*', '(']) assert.ok(!names.includes(`Mod-Shift-${s}`), s);
  for (const n of ['Mod-Alt-0', 'Mod-Alt-1', 'Mod-Alt-2', 'Mod-Alt-3', 'Mod-Shift-7', 'Mod-Shift-8', 'Mod-Shift-9']) assert.ok(names.includes(n), n);
});
