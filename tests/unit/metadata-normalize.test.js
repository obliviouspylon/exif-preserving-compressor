// M02: turning embedded tags and Immich values into the same fields, and
// comparing them (static/js/metadata/normalize.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareMetadata, normalizeEmbedded, normalizeImmich, offsetForZone, parseDate, sameWall } from '../../static/js/metadata/normalize.js';

test('dates: EXIF and XMP forms, offsets, fractions, and zero dates as absent', () => {
  assert.deepEqual(parseDate('2019:06:12 14:30:00'), { wall: '2019-06-12T14:30:00', seconds: true, fraction: null, offset: null });
  assert.deepEqual(parseDate('2019:06:12 14:30:00.25-04:00'), { wall: '2019-06-12T14:30:00', seconds: true, fraction: '25', offset: '-04:00' });
  assert.deepEqual(parseDate('2019-06-12T14:30Z'), { wall: '2019-06-12T14:30', seconds: false, fraction: null, offset: '+00:00' });
  assert.equal(parseDate('2019:06:12 14:30:00+0530').offset, '+05:30');
  assert.equal(parseDate('0000:00:00 00:00:00'), null);
  assert.equal(parseDate('yesterday'), null);
  // A date without seconds matches any second of its minute.
  assert.equal(sameWall('2019-06-12T14:30', '2019-06-12T14:30:59'), true);
  assert.equal(sameWall('2019-06-12T14:30:00', '2019-06-12T14:30:01'), false);
});

test('Immich time zones: IANA names by the date, UTC offsets, and none', () => {
  assert.equal(offsetForZone('Europe/Lisbon', '2019-06-12T13:30:00.000Z'), '+01:00');
  assert.equal(offsetForZone('Europe/Lisbon', '2019-01-12T13:30:00.000Z'), '+00:00');
  assert.equal(offsetForZone('America/Toronto', '2019-06-12T18:30:00.000Z'), '-04:00');
  assert.equal(offsetForZone('Asia/Kolkata', '2019-06-12T00:00:00.000Z'), '+05:30');
  assert.equal(offsetForZone('UTC+2'), '+02:00');
  assert.equal(offsetForZone('UTC-9:30'), '-09:30');
  assert.equal(offsetForZone('UTC'), '+00:00');
  assert.equal(offsetForZone(null), null);
  assert.equal(offsetForZone('Not/AZone'), null);
});

// Tags as the photo server returns them (ExifTool -json -a -G1 -s -n).
const TAGS = {
  'File:ImageWidth': 4000, 'File:ImageHeight': 3000,
  'IFD0:Make': 'Canon', 'IFD0:Model': 'Canon EOS R5', 'IFD0:Orientation': 6,
  'ExifIFD:DateTimeOriginal': '2019:06:12 14:30:00', 'ExifIFD:SubSecTimeOriginal': '25', 'ExifIFD:OffsetTimeOriginal': '-04:00',
  'ExifIFD:ExposureTime': 0.008, 'ExifIFD:FNumber': 2.8, 'ExifIFD:ISO': 400, 'ExifIFD:FocalLength': 50,
  'ExifIFD:LensModel': 'RF50mm F1.8 STM', 'ExifIFD:ExifImageWidth': 4000, 'ExifIFD:ExifImageHeight': 3000,
  'GPS:GPSLatitude': 43.6426, 'GPS:GPSLatitudeRef': 'N', 'GPS:GPSLongitude': 79.3871, 'GPS:GPSLongitudeRef': 'W',
  'GPS:GPSAltitude': 76.2, 'GPS:GPSAltitudeRef': 0,
  'XMP-dc:Description': ' Harbour at dusk ', 'XMP-xmp:Rating': 4, 'XMP-dc:Subject': ['harbour', 'Lisbon'],
  'IPTC:Keywords': 'harbour',
  'ICC_Profile:ProfileDescription': 'Display P3',
};

test('embedded: each field from its tags, signed GPS, and conflicts inside the file', () => {
  const f = normalizeEmbedded(TAGS);
  assert.equal(f.date.value, '2019-06-12T14:30:00');
  assert.equal(f.date.display, '2019-06-12 14:30:00.25');
  assert.equal(f.offset.value, '-04:00');
  assert.deepEqual(f.gps.value, [43.6426, -79.3871]);
  assert.equal(f.gps.display, '43.64260, -79.38710');
  assert.equal(f.altitude.display, '76.2 m');
  assert.equal(f.description.value, 'Harbour at dusk');
  assert.equal(f.rating.display, '4 of 5');
  assert.deepEqual(f.keywords.value, ['Lisbon', 'harbour']);
  assert.equal(f.keywords.conflict, true, 'IPTC holds only one of the two XMP keywords');
  assert.equal(f.camera.display, 'Canon EOS R5');
  assert.equal(f.lens.display, 'RF50mm F1.8 STM');
  assert.equal(f.exposure.display, '1/125 s · f/2.8 · ISO 400 · 50 mm');
  assert.equal(f.orientation.display, '6, Rotated 90° clockwise');
  assert.equal(f.dimensions.display, '4000 × 3000');
  assert.equal(f.dimensions.conflict, false);
  assert.equal(f.colour.display, 'Display P3');
  for (const id of ['date', 'offset', 'gps', 'description', 'rating', 'camera']) assert.equal(f[id].conflict, false, id);
});

