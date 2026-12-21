// Keeps the security policies in step: the meta tag in index.html, for
// browser-only hosts, and the header the photo server sends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CSP } from '../../server/static-files.mjs';

const html = readFileSync(new URL('../../static/index.html', import.meta.url), 'utf8');

const directives = policy => Object.fromEntries(policy.split(';').map(d => d.trim()).filter(Boolean)
  .map(d => { const [name, ...values] = d.split(/\s+/); return [name, values]; }));

test('the meta policy equals the server header apart from frame-ancestors and wasm-unsafe-eval', () => {
  const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  const m = directives(meta);
  const h = directives(CSP);
  assert.deepEqual(m['connect-src'], ["'self'"], 'the page calls only its own origin');
  assert.deepEqual(h['connect-src'], ["'self'"]);
  assert.equal(m['frame-ancestors'], undefined, 'browsers ignore frame-ancestors in a meta tag and log an error');
  assert.deepEqual(h['frame-ancestors'], ["'none'"]);
  // Workers take their policy from their own header, so the WebAssembly
  // permission for oxipng is in the header only.
  assert.deepEqual(h['script-src'], ["'self'", "'wasm-unsafe-eval'"]);
  assert.deepEqual(m['script-src'], ["'self'"]);
  delete h['frame-ancestors']; delete h['script-src']; delete m['script-src'];
  assert.deepEqual(m, h);
});

test('the page has no inline script or inline event handler', () => {
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /\son[a-z]+=/i);
});
