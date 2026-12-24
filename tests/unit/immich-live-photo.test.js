// A13: live photos and motion photos against the mock Immich. The new photo
// is linked to the video of the original, and the video is never lost.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMockImmich, defaultLibrary, uuid, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { memoryStore } from '../helpers/memory-store.js';
import { sha } from '../helpers/prepared-job.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import { COPY_PERMISSIONS, restoreList, scopeOf } from '../../static/js/immich/replace-plan.js';
import { itemFor, itemForJob, replaceItems } from '../../static/js/immich/replace-run.js';
import { restoreOriginal } from '../../static/js/immich/trash.js';
import { comparePair } from '../../static/js/immich/returned.js';

const KEYS = { full: { name: 'Full', permissions: [...READ_ONLY_PERMISSIONS, 'asset.upload', ...COPY_PERMISSIONS, 'asset.delete'] } };
const PHOTO = uuid('asset', 12);
const VIDEO = uuid('asset', 13);
const MP4 = Buffer.from('\0\0\0\x18ftypmp42 the moving part');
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

// inside: the video in the JPEG, null for a photo with a separate video.
async function library({ inside = null, linked = MP4 } = {}) {
  const all = defaultLibrary();
  const assets = all.assets.filter(a => a.n === 12 || a.n === 13).map(a => ({ ...a }));
  assets[1].bytes = linked;
  if (inside) assets[0].bytes = Buffer.concat([assets[0].bytes, Buffer.from('MotionPhoto_Data'), inside]);
  mock.reset({ library: { ...all, assets } });
  mock.clearFaults();
  store = memoryStore();
  client = createImmichClient({ fetchImpl: (...a) => fetch(...a), apiBase: photo.apiBase });
  assert.equal((await client.connect('full', { immichUrl: 'http://immich.test', mode: 'replace' })).ok, true);
}
beforeEach(() => library());

const options = () => ({ client, store, wait: async () => {}, lock: (scope, id, fn) => fn() });
const inMock = id => mock.state.assets.find(a => a.dto.id === id);
const copy = () => mock.state.assets.find(a => a.dto.type === 'IMAGE' && a.dto.id !== PHOTO);
const stored = async () => (await store.jobs(scopeOf(client.state())))[0];

// The new file loses ten bytes of its picture and keeps what follows it.
function approved(change = b => b) {
  const asset = inMock(PHOTO);
  const bytes = Buffer.from(asset.bytes);
  const at = bytes.indexOf('MotionPhoto_Data');
  const end = at === -1 ? bytes.length : at;
  const small = change(Buffer.concat([bytes.subarray(0, end - 20), bytes.subarray(end - 10)]));
  const type = 'image/jpeg';
  const blob = Object.assign(new Blob([small], { type }), { sha256: sha('sha256', small), generation: 1, qualityTag: 80 });
  return {
    name: 'live.jpg', type, size: bytes.length, fileObj: new Blob([bytes], { type }), decision: 'accepted_compressed', compressedBlob: blob, jpegEncoder: 'browser',
    source: { kind: 'immich', assetId: PHOTO, checksum: asset.dto.checksum, sha1: sha('sha1', bytes), sha1Verified: true, scope: scopeOf(client.state()) },
    evidence: { decision: 'accepted_compressed', candidateSha256: blob.sha256, candidateGeneration: 1, scoreStatus: 'ready', scope: 'full', ssimulacra2: 90, algorithm: 'x' },
  };
}
async function run(item = itemFor(approved())) {
  await replaceItems([item], options());
  return item;
}