test('embedded: zero and southern or western positions, XMP disagreeing with EXIF, stale EXIF size', () => {
  const zero = normalizeEmbedded({ 'GPS:GPSLatitude': 0, 'GPS:GPSLatitudeRef': 'S', 'GPS:GPSLongitude': 0, 'GPS:GPSLongitudeRef': 'W' });
  assert.deepEqual(zero.gps.value.map(Math.abs), [0, 0]);
  assert.equal(zero.gps.display, '0.00000, 0.00000');
  const f = normalizeEmbedded({
    'ExifIFD:DateTimeOriginal': '2019:06:12 14:30:00', 'XMP-exif:DateTimeOriginal': '2019:06:12 14:31:00-05:00',
    'GPS:GPSLatitude': 33.9, 'GPS:GPSLatitudeRef': 'S', 'GPS:GPSLongitude': 151.2, 'GPS:GPSLongitudeRef': 'E',
    'XMP-exif:GPSLatitude': -33.9, 'XMP-exif:GPSLongitude': 151.2,
    'File:ImageWidth': 3000, 'File:ImageHeight': 4000, 'ExifIFD:ExifImageWidth': 4000, 'ExifIFD:ExifImageHeight': 3000,
    'GPS:GPSAltitude': 10, 'GPS:GPSAltitudeRef': 1,
  });
  assert.equal(f.date.conflict, true);
  assert.deepEqual(f.date.sources.map(s => s.tag), ['ExifIFD:DateTimeOriginal', 'XMP-exif:DateTimeOriginal']);
  assert.equal(f.offset.value, '-05:00', 'the only offset is the XMP one');
  assert.deepEqual(f.gps.value, [-33.9, 151.2]);
  assert.equal(f.gps.conflict, false);
  assert.equal(f.dimensions.display, '3000 × 4000');
  assert.equal(f.dimensions.conflict, true);
  assert.equal(f.altitude.display, '-10 m');
});

test('embedded: an empty file has every field absent, and a PNG gamma is its colour', () => {
  const f = normalizeEmbedded({});
  for (const [id, field] of Object.entries(f)) if (id !== 'colour') assert.equal(field.value, null, id);
  assert.equal(f.colour.display, 'None, shown as sRGB');
  assert.equal(normalizeEmbedded({ 'PNG:Gamma': 2.2 }).colour.display, 'Gamma 2.2');
  assert.equal(normalizeEmbedded({ 'XMP-xmp:Rating': -1 }).rating.display, 'Rejected');
});

// An asset as GET /assets/{id} answers, trimmed.
const ASSET = {
  localDateTime: '2019-06-12T14:30:00.000Z', width: 4000, height: 3000,
  tags: [{ value: 'Places/Lisbon' }, { value: 'harbour' }],
  exifInfo: {
    dateTimeOriginal: '2019-06-12T18:30:00.000Z', timeZone: 'America/Toronto',
    latitude: 43.642604, longitude: -79.3871, description: 'Harbour at dusk', rating: 4,
    make: 'Canon', model: 'Canon EOS R5', lensModel: 'RF50mm F1.8 STM',
    exposureTime: '1/125', fNumber: 2.8, iso: 400, focalLength: 50, orientation: '6',
  },
};

test('Immich: wall-clock date, offset from the zone, nested tags by last part, exposure as text', () => {
  const f = normalizeImmich(ASSET);
  assert.equal(f.date.value, '2019-06-12T14:30:00');
  assert.equal(f.offset.display, '-04:00 (America/Toronto)');
  assert.deepEqual(f.keywords.value, ['Lisbon', 'harbour']);
  assert.equal(f.keywords.display, 'Places/Lisbon, harbour');
  assert.equal(f.exposure.display, '1/125 s · f/2.8 · ISO 400 · 50 mm');
  assert.equal(f.orientation.value, 6);
  assert.equal(f.colour.unknown, true);
  assert.equal(normalizeImmich({ exifInfo: {} }).keywords.unknown, true, 'no tags in the answer');
});

test('compare: matches within tolerance, conflicts, missing on either side, unknown and not set', () => {
  const rows = Object.fromEntries(compareMetadata(normalizeEmbedded(TAGS), normalizeImmich(ASSET)).map(r => [r.id, r]));
  for (const id of ['date', 'offset', 'gps', 'description', 'rating', 'camera', 'lens', 'exposure', 'orientation', 'dimensions']) {
    assert.equal(rows[id].status, 'match', id);
  }
  assert.equal(rows.keywords.status, 'match');
  assert.ok(rows.keywords.notes[0].includes('XMP-dc:Subject and IPTC:Keywords'));
  assert.equal(rows.colour.status, 'unknown');
  assert.equal(rows.altitude.status, 'unknown');

  const other = normalizeImmich({ ...ASSET, localDateTime: '2019-06-12T15:30:00.000Z', exifInfo: { ...ASSET.exifInfo, latitude: 43.66, rating: null, description: '', lensModel: null } });
  const r2 = Object.fromEntries(compareMetadata(normalizeEmbedded(TAGS), other).map(r => [r.id, r]));
  assert.equal(r2.date.status, 'conflict');
  assert.equal(r2.gps.status, 'conflict');
  assert.equal(r2.rating.status, 'missing-immich');
  assert.equal(r2.description.status, 'missing-immich');

  const bare = Object.fromEntries(compareMetadata(normalizeEmbedded({}), normalizeImmich(ASSET)).map(r => [r.id, r]));
  assert.equal(bare.date.status, 'missing-file');
  assert.match(bare.date.notes.join(' '), /may have taken this one from the file's timestamps/);
  assert.equal(bare.offset.status, 'missing-file');
  const none = Object.fromEntries(compareMetadata(normalizeEmbedded({}), normalizeImmich({ exifInfo: {}, tags: [] })).map(r => [r.id, r]));
  assert.equal(none.lens.status, 'not-set');
  assert.equal(none.keywords.status, 'not-set');
});

test('compare without Immich: file values only, no status', () => {
  const rows = compareMetadata(normalizeEmbedded(TAGS));
  assert.equal(rows.length, 13);
  assert.ok(rows.every(r => r.status === null && r.immich === null));
});
