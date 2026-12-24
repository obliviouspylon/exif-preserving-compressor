// The MozJPEG choice and the vendored encoder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DEFAULT_POLICY, policyForEncoder, validatePolicy } from '../../static/js/optimizer/policy.js';
import { encoderFor, qualityCap, QUALITY_CAPS, savedEncoder, saveEncoder } from '../../static/js/jpeg/encoder.js';

test('MozJPEG applies to JPEG output only, and the browser encoder is the default', () => {
  const jpeg = { type: 'image/jpeg' };
  assert.equal(encoderFor(jpeg), 'browser');
  assert.equal(encoderFor({ ...jpeg, jpegEncoder: 'mozjpeg' }), 'mozjpeg');
  const png = { type: 'image/png', jpegEncoder: 'mozjpeg' };
  assert.equal(encoderFor(png), 'browser');
  assert.equal(encoderFor({ ...png, convert: { target: 'image/jpeg' } }), 'mozjpeg');
  assert.equal(encoderFor({ ...png, convert: { target: 'image/webp' } }), 'webp');
  assert.equal(encoderFor({ type: 'image/webp', jpegEncoder: 'mozjpeg' }), 'webp');
});

test('each encoder has its own quality limit, in the settings and in the check', () => {
  assert.equal(DEFAULT_POLICY.maxQuality, QUALITY_CAPS.browser);
  assert.equal(DEFAULT_POLICY.maxQualityMozjpeg, QUALITY_CAPS.mozjpeg);
  assert.equal(policyForEncoder(DEFAULT_POLICY, 'browser').maxQuality, 85);
  const moz = policyForEncoder(DEFAULT_POLICY, 'mozjpeg');
  assert.equal(moz.maxQuality, 90);
  assert.equal(DEFAULT_POLICY.maxQualityWebp, QUALITY_CAPS.webp);
  assert.equal(policyForEncoder(DEFAULT_POLICY, 'webp').maxQuality, 95);
  const limit = qualityCap({ type: 'image/jpeg', jpegEncoder: 'mozjpeg' });
  assert.deepEqual(validatePolicy(moz, { limit }), []);
  assert.match(validatePolicy(moz)[0], /1 to 85/);
  assert.match(validatePolicy({ ...moz, maxQuality: 91 }, { limit })[0], /1 to 90/);
});

test('the saved choice survives, and anything unknown or blocked means the default', () => {
  const map = new Map();
  const storage = { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
  assert.equal(savedEncoder(storage), 'browser');
  saveEncoder('mozjpeg', storage);
  assert.equal(savedEncoder(storage), 'mozjpeg');
  saveEncoder('something else', storage);
  assert.equal(savedEncoder(storage), 'browser');
  const blocked = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.equal(savedEncoder(blocked), 'browser');
  saveEncoder('mozjpeg', blocked);
});

test('the vendored files match the checksums in their README', () => {
  const dir = new URL('../../static/vendor/mozjpeg/', import.meta.url);
  const readme = readFileSync(new URL('README.md', dir), 'utf8');
  for (const name of ['mozjpeg_enc.js', 'mozjpeg_enc.wasm']) {
    assert.ok(readme.includes(createHash('sha256').update(readFileSync(new URL(name, dir))).digest('hex')), name);
  }
  assert.match(readme, /based in part on the work of the Independent JPEG Group/);
});
