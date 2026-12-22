// What a JPEG holds after its main image: copied into the compressed file,
// with the MPF index and the XMP sizes corrected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readExtraData, attachExtraData, replaceHeader, correctMainSize, uprightTransform } from '../../static/js/jpeg/extra-data.js';
import { gainMapJpeg, mpfImages, ultraHdr } from '../helpers/ultra-hdr.js';
import { loadWorker, toArrayBuffer } from '../helpers/load-worker.js';
import { xmpText } from '../helpers/image-meta.js';

const fixture = name => readFileSync(new URL(`../fixtures/viewer/${name}`, import.meta.url));
const photo = fixture('scene.jpg');
const small = fixture('p3_scene.jpg');
const gain = gainMapJpeg(small);
const trailer = Buffer.from('SEFH some phone data SEFT', 'latin1');
const w = loadWorker();

// What the worker does around its encoder: the original's header segments on
// a new main image, here a different JPEG so the sizes change.
async function newMain(original) {
  const blob = w.injectJpegMetadata(toArrayBuffer(small), w.extractJpegMetadata(toArrayBuffer(original)));
  return Buffer.from(await blob.arrayBuffer());
}
const imageAt = (buf, { start, size }) => buf.subarray(start, start + size);

for (const le of [true, false]) {
  test(`everything after the main image is copied and the index follows, ${le ? 'little' : 'big'} endian`, async () => {
    const original = ultraHdr(photo, gain, { le, preview: small, trailer });
    const extra = readExtraData(original);
    assert.equal(extra.images.length, 2);
    const main = await newMain(original);
    const out = Buffer.from(attachExtraData(main, extra));
    const mainEnd = mpfImages(original)[0].size;
    assert.ok(out.subarray(main.length).equals(original.subarray(mainEnd)), 'the same bytes, padding and trailer included');
    const images = mpfImages(out);
    assert.equal(images.length, 3);
    assert.equal(images[0].size, main.length);
    assert.ok(imageAt(out, images[1]).equals(small));
    assert.ok(imageAt(out, images[2]).equals(gain));
    assert.equal(xmpText(out), xmpText(original));
  });
}

test('images of another size move what follows and update their length in the XMP', async () => {
  const original = ultraHdr(photo, gain, { orientation: 6, preview: small, trailer });
  const extra = readExtraData(original);
  assert.equal(extra.orientation, 6);
  const [preview, map] = extra.images;
  const newPreview = Buffer.concat([small, Buffer.alloc(500)]);
  const newMap = Buffer.concat([gain, Buffer.alloc(200_000)]);
  const out = Buffer.from(attachExtraData(await newMain(original), extra, new Map([[preview, newPreview], [map, newMap]])));
  const images = mpfImages(out);
  assert.ok(imageAt(out, images[1]).equals(newPreview));
  assert.ok(imageAt(out, images[2]).equals(newMap));
  assert.match(xmpText(out), new RegExp(`GainMap"[^>]*Item:Length="${newMap.length}"`));
  assert.ok(out.subarray(-trailer.length).equals(trailer));
});

test('data without an index is copied too', async () => {
  const video = Buffer.from('....ftypmp42 a motion photo video', 'latin1');
  const original = Buffer.concat([photo, video]);
  const extra = readExtraData(original);
  assert.deepEqual(extra.images, []);
  const main = await newMain(original);
  assert.ok(Buffer.from(attachExtraData(main, extra)).equals(Buffer.concat([main, video])));
});

test('a gain map that is cut short is copied as it is and leaves the main image alone', async () => {
  const whole = ultraHdr(photo, gain);
  const original = whole.subarray(0, whole.length - 1000);
  const extra = readExtraData(original);
  assert.deepEqual(extra.images, [], 'not offered for turning');
  const main = await newMain(original);
  const out = Buffer.from(attachExtraData(main, extra));
  const mainEnd = mpfImages(original)[0].size;
  assert.ok(out.subarray(main.length).equals(original.subarray(mainEnd)));
  assert.equal(mpfImages(out)[1].start, main.length + 12, 'the index still points to its start');
});

test('metadata from another photo: its header, this picture, and an index that fits both', async () => {
  const original = ultraHdr(photo, gain, { preview: small, trailer });
  const extra = readExtraData(original);
  const a = Buffer.from(attachExtraData(await newMain(original), extra));
  // The reference: the same header with one more segment and another picture.
  const more = Buffer.concat([Buffer.from([0xff, 0xfe, 0, 102]), Buffer.alloc(100, 65)]);
  const withMore = Buffer.concat([original.subarray(0, 2), more, original.subarray(2)]);
  const out = Buffer.from(replaceHeader(a, withMore));
  assert.equal(out.length, a.length + more.length);
  assert.ok(out.subarray(2, 2 + more.length).equals(more));
  const [main, preview, map] = mpfImages(out);
  assert.equal(main.size, mpfImages(a)[0].size + more.length);
  assert.ok(imageAt(out, preview).equals(small));
  assert.ok(imageAt(out, map).equals(gain));
  assert.ok(out.subarray(main.size).equals(a.subarray(mpfImages(a)[0].size)));
  assert.ok(Buffer.from(replaceHeader(a, a)).equals(a), 'its own header changes nothing');
});

test('the main image size is corrected after a write that left it at the old value', () => {
  const source = ultraHdr(photo, gain, { trailer });
  const size = mpfImages(source)[0].size;
  const more = Buffer.concat([Buffer.from([0xff, 0xfe, 0, 102]), Buffer.alloc(100, 65)]);
  const written = Buffer.concat([source.subarray(0, 2), more, source.subarray(2)]);
  assert.equal(correctMainSize(source, written), true);
  assert.equal(mpfImages(written)[0].size, size + more.length);
  assert.equal(correctMainSize(source, written), false, 'a size that was already updated stays');
  assert.equal(correctMainSize(photo, Buffer.from(photo)), false);
});

test('files with nothing after the main image give null', () => {
  assert.equal(readExtraData(photo), null);
  assert.equal(readExtraData(photo.subarray(0, photo.length - 100)), null, 'a main image cut short');
  assert.equal(readExtraData(Buffer.alloc(0)), null);
  assert.equal(readExtraData(readFileSync(new URL('../fixtures/phase0/png_icc.png', import.meta.url))), null);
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
