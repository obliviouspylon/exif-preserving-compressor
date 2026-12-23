// A07: which approved photos may be prepared for replacement, and what is
// stored for them. Runs against the mock Immich v4.0.0 server.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMockImmich, uuid } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { memoryStore } from '../helpers/memory-store.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import { importAssets } from '../../static/js/immich/source-adapter.js';
import { summarize } from '../../static/js/immich/gallery-model.js';
import { preparePhoto, preparePhotos } from '../../static/js/immich/staging.js';
import { decisionEvidence, ensureDigest } from '../../static/js/report.js';
import {
  fingerprintText, manifestTotals, missingPermissions, remoteBlockers, replacementChoice, restoreList, scopeOf, snapshotOf,
} from '../../static/js/immich/replace-plan.js';

let mock;
let photo;
let client;
let store;
before(async () => {
  mock = await startMockImmich();
  photo = await startPhotoServer(mock.origin);
});
after(async () => {
  await photo.close();
  await mock.close();
});
beforeEach(async () => {
  mock.reset();
  store = memoryStore();
  client = createImmichClient({ fetchImpl: (...a) => fetch(...a), apiBase: photo.apiBase });
  assert.equal((await client.connect('test-read-key', { immichUrl: 'http://immich.test' })).ok, true);
});

// A queue entry for asset n, approved with a smaller file: the original
// without its last scan bytes, which keeps every metadata block.
async function approved(n, { make = bytes => bytes.slice(0, bytes.length - 50) } = {}) {
  const scope = scopeOf(client.state());
  const { entries } = await importAssets([summarize(await client.asset(uuid('asset', n)), scope.accountId)], { client, scope });
  const { file, source } = entries[0];
  const blob = new Blob([make(new Uint8Array(await file.arrayBuffer()))], { type: file.type });
  Object.assign(blob, { generation: 1, qualityTag: 80 });
  await ensureDigest(blob);
  const item = {
    id: n, name: file.name, type: file.type, size: file.size, fileObj: file, source, quality: 80, jpegEncoder: 'browser',
    decision: 'accepted_compressed', compressedBlob: blob,
    analysis: { key: `${n}:1`, status: 'ready', full: { scope: 'full', ssimulacra2: { score: 91.2, algorithm: 'ssimulacra2' }, ssim: { ssimRaw: 0.99 } } },
  };
  item.evidence = decisionEvidence(item);
  return item;
}
const run = item => preparePhoto(item, { client, store });

test('an approved photo is stored with both files, its snapshot and no API key, using reads only', async () => {
  const item = await approved(1);
  const r = await run(item);
  assert.equal(r.ok, true, r.blockers?.join(' '));
  const [job] = await store.jobs(scopeOf(client.state()));
  assert.equal(job.state, 'CANDIDATE_STAGED');
  assert.equal(job.source.assetId, uuid('asset', 1));
  assert.equal(job.candidate.sha256, item.compressedBlob.sha256);
  assert.equal(job.candidate.score, 91.2);
  assert.equal(job.snapshot.description, 'Harbour at dusk');
  assert.deepEqual(job.snapshot.albums, { status: 'present', ids: [uuid('album', 1)] });
  assert.equal(job.snapshot.sharedLinks.status, 'unknown');
  assert.match(job.fingerprint, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(job).includes('test-read-key'));
  assert.equal(await store.blob(job.id, 'original'), item.fileObj);
  assert.equal(await store.blob(job.id, 'candidate'), item.compressedBlob);
  assert.deepEqual(mock.writes, []);
});

test('preparing again replaces the earlier copy, unless a replacement already started', async () => {
  const item = await approved(1);
  await run(item);
  await run(item);
  assert.equal(store.all.size, 1);
  [...store.all.values()][0].state = 'UPLOAD_INTENT';
  const [r] = await preparePhotos([item], { client, store });
  assert.match(r.blockers[0], /already started/);
  assert.equal(store.all.size, 1);
});

