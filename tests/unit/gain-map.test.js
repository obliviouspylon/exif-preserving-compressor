// Ultra HDR gain maps: found in the original, put after the new main image,
// with the MPF index and the XMP size corrected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readGainMap, attachGainMap, uprightTransform } from '../../static/js/jpeg/gain-map.js';
import { gainMapJpeg, mpfImages, ultraHdr } from '../helpers/ultra-hdr.js';
import { loadWorker, toArrayBuffer } from '../helpers/load-worker.js';
import { xmpText } from '../helpers/image-meta.js';

const fixture = name => readFileSync(new URL(`../fixtures/viewer/${name}`, import.meta.url));
const photo = fixture('scene.jpg');
const small = fixture('p3_scene.jpg');
const gain = gainMapJpeg(small);
const w = loadWorker();

// What the worker does around its encoder: the original's header segments on
// a new main image, here a different JPEG so the sizes change.
async function newMain(original) {
  const blob = w.injectJpegMetadata(toArrayBuffer(small), w.extractJpegMetadata(toArrayBuffer(original)));
  return Buffer.from(await blob.arrayBuffer());
}

for (const le of [true, false]) {
  test(`the gain map is copied byte for byte and the index points to it, ${le ? 'little' : 'big'} endian`, async () => {
    const original = ultraHdr(photo, gain, { le, trailer: Buffer.from('trailer') });
    const found = readGainMap(original);
    assert.ok(gain.equals(found.bytes));
    assert.equal(found.orientation, 1);
    const main = await newMain(original);
    const out = Buffer.from(attachGainMap(main, found.bytes, found.index));
    const [first, second] = mpfImages(out);
    assert.equal(first.size, second.start, 'the gain map follows the main image directly');
    assert.equal(first.size + second.size, out.length);
    assert.ok(out.subarray(second.start).equals(gain));
    assert.match(xmpText(out), new RegExp(`GainMap"[^>]*Item:Length="${gain.length}"`));
    assert.match(xmpText(out), /Primary"[^>]*Item:Padding="0"/);
    assert.ok(gain.equals(readGainMap(out).bytes), 'and it can be read again');
  });
}

test('a gain map of another size updates its length in the XMP', async () => {
  const original = ultraHdr(photo, gain, { orientation: 6 });
  const found = readGainMap(original);
  assert.equal(found.orientation, 6);
  const bigger = Buffer.concat([gain, Buffer.alloc(200_000)]);
  const out = Buffer.from(attachGainMap(await newMain(original), bigger, found.index));
  assert.match(xmpText(out), new RegExp(`Item:Length="${bigger.length}"`));
  const [first, second] = mpfImages(out);
  assert.equal(first.size, second.start);
  assert.equal(second.size, bigger.length);
});

test('an image that is not carried over leaves the index', async () => {
  const original = ultraHdr(photo, gain, { preview: small });
  assert.equal(mpfImages(original).length, 3);
  const found = readGainMap(original);
  assert.equal(found.index, 2);
  const out = Buffer.from(attachGainMap(await newMain(original), found.bytes, found.index));
  const images = mpfImages(out);
  assert.equal(images.length, 2);
  assert.ok(out.subarray(images[1].start, images[1].start + images[1].size).equals(gain));
});

test('photos without a readable gain map give null', () => {
  assert.equal(readGainMap(photo), null, 'an ordinary JPEG');
  assert.equal(readGainMap(ultraHdr(photo, small)), null, 'an extra image that is not a gain map');
  const original = ultraHdr(photo, gain);
  assert.equal(readGainMap(original.subarray(0, original.length - 10)), null, 'a file cut short');
  assert.equal(readGainMap(Buffer.alloc(0)), null);
  assert.equal(readGainMap(readFileSync(new URL('../fixtures/phase0/png_icc.png', import.meta.url))), null);
});

test('the upright transform keeps the picture on the canvas for every orientation', () => {
  for (let o = 1; o <= 8; o++) {
    const { matrix: [a, b, c, d, e, f], width, height } = uprightTransform(o, 40, 30);
    assert.deepEqual([width, height], o >= 5 ? [30, 40] : [40, 30]);
    const corners = [[0, 0], [40, 0], [0, 30], [40, 30]].map(([x, y]) => [a * x + c * y + e, b * x + d * y + f]);
    assert.deepEqual([Math.min(...corners.map(p => p[0])), Math.max(...corners.map(p => p[0]))], [0, width], `orientation ${o}`);
    assert.deepEqual([Math.min(...corners.map(p => p[1])), Math.max(...corners.map(p => p[1]))], [0, height], `orientation ${o}`);
  }
});
