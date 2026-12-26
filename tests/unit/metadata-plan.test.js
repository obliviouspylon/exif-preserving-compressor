// M03: the metadata plan (static/js/metadata/plan.js): typed values, the
// tags each choice writes, and the read-back check. Only capture date and
// time, location and description can change. The round trips at the end use the ExifTool
// in .cache/tools and skip without it.
import { chunk, makePng, rowsOf } from '../helpers/png-writer.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTags, checkWrite, EDITABLE, isEmptyPlan, parseManual, PlanError, planKey } from '../../static/js/metadata/plan.js';
import { recompressed, withChunks } from '../../static/js/webp/container.js';
import { createMetadataEngine } from '../../server/metadata.mjs';
import { resolveExifTool, TESTED_VERSION } from '../../server/exiftool.mjs';

const JPEG = 'image/jpeg';
const PNG = 'image/png';
const WEBP = 'image/webp';
const read = (tags, hash = 'h') => ({ tags, imageDataSha256: hash, warnings: [] });

test('only capture date and time, location and description can change', () => {
  assert.deepEqual(EDITABLE.map(f => f.id), ['date', 'offset', 'gps', 'description']);
  for (const id of ['camera', 'lens', 'exposure', 'rating', 'keywords', 'orientation']) {
    assert.ok(parseManual(id, 'x').error, id);
  }
});

test('typed values: dates, offsets, positions and descriptions', () => {
  assert.deepEqual(parseManual('description', '  Cafe\u0301 at dusk\nline two '), { value: 'Café at dusk\nline two' });
  assert.ok(parseManual('description', ' ').error);
  assert.ok(parseManual('description', 'a\u0007b').error);
  assert.ok(parseManual('description', 'x'.repeat(2001)).error);
  assert.deepEqual(parseManual('date', '2019-06-12T14:30'), { value: '2019-06-12T14:30:00' });
  assert.deepEqual(parseManual('date', '2019-06-12 14:30:05'), { value: '2019-06-12T14:30:05' });
  assert.ok(parseManual('date', '2019-06-12T14:30:00-04:00').error, 'the offset has its own field');
  assert.ok(parseManual('date', '').error);
  assert.deepEqual(parseManual('offset', '-04:00'), { value: '-04:00' });
  assert.deepEqual(parseManual('offset', '+0530'), { error: 'Enter an offset such as +01:00 or -04:00.' });
  assert.ok(parseManual('offset', '+15:00').error);
  assert.deepEqual(parseManual('gps', '43.6426, -79.3871'), { value: [43.6426, -79.3871] });
  assert.deepEqual(parseManual('gps', '-0 0'), { value: [0, 0] });
  assert.ok(parseManual('gps', '91, 0').error);
  assert.ok(parseManual('gps', '43.6426').error);
});

test('JPEG: the main EXIF tags for a file without them', () => {
  const plan = { date: { value: '2019-06-12T14:30:00' }, offset: { value: '-04:00' }, gps: { value: [0, -79.3871] }, description: { value: 'Harbour' } };
  assert.deepEqual(buildTags(plan, read({}), JPEG), {
    'EXIF:DateTimeOriginal': '2019:06:12 14:30:00',
    'EXIF:OffsetTimeOriginal': '-04:00',
    'EXIF:GPSLatitude': 0, 'EXIF:GPSLatitudeRef': 'N', 'EXIF:GPSLongitude': 79.3871, 'EXIF:GPSLongitudeRef': 'W',
    'EXIF:ImageDescription': 'Harbour',
  });
});

test('PNG: XMP is the main place, with the offset in the date, and never IPTC', () => {
  const plan = { date: { value: '2019-06-12T14:30:00' }, offset: { value: '+05:30' }, gps: { value: [-33.9, 151.2] }, description: { value: 'Harbour' } };
  assert.deepEqual(buildTags(plan, read({ 'IPTC:DateCreated': '2018:01:01', 'IPTC:Caption-Abstract': 'old' }), PNG), {
    'XMP-exif:DateTimeOriginal': '2019-06-12T14:30:00+05:30',
    'XMP-exif:GPSLatitude': -33.9, 'XMP-exif:GPSLongitude': 151.2,
    'XMP-dc:Description': 'Harbour',
  });
  assert.throws(() => buildTags({ offset: { value: '+01:00' } }, read({}), PNG), PlanError);
  // An EXIF date in the PNG gives the XMP date its wall time.
  assert.deepEqual(buildTags({ offset: { value: '+01:00' } }, read({ 'ExifIFD:DateTimeOriginal': '2018:01:01 10:00:00' }), PNG),
    { 'XMP-exif:DateTimeOriginal': '2018-01-01T10:00:00+01:00' });
});

