// A09: uploading prepared photos through the photo server to the mock Immich
// v4.0.0 server, with lost answers, refusals and changes in between.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startMockImmich, defaultLibrary, uuid, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { memoryStore } from '../helpers/memory-store.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import { fingerprintOf, scopeOf, snapshotOf } from '../../static/js/immich/replace-plan.js';
import { journalEvent, recordStep } from '../../static/js/immich/journal.js';
import { finishUpload, newAssetId, uploadBatch } from '../../static/js/immich/upload.js';

const KEYS = {
  write: { name: 'Write', permissions: [...READ_ONLY_PERMISSIONS, 'asset.upload'] },
  read: { name: 'Read only', permissions: READ_ONLY_PERMISSIONS },
};
let mock;
let photo;
let client;
let store;
let waits;
before(async () => {
  mock = await startMockImmich({ keys: KEYS, uploads: true });
  photo = await startPhotoServer(mock.origin);
});
after(async () => {
  await photo.close();
  await mock.close();
});
async function connect(key = 'write', mode = 'replace') {
  client = createImmichClient({ fetchImpl: (...a) => fetch(...a), apiBase: photo.apiBase });
  assert.equal((await client.connect(key, { immichUrl: 'http://immich.test', mode })).ok, true);
}
beforeEach(async () => {
  mock.reset({ library: defaultLibrary() });
  store = memoryStore();
  waits = [];
  await connect();
});

const sha = (kind, bytes) => createHash(kind).update(bytes).digest('hex');

// A prepared record for asset n, whose new file is the original with a
// changed last byte: a real JPEG with another checksum.
async function prepared(n) {
  const scope = scopeOf(client.state());
  const id = uuid('asset', n);
  const [asset, albums, faces] = await Promise.all([client.asset(id), client.albums({ assetId: id }), client.faces(id)]);
  const original = Buffer.from(mock.state.assets.find(a => a.dto.id === id).bytes);
  const candidate = Buffer.concat([original.subarray(0, original.length - 20), original.subarray(original.length - 10)]);
  const snapshot = snapshotOf(asset, albums, faces);
  const at = '2026-12-23T10:00:00.000Z';
  const job = {
    id: `70000000-0000-4000-8000-${String(n).padStart(12, '0')}`, ...scope, state: 'CANDIDATE_STAGED', createdAt: at, updatedAt: at,
    source: { assetId: id, name: asset.originalFileName, mime: asset.originalMimeType, bytes: original.length, sha1: sha('sha1', original), checksum: asset.checksum },
    candidate: { name: asset.originalFileName, mime: asset.originalMimeType, bytes: candidate.length, sha1: sha('sha1', candidate), sha256: sha('sha256', candidate), kind: 'compressed', score: 90, metadataFields: [] },
    snapshot, fingerprint: await fingerprintOf(snapshot), events: [journalEvent('CANDIDATE_STAGED', at)],
  };
  await store.stage(job, { original: new Blob([original]), candidate: new Blob([candidate], { type: asset.originalMimeType }) });
  return job;
}
const options = extra => ({ client, store, wait: async ms => { waits.push(ms); }, lock: (scope, id, fn) => fn(), ...extra });
const confirm = jobs => jobs.map(j => ({ id: j.id, sha256: j.candidate.sha256, assetId: j.source.assetId }));
const upload = (jobs, extra) => uploadBatch(confirm(jobs), options(extra));
const stateOf = async job => (await store.jobs(scopeOf(client.state()))).find(j => j.id === job.id);
const inImmich = job => mock.state.assets.filter(a => a.dto.checksum === Buffer.from(job.candidate.sha1, 'hex').toString('base64'));
const uploads = () => mock.writes.filter(w => w.route === 'POST /assets').length;

