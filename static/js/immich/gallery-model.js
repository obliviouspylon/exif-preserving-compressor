// Gallery data (A03): search requests, asset summaries, protection rules,
// local filters, sorting and selection. No DOM access, so Node unit tests can
// import it.
//
// Two kinds of filter and sort exist:
// - Server filters and sorts go into the v4.0.0 search request, so they cover
//   the whole library.
// - Local filters and sorts (format, file name, protected assets, name,
//   resolution, bytes per megapixel) apply to the assets loaded so far. The
//   gallery says so until every page is loaded.

export const PAGE_SIZE = 250;
export const SUPPORTED_MIME = ['image/jpeg', 'image/png'];

export const DEFAULT_FILTERS = Object.freeze({
  media: 'IMAGE', // 'IMAGE' | 'VIDEO' | 'ALL'
  albumIds: [],
  noAlbum: false,
  minMB: '',
  maxMB: '',
  takenFrom: '', // yyyy-mm-dd
  takenTo: '',
  favorite: false,
  includeArchived: false,
  // Local filters
  formats: ['jpeg', 'png'], // any of 'jpeg' | 'png' | 'other'
  filename: '',
  excludeProtected: false,
  metadata: 'any', // 'any' | 'mismatch' | 'match' | 'failed' | 'none' (M02b)
});

const bySize = (a, b) => (a.bytes ?? -1) - (b.bytes ?? -1);
const byTaken = (a, b) => String(a.taken ?? '').localeCompare(String(b.taken ?? ''));

// `scanned` puts the Scanned view, which has no server order, in the same
// order. Ratings are not in an asset's summary, so that sort keeps scan order.
export const SORTS = {
  'size-desc': { label: 'Largest first', scanned: (a, b) => bySize(b, a), server: { field: 'fileSizeInBytes', direction: 'desc' } },
  'size-asc': { label: 'Smallest first', scanned: bySize, server: { field: 'fileSizeInBytes', direction: 'asc' } },
  'taken-desc': { label: 'Newest capture date', scanned: (a, b) => byTaken(b, a), server: { field: 'fileCreatedAt', direction: 'desc' } },
  'taken-asc': { label: 'Oldest capture date', scanned: byTaken, server: { field: 'fileCreatedAt', direction: 'asc' } },
  'rating-desc': { label: 'Highest rating', server: { field: 'rating', direction: 'desc' } },
  'name-asc': { label: 'File name (loaded assets)', local: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || a.id.localeCompare(b.id) },
  'resolution-desc': { label: 'Resolution (loaded assets)', local: (a, b) => (b.pixels ?? -1) - (a.pixels ?? -1) || a.id.localeCompare(b.id) },
  'density-desc': { label: 'Bytes per megapixel (loaded assets)', local: (a, b) => (b.bytesPerMP ?? -1) - (a.bytesPerMP ?? -1) || a.id.localeCompare(b.id) },
};
// A local sort still needs a stable server order to page through.
const LOCAL_SORT_SERVER_ORDER = { field: 'fileCreatedAt', direction: 'desc' };

const MB = 1024 * 1024;

