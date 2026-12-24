// A13: photos in shared albums against the mock Immich. The new photo joins
// the same albums, and nobody's comment or like is lost.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMockImmich, defaultLibrary, uuid, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';
import { loadSpec, createValidator } from '../helpers/openapi.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { memoryStore } from '../helpers/memory-store.js';
import { sha } from '../helpers/prepared-job.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import { COPY_PERMISSIONS, scopeOf } from '../../static/js/immich/replace-plan.js';
import { itemFor, replaceItems } from '../../static/js/immich/replace-run.js';

const BASE = [...READ_ONLY_PERMISSIONS, 'asset.upload', ...COPY_PERMISSIONS, 'asset.delete'];
const KEYS = { full: { name: 'Full', permissions: [...BASE, 'activity.read'] }, old: { name: 'Older', permissions: BASE } };
const PHOTO = uuid('asset', 1);
const MINE = uuid('album', 1); // shared with a friend
const THEIRS = uuid('album', 3); // a friend's album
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

async function library({ key = 'full', role = 'editor', albums = [1, 3] } = {}) {
  const all = defaultLibrary();
  mock.reset({ library: {
    ...all,
    albums: all.albums.map(al => ({ ...al, shared: al.n === 1, role })),
    assets: all.assets.filter(a => a.n === 1).map(a => ({ ...a, albums })),
  } });
  store = memoryStore();
  client = createImmichClient({ fetchImpl: (...a) => fetch(...a), apiBase: photo.apiBase });
  assert.equal((await client.connect(key, { immichUrl: 'http://immich.test', mode: 'replace' })).ok, true);
}
beforeEach(() => library());

const inMock = id => mock.state.assets.find(a => a.dto.id === id);
const copy = () => mock.state.assets.find(a => a.dto.id !== PHOTO);
const album = id => mock.state.albums.find(a => a.id === id);
const react = (albumId, assetId, comment = null) => mock.state.activities.push({ albumId, dto: {
  id: uuid('link', 70 + mock.state.activities.length), assetId, type: comment ? 'comment' : 'like', comment, createdAt: '2024-06-02T00:00:00.000Z',
  user: (({ id, name, email, avatarColor, profileImagePath, profileChangedAt }) => ({ id, name, email, avatarColor, profileImagePath, profileChangedAt }))(mock.state.users[album(THEIRS).albumUsers[0].user.id]),
} });

async function run() {
  const { bytes: raw, dto } = inMock(PHOTO);
  const bytes = Buffer.from(raw);
  const small = Buffer.concat([bytes.subarray(0, bytes.length - 20), bytes.subarray(bytes.length - 10)]);
  const type = dto.originalMimeType;
  const blob = Object.assign(new Blob([small], { type }), { sha256: sha('sha256', small), generation: 1, qualityTag: 80 });
  const item = itemFor({
    name: dto.originalFileName, type, size: bytes.length, fileObj: new Blob([bytes], { type }), decision: 'accepted_compressed', compressedBlob: blob, jpegEncoder: 'browser',
    source: { kind: 'immich', assetId: PHOTO, checksum: dto.checksum, sha1: sha('sha1', bytes), sha1Verified: true, scope: scopeOf(client.state()) },
    evidence: { decision: 'accepted_compressed', candidateSha256: blob.sha256, candidateGeneration: 1, scoreStatus: 'ready', scope: 'full', ssimulacra2: 90, algorithm: 'x' },
  });
  await replaceItems([item], { client, store, wait: async () => {}, lock: (scope, id, fn) => fn() });
  return item;
}

test('a photo in shared albums is replaced, stays in all of them and keeps their covers', async () => {
  // A like on the album itself does not belong to the photo.
  react(MINE, null);
  const item = await run();
  assert.equal(item.status, 'done', item.message);
  assert.deepEqual(copy().albumIds.sort(), [MINE, THEIRS]);
  assert.deepEqual([album(MINE).albumThumbnailAssetId, album(THEIRS).albumThumbnailAssetId], [copy().dto.id, copy().dto.id]);
  assert.equal(inMock(PHOTO).dto.isTrashed, true);
});

test('a comment or a like on the photo, in any album, keeps it', async () => {
  for (const [where, text] of [[MINE, 'Nice!'], [THEIRS, null]]) {
    await library();
    react(where, PHOTO, text);
    const validator = createValidator(loadSpec('4.0.0'));
    const list = await client.activities(where, PHOTO);
    assert.deepEqual(validator.validate(validator.responseSchema('/activities', 'get'), list), []);
    const item = await run();
    assert.deepEqual([item.status, item.rejected], ['kept', true]);
    assert.match(item.message, /comments or likes/);
    assert.equal(mock.writes.length, 0);
  }
});

test('a comment that arrives after the upload keeps the original out of the trash', async () => {
  const { upload } = client;
  client = { ...client, state: client.state, upload: async (...a) => { const r = await upload(...a); react(MINE, PHOTO, 'Late'); return r; } };
  const item = await run();
  assert.equal(item.status, 'attention');
  assert.match(item.message, /comments or likes/);
  assert.equal(inMock(PHOTO).dto.isTrashed, false);
});

test('without activity.read only photos in shared albums are left out', async () => {
  await library({ key: 'old' });
  const item = await run();
  assert.equal(item.status, 'kept');
  assert.match(item.message, /also needs: activity\.read/);
  await library({ key: 'old', albums: [2] });
  assert.equal((await run()).status, 'done');
});

test('the cover of an album the user may only view stays', async () => {
  await library({ role: 'viewer' });
  const item = await run();
  assert.equal(item.status, 'kept');
  assert.match(item.message, /only view/);
  await library({ role: 'viewer' });
  album(THEIRS).albumThumbnailAssetId = uuid('asset', 50);
  assert.equal((await run()).status, 'done');
});
