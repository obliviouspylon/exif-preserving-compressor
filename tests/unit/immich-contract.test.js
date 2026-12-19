// Contract tests: every body the mock Immich server returns must match the
// pinned v4.0.0 OpenAPI document, and the mock must enforce the document's
// authentication and permission rules. Later tickets build the browser client
// against this mock, so a gap here would hide a client bug.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadSpec, createValidator } from '../helpers/openapi.js';
import { startMockImmich, uuid, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';

const spec = loadSpec('4.0.0');
const v = createValidator(spec);
let mock;

const KEYS = {
  'read-key': { name: 'Read only', permissions: READ_ONLY_PERMISSIONS },
  'no-download': { name: 'No download', permissions: READ_ONLY_PERMISSIONS.filter(p => p !== 'asset.download') },
};

before(async () => { mock = await startMockImmich({ keys: KEYS }); });
after(() => mock.close());
beforeEach(() => mock.reset());

async function api(path, { method = 'GET', key = 'read-key', body, headers = {} } = {}) {
  const res = await fetch(`${mock.origin}/api${path}`, {
    method,
    headers: {
      ...(key ? { 'x-api-key': key } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  const data = type.startsWith('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, data };
}

function assertMatches(path, method, data) {
  const problems = v.validate(v.responseSchema(path, method), data);
  assert.deepEqual(problems, [], `${method} ${path} does not match the v4.0.0 document`);
}

test('the fixture is the v4.0.0 document', () => {
  assert.equal(spec.info.version, '4.0.0');
});

test('the validator rejects a body that breaks the document', () => {
  assert.notDeepEqual(v.validate('AssetResponseDto', { id: 'nope' }), []);
  assert.deepEqual(v.validate('ServerPingResponse', { res: 'pong' }), []);
});

test('every P0 route used by the browser client exists in v4.0.0 with the expected permission', () => {
  const expected = [
    ['/server/ping', 'get', null], ['/server/version', 'get', null], ['/server/about', 'get', 'server.about'],
    ['/users/me', 'get', 'user.read'], ['/api-keys/me', 'get', null], ['/search/metadata', 'post', 'asset.read'],
    ['/assets/{id}', 'get', 'asset.read'], ['/assets/{id}/thumbnail', 'get', 'asset.view'],
    ['/assets/{id}/original', 'get', 'asset.download'], ['/albums', 'get', 'album.read'],
    ['/albums/{id}', 'get', 'album.read'], ['/tags', 'get', 'tag.read'], ['/faces', 'get', 'face.read'],
  ];
  for (const [path, method, permission] of expected) {
    assert.ok(spec.paths[path]?.[method], `${method} ${path} is missing`);
    assert.equal(v.permission(path, method), permission, `${method} ${path} permission`);
  }
  for (const p of READ_ONLY_PERMISSIONS) assert.ok(spec.components.schemas.Permission.enum.includes(p), p);
});

test('server routes match the document and ping needs no key', async () => {
  const ping = await api('/server/ping', { key: null });
  assert.equal(ping.status, 200);
  assertMatches('/server/ping', 'get', ping.data);
  const version = await api('/server/version', { key: null });
  assertMatches('/server/version', 'get', version.data);
  assert.deepEqual([version.data.major, version.data.minor, version.data.patch], [4, 0, 0]);
  const about = await api('/server/about');
  assertMatches('/server/about', 'get', about.data);
  assert.equal(about.data.version, 'v4.0.0');
});

test('account and key routes match the document', async () => {
  const me = await api('/users/me');
  assertMatches('/users/me', 'get', me.data);
  const key = await api('/api-keys/me');
  assertMatches('/api-keys/me', 'get', key.data);
  assert.deepEqual(key.data.permissions, READ_ONLY_PERMISSIONS);
});

test('authentication: no key, a wrong key and a missing permission are told apart', async () => {
  const none = await api('/users/me', { key: null });
  assert.equal(none.status, 401);
  const wrong = await api('/users/me', { key: 'wrong' });
  assert.equal(wrong.status, 401);
  assert.match(wrong.data.message, /Invalid API key/);
  const id = uuid('asset', 1);
  const denied = await api(`/assets/${id}/original`, { key: 'no-download' });
  assert.equal(denied.status, 403);
  assert.match(denied.data.message, /asset\.download/);
});

test('the Immich login cookie authenticates and wins over a key, so the client must never send it', async () => {
  const res = await api('/users/me', { key: null, headers: { Cookie: 'immich_access_token=test-session-token' } });
  assert.equal(res.status, 200);
  assert.equal(mock.requests.at(-1).viaCookie, true);
  const both = await api('/api-keys/me', { headers: { Cookie: 'immich_access_token=test-session-token' } });
  assert.equal(both.status, 403, 'GET /api-keys/me shows that the key did not authenticate the request');
});

test('search with filter, orderBy and cursor pages through every match once', async () => {
  const seen = [];
  let cursor;
  let pages = 0;
  do {
    const body = { size: 4, withExif: true, filter: { type: { eq: 'IMAGE' } }, orderBy: { field: 'fileSizeInBytes', direction: 'desc' }, ...(cursor ? { cursor } : {}) };
    const res = await api('/search/metadata', { method: 'POST', body });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assertMatches('/search/metadata', 'post', res.data);
    assert.equal(res.data.assets.nextPage, null);
    seen.push(...res.data.assets.items);
    cursor = res.data.assets.nextCursor;
    pages++;
  } while (cursor);
  assert.ok(pages > 1);
  const ids = seen.map(a => a.id);
  assert.equal(new Set(ids).size, ids.length, 'no asset appears twice');
  const sizes = seen.map(a => a.exifInfo.fileSizeInByte);
  assert.deepEqual(sizes, [...sizes].sort((x, y) => y - x), 'sorted by size, largest first');
  assert.ok(seen.every(a => a.type === 'IMAGE' && !a.isTrashed && a.visibility !== 'locked'));
});

test('search filters by album, size and capture date', async () => {
  const trips = uuid('album', 1);
  const res = await api('/search/metadata', { method: 'POST', body: { filter: { albumIds: { any: [trips] } } } });
  assert.deepEqual(res.data.assets.items.map(a => a.originalFileName).sort(), ['orient_6.jpg', 'scene.jpg']);
  const big = await api('/search/metadata', { method: 'POST', body: { filter: { fileSizeInBytes: { gte: 1_000_000 } } } });
  assert.deepEqual(big.data.assets.items.map(a => a.originalFileName), ['mesh-gradient-2000x1225.jpg']);
  const dated = await api('/search/metadata', { method: 'POST', body: { filter: { takenAt: { gte: '2024-05-16T00:00:00.000Z' } } } });
  assert.deepEqual(dated.data.assets.items.map(a => a.originalFileName), ['scene.jpg', 'orient_6.jpg', 'p3_scene.jpg']);
});

test('legacy page search still works, and mixing it with the newer fields is refused', async () => {
  const res = await api('/search/metadata', { method: 'POST', body: { page: 1, size: 3, type: 'IMAGE' } });
  assertMatches('/search/metadata', 'post', res.data);
  assert.equal(res.data.assets.nextPage, '2');
  assert.equal(res.data.assets.nextCursor, null);
  const mixed = await api('/search/metadata', { method: 'POST', body: { page: 1, filter: { type: { eq: 'IMAGE' } } } });
  assert.equal(mixed.status, 400);
});

test('a filter field the mock does not implement fails loudly', async () => {
  const res = await api('/search/metadata', { method: 'POST', body: { filter: { make: { eq: 'Canon' } } } });
  assert.equal(res.status, 501);
});

test('a body that breaks the request schema is refused', async () => {
  const res = await api('/search/metadata', { method: 'POST', body: { size: 5000 } });
  assert.equal(res.status, 400);
});

test('asset detail matches the document, including the conditions the gallery flags', async () => {
  for (const n of [1, 7, 8, 9, 10, 11, 12, 14]) {
    const res = await api(`/assets/${uuid('asset', n)}`);
    assert.equal(res.status, 200);
    assertMatches('/assets/{id}', 'get', res.data);
  }
  const edited = await api(`/assets/${uuid('asset', 10)}`);
  assert.equal(edited.data.isEdited, true);
  const external = await api(`/assets/${uuid('asset', 11)}`);
  assert.notEqual(external.data.libraryId, null);
  const live = await api(`/assets/${uuid('asset', 12)}`);
  assert.equal(live.data.livePhotoVideoId, uuid('asset', 13));
});

test('the original route returns the exact bytes, and the checksum is their SHA-1', async () => {
  const id = uuid('asset', 1);
  const detail = await api(`/assets/${id}`);
  const original = await api(`/assets/${id}/original?edited=false`);
  assert.equal(original.status, 200);
  assert.equal(original.headers.get('content-type'), 'image/jpeg');
  assert.equal(Number(original.headers.get('content-length')), detail.data.exifInfo.fileSizeInByte);
  assert.equal(createHash('sha1').update(original.data).digest('base64'), detail.data.checksum);
  const thumb = await api(`/assets/${id}/thumbnail?size=thumbnail&edited=false`);
  assert.equal(thumb.status, 200);
  assert.notEqual(thumb.data.length, original.data.length, 'a thumbnail is never the original');
});

test('albums and tags match the document', async () => {
  const albums = await api('/albums');
  assertMatches('/albums', 'get', albums.data);
  assert.equal(albums.data.length, 3);
  const one = await api(`/albums/${uuid('album', 1)}`);
  assertMatches('/albums/{id}', 'get', one.data);
  assert.equal(one.data.assetCount, 2);
  const of2 = await api(`/albums?assetId=${uuid('asset', 2)}`);
  assert.deepEqual(of2.data.map(a => a.albumName).sort(), ['Family', 'Trips']);
  const tags = await api('/tags');
  assertMatches('/tags', 'get', tags.data);
});

test('faces match the document and carry their source type', async () => {
  const faces = await api(`/faces?id=${uuid('asset', 2)}`);
  assertMatches('/faces', 'get', faces.data);
  assert.deepEqual(faces.data.map(f => f.sourceType), ['manual']);
});

test('write routes are refused and recorded', async () => {
  const res = await api('/assets', { method: 'DELETE', body: { ids: [uuid('asset', 1)], force: false } });
  assert.equal(res.status, 501);
  assert.deepEqual(mock.writes.map(w => w.route), ['DELETE /assets']);
});

test('the request log never holds the key itself', async () => {
  await api('/users/me');
  assert.ok(!JSON.stringify(mock.requests).includes('read-key'));
  assert.equal(mock.requests.at(-1).keyName, 'Read only');
});

test('CORS headers go only to the configured origin', async () => {
  const cors = await startMockImmich({ keys: KEYS, corsOrigins: ['https://allowed.example'] });
  try {
    const pre = await fetch(`${cors.origin}/api/users/me`, { method: 'OPTIONS', headers: { Origin: 'https://allowed.example' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://allowed.example');
    assert.match(pre.headers.get('access-control-allow-headers'), /x-api-key/);
    assert.equal(pre.headers.get('access-control-allow-credentials'), null);
    const other = await fetch(`${cors.origin}/api/users/me`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    assert.equal(other.headers.get('access-control-allow-origin'), null);
  } finally {
    await cors.close();
  }
});

test('injected faults reach the client', async () => {
  mock.setFault('GET /server/ping', { status: 503 });
  assert.equal((await api('/server/ping', { key: null })).status, 503);
});
