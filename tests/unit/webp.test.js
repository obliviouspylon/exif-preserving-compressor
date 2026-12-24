// WebP files: the container, what a recompressed file must keep, and a WebP
// from Immich through the checks before a replacement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ANIMATED_REASON, isWebp, pictureOnly, readChunks, readInfo, recompressed, webpDifference, withChunks } from '../../static/js/webp/container.js';
import { formatFailure } from '../../static/js/optimizer/format-check.js';
import { embeddedDifference } from '../../static/js/immich/embedded-check.js';
import { summarize } from '../../static/js/immich/gallery-model.js';

const WEBP = new Uint8Array(readFileSync(new URL('../fixtures/phase0/real.webp', import.meta.url)));
const bytes = text => Uint8Array.from(Buffer.from(text, 'latin1'));
const META = [['ICCP', 'profile'], ['EXIF', 'MM\0*exif'], ['XMP ', '<xmp/>'], ['MINE', 'unknown chunk']].map(([fourcc, data]) => ({ fourcc, data: bytes(data) }));
const join = (...parts) => new Uint8Array(Buffer.concat(parts));
const RICH = withChunks(WEBP, META);
// Another picture: the same one with a changed last byte.
const encoded = WEBP.slice();
encoded[encoded.length - 3] ^= 1;

test('metadata goes around the picture in the order the format needs', () => {
  assert.deepEqual(readChunks(RICH).map(c => c.fourcc), ['VP8X', 'ICCP', 'VP8 ', 'EXIF', 'XMP ', 'MINE']);
  assert.equal(readChunks(RICH)[0].data[0], 0x20 | 0x08 | 0x04);
  assert.deepEqual(readInfo(RICH), { width: 32, height: 32, alpha: false, animated: false, lossless: false });
  assert.deepEqual(readInfo(WEBP), readInfo(RICH));
  assert.equal(new DataView(RICH.buffer).getUint32(4, true), RICH.length - 8);
  assert.deepEqual(readChunks(pictureOnly(RICH)).map(c => c.fourcc), ['VP8X', 'VP8 ']);
  assert.deepEqual(pictureOnly(WEBP), WEBP);
});

test('a recompressed WebP keeps everything but the picture', () => {
  const original = join(RICH, bytes('after the end'));
  const out = recompressed(encoded, original);
  assert.equal(webpDifference(original, out), null);
  assert.ok(!Buffer.from(out).equals(Buffer.from(original)));
  assert.equal(formatFailure(original.buffer, out.buffer), null);
  assert.equal(embeddedDifference(original.buffer, out.buffer), null);
  assert.match(webpDifference(original, RICH), /after the picture/);
  for (const [i, { fourcc }] of META.entries()) {
    const without = join(withChunks(encoded, META.filter((_, k) => k !== i)), bytes('after the end'));
    assert.match(webpDifference(original, without), new RegExp(`${fourcc.trim()} block`));
    assert.match(formatFailure(original.buffer, without.buffer), new RegExp(fourcc.trim()));
  }
  const wider = original.slice();
  wider[24]++;
  assert.match(webpDifference(original, wider), /33 × 32/);
});

test('animated, lossless and damaged files are recognised', () => {
  assert.equal(readInfo(withChunks(WEBP, [{ fourcc: 'ANIM', data: new Uint8Array(6) }])).animated, true);
  assert.match(ANIMATED_REASON, /first frame/);
  // 5 x 3 pixels with transparency: 14 bits each for the size less one.
  const head = new Uint8Array(6);
  head[0] = 0x2f;
  new DataView(head.buffer).setUint32(1, 4 | (2 << 14) | (1 << 28), true);
  const lossless = join(bytes('RIFF'), new Uint8Array([18, 0, 0, 0]), bytes('WEBPVP8L'), new Uint8Array([6, 0, 0, 0]), head);
  assert.deepEqual(readInfo(lossless), { width: 5, height: 3, alpha: true, animated: false, lossless: true });
  assert.throws(() => readChunks(WEBP.slice(0, 200)), /cut off/);
  assert.match(webpDifference(WEBP, WEBP.slice(0, 200)), /cut off/);
  assert.equal(isWebp(bytes('RIFF1234WAVE')), false);
  assert.match(formatFailure(WEBP.buffer, new Uint8Array(20).buffer), /not an image/);
});

test('the gallery offers WebP photos', () => {
  const item = summarize({ id: 'x', type: 'IMAGE', originalMimeType: 'image/webp', originalFileName: 'a.webp', ownerId: 'me', visibility: 'timeline', exifInfo: {} }, 'me');
  assert.deepEqual([item.supported, item.protection], [true, []]);
});
