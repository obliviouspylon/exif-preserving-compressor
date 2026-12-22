// M03: the metadata plan (static/js/metadata/plan.js): manual values, the
// tags each choice writes, and the read-back check. The round trips at the
// end use the ExifTool in .cache/tools and skip without it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTags, checkWrite, isEmptyPlan, parseManual, PlanError, planKey } from '../../static/js/metadata/plan.js';
import { createMetadataEngine } from '../../server/metadata.mjs';
import { resolveExifTool, TESTED_VERSION } from '../../server/exiftool.mjs';

const JPEG = 'image/jpeg';
const PNG = 'image/png';
const read = (tags, hash = 'h') => ({ tags, imageDataSha256: hash, warnings: [] });

test('manual values: dates, offsets, positions, text, ratings and keywords', () => {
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
  assert.deepEqual(parseManual('description', '  Cafe\u0301 at dusk '), { value: 'Café at dusk' });
  assert.ok(parseManual('description', ' ').error);
  assert.deepEqual(parseManual('rating', '-1'), { value: -1 });
  assert.ok(parseManual('rating', '6').error);
  assert.deepEqual(parseManual('keywords', 'harbour, Lisbon, harbour,'), { value: ['Lisbon', 'harbour'] });
  assert.ok(parseManual('keywords', ' , ').error);
  assert.ok(parseManual('camera', 'x').error);
});

test('JPEG: the main EXIF tags for an empty file, and XMP only where EXIF has no place', () => {
  const plan = {
    date: { value: '2019-06-12T14:30:00' }, offset: { value: '-04:00' }, gps: { value: [0, -79.3871] },
    description: { value: 'Harbour' }, rating: { value: 4 }, keywords: { value: ['a', 'b'] },
  };
  assert.deepEqual(buildTags(plan, read({}), JPEG), {
    'EXIF:DateTimeOriginal': '2019:06:12 14:30:00',
    'EXIF:OffsetTimeOriginal': '-04:00',
    'EXIF:GPSLatitude': 0, 'EXIF:GPSLatitudeRef': 'N', 'EXIF:GPSLongitude': 79.3871, 'EXIF:GPSLongitudeRef': 'W',
    'EXIF:ImageDescription': 'Harbour',
    'XMP-xmp:Rating': 4,
    'XMP-dc:Subject': ['a', 'b'],
  });
});

test('PNG: XMP is the main place, with the offset in the date, and never IPTC', () => {
  const plan = { date: { value: '2019-06-12T14:30:00' }, offset: { value: '+05:30' }, gps: { value: [-33.9, 151.2] }, keywords: { value: ['a'] } };
  assert.deepEqual(buildTags(plan, read({ 'IPTC:Keywords': 'old' }), PNG), {
    'XMP-exif:DateTimeOriginal': '2019-06-12T14:30:00+05:30',
    'XMP-exif:GPSLatitude': -33.9, 'XMP-exif:GPSLongitude': 151.2,
    'XMP-dc:Subject': ['a'],
  });
  assert.throws(() => buildTags({ offset: { value: '+01:00' } }, read({}), PNG), PlanError);
  // An EXIF date in the PNG gives the XMP date its wall time.
  assert.deepEqual(buildTags({ offset: { value: '+01:00' } }, read({ 'ExifIFD:DateTimeOriginal': '2018:01:01 10:00:00' }), PNG),
    { 'XMP-exif:DateTimeOriginal': '2018-01-01T10:00:00+01:00' });
});

// A JPEG that holds every field in several places.
const FULL = {
  'ExifIFD:DateTimeOriginal': '2018:01:01 10:01:00', 'ExifIFD:SubSecTimeOriginal': '25', 'ExifIFD:OffsetTimeOriginal': '+02:00',
  'XMP-exif:DateTimeOriginal': '2018:01:01 10:00:00+02:00', 'XMP-photoshop:DateCreated': '2018:01:01 10:00:00',
  'IPTC:DateCreated': '2018:01:01', 'IPTC:TimeCreated': '10:00:00+02:00',
  'GPS:GPSLatitude': 1, 'GPS:GPSLatitudeRef': 'N', 'GPS:GPSLongitude': 2, 'GPS:GPSLongitudeRef': 'E', 'GPS:GPSAltitude': 5, 'GPS:GPSAltitudeRef': 0,
  'XMP-exif:GPSLatitude': 1, 'XMP-exif:GPSLongitude': 2,
  'IFD0:ImageDescription': 'old', 'XMP-dc:Description': 'old', 'IPTC:Caption-Abstract': 'old',
  'XMP-xmp:Rating': 2, 'IFD0:Rating': 2, 'IFD0:RatingPercent': 25,
  'XMP-dc:Subject': ['x'], 'IPTC:Keywords': 'x',
};

