// A10: copying albums, tags and the other Immich values to the new asset, and
// checking them, against the mock Immich v4.0.0 server.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMockImmich, defaultLibrary, uuid, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { memoryStore } from '../helpers/memory-store.js';
import { preparedJob } from '../helpers/prepared-job.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import { COPY_PERMISSIONS, scopeOf } from '../../static/js/immich/replace-plan.js';
import { exportJournal, isUnclear, isUnfinished, readJournal } from '../../static/js/immich/journal.js';
import { overlap } from '../../static/js/immich/faces.js';
import { wantedValues } from '../../static/js/immich/copy-values.js';
import { canFinish, finishBatch, finishUpload, newAssetId, uploadBatch } from '../../static/js/immich/upload.js';

const KEYS = {
  full: { name: 'Full', permissions: [...READ_ONLY_PERMISSIONS, 'asset.upload', ...COPY_PERMISSIONS] },
  upload: { name: 'Upload', permissions: [...READ_ONLY_PERMISSIONS, 'asset.upload'] },
};
let mock;
let photo;
let client;
let store;
before(async () => {
  mock = await startMockImmich({ keys: KEYS, uploads: true });
  photo = await startPhotoServer(mock.origin);
});
after(async () => {
  await photo.close();
  await mock.close();
});
async function connect(key = 'full', mode = 'replace') {
  client = createImmichClient({ fetchImpl: (...a) => fetch(...a), apiBase: photo.apiBase });
  assert.equal((await client.connect(key, { immichUrl: 'http://immich.test', mode })).ok, true);
}
beforeEach(async () => {
  mock.reset({ library: { ...defaultLibrary(), sharedLinks: [{ n: 1, assets: [1, 4] }, { n: 2, assets: [4] }] } });
  store = memoryStore();
  await connect();
});

const prepared = (n, extra) => preparedJob({ client, store, mock }, n, extra);
const options = extra => ({ client, store, wait: async () => {}, lock: (scope, id, fn) => fn(), ...extra });
const upload = (jobs, extra) => uploadBatch(jobs.map(j => ({ id: j.id, sha256: j.candidate.sha256, assetId: j.source.assetId })), options(extra));
const stored = async job => (await store.jobs(scopeOf(client.state()))).find(j => j.id === job.id);
const inMock = id => mock.state.assets.find(a => a.dto.id === id);
const original = n => inMock(uuid('asset', n));
const created = job => inMock(newAssetId(job));
const routes = () => mock.writes.map(w => w.route);

test('every value reaches the new asset, the cover moves, and the original stays as it was', async () => {
  const job = await prepared(1);
  const earlier = structuredClone(original(1).dto);
  const [r] = await upload([job]);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.job.state, 'VERIFIED');
  const now = created(r.job);
  assert.deepEqual(now.albumIds, [uuid('album', 1)]);
  assert.deepEqual(now.dto.tags.map(t => t.id), [uuid('tag', 1)]);
  assert.equal(now.dto.isFavorite, true);
  for (const k of ['rating', 'description', 'latitude', 'longitude', 'dateTimeOriginal']) assert.equal(now.dto.exifInfo[k], earlier.exifInfo[k], k);
  assert.equal(mock.state.albums[0].albumThumbnailAssetId, now.dto.id);
  assert.deepEqual(mock.state.sharedLinks.map(l => l.assetIds.includes(now.dto.id)), [true, false]);
  assert.deepEqual(original(1).dto, earlier);
  assert.deepEqual(original(1).albumIds, [uuid('album', 1)]);
  assert.deepEqual(routes(), ['POST /assets', 'PUT /assets/copy', 'PATCH /assets/{id}', 'PUT /tags/assets', 'PATCH /albums/{id}']);
  // No link key or password, and no API key, reaches the record.
  assert.doesNotMatch(JSON.stringify(r.job), /secret-link|full/);
});

test('a photo with nothing to copy sends only the upload', async () => {
  const [r] = await upload([await prepared(6)]);
  assert.equal(r.job.state, 'VERIFIED', r.message);
  assert.deepEqual(routes(), ['POST /assets']);
});

test('each change is in the journal before it is sent', async () => {
  const job = await prepared(1);
  const seen = [];
  const spy = { ...client, state: client.state };
  for (const name of ['copyRelations', 'updateAsset', 'tagAsset', 'setAlbumCover']) {
    spy[name] = async (...a) => { seen.push((await stored(job)).events.at(-1).step); return client[name](...a); };
  }
  await upload([job], { client: spy });
  assert.deepEqual(seen, ['albums and shared links', 'latitude, longitude, description, rating, isFavorite', 'tags', 'album cover']);
});

