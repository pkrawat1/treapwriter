// web/test/heightmap.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HeightMap } from '../src/canvas/heightmap.js';

test('fresh map: every block gets the default height', () => {
  const hm = new HeightMap(100, 22);
  assert.equal(hm.count, 100);
  assert.equal(hm.totalHeight(), 2200);
  assert.equal(hm.yOfBlock(0), 0);
  assert.equal(hm.yOfBlock(10), 220);
  assert.equal(hm.heightOf(5), 22);
  assert.equal(hm.isMeasured(5), false);
});

test('setMeasured changes one height and downstream offsets', () => {
  const hm = new HeightMap(10, 22);
  hm.setMeasured(3, 44);
  assert.equal(hm.isMeasured(3), true);
  assert.equal(hm.heightOf(3), 44);
  assert.equal(hm.yOfBlock(3), 66);
  assert.equal(hm.yOfBlock(4), 110); // 66 + 44
  assert.equal(hm.totalHeight(), 9 * 22 + 44);
});

test('blockAtY: boundaries land on the containing block', () => {
  const hm = new HeightMap(10, 22);
  assert.equal(hm.blockAtY(0), 0);
  assert.equal(hm.blockAtY(21.9), 0);
  assert.equal(hm.blockAtY(22), 1);
  assert.equal(hm.blockAtY(219), 9);
  assert.equal(hm.blockAtY(10_000), 9); // clamps past the end
  assert.equal(hm.blockAtY(-5), 0); // clamps before the start
});

test('splice: removal + insertion shifts heights and measured flags', () => {
  const hm = new HeightMap(5, 22);
  hm.setMeasured(4, 99);
  hm.splice(1, 2, 3); // remove blocks 1,2; insert 3 fresh ones
  assert.equal(hm.count, 6);
  assert.equal(hm.heightOf(1), 22);
  assert.equal(hm.isMeasured(1), false);
  assert.equal(hm.heightOf(5), 99); // old block 4 moved to index 5
  assert.equal(hm.isMeasured(5), true);
  assert.equal(hm.totalHeight(), 5 * 22 + 99);
});

test('replaceRange: re-estimates only the touched blocks, the rest stay measured', () => {
  const hm = new HeightMap(6, 22);
  for (let i = 0; i < 6; i++) hm.setMeasured(i, 30 + i);
  assert.equal(hm.replaceRange(2, 2, 7), true); // block 2 split in two
  assert.equal(hm.count, 7);
  assert.deepEqual([0, 1].map((i) => hm.heightOf(i)), [30, 31]);
  assert.equal(hm.isMeasured(2), false);
  assert.equal(hm.isMeasured(3), false);
  assert.deepEqual([4, 5, 6].map((i) => hm.heightOf(i)), [33, 34, 35]);
  assert.equal(hm.isMeasured(6), true);
  assert.equal(hm.totalHeight(), 30 + 31 + 22 + 22 + 33 + 34 + 35);
});

test('replaceRange: refuses a range too small to account for the count change', () => {
  const hm = new HeightMap(5, 22);
  hm.setMeasured(4, 50);
  assert.equal(hm.replaceRange(1, 1, 2), false); // a 1-block range cannot lose 3 blocks
  assert.equal(hm.replaceRange(3, 5, 4), false); // past the end
  assert.equal(hm.count, 5);
  assert.equal(hm.heightOf(4), 50);
});

// Undo of a select-all delete on the 192k-block bigdoc re-inserts every block
// in one replaceRange; an argument spread of that size overflows the stack.
test('replaceRange: inserting 200k blocks at once does not overflow the stack', () => {
  const hm = new HeightMap(2, 22);
  hm.setMeasured(1, 40);
  assert.equal(hm.replaceRange(0, 0, 200_001), true);
  assert.equal(hm.count, 200_001);
  assert.equal(hm.isMeasured(0), false);
  assert.equal(hm.isMeasured(199_999), false);
  assert.equal(hm.heightOf(200_000), 40);
  assert.equal(hm.isMeasured(200_000), true);
  assert.equal(hm.totalHeight(), 200_000 * 22 + 40);
});

test('reset returns to all-default estimates at the new count', () => {
  const hm = new HeightMap(5, 22);
  hm.setMeasured(2, 50);
  hm.reset(3);
  assert.equal(hm.count, 3);
  assert.equal(hm.totalHeight(), 66);
  assert.equal(hm.isMeasured(2), false);
});

test('empty map is safe', () => {
  const hm = new HeightMap(0, 22);
  assert.equal(hm.totalHeight(), 0);
  assert.equal(hm.blockAtY(0), 0);
});

// Property test: random ops vs a naive array model.
test('property: HeightMap matches a naive model under random ops', () => {
  let seed = 42;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const hm = new HeightMap(50, 22);
  const model = new Array(50).fill(22);
  for (let op = 0; op < 500; op++) {
    const pick = rnd(3);
    if (pick === 0 && model.length > 0) {
      const i = rnd(model.length);
      const h = 10 + rnd(90);
      hm.setMeasured(i, h);
      model[i] = h;
    } else if (pick === 1) {
      const i = rnd(model.length + 1);
      const del = rnd(Math.max(1, model.length - i + 1));
      const ins = rnd(4);
      hm.splice(i, del, ins);
      model.splice(i, del, ...new Array(ins).fill(22));
    } else if (model.length > 0) {
      const i = rnd(model.length);
      let y = 0;
      for (let j = 0; j < i; j++) y += model[j];
      assert.equal(hm.yOfBlock(i), y, `yOfBlock(${i}) at op ${op}`);
      assert.equal(hm.blockAtY(y + model[i] / 2), i, `blockAtY mid-block ${i} at op ${op}`);
    }
    let total = 0;
    for (const h of model) total += h;
    assert.equal(hm.totalHeight(), total, `total at op ${op}`);
    assert.equal(hm.count, model.length, `count at op ${op}`);
  }
});
