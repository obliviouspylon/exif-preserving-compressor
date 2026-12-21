// Phase 2 O02: fail-closed format and metadata check of a candidate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sniffType, jpegMetadataSegments, pngChunkTypes, formatFailure } from '../../static/js/optimizer/format-check.js';

const fixture = name => {
  const b = readFileSync(new URL(`../fixtures/phase0/${name}`, import.meta.url));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};
const jpeg = fixture('jpeg_orient6_xmp_attr.jpg');
const png = fixture('png_rgba_gama.png');

// Removes the first JPEG segment with this marker.
function dropJpegSegment(buffer, marker) {
  const v = new DataView(buffer);
  let i = 2;
  while (v.getUint8(i + 1) !== marker) i += 2 + v.getUint16(i + 2);
  const len = 2 + v.getUint16(i + 2);
  const b = new Uint8Array(buffer);
  return new Uint8Array([...b.subarray(0, i), ...b.subarray(i + len)]).buffer;
}

// Removes the first PNG chunk of this type.
function dropPngChunk(buffer, type) {
  const v = new DataView(buffer);
  let i = 8;
  while (String.fromCharCode(...new Uint8Array(buffer, i + 4, 4)) !== type) i += 12 + v.getUint32(i);
  const len = 12 + v.getUint32(i);
  const b = new Uint8Array(buffer);
  return new Uint8Array([...b.subarray(0, i), ...b.subarray(i + len)]).buffer;
}

test('sniffType reads the signature', () => {
  assert.equal(sniffType(jpeg), 'image/jpeg');
  assert.equal(sniffType(png), 'image/png');
  assert.equal(sniffType(new Uint8Array([1, 2, 3]).buffer), null);
});

test('the fixtures carry the metadata the check looks for', () => {
  assert.ok(jpegMetadataSegments(jpeg).some(s => s.startsWith('e1:')), 'APP1 present');
  assert.ok(pngChunkTypes(png).includes('tEXt'));
});

test('an unchanged file passes', () => {
  assert.equal(formatFailure(jpeg, jpeg), null);
  assert.equal(formatFailure(png, png), null);
});

test('a missing JPEG metadata segment fails', () => {
  assert.match(formatFailure(jpeg, dropJpegSegment(jpeg, 0xe1)), /Metadata segment E1 .* missing/);
});

test('a missing PNG text chunk fails; a dropped gAMA does not', () => {
  assert.match(formatFailure(png, dropPngChunk(png, 'tEXt')), /tEXt missing/);
  assert.equal(formatFailure(png, dropPngChunk(png, 'gAMA')), null);
});

test('a format change fails', () => {
  assert.match(formatFailure(jpeg, png), /Output is image\/png, expected image\/jpeg/);
  assert.match(formatFailure(png, new Uint8Array(16).buffer), /not an image/);
});

test('PL02: a converted PNG is checked for its new format only', () => {
  const webp = fixture('real.webp');
  assert.equal(formatFailure(png, jpeg, 'image/jpeg'), null);
  assert.equal(formatFailure(png, webp, 'image/webp'), null);
  assert.match(formatFailure(png, jpeg, 'image/webp'), /expected image\/webp/);
  assert.match(formatFailure(jpeg, webp, 'image/webp'), /Only a PNG can be converted/);
  // Without a conversion the old rule holds.
  assert.match(formatFailure(png, jpeg), /expected image\/png/);
});
