// Keeps the security policies in step: the meta tag in index.html, the mode B
// header in the deployment guide, and the header the mock server sends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MODE_B_CSP } from '../helpers/mock-immich.js';

const html = readFileSync(new URL('../../static/index.html', import.meta.url), 'utf8');
const guide = readFileSync(new URL('../../docs/phase3/deployment.md', import.meta.url), 'utf8');

const directives = policy => Object.fromEntries(policy.split(';').map(d => d.trim()).filter(Boolean)
  .map(d => { const [name, ...values] = d.split(/\s+/); return [name, values]; }));

test('the guide quotes the mode B header policy in the policy block and in both snippets', () => {
  assert.equal(guide.split(MODE_B_CSP).length - 1, 3);
});

test('the meta policy equals the header policy apart from connect-src and frame-ancestors', () => {
  const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  const m = directives(meta);
  const h = directives(MODE_B_CSP);
  assert.deepEqual(m['connect-src'], ["'self'", 'https:', 'http://localhost:*', 'http://127.0.0.1:*']);
  assert.deepEqual(h['connect-src'], ["'self'"]);
  assert.equal(m['frame-ancestors'], undefined, 'browsers ignore frame-ancestors in a meta tag and log an error');
  delete m['connect-src']; delete h['connect-src']; delete h['frame-ancestors'];
  assert.deepEqual(m, h);
  assert.deepEqual(h['script-src'], ["'self'"]);
});

test('the page has no inline script or inline event handler', () => {
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /\son[a-z]+=/i);
});

test('mode C snippets allow exactly one origin and never credentials', () => {
  assert.doesNotMatch(guide, /Access-Control-Allow-Origin\s+"?\*/);
  assert.doesNotMatch(guide, /Allow-Credentials\s/);
  assert.match(guide, /Access-Control-Allow-Headers "x-api-key, content-type"/);
});
