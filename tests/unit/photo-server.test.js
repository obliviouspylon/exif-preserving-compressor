// S01: the photo server's status route, static files and Immich
// pass-through, against the mock Immich v4.0.0 server.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { startMockImmich, uuid } from '../helpers/mock-immich.js';
import { createServer as createHttpServer } from 'node:http';
import { createPhotoServer, statusBody } from '../../server/index.mjs';
import { VIDEO_APP_ID } from '../../server/video-status.mjs';
import { parseImmichUrl, readConfig } from '../../server/config.mjs';
import { errorKind } from '../../server/immich-proxy.mjs';
import { ROUTES, matchRoute } from '../../static/js/immich/routes.js';

const KEY = 'test-read-key';
let mock;
before(async () => { mock = await startMockImmich(); });
after(() => mock.close());
beforeEach(() => mock.reset());

// Starts a photo server for one test and returns its origin and a closer.
async function photoServer(env, options) {
  const server = createPhotoServer(readConfig({ ...env, PORT: '0' }), options);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(r => { server.closeAllConnections(); server.close(r); }),
  };
}

async function withServer(env, fn, options) {
  const s = await photoServer(env, options);
  try {
    return await fn(s.origin);
  } finally {
    await s.close();
  }
}

const log = async () => (await (await fetch(`${mock.origin}/__mock/log`)).json()).requests;

// A port with nothing listening on it.
async function closedPort() {
  const s = createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise(r => s.close(r));
  return port;
}

test('IMMICH_URL: http and https are accepted, a trailing /api is dropped, credentials and queries are refused', () => {
  assert.deepEqual(parseImmichUrl('http://immich-server:2283/api/'), { ok: true, origin: 'http://immich-server:2283', apiBase: 'http://immich-server:2283/api', display: 'http://immich-server:2283' });
  assert.equal(parseImmichUrl('https://photos.example.com/immich').apiBase, 'https://photos.example.com/immich/api');
  for (const bad of ['', 'immich-server:2283', 'ftp://x', 'https://u:p@x', 'https://x/?a=1', 'https://x/#a', 'not a url']) {
    assert.equal(parseImmichUrl(bad).ok, false, bad);
  }
  assert.equal(readConfig({}).host, '127.0.0.1');
  assert.equal(readConfig({ PORT: '9000', HOST: '0.0.0.0' }).port, 9000);
  assert.throws(() => readConfig({ PORT: 'abc' }));
});

test('the video tool: the photo server says only whether it runs and on which port', async () => {
  const ask = env => withServer(env, async origin => (await fetch(`${origin}/api/video-status`)).json());
  const none = await closedPort();
  assert.deepEqual(await ask({ VIDEO_PORT: String(none) }), { running: false, port: none });
  for (const [body, running] of [[JSON.stringify({ app: VIDEO_APP_ID, more: 1 }), true], ['{"app":"other"}', false], ['<html>', false], ['x'.repeat(5000), false]]) {
    const other = createHttpServer((req, res) => res.end(req.url === '/api/status' ? body : ''));
    await new Promise(r => other.listen(0, '127.0.0.1', r));
    const { port } = other.address();
    assert.deepEqual(await ask({ VIDEO_PORT: String(port) }), { running, port });
    other.closeAllConnections();
    await new Promise(r => other.close(r));
  }
  assert.equal(readConfig({}).videoPort, 8081);
  assert.throws(() => readConfig({ VIDEO_PORT: '0x' }));
});

test('the route list: UUIDs only in paths, and each method separately', () => {
  assert.equal(matchRoute('GET', '/server/ping'), 'ping');
  assert.equal(matchRoute('GET', `/assets/${uuid('asset', 1)}/original`), 'original');
  assert.equal(matchRoute('GET', '/assets/../users/me'), null);
  assert.equal(matchRoute('GET', '/assets/not-a-uuid'), null);
  assert.equal(matchRoute('DELETE', '/assets'), 'trashAsset');
  assert.equal(matchRoute('POST', '/trash/empty'), null);
  assert.equal(matchRoute('POST', '/trash/restore'), null, 'only named assets');
  assert.equal(matchRoute('GET', '/search/metadata'), null, 'search is POST only');
  assert.equal(matchRoute('POST', '/search/metadata'), 'search');
  for (const [name, [method, path]] of Object.entries(ROUTES)) {
    assert.equal(matchRoute(method, path.replace('{id}', uuid('asset', 1))), name);
  }
});

