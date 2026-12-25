// A mock Immich v4.0.0 server for tests. It answers the read-only routes that
// Phase 3 P0 uses, with bodies shaped by the pinned OpenAPI document
// (tests/fixtures/immich/openapi-v4.0.0.json). tests/unit/immich-contract.test.js
// checks every body against that document.
//
// The mock is deliberately stricter than the real server in three places, so a
// client that passes here does not rely on behaviour nobody has checked:
// - every write route answers 501 and is recorded in `writes`;
// - a search filter field, sort field or legacy option the mock does not
//   implement answers 501 instead of being ignored;
// - a search that mixes deprecated fields (page, order) with the newer ones
//   (filter, orderBy, cursor) answers 400.
//
// Browsers never call it directly: the photo server (server/index.mjs) passes
// their calls through, as it does to a real Immich server.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, crc32 } from 'node:zlib';
import { loadSpec, createValidator } from './openapi.js';
import { jpegSize } from './image-meta.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');

export const MOCK_VERSION = { major: 4, minor: 0, patch: 0 };

export const READ_ONLY_PERMISSIONS = [
  'server.about', 'user.read', 'asset.read', 'asset.view', 'asset.download', 'album.read', 'tag.read', 'face.read',
];

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

// Deterministic version 4 UUIDs, so fixtures and assertions can name them.
export const uuid = (kind, n) => {
  const prefix = { asset: 'a', album: 'b', tag: 'c', user: 'd', key: 'e', stack: 'f', library: '1', link: '2' }[kind];
  return `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
};

const OWNER_ID = uuid('user', 1);
const OTHER_USER_ID = uuid('user', 2);

function pngSize(buf) {
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function dimensions(buf, mime) {
  if (mime === 'image/jpeg') {
    const size = jpegSize(buf);
    return { width: size.width, height: size.height };
  }
  if (mime === 'image/png') return pngSize(buf);
  if (mime === 'image/webp' && buf.toString('latin1', 12, 16) === 'VP8X') return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  if (mime === 'image/webp' && buf.toString('latin1', 12, 16) === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  if (mime.startsWith('video/')) return { width: 1920, height: 1080 };
  return { width: null, height: null };
}

// A small solid PNG, so a thumbnail is never mistaken for an original.
function solidPng(width, height, [r, g, b]) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set([r, g, b], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const fixture = (...parts) => readFileSync(join(repo, ...parts));

// The default library: real fixture images plus one asset for each condition
// the gallery and the protection rules must recognise.
export function defaultLibrary({ extra = 0 } = {}) {
  const albums = [
    { n: 1, albumName: 'Trips', description: 'Holiday photos' },
    { n: 2, albumName: 'Family', description: '' },
    { n: 3, albumName: 'Shared with me', description: '', ownerId: OTHER_USER_ID },
  ];
  const tags = [
    { n: 1, name: 'Landscape', value: 'Landscape' },
    { n: 2, name: 'Print', value: 'Projects/Print', parentN: 3 },
    { n: 3, name: 'Projects', value: 'Projects' },
  ];
  const t = (day, hour = 12) => `2024-05-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`;
  const scene = fixture('tests', 'fixtures', 'viewer', 'scene.jpg');
  const assets = [
    { n: 1, name: 'scene.jpg', bytes: scene, mime: 'image/jpeg', taken: t(18), albums: [1], tags: [1], faces: ['machine-learning'], isFavorite: true, rating: 4, description: 'Harbour at dusk', make: 'Canon', model: 'EOS R6', city: 'Lisbon', country: 'Portugal', latitude: 38.7, longitude: -9.14, timeZone: 'Europe/Lisbon' },
    { n: 2, name: 'orient_6.jpg', bytes: fixture('tests', 'fixtures', 'viewer', 'orient_6.jpg'), mime: 'image/jpeg', taken: t(17), albums: [1, 2], orientation: '6', faces: ['manual'] },
    { n: 3, name: 'p3_scene.jpg', bytes: fixture('tests', 'fixtures', 'viewer', 'p3_scene.jpg'), mime: 'image/jpeg', taken: t(16), albums: [2] },
    { n: 4, name: 'alpha_scene.png', bytes: fixture('tests', 'fixtures', 'viewer', 'alpha_scene.png'), mime: 'image/png', taken: t(15) },
    { n: 5, name: 'png_icc.png', bytes: fixture('tests', 'fixtures', 'phase0', 'png_icc.png'), mime: 'image/png', taken: t(14), tags: [2] },
    { n: 6, name: 'mesh-gradient-2000x1225.jpg', bytes: fixture('static', 'samples', 'mesh-gradient-2000x1225.jpg'), mime: 'image/jpeg', taken: t(13) },
    { n: 7, name: 'photo.heic', bytes: Buffer.from('not a real HEIC'), mime: 'image/heic', taken: t(12) },
    { n: 8, name: 'clip.mp4', bytes: Buffer.from('not a real video'), mime: 'video/mp4', type: 'VIDEO', duration: 5000, taken: t(11) },
    { n: 9, name: 'archived.jpg', bytes: scene, mime: 'image/jpeg', taken: t(10), visibility: 'archive' },
    { n: 10, name: 'edited.jpg', bytes: scene, mime: 'image/jpeg', taken: t(9), isEdited: true, stackN: 1 },
    { n: 11, name: 'external.jpg', bytes: scene, mime: 'image/jpeg', taken: t(8), libraryN: 1 },
    { n: 12, name: 'live.jpg', bytes: scene, mime: 'image/jpeg', taken: t(7), livePhotoVideoN: 13 },
    { n: 13, name: 'live.mov', bytes: Buffer.from('motion part'), mime: 'video/quicktime', type: 'VIDEO', duration: 2000, taken: t(7), visibility: 'hidden' },
    { n: 14, name: 'stack-primary.jpg', bytes: scene, mime: 'image/jpeg', taken: t(6), stackN: 1 },
    { n: 15, name: 'trashed.jpg', bytes: scene, mime: 'image/jpeg', taken: t(5), isTrashed: true },
    { n: 16, name: 'locked.jpg', bytes: scene, mime: 'image/jpeg', taken: t(4), visibility: 'locked' },
    { n: 17, name: 'shared-album-photo.jpg', bytes: scene, mime: 'image/jpeg', taken: t(3), albums: [3], ownerId: OTHER_USER_ID },
  ];
  for (let i = 0; i < extra; i++) {
    const n = 100 + i;
    const day = 1 + (i % 28);
    assets.push({ n, name: `IMG_${String(i).padStart(5, '0')}.jpg`, bytes: scene, mime: 'image/jpeg', taken: `2023-${String(1 + (i % 12)).padStart(2, '0')}-${String(day).padStart(2, '0')}T08:${String(i % 60).padStart(2, '0')}:00.000Z` });
  }
  return { albums, tags, assets, stacks: [{ n: 1, primaryN: 14 }] };
}

function buildState(library) {
  const owner = {
    id: OWNER_ID, email: 'owner@example.test', name: 'Test Owner', avatarColor: 'primary',
    profileChangedAt: '2024-01-01T00:00:00.000Z', profileImagePath: '',
  };
  const other = { ...owner, id: OTHER_USER_ID, email: 'friend@example.test', name: 'Friend' };
  const users = { [OWNER_ID]: owner, [OTHER_USER_ID]: other };
  const created = '2024-06-01T00:00:00.000Z';

  const tags = library.tags.map(tag => ({
    id: uuid('tag', tag.n), name: tag.name, value: tag.value, createdAt: created, updatedAt: created,
    ...(tag.parentN ? { parentId: uuid('tag', tag.parentN) } : {}),
  }));
  const tagById = Object.fromEntries(tags.map(tag => [tag.id, tag]));

  const makeAsset = a => {
    const id = uuid('asset', a.n);
    const { width, height } = dimensions(a.bytes, a.mime);
    const sha1 = createHash('sha1').update(a.bytes).digest('base64');
    const ownerId = a.ownerId || OWNER_ID;
    return {
      bytes: a.bytes,
      faces: (a.faces || []).map((sourceType, i) => ({
        id: `9${String(a.n).padStart(7, '0')}-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        boundingBoxX1: 10, boundingBoxY1: 10, boundingBoxX2: 60, boundingBoxY2: 60,
        imageWidth: width ?? 0, imageHeight: height ?? 0, person: null, sourceType,
      })),
      stackId: a.stackN ? uuid('stack', a.stackN) : null,
      albumIds: (a.albums || []).map(n => uuid('album', n)),
      thumbnail: solidPng(16, 16, [(a.n * 53) % 256, (a.n * 97) % 256, (a.n * 151) % 256]),
      dto: {
        id, type: a.type || 'IMAGE', originalFileName: a.name, originalMimeType: a.mime,
        originalPath: `/data/library/${ownerId}/2024/${a.name}`,
        checksum: sha1, thumbhash: null, ownerId, owner: users[ownerId],
        fileCreatedAt: a.taken, fileModifiedAt: a.taken, localDateTime: a.taken,
        createdAt: created, updatedAt: created,
        width, height, duration: a.duration ?? null,
        isFavorite: !!a.isFavorite, isArchived: a.visibility === 'archive', isTrashed: !!a.isTrashed,
        isOffline: false, isEdited: !!a.isEdited, hasMetadata: true,
        visibility: a.visibility || 'timeline',
        libraryId: a.libraryN ? uuid('library', a.libraryN) : null,
        livePhotoVideoId: a.livePhotoVideoN ? uuid('asset', a.livePhotoVideoN) : null,
        duplicateId: null,
        stack: null, // filled in by shown()
        tags: (a.tags || []).map(n => tagById[uuid('tag', n)]),
        people: [],
        exifInfo: {
          fileSizeInByte: a.bytes.length, exifImageWidth: width, exifImageHeight: height,
          dateTimeOriginal: a.taken, modifyDate: a.taken, timeZone: a.timeZone ?? null,
          make: a.make ?? null, model: a.model ?? null, lensModel: null,
          fNumber: null, focalLength: null, iso: null, exposureTime: null,
          latitude: a.latitude ?? null, longitude: a.longitude ?? null,
          city: a.city ?? null, state: null, country: a.country ?? null,
          description: a.description ?? '', rating: a.rating ?? null,
          orientation: a.orientation ?? null, projectionType: null,
        },
      },
    };
  };
  const assets = library.assets.map(makeAsset);

  const albums = library.albums.map(album => {
    const id = uuid('album', album.n);
    const members = assets.filter(a => a.albumIds.includes(id) && !a.dto.isTrashed);
    const ownerId = album.ownerId || OWNER_ID;
    const albumUsers = [{ role: 'owner', user: users[ownerId] }];
    if (ownerId !== OWNER_ID) albumUsers.push({ role: album.role || 'viewer', user: users[OWNER_ID] });
    else if (album.shared) albumUsers.push({ role: 'viewer', user: other });
    const dates = members.map(a => a.dto.localDateTime).sort();
    return {
      id, albumName: album.albumName, description: album.description,
      albumThumbnailAssetId: members[0]?.dto.id ?? null, albumUsers,
      assetCount: members.length, createdAt: created, updatedAt: created,
      hasSharedLink: false, isActivityEnabled: true, isPinned: false,
      shared: albumUsers.length > 1, order: 'desc',
      ...(dates.length ? { startDate: dates[0], endDate: dates[dates.length - 1] } : {}),
    };
  });

  // Links to single assets. An album link would be of type ALBUM.
  const sharedLinks = (library.sharedLinks || []).map(link => ({
    id: uuid('link', link.n), type: 'INDIVIDUAL', key: 'secret-link-key', slug: null, password: 'secret-link-password',
    userId: OWNER_ID, description: null, createdAt: created, expiresAt: null,
    allowDownload: true, allowUpload: false, showMetadata: true, assetIds: link.assets.map(n => uuid('asset', n)),
  }));

  // A library cut down for a test may lack the main photo.
  const stacks = (library.stacks || []).map(s => ({ id: uuid('stack', s.n), primaryAssetId: uuid('asset', s.primaryN) }))
    .filter(s => assets.some(a => a.dto.id === s.primaryAssetId));
  for (const a of assets) if (!stacks.some(s => s.id === a.stackId)) a.stackId = null;

  return { owner, users, tags, assets, albums, sharedLinks, stacks, activities: [], makeAsset };
}

