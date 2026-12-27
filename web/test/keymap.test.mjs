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

test('the keys of the brackets, comma and full stop work where they type letters of another script', () => {
  assert.deepEqual(win('\u044e', 'Period', 'c'), ['Mod-\u044e', 'Mod-.'], 'Russian');
  assert.deepEqual(win('\u0431', 'Comma', 'c'), ['Mod-\u0431', 'Mod-,']);
  assert.deepEqual(mac('\u0445', 'BracketLeft', 'm'), ['Mod-\u0445', 'Mod-[']);
  assert.deepEqual(win('\u05ea', 'Comma', 'c'), ['Mod-\u05ea', 'Mod-,'], 'Hebrew');
  assert.deepEqual(win('\u00fc', 'BracketLeft', 'c'), ['Mod-\u00fc'], 'a German has the bracket elsewhere');
  assert.deepEqual(win('Dead', 'BracketLeft', 'c'), ['Mod-Dead']);
});

test('Docs shortcuts for strikethrough and the lower headings', () => {
  const keys = Object.keys(formatKeymap.keymap).map((k) => normalizeCombo(k, false));
  assert.ok(keys.includes(win('%', 'Digit5', 'as')[0]));
  for (const n of [4, 5, 6]) assert.ok(keys.includes(win(String(n), `Digit${n}`, 'ca')[0]));
});

test('Ctrl+Alt is AltGr on Windows also when the browser does not say so', () => {
  for (const [key, code] of [['\u00b2', 'Digit2'], ['\u00b5', 'KeyM'], ['\u017c', 'KeyZ'], ['\u20ac', 'KeyE'], ['@', 'Digit0'], ['#', 'Digit3'], ['{', 'Digit4'], ['\u20bd', 'Digit8']]) {
    assert.equal(win(key, code, 'ca').length, 1, key);
    assert.equal(win(key, code, 'cas').length, 1, `Shift ${key}`);
  }
  // Nothing on AltGr there: what is printed on the key.
  for (const [key, code, name] of [['\u00e9', 'Digit2', 'Mod-Alt-2'], ['"', 'Digit3', 'Mod-Alt-3'], ['\u011b', 'Digit2', 'Mod-Alt-2'], ['\u044c', 'KeyM', 'Mod-Alt-m'], ['\u0644\u0627', 'KeyB', 'Mod-Alt-b']]) {
    assert.ok(win(key, code, 'ca').includes(name), key);
  }
  assert.ok(mac('\u00b5', 'KeyM', 'ma').includes('Mod-Alt-m'));
});

test('list and heading shortcuts on other layouts', () => {
  const lists = { German: ['/', '(', ')'], AZERTY: ['7', '8', '9'], Dvorak: ['&', '*', '('], Russian: ['?', '*', '('], Hebrew: ['&', '*', ')'], Thai: ['\u0e4d', '\u0e51', '\u0e52'] };
  for (const [layout, keys] of Object.entries(lists)) {
    keys.forEach((key, i) => {
      assert.equal(win(key, `Digit${7 + i}`, 'cs')[0], `Mod-Shift-${7 + i}`, layout);
      assert.equal(mac(key, `Digit${7 + i}`, 'ms')[0], `Mod-Shift-${7 + i}`, layout);
    });
  }
  for (const key of ['\u05d6', '\u044f', '\u0626', '\u0e1c']) assert.ok(win(key, 'KeyZ', 'c').includes('Mod-z'), key);
  assert.deepEqual(win('z', 'KeyY', 'c'), ['Mod-z'], 'German');
  assert.deepEqual(win('w', 'KeyZ', 'c'), ['Mod-w'], 'AZERTY');
});