test('a photo is blocked when what was approved is not what would be uploaded', async () => {
  const cases = [
    ['another file than the approved one', i => { i.compressedBlob = Object.assign(new Blob(['x']), { generation: 2 }); }, /changed after you approved/],
    ['the file is gone', i => { i.compressedBlob = null; }, /no longer in memory/],
    ['no full score', i => { i.evidence = { ...i.evidence, scope: 'preview' }; }, /no full-resolution score/],
    ['converted', i => { i.convert = { target: 'image/webp' }; }, /converted/],
    ['another account', i => { i.source = { ...i.source, scope: { ...i.source.scope, accountId: 'x' } }; }, /another Immich account/],
    ['changed original', i => { i.fileObj = new File(['other'], i.name, { type: i.type }); }, /no longer matches the one from Immich/],
    ['stale digest', i => { i.compressedBlob = Object.assign(new Blob(['y']), { generation: 1, sha256: i.compressedBlob.sha256 }); }, /no longer matches the one you approved/],
  ];
  for (const [name, change, expected] of cases) {
    const item = await approved(1);
    change(item);
    const r = await run(item);
    assert.equal(r.ok, false, name);
    assert.match(r.blockers.join(' '), expected, name);
  }
  assert.equal(store.all.size, 0);
});

test('a file that lost metadata or is not smaller is blocked', async () => {
  const segments = await run(await approved(3, { make: () => new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, 1, 0xff, 0xd9]) }));
  assert.match(segments.blockers.join(' '), /metadata must be the original's/);
  const same = await run(await approved(1, { make: b => b }));
  assert.match(same.blockers.join(' '), /not smaller/);
});

test('Immich can block a photo: a face marked by hand, or a change since the download', async () => {
  const face = await run(await approved(2));
  assert.match(face.blockers.join(' '), /face marked by hand/);
  const item = await approved(1);
  item.source = { ...item.source, checksum: 'older' };
  assert.match((await run(item)).blockers.join(' '), /changed in Immich/);
});

test('a decision that changes during the checks stores nothing', async () => {
  const item = await approved(1);
  const slow = { ...client, state: client.state, albums: client.albums, faces: client.faces, asset: async (...a) => { item.decision = 'pending'; return client.asset(...a); } };
  const r = await preparePhoto(item, { client: slow, store });
  assert.match(r.blockers[0], /changed your decision/);
  assert.equal(store.all.size, 0);
});

test('preparing stops when cancelled and keeps going after one failure', async () => {
  const good = await approved(1);
  const bad = { ...(await approved(3)), fileObj: null };
  const results = await preparePhotos([bad, good], { client, store });
  assert.deepEqual(results.map(r => r.ok), [false, true]);
  await assert.rejects(preparePhotos([good], { client, store, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('protection rules from the asset, its albums and faces', async () => {
  const asset = await client.asset(uuid('asset', 1));
  const item = { source: { checksum: asset.checksum } };
  const me = client.state().account.id;
  assert.deepEqual(remoteBlockers(asset, [], [], item, me), []);
  assert.match(remoteBlockers({ ...asset, stack: { id: 'x' } }, [], null, item, me)[0], /In a stack/);
  assert.match(remoteBlockers(asset, [{ shared: true }], null, item, me)[0], /comments and likes/);
  assert.match(remoteBlockers({ ...asset, isTrashed: true }, [], null, item, me)[0], /In trash/);
});

test('the snapshot tells unknown from absent, and its fingerprint ignores order', async () => {
  const asset = await client.asset(uuid('asset', 1));
  const a = snapshotOf(asset, [{ id: 'b' }, { id: 'a' }], null);
  const b = snapshotOf(Object.fromEntries(Object.entries(asset).reverse()), [{ id: 'a' }, { id: 'b' }], null);
  assert.equal(fingerprintText(a), fingerprintText(b));
  assert.notEqual(fingerprintText(a), fingerprintText({ ...a, rating: 1 }));
  assert.equal(a.people.status, 'unknown');
  assert.equal(snapshotOf(asset, [], []).people.status, 'absent');
  assert.ok(restoreList(a).includes('2 albums'));
  assert.ok(restoreList(a).includes('people not known yet'));
});

test('totals come from bytes, the choice from decisions, and missing permissions are named', () => {
  const t = manifestTotals([{ source: { bytes: 100 }, candidate: { bytes: 40 } }, { source: { bytes: 50 }, candidate: { bytes: 30 } }]);
  assert.deepEqual(t, { count: 2, originalBytes: 150, candidateBytes: 70, savedBytes: 80 });
  const immich = decision => ({ decision, source: { kind: 'immich' } });
  const c = replacementChoice([immich('accepted_compressed'), immich('accepted_metadata'), immich('accepted_original'), immich('pending'), { decision: 'accepted_compressed', source: { kind: 'local' } }]);
  assert.deepEqual([c.approved.length, c.kept, c.undecided], [2, 1, 1]);
  assert.deepEqual(missingPermissions(['all']), []);
  assert.ok(missingPermissions(['tag.read']).includes('asset.delete'));
});
