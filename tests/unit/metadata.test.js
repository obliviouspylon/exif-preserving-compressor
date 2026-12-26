// M01b: the metadata engine (server/metadata.mjs) and its routes
// (server/metadata-routes.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_TAGS, createMetadataEngine, escapeValue, MetadataError, sniffType, writeArgs } from '../../server/metadata.mjs';
import { fromOtherSite } from '../../server/metadata-routes.mjs';
import { resolveExifTool, TESTED_VERSION } from '../../server/exiftool.mjs';
import { createPhotoServer } from '../../server/index.mjs';
import { readConfig } from '../../server/config.mjs';

const fixture = (folder, name) => readFileSync(fileURLToPath(new URL(`../fixtures/${folder}/${name}`, import.meta.url)));
const realDir = fileURLToPath(new URL(`../../.cache/tools/exiftool/Image-ExifTool-${TESTED_VERSION}`, import.meta.url));
const hasReal = existsSync(join(realDir, 'exiftool'));
const real = hasReal ? createMetadataEngine(resolveExifTool({ path: realDir })) : null;
const needsReal = { skip: !hasReal && 'ExifTool is not in .cache/tools' };

const JPEG = fixture('viewer', 'scene.jpg');
const PNG = fixture('phase0', 'png_icc.png');

// --- Pure parts --------------------------------------------------------------

test('file type comes from the bytes: JPEG, PNG and WebP', () => {
  assert.equal(sniffType(JPEG), 'image/jpeg');
  assert.equal(sniffType(PNG), 'image/png');
  assert.equal(sniffType(fixture('phase0', 'webp_renamed.jpg')), 'image/webp');
  assert.equal(sniffType(Buffer.from('<html>')), null);
});

test('values reach ExifTool as printable ASCII, decoded by -E', () => {
  assert.equal(escapeValue('Café & <b>\nline'), 'Caf&#xe9; &amp; &lt;b&gt;&#xa;line');
  assert.equal(escapeValue('😀'), '&#x1f600;');
  assert.equal(escapeValue(43.6426), '43.6426');
});

