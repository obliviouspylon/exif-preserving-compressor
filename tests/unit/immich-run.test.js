// The one-button replacement (replace-run.js) against the mock Immich:
// prepare, upload, copy, check and trash, one photo after the other.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMockImmich, defaultLibrary, uuid, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { memoryStore } from '../helpers/memory-store.js';
import { preparedJob, sha } from '../helpers/prepared-job.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import { COPY_PERMISSIONS, scopeOf } from '../../static/js/immich/replace-plan.js';
import { itemFor, itemForJob, replaceItems } from '../../static/js/immich/replace-run.js';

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
beforeEach(async () => {
  const all = defaultLibrary();
  mock.reset({ library: { ...all, assets: all.assets.filter(a => a.n < 9) } });
  mock.clearFaults();
  store = memoryStore();
  client = createImmichClient({ fetchImpl: (...a) => fetch(...a), apiBase: photo.apiBase });
  assert.equal((await client.connect('full', { immichUrl: 'http://immich.test', mode: 'replace' })).ok, true);
});

const options = extra => ({ client, store, wait: async () => {}, lock: (scope, id, fn) => fn(), ...extra });
const inMock = id => mock.state.assets.find(a => a.dto.id === id);
const stored = async () => store.jobs(scopeOf(client.state()));
const routes = () => mock.writes.map(w => w.route);

// An approved photo of the compressor. The new file is the original without
// ten bytes near its end, so its metadata is the original's.
function approved(n) {
  const asset = inMock(uuid('asset', n));
  const bytes = Buffer.from(asset.bytes);
  const small = Buffer.concat([bytes.subarray(0, bytes.length - 20), bytes.subarray(bytes.length - 10)]);
  const type = asset.dto.originalMimeType;
  const blob = new Blob([small], { type });
  Object.assign(blob, { sha256: sha('sha256', small), generation: 1, qualityTag: 80 });
  return {
    name: asset.dto.originalFileName, type, size: bytes.length, fileObj: new Blob([bytes], { type }), decision: 'accepted_compressed', compressedBlob: blob, jpegEncoder: 'browser',
    source: { kind: 'immich', assetId: asset.dto.id, checksum: asset.dto.checksum, sha1: sha('sha1', bytes), sha1Verified: true, scope: scopeOf(client.state()) },
    evidence: { decision: 'accepted_compressed', candidateSha256: blob.sha256, candidateGeneration: 1, scoreStatus: 'ready', scope: 'full', ssimulacra2: 90, algorithm: 'x' },
  };
}

test('approved photos are replaced from start to end, one after the other', async () => {
  const items = [approved(1), approved(6)].map(itemFor);
  const seen = [];
  assert.deepEqual(await replaceItems(items, options({ onUpdate: u => seen.push(u.index + u.part) })), { stopped: null });
  assert.deepEqual(items.map(i => [i.status, i.message]), [['done', ''], ['done', '']]);
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b), 'the progress never goes back');
  assert.equal(seen.at(-1), 2);
  for (const n of [1, 6]) assert.equal(inMock(uuid('asset', n)).dto.isTrashed, true);
  const order = routes().filter(r => r === 'POST /assets' || r === 'DELETE /assets');
  assert.deepEqual(order, ['POST /assets', 'DELETE /assets', 'POST /assets', 'DELETE /assets']);
  const jobs = await stored();
  assert.deepEqual(jobs.map(j => j.state), ['COMPLETE', 'COMPLETE']);
  assert.equal((await store.withFiles(jobs.map(j => j.id))).size, 0);
});

test('a photo that cannot be replaced stays as it was, and the next one goes on', async () => {
  const [bigger, changed, good] = [approved(1), approved(2), approved(6)];
  bigger.evidence.scope = 'preview';
  const items = [bigger, changed, good].map(itemFor);
  changed.compressedBlob = new Blob(['other']);
  assert.equal((await replaceItems(items, options())).stopped, null);
  assert.deepEqual(items.map(i => i.status), ['kept', 'kept', 'done']);
  assert.match(items[0].message, /no full-resolution score/);
  assert.match(items[1].message, /changed your decision/);
  assert.equal(inMock(uuid('asset', 1)).dto.isTrashed, false);
  assert.equal((await stored()).length, 1, 'nothing is left in the browser for the other two');
});

test('a fault stops the run, and trying again finishes it without a second upload', async () => {
  const items = [approved(1), approved(6)].map(itemFor);
  mock.setFault('PUT /assets/copy', { status: 500 });
  const { stopped } = await replaceItems(items, options());
  assert.ok(stopped);
  assert.deepEqual(items.map(i => i.status), ['attention', 'queued']);
  assert.equal(inMock(uuid('asset', 1)).dto.isTrashed, false);
  mock.clearFaults();
  assert.deepEqual(await replaceItems(items, options()), { stopped: null });
  assert.deepEqual(items.map(i => i.status), ['done', 'done']);
  assert.equal(routes().filter(r => r === 'POST /assets').length, 2);
});

test('an upload Immich refuses can be tried again', async () => {
  const items = [itemFor(approved(1))];
  mock.setFault('POST /assets', { status: 400, body: { message: 'No' } });
  assert.ok((await replaceItems(items, options())).stopped);
  assert.equal(items[0].status, 'kept');
  mock.clearFaults();
  await replaceItems(items, options());
  assert.equal(items[0].status, 'done');
});