test('a date edited in Immich is restored with its offset', async () => {
  const job = await prepared(6);
  Object.assign(original(6).dto, { localDateTime: '2019-06-12T14:30:00.000Z' });
  original(6).dto.exifInfo.dateTimeOriginal = '2019-06-12T18:30:00.000Z';
  const again = await prepared(6);
  assert.equal(again.id, job.id);
  const [r] = await upload([again]);
  assert.equal(r.job.state, 'VERIFIED', r.message);
  assert.equal(created(r.job).dto.localDateTime, '2019-06-12T14:30:00.000Z');
  assert.equal(created(r.job).dto.exifInfo.dateTimeOriginal, '2019-06-12T18:30:00.000Z');
});

test('values the user changed in the file win over the ones in Immich', async () => {
  const fields = [
    { id: 'date', label: 'Capture date and time', display: 'x', value: '2020-01-02T03:04:05' },
    { id: 'offset', label: 'UTC offset', display: 'x', value: '-04:00' },
    { id: 'gps', label: 'Latitude and longitude', display: 'x', value: [43.6426, -79.3871] },
    { id: 'description', label: 'Description', display: 'x', value: 'New text' },
  ];
  const [r] = await upload([await prepared(1, { metadataFields: fields })]);
  assert.equal(r.job.state, 'VERIFIED', r.message);
  const { dto } = created(r.job);
  assert.equal(dto.localDateTime, '2020-01-02T03:04:05.000Z');
  assert.equal(dto.exifInfo.dateTimeOriginal, '2020-01-02T07:04:05.000Z');
  assert.deepEqual([dto.exifInfo.latitude, dto.exifInfo.longitude, dto.exifInfo.description], [43.6426, -79.3871, 'New text']);
  assert.equal(original(1).dto.exifInfo.description, 'Harbour at dusk');
});

test('wanted values: removed ones, and older records that hold no value', () => {
  const source = original(1).dto;
  const want = (...fields) => wantedValues(source, fields);
  assert.equal(want({ id: 'date', value: null }).taken, undefined);
  assert.deepEqual(want({ id: 'gps', value: null }).position, [null, null]);
  assert.equal(want({ id: 'description', value: null }).description, '');
  const old = want({ id: 'date' }, { id: 'gps' }, { id: 'description' });
  assert.deepEqual([old.taken, old.position, old.description], [undefined, undefined, undefined]);
  assert.equal(want().description, 'Harbour at dusk');
});

test('a lost answer: Immich is read again and only the missing changes are sent', async () => {
  const job = await prepared(1);
  mock.setFault('PATCH /assets/{id}', { loseAnswer: true });
  const [r, next] = await upload([job, await prepared(6)]);
  assert.equal(next, undefined, 'the batch stops');
  assert.equal(r.job.state, 'NEEDS_RECONCILIATION');
  assert.equal(isUnclear(r.job), true);
  mock.clearFaults();
  mock.writes.length = 0;
  const again = await finishUpload(r.job, options());
  assert.equal(again.job.state, 'VERIFIED', again.message);
  assert.deepEqual(routes(), ['PUT /tags/assets', 'PATCH /albums/{id}']);
});

test('a refused change pauses the photo with the reason', async () => {
  const job = await prepared(1);
  mock.setFault('PUT /tags/assets', { status: 400, body: { message: 'No tags today' } });
  const [r] = await upload([job]);
  assert.equal(r.job.state, 'PAUSED');
  assert.match(r.message, /refused a change \(tags\).*No tags today/);
  assert.equal(isUnclear(r.job), false);
  mock.clearFaults();
  assert.equal((await finishUpload(job, options())).job.state, 'VERIFIED');
});

test('a success answer without an effect is noticed', async () => {
  const job = await prepared(1);
  const quiet = { ...client, state: client.state, tagAsset: async () => {} };
  const [r] = await upload([job], { client: quiet });
  assert.equal(r.job.state, 'PAUSED');
  assert.equal(r.stop, true);
  assert.match(r.message, /does not show these on the new photo yet: tags\./);
});

test('a value that Immich undoes for a moment needs two clean reads', async () => {
  const job = await prepared(1);
  const waits = [];
  const wait = async ms => {
    waits.push(ms);
    const { dto } = created(await stored(job));
    if (waits.length === 1) dto.exifInfo.rating = null;
    if (waits.length === 2) dto.exifInfo.rating = 4;
  };
  const [r] = await upload([job], { wait });
  assert.equal(r.job.state, 'VERIFIED', r.message);
  assert.equal(waits.length, 3);
});