function numberOrNull(text) {
  if (text === '' || text === null || text === undefined) return null;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// The v4.0.0 POST /search/metadata body for these filters and this sort.
export function buildSearch(filters, sortKey, cursor = null) {
  const f = { ...DEFAULT_FILTERS, ...filters };
  const filter = {};
  if (f.media === 'IMAGE' || f.media === 'VIDEO') filter.type = { eq: f.media };
  // Locked and hidden assets (such as the video part of a live photo) never
  // appear. Archived ones appear only when asked for. A real v4.0.0 server
  // returns trashed assets for a structured filter unless it asks for none.
  filter.visibility = f.includeArchived ? { in: ['timeline', 'archive'] } : { eq: 'timeline' };
  filter.trashedAt = { eq: null };
  const min = numberOrNull(f.minMB);
  const max = numberOrNull(f.maxMB);
  if (min !== null || max !== null) {
    filter.fileSizeInBytes = {};
    if (min !== null) filter.fileSizeInBytes.gte = Math.round(min * MB);
    if (max !== null) filter.fileSizeInBytes.lte = Math.round(max * MB);
  }
  if (f.takenFrom || f.takenTo) {
    filter.takenAt = {};
    if (f.takenFrom) filter.takenAt.gte = `${f.takenFrom}T00:00:00.000Z`;
    if (f.takenTo) filter.takenAt.lte = `${f.takenTo}T23:59:59.999Z`;
  }
  if (f.noAlbum) filter.hasAlbums = { eq: false };
  else if (f.albumIds.length) filter.albumIds = { any: [...new Set(f.albumIds)] };
  if (f.favorite) filter.isFavorite = { eq: true };

  const sort = SORTS[sortKey] || SORTS['size-desc'];
  const body = { size: PAGE_SIZE, withExif: true, filter, orderBy: sort.server || LOCAL_SORT_SERVER_ORDER };
  if (cursor) body.cursor = cursor;
  return body;
}

const FORMAT_NAMES = { 'image/jpeg': 'JPEG', 'image/png': 'PNG', 'image/webp': 'WebP', 'image/heic': 'HEIC', 'image/heif': 'HEIF', 'image/avif': 'AVIF', 'image/gif': 'GIF', 'image/tiff': 'TIFF' };

export function formatName(mime, fileName = '') {
  if (FORMAT_NAMES[mime]) return FORMAT_NAMES[mime];
  if (mime?.startsWith('video/')) return mime.slice(6).toUpperCase();
  const ext = fileName.includes('.') ? fileName.split('.').pop().toUpperCase() : '';
  return ext || 'Unknown';
}

// Why an asset cannot be compressed and replaced in this version. P0 only
// reads, so these are shown, and the "Exclude protected" filter uses them.
// Faces are not checked in P0: it would need face.read and one request per
// asset.
export function protectionReasons(a, me) {
  const reasons = [];
  const supportedType = a.type === 'IMAGE' && SUPPORTED_MIME.includes(a.originalMimeType);
  if (a.type === 'VIDEO') reasons.push({ code: 'video', label: 'Video: not processed yet' });
  else if (!supportedType) reasons.push({ code: 'format', label: `${formatName(a.originalMimeType, a.originalFileName)}: only JPEG and PNG are processed` });
  if (me && a.ownerId !== me) reasons.push({ code: 'not-owner', label: 'Owned by another user' });
  if (a.isEdited) reasons.push({ code: 'edited', label: 'Has edits in Immich' });
  if (a.livePhotoVideoId) reasons.push({ code: 'live-photo', label: 'Live photo' });
  if (a.stack) reasons.push({ code: 'stack', label: 'In a stack' });
  if (a.libraryId) reasons.push({ code: 'external', label: 'External library' });
  if (a.isOffline) reasons.push({ code: 'offline', label: 'Offline' });
  if (a.isTrashed) reasons.push({ code: 'trashed', label: 'In trash' });
  if (a.visibility === 'locked') reasons.push({ code: 'locked', label: 'Locked folder' });
  return reasons;
}

// The fields the gallery shows, from a v4.0.0 AssetResponseDto. A value the
// response leaves out stays null, never zero or false.
export function summarize(a, me) {
  const bytes = Number.isInteger(a.exifInfo?.fileSizeInByte) ? a.exifInfo.fileSizeInByte : null;
  const width = Number.isInteger(a.width) ? a.width : (a.exifInfo?.exifImageWidth ?? null);
  const height = Number.isInteger(a.height) ? a.height : (a.exifInfo?.exifImageHeight ?? null);
  const pixels = width && height ? width * height : null;
  const protection = protectionReasons(a, me);
  const badges = [];
  if (a.isFavorite) badges.push('favorite');
  if (a.visibility === 'archive') badges.push('archived');
  for (const r of protection) if (['edited', 'external', 'live-photo', 'stack', 'not-owner'].includes(r.code)) badges.push(r.code);
  if (protection.some(r => r.code === 'format' || r.code === 'video')) badges.push('unsupported');
  return {
    id: a.id,
    name: a.originalFileName,
    mime: a.originalMimeType ?? null,
    format: formatName(a.originalMimeType, a.originalFileName),
    type: a.type,
    bytes,
    width,
    height,
    pixels,
    bytesPerMP: bytes !== null && pixels ? bytes / (pixels / 1e6) : null,
    taken: a.localDateTime ?? a.fileCreatedAt ?? null,
    durationMs: a.duration ?? null,
    checksum: a.checksum,
    supported: protection.every(r => r.code !== 'format' && r.code !== 'video'),
    protected: protection.length > 0,
    protection,
    badges,
  };
}

function formatGroup(item) {
  if (item.mime === 'image/jpeg') return 'jpeg';
  if (item.mime === 'image/png') return 'png';
  return 'other';
}

// Filters that run on loaded assets. scans: id -> { status }, the metadata
// comparisons done so far (metadata-scan.js).
export function applyLocal(items, filters, sortKey, scans = new Map()) {
  const f = { ...DEFAULT_FILTERS, ...filters };
  const name = f.filename.trim().toLowerCase();
  let out = items.filter(item =>
    f.formats.includes(formatGroup(item))
    && (!name || item.name.toLowerCase().includes(name))
    && (!f.excludeProtected || !item.protected)
    && (f.metadata === 'any' || (scans.get(item.id)?.status ?? 'none') === f.metadata));
  const sort = SORTS[sortKey];
  if (sort?.local) out = [...out].sort(sort.local);
  return out;
}

export function hasLocalNarrowing(filters, sortKey) {
  const f = { ...DEFAULT_FILTERS, ...filters };
  return f.formats.length < 3 || !!f.filename.trim() || f.excludeProtected || f.metadata !== 'any' || !!SORTS[sortKey]?.local;
}

// Loaded pages of one query, in server order, without repeats.
export class GalleryIndex {
  constructor() {
    this.items = [];
    this.byId = new Map();
    this.cursor = null;
    this.done = false;
    this.pages = 0;
  }

  append(page, me) {
    let added = 0;
    for (const a of page.items) {
      // A library can change between pages; an asset seen before keeps its place.
      if (this.byId.has(a.id)) continue;
      const item = summarize(a, me);
      this.byId.set(a.id, item);
      this.items.push(item);
      added++;
    }
    this.cursor = page.nextCursor ?? null;
    this.done = !this.cursor;
    this.pages++;
    return added;
  }
}

// Selection survives filter changes and new pages. Byte totals come from the
// sizes Immich reports; an asset without one counts as unknown.
export class Selection {
  constructor() {
    this.items = new Map(); // id -> summary
    this.anchor = null;
  }

  has(id) { return this.items.has(id); }

  toggle(item, on = !this.items.has(item.id)) {
    if (on) this.items.set(item.id, item);
    else this.items.delete(item.id);
    this.anchor = item.id;
  }

  // Shift-click: set every item between the anchor and this one, in the
  // order shown, to this item's new state.
  range(list, item, on = true) {
    const from = list.findIndex(i => i.id === this.anchor);
    const to = list.findIndex(i => i.id === item.id);
    if (from === -1 || to === -1) return this.toggle(item, on);
    const [lo, hi] = from < to ? [from, to] : [to, from];
    for (let i = lo; i <= hi; i++) {
      if (on) this.items.set(list[i].id, list[i]);
      else this.items.delete(list[i].id);
    }
    this.anchor = item.id;
  }

  addAll(list) { for (const item of list) this.items.set(item.id, item); }

  removeWhere(predicate) {
    for (const [id, item] of this.items) if (predicate(item)) this.items.delete(id);
  }

  clear() {
    this.items.clear();
    this.anchor = null;
  }

  summary(visibleIds) {
    let bytes = 0;
    let unknown = 0;
    let hidden = 0;
    let unsupported = 0;
    for (const [id, item] of this.items) {
      if (item.bytes === null) unknown++;
      else bytes += item.bytes;
      if (!visibleIds.has(id)) hidden++;
      if (!item.supported) unsupported++;
    }
    return { count: this.items.size, bytes, unknown, hidden, unsupported };
  }
}