test('a photo is uploaded as a new asset with its dates and visibility, and the original stays', async () => {
  const job = await prepared(9); // archived
  const before = structuredClone(mock.state.assets.find(a => a.dto.id === uuid('asset', 9)).dto);
  const [r] = await upload([job]);
  assert.equal(r.ok, true, r.message);
  const [created] = inImmich(job);
  assert.equal(r.job.state, 'UPLOAD_VERIFIED');
  assert.equal(newAssetId(r.job), created.dto.id);
  assert.notEqual(created.dto.id, uuid('asset', 9));
  assert.equal(created.dto.visibility, 'archive');
  assert.equal(created.dto.originalFileName, 'archived.jpg');
  assert.equal(created.dto.fileCreatedAt, before.fileCreatedAt);
  assert.deepEqual(mock.state.assets.find(a => a.dto.id === uuid('asset', 9)).dto, before);
  assert.deepEqual(r.job.events.map(e => e.state), ['CANDIDATE_STAGED', 'APPROVED', 'PREFLIGHT_PASSED', 'UPLOAD_INTENT', 'UPLOADED', 'UPLOAD_VERIFIED']);
  assert.deepEqual(mock.writes.map(w => w.route), ['POST /assets']);
  assert.ok(!JSON.stringify(r.job).includes('write'));
});

test('the intent is in the journal before the upload is sent', async () => {
  const job = await prepared(1);
  let seen;
  const spy = { ...client, state: client.state, upload: async (...a) => { seen = (await stateOf(job)).state; return client.upload(...a); } };
  await upload([job], { client: spy });
  assert.equal(seen, 'UPLOAD_INTENT');
});

test('a lost answer: the file is found by its checksum and not sent twice', async () => {
  const job = await prepared(1);
  mock.setFault('POST /assets', { loseAnswer: true });
  const [r] = await upload([job]);
  assert.equal(r.ok, true, r.message);
  assert.equal(uploads(), 1);
  assert.equal(inImmich(job).length, 1);
  assert.ok(r.job.events.some(e => e.state === 'NEEDS_RECONCILIATION'));
});

test('an upload that never arrived: Immich is asked more than once, then the photo can be tried again', async () => {
  const job = await prepared(1);
  mock.setFault('POST /assets', { destroy: true });
  const [r, next] = await upload([job, await prepared(6)]);
  assert.equal(next, undefined, 'the batch stops');
  assert.match(r.message, /^Not uploaded\..*You can try again/);
  assert.equal(r.job.state, 'CANDIDATE_STAGED');
  assert.equal(waits.length, 3);
  mock.clearFaults();
  assert.equal((await upload([job]))[0].ok, true);
});

test('a refusal such as a full quota is checked once and stops the batch', async () => {
  const job = await prepared(1);
  mock.setFault('POST /assets', { status: 400, body: { message: 'Quota has been exceeded!' } });
  const [r] = await upload([job]);
  assert.match(r.message, /Quota has been exceeded/);
  assert.equal(r.job.state, 'CANDIDATE_STAGED');
  assert.deepEqual(waits, []);
});

test('an upload that turns up after a retry was allowed is adopted, not sent again', async () => {
  const job = await prepared(1);
  mock.setFault('POST /assets', { destroy: true });
  await upload([job]);
  mock.clearFaults();
  const candidate = await store.blob(job.id, 'candidate');
  await client.upload({ blob: candidate, name: 'scene.jpg', sha1: job.candidate.sha1, fileCreatedAt: job.snapshot.fileCreatedAt, fileModifiedAt: job.snapshot.fileModifiedAt, visibility: 'timeline' });
  const count = uploads();
  const [r] = await upload([job]);
  assert.equal(r.ok, true, r.message);
  assert.equal(uploads(), count);
});

test('a file Immich already had blocks the photo before anything is sent', async () => {
  const job = await prepared(1);
  const candidate = await store.blob(job.id, 'candidate');
  await client.upload({ blob: candidate, name: 'x.jpg', sha1: job.candidate.sha1, fileCreatedAt: job.snapshot.fileCreatedAt, fileModifiedAt: job.snapshot.fileModifiedAt, visibility: 'timeline' });
  inImmich(job)[0].dto.isTrashed = true;
  const [r] = await upload([job]);
  assert.match(r.message, /already has this exact file in the trash/);
  assert.equal(r.job.state, 'BLOCKED');
  assert.equal(uploads(), 1);
});

