// The Immich client (A02) against the mock v4.0.0 server.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadSpec } from '../helpers/openapi.js';
import { startMockImmich, uuid, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import {
  createImmichClient, ROUTES, versionStatus, REQUIRED_PERMISSIONS, SEARCH_FILTER_FIELDS, isReadPermission,
} from '../../static/js/immich/client.js';

const spec = loadSpec('4.0.0');
const KEYS = {
  'read-key': { name: 'Read only', permissions: READ_ONLY_PERMISSIONS },
  'no-download': { name: 'No download', permissions: READ_ONLY_PERMISSIONS.filter(p => p !== 'asset.download') },
  'all-key': { name: 'Everything', permissions: ['all'] },
  'delete-key': { name: 'Delete too', permissions: [...READ_ONLY_PERMISSIONS, 'asset.delete'] },
  'bare-key': { name: 'Required only', permissions: REQUIRED_PERMISSIONS },
};
let mock;
let photo;
before(async () => {
  mock = await startMockImmich({ keys: KEYS });
  photo = await startPhotoServer(mock.origin);
});
after(async () => {
  await photo.close();
  await mock.close();
});
beforeEach(() => mock.reset());

function client(fetchImpl = (...a) => fetch(...a), apiBase = photo.apiBase) {
  return createImmichClient({ fetchImpl, apiBase });
}

test('every route on the allowlist exists in v4.0.0, and the ones that change something are known', () => {
  for (const [name, [method, path]] of Object.entries(ROUTES)) {
    assert.ok(spec.paths[path]?.[method.toLowerCase()], `${name}: ${method} ${path}`);
  }
  const others = Object.entries(ROUTES).filter(([, [method]]) => method !== 'GET').map(([name]) => name);
  assert.deepEqual(others, ['search', 'uploadCheck', 'upload', 'copyAsset', 'updateAsset', 'tagAssets', 'updateAlbum', 'updateStack', 'assignFace', 'addFace', 'setMetadata', 'trashAsset', 'restoreAsset']);
});

test('the search filter fields the client may send exist in the v4.0.0 SearchFilter', () => {
  const fields = Object.keys(spec.components.schemas.SearchFilter.properties);
  for (const f of SEARCH_FILTER_FIELDS) assert.ok(fields.includes(f), f);
});

test('version status: 4.0.0 is tested, every other release only unverified', () => {
  assert.equal(versionStatus({ major: 4, minor: 0, patch: 0, prerelease: null }), 'tested');
  assert.equal(versionStatus({ major: 4, minor: 1, patch: 0, prerelease: null }), 'unverified');
  assert.equal(versionStatus({ major: 4, minor: 0, patch: 0, prerelease: 3 }), 'unverified');
  assert.equal(versionStatus({ major: 3, minor: 4, patch: 3, prerelease: null }), 'unverified');
  assert.equal(versionStatus({ major: 5, minor: 0, patch: 0, prerelease: null }), 'unverified');
  assert.equal(versionStatus({}), 'unknown');
});

test('read and write permissions are told apart', () => {
  for (const p of READ_ONLY_PERMISSIONS) assert.equal(isReadPermission(p), true, p);
  for (const p of ['asset.delete', 'asset.upload', 'album.update', 'tag.asset', 'asset.copy']) assert.equal(isReadPermission(p), false, p);
});

test('connect with a read-only key: account, tested version, permissions, no warnings', async () => {
  const c = client();
  const r = await c.connect('read-key', { immichUrl: mock.origin });
  assert.equal(c.state().server, mock.origin);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.version, '4.0.0');
  assert.equal(r.versionStatus, 'tested');
  assert.equal(r.account.email, 'owner@example.test');
  assert.deepEqual(r.warnings, []);
  assert.ok(r.capabilities.optional.every(o => o.granted));
  assert.equal(c.connected, true);
  assert.deepEqual(mock.writes, []);
});

test('the key never appears in the client state', async () => {
  const c = client();
  await c.connect('read-key');
  assert.ok(!JSON.stringify(c.state()).includes('read-key'));
});

test('a wrong key, a missing permission and a missing optional permission', async () => {
  const wrong = await client().connect('nope');
  assert.equal(wrong.kind, 'auth');
  const missing = await client().connect('no-download');
  assert.equal(missing.kind, 'forbidden');
  assert.deepEqual(missing.missing, ['asset.download']);
  assert.match(missing.message, /asset\.download/);
  const bare = await client().connect('bare-key');
  assert.equal(bare.ok, true);
  assert.deepEqual(bare.capabilities.optional.filter(o => !o.granted).map(o => o.name), ['server.about', 'tag.read', 'face.read']);
  const empty = await client().connect('   ');
  assert.equal(empty.kind, 'auth');
});

test('a key that can change the library gets a warning', async () => {
  const all = await client().connect('all-key');
  assert.equal(all.ok, true);
  assert.match(all.warnings.join(' '), /every permission/);
  const del = await client().connect('delete-key');
  assert.match(del.warnings.join(' '), /asset\.delete/);
});

// Emulates Playwright's Windows WebKit, which sends cookies despite credentials: 'omit'.
const leaky = (url, options) => fetch(url, { ...options, headers: { ...options.headers, Cookie: 'immich_access_token=test-session-token' } });

test('the photo server drops a login cookie the browser sends, so the key authenticates', async () => {
  const c = client(leaky);
  const r = await c.connect('read-key');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(mock.requests.every(q => !q.cookie));
});

