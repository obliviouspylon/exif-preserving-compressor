// Keeps the security policies in step: the meta tag in index.html, for
// browser-only hosts, and the header the photo server sends. Also checks the
// files this project did not write against docs/third-party-files.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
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

const root = new URL('../../', import.meta.url);
const list = readFileSync(new URL('docs/third-party-files.md', root), 'utf8');
const listed = Object.fromEntries([...list.matchAll(/^\| `(static\/[^`]+)` .*`([0-9a-f]{64})` \|\r?$/gm)].map(m => [m[1], m[2]]));

test('every third-party file is the one recorded', () => {
  assert.ok(Object.keys(listed).length >= 8);
  for (const [path, sha256] of Object.entries(listed)) {
    let bytes = readFileSync(new URL(path, root));
    // Git on Windows may check text files out with other line endings.
    if (path.endsWith('.js') && !path.includes('/vendor/')) bytes = Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, path);
  }
});

test('no program, font or image is served without being recorded', () => {
  const served = readdirSync(new URL('static/', root), { recursive: true, withFileTypes: true })
    .filter(e => e.isFile()).map(e => `static/${`${e.parentPath}/${e.name}`.replace(/[\\/]+/g, '/').split('/static/').pop()}`);
  const foreign = served.filter(p => /^static\/vendor\/.*\.(js|wasm)$|\.(wasm|woff2?|min\.js|jpe?g|png|webp|ico)$/.test(p));
  assert.deepEqual(foreign.sort(), Object.keys(listed).sort());
});

test('the page loads nothing from another site', () => {
  for (const [, url] of html.matchAll(/<(?:script|link|img|iframe|source)\b[^>]*?\b(?:src|href)="([^"]+)"/gi)) assert.doesNotMatch(url, /^(https?:)?\/\//, url);
  const css = ['app.css', 'immich.css', 'metadata.css', 'fonts/outfit.css'].map(f => readFileSync(new URL(`static/${f}`, root), 'utf8')).join('\n');
  assert.doesNotMatch(css, /url\(\s*['"]?(https?:)?\/\/|@import/);
});
