// Browser client for the Immich REST API (A02, S02). It only reads, unless the
// user connected to replace photos. Then upload() and the writes after
// it are the only changes (A09 to A13).
//
// - Requests go to the photo server's pass-through, `api/immich/` on the
//   page's own origin, which forwards them to the Immich server it was set up
//   with (server/immich-proxy.mjs). The browser never calls Immich itself.
// - The API key lives only in the `session` variable of this module. It is
//   never written to storage, the URL, the console or an error message, and a
//   reload drops it. It travels with each request; the server keeps nothing.
// - Only routes on the ROUTES list (routes.js) are called. Nothing builds a
//   URL from page content.
// - Every request omits cookies and refuses redirects (API_FETCH_OPTIONS).
// - The routes, permissions and DTOs are those of the pinned Immich v4.0.0
//   document (tests/fixtures/immich/openapi-v4.0.0.json).
import { connectionError, kindForStatus, CONNECTION_ERRORS } from './connection-errors.js';
import { verifyOriginal } from './verify-original.js';
import { ROUTES, UUID } from './routes.js';
import { sleep } from './wait.js';
import { REPLACE_PERMISSIONS, SHARED_ALBUM_PERMISSIONS, STACK_PERMISSIONS } from './permissions.js';

export const TESTED_VERSIONS = ['4.0.0'];

// The only routes this client calls, shared with the photo server's
// pass-through (routes.js).
export { ROUTES };

// Permissions a read-only session needs, and the ones it can use if present.
export const REQUIRED_PERMISSIONS = ['asset.read', 'asset.view', 'asset.download', 'album.read', 'user.read'];
export const OPTIONAL_PERMISSIONS = ['server.about', 'tag.read', 'face.read'];
export const PERMISSION_USE = {
  'asset.read': 'Search and asset details',
  'asset.view': 'Thumbnails',
  'asset.download': 'Download originals',
  'album.read': 'Album filters',
  'user.read': 'Your account, to tell your assets from shared ones',
  'server.about': 'Server details',
  'tag.read': 'Tag names',
  'face.read': 'Read the people on a photo',
};

const REPLACE_USE = { ...REPLACE_PERMISSIONS, ...STACK_PERMISSIONS, ...SHARED_ALBUM_PERMISSIONS };

// A permission that only reads.
const READ_SUFFIXES = ['.read', '.view', '.download', '.statistics'];
const READ_EXTRA = new Set(['server.about', 'server.apkLinks', 'server.storage', 'server.versionCheck', 'asset.edit.get']);
export const isReadPermission = p => READ_SUFFIXES.some(s => p.endsWith(s)) || READ_EXTRA.has(p);

const TIMEOUT_MS = 30_000;
// An original can be hundreds of megabytes. The download may take this long.
const ORIGINAL_TIMEOUT_MS = 10 * 60_000;
const MAX_THUMBNAIL_BYTES = 10 * 1024 * 1024;

// A request that only reads is sent again when the server says it is busy: 429
// or 503. Requests that change something never are. A server that asks for a
// longer wait than MAX_BUSY_WAIT gets its answer passed on as an error.
const READ_POSTS = new Set(['search', 'uploadCheck']);
const BUSY_WAITS = [1000, 3000];
const MAX_BUSY_WAIT = 10_000;
function busyWait(res, attempt) {
  if ((res.status !== 429 && res.status !== 503) || attempt >= BUSY_WAITS.length) return null;
  const asked = res.headers.get('retry-after');
  if (asked === null) return BUSY_WAITS[attempt];
  const ms = /^\d+$/.test(asked) ? Number(asked) * 1000 : Date.parse(asked) - Date.now();
  return ms <= MAX_BUSY_WAIT ? Math.max(ms, BUSY_WAITS[0]) : null;
}

// An HTTP header holds printable ASCII. Anything else, such as the dots a
// password field shows, cannot be a key.
const isKeyText = v => /^[\x21-\x7e]+$/.test(v);

// Search request fields this client sends. The v4.0.0 document allows more;
// the mock server implements these, and the contract tests cover them.
const SEARCH_FIELDS = new Set(['size', 'withExif', 'filter', 'orderBy', 'cursor']);
export const SEARCH_FILTER_FIELDS = new Set(['type', 'visibility', 'fileSizeInBytes', 'takenAt', 'isFavorite', 'hasAlbums', 'albumIds', 'tagIds', 'rating', 'id', 'trashedAt', 'or']);

