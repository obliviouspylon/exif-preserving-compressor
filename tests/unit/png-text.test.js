// Text stored in a PNG: metadata hidden in it goes back to its own block, the
// rest goes into the XMP, and readable text can be added to the description.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { chunk, makePng, rowsOf } from '../helpers/png-writer.js';
import { exifIfd0, jpegSegments, jpegSize, xmpText } from '../helpers/image-meta.js';
import { buildJpeg, buildWebp, convertedFailure, planConversion, readPngMetadata } from '../../static/js/png/convert.js';
import { addTexts, decodeRawProfile, describe, readableTexts } from '../../static/js/png/text.js';
import { buildTags, checkWrite } from '../../static/js/metadata/plan.js';
import { normalizeEmbedded } from '../../static/js/metadata/normalize.js';
import { createMetadataEngine } from '../../server/metadata.mjs';
import { resolveExifTool, TESTED_VERSION } from '../../server/exiftool.mjs';

const fixture = path => new Uint8Array(readFileSync(new URL(`../fixtures/${path}`, import.meta.url)));
const SCENE = fixture('viewer/scene.jpg');
const WEBP = fixture('phase0/real.webp');
const realDir = fileURLToPath(new URL(`../../.cache/tools/exiftool/Image-ExifTool-${TESTED_VERSION}`, import.meta.url));
const hasReal = existsSync(`${realDir}/exiftool`);
const engine = hasReal ? createMetadataEngine(resolveExifTool({ path: realDir })) : null;
const needsReal = { skip: !hasReal && 'ExifTool is not in .cache/tools' };

const text = (keyword, value) => chunk('tEXt', Buffer.concat([Buffer.from(`${keyword}\0`, 'latin1'), Buffer.from(value)]));
const profileText = (name, bytes) => `\n${name}\n${String(bytes.length).padStart(8)}\n${bytes.toString('hex').replace(/(.{72})/g, '$1\n')}\n`;
const profile = (name, bytes) => text(`Raw profile type ${name}`, profileText(name, bytes));
const tiff = (make = 'TestCam') => {
  const b = Buffer.alloc(39 + make.length);
  b.write('MM');
  b.writeUInt16BE(42, 2);
  b.writeUInt32BE(8, 4);
  b.writeUInt16BE(1, 8);
  b.writeUInt16BE(0x010f, 10);
  b.writeUInt16BE(2, 12);
  b.writeUInt32BE(make.length + 1, 14);
  b.writeUInt32BE(38, 18);
  b.write(make, 38, 'latin1');
  return b;
};
const record = (set, value) => {
  const b = Buffer.from(value);
  return Buffer.concat([Buffer.from([0x1c, 2, set, b.length >> 8, b.length & 255]), b]);
};
const IPTC = Buffer.concat([record(120, 'Café at noon'), record(25, 'one'), record(25, 'two'), record(80, 'A. Writer')]);
const XMP = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></x:xmpmeta>';
const read = (...chunks) => readPngMetadata(makePng(8, 8, 2, 8, rowsOf(8, 8, () => [1, 2, 3]), { before: chunks }));
const sized = (meta, target) => ({ ...meta, ...(target === 'image/jpeg' ? jpegSize(SCENE) : { width: 32, height: 32 }) });
const build = (meta, target) => {
  const m = sized(meta, target);
  const out = target === 'image/jpeg' ? buildJpeg(SCENE, m) : buildWebp(WEBP, m);
  assert.equal(convertedFailure(m, out, target), null);
  return out;
};

test('EXIF, XMP and IPTC stored as text go back to their own blocks', async () => {
  const meta = await read(profile('exif', Buffer.concat([Buffer.from('Exif\0\0'), tiff()])), profile('xmp', Buffer.from(XMP)), profile('iptc', IPTC));
  assert.deepEqual(meta.texts, []);
  assert.deepEqual(planConversion(meta, 'image/jpeg').keeps, ['EXIF', 'XMP', 'IPTC']);
  const jpeg = build(meta, 'image/jpeg');
  assert.equal(exifIfd0(jpeg).get(0x010f), 'TestCam');
  assert.equal(xmpText(jpeg), XMP);
  assert.ok(jpegSegments(jpeg).find(s => s.marker === 0xed).data.includes(IPTC));

  const plan = planConversion(meta, 'image/webp');
  assert.deepEqual(plan.keeps, ['EXIF', 'XMP', 'IPTC caption and keywords in the XMP']);
  assert.deepEqual(plan.loses, ['IPTC fields other than the caption and keywords: WebP has no place for IPTC']);
});

test('an EXIF profile next to an eXIf chunk: a copy is dropped, another one stays as text', async () => {
  const same = await read(chunk('eXIf', tiff()), profile('exif', tiff()));
  assert.deepEqual([same.texts.length, planConversion(same, 'image/webp').loses], [0, []]);
  const other = await read(chunk('eXIf', tiff()), profile('exif', tiff('OtherCam')));
  assert.deepEqual(Buffer.from(other.exif), tiff());
  assert.deepEqual(other.texts.map(t => t.keyword), ['Raw profile type exif']);
});

test('a rotated photo is refused when its EXIF is stored as text too', async () => {
  const b = tiff();
  b.writeUInt16BE(0x0112, 10);
  b.writeUInt16BE(3, 12);
  b.writeUInt32BE(1, 14);
  b.writeUInt32BE(6 << 16, 18);
  assert.match(planConversion(await read(profile('exif', b)), 'image/jpeg').refused, /orientation 6/);
});

