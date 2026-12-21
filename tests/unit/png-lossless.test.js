// Lossless PNG optimization with the vendored oxipng build: metadata byte for
// byte, ICC profile rules, and a pixel-for-pixel check at full bit depth.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { readPng } from '../helpers/png.js';
import {
  readChunks, readHeader, unsupportedReason, rebuildPng, decodePng, pixelReader,
  pixelDifference, optimisePngLossless,
} from '../../static/js/png/lossless.js';

const oxipng = await import('../../static/vendor/oxipng/squoosh_oxipng.js');
oxipng.initSync(readFileSync(new URL('../../static/vendor/oxipng/squoosh_oxipng_bg.wasm', import.meta.url)));
const encode = (bytes, level) => oxipng.optimise(bytes, level, false, false);

const fixturePath = name => new URL(`../fixtures/phase0/${name}`, import.meta.url);
const fixture = name => new Uint8Array(readFileSync(fixturePath(name)));

// ---- a small PNG writer for test images ----
const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(b) {
  let c = -1;
  for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length);
  b.write(type, 4, 'latin1');
  Buffer.from(data).copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
  return b;
}
// rows: one Buffer of raw samples per row, written with filter 0.
function makePng(width, height, colorType, bitDepth, rows, { before = [], after = [] } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  const raw = Buffer.concat(rows.map(r => Buffer.concat([Buffer.from([0]), r])));
  return new Uint8Array(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), ...before,
    chunk('IDAT', deflateSync(raw, { level: 1 })), ...after, chunk('IEND', Buffer.alloc(0)),
  ]));
}
const rowsOf = (w, h, fn) => Array.from({ length: h }, (_, y) => Buffer.from(Array.from({ length: w }, (_, x) => fn(x, y)).flat()));
const chunkBytes = (bytes, type) => readChunks(bytes).filter(c => c.type === type).map(c => Buffer.from(bytes.subarray(c.start, c.end)));
const iccChunk = chunkBytes(fixture('png_icc.png'), 'iCCP')[0];
const W = 64, H = 64;

test('png_icc.png gets smaller and keeps its iCCP chunk byte for byte', async () => {
  const original = fixture('png_icc.png');
  const out = await optimisePngLossless(original, { encode });
  assert.ok(out.length < original.length, `${out.length} < ${original.length}`);
  assert.deepEqual(chunkBytes(out, 'iCCP'), chunkBytes(original, 'iCCP'));
  // oxipng on its own recompresses the profile; the rebuild undoes that.
  assert.notDeepEqual(chunkBytes(encode(original, 2), 'iCCP'), chunkBytes(original, 'iCCP'));
});

test('an opaque RGBA PNG loses its alpha channel and keeps gAMA and tEXt byte for byte', async () => {
  const original = fixture('png_rgba_gama.png');
  const out = await optimisePngLossless(original, { encode });
  assert.equal(readHeader(original).colorType, 6);
  assert.equal(readHeader(out).colorType, 2);
  for (const t of ['gAMA', 'tEXt']) assert.deepEqual(chunkBytes(out, t), chunkBytes(original, t), t);
  // The decoder agrees with the independent test decoder.
  const ref = readPng(fixturePath('png_rgba_gama.png'));
  const img = await decodePng(out);
  const read = pixelReader(img);
  const px = new Uint32Array(4);
  for (let i = 0; i < img.width * img.height; i++) {
    read(i, px);
    for (let c = 0; c < 4; c++) assert.equal(px[c], ref.data[i * 4 + c] * 257);
  }
});

test('chunks keep their place before and after the image data', async () => {
  const text = chunk('tEXt', Buffer.from('Comment\0after the pixels', 'latin1'));
  const time = chunk('tIME', Buffer.from([7, 234, 12, 21, 12, 0, 0]));
  const phys = chunk('pHYs', Buffer.from([0, 0, 11, 19, 0, 0, 11, 19, 1]));
  const original = makePng(W, H, 2, 8, rowsOf(W, H, (x, y) => [x * 4, y * 4, 9]), { before: [phys], after: [text, time] });
  const out = await optimisePngLossless(original, { encode });
  const types = readChunks(out).map(c => c.type);
  assert.deepEqual(types, ['IHDR', 'pHYs', 'IDAT', 'tEXt', 'tIME', 'IEND']);
  for (const t of ['pHYs', 'tEXt', 'tIME']) assert.deepEqual(chunkBytes(out, t), chunkBytes(original, t), t);
});

test('a few colours become a palette, which an RGB profile allows', async () => {
  const original = makePng(W, H, 2, 8, rowsOf(W, H, (x, y) => [(x % 3) * 100, (y % 2) * 200, 50]), { before: [iccChunk] });
  const out = await optimisePngLossless(original, { encode });
  assert.equal(readHeader(out).colorType, 3);
  assert.deepEqual(chunkBytes(out, 'iCCP'), [iccChunk]);
  assert.equal(readChunks(out).findIndex(c => c.type === 'iCCP') < readChunks(out).findIndex(c => c.type === 'PLTE'), true);
});

