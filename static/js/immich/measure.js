// P0 gate measurement (A04g, spec section 3). Reads the library and answers:
// - how many assets are JPEG or PNG (the eligible share);
// - how many eligible assets pass the protection rules;
// - what the Phase 2 optimizer saves on a random sample of the passing ones,
//   run on their verified originals, and what that projects to.
// Read only: searches, album and face reads, and original downloads.
//
// The optimizer step is passed in, so Node tests can run everything here
// with a fake. measure-ui.js passes the real one.
import { buildSearch, summarize } from './gallery-model.js';

export const MEASURE_VERSION = 'p0-measure-v1';
export const CENSUS_PAGE_SIZE = 1000;
export const DEFAULT_SAMPLE_SIZE = 20;
const BOOTSTRAP_ROUNDS = 2000;

// Which bucket an asset falls in for the census.
export function category(item) {
  if (item.type === 'VIDEO') return 'video';
  if (item.mime === 'image/jpeg') return 'jpeg';
  if (item.mime === 'image/png') return 'png';
  if (item.mime === 'image/heic' || item.mime === 'image/heif') return 'heic';
  return 'otherImage';
}
const CATEGORIES = ['jpeg', 'png', 'heic', 'otherImage', 'video'];

// Seeded random numbers (mulberry32), so a run can be repeated.
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// n items without repeats, in random order.
export function sample(items, n, random) {
  const pool = [...items];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, n);
}

// Counts and bytes per category, and the protection reasons among JPEG and
// PNG images. sharedIds: assets in an album shared with other users, where
// replacing an asset would lose its comments and likes.
export function censusOf(items, sharedIds = new Set()) {
  const byCategory = Object.fromEntries(CATEGORIES.map(c => [c, { count: 0, bytes: 0, unknownSize: 0 }]));
  const protection = {};
  const passing = [];
  let eligibleCount = 0;
  let eligibleBytes = 0;
  let sharedAlbum = 0;
  for (const item of items) {
    const c = byCategory[category(item)];
    c.count++;
    if (item.bytes === null) c.unknownSize++;
    else c.bytes += item.bytes;
    if (!item.supported) continue;
    eligibleCount++;
    eligibleBytes += item.bytes ?? 0;
    for (const r of item.protection) protection[r.code] = (protection[r.code] || 0) + 1;
    const shared = sharedIds.has(item.id);
    if (shared) sharedAlbum++;
    if (!item.protected && !shared) passing.push(item);
  }
  const total = items.length;
  const totalBytes = CATEGORIES.reduce((s, k) => s + byCategory[k].bytes, 0);
  return {
    total,
    totalBytes,
    byCategory,
    eligible: { count: eligibleCount, bytes: eligibleBytes, share: total ? eligibleCount / total : null, byteShare: totalBytes ? eligibleBytes / totalBytes : null },
    protection,
    sharedAlbum,
    passing: { count: passing.length, bytes: passing.reduce((s, i) => s + (i.bytes ?? 0), 0) },
    passingItems: passing,
  };
}

// Ratio estimate of the kept fraction (final bytes over original bytes) with
// a percentile bootstrap interval. results: [{ originalBytes, finalBytes }].
export function savingsEstimate(results, { random = Math.random, rounds = BOOTSTRAP_ROUNDS, level = 0.9 } = {}) {
  if (!results.length) return null;
  const ratio = rs => {
    const o = rs.reduce((s, r) => s + r.originalBytes, 0);
    const f = rs.reduce((s, r) => s + r.finalBytes, 0);
    return o ? 1 - f / o : 0;
  };
  const point = ratio(results);
  const draws = [];
  for (let k = 0; k < rounds; k++) {
    const pick = [];
    for (let i = 0; i < results.length; i++) pick.push(results[Math.floor(random() * results.length)]);
    draws.push(ratio(pick));
  }
  draws.sort((a, b) => a - b);
  const lo = draws[Math.floor(((1 - level) / 2) * rounds)];
  const hi = draws[Math.min(rounds - 1, Math.ceil(((1 + level) / 2) * rounds) - 1)];
  return { savedFraction: point, low: lo, high: hi, level, n: results.length };
}

// Pages through the whole library: images and videos, timeline and archive.
// Trash, locked and hidden assets are left out, like the gallery.
export async function readLibrary(client, me, { signal, onProgress = () => {} } = {}) {
  const items = [];
  const seen = new Set();
  let cursor = null;
  do {
    const body = buildSearch({ media: 'ALL', includeArchived: true }, 'taken-desc', cursor);
    body.size = CENSUS_PAGE_SIZE;
    const page = await client.search(body, { signal });
    for (const a of page.items) {
      if (seen.has(a.id)) continue;
      seen.add(a.id);
      items.push(summarize(a, me));
    }
    cursor = page.nextCursor ?? null;
    onProgress({ phase: 'census', loaded: items.length });
  } while (cursor);
  return items;
}