// A JPEG that holds the date and position in several places.
const FULL = {
  'IFD0:Make': 'samsung', 'IFD0:Model': 'Phone 1',
  'ExifIFD:DateTimeOriginal': '2018:01:01 10:01:00', 'ExifIFD:SubSecTimeOriginal': '25', 'ExifIFD:OffsetTimeOriginal': '+02:00',
  'XMP-exif:DateTimeOriginal': '2018:01:01 10:00:00+02:00', 'XMP-photoshop:DateCreated': '2018:01:01 10:00:00',
  'IPTC:DateCreated': '2018:01:01', 'IPTC:TimeCreated': '10:00:00+02:00',
  'GPS:GPSLatitude': 1, 'GPS:GPSLatitudeRef': 'N', 'GPS:GPSLongitude': 2, 'GPS:GPSLongitudeRef': 'E', 'GPS:GPSAltitude': 5, 'GPS:GPSAltitudeRef': 0,
  'XMP-exif:GPSLatitude': 1, 'XMP-exif:GPSLongitude': 2,
};

test('JPEG: every copy the file holds is updated, and a stale fraction of a second goes', () => {
  const tags = buildTags({ date: { value: '2019-06-12T14:30:00' }, gps: { value: [-1, -2] } }, read(FULL), JPEG);
  assert.deepEqual(tags, {
    'EXIF:DateTimeOriginal': '2019:06:12 14:30:00',
    'EXIF:SubSecTimeOriginal': null,
    'XMP-exif:DateTimeOriginal': '2019-06-12T14:30:00+02:00',
    'XMP-photoshop:DateCreated': '2019-06-12T14:30:00+02:00',
    'IPTC:DateCreated': '2019:06:12', 'IPTC:TimeCreated': '14:30:00+02:00',
    'EXIF:GPSLatitude': 1, 'EXIF:GPSLatitudeRef': 'S', 'EXIF:GPSLongitude': 2, 'EXIF:GPSLongitudeRef': 'W',
    'XMP-exif:GPSLatitude': -1, 'XMP-exif:GPSLongitude': -2,
  });
});

test('JPEG: an offset alone moves every copy that carries one, each keeping its own time', () => {
  assert.deepEqual(buildTags({ offset: { value: '-04:00' } }, read(FULL), JPEG), {
    'EXIF:OffsetTimeOriginal': '-04:00',
    'XMP-exif:DateTimeOriginal': '2018-01-01T10:00:00-04:00',
    'XMP-photoshop:DateCreated': '2018-01-01T10:00:00-04:00',
    'IPTC:TimeCreated': '10:00:00-04:00',
  });
});

test('description: every copy updated, and an IPTC caption gets the UTF-8 marker only when that is safe', () => {
  const copies = { 'IFD0:ImageDescription': 'old', 'XMP-dc:Description': 'old', 'IPTC:Caption-Abstract': 'old', 'IPTC:Keywords': 'harbour' };
  assert.deepEqual(buildTags({ description: { value: 'Plain text' } }, read(copies), JPEG),
    { 'EXIF:ImageDescription': 'Plain text', 'XMP-dc:Description': 'Plain text', 'IPTC:Caption-Abstract': 'Plain text' });
  // Other IPTC text is ASCII, so the marker reads it the same.
  assert.deepEqual(buildTags({ description: { value: 'Café' } }, read(copies), JPEG),
    { 'EXIF:ImageDescription': 'Café', 'XMP-dc:Description': 'Café', 'IPTC:CodedCharacterSet': 'UTF8', 'IPTC:Caption-Abstract': 'Café' });
  // Already marked UTF-8: nothing to add.
  assert.equal(buildTags({ description: { value: 'Café' } }, read({ ...copies, 'IPTC:CodedCharacterSet': '\u001b%G' }), JPEG)['IPTC:CodedCharacterSet'], undefined);
  // Other IPTC text in Latin-1 would read differently under the marker.
  assert.throws(() => buildTags({ description: { value: 'Café' } }, read({ ...copies, 'IPTC:Keywords': 'Zürich' }), JPEG), /older character set/);
  assert.throws(() => buildTags({ description: { value: 'é'.repeat(1001) } }, read({ ...copies, 'IPTC:CodedCharacterSet': '\u001b%G' }), JPEG), /2,000 bytes/);
});

