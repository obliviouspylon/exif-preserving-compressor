// Phase 0 regression tests for the worker's metadata functions, run in Node.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadWorker, toArrayBuffer } from '../helpers/load-worker.js';
import { exifOrientation, xmpOrientation, exifIfd0, pngChunks } from '../helpers/image-meta.js';

const w = loadWorker();
const fixture = name => readFileSync(new URL(`../fixtures/phase0/${name}`, import.meta.url));

// Runs the same metadata steps compressImage uses on the segments only.
function resetSegments(buf) {
  const segments = w.extractJpegMetadata(toArrayBuffer(buf));
  let exifHadOrientation = false;
  for (const seg of segments) {
    if (seg.marker === 0xe1 && w.resetOrientationInSegment(seg.data)) exifHadOrientation = true;
  }
  if (exifHadOrientation) {
    for (const seg of segments) {
      if (seg.marker === 0xe1) w.resetXmpOrientationInSegment(seg.data);
    }
  }
  return segments;
}

async function rebuild(buf, segments) {
  const blob = w.injectJpegMetadata(toArrayBuffer(buf), segments);
  return Buffer.from(await blob.arrayBuffer());
}

test('sniffImageType reads the file signature, not the name', () => {
  assert.equal(w.sniffImageType(toArrayBuffer(fixture('jpeg_srgb_icc.jpg'))), 'image/jpeg');
  assert.equal(w.sniffImageType(toArrayBuffer(fixture('png_icc.png'))), 'image/png');
  assert.equal(w.sniffImageType(toArrayBuffer(fixture('webp_renamed.jpg'))), null);
});

test('extractJpegMetadata keeps APP and COM segments byte for byte', () => {
  const buf = fixture('jpeg_srgb_icc.jpg');
  const segments = w.extractJpegMetadata(toArrayBuffer(buf));
  const markers = segments.map(s => s.marker);
  assert.ok(markers.includes(0xe1), 'APP1 Exif present');
  assert.ok(markers.includes(0xe2), 'APP2 ICC present');
  for (const seg of segments) {
    const bytes = Buffer.from(seg.data);
    assert.ok(buf.includes(bytes), `segment 0x${seg.marker.toString(16)} copied unchanged`);
  }
});

test('EXIF orientation 6 resets to 1 together with XMP attribute form', async () => {
  const buf = fixture('jpeg_orient6_xmp_attr.jpg');
  assert.equal(exifOrientation(buf), 6);
  assert.equal(xmpOrientation(buf), 6);
  const out = await rebuild(buf, resetSegments(buf));
  assert.equal(exifOrientation(out), 1);
  assert.equal(xmpOrientation(out), 1);
  assert.equal(exifIfd0(out).get(0x010f), 'FixtureCam', 'other EXIF tags unchanged');
});

test('EXIF orientation 6 resets to 1 together with XMP element form', async () => {
  const buf = fixture('jpeg_orient6_xmp_elem.jpg');
  const out = await rebuild(buf, resetSegments(buf));
  assert.equal(exifOrientation(out), 1);
  assert.equal(xmpOrientation(out), 1);
});

test('XMP orientation stays when EXIF has no orientation tag', async () => {
  const buf = fixture('jpeg_xmp_only_orient6.jpg');
  assert.equal(exifOrientation(buf), null);
  const out = await rebuild(buf, resetSegments(buf));
  assert.equal(xmpOrientation(out), 6);
});

test('injectPngMetadataChunks keeps colour and text chunks after IHDR', async () => {
  const original = fixture('png_rgba_gama.png');
  const chunks = w.extractPngMetadataChunks(toArrayBuffer(original));
  assert.deepEqual([...chunks.map(c => c.type)], ['gAMA', 'tEXt']);

  // Encoder output stand-in: the original without its metadata, plus an
  // encoder sRGB chunk that conflicts with the original gAMA.
  const parts = pngChunks(original);
  const keep = parts.filter(c => !['gAMA', 'tEXt'].includes(c.type));
  const encode = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  };
  const encoder = Buffer.concat([
    original.subarray(0, 8),
    encode('IHDR', keep[0].data),
    encode('sRGB', Buffer.from([0])),
    ...keep.slice(1).map(c => encode(c.type, c.data)),
  ]);

  const out = Buffer.from(await w.injectPngMetadataChunks(toArrayBuffer(encoder), chunks).arrayBuffer());
  const types = pngChunks(out).map(c => c.type);
  assert.equal(types[0], 'IHDR');
  assert.deepEqual(types.slice(1, 3), ['gAMA', 'tEXt']);
  assert.ok(!types.includes('sRGB'), 'conflicting encoder sRGB chunk dropped');
  assert.equal(types.at(-1), 'IEND');
});

test('extractPngInfo reads bit depth and colour type', () => {
  const info = w.extractPngInfo(toArrayBuffer(fixture('png_rgba_gama.png')));
  assert.equal(info.bitDepth, 8);
  assert.equal(info.colorType, 6);
});

test('readImageDimensions reads JPEG SOF and PNG IHDR without decoding', () => {
  const viewer = name => toArrayBuffer(readFileSync(new URL(`../fixtures/viewer/${name}`, import.meta.url)));
  assert.deepEqual({ ...w.readImageDimensions(viewer('scene.jpg'), 'image/jpeg') }, { width: 960, height: 640 });
  assert.deepEqual({ ...w.readImageDimensions(viewer('p3_scene.jpg'), 'image/jpeg') }, { width: 320, height: 200 });
  assert.deepEqual({ ...w.readImageDimensions(viewer('alpha_scene.png'), 'image/png') }, { width: 480, height: 320 });
});
