// A11: moving originals to the trash, the check after it, and restoring,
// through the photo server to the mock Immich v4.0.0 server.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMockImmich, defaultLibrary, uuid, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { memoryStore } from '../helpers/memory-store.js';
import { preparedJob } from '../helpers/prepared-job.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import { COPY_PERMISSIONS, scopeOf } from '../../static/js/immich/replace-plan.js';
import { NEXT, isUnclear, isUnfinished, newAssetId } from '../../static/js/immich/journal.js';
import { finishUpload, uploadBatch } from '../../static/js/immich/upload.js';
import { originalGone } from '../../static/js/immich/steps.js';
import { canGiveUp, canRestore, giveUp, restoreOriginal, trashBatch, trashProblem } from '../../static/js/immich/trash.js';

const COPY = [...READ_ONLY_PERMISSIONS, 'asset.upload', ...COPY_PERMISSIONS];
const KEYS = { full: { name: 'Full', permissions: [...COPY, 'asset.delete'] }, copy: { name: 'Copy', permissions: COPY } };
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
const fresh = () => {
  mock.reset({ library: { ...defaultLibrary(), sharedLinks: [{ n: 1, assets: [1, 4] }] } });
  store = memoryStore();
};
beforeEach(async () => {
  fresh();
  await connect();
});

const options = extra => ({ client, store, wait: async () => {}, lock: (scope, id, fn) => fn(), ...extra });
const over = extra => ({ ...client, state: client.state, ...extra });
const stored = async job => (await store.jobs(scopeOf(client.state()))).find(j => j.id === job.id);
const inMock = id => mock.state.assets.find(a => a.dto.id === id);
const original = n => inMock(uuid('asset', n));
const files = async job => Promise.all(['original', 'candidate'].map(async k => !!(await store.blob(job.id, k))));
const MARK = 'PUT /assets/{id}/metadata';
// The note about the original has its own tests in immich-returned.test.js.
const routes = () => mock.writes.map(w => w.route).filter(r => r !== MARK);

// Photos that are uploaded, copied and checked. Forgets the requests so far.
async function verified(...numbers) {
  const jobs = [];
  for (const n of numbers) jobs.push(await preparedJob({ client, store, mock }, n));
  const results = await uploadBatch(jobs.map(j => ({ id: j.id, sha256: j.candidate.sha256, assetId: j.source.assetId })), options());
  for (const r of results) assert.equal(r.job.state, 'VERIFIED', r.message);
  mock.writes.length = 0;
  return results.map(r => r.job);
}
const trash = (jobs, extra) => trashBatch(jobs.map(j => ({ id: j.id, assetId: j.source.assetId })), options(extra));

test('the original goes to the trash, the new photo is checked, and the stored files are removed', async () => {
  const [job] = await verified(1);
  let sent;
  const spy = over({ trashAsset: async id => { sent = (await stored(job)).state; return client.trashAsset(id); } });
  const [r] = await trash([job], { client: spy });
  assert.equal(r.ok, true, r.message);
  assert.equal(sent, 'TRASH_INTENT', 'the journal has it before the request');
  assert.equal(original(1).dto.isTrashed, true);
  const now = inMock(newAssetId(job));
  assert.equal(now.dto.isTrashed, false);
  assert.equal(mock.state.albums[0].albumThumbnailAssetId, now.dto.id);
  assert.deepEqual(routes(), ['DELETE /assets']);
  assert.deepEqual(r.job.events.slice(-4).map(e => e.state), ['TRASH_INTENT', 'TRASHED', 'POSTCHECK_PASSED', 'COMPLETE']);
  assert.deepEqual(await files(job), [false, false]);
  assert.equal(isUnfinished(r.job), false);
});

test('only VERIFIED leads to the trash', () => {
  assert.deepEqual(Object.keys(NEXT).filter(s => NEXT[s].includes('TRASH_INTENT')), ['VERIFIED']);
  assert.deepEqual(Object.keys(NEXT).filter(s => NEXT[s].includes('VERIFIED')), ['VERIFYING']);
});

test('nothing is sent when the trash is off, in maintenance, or the key or connection does not allow it', async () => {
  const [job] = await verified(1);
  for (const [settings, expected] of [
    [{ enabled: false, days: 30, maintenance: false }, /deleted for good/],
    [{ enabled: true, days: 0, maintenance: false }, /deleted for good/],
    [{ enabled: true, days: 30, maintenance: true }, /maintenance/],
  ]) assert.match((await trash([job], { client: over({ trashSettings: async () => settings }) }))[0].message, expected);
  mock.setFault('GET /server/features', { status: 500 });
  assert.equal((await trash([job]))[0].ok, false);
  mock.clearFaults();
  await connect('copy');
  assert.match((await trash([job]))[0].message, /asset\.delete/);
  await connect('full', 'read');
  assert.match((await trash([job]))[0].message, /only reads/);
  await assert.rejects(client.trashAsset(uuid('asset', 1)), { kind: 'read-only' });
  await assert.rejects(client.restoreAsset(uuid('asset', 1)), { kind: 'read-only' });
  assert.match(trashProblem({ mode: 'replace', permissions: ['all'] }, null), /could not be read/);
  assert.deepEqual(routes(), []);
  assert.equal((await stored(job)).state, 'VERIFIED');
});