test('a duplicate answer to a first upload ends it, with the original untouched', async () => {
  const job = await prepared(1);
  const lies = { ...client, state: client.state, upload: async () => ({ id: uuid('asset', 6), status: 'duplicate', httpStatus: 200 }) };
  const [r] = await upload([job], { client: lies });
  assert.equal(r.job.state, 'FAILED_SAFE');
  assert.equal(r.stop, true);
});

test('a change in Immich after preparing blocks that photo, and the next one goes on', async () => {
  const [a, b] = [await prepared(1), await prepared(6)];
  mock.state.assets.find(x => x.dto.id === uuid('asset', 1)).dto.exifInfo.description = 'New text';
  const [first, second] = await upload([a, b]);
  assert.match(first.message, /changed in Immich after you prepared it/);
  assert.equal(first.job.state, 'BLOCKED');
  assert.equal(second.ok, true, second.message);
  assert.equal(uploads(), 1);
});

test('a background job that only touches updatedAt does not block', async () => {
  const job = await prepared(1);
  Object.assign(mock.state.assets.find(x => x.dto.id === uuid('asset', 1)).dto, { updatedAt: '2030-01-01T00:00:00.000Z' });
  assert.equal((await upload([job]))[0].ok, true);
});

test('damaged or missing stored files, and a list that changed, send nothing', async () => {
  const damaged = await prepared(1);
  const good = await store.blob(damaged.id, 'candidate');
  const broken = { ...store, blob: async (id, kind) => (kind === 'candidate' ? new Blob([good, 'x']) : store.blob(id, kind)) };
  assert.match((await upload([damaged], { store: broken }))[0].message, /stored files are damaged/);
  const missing = await prepared(6);
  assert.match((await upload([missing], { store: { ...store, blob: async () => null } }))[0].message, /no longer in the browser/);
  const changed = await prepared(3);
  const [r] = await uploadBatch([{ ...confirm([changed])[0], sha256: 'other' }], options());
  assert.match(r.message, /changed after you confirmed/);
  assert.equal(uploads(), 0);
});

test('a read-only session cannot upload, whatever the key allows', async () => {
  await connect('write', 'read');
  const job = await prepared(1);
  assert.match((await upload([job]))[0].message, /only reads/);
  await assert.rejects(client.upload({ blob: new Blob(['x']) }), { kind: 'read-only' });
  await connect('read', 'replace');
  assert.match((await upload([await prepared(1)]))[0].message, /lacks asset\.upload/);
  assert.equal(uploads(), 0);
});

test('a new asset that differs from the file sent is reported and ends the replacement', async () => {
  for (const [change, expected] of [
    [a => { a.dto.checksum = 'AAAAAAAAAAAAAAAAAAAAAAAAAAA='; }, /another checksum/],
    [a => { a.dto.exifInfo.exifImageWidth = 5; }, /pixels/],
    [a => { a.bytes = Buffer.concat([a.bytes.subarray(0, -1), Buffer.from([0])]); }, /downloaded from Immich differs/],
  ]) {
    mock.reset({ library: defaultLibrary() });
    store = memoryStore();
    const job = await prepared(1);
    const spy = { ...client, state: client.state, upload: async (...a) => { const r = await client.upload(...a); change(inImmich(job)[0]); return r; } };
    const [r] = await upload([job], { client: spy });
    assert.match(r.message, expected);
    assert.equal(r.job.state, 'FAILED_SAFE');
  }
  mock.reset({ library: defaultLibrary() });
  store = memoryStore();
  const job = await prepared(1);
  const foreign = { ...client, state: client.state, asset: async (...a) => { const d = await client.asset(...a); return d.id === job.source.assetId ? d : { ...d, ownerId: uuid('user', 2) }; } };
  assert.match((await upload([job], { client: foreign }))[0].message, /another account/);
});

