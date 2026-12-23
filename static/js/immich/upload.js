// Uploads prepared photos to Immich as new assets and checks each one (A09,
// spec 10.1 and 10.3), then has their Immich values copied (A10,
// copy-values.js). The originals are not touched.
//
// Every step is in the journal before the request it is about. An upload is
// never repeated because its answer got lost: the app asks Immich whether the
// file arrived, by its checksum. The checks below run right before the
// upload, on the stored record, and do not rely on what the page showed.
import { immich as defaultClient } from './client.js';
import { stageStore as defaultStore } from './stage-store.js';
import { isUnfinished, recordStep } from './journal.js';
import { fingerprintOf, remoteBlockers, sameScope, scopeOf, snapshotOf } from './replace-plan.js';
import { COPY_PERMISSIONS, UPLOAD_PERMISSIONS, missingPermissions } from './permissions.js';
import { canCopy, copyValues } from './copy-values.js';
import { withAssetLock } from './browser-guards.js';
import { checksumToHex, sha1Hex } from './verify-original.js';
import { sha256Hex } from '../report.js';

// How often to ask whether Immich has read the new file, about two minutes in
// all, and whether a file whose answer got lost has arrived after all.
const READ_WAITS = [500, 1000, 2000, 4000, 8000, 15000, 30000, 60000];
const ARRIVAL_WAITS = [2000, 5000, 10000];

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const stop = () => {
    clearTimeout(timer);
    reject(new DOMException('Stopped', 'AbortError'));
  };
  if (signal?.aborted) return stop();
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', stop);
    resolve();
  }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

// A problem with one photo. The batch goes on with the next one.
class Blocked extends Error {}

function context(options) {
  const { client = defaultClient, store = defaultStore, wait = sleep, lock = withAssetLock, onStage = () => {}, now = Date.now, signal } = options;
  const scope = scopeOf(client.state());
  if (!scope) throw new Error('Not connected to Immich.');
  const step = async (job, state, detail) => {
    const next = await recordStep(job.id, scope, state, detail, { store });
    onStage(next);
    return next;
  };
  return { client, store, wait, lock, now, signal, scope, step };
}

// An earlier try of this same record sent the file, so a copy found in Immich
// is the app's own.
const sentBefore = job => job.events.some(e => e.state === 'UPLOAD_INTENT');

async function readSource(c, job) {
  const { assetId } = job.source;
  const [asset, albums, faces] = await Promise.all([
    c.client.asset(assetId, { signal: c.signal }),
    c.client.albums({ assetId, signal: c.signal }),
    c.client.faces(assetId, { signal: c.signal }),
  ]);
  return { asset, albums, faces };
}

// Returns both stored files, or throws Blocked. Reads only.
async function preflight(c, job) {
  const info = c.client.state();
  if (info.mode !== 'replace') throw new Blocked('This connection only reads from Immich.');
  const missing = missingPermissions(info.permissions, UPLOAD_PERMISSIONS);
  if (missing.length) throw new Blocked(`The API key lacks ${missing.join(', ')}.`);
  const [original, candidate] = await Promise.all([c.store.blob(job.id, 'original'), c.store.blob(job.id, 'candidate')]);
  if (!original || !candidate) throw new Blocked('Its files are no longer in the browser\'s storage. Prepare it again.');
  if ((await sha1Hex(original)) !== job.source.sha1 || (await sha1Hex(candidate)) !== job.candidate.sha1
    || (await sha256Hex(candidate)) !== job.candidate.sha256) throw new Blocked('Its stored files are damaged. Prepare it again.');

  const { asset, albums, faces } = await readSource(c, job);
  const reasons = remoteBlockers(asset, albums, { source: job.source }, c.scope.accountId);
  if (reasons.length) throw new Blocked(reasons.join(' '));
  if ((await fingerprintOf(snapshotOf(asset, albums, faces))) !== job.fingerprint) {
    throw new Blocked('Its date, albums, tags or other values changed in Immich after you prepared it. Prepare it again.');
  }
  return candidate;
}

// Checks the new asset in Immich. Returns null when everything matches, the
// reason when something does not, and { wait } while Immich still reads it.
function assetProblem(asset, job, scope) {
  if (asset.id === job.source.assetId) return 'Immich returned the original instead of a new asset.';
  if (asset.ownerId !== scope.accountId) return 'The new asset belongs to another account.';
  if (asset.isTrashed) return 'The new asset is in the trash.';
  if (checksumToHex(asset.checksum) !== job.candidate.sha1) return 'The new asset has another checksum than the file that was sent.';
  if (asset.originalMimeType && asset.originalMimeType !== job.candidate.mime) return 'Immich recorded another file type.';
  if (asset.visibility !== job.snapshot.visibility) return 'The new asset has another visibility than the original.';
  const { exifImageWidth: w, exifImageHeight: h } = asset.exifInfo ?? {};
  if (!w || !h) return { wait: true };
  const { width, height } = job.snapshot;
  // The new file may be stored upright where the original was on its side.
  if (width && height && (Math.min(w, h) !== Math.min(width, height) || Math.max(w, h) !== Math.max(width, height))) {
    return `The new asset is ${w} × ${h} pixels and the original ${width} × ${height}.`;
  }
  return null;
}

