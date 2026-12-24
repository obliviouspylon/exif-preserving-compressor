// A11b: the note about the original on a compressed photo, finding originals
// that came back, and moving them to the trash, against the mock Immich.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startMockImmich, defaultLibrary, uuid, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { memoryStore } from '../helpers/memory-store.js';
import { preparedJob } from '../helpers/prepared-job.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import { COPY_PERMISSIONS, scopeOf } from '../../static/js/immich/replace-plan.js';
import { exportJournal, newAssetId, readJournal } from '../../static/js/immich/journal.js';
import { MARK_KEY, readMark } from '../../static/js/immich/origin-mark.js';
import { uploadBatch } from '../../static/js/immich/upload.js';
import { trashBatch } from '../../static/js/immich/trash.js';
import { findReturned, trashReturned } from '../../static/js/immich/returned.js';

const KEYS = { full: { name: 'Full', permissions: [...READ_ONLY_PERMISSIONS, 'asset.upload', ...COPY_PERMISSIONS, 'asset.delete'] } };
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
async function connect(mode = 'replace') {
  client = createImmichClient({ fetchImpl: (...a) => fetch(...a), apiBase: photo.apiBase });
  assert.equal((await client.connect('full', { immichUrl: 'http://immich.test', mode })).ok, true);
}
// Without the assets that hold the same file as the first one, which a real
// library cannot have.
const library = extra => {
  const all = defaultLibrary(extra);
  return { ...all, assets: all.assets.filter(a => a.n < 9 || a.n >= 100).map(a => (a.n >= 100 ? { ...a, bytes: Buffer.concat([a.bytes, Buffer.from(String(a.n))]) } : a)) };
};
const fresh = () => {
  mock.reset({ library: { ...library(), sharedLinks: [{ n: 1, assets: [4] }] } });
  store = memoryStore();
};
beforeEach(async () => {
  fresh();
  await connect();
});

const options = extra => ({ client, store, wait: async () => {}, lock: (scope, id, fn) => fn(), ...extra });
const inMock = id => mock.state.assets.find(a => a.dto.id === id);
const stored = async job => (await store.jobs(scopeOf(client.state()))).find(j => j.id === job.id);
const routes = () => mock.writes.map(w => w.route);

// Replaces photos and forgets the requests so far.
async function replaced(...numbers) {
  const jobs = [];
  for (const n of numbers) jobs.push(await preparedJob({ client, store, mock }, n));
  await uploadBatch(jobs.map(j => ({ id: j.id, sha256: j.candidate.sha256, assetId: j.source.assetId })), options());
  const done = await trashBatch(jobs.map(j => ({ id: j.id, assetId: j.source.assetId })), options());
  for (const r of done) assert.equal(r.job.state, 'COMPLETE', r.message);
  mock.writes.length = 0;
  return done.map(r => r.job);
}
// Immich empties its trash and the phone uploads the original again, with
// only what the file itself holds.
function comeBack(job) {
  const old = inMock(job.source.assetId);
  mock.state.assets.splice(mock.state.assets.indexOf(old), 1);
  const { dto } = old;
  const back = { ...old, albumIds: [], faces: [], metadata: [], dto: {
    ...dto, id: randomUUID(), isTrashed: false, isFavorite: false, tags: [], exifInfo: { ...dto.exifInfo, rating: null, description: '', latitude: null, longitude: null },
  } };
  mock.state.assets.push(back);
  return back;
}

