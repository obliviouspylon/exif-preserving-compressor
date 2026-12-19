// A04: verified original downloads, against the mock v4.0.0 server with
// damaged originals.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startMockImmich, uuid } from '../helpers/mock-immich.js';
import { checkReachability } from '../../static/js/immich/reachability.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import { importAssets } from '../../static/js/immich/source-adapter.js';
import { summarize } from '../../static/js/immich/gallery-model.js';
import { checksumToHex, sha1Hex, sniffType, verifyOriginal } from '../../static/js/immich/verify-original.js';

let mock;
before(async () => {
  mock = await startMockImmich({ damage: { 2: 'truncate', 3: 'corrupt', 4: 'short', 5: 'html' } });
});
after(() => mock.close());
beforeEach(() => mock.reset());

const page = { protocol: 'http:', origin: 'http://app.test' };
async function connected() {
  const fetchImpl = (...a) => fetch(...a);
  const c = createImmichClient({ fetchImpl, reach: input => checkReachability(input, { fetch: fetchImpl, page }) });
  const r = await c.connect(mock.origin, 'test-read-key');
  assert.equal(r.ok, true);
  return c;
}
const expectedFor = async (c, n) => {
  const a = await c.asset(uuid('asset', n));
  return { checksum: a.checksum, bytes: a.exifInfo?.fileSizeInByte ?? null, mime: a.originalMimeType };
};

test('checksums: base64 and hex give the same lowercase hex; anything else is refused', async () => {
  const bytes = Buffer.from('hello');
  const hex = createHash('sha1').update(bytes).digest('hex');
  assert.equal(checksumToHex(createHash('sha1').update(bytes).digest('base64')), hex);
  assert.equal(checksumToHex(hex.toUpperCase()), hex);
  assert.equal(checksumToHex('abc'), null);
  assert.equal(checksumToHex(null), null);
  assert.equal(await sha1Hex(new Blob([bytes])), hex);
});

test('file signatures', () => {
  assert.equal(sniffType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
  assert.equal(sniffType(new TextEncoder().encode('  <!DOCTYPE html><html>')), 'text');
  assert.equal(sniffType(new TextEncoder().encode('RIFF....WEBP')), null);
});

test('verifyOriginal refuses each kind of bad download', async () => {
  const jpeg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])]);
  const checksum = await sha1Hex(jpeg);
  const ok = { status: 200, contentType: 'image/jpeg', contentLength: 7 };
  const exp = { checksum, bytes: 7, mime: 'image/jpeg' };
  assert.equal((await verifyOriginal(jpeg, ok, exp)).ok, true);
  assert.equal((await verifyOriginal(jpeg, { ...ok, contentLength: null }, { ...exp, bytes: null })).ok, true);
  assert.equal((await verifyOriginal(jpeg, { ...ok, status: 206 }, exp)).code, 'http');
  assert.equal((await verifyOriginal(jpeg, { ...ok, contentType: 'text/html; charset=utf-8' }, exp)).code, 'html');
  assert.equal((await verifyOriginal(jpeg, { ...ok, contentLength: 9 }, exp)).code, 'truncated');
  assert.equal((await verifyOriginal(jpeg, ok, { ...exp, bytes: 8 })).code, 'size');
  assert.equal((await verifyOriginal(jpeg, ok, { ...exp, mime: 'image/png' })).code, 'type');
  assert.equal((await verifyOriginal(jpeg, ok, { ...exp, checksum: null })).code, 'checksum-missing');
  assert.equal((await verifyOriginal(jpeg, ok, { ...exp, checksum: '0'.repeat(40) })).code, 'checksum');
});

test('a healthy original downloads, unedited, and passes every check', async () => {
  const c = await connected();
  const r = await c.original(uuid('asset', 1), await expectedFor(c, 1));
  assert.equal(r.ok, true, r.message);
  assert.equal(r.type, 'image/jpeg');
  assert.equal(r.blob.size, mock.state.assets[0].bytes.length);
  const log = mock.requests.find(q => q.route === 'GET /assets/{id}/original');
  assert.equal(log.query, '?edited=false');
  const png = await c.original(uuid('asset', 6), await expectedFor(c, 6));
  assert.equal(png.ok, true);
});

// 2 drops the connection, 3 has a flipped byte, 4 is a complete but short
// response (its Content-Length matches), 5 is a proxy error page.
test('damaged originals are refused with a reason', async () => {
  const c = await connected();
  const codes = {};
  for (const n of [2, 3, 4, 5]) codes[n] = (await c.original(uuid('asset', n), await expectedFor(c, n))).code;
  assert.deepEqual(codes, { 2: 'truncated', 3: 'checksum', 4: 'size', 5: 'html' });
  assert.equal(mock.writes.length, 0);
});

test('an HTTP error and a cancelled download', async () => {
  const c = await connected();
  const missing = await c.original(uuid('asset', 999), { checksum: null, bytes: null, mime: 'image/jpeg' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'http');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(c.original(uuid('asset', 1), await expectedFor(c, 1), { signal: controller.signal }), { name: 'AbortError' });
});

test('faces: machine-learning and manual sources, and the asset must be visible', async () => {
  const c = await connected();
  assert.deepEqual((await c.faces(uuid('asset', 1))).map(f => f.sourceType), ['machine-learning']);
  assert.deepEqual((await c.faces(uuid('asset', 2))).map(f => f.sourceType), ['manual']);
  assert.deepEqual(await c.faces(uuid('asset', 4)), []);
  await assert.rejects(c.faces('not-a-uuid'), { kind: 'invalid-request' });
});

test('importAssets: verified Files with their source, failures listed, unsupported skipped', async () => {
  const c = await connected();
  const me = c.state().account.id;
  const summaries = [];
  for (const n of [1, 3, 5, 7, 10]) summaries.push(summarize(await c.asset(uuid('asset', n)), me));
  const progress = [];
  const r = await importAssets(summaries, { client: c, serverVersion: '4.0.0', onProgress: p => progress.push(p) });
  assert.deepEqual(r.entries.map(e => e.file.name), ['scene.jpg', 'edited.jpg']);
  assert.deepEqual(r.failed.map(f => [f.name, f.code]).sort(), [['p3_scene.jpg', 'checksum'], ['png_icc.png', 'html']]);
  assert.deepEqual(r.skipped.map(s => s.name), ['real.webp']);
  const edited = r.entries[1];
  assert.equal(edited.file.type, 'image/jpeg');
  assert.equal(edited.file.size, mock.state.assets[9].bytes.length);
  assert.deepEqual(edited.source.protection, ['edited']);
  assert.equal(edited.source.sha1Verified, true);
  assert.equal(edited.source.serverVersion, '4.0.0');
  assert.equal(edited.source.checksum, mock.state.assets[9].dto.checksum);
  assert.deepEqual(progress.at(-1), { done: 4, total: 4, failed: 2 });
  assert.equal(mock.writes.length, 0);
});

test('importAssets stops when cancelled', async () => {
  const c = await connected();
  const s = summarize(await c.asset(uuid('asset', 1)), c.state().account.id);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(importAssets([s, s], { client: c, signal: controller.signal }), { name: 'AbortError' });
});