test('damaged and unknown profiles are not decoded', () => {
  assert.equal(decodeRawProfile('Raw profile type exif', '\nexif\n 5\n00'), null);
  assert.equal(decodeRawProfile('Raw profile type exif', profileText('exif', Buffer.from('nonsense'))), null);
  assert.equal(decodeRawProfile('Raw profile type iptc', profileText('iptc', Buffer.from('8BIM'))), null);
  assert.equal(decodeRawProfile('Raw profile type icc', profileText('icc', Buffer.from('abcd'))), null);
  assert.equal(decodeRawProfile('Raw profile type exif', null), null);
});

test('other text is kept whole in the XMP, and what does not fit is listed', async () => {
  const long = 'x'.repeat(70_000);
  const zipped = chunk('zTXt', Buffer.concat([Buffer.from('Zipped\0\0', 'latin1'), deflateSync(Buffer.from('unpacked'))]));
  const broken = chunk('zTXt', Buffer.from('Broken\0\0nothing', 'latin1'));
  const meta = await read(text('Comment', 'a <b> & "c"\nline 2'), zipped, broken, text('parameters', long), text('Author', 'Zoë'));
  const jpeg = planConversion(meta, 'image/jpeg');
  assert.deepEqual(jpeg.keeps, ['Text "Comment" in the XMP', 'Text "Zipped" in the XMP', 'Text "Author" in the XMP']);
  assert.equal(jpeg.loses.length, 2);
  assert.match(jpeg.loses[0], /"Broken": it is damaged/);
  assert.match(jpeg.loses[1], /"parameters": too large/);
  assert.match(xmpText(build(meta, 'image/jpeg')), /a &lt;b&gt; &amp; &quot;c&quot;\nline 2.*unpacked.*Zoë/s);
  assert.ok(Buffer.from(build(meta, 'image/webp')).includes(long), 'WebP has no such limit');
});

test('an XMP packet that cannot be read is left alone', () => {
  assert.equal(addTexts(new Uint8Array([0xff, 0xfe, 0x41]), [{ keyword: 'a', text: 'b' }]), null);
  assert.equal(addTexts(new TextEncoder().encode('<nothing/>'), [{ keyword: 'a', text: 'b' }]), null);
});

test('the description keeps what was there, skips repeated text and is cut at its limit', () => {
  const texts = readableTexts([
    { keyword: 'Comment', text: 'from\r\na test\u0007 ' }, { keyword: 'date:create', text: '2020' }, { keyword: 'Raw profile type exif', text: '00' },
    { keyword: 'Description', text: 'A receipt' }, { keyword: 'Author', text: null },
  ]);
  assert.deepEqual(texts, [{ keyword: 'Comment', text: 'from\na test' }, { keyword: 'Description', text: 'A receipt' }]);
  assert.equal(describe(['', undefined], texts), 'Comment: from\na test\nA receipt');
  assert.equal(describe(['A receipt', 'In the file'], texts), 'A receipt\nIn the file\nComment: from\na test');
  assert.equal(describe(['A receipt, from\na test'], texts), null);
  const cut = describe(['Mine'], [{ keyword: 'parameters', text: 'y'.repeat(5000) }]);
  assert.equal(cut.length, 2000);
  assert.ok(cut.startsWith('Mine\nparameters: yyy') && cut.endsWith('y…'));
  assert.equal(describe(['z'.repeat(1995)], texts), null);
});

test('ExifTool reads the converted files, and adds a description without touching the text', needsReal, async () => {
  const meta = await read(profile('exif', tiff()), profile('iptc', IPTC), text('Comment', 'from a test'), text('Author', 'Zoë'));
  for (const target of ['image/jpeg', 'image/webp']) {
    const bytes = Buffer.from(build(meta, target));
    const before = await engine.read(bytes);
    assert.deepEqual(before.warnings, []);
    assert.equal(before.tags['IFD0:Make'], 'TestCam');
    assert.equal(before.tags['XMP-pngtext:EntriesText'], 'from a test');
    assert.deepEqual(before.tags[target === 'image/jpeg' ? 'IPTC:Keywords' : 'XMP-dc:Subject'], ['one', 'two']);
    assert.equal(normalizeEmbedded(before.tags).description.value, 'Café at noon');
    const plan = { description: { value: 'Café at noon\nComment: from a test' }, date: { value: '2020-01-02T03:04:05' }, gps: { value: [1, -2] } };
    const tags = buildTags(plan, before, target);
    const written = (await engine.write(bytes, tags)).bytes;
    const check = checkWrite(plan, tags, before, await engine.read(written));
    assert.equal(check.ok, true, check.problems.join('\n'));
    assert.ok(written.includes('Zoë'));
  }
  // A WebP without any metadata gets another container.
  const plain = await engine.read(Buffer.from(WEBP));
  assert.deepEqual(normalizeEmbedded(plain.tags).dimensions.value, [32, 32]);
  const plan = { description: { value: 'Only this' } };
  const tags = buildTags(plan, plain, 'image/webp');
  const check = checkWrite(plan, tags, plain, await engine.read((await engine.write(Buffer.from(WEBP), tags)).bytes));
  assert.equal(check.ok, true, check.problems.join('\n'));
});