test('status: says the app, the Immich address and that metadata editing is off, with no secret', async () => {
  await withServer({ IMMICH_URL: `${mock.origin}/` }, async origin => {
    const res = await fetch(`${origin}/api/status`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.equal(body.app, 'exif-preserving-compressor');
    assert.deepEqual(body.immich, { configured: true, url: mock.origin });
    assert.equal(body.exiftool.available, false);
  });
  assert.equal(statusBody(readConfig({})).immich.configured, false);
  assert.match(statusBody(readConfig({})).immich.message, /IMMICH_URL is not set/);
});

test('static files carry the security policy, and paths outside static/ are refused', async () => {
  await withServer({}, async origin => {
    const res = await fetch(`${origin}/`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<html/i);
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /connect-src 'self';/);
    assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/, 'oxipng runs WebAssembly in the worker');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal((await fetch(`${origin}/worker.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal((await fetch(`${origin}/..%2fpackage.json`)).status, 403);
    assert.equal((await fetch(`${origin}/nope.js`)).status, 404);
    assert.equal((await fetch(`${origin}/api/other`)).status, 404);
  });
});

test('pass-through: the key and user agent reach Immich, cookies and other headers do not', async () => {
  await withServer({ IMMICH_URL: mock.origin }, async origin => {
    const res = await fetch(`${origin}/api/immich/api-keys/me`, {
      headers: { 'x-api-key': KEY, cookie: 'immich_access_token=test-session-token', 'user-agent': 'pw-test/1', 'x-forwarded-for': '10.0.0.9', authorization: 'Bearer nope' },
    });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray((await res.json()).permissions));
    const [entry] = await log();
    assert.equal(entry.route, 'GET /api-keys/me');
    assert.equal(entry.keyName, 'Read only');
    assert.equal(entry.cookie, false);
    assert.equal(entry.viaCookie, false);
    assert.equal(entry.userAgent, 'pw-test/1');
  });
});

test('pass-through: Immich errors come back with their status, and a wrong key is not stored', async () => {
  await withServer({ IMMICH_URL: mock.origin }, async origin => {
    const res = await fetch(`${origin}/api/immich/users/me`, { headers: { 'x-api-key': 'wrong' } });
    assert.equal(res.status, 401);
    // The next request without a key is not authenticated by anything left over.
    assert.equal((await fetch(`${origin}/api/immich/users/me`)).status, 401);
  });
});

test('pass-through: routes off the list and non-UUID IDs never reach Immich', async () => {
  await withServer({ IMMICH_URL: mock.origin }, async origin => {
    for (const [method, path] of [['GET', '/admin/users'], ['DELETE', `/assets/${uuid('asset', 1)}`], ['GET', '/assets/1/original'], ['PUT', '/assets'], ['GET', '/server/ping/../../admin']]) {
      const res = await fetch(`${origin}/api/immich${path}`, { method, headers: { 'x-api-key': KEY } });
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.equal((await res.json()).kind, 'not-allowed');
    }
    assert.deepEqual(await log(), []);
  });
});

test('pass-through: search posts JSON with the key, and cross-site or oversized posts are refused', async () => {
  await withServer({ IMMICH_URL: mock.origin }, async origin => {
    const url = `${origin}/api/immich/search/metadata`;
    const body = JSON.stringify({ size: 5, withExif: true });
    const ok = await fetch(url, { method: 'POST', headers: { 'x-api-key': KEY, 'content-type': 'application/json', origin }, body });
    assert.equal(ok.status, 200);
    assert.ok((await ok.json()).assets.items.length > 0);
    // Firefox and WebKit under the no-referrer policy.
    const nullOrigin = await fetch(url, { method: 'POST', headers: { 'x-api-key': KEY, 'content-type': 'application/json', origin: 'null', 'sec-fetch-site': 'same-origin' }, body });
    assert.equal(nullOrigin.status, 200);

    const noKey = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(noKey.status, 403);
    const otherSite = await fetch(url, { method: 'POST', headers: { 'x-api-key': KEY, 'content-type': 'application/json', origin: 'https://evil.example' }, body });
    assert.equal(otherSite.status, 403);
    const fetchSite = await fetch(url, { method: 'POST', headers: { 'x-api-key': KEY, 'content-type': 'application/json', origin: 'null', 'sec-fetch-site': 'cross-site' }, body });
    assert.equal(fetchSite.status, 403);
    const form = await fetch(url, { method: 'POST', headers: { 'x-api-key': KEY, 'content-type': 'text/plain' }, body });
    assert.equal(form.status, 415);
    const big = await fetch(url, { method: 'POST', headers: { 'x-api-key': KEY, 'content-type': 'application/json' }, body: JSON.stringify({ size: 1, pad: 'x'.repeat(1024 * 1024) }) });
    assert.equal(big.status, 413);
    assert.equal((await log()).length, 2, 'only the two same-origin searches reached Immich');
  });
});

test('pass-through: an original streams through with its length and type', async () => {
  await withServer({ IMMICH_URL: mock.origin }, async origin => {
    const id = uuid('asset', 1);
    const direct = await fetch(`${mock.origin}/api/assets/${id}/original?edited=false`, { headers: { 'x-api-key': KEY } });
    const viaServer = await fetch(`${origin}/api/immich/assets/${id}/original?edited=false`, { headers: { 'x-api-key': KEY } });
    assert.equal(viaServer.status, 200);
    assert.equal(viaServer.headers.get('content-type'), direct.headers.get('content-type'));
    assert.equal(viaServer.headers.get('content-length'), direct.headers.get('content-length'));
    assert.deepEqual(Buffer.from(await viaServer.arrayBuffer()), Buffer.from(await direct.arrayBuffer()));
    const entry = (await log()).find(r => r.route === 'GET /assets/{id}/original' && r.keyName);
    assert.equal(entry.query, '?edited=false');
  });
});

test('pass-through: Set-Cookie and other Immich headers are not passed back', async () => {
  const fake = async () => new Response('{"res":"pong"}', {
    status: 200,
    headers: { 'content-type': 'application/json', 'set-cookie': 'immich_access_token=x', 'x-powered-by': 'Immich', 'access-control-allow-origin': '*' },
  });
  await withServer({ IMMICH_URL: 'http://immich.invalid' }, async origin => {
    const res = await fetch(`${origin}/api/immich/server/ping`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.deepEqual(await res.json(), { res: 'pong' });
  }, { fetchImpl: fake });
});

test('every answer carries the security headers, also those from Immich', async () => {
  await withServer({ IMMICH_URL: mock.origin }, async origin => {
    for (const path of ['/', '/nope.js', '/api/status', '/api/other', '/api/immich/admin', '/api/immich/server/ping', `/api/immich/assets/${uuid('asset', 1)}/original`, '/api/metadata/read']) {
      const { headers } = await fetch(`${origin}${path}`, { headers: { 'x-api-key': KEY } });
      assert.match(headers.get('content-security-policy') ?? '', /default-src 'self'/, path);
      assert.equal(headers.get('x-content-type-options'), 'nosniff', path);
      assert.equal(headers.get('cross-origin-resource-policy'), 'same-origin', path);
    }
  });
});

test('pass-through: a busy Immich says how long to wait', async () => {
  const fetchImpl = async () => new Response('{}', { status: 429, headers: { 'retry-after': '3', 'content-type': 'application/json' } });
  await withServer({ IMMICH_URL: 'http://immich.invalid' }, async origin => {
    const res = await fetch(`${origin}/api/immich/server/ping`);
    assert.deepEqual([res.status, res.headers.get('retry-after')], [429, '3']);
  }, { fetchImpl });
});

test('pass-through: each failure to reach Immich has its own kind', async () => {
  const kindOf = async (env, options) => withServer(env, async origin => {
    const res = await fetch(`${origin}/api/immich/server/ping`);
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.ok(body.message);
    return body.kind;
  }, options);

  assert.equal(await kindOf({}), 'not-configured');
  assert.equal(await kindOf({ IMMICH_URL: `http://127.0.0.1:${await closedPort()}` }), 'network');
  // The mock answers anything under /__fault/302/ with a redirect to a login page.
  assert.equal(await kindOf({ IMMICH_URL: `${mock.origin}/__fault/302` }), 'redirect');
  const timeout = async () => { throw new DOMException('slow', 'TimeoutError'); };
  assert.equal(await kindOf({ IMMICH_URL: 'http://immich.invalid' }, { fetchImpl: timeout }), 'timeout');

  const tls = new TypeError('fetch failed', { cause: Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) });
  assert.equal(errorKind(tls), 'tls');
  assert.equal(errorKind(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })), 'network');
  assert.equal(errorKind(new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })), 'timeout');
});

