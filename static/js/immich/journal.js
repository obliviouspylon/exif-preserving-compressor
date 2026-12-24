// The record of every step of a replacement (A08, spec 11). Each step is
// written to IndexedDB in its own transaction, before the request it is
// about, so a closed tab or a crash leaves a record of what may have reached
// Immich. Pure functions apart from the store that is passed in.
import { stageStore as defaultStore } from './stage-store.js';
import { fingerprintOf, isUncommitted, sameScope } from './replace-plan.js';
import { UUID } from './routes.js';

// Which states may follow each state. The original can only reach the trash
// through VERIFYING and VERIFIED, also after a pause or a lost connection.
export const NEXT = Object.freeze({
  DISCOVERED: ['SOURCE_VERIFIED', 'BLOCKED', 'SKIPPED'],
  SOURCE_VERIFIED: ['CANDIDATE_STAGED', 'BLOCKED', 'REJECTED', 'SKIPPED'],
  CANDIDATE_STAGED: ['APPROVED', 'BLOCKED', 'REJECTED', 'SKIPPED'],
  // NEEDS_RECONCILIATION: an earlier upload of the same record turned up.
  APPROVED: ['PREFLIGHT_PASSED', 'CANDIDATE_STAGED', 'NEEDS_RECONCILIATION', 'BLOCKED'],
  PREFLIGHT_PASSED: ['UPLOAD_INTENT', 'CANDIDATE_STAGED', 'BLOCKED'],
  UPLOAD_INTENT: ['UPLOADED', 'NEEDS_RECONCILIATION', 'FAILED_SAFE'],
  UPLOADED: ['UPLOAD_VERIFIED', 'PAUSED', 'NEEDS_RECONCILIATION', 'FAILED_SAFE'],
  UPLOAD_VERIFIED: ['MIGRATING', 'PAUSED', 'FAILED_SAFE'],
  // MIGRATING follows itself: one event for each change that is sent.
  MIGRATING: ['MIGRATING', 'MIGRATED', 'PAUSED', 'NEEDS_RECONCILIATION', 'FAILED_SAFE'],
  MIGRATED: ['VERIFYING', 'PAUSED', 'FAILED_SAFE'],
  VERIFYING: ['VERIFIED', 'PAUSED', 'NEEDS_RECONCILIATION', 'FAILED_SAFE'],
  VERIFIED: ['TRASH_INTENT', 'PAUSED', 'FAILED_SAFE'],
  TRASH_INTENT: ['TRASHED', 'NEEDS_RECONCILIATION'],
  TRASHED: ['POSTCHECK_PASSED', 'NEEDS_RECONCILIATION', 'RESTORE_REQUIRED'],
  POSTCHECK_PASSED: ['COMPLETE', 'RESTORE_REQUIRED'],
  COMPLETE: ['RESTORE_REQUIRED'],
  PAUSED: ['UPLOADED', 'MIGRATING', 'VERIFYING', 'NEEDS_RECONCILIATION', 'FAILED_SAFE'],
  // PREFLIGHT_PASSED: Immich shows that the upload never arrived.
  NEEDS_RECONCILIATION: ['PREFLIGHT_PASSED', 'UPLOADED', 'MIGRATING', 'VERIFYING', 'TRASHED', 'RESTORE_REQUIRED', 'FAILED_SAFE'],
  RESTORE_REQUIRED: ['RESTORE_REQUIRED', 'RESTORED', 'NEEDS_RECONCILIATION'],
  RESTORED: [],
  FAILED_SAFE: [],
  BLOCKED: [],
  SKIPPED: [],
  REJECTED: [],
});

// VERIFIED waits for the user to confirm the trash step. UPLOAD_VERIFIED is the end when the key cannot copy.
const SETTLED = new Set(['UPLOAD_VERIFIED', 'VERIFIED', 'COMPLETE', 'RESTORED', 'FAILED_SAFE']);
// Something is left to do or to find out.
// The ID of the new asset, once the upload is known to have arrived.
export const newAssetId = job => job.events.findLast(e => e.state === 'UPLOADED')?.assetId ?? null;
// Whether the record stopped during or after the trash request.
export function isTrashStep(job) {
  if (['TRASH_INTENT', 'TRASHED', 'POSTCHECK_PASSED', 'RESTORE_REQUIRED'].includes(job.state)) return true;
  const last = job.events.findLast(e => ['VERIFIED', 'MIGRATING', 'TRASH_INTENT'].includes(e.state));
  return job.state === 'NEEDS_RECONCILIATION' && last?.state === 'TRASH_INTENT';
}
export const isUnfinished = job => !isUncommitted(job.state) && !SETTLED.has(job.state);
// The outcome of a request is not known. PAUSED is not one of these.
export const isUnclear = job => isUnfinished(job) && job.state !== 'PAUSED';

// The only details an event may hold. Anything else, such as request
// headers, is left out, so a key can never end up in the journal.
function eventDetail({ httpStatus, assetId, step, message } = {}) {
  const out = {};
  if (Number.isInteger(httpStatus)) out.httpStatus = httpStatus;
  if (UUID.test(String(assetId))) out.assetId = assetId;
  if (typeof step === 'string') out.step = step.slice(0, 100);
  if (typeof message === 'string') out.message = message.slice(0, 500);
  return out;
}
export const journalEvent = (state, at, detail) => ({ at, state, ...eventDetail(detail) });

export function advance(job, state, detail, at = new Date().toISOString()) {
  if (!NEXT[job.state]?.includes(state)) throw new Error(`A replacement cannot go from ${job.state} to ${state}.`);
  return { ...job, state, updatedAt: at, events: [...job.events, journalEvent(state, at, detail)] };
}

