// Finds originals that came back after a replacement, for example from a
// phone's backup, and moves them to the trash (A11b, spec 10.9).
//
// Everything is worked out from Immich each time: which photos are there,
// their checksums, and the notes of origin-mark.js. The journal of this
// browser only adds photos whose note is missing. So nothing here needs to be
// resumed after an interruption, the user just searches again.
import { comparePeople } from './faces.js';
import { readTarget } from './copy-values.js';
import { sharedAlbumProblem } from './shared-albums.js';
import { remoteBlockers } from './replace-plan.js';
import { newAssetId } from './journal.js';
import { ensureMark, markFor, readMark } from './origin-mark.js';
import { trashProblem, waitFor } from './trash.js';
import { context, guarded, inTurn, isAbort } from './steps.js';
import { checksumToHex } from './verify-original.js';

const PAGE = 1000;
const READS_AT_ONCE = 4;

async function* library(c, type) {
  let cursor = null;
  do {
    const page = await c.client.search({
      size: PAGE, withExif: true, orderBy: { field: 'fileCreatedAt', direction: 'desc' },
      filter: { type: { eq: type }, visibility: { in: ['timeline', 'archive'] }, trashedAt: { eq: null } },
      ...(cursor ? { cursor } : {}),
    }, { signal: c.signal });
    yield page.items;
    cursor = page.nextCursor;
  } while (cursor);
}

async function eachOf(list, fn) {
  const rest = [...list];
  await Promise.all(Array.from({ length: READS_AT_ONCE }, async () => {
    while (rest.length) await fn(rest.shift());
  }));
}

const text = v => (v ?? '').trim();

// Compares a returned original with the compressed photo. reasons: what the
// original has and the compressed photo lacks, so it must stay. notes: what
// differs without a loss, because the compressed photo's value stays.
export function comparePair(returned, kept, links) {
  const reasons = [];
  const notes = [];
  const [a, b] = [returned.asset, kept.asset];
  const [x, y] = [a.exifInfo ?? {}, b.exifInfo ?? {}];
  const has = ids => id => ids.includes(id);
  if (returned.albums.some(al => !has(kept.albums.map(k => k.id))(al.id))) reasons.push('It is in an album the compressed photo is not in.');
  if (returned.albums.some(al => al.albumThumbnailAssetId === a.id)) reasons.push('It is the cover of an album.');
  if ((a.tags ?? []).some(t => !has((b.tags ?? []).map(k => k.id))(t.id))) reasons.push('It has a tag the compressed photo does not have.');
  if (links.some(l => l.assetIds.includes(a.id) && !l.assetIds.includes(b.id))) reasons.push('It is in a shared link the compressed photo is not in.');
  if (a.isFavorite && !b.isFavorite) reasons.push('It is a favorite.');
  if (a.visibility === 'archive' && b.visibility !== 'archive') reasons.push('It is archived.');
  if ((x.rating ?? null) !== null && x.rating !== (y.rating ?? null)) reasons.push('It has another rating.');
  if (text(x.description) && text(x.description) !== text(y.description)) reasons.push('It has another description.');
  if (a.livePhotoVideoId && a.livePhotoVideoId !== b.livePhotoVideoId) reasons.push('It is a live photo, and the compressed photo does not have its video.');
  if (a.stack) reasons.push('It is in a stack.');
  const { assign, add } = comparePeople(returned.faces.filter(f => f.sourceType === 'manual'), kept.faces);
  if (assign.length || add.length) reasons.push('It has a face marked by hand that the compressed photo does not have.');
  if (a.localDateTime?.slice(0, 19) !== b.localDateTime?.slice(0, 19)) notes.push('Another date. The compressed photo keeps its own.');
  const far = (p, q) => (p ?? null) === null || (q ?? null) === null ? (p ?? null) !== (q ?? null) : Math.abs(p - q) >= 1e-5;
  if (far(x.latitude, y.latitude) || far(x.longitude, y.longitude)) notes.push('Another location. The compressed photo keeps its own.');
  return { reasons, notes };
}

// Reads both photos again. Returns { gone } when they are no pair any more.
async function inspect(c, pair, links) {
  const [returned, kept] = await Promise.all([readTarget(c, pair.returnedId), readTarget(c, pair.keptId)]);
  if (!returned || returned.asset.isTrashed) return { gone: 'The returned original is not there any more.' };
  if (!kept || kept.asset.isTrashed || kept.asset.isOffline) return { gone: 'The compressed photo is not there any more, so the original stays.' };
  if (checksumToHex(returned.asset.checksum) !== pair.mark.originalSha1 || checksumToHex(kept.asset.checksum) !== pair.mark.sha1
    || pair.returnedId === pair.keptId || kept.asset.ownerId !== c.scope.accountId) return { gone: 'The two photos are no pair any more, so the original stays.' };
  const blockers = remoteBlockers(returned.asset, { source: { checksum: returned.asset.checksum, mime: returned.asset.originalMimeType } }, c.scope.accountId);
  const albumProblem = await sharedAlbumProblem(c.client, returned.albums, pair.returnedId, { signal: c.signal });
  if (albumProblem) blockers.push(albumProblem);
  const { reasons, notes } = comparePair(returned, kept, links);
  return { reasons: [...blockers, ...reasons], notes, name: returned.asset.originalFileName, bytes: returned.asset.exifInfo?.fileSizeInByte ?? pair.mark.originalBytes, keptBytes: kept.asset.exifInfo?.fileSizeInByte ?? null };
}