test('removing deletes every copy, a position with its altitude, and nothing the file lacks', () => {
  const plan = { date: { value: null }, gps: { value: null }, description: { value: null } };
  const tags = buildTags(plan, read({ ...FULL, 'IFD0:ImageDescription': 'old', 'XMP-dc:Description': 'old', 'IPTC:Caption-Abstract': 'old' }), JPEG);
  assert.ok(Object.values(tags).every(v => v === null));
  assert.deepEqual(Object.keys(tags).sort(), [
    'EXIF:DateTimeOriginal', 'EXIF:GPSAltitude', 'EXIF:GPSAltitudeRef', 'EXIF:GPSLatitude', 'EXIF:GPSLatitudeRef', 'EXIF:GPSLongitude', 'EXIF:GPSLongitudeRef',
    'EXIF:ImageDescription', 'EXIF:SubSecTimeOriginal', 'IPTC:Caption-Abstract', 'IPTC:DateCreated', 'IPTC:TimeCreated',
    'XMP-dc:Description', 'XMP-exif:DateTimeOriginal', 'XMP-exif:GPSLatitude', 'XMP-exif:GPSLongitude', 'XMP-photoshop:DateCreated',
  ]);
  assert.deepEqual(buildTags(plan, read({}), JPEG), {});
});

test('check: values read back, image data the same, and only written or derived tags changed', () => {
  const plan = { offset: { value: '+01:00' } };
  const tags = { 'EXIF:OffsetTimeOriginal': '+01:00' };
  const before = read({ 'IFD0:Model': 'Phone 1' });
  const after = read({ 'IFD0:Model': 'Phone 1', 'ExifIFD:OffsetTimeOriginal': '+01:00', 'XMP-x:XMPToolkit': 'Image::ExifTool 13.70', 'Composite:Thing': 1 });
  const ok = checkWrite(plan, tags, before, after);
  assert.equal(ok.ok, true, ok.problems.join('\n'));
  assert.deepEqual(ok.fields.map(f => [f.id, f.display]), [['offset', '+01:00']]);

  const bad = checkWrite(plan, tags, before, read({ ...after.tags, 'IFD0:Model': 'Other', 'IPTC:CodedCharacterSet': 'x' }, 'other'));
  assert.equal(bad.ok, false);
  assert.match(bad.problems.join('\n'), /image data changed/);
  assert.match(bad.problems.join('\n'), /IFD0:Model changed, but it was not meant to/);
  assert.match(bad.problems.join('\n'), /IPTC:CodedCharacterSet changed/);
  assert.match(checkWrite({ offset: { value: '+02:00' } }, tags, before, after).problems.join(), /UTC offset did not read back as written/);
  // Pointers to the thumbnail and an HDR gain map move with the data; a
  // warning the photo already had is not the write's fault, a new one is.
  const moved = checkWrite(plan, tags, { ...before, warnings: ['old'] }, { ...after, tags: { ...after.tags, 'IFD1:ThumbnailOffset': 9, 'MPImage2:MPImageStart': 9 }, warnings: ['old'] });
  assert.equal(moved.ok, true, moved.problems.join('\n'));
  assert.match(checkWrite(plan, tags, before, { ...after, warnings: ['new'] }).problems.join(), /ExifTool: new/);
  assert.match(checkWrite(plan, tags, before, { ...after, tags: { ...after.tags, 'IFD1:ThumbnailLength': 9 } }).problems.join(), /ThumbnailLength changed/);
  const twoDates = read({ 'ExifIFD:DateTimeOriginal': '2019:06:12 14:30:00', 'XMP-exif:DateTimeOriginal': '2019:06:12 14:31:00' });
  assert.match(checkWrite({ date: { value: '2019-06-12T14:30:00' } }, {}, twoDates, twoDates).problems.join(), /still holds different values/);
});

test('plans: empty, and a key that changes with any value', () => {
  assert.equal(isEmptyPlan(null), true);
  assert.equal(isEmptyPlan({}), true);
  assert.equal(isEmptyPlan({ offset: { choice: 'manual', value: '+01:00' } }), false);
  assert.notEqual(planKey({ offset: { value: '+01:00' } }), planKey({ offset: { value: '+02:00' } }));
  assert.equal(planKey({ offset: { choice: 'manual', value: '+01:00' } }), planKey({ offset: { choice: 'immich', value: '+01:00' } }));
});