// From UPLOADED to UPLOAD_VERIFIED, and on to the copying when the key allows
// it. Stays at UPLOADED when Immich needs longer; finishUpload() goes on from
// there.
async function verify(c, job, assetId) {
  let problem;
  for (const ms of [0, ...READ_WAITS]) {
    if (ms) await c.wait(ms, c.signal);
    problem = assetProblem(await c.client.asset(assetId, { signal: c.signal }), job, c.scope);
    if (!problem?.wait) break;
  }
  if (problem?.wait) return { ok: false, stop: true, job, message: 'Uploaded, but Immich has not finished reading the file. Check it again later.' };
  if (!problem) {
    // The stored bytes, not only the checksum Immich reports.
    const r = await c.client.original(assetId, { checksum: job.candidate.sha1, bytes: job.candidate.bytes, mime: job.candidate.mime }, { signal: c.signal });
    // A download that broke off says nothing about the stored file.
    if (!r.ok && ['http', 'truncated', 'timeout'].includes(r.code)) return { ok: false, stop: true, job, message: `Uploaded, but the check could not download it: ${r.message}` };
    if (!r.ok) problem = `The file downloaded from Immich differs from the one that was sent. ${r.message}`;
  }
  if (problem) {
    const message = `${problem} Both files are kept in Immich.`;
    return { ok: false, stop: true, job: await c.step(job, 'FAILED_SAFE', { assetId, message }), message };
  }
  const checked = await c.step(job, 'UPLOAD_VERIFIED', { assetId });
  if (canCopy(c.client.state())) return copyValues(c, checked, assetId);
  return { ok: true, job: checked, message: 'Uploaded and checked. The key cannot copy the Immich values.' };
}

export const newAssetId = job => job.events.findLast(e => e.state === 'UPLOADED')?.assetId ?? null;

// For a record whose upload may or may not have arrived. Asks Immich by
// checksum. `lost` says the answer went missing just now, so the file may
// still be on its way and one "no" is not enough.
async function reconcile(c, job, { lost, reason }) {
  let at = job;
  if (at.state !== 'NEEDS_RECONCILIATION') at = await c.step(at, 'NEEDS_RECONCILIATION', { message: reason });
  let found = null;
  for (const ms of lost ? [0, ...ARRIVAL_WAITS] : [0]) {
    if (ms) await c.wait(ms, c.signal);
    found = await c.client.findByChecksum(at.candidate.sha1, { signal: c.signal });
    if (found) break;
  }
  if (!found) {
    at = await c.step(at, 'PREFLIGHT_PASSED', { step: 'not in Immich' });
    at = await c.step(at, 'CANDIDATE_STAGED', { message: reason });
    return { ok: false, stop: true, job: at, message: `Not uploaded. ${reason} You can try again.` };
  }
  at = await c.step(at, 'UPLOADED', { assetId: found.assetId, step: 'found by checksum' });
  return verify(c, at, found.assetId);
}

const isAbort = err => err?.name === 'AbortError';
// Immich answered and refused, so nothing was stored.
const isRefusal = err => err?.status >= 400 && err.status < 500;

