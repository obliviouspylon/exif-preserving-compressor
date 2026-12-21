// S02: the page's mode from api/status, and the connection errors the client
// reports when the photo server cannot reach Immich.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { startMockImmich } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { readServerStatus, APP_ID } from '../../static/js/immich/server-status.js';
import { createImmichClient, API_FETCH_OPTIONS } from '../../static/js/immich/client.js';
import { CONNECTION_ERRORS, connectionError } from '../../static/js/immich/connection-errors.js';

let mock;
before(async () => { mock = await startMockImmich(); });
after(() => mock.close());

const jsonResponse = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const status = (fetchImpl, secure = true) => readServerStatus({ fetchImpl, base: 'https://photos.example.com/compressor/', secure });

test('mode: no photo server means browser-only, whatever the static host answers', async () => {
  const urls = [];
  const fail = async url => { urls.push(url); throw new TypeError('Failed to fetch'); };
  assert.equal((await status(fail)).mode, 'browser-only');
  assert.deepEqual(urls, ['https://photos.example.com/compressor/api/status'], 'relative to the page, so a path prefix works');
  assert.equal((await status(async () => new Response('<html>404</html>', { status: 404, headers: { 'content-type': 'text/html' } }))).mode, 'browser-only');
  assert.equal((await status(async () => jsonResponse({ app: 'something-else' }))).mode, 'browser-only');
  assert.match((await status(fail)).message, /browser-only mode/);
});

test('mode: the server without IMMICH_URL, outside a secure context, and ready', async () => {
  const notSet = await status(async () => jsonResponse({ app: APP_ID, immich: { configured: false, message: 'IMMICH_URL is not set, so the Immich library is off.' } }));
  assert.equal(notSet.mode, 'not-configured');
  assert.match(notSet.message, /IMMICH_URL is not set/);
  const ready = { app: APP_ID, immich: { configured: true, url: 'http://immich-server:2283' }, exiftool: { available: false } };
  const insecure = await status(async () => jsonResponse(ready), false);
  assert.equal(insecure.mode, 'insecure');
  assert.match(insecure.message, /HTTPS/);
  const server = await status(async () => jsonResponse(ready));
  assert.deepEqual(server, { mode: 'server', immichUrl: 'http://immich-server:2283', exiftool: { available: false } });
});

test('mode: a real photo server answers its status route', async () => {
  const photo = await startPhotoServer(mock.origin);
  try {
    const r = await readServerStatus({ base: `${photo.origin}/`, secure: true });
    assert.equal(r.mode, 'server');
    assert.equal(r.immichUrl, mock.origin);
  } finally {
    await photo.close();
  }
});

test('the client calls only its own origin, with no cookies and no redirects', () => {
  assert.deepEqual({ ...API_FETCH_OPTIONS }, { credentials: 'omit', redirect: 'error', cache: 'no-store', mode: 'same-origin' });
});

async function closedPort() {
  const s = createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise(r => s.close(r));
  return port;
}

async function connectThrough(immichOrigin) {
  const photo = await startPhotoServer(immichOrigin);
  try {
    return await createImmichClient({ apiBase: photo.apiBase }).connect('test-read-key');
  } finally {
    await photo.close();
  }
}

test('connection errors: each failure of the server to reach Immich has its kind and setup link', async () => {
  const notConfigured = await connectThrough(null);
  assert.equal(notConfigured.kind, 'not-configured');
  assert.equal(notConfigured.setup, true);
  assert.equal((await connectThrough(`http://127.0.0.1:${await closedPort()}`)).kind, 'network');
  assert.equal((await connectThrough(`${mock.origin}/__fault/302`)).kind, 'redirect');
  // An address that answers, but not with Immich.
  assert.equal((await connectThrough(`${mock.origin}/nothing-here`)).kind, 'not-immich');
});

test('connection errors: a photo server that stopped answering', async () => {
  const r = await createImmichClient({ apiBase: `http://127.0.0.1:${await closedPort()}/api/immich` }).connect('test-read-key');
  assert.equal(r.kind, 'no-server');
  assert.match(r.message, /photo server/);
});

test('every error kind has a title and a message', () => {
  for (const kind of Object.keys(CONNECTION_ERRORS)) {
    const e = connectionError(kind);
    assert.ok(e.title && e.message, kind);
  }
  assert.throws(() => connectionError('cors'));
});