// An asset as Immich v4.0.0 answers it: it names its stack only while a member
// other than the main photo is on the timeline.
function shown(state, a) {
  const stack = state.stacks.find(s => s.id === a.stackId);
  const others = stack ? state.assets.filter(b => b.stackId === stack.id && b.dto.id !== stack.primaryAssetId && !b.dto.isTrashed && b.dto.visibility === 'timeline') : [];
  return { ...a.dto, stack: others.length ? { ...stack, assetCount: others.length + 1 } : null };
}

// A stack with its members that are not in the trash, the main photo first.
function stackDto(state, stack) {
  const members = state.assets.filter(a => a.stackId === stack.id && !a.dto.isTrashed && ['timeline', 'archive'].includes(a.dto.visibility));
  const main = a => (a.dto.id === stack.primaryAssetId ? 0 : 1);
  return { ...stack, assets: members.sort((a, b) => main(a) - main(b)).map(({ dto: { stack: _, ...dto } }) => dto) };
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

class MockError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const notImplemented = what => new MockError(501, `The mock does not implement ${what}`);

function compare(op, actual, expected) {
  switch (op) {
    case 'eq': return actual === expected;
    case 'ne': return actual !== expected;
    case 'gt': return actual > expected;
    case 'gte': return actual >= expected;
    case 'lt': return actual < expected;
    case 'lte': return actual <= expected;
    case 'in': return expected.includes(actual);
    case 'notIn': return !expected.includes(actual);
    default: throw notImplemented(`the filter operator ${op}`);
  }
}

function matchOps(ops, actual) {
  return Object.entries(ops).every(([op, expected]) => compare(op, actual, expected));
}

function matchDate(ops, actual) {
  const t = Date.parse(actual);
  return Object.entries(ops).every(([op, expected]) =>
    compare(op, t, Array.isArray(expected) ? expected.map(Date.parse) : Date.parse(expected)));
}

const FILTER_FIELDS = {
  type: (a, ops) => matchOps(ops, a.dto.type),
  visibility: (a, ops) => matchOps(ops, a.dto.visibility),
  fileSizeInBytes: (a, ops) => matchOps(ops, a.bytes.length),
  takenAt: (a, ops) => matchDate(ops, a.dto.fileCreatedAt),
  createdAt: (a, ops) => matchDate(ops, a.dto.createdAt),
  trashedAt: (a, ops) => {
    if (Object.keys(ops).length !== 1 || ops.eq !== null) throw notImplemented('a trashedAt filter other than { eq: null }');
    return !a.dto.isTrashed;
  },
  isFavorite: (a, ops) => a.dto.isFavorite === ops.eq,
  hasAlbums: (a, ops) => (a.albumIds.length > 0) === ops.eq,
  hasTags: (a, ops) => (a.dto.tags.length > 0) === ops.eq,
  rating: (a, ops) => matchOps(ops, a.dto.exifInfo.rating),
  id: (a, ops) => matchOps(ops, a.dto.id),
  albumIds: (a, ops) => Object.entries(ops).every(([op, ids]) => {
    if (op === 'any') return ids.some(id => a.albumIds.includes(id));
    if (op === 'all') return ids.every(id => a.albumIds.includes(id));
    if (op === 'none') return !ids.some(id => a.albumIds.includes(id));
    throw notImplemented(`the albumIds operator ${op}`);
  }),
  tagIds: (a, ops) => Object.entries(ops).every(([op, ids]) => {
    const own = a.dto.tags.map(tag => tag.id);
    if (op === 'any') return ids.some(id => own.includes(id));
    if (op === 'all') return ids.every(id => own.includes(id));
    if (op === 'none') return !ids.some(id => own.includes(id));
    throw notImplemented(`the tagIds operator ${op}`);
  }),
};

function matchFilter(asset, filter) {
  return Object.entries(filter).every(([field, ops]) => {
    if (field === 'or') return ops.some(branch => matchFilter(asset, branch));
    const test = FILTER_FIELDS[field];
    if (!test) throw notImplemented(`the search filter field ${field}`);
    return test(asset, ops);
  });
}

const LEGACY_FIELDS = {
  type: (a, v) => a.dto.type === v,
  isFavorite: (a, v) => a.dto.isFavorite === v,
  visibility: (a, v) => a.dto.visibility === v,
  albumIds: (a, v) => v.every(id => a.albumIds.includes(id)),
  isNotInAlbum: (a, v) => (a.albumIds.length === 0) === v,
  takenAfter: (a, v) => Date.parse(a.dto.fileCreatedAt) >= Date.parse(v),
  takenBefore: (a, v) => Date.parse(a.dto.fileCreatedAt) <= Date.parse(v),
  originalFileName: (a, v) => a.dto.originalFileName.toLowerCase().includes(v.toLowerCase()),
};

const SORT_VALUE = {
  fileCreatedAt: a => Date.parse(a.dto.fileCreatedAt),
  localDateTime: a => Date.parse(a.dto.localDateTime),
  fileSizeInBytes: a => a.bytes.length,
  rating: a => a.dto.exifInfo.rating ?? -1,
};

const MODERN = ['filter', 'orderBy', 'cursor'];
const DEPRECATED = ['page', 'order'];
const OPTIONS = ['size', 'withExif', 'withDeleted', 'withPeople', 'withStacked'];

function search(state, body, ownerId) {
  const keys = Object.keys(body);
  const modern = keys.some(k => MODERN.includes(k));
  if (modern && keys.some(k => DEPRECATED.includes(k))) {
    throw new MockError(400, 'Do not combine page or order with filter, orderBy or cursor');
  }
  const flat = keys.filter(k => !MODERN.includes(k) && !DEPRECATED.includes(k) && !OPTIONS.includes(k));
  if (modern && flat.length) throw new MockError(400, `Do not combine flat fields (${flat.join(', ')}) with filter`);
  for (const k of flat) if (!LEGACY_FIELDS[k]) throw notImplemented(`the legacy search field ${k}`);
  if (body.withPeople || body.withStacked) throw notImplemented('withPeople and withStacked');

  const size = body.size ?? 250;
  let offset = 0;
  if (body.cursor) {
    try {
      offset = JSON.parse(Buffer.from(body.cursor, 'base64url').toString()).offset;
    } catch {
      throw new MockError(400, 'Invalid cursor');
    }
  } else if (body.page) {
    offset = (body.page - 1) * size;
  }

  let rows = state.assets.filter(a => {
    // The owner's v4.0.0 server returned trashed assets for a structured
    // search without withDeleted (measured 2026-12-22).
    if (!modern && !body.withDeleted && a.dto.isTrashed) return false;
    if (a.dto.ownerId !== ownerId && !a.albumIds.some(id => state.albums.find(al => al.id === id))) return false;
    // The mock leaves out locked and hidden assets unless they are asked for.
    if (!body.visibility && !body.filter?.visibility && ['locked', 'hidden'].includes(a.dto.visibility)) return false;
    return true;
  });
  if (body.filter) rows = rows.filter(a => matchFilter(a, body.filter));
  for (const k of flat) rows = rows.filter(a => LEGACY_FIELDS[k](a, body[k]));

  const field = body.orderBy?.field ?? 'fileCreatedAt';
  const direction = body.orderBy?.direction ?? body.order ?? 'desc';
  const value = SORT_VALUE[field];
  if (!value) throw notImplemented(`sorting by ${field}`);
  rows.sort((x, y) => (value(x) - value(y)) * (direction === 'asc' ? 1 : -1) || x.dto.id.localeCompare(y.dto.id));

  const page = rows.slice(offset, offset + size);
  const more = offset + size < rows.length;
  const items = page.map(a => {
    const dto = shown(state, a);
    if (!body.withExif) delete dto.exifInfo;
    return dto;
  });
  return {
    assets: {
      count: items.length,
      items,
      nextCursor: modern && more ? Buffer.from(JSON.stringify({ offset: offset + size })).toString('base64url') : null,
      nextPage: !modern && more ? String((body.page ?? 1) + 1) : null,
    },
  };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

// Turns the document's path templates into matchers, longest literal first.
function routeTable(spec) {
  const routes = [];
  for (const [template, ops] of Object.entries(spec.paths)) {
    const names = [];
    const pattern = template.replace(/\{([^}]+)\}/g, (_, name) => {
      names.push(name);
      return '([^/]+)';
    });
    routes.push({ template, ops, regex: new RegExp(`^${pattern}$`), names });
  }
  routes.sort((a, b) => b.template.replace(/\{[^}]+\}/g, '').length - a.template.replace(/\{[^}]+\}/g, '').length);
  return routes;
}

