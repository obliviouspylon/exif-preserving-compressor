// The server address rules and the reachability diagnosis (A01b). The browser
// spec tests/browser/deployment.spec.js runs the same code against real CORS,
// CSP and network failures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseServerUrl, isLocalHost } from '../../static/js/immich/server-url.js';
import { checkReachability, API_FETCH_OPTIONS } from '../../static/js/immich/reachability.js';
import { kindForStatus, CONNECTION_ERRORS } from '../../static/js/immich/connection-errors.js';

const https = { protocol: 'https:', origin: 'https://photos.example.com' };
const http = { protocol: 'http:', origin: 'http://127.0.0.1:4173' };

test('the API base never repeats /api and keeps a deployment path', () => {
  const cases = {
    'https://photos.example.com': 'https://photos.example.com/api',
    'https://photos.example.com/': 'https://photos.example.com/api',
    'https://photos.example.com/api': 'https://photos.example.com/api',
    'https://photos.example.com/api/': 'https://photos.example.com/api',
    'https://photos.example.com/immich': 'https://photos.example.com/immich/api',
    'https://photos.example.com/immich/api//': 'https://photos.example.com/immich/api',
    '  photos.example.com:8443  ': 'https://photos.example.com:8443/api',
    'HTTPS://Photos.Example.com/API': 'https://photos.example.com/api',
  };
  for (const [input, apiBase] of Object.entries(cases)) {
    assert.equal(parseServerUrl(input, https).apiBase, apiBase, input);
  }
});

test('same-origin addresses are recognised, as in deployment mode B', () => {
  assert.equal(parseServerUrl('https://photos.example.com/', https).sameOrigin, true);
  assert.equal(parseServerUrl('https://other.example.com/', https).sameOrigin, false);
});

test('addresses that must be refused', () => {
  const kind = (input, page = https) => parseServerUrl(input, page).kind;
  assert.equal(kind(''), 'invalid-url');
  assert.equal(kind('ftp://photos.example.com'), 'invalid-url');
  assert.equal(kind('https://user:pass@photos.example.com'), 'invalid-url');
  assert.equal(kind('https://photos.example.com/?apiKey=secret'), 'invalid-url');
  assert.equal(kind('https://photos.example.com/#x'), 'invalid-url');
  assert.equal(kind('https://exa mple.com'), 'invalid-url');
  assert.equal(kind('http://photos.example.com'), 'mixed-content', 'HTTPS page, HTTP server');
  assert.equal(kind('http://photos.example.com', http), 'insecure', 'HTTP page, HTTP server elsewhere');
  assert.equal(kind('http://192.168.1.20:2283', http), 'insecure');
});

test('HTTP is allowed for a server on this computer', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]', 'immich.localhost']) {
    assert.equal(isLocalHost(host), true, host);
    assert.equal(parseServerUrl(`http://${host}:2283`, https).ok, true, host);
  }
  assert.equal(isLocalHost('localhost.example.com'), false);
});

test('HTTP statuses map to distinct kinds', () => {
  assert.equal(kindForStatus(200), null);
  assert.equal(kindForStatus(401), 'auth');
  assert.equal(kindForStatus(403), 'forbidden');
  assert.equal(kindForStatus(404), 'not-immich');
  assert.equal(kindForStatus(502), 'unavailable');
  assert.equal(kindForStatus(503), 'unavailable');
});

test('every CORS and mixed-content error links to the deployment modes', () => {
  for (const kind of ['cors', 'mixed-content', 'csp-blocked', 'local-network-denied']) {
    assert.equal(CONNECTION_ERRORS[kind].deployment, true, kind);
  }
});

// A fake browser: `ping` answers the CORS request, `probe` the diagnostic one.
function fakeDeps({ ping, probe, permission, violation = false }) {
  const calls = [];
  return {
    calls,
    page: https,
    fetch: async (url, options) => {
      calls.push({ url, options });
      const answer = options.mode === 'cors' ? ping : probe;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    permissions: permission === undefined ? undefined : { query: async () => ({ state: permission }) },
    watchViolations: () => ({ blocked: async () => violation, stop() {} }),
  };
}
const json = (status, body) => ({ status, type: 'cors', json: async () => body });
const typeError = () => new TypeError('Failed to fetch');

test('a pong from the ping route means reachable, and the request omits credentials and redirects', async () => {
  const deps = fakeDeps({ ping: json(200, { res: 'pong' }) });
  const result = await checkReachability('https://photos.example.com/api/', deps);
  assert.equal(result.ok, true);
  assert.equal(deps.calls.length, 1);
  assert.equal(deps.calls[0].url, 'https://photos.example.com/api/server/ping');
  for (const [k, value] of Object.entries(API_FETCH_OPTIONS)) assert.equal(deps.calls[0].options[k], value, k);
  assert.equal(deps.calls[0].options.headers, undefined, 'no key goes to the ping route');
});

test('a failed request is diagnosed as CSP, CORS, redirect, local network or network', async () => {
  const kind = async deps => (await checkReachability('https://photos.example.com', deps)).kind;
  assert.equal(await kind(fakeDeps({ ping: typeError(), violation: true })), 'csp-blocked');

  const same = deps => checkReachability('https://photos.example.com', deps).then(r => r.kind);
  const sameOriginRedirect = fakeDeps({ ping: typeError(), probe: { type: 'opaqueredirect' } });
  assert.equal(await same(sameOriginRedirect), 'redirect');
  assert.equal(sameOriginRedirect.calls[1].options.mode, 'same-origin');
  assert.equal(sameOriginRedirect.calls[1].options.redirect, 'manual');
  const crossOrigin = fakeDeps({ ping: typeError(), probe: { type: 'opaque' } });
  assert.equal(await checkReachability('https://other.example.com', crossOrigin).then(r => r.kind), 'cors');
  assert.equal(crossOrigin.calls[1].options.mode, 'no-cors');
  assert.equal(crossOrigin.calls[1].options.redirect, 'follow', 'browsers refuse no-cors with manual redirects');
  assert.equal(await kind(fakeDeps({ ping: typeError(), probe: typeError(), permission: 'denied' })), 'local-network-denied');
  assert.equal(await kind(fakeDeps({ ping: typeError(), probe: typeError(), permission: 'granted' })), 'network');
  assert.equal(await kind(fakeDeps({ ping: typeError(), probe: typeError() })), 'network', 'no permissions API');
});

test('a timeout, an HTTP error and a server that is not Immich are told apart', async () => {
  const kind = async deps => (await checkReachability('https://photos.example.com', deps)).kind;
  const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  assert.equal(await kind(fakeDeps({ ping: timeout })), 'timeout');
  assert.equal(await kind(fakeDeps({ ping: json(503, {}) })), 'unavailable');
  assert.equal(await kind(fakeDeps({ ping: json(404, {}) })), 'not-immich');
  assert.equal(await kind(fakeDeps({ ping: json(200, { hello: 'world' }) })), 'not-immich');
  assert.equal(await kind(fakeDeps({ ping: { status: 200, json: async () => { throw new SyntaxError('html'); } } })), 'not-immich');
});

test('an invalid address never reaches fetch', async () => {
  const deps = fakeDeps({ ping: json(200, { res: 'pong' }) });
  const result = await checkReachability('http://photos.example.com', deps);
  assert.equal(result.kind, 'mixed-content');
  assert.equal(deps.calls.length, 0);
});