test('a tag or camera value the original does not have pauses that photo only', async () => {
  for (const [change, expected] of [
    [dto => { dto.tags = [mock.state.tags[1]]; }, /a tag that the original does not have/],
    [dto => { dto.exifInfo.model = 'Other'; }, /other camera values.*model/],
    [dto => { dto.exifInfo.latitude = dto.exifInfo.longitude = 5; }, /a location that it should not have/],
  ]) {
    mock.reset({ library: defaultLibrary() });
    store = memoryStore();
    const spy = { ...client, state: client.state, upload: async (...a) => { const u = await client.upload(...a); if (mock.state.assets.length === 18) change(inMock(u.id).dto); return u; } };
    const [r, next] = await upload([await prepared(6), await prepared(3)], { client: spy });
    assert.match(r.message, expected);
    assert.equal(r.job.state, 'PAUSED');
    assert.equal(next.job.state, 'VERIFIED', next.message);
  }
});

const [ann, bob] = [uuid('user', 51), uuid('user', 52)].map(id => ({ id, name: 'x' }));
let faceCount = 0;
const face = (person, x, { size = 40, scale = 1, sourceType = 'machine-learning' } = {}) => ({
  id: uuid('key', 500 + ++faceCount), sourceType, person, imageWidth: 400 * scale, imageHeight: 300 * scale,
  boundingBoxX1: x * scale, boundingBoxY1: 10 * scale, boundingBoxX2: (x + size) * scale, boundingBoxY2: (10 + size) * scale,
});
// Immich finds these faces on the new photo during the wait number `at`.
const finds = (job, faces, at = 1) => {
  let n = 0;
  return async () => { if (++n === at) created(await stored(job)).faces.push(...faces); };
};
const peopleOn = job => created(job).faces.map(f => f.person?.id ?? null);

test('people go to the faces in the same place, also when Immich names them differently', async () => {
  // Measured at another size, slightly shifted, one unnamed and one wrong.
  original(6).faces = [face(ann, 10), face(bob, 100), face(null, 200)];
  const job = await prepared(6);
  const [r] = await upload([job], { wait: finds(job, [face(null, 202, { scale: 2 }), face(ann, 102, { scale: 2 }), face(null, 11, { scale: 2 })], 2) });
  assert.equal(r.job.state, 'VERIFIED', r.message);
  assert.deepEqual(peopleOn(r.job), [null, bob.id, ann.id]);
  assert.deepEqual(routes(), ['POST /assets', 'PUT /faces/{id}', 'PUT /faces/{id}']);
});

test('a hand-marked face that Immich does not find is added in the same place', async () => {
  original(6).faces = [face(ann, 10), face(bob, 100, { sourceType: 'manual' })];
  const job = await prepared(6);
  const [r] = await upload([job], { wait: finds(job, [face(ann, 10)]) });
  assert.equal(r.job.state, 'VERIFIED', r.message);
  assert.deepEqual(peopleOn(r.job), [ann.id, bob.id]);
  assert.equal(overlap(created(r.job).faces[1], original(6).faces[1]), 1);
  assert.deepEqual(routes(), ['POST /assets', 'POST /faces']);
});

test('only hand-marked faces: they are added after the wait', async () => {
  original(6).faces = [face(ann, 10, { sourceType: 'manual' })];
  const waits = [];
  const [r] = await upload([await prepared(6)], { wait: async ms => { waits.push(ms); } });
  assert.equal(r.job.state, 'VERIFIED', r.message);
  assert.deepEqual(waits.slice(0, 5), [1000, 2000, 4000, 8000, 15000]);
  assert.deepEqual(peopleOn(r.job), [ann.id]);
});

test('Immich has not looked for faces: the photo waits, the batch goes on, and an hour later they are added', async () => {
  original(6).faces = [face(ann, 10)];
  const job = await prepared(6);
  const [r, next] = await upload([job, await prepared(3)]);
  assert.match(r.message, /not looked for faces/);
  assert.equal(r.job.state, 'PAUSED');
  assert.equal(next.ok, true, 'the batch goes on');
  assert.equal(routes().includes('POST /faces'), false);
  const late = await finishUpload(job, options({ now: () => Date.now() + 2 * 3600_000 }));
  assert.equal(late.job.state, 'VERIFIED', late.message);
  assert.deepEqual(peopleOn(late.job), [ann.id]);
});

test('a lost answer to an added face does not add it twice', async () => {
  original(6).faces = [face(ann, 10, { sourceType: 'manual' })];
  const job = await prepared(6);
  mock.setFault('POST /faces', { loseAnswer: true });
  assert.equal((await upload([job]))[0].job.state, 'NEEDS_RECONCILIATION');
  mock.clearFaults();
  const r = await finishUpload(job, options());
  assert.equal(r.job.state, 'VERIFIED', r.message);
  assert.deepEqual(peopleOn(r.job), [ann.id]);
});