for (const [name, inside] of [['a live photo with a separate video', null], ['a motion photo with the video inside', MP4]]) {
  test(`${name} is replaced, and both photos hold the same video`, async () => {
    await library({ inside });
    const item = await run();
    assert.equal(item.status, 'done', item.message);
    assert.deepEqual([copy().dto.livePhotoVideoId, inMock(PHOTO).dto.livePhotoVideoId], [VIDEO, VIDEO]);
    assert.deepEqual([inMock(PHOTO).dto.isTrashed, inMock(VIDEO).dto.isTrashed, inMock(VIDEO).dto.visibility], [true, false, 'hidden']);
    assert.equal(mock.state.assets.length, 3, 'no second video');
    assert.equal(mock.writes.filter(w => w.route === 'PATCH /assets/{id}').length, 0, 'the upload itself sets the link');
    const job = await stored();
    assert.ok(restoreList(job.snapshot).includes('live photo video'));

    assert.equal((await restoreOriginal(job, options())).ok, true);
    assert.deepEqual([inMock(PHOTO).dto.isTrashed, inMock(PHOTO).dto.livePhotoVideoId], [false, VIDEO]);
  });
}

test('a motion photo whose inside video is another one is not uploaded', async () => {
  // Immich would delete the video it shows for the original.
  await library({ inside: Buffer.from('\0\0\0\x18ftypmp42 something else!') });
  const item = await run();
  assert.deepEqual([item.status, item.rejected], ['kept', true]);
  assert.match(item.message, /not the one Immich shows/);
  assert.equal(mock.writes.length, 0);
  assert.ok(inMock(VIDEO));
});

test('a video that is gone, in the trash or not a video blocks the photo', async () => {
  const cases = [
    [() => { mock.state.assets.splice(mock.state.assets.indexOf(inMock(VIDEO)), 1); }, /no longer in Immich/],
    [() => { inMock(VIDEO).dto.isTrashed = true; }, /in the trash/],
    [() => { inMock(VIDEO).dto.isOffline = true; }, /cannot find the file/],
    [() => { inMock(VIDEO).dto.type = 'IMAGE'; }, /not a video of your account/],
  ];
  for (const [change, message] of cases) {
    await library();
    change();
    const item = await run();
    assert.equal(item.status, 'kept');
    assert.match(item.message, message);
    assert.equal(mock.writes.length, 0);
  }
});

test('a link that Immich dropped is set again, and another video stops the photo', async () => {
  const { upload } = client;
  const afterUpload = change => {
    client = { ...client, state: client.state, upload: async (...a) => { const r = await upload(...a); change(); return r; } };
  };
  afterUpload(() => { copy().dto.livePhotoVideoId = null; });
  const item = await run();
  assert.equal(item.status, 'done', item.message);
  assert.equal(copy().dto.livePhotoVideoId, VIDEO);

  await library();
  const second = client.upload;
  client = { ...client, state: client.state, upload: async (...a) => { const r = await second(...a); copy().dto.livePhotoVideoId = uuid('asset', 99); return r; } };
  const other = await run();
  assert.equal(other.status, 'attention');
  assert.match(other.message, /another video/);
  assert.equal(inMock(PHOTO).dto.isTrashed, false);
});

test('the video going missing after the trash step asks to restore the original', async () => {
  const { trashAsset } = client;
  client = { ...client, state: client.state, trashAsset: async id => {
    await trashAsset(id);
    mock.state.assets.splice(mock.state.assets.indexOf(inMock(VIDEO)), 1);
    for (const a of mock.state.assets) a.dto.livePhotoVideoId = null;
  } };
  const item = await run();
  assert.equal(item.status, 'attention');
  assert.equal((await stored()).state, 'RESTORE_REQUIRED');
  assert.match(item.message, /video of this live photo is no longer in Immich/);
  assert.ok(itemForJob(await stored()));
});

test('a returned live photo stays when the compressed one lacks its video', () => {
  const side = livePhotoVideoId => ({ asset: { id: 'x', livePhotoVideoId, exifInfo: {} }, albums: [], faces: [] });
  assert.match(comparePair(side(VIDEO), side(null), []).reasons.join(), /does not have its video/);
  assert.deepEqual(comparePair(side(VIDEO), side(VIDEO), []).reasons, []);
});