test('JPEG: every copy the file holds is updated, and a stale fraction of a second goes', () => {
  const tags = buildTags({ date: { value: '2019-06-12T14:30:00' }, rating: { value: -1 }, gps: { value: [-1, -2] } }, read(FULL), JPEG);
  assert.deepEqual(tags, {
    'EXIF:DateTimeOriginal': '2019:06:12 14:30:00',
    'EXIF:SubSecTimeOriginal': null,
    'XMP-exif:DateTimeOriginal': '2019-06-12T14:30:00+02:00',
    'XMP-photoshop:DateCreated': '2019-06-12T14:30:00+02:00',
    'IPTC:DateCreated': '2019:06:12', 'IPTC:TimeCreated': '14:30:00+02:00',
    'EXIF:GPSLatitude': 1, 'EXIF:GPSLatitudeRef': 'S', 'EXIF:GPSLongitude': 2, 'EXIF:GPSLongitudeRef': 'W',
    'XMP-exif:GPSLatitude': -1, 'XMP-exif:GPSLongitude': -2,
    // Windows has no "rejected".
    'XMP-xmp:Rating': -1, 'EXIF:Rating': null, 'EXIF:RatingPercent': null,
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

test('removing deletes every copy, a position with its altitude, and nothing the file lacks', () => {
  const plan = { date: { value: null }, gps: { value: null }, description: { value: null }, rating: { value: null }, keywords: { value: null } };
  const tags = buildTags(plan, read(FULL), JPEG);
  assert.ok(Object.values(tags).every(v => v === null));
  assert.deepEqual(Object.keys(tags).sort(), [
    'EXIF:DateTimeOriginal', 'EXIF:GPSAltitude', 'EXIF:GPSAltitudeRef', 'EXIF:GPSLatitude', 'EXIF:GPSLatitudeRef', 'EXIF:GPSLongitude', 'EXIF:GPSLongitudeRef',
    'EXIF:ImageDescription', 'EXIF:Rating', 'EXIF:RatingPercent', 'EXIF:SubSecTimeOriginal',
    'IPTC:Caption-Abstract', 'IPTC:DateCreated', 'IPTC:Keywords', 'IPTC:TimeCreated',
    'XMP-dc:Description', 'XMP-dc:Subject', 'XMP-exif:DateTimeOriginal', 'XMP-exif:GPSLatitude', 'XMP-exif:GPSLongitude',
    'XMP-photoshop:DateCreated', 'XMP-xmp:Rating',
  ]);
  assert.deepEqual(buildTags(plan, read({}), JPEG), {});
  assert.throws(() => buildTags({ keywords: { value: ['x'.repeat(65)] } }, read(FULL), JPEG), /64 bytes/);
});

test('check: values read back, image data the same, and only written or derived tags changed', () => {
  const plan = { rating: { value: 4 }, description: { value: 'New' } };
  const tags = { 'XMP-xmp:Rating': 4, 'EXIF:ImageDescription': 'New' };
  const before = read({ 'IFD0:Make': 'Canon' });
  const after = read({ 'IFD0:Make': 'Canon', 'XMP-xmp:Rating': 4, 'IFD0:ImageDescription': 'New', 'XMP-x:XMPToolkit': 'Image::ExifTool 13.70', 'Composite:Thing': 1 });
  const ok = checkWrite(plan, tags, before, after);
  assert.equal(ok.ok, true, ok.problems.join('\n'));
  assert.deepEqual(ok.fields.map(f => [f.id, f.display]), [['description', 'New'], ['rating', '4 of 5']]);

  const bad = checkWrite(plan, tags, before, read({ ...after.tags, 'IFD0:Make': 'Nikon', 'XMP-dc:Description': 'Other' }, 'other'));
  assert.equal(bad.ok, false);
  assert.match(bad.problems.join('\n'), /image data changed/);
  assert.match(bad.problems.join('\n'), /IFD0:Make changed, but it was not meant to/);
  assert.match(bad.problems.join('\n'), /Description: the file still holds different values/);
  assert.match(checkWrite({ rating: { value: 5 } }, tags, before, after).problems.join(), /Rating did not read back as written/);
});

test('plans: empty, and a key that changes with any value', () => {
  assert.equal(isEmptyPlan(null), true);
  assert.equal(isEmptyPlan({}), true);
  assert.equal(isEmptyPlan({ rating: { choice: 'manual', value: 3 } }), false);
  assert.notEqual(planKey({ rating: { value: 3 } }), planKey({ rating: { value: 4 } }));
  assert.equal(planKey({ rating: { choice: 'manual', value: 3 } }), planKey({ rating: { choice: 'immich', value: 3 } }));
});

// --- Round trips with the real ExifTool ----------------------------------------

const realDir = fileURLToPath(new URL(`../../.cache/tools/exiftool/Image-ExifTool-${TESTED_VERSION}`, import.meta.url));
const hasReal = existsSync(join(realDir, 'exiftool'));
const engine = hasReal ? createMetadataEngine(resolveExifTool({ dir: realDir })) : null;
const needsReal = { skip: !hasReal && 'ExifTool is not in .cache/tools' };
const fixture = (folder, name) => readFileSync(fileURLToPath(new URL(`../fixtures/${folder}/${name}`, import.meta.url)));

async function roundTrip(bytes, type, plan) {
  const before = await engine.read(bytes);
  const tags = buildTags(plan, before, type);
  const after = await engine.read((await engine.write(bytes, tags)).bytes);
  return checkWrite(plan, tags, before, after);
}

const EVERYTHING = {
  date: { value: '2019-06-12T14:30:00' }, offset: { value: '-04:00' }, gps: { value: [0, -79.3871] },
  description: { value: 'Café, 東京' }, rating: { value: -1 }, keywords: { value: ['harbour', 'Ünïcode'] },
};

test('round trip: every field into a JPEG and a PNG, checked by ExifTool', needsReal, async () => {
  for (const [bytes, type] of [[fixture('phase0', 'jpeg_srgb_icc.jpg'), JPEG], [fixture('phase0', 'png_icc.png'), PNG], [fixture('phase0', 'png_rgba_gama.png'), PNG]]) {
    const r = await roundTrip(bytes, type, EVERYTHING);
    assert.equal(r.ok, true, r.problems.join('\n'));
    assert.equal(r.fields.length, 6);
  }
});

test('round trip: a JPEG with copies everywhere is updated, then emptied', needsReal, async () => {
  const seeded = (await engine.write(fixture('phase0', 'jpeg_srgb_icc.jpg'), {
    'EXIF:DateTimeOriginal': '2018:01:01 10:01:00', 'EXIF:SubSecTimeOriginal': '25', 'XMP-exif:DateTimeOriginal': '2018-01-01T10:00:00+02:00',
    'IPTC:DateCreated': '2018:01:01', 'IPTC:TimeCreated': '10:00:00+02:00', 'EXIF:GPSLatitude': 1, 'EXIF:GPSLatitudeRef': 'N',
    'EXIF:GPSLongitude': 2, 'EXIF:GPSLongitudeRef': 'E', 'EXIF:GPSAltitude': 5, 'EXIF:GPSAltitudeRef': 0, 'XMP-exif:GPSLatitude': 1, 'XMP-exif:GPSLongitude': 2,
    'XMP-dc:Description': 'old', 'IPTC:Caption-Abstract': 'old', 'EXIF:Rating': 2, 'EXIF:RatingPercent': 25, 'IPTC:Keywords': ['x'],
  })).bytes;
  const updated = await roundTrip(seeded, JPEG, EVERYTHING);
  assert.equal(updated.ok, true, updated.problems.join('\n'));
  assert.ok(updated.changed.includes('IPTC:TimeCreated'));
  const offsetOnly = await roundTrip(seeded, JPEG, { offset: { value: '+05:30' } });
  assert.equal(offsetOnly.ok, true, offsetOnly.problems.join('\n'));
  const removed = await roundTrip(seeded, JPEG, { date: { value: null }, gps: { value: null }, description: { value: null }, rating: { value: null }, keywords: { value: null } });
  assert.equal(removed.ok, true, removed.problems.join('\n'));
  assert.ok(removed.changed.includes('GPS:GPSAltitude'));
});
