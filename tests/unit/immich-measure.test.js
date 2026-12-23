// A04g: the P0 gate measurement against the mock Immich v4.0.0 server, with
// a fake optimizer.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMockImmich, defaultLibrary } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import { category, rng, sample, savingsEstimate, measureLibrary, censusOf } from '../../static/js/immich/measure.js';

let mock;
let photo;
before(async () => {
  mock = await startMockImmich({ library: defaultLibrary({ extra: 30 }), damage: { 3: 'corrupt' } });
  photo = await startPhotoServer(mock.origin);
});
after(async () => {
  await photo.close();
  await mock.close();
});
beforeEach(() => mock.reset());

async function connected() {
  const fetchImpl = (...a) => fetch(...a);
  const c = createImmichClient({ fetchImpl, apiBase: photo.apiBase });
  assert.equal((await c.connect('test-read-key')).ok, true);
  return c;
}

test('categories, seeded random numbers and sampling without repeats', () => {
  assert.equal(category({ type: 'VIDEO', mime: 'video/mp4' }), 'video');
  assert.equal(category({ type: 'IMAGE', mime: 'image/heic' }), 'heic');
  assert.equal(category({ type: 'IMAGE', mime: 'image/webp' }), 'otherImage');
  const a = rng(42);
  const b = rng(42);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  const picked = sample([1, 2, 3, 4, 5, 6], 4, rng(1));
  assert.equal(new Set(picked).size, 4);
  assert.deepEqual(sample([1, 2], 5, rng(1)).sort(), [1, 2]);
});

test('the savings estimate is a ratio of byte sums, with an interval around it', () => {
  const rows = [
    { originalBytes: 1000, finalBytes: 500 },
    { originalBytes: 3000, finalBytes: 2700 },
    { originalBytes: 2000, finalBytes: 2000 },
  ];
  const e = savingsEstimate(rows, { random: rng(7) });
  assert.ok(Math.abs(e.savedFraction - 800 / 6000) < 1e-12);
  assert.ok(e.low <= e.savedFraction && e.savedFraction <= e.high);
  assert.ok(e.low >= 0 && e.high <= 0.5);
  assert.equal(savingsEstimate([]), null);
});

test('census: counts by format, protection among JPEG and PNG, shared albums', () => {
  const item = (id, mime, extra = {}) => ({ id, mime, type: 'IMAGE', bytes: 100, supported: ['image/jpeg', 'image/png'].includes(mime), protected: false, protection: [], ...extra });
  const c = censusOf([
    item('a', 'image/jpeg'),
    item('b', 'image/png', { protected: true, protection: [{ code: 'edited' }] }),
    item('c', 'image/heic', { supported: false, protected: true, protection: [{ code: 'format' }] }),
    item('d', 'image/jpeg'),
    item('e', 'video/mp4', { type: 'VIDEO', supported: false, bytes: null }),
  ], new Set(['d']));
  assert.equal(c.total, 5);
  assert.equal(c.byCategory.jpeg.count, 2);
  assert.equal(c.byCategory.video.unknownSize, 1);
  assert.equal(c.eligible.count, 3);
  assert.deepEqual(c.protection, { edited: 1 });
  assert.equal(c.sharedAlbum, 1);
  assert.deepEqual(c.passingItems.map(i => i.id), ['a']);
});

test('measureLibrary: census, faces, verified downloads and the projection, with reads only', async () => {
  const c = await connected();
  const optimized = [];
  const optimize = async file => {
    optimized.push(file.name);
    return { status: 'recommended', finalBytes: Math.round(file.size * 0.6), quality: 70, score: 85 };
  };
  const phases = new Set();
  const report = await measureLibrary(c, { sampleSize: 50, seed: 5, optimize, onProgress: p => phases.add(p.phase) });
  assert.deepEqual([...phases], ['census', 'shared', 'sample']);
  // Default library: 14 visible (no trash, locked or hidden), plus 30 extras.
  assert.equal(report.census.total, 44);
  assert.equal(report.census.byCategory.video.count, 1);
  assert.equal(report.census.byCategory.otherImage.count, 1);
  assert.equal(report.census.eligible.count, 42);
  assert.equal(report.census.protection['not-owner'], 1);
  assert.equal(report.census.sharedAlbum, 1);
  // Passing: scene, orient_6, p3_scene, alpha, png_icc, mesh, archived, and the 30 extras.
  assert.equal(report.census.passing.count, 37);
  assert.equal(report.sampleSize, 37);
  assert.equal(report.faces.checked, true);
  assert.equal(report.faces.withManualFaces, 1);
  assert.equal(report.downloadFailures, 1);
  assert.equal(report.sample.find(r => r.download === 'checksum').status, null);
  assert.equal(optimized.length, 36);
  // Every measured, face-free file kept 60 percent, so the estimate is 40 percent.
  assert.ok(Math.abs(report.savings.savedFraction - 0.4) < 0.001);
  assert.ok(report.savings.projectedSavedBytes > 0);
  // No names or IDs unless asked.
  assert.equal(JSON.stringify(report).includes('scene.jpg'), false);
  assert.equal(JSON.stringify(report).includes('a0000000-'), false);
  assert.equal(mock.writes.length, 0);
  assert.deepEqual([...new Set(mock.requests.map(r => r.method))].sort(), ['GET', 'POST']);
});

test('the same seed picks the same sample', async () => {
  const c = await connected();
  const optimize = async file => ({ status: 'no-qualifying-result', finalBytes: file.size });
  const one = await measureLibrary(c, { sampleSize: 5, seed: 9, optimize, includeNames: true, encoder: 'mozjpeg' });
  assert.equal(one.encoder, 'mozjpeg');
  const two = await measureLibrary(c, { sampleSize: 5, seed: 9, optimize, includeNames: true });
  assert.deepEqual(one.sample.map(r => r.assetId), two.sample.map(r => r.assetId));
  assert.equal(two.encoder, 'browser');
  assert.equal(one.savings.savedFraction, 0);
});