test('a grey image with an RGB colour profile is refused, not turned into greyscale', async () => {
  const original = makePng(W, H, 2, 8, rowsOf(W, H, x => [x * 4, x * 4, x * 4]), { before: [iccChunk] });
  await assert.rejects(optimisePngLossless(original, { encode }), /greyscale, which its RGB colour profile cannot describe/);
  // Without a profile, greyscale is fine.
  const plain = makePng(W, H, 2, 8, rowsOf(W, H, x => [x * 4, x * 4, x * 4]));
  const out = await optimisePngLossless(plain, { encode });
  assert.equal(readHeader(out).colorType, 0);
});

test('16-bit samples stay 16-bit and match exactly', async () => {
  const rows = Array.from({ length: H }, (_, y) => {
    const b = Buffer.alloc(W * 6);
    for (let x = 0; x < W; x++) { b.writeUInt16BE(x * 1000 + 1, x * 6); b.writeUInt16BE(y * 1000, x * 6 + 2); b.writeUInt16BE(7, x * 6 + 4); }
    return b;
  });
  const original = makePng(W, H, 2, 16, rows);
  const out = await optimisePngLossless(original, { encode });
  assert.equal(readHeader(out).bitDepth, 16);
  const img = await decodePng(out);
  assert.equal(img.samples[0], 1);
  assert.equal(img.samples[3 * 5], 5001);
});

test('colours under fully transparent pixels are kept', async () => {
  const original = makePng(W, H, 6, 8, rowsOf(W, H, (x, y) => [x * 3, y * 3, (x + y) & 255, x < 10 ? 0 : 255]));
  const out = await optimisePngLossless(original, { encode });
  const img = await decodePng(out);
  const px = new Uint32Array(4);
  pixelReader(img)(5, px); // x = 5, transparent
  assert.deepEqual([...px], [15 * 257, 0, 5 * 257, 0]);
});

test('an interlaced original decodes to the same pixels as the plain output', async () => {
  const plain = fixture('png_icc.png');
  const interlaced = oxipng.optimise(plain, 2, true, false);
  assert.equal(readHeader(interlaced).interlace, 1);
  assert.equal(pixelDifference(await decodePng(plain), await decodePng(interlaced)), null);
  const out = await optimisePngLossless(interlaced, { encode });
  assert.equal(readHeader(out).interlace, 0);
});

test('low bit depths decode to the right values', async () => {
  // 1-bit greyscale: 10110000 → 1, 0, 1, 1.
  const one = await decodePng(makePng(4, 1, 0, 1, [Buffer.from([0b10110000])]));
  assert.deepEqual([...one.samples], [1, 0, 1, 1]);
  const px = new Uint32Array(4);
  pixelReader(one)(0, px);
  assert.deepEqual([...px], [65535, 65535, 65535, 65535]);
  // 4-bit greyscale 0xF3 → 15, 3, and 15 scales to 65535 like 8-bit 255.
  const four = await decodePng(makePng(2, 1, 0, 4, [Buffer.from([0xf3])]));
  assert.deepEqual([...four.samples], [15, 3]);
  pixelReader(four)(1, px);
  assert.equal(px[0], 3 * 4369);
  assert.equal(3 * 4369, 51 * 257); // 4-bit 3 is 8-bit 51
});

test('a changed pixel is caught', async () => {
  const original = fixture('png_rgba_gama.png');
  const tamper = () => {
    const ref = readPng(fixturePath('png_rgba_gama.png'));
    const rows = rowsOf(ref.width, ref.height, (x, y) => {
      const i = (y * ref.width + x) * 4;
      return [ref.data[i] ^ (x === 3 && y === 2 ? 1 : 0), ref.data[i + 1], ref.data[i + 2], ref.data[i + 3]];
    });
    return makePng(ref.width, ref.height, 6, 8, rows);
  };
  await assert.rejects(optimisePngLossless(original, { encode: tamper }), /does not match the original: pixel 3,2 differs/);
});

test('animated PNGs and unsafe unknown chunks are left as they are', async () => {
  const actl = chunk('acTL', Buffer.alloc(8));
  const animated = makePng(4, 4, 2, 8, rowsOf(4, 4, () => [1, 2, 3]), { before: [actl] });
  await assert.rejects(optimisePngLossless(animated, { encode }), /Animated PNG/);
  const unsafe = makePng(4, 4, 2, 8, rowsOf(4, 4, () => [1, 2, 3]), { before: [chunk('prVT', Buffer.from([1]))] });
  assert.match(unsupportedReason(readChunks(unsafe)), /prVT must not be copied/);
  // A safe-to-copy private chunk is kept byte for byte.
  const safe = makePng(W, H, 2, 8, rowsOf(W, H, (x, y) => [x, y, 1]), { before: [chunk('prVt', Buffer.from([1, 2]))] });
  const out = await optimisePngLossless(safe, { encode });
  assert.deepEqual(chunkBytes(out, 'prVt'), chunkBytes(safe, 'prVt'));
});

test('rebuildPng refuses an encoder output with no image data', () => {
  const original = fixture('png_icc.png');
  const noIdat = new Uint8Array(Buffer.concat([Buffer.from(original.subarray(0, 33)), chunk('IEND', Buffer.alloc(0))]));
  assert.throws(() => rebuildPng(original, noIdat), /no IDAT/);
});