test('the note is written before the original is moved, read back, and holds no private value', async () => {
  const job = await preparedJob({ client, store, mock }, 1);
  await uploadBatch([{ id: job.id, sha256: job.candidate.sha256, assetId: job.source.assetId }], options());
  mock.writes.length = 0;
  const [r] = await trashBatch([{ id: job.id, assetId: job.source.assetId }], options());
  assert.deepEqual(routes(), ['PUT /assets/{id}/metadata', 'DELETE /assets']);
  const items = await client.metadata(newAssetId(r.job));
  assert.deepEqual(items.map(i => i.key), [MARK_KEY]);
  assert.deepEqual(items[0].value, {
    version: 1, originalSha1: job.source.sha1, originalBytes: job.source.bytes, originalAssetId: job.source.assetId, sha1: job.candidate.sha1,
  });
  assert.ok((await stored(job)).markedAt);
  const scope = scopeOf(client.state());
  const back = await readJournal(exportJournal([await stored(job)]), scope);
  assert.equal(back.jobs[0].markedAt, (await stored(job)).markedAt);
});

test('a note Immich does not keep does not stop the replacement, and a later search adds it', async () => {
  mock.setFault('PUT /assets/{id}/metadata', { status: 500 });
  const [job] = await replaced(1);
  assert.equal(job.markedAt, undefined);
  await connect('read');
  assert.equal((await findReturned(options())).unmarked, 1);
  assert.deepEqual(routes(), []);
  await connect();
  mock.clearFaults();
  assert.equal((await findReturned(options())).unmarked, 0);
  assert.ok(readMark(await client.metadata(newAssetId(job))));
  assert.ok((await stored(job)).markedAt);
});

test('a returned original is found and moved, with this browser\'s journal and without it', async () => {
  for (const journal of [true, false]) {
    fresh();
    const [job, other] = await replaced(1, 6);
    const back = comeBack(job);
    if (!journal) store = memoryStore();
    const steps = new Set();
    const r = await findReturned(options({ onProgress: p => steps.add(p.step) }));
    assert.equal(r.pairs.length, 1);
    const [pair] = r.pairs;
    assert.deepEqual([pair.returnedId, pair.keptId, pair.reasons], [back.dto.id, newAssetId(job), []]);
    assert.match(pair.notes.join(' '), /Another location/);
    assert.ok(steps.has('library') && steps.has('pairs'));
    assert.deepEqual(routes(), [], 'searching changes nothing');
    const [done] = await trashReturned(r.pairs, options());
    assert.equal(done.ok, true, done.message);
    assert.equal(back.dto.isTrashed, true);
    assert.equal(inMock(newAssetId(job)).dto.isTrashed, false);
    assert.equal(inMock(newAssetId(other)).dto.isTrashed, false);
    assert.deepEqual(routes(), ['DELETE /assets']);
    assert.equal((await findReturned(options())).pairs.length, 0);
  }
});

test('an original the user restored is not one that returned', async () => {
  const [job] = await replaced(1);
  inMock(job.source.assetId).dto.isTrashed = false;
  assert.deepEqual((await findReturned(options())).pairs, []);
  store = memoryStore();
  assert.deepEqual((await findReturned(options())).pairs, []);
});

test('a note that does not fit its photo is ignored', async () => {
  const [job] = await replaced(1);
  comeBack(job);
  store = memoryStore();
  const kept = inMock(newAssetId(job));
  const { value } = kept.metadata[0];
  for (const bad of [{ ...value, sha1: 'a'.repeat(40) }, { ...value, originalSha1: 'x' }, { ...value, version: 2 }, { ...value, originalAssetId: 1 }, { ...value, originalSha1: value.sha1 }, {}]) {
    kept.metadata = [{ key: MARK_KEY, value: bad, updatedAt: '2026-12-23T00:00:00.000Z' }];
    assert.deepEqual((await findReturned(options())).pairs, [], JSON.stringify(bad));
  }
});

