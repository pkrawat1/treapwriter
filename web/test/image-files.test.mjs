// Image files and addresses on their way into the document.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readImageFiles, placeImageFiles, fileOfDataUrl, imageAddress, altOf, MAX_IMAGE_BYTES } from '../src/clipboard-transfer.js';
import { safeAlt, safeImageUrl } from '../src/clipboard-ir.js';
import { parseImagePattern, serializeImagePattern } from '../src/plugins/image-widget.js';

const file = (name, type, size = 4) => ({ name, type, size, arrayBuffer: async () => new ArrayBuffer(size) });
const BASE = 'https://host.test/docs/page';

describe('imageAddress', () => {
  test('every address it gives survives the image pattern', () => {
    for (const input of ['https://a.test/x.png', '/up/a (1).png', 'b.png?q=(x)', 'https://a.test/a\u00a0b\u2028c.png', 'https://a.test/\u{1f600}.png']) {
      const src = imageAddress(input, BASE);
      assert.ok(src, input);
      assert.equal(parseImagePattern(serializeImagePattern({ src, alt: 'x' }))?.src, src, input);
    }
    assert.equal(imageAddress('/up/a (1).png', BASE), 'https://host.test/up/a%20%281%29.png');
  });

  test('gives none for what a browser should not load', () => {
    for (const input of ['javascript:alert(1)', 'blob:https://x/1', 'file:///etc/passwd', '', '  ', null, undefined, 5, {}]) {
      assert.equal(imageAddress(input, BASE), null, String(input));
    }
  });
});

describe('image files', () => {
  test('with an uploader only the type can be refused', () => {
    const big = file('big.png', 'image/png', MAX_IMAGE_BYTES * 3);
    const { ir, rejected } = placeImageFiles([big, file('a.txt', 'text/plain')], (f) => `https://a.test/${f.name}`);
    assert.deepEqual(ir.map((b) => b.image.src), ['https://a.test/big.png']);
    assert.deepEqual(rejected.map((r) => [r.name, r.reason]), [['a.txt', 'type']]);
  });

  test('without one a big file is refused and an unreadable one reported, not thrown', async () => {
    const broken = { ...file('gone.png', 'image/png'), arrayBuffer: () => Promise.reject(new Error('gone')) };
    const { ir, rejected } = await readImageFiles([file('big.png', 'image/png', MAX_IMAGE_BYTES + 1), broken]);
    assert.equal(ir.length, 0);
    assert.deepEqual(rejected.map((r) => [r.name, r.reason]), [['big.png', 'size'], ['gone.png', 'read']]);
  });

  test('alt text is for a single file, whose name does otherwise', () => {
    assert.equal(altOf({ name: 'my.cat.png' }, ''), 'my.cat');
    assert.equal(altOf({ name: 'cat.png' }, 'A cat'), 'A cat');
    const two = [file('a.png', 'image/png'), file('b.png', 'image/png')];
    assert.deepEqual(placeImageFiles(two, () => 'https://a.test/x', { alt: 'x' }).ir.map((b) => b.image.alt), ['a', 'b']);
  });

  test('long alt text is not cut inside an emoji', () => {
    const alt = safeAlt('a'.repeat(199) + '\u{1f600}');
    assert.ok(alt.isWellFormed(), 'no half of a surrogate pair');
  });
});

describe('fileOfDataUrl', () => {
  test('gives the bytes back as a file', async () => {
    const f = fileOfDataUrl('data:image/png;base64,AAEC', 'dot');
    assert.deepEqual([f.name, f.type, f.size], ['dot.png', 'image/png', 3]);
    assert.deepEqual([...new Uint8Array(await f.arrayBuffer())], [0, 1, 2]);
  });

  test('takes every data: address an image in the document can have', () => {
    for (const type of ['png', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg+xml']) {
      const src = `data:image/${type};base64,AAEC`;
      assert.equal(Boolean(fileOfDataUrl(src, 'x')), Boolean(safeImageUrl(src)), type);
    }
  });
});
