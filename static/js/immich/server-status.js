// Decides the app's mode at start-up (S02). The photo server answers
// api/status; a static host such as GitHub Pages does not, and the page then
// stays in browser-only mode, where local files work as before and the
// Immich library is off. Pure apart from the fetch it is given, so Node unit
// tests can import it.

export const APP_ID = 'exif-preserving-compressor';
const TIMEOUT_MS = 5_000;

export const MODE_MESSAGES = {
  'browser-only': 'This copy of the app runs in browser-only mode: it is served as plain files, with no photo server. Local files work as usual. Replacing photos in Immich needs the photo server.',
  'not-configured': 'The photo server is running, but it has no Immich server set (IMMICH_URL).',
  insecure: 'Replacing photos in Immich needs a secure connection, because the browser checks downloads with its crypto functions. Open this page over HTTPS, or on the same computer at http://localhost.',
};

// Returns { mode, message?, immichUrl?, exiftool? }. mode is one of
// 'browser-only', 'not-configured', 'insecure' or 'server'.
export async function readServerStatus({ fetchImpl = (...a) => globalThis.fetch(...a), base = globalThis.location?.href, secure = globalThis.isSecureContext } = {}) {
  let body = null;
  try {
    const res = await fetchImpl(new URL('api/status', base).href, {
      credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok && /json/i.test(res.headers.get('content-type') || '')) body = await res.json();
  } catch {
    // No server: GitHub Pages, a file host or a stopped server.
  }
  if (body?.app !== APP_ID) return { mode: 'browser-only', message: MODE_MESSAGES['browser-only'] };
  const exiftool = body.exiftool ?? null;
  if (!body.immich?.configured) {
    return { mode: 'not-configured', message: body.immich?.message ? `${MODE_MESSAGES['not-configured']} ${body.immich.message}` : MODE_MESSAGES['not-configured'], exiftool };
  }
  if (secure === false) return { mode: 'insecure', message: MODE_MESSAGES.insecure, immichUrl: body.immich.url, exiftool };
  return { mode: 'server', immichUrl: body.immich.url, exiftool };
}

// S04: the ExifTool the photo server found. Metadata editing (Phase 4) needs
// it; nothing else does.
export function exifToolText(exiftool) {
  if (!exiftool) return { text: '', warn: false };
  if (!exiftool.available) return { text: `Not available. ${exiftool.message} Metadata editing needs ExifTool; everything else works without it.`, warn: true };
  const text = `ExifTool ${exiftool.version}${exiftool.tested ? ' (tested)' : ''}`;
  return exiftool.outdated ? { text: exiftool.message, warn: true } : { text, warn: false };
}

// The status read at start-up, shared with modules that appear only in server
// mode, such as the metadata panel (M02). connection-ui.js publishes it.
let published = null;
const listeners = new Set();
export function publishServerInfo(info) {
  published = info;
  for (const fn of listeners) fn(info);
}
// Calls fn now if the status is known, and again whenever it is published.
export function onServerInfo(fn) {
  listeners.add(fn);
  if (published) fn(published);
  return () => listeners.delete(fn);
}
export const metadataAvailable = info => !!info && info.mode !== 'browser-only' && !!info.exiftool?.available;