// Looks through all photos, or with type 'VIDEO' through all videos (the video
// tool). Returns { pairs, scanned, unmarked }.
// Each pair: { returnedId, keptId, mark, name, bytes, keptBytes, reasons,
// notes }. Changes nothing, except that a connection that may write adds the
// notes missing on photos this browser replaced. unmarked: how many still
// lack one.
export async function findReturned(options = {}) {
  const c = context(options);
  const { onProgress = () => {}, type = 'IMAGE' } = options;
  const byChecksum = new Map();
  const byId = new Map();
  const byName = new Map();
  const converted = new Map();
  for await (const items of library(c, type)) {
    for (const a of items) {
      // An external library may hold the same file on purpose.
      if (a.ownerId !== c.scope.accountId || a.libraryId) continue;
      const sha1 = checksumToHex(a.checksum);
      byChecksum.set(sha1, [...(byChecksum.get(sha1) ?? []), a.id]);
      byId.set(a.id, sha1);
      const name = a.originalFileName.toLowerCase();
      byName.set(name, [...(byName.get(name) ?? []), a.id]);
      const [, base, ext] = /^(.*)\.(png|jpg|webp|mov|m4v|mp4)$/.exec(name) ?? [];
      if (ext) {
        const same = converted.get(base) ?? { source: false, others: [] };
        if (['png', 'mov', 'm4v'].includes(ext)) same.source = true;
        else same.others.push(a.id);
        converted.set(base, same);
      }
    }
    onProgress({ step: 'library', done: byId.size });
  }

  // The photos this browser replaced.
  const marks = new Map();
  let unmarked = 0;
  const jobs = (await c.store.jobs(c.scope)).filter(j => j.state === 'COMPLETE' && byId.get(newAssetId(j)) === j.candidate.sha1);
  for (const j of jobs) marks.set(newAssetId(j), markFor(j));
  const canWrite = c.client.state().mode === 'replace';
  await eachOf(jobs.filter(j => !j.markedAt), async j => {
    if (canWrite && await ensureMark(c.client, newAssetId(j), j, { signal: c.signal })) await c.store.update(j.id, c.scope, s => ({ ...s, markedAt: new Date(c.now()).toISOString() }));
    else unmarked++;
  });

  // Any other replaced photo is recognised by its note. Reading the notes of
  // a whole library takes too long. An original comes back under the file
  // name its compressed photo has, so only names used more than once count. A
  // converted PNG has another extension: a JPEG or WebP next to a PNG counts,
  // and so does an MP4 next to a MOV.
  const toRead = [...new Set([
    ...[...byName.values()].filter(ids => ids.length > 1).flat(),
    ...[...converted.values()].filter(c => c.source).flatMap(c => c.others),
  ])].filter(id => !marks.has(id));
  let read = 0;
  await eachOf(toRead, async id => {
    const mark = readMark(await c.client.metadata(id, { signal: c.signal }));
    if (mark && mark.sha1 === byId.get(id)) marks.set(id, mark);
    onProgress({ step: 'notes', done: ++read, total: toRead.length });
  });

  const found = [];
  for (const [keptId, mark] of marks) {
    for (const returnedId of byChecksum.get(mark.originalSha1) ?? []) {
      // The same asset ID means the user restored the original on purpose.
      if (returnedId !== keptId && returnedId !== mark.originalAssetId) found.push({ returnedId, keptId, mark });
    }
  }
  const pairs = [];
  const links = found.length ? await c.client.sharedLinks({ signal: c.signal }) : [];
  for (const pair of found) {
    const seen = await inspect(c, pair, links);
    if (!seen.gone) pairs.push({ ...pair, ...seen });
    onProgress({ step: 'pairs', done: pairs.length, total: found.length });
  }
  return { pairs, scanned: byId.size, unmarked };
}

async function trashOne(c, pair) {
  const problem = trashProblem(c.client.state(), await c.client.trashSettings({ signal: c.signal }));
  if (problem) return { ok: false, stop: true, message: problem };
  const now = await inspect(c, pair, await c.client.sharedLinks({ signal: c.signal }));
  if (now.gone || now.reasons.length) return { ok: false, message: now.gone ?? now.reasons.join(' ') };
  try {
    await c.client.thumbnail(pair.keptId, 'preview', { signal: c.signal });
  } catch (err) {
    if (isAbort(err)) throw err;
    return { ok: false, message: `Immich shows no preview of the compressed photo, so the original stays. ${err.message}` };
  }
  if (c.signal?.aborted) throw new DOMException('Stopped', 'AbortError');
  // From here a stop waits until this photo is checked.
  const sure = { ...c, signal: undefined };
  let lost = '';
  try {
    await c.client.trashAsset(pair.returnedId);
  } catch (err) {
    if (isAbort(err)) throw err;
    lost = ` ${err?.message || err}`;
  }
  const where = await waitFor(sure, pair.returnedId, 'trashed');
  if (where === 'live') return { ok: false, stop: true, message: `Immich did not move the original to the trash.${lost}` };
  if (where === 'gone') return { ok: false, stop: true, message: 'The original is no longer in Immich, not even in the trash.' };
  const kept = await readTarget(sure, pair.keptId);
  if (!kept || kept.asset.isTrashed) return { ok: false, stop: true, message: 'The original is in the trash, but the compressed photo is not there any more. Restore the original in Immich.' };
  return { ok: true, message: 'The returned original is in the trash.' };
}

// The confirmed pairs, one after the other. Both photos are compared again
// right before each move.
export function trashReturned(pairs, options = {}) {
  const c = context(options);
  return inTurn(pairs, options, async pair => ({ ...await guarded(c, null, pair.returnedId, () => trashOne(c, pair)), pair }));
}