// IDs of the user's assets that sit in an album shared with someone else.
export async function sharedAlbumAssetIds(client, { signal } = {}) {
  const albums = await client.albums({ signal });
  const shared = albums.filter(al => al.shared || (al.albumUsers || []).length > 1).map(al => al.id);
  const ids = new Set();
  if (!shared.length) return ids;
  let cursor = null;
  do {
    const body = buildSearch({ media: 'ALL', includeArchived: true, albumIds: shared }, 'taken-desc', cursor);
    body.size = CENSUS_PAGE_SIZE;
    const page = await client.search(body, { signal });
    for (const a of page.items) ids.add(a.id);
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return ids;
}

// The whole measurement. optimize(file, item) returns
// { status, finalBytes, quality, score } for one verified original. encoder
// names the JPEG encoder it uses, for the report.
export async function measureLibrary(client, {
  sampleSize = DEFAULT_SAMPLE_SIZE, seed = Date.now() >>> 0, optimize, signal, onProgress = () => {}, includeNames = false,
  encoder = 'browser',
} = {}) {
  const st = client.state();
  const me = st.account.id;
  const canReadFaces = (st.capabilities?.optional || []).some(o => o.name === 'face.read' && o.granted);
  const started = new Date().toISOString();

  const items = await readLibrary(client, me, { signal, onProgress });
  onProgress({ phase: 'shared', loaded: items.length });
  const sharedIds = await sharedAlbumAssetIds(client, { signal });
  const census = censusOf(items, sharedIds);

  const random = rng(seed);
  const picked = sample(census.passingItems, sampleSize, random);
  const sampleRows = [];
  for (const [i, item] of picked.entries()) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    onProgress({ phase: 'sample', done: i, total: picked.length });
    const row = { format: item.format, originalBytes: item.bytes, faces: null, manualFaces: null, download: null, status: null, finalBytes: null, quality: null, score: null };
    if (includeNames) Object.assign(row, { name: item.name, assetId: item.id });
    if (canReadFaces) {
      try {
        const faces = await client.faces(item.id, { signal });
        row.faces = faces.length;
        row.manualFaces = faces.filter(f => f.sourceType === 'manual').length;
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        row.faces = 'error';
      }
    }
    const got = await client.original(item.id, { checksum: item.checksum, bytes: item.bytes, mime: item.mime }, { signal });
    row.download = got.ok ? 'verified' : got.code;
    if (got.ok) {
      row.originalBytes = got.blob.size;
      const file = new File([got.blob], item.name, { type: got.type });
      const r = await optimize(file, item);
      row.status = r.status;
      row.finalBytes = r.status === 'recommended' ? r.finalBytes : row.originalBytes;
      row.quality = r.quality ?? null;
      row.score = r.score ?? null;
    }
    sampleRows.push(row);
  }
  onProgress({ phase: 'sample', done: picked.length, total: picked.length });

  // Manual faces exclude an asset (spec 10.5), so the sample also estimates
  // how many passing assets the face rule removes.
  const measured = sampleRows.filter(r => r.download === 'verified' && r.status && r.status !== 'cancelled' && r.status !== 'error');
  const faceChecked = sampleRows.filter(r => typeof r.manualFaces === 'number');
  const withManualFaces = faceChecked.filter(r => r.manualFaces > 0).length;
  const faceFree = canReadFaces ? measured.filter(r => r.manualFaces === 0) : measured;
  const estimate = savingsEstimate(faceFree.map(r => ({ originalBytes: r.originalBytes, finalBytes: r.finalBytes })), { random });
  const faceShare = faceChecked.length ? withManualFaces / faceChecked.length : null;
  const projectedBytes = census.passing.bytes * (faceShare === null ? 1 : 1 - faceShare);

  const { passingItems, ...censusOut } = census;
  return {
    version: MEASURE_VERSION,
    started,
    finished: new Date().toISOString(),
    server: { version: st.version, versionStatus: st.versionStatus },
    seed,
    encoder,
    sampleSize: picked.length,
    census: censusOut,
    faces: { checked: canReadFaces, sampled: faceChecked.length, withManualFaces, share: faceShare },
    sample: sampleRows,
    downloadFailures: sampleRows.filter(r => r.download && r.download !== 'verified').length,
    savings: estimate && {
      ...estimate,
      basisBytes: Math.round(projectedBytes),
      projectedSavedBytes: Math.round(projectedBytes * estimate.savedFraction),
      projectedLowBytes: Math.round(projectedBytes * estimate.low),
      projectedHighBytes: Math.round(projectedBytes * estimate.high),
    },
  };
}