test('a login cookie that reaches Immich anyway is refused', async () => {
  // Calls the mock directly, as a proxy that passed cookies would.
  const c = client(leaky, `${mock.origin}/api`);
  const r = await c.connect('read-key');
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'session-cookie');
  assert.equal(c.connected, false);
});

test('another version connects with a warning, never a refusal', async () => {
  for (const [version, expected] of [[{ major: 4, minor: 1, patch: 0 }, /4\.1\.0 is not tested, so/], [{ major: 3, minor: 4, patch: 3 }, /another major version/], [{ major: 5, minor: 0, patch: 0 }, /another major version/]]) {
    const other = await startMockImmich({ keys: KEYS, version });
    const otherPhoto = await startPhotoServer(other.origin);
    try {
      const r = await client(undefined, otherPhoto.apiBase).connect('read-key');
      assert.equal(r.ok, true);
      assert.equal(r.versionStatus, 'unverified');
      assert.match(r.warnings[0], expected);
    } finally {
      await otherPhoto.close();
      await other.close();
    }
  }
});

test('search, albums, asset and thumbnail after connecting', async () => {
  const c = client();
  await c.connect('read-key');
  const page1 = await c.search({ size: 5, withExif: true, filter: { type: { eq: 'IMAGE' } }, orderBy: { field: 'fileSizeInBytes', direction: 'desc' } });
  assert.equal(page1.items.length, 5);
  assert.ok(page1.nextCursor);
  assert.equal((await c.albums()).length, 3);
  const asset = await c.asset(uuid('asset', 1));
  assert.equal(asset.originalFileName, 'scene.jpg');
  const thumb = await c.thumbnail(uuid('asset', 1));
  assert.equal(thumb.type, 'image/png');
  const sent = mock.requests.filter(r => r.route === 'POST /search/metadata');
  assert.equal(sent[0].contentType, 'application/json');
  assert.ok(mock.requests.every(r => !r.cookie));
});

test('requests are refused before they leave the client when they break the rules', async () => {
  const c = client();
  await assert.rejects(c.search({}), /Not connected/);
  await c.connect('read-key');
  await assert.rejects(c.asset('../users/me'), /UUID/);
  await assert.rejects(c.search({ filter: { make: { eq: 'Canon' } } }), /not used/);
  await assert.rejects(c.search({ page: 2 }), /not used/);
  await assert.rejects(c.search({ size: 5000 }), /size/);
});

test('an HTTP error carries the kind and the server message', async () => {
  const c = client();
  await c.connect('read-key');
  await assert.rejects(c.asset(uuid('asset', 999)), err => err.kind === 'unavailable' || err.status === 400);
});

test('a busy server: reads wait and are sent again, changes are not', async () => {
  const waits = [];
  let busy = null; // { left, status, after }
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(init.method);
    if (!busy?.left) return fetch(url, init);
    busy.left--;
    return Response.json({ message: 'Busy' }, { status: busy.status, headers: busy.after === undefined ? {} : { 'retry-after': busy.after } });
  };
  const c = createImmichClient({ fetchImpl, apiBase: photo.apiBase, wait: async ms => { waits.push(ms); } });
  await c.connect('all-key', { mode: 'replace' });
  const run = async (state, request) => {
    busy = state;
    waits.length = sent.length = 0;
    const result = await request().then(() => 'ok', err => err.status);
    return [result, sent.length, [...waits]];
  };
  assert.deepEqual(await run({ left: 1, status: 429, after: '4' }, () => c.albums()), ['ok', 2, [4000]]);
  assert.deepEqual(await run({ left: 2, status: 503 }, () => c.search({ size: 5 })), ['ok', 3, [1000, 3000]]);
  assert.deepEqual(await run({ left: 9, status: 429 }, () => c.albums()), [429, 3, [1000, 3000]]);
  assert.deepEqual(await run({ left: 9, status: 429, after: '3600' }, () => c.albums()), [429, 1, []], 'too long to wait');
  assert.deepEqual(await run({ left: 9, status: 500 }, () => c.albums()), [500, 1, []]);
  assert.deepEqual(await run({ left: 1, status: 503 }, () => c.trashAsset(uuid('asset', 1))), [503, 1, []]);
});

test('text that cannot be a key is refused before anything is sent', async () => {
  let sent = 0;
  const c = client(async (...a) => { sent++; return fetch(...a); });
  for (const bad of ['\u2022\u2022\u2022\u2022', 'two words', 'caf\u00e9', 'a\nb']) {
    const r = await c.connect(bad);
    assert.equal(r.kind, 'auth');
    assert.match(r.message, /not an API key/);
    assert.equal(r.message.includes(bad), false);
  }
  assert.equal(sent, 0);
});

test('disconnect drops the key and cancels a request in flight', async () => {
  const c = client();
  await c.connect('read-key');
  mock.setFault('POST /search/metadata', { delayMs: 500 });
  const pending = c.search({ size: 5 });
  setTimeout(() => c.disconnect(), 50);
  await assert.rejects(pending, err => err.name === 'AbortError');
  assert.equal(c.connected, false);
  await assert.rejects(c.albums(), /Not connected/);
});

test('change listeners hear connect and disconnect', async () => {
  const c = client();
  const seen = [];
  c.onChange(s => seen.push(s.connected));
  await c.connect('read-key');
  c.disconnect();
  assert.deepEqual(seen, [true, false]);
});
