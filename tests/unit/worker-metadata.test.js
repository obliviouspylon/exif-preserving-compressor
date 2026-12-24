// Phase 0 regression tests for the worker's metadata functions, run in Node.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadWorker, toArrayBuffer } from '../helpers/load-worker.js';
import { exifOrientation, xmpOrientation, exifIfd0 } from '../helpers/image-meta.js';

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
  assert.equal(w.sniffImageType(toArrayBuffer(fixture('webp_renamed.jpg'))), 'image/webp');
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

test('extractPngMetadataChunks lists the colour and text chunks', () => {
  const chunks = w.extractPngMetadataChunks(toArrayBuffer(fixture('png_rgba_gama.png')));
  assert.deepEqual([...chunks.map(c => c.type)], ['gAMA', 'tEXt']);
});

test('extractPngInfo reads bit depth and colour type', () => {
  const info = w.extractPngInfo(toArrayBuffer(fixture('png_rgba_gama.png')));
  assert.equal(info.bitDepth, 8);
  assert.equal(info.colorType, 6);
  assert.equal(info.animated, false);
});

test('readImageDimensions reads JPEG SOF and PNG IHDR without decoding', () => {
  const viewer = name => toArrayBuffer(readFileSync(new URL(`../fixtures/viewer/${name}`, import.meta.url)));
  assert.deepEqual({ ...w.readImageDimensions(viewer('scene.jpg'), 'image/jpeg') }, { width: 960, height: 640 });
  assert.deepEqual({ ...w.readImageDimensions(viewer('p3_scene.jpg'), 'image/jpeg') }, { width: 320, height: 200 });
  assert.deepEqual({ ...w.readImageDimensions(viewer('alpha_scene.png'), 'image/png') }, { width: 480, height: 320 });
});
