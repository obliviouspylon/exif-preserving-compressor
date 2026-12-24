// A13: photos in a stack against the mock Immich. The new photo takes the
// place of the original, and the stack is never lost.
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
import { fallsApart, joinStack } from '../../static/js/immich/stack.js';

const BASE = [...READ_ONLY_PERMISSIONS, 'asset.upload', ...COPY_PERMISSIONS, 'asset.delete'];
const KEYS = {
  full: { name: 'Full', permissions: [...BASE, 'stack.read', 'stack.update'] },
  old: { name: 'Made before stacks', permissions: BASE },
};
const [A, B, C] = [1, 3, 6].map(n => uuid('asset', n));
const STACK = uuid('stack', 1);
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

const inMock = id => mock.state.assets.find(a => a.dto.id === id);
async function connect(key) {
  client = createImmichClient({ fetchImpl: (...a) => fetch(...a), apiBase: photo.apiBase });
  assert.equal((await client.connect(key, { immichUrl: 'http://immich.test', mode: 'replace' })).ok, true);
}
// Photo A is the main photo of a stack with B. C is in no stack.
async function library(key = 'full') {
  const all = defaultLibrary();
  mock.reset({ library: { ...all, assets: all.assets.filter(a => [1, 3, 6].includes(a.n)), stacks: [{ n: 1, primaryN: 1 }] } });
  inMock(A).stackId = STACK;
  inMock(B).stackId = STACK;
  store = memoryStore();
  await connect(key);
}
beforeEach(() => library());

const options = () => ({ client, store, wait: async () => {}, lock: (scope, id, fn) => fn() });
const copyOf = id => mock.state.assets.find(a => a.dto.id !== id && a.dto.originalFileName === inMock(id).dto.originalFileName);
const main = () => mock.state.stacks.find(s => s.id === STACK)?.primaryAssetId;
const stored = async id => (await store.jobs(scopeOf(client.state()))).find(j => j.source.assetId === id);
const stackWrites = () => mock.writes.filter(w => w.route === 'PATCH /stacks/{id}').length;

function approved(id) {
  const { bytes: raw, dto } = inMock(id);
  const bytes = Buffer.from(raw);
  const small = Buffer.concat([bytes.subarray(0, bytes.length - 20), bytes.subarray(bytes.length - 10)]);
  const type = dto.originalMimeType;
  const blob = Object.assign(new Blob([small], { type }), { sha256: sha('sha256', small), generation: 1, qualityTag: 80 });
  return {
    name: dto.originalFileName, type, size: bytes.length, fileObj: new Blob([bytes], { type }), decision: 'accepted_compressed', compressedBlob: blob, jpegEncoder: 'browser',
    source: { kind: 'immich', assetId: id, checksum: dto.checksum, sha1: sha('sha1', bytes), sha1Verified: true, scope: scopeOf(client.state()) },
    evidence: { decision: 'accepted_compressed', candidateSha256: blob.sha256, candidateGeneration: 1, scoreStatus: 'ready', scope: 'full', ssimulacra2: 90, algorithm: 'x' },
  };
}
async function run(...ids) {
  const items = ids.map(id => itemFor(approved(id)));
  await replaceItems(items, { ...options(), workers: ids.length });
  return items;
}

test('the main photo is replaced: the new one joins the stack and becomes its main photo', async () => {
  const [item] = await run(A);
  assert.equal(item.status, 'done', item.message);
  const copy = copyOf(A);
  assert.deepEqual([copy.stackId, main(), inMock(B).stackId, inMock(A).dto.isTrashed], [STACK, copy.dto.id, STACK, true]);
  const job = await stored(A);
  assert.ok(restoreList(job.snapshot).includes('stack, as its main photo'));

  assert.equal((await restoreOriginal(job, options())).ok, true);
  assert.deepEqual([inMock(A).dto.isTrashed, inMock(A).stackId, main()], [false, STACK, copy.dto.id]);
});

test('another member is replaced, and the main photo stays the same', async () => {
  const [item] = await run(B);
  assert.equal(item.status, 'done', item.message);
  assert.deepEqual([copyOf(B).stackId, main(), stackWrites()], [STACK, A, 0]);
});