// --- Round trips with the real ExifTool ----------------------------------------

const realDir = fileURLToPath(new URL(`../../.cache/tools/exiftool/Image-ExifTool-${TESTED_VERSION}`, import.meta.url));
const hasReal = existsSync(join(realDir, 'exiftool'));
const engine = hasReal ? createMetadataEngine(resolveExifTool({ path: realDir })) : null;
const needsReal = { skip: !hasReal && 'ExifTool is not in .cache/tools' };
const fixture = (folder, name) => readFileSync(fileURLToPath(new URL(`../fixtures/${folder}/${name}`, import.meta.url)));

async function roundTrip(bytes, type, plan) {
  const before = await engine.read(bytes);
  const tags = buildTags(plan, before, type);
  const after = await engine.read((await engine.write(bytes, tags)).bytes);
  return { ...checkWrite(plan, tags, before, after), before, after };
}

const EVERYTHING = { date: { value: '2019-06-12T14:30:00' }, offset: { value: '-04:00' }, gps: { value: [0, -79.3871] }, description: { value: 'Café, 東京\nline two' } };

test('round trip: date, offset and position into a JPEG and two PNGs, checked by ExifTool', needsReal, async () => {
  for (const [bytes, type] of [[fixture('phase0', 'jpeg_srgb_icc.jpg'), JPEG], [fixture('phase0', 'png_icc.png'), PNG], [fixture('phase0', 'png_rgba_gama.png'), PNG]]) {
    const r = await roundTrip(bytes, type, EVERYTHING);
    assert.equal(r.ok, true, r.problems.join('\n'));
    assert.equal(r.fields.length, 4);
  }
});

// M07: all orientations, colour spaces and PNG pixel formats. checkWrite()
// fails when the image data or a tag outside the plan changes.
const viewer = (names, type) => names.map(n => [n, () => fixture('viewer', n), type]);
const gradient = (channels, bytes) => rowsOf(16, 8, (x, y) => Array.from({ length: channels * bytes }, (_, i) => (x * 16 + y * 5 + i * 40) & 255));
const KINDS = [
  ...viewer([1, 2, 3, 4, 5, 6, 7, 8].map(n => `orient_${n}.jpg`), JPEG),
  ...viewer(['p3_scene.jpg', 'adobe_rgb_scene.jpg', 'gradient_800.jpg'], JPEG),
  ...viewer(['alpha_scene.png', 'orient_upright.png'], PNG),
  ['a WebP', () => fixture('phase0', 'real.webp'), WEBP],
  ['a recompressed WebP with EXIF', () => {
    const webp = new Uint8Array(fixture('phase0', 'real.webp'));
    const exif = Buffer.from('4d4d002a00000008000101120003000000010006000000000000', 'hex');
    return Buffer.from(recompressed(webp, withChunks(webp, [{ fourcc: 'EXIF', data: exif }])));
  }, WEBP],
  ['a palette PNG', () => makePng(16, 8, 3, 8, rowsOf(16, 8, x => [x & 1]), { before: [chunk('PLTE', Buffer.from([255, 0, 0, 0, 0, 255]))] }), PNG],
  ['a 16-bit PNG', () => makePng(16, 8, 2, 16, gradient(3, 2)), PNG],
  ['a grey PNG with alpha', () => makePng(16, 8, 4, 8, gradient(2, 1)), PNG],
];
test('round trip: every kind of file takes all four fields, and one field alone changes nothing else', { ...needsReal, concurrency: 2 }, async t => {
  await Promise.all(KINDS.map(([name, bytes, type]) => t.test(name, async () => {
    const all = await roundTrip(bytes(), type, EVERYTHING);
    assert.equal(all.ok, true, all.problems.join('\n'));
    assert.equal(all.fields.length, 4);
    assert.equal(all.after.imageDataSha256, all.before.imageDataSha256);
    const one = await roundTrip(bytes(), type, { description: { value: 'Only this' } });
    assert.equal(one.ok, true, one.problems.join('\n'));
    // ExifTool reports the byte order once a file has its first EXIF block.
    // A WebP gets its extended header with its first metadata.
    assert.deepEqual(one.changed.filter(k => !/Description|XMPToolkit|^File:ExifByteOrder$|^File:FileType$|^RIFF:WebP_Flags$/.test(k)), []);
    assert.equal(one.after.tags['IFD0:Orientation'], one.before.tags['IFD0:Orientation']);
  })));
});