test('a photo Immich has not read yet waits without stopping the others', async () => {
  const items = [approved(1), approved(6)].map(itemFor);
  let first = true;
  const slow = { ...client, state: client.state, asset: async (...a) => {
    const dto = await client.asset(...a);
    const isNew = first && !defaultLibrary().assets.some(x => uuid('asset', x.n) === dto.id);
    return isNew ? { ...dto, exifInfo: { ...dto.exifInfo, exifImageWidth: null, exifImageHeight: null } } : dto;
  } };
  const upload = client.upload;
  let uploads = 0;
  slow.upload = async (...a) => { first = ++uploads === 1; return upload(...a); };
  assert.deepEqual(await replaceItems(items, options({ client: slow })), { stopped: null });
  assert.deepEqual(items.map(i => i.status), ['waiting', 'done']);
  assert.equal(inMock(uuid('asset', 1)).dto.isTrashed, false);
  await replaceItems([items[0]], options());
  assert.equal(items[0].status, 'done');
  assert.equal(uploads, 2);
});

test('a record of an earlier run is finished from the journal alone', async () => {
  const job = await preparedJob({ client, store, mock }, 1);
  const item = itemForJob(job);
  mock.setFault('DELETE /assets', { status: 400, body: { message: 'No' } });
  assert.ok((await replaceItems([item], options())).stopped);
  assert.equal(item.status, 'attention');
  mock.clearFaults();
  const again = itemForJob((await stored())[0]);
  await replaceItems([again], options());
  assert.equal(again.status, 'done', again.message);
  assert.equal(routes().filter(r => r === 'POST /assets').length, 1);
});

test('a stop leaves the rest alone', async () => {
  const controller = new AbortController();
  const items = [approved(1), approved(6)].map(itemFor);
  const { stopped } = await replaceItems(items, options({ signal: controller.signal, onUpdate: ({ index, part }) => { if (index === 0 && part === 1) controller.abort(); } }));
  assert.equal(stopped, 'Stopped.');
  assert.deepEqual(items.map(i => i.status), ['done', 'queued']);
  assert.equal(inMock(uuid('asset', 6)).dto.isTrashed, false);
});

// Holds every upload until `together` of them are under way.
function gate(together) {
  let open = 0;
  let most = 0;
  let release;
  const all = new Promise(resolve => { release = resolve; });
  const upload = async (...a) => {
    most = Math.max(most, ++open);
    if (open >= together) release();
    await all;
    try { return await client.upload(...a); } finally { open--; }
  };
  return { client: { ...client, state: client.state, upload }, most: () => most };
}

test('several photos are replaced at the same time, each in its own order', async () => {
  const items = [1, 2, 6].map(n => itemFor(approved(n)));
  const g = gate(2);
  const seen = [];
  assert.deepEqual(await replaceItems(items, options({ client: g.client, workers: 2, onUpdate: u => seen.push(u.value) })), { stopped: null });
  assert.deepEqual(items.map(i => [i.status, i.message]), [['done', ''], ['done', ''], ['done', '']]);
  assert.equal(g.most(), 2, 'two at once and never more');
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b));
  assert.equal(seen.at(-1), 3);
  const jobs = await stored();
  assert.deepEqual(jobs.map(j => j.state), ['COMPLETE', 'COMPLETE', 'COMPLETE']);
  for (const j of jobs) {
    const states = j.events.map(e => e.state);
    assert.ok(states.indexOf('VERIFIED') < states.indexOf('TRASH_INTENT'));
  }
  for (const n of [1, 2, 6]) assert.equal(inMock(uuid('asset', n)).dto.isTrashed, true);
});

test('after a fault the photos under way finish and no other starts', async () => {
  const items = [1, 2, 6].map(n => itemFor(approved(n)));
  const g = gate(2);
  const bad = { ...g.client, state: client.state, copyRelations: async (from, to) => {
    if (from === uuid('asset', 1)) throw Object.assign(new Error('No'), { status: 500 });
    return client.copyRelations(from, to);
  } };
  const { stopped } = await replaceItems(items, options({ client: bad, workers: 2 }));
  assert.ok(stopped);
  assert.deepEqual(items.map(i => i.status), ['attention', 'done', 'queued']);
  assert.equal(inMock(uuid('asset', 1)).dto.isTrashed, false);
  assert.equal(inMock(uuid('asset', 6)).dto.isTrashed, false);
});

test('only a photo that a check turned down counts as rejected', async () => {
  const stacked = approved(1);
  inMock(uuid('asset', 1)).dto.stack = { id: uuid('stack', 1), primaryAssetId: uuid('asset', 1), assetCount: 2 };
  const changed = approved(2);
  const items = [stacked, changed, approved(6)].map(itemFor);
  changed.compressedBlob = new Blob(['other']);
  mock.setFault('POST /assets', { status: 400, body: { message: 'No' } });
  await replaceItems(items, options());
  assert.deepEqual(items.map(i => [i.status, i.rejected]), [['kept', true], ['kept', false], ['kept', false]]);
});
