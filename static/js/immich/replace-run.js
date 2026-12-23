// Replaces confirmed photos from start to end, one at a time: prepare,
// upload, copy the Immich values, check, and move the original to the trash.
// The steps and their checks are those of staging.js, upload.js and trash.js.
// This file only runs them in order, so both ways through the app are equally
// safe. Finishing one photo before the next also keeps only its files stored.
import { hasRoomFor } from './browser-guards.js';
import { approvedBlob, isUncommitted } from './replace-plan.js';
import { preparePhoto } from './staging.js';
import { context, isAbort } from './steps.js';
import { trashBatch } from './trash.js';
import { finishBatch, sentBefore, uploadBatch } from './upload.js';

// A photo the user confirms: from the compressor with the file they approved,
// or a record an earlier run left behind.
export const itemFor = fileItem => ({ name: fileItem.name, fileItem, blob: approvedBlob(fileItem), jobId: null, status: 'queued', message: '' });
export const itemForJob = job => ({ name: job.source.name, fileItem: null, blob: null, jobId: job.id, assetId: job.source.assetId, status: 'queued', message: '' });

// status:
//   done      replaced, the original is in the trash
//   waiting   Immich has not read the new photo yet, try again later
//   kept      nothing was added to Immich, the original is as it was
//   attention uploaded, but not finished
const statusOf = (r, job) => {
  if (job?.state === 'COMPLETE') return 'done';
  if (r.wait) return 'waiting';
  return !job || isUncommitted(job.state) || job.state === 'RESTORED' ? 'kept' : 'attention';
};

async function prepared(c, item) {
  const { fileItem, blob } = item;
  if (fileItem && (!blob || approvedBlob(fileItem) !== blob)) return { ok: false, message: 'You changed your decision after you confirmed.' };
  const job = await c.stored(item.jobId ?? fileItem?.stagedJobId);
  if (job?.state === 'CANDIDATE_STAGED' && (!blob || job.candidate.sha256 === blob.sha256) && (await c.store.withFiles([job.id])).has(job.id)) return { ok: true, job };
  if (!fileItem) return { ok: false, message: 'Its files are no longer in this browser. Choose the photo again in the library.' };
  if (!(await hasRoomFor(fileItem.size + blob.size))) return { ok: false, stop: true, message: 'The browser has no room left. Free some disk space first.' };
  const r = await preparePhoto(fileItem, { client: c.client, store: c.store, signal: c.signal });
  return r.ok ? r : { ok: false, message: r.blockers.join(' ') };
}

async function replaceOne(c, item, options, step) {
  let job = item.jobId ? await c.stored(item.jobId) : null;
  let r = { ok: true, job };
  if (!job || isUncommitted(job.state)) {
    step(0);
    r = await prepared(c, item);
    if (!r.ok) return r;
    ({ job } = r);
    item.jobId = job.id;
    step(0.2);
    [r] = await uploadBatch([{ id: job.id, sha256: job.candidate.sha256, assetId: job.source.assetId }], options);
  } else if (job.state !== 'VERIFIED' && job.state !== 'COMPLETE') {
    step(0.2);
    [r] = await finishBatch([job], options);
  }
  if (r?.ok && r.job?.state === 'VERIFIED') {
    step(0.8);
    [r] = await trashBatch([{ id: r.job.id, assetId: r.job.source.assetId }], options);
  }
  return r ?? { ok: false, stop: true, job, message: 'Stopped.' };
}

// What happens to the photo now, by the journal state it just reached.
const DOING = {
  UPLOAD_INTENT: 'Uploading…',
  UPLOADED: 'Waiting for Immich to read the new file…',
  MIGRATING: 'Copying albums, tags and people…',
  VERIFYING: 'Comparing both photos…',
  TRASH_INTENT: 'Moving the original to the trash…',
  TRASHED: 'Checking the new photo once more…',
};

// Runs the items and changes their status, message, doing and jobId.
// onUpdate({ index, part }) reports the progress inside one photo as a
// fraction. Returns
// { stopped }: why the rest was not started, or null.
export async function replaceItems(items, options = {}) {
  const { onUpdate = () => {}, ...rest } = options;
  const c = context(rest);
  let last = { index: 0, part: 0 };
  const update = next => {
    last = next;
    onUpdate(next);
  };
  rest.onStage = job => {
    const doing = DOING[job.state];
    if (!doing) return;
    items[last.index].doing = doing;
    onUpdate(last);
  };
  for (const [index, item] of items.entries()) {
    if (c.signal?.aborted) return { stopped: 'Stopped.' };
    item.status = 'working';
    item.message = '';
    item.doing = 'Checking the photo…';
    let r;
    try {
      r = await replaceOne(c, item, rest, part => update({ index, part }));
    } catch (err) {
      r = { ok: false, stop: true, message: isAbort(err) ? 'Stopped.' : err?.message || String(err) };
    }
    let job = r.job ?? null;
    try {
      if (!job && item.jobId) job = await c.stored(item.jobId);
      item.status = statusOf(r, job);
      // Nothing of this photo went to Immich, so its files need not stay. The
      // record of a file that was sent once is needed to recognise that file.
      if (item.status === 'kept' && item.fileItem && job && isUncommitted(job.state) && !sentBefore(job)) {
        await c.store.remove([job.id], c.scope);
        item.jobId = null;
        item.fileItem.stagedJobId = null;
      }
    } catch (err) {
      if (item.status === 'working') item.status = item.jobId ? 'attention' : 'kept';
      r = { ...r, stop: true, message: r.message || err?.message || String(err) };
    }
    item.message = item.status === 'done' ? '' : r.message ?? '';
    update({ index, part: 1 });
    if (r.stop && item.status !== 'waiting' && item.status !== 'done') return { stopped: r.message };
  }
  return { stopped: null };
}