test('the server never writes the key to its console', async () => {
  const lines = [];
  const original = { log: console.log, error: console.error, warn: console.warn };
  for (const k of Object.keys(original)) console[k] = (...a) => lines.push(a.join(' '));
  try {
    await withServer({ IMMICH_URL: mock.origin }, async origin => {
      await fetch(`${origin}/api/immich/users/me`, { headers: { 'x-api-key': KEY } });
      await fetch(`${origin}/api/immich/admin`, { headers: { 'x-api-key': KEY } });
    });
    await withServer({ IMMICH_URL: `http://127.0.0.1:${await closedPort()}` }, async origin => {
      await fetch(`${origin}/api/immich/users/me`, { headers: { 'x-api-key': KEY } });
    });
    // A fault inside the server itself, which is the one thing it logs.
    const broken = { get ok() { throw new Error('broken'); } };
    const server = createPhotoServer({ ...readConfig({}), immich: broken });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/immich/users/me`, { headers: { 'x-api-key': KEY } });
    assert.equal(res.status, 500);
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    assert.deepEqual(lines, ['Photo server error: broken']);
  } finally {
    Object.assign(console, original);
  }
  assert.equal(lines.join('\n').includes(KEY), false);
});

// On a static host the page's api/status request gets static/api/status, so
// browser-only mode logs no 404 in the console.
test('static/api/status keeps a static host in browser-only mode', async () => {
  const { readFileSync } = await import('node:fs');
  const { readServerStatus } = await import('../../static/js/immich/server-status.js');
  const text = readFileSync(new URL('../../static/api/status', import.meta.url), 'utf8');
  for (const type of ['application/json', 'application/octet-stream']) {
    const fetchImpl = async () => new Response(text, { headers: { 'content-type': type } });
    assert.equal((await readServerStatus({ fetchImpl, base: 'https://example.github.io/app/', secure: true })).mode, 'browser-only');
  }
});
