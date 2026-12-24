// PL02a: PNG metadata mapped into JPEG and WebP, and read back. The encoded
// JPEG and WebP inputs are real fixture files standing in for the browser's
// encoder output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { chunk, makePng, rowsOf } from '../helpers/png-writer.js';
import { jpegSegments, exifIfd0, xmpText, jpegSize } from '../helpers/image-meta.js';
import { readChunks } from '../../static/js/png/lossless.js';
import {
  readPngMetadata, planConversion, buildJpeg, buildWebp, convertedFailure, convertedName, jfifDensity,
} from '../../static/js/png/convert.js';

const file = path => new Uint8Array(readFileSync(new URL(`../fixtures/${path}`, import.meta.url)));
const SCENE = file('viewer/scene.jpg');
const WEBP = file('phase0/real.webp');
const ICC_PNG = file('phase0/png_icc.png');

// A big-endian TIFF with one IFD0 entry, Orientation.
function tiff(orientation = 1) {
  const b = Buffer.alloc(26);
  b.write('MM', 0, 'latin1');
  b.writeUInt16BE(42, 2);
  b.writeUInt32BE(8, 4);
  b.writeUInt16BE(1, 8);
  b.writeUInt16BE(0x0112, 10);
  b.writeUInt16BE(3, 12);
  b.writeUInt32BE(1, 14);
  b.writeUInt16BE(orientation, 18);
  b.writeUInt32BE(0, 22);
  return b;
}

function itxt(keyword, text, compressed = false) {
  const body = compressed ? deflateSync(Buffer.from(text, 'utf8')) : Buffer.from(text, 'utf8');
  return chunk('iTXt', Buffer.concat([Buffer.from(`${keyword}\0`, 'latin1'), Buffer.from([compressed ? 1 : 0, 0]), Buffer.from('\0\0'), body]));
}

const XMP = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF/></x:xmpmeta>';
const iccpOf = png => {
  const c = readChunks(png).find(x => x.type === 'iCCP');
  return Buffer.from(png.subarray(c.start, c.end));
};
const iccp = (name, profile) => chunk('iCCP', Buffer.concat([Buffer.from(`${name}\0\0`, 'latin1'), deflateSync(profile)]));
const opaque = (w = 8, h = 8) => rowsOf(w, h, (x, y) => [x * 20, y * 20, 7]);

async function richPng() {
  return makePng(8, 8, 2, 8, opaque(), {
    before: [
      iccpOf(ICC_PNG),
      chunk('pHYs', Buffer.from([0, 0, 0x0b, 0x13, 0, 0, 0x0b, 0x13, 1])), // 2835 px/m = 72 dpi
      chunk('eXIf', tiff(1)),
      itxt('XML:com.adobe.xmp', XMP),
    ],
    after: [
      chunk('tEXt', Buffer.from('Comment\0made in a test', 'latin1')),
      itxt('Description', 'not XMP', true),
      chunk('tIME', Buffer.from([7, 234, 12, 21, 12, 0, 0])),
    ],
  });
}

// Meta for building with a fixture encoder output of another size.
const sized = (meta, { width, height }) => ({ ...meta, width, height });

test('reads EXIF, XMP, ICC, density and lists text chunks by keyword', async () => {
  const meta = await readPngMetadata(await richPng());
  assert.deepEqual(Buffer.from(meta.exif), tiff(1));
  assert.equal(Buffer.from(meta.xmp).toString('utf8'), XMP);
  assert.ok(meta.icc.length > 100);
  assert.equal(meta.iccSpace, 'RGB ');
  assert.deepEqual(meta.phys, { x: 2835, y: 2835, unit: 1 });
  assert.deepEqual(meta.texts, [{ type: 'tEXt', keyword: 'Comment', text: 'made in a test' }, { type: 'iTXt', keyword: 'Description', text: 'not XMP' }]);
  assert.deepEqual(meta.other, ['tIME']);
  assert.equal(meta.hasTransparency, false);

  const plan = planConversion(meta, 'image/jpeg');
  assert.equal(plan.refused, null);
  assert.equal(plan.needsBackground, false);
  assert.deepEqual(plan.keeps, ['EXIF', 'XMP', 'Text "Comment" in the XMP', 'Text "Description" in the XMP', `ICC profile "${meta.iccName}"`, 'Pixel density, as JFIF density']);
  assert.ok(plan.loses.some(l => l.includes('tIME')));
});

