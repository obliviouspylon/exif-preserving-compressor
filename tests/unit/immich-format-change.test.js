// PL02d: a PNG in Immich replaced by its converted JPEG or WebP, from the
// checks before the upload to the original in the trash, and found again when
// it comes back. Runs against the mock Immich.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { startMockImmich, defaultLibrary, uuid, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { memoryStore } from '../helpers/memory-store.js';
import { chunk, makePng, rowsOf } from '../helpers/png-writer.js';
import { jpegSize } from '../helpers/image-meta.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import { importAssets } from '../../static/js/immich/source-adapter.js';
import { summarize } from '../../static/js/immich/gallery-model.js';
import { preparePhoto } from '../../static/js/immich/staging.js';
import { COPY_PERMISSIONS, scopeOf } from '../../static/js/immich/replace-plan.js';
import { exportJournal, newAssetId, readJournal } from '../../static/js/immich/journal.js';
import { uploadBatch } from '../../static/js/immich/upload.js';
import { trashBatch } from '../../static/js/immich/trash.js';
import { findReturned } from '../../static/js/immich/returned.js';
import { verifyOriginal } from '../../static/js/immich/verify-original.js';
import { decisionEvidence, ensureDigest } from '../../static/js/report.js';
import { buildJpeg, buildWebp, readPngMetadata } from '../../static/js/png/convert.js';

const fixture = path => readFileSync(new URL(`../fixtures/${path}`, import.meta.url));
const SCENE = fixture('viewer/scene.jpg');
const WEBP = fixture('phase0/real.webp');
const XMP = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF/></x:xmpmeta>';
const xmpChunk = chunk('iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\0\0\0\0', 'latin1'), Buffer.from(XMP)]));

// Noise, so the PNG is larger than the fixture that stands in for the
// browser's encoder output.
const png = ({ width, height }, { channels = 3, chunks = [xmpChunk] } = {}) => {
  let seed = 1;
  const noise = () => (seed = (seed * 48271) % 2147483647) & 255;
  return Buffer.from(makePng(width, height, channels === 4 ? 6 : 2, 8, rowsOf(width, height, () => Array.from({ length: channels }, noise)), { before: chunks }));
};
const webpSize = { width: WEBP.readUInt16LE(26) & 0x3fff, height: WEBP.readUInt16LE(28) & 0x3fff };
const jpegSource = png(jpegSize(SCENE));
const webpSource = png(webpSize);

let mock;
let photo;
let client;
let store;
before(async () => {
  mock = await startMockImmich({ keys: { full: { name: 'Full', permissions: [...READ_ONLY_PERMISSIONS, 'asset.upload', ...COPY_PERMISSIONS, 'asset.delete'] } }, uploads: true });
  photo = await startPhotoServer(mock.origin);
});
after(async () => {
  await photo.close();
  await mock.close();
});
async function open(bytes, name = 'Screenshot.PNG') {
  const all = defaultLibrary();
  const assets = [...all.assets.filter(a => a.n < 4), { n: 50, name, bytes, mime: 'image/png', taken: '2024-05-18T09:00:00.000Z', albums: [1], tags: [1], description: 'A receipt', rating: 3 }];
  mock.reset({ library: { ...all, assets } });
  store = memoryStore();
  client = createImmichClient({ fetchImpl: (...a) => fetch(...a), apiBase: photo.apiBase });
  assert.equal((await client.connect('full', { immichUrl: 'http://immich.test', mode: 'replace' })).ok, true);
}
beforeEach(() => open(jpegSource));

const options = () => ({ client, store, wait: async () => {}, lock: (scope, id, fn) => fn() });
const inMock = id => mock.state.assets.find(a => a.dto.id === id);

// The PNG converted and approved. build: another file than the right one.
async function converted(target, { background = null, build } = {}) {
  const scope = scopeOf(client.state());
  const { entries } = await importAssets([summarize(await client.asset(uuid('asset', 50)), scope.accountId)], { client, scope });
  const { file, source } = entries[0];
  const meta = await readPngMetadata(new Uint8Array(await file.arrayBuffer()));
  const bytes = build ? build(meta) : target === 'image/webp' ? buildWebp(new Uint8Array(WEBP), meta) : buildJpeg(new Uint8Array(SCENE), meta);
  const blob = Object.assign(new Blob([bytes], { type: target }), { generation: 1, qualityTag: 80 });
  await ensureDigest(blob);
  const item = {
    id: 50, name: file.name, type: file.type, size: file.size, fileObj: file, source, quality: 80, jpegEncoder: 'browser', convert: { target, background },
    decision: 'accepted_compressed', compressedBlob: blob,
    analysis: { key: '50:1', status: 'ready', full: { scope: 'full', ssimulacra2: { score: 91.2, algorithm: 'ssimulacra2' }, ssim: { ssimRaw: 0.99 } } },
  };
  item.evidence = decisionEvidence(item);
  return item;
}