test('anything the user added to the returned original keeps it', async () => {
  const [job] = await replaced(6);
  const back = comeBack(job);
  const clean = structuredClone(back.dto);
  const face = { ...mock.state.assets.find(a => a.dto.id === uuid('asset', 2)).faces[0], person: { id: uuid('user', 51), name: 'x' } };
  for (const [change, expected] of [
    [() => { back.albumIds = [uuid('album', 2)]; }, /in an album/],
    [() => { back.dto.tags = [mock.state.tags[0]]; }, /a tag/],
    [() => { back.dto.isFavorite = true; }, /favorite/],
    [() => { back.dto.visibility = 'archive'; }, /archived/],
    [() => { back.dto.exifInfo.rating = 5; }, /rating/],
    [() => { back.dto.exifInfo.description = 'Mine'; }, /description/],
    [() => { back.faces = [face]; }, /marked by hand/],
    [() => { back.stackId = uuid('stack', 1); mock.state.stacks = [{ id: back.stackId, primaryAssetId: uuid('asset', 4) }]; }, /in a stack/],
    [() => { mock.state.sharedLinks[0].assetIds.push(back.dto.id); }, /shared link/],
  ]) {
    back.dto = structuredClone(clean);
    back.albumIds = [];
    back.faces = [];
    back.stackId = null;
    mock.state.sharedLinks[0].assetIds = [uuid('asset', 4)];
    const before = (await findReturned(options())).pairs;
    assert.deepEqual(before[0].reasons, []);
    change();
    assert.match((await findReturned(options())).pairs[0].reasons.join(' '), expected);
    // Added after the list was shown.
    const [r] = await trashReturned(before, options());
    assert.equal(r.ok, false);
    assert.match(r.message, expected);
  }
  assert.deepEqual(routes(), []);
});

test('the compressed photo changed, is gone or cannot be shown: the original stays', async () => {
  for (const [change, expected] of [
    [k => { k.dto.isTrashed = true; }, /not there any more/],
    [k => { mock.state.assets.splice(mock.state.assets.indexOf(k), 1); }, /not there any more/],
    [k => { k.dto.checksum = 'AAAAAAAAAAAAAAAAAAAAAAAAAAA='; }, /no pair any more/],
    [() => { mock.setFault('GET /assets/{id}/thumbnail', { status: 404 }); }, /no preview/],
  ]) {
    fresh();
    const [job] = await replaced(1);
    const back = comeBack(job);
    const { pairs } = await findReturned(options());
    change(inMock(newAssetId(job)));
    const [r] = await trashReturned(pairs, options());
    assert.equal(r.ok, false);
    assert.match(r.message, expected);
    assert.equal(back.dto.isTrashed, false);
    assert.deepEqual(routes(), []);
  }
});

test('a lost answer, a refusal, a trash that is off, and a read-only connection', async () => {
  const jobs = await replaced(1, 6);
  const backs = jobs.map(comeBack);
  const { pairs } = await findReturned(options());
  assert.equal(pairs.length, 2);
  const off = { ...client, state: client.state, trashSettings: async () => ({ enabled: false, days: 30, maintenance: false }) };
  assert.match((await trashReturned(pairs, options({ client: off })))[0].message, /deleted for good/);
  mock.setFault('DELETE /assets', { status: 400, body: { message: 'No' } });
  const refused = await trashReturned(pairs, options());
  assert.equal(refused.length, 1, 'the batch stops');
  assert.match(refused[0].message, /did not move/);
  mock.setFault('DELETE /assets', { loseAnswer: true });
  assert.deepEqual((await trashReturned(pairs, options())).map(r => r.ok), [true, true]);
  assert.ok(backs.every(b => b.dto.isTrashed));
  await connect('read');
  assert.match((await trashReturned(pairs, options()))[0].message, /only reads/);
});

test('a library of more than one page, and stopping the search', async () => {
  mock.reset({ library: library({ extra: 1500 }) });
  const [job] = await replaced(1);
  comeBack(job);
  const r = await findReturned(options());
  assert.ok(r.scanned > 1500);
  assert.equal(r.pairs.length, 1);
  const controller = new AbortController();
  await assert.rejects(findReturned(options({ signal: controller.signal, onProgress: () => controller.abort() })), { name: 'AbortError' });
});