test('all photos of a stack are replaced at the same time', async () => {
  const items = await run(A, B);
  assert.deepEqual(items.map(i => [i.status, i.message]), [['done', ''], ['done', '']]);
  assert.deepEqual([copyOf(A).stackId, copyOf(B).stackId, main()], [STACK, STACK, copyOf(A).dto.id]);
});

test('without the stack permissions only photos in a stack are left out', async () => {
  await library('old');
  const items = await run(A, C);
  assert.deepEqual(items.map(i => i.status), ['kept', 'done']);
  assert.match(items[0].message, /also needs: stack\.read, stack\.update/);
  assert.equal(copyOf(A), undefined);
});

test('a stack that Immich would take apart later blocks the photo', async () => {
  // The asset does not name a stack whose other members are archived.
  inMock(B).dto.visibility = 'archive';
  const [first] = await run(A);
  assert.deepEqual([first.status, first.rejected], ['kept', true]);
  assert.match(first.message, /archived photos/);
  // An archived member that is not the main photo.
  const [second] = await run(B);
  assert.match(second.message, /archived photos/);
  assert.equal(mock.writes.length, 0);

  const stack = (primary, ...members) => ({ primaryAssetId: primary, assets: members.map(([id, visibility = 'timeline']) => ({ id, visibility })) });
  assert.equal(fallsApart(stack('a', ['a']), 'a'), false);
  assert.equal(fallsApart(stack('a', ['a'], ['b']), 'a'), false);
  assert.equal(fallsApart(stack('n', ['a'], ['n'], ['b', 'archive']), 'a', 'n'), true);
  assert.equal(fallsApart(stack('a', ['a'], ['n'], ['b']), 'a', 'n'), false);
  assert.equal(fallsApart(stack('b', ['a'], ['n'], ['b']), 'a', 'n'), false);
});

test('a stack whose other photos are in the trash is kept too', async () => {
  inMock(B).dto.isTrashed = true;
  const [item] = await run(A);
  assert.equal(item.status, 'done', item.message);
  assert.equal(main(), copyOf(A).dto.id);
});

test('a lost answer never sends the stack request twice, because that deletes the stack', async () => {
  const { copyStack } = client;
  client = { ...client, state: client.state, copyStack: async (...a) => { await copyStack(...a); throw new TypeError('connection lost'); } };
  const [item] = await run(A);
  assert.equal(item.status, 'attention');
  assert.equal(copyOf(A).stackId, STACK);
  const again = itemForJob(await stored(A));
  await connect('full');
  await replaceItems([again], options());
  assert.equal(again.status, 'done', again.message);
  assert.deepEqual([copyOf(A).stackId, main()], [STACK, copyOf(A).dto.id]);

  await library();
  inMock(C).stackId = STACK;
  await joinStack(client, STACK, A, C);
  assert.equal(mock.writes.length, 0);
  // What would happen without the check.
  await client.copyStack(A, C);
  assert.equal(mock.state.stacks.length, 0);
});

test('a stack that changes after the upload', async () => {
  const afterUpload = change => {
    const { upload } = client;
    client = { ...client, state: client.state, upload: async (...a) => { const r = await upload(...a); change(); return r; } };
  };
  // Taken apart by the user: nothing to join.
  afterUpload(() => {
    mock.state.stacks.length = 0;
    for (const a of mock.state.assets) a.stackId = null;
  });
  const [apart] = await run(A);
  assert.equal(apart.status, 'done', apart.message);
  assert.equal(copyOf(A).stackId, null);

  // Moved to another stack: the user decides.
  await library();
  afterUpload(() => {
    mock.state.stacks.push({ id: uuid('stack', 2), primaryAssetId: C });
    inMock(A).stackId = inMock(C).stackId = uuid('stack', 2);
  });
  const [moved] = await run(A);
  assert.equal(moved.status, 'attention');
  assert.match(moved.message, /another stack than before/);
  assert.deepEqual([inMock(A).dto.isTrashed, copyOf(A).stackId], [false, null]);
});

test('a returned original in a stack stays', () => {
  const side = stack => ({ asset: { id: 'x', stack, exifInfo: {} }, albums: [], faces: [] });
  assert.match(comparePair(side({ id: STACK }), side(null), []).reasons.join(), /in a stack/);
});