// Every API call uses these options: no cookies, no redirects, no cache.
export const API_FETCH_OPTIONS = Object.freeze({ credentials: 'omit', redirect: 'error', cache: 'no-store', mode: 'same-origin' });

// The pass-through on the page's own origin.
export const defaultApiBase = () => new URL('api/immich', globalThis.location.href).href;

export function versionStatus(v) {
  if (!v || !Number.isInteger(v.major)) return 'unknown';
  const text = `${v.major}.${v.minor}.${v.patch}`;
  if (v.prerelease !== null && v.prerelease !== undefined) return 'unverified';
  return TESTED_VERSIONS.includes(text) ? 'tested' : 'unverified';
}

export class ImmichRequestError extends Error {
  constructor(kind, message, status = null) {
    super(message);
    this.name = 'ImmichRequestError';
    this.kind = kind;
    this.status = status;
  }
}

// One client per page. Tests pass their own fetch and the address of a photo
// server's pass-through. transferTimeoutMs: how long an original may take, or
// null when the caller's fetch ends a transfer that stalls.
export function createImmichClient({ fetchImpl = (...a) => globalThis.fetch(...a), apiBase = null, wait = sleep, transferTimeoutMs = ORIGINAL_TIMEOUT_MS } = {}) {
  // { server, key, controller, info }. Null when disconnected.
  let session = null;
  const listeners = new Set();
  const emit = () => listeners.forEach(fn => fn(publicState()));

  function publicState() {
    if (!session?.info) return { connected: false };
    const { mode, server, version, versionStatus: status, account, permissions, capabilities, warnings } = session.info;
    return { connected: true, mode, server: server.display, origin: server.origin, version, versionStatus: status, account, permissions, capabilities, warnings };
  }

  function buildUrl(s, routeName, params = {}, query = null) {
    const route = ROUTES[routeName];
    if (!route) throw new Error(`Route ${routeName} is not on the allowlist`);
    const path = route[1].replace(/\{(\w+)\}/g, (_, name) => {
      const value = params[name];
      if (!UUID.test(String(value))) throw new ImmichRequestError('invalid-request', `${name} must be a UUID`);
      return value;
    });
    const url = new URL(`${s.server.apiBase}${path}`);
    if (url.origin !== s.server.origin) throw new Error('Refusing a request to another origin');
    if (query) for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    return { method: route[0], url: url.href };
  }

  async function rawRequest(s, routeName, options = {}) {
    const reads = ROUTES[routeName]?.[0] === 'GET' || READ_POSTS.has(routeName);
    for (let attempt = 0; ; attempt++) {
      const res = await sendOnce(s, routeName, options);
      const ms = reads ? busyWait(res, attempt) : null;
      if (ms === null) return res;
      res.body?.cancel().catch(() => {});
      await wait(ms, options.signal ? AbortSignal.any([s.controller.signal, options.signal]) : s.controller.signal);
    }
  }

  async function sendOnce(s, routeName, { params, query, body, form, checksum, range, signal, key = s.key, timeoutMs = TIMEOUT_MS } = {}) {
    const { method, url } = buildUrl(s, routeName, params, query);
    const headers = { Accept: body === undefined && routeName !== 'thumbnail' && routeName !== 'original' ? 'application/json' : '*/*' };
    if (key) headers['x-api-key'] = key;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (checksum) headers['x-immich-checksum'] = checksum;
    if (range) headers.Range = range;
    const signals = [s.controller.signal];
    if (timeoutMs) signals.push(AbortSignal.timeout(timeoutMs));
    if (signal) signals.push(signal);
    let res;
    try {
      res = await fetchImpl(url, {
        ...API_FETCH_OPTIONS,
        method,
        headers,
        // The browser writes the multipart header of a form itself.
        body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
        signal: AbortSignal.any(signals),
      });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      if (err?.name === 'TimeoutError') throw new ImmichRequestError('timeout', `Immich did not answer within ${Math.round(timeoutMs / 1000)} seconds.`);
      throw new ImmichRequestError('no-server', CONNECTION_ERRORS['no-server'].message);
    }
    if (session !== s) throw new DOMException('Disconnected', 'AbortError');
    return res;
  }

  async function errorFor(res) {
    let message = '';
    let data = null;
    try {
      data = await res.json();
      if (typeof data?.message === 'string') message = data.message;
      else if (Array.isArray(data?.message)) message = data.message.join('; ');
    } catch {
      // Not JSON.
    }
    // The photo server's own errors (502 and 504) name their kind.
    if ((res.status === 502 || res.status === 504) && CONNECTION_ERRORS[data?.kind]) {
      return new ImmichRequestError(data.kind, message || CONNECTION_ERRORS[data.kind].message, res.status);
    }
    const kind = kindForStatus(res.status) || 'unavailable';
    return new ImmichRequestError(kind, message ? `Immich answered ${res.status}: ${message}` : `Immich answered ${res.status}.`, res.status);
  }

  async function requestJson(s, routeName, options) {
    const res = await rawRequest(s, routeName, options);
    if (!res.ok) throw await errorFor(res);
    return res.json();
  }

  function current() {
    if (!session?.info) throw new ImmichRequestError('disconnected', 'Not connected to Immich.');
    return session;
  }

  // immichUrl: the Immich address the photo server reports, shown to the user.
  // mode: 'read', or 'replace' to allow uploads in this session.
  async function connect(key, { immichUrl = '', mode = 'read' } = {}) {
    disconnect();
    const keyText = String(key ?? '').trim();
    if (!keyText) return connectionError('auth', { message: 'Enter an API key.' });
    if (!isKeyText(keyText)) return connectionError('auth', { message: 'This is not an API key: it holds a space or a special character. Copy the key from Immich again.' });

    const base = String(apiBase || defaultApiBase()).replace(/\/+$/, '');
    const server = { apiBase: base, origin: new URL(base).origin, display: immichUrl || 'Immich' };
    const s = { server, key: keyText, controller: new AbortController(), info: null };
    session = s;
    const fail = (kind, extra) => {
      if (session === s) session = null;
      return connectionError(kind, { server: s.server, ...extra });
    };

    try {
      // The ping needs no key, so the key is never sent before the server
      // has shown it reaches Immich.
      const pong = await requestJson(s, 'ping', { key: null });
      if (pong?.res !== 'pong') return fail('not-immich');
      const version = await requestJson(s, 'version', { key: null });
      const status = versionStatus(version);
      if (status === 'unknown') return fail('not-immich');

      // GET /api-keys/me answers only when the API key authenticated the
      // request. Any other answer means Immich used something else, such as a
      // login cookie the browser sent despite credentials: 'omit'.
      const keyRes = await rawRequest(s, 'keyMe');
      if (keyRes.status === 401) return fail('auth');
      if (!keyRes.ok) return fail('session-cookie');
      const keyInfo = await keyRes.json();
      if (!Array.isArray(keyInfo?.permissions)) return fail('session-cookie');
      const permissions = keyInfo.permissions;
      const has = p => permissions.includes('all') || permissions.includes(p);

      const missing = REQUIRED_PERMISSIONS.filter(p => !has(p));
      if (missing.length) {
        return fail('forbidden', {
          missing,
          message: `The API key lacks ${missing.length === 1 ? 'this permission' : 'these permissions'}: ${missing.join(', ')}. Edit the key in Immich under Account settings, API keys.`,
        });
      }

      const me = await requestJson(s, 'me');
      let about = null;
      if (has('server.about')) {
        try {
          about = await requestJson(s, 'about');
        } catch {
          // Optional.
        }
      }

      const warnings = [];
      const versionText = `${version.major}.${version.minor}.${version.patch}${version.prerelease != null ? `-rc.${version.prerelease}` : ''}`;
      if (status === 'unverified') {
        warnings.push(`This app was tested with Immich ${TESTED_VERSIONS.join(', ')}. Version ${versionText} is not tested${version.major !== 4 ? ', and another major version can differ a lot' : ''}, so something may fail or give a wrong result.`);
      }
      const writing = permissions.includes('all') ? ['all'] : permissions.filter(p => !isReadPermission(p));
      if (writing.length && mode !== 'replace') {
        warnings.push(writing[0] === 'all'
          ? 'This key has every permission, including deleting assets. Create a key with only the read permissions listed below.'
          : `This key can also change your library (${writing.slice(0, 3).join(', ')}${writing.length > 3 ? ` and ${writing.length - 3} more` : ''}). Create a key with only the read permissions listed below.`);
      }

      const extra = mode === 'replace' ? Object.keys(REPLACE_USE).filter(p => !OPTIONAL_PERMISSIONS.includes(p)) : [];
      s.info = {
        mode,
        server: s.server,
        version: versionText,
        versionStatus: status,
        about: about ? { version: about.version } : null,
        account: { id: me.id, name: me.name || '', email: me.email },
        permissions,
        capabilities: {
          required: REQUIRED_PERMISSIONS.map(name => ({ name, use: PERMISSION_USE[name], granted: true })),
          optional: [...OPTIONAL_PERMISSIONS, ...extra].map(name => ({ name, use: PERMISSION_USE[name] ?? REPLACE_USE[name], granted: has(name) })),
        },
        warnings,
      };
      emit();
      return { ok: true, ...publicState() };
    } catch (err) {
      if (err instanceof ImmichRequestError) {
        const kind = CONNECTION_ERRORS[err.kind] && err.kind !== 'forbidden' ? err.kind : 'unavailable';
        return fail(kind, { status: err.status, ...(kind === err.kind && err.status >= 502 ? { message: err.message } : {}) });
      }
      if (err?.name === 'AbortError') return fail('no-server', { message: 'The connection was cancelled.' });
      throw err;
    }
  }

  // Drops the key and stops every request in flight.
  function disconnect() {
    if (!session) return;
    session.controller.abort();
    session = null;
    emit();
  }

  // Every request that changes Immich goes through here or upload(). It is
  // sent once: the caller reads Immich again when the answer is lost.
  function writable() {
    const s = current();
    if (s.info.mode !== 'replace') throw new ImmichRequestError('read-only', 'This connection only reads from Immich.');
    return s;
  }
  async function write(routeName, options) {
    const res = await rawRequest(writable(), routeName, options);
    if (!res.ok) throw await errorFor(res);
    await res.arrayBuffer();
  }
  const requireIds = (...ids) => {
    if (!ids.every(id => UUID.test(String(id)))) throw new ImmichRequestError('invalid-request', 'An ID must be a UUID');
  };

  function validateSearch(body) {
    for (const k of Object.keys(body)) {
      if (!SEARCH_FIELDS.has(k)) throw new Error(`Search field ${k} is not used by this client`);
    }
    for (const k of Object.keys(body.filter || {})) {
      if (!SEARCH_FILTER_FIELDS.has(k)) throw new Error(`Search filter field ${k} is not used by this client`);
    }
    if (body.size !== undefined && (body.size < 1 || body.size > 1000)) throw new Error('size must be 1 to 1000');
  }

  return {
    get connected() { return !!session?.info; },
    state: publicState,
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    connect,
    disconnect,
    async search(body, { signal } = {}) {
      validateSearch(body);
      const assets = (await requestJson(current(), 'search', { body, signal })).assets;
      // The filter leaves trash out. This also covers a server that ignores it.
      return { ...assets, items: assets.items.filter(a => !a.isTrashed) };
    },
    // All albums the user can see, or those that hold one asset.
    async albums({ assetId, signal } = {}) {
      if (assetId !== undefined && !UUID.test(String(assetId))) throw new ImmichRequestError('invalid-request', 'assetId must be a UUID');
      return requestJson(current(), 'albums', { signal, query: assetId ? { assetId } : null });
    },
    // The comments and likes on one asset in one album. Immich leaves out the
    // ones on an asset in the trash.
    async activities(albumId, assetId, { signal } = {}) {
      requireIds(albumId, assetId);
      return requestJson(current(), 'activities', { query: { albumId, assetId }, signal });
    },
    // Whether the trash is on and how long it keeps photos. Needs no key.
    async trashSettings({ signal } = {}) {
      const s = current();
      const [features, config] = await Promise.all([
        requestJson(s, 'features', { signal, key: null }),
        requestJson(s, 'config', { signal, key: null }),
      ]);
      return { enabled: features.trash === true, days: config.trashDays, maintenance: config.maintenanceMode === true };
    },
    tags: async ({ signal } = {}) => requestJson(current(), 'tags', { signal }),
    asset: async (id, { signal } = {}) => requestJson(current(), 'asset', { params: { id }, signal }),
    async thumbnail(id, size = 'thumbnail', { signal } = {}) {
      const res = await rawRequest(current(), 'thumbnail', { params: { id }, query: { size, edited: false }, signal });
      if (!res.ok) throw await errorFor(res);
      const type = res.headers.get('content-type') || '';
      if (!type.startsWith('image/')) throw new ImmichRequestError('invalid-response', 'The thumbnail is not an image.');
      const blob = await res.blob();
      if (blob.size > MAX_THUMBNAIL_BYTES) throw new ImmichRequestError('invalid-response', 'The thumbnail is too large.');
      return blob;
    },
    // Faces on one asset. Needs face.read. The parameter is the asset ID.
    async faces(assetId, { signal } = {}) {
      if (!UUID.test(String(assetId))) throw new ImmichRequestError('invalid-request', 'assetId must be a UUID');
      return requestJson(current(), 'faces', { query: { id: assetId }, signal });
    },
    // Whether Immich already has a file with this SHA-1, in the trash too.
    // Returns null, or { assetId, isTrashed }. Changes nothing.
    async findByChecksum(sha1, { signal } = {}) {
      const { results } = await requestJson(current(), 'uploadCheck', { body: { assets: [{ id: 'candidate', checksum: sha1 }] }, signal });
      const r = results?.find(x => x.id === 'candidate');
      if (r?.action === 'accept') return null;
      if (r?.action === 'reject' && r.reason === 'duplicate' && UUID.test(String(r.assetId))) return { assetId: r.assetId, isTrashed: r.isTrashed === true };
      throw new ImmichRequestError('invalid-response', 'Immich would not take this file, and did not name a duplicate as the reason.');
    },
    // Uploads one file as a new asset. Returns { id, status, httpStatus };
    // status is 'duplicate' when Immich already had the file. Refuses in a
    // read-only session. Never repeated on its own: see upload.js.
    async upload({ blob, name, sha1, fileCreatedAt, fileModifiedAt, visibility, livePhotoVideoId }, { signal } = {}) {
      const s = writable();
      const form = new FormData();
      form.append('fileCreatedAt', fileCreatedAt);
      form.append('fileModifiedAt', fileModifiedAt);
      form.append('filename', name);
      form.append('visibility', visibility);
      // Before the file: Immich links the video when it creates the asset.
      if (livePhotoVideoId) {
        requireIds(livePhotoVideoId);
        form.append('livePhotoVideoId', livePhotoVideoId);
      }
      form.append('assetData', blob, name);
      const res = await rawRequest(s, 'upload', { form, checksum: sha1, signal, timeoutMs: transferTimeoutMs });
      if (!res.ok) throw await errorFor(res);
      const data = await res.json();
      if (!UUID.test(String(data?.id)) || !['created', 'duplicate'].includes(data.status)) throw new ImmichRequestError('invalid-response', 'Immich gave no usable answer to the upload.');
      return { id: data.id, status: data.status, httpStatus: res.status };
    },
    // The shared links that list single assets, as { id, assetIds }. The
    // links' keys and passwords are dropped here.
    async sharedLinks({ signal } = {}) {
      const links = await requestJson(current(), 'sharedLinks', { signal });
      return links.filter(l => l.type === 'INDIVIDUAL').map(l => ({ id: l.id, assetIds: l.assets.map(a => a.id) }));
    },
    // Adds the target to the albums and shared links that hold the source.
    // The favorite is set with updateAsset and the stack with copyStack(). A
    // sidecar could turn the new picture, so it is not copied.
    async copyRelations(sourceId, targetId) {
      requireIds(sourceId, targetId);
      await write('copyAsset', { body: { sourceId, targetId, albums: true, sharedLinks: true, favorite: false, sidecar: false, stack: false } });
    },
    // The stacks of this account, or the one with this main photo. assets:
    // the members that are not in the trash.
    async stacks({ primaryAssetId, signal } = {}) {
      if (primaryAssetId !== undefined) requireIds(primaryAssetId);
      return requestJson(current(), 'stacks', { signal, query: primaryAssetId ? { primaryAssetId } : null });
    },
    stack: async (id, { signal } = {}) => requestJson(current(), 'stack', { params: { id }, signal }),
    // Adds the target to the source's stack. Call it only through joinStack()
    // in stack.js: with both in one stack, Immich v4.0.0 deletes the stack.
    async copyStack(sourceId, targetId) {
      requireIds(sourceId, targetId);
      await write('copyAsset', { body: { sourceId, targetId, albums: false, sharedLinks: false, favorite: false, sidecar: false, stack: true } });
    },
    async setStackMain(id, assetId) {
      requireIds(assetId);
      await write('updateStack', { params: { id }, body: { primaryAssetId: assetId } });
    },
    async updateAsset(id, values) {
      const allowed = ['dateTimeOriginal', 'latitude', 'longitude', 'description', 'rating', 'isFavorite', 'livePhotoVideoId'];
      for (const k of Object.keys(values)) if (!allowed.includes(k)) throw new Error(`This client does not change ${k}`);
      await write('updateAsset', { params: { id }, body: values });
    },
    async tagAsset(id, tagIds) {
      requireIds(id, ...tagIds);
      await write('tagAssets', { body: { assetIds: [id], tagIds } });
    },
    async setAlbumCover(albumId, assetId) {
      requireIds(assetId);
      await write('updateAlbum', { params: { id: albumId }, body: { albumThumbnailAssetId: assetId } });
    },
    // The path holds the person and the body the face.
    async assignFace(faceId, personId) {
      requireIds(faceId);
      await write('assignFace', { params: { id: personId }, body: { id: faceId } });
    },
    // face: a face of another asset with the same picture.
    async addFace(assetId, face) {
      requireIds(assetId, face.person?.id);
      await write('addFace', { body: {
        assetId, personId: face.person.id, imageWidth: face.imageWidth, imageHeight: face.imageHeight,
        x: face.boundingBoxX1, y: face.boundingBoxY1,
        width: face.boundingBoxX2 - face.boundingBoxX1, height: face.boundingBoxY2 - face.boundingBoxY1,
      } });
    },
    // Values other programs keep on an asset, as [{ key, value }].
    async metadata(id, { signal } = {}) {
      return requestJson(current(), 'metadata', { params: { id }, signal });
    },
    async setMetadata(id, key, value) {
      await write('setMetadata', { params: { id }, body: { items: [{ key, value }] } });
    },
    // Moves one asset to the trash. force: true would delete it for good, and
    // the photo server refuses that too.
    async trashAsset(id) {
      requireIds(id);
      await write('trashAsset', { body: { ids: [id], force: false } });
    },
    async restoreAsset(id) {
      requireIds(id);
      await write('restoreAsset', { body: { ids: [id] } });
    },
    // The unedited original as a stream, for the video tool: a video does not
    // fit in memory. Nothing is verified here (video/download.mjs does that),
    // and the caller ends a request that stalls.
    async originalStream(id, { signal } = {}) {
      const res = await rawRequest(current(), 'original', { params: { id }, query: { edited: false }, signal, timeoutMs: null });
      if (!res.ok) throw await errorFor(res);
      const length = res.headers.get('content-length');
      return { body: res.body, contentType: res.headers.get('content-type') || '', contentLength: length === null || res.headers.get('content-encoding') ? null : Number(length) };
    },
    // Some bytes of the unedited original, end not included, for the video
    // tool. Null when the server does not send parts of a file.
    async originalPart(id, start, end, { signal } = {}) {
      const res = await rawRequest(current(), 'original', { params: { id }, query: { edited: false }, range: `bytes=${start}-${end - 1}`, signal });
      if (!res.ok) throw await errorFor(res);
      if (res.status !== 206) {
        res.body?.cancel().catch(() => {});
        return null;
      }
      return new Uint8Array(await res.arrayBuffer());
    },
    // Downloads the unedited original and verifies it (verify-original.js).
    // expected: { checksum, bytes, mime } from the asset record. Returns
    // { ok: true, blob, sha1, type } or { ok: false, code, message }; a
    // cancelled download throws AbortError.
    async original(id, expected, { signal } = {}) {
      const s = current();
      const res = await rawRequest(s, 'original', { params: { id }, query: { edited: false }, signal, timeoutMs: transferTimeoutMs });
      if (!res.ok) {
        const err = await errorFor(res);
        return { ok: false, code: 'http', message: err.message };
      }
      let blob;
      try {
        blob = await res.blob();
      } catch (err) {
        if (session !== s || signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
        if (err?.name === 'TimeoutError') return { ok: false, code: 'timeout', message: 'The download took longer than 10 minutes.' };
        return { ok: false, code: 'truncated', message: 'The connection dropped before the download finished.' };
      }
      const length = res.headers.get('content-length');
      const result = await verifyOriginal(blob, {
        status: res.status,
        contentType: res.headers.get('content-type'),
        contentLength: length === null || res.headers.get('content-encoding') ? null : Number(length),
      }, expected);
      return result.ok ? { ...result, blob } : result;
    },
  };
}

export const immich = createImmichClient();
