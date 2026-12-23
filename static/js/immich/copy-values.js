// Copies what Immich knows about an original to its new asset, and checks it
// (A10, spec 10.4 to 10.6). The original is only read.
//
// Nothing here depends on what an earlier run sent. Each run compares the two
// assets as Immich shows them now and sends only what is missing, so a run
// that was interrupted can be repeated.
import { comparePeople } from './faces.js';
import { remoteBlockers } from './replace-plan.js';
import { COPY_PERMISSIONS, missingPermissions } from './permissions.js';
import { checksumToHex } from './verify-original.js';

// Immich writes changed values into a sidecar file and then reads the photo
// again in the background, which can take a while and can undo a value for a
// moment. So two clean reads in a row are needed. About two minutes in all.
const CHECK_WAITS = [2000, 3000, 5000, 10000, 20000, 30000, 60000];

// How long a photo waits for Immich to look for faces on it, half a minute in
// all. After that the batch goes on, and "Check again" finishes the photo.
const FACE_WAITS = [1000, 2000, 4000, 8000, 15000];
// Face detection may be off or find nothing on the new file. The faces are
// added without it once the upload is this old.
const FACES_OVERDUE_MS = 60 * 60 * 1000;

export const canCopy = info => info.mode === 'replace' && missingPermissions(info.permissions, COPY_PERMISSIONS).length === 0;

// --- Comparing ---------------------------------------------------------------

const text = v => (v ?? '').trim();
const near = (a, b) => (a === null || b === null ? a === b : Math.abs(a - b) < 1e-5);