test('a change since the check keeps the original, and the batch goes on', async () => {
  for (const [change, expected] of [
    [now => { now.dto.tags = []; }, /tags/],
    [now => { now.albumIds = []; }, /albums/],
    [() => { original(1).dto.exifInfo.description = 'Newer'; }, /description/],
    [() => { original(1).dto.isTrashed = true; }, /In trash/],
    [now => { now.dto.isTrashed = true; }, /new asset is in the trash/],
    [now => { now.dto.checksum = 'AAAAAAAAAAAAAAAAAAAAAAAAAAA='; }, /not the file that was uploaded/],
  ]) {
    fresh();
    const jobs = await verified(1, 6);
    change(inMock(newAssetId(jobs[0])));
    const [r, next] = await trash(jobs);
    assert.match(r.message, expected);
    assert.equal(r.ok, false);
    assert.equal(next.job.state, 'COMPLETE', next.message);
    assert.deepEqual(routes(), ['DELETE /assets'], 'only the second one');
    assert.deepEqual(await files(jobs[0]), [true, true]);
  }
});

test('a replacement that can never match can be ended, and changes nothing in Immich', async () => {
  const [job] = await verified(1);
  assert.equal(canGiveUp(job), true);
  original(1).dto.exifInfo.description = 'Newer';
  const [r] = await trash([job]);
  assert.equal(r.job.state, 'PAUSED');
  mock.writes.length = 0;
  const ended = await giveUp(r.job, options());
  assert.deepEqual([ended.ok, ended.job.state, originalGone(ended.job)], [true, 'FAILED_SAFE', false]);
  assert.match(ended.message, /^You ended this replacement\. The original stays/);
  assert.deepEqual([routes(), original(1).dto.isTrashed, inMock(newAssetId(job)).dto.isTrashed], [[], false, false]);
  assert.equal((await giveUp(r.job, options())).ok, false, 'only once');

  fresh();
  const [lost] = await verified(1);
  mock.state.assets.splice(mock.state.assets.indexOf(original(1)), 1);
  const gone = await giveUp(lost, options());
  assert.match(gone.message, /Save it now/);
  assert.equal(originalGone(gone.job), true);
  assert.deepEqual(await files(lost), [true, true]);
});

test('a photo in or after the trash step cannot be given up', async () => {
  const [job] = await verified(1);
  const [r] = await trash([job]);
  assert.equal(canGiveUp(r.job), false);
  assert.equal((await giveUp(r.job, options())).ok, false);
  for (const state of ['TRASH_INTENT', 'TRASHED', 'RESTORE_REQUIRED']) assert.equal(canGiveUp({ ...r.job, state }), false, state);
});

test('a new file Immich cannot show keeps the original', async () => {
  const [job] = await verified(1);
  mock.setFault('GET /assets/{id}/thumbnail', { status: 404 });
  const [r] = await trash([job]);
  assert.match(r.message, /no preview/);
  assert.equal(r.job.state, 'PAUSED');
  assert.deepEqual(routes(), []);
  mock.clearFaults();
  assert.equal((await finishUpload(job, options())).job.state, 'VERIFIED');
  assert.equal((await trash([job]))[0].job.state, 'COMPLETE');
});

test('a lost answer is resolved by looking, and the request is not repeated', async () => {
  const [job] = await verified(1);
  mock.setFault('DELETE /assets', { loseAnswer: true });
  const [r] = await trash([job]);
  assert.equal(r.job.state, 'COMPLETE', r.message);
  assert.equal(r.stop, true, 'the batch stops after it');
  assert.deepEqual(routes(), ['DELETE /assets']);
});

test('a refused or lost request leaves the original, and a new check allows another try', async () => {
  for (const fault of [{ status: 400, body: { message: 'No' } }, { destroy: true }]) {
    fresh();
    const [job] = await verified(1);
    mock.setFault('DELETE /assets', fault);
    const [r] = await trash([job]);
    assert.equal(r.job.state, 'PAUSED');
    assert.match(r.message, /did not move the original/);
    assert.equal(original(1).dto.isTrashed, false);
    mock.clearFaults();
    assert.equal((await finishUpload(job, options())).job.state, 'VERIFIED');
    assert.equal((await trash([job]))[0].job.state, 'COMPLETE');
  }
});

test('a tab closed at any point: "Check again" ends the photo without a second request', async () => {
  for (const state of ['TRASH_INTENT', 'TRASHED', 'POSTCHECK_PASSED']) {
    fresh();
    const [job] = await verified(1);
    let dead = false;
    const dying = { ...store, update: async (id, scope, fn) => {
      if (dead) throw new Error('closed');
      const next = await store.update(id, scope, fn);
      dead = next.state === state;
      return next;
    } };
    // For TRASH_INTENT the request still goes out before the tab is gone.
    await trash([job], { store: dying });
    const left = await stored(job);
    assert.equal(left.state, state);
    assert.equal(isUnclear(left), true);
    const r = await finishUpload(job, options());
    assert.equal(r.job.state, 'COMPLETE', r.message);
    assert.deepEqual(routes(), ['DELETE /assets']);
  }
});