test('JPEG: every mapped block reads back the same as in the PNG', async () => {
  const meta = sized(await readPngMetadata(await richPng()), jpegSize(SCENE));
  const out = buildJpeg(SCENE, meta);
  assert.equal(convertedFailure(meta, out, 'image/jpeg'), null);

  // An independent reader agrees.
  const segs = jpegSegments(out);
  assert.equal(segs[0].marker, 0xe0);
  assert.equal(segs[0].data.toString('latin1', 0, 5), 'JFIF\0');
  assert.deepEqual([segs[0].data[7], segs[0].data.readUInt16BE(8), segs[0].data.readUInt16BE(10)], [2, 28, 28]);
  assert.equal(exifIfd0(out).get(0x0112), 1);
  assert.match(xmpText(out), /made in a test.*not XMP/s);
  const icc = Buffer.concat(segs.filter(s => s.marker === 0xe2).map(s => s.data.subarray(14)));
  assert.deepEqual(icc, Buffer.from(meta.icc));
  // The encoder's own EXIF (scene.jpg has one) is replaced, not kept twice.
  assert.equal(segs.filter(s => s.marker === 0xe1).length, 2);
  assert.deepEqual(jpegSize(out), jpegSize(SCENE));
});

test('a large ICC profile is split across APP2 segments and joined again', async () => {
  const profile = Buffer.alloc(150000, 3);
  profile.write('RGB ', 16, 'latin1');
  const png = makePng(8, 8, 2, 8, opaque(), { before: [iccp('big', profile)] });
  const meta = sized(await readPngMetadata(png), jpegSize(SCENE));
  const out = buildJpeg(SCENE, meta);
  const parts = jpegSegments(out).filter(s => s.marker === 0xe2);
  assert.equal(parts.length, 3);
  assert.deepEqual(parts.map(p => [p.data[12], p.data[13]]), [[1, 3], [2, 3], [3, 3]]);
  assert.equal(convertedFailure(meta, out, 'image/jpeg'), null);
});

test('WebP: VP8X container with ICCP, EXIF and XMP chunks in order', async () => {
  const png = await richPng();
  const meta = await readPngMetadata(png);
  const plan = planConversion(meta, 'image/webp');
  assert.ok(plan.loses.some(l => l.startsWith('Pixel density (pHYs): WebP has no field')));
  assert.ok(!plan.keeps.some(k => k.startsWith('Pixel density')));

  const enc = Buffer.from(WEBP);
  const width = (enc.readUInt16LE(26) & 0x3fff), height = (enc.readUInt16LE(28) & 0x3fff);
  const m = sized(meta, { width, height });
  const out = Buffer.from(buildWebp(WEBP, m));
  assert.equal(out.toString('latin1', 0, 4), 'RIFF');
  assert.equal(out.readUInt32LE(4), out.length - 8);
  const order = [];
  for (let i = 12; i < out.length;) {
    const size = out.readUInt32LE(i + 4);
    order.push(out.toString('latin1', i, i + 4));
    i += 8 + size + (size & 1);
  }
  assert.deepEqual(order, ['VP8X', 'ICCP', 'VP8 ', 'EXIF', 'XMP ']);
  assert.equal(out[20], 0x20 | 0x08 | 0x04);
  assert.equal(out.readUIntLE(24, 3) + 1, width);
  assert.equal(out.readUIntLE(27, 3) + 1, height);
  assert.equal(convertedFailure(m, out, 'image/webp'), null);
});

test('a WebP with nothing to add is the encoder output', async () => {
  const meta = await readPngMetadata(makePng(8, 8, 2, 8, opaque()));
  assert.deepEqual(Buffer.from(buildWebp(WEBP, meta)), Buffer.from(WEBP));
});

test('transparency: JPEG needs a background colour, WebP keeps it', async () => {
  const rgba = makePng(4, 4, 6, 8, rowsOf(4, 4, x => [9, 9, 9, x === 0 ? 128 : 255]));
  const meta = await readPngMetadata(rgba);
  assert.equal(meta.hasTransparency, true);
  assert.equal(planConversion(meta, 'image/jpeg').needsBackground, true);
  assert.equal(planConversion(meta, 'image/webp').needsBackground, false);

  // An RGBA PNG with every pixel opaque needs no background.
  const full = await readPngMetadata(makePng(4, 4, 6, 8, rowsOf(4, 4, () => [9, 9, 9, 255])));
  assert.equal(planConversion(full, 'image/jpeg').needsBackground, false);

  // A palette entry with tRNS alpha counts.
  const pal = makePng(2, 1, 3, 8, [Buffer.from([0, 1])], {
    before: [chunk('PLTE', Buffer.from([0, 0, 0, 255, 255, 255])), chunk('tRNS', Buffer.from([255, 0]))],
  });
  assert.equal((await readPngMetadata(pal)).hasTransparency, true);
});