// What an account with uploads allowed may change. Every other write is 501.
const WRITES = new Set(['POST /assets', 'PUT /assets/copy', 'PATCH /assets/{id}', 'PUT /tags/assets', 'PATCH /albums/{id}', 'PATCH /stacks/{id}', 'PUT /faces/{id}', 'POST /faces', 'PUT /assets/{id}/metadata', 'DELETE /assets', 'POST /trash/restore/assets']);
const READ_POSTS = new Set(['POST /search/metadata', 'POST /assets/bulk-upload-check']);
const baseName = name => name.replace(/\.\w+$/, '');
const CHECKSUM_HEX = /^[0-9a-f]{40}$/i;
const toBase64 = sha1 => (CHECKSUM_HEX.test(sha1) ? Buffer.from(sha1, 'hex').toString('base64') : sha1);

export function createMockImmich({
  library = defaultLibrary(),
  keys = { 'test-read-key': { name: 'Read only', permissions: READ_ONLY_PERMISSIONS } },
  // A key with user: 'friend' belongs to the second user.
  sessionCookie = 'test-session-token',
  version = MOCK_VERSION,
  featureLevel = 1,
  // Damaged originals, by asset number, for the A04 download checks:
  // corrupt: one byte flipped, so the SHA-1 differs from the checksum.
  // short: a complete response with fewer bytes than Immich records.
  // truncate: the connection drops halfway through the body.
  // html: a 200 answer holding a proxy error page.
  damage = {},
  // Whether a Range header gets a part of an original.
  ranges = true,
  // Lets uploads and the writes after them through (WRITES).
  uploads = false,
  // How long after an upload Immich has read the file's metadata.
  extractMs = 0,
  // Days the trash keeps assets, or null for a server with the trash off.
  trashDays = 30,
} = {}) {
  const spec = loadSpec('4.0.0');
  const validator = createValidator(spec);
  const routes = routeTable(spec);
  let state = buildState(library);
  const keyRecords = Object.fromEntries(Object.entries(keys).map(([secret, k], i) => [secret, {
    id: uuid('key', i + 1), name: k.name, permissions: k.permissions,
    createdAt: '2024-06-01T00:00:00.000Z', updatedAt: '2024-06-01T00:00:00.000Z',
  }]));

  // What tests can inspect. A request entry never holds the key itself.
  const requests = [];
  const writes = [];
  const faults = new Map();

  const send = (res, status, body, headers = {}) => {
    const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      'Content-Type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json; charset=utf-8',
      'Content-Length': data.length,
      ...headers,
    });
    res.end(data);
  };
  const error = (res, status, message) => send(res, status, {
    message, error: { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 501: 'Not Implemented' }[status] || 'Error',
    statusCode: status, correlationId: randomUUID().slice(0, 8),
  });

  // Which credential wins when a request carries both a login cookie and an
  // API key is not documented for v4.0.0. The mock assumes the worst case: the
  // login session wins, so the request runs with every permission. A client
  // must therefore make sure the cookie is never sent, and check with
  // GET /api-keys/me that the key authenticated it.
  function authenticate(req) {
    const cookie = /(?:^|;\s*)immich_access_token=([^;]+)/.exec(req.headers.cookie || '');
    if (cookie && cookie[1] === sessionCookie) return { user: state.owner, key: { permissions: ['all'] }, viaCookie: true };
    const secret = req.headers['x-api-key'];
    if (secret !== undefined) {
      const key = keyRecords[secret];
      return key ? { user: keys[secret].user === 'friend' ? state.users[OTHER_USER_ID] : state.owner, key } : { invalid: 'Invalid API key' };
    }
    return null;
  }

  const assetFor = (id, user) => {
    const asset = state.assets.find(a => a.dto.id === id);
    if (!asset) return null;
    const visible = asset.dto.ownerId === user.id || asset.albumIds.some(a => state.albums.some(al => al.id === a));
    return visible ? asset : null;
  };

  const ownWithChecksum = (checksum, user) => state.assets.find(a => a.dto.ownerId === user.id && a.dto.checksum === toBase64(checksum));
  let uploaded = 0;
  const check = (path, method, body) => {
    const problems = validator.validate(validator.requestSchema(path, method), body);
    if (problems.length) throw new MockError(400, problems.join('; '));
  };
  const own = (id, auth) => {
    const asset = state.assets.find(a => a.dto.id === id && a.dto.ownerId === auth.user.id);
    if (!asset) throw new MockError(400, 'Not found or no access');
    return asset;
  };
  // Immich v4.0.0 takes any video of the account, also one that another photo
  // is linked to (onBeforeLink), and hides it.
  const linkable = (id, auth) => {
    const { dto } = own(id, auth);
    if (dto.type !== 'VIDEO') throw new MockError(400, 'Live photo video must be a video');
    dto.visibility = 'hidden';
    return id;
  };
  // applyMotionPhotos: the video inside a motion photo is found by its bytes or
  // becomes a new asset. A photo that was linked to another video gets the new
  // one, and the other video is deleted even when a second photo needs it.
  const extractMotion = asset => {
    const at = asset.bytes.indexOf('MotionPhoto_Data');
    if (at === -1) return;
    const bytes = asset.bytes.subarray(at + 16);
    let video = ownWithChecksum(createHash('sha1').update(bytes).digest('hex'), { id: asset.dto.ownerId });
    if (!video) {
      video = state.makeAsset({ n: 900000 + ++uploaded, name: `${asset.dto.originalFileName}.mp4`, bytes, mime: 'video/mp4', type: 'VIDEO', taken: asset.dto.fileCreatedAt, visibility: 'hidden' });
      state.assets.push(video);
    }
    const old = asset.dto.livePhotoVideoId;
    asset.dto.livePhotoVideoId = video.dto.id;
    if (!old || old === video.dto.id) return;
    state.assets.splice(state.assets.findIndex(a => a.dto.id === old), 1);
    for (const a of state.assets) if (a.dto.livePhotoVideoId === old) a.dto.livePhotoVideoId = null;
  };
  const addToAlbum = (asset, albumId) => {
    if (asset.albumIds.includes(albumId)) return;
    asset.albumIds.push(albumId);
    state.albums.find(al => al.id === albumId).assetCount++;
  };

  const handlers = {
    'POST /assets/bulk-upload-check': ({ body, auth }) => {
      const problems = validator.validate(validator.requestSchema('/assets/bulk-upload-check', 'post'), body);
      if (problems.length) throw new MockError(400, problems.join('; '));
      return {
        results: body.assets.map(({ id, checksum }) => {
          const found = ownWithChecksum(checksum, auth.user);
          return found ? { id, action: 'reject', reason: 'duplicate', assetId: found.dto.id, isTrashed: found.dto.isTrashed } : { id, action: 'accept' };
        }),
      };
    },
    // Immich answers 200 for a file it already has, also when the checksum
    // header alone shows it.
    'POST /assets': async ({ form, auth, req }) => {
      const announced = req.headers['x-immich-checksum'];
      const known = announced && ownWithChecksum(announced, auth.user);
      if (known) return { id: known.dto.id, status: 'duplicate' };
      const file = form.get('assetData');
      if (!(file instanceof Blob) || !file.size) throw new MockError(400, 'assetData is required');
      for (const field of ['fileCreatedAt', 'fileModifiedAt']) {
        if (Number.isNaN(Date.parse(form.get(field)))) throw new MockError(400, `${field} must be a date`);
      }
      const videoId = form.get('livePhotoVideoId');
      if (videoId) linkable(videoId, auth);
      for (const field of form.keys()) {
        if (!['assetData', 'fileCreatedAt', 'fileModifiedAt', 'filename', 'visibility', 'livePhotoVideoId'].includes(field)) throw notImplemented(`the upload field ${field}`);
      }
      const bytes = Buffer.from(await file.arrayBuffer());
      // Immich goes by the extension and does not look into the file.
      const name = form.get('filename') || file.name;
      const mime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime' }[name.split('.').pop().toLowerCase()];
      if (!mime) throw new MockError(400, `Unsupported file type ${name}`);
      const same = ownWithChecksum(createHash('sha1').update(bytes).digest('hex'), auth.user);
      if (same) return { id: same.dto.id, status: 'duplicate' };
      const asset = state.makeAsset({
        n: 900000 + ++uploaded, name, bytes, mime, ...(mime.startsWith('video/') ? { type: 'VIDEO', duration: 5000 } : {}),
        taken: new Date(form.get('fileCreatedAt')).toISOString(), visibility: form.get('visibility') || 'timeline',
      });
      // The mock reads no EXIF. The camera values come from the asset of the
      // same name, apart from the extension, and time, as if the new file held
      // the same tags. Values that were only edited in Immich are not in the file, so they stay empty.
      const twin = state.assets.find(a => baseName(a.dto.originalFileName) === baseName(asset.dto.originalFileName) && a.dto.fileCreatedAt === asset.dto.fileCreatedAt);
      if (twin) for (const k of ['make', 'model', 'lensModel', 'fNumber', 'focalLength', 'iso', 'exposureTime', 'timeZone']) asset.dto.exifInfo[k] = twin.dto.exifInfo[k];
      const { exifImageWidth, exifImageHeight } = asset.dto.exifInfo;
      if (extractMs) {
        Object.assign(asset.dto.exifInfo, { exifImageWidth: null, exifImageHeight: null });
        Object.assign(asset.dto, { width: null, height: null });
        setTimeout(() => {
          Object.assign(asset.dto.exifInfo, { exifImageWidth, exifImageHeight });
          Object.assign(asset.dto, { width: exifImageWidth, height: exifImageHeight });
        }, extractMs).unref();
      }
      asset.dto.livePhotoVideoId = videoId;
      state.assets.push(asset);
      extractMotion(asset);
      return { status: 201, json: { id: asset.dto.id, status: 'created' } };
    },
    'GET /shared-links': () => state.sharedLinks.map(({ assetIds, ...link }) => ({
      ...link, assets: assetIds.map(id => state.assets.find(a => a.dto.id === id)?.dto).filter(dto => dto && !dto.isTrashed),
    })),
    'PUT /assets/copy': ({ body, auth }) => {
      check('/assets/copy', 'put', body);
      const [source, target] = [own(body.sourceId, auth), own(body.targetId, auth)];
      if (body.sidecar !== false) throw notImplemented('copying a sidecar');
      if (body.albums !== false) for (const id of source.albumIds) addToAlbum(target, id);
      if (body.sharedLinks !== false) {
        for (const link of state.sharedLinks) if (link.assetIds.includes(source.dto.id) && !link.assetIds.includes(target.dto.id)) link.assetIds.push(target.dto.id);
      }
      // copyStack: two stacks become one, and then the source's is deleted. With
      // both photos in the same stack, that deletes the stack they are in.
      if (body.stack !== false && source.stackId) {
        const old = source.stackId;
        if (!target.stackId) target.stackId = old;
        else {
          for (const a of state.assets) if (a.stackId === old) a.stackId = target.stackId;
          state.stacks.splice(state.stacks.findIndex(s => s.id === old), 1);
          for (const a of state.assets) if (a.stackId === old) a.stackId = null;
        }
      }
      if (body.favorite !== false) target.dto.isFavorite = source.dto.isFavorite;
      return { empty: true };
    },
    'GET /stacks': ({ query }) => {
      for (const k of query.keys()) if (k !== 'primaryAssetId') throw notImplemented(`the stacks query parameter ${k}`);
      const main = query.get('primaryAssetId');
      return state.stacks.filter(s => !main || s.primaryAssetId === main).map(s => stackDto(state, s));
    },
    'GET /stacks/{id}': ({ params }) => {
      const stack = state.stacks.find(s => s.id === params.id);
      if (!stack) throw new MockError(400, 'Not found or no stack.read access');
      return stackDto(state, stack);
    },
    'PATCH /stacks/{id}': ({ body, params }) => {
      check('/stacks/{id}', 'patch', body);
      const stack = state.stacks.find(s => s.id === params.id);
      if (!stack) throw new MockError(400, 'Not found or no stack.update access');
      if (body.primaryAssetId && !stackDto(state, stack).assets.some(a => a.id === body.primaryAssetId)) throw new MockError(400, 'Primary asset must be in the stack');
      if (body.primaryAssetId) stack.primaryAssetId = body.primaryAssetId;
      return stackDto(state, stack);
    },
    'PATCH /assets/{id}': ({ body, params, auth }) => {
      check('/assets/{id}', 'patch', body);
      const asset = own(params.id, auth);
      const { dto } = asset;
      const x = dto.exifInfo;
      for (const k of ['latitude', 'longitude', 'rating']) if (body[k] !== undefined) x[k] = body[k];
      if (body.description !== undefined) x.description = body.description ?? '';
      if (body.isFavorite !== undefined) dto.isFavorite = body.isFavorite;
      if (body.visibility !== undefined || body.livePhotoVideoId === null) throw notImplemented('changing the visibility or unlinking a live photo');
      if (body.livePhotoVideoId !== undefined) dto.livePhotoVideoId = linkable(body.livePhotoVideoId, auth);
      if (body.dateTimeOriginal !== undefined) {
        const m = /^(.{19})([+-])(\d\d):(\d\d)$/.exec(body.dateTimeOriginal);
        if (!m) throw new MockError(400, 'dateTimeOriginal needs an offset');
        x.dateTimeOriginal = new Date(body.dateTimeOriginal).toISOString();
        x.timeZone = `UTC${m[2]}${Number(m[3])}${m[4] === '00' ? '' : `:${m[4]}`}`;
        dto.fileCreatedAt = x.dateTimeOriginal;
        dto.localDateTime = `${m[1]}.000Z`;
      }
      return shown(state, asset);
    },
    'PUT /tags/assets': ({ body, auth }) => {
      check('/tags/assets', 'put', body);
      let count = 0;
      for (const id of body.assetIds) {
        const { dto } = own(id, auth);
        for (const tagId of body.tagIds) {
          const tag = state.tags.find(t => t.id === tagId);
          if (!tag) throw new MockError(400, 'Not found or no tag.asset access');
          if (dto.tags.some(t => t.id === tagId)) continue;
          dto.tags = [...dto.tags, tag];
          count++;
        }
      }
      return { count };
    },
    'GET /assets/{id}/metadata': ({ params, auth }) => {
      const asset = assetFor(params.id, auth.user);
      if (!asset) throw new MockError(400, 'Not found or no asset.read access');
      return asset.metadata ?? [];
    },
    'PUT /assets/{id}/metadata': ({ body, params, auth }) => {
      check('/assets/{id}/metadata', 'put', body);
      const asset = own(params.id, auth);
      const items = body.items.map(i => ({ ...i, updatedAt: new Date().toISOString() }));
      asset.metadata = [...(asset.metadata ?? []).filter(m => !items.some(i => i.key === m.key)), ...items];
      return items;
    },
    'DELETE /assets': ({ body, auth }) => {
      check('/assets', 'delete', body);
      if (body.force !== false || trashDays === null) throw notImplemented('deleting for good');
      for (const id of body.ids) {
        own(id, auth).dto.isTrashed = true;
        for (const album of state.albums) if (album.albumThumbnailAssetId === id) album.albumThumbnailAssetId = null;
      }
      return { empty: true };
    },
    'POST /trash/restore/assets': ({ body, auth }) => {
      check('/trash/restore/assets', 'post', body);
      for (const id of body.ids) own(id, auth).dto.isTrashed = false;
      return { count: body.ids.length };
    },
    // The mock keeps no list of people, so any person ID is taken.
    'PUT /faces/{id}': ({ body, params, auth }) => {
      check('/faces/{id}', 'put', body);
      const face = state.assets.filter(a => a.dto.ownerId === auth.user.id).flatMap(a => a.faces).find(f => f.id === body.id);
      if (!face) throw new MockError(400, 'Not found or no face.update access');
      face.person = { id: params.id, name: 'x', birthDate: null, isHidden: false, thumbnailPath: '' };
      return face.person;
    },
    'POST /faces': ({ body, auth }) => {
      check('/faces', 'post', body);
      own(body.assetId, auth).faces.push({
        id: randomUUID(), boundingBoxX1: body.x, boundingBoxY1: body.y, boundingBoxX2: body.x + body.width, boundingBoxY2: body.y + body.height,
        imageWidth: body.imageWidth, imageHeight: body.imageHeight, sourceType: 'manual',
        person: { id: body.personId, name: 'x', birthDate: null, isHidden: false, thumbnailPath: '' },
      });
      return { empty: true, status: 201 };
    },
    'PATCH /albums/{id}': ({ body, params, auth }) => {
      check('/albums/{id}', 'patch', body);
      const album = state.albums.find(al => al.id === params.id && al.albumUsers.some(u => u.user.id === auth.user.id && u.role !== 'viewer'));
      if (!album) throw new MockError(400, 'Not found or no album.update access');
      if (Object.keys(body).join() !== 'albumThumbnailAssetId') throw notImplemented('changing an album other than its cover');
      if (!own(body.albumThumbnailAssetId, auth).albumIds.includes(album.id)) throw new MockError(400, 'Invalid album thumbnail');
      album.albumThumbnailAssetId = body.albumThumbnailAssetId;
      return album;
    },
    'GET /server/ping': () => ({ res: 'pong' }),
    'GET /server/version': () => ({ ...version, prerelease: null, featureLevel }),
    'GET /server/about': () => ({
      version: `v${version.major}.${version.minor}.${version.patch}`,
      versionUrl: `https://github.com/immich-app/immich/releases/tag/v${version.major}.${version.minor}.${version.patch}`,
      licensed: false, nodejs: 'v24.0.0', repository: 'immich-app/immich',
    }),
    'GET /server/features': () => ({
      configFile: false, duplicateDetection: true, email: false, facialRecognition: true, importFaces: false, map: true,
      oauth: false, oauthAutoLaunch: false, ocr: true, passwordLogin: true, realtimeTranscoding: false,
      reverseGeocoding: true, search: true, sidecar: true, smartSearch: true, trash: trashDays !== null,
    }),
    'GET /server/config': () => ({
      externalDomain: '', isInitialized: true, isOnboarded: true, loginPageMessage: '', maintenanceMode: false,
      mapDarkStyleUrl: '', mapLightStyleUrl: '', minFaces: 3, oauthAccountManagementUrl: '', oauthButtonText: 'Login with OAuth',
      publicUsers: true, trashDays: trashDays ?? 30, userDeleteDelay: 7,
    }),
    'GET /users/me': ({ auth }) => ({
      ...auth.user, isAdmin: false, clusterGroupId: uuid('user', 99), createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z', deletedAt: null, license: null, oauthId: null,
      quotaSizeInBytes: null, quotaUsageInBytes: 0, shouldChangePassword: false, status: 'active', storageLabel: 'admin',
    }),
    'GET /api-keys/me': ({ auth }) => {
      if (!auth.key.id) throw new MockError(403, 'Not an API key session');
      return auth.key;
    },
    'POST /search/metadata': ({ body, auth }) => {
      const problems = validator.validate(validator.requestSchema('/search/metadata', 'post'), body);
      if (problems.length) throw new MockError(400, problems.join('; '));
      return search(state, body, auth.user.id);
    },
    'GET /assets/{id}': ({ params, auth }) => {
      const asset = assetFor(params.id, auth.user);
      if (!asset) throw new MockError(400, 'Not found or no asset.read access');
      return shown(state, asset);
    },
    'GET /assets/{id}/thumbnail': ({ params, auth, query }) => {
      const asset = assetFor(params.id, auth.user);
      if (!asset) throw new MockError(400, 'Not found or no asset.view access');
      const size = query.get('size') || 'thumbnail';
      if (!['thumbnail', 'preview', 'fullsize'].includes(size)) throw new MockError(400, 'Invalid size');
      return { raw: asset.thumbnail, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=86400' } };
    },
    'GET /assets/{id}/original': ({ params, auth, req }) => {
      const asset = assetFor(params.id, auth.user);
      if (!asset) throw new MockError(400, 'Not found or no asset.download access');
      const n = Number(params.id.slice(-12));
      const kind = damage[n];
      if (kind === 'html') {
        return { raw: Buffer.from('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>'), headers: { 'Content-Type': 'text/html' } };
      }
      let bytes = asset.bytes;
      if (kind === 'corrupt') {
        bytes = Buffer.from(bytes);
        bytes[bytes.length >> 1] ^= 0xff;
      }
      if (kind === 'short') bytes = bytes.subarray(0, bytes.length - 100);
      const range = ranges && /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
      return {
        raw: range ? bytes.subarray(Number(range[1]), Number(range[2]) + 1) : bytes,
        partial: !!range,
        truncate: kind === 'truncate',
        headers: {
          'Content-Type': asset.dto.originalMimeType,
          'Content-Disposition': `attachment; filename="${asset.dto.originalFileName}"`,
          'Cache-Control': 'private, max-age=86400',
        },
      };
    },
    'GET /albums': ({ auth, query }) => {
      for (const k of query.keys()) if (k !== 'assetId') throw notImplemented(`the albums query parameter ${k}`);
      const assetId = query.get('assetId');
      const asset = assetId ? state.assets.find(a => a.dto.id === assetId) : null;
      return state.albums.filter(al => al.albumUsers.some(u => u.user.id === auth.user.id)
        // Whether Immich lists the albums of a trashed asset is not known.
        // The mock takes the harder case.
        && (!assetId || (asset && !asset.dto.isTrashed && asset.albumIds.includes(al.id))));
    },
    'GET /albums/{id}': ({ params, auth }) => {
      const album = state.albums.find(al => al.id === params.id && al.albumUsers.some(u => u.user.id === auth.user.id));
      if (!album) throw new MockError(400, 'Not found or no album.read access');
      return album;
    },
    // Immich keeps the ones on an asset in the trash but does not list them.
    'GET /activities': ({ auth, query }) => {
      for (const k of query.keys()) if (!['albumId', 'assetId'].includes(k)) throw notImplemented(`the activities query parameter ${k}`);
      const [albumId, assetId] = [query.get('albumId'), query.get('assetId')];
      if (!state.albums.some(al => al.id === albumId && al.albumUsers.some(u => u.user.id === auth.user.id))) throw new MockError(400, 'Not found or no album.read access');
      return state.activities.filter(a => a.albumId === albumId && (!assetId || a.dto.assetId === assetId)
        && !state.assets.find(x => x.dto.id === a.dto.assetId)?.dto.isTrashed).map(a => a.dto);
    },
    'GET /tags': () => state.tags,
    // The parameter is the asset ID, although the v4.0.0 document calls it
    // "Face ID".
    'GET /faces': ({ auth, query }) => {
      const asset = assetFor(query.get('id') || '', auth.user);
      if (!asset) throw new MockError(400, 'Not found or no face.read access');
      return asset.faces;
    },
  };

  async function readBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://mock.invalid');
    // Test controls, outside /api so no client ever reaches them by accident.
    if (url.pathname === '/__mock/log' && req.method === 'GET') return send(res, 200, { requests, writes });
    if (url.pathname === '/__mock/reset' && req.method === 'POST') {
      requests.length = 0;
      writes.length = 0;
      faults.clear();
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/__mock/fault' && req.method === 'POST') {
      const { route, fault } = JSON.parse((await readBody(req)).toString());
      faults.set(route, fault);
      return send(res, 200, { ok: true });
    }
    // A stateless fault for browser tests that run in parallel: any request
    // under /__fault/<status>/ gets that status. A 3xx points elsewhere.
    const injected = /^\/__fault\/(\d{3})\//.exec(url.pathname);
    if (injected) {
      const status = Number(injected[1]);
      requests.push({ method: req.method, path: url.pathname, injected: status, cookie: !!req.headers.cookie });
      if (status >= 300 && status < 400) {
        res.writeHead(status, { Location: 'https://login.example.invalid/' });
        return res.end();
      }
      return send(res, status, { message: 'Injected fault', statusCode: status });
    }
    if (!url.pathname.startsWith('/api/')) return error(res, 404, 'Not found');
    const path = url.pathname.slice(4);

    const route = routes.find(r => r.regex.test(path));
    const op = route?.ops[req.method.toLowerCase()];
    const routeKey = route ? `${req.method} ${route.template}` : `${req.method} ${path}`;
    const auth = authenticate(req);
    requests.push({
      method: req.method, path, route: routeKey, query: url.search,
      hasKey: req.headers['x-api-key'] !== undefined, keyName: auth?.key?.name ?? null,
      cookie: !!req.headers.cookie, viaCookie: !!auth?.viaCookie, origin: req.headers.origin ?? null,
      contentType: req.headers['content-type'] ?? null,
      userAgent: req.headers['user-agent'] ?? null, time: Date.now(),
    });
    const reply = (status, body, headers) => send(res, status, body, headers);
    const fail = (status, message) => reply(status, {
      message, error: status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 501 ? 'Not Implemented' : 'Bad Request',
      statusCode: status, correlationId: randomUUID().slice(0, 8),
    });

    const fault = faults.get(routeKey) || faults.get('*');
    if (fault?.delayMs) await new Promise(r => setTimeout(r, fault.delayMs));
    if (fault?.destroy) return req.socket.destroy();
    if (fault?.status) return reply(fault.status, fault.body ?? { message: 'Injected fault', statusCode: fault.status });

    if (!op) return fail(404, `Cannot ${req.method} /api${path}`);
    const isRead = req.method === 'GET' || READ_POSTS.has(routeKey);
    if (!isRead) {
      writes.push({ route: routeKey, keyName: auth?.key?.name ?? null });
      if (!uploads || !WRITES.has(routeKey)) return fail(501, `The mock refuses write requests (${routeKey})`);
    }
    const handler = handlers[routeKey];
    if (!handler) return fail(501, `The mock does not implement ${routeKey}`);

    if (op.security) {
      if (!auth) return fail(401, 'Authentication required');
      if (auth.invalid) return fail(401, auth.invalid);
      const permission = op['x-immich-permission'];
      const granted = auth.key.permissions;
      if (permission && !granted.includes('all') && !granted.includes(permission)) {
        return fail(403, `Missing required permission: ${permission}`);
      }
    }

    let body = {};
    let form = null;
    if (routeKey === 'POST /assets') {
      try {
        form = await new Response(await readBody(req), { headers: { 'Content-Type': req.headers['content-type'] || '' } }).formData();
      } catch {
        return fail(400, 'Expected multipart/form-data');
      }
    } else if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const raw = await readBody(req);
      if (!/^application\/json/.test(req.headers['content-type'] || '')) return fail(400, 'Expected application/json');
      try {
        body = JSON.parse(raw.toString() || '{}');
      } catch {
        return fail(400, 'Invalid JSON');
      }
    }
    const params = Object.fromEntries(route.names.map((name, i) => [name, decodeURIComponent(route.regex.exec(path)[i + 1])]));
    if (params.id !== undefined && !/^[0-9a-f-]{36}$/i.test(params.id)) return fail(400, 'id must be a UUID');

    try {
      const result = await handler({ body, form, params, auth, req, query: url.searchParams });
      // The upload arrived and was stored, but its answer is lost.
      if (fault?.loseAnswer) return req.socket.destroy();
      if (result?.json) return reply(result.status, result.json);
      if (result?.empty) {
        res.writeHead(result.status ?? 204);
        return res.end();
      }
      if (result?.truncate) {
        // Announce the full length, send half, then drop the connection.
        res.writeHead(200, { ...result.headers, 'Content-Length': result.raw.length });
        res.write(result.raw.subarray(0, result.raw.length >> 1));
        setTimeout(() => res.destroy(), 50);
        return;
      }
      if (result?.raw) return reply(result.partial ? 206 : 200, result.raw, result.headers);
      return reply(200, result);
    } catch (err) {
      if (err instanceof MockError) return fail(err.status, err.message);
      throw err;
    }
  }

  return {
    requests,
    writes,
    get state() { return state; },
    setFault(route, fault) { faults.set(route, fault); },
    clearFaults() { faults.clear(); },
    reset({ library: next } = {}) {
      requests.length = 0;
      writes.length = 0;
      faults.clear();
      if (next) state = buildState(next);
    },
    handler: (req, res) => handle(req, res).catch(err => {
      if (!res.headersSent) error(res, 500, err.message);
      else res.destroy();
    }),
  };
}

// Starts a mock on 127.0.0.1. Port 0 picks a free port.
export function startMockImmich({ port = 0, ...options } = {}) {
  const mock = createMockImmich(options);
  const server = createServer(mock.handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve(Object.assign(mock, {
        server,
        origin: `http://127.0.0.1:${address.port}`,
        close: () => new Promise(r => {
          server.closeAllConnections();
          server.close(r);
        }),
      }));
    });
  });
}