test('write arguments: only date, time, location and description tags, checked values, null deletes', () => {
  assert.deepEqual(writeArgs({ 'EXIF:DateTimeOriginal': '2019:06:12 14:30:00', 'EXIF:GPSLatitude': 0, 'EXIF:GPSLatitudeRef': 'S', 'XMP-exif:GPSLongitude': null }), [
    '-EXIF:DateTimeOriginal=2019:06:12 14:30:00', '-EXIF:GPSLatitude#=0', '-EXIF:GPSLatitudeRef=S', '-XMP-exif:GPSLongitude=',
  ]);
  // IPTC dates are ASCII and need no character set; IPTC text goes in as UTF-8.
  assert.deepEqual(writeArgs({ 'IPTC:DateCreated': '2019:06:12', 'IPTC:TimeCreated': '14:30:00-04:00' }), ['-IPTC:DateCreated=2019:06:12', '-IPTC:TimeCreated=14:30:00-04:00']);
  assert.deepEqual(writeArgs({ 'IPTC:Caption-Abstract': 'é', 'IPTC:CodedCharacterSet': 'UTF8' }), ['-IPTC:Caption-Abstract=&#xe9;', '-IPTC:CodedCharacterSet=UTF8', '-charset', 'iptc=UTF8']);

  const refused = (tags, kind) => assert.throws(() => writeArgs(tags), e => e instanceof MetadataError && e.kind === kind && e.status === 400);
  // Camera, lens, exposure and descriptive tags are not writable at all.
  for (const tag of ['EXIF:Make', 'EXIF:Model', 'EXIF:LensModel', 'EXIF:ISO', 'EXIF:Orientation', 'XMP-xmp:Rating', 'XMP-dc:Subject', 'IPTC:Keywords']) {
    refused({ [tag]: 'x' }, 'tag-not-allowed');
  }
  refused({ 'all': null }, 'tag-not-allowed');
  refused({ '-o': 'x' }, 'tag-not-allowed');
  refused({ toString: 'x' }, 'tag-not-allowed');
  refused({}, 'bad-tags');
  refused([], 'bad-tags');
  refused({ 'EXIF:GPSLatitude': -1 }, 'bad-value');
  refused({ 'EXIF:GPSLatitude': 91 }, 'bad-value');
  refused({ 'EXIF:GPSLatitude': '43' }, 'bad-value');
  refused({ 'XMP-exif:GPSLongitude': 181 }, 'bad-value');
  refused({ 'EXIF:DateTimeOriginal': '2019-06-12 14:30:00' }, 'bad-value');
  refused({ 'EXIF:OffsetTimeOriginal': '-4:00' }, 'bad-value');
  refused({ 'IPTC:TimeCreated': '14:30' }, 'bad-value');
  refused({ 'XMP-exif:DateTimeOriginal': '2019-06-12T14:30:00\n-o' }, 'bad-value');
  refused({ 'EXIF:GPSAltitudeRef': 2 }, 'bad-value');
  refused({ 'XMP-dc:Description': 'a\u0000b' }, 'bad-value');
  refused({ 'XMP-dc:Description': 'x'.repeat(4001) }, 'bad-value');
  refused({ 'IPTC:Caption-Abstract': 'é'.repeat(1001) }, 'bad-value');
  refused({ 'IPTC:CodedCharacterSet': 'Latin' }, 'bad-value');
  // Every argument is printable ASCII, whatever the values hold.
  for (const a of writeArgs({ 'XMP-dc:Description': 'Zürich\n東京' })) assert.match(a, /^[\x20-\x7e]+$/);
  assert.ok(Object.keys(ALLOWED_TAGS).every(n => /^[A-Za-z0-9-]+:[A-Za-z0-9-]+$/.test(n)));
});

test('requests from other sites are refused; same-origin, null-origin and non-browser requests are not', () => {
  const req = headers => ({ headers: { host: '127.0.0.1:8080', ...headers } });
  assert.equal(fromOtherSite(req({ 'sec-fetch-site': 'same-origin', origin: 'null' })), false);
  assert.equal(fromOtherSite(req({ 'sec-fetch-site': 'cross-site' })), true);
  assert.equal(fromOtherSite(req({ 'sec-fetch-site': 'same-site' })), true);
  assert.equal(fromOtherSite(req({ origin: 'http://127.0.0.1:8080' })), false);
  assert.equal(fromOtherSite(req({ origin: 'https://evil.example' })), true);
  assert.equal(fromOtherSite(req({})), false);
});

// --- Engine with a stand-in runner -------------------------------------------

test('engine: requests beyond the running limit wait, and a full queue answers busy', async () => {
  const pending = [];
  const run = () => new Promise(resolve => pending.push(() => resolve({ code: 0, stdout: Buffer.from('[{"File:ImageDataHash":"h"}]'), stderr: '' })));
  const engine = createMetadataEngine({ command: 'x', args: [] }, { run, concurrency: 1, queueLimit: 1 });
  const first = engine.read(JPEG);
  const second = engine.read(JPEG);
  await assert.rejects(engine.read(JPEG), e => e.kind === 'busy' && e.status === 503);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(engine.stats(), { running: 1, waiting: 1 });
  pending.shift()();
  assert.equal((await first).imageDataSha256, 'h');
  await new Promise(r => setImmediate(r));
  pending.shift()();
  assert.equal((await second).imageDataSha256, 'h');
  assert.deepEqual(engine.stats(), { running: 0, waiting: 0 });
});