// The clock time Immich shows and its distance from UTC in minutes. Immich
// names a time zone in several ways, so the names are not compared.
function takenAt(asset) {
  const instant = asset.exifInfo?.dateTimeOriginal;
  if (!instant || !asset.localDateTime) return null;
  return {
    wall: asset.localDateTime.slice(0, 19),
    offset: Math.round((Date.parse(asset.localDateTime) - Date.parse(instant)) / 60000),
  };
}
const offsetMinutes = v => {
  if (v === 'Z') return 0;
  const [h, m] = v.slice(1).split(':').map(Number);
  return (v[0] === '-' ? -1 : 1) * (h * 60 + m);
};
function offsetText(minutes) {
  const abs = Math.abs(minutes);
  return `${minutes < 0 ? '-' : '+'}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

// The values the new asset must show: the original's, except where the user
// changed them in the file on purpose. undefined: not compared. That is a date
// the user removed, because Immich then makes one up, and a change from an
// older record, which holds no value. The file itself has the change.
export function wantedValues(source, changedFields) {
  const x = source.exifInfo ?? {};
  const changed = Object.fromEntries(changedFields.map(f => [f.id, f.value]));
  const own = takenAt(source);
  let taken = own;
  if ('date' in changed || 'offset' in changed) {
    const wall = 'date' in changed ? changed.date?.slice(0, 19) ?? null : own?.wall ?? null;
    taken = wall === null ? undefined : {
      wall,
      // null: not compared. A new date without an offset may get another one.
      offset: changed.offset ? offsetMinutes(changed.offset) : 'offset' in changed || 'date' in changed ? null : own.offset,
      send: changed.offset ? offsetMinutes(changed.offset) : own?.offset ?? 0,
    };
  }
  const shown = [x.latitude ?? null, x.longitude ?? null];
  const position = 'gps' in changed ? (changed.gps === null ? [null, null] : changed.gps) : shown;
  const description = 'description' in changed ? changed.description : x.description ?? null;
  return {
    taken, position,
    description: description === undefined ? undefined : text(description),
    rating: x.rating ?? null,
    isFavorite: !!source.isFavorite,
  };
}

const CAMERA = ['make', 'model', 'lensModel', 'fNumber', 'focalLength', 'iso', 'exposureTime'];

// Compares the original and the new asset. each: { asset, albums, faces }.
// Returns the changes that are still to send, the problems no change of this
// app can fix, and what is known about the faces (faces.js).
export function compareAssets(source, target, links, job) {
  const from = source.asset;
  const to = target.asset;
  const want = wantedValues(from, job.candidate.metadataFields);
  const x = to.exifInfo ?? {};
  const problems = [];
  const missing = []; // names for the messages
  const values = {};
  const need = (name, add) => {
    missing.push(name);
    Object.assign(values, add);
  };

  const taken = takenAt(to);
  if (want.taken && (taken?.wall !== want.taken.wall || (want.taken.offset !== null && taken.offset !== want.taken.offset))) {
    need('date', { dateTimeOriginal: `${want.taken.wall}${offsetText(want.taken.send ?? want.taken.offset)}` });
  } else if (want.taken === null && taken) problems.push('The new asset has a capture date and the original has none.');
  const [latitude, longitude] = want.position ?? [];
  if (want.position && (!near(x.latitude ?? null, latitude) || !near(x.longitude ?? null, longitude))) {
    if (latitude === null || longitude === null) problems.push('The new asset has a location that it should not have.');
    else need('location', { latitude, longitude });
  }
  if (want.description !== undefined && text(x.description) !== want.description) need('description', { description: want.description || null });
  if ((x.rating ?? null) !== want.rating) need('rating', { rating: want.rating });
  if (!!to.isFavorite !== want.isFavorite) need('favorite', { isFavorite: want.isFavorite });

  const inAlbums = new Set(target.albums.map(a => a.id));
  const albumsLeft = source.albums.some(a => !inAlbums.has(a.id));
  if (albumsLeft) missing.push('albums');
  const covers = source.albums.filter(a => a.albumThumbnailAssetId === from.id).map(a => a.id);
  if (covers.length) missing.push('album cover');
  const linksLeft = links.some(l => l.assetIds.includes(from.id) && !l.assetIds.includes(to.id));
  if (linksLeft) missing.push('shared links');

  const tagsBefore = from.tags ?? [];
  const tagsNow = new Set((to.tags ?? []).map(t => t.id));
  const tags = tagsBefore.filter(t => !tagsNow.has(t.id)).map(t => t.id);
  if (tags.length) missing.push('tags');
  if ([...tagsNow].some(id => !tagsBefore.some(t => t.id === id))) problems.push('The new asset has a tag that the original does not have.');

  const camera = CAMERA.filter(k => (from.exifInfo?.[k] ?? null) !== (x[k] ?? null));
  if (camera.length) problems.push(`Immich reads other camera values from the new file: ${camera.join(', ')}.`);
  if (to.visibility !== from.visibility) problems.push('The new asset has another visibility than the original.');

  const faces = comparePeople(source.faces, target.faces);
  if (faces.assign.length || faces.add.length) missing.push('people');
  else if (faces.extra) problems.push('Immich shows a person on the new photo who is not on the original. Correct it in Immich, then check again.');
  return { missing, problems, values, tags, covers, faces, relations: albumsLeft || linksLeft };
}

// --- Running -----------------------------------------------------------------

async function read(c, assetId) {
  const [asset, albums, faces] = await Promise.all([
    c.client.asset(assetId, { signal: c.signal }),
    c.client.albums({ assetId, signal: c.signal }),
    c.client.faces(assetId, { signal: c.signal }),
  ]);
  return { asset, albums, faces };
}

// Immich answers 400 for an asset that does not exist any more.
const isGone = err => err?.status === 400 || err?.status === 404;
// Immich answered and refused, so nothing was changed.
const isRefusal = err => err?.status >= 400 && err.status < 500;

// Ends the run for this photo without losing anything. stop: whether the rest
// of the batch should stop too.
class Halt extends Error {
  constructor(state, message, { stop = true } = {}) {
    super(message);
    this.state = state;
    this.stop = stop;
  }
}

// Reads both assets and compares them. Throws Halt when one of them is no
// longer what the journal says.
async function compareNow(c, job, assetId, memo) {
  let target;
  try {
    target = await read(c, assetId);
  } catch (err) {
    if (isGone(err)) throw new Halt('FAILED_SAFE', 'The new asset is no longer in Immich. The original was not changed.', { stop: false });
    throw err;
  }
  const { asset } = target;
  if (asset.isTrashed) throw new Halt('FAILED_SAFE', 'The new asset is in the trash. The original was not changed.', { stop: false });
  if (asset.id === job.source.assetId || asset.ownerId !== c.scope.accountId || checksumToHex(asset.checksum) !== job.candidate.sha1) {
    throw new Halt('FAILED_SAFE', 'The new asset is not the file that was uploaded. Both are kept.');
  }
  let source;
  try {
    source = await read(c, job.source.assetId);
  } catch (err) {
    if (isGone(err)) throw new Halt('PAUSED', 'The original is no longer in Immich.', { stop: false });
    throw err;
  }
  const reasons = remoteBlockers(source.asset, source.albums, { source: job.source }, c.scope.accountId);
  if (reasons.length) throw new Halt('PAUSED', reasons.join(' '), { stop: false });
  // The list of links can be long. It is read again only when it matters.
  if (memo.links === undefined || memo.links.some(l => l.assetIds.includes(source.asset.id))) memo.links = await c.client.sharedLinks({ signal: c.signal });
  return compareAssets(source, target, memo.links, job);
}

// Sends one change, noted in the journal first. The request ignores a stop,
// so one that is under way can finish.
async function sendOne(c, job, step, request) {
  if (c.signal?.aborted) throw new DOMException('Stopped', 'AbortError');
  const at = await c.step(job, 'MIGRATING', { step });
  try {
    await request();
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    if (isRefusal(err)) throw new Halt('PAUSED', `Immich refused a change (${step}). ${err.message}`);
    throw new Halt('NEEDS_RECONCILIATION', `The answer to a change got lost (${step}). ${err?.message || err}`);
  }
  return at;
}

// Sends every missing value except the people, one request at a time.
async function send(c, job, assetId, diff) {
  let at = job;
  const one = async (...a) => { at = await sendOne(c, at, ...a); };
  const id = job.source.assetId;
  if (diff.relations) await one('albums and shared links', () => c.client.copyRelations(id, assetId));
  if (Object.keys(diff.values).length) await one(Object.keys(diff.values).join(', '), () => c.client.updateAsset(assetId, diff.values));
  if (diff.tags.length) await one('tags', () => c.client.tagAsset(assetId, diff.tags));
  // After the albums: a cover has to be in its album.
  for (const albumId of diff.covers) await one('album cover', () => c.client.setAlbumCover(albumId, assetId));
  return at;
}

// Gives the faces on the new photo the people of the original. Waits for
// Immich to look for faces first: a face added before that might be found a
// second time. It does not wait for Immich to recognise anyone.
async function sendPeople(c, job, assetId, memo) {
  let at = job;
  let faces;
  for (const ms of [0, ...FACE_WAITS]) {
    if (ms) await c.wait(ms, c.signal);
    ({ faces } = await compareNow(c, at, assetId, memo));
    if (!faces.add.length || faces.searched) break;
  }
  for (const { faceId, personId } of faces.assign) at = await sendOne(c, at, 'person', () => c.client.assignFace(faceId, personId));
  if (!faces.add.length) return at;
  // An original with only hand-marked faces does not tell whether Immich finds
  // any, so the wait above has to do for it.
  const uploadedAt = Date.parse(job.events.findLast(e => e.state === 'UPLOADED').at);
  if (faces.expected && !faces.searched && c.now() - uploadedAt < FACES_OVERDUE_MS) {
    throw new Halt('PAUSED', 'Everything except the people is copied. Immich has not looked for faces on the new photo yet. Check it again later.', { stop: false });
  }
  for (const face of faces.add) at = await sendOne(c, at, 'face', () => c.client.addFace(assetId, face));
  return at;
}

// Checks until two reads in a row are clean. Returns the last comparison.
async function settle(c, job, assetId, memo) {
  let diff = await compareNow(c, job, assetId, memo);
  let clean = !diff.missing.length && !diff.problems.length;
  for (const ms of CHECK_WAITS) {
    await c.wait(ms, c.signal);
    diff = await compareNow(c, job, assetId, memo);
    const now = !diff.missing.length && !diff.problems.length;
    if (now && clean) break;
    clean = now;
  }
  return diff;
}

// From UPLOAD_VERIFIED, or from an earlier run that did not finish, to
// VERIFIED. c is the context of upload.js.
export async function copyValues(c, job, assetId) {
  let at = job;
  try {
    // An earlier run ended between two steps.
    if (at.state === 'MIGRATED' || at.state === 'VERIFYING') at = await c.step(at, 'PAUSED', { step: 'interrupted' });
    at = await c.step(at, 'MIGRATING', { assetId });
    const memo = {};
    at = await send(c, at, assetId, await compareNow(c, at, assetId, memo));
    at = await sendPeople(c, at, assetId, memo);
    at = await c.step(at, 'MIGRATED');
    at = await c.step(at, 'VERIFYING');
    const diff = await settle(c, at, assetId, memo);
    if (diff.missing.length || diff.problems.length) {
      const list = diff.missing.length ? `Immich does not show these on the new photo yet: ${diff.missing.join(', ')}.` : '';
      // Values that do not arrive may mean a fault for every photo. A problem
      // of this photo alone does not hold up the others.
      throw new Halt('PAUSED', [list, ...diff.problems].filter(Boolean).join(' '), { stop: diff.missing.length > 0 });
    }
    return { ok: true, job: await c.step(at, 'VERIFIED', { assetId }), message: 'Uploaded, values copied, and checked.' };
  } catch (err) {
    if (!(err instanceof Halt)) throw err;
    // send() may have written steps this copy of the record does not have.
    // c.step reads the stored one, so only the state counts.
    return { ok: false, stop: err.stop, job: await c.step(at, err.state, { message: err.message }), message: err.message };
  }
}
