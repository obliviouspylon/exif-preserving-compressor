// Gallery metadata scan (M02b): what counts as a mismatch, one failure among
// many, cancelling, and the Metadata filter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanMetadata, scanResult, SCAN_CONCURRENCY } from '../../static/js/immich/metadata-scan.js';
import { compareMetadata, normalizeEmbedded, normalizeImmich } from '../../static/js/metadata/normalize.js';
import { applyLocal, hasLocalNarrowing, DEFAULT_FILTERS } from '../../static/js/immich/gallery-model.js';

const TAGS = {
  'ExifIFD:DateTimeOriginal': '2024:05:18 13:00:00',
  'GPS:GPSLatitude': 38.7, 'GPS:GPSLatitudeRef': 'N', 'GPS:GPSLongitude': 9.14, 'GPS:GPSLongitudeRef': 'W',
  'IFD0:Model': 'Some other camera',
};
const ASSET = {
  localDateTime: '2024-05-18T13:00:00.000Z',
  exifInfo: { latitude: 38.7, longitude: -9.14, timeZone: 'Europe/Lisbon', dateTimeOriginal: '2024-05-18T12:00:00.000Z', model: 'EOS R6', description: '' },
};
const result = (tags, asset = ASSET) => scanResult(compareMetadata(normalizeEmbedded(tags), normalizeImmich(asset)));
const item = n => ({ id: String(n), name: `${n}.jpg`, mime: 'image/jpeg', supported: true, bytes: 10, checksum: 'x' });

test('only date, offset, location and description count, and a guessed offset does not', () => {
  assert.deepEqual(result(TAGS), { status: 'match', fields: [] });
  assert.deepEqual(result({ ...TAGS, 'ExifIFD:OffsetTimeOriginal': '+05:00' }).fields, ['UTC offset']);
  assert.deepEqual(result({ ...TAGS, 'GPS:GPSLatitude': 40 }).fields, ['Latitude and longitude']);
  const { 'ExifIFD:DateTimeOriginal': _, ...noDate } = TAGS;
  assert.deepEqual(result(noDate), { status: 'mismatch', fields: ['Capture date and time'] });
  assert.deepEqual(result({ ...TAGS, 'IFD0:ImageDescription': 'Only in the file' }).fields, ['Description']);
});

function fakeClient(calls = []) {
  let active = 0;
  return {
    calls,
    most: 0,
    async original(id) {
      calls.push(id);
      this.most = Math.max(this.most, ++active);
      await new Promise(r => setTimeout(r, 2));
      active--;
      return id === '2' ? { ok: false, code: 'checksum', message: 'The checksum differs.' } : { ok: true, blob: new Blob(['x']) };
    },
    async asset() { return ASSET; },
  };
}

test('one failed photo does not stop the scan, and unsupported ones are skipped', async () => {
  const client = fakeClient();
  const seen = [];
  const r = await scanMetadata([1, 2, 3, 4, 5].map(item).concat({ ...item(6), supported: false }), {
    client, read: async () => ({ tags: TAGS }), onResult: x => seen.push(x),
  });
  assert.deepEqual(r, { total: 5, skipped: 1, match: 4, mismatch: 0, failed: 1 });
  assert.equal(seen.find(x => x.item.id === '2').message, 'The checksum differs.');
  assert.ok(client.most <= SCAN_CONCURRENCY);
});

test('cancelling stops new downloads and records nothing afterwards', async () => {
  const client = fakeClient();
  const controller = new AbortController();
  const seen = [];
  await assert.rejects(scanMetadata([1, 3, 4, 5, 6, 7].map(item), {
    client, read: async () => ({ tags: TAGS }), signal: controller.signal,
    onResult: x => { seen.push(x); controller.abort(); },
  }), { name: 'AbortError' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(seen.length, 1);
  assert.ok(client.calls.length <= 3);
});

test('the Metadata filter uses the comparisons and counts as a local filter', () => {
  const items = [1, 2, 3].map(item);
  const scans = new Map([['1', { status: 'match' }], ['2', { status: 'mismatch' }]]);
  const ids = metadata => applyLocal(items, { ...DEFAULT_FILTERS, metadata }, 'size-desc', scans).map(i => i.id);
  assert.deepEqual(ids('any'), ['1', '2', '3']);
  assert.deepEqual(ids('mismatch'), ['2']);
  assert.deepEqual(ids('none'), ['3']);
  assert.equal(hasLocalNarrowing({ ...DEFAULT_FILTERS, formats: ['jpeg', 'png', 'other'], metadata: 'match' }, 'size-desc'), true);
});