test('engine: any ExifTool message fails a write, and each failure has its kind', async () => {
  const engineWith = result => createMetadataEngine({ command: 'x', args: [] }, { run: async () => result });
  const tags = { 'EXIF:OffsetTimeOriginal': '+03:00' };
  const fails = async (result, kind, pattern) => {
    await assert.rejects(engineWith(result).write(JPEG, tags), e => e.kind === kind && pattern.test(e.message));
  };
  await fails({ code: 0, stdout: JPEG, stderr: 'Warning: [minor] Odd thing' }, 'exiftool-failed', /refused the write: Warning: \[minor\] Odd thing/);
  await fails({ code: 1, stdout: Buffer.alloc(0), stderr: '' }, 'exiftool-failed', /exit code 1/);
  await fails({ code: 0, stdout: Buffer.from('not an image'), stderr: '' }, 'exiftool-failed', /no file of the same type/);
  await fails({ timedOut: true }, 'timeout', /did not finish/);
  await fails({ tooLarge: true }, 'exiftool-failed', /larger than expected/);
  await fails({ spawnError: Object.assign(new Error('x'), { code: 'ENOENT' }) }, 'exiftool-unavailable', /could not start \(ENOENT\)/);
  await assert.rejects(engineWith({}).write(Buffer.from('GIF89a'), tags), e => e.kind === 'unsupported-type' && e.status === 415);
  await assert.rejects(engineWith({}).read(Buffer.from('<html>')), e => e.kind === 'unsupported-type');
});

// --- Engine with the real ExifTool -------------------------------------------

