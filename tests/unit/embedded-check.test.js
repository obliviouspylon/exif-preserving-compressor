// A07: the byte comparison of embedded metadata before a replacement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { embeddedDifference } from '../../static/js/immich/embedded-check.js';
import { readExtraData, attachExtraData } from '../../static/js/jpeg/extra-data.js';
import { swapSizeTags } from '../../static/js/jpeg/upright-tags.js';
import { exifSegment, xmpSizeSegment, withSegments } from '../helpers/exif-writer.js';
import { gainMapJpeg, ultraHdr } from '../helpers/ultra-hdr.js';
import { loadWorker, toArrayBuffer } from '../helpers/load-worker.js';

const fixture = (...p) => readFileSync(new URL(`../fixtures/${p.join('/')}`, import.meta.url));
const scene = fixture('viewer', 'scene.jpg');
const other = fixture('viewer', 'p3_scene.jpg'); // stands in for a new encode
const w = loadWorker();
const size = { width: 1280, height: 960 };
const thumb = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(300, 7), Buffer.from([0xff, 0xd9])]);
const diff = (a, b) => embeddedDifference(toArrayBuffer(a), toArrayBuffer(b));

// The worker's own steps around its encoder: the original's segments, with the
// orientation reset, on another picture.
async function compressed(original, { orientation = 1, stored = null } = {}) {
  const segments = w.extractJpegMetadata(toArrayBuffer(original));
  let found = false;
  for (const s of segments) if (s.marker === 0xe1 && w.resetOrientationInSegment(s.data)) found = true;
  if (found) {
    for (const s of segments) if (s.marker === 0xe1) w.resetXmpOrientationInSegment(s.data);
    swapSizeTags(segments, orientation, stored);
  }
  const main = Buffer.from(await w.injectJpegMetadata(toArrayBuffer(other), segments).arrayBuffer());
  const extra = readExtraData(original);
  return extra ? Buffer.from(attachExtraData(main, extra)) : main;
}
const flip = (buf, at) => {
  const out = Buffer.from(buf);
  out[at] ^= 0xff;
  return out;
};

test('a compressed photo keeps its metadata: plain, rotated, with a gain map, with odd orientation tags', async () => {
  const rotated = withSegments(scene, [exifSegment({ orientation: 6, ...size, thumbnail: thumb }), xmpSizeSegment(1280, 960)]);
  const hdr = ultraHdr(scene, gainMapJpeg(other), { preview: other, trailer: Buffer.from('trailer') });
  assert.equal(diff(scene, await compressed(scene)), null);
  assert.equal(diff(rotated, await compressed(rotated, { orientation: 6, stored: size })), null);
  assert.equal(diff(hdr, await compressed(hdr)), null);
  for (const name of ['jpeg_orient6_xmp_attr.jpg', 'jpeg_orient6_xmp_elem.jpg', 'jpeg_srgb_icc.jpg', 'jpeg_xmp_only_orient6.jpg']) {
    const photo = fixture('phase0', name);
    assert.equal(diff(photo, await compressed(photo, { orientation: 6 })), null, name);
  }
});

test('one changed byte of the same length is found, which a length check misses', async () => {
  const photo = withSegments(scene, [exifSegment({ orientation: 1, ...size, thumbnail: thumb }), xmpSizeSegment(1280, 960)]);
  const good = await compressed(photo);
  assert.equal(diff(photo, good), null);
  // Inside the EXIF thumbnail, which only a rotated photo may change.
  assert.match(diff(photo, flip(good, good.indexOf(thumb) + 100)), /EXIF block/);
  assert.match(diff(photo, flip(good, good.indexOf('http://ns.adobe.com/xap') + 40)), /XMP block/);
});

test('a size tag may differ only when the photo was rotated', async () => {
  const at = orientation => withSegments(scene, [exifSegment({ orientation, ...size })]);
  const swapped = withSegments(other, [exifSegment({ orientation: 1, width: 960, height: 1280 })]);
  assert.match(diff(at(1), swapped) ?? '', /./);
  const sideways = at(6);
  assert.equal(diff(sideways, await compressed(sideways, { orientation: 6, stored: size })), null);
});

test('a lost block, lost data after the picture and another format are found', async () => {
  const photo = withSegments(scene, [exifSegment({ orientation: 1, ...size }), xmpSizeSegment(1280, 960)]);
  const bare = await compressed(scene);
  assert.match(diff(photo, bare), /metadata blocks/);
  const trailer = Buffer.concat([scene, Buffer.from('motion photo video')]);
  assert.match(diff(trailer, await compressed(scene)), /after the picture/);
  assert.equal(diff(trailer, await compressed(trailer)), null);
  assert.match(diff(scene, fixture('viewer', 'alpha_scene.png')), /another format/);
});

test('PNG: the same metadata chunks pass, a changed or lost one does not', () => {
  const png = fixture('phase0', 'png_icc.png');
  assert.equal(diff(png, png), null);
  assert.match(diff(png, flip(png, png.indexOf('iCCP') + 12)), /iCCP/);
  assert.match(diff(png, fixture('viewer', 'alpha_scene.png')), /iCCP/);
});
