// Gallery data (A03): search bodies, protection rules, local filters, paging
// through the mock server and selection.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { loadSpec, createValidator } from '../helpers/openapi.js';
import { startMockImmich, defaultLibrary, uuid, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import {
  buildSearch, SORTS, DEFAULT_FILTERS, summarize, protectionReasons, applyLocal, hasLocalNarrowing,
  GalleryIndex, Selection, PAGE_SIZE,
} from '../../static/js/immich/gallery-model.js';

const v = createValidator(loadSpec('4.0.0'));
const searchSchema = v.requestSchema('/search/metadata', 'post');
const ME = uuid('user', 1);
let mock;
let photo;
let client;

before(async () => {
  mock = await startMockImmich({ library: defaultLibrary({ extra: 2000 }), keys: { k: { name: 'r', permissions: READ_ONLY_PERMISSIONS } } });
  photo = await startPhotoServer(mock.origin);
  const f = (...a) => fetch(...a);
  client = createImmichClient({ fetchImpl: f, apiBase: photo.apiBase });
  assert.equal((await client.connect('k')).ok, true);
});
after(async () => {
  await photo.close();
  await mock.close();
});

async function loadAll(filters, sortKey) {
  const index = new GalleryIndex();
  do {
    const page = await client.search(buildSearch(filters, sortKey, index.cursor));
    index.append(page, ME);
  } while (!index.done);
  return index;
}

test('trash: the server returns it for a structured filter, and the app leaves it out twice', async () => {
  const body = buildSearch({ media: 'ALL' }, 'taken-desc');
  assert.deepEqual(body.filter.trashedAt, { eq: null });
  delete body.filter.trashedAt;
  const raw = await (await fetch(`${mock.origin}/api/search/metadata`, {
    method: 'POST', headers: { 'x-api-key': 'k', 'content-type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  assert.ok(raw.assets.items.some(a => a.isTrashed), 'the mock behaves like the real server');
  const page = await client.search(body);
  assert.equal(page.items.length, raw.assets.items.length - 1);
  assert.ok(page.items.every(a => !a.isTrashed));
});

test('every search body matches the v4.0.0 request schema', () => {
  const variants = [
    {},
    { media: 'ALL', includeArchived: true },
    { minMB: '1.5', maxMB: '20', takenFrom: '2024-01-01', takenTo: '2024-12-31', favorite: true },
    { albumIds: [uuid('album', 1), uuid('album', 1), uuid('album', 2)] },
    { noAlbum: true, albumIds: [uuid('album', 1)] },
  ];
  for (const filters of variants) {
    for (const sortKey of Object.keys(SORTS)) {
      const body = buildSearch(filters, sortKey, 'abc');
      assert.deepEqual(v.validate(searchSchema, body), [], `${JSON.stringify(filters)} ${sortKey}`);
    }
  }
});

test('search bodies: size in bytes, whole-day dates, albums without repeats, no album wins', () => {
  const b = buildSearch({ minMB: '1', maxMB: '2', takenFrom: '2024-05-01', takenTo: '2024-05-31' }, 'size-desc');
  assert.deepEqual(b.filter.fileSizeInBytes, { gte: 1048576, lte: 2097152 });
  assert.deepEqual(b.filter.takenAt, { gte: '2024-05-01T00:00:00.000Z', lte: '2024-05-31T23:59:59.999Z' });
  assert.deepEqual(b.orderBy, { field: 'fileSizeInBytes', direction: 'desc' });
  assert.equal(b.size, PAGE_SIZE);
  assert.deepEqual(buildSearch({ albumIds: ['x', 'x', 'y'] }).filter.albumIds, { any: ['x', 'y'] });
  const none = buildSearch({ noAlbum: true, albumIds: ['x'] });
  assert.deepEqual(none.filter.hasAlbums, { eq: false });
  assert.equal(none.filter.albumIds, undefined);
  assert.equal(buildSearch({ minMB: 'abc' }).filter.fileSizeInBytes, undefined);
  assert.deepEqual(buildSearch({}, 'name-asc').orderBy, { field: 'fileCreatedAt', direction: 'desc' }, 'a local sort pages in capture order');
});

test('paging covers the whole library once, in global size order', async () => {
  const index = await loadAll({}, 'size-desc');
  assert.ok(index.pages > 8);
  const ids = index.items.map(i => i.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(index.items[0].name, 'mesh-gradient-2000x1225.jpg', 'the largest file comes first');
  const sizes = index.items.map(i => i.bytes);
  assert.deepEqual(sizes, [...sizes].sort((a, b) => b - a));
  const names = new Set(index.items.map(i => i.name));
  for (const hidden of ['trashed.jpg', 'locked.jpg', 'live.mov', 'archived.jpg', 'clip.mp4']) assert.ok(!names.has(hidden), hidden);
  assert.ok(names.has('photo.heic'), 'unsupported images still appear, marked');
});

test('server filters: archived, videos, album, no album', async () => {
  const archived = await loadAll({ includeArchived: true, takenFrom: '2024-05-10', takenTo: '2024-05-10' }, 'taken-desc');
  assert.deepEqual(archived.items.map(i => i.name), ['archived.jpg']);
  const videos = await loadAll({ media: 'VIDEO' }, 'taken-desc');
  assert.deepEqual(videos.items.map(i => i.name), ['clip.mp4']);
  const family = await loadAll({ albumIds: [uuid('album', 2)] }, 'taken-desc');
  assert.deepEqual(family.items.map(i => i.name), ['orient_6.jpg', 'p3_scene.jpg']);
  const loose = await loadAll({ noAlbum: true, takenFrom: '2024-05-14', takenTo: '2024-05-16' }, 'taken-desc');
  assert.deepEqual(loose.items.map(i => i.name), ['alpha_scene.png', 'png_icc.png']);
});

test('protection rules name each reason', async () => {
  const index = await loadAll({ media: 'ALL', includeArchived: true, takenFrom: '2024-05-01', takenTo: '2024-05-31' }, 'taken-desc');
  const reasons = name => index.items.find(i => i.name === name).protection.map(r => r.code);
  assert.deepEqual(reasons('scene.jpg'), []);
  assert.deepEqual(reasons('photo.heic'), ['format']);
  assert.deepEqual(reasons('clip.mp4'), ['video']);
  assert.deepEqual(reasons('edited.jpg'), ['edited']);
  assert.deepEqual(reasons('external.jpg'), ['external']);
  assert.deepEqual(reasons('live.jpg'), []);
  assert.ok(index.items.find(i => i.name === 'live.jpg').badges.includes('live-photo'));
  assert.deepEqual(reasons('stack-primary.jpg'), []);
  assert.ok(index.items.find(i => i.name === 'stack-primary.jpg').badges.includes('stack'));
  assert.deepEqual(reasons('shared-album-photo.jpg'), ['not-owner']);
  assert.deepEqual(reasons('archived.jpg'), []);
  assert.ok(index.items.find(i => i.name === 'archived.jpg').badges.includes('archived'));
  assert.deepEqual(protectionReasons({ type: 'IMAGE', originalMimeType: 'image/jpeg', isTrashed: true, visibility: 'locked', isOffline: true }, null).map(r => r.code), ['offline', 'trashed', 'locked']);
});

test('a missing size or dimension stays unknown', () => {
  const s = summarize({ id: 'a', type: 'IMAGE', originalFileName: 'x.jpg', originalMimeType: 'image/jpeg', width: null, height: null, exifInfo: { fileSizeInByte: null } }, ME);
  assert.equal(s.bytes, null);
  assert.equal(s.pixels, null);
  assert.equal(s.bytesPerMP, null);
  const noExif = summarize({ id: 'b', type: 'IMAGE', originalFileName: 'y.png', originalMimeType: 'image/png', width: 10, height: 10 }, ME);
  assert.equal(noExif.bytes, null);
});

test('local filters and sorts', async () => {
  const index = await loadAll({ takenFrom: '2024-05-01', takenTo: '2024-05-31' }, 'taken-desc');
  const names = (filters, sortKey) => applyLocal(index.items, filters, sortKey).map(i => i.name);
  assert.ok(!names(DEFAULT_FILTERS).includes('photo.heic'), 'JPEG, PNG and WebP by default');
  assert.ok(names({ formats: ['jpeg', 'png', 'other'] }).includes('photo.heic'));
  assert.deepEqual(names({ formats: ['png'] }, 'name-asc'), ['alpha_scene.png', 'png_icc.png']);
  assert.deepEqual(names({ filename: 'SCENE' }, 'name-asc'), ['alpha_scene.png', 'p3_scene.jpg', 'scene.jpg'], 'case-insensitive substring');
  const unprotected = names({ excludeProtected: true });
  for (const n of ['edited.jpg', 'external.jpg', 'shared-album-photo.jpg']) assert.ok(!unprotected.includes(n), n);
  const byRes = applyLocal(index.items, {}, 'resolution-desc');
  assert.equal(byRes[0].name, 'mesh-gradient-2000x1225.jpg');
  assert.equal(hasLocalNarrowing(DEFAULT_FILTERS, 'size-desc'), true, 'the default format filter is local');
  assert.equal(hasLocalNarrowing({ formats: ['jpeg', 'png', 'webp', 'other'] }, 'size-desc'), false);
});

test('a repeated asset across pages keeps its first place', () => {
  const index = new GalleryIndex();
  const a = { id: uuid('asset', 1), type: 'IMAGE', originalFileName: 'a.jpg', originalMimeType: 'image/jpeg' };
  const b = { ...a, id: uuid('asset', 2), originalFileName: 'b.jpg' };
  assert.equal(index.append({ items: [a, b], nextCursor: 'c' }, ME), 2);
  assert.equal(index.done, false);
  assert.equal(index.append({ items: [b, a], nextCursor: null }, ME), 0);
  assert.equal(index.done, true);
  assert.deepEqual(index.items.map(i => i.name), ['a.jpg', 'b.jpg']);
});

test('selection: toggle, shift range, hidden count, unknown sizes, deselect unsupported', () => {
  const list = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ id, bytes: i === 4 ? null : 100 * (i + 1), supported: id !== 'c' }));
  const s = new Selection();
  s.toggle(list[1]);
  s.range(list, list[3]);
  assert.deepEqual([...s.items.keys()], ['b', 'c', 'd']);
  s.toggle(list[4]);
  const sum = s.summary(new Set(['b', 'c']));
  assert.deepEqual(sum, { count: 4, bytes: 200 + 300 + 400, unknown: 1, hidden: 2, unsupported: 1 });
  s.removeWhere(item => !item.supported);
  assert.equal(s.has('c'), false);
  s.range(list, list[1], false);
  // The anchor is e, so the range e..b is cleared.
  assert.deepEqual([...s.items.keys()], []);
  s.clear();
  assert.equal(s.summary(new Set()).count, 0);
});