test('real: a read lists tags by group, the image-data hash and no pipe details', needsReal, async () => {
  const r = await real.read(JPEG);
  assert.equal(r.type, 'image/jpeg');
  assert.match(r.imageDataSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(r.warnings, []);
  assert.ok(Object.keys(r.tags).some(k => k.startsWith('File:')));
  assert.ok(!Object.keys(r.tags).some(k => k === 'SourceFile' || k.startsWith('System:')));
  const png = await real.read(PNG);
  assert.equal(png.type, 'image/png');
  assert.match(png.imageDataSha256, /^[0-9a-f]{64}$/);
});

// Tags ExifTool adds when it creates a new EXIF, XMP or IPTC block. M03's
// before-and-after check must allow these.
const STRUCTURE = new Set(['File:ExifByteOrder', 'File:CurrentIPTCDigest', 'IPTC:EnvelopeRecordVersion', 'IPTC:ApplicationRecordVersion', 'IPTC:CodedCharacterSet', 'XMP-x:XMPToolkit']);

function changedTags(before, after) {
  const keys = new Set([...Object.keys(before.tags), ...Object.keys(after.tags)]);
  return [...keys].filter(k => JSON.stringify(before.tags[k]) !== JSON.stringify(after.tags[k])
    && !STRUCTURE.has(k) && !k.startsWith('Composite:') && k !== 'File:FileSize');
}

for (const [name, bytes] of [['JPEG', JPEG], ['PNG with an ICC profile', PNG]]) {
  test(`real: a ${name} gets exactly the approved fields, with the image data and colour profile unchanged`, needsReal, async () => {
    const before = await real.read(bytes);
    const written = await real.write(bytes, {
      'EXIF:DateTimeOriginal': '2019:06:12 14:30:00',
      'EXIF:OffsetTimeOriginal': '-04:00',
      'EXIF:GPSLatitude': 0,
      'EXIF:GPSLatitudeRef': 'N',
      'EXIF:GPSLongitude': 79.3871,
      'EXIF:GPSLongitudeRef': 'W',
      'XMP-exif:DateTimeOriginal': '2019-06-12T14:30:00-04:00',
      'XMP-exif:GPSLatitude': 0,
      'XMP-exif:GPSLongitude': -79.3871,
      'XMP-dc:Description': 'Zürich, line one\nline two & <more>',
    });
    assert.equal(written.type, before.type);
    const after = await real.read(written.bytes);
    assert.equal(after.imageDataSha256, before.imageDataSha256);
    assert.deepEqual(after.warnings, []);
    const t = after.tags;
    assert.equal(t['ExifIFD:DateTimeOriginal'], '2019:06:12 14:30:00');
    assert.equal(t['ExifIFD:OffsetTimeOriginal'], '-04:00');
    assert.equal(t['GPS:GPSLatitude'], 0);
    assert.equal(t['GPS:GPSLatitudeRef'], 'N');
    assert.equal(t['GPS:GPSLongitude'], 79.3871);
    assert.equal(t['GPS:GPSLongitudeRef'], 'W');
    assert.equal(t['XMP-exif:DateTimeOriginal'], '2019:06:12 14:30:00-04:00');
    assert.equal(t['XMP-exif:GPSLongitude'], -79.3871);
    assert.equal(t['XMP-dc:Description'], 'Zürich, line one\nline two & <more>');
    // NoMandatory: no ColorSpace, ComponentsConfiguration or other added tag.
    assert.deepEqual(changedTags(before, after).sort(), [
      'ExifIFD:DateTimeOriginal', 'ExifIFD:OffsetTimeOriginal', 'GPS:GPSLatitude', 'GPS:GPSLatitudeRef',
      'GPS:GPSLongitude', 'GPS:GPSLongitudeRef', 'XMP-dc:Description', 'XMP-exif:DateTimeOriginal', 'XMP-exif:GPSLatitude', 'XMP-exif:GPSLongitude',
    ].sort());
    for (const k of Object.keys(before.tags).filter(k => k.startsWith('ICC'))) assert.deepEqual(t[k], before.tags[k], k);
  });
}

test('real: deleting a tag leaves the others, and IPTC dates are written as given', needsReal, async () => {
  const first = await real.write(JPEG, { 'EXIF:OffsetTimeOriginal': '+01:00', 'IPTC:DateCreated': '2019:06:12', 'IPTC:TimeCreated': '14:30:00+01:00' });
  const second = await real.write(first.bytes, { 'EXIF:OffsetTimeOriginal': null });
  const t = (await real.read(second.bytes)).tags;
  assert.equal(t['ExifIFD:OffsetTimeOriginal'], undefined);
  assert.equal(t['IPTC:DateCreated'], '2019:06:12');
  assert.equal(t['IPTC:TimeCreated'], '14:30:00+01:00');
  assert.equal(t['IPTC:CodedCharacterSet'], undefined, 'no character-set marker');
});

test('real: a damaged file is reported, its write fails, and the next call still works', needsReal, async () => {
  const cut = JPEG.subarray(0, 400);
  await assert.rejects(real.write(cut, { 'EXIF:OffsetTimeOriginal': '+01:00' }), e => e.kind === 'exiftool-failed' && e.status === 422);
  const read = await real.read(cut).then(r => r.warnings.join(' '), e => e.message);
  assert.ok(read.length > 0, 'the damage is named');
  assert.match((await real.read(JPEG)).imageDataSha256, /^[0-9a-f]{64}$/);
});

// --- Routes ------------------------------------------------------------------

async function withServer(options, fn) {
  const server = createPhotoServer(readConfig({}), options);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

const fakeEngine = {
  read: async bytes => ({ type: sniffType(bytes), tags: { 'File:FileType': 'JPEG' }, imageDataSha256: 'h', warnings: [] }),
  write: async (bytes, tags) => {
    if (tags['EXIF:GPSLatitude'] === 99) throw new MetadataError(400, 'bad-value', 'The value for EXIF:GPSLatitude is not valid.');
    return { type: 'image/jpeg', bytes: Buffer.concat([bytes, Buffer.from(JSON.stringify(tags))]) };
  },
};

function writeForm(bytes, tags) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: 'image/jpeg' }), 'photo.jpg');
  form.append('tags', JSON.stringify(tags));
  return form;
}