async function uploadLocked(c, id, sha256) {
  let job = (await c.store.jobs(c.scope)).find(j => j.id === id);
  if (!job || job.candidate.sha256 !== sha256 || job.state !== 'CANDIDATE_STAGED') {
    return { ok: false, id, job: job ?? null, message: 'It changed after you confirmed the list, so it was left out.' };
  }
  job = await c.step(job, 'APPROVED', { step: 'list and notice confirmed' });
  let candidate;
  let existing;
  try {
    candidate = await preflight(c, job);
    existing = await c.client.findByChecksum(job.candidate.sha1, { signal: c.signal });
    if (existing && !sentBefore(job)) {
      throw new Blocked(`Immich already has this exact file${existing.isTrashed ? ' in the trash' : ''}.`);
    }
  } catch (err) {
    if (err instanceof Blocked) {
      job = await c.step(job, 'BLOCKED', { message: err.message });
      return { ok: false, job, message: err.message };
    }
    // Nothing was sent. The photo goes back to the list as it was.
    job = await c.step(job, 'CANDIDATE_STAGED', { message: err?.message });
    if (isAbort(err)) throw err;
    return { ok: false, stop: true, job, message: `Not uploaded. ${err?.message || err}` };
  }
  if (existing) return reconcile(c, job, { lost: false, reason: 'An earlier upload of this file arrived after all.' });

  job = await c.step(job, 'PREFLIGHT_PASSED');
  job = await c.step(job, 'UPLOAD_INTENT');
  let answer;
  try {
    // No stop signal: a request that is under way is allowed to finish.
    answer = await c.client.upload({
      blob: candidate, name: job.candidate.name, sha1: job.candidate.sha1,
      fileCreatedAt: job.snapshot.fileCreatedAt, fileModifiedAt: job.snapshot.fileModifiedAt, visibility: job.snapshot.visibility,
    });
  } catch (err) {
    // Disconnected: Immich cannot be asked now, and the journal says so.
    if (isAbort(err)) throw err;
    return reconcile(c, job, { lost: !isRefusal(err), reason: err?.message || String(err) });
  }
  if (answer.status !== 'created' || answer.id === job.source.assetId) {
    const message = 'Immich says it already had this file, so the app did not go on. Nothing was changed.';
    job = await c.step(job, 'FAILED_SAFE', { assetId: answer.id, httpStatus: answer.httpStatus, message });
    return { ok: false, stop: true, job, message };
  }
  job = await c.step(job, 'UPLOADED', { assetId: answer.id, httpStatus: answer.httpStatus });
  return verify(c, job, answer.id);
}

// Runs fn on one photo under its lock. A stop or a lost connection becomes a
// result that says where the record stands.
async function guarded(c, id, assetId, fn) {
  try {
    return await c.lock(c.scope, assetId, fn);
  } catch (err) {
    const job = sameScope(scopeOf(c.client.state()), c.scope) ? (await c.store.jobs(c.scope)).find(j => j.id === id) ?? null : null;
    return { ok: false, stop: true, id, job, message: isAbort(err) ? 'Stopped.' : err?.message || String(err) };
  }
}

// The confirmed photos, one after the other. confirmed: [{ id, sha256,
// assetId }]. After anything unexpected the batch stops, so one fault cannot
// repeat itself over the whole list.
export async function uploadBatch(confirmed, { onProgress = () => {}, ...options } = {}) {
  const c = context(options);
  const results = [];
  for (const { id, sha256, assetId } of confirmed) {
    if (c.signal?.aborted) break;
    onProgress({ done: results.length, total: confirmed.length });
    const r = await guarded(c, id, assetId, () => uploadLocked(c, id, sha256));
    results.push(r);
    if (r.stop) break;
  }
  onProgress({ done: results.length, total: confirmed.length });
  return results;
}

// Whether finishUpload() has something to do for this record.
export const canFinish = (job, info) => isUnfinished(job) || (job.state === 'UPLOAD_VERIFIED' && canCopy(info));

// Goes on with a record an earlier run left behind: a closed tab, a lost
// answer, a file Immich had not read yet, or values that are not copied.
export async function finishUpload(job, options = {}) {
  const c = context(options);
  return guarded(c, job.id, job.source.assetId, async () => {
    const now = (await c.store.jobs(c.scope)).find(j => j.id === job.id);
    const assetId = now && newAssetId(now);
    if (now?.state === 'UPLOADED') return verify(c, now, assetId);
    if (assetId && now.state !== 'VERIFIED' && canFinish(now, c.client.state())) {
      if (canCopy(c.client.state())) return copyValues(c, now, assetId);
      const { mode, permissions } = c.client.state();
      const message = mode === 'replace' ? `The API key lacks ${missingPermissions(permissions, COPY_PERMISSIONS).join(', ')}.` : 'This connection only reads from Immich.';
      return { ok: false, stop: true, job: now, message };
    }
    if (now?.state === 'UPLOAD_INTENT' || now?.state === 'NEEDS_RECONCILIATION') {
      return reconcile(c, now, { lost: true, reason: 'The upload was interrupted.' });
    }
    return { ok: false, job: now ?? null, message: 'There is nothing to check for this photo.' };
  });
}

// The same for several records, one after the other. Stops like uploadBatch.
export async function finishBatch(jobs, { onProgress = () => {}, ...options } = {}) {
  const results = [];
  for (const job of jobs) {
    if (options.signal?.aborted) break;
    onProgress({ done: results.length, total: jobs.length });
    const r = await finishUpload(job, options);
    results.push(r);
    if (r.stop) break;
  }
  onProgress({ done: results.length, total: jobs.length });
  return results;
}