// Writes one step and resolves once it is on disk. The check runs on the
// stored record, not on a copy the caller may have held for a while.
export function recordStep(id, scope, state, detail, { store = defaultStore } = {}) {
  return store.update(id, scope, job => advance(job, state, detail));
}

// --- Export and import -------------------------------------------------------

const FORMAT = 'exif-preserving-compressor/immich-journal';
const VERSION = 1;
export const MAX_JOURNAL_BYTES = 50 * 1024 * 1024;

const FIELDS = {
  job: ['id', 'server', 'accountId', 'state', 'createdAt', 'updatedAt', 'snapshot', 'fingerprint', 'immichVersion', 'backupOfferedAt', 'markedAt'],
  source: ['assetId', 'name', 'mime', 'bytes', 'sha1', 'checksum'],
  candidate: ['name', 'mime', 'bytes', 'sha1', 'sha256', 'kind', 'quality', 'encoder', 'score', 'algorithm', 'scope'],
};
const pick = (from, names) => Object.fromEntries(names.filter(n => from[n] !== undefined).map(n => [n, from[n]]));

function plainJob(job) {
  return {
    ...pick(job, FIELDS.job),
    source: pick(job.source, FIELDS.source),
    candidate: {
      ...pick(job.candidate, FIELDS.candidate),
      metadataFields: job.candidate.metadataFields.map(f => pick(f, ['id', 'label', 'display', 'value'])),
    },
    events: job.events.map(e => journalEvent(e.state, e.at, e)),
  };
}

// The journal as text: the records without the photos and without any key.
export function exportJournal(jobs, at = new Date().toISOString()) {
  return JSON.stringify({ format: FORMAT, version: VERSION, exportedAt: at, jobs: jobs.map(plainJob) }, null, 2);
}

const isText = v => typeof v === 'string' && v.length > 0;
const isTime = v => isText(v) && !Number.isNaN(Date.parse(v));
const isSize = v => Number.isSafeInteger(v) && v > 0;
const isMime = v => ['image/jpeg', 'image/png', 'image/webp'].includes(v);
// A PNG may be replaced by a JPEG or WebP, never the other way round.
const isNewMime = (v, from) => v === from || (from === 'image/png' && (v === 'image/jpeg' || v === 'image/webp'));
const hex = length => v => typeof v === 'string' && new RegExp(`^[0-9a-f]{${length}}$`).test(v);
const isRelation = r => ['present', 'absent', 'unknown'].includes(r?.status) && Array.isArray(r.ids) && r.ids.every(id => UUID.test(String(id)));

// What the user wrote into the file. Records from before A10 have no value.
const isFieldValue = ({ id, value }) => {
  if (value === undefined || value === null) return true;
  if (id === 'gps') return Array.isArray(value) && value.length === 2 && value.every(Number.isFinite);
  if (id === 'date') return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(value);
  if (id === 'offset') return /^(Z|[+-]\d\d:\d\d)$/.test(value);
  return typeof value === 'string';
};

async function validJob(j) {
  const shape = j && UUID.test(String(j.id)) && isText(j.server) && UUID.test(String(j.accountId))
    && Object.hasOwn(NEXT, j.state) && isTime(j.createdAt) && isTime(j.updatedAt) && (j.markedAt === undefined || isTime(j.markedAt))
    && j.source && UUID.test(String(j.source.assetId)) && isText(j.source.name) && isMime(j.source.mime)
    && isSize(j.source.bytes) && hex(40)(j.source.sha1) && isText(j.source.checksum)
    && j.candidate && isText(j.candidate.name) && isNewMime(j.candidate.mime, j.source.mime) && isSize(j.candidate.bytes)
    && hex(40)(j.candidate.sha1) && hex(64)(j.candidate.sha256) && ['compressed', 'metadata'].includes(j.candidate.kind)
    && (j.candidate.score === null || Number.isFinite(j.candidate.score))
    && Array.isArray(j.candidate.metadataFields) && j.candidate.metadataFields.every(f => isText(f?.label) && typeof f.display === 'string' && isFieldValue(f))
    && j.snapshot && ['albums', 'tags', 'people', 'sharedLinks'].every(k => isRelation(j.snapshot[k]))
    && Array.isArray(j.events) && j.events.length > 0 && j.events.every(e => Object.hasOwn(NEXT, e?.state) && isTime(e.at))
    && j.events.at(-1).state === j.state;
  // The fingerprint shows whether the Immich values are still the saved ones.
  return !!shape && j.fingerprint === await fingerprintOf(j.snapshot);
}

// Reads an exported journal. Records of another server or account are
// counted, not returned. One damaged record refuses the whole file, because
// a partly restored journal would hide a replacement that was under way.
export async function readJournal(text, scope) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('This file is not a journal: it is not JSON.');
  }
  if (data?.format !== FORMAT || !Array.isArray(data.jobs)) throw new Error('This file is not a journal of this app.');
  if (data.version !== VERSION) throw new Error(`This journal has version ${data.version}. This app reads version ${VERSION}.`);
  for (const [i, job] of data.jobs.entries()) {
    if (!(await validJob(job))) throw new Error(`Record ${i + 1} of the journal is damaged. Nothing was imported.`);
  }
  const own = data.jobs.filter(j => sameScope(j, scope)).map(plainJob);
  return { jobs: own, otherAccounts: data.jobs.length - own.length };
}

// What to do with an imported record, given the ones stored for the same
// photo. A started replacement is never lost to one that did not start, and
// of two versions of one record the longer one wins.
export function shouldImport(incoming, stored) {
  const started = !isUncommitted(incoming.state);
  const same = stored.find(j => j.id === incoming.id);
  if (same) return incoming.events.length > same.events.length && (started || isUncommitted(same.state));
  if (stored.some(j => !isUncommitted(j.state))) return started;
  return started || stored.length === 0;
}