test('the new photo lost something with the original: restoring is offered and works', async () => {
  const [job, second] = await verified(1, 6);
  const harm = over({ trashAsset: async id => {
    await client.trashAsset(id);
    inMock(newAssetId(job)).dto.tags = [];
  } });
  const [r, next] = await trash([job, second], { client: harm });
  assert.equal(next, undefined, 'the batch stops');
  assert.equal(r.job.state, 'RESTORE_REQUIRED');
  assert.match(r.message, /not complete.*tags/);
  assert.deepEqual(await files(job), [true, true]);
  assert.equal((await finishUpload(job, options())).job.state, 'RESTORE_REQUIRED', 'still wrong');
  assert.equal(canRestore(r.job, client.state()), true);
  const back = await restoreOriginal(job, options());
  assert.equal(back.job.state, 'RESTORED', back.message);
  assert.equal(original(1).dto.isTrashed, false);
  assert.equal(inMock(newAssetId(job)).dto.isTrashed, false);
});

test('the check after the trash notices a lost cover, shared link or the new photo itself', async () => {
  for (const [change, expected] of [
    [() => { mock.state.albums[0].albumThumbnailAssetId = null; }, /album cover/],
    [id => { const l = mock.state.sharedLinks[0]; l.assetIds = l.assetIds.filter(x => x !== id); }, /shared links/],
    [id => { mock.state.assets.splice(mock.state.assets.indexOf(inMock(id)), 1); }, /no longer in Immich\. Restore the original/],
  ]) {
    fresh();
    const [job] = await verified(1);
    const harm = over({ trashAsset: async id => { await client.trashAsset(id); change(newAssetId(job)); } });
    const [r] = await trash([job], { client: harm });
    assert.equal(r.job.state, 'RESTORE_REQUIRED');
    assert.match(r.message, expected);
  }
});

test('a finished replacement can be restored while the original is in the trash', async () => {
  const [job] = await verified(1);
  await trash([job]);
  mock.writes.length = 0;
  mock.setFault('POST /trash/restore/assets', { destroy: true });
  const failed = await restoreOriginal(job, options());
  assert.match(failed.message, /still in the trash/);
  assert.equal(failed.job.state, 'RESTORE_REQUIRED');
  mock.clearFaults();
  mock.setFault('POST /trash/restore/assets', { loseAnswer: true });
  assert.equal((await restoreOriginal(job, options())).job.state, 'RESTORED');
  mock.clearFaults();
  assert.equal((await restoreOriginal(job, options())).ok, false, 'nothing left to restore');
});

test('an original that Immich deleted for good, or that the user restored in Immich', async () => {
  const jobs = await verified(1, 6, 3);
  await trash([jobs[0]]);
  mock.state.assets.splice(mock.state.assets.indexOf(original(1)), 1);
  const gone = await restoreOriginal(jobs[0], options());
  assert.match(gone.message, /already deleted/);
  assert.equal(gone.job.state, 'COMPLETE', 'the record does not change');

  await trash([jobs[1]]);
  original(6).dto.isTrashed = false;
  mock.writes.length = 0;
  assert.equal((await restoreOriginal(jobs[1], options())).job.state, 'RESTORED');
  assert.deepEqual(routes(), []);

  // Deleted for good right after the request: the stored copy is kept.
  const vanish = over({ trashAsset: async () => { mock.state.assets.splice(mock.state.assets.indexOf(original(3)), 1); } });
  const [r] = await trash([jobs[2]], { client: vanish });
  assert.equal(r.job.state, 'FAILED_SAFE');
  assert.equal(r.stop, true);
  assert.match(r.message, /still has a copy/);
  assert.deepEqual(await files(jobs[2]), [true, true]);
});

test('stopping lets the photo under way finish, and leaves the rest', async () => {
  const jobs = await verified(1, 6);
  const controller = new AbortController();
  const spy = over({ trashAsset: async id => { controller.abort(); return client.trashAsset(id); } });
  const results = await trash(jobs, { client: spy, signal: controller.signal });
  assert.deepEqual(results.map(r => r.job.state), ['COMPLETE']);
  assert.equal((await stored(jobs[1])).state, 'VERIFIED');
  assert.equal(original(6).dto.isTrashed, false);
});

test('photo server: only one asset at a time, and never for good', async () => {
  const ids = [uuid('asset', 1)];
  const send = body => fetch(`${photo.apiBase}/assets`, { method: 'DELETE', headers: { 'x-api-key': 'full', 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  for (const bad of [{ ids, force: true }, { ids }, { ids, force: 'false' }, { ids: [...ids, uuid('asset', 2)], force: false }, { ids: [], force: false }, { ids, force: false, x: 1 }, '{']) {
    assert.equal((await send(bad)).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(mock.writes, []);
  // The server writes the body anew, so a doubled name cannot mean two things.
  assert.equal((await send(`{"ids":["${ids[0]}"],"force":true,"force":false}`)).status, 204);
  assert.equal((await send({ ids, force: false })).status, 204);
});