test('routes: read takes the file, write takes a form, and both answer without an Immich key', async () => {
  await withServer({ metadataEngine: fakeEngine, exiftool: { available: true } }, async origin => {
    const read = await fetch(`${origin}/api/metadata/read`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: JPEG });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await read.json(), { type: 'image/jpeg', tags: { 'File:FileType': 'JPEG' }, imageDataSha256: 'h', warnings: [] });

    const write = await fetch(`${origin}/api/metadata/write`, { method: 'POST', body: writeForm(JPEG, { 'EXIF:GPSLatitude': 2 }) });
    assert.equal(write.status, 200);
    assert.equal(write.headers.get('content-type'), 'image/jpeg');
    const out = Buffer.from(await write.arrayBuffer());
    assert.ok(out.subarray(0, JPEG.length).equals(JPEG));
    assert.equal(out.subarray(JPEG.length).toString(), '{"EXIF:GPSLatitude":2}');

    const bad = await fetch(`${origin}/api/metadata/write`, { method: 'POST', body: writeForm(JPEG, { 'EXIF:GPSLatitude': 99 }) });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).kind, 'bad-value');
  });
});

test('routes: wrong method, path, type, form, origin or size are refused before ExifTool runs', async () => {
  let calls = 0;
  const counting = { read: async b => (calls++, fakeEngine.read(b)), write: async (b, t) => (calls++, fakeEngine.write(b, t)) };
  await withServer({ metadataEngine: counting, exiftool: { available: true } }, async origin => {
    const post = (path, init) => fetch(`${origin}/api/metadata/${path}`, { method: 'POST', ...init });
    assert.equal((await fetch(`${origin}/api/metadata/read`)).status, 405);
    assert.equal((await post('other', { body: JPEG })).status, 404);
    assert.equal((await post('read', { headers: { 'content-type': 'text/plain' }, body: JPEG })).status, 415);
    assert.equal((await post('write', { headers: { 'content-type': 'image/jpeg' }, body: JPEG })).status, 415);
    const noTags = new FormData();
    noTags.append('file', new Blob([JPEG]));
    assert.equal((await post('write', { body: noTags })).status, 400);
    const notJson = new FormData();
    notJson.append('file', new Blob([JPEG]));
    notJson.append('tags', '{nope');
    assert.equal((await (await post('write', { body: notJson })).json()).kind, 'bad-tags');
    const crossSite = await post('read', { headers: { 'content-type': 'image/jpeg', 'sec-fetch-site': 'cross-site' }, body: JPEG });
    assert.equal(crossSite.status, 403);
    // A declared size over the limit is refused before the body is read.
    const status = await new Promise((resolve, reject) => {
      const req = request(`${origin}/api/metadata/read`, { method: 'POST', headers: { 'content-type': 'image/jpeg', 'content-length': String(200 * 1024 * 1024) } }, res => resolve(res.statusCode));
      req.on('error', reject);
      req.write(JPEG);
    });
    assert.equal(status, 413);
  });
  assert.equal(calls, 0);
});

test('routes: without ExifTool both routes say why', async () => {
  await withServer({ exiftool: { available: false, message: 'ExifTool was not found.' } }, async origin => {
    const res = await fetch(`${origin}/api/metadata/read`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: JPEG });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { kind: 'exiftool-unavailable', message: 'ExifTool was not found.' });
  });
});

test('routes: a real write through the server, read back through the server', needsReal, async () => {
  await withServer({ metadataEngine: real, exiftool: { available: true } }, async origin => {
    const written = await fetch(`${origin}/api/metadata/write`, { method: 'POST', body: writeForm(JPEG, { 'EXIF:OffsetTimeOriginal': '+09:00' }) });
    assert.equal(written.status, 200);
    const read = await fetch(`${origin}/api/metadata/read`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: await written.arrayBuffer() });
    assert.equal((await read.json()).tags['ExifIFD:OffsetTimeOriginal'], '+09:00');
  });
});