test('round trip: a JPEG with copies everywhere is updated, given a new offset, then emptied', needsReal, async () => {
  const seeded = (await engine.write(fixture('phase0', 'jpeg_srgb_icc.jpg'), {
    'EXIF:DateTimeOriginal': '2018:01:01 10:01:00', 'EXIF:SubSecTimeOriginal': '25', 'XMP-exif:DateTimeOriginal': '2018-01-01T10:00:00+02:00',
    'IPTC:DateCreated': '2018:01:01', 'IPTC:TimeCreated': '10:00:00+02:00', 'EXIF:GPSLatitude': 1, 'EXIF:GPSLatitudeRef': 'N',
    'EXIF:GPSLongitude': 2, 'EXIF:GPSLongitudeRef': 'E', 'EXIF:GPSAltitude': 5, 'EXIF:GPSAltitudeRef': 0, 'XMP-exif:GPSLatitude': 1, 'XMP-exif:GPSLongitude': 2,
    'XMP-dc:Description': 'old', 'IPTC:Caption-Abstract': 'old',
  })).bytes;
  assert.equal((await engine.read(seeded)).tags['IPTC:CodedCharacterSet'], undefined, 'an ASCII caption needs no marker');
  const updated = await roundTrip(seeded, JPEG, EVERYTHING);
  assert.equal(updated.ok, true, updated.problems.join('\n'));
  assert.ok(updated.changed.includes('IPTC:TimeCreated'));
  // The accented caption needed the UTF-8 marker, and reads back as written.
  assert.ok(updated.changed.includes('IPTC:CodedCharacterSet'));
  assert.equal(updated.after.tags['IPTC:Caption-Abstract'], 'Café, 東京\nline two');
  const offsetOnly = await roundTrip(seeded, JPEG, { offset: { value: '+05:30' } });
  assert.equal(offsetOnly.ok, true, offsetOnly.problems.join('\n'));
  const removed = await roundTrip(seeded, JPEG, { date: { value: null }, gps: { value: null }, description: { value: null } });
  assert.equal(removed.ok, true, removed.problems.join('\n'));
  assert.ok(removed.changed.includes('GPS:GPSAltitude'));
});

// The owner's own phone photo (Ultra HDR with a
// gain map and a Samsung trailer). It is not in the repository: put a copy
// at .cache/local-fixtures/phone.jpg to run this.
const phonePhoto = fileURLToPath(new URL('../../.cache/local-fixtures/phone.jpg', import.meta.url));
const needsPhone = { skip: !hasReal ? 'ExifTool is not in .cache/tools' : !existsSync(phonePhoto) && 'No local phone photo in .cache/local-fixtures' };

test('round trip: a real phone photo keeps every camera, maker, colour and HDR tag', needsPhone, async () => {
  const bytes = readFileSync(phonePhoto);
  const r = await roundTrip(bytes, JPEG, { date: { value: '2026-12-21T19:00:00' }, offset: { value: '-05:00' }, gps: { value: [43.6426, -79.3871] }, description: { value: 'Écrit à la main' } });
  assert.equal(r.ok, true, r.problems.join('\n'));
  // Every tag outside date, time and location reads back identical,
  // including the gain map, the MPF index and the Samsung trailer.
  const dateOrPlace = /^(ExifIFD:(DateTimeOriginal|OffsetTimeOriginal|SubSecTimeOriginal)|IFD0:ImageDescription|GPS:|Composite:|XMP-x:XMPToolkit|File:ExifByteOrder|IFD1:ThumbnailOffset|MPImage\d+:MPImageStart)/;
  const kept = Object.keys(r.before.tags).filter(k => !dateOrPlace.test(k));
  assert.ok(kept.length > 90, `${kept.length} tags compared`);
  for (const k of kept) assert.deepEqual(r.after.tags[k], r.before.tags[k], k);
  for (const k of ['IFD0:Make', 'IFD0:Model', 'ExifIFD:ISO', 'ExifIFD:FNumber', 'Google:GainMapImage', 'Samsung:TimeStamp', 'MPF0:NumberOfImages']) {
    assert.ok(r.before.tags[k] !== undefined, `${k} is in the photo`);
  }
});