test('Immich that is slow to read the file: the record waits, and can be finished later', async () => {
  const job = await prepared(1);
  let ready = false;
  const slow = { ...client, state: client.state, asset: async (...a) => {
    const dto = await client.asset(...a);
    return ready || dto.id === job.source.assetId ? dto : { ...dto, exifInfo: { ...dto.exifInfo, exifImageWidth: null } };
  } };
  const [r] = await upload([job], { client: slow });
  assert.match(r.message, /not finished reading/);
  assert.equal((await stateOf(job)).state, 'UPLOADED');
  ready = true;
  const again = await finishUpload(job, options({ client: slow }));
  assert.equal(again.ok, true, again.message);
  assert.equal(uploads(), 1);
});

test('a closed tab: both an upload that arrived and one that did not are resolved', async () => {
  const scope = scopeOf(client.state());
  const [arrived, lost] = [await prepared(1), await prepared(6)];
  for (const j of [arrived, lost]) for (const s of ['APPROVED', 'PREFLIGHT_PASSED', 'UPLOAD_INTENT']) await recordStep(j.id, scope, s, {}, { store });
  await client.upload({ blob: await store.blob(arrived.id, 'candidate'), name: 'scene.jpg', sha1: arrived.candidate.sha1, fileCreatedAt: arrived.snapshot.fileCreatedAt, fileModifiedAt: arrived.snapshot.fileModifiedAt, visibility: 'timeline' });
  assert.equal((await finishUpload(arrived, options())).job.state, 'UPLOAD_VERIFIED');
  assert.equal((await finishUpload(lost, options())).job.state, 'CANDIDATE_STAGED');
  assert.equal(uploads(), 1);
});

test('stopping lets the running photo finish its request and leaves the rest', async () => {
  const jobs = [await prepared(1), await prepared(6)];
  const controller = new AbortController();
  const spy = { ...client, state: client.state, upload: async (...a) => { controller.abort(); return client.upload(...a); } };
  const results = await upload(jobs, { client: spy, signal: controller.signal });
  assert.equal(results.length, 1);
  assert.equal((await stateOf(jobs[0])).state, 'UPLOADED');
  assert.equal((await stateOf(jobs[1])).state, 'CANDIDATE_STAGED');
  assert.equal(uploads(), 1);
});

test('photo server: an upload needs a form, a size and the page\'s own origin, and arrives byte for byte', async () => {
  const url = `${photo.apiBase}/assets`;
  const form = new FormData();
  const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(3_000_000, 7)]);
  form.append('assetData', new Blob([bytes]), 'big.jpg');
  const headers = { 'x-api-key': 'write' };
  const post = (body, extra = {}) => fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body });
  assert.equal((await post('{}', { 'content-type': 'application/json' })).status, 415);
  assert.equal((await post(form, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', body: form })).status, 403, 'no key');
  const chunked = await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'multipart/form-data; boundary=x' }, body: new Blob(['x']).stream(), duplex: 'half' });
  assert.equal(chunked.status, 411);
  assert.equal(uploads(), 0);
  // The mock needs a JPEG header with a size, so the sample photo is used.
  const job = await prepared(6);
  const blob = await store.blob(job.id, 'candidate');
  const r = await client.upload({ blob, name: 'ü ß.jpg', sha1: job.candidate.sha1, fileCreatedAt: job.snapshot.fileCreatedAt, fileModifiedAt: job.snapshot.fileModifiedAt, visibility: 'timeline' });
  assert.equal(r.httpStatus, 201);
  const stored = mock.state.assets.find(a => a.dto.id === r.id);
  assert.equal(sha('sha1', stored.bytes), job.candidate.sha1);
  assert.equal(stored.dto.originalFileName, 'ü ß.jpg');
});
