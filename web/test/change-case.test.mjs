// What change case makes of a text, whatever pieces it comes in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedParts } from '../src/dom/change-case.js';

const one = (text, mode, lang) => changedParts([text], mode, lang)[0];
const all = (text, lang) => ['lower', 'upper', 'title'].map((mode) => one(text, mode, lang));

test('the three cases', () => {
  assert.deepEqual(all('hELLO, big  wORLD.\n'), ['hello, big  world.\n', 'HELLO, BIG  WORLD.\n', 'Hello, Big  World.\n']);
  assert.equal(one("don't stop o\u2019clock well-known 3RD x2Y", 'title'), "Don't Stop O\u2019clock Well-Known 3rd X2y");
  assert.deepEqual(all('12 + \u05d0 \u4e2d \ud83d\ude00'), Array(3).fill('12 + \u05d0 \u4e2d \ud83d\ude00'));
});

test('Turkish', () => {
  assert.deepEqual(all('Il\u0131k \u0130zmir istiyor', 'tr'), ['\u0131l\u0131k izmir istiyor', 'ILIK \u0130ZM\u0130R \u0130ST\u0130YOR', 'Il\u0131k \u0130zmir \u0130stiyor']);
  assert.equal(one('istanbul', 'upper', 'en'), 'ISTANBUL');
});

test('letters that become two, and a third form', () => {
  assert.deepEqual(all('stra\u00dfe', 'de'), ['stra\u00dfe', 'STRASSE', 'Stra\u00dfe']);
  assert.deepEqual(all('\ufb01n \u01c6ep'), ['\ufb01n \u01c6ep', 'FIN \u01c4EP', 'Fin \u01c5ep']);
  assert.deepEqual(all('\u10d0\u10d1')[2], '\u10d0\u10d1', 'Georgian has no capital for one word');
  assert.deepEqual(changedParts(['stra', '\u00df', 'e'], 'upper', 'de'), ['STRA', 'SS', 'E']);
});

test('Greek', () => {
  assert.equal(one('\u039f\u0394\u039f\u03a3 \u03a3\u039f\u03a6\u039f\u03a3', 'lower'), '\u03bf\u03b4\u03bf\u03c2 \u03c3\u03bf\u03c6\u03bf\u03c2');
  assert.equal(one('\u039f\u0394\u039f\u03a3', 'title'), '\u039f\u03b4\u03bf\u03c2');
  assert.deepEqual(changedParts(['\u039f\u0394', '\u039f', '\u03a3'], 'lower'), ['\u03bf\u03b4', '\u03bf', '\u03c2'], 'the end of the word, not of the bold');
  assert.deepEqual(changedParts(['\u03a3', '\u039f\u03a6'], 'lower'), ['\u03c3', '\u03bf\u03c6'], 'a sigma with more of the word behind it');
  assert.equal(one('\u03ac\u03bd\u03b8\u03c1\u03c9\u03c0\u03bf\u03c2', 'upper', 'el'), '\u0391\u039d\u0398\u03a1\u03a9\u03a0\u039f\u03a3');
  assert.equal(one('\u03ac\u03bd\u03b8\u03c1\u03c9\u03c0\u03bf\u03c2', 'title', 'el'), '\u0386\u03bd\u03b8\u03c1\u03c9\u03c0\u03bf\u03c2');
});

test('accents of their own stay with their letter, in any piece', () => {
  assert.equal(one('e\u0301te\u0301', 'title'), 'E\u0301te\u0301');
  assert.deepEqual(changedParts(['e', '\u0301t', ''], 'upper'), ['E', '\u0301T', '']);
  assert.equal(one('\ud801\udc28\ud801\udc29', 'title'), '\ud801\udc00\ud801\udc29');
});