test('refuses animated and rotated PNGs; lists 16-bit samples', async () => {
  const animated = makePng(4, 4, 2, 8, opaque(4, 4), { before: [chunk('acTL', Buffer.alloc(8))] });
  assert.match(planConversion(await readPngMetadata(animated), 'image/jpeg').refused, /^Animated PNG/);
  const rotated = makePng(4, 4, 2, 8, opaque(4, 4), { before: [chunk('eXIf', tiff(6))] });
  assert.match(planConversion(await readPngMetadata(rotated), 'image/jpeg').refused, /orientation 6/);
  const deep = makePng(2, 2, 2, 16, rowsOf(2, 2, () => [1, 2, 3, 4, 5, 6]));
  assert.ok(planConversion(await readPngMetadata(deep), 'image/webp').loses.includes('16-bit samples become 8-bit'));
});

test('an eXIf chunk with a JPEG Exif header keeps only the TIFF bytes', async () => {
  const png = makePng(4, 4, 2, 8, opaque(4, 4), { before: [chunk('eXIf', Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff(1)]))] });
  assert.deepEqual(Buffer.from((await readPngMetadata(png)).exif), tiff(1));
});

test('colour chunks: sRGB-like values pass, others are listed as lost', async () => {
  const gama = v => chunk('gAMA', Buffer.from([v >>> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255]));
  const lostColour = async before => planConversion(await readPngMetadata(makePng(4, 4, 2, 8, opaque(4, 4), { before })), 'image/jpeg')
    .loses.filter(l => l.startsWith('Colour chunk'));
  assert.deepEqual(await lostColour([gama(45455)]), []);
  assert.equal((await lostColour([gama(100000)])).length, 1);
  assert.deepEqual(await lostColour([chunk('sRGB', Buffer.from([0])), gama(100000)]), []);
  assert.deepEqual(await lostColour([iccpOf(ICC_PNG), gama(100000)]), []);
  assert.equal((await lostColour([chunk('cICP', Buffer.from([9, 16, 0, 1]))])).length, 1);
});

test('a greyscale ICC profile is listed as lost and not written', async () => {
  const profile = Buffer.alloc(200, 1);
  profile.write('GRAY', 16, 'latin1');
  const png = makePng(8, 8, 0, 8, rowsOf(8, 8, x => [x * 30]), { before: [iccp('grey', profile)] });
  const meta = sized(await readPngMetadata(png), jpegSize(SCENE));
  assert.ok(planConversion(meta, 'image/jpeg').loses.some(l => l.includes('greyscale profile')));
  const out = buildJpeg(SCENE, meta);
  assert.equal(jpegSegments(out).filter(s => s.marker === 0xe2).length, 0);
  assert.equal(convertedFailure(meta, out, 'image/jpeg'), null);
});

test('readback catches a changed block, a wrong size and a wrong format', async () => {
  const meta = sized(await readPngMetadata(await richPng()), jpegSize(SCENE));
  const out = buildJpeg(SCENE, meta);
  const at = Buffer.from(out).indexOf(Buffer.from('MM\0*', 'latin1')) + 19; // the Orientation value
  const changed = out.slice();
  changed[at] = 3;
  assert.match(convertedFailure(meta, changed, 'image/jpeg'), /^EXIF/);
  assert.match(convertedFailure({ ...meta, width: 1 }, out, 'image/jpeg'), /^Output is \d+x\d+, expected 1x/);
  assert.match(convertedFailure(meta, out, 'image/webp'), /expected WebP/);
});

test('JFIF density: dots per centimetre, aspect ratio, or none', () => {
  assert.deepEqual(jfifDensity({ phys: { x: 3780, y: 3780, unit: 1 } }), { units: 2, x: 38, y: 38, kept: true });
  assert.deepEqual(jfifDensity({ phys: { x: 2, y: 1, unit: 0 } }), { units: 0, x: 2, y: 1, kept: true });
  assert.deepEqual(jfifDensity({ phys: null }), { units: 0, x: 1, y: 1, kept: false });
});

test('the output name takes the new extension', () => {
  assert.equal(convertedName('shot.png', 'image/jpeg'), 'shot.jpg');
  assert.equal(convertedName('a.b.PNG', 'image/webp'), 'a.b.webp');
  assert.equal(convertedName('noext', 'image/jpeg'), 'noext.jpg');
});
