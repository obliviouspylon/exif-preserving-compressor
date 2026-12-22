// M06: the size tags and thumbnail of a rotated photo follow its pixels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { swapSizeTags, readThumbnail, writeThumbnail } from '../../static/js/jpeg/upright-tags.js';
import { exifSegment, xmpSizeSegment } from '../helpers/exif-writer.js';
import { toArrayBuffer } from '../helpers/load-worker.js';

const seg = buf => ({ marker: 0xe1, data: toArrayBuffer(Buffer.from(buf)) });
const bytesOf = s => Buffer.from(s.data);
const size = { width: 1280, height: 960 };
const thumb = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(300, 7), Buffer.from([0xff, 0xd9])]);

for (const le of [true, false]) {
  test(`width and height tags swap for a sideways photo, and nothing else changes, ${le ? 'little' : 'big'} endian`, () => {
    const s = seg(exifSegment({ orientation: 6, ...size, thumbnail: thumb, le }));
    swapSizeTags([s], 6, size);
    assert.ok(bytesOf(s).equals(exifSegment({ orientation: 6, width: 960, height: 1280, thumbnail: thumb, le })));
  });
}

test('XMP sizes swap and the segment keeps its length, also with different digit counts', () => {
  const s = seg(xmpSizeSegment(1280, 960));
  swapSizeTags([s], 8, size);
  assert.ok(bytesOf(s).equals(xmpSizeSegment(960, 1280)));
});

test('tags stay when the photo is upside down or mirrored, or the tags describe another size', () => {
  for (const [orientation, stored] of [[3, size], [2, size], [6, { width: 4000, height: 3000 }], [6, null]]) {
    const original = exifSegment({ orientation, ...size });
    const xmp = xmpSizeSegment(1280, 960);
    const segments = [seg(original), seg(xmp)];
    swapSizeTags(segments, orientation, stored);
    assert.ok(bytesOf(segments[0]).equals(original));
    assert.ok(bytesOf(segments[1]).equals(xmp));
  }
});

test('the thumbnail is replaced in place, with its length, size and orientation', () => {
  const s = seg(exifSegment({ orientation: 6, ...size, thumbnail: thumb, thumbnailOrientation: 6 }));
  const length = s.data.byteLength;
  const found = readThumbnail([s], 6);
  assert.ok(thumb.equals(found.bytes));
  assert.equal(writeThumbnail(found, Buffer.concat([thumb, thumb]), { width: 120, height: 160 }), false, 'too large');
  assert.ok(thumb.equals(readThumbnail([s], 6).bytes), 'and unchanged after that');
  const small = Buffer.concat([thumb.subarray(0, 100), Buffer.from([0xff, 0xd9])]);
  assert.equal(writeThumbnail(found, small, { width: 120, height: 160 }), true);
  assert.equal(s.data.byteLength, length);
  assert.ok(small.equals(readThumbnail([s], 1).bytes), 'its orientation is now 1');
});

test('a thumbnail with its own orientation, or none, is left alone', () => {
  assert.equal(readThumbnail([seg(exifSegment({ orientation: 6, ...size, thumbnail: thumb, thumbnailOrientation: 1 }))], 6), null);
  assert.equal(readThumbnail([seg(exifSegment({ orientation: 6, ...size }))], 6), null);
  assert.equal(readThumbnail([seg(Buffer.from([0xff, 0xe1, 0, 4, 1, 2]))], 6), null);
});