test('a person only on the new photo pauses it, and two faces in one place keep their people', async () => {
  original(6).faces = [face(ann, 10), face(bob, 10)];
  const job = await prepared(6);
  const [r] = await upload([job], { wait: finds(job, [face(bob, 10), face(ann, 10), face({ ...ann, id: uuid('user', 53) }, 200)]) });
  assert.match(r.message, /a person on the new photo who is not on the original/);
  assert.equal(r.job.state, 'PAUSED');
  assert.deepEqual(routes(), ['POST /assets']);
  created(r.job).faces.pop();
  assert.equal((await finishUpload(job, options())).job.state, 'VERIFIED');
});

test('the new or the original asset changed by someone: nothing more is sent', async () => {
  const cases = [
    [j => { created(j).dto.isTrashed = true; }, 'FAILED_SAFE', /in the trash/],
    [j => { mock.state.assets.splice(mock.state.assets.indexOf(created(j)), 1); }, 'FAILED_SAFE', /no longer in Immich/],
    [() => { original(1).dto.isTrashed = true; }, 'PAUSED', /./],
    [() => { mock.state.albums[0].shared = true; }, 'PAUSED', /shared with other people/],
  ];
  for (const [change, state, expected] of cases) {
    mock.reset({ library: defaultLibrary() });
    store = memoryStore();
    await connect('upload');
    const [r] = await upload([await prepared(1)]);
    assert.equal(r.job.state, 'UPLOAD_VERIFIED');
    change(r.job);
    await connect();
    mock.writes.length = 0;
    const after = await finishUpload(r.job, options());
    assert.equal(after.job.state, state, after.message);
    assert.match(after.message, expected);
    assert.deepEqual(routes(), []);
  }
});

test('a key that can only upload stops there, and a better key finishes the photos later', async () => {
  await connect('upload');
  const jobs = [await prepared(1), await prepared(6)];
  const results = await upload(jobs);
  assert.deepEqual(results.map(r => r.job.state), ['UPLOAD_VERIFIED', 'UPLOAD_VERIFIED']);
  assert.equal(isUnfinished(results[0].job), false);
  assert.equal(canFinish(results[0].job, client.state()), false);
  assert.deepEqual(routes(), ['POST /assets', 'POST /assets']);
  await connect();
  assert.equal(canFinish(results[0].job, client.state()), true);
  const done = await finishBatch(jobs, options());
  assert.deepEqual(done.map(r => r.job.state), ['VERIFIED', 'VERIFIED']);
  assert.equal(canFinish(done[0].job, client.state()), false);
  mock.writes.length = 0;
  assert.match((await finishUpload(jobs[0], options())).message, /nothing to check/);
  assert.deepEqual(routes(), []);
});

test('a tab closed in the middle, also when it was closed between two steps', async () => {
  for (const state of ['MIGRATING', 'MIGRATED', 'VERIFYING']) {
    mock.reset({ library: defaultLibrary() });
    store = memoryStore();
    const job = await prepared(1);
    // The tab goes away right after this state is written.
    const dying = { ...store, update: async (id, scope, fn) => {
      const next = await store.update(id, scope, fn);
      if (next.state === state) throw new Error('closed');
      return next;
    } };
    assert.equal((await upload([job], { store: dying }))[0].job.state, state);
    const r = await finishUpload(job, options());
    assert.equal(r.job.state, 'VERIFIED', r.message);
  }
});

test('a read-only session sends none of the changes', async () => {
  await connect('full', 'read');
  const id = uuid('asset', 1);
  await assert.rejects(client.copyRelations(id, uuid('asset', 6)), { kind: 'read-only' });
  await assert.rejects(client.updateAsset(id, { rating: 1 }), { kind: 'read-only' });
  await assert.rejects(client.tagAsset(id, [uuid('tag', 1)]), { kind: 'read-only' });
  await assert.rejects(client.setAlbumCover(uuid('album', 1), id), { kind: 'read-only' });
  await connect();
  await assert.rejects(client.updateAsset(id, { visibility: 'locked' }), /does not change visibility/);
  assert.deepEqual(routes(), []);
});

test('the journal keeps the changed values, and refuses damaged ones', async () => {
  const field = { id: 'gps', label: 'Latitude and longitude', display: '1, 2', value: [1, 2] };
  const job = await prepared(1, { metadataFields: [field] });
  const read = async f => (await readJournal(exportJournal([{ ...job, candidate: { ...job.candidate, metadataFields: [f] } }]), scopeOf(client.state()))).jobs[0].candidate.metadataFields[0];
  assert.deepEqual(await read(field), field);
  await assert.rejects(read({ ...field, value: 'north' }), /damaged/);
  await assert.rejects(read({ ...field, id: 'date', value: 'yesterday' }), /damaged/);
});