for (const [target, source, name] of [['image/jpeg', jpegSource, 'Screenshot.jpg'], ['image/webp', webpSource, 'Screenshot.webp']]) {
  test(`a PNG is replaced by its ${target}, and found when it comes back`, async () => {
    await open(source);
    const r = await preparePhoto(await converted(target), { client, store });
    assert.equal(r.ok, true, r.blockers?.join(' '));
    const { job } = r;
    assert.deepEqual([job.source.name, job.source.mime], ['Screenshot.PNG', 'image/png']);
    assert.deepEqual([job.candidate.name, job.candidate.mime, job.candidate.encoder], [name, target, target === 'image/jpeg' ? 'browser' : null]);

    // The journal comes back from its file. A WebP turned into a PNG does not.
    const restored = await readJournal(exportJournal([job]), scopeOf(client.state()));
    assert.equal(restored.jobs[0].candidate.mime, target);
    const wrong = { ...job, source: { ...job.source, mime: 'image/jpeg' }, candidate: { ...job.candidate, mime: 'image/png' } };
    await assert.rejects(readJournal(exportJournal([wrong]), scopeOf(client.state())));

    const [up] = await uploadBatch([{ id: job.id, sha256: job.candidate.sha256, assetId: job.source.assetId }], options());
    assert.equal(up.ok, true, up.message);
    const [done] = await trashBatch([{ id: job.id, assetId: job.source.assetId }], options());
    assert.equal(done.job.state, 'COMPLETE', done.message);
    const kept = inMock(newAssetId(done.job));
    assert.deepEqual([kept.dto.originalFileName, kept.dto.originalMimeType], [name, target]);
    assert.deepEqual([kept.dto.exifInfo.description, kept.dto.exifInfo.rating, kept.albumIds], ['A receipt', 3, [uuid('album', 1)]]);
    const old = inMock(job.source.assetId);
    assert.equal(old.dto.isTrashed, true);

    // Another browser, without the journal, has only the note to go by.
    mock.state.assets.splice(mock.state.assets.indexOf(old), 1);
    const back = { ...old, albumIds: [], metadata: [], dto: { ...old.dto, id: randomUUID(), isTrashed: false, tags: [], exifInfo: { ...old.dto.exifInfo, description: '', rating: null } } };
    mock.state.assets.push(back);
    store = memoryStore();
    const { pairs } = await findReturned(options());
    assert.deepEqual(pairs.map(p => [p.returnedId, p.keptId, p.reasons]), [[back.dto.id, kept.dto.id, []]]);
  });
}

test('a converted file that is not what the user confirmed is blocked', async () => {
  const rejects = async (item, expected) => {
    const r = await preparePhoto(item, { client, store });
    assert.equal(r.ok, false, String(expected));
    assert.match(r.blockers.join(' '), expected);
  };
  await rejects(await converted('image/jpeg', { build: meta => buildJpeg(new Uint8Array(SCENE), { ...meta, xmp: null }) }), /XMP in the output does not match/);
  await rejects(await converted('image/webp', { build: meta => buildJpeg(new Uint8Array(SCENE), meta) }), /expected WebP/);
  const changed = await converted('image/webp', { build: meta => buildJpeg(new Uint8Array(SCENE), meta) });
  changed.compressedBlob.metadata = { fields: [{ id: 'date' }], planKey: 'x' };
  await rejects(changed, /does not have the chosen format/);

  await open(png(jpegSize(SCENE), { channels: 4 }));
  await rejects(await converted('image/jpeg'), /no background colour/);
  assert.equal((await preparePhoto(await converted('image/jpeg', { background: '#ffffff' }), { client, store })).ok, true);

  await open(png(jpegSize(SCENE), { chunks: [chunk('tEXt', Buffer.from('Raw profile type exif\0\nexif\n 4\n00', 'latin1'))] }));
  await rejects(await converted('image/jpeg'), /stored as PNG text that cannot be read/);
});

test('a WebP passes the download check, and one that is recorded as another type does not', async () => {
  const blob = new Blob([WEBP]);
  const response = { status: 200, contentType: 'image/webp', contentLength: blob.size };
  const checksum = createHash('sha1').update(WEBP).digest('hex');
  const expected = { checksum, bytes: blob.size, mime: 'image/webp' };
  assert.equal((await verifyOriginal(blob, response, expected)).ok, true);
  assert.equal((await verifyOriginal(blob, response, { ...expected, mime: 'image/png' })).code, 'type');
});
